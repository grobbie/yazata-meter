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

/** The render is written here, under the session package, and overwritten by every scan. */
export const SCAN_DIRECTORY = 'ws-meter';
export const SCAN_FILE_NAME = 'wsm-truepeak-scan.wav';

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
}

export interface ScanOptions {
  session: Luna.Session;
  luna: Luna.Client;
  core: MeterCore;
  addOnId: string;
  onProgress?: (progress: ScanProgress) => void;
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
        reject(new Error(`reading the scan render failed with status ${request.status}`));
      }
    };
    request.onerror = () => reject(new Error('reading the scan render failed'));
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

  const packagePath = session.sessionPackagePath.value;
  if (!packagePath) {
    throw new Error('this session has no package folder to write a scan into yet');
  }

  report({ stage: 'rendering', detail: 'bouncing the main bus' });
  // The subfolder keeps the Add-On's file out of the package root; if LUNA will not create it,
  // the root is the fallback rather than a failed scan.
  const inFolder = `${packagePath}/${SCAN_DIRECTORY}/${SCAN_FILE_NAME}`;
  const inRoot = `${packagePath}/${SCAN_FILE_NAME}`;
  let file: string;
  let render: Luna.Render;
  try {
    const bounced = await session.bounceMain({ outputPath: inFolder, name: 'WS Meter true peak scan' });
    render = bounced.render;
    file = bounced.file;
  } catch {
    const bounced = await session.bounceMain({ outputPath: inRoot, name: 'WS Meter true peak scan' });
    render = bounced.render;
    file = bounced.file;
  }

  try {
    await render.done();
  } finally {
    // The render node is only a job record; the file is what the scan needs. Remove the record so
    // LUNA's render list does not fill with scans.
    await render.delete().catch(() => undefined);
  }

  report({ stage: 'reading', detail: 'reading the render' });
  const url = await luna.gui.serveMediaFile(addOnId, file);
  const audio = decodeWav(await readArrayBuffer(url));

  if (audio.channels > 8) {
    throw new Error(`the render has ${audio.channels} channels, more than this core meters`);
  }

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
    };
  } finally {
    meter.dispose();
  }
}
