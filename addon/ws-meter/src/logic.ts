// WS Meter: the meter model. No DOM here, so tests exercise it against Luna.MockEngine.
//
// The chain, and why it is this chain:
//
//   engine percent  -> core.meterPercentToDbfs   (Gate 0's measured ruler)
//                   -> linear amplitude          (the movement is linear in voltage)
//                   -> core.createVuBank().step  (300 ms VU ballistics, tau = 65.144 ms)
//                   -> core.vuDb / core.needleDeg (0 VU at the user's calibration, 70% of the arc)
//
// `Luna` is the global the page loads from vendor/luna.global.js; do not import the SDK here.

import type { CoreLoad, MeterCore } from './core/core';

/** The Add-On's id: it names the page's storage on macOS and the storage context here. */
export const ADD_ON_ID = 'com.grobbie.wsmeter';

const CALIBRATION_KEY = 'calibrationDbfs';

/** LUNA pushes a meter about 30 times a second while playing (docs/DRAWING.md). */
export const METER_UPDATE_MS = 1000 / 30;

/**
 * How long without a push before the engine counts as silent. Pushes arrive about every 33 ms
 * while playing, so this rides out jitter — and beyond it the movement is allowed to fall.
 */
export const PUSH_STALE_MS = 150;

/** A monotonic clock the model can be driven by; tests pass their own times instead. */
const clockMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Below this, `Math.log10` would be doing arithmetic on noise. -120 dBFS. */
const DB_FLOOR = -120;

export interface ChannelReading {
  /** The needle's reading in dBFS, after ballistics. */
  vuDbfs: number;
  /** The same reading in VU, against the calibration. */
  vuDb: number;
  /** Needle angle in degrees, ready for a transform. */
  needleDeg: number;
  /** The engine's current level for this stream, in dBFS, before ballistics. */
  levelDbfs: number;
}

export interface MeterReading {
  /** One entry per stream: left and right on a stereo master. */
  channels: ChannelReading[];
  /** The highest level seen since the last reset, in dBFS. */
  holdDbfs: number;
  /** The highest level in this push, in dBFS. */
  peakDbfs: number;
  /** A clip flag has been seen since the last reset. */
  clipped: boolean;
  /** A stream is at or above 0 dBFS in this push. */
  over: boolean;
}

/**
 * What the readout and the ladder are showing.
 *
 * `peak` is `PK`: live, from LUNA's master meter. `truepeak` is `TP`: a measurement of a rendered
 * main bus, which is the only way an Add-On can know a true peak — no audio reaches the page. The
 * two are labelled differently on the panel on purpose: a sample peak must never be presented as
 * a true peak.
 */
export type MeterMode = 'peak' | 'truepeak';

/** Linear amplitude to dBFS, with the floor and the non-finite cases dealt with once. */
export function amplitudeToDbfs(amplitude: number): number {
  if (!Number.isFinite(amplitude) || amplitude <= 0) return Number.NEGATIVE_INFINITY;
  return Math.max(DB_FLOOR, 20 * Math.log10(amplitude));
}

/** dBFS to linear amplitude; -infinity means silence. */
export function dbfsToAmplitude(dbfs: number): number {
  if (!Number.isFinite(dbfs)) return 0;
  return 10 ** (dbfs / 20);
}

/**
 * The meter's state: ballistics, the held maximum, the clip latch and the calibration.
 *
 * The hold is ours, not the engine's. The engine's `peak` decays (measured: 0.5119 to 0.4976 over
 * three seconds of a steady tone), so it is not a latch and cannot be the thing a user resets.
 */
export class MeterModel {
  private readonly core: MeterCore;
  private readonly vu: ReturnType<MeterCore['createVuBank']>;
  private calibration: number;
  private hold = Number.NEGATIVE_INFINITY;
  /** The loudest true peak measured since the last reset, in dBTP. */
  private truePeakHold = Number.NEGATIVE_INFINITY;
  private mode: MeterMode = 'peak';
  private clipped = false;
  private channels = 0;
  /** Where each channel's movement is heading, as linear amplitude. */
  private targets: number[] = [0];
  /** The engine's own reading per stream, in dBFS, as of the last push. */
  private rawLevels: number[] = [Number.NEGATIVE_INFINITY];
  /** When the last engine push arrived, and when the movement last advanced. */
  private lastPushAt = Number.NEGATIVE_INFINITY;
  private lastStepAt = Number.NEGATIVE_INFINITY;

  constructor(core: MeterCore, calibrationDbfs: number) {
    this.core = core;
    this.calibration = core.clampCalibrationDbfs(calibrationDbfs);
    this.vu = core.createVuBank(8, METER_UPDATE_MS);
  }

  get calibrationDbfs(): number {
    return this.calibration;
  }

  /** Set the VU reference. Clamped in the core's range, not merely in the UI. */
  setCalibration(dbfs: number): number {
    this.calibration = this.core.clampCalibrationDbfs(dbfs);
    return this.calibration;
  }

  /** The engine's clip flag has to be seen at least once; 0/1 per stream. */
  private static isClipped(flags: readonly number[]): boolean {
    return flags.some((flag) => flag >= 0.5);
  }

  /**
   * Feed one meter push. `level` and `peak` are per-stream percents of LUNA's meter bar (the
   * engine's `units: "percent"`), `clip` is per-stream 0/1, and `atMs` is the push's time.
   *
   * The movement is advanced by the time since the previous advance, not by one fixed step per
   * push: LUNA's pushes are roughly 33 ms apart while playing but irregular, and it sends nothing
   * at all in silence.
   */
  update(
    level: readonly number[],
    peak: readonly number[],
    clip: readonly number[],
    atMs: number = clockMs(),
  ): MeterReading {
    const streams = Math.max(1, Math.min(8, level.length || peak.length || 1));
    this.channels = streams;

    let peakDbfs = Number.NEGATIVE_INFINITY;
    let over = false;
    this.targets = [];
    this.rawLevels = [];

    for (let index = 0; index < streams; index += 1) {
      const levelDbfs = this.core.meterPercentToDbfs(level[index] ?? 0);
      this.targets[index] = dbfsToAmplitude(levelDbfs);
      this.rawLevels[index] = levelDbfs;

      const streamPeak = this.core.meterPercentToDbfs(peak[index] ?? 0);
      if (streamPeak > peakDbfs) peakDbfs = streamPeak;
      if (levelDbfs > peakDbfs) peakDbfs = levelDbfs;
      if (levelDbfs >= 0) over = true;
    }

    this.lastPushAt = atMs;
    this.advance(atMs);

    if (peakDbfs > this.hold) this.hold = peakDbfs;
    if (MeterModel.isClipped(clip)) this.clipped = true;

    return this.snapshot(peakDbfs, over);
  }

  /**
   * Advance the movement with no new push. Returns `undefined` while pushes are still arriving,
   * and a reading once the engine has gone quiet — at which point the needle falls, because a
   * meter with no signal shows no signal rather than its last reading.
   */
  tick(atMs: number = clockMs()): MeterReading | undefined {
    if (atMs - this.lastPushAt < PUSH_STALE_MS) return undefined;
    this.targets = this.targets.map(() => 0);
    this.rawLevels = this.rawLevels.map(() => Number.NEGATIVE_INFINITY);
    this.advance(atMs);
    return this.snapshot(Number.NEGATIVE_INFINITY, false);
  }

  /** True while the engine is still pushing: the frame loop uses it to stop when all is quiet. */
  get isPushing(): boolean {
    return clockMs() - this.lastPushAt < PUSH_STALE_MS;
  }

  /** True when every needle has come to rest, so a frame loop can stop asking. */
  get atRest(): boolean {
    for (let index = 0; index < Math.max(1, this.channels); index += 1) {
      if (this.vu.dbfs(index) > -100) return false;
    }
    return true;
  }

  private advance(atMs: number): void {
    const dt = Number.isFinite(this.lastStepAt) ? atMs - this.lastStepAt : METER_UPDATE_MS;
    for (let index = 0; index < Math.max(1, this.channels); index += 1) {
      this.vu.step(index, this.targets[index] ?? 0, dt);
    }
    this.lastStepAt = atMs;
  }

  /** The needles' current positions as a reading, plus whatever the engine reported with it. */
  private snapshot(peakDbfs: number, over: boolean): MeterReading {
    const channels: ChannelReading[] = [];
    for (let index = 0; index < Math.max(1, this.channels); index += 1) {
      const smoothedDbfs = this.vu.dbfs(index);
      const vuDb = this.core.vuDb(smoothedDbfs, this.calibration);
      channels.push({
        vuDbfs: smoothedDbfs,
        vuDb,
        needleDeg: this.core.needleDeg(vuDb),
        levelDbfs: this.rawLevels[index] ?? Number.NEGATIVE_INFINITY,
      });
    }
    return { channels, holdDbfs: this.hold, peakDbfs, clipped: this.clipped, over };
  }

  /** A reading for a silent meter, so the panel has something to draw before the first push. */
  idle(): MeterReading {
    const channels: ChannelReading[] = [];
    for (let index = 0; index < Math.max(1, this.channels); index += 1) {
      channels.push({
        vuDbfs: Number.NEGATIVE_INFINITY,
        vuDb: Number.NEGATIVE_INFINITY,
        needleDeg: this.core.needleDeg(Number.NEGATIVE_INFINITY),
        levelDbfs: Number.NEGATIVE_INFINITY,
      });
    }
    return { channels, holdDbfs: this.hold, peakDbfs: Number.NEGATIVE_INFINITY, clipped: this.clipped, over: false };
  }

  /**
   * Clear the held maximum and the clip latch together: one control, one meaning. The measured
   * true peak is cleared with them, because it is a held maximum too.
   */
  reset(): void {
    this.hold = Number.NEGATIVE_INFINITY;
    this.clipped = false;
    this.truePeakHold = Number.NEGATIVE_INFINITY;
    this.vu.reset();
  }

  /** Record a measured true peak. The hold keeps the loudest measured since the last reset. */
  setTruePeak(dbtp: number): void {
    if (!Number.isFinite(dbtp)) return;
    if (dbtp > this.truePeakHold) this.truePeakHold = dbtp;
    this.mode = 'truepeak';
  }

  /** The loudest true peak measured since the last reset, in dBTP. */
  get truePeakDbfs(): number {
    return this.truePeakHold;
  }

  get hasTruePeak(): boolean {
    return Number.isFinite(this.truePeakHold);
  }

  get displayMode(): MeterMode {
    return this.mode;
  }

  setMode(mode: MeterMode): void {
    this.mode = mode;
  }

  /**
   * The number the readout shows. TP falls back to the live peak hold when nothing has been
   * measured yet, and the UI labels which one it is showing rather than leaving it ambiguous.
   */
  get displayDbfs(): number {
    return this.mode === 'truepeak' && this.hasTruePeak ? this.truePeakHold : this.hold;
  }

  /** Mark the hold from an offline scan, which measures a different thing but holds the same way. */
  holdAt(dbfs: number): void {
    if (Number.isFinite(dbfs) && dbfs > this.hold) this.hold = dbfs;
  }

  dispose(): void {
    this.vu.dispose();
  }
}

/**
 * Subscribe to a session's master bus meter.
 *
 * Resolves to the release function, or rejects when the session has no master bus. The meter is
 * only subscribed while this is held: LUNA stops sending a meter nothing listens to, and a
 * subscription left behind by a stale session would keep drawing pushes nobody wants.
 */
export async function attachMasterMeter(
  session: Luna.Session,
  model: MeterModel,
  onReading: (reading: MeterReading) => void,
): Promise<() => void> {
  await session.buses.load();
  const master = session.master;
  if (!master) throw new Error('this session has no master bus');
  const meter = master.meter;
  await meter.load();

  const push = (): void => {
    onReading(model.update(meter.level.value ?? [], meter.peak.value ?? [], meter.clip.value ?? []));
  };
  const stop = meter.onChange(push);
  push();
  return stop;
}

/** The calibration the user last chose, or the default. Clamped on the way out of storage. */
export async function loadCalibration(luna: Luna.Client, core: MeterCore): Promise<number> {
  try {
    const stored = await luna.storage.context(ADD_ON_ID).get<number>(CALIBRATION_KEY);
    return core.clampCalibrationDbfs(typeof stored === 'number' ? stored : core.defaultCalibrationDbfs);
  } catch {
    return core.defaultCalibrationDbfs;
  }
}

/** Remember the calibration across launches and Add-On updates. */
export async function saveCalibration(luna: Luna.Client, dbfs: number): Promise<void> {
  try {
    await luna.storage.context(ADD_ON_ID).set(CALIBRATION_KEY, dbfs);
  } catch {
    // Storage is a convenience, not the feature: a failure here must not take the meter down.
  }
}

/** The VU scale's marks with their needle positions, so the face is drawn from one set of numbers. */
export function scaleMarkGeometry(core: MeterCore): Array<{ vu: number; deflection: number; inRed: boolean }> {
  return core.scaleMarks.map((vu) => ({
    vu,
    deflection: core.deflection(vu),
    inRed: vu >= core.redBand.from && vu <= core.redBand.to,
  }));
}

/** A short description of which core is running, for the panel's status line. */
export function describeCore(load: CoreLoad): string {
  return load.source === 'wasm' ? 'Rust core (wasm)' : `TypeScript core (${load.detail})`;
}
