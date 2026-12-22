/**
 * Gate 0, step 10 — the meter scale below the knee, at 1 dB resolution around it.
 *
 *   node tools/gate0-tail.mjs
 *
 * The scale is exactly (33 + dBFS) / 33 from 0 down to -20 dBFS (verified to four decimals on
 * both the track meter and a stripped-clean master). Below that the ruler tapers, and this run
 * measures the taper: dense steps through the knee, 2 dB steps thereafter.
 *
 * Measures the track's main-output meter, whose path is exactly known — a tone at a known level,
 * fader at unity, no summing on a track. Nothing is left behind: the track is deleted at the end.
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

// Ascending, so the meter only ever rises into a new tone; silence gaps stop a slow decay from
// inflating the quiet readings.
const LEVELS = [
  -60, -56, -52, -48, -44, -40, -38, -36, -34, -32, -30, -28, -26, -24, -23, -22, -21, -20, -19, -18,
  -16, -14, -12, -10, -8, -6, -4, -2, -1,
];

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
const fmt = (value, digits = 4) => (Number.isFinite(value) ? value.toFixed(digits) : '  -inf');

async function main() {
  mkdirSync(audioDir, { recursive: true });
  for (const level of LEVELS) writeTone(join(audioDir, `tail-${String(level).replace('.', 'p')}dBFS.wav`), level);

  const tree = await engineTree();
  if (!tree) process.exit(1);
  const { luna, session, raw } = tree;
  await session.buses.load();

  const tempo = session.transport.tempo.value ?? 120;
  const ticksPerSecond = (tempo / 60) * Luna.TICKS_PER_BEAT;
  const clipTicks = Math.ceil(SECONDS * ticksPerSecond);
  const step = Math.ceil((SECONDS + GAP_SECONDS) * ticksPerSecond);
  const [track] = await session.newTrack({ name: "Yazata's Meter tail", trackType: 'audio', stemFormat: 'stereo' });
  const meterPath = `/sessions/${session.uid}/tracks/${track.id}/outputs/main/meters/level`;

  const readMeter = async () => {
    const reply = await raw.get(meterPath, { children: false, commands: false });
    const props = reply?.properties ?? reply ?? {};
    const pick = (key) => {
      const value = props[key];
      const unwrapped = value && typeof value === 'object' && 'value' in value ? value.value : value;
      return Array.isArray(unwrapped) ? unwrapped[0] : unwrapped;
    };
    return { level: pick('level'), peak: pick('peak') };
  };

  const rows = [];
  try {
    console.log('peak dBFS  measured percent   formula (33+dB)/33   residual   amplitude-linear-from-knee');
    for (const [index, level] of LEVELS.entries()) {
      const source = await session.importPath(join(audioDir, `tail-${String(level).replace('.', 'p')}dBFS.wav`));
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
        samples.push((await readMeter()).level);
        await sleep(POLL_MS);
      }
      await session.transport.stop();

      const measured = median(samples.filter(Number.isFinite));
      rows.push({ level, percent: measured });
      const formula = (33 + level) / 33;
      const kneeAmp = 10 ** ((level - -20) / 20) * 0.3939; // amplitude-linear below the knee at -20
      console.log(
        `${String(level).padStart(7)}   ${fmt(measured)}          ${fmt(formula)}           ${fmt(measured - formula, 4).padStart(8)}   ${fmt(kneeAmp)}`,
      );
    }

    writeFileSync(join(here, 'gate0', 'scale-tail.json'), `${JSON.stringify({ rate: RATE, rows }, null, 2)}\n`);
    console.log('\nwrote gate0/scale-tail.json');
  } finally {
    await track.delete().catch((error) => console.log(`could not delete the tail track: ${error?.code ?? error}`));
    await luna.close();
  }
}

await main();
