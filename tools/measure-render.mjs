/**
 * Measures a scan render with the same core the panel uses.
 *
 *   node tools/measure-render.mjs [path/to/render.wav]
 *
 * The point is independent verification: the panel's true-peak figure comes from a render the scan
 * wrote to /tmp, and that file can be measured here, outside LUNA, through the same wasm artifact
 * and the same code path. If this number and the panel's disagree, something is wrong with the
 * panel's plumbing rather than with the measurement — and if the file is absent or malformed, the
 * scan never really rendered, whatever its status line said.
 *
 * Defaults to the most recent `/tmp/yzm-truepeak-scan-*.wav`.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const here = new URL('.', import.meta.url).pathname;

function latestScanRender() {
  const candidates = readdirSync('/tmp')
    .filter((name) => name.startsWith('yzm-truepeak-scan-') && name.endsWith('.wav'))
    .map((name) => join('/tmp', name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (candidates.length === 0) throw new Error('no scan render in /tmp — nothing has been scanned');
  return candidates[0];
}

/** Reads a WAV, reporting exactly what the header claims rather than assuming 32-bit float. */
function readWav(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, false) !== 0x52494646) throw new Error('not a RIFF file');
  let offset = 12;
  let format = 0;
  let formatSize = 0;
  let formatOffset = 0;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let dataOffset = 0;
  let dataLength = 0;
  const chunks = [];
  while (offset + 8 <= bytes.byteLength) {
    const id = String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3),
    );
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    chunks.push(`${id}(${size})`);
    if (id === 'fmt ') {
      format = view.getUint16(body, true);
      formatSize = size;
      formatOffset = body;
      channels = view.getUint16(body + 2, true);
      sampleRate = view.getUint32(body + 4, true);
      bits = view.getUint16(body + 14, true);
    } else if (id === 'data') {
      dataOffset = body;
      dataLength = size;
    }
    offset = body + size + (size % 2);
  }
  // 0xFFFE is WAVE_FORMAT_EXTENSIBLE: the real format sits in the sub-format field 24 bytes into
  // the chunk, which is what LUNA writes (extensible, with an IEEE-float sub-format). The page's
  // reader unwraps it the same way, and a reader that refused it would reject every render LUNA
  // produces — which is how this was found: by measuring a real render rather than a fixture.
  const declared = format;
  const effective = format === 0xfffe && formatSize >= 40 ? view.getUint16(formatOffset + 24, true) : format;
  format = effective;
  const bytesPerSample = bits / 8;
  const frames = Math.floor(dataLength / (bytesPerSample * channels));
  const interleaved = new Float32Array(frames * channels);
  for (let index = 0; index < interleaved.length; index += 1) {
    if (format === 3 && bits === 32) {
      interleaved[index] = view.getFloat32(dataOffset + index * 4, true);
    } else if (format === 1 && bits === 16) {
      interleaved[index] = view.getInt16(dataOffset + index * 2, true) / 32768;
    } else if (format === 1 && bits === 24) {
      const base = dataOffset + index * 3;
      const raw = view.getUint8(base) | (view.getUint8(base + 1) << 8) | (view.getInt8(base + 2) << 16);
      interleaved[index] = raw / 8_388_608;
    } else if (format === 1 && bits === 32) {
      interleaved[index] = view.getInt32(dataOffset + index * 4, true) / 2_147_483_648;
    } else {
      throw new Error(`unsupported WAV: format ${format}, ${bits} bit`);
    }
  }
  const totalSamples = interleaved.length;
  const meanSquare =
    totalSamples === 0 ? 0 : interleaved.reduce((sum, value) => sum + value * value, 0) / totalSamples;
  return {
    chunks,
    format,
    channels,
    sampleRate,
    bits,
    frames,
    interleaved,
    rmsDbfs: 20 * Math.log10(Math.max(Math.sqrt(meanSquare), 1e-12)),
  };
}

const path = process.argv[2] ?? latestScanRender();
const bytes = readFileSync(path);
const wav = readWav(bytes);

const wasmBytes = readFileSync(join(here, '..', 'addon', 'yazata-meter', 'yazata_meter_core.wasm'));
const instance = await WebAssembly.instantiate(await WebAssembly.compile(wasmBytes), {});
const wasm = instance.exports;

const transferBytes = wav.interleaved.length * 4;
const pointer = wasm.yzm_buf_alloc(transferBytes);
new Float32Array(wasm.memory.buffer, pointer, wav.interleaved.length).set(wav.interleaved);
const meter = wasm.yzm_true_peak_new(wav.channels, wav.sampleRate);
const dbtp = wasm.yzm_true_peak_add(meter, pointer, wav.frames, transferBytes);
const sampleDbfs = wasm.yzm_true_peak_sample_dbfs(meter);
const oversampled = wasm.yzm_true_peak_oversampled(meter);
wasm.yzm_true_peak_free(meter);
wasm.yzm_buf_free(pointer, transferBytes);

const stats = statSync(path);
console.log(`file            ${path}`);
console.log(`written         ${stats.mtime.toISOString()}  (${stats.size} bytes)`);
console.log(`chunks          ${wav.chunks.join(' ')}`);
console.log(`format          ${wav.format === 3 ? 'float' : 'int'} ${wav.bits}-bit, ${wav.channels} channels`);
console.log(`rate            ${wav.sampleRate} Hz`);
console.log(`frames          ${wav.frames}  (${(wav.frames / wav.sampleRate).toFixed(3)} s)`);
console.log(`rms             ${wav.rmsDbfs.toFixed(2)} dBFS`);
console.log(`sample peak     ${sampleDbfs.toFixed(2)} dBFS`);
console.log(`true peak       ${dbtp.toFixed(2)} dBTP   ${oversampled ? '(oversampled 4x)' : '(no oversampling needed)'}`);
console.log(`peak excess     ${(dbtp - sampleDbfs).toFixed(2)} dB above the sample peak`);
