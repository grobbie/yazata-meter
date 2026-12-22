// VU calibration: references other than the -18 dBFS default.
//
// The calibration decides where 0 VU sits, so it changes the needle and nothing else. These tests
// hold the whole supported range to that: every reference puts 0 VU on the 0 mark, every reference
// reads the level as a difference from itself, the reference survives a reload, and it never
// touches the peak holds or the measured true peak.
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadCore, type MeterCore } from '../src/core/core';
import { loadCalibration, MeterModel, saveCalibration } from '../src/logic';

const wasmBytes = readFileSync(new URL('../yazata_meter_core.wasm', import.meta.url));

/** Every reference the Add-On offers, plus the ends of the range and an interior value. */
const REFERENCES = [-10, -12, -14, -16, -18, -20, -22];
const STEP_MS = 1000 / 30;

let core: MeterCore;

beforeAll(async () => {
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength),
  })) as unknown as typeof fetch;
  core = (await loadCore()).core;
});

/** Runs a steady tone into a model until its movement has settled. */
function settled(model: MeterModel, dbfs: number, pushes = 30) {
  const percent = core.dbfsToMeterPercent(dbfs);
  let reading = model.update([percent, percent], [percent, percent], [0, 0], 0);
  for (let push = 1; push <= pushes; push += 1) {
    reading = model.update([percent, percent], [percent, percent], [0, 0], push * STEP_MS);
  }
  return reading;
}

/** A stand-in for the Add-On's storage, so persistence can be tested without an engine. */
function fakeStorage() {
  const entries = new Map<string, unknown>();
  const luna = {
    storage: {
      context: (id: string) => ({
        get: async (key: string) => entries.get(`${id}:${key}`),
        set: async (key: string, value: unknown) => {
          entries.set(`${id}:${key}`, value);
        },
      }),
    },
  } as unknown as Luna.Client;
  return { luna, entries };
}

describe('the VU calibration', () => {
  it('offers -10 to -22 dBFS, defaulting to -18', () => {
    // Named by value, not by strictness: -22 is the lowest reference and so the minimum, -10 the
    // highest and so the maximum. The panel's slider is bound to the same two numbers.
    expect(core.defaultCalibrationDbfs).toBe(-18);
    expect(core.minCalibrationDbfs).toBe(-22);
    expect(core.maxCalibrationDbfs).toBe(-10);
  });

  it('puts 0 VU on the 0 mark at every reference', () => {
    for (const reference of REFERENCES) {
      // Exactly, at the core: a tone at the reference reads 0 VU and the needle sits on the mark.
      expect(core.vuDb(reference, reference), `reference ${reference}`).toBeCloseTo(0, 6);
      expect(core.needleDeg(0)).toBeCloseTo(18, 6);
      expect(core.deflection(0)).toBeCloseTo(0.7, 6);

      // And through the model, once its movement has settled onto the tone.
      const model = new MeterModel(core, reference);
      expect(model.calibrationDbfs).toBe(reference);
      const reading = settled(model, reference);
      expect(reading.channels[0]?.vuDb ?? 1, `reference ${reference}`).toBeCloseTo(0, 1);
      expect(reading.channels[0]?.needleDeg ?? 0, `reference ${reference}`).toBeCloseTo(18, 1);
    }
  });

  it('reads every level as a difference from the reference', () => {
    for (const reference of REFERENCES) {
      expect(core.vuDb(reference + 6, reference), `+6 at ${reference}`).toBeCloseTo(6, 6);
      expect(core.vuDb(reference - 6, reference), `-6 at ${reference}`).toBeCloseTo(-6, 6);
      expect(core.vuDb(reference - 12, reference), `-12 at ${reference}`).toBeCloseTo(-12, 6);
      // 6 dB over the reference is past the top of the scale, so the needle pins there.
      expect(core.deflection(6)).toBe(1);
      expect(core.needleDeg(6)).toBeCloseTo(45, 6);

      const model = new MeterModel(core, reference);
      const quieter = settled(model, reference - 6);
      expect(quieter.channels[0]?.vuDb ?? 0, `-6 VU at ${reference}`).toBeCloseTo(-6, 1);
    }
  });

  it('clamps a reference outside the range, at both ends and for nonsense', () => {
    expect(core.clampCalibrationDbfs(-99)).toBe(-22);
    expect(core.clampCalibrationDbfs(0)).toBe(-10);
    expect(core.clampCalibrationDbfs(Number.NaN)).toBe(-18);
    // The model clamps too, so a reference cannot enter through the API either.
    expect(new MeterModel(core, -40).calibrationDbfs).toBe(-22);
    expect(new MeterModel(core, 20).calibrationDbfs).toBe(-10);
  });

  it('keeps a non-default reference across a reload', async () => {
    const { luna } = fakeStorage();
    // Nothing stored: the default.
    expect(await loadCalibration(luna, core)).toBe(-18);
    for (const reference of [-10, -14, -22]) {
      await saveCalibration(luna, reference);
      expect(await loadCalibration(luna, core)).toBe(reference);
    }
    // A value that reached storage out of range is clamped on the way back in.
    await saveCalibration(luna, -99);
    expect(await loadCalibration(luna, core)).toBe(-22);
    await saveCalibration(luna, 3);
    expect(await loadCalibration(luna, core)).toBe(-10);
    // And a stored value of the wrong type falls back to the default rather than throwing.
    const { luna: other, entries } = fakeStorage();
    entries.set(`${'com.grobbie.yazatameter'}:calibrationDbfs`, 'loud');
    expect(await loadCalibration(other, core)).toBe(-18);
  });

  it('moves the needle without touching what the meter holds', () => {
    // The holds are measurements of the signal; the reference only decides how the VU reads it.
    const model = new MeterModel(core, -18);
    const before = settled(model, -6);
    const heldLevel = before.holdDbfs;
    const heldPeak = before.peakDbfs;
    model.setTruePeak(-1.25);

    model.setCalibration(-10);
    expect(model.calibrationDbfs).toBe(-10);

    const after = settled(model, -6);
    // Same measurement...
    expect(after.holdDbfs).toBeCloseTo(heldLevel, 6);
    expect(after.peakDbfs).toBeCloseTo(heldPeak, 6);
    expect(model.truePeakDbfs).toBeCloseTo(-1.25, 6);
    // ...different reading. -6 dBFS against a -10 reference is +4 VU, not +12.
    expect(after.channels[0]?.vuDb ?? 0).toBeCloseTo(4, 1);
  });

  it('reads the same signal differently under each reference, which is the point of one', () => {
    const percent = core.dbfsToMeterPercent(-16.6);
    const readings = REFERENCES.map((reference) => {
      const model = new MeterModel(core, reference);
      let reading = model.update([percent, percent], [percent, percent], [0, 0], 0);
      for (let push = 1; push <= 30; push += 1) {
        reading = model.update([percent, percent], [percent, percent], [0, 0], push * STEP_MS);
      }
      return reading.channels[0]?.vuDb ?? Number.NaN;
    });
    // -16.6 dBFS is +1.4 VU against a -18 reference, -6.6 against -10, and +5.4 against -22.
    expect(readings[0]).toBeCloseTo(-6.6, 1);
    expect(readings[REFERENCES.indexOf(-18)]).toBeCloseTo(1.4, 1);
    expect(readings.at(-1)).toBeCloseTo(5.4, 1);
    // Monotonic: a stricter reference reads the same signal higher.
    const sorted = [...readings].sort((a, b) => a - b);
    expect(readings).toEqual(sorted);
  });
});
