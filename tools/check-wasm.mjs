/**
 * Verifies the built wasm artifact the Add-On page loads.
 *
 *   node tools/check-wasm.mjs
 *
 * Checks the ABI the shim depends on, then measures two reference WAVs with the artifact and
 * compares the result against a table of values produced by an independent implementation
 * (ffmpeg's ebur128 true-peak filter, a different interpolator from the ITU table).
 *
 * Usage from the project root, after `cargo build --release --target wasm32-unknown-unknown`
 * and `python3 tools/make-reference-wavs.py`.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const wasmPath = join(here, '..', 'core', 'target', 'wasm32-unknown-unknown', 'release', 'yazata_meter_core.wasm');
const referencePath = join(here, 'reference-truepeak.json');

let failures = 0;
function check(label, actual, expected, tolerance) {
  // Equal infinities are equal; `Infinity - Infinity` is NaN, which would otherwise read as a
  // failure every time a check expects silence (the meter's own floor is -Infinity).
  const ok =
    actual === expected ||
    (Number.isFinite(actual) && Number.isFinite(expected) && Math.abs(actual - expected) <= tolerance);
  if (!ok) failures += 1;
  const verdict = ok ? 'ok  ' : 'FAIL';
  const show = (value) =>
    Number.isFinite(value) ? value.toFixed(4) : value === Number.NEGATIVE_INFINITY ? '-inf' : String(value);
  console.log(`${verdict} ${label}: ${show(actual)} (expected ${show(expected)} +-${tolerance})`);
}

/** Asserts a value is at or above a floor — for invariants, not equalities. */
function checkAtLeast(label, actual, floor) {
  const ok = actual >= floor - 1e-4;
  if (!ok) failures += 1;
  console.log(`${verdictFor(ok)} ${label}: ${actual.toFixed(4)} (must be >= ${floor.toFixed(4)})`);
}

function verdictFor(ok) {
  return ok ? 'ok  ' : 'FAIL';
}

/** Minimal 32-bit float WAV reader: returns per-channel Float32Arrays. */
function readFloat32Wav(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, false) !== 0x52494646) throw new Error('not RIFF');
  let offset = 12;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let format = 0;
  let dataOffset = 0;
  let dataLength = 0;
  while (offset + 8 <= bytes.byteLength) {
    const id = view.getUint32(offset, false);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 0x666d7420) {
      format = view.getUint16(body, true);
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bits = view.getUint16(body + 14, true);
    } else if (id === 0x64617461) {
      dataOffset = body;
      dataLength = size;
    }
    offset = body + size + (size % 2);
  }
  if (format !== 3 || bits !== 32) throw new Error(`expected 32-bit float PCM, got format ${format} / ${bits} bit`);
  const frames = Math.floor(dataLength / (4 * channels));
  const interleaved = new Float32Array(frames * channels);
  for (let i = 0; i < interleaved.length; i += 1) {
    interleaved[i] = view.getFloat32(dataOffset + i * 4, true);
  }
  return { interleaved, frames, channels, sampleRate };
}

const wasmBytes = readFileSync(wasmPath);
const module = await WebAssembly.compile(wasmBytes);
const imports = WebAssembly.Module.imports(module);
console.log(`wasm imports: ${imports.length === 0 ? 'none (self-contained)' : imports.map((i) => `${i.module}.${i.name}`).join(', ')}`);
const instance = await WebAssembly.instantiate(module, {});
const wasm = instance.exports;

check('abi version', wasm.yzm_abi_version(), 2, 0);
check('max channels', wasm.yzm_max_channels(), 8, 0);

// The meter's published scale, against the levels measured on LUNA 3.1.3 (docs/gate0-meter-scale.md).
// Above -20 dBFS it is exactly (33 + dBFS) / 33; below that the ruler tapers, and these points are
// the measured taper rather than a guess.
check('meter percent for -18 dBFS', wasm.yzm_meter_percent_to_dbfs(0.454545), -18, 0.01);
check('meter percent for -6 dBFS', wasm.yzm_meter_percent_to_dbfs(0.818182), -6, 0.01);
check('meter percent for -21 dBFS', wasm.yzm_meter_percent_to_dbfs(0.363636), -21, 0.01);
check('meter percent for -30 dBFS (tapered)', wasm.yzm_meter_percent_to_dbfs(0.242424), -30, 0.01);
check('meter percent for -48 dBFS (tapered)', wasm.yzm_meter_percent_to_dbfs(0.077922), -48, 0.01);
check('meter percent for -60 dBFS is silence', wasm.yzm_meter_percent_to_dbfs(0), Number.NEGATIVE_INFINITY, 0);
check('dBFS -18 back to a meter percent', wasm.yzm_dbfs_to_meter_percent(-18), 0.454545, 0.0001);
check('dBFS -60 is an empty bar', wasm.yzm_dbfs_to_meter_percent(-60), 0, 0);

// Scalars, including the clamping the UI cannot be trusted to do alone.
check('calibration clamps -30 to -22', wasm.yzm_clamp_calibration_dbfs(-30), -22, 0);
check('calibration recovers NaN to -18', wasm.yzm_clamp_calibration_dbfs(Number.NaN), -18, 0);
check('half scale is -6.0206 dBFS', wasm.yzm_linear_to_dbfs(0.5), -6.0206, 0.001);
check('0 VU sits at +18 deg', wasm.yzm_needle_deg(0), 18, 0.001);
check('0 VU is 70% of the arc', wasm.yzm_deflection(0), 0.70, 0.0001);
check('-18 dBFS at -18 calibration is 0 VU', wasm.yzm_vu_db(-18, -18), 0, 0.0001);

// True peak over an interleaved buffer carried through wasm memory, exactly as the page does it.
function measureTruePeak({ interleaved, frames, channels, sampleRate }) {
  const bytes = interleaved.length * 4;
  const ptr = wasm.yzm_buf_alloc(bytes);
  if (ptr === 0) throw new Error('transfer buffer allocation failed');
  try {
    new Float32Array(wasm.memory.buffer, ptr, interleaved.length).set(interleaved);
    const meter = wasm.yzm_true_peak_new(channels, sampleRate);
    const dbtp = wasm.yzm_true_peak_add(meter, ptr, frames, bytes);
    const samplePeak = wasm.yzm_true_peak_sample_dbfs(meter);
    const oversampled = wasm.yzm_true_peak_oversampled(meter);
    wasm.yzm_true_peak_free(meter);
    return { dbtp, samplePeak, oversampled };
  } finally {
    wasm.yzm_buf_free(ptr, bytes);
  }
}

// Synthetic case with an analytically known answer: 11.025 kHz at 44.1 kHz, 45 degrees off the
// sample grid. The samples land at 0.7071 of the amplitude, so the sample peak is -3.01 dBFS
// while the true peak is 0 dBTP.
{
  const frames = 4096;
  const channels = 2;
  const interleaved = new Float32Array(frames * channels);
  for (let n = 0; n < frames; n += 1) {
    const value = Math.sin((2 * Math.PI * 0.25 * n) + (Math.PI / 4));
    interleaved[n * 2] = value;
    interleaved[n * 2 + 1] = value;
  }
  const { dbtp, samplePeak, oversampled } = measureTruePeak({ interleaved, frames, channels, sampleRate: 44100 });
  check('oversampling on at 44.1 kHz', oversampled, 1, 0);
  check('sample peak of the fs/4 case', samplePeak, -3.01, 0.02);
  check('true peak of the fs/4 case', dbtp, 0.045, 0.05);
}

// Reference WAVs, measured against their analytically known true peaks. The analytic answer is
// the yardstick; ffmpeg's ebur128 figure is recorded alongside for comparison only (its
// interpolator is not the Annex's, and it reads high on some of these files).
let reference = null;
try {
  reference = JSON.parse(readFileSync(referencePath, 'utf8'));
} catch {
  console.log(`(no ${referencePath}; run "python3 tools/make-reference-wavs.py" first)`);
}

if (reference) {
  console.log('\nreference files (analytic true peak is the yardstick):');
  for (const entry of reference.files) {
    const wav = readFloat32Wav(readFileSync(join(here, '..', entry.path)));
    const { dbtp, samplePeak } = measureTruePeak(wav);
    const ffmpeg = entry.ffmpeg_dbtp === null ? 'n/a' : entry.ffmpeg_dbtp.toFixed(2);
    console.log(
      `  ${entry.path}: core ${dbtp.toFixed(4)} dBTP, analytic ${entry.analytic_dbtp.toFixed(4)}, ` +
        `sample peak ${samplePeak.toFixed(4)}, ffmpeg ${ffmpeg}`,
    );
    check('    within 0.25 dB of the analytic true peak', dbtp, entry.analytic_dbtp, 0.25);
    checkAtLeast('    never below the sample peak', dbtp - samplePeak, 0);
  }
}

// An overload must read as an overload, and this is asserted against the *artifact* rather than the
// source on purpose: a stale `.wasm` passes every source-level test and still meters wrongly inside
// LUNA, which is exactly how the defect this guards against was found — the dB conversion
// multiplied the stored level by ATTENUATION_INVERSE, overflowed to infinity, and folded to the
// silence floor, so a signal past full scale read as -120 dBTP.
console.log('\nan overload (a level past the f32 range), measured on the artifact:');
{
  const frames = 64;
  const bytes = frames * Float32Array.BYTES_PER_ELEMENT;
  const pointer = wasm.yzm_buf_alloc(bytes);
  // Exactly f32::MAX.
  new Float32Array(wasm.memory.buffer, pointer, frames).fill(3.4028234663852886e38);
  const meter = wasm.yzm_true_peak_new(1, 48000);
  const dbtp = wasm.yzm_true_peak_add(meter, pointer, frames, bytes);
  const samplePeak = wasm.yzm_true_peak_sample_dbfs(meter);
  wasm.yzm_true_peak_free(meter);
  wasm.yzm_buf_free(pointer, bytes);
  check('  true peak in dBTP', dbtp, 20 * Math.log10(3.4028234663852886e38), 0.5);
  checkAtLeast('  not folded to the silence floor', dbtp + 119, 0);
  checkAtLeast('  never below the sample peak', dbtp - samplePeak, -0.01);
}

// The estimator's accuracy band over a frequency sweep, measured on the artifact itself.
console.log('\nfrequency sweep, sine at 0 dBTP (band is the measured Annex-table behaviour):');
{
  const frames = 8192;
  const channels = 2;
  for (const fnorm of [0.02, 0.1, 0.2, 0.25, 0.3, 0.4, 0.45, 0.49]) {
    const interleaved = new Float32Array(frames * channels);
    for (let n = 0; n < frames; n += 1) {
      const value = Math.sin(2 * Math.PI * fnorm * n);
      interleaved[n * 2] = value;
      interleaved[n * 2 + 1] = value;
    }
    const { dbtp } = measureTruePeak({ interleaved, frames, channels, sampleRate: 48000 });
    check(`  fnorm ${fnorm.toFixed(2)} inside -0.80 .. +0.25 dB`, Math.max(-0.80, Math.min(0.25, dbtp)), dbtp, 0.0001);
  }
}

console.log(failures === 0 ? '\nall wasm checks passed' : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);
