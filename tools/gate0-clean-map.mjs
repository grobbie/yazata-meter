/**
 * Gate 0, step 6 — the percent -> dBFS scale, measured on a clean path.
 *
 *   node tools/gate0-clean-map.mjs
 *
 * With the default extensions engaged (Oxide Tape per track, the tape-machine and summing extensions on the
 * master) the signal reaching the meter is not the signal the Add-On can predict, so the meter's
 * *scale* cannot be read off a known tone. This run bypasses the tape slots on the calibration
 * track and on the master, then measures two meters at once over a dense level set:
 *
 *   track main output  — the tone's level at the meter is known exactly (fader unity, no summing)
 *   master main output — the node the Add-On will actually read
 *
 * Both should land on the same percent -> dBFS curve if the master's remaining extensions are also
 * out of the path; a disagreement is itself the evidence that something nonlinear sits between
 * them. Tape slots are restored to the state the run found them in.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { engineTree, Luna } from './luna-connect.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const audioDir = join(here, 'gate0', 'audio');
const RATE = 48000;
const SECONDS = 3;
const SETTLE_MS = 1200;
const CAPTURE_MS = 1000;
const POLL_MS = 40;
const LEVELS = [-0.5, -3, -6, -9, -12, -18, -24, -30, -36, -42, -48, -60];

function writeTone(path, peakDbfs, shape) {
  const amplitude = 10 ** (peakDbfs / 20);
  const frames = RATE * SECONDS;
  const data = Buffer.alloc(frames * 2 * 4);
  const period = RATE / 1000;
  for (let n = 0; n < frames; n += 1) {
    const phase = (n % period) / period;
    const value = shape === 'square' ? (phase < 0.5 ? 1 : -1) : Math.sin(2 * Math.PI * phase);
    const sample = amplitude * value;
    data.writeFloatLE(sample, n * 8);
    data.writeFloatLE(sample, n * 8 + 4);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2 * 4, 28);
  header.writeUInt16LE(2 * 4, 32);
  header.writeUInt16LE(32, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  writeFileSync(path, Buffer.concat([header, data]));
  return path;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : Number.NaN);
const db = (value) => (value > 0 ? 20 * Math.log10(value) : Number.NEGATIVE_INFINITY);
const fmt = (value, digits = 4) => (Number.isFinite(value) ? value.toFixed(digits) : '  -inf');

async function main() {
  mkdirSync(audioDir, { recursive: true });
  const clips = [];
  for (const shape of ['sine', 'square']) {
    for (const level of LEVELS) {
      clips.push({ shape, level, path: writeTone(join(audioDir, `clean-${shape}-${String(level).replace('.', 'p')}dBFS.wav`), level, shape) });
    }
  }

  const tree = await engineTree();
  if (!tree) process.exit(1);
  const { luna, session, raw } = tree;
  await session.buses.load();
  const master = session.master;

  const readMeter = async (path) => {
    const reply = await raw.get(path, { children: false, commands: false });
    const props = reply?.properties ?? reply ?? {};
    const pick = (key) => {
      const value = props[key];
      const unwrapped = value && typeof value === 'object' && 'value' in value ? value.value : value;
      return Array.isArray(unwrapped) ? unwrapped[0] : unwrapped;
    };
    return { level: pick('level'), peak: pick('peak') };
  };
  const readSlot = async (path) => {
    const reply = await raw.get(path, { children: false, commands: false });
    const props = reply?.properties ?? reply ?? {};
    const pick = (key) => {
      const value = props[key];
      return value && typeof value === 'object' && 'value' in value ? value.value : value;
    };
    return { enabled: pick('enabled'), pluginName: pick('plugin_name') };
  };

  const tempo = session.transport.tempo.value ?? 120;
  const clipTicks = Math.ceil(SECONDS * (tempo / 60) * Luna.TICKS_PER_BEAT);
  const [track] = await session.newTrack({ name: "Yazata's Meter clean sweep", trackType: 'audio', stemFormat: 'stereo' });

  const trackTape = `/sessions/${session.uid}/tracks/${track.id}/effects/tape`;
  const masterTape = `/sessions/${session.uid}/buses/${master.id}/effects/tape`;
  const meters = {
    track: `/sessions/${session.uid}/tracks/${track.id}/outputs/main/meters/level`,
    master: `/sessions/${session.uid}/buses/${master.id}/outputs/main/meters/level`,
  };

  const tapeBefore = { track: await readSlot(trackTape), master: await readSlot(masterTape) };
  console.log(`tape before: track=${JSON.stringify(tapeBefore.track)} master=${JSON.stringify(tapeBefore.master)}`);

  const rows = [];
  try {
    await raw.set(`${trackTape}/enabled`, false).catch(() => {});
    await raw.set(`${masterTape}/enabled`, false).catch(() => {});
    await sleep(300);
    console.log(`tape during: track=${JSON.stringify(await readSlot(trackTape))} master=${JSON.stringify(await readSlot(masterTape))}\n`);

    console.log('shape   peak dBFS   track meter   as dB   | master meter   as dB');
    for (const [index, clip] of clips.entries()) {
      const source = await session.importPath(clip.path);
      const startTick = index * clipTicks;
      await session.insertClip({
        trackUid: track.id,
        sourceUid: source.id,
        startTick,
        stopTick: startTick + clipTicks,
        sourceStopNs: source.length.value ?? SECONDS * 1e9,
      });

      await session.transport.seek(startTick);
      await session.transport.play();
      await sleep(SETTLE_MS);
      const samples = [];
      const deadline = Date.now() + CAPTURE_MS;
      while (Date.now() < deadline) {
        samples.push({ track: await readMeter(meters.track), master: await readMeter(meters.master) });
        await sleep(POLL_MS);
      }
      await session.transport.stop();

      const trackLevel = median(samples.map((s) => s.track.level).filter(Number.isFinite));
      const masterLevel = median(samples.map((s) => s.master.level).filter(Number.isFinite));
      const row = { shape: clip.shape, level: clip.level, track: trackLevel, master: masterLevel };
      rows.push(row);
      console.log(
        `${clip.shape.padEnd(6)} ${String(clip.level).padStart(7)}   ${fmt(trackLevel)}   ${fmt(db(trackLevel), 3).padStart(7)}   | ` +
          `${fmt(masterLevel)}   ${fmt(db(masterLevel), 3).padStart(7)}`,
      );
    }

    writeFileSync(join(here, 'gate0', 'mapping-clean.json'), `${JSON.stringify({ rate: RATE, rows }, null, 2)}\n`);
    console.log('\nwrote gate0/mapping-clean.json');
  } finally {
    if (tapeBefore.track.enabled !== undefined) await raw.set(`${trackTape}/enabled`, tapeBefore.track.enabled).catch(() => {});
    if (tapeBefore.master.enabled !== undefined) await raw.set(`${masterTape}/enabled`, tapeBefore.master.enabled).catch(() => {});
    await track.delete().catch((error) => console.log(`could not delete the sweep track: ${error?.code ?? error}`));
    await luna.close();
  }
}

await main();
