//! Yazata's Meter DSP core.
//!
//! Everything here runs inside the Add-On page as WebAssembly. Three jobs:
//!
//! * [`scale`] — dBFS <-> linear conversion and the VU reference calibration.
//! * [`vu`] — VU-meter ballistics and the VU scale/needle mapping.
//! * [`detector`] — average-responding VU and RMS detectors for a host that gives us samples.
//! * [`truepeak`] — ITU-R BS.1770 true-peak estimation over rendered audio.
//!
//! Design rules for this crate:
//!
//! * **No `unsafe` outside [`ffi`].** The crate denies `unsafe_code`; the FFI module is the
//!   single documented exception, because a raw-pointer boundary is unavoidable when there is no
//!   bindgen layer. All DSP code is safe Rust.
//! * **Bounded memory.** No allocation happens after construction; every buffer is a fixed-size
//!   array, and the channel and frame counts are checked at the boundary before use.
//! * **No panics in the DSP path.** No indexing without a bounds check, no `unwrap`, and every
//!   public function accepts arbitrary float input (NaN and infinity included) without trapping,
//!   because a panic in `wasm` is a trap that kills the loaded instance.
//! * **One place per conversion.** The measured `0..1` <-> dBFS relation and the VU calibration
//!   each live in exactly one function, so recalibration is a one-line change.

#![deny(unsafe_code)]
#![deny(unsafe_op_in_unsafe_fn)]

// The only `unsafe` in this crate: raw-pointer plumbing for the wasm exports.
#[allow(unsafe_code)]
pub mod ffi;

pub mod detector;
pub mod meter_scale;
pub mod scale;
pub mod truepeak;
pub mod vu;

/// Channel ceiling for the master bus and the metering buffers. LUNA's main bus is stereo; the
/// extra room costs nothing and keeps a surround main bus from being silently truncated.
pub const MAX_CHANNELS: usize = 8;
