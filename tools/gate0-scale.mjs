/**
 * Gate 0, step 7 — the scale, measured clean, ascending, with silence between tones.
 *
 *   node tools/gate0-scale.mjs
 *
 * Why each of those three choices:
 *   clean     — tape and summing change the level before the meter, so the meter's scale cannot
 *               be read off a known tone while they are engaged
 *   ascending — a meter decays slowly, so measuring quiet tones straight after loud ones reads
 *               high; ascending order only ever rises into a new tone
 *   silence   — a gap between clips lets the meter settle to silence, so each reading starts from
 *               a known floor instead of the previous tone
 *
 * Measures the track's main-output meter (whose path is exactly known) and the master's at the
 * same time, plus the `peak` property of each, because `level` and `peak` may sit on different
 * scales.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { engineTree, Luna } from './luna-connect.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const audioDir = join(here, 'gate0', 'audio');
const RATE = 48000;
const SECONDS = 3;
const GAP_SECONDS = 1.5;
const SETTLE_MS = 1800;
const CAPTURE_MS = 700;
const POLL_MS = 40;
const LEVELS = [-60, -54, -48, -42, -36, -30, -24, -20, -18, -12, -9, -6, -3, -1, -0.5];

function writeTone(path, peakDbfs) {
  const amplitude = 10 ** (peakDbfs / 20);
  const frames = RATE * SECONDS;
  const data = Buffer.alloc(frames * 2 * 4);
  const period = RATE / 1000;
  for (let n = 0; n < frames; n += 1) {
    const sample = amplitude * Math.sin(2 * Math.PI * ((n % period) / period));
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
  for (const level of LEVELS) writeTone(join(audioDir, `scale-${String(level).replace('.', 'p')}dBFS.wav`), level);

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
    return { level: pick('level'), peak: pick('peak'), clip: pick('clip') };
  };

  const tempo = session.transport.tempo.value ?? 120;
  const ticksPerSecond = (tempo / 60) * Luna.TICKS_PER_BEAT;
  const clipTicks = Math.ceil(SECONDS * ticksPerSecond);
  const step = Math.ceil((SECONDS + GAP_SECONDS) * ticksPerSecond);
  const [track] = await session.newTrack({ name: "Yazata's Meter scale", trackType: 'audio', stemFormat: 'stereo' });

  const meters = {
    track: `/sessions/${session.uid}/tracks/${track.id}/outputs/main/meters/level`,
    master: `/sessions/${session.uid}/buses/${master.id}/outputs/main/meters/level`,
  };

  const rows = [];
  try {
    console.log('peak dBFS |  track level   as dB  |  track peak   as dB  | master level   as dB  | master peak   as dB');
    for (const [index, level] of LEVELS.entries()) {
      const source = await session.importPath(join(audioDir, `scale-${String(level).replace('.', 'p')}dBFS.wav`));
      const startTick = index * step;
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

      const pick = (key, which) => median(samples.map((s) => s[which][key]).filter(Number.isFinite));
      const row = {
        level,
        trackLevel: pick('level', 'track'),
        trackPeak: pick('peak', 'track'),
        masterLevel: pick('level', 'master'),
        masterPeak: pick('peak', 'master'),
      };
      rows.push(row);
      console.log(
        `${String(level).padStart(9)} | ${fmt(row.trackLevel)} ${fmt(db(row.trackLevel), 3).padStart(8)} | ` +
          `${fmt(row.trackPeak)} ${fmt(db(row.trackPeak), 3).padStart(8)} | ` +
          `${fmt(row.masterLevel)} ${fmt(db(row.masterLevel), 3).padStart(8)} | ${fmt(row.masterPeak)} ${fmt(db(row.masterPeak), 3).padStart(8)}`,
      );
    }

    writeFileSync(join(here, 'gate0', 'scale.json'), `${JSON.stringify({ rate: RATE, ascending: true, gapSeconds: GAP_SECONDS, rows }, null, 2)}\n`);
    console.log('\nwrote gate0/scale.json');

    // Fit the upper region as percent = (floor + dBFS) / floor and report the residuals.
    const upper = rows.filter((r) => r.level >= -18 && Number.isFinite(r.trackLevel));
    const slope = (upper[0].trackLevel - upper[upper.length - 1].trackLevel) / (upper[upper.length - 1].level - upper[0].level);
    const floor = -upper[0].level - upper[0].trackLevel / slope;
    console.log(`\nupper region fit: track level = (${floor.toFixed(3)} + dBFS) / ${floor.toFixed(3)}   [slope ${slope.toFixed(6)}/dB]`);
    for (const r of rows) {
      const predicted = (floor + r.level) / floor;
      if (predicted > 0 && Number.isFinite(r.trackLevel)) {
        console.log(`   ${String(r.level).padStart(6)} dBFS  observed ${fmt(r.trackLevel)}  predicted ${fmt(predicted)}  residual ${fmt(r.trackLevel - predicted, 4)}`);
      }
    }
  } finally {
    await track.delete().catch((error) => console.log(`could not delete the scale track: ${error?.code ?? error}`));
    await luna.close();
  }
}

await main();
