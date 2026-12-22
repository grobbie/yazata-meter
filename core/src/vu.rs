//! VU-meter ballistics and the VU scale.
//!
//! The instrument is a *VU-style* meter, not a certified Standard Volume Indicator: the engine
//! publishes a peak-like level per stream, not the rectified-average current a real VU movement
//! responds to. The ballistics and the scale below are the standard's, so the movement behaves
//! like a VU meter fed from a slightly hotter source.
//!
//! Standard: ANSI C16.5-1942, now IEC 60268-17. The pointer reaches 99% of a step in 300 ms,
//! which a single-pole lag implements with `tau = 300 / ln(100)`. The scale is approximately
//! linear in amplitude (not in dB), with 0 VU sitting about 70% along the arc and a red band
//! from 0 to +3 VU.

use crate::scale;
use crate::MAX_CHANNELS;

/// 99% of a step, in milliseconds.
pub const INTEGRATION_MS: f32 = 300.0;

/// Time constant that reaches 99% in [`INTEGRATION_MS`]: `300 / ln(100)`.
pub const TAU_MS: f32 = 65.144_172;

/// Where 0 VU sits along the arc, as a fraction of full-scale deflection.
pub const ARC_UNITS_AT_ZERO_VU: f32 = 0.70;

/// Needle travel, in degrees, from the bottom of the scale to the top.
pub const NEEDLE_MIN_DEG: f32 = -45.0;
pub const NEEDLE_MAX_DEG: f32 = 45.0;

/// A-type VU scale markings, in VU (dB relative to the reference).
pub const SCALE_MARKS: [f32; 11] =
    [-20.0, -10.0, -7.0, -5.0, -3.0, -2.0, -1.0, 0.0, 1.0, 2.0, 3.0];

/// The red band covers 0 to +3 VU.
pub const RED_BAND_FROM: f32 = 0.0;
pub const RED_BAND_TO: f32 = 3.0;

/// Per-channel single-pole integrator with VU timing.
#[derive(Debug, Clone)]
pub struct VuBallistics {
    state: [f32; MAX_CHANNELS],
    channels: usize,
    /// The nominal push interval, used when a caller passes a non-finite one.
    nominal_ms: f32,
}

impl VuBallistics {
    /// `channels` is clamped to `1..=`[`MAX_CHANNELS`]; `update_ms` is the meter push interval
    /// (LUNA pushes about every 33 ms while playing) and is clamped to a sane range so a bogus
    /// interval cannot produce an out-of-range coefficient.
    pub fn new(channels: usize, update_ms: f32) -> Self {
        let channels = channels.clamp(1, MAX_CHANNELS);
        let nominal_ms = if update_ms.is_finite() {
            update_ms.clamp(1.0, 250.0)
        } else {
            33.333
        };
        Self { state: [0.0; MAX_CHANNELS], channels, nominal_ms }
    }

    pub fn channels(&self) -> usize {
        self.channels
    }

    /// Feed one channel's linear level over `dt_ms` and return the smoothed linear level.
    ///
    /// The step is exponential in `dt`, so chained short steps and one long step land in exactly
    /// the same place: nine steps of 33.3 ms reach what one step of 300 ms reaches. That matters
    /// because the engine's pushes are irregular — about 30 Hz while playing, and *nothing at all*
    /// during silence — so a movement that only advanced per push would both lag and, in silence,
    /// freeze at its last reading instead of falling back to rest.
    ///
    /// Out-of-range channels are ignored (returning zero) instead of panicking, and a `dt_ms` of
    /// zero freezes the movement.
    pub fn step(&mut self, channel: usize, linear: f32, dt_ms: f32) -> f32 {
        if channel >= self.channels {
            return 0.0;
        }
        let target = if linear.is_finite() { linear.abs() } else { 0.0 };
        let dt = if dt_ms.is_finite() { dt_ms.clamp(0.0, 500.0) } else { self.nominal_ms };
        let current = self.state[channel];
        let alpha = 1.0 - (-dt / TAU_MS).exp();
        let next = current + alpha * (target - current);
        self.state[channel] = next;
        next
    }

    /// Current smoothed reading for a channel, in dBFS.
    pub fn level_dbfs(&self, channel: usize) -> f32 {
        self.state.get(channel).copied().map(scale::linear_to_dbfs).unwrap_or(f32::NEG_INFINITY)
    }

    /// Current smoothed reading for a channel, linear.
    pub fn level(&self, channel: usize) -> f32 {
        self.state.get(channel).copied().unwrap_or(0.0)
    }

    /// Drop the needle back to rest.
    pub fn reset(&mut self) {
        self.state = [0.0; MAX_CHANNELS];
    }
}

/// Where the needle sits for a reading, 0..1 along the arc.
///
/// The scale is approximately linear in amplitude, so the deflection is the amplitude relative
/// to the reference scaled by [`ARC_UNITS_AT_ZERO_VU`]. +3 VU lands at ~0.99 of full scale and
/// -20 VU at 0.07, which is why the low markings crowd together on a real VU face.
pub fn deflection(vu_db: f32) -> f32 {
    if !vu_db.is_finite() {
        return 0.0;
    }
    let relative = f32::powf(10.0, vu_db / 20.0);
    (relative * ARC_UNITS_AT_ZERO_VU).clamp(0.0, 1.0)
}

/// Needle angle in degrees within [`NEEDLE_MIN_DEG`]..[`NEEDLE_MAX_DEG`].
pub fn needle_deg(vu_db: f32) -> f32 {
    NEEDLE_MIN_DEG + (NEEDLE_MAX_DEG - NEEDLE_MIN_DEG) * deflection(vu_db)
}

/// Reading in VU for a dBFS level against a calibration.
pub fn vu_db(dbfs: f32, calibration_dbfs: f32) -> f32 {
    dbfs - scale::clamp_calibration_dbfs(calibration_dbfs)
}

/// VU scale marking to deflection, for drawing the face.
pub fn mark_deflection(mark_vu: f32) -> f32 {
    deflection(mark_vu)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f32, b: f32, tolerance: f32) -> bool {
        (a - b).abs() <= tolerance
    }

    #[test]
    fn reaches_ninety_nine_percent_in_three_hundred_ms() {
        // 300 ms at LUNA's 30 Hz meter rate is nine steps.
        let mut vu = VuBallistics::new(2, 1000.0 / 30.0);
        let mut reading = 0.0;
        for _ in 0..9 {
            reading = vu.step(0, 1.0, 1000.0 / 30.0);
        }
        assert!(close(reading, 0.99, 0.01), "9 steps gave {reading}, expected ~0.99");
    }

    #[test]
    fn one_long_step_equals_many_short_ones() {
        // The engine's pushes are irregular, so the movement has to be right for any spacing.
        let mut chained = VuBallistics::new(1, 33.333);
        for _ in 0..30 {
            chained.step(0, 1.0, 10.0);
        }
        let mut single = VuBallistics::new(1, 33.333);
        single.step(0, 1.0, 300.0);
        assert!(
            close(chained.level(0), single.level(0), 1e-4),
            "300 ms in 10 ms steps gave {}, in one step {}",
            chained.level(0),
            single.level(0)
        );
    }

    #[test]
    fn no_time_means_no_movement() {
        let mut vu = VuBallistics::new(1, 33.333);
        vu.step(0, 1.0, 100.0);
        let held = vu.level(0);
        assert_eq!(vu.step(0, 0.0, 0.0), held);
        // And silence with real time does move it, which is what stops the needle freezing when
        // LUNA stops sending pushes.
        let fallen = vu.step(0, 0.0, 300.0);
        assert!(fallen < held * 0.02, "300 ms of silence gave {fallen} from {held}");
    }

    #[test]
    fn is_about_a_third_of_the_way_after_one_tau() {
        let mut vu = VuBallistics::new(1, TAU_MS);
        let reading = vu.step(0, 1.0, TAU_MS);
        assert!(close(reading, 0.632, 0.01), "one tau gave {reading}");
    }

    #[test]
    fn falls_as_well_as_rises() {
        let mut vu = VuBallistics::new(1, 1000.0 / 30.0);
        for _ in 0..40 {
            vu.step(0, 1.0, 1000.0 / 30.0);
        }
        let settled = vu.level(0);
        assert!(close(settled, 1.0, 0.001), "settled at {settled}");
        for _ in 0..9 {
            vu.step(0, 0.0, 1000.0 / 30.0);
        }
        assert!(close(vu.level(0), 0.01, 0.02), "after 300 ms of silence: {}", vu.level(0));
    }

    #[test]
    fn channels_are_independent_and_bounded() {
        let mut vu = VuBallistics::new(2, 1000.0 / 30.0);
        vu.step(0, 1.0, 33.333);
        vu.step(1, 0.25, 33.333);
        assert!(vu.level(0) > vu.level(1));
        assert_eq!(vu.step(9, 1.0, 33.333), 0.0); // out of range: ignored, no panic
        vu.reset();
        assert_eq!(vu.level(0), 0.0);
    }

    #[test]
    fn hostile_intervals_and_levels_do_not_break_it() {
        for update in [f32::NAN, 0.0, -5.0, 1.0e9] {
            let mut vu = VuBallistics::new(2, update);
            let reading = vu.step(0, f32::NAN, update);
            assert!(reading.is_finite(), "update_ms {update} produced {reading}");
        }
        let mut vu = VuBallistics::new(2, 33.333);
        for dt in [f32::NAN, f32::INFINITY, -1.0, 1.0e9] {
            let reading = vu.step(0, 0.5, dt);
            assert!(reading.is_finite() && (0.0..=0.5).contains(&reading), "dt {dt} gave {reading}");
        }
        let vu = VuBallistics::new(usize::MAX, 33.0);
        assert_eq!(vu.channels(), MAX_CHANNELS);
    }

    #[test]
    fn zero_vu_sits_at_seventy_percent_of_the_arc() {
        assert!(close(deflection(0.0), ARC_UNITS_AT_ZERO_VU, 0.0001));
        assert!(close(needle_deg(0.0), NEEDLE_MIN_DEG + 90.0 * 0.70, 0.001));
        assert!(close(needle_deg(0.0), 18.0, 0.001));
    }

    #[test]
    fn top_of_scale_is_just_inside_full_scale() {
        let top = deflection(RED_BAND_TO);
        assert!(top > 0.98 && top < 1.0, "+3 VU gave {top}");
        assert!(close(deflection(RED_BAND_FROM), 0.70, 0.001));
    }

    #[test]
    fn marks_are_monotonic_and_in_range() {
        let mut previous = -1.0;
        for mark in SCALE_MARKS {
            let d = mark_deflection(mark);
            assert!(d > previous, "mark {mark} gave {d} after {previous}");
            assert!((0.0..=1.0).contains(&d), "mark {mark} out of range: {d}");
            previous = d;
        }
        assert!(deflection(f32::NAN) == 0.0);
        assert!(deflection(f32::INFINITY) == 0.0);
    }

    #[test]
    fn reading_is_relative_to_the_calibration() {
        // -18 dBFS at the default calibration is 0 VU; the same level at -14 dBFS calibration
        // reads -4 VU.
        assert!(close(vu_db(-18.0, -18.0), 0.0, 0.0001));
        assert!(close(vu_db(-18.0, -14.0), -4.0, 0.0001));
        // Out-of-range calibration is clamped, not honoured.
        assert!(close(vu_db(-18.0, 99.0), vu_db(-18.0, scale::MAX_CALIBRATION_DBFS), 0.0001));
    }

    #[test]
    fn a_reference_tone_reads_zero_vu_at_its_calibration() {
        // -18 dBFS RMS into a linear-amplitude meter at -18 dBFS reference: needle at 0 VU.
        let mut vu = VuBallistics::new(1, 1000.0 / 30.0);
        let mut reading = 0.0;
        let linear = scale::dbfs_to_linear(-18.0);
        for _ in 0..60 {
            reading = vu.step(0, linear, 1000.0 / 30.0);
        }
        let vu_reading = vu_db(scale::linear_to_dbfs(reading), -18.0);
        assert!(close(vu_reading, 0.0, 0.05), "reference tone read {vu_reading} VU");
    }

    #[test]
    fn a_tone_at_the_reference_reads_zero_vu_at_every_reference() {
        // The calibration decides where 0 VU sits and nothing else: the same movement, fed the same
        // tone relative to its own reference, must settle on the same reading every time — and on
        // the 0 mark, at 18 degrees, whatever that reference is.
        for reference in [-10.0f32, -12.0, -14.0, -16.0, -18.0, -20.0, -22.0] {
            let mut vu = VuBallistics::new(1, 1000.0 / 30.0);
            let linear = scale::dbfs_to_linear(reference);
            let mut reading = 0.0;
            for _ in 0..60 {
                reading = vu.step(0, linear, 1000.0 / 30.0);
            }
            let measured = vu_db(scale::linear_to_dbfs(reading), reference);
            assert!(close(measured, 0.0, 0.02), "{reference} dBFS reference tone read {measured} VU");
            assert!(close(needle_deg(measured), 18.0, 0.1), "needle at {reference}: {}", needle_deg(measured));
            assert!(close(deflection(measured), ARC_UNITS_AT_ZERO_VU, 0.001));

            // And a level 6 dB above that reference is +6 VU, past the top of the scale.
            let mut loud = VuBallistics::new(1, 1000.0 / 30.0);
            let loud_linear = scale::dbfs_to_linear(reference + 6.0);
            let mut loud_reading = 0.0;
            for _ in 0..60 {
                loud_reading = loud.step(0, loud_linear, 1000.0 / 30.0);
            }
            let loud_vu = vu_db(scale::linear_to_dbfs(loud_reading), reference);
            assert!(close(loud_vu, 6.0, 0.05), "+6 dB over {reference} read {loud_vu} VU");
            assert_eq!(deflection(loud_vu), 1.0, "the needle should be pinned at the top");
        }
    }
}
