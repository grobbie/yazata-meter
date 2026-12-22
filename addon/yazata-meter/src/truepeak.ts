/**
 * The true-peak scan.
 *
 * True peak cannot be a live reading in an Add-On: no audio reaches the page (the platform's one
 * hard limit), so the only honest way to measure it is to have LUNA render the main bus and
 * analyse the result. That is what this does, on demand:
 *
 *   1. `session.bounceMain()` — an offline render of the main bus, honouring the timeline
 *      selection when there is one and the whole session when there is not. 32-bit float at the
 *      engine's rate, because LUNA takes no format argument.
 *   2. `luna.gui.serveMediaFile()` — a URL for that file, then read it with XMLHttpRequest.
 *      `fetch()` is refused on macOS: the URL is `ua-content://` and XHR is the documented way.
 *   3. `decodeWav()` — parsed here, not with `decodeAudioData`, which would resample and change
 *      the peaks being measured.
 *   4. The Rust core's oversampled estimator (ITU-R BS.1770-4 Annex 2), fed in blocks.
 *
 * The result is a measurement of one render, not a meter: the UI says so rather than implying the
 * number is live.
 */

import type { MeterCore, TruePeakMeterHandle } from './core/core';
import { decodeWavFrames, IncompleteWavHeader, parseWavHeader, type DecodedAudio, type WavHeader } from './wav';

/** Frames per block handed to the core. Comfortably inside the core's transfer buffer. */
const BLOCK_FRAMES = 8192;

/** How much of the render is read to find its header, and the most that will be read looking. */
const HEADER_PROBE_BYTES = 64 * 1024;
const MAX_HEADER_BYTES = 1024 * 1024;

/** Reads `length` bytes of a served file from `offset`. A short read means the file ended. */
export type RangeReader = (url: string, offset: number, length: number) => Promise<ArrayBuffer>;

const now = (): number =>
  typeof performance === 'object' && typeof performance.now === 'function' ? performance.now() : Date.now();

/**
 * Where the scan render is written.
 *
 * The system temp directory, keyed by session, for a reason that took measuring to learn: an
 * Add-On can *write* a render but the SDK has no way to delete a file, so anything written into
 * the user's session package would linger there — and would also sync, if the session lives in
 * iCloud Drive, which this one does. A scratch file in `/tmp` is overwritten by the next scan and
 * reaped by the OS. The file name is stable per session, so scans cannot accumulate.
 *
 * The session package is the fallback, because an engine that will not write outside the package
 * would otherwise leave the feature broken; on a platform whose temp directory is not `/tmp` the
 * fallback is what runs.
 */
export function primaryScanPath(sessionUid: string): string {
  const key = sessionUid.replace(/[^a-zA-Z0-9]/g, '').slice(0, 16) || 'session';
  return `/tmp/yzm-truepeak-scan-${key}.wav`;
}

export const SCAN_FILE_NAME = 'yzm-truepeak-scan.wav';

/**
 * The most channels the scanner will measure — the core's own limit, named once so the reader's
 * check and the render's are the same number rather than two literals that can drift apart.
 */
export const MAX_RENDER_CHANNELS = 8;

export type ScanStage = 'rendering' | 'reading' | 'measuring' | 'done';

export interface ScanProgress {
  stage: ScanStage;
  detail: string;
  /** 0..1 while measuring, absent otherwise. */
  fraction?: number;
}

export interface TruePeakScan {
  /** The measurement: oversampled true peak in dBTP. */
  dbtp: number;
  /** The sample peak of the same render, in dBFS, for comparison. */
  sampleDbfs: number;
  channels: number;
  sampleRate: number;
  frames: number;
  seconds: number;
  /** False when the render's rate needed no oversampling (192 kHz and above). */
  oversampled: boolean;
  format: DecodedAudio['format'];
  /** Where the scan render was written, so the user can find and remove it. */
  path: string;
  /** Which kind of render produced this number, so the figure can be reported honestly. */
  realTime: boolean;
}

export interface ScanOptions {
  session: Luna.Session;
  luna: Luna.Client;
  core: MeterCore;
  addOnId: string;
  onProgress?: (progress: ScanProgress) => void;
  /**
   * Render in real time rather than offline. Offline is the default because it is much faster,
   * but a session whose plugins do not render offline needs the other mode, so it is a caller's
   * choice rather than a buried constant. The measurement itself does not care which was used —
   * see `tests/scan.test.ts`, which asserts identical results from both.
   */
  realTime?: boolean;
  /**
   * Reads a byte range of the served render. Injectable for one reason: the real implementation is
   * an XMLHttpRequest against a `ua-content://` URL, a scheme only LUNA's own web view can load, so
   * this is the single step of the scan that cannot run outside LUNA. Everything around it —
   * render, serve, parse, measure, hold — is exercised in tests through this seam.
   */
  readRange?: RangeReader;
}

/**
 * Reads a byte range of a served render.
 *
 * `fetch()` refuses LUNA's `ua-content://` URLs (fact 114), and XHR is the documented way to load
 * them. The engine's handler answers a single `bytes=` range with `206` and a `Content-Range`, a
 * range that starts past the end with `416`, and anything else with `200` — so a `200` (or the `0`
 * some engines give a local file) means the range was ignored and the whole file came back, which
 * is sliced to the window asked for. Not ranged reads, but not wrong either.
 */
function readRange(url: string, offset: number, length: number): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('GET', url, true);
    request.responseType = 'arraybuffer';
    request.setRequestHeader('Range', `bytes=${offset}-${offset + length - 1}`);
    request.onload = () => {
      if (request.status === 416) {
        // The file ended before the range did.
        resolve(new ArrayBuffer(0));
        return;
      }
      if (request.status === 0 || (request.status >= 200 && request.status < 300)) {
        const body = (request.response as ArrayBuffer | null) ?? new ArrayBuffer(0);
        if (request.status === 206) resolve(body);
        else resolve(body.slice(offset, offset + length));
        return;
      }
      reject(new Error(`reading the scan render failed with status ${request.status} at ${url}`));
    };
    request.onerror = () => reject(new Error(`reading the scan render failed at ${url}`));
    request.ontimeout = () => reject(new Error('reading the scan render timed out'));
    request.send();
  });
}

/**
 * Bounces the main bus and measures its true peak.
 *
 * Throws with a message worth showing the user when anything in the chain fails: no package
 * folder, a failed render, a refused URL, an unreadable WAV. The caller owns the UI.
 */
export async function scanMasterTruePeak(options: ScanOptions): Promise<TruePeakScan> {
  const { session, luna, core, addOnId, onProgress } = options;
  const report = (progress: ScanProgress): void => onProgress?.(progress);
  const read = options.readRange ?? readRange;
  // Offline unless asked otherwise: it is far quicker than real time, and the measurement is the
  // same either way.
  const realTime = options.realTime === true;

  const packagePath = session.sessionPackagePath.value;

  report({ stage: 'rendering', detail: 'bouncing the main bus' });

  // Render, then *prove* the render is readable by asking the engine to serve it. A render can
  // report itself finished while no file exists — it does that when the output directory is
  // missing — so "done() resolved" is not evidence. Only a served URL is.
  const candidates: string[] = [primaryScanPath(session.uid)];
  if (packagePath) candidates.push(`${packagePath}/${SCAN_FILE_NAME}`);

  let file: string | undefined;
  let url: string | undefined;
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const bounced = await session.bounceMain({
        outputPath: candidate,
        name: "Yazata's Meter true peak scan",
        realTime,
      });
      try {
        await bounced.render.done();
      } finally {
        // The render node is only a job record; the file is what the scan needs.
        await bounced.render.delete().catch(() => undefined);
      }
      url = await luna.gui.serveMediaFile(addOnId, candidate);
      file = candidate;
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!file || !url) {
    const detail = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`the main bus could not be rendered for a true-peak scan (${detail})`);
  }

  report({ stage: 'reading', detail: 'reading the render header' });
  const { header, ready } = await readRenderHeader(read, url);

  // The measurement reads the render in blocks and feeds each to the core, which keeps its filter
  // history across calls. That is what makes a long session measurable: memory is one block
  // regardless of the render's length, and the page yields between blocks so LUNA's view paints
  // and the panel can report progress instead of looking hung.
  report({ stage: 'measuring', detail: 'measuring true peak', fraction: 0 });
  const meter = core.createTruePeakMeter(header.channels, header.sampleRate);
  try {
    const measured = await measureBlocks({ header, ready, read, url, meter, report });
    report({ stage: 'done', detail: 'measured' });
    return {
      dbtp: measured.dbtp,
      sampleDbfs: measured.sampleDbfs,
      channels: header.channels,
      sampleRate: header.sampleRate,
      frames: header.frames,
      seconds: header.frames / header.sampleRate,
      oversampled: measured.oversampled,
      format: header.format,
      path: file,
      realTime,
    };
  } finally {
    meter.dispose();
  }
}

/**
 * Reads until the render's header parses, or gives up.
 *
 * A `fmt ` chunk can sit behind a long `LIST` (LUNA writes one), so the probe doubles until the
 * header is found rather than assuming it fits in one read. `ready` is the probe back when it
 * happens to contain the whole of the audio too, which it does for a short render — then the scan
 * needs one request and not two.
 */
async function readRenderHeader(read: RangeReader, url: string): Promise<{ header: WavHeader; ready?: ArrayBuffer }> {
  let probeBytes = HEADER_PROBE_BYTES;
  for (;;) {
    const bytes = await read(url, 0, probeBytes);
    try {
      const header = parseWavHeader(bytes, { maxChannels: MAX_RENDER_CHANNELS });
      const whole = bytes.byteLength - header.dataOffset >= header.frames * header.bytesPerFrame;
      return { header, ready: whole ? bytes : undefined };
    } catch (error) {
      if (!(error instanceof IncompleteWavHeader) || probeBytes >= MAX_HEADER_BYTES) throw error;
      probeBytes = Math.min(probeBytes * 2, MAX_HEADER_BYTES);
    }
  }
}

/**
 * Measures the render a block at a time.
 *
 * Two things matter here beyond correctness. The first is that a block is the only thing held at
 * once, so a three-hour render costs the same memory as a three-second one. The second is the
 * yield: the core runs on the page's only thread, so the loop hands control back once a frame's
 * worth of work has gone by — about 12 ms — which is what keeps LUNA's view alive during a scan of
 * a long session. Progress is reported when the whole percentage changes, so a long render costs a
 * hundred callbacks rather than thousands.
 */
async function measureBlocks(options: {
  header: WavHeader;
  ready?: ArrayBuffer;
  read: RangeReader;
  url: string;
  meter: TruePeakMeterHandle;
  report: (progress: ScanProgress) => void;
}): Promise<{ dbtp: number; sampleDbfs: number; oversampled: boolean }> {
  const { header, ready, read, url, meter, report } = options;
  const total = header.frames;
  let frame = 0;
  let lastPercent = -1;
  let lastYield = now();

  while (frame < total) {
    const frames = Math.min(BLOCK_FRAMES, total - frame);
    const at = header.dataOffset + frame * header.bytesPerFrame;
    const bytes = ready ? ready.slice(at, at + frames * header.bytesPerFrame) : await read(url, at, frames * header.bytesPerFrame);
    const block = decodeWavFrames(bytes, header, frames);
    if (block.length !== frames * header.channels) {
      throw new Error(
        `the render ended after ${frame + Math.floor(block.length / header.channels)} of the ${total} frames its header declares`,
      );
    }
    meter.add(block, frames);
    frame += frames;

    const percent = Math.round((frame / total) * 100);
    if (percent !== lastPercent) {
      lastPercent = percent;
      report({ stage: 'measuring', detail: `${percent}%`, fraction: frame / total });
    }
    // Yielding every block would cost more in scheduling than the work it schedules; yielding
    // never would freeze the view. One frame's worth of work is the line between the two.
    if (now() - lastYield > 12) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      lastYield = now();
    }
  }

  return { dbtp: meter.dbtp(), sampleDbfs: meter.samplePeakDbfs(), oversampled: meter.oversampled() };
}
