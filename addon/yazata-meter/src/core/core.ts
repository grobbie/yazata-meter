/**
 * The DSP core, as the page sees it.
 *
 * Prefers the Rust core compiled to WebAssembly and loaded from `yazata_meter_core.wasm` next to the
 * page. Falls back to a TypeScript implementation of exactly the same functions if the artifact
 * is missing or the web view refuses to compile it — which keeps the panel working rather than
 * showing an error, and is honest about which one is running via `source`.
 *
 * LUNA's own CSP allows WebAssembly explicitly (`'wasm-unsafe-eval'` is in its `default-src`), and
 * the artifact declares no imports, so `WebAssembly.instantiate` needs nothing but the bytes.
 */

/** The engine publishes a meter as a percent of LUNA's meter bar, measured in Gate 0. */
export interface MeterCore {
  readonly source: 'wasm' | 'typescript';
  readonly abiVersion: number;
  /** Percent of LUNA's meter bar to dBFS. The measurement the whole calibration rests on. */
  meterPercentToDbfs(percent: number): number;
  /** dBFS to the percent LUNA would publish for it. */
  dbfsToMeterPercent(dbfs: number): number;
  /** Clamp a user-supplied VU reference to the supported range. */
  clampCalibrationDbfs(dbfs: number): number;
  readonly defaultCalibrationDbfs: number;
  readonly minCalibrationDbfs: number;
  readonly maxCalibrationDbfs: number;
  /** Needle angle in degrees for a reading in VU. */
  needleDeg(vuDb: number): number;
  /** Needle position along the arc, 0..1. */
  deflection(vuDb: number): number;
  /** Reading in VU for a level in dBFS against a calibration. */
  vuDb(dbfs: number, calibrationDbfs: number): number;
  readonly arcUnitsAtZeroVu: number;
  readonly vuTauMs: number;
  readonly vuIntegrationMs: number;
  readonly scaleMarks: readonly number[];
  readonly redBand: { readonly from: number; readonly to: number };
  /** A per-channel VU movement, fed one push at a time. */
  createVuBank(channels: number, updateMs: number): VuBank;
  /** A true-peak meter for rendered audio, fed in blocks. */
  createTruePeakMeter(channels: number, sampleRate: number): TruePeakMeterHandle;
}

export interface VuBank {
  /**
   * Feed one channel's level (linear amplitude) over `dtMs` of real time, and get the smoothed
   * reading back. Time, not push count, drives the movement: the engine sends nothing at all in
   * silence, so a push-driven movement would freeze instead of falling back to rest.
   */
  step(channel: number, linearLevel: number, dtMs: number): number;
  /** The current smoothed reading in dBFS. */
  dbfs(channel: number): number;
  reset(): void;
  dispose(): void;
}

export interface TruePeakMeterHandle {
  /** Add interleaved frames; returns the running true peak in dBTP. */
  add(interleaved: Float32Array, frames: number): number;
  dbtp(): number;
  samplePeakDbfs(): number;
  oversampled(): boolean;
  dispose(): void;
}

export interface CoreLoad {
  core: MeterCore;
  source: 'wasm' | 'typescript';
  detail: string;
}

/** The ABI version this page is built against; the wasm module reports its own. */
const EXPECTED_ABI = 2;

/** Transfer block size for the true-peak scanner: 16384 frames of up to 8 channels. */
const TRANSFER_FRAMES = 16384;
const TRANSFER_CHANNELS = 8;

/**
 * Loads the core. Never throws: a failure to load wasm is reported in `detail` and the TypeScript
 * implementation is returned instead, so a broken artifact degrades instead of blanking the panel.
 */
export async function loadCore(url = 'yazata_meter_core.wasm'): Promise<CoreLoad> {
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bytes = await response.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports as Record<string, unknown>;
    const abi = typeof wasm.yzm_abi_version === 'function' ? (wasm.yzm_abi_version as () => number)() : -1;
    if (abi !== EXPECTED_ABI) throw new Error(`artifact is ABI ${abi}, page expects ${EXPECTED_ABI}`);
    return { core: buildWasmCore(wasm), source: 'wasm', detail: `wasm ABI ${abi}` };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { core: buildTypescriptCore(), source: 'typescript', detail: reason };
  }
}

// ---- the wasm core --------------------------------------------------------------------------

interface WasmExports {
  memory: WebAssembly.Memory;
  yzm_abi_version(): number;
  yzm_max_channels(): number;
  yzm_buf_alloc(bytes: number): number;
  yzm_buf_free(ptr: number, bytes: number): void;
  yzm_vu_new(channels: number, updateMs: number): number;
  yzm_vu_step(vu: number, channel: number, level: number, dtMs: number): number;
  yzm_vu_dbfs(vu: number, channel: number): number;
  yzm_vu_reset(vu: number): void;
  yzm_vu_free(vu: number): void;
  yzm_true_peak_new(channels: number, sampleRate: number): number;
  yzm_true_peak_add(meter: number, ptr: number, frames: number, bytes: number): number;
  yzm_true_peak_dbtp(meter: number): number;
  yzm_true_peak_sample_dbfs(meter: number): number;
  yzm_true_peak_oversampled(meter: number): number;
  yzm_true_peak_free(meter: number): void;
  yzm_meter_percent_to_dbfs(percent: number): number;
  yzm_dbfs_to_meter_percent(dbfs: number): number;
  yzm_clamp_calibration_dbfs(dbfs: number): number;
  yzm_needle_deg(vuDb: number): number;
  yzm_deflection(vuDb: number): number;
  yzm_vu_db(dbfs: number, calibrationDbfs: number): number;
  yzm_arc_units_at_zero_vu(): number;
  yzm_vu_tau_ms(): number;
  yzm_vu_integration_ms(): number;
  yzm_default_calibration_dbfs(): number;
  yzm_min_calibration_dbfs(): number;
  yzm_max_calibration_dbfs(): number;
  yzm_scale_mark_count(): number;
  yzm_scale_mark(index: number): number;
  yzm_red_band_from(): number;
  yzm_red_band_to(): number;
}

function buildWasmCore(exports: Record<string, unknown>): MeterCore {
  const wasm = exports as unknown as WasmExports;
  const markCount = wasm.yzm_scale_mark_count();
  const scaleMarks = Array.from({ length: markCount }, (_, index) => wasm.yzm_scale_mark(index));
  const transferBytes = TRANSFER_FRAMES * TRANSFER_CHANNELS * Float32Array.BYTES_PER_ELEMENT;
  // The core clamps channels to 1..=max. The shim clamps to the same range so that the two sides
  // can never disagree about how wide a frame is — a disagreement would not read out of bounds,
  // but it would misalign frames and report a wrong measurement.
  const maxChannels = wasm.yzm_max_channels();
  const clampChannels = (channels: number): number =>
    Number.isFinite(channels) ? Math.min(Math.max(1, Math.floor(channels)), maxChannels) : 1;

  return {
    source: 'wasm',
    abiVersion: EXPECTED_ABI,
    meterPercentToDbfs: (percent) => wasm.yzm_meter_percent_to_dbfs(percent),
    dbfsToMeterPercent: (dbfs) => wasm.yzm_dbfs_to_meter_percent(dbfs),
    clampCalibrationDbfs: (dbfs) => wasm.yzm_clamp_calibration_dbfs(dbfs),
    defaultCalibrationDbfs: wasm.yzm_default_calibration_dbfs(),
    minCalibrationDbfs: wasm.yzm_min_calibration_dbfs(),
    maxCalibrationDbfs: wasm.yzm_max_calibration_dbfs(),
    needleDeg: (vuDb) => wasm.yzm_needle_deg(vuDb),
    deflection: (vuDb) => wasm.yzm_deflection(vuDb),
    vuDb: (dbfs, calibrationDbfs) => wasm.yzm_vu_db(dbfs, calibrationDbfs),
    arcUnitsAtZeroVu: wasm.yzm_arc_units_at_zero_vu(),
    vuTauMs: wasm.yzm_vu_tau_ms(),
    vuIntegrationMs: wasm.yzm_vu_integration_ms(),
    scaleMarks,
    redBand: { from: wasm.yzm_red_band_from(), to: wasm.yzm_red_band_to() },
    createVuBank: (channels, updateMs) => {
      const width = clampChannels(channels);
      const handle = wasm.yzm_vu_new(width, updateMs);
      if (handle === 0) throw new Error('yzm_vu_new returned null');
      // Every method checks `freed` first, and `dispose` is idempotent. Freeing a handle twice
      // would run `Box::from_raw` on a dead pointer and corrupt the wasm heap, taking the panel's
      // metering with it; calling in after disposal would read a freed box. The true-peak handle
      // below has had this guard from the start — this one had not, which a review caught.
      let freed = false;
      return {
        step: (channel, level, dtMs) =>
          freed ? 0 : wasm.yzm_vu_step(handle, channel, level, dtMs),
        dbfs: (channel) => (freed ? Number.NEGATIVE_INFINITY : wasm.yzm_vu_dbfs(handle, channel)),
        reset: () => {
          if (!freed) wasm.yzm_vu_reset(handle);
        },
        dispose: () => {
          if (freed) return;
          freed = true;
          wasm.yzm_vu_free(handle);
        },
      };
    },
    createTruePeakMeter: (channels, sampleRate) => {
      const width = clampChannels(channels);
      const handle = wasm.yzm_true_peak_new(width, sampleRate);
      if (handle === 0) throw new Error('yzm_true_peak_new returned null');
      // One transfer buffer for the meter's whole life: bounded memory, no per-block allocation.
      const buffer = wasm.yzm_buf_alloc(transferBytes);
      if (buffer === 0) {
        wasm.yzm_true_peak_free(handle);
        throw new Error('yzm_buf_alloc returned null');
      }
      let disposed = false;
      return {
        add: (interleaved, frames) => {
          if (disposed) return Number.NEGATIVE_INFINITY;
          // Copy at most what the transfer buffer holds, and report the frame count that
          // actually fits: passing the requested count with fewer bytes staged would have the
          // core read past what was copied. `width`, not the raw argument, keeps this arithmetic
          // and the core's own channel clamp in step.
          const capacity = TRANSFER_FRAMES * TRANSFER_CHANNELS;
          const wanted = Number.isFinite(frames) && frames > 0 ? Math.floor(frames) : 0;
          const samples = Math.min(interleaved.length, wanted * width, capacity);
          const staged = Math.floor(samples / width);
          if (staged <= 0) return Number.NEGATIVE_INFINITY;
          new Float32Array(wasm.memory.buffer, buffer, samples).set(interleaved.subarray(0, samples));
          return wasm.yzm_true_peak_add(handle, buffer, staged, samples * Float32Array.BYTES_PER_ELEMENT);
        },
        // Reading after disposal would dereference a freed box, so every accessor answers from
        // here rather than reaching into the core.
        dbtp: () => (disposed ? Number.NEGATIVE_INFINITY : wasm.yzm_true_peak_dbtp(handle)),
        samplePeakDbfs: () =>
          disposed ? Number.NEGATIVE_INFINITY : wasm.yzm_true_peak_sample_dbfs(handle),
        oversampled: () => !disposed && wasm.yzm_true_peak_oversampled(handle) === 1,
        dispose: () => {
          if (disposed) return;
          disposed = true;
          wasm.yzm_true_peak_free(handle);
          wasm.yzm_buf_free(buffer, transferBytes);
        },
      };
    },
  };
}

// ---- the TypeScript fallback ----------------------------------------------------------------

/** Breakpoints of LUNA's meter ruler, top to bottom: [dBFS, percent of the bar]. Gate 0. */
const METER_RULER: ReadonlyArray<readonly [number, number]> = [
  [0, 1],
  [-21, 12 / 33],
  [-27, 9 / 33],
  [-36, 6 / 33],
  [-46, 3 / 33],
  [-60, 0],
];

const SCALE_MARKS = [-20, -10, -7, -5, -3, -2, -1, 0, 1, 2, 3];

function percentToDbfs(percent: number): number {
  if (!Number.isFinite(percent) || percent <= 0) return Number.NEGATIVE_INFINITY;
  if (percent >= METER_RULER[0][1]) return (percent - METER_RULER[0][1]) * 33;
  for (let i = 0; i < METER_RULER.length - 1; i += 1) {
    const [upperDbfs, upperPercent] = METER_RULER[i];
    const [lowerDbfs, lowerPercent] = METER_RULER[i + 1];
    if (percent <= upperPercent && percent >= lowerPercent) {
      const span = upperPercent - lowerPercent;
      const t = span > 0 ? (upperPercent - percent) / span : 0;
      return upperDbfs + t * (lowerDbfs - upperDbfs);
    }
  }
  return -60;
}

function dbfsToPercent(dbfs: number): number {
  if (!Number.isFinite(dbfs)) return 0;
  if (dbfs >= METER_RULER[0][0]) return 1 + dbfs / 33;
  if (dbfs <= -60) return 0;
  for (let i = 0; i < METER_RULER.length - 1; i += 1) {
    const [upperDbfs, upperPercent] = METER_RULER[i];
    const [lowerDbfs, lowerPercent] = METER_RULER[i + 1];
    if (dbfs <= upperDbfs && dbfs >= lowerDbfs) {
      const span = upperDbfs - lowerDbfs;
      const t = span > 0 ? (upperDbfs - dbfs) / span : 0;
      return upperPercent + t * (lowerPercent - upperPercent);
    }
  }
  return 0;
}

const TS_TAU_MS = 65.144172; // 300 / ln(100)
const TS_ARC_UNITS_AT_ZERO_VU = 0.7;
const TS_NEEDLE_MIN_DEG = -45;
const TS_NEEDLE_MAX_DEG = 45;

function tsClamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function tsDeflection(vuDb: number): number {
  if (!Number.isFinite(vuDb)) return 0;
  return tsClamp(10 ** (vuDb / 20) * TS_ARC_UNITS_AT_ZERO_VU, 0, 1);
}

function buildTypescriptCore(): MeterCore {
  return {
    source: 'typescript',
    abiVersion: EXPECTED_ABI,
    meterPercentToDbfs: percentToDbfs,
    dbfsToMeterPercent: dbfsToPercent,
    clampCalibrationDbfs: (dbfs) => (Number.isFinite(dbfs) ? tsClamp(dbfs, -22, -10) : -18),
    defaultCalibrationDbfs: -18,
    minCalibrationDbfs: -22,
    maxCalibrationDbfs: -10,
    needleDeg: (vuDb) => TS_NEEDLE_MIN_DEG + (TS_NEEDLE_MAX_DEG - TS_NEEDLE_MIN_DEG) * tsDeflection(vuDb),
    deflection: tsDeflection,
    vuDb: (dbfs, calibrationDbfs) =>
      dbfs - (Number.isFinite(calibrationDbfs) ? tsClamp(calibrationDbfs, -22, -10) : -18),
    arcUnitsAtZeroVu: TS_ARC_UNITS_AT_ZERO_VU,
    vuTauMs: TS_TAU_MS,
    vuIntegrationMs: 300,
    scaleMarks: SCALE_MARKS,
    redBand: { from: 0, to: 3 },
    createVuBank: (channels, updateMs) => {
      const count = tsClamp(channels, 1, 8);
      const nominal = Number.isFinite(updateMs) ? tsClamp(updateMs, 1, 250) : 33.333;
      const state = new Float64Array(count);
      return {
        step: (channel, level, dtMs) => {
          if (channel >= count) return 0;
          const target = Number.isFinite(level) ? Math.abs(level) : 0;
          const dt = Number.isFinite(dtMs) ? tsClamp(dtMs, 0, 500) : nominal;
          const previous = state[channel] ?? 0;
          const alpha = 1 - Math.exp(-dt / TS_TAU_MS);
          const next = previous + alpha * (target - previous);
          state[channel] = next;
          return next;
        },
        dbfs: (channel) => {
          const reading = state[channel];
          return reading === undefined ? Number.NEGATIVE_INFINITY : 20 * Math.log10(Math.max(reading, 1e-6));
        },
        reset: () => state.fill(0),
        dispose: () => undefined,
      };
    },
    createTruePeakMeter: () => {
      // Deliberately not implemented. A second true-peak implementation would be a second thing
      // to verify, and the scan is an offline convenience, not the live meter: without the wasm
      // artifact the panel says so rather than reporting a number it cannot stand behind.
      throw new Error('the true-peak scanner needs the wasm core');
    },
  };
}
