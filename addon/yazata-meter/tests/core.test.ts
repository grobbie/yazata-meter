// The DSP core: loading the Rust artifact, and proving the TypeScript fallback is faithful.
//
// `npm test` runs these in node, which can compile the same wasm module LUNA's web view loads.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadCore } from '../src/core/core';

const wasmBytes = readFileSync(new URL('../yazata_meter_core.wasm', import.meta.url));

/** A fetch that answers with `bytes`, or with a status when `status` is not 200. */
function stubFetch(bytes: ArrayBuffer | null, status = 200, body = 'ok'): void {
  globalThis.fetch = (async () =>
    bytes
      ? { ok: true, status, arrayBuffer: async () => bytes }
      : { ok: false, status, arrayBuffer: async () => new ArrayBuffer(0) }) as unknown as typeof fetch;
}

describe('the core', () => {
  it('loads the Rust core from the wasm artifact', async () => {
    stubFetch(wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength));
    const load = await loadCore();
    expect(load.source).toBe('wasm');
    expect(load.core.abiVersion).toBe(2);
    // The artifact's own numbers, against Gate 0's measurement of LUNA 3.1.3.
    expect(load.core.meterPercentToDbfs(0.454545)).toBeCloseTo(-18, 2);
    expect(load.core.dbfsToMeterPercent(-18)).toBeCloseTo(0.454545, 5);
  });

  it('falls back to TypeScript when the artifact is missing', async () => {
    stubFetch(null, 404);
    const load = await loadCore();
    expect(load.source).toBe('typescript');
    expect(load.detail).toContain('404');
    expect(load.core.meterPercentToDbfs(0.454545)).toBeCloseTo(-18, 2);
  });

  it('falls back to TypeScript when the bytes are not a module', async () => {
    const junk = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
    stubFetch(junk);
    const load = await loadCore();
    expect(load.source).toBe('typescript');
    expect(load.core.defaultCalibrationDbfs).toBe(-18);
  });

  it('the fallback agrees with the Rust core across the whole scale', async () => {
    stubFetch(wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength));
    const wasm = (await loadCore()).core;
    stubFetch(null, 500);
    const fallback = (await loadCore()).core;

    // The ruler, including both sides of every breakpoint and above full scale.
    for (let percent = 0; percent <= 1.2; percent += 0.0005) {
      const a = wasm.meterPercentToDbfs(percent);
      const b = fallback.meterPercentToDbfs(percent);
      if (!Number.isFinite(a) && !Number.isFinite(b)) continue;
      expect(Math.abs(a - b)).toBeLessThan(0.02);
    }
    for (const dbfs of [-80, -61, -60, -59, -46, -36, -27, -21, -20, -18, -6, 0, 3]) {
      expect(wasm.dbfsToMeterPercent(dbfs)).toBeCloseTo(fallback.dbfsToMeterPercent(dbfs), 6);
    }
    // The movement and the scale marks.
    for (let vu = -25; vu <= 6; vu += 0.25) {
      expect(wasm.needleDeg(vu)).toBeCloseTo(fallback.needleDeg(vu), 4);
      expect(wasm.deflection(vu)).toBeCloseTo(fallback.deflection(vu), 6);
    }
    expect(fallback.scaleMarks).toEqual([...wasm.scaleMarks]);
    expect(fallback.redBand).toEqual({ ...wasm.redBand });
    expect(fallback.arcUnitsAtZeroVu).toBeCloseTo(wasm.arcUnitsAtZeroVu, 6);
    expect(fallback.vuTauMs).toBeCloseTo(wasm.vuTauMs, 3);
    expect(fallback.vuIntegrationMs).toBe(wasm.vuIntegrationMs);
    // The calibration clamp, including hostile input.
    for (const value of [-99, -22, -18, -10, 0, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(fallback.clampCalibrationDbfs(value)).toBeCloseTo(wasm.clampCalibrationDbfs(value), 6);
    }
  });

  it('the fallback VU movement tracks the Rust one', async () => {
    stubFetch(wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength));
    const wasm = (await loadCore()).core;
    stubFetch(null, 503);
    const fallback = (await loadCore()).core;

    const a = wasm.createVuBank(2, 1000 / 30);
    const b = fallback.createVuBank(2, 1000 / 30);
    // A step, a hold and a release, at irregular intervals to exercise the time argument.
    const sequence: Array<[number, number]> = [
      [1, 0],
      [1, 20],
      [1, 33.333],
      [1, 50],
      [1, 33.333],
      [1, 5],
      [1, 33.333],
      [1, 33.333],
      [1, 33.333],
      [0.5, 33.333],
      [0.5, 100],
      [0, 33.333],
      [0, 300],
      [0, 33.333],
      [0, 0],
    ];
    for (const [level, dt] of sequence) {
      expect(b.step(0, level, dt)).toBeCloseTo(a.step(0, level, dt), 4);
    }
    expect(b.dbfs(0)).toBeCloseTo(a.dbfs(0), 3);
    a.dispose();
    b.dispose();
  });

  it('the true-peak scanner is wasm-only, on purpose', async () => {
    stubFetch(null, 500);
    const fallback = (await loadCore()).core;
    // A second true-peak implementation would be a second thing to verify, and the scan is an
    // offline convenience: without the artifact the panel says so instead of guessing.
    expect(() => fallback.createTruePeakMeter(2, 48000)).toThrow(/wasm/);
  });
});
