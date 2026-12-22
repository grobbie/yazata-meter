/**
 * Measures a render the engine actually produced, with the Add-On's own reader and core.
 *
 *   node --experimental-strip-types tools/gate3-scan-measure.mjs [path.wav]
 *
 * The page's final step — reading the render over `ua-content://` — cannot be exercised outside
 * LUNA, because that URL scheme is registered inside LUNA's own web view. Everything either side
 * of it can be, and is:
 *
 *   * the render is produced by the real engine (`SCAN TRUE PK` in the panel, or `bounceMain`)
 *   * it is parsed by the Add-On's own WAV reader
 *   * it is measured by the Add-On's own wasm core
 *   * the number is compared against ffmpeg's independent ebur128 true-peak filter
 *
 * So this proves the sample-exact half of the true-peak path on real engine output, and leaves
 * only the browser's fetch of a served file to be confirmed inside LUNA.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

// The Add-On's own modules, imported as TypeScript: node strips the types, so the reader and the
// core shim under test are literally the ones the page runs.
const { decodeWav } = await import(pathToFileURL(join(root, 'addon', 'yazata-meter', 'src', 'wav.ts')).href);

function findRender() {
  const given = process.argv[2];
  if (given) return given;
  const candidates = readdirSync('/tmp')
    .filter((name) => name.startsWith('yzm-truepeak-scan-') && name.endsWith('.wav'))
    .map((name) => join('/tmp', name));
  if (!candidates.length) return undefined;
  // The most recent one, which is the last scan that ran.
  return candidates.sort().at(-1);
}

function ffmpegTruePeak(path) {
  // ffmpeg writes its whole report to *stderr*, and prefixes each line with the filter, so both
  // streams are read and the two lines are matched with a tolerant expression.
  const result = spawnSync(
    '/opt/homebrew/bin/ffmpeg',
    ['-hide_banner', '-nostats', '-i', path, '-af', 'ebur128=peak=true', '-f', 'null', '-'],
    { encoding: 'utf8' },
  );
  const text = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const match = text.match(/True peak:[\s\S]{0,400}?Peak:\s*(-?[\d.]+)\s*dBFS/);
  if (!match) {
    console.log(`ffmpeg reported no true peak (exit ${result.status}); last line: ${text.trim().split('\n').at(-1) ?? ''}`);
    return undefined;
  }
  return Number(match[1]);
}

const path = findRender();
if (!path || !existsSync(path)) {
  console.log('no scan render found; run a scan in the panel first, or pass a path');
  process.exit(1);
}

const bytes = readFileSync(path);
console.log(`render       ${path}  (${bytes.length} bytes)`);
const audio = decodeWav(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
console.log(`decoded      ${audio.format}, ${audio.channels}ch, ${audio.sampleRate} Hz, ${audio.frames} frames (${(audio.frames / audio.sampleRate).toFixed(2)} s)`);

// The Add-On's core, loaded from the artifact the page loads.
const wasmBytes = readFileSync(join(root, 'addon', 'yazata-meter', 'yazata_meter_core.wasm'));
const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const wasm = instance.exports;
const meter = wasm.yzm_true_peak_new(audio.channels, audio.sampleRate);
const BLOCK = 8192;
for (let start = 0; start < audio.frames; start += BLOCK) {
  const frames = Math.min(BLOCK, audio.frames - start);
  const slice = audio.samples.subarray(start * audio.channels, (start + frames) * audio.channels);
  const pointer = wasm.yzm_buf_alloc(slice.length * 4);
  new Float32Array(wasm.memory.buffer, pointer, slice.length).set(slice);
  wasm.yzm_true_peak_add(meter, pointer, frames, slice.length * 4);
  wasm.yzm_buf_free(pointer, slice.length * 4);
}
const dbtp = wasm.yzm_true_peak_dbtp(meter);
const sampleDbfs = wasm.yzm_true_peak_sample_dbfs(meter);
const oversampled = wasm.yzm_true_peak_oversampled(meter) === 1;
wasm.yzm_true_peak_free(meter);

const ffmpeg = ffmpegTruePeak(path);
console.log(`\nAdd-On core  true peak ${dbtp.toFixed(3)} dBTP   (sample peak ${sampleDbfs.toFixed(3)} dBFS, oversampled: ${oversampled})`);
console.log(`ffmpeg       true peak ${ffmpeg === undefined ? 'not reported' : `${ffmpeg.toFixed(3)} dBTP`}`);
if (ffmpeg !== undefined) {
  console.log(`difference   ${(dbtp - ffmpeg).toFixed(3)} dB`);
}
const ok = Number.isFinite(dbtp) && dbtp >= sampleDbfs - 1e-6 && ffmpeg !== undefined && Math.abs(dbtp - ffmpeg) < 1.5;
console.log(
  ffmpeg === undefined
    ? '\nINCONCLUSIVE: ffmpeg reported no true peak, so there is nothing to compare against'
    : ok
      ? "\nPASS: the engine's render measured by the Add-On's own reader and core, agreeing with ffmpeg"
      : '\nFAIL: the measurement disagrees',
);
process.exit(ok ? 0 : 1);
