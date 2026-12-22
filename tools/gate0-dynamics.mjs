/**
 * Gate 0, step 3 — the meter's dynamics, and a track the user can read in LUNA.
 *
 *   node tools/gate0-dynamics.mjs
 *
 * Two questions this answers, neither of which the earlier sweep could:
 *
 *   1. Is the published value steady, decaying or stepping? A meter with peak-hold ballistics
 *      makes a median over a short window meaningless, which would explain values that did not
 *      track the input level.
 *   2. What does LUNA's own master meter display for a known signal? That is the reading the
 *      Add-On has to agree with, and only a human looking at the mixer can supply it.
 *
 * It leaves the track in place (three clips at -18, -6 and -0.5 dBFS) so the three readings can
 * be compared in LUNA's own meter; delete the track in LUNA when done.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { engineTree, Luna } from './luna-connect.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const audioDir = join(here, 'gate0', 'audio');
const RATE = 48000;
const SECONDS = 6;
const POLL_MS = 40;
const CLIP_LEVELS = [-18, -6, -0.5];

function writeTone(path, peakDbfs) {
  const amplitude = 10 ** (peakDbfs / 20);
  const frames = RATE * SECONDS;
  const data = Buffer.alloc(frames * 2 * 4);
  for (let n = 0; n < frames; n += 1) {
    const value = amplitude * Math.sin(2 * Math.PI * 1000 * (n / RATE));
    data.writeFloatLE(value, n * 8);
    data.writeFloatLE(value, n * 8 + 4);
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
const fmt = (value, digits = 4) => (typeof value === 'number' ? value.toFixed(digits) : '   n/a');

async function main() {
  mkdirSync(audioDir, { recursive: true });
  const files = CLIP_LEVELS.map((level) =>
    writeTone(join(audioDir, `steady-${String(level).replace('.', 'p')}dBFS.wav`), level),
  );

  const tree = await engineTree();
  if (!tree) process.exit(1);
  const { luna, session, raw } = tree;
  await session.buses.load();
  const master = session.master;
  const base = `/sessions/${session.uid}/buses/${master.id}/outputs/main/meters`;

  const readNode = async (path) => {
    const reply = await raw.get(path, { children: false, commands: false });
    const props = reply?.properties ?? reply ?? {};
    const pick = (key) => {
      const raw = props[key];
      const value = raw && typeof raw === 'object' && 'value' in raw ? raw.value : raw;
      return Array.isArray(value) ? value[0] : value;
    };
    return { level: pick('level'), peak: pick('peak'), units: pick('units') };
  };

  const tempo = session.transport.tempo.value ?? 120;
  const clipTicks = Math.ceil(SECONDS * (tempo / 60) * Luna.TICKS_PER_BEAT);
  const [track] = await session.newTrack({ name: "Yazata's Meter calibration", trackType: 'audio', stemFormat: 'stereo' });

  for (const [index, level] of CLIP_LEVELS.entries()) {
    const source = await session.importPath(files[index]);
    await session.insertClip({
      trackUid: track.id,
      sourceUid: source.id,
      startTick: index * clipTicks,
      stopTick: (index + 1) * clipTicks,
      sourceStopNs: source.length.value ?? SECONDS * 1e9,
    });
  }
  console.log(`track ${track.id} left in the session with ${CLIP_LEVELS.length} clips`);
  console.log(`clips start at bar 1, and each is ${SECONDS} s long: ${CLIP_LEVELS.join(', ')} dBFS\n`);

  // Dynamics: play the -18 dBFS clip and print the series.
  const clipIndex = 0;
  await session.transport.seek(clipIndex * clipTicks);
  await session.transport.play();
  console.log('t (s)     level      peak    | tape level   tape peak');
  const started = Date.now();
  const series = [];
  const deadline = started + 5000;
  while (Date.now() < deadline) {
    const level = await readNode(`${base}/level`);
    const tape = await readNode(`${base}/tape`);
    const t = ((Date.now() - started) / 1000).toFixed(2);
    series.push({ t, level, tape });
    if (series.length % 5 === 0 || series.length < 12) {
      console.log(
        `${t.padStart(5)}   ${fmt(level.level)}   ${fmt(level.peak)}   | ${fmt(tape.level)}    ${fmt(tape.peak)}`,
      );
    }
    await sleep(POLL_MS);
  }
  await session.transport.stop();

  const levels = series.map((s) => s.level.level).filter(Number.isFinite);
  const uniq = [...new Set(levels.map((v) => v.toFixed(4)))];
  console.log(`\nlevel: ${levels.length} reads, ${uniq.length} distinct values, min ${fmt(Math.min(...levels))} max ${fmt(Math.max(...levels))}`);
  console.log(`units: ${series[0]?.level.units}   (meter preference monitor_post_fader_metering is read separately)`);

  await luna.close();
}

await main();
