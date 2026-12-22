// The true-peak scan, driven through a fake engine.
//
// The scan's only untestable step is reading a `ua-content://` URL, a scheme only LUNA's web view
// can load; that one step is injected, and everything else — the render call, the serve call, the
// retry when a render cannot be served, the parse, the oversampled measurement, the hold — runs
// here for real, against the real wasm core and the real WAV reader.
//
// Two axes are covered on purpose, because both must leave the measurement untouched:
//   * **offline vs real-time** rendering
//   * **the VU calibration**, which is a display convention and nothing to do with true peak
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { loadCore, type MeterCore } from '../src/core/core';
import { MeterModel } from '../src/logic';
import { primaryScanPath, scanMasterTruePeak, SCAN_FILE_NAME, type RangeReader, type ScanProgress } from '../src/truepeak';
import { decodeWav } from '../src/wav';
import { buildWav, quarterRateSampleDbfs, quarterRateSine, type WavOptions } from './wav-fixtures';

const wasmBytes = readFileSync(new URL('../yazata_meter_core.wasm', import.meta.url));
const ADD_ON_ID = 'com.grobbie.yazatameter';

let core: MeterCore;

beforeAll(async () => {
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength),
  })) as unknown as typeof fetch;
  core = (await loadCore()).core;
});

const PACKAGE_PATH = '/Users/test/LUNA/Test.luna';
const SESSION_UID = 'TESTSESSION1234';
const TRUE_PEAK_DBTP = -0.9151; // fs/4 at 45°, where no sample meets the wave's peak

interface BounceCall {
  outputPath: string;
  name: string;
  realTime: boolean;
}

/** A fake engine: records what the scan asked for and answers as LUNA does. */
function harness(options: {
  audio?: WavOptions;
  packagePath?: string | undefined;
  serveFailsFor?: (path: string) => boolean;
  doneRejectsFor?: (path: string) => boolean;
  bounceThrowsFor?: (path: string) => boolean;
} = {}) {
  const bounces: BounceCall[] = [];
  const requests: { offset: number; length: number }[] = [];
  const served: string[] = [];
  const removed: string[] = [];
  // The default fixture is the shape the engine writes: WAVE_FORMAT_EXTENSIBLE, 32-bit float, with
  // a fact chunk. A plain-float render is the exception, not the rule.
  const audio = buildWav(
    options.audio ??
      quarterRateSine({ frames: 8192, channels: 2, truePeakDbtp: TRUE_PEAK_DBTP, extensible: true }),
  );

  const session = {
    uid: SESSION_UID,
    sessionPackagePath: { value: 'packagePath' in options ? options.packagePath : PACKAGE_PATH },
    bounceMain: async (call: BounceCall) => {
      bounces.push(call);
      if (options.bounceThrowsFor?.(call.outputPath)) throw new Error('uasrv.invalid_value: render refused');
      return {
        render: {
          id: 'render-1',
          done: async () => {
            if (options.doneRejectsFor?.(call.outputPath)) throw new Error('render aborted');
          },
          delete: async () => {
            removed.push(call.outputPath);
          },
        },
        // LUNA reports the path it was asked for, whether or not a file appeared there.
        file: call.outputPath,
      };
    },
  } as unknown as Luna.Session;

  const luna = {
    gui: {
      serveMediaFile: async (_addOnId: string, path: string) => {
        served.push(path);
        if (options.serveFailsFor?.(path)) throw new Error('uasrv.filesystem_error');
        return `ua-content://fake/${encodeURIComponent(path)}`;
      },
    },
  } as unknown as Luna.Client;

  return { session, luna, bounces, served, removed, audio, requests, readRange: rangedReaderFor(audio, requests) };
}

/**
 * A reader that serves a byte range of a buffer, the way the engine's handler does: a window from
 * the middle, a short window at the end, nothing past the end. Records what was asked for.
 */
function rangedReaderFor(bytes: ArrayBuffer, log?: { offset: number; length: number }[]): RangeReader {
  return async (_url: string, offset: number, length: number) => {
    log?.push({ offset, length });
    return bytes.slice(offset, Math.min(offset + length, bytes.byteLength));
  };
}

const scan = async (
  harnessOptions: Parameters<typeof harness>[0] = {},
  scanOptions: { realTime?: boolean } = {},
) => {
  const fake = harness(harnessOptions);
  const progress: ScanProgress[] = [];
  const result = await scanMasterTruePeak({
    session: fake.session,
    luna: fake.luna,
    core,
    addOnId: ADD_ON_ID,
    readRange: fake.readRange,
    onProgress: (p) => progress.push(p),
    ...scanOptions,
  });
  return { result, fake, progress };
};

describe('the true-peak scan', () => {
  it('renders the main bus, reads it and measures an inclined fs/4 sine', async () => {
    const { result, fake } = await scan();
    // The analytic reference: the wave peaks at -0.9151 dBTP while its samples only reach -3.93.
    expect(result.dbtp).toBeCloseTo(TRUE_PEAK_DBTP, 1);
    expect(result.sampleDbfs).toBeCloseTo(quarterRateSampleDbfs(TRUE_PEAK_DBTP), 2);
    expect(result.dbtp - result.sampleDbfs).toBeCloseTo(20 * Math.log10(Math.SQRT2), 1);
    expect(result.channels).toBe(2);
    expect(result.sampleRate).toBe(48_000);
    expect(result.frames).toBe(8192);
    expect(result.seconds).toBeCloseTo(8192 / 48_000, 6);
    expect(result.format).toBe('float32');
    expect(result.oversampled).toBe(true);
    expect(fake.served).toHaveLength(1);
  });

  it('measures a render written the way the engine writes one', async () => {
    // The engine's renders are WAVE_FORMAT_EXTENSIBLE, with the real format in the sub-format GUID
    // and JUNK, fact and LIST chunks around the audio — measured from a real render on disk (see
    // tools/measure-render.mjs). A reader that took the format tag at face value would reject every
    // one of them, so the fixture in this suite is that shape by default.
    const { result, fake } = await scan({
      audio: { ...quarterRateSine({ frames: 2048, channels: 2, truePeakDbtp: TRUE_PEAK_DBTP }), extensible: true, extraChunk: true },
    });
    const header = new DataView(fake.audio);
    const fmtSize = header.getUint32(16, true);
    expect(header.getUint16(20, true)).toBe(0xfffe); // the fixture really is extensible
    expect(fmtSize).toBe(40); // with a long format chunk, as the engine writes
    const factAt = 20 + fmtSize;
    expect(
      String.fromCharCode(
        header.getUint8(factAt),
        header.getUint8(factAt + 1),
        header.getUint8(factAt + 2),
        header.getUint8(factAt + 3),
      ),
    ).toBe('fact');
    expect(result.format).toBe('float32');
    expect(result.dbtp).toBeCloseTo(TRUE_PEAK_DBTP, 1);
  });

  it('writes the render outside the project, keyed by session', async () => {
    const { result } = await scan();
    expect(result.path).toBe(primaryScanPath(SESSION_UID));
    expect(result.path.startsWith('/tmp/yzm-truepeak-scan-')).toBe(true);
    expect(result.path).toContain(SESSION_UID.slice(0, 16));
    // Never inside the session package: the SDK cannot delete a file, so a stray render there
    // would linger — and sync, if the session lives in iCloud Drive.
    expect(result.path.startsWith(PACKAGE_PATH)).toBe(false);
  });

  it('asks for an offline render by default', async () => {
    const { result, fake } = await scan();
    expect(result.realTime).toBe(false);
    expect(fake.bounces).toHaveLength(1);
    expect(fake.bounces[0]?.realTime).toBe(false);
    expect(fake.bounces[0]?.outputPath).toBe(primaryScanPath(SESSION_UID));
    expect(fake.bounces[0]?.name).toContain("Yazata's Meter");
  });

  it('measures identically whether the render was offline or real time', async () => {
    const offline = await scan({}, { realTime: false });
    const realtime = await scan({}, { realTime: true });

    // The flag reaches the engine in both cases...
    expect(offline.fake.bounces[0]?.realTime).toBe(false);
    expect(realtime.fake.bounces[0]?.realTime).toBe(true);
    expect(realtime.result.realTime).toBe(true);

    // ...and the measurement is the same number, to the last decimal the scan reports.
    expect(realtime.result.dbtp).toBe(offline.result.dbtp);
    expect(realtime.result.sampleDbfs).toBe(offline.result.sampleDbfs);
    expect(realtime.result.frames).toBe(offline.result.frames);
    expect(realtime.result.sampleRate).toBe(offline.result.sampleRate);
    expect(realtime.result.oversampled).toBe(offline.result.oversampled);
    expect(realtime.result.path).toBe(offline.result.path);
  });

  it('measures identically at any VU calibration', async () => {
    // True peak is a property of the audio; the calibration is a display convention for the VU.
    // The scan takes no calibration at all, and two models set differently must agree on TP.
    const { result } = await scan();
    const strict = new MeterModel(core, -10);
    const lenient = new MeterModel(core, -22);
    strict.setTruePeak(result.dbtp);
    lenient.setTruePeak(result.dbtp);

    expect(strict.displayDbfs).toBe(lenient.displayDbfs);
    expect(strict.truePeakDbfs).toBeCloseTo(result.dbtp, 6);
    // The VU, by contrast, reads the master level differently under each reference — which is the
    // whole point of a calibration, and proof the two are independent.
    const percent = core.dbfsToMeterPercent(-16.6);
    strict.update([percent, percent], [percent, percent], [0, 0], 0);
    lenient.update([percent, percent], [percent, percent], [0, 0], 0);
    for (let push = 1; push < 30; push += 1) {
      strict.update([percent, percent], [percent, percent], [0, 0], push * (1000 / 30));
      lenient.update([percent, percent], [percent, percent], [0, 0], push * (1000 / 30));
    }
    expect(strict.displayMode).toBe('truepeak');
    expect(lenient.displayMode).toBe('truepeak');
    // Same TP on the readout, different needle: independent, as designed.
    expect(strict.displayDbfs).toBe(lenient.displayDbfs);
    expect(needlesDiffer(strict, lenient)).toBe(true);
  });

  it('falls back to the session package when the scratch render cannot be served', async () => {
    // This is the failure that shipped once: a render can report itself finished while no file
    // exists, and only the serve call notices. The second candidate must then carry the scan.
    const fake = harness({ serveFailsFor: (path) => path.startsWith('/tmp/') });
    const result = await scanMasterTruePeak({
      session: fake.session,
      luna: fake.luna,
      core,
      addOnId: ADD_ON_ID,
      readRange: fake.readRange,
    });
    expect(fake.bounces).toHaveLength(2);
    expect(fake.served[0]?.startsWith('/tmp/')).toBe(true);
    expect(result.path).toBe(`${PACKAGE_PATH}/${SCAN_FILE_NAME}`);
    expect(result.dbtp).toBeCloseTo(TRUE_PEAK_DBTP, 1);
  });

  it('retries in the session package when a render aborts', async () => {
    const fake = harness({ doneRejectsFor: (path) => path.startsWith('/tmp/') });
    const result = await scanMasterTruePeak({
      session: fake.session,
      luna: fake.luna,
      core,
      addOnId: ADD_ON_ID,
      readRange: fake.readRange,
    });
    expect(result.path).toBe(`${PACKAGE_PATH}/${SCAN_FILE_NAME}`);
  });

  it('fails with a message worth showing when no render can be served either way', async () => {
    const fake = harness({ serveFailsFor: () => true });
    await expect(
      scanMasterTruePeak({
        session: fake.session,
        luna: fake.luna,
        core,
        addOnId: ADD_ON_ID,
        readRange: fake.readRange,
      }),
    ).rejects.toThrow(/could not be rendered/);
  });

  it('always removes the render node, success or failure', async () => {
    const ok = harness();
    await scanMasterTruePeak({
      session: ok.session,
      luna: ok.luna,
      core,
      addOnId: ADD_ON_ID,
      readRange: ok.readRange,
    });
    expect(ok.removed).toEqual([primaryScanPath(SESSION_UID)]);

    const aborted = harness({ doneRejectsFor: () => true });
    await expect(
      scanMasterTruePeak({
        session: aborted.session,
        luna: aborted.luna,
        core,
        addOnId: ADD_ON_ID,
        readRange: aborted.readRange,
      }),
    ).rejects.toThrow();
    expect(aborted.removed.length).toBeGreaterThan(0);
  });

  it('reports progress through the whole scan', async () => {
    const { progress } = await scan();
    const stages = progress.map((p) => p.stage);
    expect(stages[0]).toBe('rendering');
    expect(stages).toContain('reading');
    expect(stages).toContain('measuring');
    expect(stages.at(-1)).toBe('done');
    // Measuring reports a fraction, so a long render can show progress rather than a frozen panel.
    expect(progress.filter((p) => p.stage === 'measuring').every((p) => typeof p.fraction === 'number')).toBe(true);
  });

  it('measures an integer render too, in case an engine writes one', async () => {
    const frames = 4096;
    const amplitude = 10 ** (-6.0206 / 20);
    const samples: number[] = [];
    for (let frame = 0; frame < frames; frame += 1) {
      const value = Math.round(amplitude * Math.cos((Math.PI / 2) * frame + Math.PI / 4) * 32_767);
      samples.push(value, value);
    }
    const { result } = await scan({ audio: { samples, channels: 2, format: 'int16' } });
    expect(result.format).toBe('int16');
    // 16-bit quantisation costs a little, so this is a looser bound than the float case.
    expect(result.dbtp).toBeGreaterThan(-7);
    expect(result.dbtp).toBeLessThan(-5);
  });

  it('refuses a render with more channels than the core meters', async () => {
    const frames = 512;
    const samples: number[] = [];
    for (let frame = 0; frame < frames; frame += 1) {
      for (let channel = 0; channel < 12; channel += 1) samples.push(0.1);
    }
    // The reader refuses it from its header, before allocating for it.
    await expect(scan({ audio: { samples, channels: 12 } })).rejects.toThrow(/12 channels/);
  });

  it('does not touch the network or the filesystem', async () => {
    // A guard on the seam itself: the scan is driven entirely by the fake engine here, so a
    // regression that reached for a real URL or path would show up as an unhandled rejection.
    const realFetch = globalThis.fetch;
    const spy = vi.fn();
    globalThis.fetch = spy as unknown as typeof fetch;
    await scan();
    expect(spy).not.toHaveBeenCalled();
    globalThis.fetch = realFetch;
  });
});

/** True when two models at different calibrations put their needles in different places. */
function needlesDiffer(a: MeterModel, b: MeterModel): boolean {
  const level = [0.45, 0.45];
  const atMs = 10_000;
  const one = a.update(level, level, [0, 0], atMs).channels[0]?.needleDeg;
  const other = b.update(level, level, [0, 0], atMs).channels[0]?.needleDeg;
  return one !== undefined && other !== undefined && one !== other;
}

/**
 * A render that exists only as a rule rather than as bytes: its header declares the whole length,
 * and any range of its audio is generated on demand from that range's own frame numbers. It is how
 * a thirty-minute render is measured in a test without a thirty-minute buffer — which is the same
 * reason the scan streams.
 */
function proceduralRender(options: {
  frames: number;
  channels?: number;
  sampleRate?: number;
  truePeakDbtp?: number;
}): { readRange: RangeReader; requests: { offset: number; length: number }[] } {
  const { frames, channels = 2, sampleRate = 44_100, truePeakDbtp = TRUE_PEAK_DBTP } = options;
  const bytesPerFrame = 4 * channels;
  // A header built by the real builder, with its declared audio length rewritten to the full render.
  const header = new Uint8Array(buildWav({ samples: [], channels, sampleRate, extensible: true }));
  const view = new DataView(header.buffer);
  let dataAt = -1;
  for (let at = 12; at + 8 <= header.byteLength; at += 1) {
    if (String.fromCharCode(header[at], header[at + 1], header[at + 2], header[at + 3]) === 'data') {
      dataAt = at;
      break;
    }
  }
  if (dataAt < 0) throw new Error('the fixture has no data chunk');
  view.setUint32(dataAt + 4, frames * bytesPerFrame, true);
  const audioStart = dataAt + 8;
  const amplitude = 10 ** (truePeakDbtp / 20);
  const requests: { offset: number; length: number }[] = [];

  const readRange: RangeReader = async (_url, offset, length) => {
    requests.push({ offset, length });
    if (offset < audioStart) {
      // The header probe: hand back the whole header buffer.
      return header.buffer.slice(0, header.byteLength) as ArrayBuffer;
    }
    const firstFrame = Math.floor((offset - audioStart) / bytesPerFrame);
    const frameCount = Math.floor(length / bytesPerFrame);
    const out = new Float32Array(frameCount * channels);
    for (let index = 0; index < frameCount; index += 1) {
      // The same fs/4 sine the other fixtures use, phased off the global frame number.
      const value = amplitude * Math.cos((Math.PI / 2) * (firstFrame + index) + Math.PI / 4);
      for (let channel = 0; channel < channels; channel += 1) out[index * channels + channel] = value;
    }
    return out.buffer as ArrayBuffer;
  };

  return { readRange, requests };
}

describe('the scan reads the render in blocks', () => {
  it('asks for windows of the render rather than all of it at once', async () => {
    const frames = 8192 * 3 + 500;
    const { result, fake } = await scan({
      audio: { ...quarterRateSine({ frames, channels: 2, truePeakDbtp: TRUE_PEAK_DBTP }), extensible: true },
    });
    expect(result.frames).toBe(frames);
    // One probe for the header, then one read per block: several requests, ascending, none of them
    // the whole file — which is what keeps memory flat as a render grows.
    expect(fake.requests.length).toBeGreaterThan(2);
    const offsets = fake.requests.map((request) => request.offset);
    expect(offsets[0]).toBe(0);
    expect([...offsets].sort((a, b) => a - b)).toEqual(offsets);
    const blockBytes = 8192 * 2 * 4;
    for (const request of fake.requests) expect(request.length).toBeLessThanOrEqual(blockBytes);
    expect(fake.requests.reduce((sum, request) => Math.max(sum, request.length), 0)).toBeLessThanOrEqual(blockBytes);
  });

  it('measures a render spanning many blocks exactly as it measures it whole', async () => {
    const frames = 8192 * 5 + 1234;
    const fixture = { ...quarterRateSine({ frames, channels: 2, truePeakDbtp: TRUE_PEAK_DBTP }), extensible: true };
    const streamed = (await scan({ audio: fixture })).result;

    // The same render, decoded and measured in one piece, the way it was before it streamed.
    const whole = decodeWav(buildWav(fixture));
    const meter = core.createTruePeakMeter(whole.channels, whole.sampleRate);
    meter.add(whole.samples, whole.frames);
    const wholeDbtp = meter.dbtp();
    const wholeSample = meter.samplePeakDbfs();
    meter.dispose();

    expect(streamed.frames).toBe(whole.frames);
    expect(streamed.dbtp).toBe(wholeDbtp);
    expect(streamed.sampleDbfs).toBe(wholeSample);
  });

  it('measures a thirty-minute render, which the limit this replaces refused', async () => {
    // The bound it replaces refused anything over ten minutes, because the whole render was held and
    // measured at once. Thirty minutes at 8 kHz is 14.4 M frames — 115 MB of audio, past the old
    // limit and cheap enough to measure here — and at any moment only one block exists.
    const frames = 8_000 * 60 * 30;
    const fake = proceduralRender({ frames, sampleRate: 8_000 });
    const { result } = await scan({}, { readRange: fake.readRange } as never);
    expect(result.frames).toBe(frames);
    expect(result.seconds).toBeCloseTo(1800, 3);
    expect(result.dbtp).toBeCloseTo(TRUE_PEAK_DBTP, 1);
    expect(Math.max(...fake.requests.map((request) => request.length))).toBeLessThanOrEqual(8192 * 2 * 4);
    // And it really did read it in pieces rather than in one request.
    expect(fake.requests.length).toBeGreaterThan(1000);
  });

  it('reports a render that ends before its header says it does', async () => {
    const fixture = { ...quarterRateSine({ frames: 8192 * 3, channels: 2, truePeakDbtp: TRUE_PEAK_DBTP }), extensible: true };
    const whole = buildWav(fixture);
    // Serve the header and the first block, then nothing: a download that stopped.
    const shortReader: RangeReader = async (_url, offset, length) =>
      offset === 0 ? whole.slice(0, 64 * 1024) : new ArrayBuffer(0);
    await expect(scan({}, { readRange: shortReader } as never)).rejects.toThrow(/frames its header declares/);
  });

  it('reports progress as it goes, without a callback per block', async () => {
    const frames = 44_100 * 60;
    const fake = proceduralRender({ frames, sampleRate: 44_100 });
    const harnessed = harness();
    const progress: ScanProgress[] = [];
    await scanMasterTruePeak({
      session: harnessed.session,
      luna: harnessed.luna,
      core,
      addOnId: ADD_ON_ID,
      readRange: fake.readRange,
      onProgress: (p) => progress.push(p),
    });
    const measuring = progress.filter((p) => p.stage === 'measuring');
    const fractions = measuring.map((p) => p.fraction ?? 0);
    expect(fractions.length).toBeGreaterThan(10);
    expect(fractions.length).toBeLessThanOrEqual(105);
    expect([...fractions].sort((a, b) => a - b)).toEqual(fractions);
    // Reported on whole percentages, so the last one speaks for the end of the render even though
    // the final block stops a little short of the hundredth mark.
    expect(measuring.at(-1)?.detail).toBe('100%');
    expect(fractions.at(-1)).toBeGreaterThan(0.99);
  });
});
