//! The ABI the page actually calls, exercised from the host.
//!
//! These tests are the contract between `core/` and `addon/yazata-meter/src/core/wasm.ts`: if they
//! pass, the shim's assumptions about the exported surface hold in the wasm build too, because
//! the wasm target compiles the same `extern "C"` functions.

use yazata_meter_core::ffi::*;
use yazata_meter_core::MAX_CHANNELS;

/// Interleaved stereo sine.
fn stereo_sine(frames: usize, amplitude: f32, fnorm: f32, phase: f32) -> Vec<f32> {
    let mut out = Vec::with_capacity(frames * 2);
    for n in 0..frames {
        let value = amplitude * (2.0 * std::f32::consts::PI * fnorm * n as f32 + phase).sin();
        out.push(value);
        out.push(value);
    }
    out
}

#[test]
fn abi_reports_itself() {
    assert_eq!(yzm_abi_version(), 2);
    assert_eq!(yzm_max_channels(), MAX_CHANNELS as u32);
}

#[test]
fn transfer_buffer_round_trips_and_refuses_absurd_requests() {
    let bytes = 4096u32;
    let ptr = yzm_buf_alloc(bytes);
    assert!(!ptr.is_null());
    assert_eq!(ptr as usize % 4, 0, "transfer buffer must be f32-aligned");
    // SAFETY: `ptr` came from yzm_buf_alloc with this length, and stays inside linear memory.
    unsafe {
        std::ptr::write_bytes(ptr, 0, bytes as usize);
        yzm_buf_free(ptr, bytes);
    }
    assert!(yzm_buf_alloc(0).is_null());
    assert!(yzm_buf_alloc(u32::MAX).is_null());
    // Freeing null is a no-op, not a crash.
    unsafe { yzm_buf_free(std::ptr::null_mut(), 0) };
}

#[test]
fn true_peak_handle_end_to_end() {
    let frames = 2048usize;
    let buffer = stereo_sine(frames, 1.0, 0.25, std::f32::consts::FRAC_PI_4);
    let bytes = (buffer.len() * std::mem::size_of::<f32>()) as u32;
    let ptr = yzm_buf_alloc(bytes);
    assert!(!ptr.is_null());
    // SAFETY: destination is a fresh buffer of exactly this size.
    unsafe { std::ptr::copy_nonoverlapping(buffer.as_ptr(), ptr as *mut f32, buffer.len()) };

    let meter = yzm_true_peak_new(2, 44_100);
    assert!(!meter.is_null());
    // SAFETY: live handle, buffer allocated above at exactly `bytes`.
    let dbtp = unsafe { yzm_true_peak_add(meter, ptr as *const f32, frames as u32, bytes) };
    let sample_peak = unsafe { yzm_true_peak_sample_dbfs(meter) };
    let oversampled = unsafe { yzm_true_peak_oversampled(meter) };
    assert_eq!(oversampled, 1);
    assert!((dbtp - 0.0).abs() < 0.05, "true peak {dbtp} dBTP");
    assert!(sample_peak < -2.9, "sample peak {sample_peak} dBFS");
    unsafe {
        yzm_true_peak_free(meter);
        yzm_buf_free(ptr, bytes);
    }
}

#[test]
fn handles_reject_nulls_instead_of_panicking() {
    // SAFETY: every pointer here is null, which each entry point is documented to tolerate.
    unsafe {
        assert_eq!(yzm_true_peak_dbtp(std::ptr::null()), f32::NEG_INFINITY);
        assert_eq!(yzm_true_peak_sample_dbfs(std::ptr::null()), f32::NEG_INFINITY);
        assert_eq!(yzm_true_peak_oversampled(std::ptr::null()), 0);
        assert_eq!(yzm_vu_step(std::ptr::null_mut(), 0, 1.0, 33.333), 0.0);
        assert_eq!(yzm_vu_dbfs(std::ptr::null(), 0), f32::NEG_INFINITY);
        yzm_true_peak_free(std::ptr::null_mut());
        yzm_vu_free(std::ptr::null_mut());
        yzm_vu_reset(std::ptr::null_mut());
        yzm_buf_free(std::ptr::null_mut(), 0);
        assert_eq!(
            yzm_true_peak_add(std::ptr::null_mut(), std::ptr::null(), 1, 0),
            f32::NEG_INFINITY
        );
    }
}

#[test]
fn a_bounded_block_never_reads_past_its_declared_length() {
    let frames = 1024usize;
    let buffer = stereo_sine(frames, 1.0, 0.25, 0.0);
    let bytes = (buffer.len() * std::mem::size_of::<f32>()) as u32;
    let ptr = yzm_buf_alloc(bytes);
    // SAFETY: destination is a fresh buffer of exactly this size.
    unsafe { std::ptr::copy_nonoverlapping(buffer.as_ptr(), ptr as *mut f32, buffer.len()) };
    let meter = yzm_true_peak_new(2, 48_000);
    // Claim many more frames than the buffer holds: the core must clamp to `bytes`, not read on.
    // SAFETY: live handle, and the declared length is what bounds the read.
    let dbtp = unsafe { yzm_true_peak_add(meter, ptr as *const f32, u32::MAX, bytes) };
    assert!(dbtp.is_finite(), "clamped read gave {dbtp}");
    unsafe {
        yzm_true_peak_free(meter);
        yzm_buf_free(ptr, bytes);
    }
}

#[test]
fn vu_handle_steps_and_resets() {
    let vu = yzm_vu_new(2, 1000.0 / 30.0);
    assert!(!vu.is_null());
    let mut reading = 0.0;
    // SAFETY: live handle.
    unsafe {
        for _ in 0..9 {
            reading = yzm_vu_step(vu, 0, 1.0, 1000.0 / 30.0);
        }
    }
    assert!((reading - 0.99).abs() < 0.01, "9 steps gave {reading}");
    // SAFETY: live handle.
    unsafe {
        // Time with no signal: the needle falls, which is what happens in silence when the
        // engine sends no pushes at all.
        let fallen = yzm_vu_step(vu, 0, 0.0, 300.0);
        assert!(fallen < 0.01, "300 ms of silence left {fallen}");
        yzm_vu_reset(vu);
        assert_eq!(yzm_vu_dbfs(vu, 0), yazata_meter_core::scale::linear_to_dbfs(0.0));
        // An out-of-range channel is a floor reading, not a panic.
        assert_eq!(yzm_vu_dbfs(vu, 999), f32::NEG_INFINITY);
        yzm_vu_free(vu);
    }
}

#[test]
fn scalars_match_the_library() {
    assert_eq!(yzm_clamp_calibration_dbfs(-30.0), -22.0);
    assert_eq!(yzm_clamp_calibration_dbfs(f32::NAN), -18.0);
    assert!((yzm_linear_to_dbfs(0.5) + 6.0206).abs() < 0.001);
    assert!((yzm_needle_deg(0.0) - 18.0).abs() < 0.001);
    assert!((yzm_deflection(0.0) - 0.70).abs() < 0.0001);
    assert!((yzm_vu_db(-18.0, -18.0)).abs() < 0.0001);
    assert_eq!(yzm_oversampling_factor(48_000), 4);
    assert_eq!(yzm_oversampling_factor(192_000), 1);
}

#[test]
fn the_meter_scale_crosses_the_abi() {
    // Values measured on LUNA 3.1.3 with a known tone: the whole point of Gate 0.
    assert!((yzm_meter_percent_to_dbfs(0.454545) + 18.0).abs() < 0.01);
    assert!((yzm_meter_percent_to_dbfs(0.818182) + 6.0).abs() < 0.01);
    assert!((yzm_meter_percent_to_dbfs(0.363636) + 21.0).abs() < 0.01);
    assert!((yzm_meter_percent_to_dbfs(0.145455) + 40.0).abs() < 0.05);
    assert_eq!(yzm_meter_percent_to_dbfs(0.0), f32::NEG_INFINITY);
    assert!((yzm_dbfs_to_meter_percent(-18.0) - 0.454545).abs() < 0.0001);
}

#[test]
fn the_vu_scale_crosses_the_abi() {
    let count = yzm_scale_mark_count();
    assert_eq!(count, 11);
    assert_eq!(yzm_scale_mark(0), -20.0);
    assert_eq!(yzm_scale_mark(count - 1), 3.0);
    assert!(yzm_scale_mark(count).is_nan());
    assert_eq!(yzm_red_band_from(), 0.0);
    assert_eq!(yzm_red_band_to(), 3.0);
    assert!((yzm_arc_units_at_zero_vu() - 0.70).abs() < 1e-6);
    assert!((yzm_vu_tau_ms() - 65.144_172).abs() < 1e-4);
    assert_eq!(yzm_vu_integration_ms(), 300.0);
    assert_eq!(yzm_default_calibration_dbfs(), -18.0);
    assert_eq!(yzm_min_calibration_dbfs(), -22.0);
    assert_eq!(yzm_max_calibration_dbfs(), -10.0);
    // The marks must render in order and inside the arc for the UI to place them.
    let mut previous = -1.0;
    for index in 0..count {
        let deflection = yzm_deflection(yzm_scale_mark(index));
        assert!(deflection > previous, "mark {index} out of order");
        previous = deflection;
    }
}

/// The whole supported range of references, not just the default.
///
/// The calibration only decides where 0 VU sits, so every reference must behave the same way: a
/// tone at the reference reads 0 VU with the needle on the 0 mark, and any other level reads as its
/// difference from the reference. A reference outside the range is clamped rather than trusted.
#[test]
fn every_supported_reference_puts_zero_vu_on_the_zero_mark() {
    let references = [-10.0f32, -12.0, -14.0, -16.0, -18.0, -20.0, -22.0];
    for reference in references {
        let zero = yzm_vu_db(reference, reference);
        assert!(zero.abs() < 1e-4, "{reference} dBFS tone read {zero} VU at its own reference");
        assert!((yzm_needle_deg(0.0) - 18.0).abs() < 1e-4);
        assert!((yzm_deflection(0.0) - 0.70).abs() < 1e-6);

        let over = yzm_vu_db(reference + 6.0, reference);
        assert!((over - 6.0).abs() < 1e-3, "+6 dB over {reference} dBFS read {over} VU");
        let under = yzm_vu_db(reference - 6.0, reference);
        assert!((under + 6.0).abs() < 1e-3, "-6 dB under {reference} dBFS read {under} VU");
        let far_under = yzm_vu_db(reference - 12.0, reference);
        assert!((far_under + 12.0).abs() < 1e-3);

        // +6 VU is past the top of the scale, so the needle pins there instead of running on.
        assert_eq!(yzm_deflection(6.0), 1.0);
        assert!((yzm_needle_deg(6.0) - 45.0).abs() < 1e-4);
    }

    // Out of range, clamped at both ends; anything not a finite number falls back to the default
    // rather than being clamped, because +∞ is not "a very loud reference", it is not a reference.
    assert_eq!(yzm_clamp_calibration_dbfs(-99.0), -22.0);
    assert_eq!(yzm_clamp_calibration_dbfs(-22.5), -22.0);
    assert_eq!(yzm_clamp_calibration_dbfs(0.0), -10.0);
    assert_eq!(yzm_clamp_calibration_dbfs(-9.5), -10.0);
    assert_eq!(yzm_clamp_calibration_dbfs(f32::NAN), -18.0);
    assert_eq!(yzm_clamp_calibration_dbfs(f32::INFINITY), -18.0);
    assert_eq!(yzm_clamp_calibration_dbfs(f32::NEG_INFINITY), -18.0);
}
