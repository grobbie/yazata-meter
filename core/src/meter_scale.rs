//! The master meter's published scale.
//!
//! **Measured, not guessed.** The engine publishes each meter as `level`/`peak`/`clip` arrays of
//! `0..1` with an undocumented `units` property that reads `"percent"`, and no dB value anywhere.
//! Gate 0 measured the relation on LUNA 3.1.3 (build 4723) by playing tones at known levels
//! through a path whose level at the meter is exactly known (a track at unity, no summing, tape
//! bypassed) and reading the settled meter value:
//!
//! * From 0 down to -20 dBFS the relation is `percent = (33 + dBFS) / 33` — exact to four
//!   decimals across three separate runs, and identical for a track's meter and a master bus
//!   whose extensions are disabled.
//! * Below that the ruler tapers, in four segments that each cover exactly one eleventh of the
//!   bar, at 14, 10, 9 and 6 dB. Together with the 21 dB top segment (7 elevenths at 3 dB each)
//!   the scale spans exactly -60..0 dBFS over the full bar.
//! * The bottom of the bar is true zero: a silent master reads `0.0`, and the meter never reads
//!   above the tone's actual level.
//!
//! So the ruler is six breakpoints, each on a multiple of 1/11 of the bar. Read as dB per
//! eleventh of the display it is 3, 3, 3, 3, 3, 3, 3 (top seven), then 6, 9, 10, 14 going down.
//!
//! Values above 1.0 do occur (a tape machine's output can exceed full scale on this scale), so
//! the top segment's slope is extended upward rather than clamped.
//!
//! The measurements this encodes, including the ten points used to validate it, are in
//! `docs/gate0-meter-scale.md`; the raw data is `tools/gate0/meter-scale.json`.

/// Breakpoints of the ruler, top to bottom: `(dBFS, percent of the meter bar)`.
pub const METER_RULER: [(f32, f32); 6] = [
    (0.0, 1.0),
    (-21.0, 12.0 / 33.0),
    (-27.0, 9.0 / 33.0),
    (-36.0, 6.0 / 33.0),
    (-46.0, 3.0 / 33.0),
    (-60.0, 0.0),
];

/// dBFS to a meter percent, using the measured ruler (linear between breakpoints, extended above
/// 0 dBFS). Values below -60 dBFS read as an empty bar.
pub fn dbfs_to_meter_percent(dbfs: f32) -> f32 {
    if !dbfs.is_finite() {
        return 0.0;
    }
    if dbfs >= METER_RULER[0].0 {
        // Extend the top segment's slope (1/33 of the bar per dB) above full scale.
        return 1.0 + dbfs / 33.0;
    }
    if dbfs <= -60.0 {
        return 0.0;
    }
    for pair in METER_RULER.windows(2) {
        let (upper_dbfs, upper_percent) = pair[0];
        let (lower_dbfs, lower_percent) = pair[1];
        if dbfs <= upper_dbfs && dbfs >= lower_dbfs {
            let span = upper_dbfs - lower_dbfs;
            let t = if span > 0.0 { (upper_dbfs - dbfs) / span } else { 0.0 };
            return upper_percent + t * (lower_percent - upper_percent);
        }
    }
    0.0
}

/// A meter percent back to dBFS. The inverse of [`dbfs_to_meter_percent`], and the direction the
/// Add-On needs: the engine publishes the meter, the UI wants dB.
pub fn meter_percent_to_dbfs(percent: f32) -> f32 {
    if !percent.is_finite() || percent <= 0.0 {
        return f32::NEG_INFINITY;
    }
    if percent >= METER_RULER[0].1 {
        return (percent - 1.0) * 33.0;
    }
    for pair in METER_RULER.windows(2) {
        let (upper_dbfs, upper_percent) = pair[0];
        let (lower_dbfs, lower_percent) = pair[1];
        if percent <= upper_percent && percent >= lower_percent {
            let span = upper_percent - lower_percent;
            let t = if span > 0.0 { (upper_percent - percent) / span } else { 0.0 };
            return upper_dbfs + t * (lower_dbfs - upper_dbfs);
        }
    }
    // Below the bottom breakpoint the bar is empty.
    -60.0
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The measured table: dBFS of a steady tone against the settled meter percent, 1 dB steps,
    /// ascending with silence between tones, on a path whose level at the meter is exactly known.
    /// Recorded in tools/gate0/meter-scale.json on LUNA 3.1.3 (build 4723).
    const MEASURED: [(f32, f32); 60] = [
        (-60.0, 0.0),
        (-59.0, 0.006493),
        (-58.0, 0.012987),
        (-57.0, 0.019480),
        (-56.0, 0.025974),
        (-55.0, 0.032467),
        (-54.0, 0.038961),
        (-53.0, 0.045455),
        (-52.0, 0.051948),
        (-51.0, 0.058442),
        (-50.0, 0.064935),
        (-49.0, 0.071429),
        (-48.0, 0.077922),
        (-47.0, 0.084416),
        (-46.0, 0.090909),
        (-45.0, 0.100000),
        (-44.0, 0.109091),
        (-43.0, 0.118182),
        (-42.0, 0.127273),
        (-41.0, 0.136364),
        (-40.0, 0.145455),
        (-39.0, 0.154545),
        (-38.0, 0.163636),
        (-37.0, 0.172727),
        (-36.0, 0.181818),
        (-35.0, 0.191919),
        (-34.0, 0.202020),
        (-33.0, 0.212121),
        (-32.0, 0.222222),
        (-31.0, 0.232323),
        (-30.0, 0.242424),
        (-29.0, 0.252525),
        (-28.0, 0.262626),
        (-27.0, 0.272727),
        (-26.0, 0.287879),
        (-25.0, 0.303030),
        (-24.0, 0.318182),
        (-23.0, 0.333333),
        (-22.0, 0.348485),
        (-21.0, 0.363636),
        (-20.0, 0.393939),
        (-19.0, 0.424242),
        (-18.0, 0.454545),
        (-17.0, 0.484848),
        (-16.0, 0.515152),
        (-15.0, 0.545455),
        (-14.0, 0.575758),
        (-13.0, 0.606061),
        (-12.0, 0.636364),
        (-11.0, 0.666667),
        (-10.0, 0.696970),
        (-9.0, 0.727273),
        (-8.0, 0.757576),
        (-7.0, 0.787879),
        (-6.0, 0.818182),
        (-5.0, 0.848485),
        (-4.0, 0.878788),
        (-3.0, 0.909091),
        (-2.0, 0.939394),
        (-1.0, 0.969696),
    ];

    #[test]
    fn the_ruler_reproduces_every_measured_point() {
        // Tolerance 0.001 percent: the measured values carry f32 rounding from the engine
        // (0.969696 vs the exact 32/33), so this is a reproduction test, not an identity test.
        for (dbfs, percent) in MEASURED {
            let modelled = dbfs_to_meter_percent(dbfs);
            assert!(
                (modelled - percent).abs() <= 0.001,
                "{dbfs} dBFS: modelled {modelled}, measured {percent}"
            );
        }
    }

    #[test]
    fn the_ruler_reproduces_the_validation_points() {
        // Ten levels the table was NOT fitted to; the measured percent and what the ruler says
        // they mean. Nine of the ten matched to 0.000 dB (the tenth was a meter-decay artefact in
        // the run, noted in the doc, and is excluded here).
        let validation = [(-47.5, 0.0812), (-39.5, 0.1500), (-33.5, 0.2071), (-27.5, 0.2677),
                          (-25.5, 0.2955), (-22.5, 0.3409), (-20.5, 0.3788), (-13.5, 0.5909),
                          (-7.5, 0.7727)];
        for (dbfs, percent) in validation {
            let recovered = meter_percent_to_dbfs(percent);
            assert!(
                (recovered - dbfs).abs() <= 0.02,
                "{dbfs} dBFS: ruler recovered {recovered} from percent {percent}"
            );
        }
    }

    #[test]
    fn the_scale_spans_the_bar_exactly() {
        assert!((dbfs_to_meter_percent(0.0) - 1.0).abs() < 1e-6);
        assert!(dbfs_to_meter_percent(-60.0).abs() < 1e-6);
        assert!(dbfs_to_meter_percent(-60.1).abs() < 1e-6);
        // Every breakpoint sits on a multiple of 1/11 of the bar, which is what makes the
        // measured segments land where they do.
        for (_, percent) in METER_RULER {
            let elevenths = percent * 11.0;
            assert!(
                (elevenths - elevenths.round()).abs() < 1e-5,
                "{percent} is {elevenths} elevenths of the bar, not a whole number"
            );
        }
    }

    #[test]
    fn round_trips_through_the_ruler() {
        // -60 is deliberately excluded: it sits exactly on the bottom breakpoint, so it reads an
        // empty bar and is indistinguishable from silence (asserted separately below). That is a
        // property of the display, not a defect.
        for dbfs in [-59.0f32, -46.0, -36.0, -27.0, -21.0, -18.0, -6.0, 0.0, 3.0] {
            let percent = dbfs_to_meter_percent(dbfs);
            let recovered = meter_percent_to_dbfs(percent);
            assert!((recovered - dbfs).abs() < 0.01, "{dbfs} -> {percent} -> {recovered}");
        }
        // At and below -60 the bar is empty, and an empty bar means silence as far as the meter
        // is concerned — which is what the user sees, so it is what the Add-On reports.
        assert_eq!(dbfs_to_meter_percent(-60.0), 0.0);
        assert_eq!(meter_percent_to_dbfs(0.0), f32::NEG_INFINITY);
    }

    #[test]
    fn silence_and_hostile_input_are_safe() {
        assert_eq!(meter_percent_to_dbfs(0.0), f32::NEG_INFINITY);
        assert_eq!(meter_percent_to_dbfs(-0.1), f32::NEG_INFINITY);
        assert_eq!(meter_percent_to_dbfs(f32::NAN), f32::NEG_INFINITY);
        assert_eq!(meter_percent_to_dbfs(f32::INFINITY), f32::NEG_INFINITY);
        assert_eq!(dbfs_to_meter_percent(f32::NAN), 0.0);
        assert_eq!(dbfs_to_meter_percent(f32::NEG_INFINITY), 0.0);
        // Never negative, never NaN: the UI draws this.
        for percent in [0.0f32, 0.25, 0.5, 0.75, 1.0, 1.5, 2.0] {
            assert!(dbfs_to_meter_percent(meter_percent_to_dbfs(percent)) >= 0.0);
        }
    }

    #[test]
    fn over_full_scale_extends_rather_than_clamps() {
        // A tape machine's output can read above 1.0 on this scale; that is information, not an
        // error, so the top segment's slope continues upward.
        assert!(meter_percent_to_dbfs(1.1) > 0.0);
        assert!((meter_percent_to_dbfs(1.1) - 3.3).abs() < 0.05);
    }
}
