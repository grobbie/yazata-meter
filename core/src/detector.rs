//! Average-responding VU and RMS detectors, for a host that hands the meter samples.
//!
//! The LUNA Add-On is fed a peak-like number by the engine, so its needle is a VU *movement* with
//! a peak detector behind it (see `docs/vu-measurement.md`). A plugin receives the samples
//! themselves, so these detectors implement the meter's actual definition:
//!
//! * an **average-responding** instrument — a full-wave rectifier, a 2nd-order low-pass with the
//!   standard's ballistics, and the sine form factor, calibrated so that a sine at the reference
//!   level reads 0 VU (ANSI C16.5-1942, now IEC 60268-17);
//! * a true **RMS** detector, for a dBFS reading that is independent of crest factor.
//!
//! The 2nd-order response is what the standard asks for: 99% of a step in 300 ms, overshoot
//! 1.0–1.5%. For a step response the damping `ζ = 0.82` gives 1.11% overshoot and the natural
//! frequency `ωn = 13.7588 rad/s` puts y(0.3 s) at 0.99. Both constants are derived, and the tests
//! below re-derive them from the sample stream rather than trusting the arithmetic.
//!
//! Arithmetic is f64: at ωn/fs ≈ 3e-4 the biquad's `1 - cos(w0)` is ~4e-8, which cancels to zero in
//! f32. State is bounded and allocation-free, like the rest of the crate.

use crate::MAX_CHANNELS;
use crate::vu::TAU_MS;

/// The sine form factor, RMS / mean(|x|) = π / (2√2) = 1.1107. A VU movement responds to the
/// rectified average and is calibrated so that a sine reads its RMS; this is the factor between.
pub const SINE_FORM_FACTOR: f32 = std::f32::consts::PI / (2.0 * std::f32::consts::SQRT_2);

/// Damping of the VU movement's 2nd-order response: 1.11% overshoot, inside the 1.0–1.5% the
/// standard allows.
pub const VU_DAMPING: f64 = 0.82;

/// Natural frequency of the VU movement's response, rad/s: gives 99% of a step at 300 ms.
pub const VU_NATURAL_RAD_S: f64 = 13.7588;

/// One channel of a 2nd-order low-pass (biquad, transposed direct form II), coefficients and state
/// in f64 for the reason in the module docs.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Biquad {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
    /// The last output sample: in transposed direct form II the output is not one of the state
    /// variables, so it is kept here for reading the meter's deflection without running a sample.
    out: f64,
}

impl Biquad {
    /// RBJ low-pass with Q = 1/(2ζ), at ωn, bilinear-transformed at `sample_rate`.
    fn vu_low_pass(sample_rate: f32) -> Self {
        let fs = if sample_rate.is_finite() && sample_rate > 0.0 {
            sample_rate.clamp(8_000.0, 384_000.0) as f64
        } else {
            48_000.0
        };
        let w0 = VU_NATURAL_RAD_S / fs; // ωn in rad/sample, i.e. 2π·f0/fs
        let cos_w0 = w0.cos();
        let alpha = w0.sin() / (2.0 * (1.0 / (2.0 * VU_DAMPING)));
        let a0 = 1.0 + alpha;
        Self {
            b0: (1.0 - cos_w0) / 2.0 / a0,
            b1: (1.0 - cos_w0) / a0,
            b2: (1.0 - cos_w0) / 2.0 / a0,
            a1: -2.0 * cos_w0 / a0,
            a2: (1.0 - alpha) / a0,
            z1: 0.0,
            z2: 0.0,
            out: 0.0,
        }
    }

    fn process(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        self.out = y;
        y
    }

    fn reset(&mut self) {
        self.z1 = 0.0;
        self.z2 = 0.0;
        self.out = 0.0;
    }
}

/// An average-responding VU detector: full-wave rectifier into the standard's 2nd-order response.
///
/// Feed it samples with [`VuDetector::process`] (per channel), then read [`VuDetector::average`]
/// or [`VuDetector::vu`]. Non-finite input is treated as silence rather than poisoning the state.
#[derive(Clone, Debug)]
pub struct VuDetector {
    channels: usize,
    sections: [Biquad; MAX_CHANNELS],
}

impl VuDetector {
    pub fn new(sample_rate: f32, channels: usize) -> Self {
        let channels = channels.clamp(1, MAX_CHANNELS);
        Self {
            channels,
            sections: [Biquad::vu_low_pass(sample_rate); MAX_CHANNELS],
        }
    }

    pub fn channels(&self) -> usize {
        self.channels
    }

    /// Feed one channel's samples. Out-of-range channels are ignored.
    pub fn process(&mut self, channel: usize, samples: &[f32]) {
        if channel >= self.channels {
            return;
        }
        let section = &mut self.sections[channel];
        for &sample in samples {
            let rectified = if sample.is_finite() { sample.abs() as f64 } else { 0.0 };
            section.process(rectified);
        }
    }

    /// The filtered mean of |x| for one channel, in linear amplitude (1.0 = full scale).
    pub fn average(&self, channel: usize) -> f32 {
        match self.sections.get(channel) {
            Some(section) => section.out.max(0.0) as f32,
            None => 0.0,
        }
    }

    /// The VU reading in dB relative to 0 VU: `+SINE_FORM_FACTOR · mean(|x|)` against the
    /// reference, so a sine of peak amplitude `10^(calibration_dbfs/20)` reads 0.00. Silence
    /// reads -∞.
    ///
    /// The reference level is in the dBFS-of-a-sine sense meters use — the peak amplitude of a
    /// sine, which AES17 calls 0 dBFS and which is what a reference setting of -18 dBFS means on
    /// e.g. TBProAudio's mvMeter2 (its manual tabulates a "-18 dBFS Peak" 1 kHz sine reading
    /// 0 VU at reference -18). A sine at -18 dBFS RMS would sit 3.01 dB above 0 VU.
    pub fn vu(&self, channel: usize, calibration_dbfs: f32) -> f32 {
        let linear = SINE_FORM_FACTOR * self.average(channel);
        let reference = 10.0_f32.powf(calibration_dbfs / 20.0) / std::f32::consts::SQRT_2;
        if linear <= 0.0 || reference <= 0.0 {
            f32::NEG_INFINITY
        } else {
            20.0 * (linear / reference).log10()
        }
    }

    pub fn reset(&mut self) {
        for section in &mut self.sections {
            section.reset();
        }
    }
}

/// A true RMS detector: a one-pole average of x² with the VU integration time constant, then a
/// square root. Its reading is independent of crest factor — a sine and a square at the same RMS
/// read the same, which is exactly what the average-responding VU does not do.
#[derive(Clone, Debug)]
pub struct RmsDetector {
    channels: usize,
    alpha: f32,
    state: [f32; MAX_CHANNELS],
}

impl RmsDetector {
    pub fn new(sample_rate: f32, channels: usize) -> Self {
        let channels = channels.clamp(1, MAX_CHANNELS);
        let fs = if sample_rate.is_finite() && sample_rate > 0.0 {
            sample_rate.clamp(8_000.0, 384_000.0)
        } else {
            48_000.0
        };
        Self {
            channels,
            alpha: 1.0 - (-1.0 / (fs * TAU_MS / 1000.0)).exp(),
            state: [0.0; MAX_CHANNELS],
        }
    }

    pub fn channels(&self) -> usize {
        self.channels
    }

    pub fn process(&mut self, channel: usize, samples: &[f32]) {
        if channel >= self.channels {
            return;
        }
        let alpha = self.alpha;
        let state = &mut self.state[channel];
        for &sample in samples {
            let square = if sample.is_finite() {
                let v = sample as f64;
                (v * v) as f32
            } else {
                0.0
            };
            *state += alpha * (square - *state);
        }
    }

    /// The RMS level in dBFS (full scale = 0 dBFS). Silence reads -∞.
    pub fn rms_dbfs(&self, channel: usize) -> f32 {
        match self.state.get(channel) {
            Some(state) if *state > 0.0 && state.is_finite() => 10.0 * state.log10(),
            _ => f32::NEG_INFINITY,
        }
    }

    pub fn reset(&mut self) {
        self.state = [0.0; MAX_CHANNELS];
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: f32 = 48_000.0;
    const CAL: f32 = -18.0; // 0 VU = a sine peaking at -18 dBFS (the meters' dBFS convention)

    /// Peak amplitude of a sine that reads 0 VU at CAL: 10^(-18/20).
    fn reference_sine_amplitude() -> f32 {
        10.0_f32.powf(CAL / 20.0)
    }

    fn sine(amplitude: f32, hz: f32, samples: usize) -> Vec<f32> {
        (0..samples)
            .map(|i| amplitude * (2.0 * std::f32::consts::PI * hz * i as f32 / RATE).sin())
            .collect()
    }

    fn vu_of(signal: &[f32]) -> f32 {
        let mut detector = VuDetector::new(RATE, 1);
        detector.process(0, signal);
        detector.vu(0, CAL)
    }

    fn rms_of(signal: &[f32]) -> f32 {
        let mut detector = RmsDetector::new(RATE, 1);
        detector.process(0, signal);
        detector.rms_dbfs(0)
    }

    #[test]
    fn a_sine_at_the_reference_reads_zero_vu() {
        let signal = sine(reference_sine_amplitude(), 1_000.0, 48_000 * 2);
        let reading = vu_of(&signal);
        assert!(reading.abs() < 0.02, "a -18 dBFS peak sine read {reading} VU");
        // ... and its RMS is the reference peak less 3.01 dB: the -3 VU an RMS-referenced meter
        // would show is exactly that 3 dB.
        let rms = rms_of(&signal);
        assert!((rms - (CAL - 3.0103)).abs() < 0.02, "its RMS read {rms}");
    }

    /// The defining property of an average-responding meter: a square and a sine with the same RMS
    /// do not read the same. A square's mean(|x|) equals its RMS, so the form factor lifts it by
    /// 20·log10(π/(2√2)) = +0.918 dB above the sine.
    #[test]
    fn a_square_at_the_same_rms_reads_plus_point_nine() {
        // Same RMS as the reference sine: peak amplitude 10^(CAL/20)/√2.
        let amplitude = 10.0_f32.powf(CAL / 20.0) / std::f32::consts::SQRT_2;
        let square: Vec<f32> = (0..48_000 * 2)
            .map(|i| if (i % 48) < 24 { amplitude } else { -amplitude })
            .collect();
        let reading = vu_of(&square);
        let expected = 20.0 * SINE_FORM_FACTOR.log10();
        assert!((reading - expected).abs() < 0.05, "a +0.918 dB square read {reading}");
        // The RMS detector, by contrast, cannot tell them apart.
        assert!(
            (rms_of(&square) - (CAL - 3.0103)).abs() < 0.02,
            "its RMS read {}",
            rms_of(&square)
        );
    }

    #[test]
    fn a_sawtooth_reads_the_form_factor_difference() {
        // Sawtooth amplitude A: mean(|x|) = A/2, RMS = A/√3. Give it the reference sine's RMS,
        // A = √3 · 10^(CAL/20)/√2.
        let amplitude = 10.0_f32.powf(CAL / 20.0) / std::f32::consts::SQRT_2 * 3.0_f32.sqrt();
        let saw: Vec<f32> = (0..48_000 * 2)
            .map(|i| {
                let phase = (i as f32 * 1_000.0 / RATE) % 1.0;
                amplitude * (2.0 * phase - 1.0)
            })
            .collect();
        let reading = vu_of(&saw);
        let expected = 20.0 * (SINE_FORM_FACTOR * 0.5 / (3.0_f32.sqrt() / 3.0)).log10();
        assert!((reading - expected).abs() < 0.05, "a sawtooth read {reading}, expected {expected}");
    }

    /// A 100 µs pulse train at full scale once per 33 ms: the VU reads far below the RMS, because
    /// the movement responds to the average and not to the energy. This is the transient case.
    #[test]
    fn a_pulse_train_reads_well_below_its_rms() {
        let mut pulses = vec![0.0_f32; 48_000 * 2];
        for start in (0..pulses.len()).step_by(1_584) {
            for sample in pulses.iter_mut().skip(start).take(5) {
                *sample = 1.0;
            }
        }
        let vu = vu_of(&pulses);
        let rms = rms_of(&pulses);
        // The VU reading is in dB relative to 0 VU; 0 VU is an RMS of 10^(CAL/20)/√2, i.e.
        // CAL - 3.01 dBFS RMS, which brings the reading to dBFS RMS for comparison.
        let vu_dbfs = vu + CAL - 3.0103;
        assert!(rms > -30.0 && rms < -20.0, "pulse RMS read {rms}");
        assert!(
            rms - vu_dbfs > 20.0,
            "VU {vu_dbfs:.2} dBFS-equivalent should be far below RMS {rms:.2} dBFS"
        );
    }

    #[test]
    fn the_step_response_meets_the_standard() {
        let mut detector = VuDetector::new(RATE, 1);
        let mut peak = 0.0_f64;
        let mut at_300ms = 0.0_f64;
        for index in 0..48_000 {
            detector.process(0, &[1.0_f32]);
            let value = detector.average(0) as f64;
            if value > peak {
                peak = value;
            }
            if index == 14_400 - 1 {
                at_300ms = value;
            }
        }
        assert!((at_300ms - 0.99).abs() < 0.01, "300 ms gave {at_300ms}, expected 0.99");
        let overshoot = (peak - 1.0) * 100.0;
        assert!(
            (1.0..=1.5).contains(&overshoot),
            "overshoot {overshoot:.2}% outside the standard's 1.0–1.5%"
        );
    }

    #[test]
    fn the_reading_does_not_depend_on_the_sample_rate() {
        let amplitude = reference_sine_amplitude();
        let at_48 = {
            let mut detector = VuDetector::new(48_000.0, 1);
            detector.process(0, &sine(amplitude, 1_000.0, 96_000));
            detector.vu(0, CAL)
        };
        let at_96 = {
            let mut detector = VuDetector::new(96_000.0, 1);
            let signal: Vec<f32> = (0..192_000)
                .map(|i| amplitude * (2.0 * std::f32::consts::PI * 1_000.0 * i as f32 / 96_000.0).sin())
                .collect();
            detector.process(0, &signal);
            detector.vu(0, CAL)
        };
        assert!((at_48 - at_96).abs() < 0.05, "48k read {at_48}, 96k read {at_96}");
    }

    #[test]
    fn channels_are_independent_and_out_of_range_is_ignored() {
        let amplitude = reference_sine_amplitude();
        let mut detector = VuDetector::new(RATE, 2);
        detector.process(0, &sine(amplitude, 1_000.0, 48_000));
        detector.process(1, &[0.0_f32; 48_000]);
        detector.process(7, &[1.0_f32; 100]); // out of range: ignored, no panic
        assert!(detector.vu(0, CAL).abs() < 0.05);
        assert_eq!(detector.vu(1, CAL), f32::NEG_INFINITY);
        assert_eq!(detector.channels(), 2);
    }

    #[test]
    fn non_finite_input_is_silence_not_poison() {
        let mut detector = VuDetector::new(RATE, 1);
        detector.process(0, &[f32::NAN, f32::INFINITY, f32::NEG_INFINITY, 1.0]);
        let value = detector.vu(0, CAL);
        assert!(value.is_finite() || value == f32::NEG_INFINITY, "got {value}");
        let mut rms = RmsDetector::new(RATE, 1);
        rms.process(0, &[f32::NAN, 1.0]);
        assert!(rms.rms_dbfs(0).is_finite());
    }

    #[test]
    fn reset_clears_the_state() {
        let mut detector = VuDetector::new(RATE, 1);
        detector.process(0, &[1.0_f32; 4_800]);
        detector.reset();
        assert_eq!(detector.average(0), 0.0);
        let mut rms = RmsDetector::new(RATE, 1);
        rms.process(0, &[1.0_f32; 4_800]);
        rms.reset();
        assert_eq!(rms.rms_dbfs(0), f32::NEG_INFINITY);
    }
}
