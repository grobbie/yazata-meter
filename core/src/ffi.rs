//! The WebAssembly ABI.
//!
//! This module is the **only** `unsafe` in the crate, and it is deliberately thin: it validates,
//! converts a pointer to a slice, and calls safe code. Nothing here computes anything.
//!
//! Why a raw ABI instead of `wasm-bindgen`: the generated glue is a third-party dependency whose
//! own internals are outside this crate's audit, and this core needs to pass two things across
//! the boundary — a handful of scalars and one block of interleaved `f32` audio. A hand-written
//! ABI is smaller, has no build-tool dependency, and can be read in one sitting.
//!
//! Contract with the page (the shim in `addon/yazata-meter/src/core/wasm.ts` is the only caller):
//!
//! * Every pointer handed in must come from [`yzm_buf_alloc`], and the byte length passed back
//!   must be the length it was allocated with. The length is what bounds every slice built here,
//!   so the shim never guesses a size.
//! * Handles come from `*_new` and go back to `*_free` exactly once. Freeing null is a no-op;
//!   use-after-free is not defended against and is the shim's responsibility.
//! * A null pointer, an out-of-range handler or a buffer shorter than `frames * channels` is
//!   rejected (a no-op or a zero reading), never a panic: a panic in wasm aborts the instance.

// `unsafe_code` is denied crate-wide in `lib.rs` and allowed only in this module. Clippy reads
// those two as a duplicated attribute; they are deliberate, and the pair is exactly what confines
// `unsafe` to one file, so the lint is silenced here rather than either statement dropped.
#![allow(clippy::duplicated_attributes)]
#![allow(unsafe_code)]

use core::alloc::Layout;
use core::slice;

use crate::scale;
use crate::truepeak::{self, TruePeakMeter};
use crate::vu::{self, VuBallistics};
use crate::MAX_CHANNELS;

/// Bumped when the ABI changes so the page can refuse a mismatched artifact.
///
/// 2: `yzm_vu_step` takes an elapsed-time argument, so the movement can advance by real time
/// rather than by push count (the engine sends nothing at all during silence).
pub const ABI_VERSION: u32 = 2;

/// Largest single transfer the page may allocate: 64 MiB, about 8.4 million stereo frames at
/// 48 kHz. The page streams renders in blocks instead of allocating the whole file.
pub const MAX_TRANSFER_BYTES: usize = 64 * 1024 * 1024;

/// Alignment of the transfer buffer: `f32`.
const TRANSFER_ALIGN: usize = 4;

/// Abi version, so a stale artifact is caught at load rather than at first use.
#[no_mangle]
pub extern "C" fn yzm_abi_version() -> u32 {
    ABI_VERSION
}

/// Highest channel count the core will accept.
#[no_mangle]
pub extern "C" fn yzm_max_channels() -> u32 {
    MAX_CHANNELS as u32
}

/// Allocate `bytes` of transfer space, 4-byte aligned. Null on a zero or oversized request.
#[no_mangle]
pub extern "C" fn yzm_buf_alloc(bytes: u32) -> *mut u8 {
    let size = bytes as usize;
    if size == 0 || size > MAX_TRANSFER_BYTES {
        return core::ptr::null_mut();
    }
    let Ok(layout) = Layout::from_size_align(size, TRANSFER_ALIGN) else {
        return core::ptr::null_mut();
    };
    // SAFETY: `layout` has a non-zero size (checked above) and a valid alignment.
    unsafe { std::alloc::alloc(layout) }
}

/// Free a buffer from [`yzm_buf_alloc`]. The length must be the one it was allocated with.
///
/// # Safety
///
/// `ptr` must be null or a pointer returned by [`yzm_buf_alloc`] with this exact `bytes` value,
/// not yet freed.
#[no_mangle]
pub unsafe extern "C" fn yzm_buf_free(ptr: *mut u8, bytes: u32) {
    if ptr.is_null() {
        return;
    }
    let Ok(layout) = Layout::from_size_align(bytes as usize, TRANSFER_ALIGN) else {
        return;
    };
    // SAFETY: the caller guarantees the pointer and size came from `yzm_buf_alloc`.
    unsafe { std::alloc::dealloc(ptr, layout) };
}

/// Create a true-peak meter. Returns null if the allocation fails.
#[no_mangle]
pub extern "C" fn yzm_true_peak_new(channels: u32, sample_rate: u32) -> *mut TruePeakMeter {
    Box::into_raw(Box::new(TruePeakMeter::new(channels as usize, sample_rate)))
}

/// Add one block of interleaved frames. `bytes` is the length of the block that was passed in.
///
/// Returns the running true peak in dBTP, or `f32::NEG_INFINITY` if the block is unusable.
///
/// # Safety
///
/// `meter` must come from [`yzm_true_peak_new`]; `interleaved` must point at `bytes` readable
/// bytes.
#[no_mangle]
pub unsafe extern "C" fn yzm_true_peak_add(
    meter: *mut TruePeakMeter,
    interleaved: *const f32,
    frames: u32,
    bytes: u32,
) -> f32 {
    if meter.is_null() || interleaved.is_null() {
        return f32::NEG_INFINITY;
    }
    let channels = {
        // SAFETY: `meter` is a live handle by contract; the borrow ends with this block.
        let meter_ref = unsafe { &mut *meter };
        meter_ref.channels()
    };
    let wanted = (frames as usize).saturating_mul(channels);
    let available = bytes as usize / core::mem::size_of::<f32>();
    let usable = wanted.min(available);
    if usable == 0 {
        return f32::NEG_INFINITY;
    }
    // SAFETY: `usable` elements were just shown to fit inside `bytes` at `interleaved`.
    let samples = unsafe { slice::from_raw_parts(interleaved, usable) };
    let meter_ref = unsafe { &mut *meter };
    meter_ref.add_interleaved(samples, frames as usize);
    meter_ref.peak_dbtp()
}

/// Running true peak in dBTP, or `f32::NEG_INFINITY` for a null handle.
///
/// # Safety
///
/// `meter` must come from [`yzm_true_peak_new`] and not yet be freed.
#[no_mangle]
pub unsafe extern "C" fn yzm_true_peak_dbtp(meter: *const TruePeakMeter) -> f32 {
    if meter.is_null() {
        return f32::NEG_INFINITY;
    }
    // SAFETY: a live handle by contract.
    unsafe { &*meter }.peak_dbtp()
}

/// Largest raw sample magnitude in dBFS, for the sample-peak comparison.
///
/// # Safety
///
/// `meter` must come from [`yzm_true_peak_new`] and not yet be freed.
#[no_mangle]
pub unsafe extern "C" fn yzm_true_peak_sample_dbfs(meter: *const TruePeakMeter) -> f32 {
    if meter.is_null() {
        return f32::NEG_INFINITY;
    }
    // SAFETY: a live handle by contract.
    unsafe { &*meter }.sample_peak_dbfs()
}

/// Whether the meter oversamples at this rate, for the UI's notes.
///
/// # Safety
///
/// `meter` must come from [`yzm_true_peak_new`] and not yet be freed.
#[no_mangle]
pub unsafe extern "C" fn yzm_true_peak_oversampled(meter: *const TruePeakMeter) -> u32 {
    if meter.is_null() {
        return 0;
    }
    // SAFETY: a live handle by contract.
    u32::from(unsafe { &*meter }.oversample())
}

/// Drop a true-peak meter.
///
/// # Safety
///
/// `meter` must be null or come from [`yzm_true_peak_new`] and not yet be freed.
#[no_mangle]
pub unsafe extern "C" fn yzm_true_peak_free(meter: *mut TruePeakMeter) {
    if meter.is_null() {
        return;
    }
    // SAFETY: the caller guarantees the handle came from `Box::into_raw` and is not freed twice.
    drop(unsafe { Box::from_raw(meter) });
}

/// Create a VU ballistics bank.
#[no_mangle]
pub extern "C" fn yzm_vu_new(channels: u32, update_ms: f32) -> *mut VuBallistics {
    Box::into_raw(Box::new(VuBallistics::new(channels as usize, update_ms)))
}

/// Advance one channel by `dt_ms` of real time and return the smoothed linear level.
///
/// # Safety
///
/// `vu` must come from [`yzm_vu_new`] and not yet be freed.
#[no_mangle]
pub unsafe extern "C" fn yzm_vu_step(vu: *mut VuBallistics, channel: u32, linear: f32, dt_ms: f32) -> f32 {
    if vu.is_null() {
        return 0.0;
    }
    // SAFETY: a live handle by contract.
    unsafe { &mut *vu }.step(channel as usize, linear, dt_ms)
}

/// Current smoothed reading in dBFS for a channel.
///
/// # Safety
///
/// `vu` must come from [`yzm_vu_new`] and not yet be freed.
#[no_mangle]
pub unsafe extern "C" fn yzm_vu_dbfs(vu: *const VuBallistics, channel: u32) -> f32 {
    if vu.is_null() {
        return f32::NEG_INFINITY;
    }
    // SAFETY: a live handle by contract.
    unsafe { &*vu }.level_dbfs(channel as usize)
}

/// Drop the needle.
///
/// # Safety
///
/// `vu` must come from [`yzm_vu_new`] and not yet be freed.
#[no_mangle]
pub unsafe extern "C" fn yzm_vu_reset(vu: *mut VuBallistics) {
    if vu.is_null() {
        return;
    }
    // SAFETY: a live handle by contract.
    unsafe { &mut *vu }.reset();
}

/// Drop a VU bank.
///
/// # Safety
///
/// `vu` must be null or come from [`yzm_vu_new`] and not yet be freed.
#[no_mangle]
pub unsafe extern "C" fn yzm_vu_free(vu: *mut VuBallistics) {
    if vu.is_null() {
        return;
    }
    // SAFETY: the caller guarantees the handle came from `Box::into_raw` and is not freed twice.
    drop(unsafe { Box::from_raw(vu) });
}

// ---- scalars -------------------------------------------------------------------------------

/// How many marks the VU scale has (LUNA-agnostic; the A-type VU scale).
#[no_mangle]
pub extern "C" fn yzm_scale_mark_count() -> u32 {
    vu::SCALE_MARKS.len() as u32
}

/// The VU scale mark at `index`, in VU, or NaN when out of range.
#[no_mangle]
pub extern "C" fn yzm_scale_mark(index: u32) -> f32 {
    vu::SCALE_MARKS.get(index as usize).copied().unwrap_or(f32::NAN)
}

/// Where the red band starts and ends, in VU.
#[no_mangle]
pub extern "C" fn yzm_red_band_from() -> f32 {
    vu::RED_BAND_FROM
}

#[no_mangle]
pub extern "C" fn yzm_red_band_to() -> f32 {
    vu::RED_BAND_TO
}

/// Where 0 VU sits along the arc, as a fraction of full-scale deflection.
#[no_mangle]
pub extern "C" fn yzm_arc_units_at_zero_vu() -> f32 {
    vu::ARC_UNITS_AT_ZERO_VU
}

/// The VU movement's time constant and its 99%-of-a-step integration time, in milliseconds.
#[no_mangle]
pub extern "C" fn yzm_vu_tau_ms() -> f32 {
    vu::TAU_MS
}

#[no_mangle]
pub extern "C" fn yzm_vu_integration_ms() -> f32 {
    vu::INTEGRATION_MS
}

#[no_mangle]
pub extern "C" fn yzm_default_calibration_dbfs() -> f32 {
    scale::DEFAULT_CALIBRATION_DBFS
}

#[no_mangle]
pub extern "C" fn yzm_min_calibration_dbfs() -> f32 {
    scale::MIN_CALIBRATION_DBFS
}

#[no_mangle]
pub extern "C" fn yzm_max_calibration_dbfs() -> f32 {
    scale::MAX_CALIBRATION_DBFS
}

/// A meter percent (what the engine publishes, `units = "percent"`) to dBFS.
#[no_mangle]
pub extern "C" fn yzm_meter_percent_to_dbfs(percent: f32) -> f32 {
    crate::meter_scale::meter_percent_to_dbfs(percent)
}

/// dBFS to the meter percent the engine would publish for it.
#[no_mangle]
pub extern "C" fn yzm_dbfs_to_meter_percent(dbfs: f32) -> f32 {
    crate::meter_scale::dbfs_to_meter_percent(dbfs)
}

#[no_mangle]
pub extern "C" fn yzm_clamp_calibration_dbfs(dbfs: f32) -> f32 {
    scale::clamp_calibration_dbfs(dbfs)
}

#[no_mangle]
pub extern "C" fn yzm_linear_to_dbfs(linear: f32) -> f32 {
    scale::linear_to_dbfs(linear)
}

#[no_mangle]
pub extern "C" fn yzm_needle_deg(vu_db: f32) -> f32 {
    vu::needle_deg(vu_db)
}

#[no_mangle]
pub extern "C" fn yzm_deflection(vu_db: f32) -> f32 {
    vu::deflection(vu_db)
}

#[no_mangle]
pub extern "C" fn yzm_vu_db(dbfs: f32, calibration_dbfs: f32) -> f32 {
    vu::vu_db(dbfs, calibration_dbfs)
}

#[no_mangle]
pub extern "C" fn yzm_oversampling_factor(sample_rate: u32) -> u32 {
    truepeak::oversampling_factor(sample_rate)
}
