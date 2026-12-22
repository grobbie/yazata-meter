// Yazata's Meter: DOM wiring and the live meter.
//
// npm run build bundles this file and everything it imports into dist/main.js, one classic
// script (an IIFE) that index.html loads after vendor/luna.global.js.
//
// Render rules, from docs/DRAWING.md, are what this file is mostly about:
//   * the needle moves by CSS transform, the ladder touches only the LEDs that changed, and the
//     readout is written only when its text changes — nothing here changes layout;
//   * a meter is subscribed only while a session is bound, and the subscription is released
//     before another is taken, so a session switch cannot leave pushes coming for a stale meter.

import { loadCore } from './core/core';
import {
  ADD_ON_ID,
  attachMasterMeter,
  loadCalibration,
  MeterModel,
  saveCalibration,
  type MeterReading,
} from './logic';
import { scanMasterTruePeak } from './truepeak';
import { createVuFace, type VuFace } from './ui/face';
import { createLedLadder, createSevenSegDisplay } from './ui/ladder';

/** The readout is a 10 Hz display: faster is unreadable and costs repaints (docs/DRAWING.md). */
const READOUT_MIN_INTERVAL_MS = 100;

function $(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`index.html has no #${id}`);
  return element;
}

async function main(): Promise<void> {
  const load = await loadCore();

  const faces: VuFace[] = [createVuFace('L', load.core), createVuFace('R', load.core)];
  $('face-left').appendChild(faces[0]!.element);
  $('face-right').appendChild(faces[1]!.element);

  const ladder = createLedLadder();
  $('ladder').appendChild(ladder.element);
  const display = createSevenSegDisplay();
  $('readout').appendChild(display.element);

  const model = new MeterModel(load.core, load.core.defaultCalibrationDbfs);

  // The calibration is this Add-On's own setting, not an engine control: it is not touched for
  // undo and not written to the session. It just has to survive the next launch.
  const calibrationInput = $('calibration') as HTMLInputElement;
  const calibrationOutput = $('calibration-value');
  const showCalibration = (dbfs: number): void => {
    calibrationInput.value = String(dbfs);
    calibrationOutput.textContent = `${dbfs} dBFS`;
  };
  calibrationInput.min = String(load.core.minCalibrationDbfs);
  calibrationInput.max = String(load.core.maxCalibrationDbfs);

  // The readout's unit follows the mode: a live sample peak is dBFS, a measured true peak is
  // dBTP. The two are never the same number and must never be labelled the same.
  const readoutUnit = (): 'dBFS' | 'dBTP' =>
    model.displayMode === 'truepeak' && model.hasTruePeak ? 'dBTP' : 'dBFS';

  // The first render must not be swallowed by the throttle: an idle panel would show its
  // unlit-segment ghost instead of an empty display.
  let lastReadoutAt = Number.NEGATIVE_INFINITY;
  const render = (reading: MeterReading): void => {
    const channels = reading.channels;
    for (let index = 0; index < faces.length; index += 1) {
      // A mono master drives both movements, the way a mono tape feeds both meters.
      const channel = channels[Math.min(index, Math.max(0, channels.length - 1))];
      faces[index]?.setNeedle(channel?.needleDeg ?? -45);
      faces[index]?.setClip(reading.clipped);
    }
    // In TP mode the ladder shows the measured true peak instead of the live level: there is one
    // number from a render, not a stream of them.
    ladder.setLevel(model.displayMode === 'truepeak' && model.hasTruePeak ? model.truePeakDbfs : reading.peakDbfs);

    const now = performance.now();
    if (now - lastReadoutAt >= READOUT_MIN_INTERVAL_MS) {
      lastReadoutAt = now;
      display.setValue(model.displayDbfs, readoutUnit());
    }
  };

  // Which of the two meters the readout is showing, and whether TP has been measured at all.
  const modePeak = $('mode-peak');
  const modeTruePeak = $('mode-truepeak');
  const modeHint = $('mode-hint');
  const paintMode = (): void => {
    const mode = model.displayMode;
    modePeak.classList.toggle('active', mode === 'peak');
    modeTruePeak.classList.toggle('active', mode === 'truepeak');
    modePeak.setAttribute('aria-pressed', String(mode === 'peak'));
    modeTruePeak.setAttribute('aria-pressed', String(mode === 'truepeak'));
    if (mode === 'truepeak' && model.hasTruePeak) {
      modeHint.textContent = 'measured, held';
    } else if (mode === 'truepeak') {
      modeHint.textContent = 'not measured yet';
    } else {
      modeHint.textContent = 'live, held';
    }
  };
  const showMode = (mode: 'peak' | 'truepeak'): void => {
    model.setMode(mode);
    paintMode();
    display.setValue(model.displayDbfs, readoutUnit());
    render(model.idle());
  };

  // The movement is driven by a frame loop as well as by pushes, because LUNA sends nothing at all
  // in silence: without this the needle would freeze at its last reading instead of falling. The
  // loop stops itself once every needle is at rest, so an idle panel asks for no frames at all.
  let frameHandle: number | undefined;
  const frame = (now: number): void => {
    const reading = model.tick(now);
    if (reading) render(reading);
    frameHandle = model.isPushing || !model.atRest ? requestAnimationFrame(frame) : undefined;
  };
  const ensureFrames = (): void => {
    if (frameHandle === undefined) frameHandle = requestAnimationFrame(frame);
  };

  $('reset').addEventListener('click', () => {
    model.reset();
    display.setValue(Number.NEGATIVE_INFINITY, readoutUnit());
    ladder.setLevel(Number.NEGATIVE_INFINITY);
    for (const face of faces) face.setClip(false);
    paintMode();
    $('status').textContent = 'hold reset';
  });

  modePeak.addEventListener('click', () => showMode('peak'));
  modeTruePeak.addEventListener('click', () => showMode('truepeak'));
  paintMode();

  // The true-peak scan. It renders the main bus, which takes as long as the render takes, so the
  // button is disabled while one is running and the status line carries the progress.
  const scanButton = $('scan') as HTMLButtonElement;
  const status = $('status');
  let scanning = false;
  let boundSession: Luna.Session | undefined;
  scanButton.addEventListener('click', (event: MouseEvent) => {
    if (scanning || !boundSession) return;
    // Offline is the default because it is quick. A session whose plugins will not render offline
    // needs the other mode, so holding the modifier asks for a real-time render — a real render at
    // the speed of the session, hence off the main path.
    const realTime = event.altKey;
    scanning = true;
    scanButton.disabled = true;
    const target = boundSession;
    void (async () => {
      try {
        const scan = await scanMasterTruePeak({
          session: target,
          luna,
          core: load.core,
          addOnId: ADD_ON_ID,
          realTime,
          onProgress: (progress) => {
            status.textContent =
              progress.stage === 'measuring'
                ? `measuring true peak ${progress.detail}`
                : `${progress.stage}: ${progress.detail}`;
          },
        });
        model.setTruePeak(scan.dbtp);
        paintMode();
        display.setValue(model.displayDbfs, readoutUnit());
        render(model.idle());
        const oversampled = scan.oversampled ? '' : ' (no oversampling needed at this rate)';
        const mode = scan.realTime ? 'real-time' : 'offline';
        status.textContent =
          `true peak ${scan.dbtp.toFixed(2)} dBTP over ${Math.round(scan.seconds)} s of ` +
          `${scan.channels}ch ${Math.round(scan.sampleRate / 1000)} kHz, ${mode} render${oversampled}`;
      } catch (error) {
        // The message is the engine's or the reader's own; showing it beats a failed button.
        status.textContent = `scan failed: ${error instanceof Error ? error.message : String(error)}`;
      } finally {
        scanning = false;
        scanButton.disabled = false;
      }
    })();
  });

  let releases: Array<() => void> = [];
  const release = (): void => {
    for (const stop of releases) stop();
    releases = [];
  };

  let session: Luna.Session | undefined;
  const bindSession = async (): Promise<() => void> => {
    const current = luna.sessions.current();
    session = current;
    boundSession = current;
    if (!current) {
      $('session').textContent = 'no session';
      $('status').textContent = 'open a session in LUNA';
      scanButton.disabled = true;
      scanButton.title = 'open a session to scan the main bus';
      render(model.idle());
      return () => undefined;
    }
    scanButton.disabled = false;
    scanButton.title = 'render the main bus and measure its true peak (hold ⌥ for a real-time render)';
    await current.ready();
    $('session').textContent = current.name.value ?? current.uid;

    const stops: Array<() => void> = [];
    try {
      stops.push(
        await attachMasterMeter(current, model, (reading) => {
          render(reading);
          ensureFrames();
        }),
      );
      $('status').textContent = 'metering the Main Output';
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      $('status').textContent = `master bus unavailable: ${message}`;
      render(model.idle());
      return () => undefined;
    }

    // The backlight follows the transport, the way a tape machine's meters light when it runs.
    const transport = current.transport;
    const paintPlaying = (): void => {
      for (const face of faces) face.setPlaying(transport.playing.value === true);
    };
    paintPlaying();
    stops.push(transport.playing.onChange(paintPlaying));

    return () => {
      for (const stop of stops) stop();
    };
  };

  let luna: Luna.Client;
  for (;;) {
    try {
      // Inside LUNA the page URL carries ?port=; in a browser this falls back to LUNA on
      // localhost.
      luna = await Luna.connect();
      break;
    } catch (error) {
      $('session').textContent = error instanceof Luna.NotRunning ? 'waiting for LUNA' : 'connection error';
      $('status').textContent = error instanceof Error ? error.message : String(error);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }

  // The calibration the user last chose, clamped on the way out of storage.
  showCalibration(await loadCalibration(luna, load.core));
  model.setCalibration(Number(calibrationInput.value));
  calibrationInput.addEventListener('input', () => {
    const chosen = model.setCalibration(Number(calibrationInput.value));
    showCalibration(chosen);
    void saveCalibration(luna, chosen);
    $('status').textContent = `0 VU = ${chosen} dBFS`;
  });

  // LUNA's standard undo, redo, play and record keys for any key this page does not handle.
  Luna.bindShortcuts(luna);
  await luna.sessions.ready();

  const rebind = async (): Promise<void> => {
    release();
    releases.push(await bindSession());
  };
  luna.sessions.focused.onChange(() => void rebind());
  luna.sessions.onChange(() => void rebind());
  luna.status.onChange(() => {
    if (luna.status.value === 'disconnected') $('status').textContent = 'reconnecting...';
  });
  await rebind();

  // A closed window stops the page; this covers the other ways a page goes away.
  window.addEventListener('pagehide', release);
  window.addEventListener('beforeunload', release);
}

void main();
