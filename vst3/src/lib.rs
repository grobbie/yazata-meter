//! Yazata's Meter — the VST3/CLAP variant.
//!
//! Where the LUNA Add-On is fed a peak-like level by the engine and can only be a VU *movement*, a
//! plugin receives the samples themselves, so this is a real meter:
//!
//! * **VU** — average-responding: full-wave rectifier, the standard's 2nd-order ballistics
//!   (99% in 300 ms, ~1.2% overshoot), sine form factor, 0 VU = the reference sine's RMS
//!   (ANSI C16.5-1942 / IEC 60268-17). The detectors live in `yazata_meter_core::detector`.
//! * **RMS** — dBFS, independent of crest factor.
//! * **PK** — sample peak with hold.
//! * **TP** — live true peak, 4× oversampled (ITU-R BS.1770-4), from `yazata_meter_core::truepeak`.
//!
//! The audio path is untouched: samples are read and never written, so pass-through is bit-exact
//! and the reported latency is zero.

use std::num::NonZeroU32;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use atomic_float::AtomicF32;
use nice_plug::prelude::*;
use nice_plug_egui::{EguiEditor, RepaintNotifier};
use parking_lot::Mutex;
use yazata_meter_core::detector::{RmsDetector, VuDetector};
use yazata_meter_core::scale;
use yazata_meter_core::truepeak::TruePeakMeter;

mod gui;
use gui::MeterGui;

/// Channels the meters follow (the first two of any layout).
const METERED_CHANNELS: usize = 2;
/// Frames per interleave chunk handed to the oversampler; a fixed stack buffer, never an allocation.
const CHUNK_FRAMES: usize = 128;

/// State shared between the audio thread (writer) and the editor (reader).
pub struct Shared {
    /// VU reading per metered channel, in dB relative to 0 VU.
    pub(crate) vu_db: [AtomicF32; METERED_CHANNELS],
    /// Held maximum VU reading (the loudest of the metered channels), in dB relative to 0 VU.
    pub(crate) vu_max_db: AtomicF32,
    /// True RMS of the loudest metered channel, dBFS.
    pub(crate) rms_db: AtomicF32,
    /// Sample peak hold, dBFS. The readout's PK value; cleared by reset.
    pub(crate) peak_db: AtomicF32,
    /// The live sample peak of the last block, dBFS. What the LED ladder shows.
    pub(crate) peak_now_db: [AtomicF32; METERED_CHANNELS],
    /// True-peak hold, dBTP.
    pub(crate) tp_db: AtomicF32,
    /// Held value has passed full scale.
    pub(crate) over: AtomicBool,
    /// Set by the editor's reset; cleared by the audio thread.
    pub reset: AtomicBool,
}

impl Default for Shared {
    fn default() -> Self {
        Self {
            vu_db: [AtomicF32::new(-120.0), AtomicF32::new(-120.0)],
            vu_max_db: AtomicF32::new(-120.0),
            rms_db: AtomicF32::new(-120.0),
            peak_db: AtomicF32::new(-120.0),
            peak_now_db: [AtomicF32::new(-120.0), AtomicF32::new(-120.0)],
            tp_db: AtomicF32::new(-120.0),
            over: AtomicBool::new(false),
            reset: AtomicBool::new(false),
        }
    }
}

impl Shared {
    pub fn vu(&self, channel: usize) -> f32 {
        self.vu_db[channel.min(METERED_CHANNELS - 1)].load(Ordering::Relaxed)
    }
    pub fn vu_max(&self) -> f32 {
        self.vu_max_db.load(Ordering::Relaxed)
    }
    pub fn rms(&self) -> f32 {
        self.rms_db.load(Ordering::Relaxed)
    }
    pub fn peak(&self) -> f32 {
        self.peak_db.load(Ordering::Relaxed)
    }
    pub fn peak_now(&self, channel: usize) -> f32 {
        self.peak_now_db[channel.min(METERED_CHANNELS - 1)].load(Ordering::Relaxed)
    }
    pub fn true_peak(&self) -> f32 {
        self.tp_db.load(Ordering::Relaxed)
    }
    pub fn over(&self) -> bool {
        self.over.load(Ordering::Relaxed)
    }
}

/// Keep the highest VU reading seen since the last reset. The reading is in dB relative to
/// 0 VU; silence reads -inf and the reset value is -120.0, so a quiet block never lowers the hold.
fn publish_vu_max(shared: &Shared, reading: f32) {
    if reading > shared.vu_max_db.load(Ordering::Relaxed) {
        shared.vu_max_db.store(reading, Ordering::Relaxed);
    }
}

/// The audio-thread side of the meter.
struct Metering {
    channels: usize,
    vu: VuDetector,
    rms: RmsDetector,
    true_peak: TruePeakMeter,
    peak_hold: [f32; METERED_CHANNELS],
    /// The sample peak of the last block processed, per channel — the live peak, as opposed to
    /// the hold. A mono signal is mirrored into the second slot so both ladder columns show it.
    peak_now: [f32; METERED_CHANNELS],
}

impl Metering {
    fn new(sample_rate: f32, channels: usize) -> Self {
        let channels = channels.clamp(1, METERED_CHANNELS);
        let rate = sample_rate.clamp(8_000.0, 384_000.0) as u32;
        Self {
            channels,
            // The face always has two needles and two ladder columns, even on a mono track, so
            // the VU and RMS detectors always carry both channels; `process` mirrors the mono
            // samples into channel 1. The true-peak meter interprets interleaved data by its
            // own channel count, so it keeps the host's count.
            vu: VuDetector::new(sample_rate, METERED_CHANNELS),
            rms: RmsDetector::new(sample_rate, METERED_CHANNELS),
            true_peak: TruePeakMeter::new(channels, rate),
            peak_hold: [0.0; METERED_CHANNELS],
            peak_now: [0.0; METERED_CHANNELS],
        }
    }

    fn reset(&mut self) {
        self.vu.reset();
        self.rms.reset();
        self.true_peak.reset();
        self.peak_hold = [0.0; METERED_CHANNELS];
        self.peak_now = [0.0; METERED_CHANNELS];
    }

    /// Read the block, publish, write nothing. Returns whether the block was read.
    fn process(&mut self, slices: &mut [&mut [f32]], frames: usize) -> bool {
        let channels = slices.len().min(self.channels);
        if channels == 0 || frames == 0 {
            return false;
        }
        self.peak_now = [0.0; METERED_CHANNELS];
        for (index, slice) in slices.iter().take(channels).enumerate() {
            self.vu.process(index, slice);
            self.rms.process(index, slice);
            let mut sample_peak = 0.0_f32;
            for &sample in slice.iter() {
                let magnitude = sample.abs();
                if magnitude > sample_peak {
                    sample_peak = magnitude;
                }
            }
            self.peak_now[index] = sample_peak;
            if sample_peak > self.peak_hold[index] {
                self.peak_hold[index] = sample_peak;
            }
        }
        if channels == 1 {
            // Mono: show it on both ladder columns and on both needles rather than leaving R
            // dark. The detectors are per-channel state, so R gets the same samples fed to it;
            // the true-peak meter only needs the samples once.
            self.peak_now[1] = self.peak_now[0];
            self.peak_hold[1] = self.peak_hold[0];
            let mono = &slices[0];
            self.vu.process(1, mono);
            self.rms.process(1, mono);
        }

        // True peak wants interleaved data; chunk it through a fixed stack buffer.
        let mut interleaved = [0.0_f32; CHUNK_FRAMES * METERED_CHANNELS];
        let mut start = 0;
        while start < frames {
            let count = (frames - start).min(CHUNK_FRAMES);
            for offset in 0..count {
                for channel in 0..channels {
                    interleaved[offset * channels + channel] = slices[channel][start + offset];
                }
            }
            self.true_peak
                .add_interleaved(&interleaved[..count * channels], count);
            start += count;
        }
        channels > 0
    }
}

/// The plugin.
pub struct YazataMeter {
    params: Arc<MeterParams>,
    shared: Arc<Shared>,
    metering: Metering,
    /// Signals the editor that a new block has been metered. The audio thread sets the flag and
    /// the window loop polls it (every repaint_poll_interval), which is what keeps the picture
    /// moving in a host that throttles the editor's own repaint requests.
    repaint: RepaintNotifier,
}

#[derive(Params)]
pub struct MeterParams {
    /// The level at which the VU reads 0, on a sine: dBFS RMS.
    #[id = "reference"]
    pub calibration_dbfs: FloatParam,
    /// Which value the readout shows: 0 = VU (the needle's own reading), 1 = PK (dBFS, held),
    /// 2 = RMS (dBFS), 3 = TP (dBTP).
    #[persist = "readout_mode"]
    pub mode: Mutex<i32>,
}

impl Default for MeterParams {
    fn default() -> Self {
        Self {
            calibration_dbfs: FloatParam::new(
                "VU reference",
                scale::DEFAULT_CALIBRATION_DBFS,
                FloatRange::Linear {
                    min: scale::MIN_CALIBRATION_DBFS,
                    max: scale::MAX_CALIBRATION_DBFS,
                },
            )
            .with_unit(" dBFS")
            .with_step_size(1.0),
            mode: Mutex::new(0),
        }
    }
}

impl Default for YazataMeter {
    fn default() -> Self {
        Self {
            params: Arc::new(MeterParams::default()),
            shared: Arc::new(Shared::default()),
            metering: Metering::new(48_000.0, METERED_CHANNELS),
            repaint: RepaintNotifier::new(),
        }
    }
}

impl Plugin for YazataMeter {
    const NAME: &'static str = "Yazata's Meter";
    const VENDOR: &'static str = "Yazata";
    const URL: &'static str = "https://yazata.be";
    const EMAIL: &'static str = "rob@wildstareurope.com";
    const VERSION: &'static str = env!("CARGO_PKG_VERSION");

    const AUDIO_IO_LAYOUTS: &'static [AudioIOLayout] = &[
        AudioIOLayout {
            main_input_channels: NonZeroU32::new(2),
            main_output_channels: NonZeroU32::new(2),
            ..AudioIOLayout::const_default()
        },
        AudioIOLayout {
            main_input_channels: NonZeroU32::new(1),
            main_output_channels: NonZeroU32::new(1),
            ..AudioIOLayout::const_default()
        },
    ];

    const MIDI_INPUT: MidiConfig = MidiConfig::None;
    const SAMPLE_ACCURATE_AUTOMATION: bool = false;

    type Editor = EguiEditor<MeterGui>;
    type SysExMessage = ();
    type BackgroundTask = ();

    fn params(&self) -> Arc<dyn Params> {
        self.params.clone()
    }

    fn editor(&mut self, _async_executor: AsyncExecutor<Self>) -> Option<Self::Editor> {
        gui::create(self.params.clone(), self.shared.clone(), self.repaint.clone())
    }

    fn activate(
        &mut self,
        audio_io_layout: &AudioIOLayout,
        buffer_config: &BufferConfig,
        _context: &mut impl ActivateContext<Self>,
    ) -> bool {
        let channels = audio_io_layout.main_input_channels.map_or(1, |n| n.get() as usize);
        self.metering = Metering::new(buffer_config.sample_rate, channels);
        self.shared.reset.store(true, Ordering::Relaxed);
        true
    }

    fn process(
        &mut self,
        buffer: &mut Buffer,
        _aux: &mut AuxiliaryBuffers,
        _context: &mut impl ProcessContext<Self>,
    ) -> ProcessStatus {
        let frames = buffer.samples();
        let slices = buffer.as_slice();

        if self.shared.reset.swap(false, Ordering::Relaxed) {
            self.metering.reset();
            self.publish_reset();
        }

        let calibration = self.params.calibration_dbfs.value();
        self.metering.process(slices, frames);

        let mut vu_max = f32::NEG_INFINITY;
        for (channel, slot) in self.shared.vu_db.iter().enumerate() {
            let vu = self.metering.vu.vu(channel, calibration);
            slot.store(vu, Ordering::Relaxed);
            vu_max = vu_max.max(vu);
        }
        publish_vu_max(&self.shared, vu_max);
        let rms = (0..self.metering.channels)
            .map(|channel| self.metering.rms.rms_dbfs(channel))
            .fold(f32::NEG_INFINITY, f32::max);
        self.shared.rms_db.store(rms, Ordering::Relaxed);

        let peak = self.metering.peak_hold[..self.metering.channels]
            .iter()
            .copied()
            .fold(0.0_f32, f32::max);
        let peak_db = scale::linear_to_dbfs(peak);
        self.shared.peak_db.store(peak_db, Ordering::Relaxed);
        for (channel, slot) in self.shared.peak_now_db.iter().enumerate() {
            slot.store(scale::linear_to_dbfs(self.metering.peak_now[channel]), Ordering::Relaxed);
        }
        self.shared.tp_db.store(self.metering.true_peak.peak_dbtp(), Ordering::Relaxed);
        if peak_db >= 0.0 || self.metering.true_peak.peak_dbtp() >= 0.0 {
            self.shared.over.store(true, Ordering::Relaxed);
        }
        self.repaint.request_repaint();

        ProcessStatus::Normal
    }

    fn deactivate(&mut self) {}
}

impl YazataMeter {
    fn publish_reset(&self) {
        for slot in self.shared.vu_db.iter() {
            slot.store(-120.0, Ordering::Relaxed);
        }
        self.shared.vu_max_db.store(-120.0, Ordering::Relaxed);
        self.shared.rms_db.store(-120.0, Ordering::Relaxed);
        self.shared.peak_db.store(-120.0, Ordering::Relaxed);
        for slot in self.shared.peak_now_db.iter() {
            slot.store(-120.0, Ordering::Relaxed);
        }
        self.shared.tp_db.store(-120.0, Ordering::Relaxed);
        self.shared.over.store(false, Ordering::Relaxed);
    }
}

impl ClapPlugin for YazataMeter {
    const CLAP_ID: &'static str = "com.grobbie.yazatameter.vst3";
    const CLAP_DESCRIPTION: Option<&'static str> =
        Some("VU, RMS, peak and true-peak metering for the master bus");
    const CLAP_MANUAL_URL: Option<&'static str> = Some(Self::URL);
    const CLAP_SUPPORT_URL: Option<&'static str> = None;
    const CLAP_FEATURES: &'static [ClapFeature] = &[
        ClapFeature::AudioEffect,
        ClapFeature::Stereo,
        ClapFeature::Mono,
        ClapFeature::Utility,
        ClapFeature::Analyzer,
    ];
}

impl Vst3Plugin for YazataMeter {
    const VST3_CLASS_ID: [u8; 16] = *b"YazataMeterVST30";
    const VST3_SUBCATEGORIES: &'static [Vst3SubCategory] =
        &[Vst3SubCategory::Fx, Vst3SubCategory::Analyzer, Vst3SubCategory::Tools];
}

nice_export_clap!(YazataMeter);
nice_export_vst3!(YazataMeter);

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(amplitude: f32, hz: f32, rate: f32, count: usize) -> Vec<f32> {
        (0..count)
            .map(|i| amplitude * (2.0 * std::f32::consts::PI * hz * i as f32 / rate).sin())
            .collect()
    }

    /// The Metereing path on a reference sine: a sine peaking at -18 dBFS (the dBFS-of-a-sine
    /// convention the VU reference uses) reads 0 VU, RMS -21.01 and peak and true peak -18.
    #[test]
    fn the_metering_path_reads_a_reference_sine_correctly() {
        let mut metering = Metering::new(48_000.0, 2);
        let amplitude = 10.0_f32.powf(-18.0 / 20.0);
        let mut left = sine(amplitude, 1_000.0, 48_000.0, 48_000);
        let mut right = left.clone();
        let frames = left.len();
        let mut slices = [left.as_mut_slice(), right.as_mut_slice()];
        metering.process(&mut slices, frames);

        let vu = metering.vu.vu(0, -18.0);
        assert!(vu.abs() < 0.05, "vu {vu}");
        let rms = metering.rms.rms_dbfs(0);
        assert!((rms + 21.01).abs() < 0.05, "rms {rms}");
        let peak_db = scale::linear_to_dbfs(metering.peak_hold[0]);
        assert!((peak_db + 18.0).abs() < 0.2, "peak {peak_db}");
        let tp = metering.true_peak.peak_dbtp();
        assert!((tp + 18.0).abs() < 0.3, "tp {tp}");
    }

    /// On a mono track the host hands us one channel; the face still has two needles, so both
    /// must move and the ladder columns must match.
    #[test]
    fn a_mono_block_moves_both_needles_and_ladder_columns() {
        let mut metering = Metering::new(48_000.0, 1);
        let amplitude = 10.0_f32.powf(-18.0 / 20.0);
        let mut mono = sine(amplitude, 1_000.0, 48_000.0, 48_000);
        let frames = mono.len();
        let mut slices = [mono.as_mut_slice()];
        metering.process(&mut slices, frames);

        let left = metering.vu.vu(0, -18.0);
        let right = metering.vu.vu(1, -18.0);
        assert!(left.abs() < 0.05, "vu left {left}");
        assert_eq!(left, right, "mono: the right needle must read the same as the left");
        assert_eq!(metering.peak_now[0], metering.peak_now[1]);
        assert_eq!(metering.peak_hold[0], metering.peak_hold[1]);
        let rms_left = metering.rms.rms_dbfs(0);
        let rms_right = metering.rms.rms_dbfs(1);
        assert!((rms_left + 21.01).abs() < 0.05, "rms left {rms_left}");
        assert_eq!(rms_left, rms_right, "mono: the right RMS must read the same as the left");
    }

    #[test]
    fn the_vu_max_hold_keeps_the_loudest_reading_until_reset() {
        let shared = Shared::default();
        publish_vu_max(&shared, -3.0);
        publish_vu_max(&shared, 2.5);
        publish_vu_max(&shared, -40.0);
        assert_eq!(shared.vu_max(), 2.5);
        publish_vu_max(&shared, f32::NEG_INFINITY);
        assert_eq!(shared.vu_max(), 2.5, "silence never lowers the hold");
        shared.vu_max_db.store(-120.0, Ordering::Relaxed); // what publish_reset does
        assert_eq!(shared.vu_max(), -120.0);
    }

    #[test]
    fn a_quiet_block_leaves_the_peak_hold_where_it_was() {
        let mut metering = Metering::new(48_000.0, 2);
        let mut left = vec![0.5_f32; 64];
        let mut right = vec![0.5_f32; 64];
        let mut slices = [left.as_mut_slice(), right.as_mut_slice()];
        metering.process(&mut slices, 64);
        assert_eq!(metering.peak_hold[0], 0.5);
        let mut left = vec![0.0_f32; 64];
        let mut right = vec![0.0_f32; 64];
        let mut slices = [left.as_mut_slice(), right.as_mut_slice()];
        metering.process(&mut slices, 64);
        assert_eq!(metering.peak_hold[0], 0.5, "the hold should stay");
    }
}
