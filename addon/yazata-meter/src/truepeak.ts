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

import type { MeterCore } from './core/core';
import { decodeWav, type DecodedAudio } from './wav';

/** Frames per block handed to the core. Comfortably inside the core's transfer buffer. */
const BLOCK_FRAMES = 8192;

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
 * The longest render the scanner will measure.
 *
 * The whole render is downloaded, decoded and measured synchronously on the page's thread, so this
 * is really a bound on how long the panel can be unresponsive: at 44.1 kHz stereo this is about
 * 26 M frames (210 MB of float samples, a second or two of DSP). It exists because a review pointed
 * out that an unbounded render — a very long session, or a corrupt header claiming one — would lock
 * LUNA's view with no way out but waiting. A session longer than this is refused with a message
 * rather than attempted.
 */
export const MAX_RENDER_SECONDS = 600;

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
   * Reads the served render. Injectable for one reason: the real implementation is an
   * XMLHttpRequest against a `ua-content://` URL, a scheme only LUNA's own web view can load, so
   * this is the single step of the scan that cannot run outside LUNA. Everything around it —
   * render, serve, parse, measure, hold — is exercised in tests through this seam.
   */
  readBytes?: (url: string) => Promise<ArrayBuffer>;
}

/** `fetch()` refuses LUNA's `ua-content://` URLs (fact 114); XMLHttpRequest loads them. */
function readArrayBuffer(url: string): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('GET', url, true);
    request.responseType = 'arraybuffer';
    request.onload = () => {
      // Some engines answer 0 for a local file; anything in the 2xx range, or 0, is a body.
      if (request.status === 0 || (request.status >= 200 && request.status < 300)) {
        if (request.response) resolve(request.response as ArrayBuffer);
        else reject(new Error('the scan render came back empty'));
      } else {
        reject(new Error(`reading the scan render failed with status ${request.status} at ${url}`));
      }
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
  const readBytes = options.readBytes ?? readArrayBuffer;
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

  report({ stage: 'reading', detail: 'reading the render' });
  const audio = decodeWav(
    await readBytes(url),
    // The panel downloads and measures this render on its own thread, so what it will accept is
    // bounded by what it can do without freezing LUNA's view: this core's channel count, and a
    // documented length. Both are enforced by the reader before it allocates — so by here, channels
    // are already within the core's limit and the earlier check that said so has been removed
    // rather than left to look like a guard that can never fire.
    { maxChannels: MAX_RENDER_CHANNELS, maxSeconds: MAX_RENDER_SECONDS },
  );

  report({ stage: 'measuring', detail: 'measuring true peak', fraction: 0 });
  const meter = core.createTruePeakMeter(audio.channels, audio.sampleRate);
  try {
    const seconds = audio.frames / audio.sampleRate;
    for (let start = 0; start < audio.frames; start += BLOCK_FRAMES) {
      const frames = Math.min(BLOCK_FRAMES, audio.frames - start);
      const from = start * audio.channels;
      const block = new Float32Array(frames * audio.channels);
      block.set(audio.samples.subarray(from, from + frames * audio.channels));
      meter.add(block, frames);
      // Report at most every few blocks: a progress callback per 8192 frames of an hour-long
      // render would be thousands of DOM writes.
      if (start % (BLOCK_FRAMES * 8) === 0) {
        report({
          stage: 'measuring',
          detail: `${((start / audio.frames) * 100).toFixed(0)}%`,
          fraction: start / audio.frames,
        });
      }
    }

    report({ stage: 'done', detail: 'measured' });
    return {
      dbtp: meter.dbtp(),
      sampleDbfs: meter.samplePeakDbfs(),
      channels: audio.channels,
      sampleRate: audio.sampleRate,
      frames: audio.frames,
      seconds,
      oversampled: meter.oversampled(),
      format: audio.format,
      path: file,
      realTime,
    };
  } finally {
    meter.dispose();
  }
}
