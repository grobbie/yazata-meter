// The meter model and the session binding, against Luna.MockEngine: no LUNA needed. `npm test`.
// tests/setup.ts defines the Luna global that src/ reads.
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadCore, type MeterCore } from '../src/core/core';
import {
  attachMasterMeter,
  loadCalibration,
  MeterModel,
  saveCalibration,
  scaleMarkGeometry,
  type MeterReading,
} from '../src/logic';

const wasmBytes = readFileSync(new URL('../yazata_meter_core.wasm', import.meta.url));

let core: MeterCore;

beforeAll(async () => {
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength),
  })) as unknown as typeof fetch;
  core = (await loadCore()).core;
});

/** The percent the engine publishes for a level, so tests speak in dBFS. */
const percentFor = (dbfs: number): number => core.dbfsToMeterPercent(dbfs);

/**
 * One engine push at a given time, the way `onChange` would deliver it as time passes. Time is
 * explicit because the movement is advanced by real elapsed time, not by push count.
 */
const push = (model: MeterModel, dbfs: number, atMs: number, streams = 2): MeterReading => {
  const values = Array.from({ length: streams }, () => percentFor(dbfs));
  return model.update(values, values, Array.from({ length: streams }, () => 0), atMs);
};

async function connected() {
  const engine = new Luna.MockEngine();
  engine.addSession('abc', { name: 'Demo', tracks: ['Vocal', 'Bass'] });
  await engine.settled();
  const luna = await Luna.connect({ port_: engine.port() });
  const session = await luna.session();
  return { engine, luna, session };
}

describe('the meter model', () => {
  it('maps the percents Gate 0 measured for known levels', () => {
    const model = new MeterModel(core, -18);
    // Percent values exactly as LUNA 3.1.3 published them for steady tones.
    const measured: Array<[number, number]> = [
      [0.454545, -18],
      [0.818182, -6],
      [0.969697, -1],
      [0.363636, -21],
      [0.272727, -27],
      [0.181818, -36],
      [0.090909, -46],
      [0.145455, -40],
    ];
    for (const [percent, dbfs] of measured) {
      const reading = model.update([percent, percent], [percent, percent], [0, 0]);
      expect(reading.channels[0]?.levelDbfs).toBeCloseTo(dbfs, 1);
    }
  });

  it('agrees with LUNA about stacking in silence: an empty bar is silence', () => {
    const model = new MeterModel(core, -18);
    const reading = model.update([0, 0], [0, 0], [0, 0]);
    expect(reading.channels[0]?.levelDbfs).toBe(Number.NEGATIVE_INFINITY);
    expect(reading.over).toBe(false);
  });

  it('reaches 99% of a step in nine pushes at 30 Hz, like a VU movement', () => {
    const model = new MeterModel(core, -18);
    const step = 1000 / 30;
    let reading = push(model, -18, 0);
    for (let index = 1; index < 9; index += 1) {
      reading = push(model, -18, index * step);
    }
    // Nine pushes 33 ms apart is 300 ms; a VU meter's needle should be at 0 VU (-0.09 dB short).
    expect(reading.channels[0]?.vuDb ?? 0).toBeGreaterThan(-0.2);
    expect(reading.channels[0]?.vuDb ?? -1).toBeLessThan(0.05);
  });

  it('is unmoved by nine pushes that arrive at the same instant', () => {
    // Time, not push count, drives the movement: a burst of pushes with no elapsed time between
    // them must not pump the needle up.
    const model = new MeterModel(core, -18);
    let reading = push(model, -18, 0);
    for (let index = 0; index < 8; index += 1) {
      reading = push(model, -18, 0);
    }
    expect(reading.channels[0]?.vuDb ?? -1).toBeLessThan(-2);
  });

  it('lets the needle fall once the engine goes quiet', () => {
    // LUNA sends nothing at all in silence, so a movement advanced only by pushes would freeze
    // at its last reading. This is the frame loop's `tick` doing the falling.
    const model = new MeterModel(core, -18);
    let reading = push(model, -18, 0);
    for (let index = 1; index <= 9; index += 1) {
      reading = push(model, -18, index * (1000 / 30));
    }
    expect(reading.channels[0]?.vuDb ?? 0).toBeGreaterThan(-0.2);

    // While pushes are still arriving, tick has nothing to do.
    expect(model.tick(320)).toBeUndefined();
    // Once they stop, each tick advances the movement toward silence.
    const falling = model.tick(700);
    expect(falling?.channels[0]?.vuDb ?? -1).toBeLessThan(-4);
    expect(falling?.peakDbfs).toBe(Number.NEGATIVE_INFINITY);
    expect(falling?.channels[0]?.levelDbfs).toBe(Number.NEGATIVE_INFINITY);
    // The hold survives the fall: that is the point of a hold.
    expect(falling?.holdDbfs).toBeCloseTo(-18, 1);
    // And repeated ticks bring it to rest, where the loop stops asking.
    let last = falling;
    for (let at = 700; at < 3000; at += 33) last = model.tick(at);
    expect(last?.channels[0]?.vuDb ?? 0).toBeLessThan(-35);
    expect(model.atRest).toBe(true);
  });

  it('puts the needle where the calibration says', () => {
    const model = new MeterModel(core, -18);
    const step = 1000 / 30;
    let reading = push(model, -6, 0);
    for (let index = 1; index <= 30; index += 1) {
      reading = push(model, -6, index * step);
    }
    // -6 dBFS against a -18 dBFS reference is +12 VU.
    expect(reading.channels[0]?.vuDb).toBeCloseTo(12, 1);
    // And the needle sits at the top of the arc, since +12 VU is well past the scale's end.
    expect(reading.channels[0]?.needleDeg ?? 0).toBeGreaterThan(40);
  });

  it('holds the highest level, and a drop does not lower it', () => {
    const model = new MeterModel(core, -18);
    const step = 1000 / 30;
    push(model, -18, 0);
    push(model, -18, step);
    const held = push(model, -48, 2 * step);
    expect(held.holdDbfs).toBeCloseTo(-18, 1);
    expect(held.peakDbfs).toBeCloseTo(-48, 1);
  });

  it('treats the bottom of the bar as silence, because that is what LUNA shows', () => {
    const model = new MeterModel(core, -18);
    // -60 dBFS lands exactly on the empty-bar breakpoint: the ruler cannot distinguish it from
    // silence, so neither does the Add-On. Documented in docs/gate0-meter-scale.md.
    expect(percentFor(-60)).toBe(0);
    const reading = push(model, -60, 0);
    expect(reading.channels[0]?.levelDbfs).toBe(Number.NEGATIVE_INFINITY);
    expect(reading.peakDbfs).toBe(Number.NEGATIVE_INFINITY);
    // One step up, the bar has something to show and the reading is a real level.
    expect(percentFor(-59)).toBeGreaterThan(0);
    expect(push(model, -59, 1000 / 30).peakDbfs).toBeCloseTo(-59, 1);
  });

  it('resets the hold and the clip latch together', () => {
    const model = new MeterModel(core, -18);
    const step = 1000 / 30;
    expect(model.update([percentFor(-18), 0], [percentFor(-18), 0], [0, 0], 0).clipped).toBe(false);
    expect(model.update([percentFor(-1), 0], [percentFor(-1), 0], [1, 0], step).clipped).toBe(true);
    model.reset();
    const after = model.update([0, 0], [0, 0], [0, 0], 2 * step);
    expect(after.clipped).toBe(false);
    expect(after.holdDbfs).toBe(Number.NEGATIVE_INFINITY);
  });

  it('clamps the calibration in the core, not just in the UI', () => {
    const model = new MeterModel(core, -99);
    expect(model.calibrationDbfs).toBe(-22);
    expect(model.setCalibration(-11.5)).toBe(-11.5);
    expect(model.setCalibration(20)).toBe(-10);
    expect(model.setCalibration(Number.NaN)).toBe(-18);
  });

  it('exposes the VU scale as geometry for the face', () => {
    const marks = scaleMarkGeometry(core);
    expect(marks.map((m) => m.vu)).toEqual([-20, -10, -7, -5, -3, -2, -1, 0, 1, 2, 3]);
    expect(marks[0]?.inRed).toBe(false);
    expect(marks.at(-1)?.inRed).toBe(true);
    // Monotonic along the arc, which is what makes the numerals land in order.
    const deflections = marks.map((m) => m.deflection);
    expect([...deflections].sort((a, b) => a - b)).toEqual(deflections);
  });

  it('holds the measured true peak and reports it as TP', () => {
    const model = new MeterModel(core, -18);
    expect(model.hasTruePeak).toBe(false);
    expect(model.displayMode).toBe('peak');

    push(model, -18, 0);
    model.setTruePeak(-6.2);
    // Measuring switches the readout to TP: that is what the user just asked to see.
    expect(model.displayMode).toBe('truepeak');
    expect(model.displayDbfs).toBeCloseTo(-6.2, 6);

    // A quieter measurement must not lower the hold...
    model.setTruePeak(-14.9);
    expect(model.truePeakDbfs).toBeCloseTo(-6.2, 6);
    // ...and a louder one raises it.
    model.setTruePeak(-0.4);
    expect(model.truePeakDbfs).toBeCloseTo(-0.4, 6);
  });

  it('clears the true peak with the same reset as the peak hold', () => {
    const model = new MeterModel(core, -18);
    model.setTruePeak(-3.3);
    push(model, -18, 0);
    model.reset();
    expect(model.hasTruePeak).toBe(false);
    expect(model.displayDbfs).toBe(Number.NEGATIVE_INFINITY);
  });

  it('ignores a measurement that is not a number', () => {
    const model = new MeterModel(core, -18);
    model.setTruePeak(Number.NEGATIVE_INFINITY);
    model.setTruePeak(Number.NaN);
    expect(model.hasTruePeak).toBe(false);
    expect(model.displayMode).toBe('peak');
  });

  it('falls back to the live hold when TP is chosen but nothing is measured', () => {
    const model = new MeterModel(core, -18);
    push(model, -18, 0);
    model.setMode('truepeak');
    // Better to show the peak the panel does have than a blank display, and the hint line says
    // which of the two is on screen.
    expect(model.displayDbfs).toBeCloseTo(-18, 1);
  });
});

describe('the session binding', () => {
  it('follows the master bus meter', async () => {
    const { engine, luna, session } = await connected();
    const model = new MeterModel(core, -18);
    const received: MeterReading[] = [];
    const release = await attachMasterMeter(session, model, (reading) => received.push(reading));

    const meterPath = session.master?.meter.path;
    expect(meterPath).toBeTruthy();
    engine.setValue(meterPath ?? '', 'level', [percentFor(-18), percentFor(-18)]);
    engine.setValue(meterPath ?? '', 'peak', [percentFor(-18), percentFor(-18)]);
    await engine.settled();
    await luna.settled();

    expect(received.length).toBeGreaterThan(0);
    expect(received.at(-1)?.channels.length).toBe(2);
    expect(received.at(-1)?.channels[0]?.levelDbfs).toBeCloseTo(-18, 1);

    // Releasing must stop the pushes: a subscription left behind keeps drawing frames.
    release();
    const beforeRelease = received.length;
    engine.setValue(meterPath ?? '', 'level', [percentFor(-6), percentFor(-6)]);
    await engine.settled();
    await luna.settled();
    expect(received.length).toBe(beforeRelease);
  });

  it('keeps the calibration in storage across runs', async () => {
    const { luna } = await connected();
    // Nothing stored yet: the default.
    expect(await loadCalibration(luna, core)).toBe(core.defaultCalibrationDbfs);
    await saveCalibration(luna, -14);
    expect(await loadCalibration(luna, core)).toBe(-14);
    // A value outside the range is clamped on the way back in, wherever it came from.
    await saveCalibration(luna, -99);
    expect(await loadCalibration(luna, core)).toBe(-22);
  });
});
