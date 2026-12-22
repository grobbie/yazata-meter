//! True-peak estimation per ITU-R BS.1770 Annex 2.
//!
//! The chain is copied from the Annex, in its order:
//!
//! 1. attenuate the input by 12.04 dB (the Annex's 2-bit shift),
//! 2. oversample 4x with the Annex's 48-tap polyphase FIR (12 taps per phase),
//! 3. take the absolute value,
//! 4. keep the maximum.
//!
//! The result is read against 1/4 of full scale exactly because of stage 1, so the reported
//! level is `20*log10(peak * 4)` dBTP — the attenuation undone by its exact inverse rather than
//! by adding 12.0412 dB back, so that the true-peak readout and the sample-peak readout are the
//! same arithmetic and cannot disagree by a rounding step. The attenuation is arithmetically
//! neutral in floating point, but it is kept because the code should read like the Annex.
//!
//! Coefficients: BS.1770-5 Annex 2 section 3, Table 1 — the same values as BS.1770-4, which the
//! SDK/docs ecosystem quotes. They were reproduced here from three independent sources that
//! agree to every digit (the ITU text itself, and two open implementations). The filter is
//! symmetric, so phases 2 and 3 are phases 1 and 0 reversed, and a unit test asserts that
//! relationship rather than trusting a hand copy.
//!
//! Known bound: at 48 kHz a 4x estimate can still under-read by up to 0.554 dB for content at
//! 0.45 of the sample rate (0.688 dB at Nyquist), and at 44.1 kHz 4x lands on 176.4 kHz rather
//! than the 192 kHz the Annex assumes, so the bound is a little larger. From 192 kHz up the
//! samples themselves are the true peak and no oversampling is applied.

use crate::scale;
use crate::MAX_CHANNELS;

/// Taps per phase of the Annex's polyphase interpolator.
pub const PHASE_TAPS: usize = 12;
/// Number of phases: the Annex's 4x oversampling.
pub const PHASES: usize = 4;

/// 20*log10(4), the Annex's 12.04 dB attenuation. Documented for readers and for the notes the
/// UI shows; the code itself undoes the attenuation with [`ATTENUATION_INVERSE`].
pub const ATTENUATION_DB: f32 = 12.041_200;
/// The same attenuation as a linear factor (1/4, the 2-bit shift).
pub const ATTENUATION_LINEAR: f32 = 0.25;
/// The exact inverse of [`ATTENUATION_LINEAR`], used to read a level back out of the attenuated
/// domain. Multiplying by it avoids the rounding drift that adding [`ATTENUATION_DB`] would
/// introduce, so the true-peak and sample-peak readouts agree bit for bit.
pub const ATTENUATION_INVERSE: f32 = 4.0;

/// A level held in the attenuated domain, in dBTP.
///
/// The clamp is the fix for a real defect: multiplying by [`ATTENUATION_INVERSE`] overflows for any
/// level above `f32::MAX / 4`, and the dB conversion folds a non-finite magnitude to the silence
/// floor — so an overload a few dB past full scale read as **-120 dBTP**, silence, while the sample
/// peak beside it read correctly. Clamping to the largest level whose conversion stays finite makes
/// an overload read as an overload. Every level a real signal reaches is far below the clamp, so
/// ordinary readings are bit-for-bit what they were.
fn attenuated_to_dbtp(linear: f32) -> f32 {
    let magnitude = if linear.is_finite() { linear.abs() } else { f32::MAX };
    let largest_representable = f32::MAX / ATTENUATION_INVERSE;
    scale::linear_to_dbfs(magnitude.min(largest_representable) * ATTENUATION_INVERSE)
}

/// At and above this rate no oversampling is needed.
pub const NOT_OVERSAMPLED_RATE: u32 = 192_000;

const PHASE_0: [f32; PHASE_TAPS] = [
    0.001_708_984_375,
    0.010_986_328_125,
    -0.019_653_320_312_5,
    0.033_203_125,
    -0.059_448_242_187_5,
    0.137_329_101_562_5,
    0.972_167_968_75,
    -0.102_294_921_875,
    0.047_607_421_875,
    -0.026_611_328_125,
    0.014_892_578_125,
    -0.008_300_781_25,
];

const PHASE_1: [f32; PHASE_TAPS] = [
    -0.029_174_804_687_5,
    0.029_296_875,
    -0.051_757_812_5,
    0.089_111_328_125,
    -0.166_503_906_25,
    0.465_087_890_625,
    0.779_785_156_25,
    -0.200_317_382_812_5,
    0.101_562_5,
    -0.058_227_539_062_5,
    0.033_081_054_687_5,
    -0.018_920_898_437_5,
];

const fn reversed(source: [f32; PHASE_TAPS]) -> [f32; PHASE_TAPS] {
    let mut out = [0.0; PHASE_TAPS];
    let mut i = 0;
    while i < PHASE_TAPS {
        out[i] = source[PHASE_TAPS - 1 - i];
        i += 1;
    }
    out
}

/// Taps for one phase. Phases 2 and 3 are the mirror of 1 and 0.
pub const fn phase_taps(phase: usize) -> [f32; PHASE_TAPS] {
    match phase % PHASES {
        0 => PHASE_0,
        1 => PHASE_1,
        2 => reversed(PHASE_1),
        _ => reversed(PHASE_0),
    }
}

/// Oversampling factor the Annex asks for at a given rate.
pub const fn oversampling_factor(sample_rate: u32) -> u32 {
    if sample_rate >= NOT_OVERSAMPLED_RATE {
        1
    } else {
        PHASES as u32
    }
}

/// Running true-peak estimator. Add frames as they arrive; ask for the peak at any time.
///
/// The readout is `max(oversampled peak, sample peak)`. Taking the maximum is not a fudge: the
/// interpolator needs [`PHASE_TAPS`]` - 1` samples of history before its output means anything,
/// so without it the first few samples of a render would be interpolated from a half-empty
/// window and could read *above* the signal's true peak (measured: a sine starting at its crest
/// over-read by 1.08 dB). The reference implementation of the same Annex does the same thing
/// (`ebur128_true_peak` returns the larger of its interpolated and sample peaks).
#[derive(Debug, Clone)]
pub struct TruePeakMeter {
    channels: usize,
    oversample: bool,
    /// Per channel: the `PHASE_TAPS - 1` samples preceding the next frame, oldest first.
    history: [[f32; PHASE_TAPS - 1]; MAX_CHANNELS],
    /// Per channel: largest absolute value of the oversampled signal, in the attenuated domain.
    peak: [f32; MAX_CHANNELS],
    /// Per channel: largest absolute raw sample, in the attenuated domain. Kept apart from
    /// [`Self::peak`]: it covers the samples the interpolator cannot judge yet, and it is the
    /// sample-peak readout.
    sample_peak: [f32; MAX_CHANNELS],
    /// Frames pushed so far, so the interpolator can stay out of the filter's start-up window.
    filled: usize,
}

impl TruePeakMeter {
    pub fn new(channels: usize, sample_rate: u32) -> Self {
        Self {
            channels: channels.clamp(1, MAX_CHANNELS),
            oversample: sample_rate < NOT_OVERSAMPLED_RATE,
            history: [[0.0; PHASE_TAPS - 1]; MAX_CHANNELS],
            peak: [0.0; MAX_CHANNELS],
            sample_peak: [0.0; MAX_CHANNELS],
            filled: 0,
        }
    }

    pub fn channels(&self) -> usize {
        self.channels
    }

    pub fn oversample(&self) -> bool {
        self.oversample
    }

    /// Feed `frames` interleaved samples (channel-interleaved, `channels()` wide).
    ///
    /// A short or long buffer is handled without panicking: only whole frames that exist are
    /// read, and a buffer longer than needed is ignored past the frame count.
    pub fn add_interleaved(&mut self, interleaved: &[f32], frames: usize) {
        let channels = self.channels;
        for frame_index in 0..frames {
            let base = frame_index * channels;
            if base + channels > interleaved.len() {
                break;
            }
            for channel in 0..channels {
                let Some(&raw) = interleaved.get(base + channel) else { break };
                let sample = if raw.is_finite() { raw * ATTENUATION_LINEAR } else { 0.0 };
                self.push(channel, sample);
            }
            self.filled = self.filled.saturating_add(1);
        }
    }

    fn push(&mut self, channel: usize, sample: f32) {
        let magnitude = sample.abs();
        if magnitude > self.sample_peak[channel] {
            self.sample_peak[channel] = magnitude;
        }
        let history = &mut self.history[channel];
        // Only interpolate once the window is full: before that the outputs are from a partial
        // filter and read high. The sample peak covers those samples instead.
        if self.oversample && self.filled >= PHASE_TAPS - 1 {
            for phase in 0..PHASES {
                let taps = phase_taps(phase);
                let mut accumulator = 0.0f32;
                // Oldest history sample first, oldest tap first.
                for i in 0..PHASE_TAPS - 1 {
                    accumulator += taps[i] * history[i];
                }
                accumulator += taps[PHASE_TAPS - 1] * sample;
                // No clamp on the way in: `attenuated_to_dbtp` saturates on the way out, which is
                // where the overflow that actually broke a reading happened.
                let magnitude = accumulator.abs();
                if magnitude > self.peak[channel] {
                    self.peak[channel] = magnitude;
                }
            }
        } else if !self.oversample {
            if magnitude > self.peak[channel] {
                self.peak[channel] = magnitude;
            }
        }
        // Slide: drop the oldest, append the new sample.
        for i in 0..PHASE_TAPS - 2 {
            history[i] = history[i + 1];
        }
        history[PHASE_TAPS - 2] = sample;
    }

    /// Highest true peak across channels, in dBTP: the larger of the oversampled peak and the
    /// sample peak, so the reading is never below what a sample-peak meter shows.
    pub fn peak_dbtp(&self) -> f32 {
        self.peak_dbtp_per_channel().iter().copied().fold(f32::NEG_INFINITY, f32::max)
    }

    /// Per-channel true peak in dBTP (index 0 is the first channel).
    pub fn peak_dbtp_per_channel(&self) -> [f32; MAX_CHANNELS] {
        let mut out = [f32::NEG_INFINITY; MAX_CHANNELS];
        for channel in 0..self.channels {
            let linear = self.peak[channel].max(self.sample_peak[channel]);
            out[channel] = attenuated_to_dbtp(linear);
        }
        out
    }

    /// Largest raw sample magnitude, in dBFS — the value a sample-peak meter shows, for
    /// comparison and for the check that the estimate never reads below it.
    pub fn sample_peak_dbfs(&self) -> f32 {
        let mut top = 0.0f32;
        for channel in 0..self.channels {
            top = top.max(self.sample_peak[channel]);
        }
        attenuated_to_dbtp(top)
    }

    pub fn reset(&mut self) {
        self.history = [[0.0; PHASE_TAPS - 1]; MAX_CHANNELS];
        self.peak = [0.0; MAX_CHANNELS];
        self.sample_peak = [0.0; MAX_CHANNELS];
        self.filled = 0;
    }
}

/// One-shot convenience: true peak across all channels of an interleaved buffer, in dBTP.
pub fn true_peak_dbtp(interleaved: &[f32], frames: usize, channels: usize, sample_rate: u32) -> f32 {
    let mut meter = TruePeakMeter::new(channels, sample_rate);
    meter.add_interleaved(interleaved, frames);
    meter.peak_dbtp()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Interleaved dual-mono sine, `amplitude` peak, `fnorm` of the sample rate, `phase` radians.
    fn sine(frames: usize, channels: usize, amplitude: f32, fnorm: f32, phase: f32) -> Vec<f32> {
        let mut out = Vec::with_capacity(frames * channels);
        for n in 0..frames {
            let theta = 2.0 * std::f32::consts::PI * fnorm * n as f32 + phase;
            let value = amplitude * theta.sin();
            for _ in 0..channels {
                out.push(value);
            }
        }
        out
    }

    fn close(a: f32, b: f32, tolerance: f32) -> bool {
        (a - b).abs() <= tolerance
    }

    #[test]
    fn phase_tables_are_mirror_images() {
        for i in 0..PHASE_TAPS {
            assert_eq!(phase_taps(2)[i], phase_taps(1)[PHASE_TAPS - 1 - i]);
            assert_eq!(phase_taps(3)[i], phase_taps(0)[PHASE_TAPS - 1 - i]);
        }
    }

    #[test]
    fn the_phase_banks_together_leave_the_signal_at_unity() {
        // The Annex's table is not four unity-gain filters: each phase approximates a different
        // fractional delay, and its DC gain ripples a little (0.973 to 1.0016 here). What must
        // hold is the gain of the whole 4x reconstruction, which is the sum over all phases and
        // should be 4 (the upsampling factor).
        let mut total = 0.0f32;
        let mut worst: f32 = 0.0;
        for phase in 0..PHASES {
            let sum: f32 = phase_taps(phase).iter().sum();
            total += sum;
            worst = worst.max((sum - 1.0).abs());
        }
        assert!((total - 4.0).abs() < 0.06, "phase banks sum to {total}, expected ~4");
        assert!(worst < 0.035, "a phase bank is {worst} away from unity");
    }

    #[test]
    fn quarter_rate_sine_with_phase_offset_reads_its_true_peak() {
        // 11.025 kHz at 44.1 kHz (fs/4) with a 45 degree phase offset: the samples land at
        // +-0.7071 of the amplitude, so the sample peak is -3.01 dBFS while the true peak is
        // 0 dBTP. This is the case a sample-peak meter gets wrong by 3 dB, and the whole reason
        // the Add-On measures at all.
        let frames = 4096;
        let buffer = sine(frames, 2, 1.0, 0.25, std::f32::consts::FRAC_PI_4);
        let mut meter = TruePeakMeter::new(2, 44_100);
        meter.add_interleaved(&buffer, frames);
        let dbtp = meter.peak_dbtp();
        let sample_peak = meter.sample_peak_dbfs();
        assert!(close(sample_peak, -3.01, 0.05), "sample peak was {sample_peak}");
        assert!(close(dbtp, 0.045, 0.05), "true peak was {dbtp} dBTP");
        assert!(dbtp > sample_peak + 2.9, "true peak {dbtp} did not exceed sample peak {sample_peak}");
    }

    #[test]
    fn start_up_window_does_not_over_read() {
        // Regression: a low-frequency sine starting at its crest used to be interpolated from a
        // half-empty history window and read 1.08 dB *above* the signal's true peak. With the
        // interpolator held back until its window is full, the reading stays inside the
        // estimator's measured band.
        let frames = 8192;
        let buffer = sine(frames, 2, 1.0, 0.05, std::f32::consts::FRAC_PI_2);
        let mut meter = TruePeakMeter::new(2, 48_000);
        meter.add_interleaved(&buffer, frames);
        let dbtp = meter.peak_dbtp();
        assert!(dbtp <= 0.25, "start-up over-read: {dbtp} dBTP for a 0 dBTP signal");
    }

    #[test]
    fn estimate_stays_inside_its_measured_band() {
        // Measured accuracy of the Annex's 4x table on sines (see docs/gate2-truepeak.md):
        // within +-0.25 dB through fnorm 0.3, under-reading to -0.44 dB at 0.45 and -0.77 dB at
        // 0.49 — consistent with the Annex's own 0.554 dB / 0.688 dB worst cases.
        let frames = 8192;
        for fnorm in [0.02f32, 0.1, 0.25, 0.3, 0.4, 0.45, 0.49] {
            let buffer = sine(frames, 2, 1.0, fnorm, 0.0);
            let mut meter = TruePeakMeter::new(2, 48_000);
            meter.add_interleaved(&buffer, frames);
            let dbtp = meter.peak_dbtp();
            assert!(
                (-0.80..=0.25).contains(&dbtp),
                "fnorm {fnorm}: estimate {dbtp} dBTP outside the measured band"
            );
            assert!(dbtp >= meter.sample_peak_dbfs(), "fnorm {fnorm}: below the sample peak");
        }
    }

    #[test]
    fn near_nyquist_content_reads_within_the_annexs_bound() {
        // 0.45 of the rate at 48 kHz: the Annex's worst case for 4x is a 0.554 dB under-read.
        // Here the samples happen to sit on the crests, so the sample-peak floor carries the
        // reading and it lands on the true peak exactly.
        let frames = 48_000;
        let buffer = sine(frames, 2, 1.0, 0.45, 0.0);
        let mut meter = TruePeakMeter::new(2, 48_000);
        meter.add_interleaved(&buffer, frames);
        let dbtp = meter.peak_dbtp();
        let sample_peak = meter.sample_peak_dbfs();
        assert!(close(sample_peak, 0.0, 0.01), "sample peak {sample_peak}");
        assert!(dbtp >= sample_peak, "true peak {dbtp} below sample peak {sample_peak}");
        assert!(dbtp <= 0.25, "true peak {dbtp} read above the signal's own peak");
        assert!(dbtp >= -0.554, "true peak {dbtp} under-read past the Annex's bound");
    }

    #[test]
    fn never_reads_below_the_sample_peak() {
        for fnorm in [0.01f32, 0.1, 0.25, 0.4, 0.45, 0.49] {
            let frames = 8192;
            let buffer = sine(frames, 2, 0.8, fnorm, 0.3);
            let mut meter = TruePeakMeter::new(2, 48_000);
            meter.add_interleaved(&buffer, frames);
            let dbtp = meter.peak_dbtp();
            let sample_peak = meter.sample_peak_dbfs();
            assert!(
                dbtp >= sample_peak - 0.02,
                "fnorm {fnorm}: true peak {dbtp} below sample peak {sample_peak}"
            );
        }
    }

    #[test]
    fn silence_reads_the_floor_and_is_finite() {
        let buffer = vec![0.0f32; 2048];
        let dbtp = true_peak_dbtp(&buffer, 1024, 2, 48_000);
        assert!(dbtp.is_finite());
        assert!(close(dbtp, -120.0, 0.01), "silence read {dbtp}");
    }

    #[test]
    fn high_rates_skip_oversampling() {
        assert_eq!(oversampling_factor(44_100), 4);
        assert_eq!(oversampling_factor(48_000), 4);
        assert_eq!(oversampling_factor(96_000), 4);
        assert_eq!(oversampling_factor(192_000), 1);
        let meter = TruePeakMeter::new(2, 192_000);
        assert!(!meter.oversample());
    }

    #[test]
    fn channels_and_buffers_out_of_range_do_not_panic() {
        // Buffer shorter than frames * channels.
        let mut meter = TruePeakMeter::new(2, 48_000);
        meter.add_interleaved(&[0.5, 0.5], 10_000);
        assert!(meter.peak_dbtp().is_finite() || meter.peak_dbtp() == f32::NEG_INFINITY);
        // Buffer longer than frames * channels.
        let long = vec![0.5f32; 4096];
        let mut meter = TruePeakMeter::new(2, 48_000);
        meter.add_interleaved(&long, 8);
        assert!(meter.peak_dbtp().is_finite());
        // Absurd channel count clamps instead of overflowing.
        let meter = TruePeakMeter::new(usize::MAX, 48_000);
        assert_eq!(meter.channels(), MAX_CHANNELS);
        // Non-finite input is treated as silence.
        let hostile = vec![f32::NAN, f32::INFINITY, f32::NEG_INFINITY, f32::NAN];
        let mut meter = TruePeakMeter::new(2, 48_000);
        meter.add_interleaved(&hostile, 2);
        assert!(meter.peak_dbtp().is_finite());
    }

    #[test]
    fn streaming_in_blocks_equals_one_shot() {
        // History must carry across blocks, or a block boundary would hide a peak.
        let frames = 4096;
        let buffer = sine(frames, 2, 1.0, 0.25, std::f32::consts::FRAC_PI_4);
        let one_shot_dbtp = true_peak_dbtp(&buffer, frames, 2, 48_000);
        let mut meter = TruePeakMeter::new(2, 48_000);
        for block in buffer.chunks(1024) {
            meter.add_interleaved(block, block.len() / 2);
        }
        assert!(
            close(meter.peak_dbtp(), one_shot_dbtp, 0.0001),
            "blocked {} vs one-shot {}",
            meter.peak_dbtp(),
            one_shot_dbtp
        );
    }

    #[test]
    fn inter_sample_overload_above_full_scale_is_reported() {
        // Amplitude 1.1 at fs/4 (sampled on the crests, so the sample peak is +0.83 dBFS):
        // a true-peak meter must report over 0 dBTP rather than clipping the reading at 0.
        let frames = 8192;
        let buffer = sine(frames, 2, 1.1, 0.25, 0.0);
        let mut meter = TruePeakMeter::new(2, 48_000);
        meter.add_interleaved(&buffer, frames);
        let dbtp = meter.peak_dbtp();
        assert!(close(dbtp, 20.0 * 1.1f32.log10(), 0.05), "overload read {dbtp} dBTP");
        assert!(dbtp > 0.0);
    }

    #[test]
    fn an_overload_saturates_instead_of_reading_as_silence() {
        // A review found this. The mechanism, measured before it was fixed: the oversampled level
        // for a sample at `f32::MAX` is about 8.5e37, which is finite — but the dB conversion
        // multiplies by ATTENUATION_INVERSE on the way out, so 8.5e37 * 4 overflows to infinity,
        // and the conversion folds a non-finite magnitude to the silence floor. An overload a few
        // dB past full scale therefore read as -120 dBTP: the worst answer a peak meter can give.
        let mut overloaded = TruePeakMeter::new(1, 48_000);
        let samples = vec![f32::MAX; 64];
        overloaded.add_interleaved(&samples, 64);
        let dbtp = overloaded.peak_dbtp();
        assert!(dbtp > 0.0, "an overload read as {dbtp} dBTP");
        assert!(overloaded.sample_peak_dbfs() > 700.0, "{}", overloaded.sample_peak_dbfs());
        // The true peak is never below the sample peak, which that defect had inverted.
        assert!(dbtp >= overloaded.sample_peak_dbfs() - 0.01);

        // And the clamp leaves ordinary signals exactly as they were: a full-scale sine at a
        // quarter of the sample rate still reads within a hundredth of a dB of full scale.
        let mut normal = TruePeakMeter::new(1, 48_000);
        let sine: Vec<f32> = (0..4_096)
            .map(|n| 0.999 * (std::f32::consts::TAU * 0.25 * n as f32).sin())
            .collect();
        normal.add_interleaved(&sine, 4_096);
        let ordinary = normal.peak_dbtp();
        assert!(ordinary > -1.0 && ordinary <= 0.1, "a full-scale sine read {ordinary} dBTP");
    }
}
