/**
 * Gate 0, step 4 — a dense, settled mapping table for the master bus meter.
 *
 *   node tools/gate0-mapping.mjs [--keep]
 *
 * The settled reading of a steady tone, over two signal shapes and sixteen levels, so the
 * percent -> dBFS relation can be fitted or tabulated instead of guessed. Each tone is played
 * for 2.5 s; the first 1.2 s is discarded (the meter's own rise) and the rest is reduced to a
 * median, because the earlier sweep showed a short window catches the rise and the peak-hold
 * decay rather than the steady value.
 *
 * Its own track is removed afterwards; the track left by gate0-dynamics.mjs is untouched.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { engineTree, Luna } from './luna-connect.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const audioDir = join(here, 'gate0', 'audio');
const keep = process.argv.includes('--keep');

const RATE = 48000;
const SECONDS = 3;
const SETTLE_MS = 1200;
const CAPTURE_MS = 1000;
const POLL_MS = 40;
const LEVELS = [-0.5, -3, -6, -9, -12, -15, -18, -21, -24, -27, -30, -36, -42, -48, -54, -60];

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
const median = (xs) => {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};
const db = (value) => (value > 0 ? 20 * Math.log10(value) : Number.NEGATIVE_INFINITY);
const fmt = (value, digits = 4) => (Number.isFinite(value) ? value.toFixed(digits) : '  -inf');

async function main() {
  mkdirSync(audioDir, { recursive: true });
  const shapes = ['sine', 'square'];
  const clips = [];
  for (const shape of shapes) {
    for (const level of LEVELS) {
      clips.push({ shape, level, path: writeTone(join(audioDir, `${shape}-${String(level).replace('.', 'p')}dBFS.wav`), level, shape) });
    }
  }

  const tree = await engineTree();
  if (!tree) process.exit(1);
  const { luna, session, raw } = tree;
  await session.buses.load();
  const master = session.master;
  const base = `/sessions/${session.uid}/buses/${master.id}/outputs/main/meters`;
  const nodes = { level: `${base}/level`, tape: `${base}/tape` };

  const readNode = async (path) => {
    const reply = await raw.get(path, { children: false, commands: false });
    const props = reply?.properties ?? reply ?? {};
    const pick = (key) => {
      const value = props[key];
      const unwrapped = value && typeof value === 'object' && 'value' in value ? value.value : value;
      return Array.isArray(unwrapped) ? unwrapped[0] : unwrapped;
    };
    return { level: pick('level'), peak: pick('peak') };
  };

  const tempo = session.transport.tempo.value ?? 120;
  const clipTicks = Math.ceil(SECONDS * (tempo / 60) * Luna.TICKS_PER_BEAT);
  const [track] = await session.newTrack({ name: "Yazata's Meter sweep", trackType: 'audio', stemFormat: 'stereo' });
  const rows = [];

  try {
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
        const level = await readNode(nodes.level);
        const tape = await readNode(nodes.tape);
        samples.push({ level, tape });
        await sleep(POLL_MS);
      }
      await session.transport.stop();

      const levelValues = samples.map((s) => s.level.level).filter(Number.isFinite);
      const tapeValues = samples.map((s) => s.tape.level).filter(Number.isFinite);
      const row = {
        shape: clip.shape,
        level: clip.level,
        levelNode: median(levelValues),
        tapeNode: median(tapeValues),
        distinct: new Set(levelValues.map((v) => v.toFixed(6))).size,
        reads: levelValues.length,
      };
      rows.push(row);
      console.log(
        `${clip.shape.padEnd(6)} ${String(clip.level).padStart(6)} dBFS   level=${fmt(row.levelNode)} (${fmt(db(row.levelNode), 3).padStart(7)} dB)   ` +
          `tape=${fmt(row.tapeNode)} (${fmt(db(row.tapeNode), 3).padStart(7)} dB)   distinct=${row.distinct}/${row.reads}`,
      );
    }

    writeFileSync(join(here, 'gate0', 'mapping.json'), `${JSON.stringify({ rate: RATE, shapeSeconds: SECONDS, rows }, null, 2)}\n`);
    console.log(`\nwrote ${join(here, 'gate0', 'mapping.json')}`);
  } finally {
    if (!keep) {
      await track.delete().catch((error) => console.log(`could not delete the sweep track: ${error?.code ?? error}`));
    }
    await luna.close();
  }
}

await main();
