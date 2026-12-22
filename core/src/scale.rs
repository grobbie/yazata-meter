//! dBFS <-> linear conversion and the VU reference calibration.

/// VU reference used until the user changes it: 0 VU reads -18 dBFS.
pub const DEFAULT_CALIBRATION_DBFS: f32 = -18.0;

/// Calibration range offered to the user, in dBFS.
pub const MIN_CALIBRATION_DBFS: f32 = -22.0;
pub const MAX_CALIBRATION_DBFS: f32 = -10.0;

/// Floor used instead of zero and negative values so `log10` stays finite. -120 dBFS.
pub const MIN_LINEAR: f32 = 1.0e-6;

/// Clamp a user-supplied calibration to the supported range.
///
/// A non-finite or `NaN` request falls back to the default rather than propagating into the
/// scale, and the bound is enforced here as well as in the UI, so a value that arrives from
/// storage or from the engine cannot push the instrument outside its designed range.
pub fn clamp_calibration_dbfs(dbfs: f32) -> f32 {
    if !dbfs.is_finite() {
        return DEFAULT_CALIBRATION_DBFS;
    }
    dbfs.clamp(MIN_CALIBRATION_DBFS, MAX_CALIBRATION_DBFS)
}

/// Linear amplitude (what the engine meter publishes, `0..1`) to dBFS.
///
/// This is the single conversion point for the engine's meter scale. It assumes the meter is a
/// linear amplitude, which Gate 0 measures on the installed build; if the measurement says
/// otherwise, this function is the only thing that changes.
pub fn linear_to_dbfs(linear: f32) -> f32 {
    let magnitude = if linear.is_finite() { linear.abs() } else { 0.0 };
    20.0 * magnitude.max(MIN_LINEAR).log10()
}

/// dBFS to linear amplitude. Values below [`MIN_LINEAR`] clamp to the floor.
pub fn dbfs_to_linear(dbfs: f32) -> f32 {
    if !dbfs.is_finite() || dbfs < -120.0 {
        return MIN_LINEAR;
    }
    f32::powf(10.0, dbfs / 20.0).max(MIN_LINEAR)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f32, b: f32, tolerance: f32) -> bool {
        (a - b).abs() <= tolerance
    }

    #[test]
    fn half_scale_is_minus_six_dbfs() {
        assert!(close(linear_to_dbfs(0.5), -6.0206, 0.001));
        assert!(close(linear_to_dbfs(1.0), 0.0, 0.001));
    }

    #[test]
    fn round_trips() {
        for dbfs in [-60.0f32, -18.0, -6.0, 0.0] {
            assert!(close(linear_to_dbfs(dbfs_to_linear(dbfs)), dbfs, 0.001));
        }
    }

    #[test]
    fn silence_and_hostile_input_are_finite() {
        assert!(linear_to_dbfs(0.0).is_finite());
        assert!(linear_to_dbfs(-0.25).is_finite());
        assert!(linear_to_dbfs(f32::NAN).is_finite());
        assert!(linear_to_dbfs(f32::INFINITY).is_finite());
        assert!(dbfs_to_linear(f32::NAN).is_finite());
        assert!(dbfs_to_linear(f32::NEG_INFINITY).is_finite());
    }

    #[test]
    fn calibration_clamps_and_recovers_from_nan() {
        assert_eq!(clamp_calibration_dbfs(-18.0), -18.0);
        assert_eq!(clamp_calibration_dbfs(-10.0), -10.0);
        assert_eq!(clamp_calibration_dbfs(-22.0), -22.0);
        assert_eq!(clamp_calibration_dbfs(-30.0), MIN_CALIBRATION_DBFS);
        assert_eq!(clamp_calibration_dbfs(0.0), MAX_CALIBRATION_DBFS);
        assert_eq!(clamp_calibration_dbfs(f32::NAN), DEFAULT_CALIBRATION_DBFS);
        assert_eq!(clamp_calibration_dbfs(f32::INFINITY), DEFAULT_CALIBRATION_DBFS);
    }
}
