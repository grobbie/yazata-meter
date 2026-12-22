/**
 * Gate 0, step 11 — the meter scale as a measured table, plus validation on unseen levels.
 *
 *   node tools/gate0-table.mjs
 *
 * The scale is exact — percent = (33 + dBFS) / 33 — from 0 down to -20 dBFS, then tapers. Rather
 * than guess the taper, this measures percent at every dB from -60 to -1 (ascending, silence
 * between tones, track meter on a known path) and then measures six *further* levels the table
 * does not contain, interpolating them, so the table is shown to predict levels it was not
 * measured at rather than merely reproduce its own inputs.
 *
 * Writes gate0/meter-scale.json, which the Add-On's core consumes.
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
const SETTLE_MS = 1500;
const CAPTURE_MS = 600;
const POLL_MS = 40;

const TABLE_LEVELS = Array.from({ length: 60 }, (_, i) => -60 + i); // -60 .. -1
const VALIDATION_LEVELS = [-57.5, -47.5, -39.5, -33.5, -27.5, -25.5, -22.5, -20.5, -13.5, -7.5];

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

/** percent -> dBFS, using the exact formula where it holds and the table below the knee. */
function percentToDbfs(percent, table) {
  if (!Number.isFinite(percent) || percent <= 0) return Number.NEGATIVE_INFINITY;
  const exact = percent * 33 - 33;
  if (exact >= -20) return exact;
  const points = table.filter((p) => Number.isFinite(p.percent)).sort((a, b) => a.level - b.level);
  if (!points.length) return exact;
  if (percent <= points[0].percent) return points[0].level;
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i];
    const b = points[i + 1];
    if (percent >= a.percent && percent <= b.percent) {
      const span = b.percent - a.percent;
      const t = span > 0 ? (percent - a.percent) / span : 0;
      return a.level + t * (b.level - a.level);
    }
  }
  return points[points.length - 1].level;
}

async function main() {
  mkdirSync(audioDir, { recursive: true });
  for (const level of [...TABLE_LEVELS, ...VALIDATION_LEVELS]) {
    writeTone(join(audioDir, `tab-${String(level).replace('.', 'p')}dBFS.wav`), level);
  }

  const tree = await engineTree();
  if (!tree) process.exit(1);
  const { luna, session, raw } = tree;
  await session.buses.load();

  const tempo = session.transport.tempo.value ?? 120;
  const ticksPerSecond = (tempo / 60) * Luna.TICKS_PER_BEAT;
  const clipTicks = Math.ceil(SECONDS * ticksPerSecond);
  const step = Math.ceil((SECONDS + GAP_SECONDS) * ticksPerSecond);
  const [track] = await session.newTrack({ name: "Yazata's Meter table", trackType: 'audio', stemFormat: 'stereo' });
  const meterPath = `/sessions/${session.uid}/tracks/${track.id}/outputs/main/meters/level`;

  const readPercent = async () => {
    const reply = await raw.get(meterPath, { children: false, commands: false });
    const props = reply?.properties ?? reply ?? {};
    const value = props.level;
    const unwrapped = value && typeof value === 'object' && 'value' in value ? value.value : value;
    return Array.isArray(unwrapped) ? unwrapped[0] : unwrapped;
  };

  /** Plays one level and returns the settled meter percent. */
  const measureLevel = async (level, index) => {
    const source = await session.importPath(join(audioDir, `tab-${String(level).replace('.', 'p')}dBFS.wav`));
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
      samples.push(await readPercent());
      await sleep(POLL_MS);
    }
    await session.transport.stop();
    return median(samples.filter(Number.isFinite));
  };

  const table = [];
  try {
    console.log('measuring the table at 1 dB resolution (-60 .. -1 dBFS):');
    for (const [index, level] of TABLE_LEVELS.entries()) {
      const percent = await measureLevel(level, index);
      table.push({ level, percent });
      if (level % 10 === 0 || level >= -22) {
        const exact = percent * 33 - 33;
        console.log(`   ${String(level).padStart(4)} dBFS -> ${fmt(percent)}   (formula would say ${fmt(exact)} dBFS)`);
      }
    }

    console.log('\nvalidating on levels the table does not contain (interpolated):');
    const validation = [];
    for (const [offset, level] of VALIDATION_LEVELS.entries()) {
      const percent = await measureLevel(level, TABLE_LEVELS.length + offset);
      const predicted = percentToDbfs(percent, table);
      const error = predicted - level;
      validation.push({ level, percent, predicted, error });
      console.log(
        `   ${String(level).padStart(6)} dBFS -> percent ${fmt(percent)} -> table says ${fmt(predicted, 3)} dBFS   error ${fmt(error, 3)} dB`,
      );
    }

    const worst = Math.max(...validation.map((v) => Math.abs(v.error)));
    console.log(`\nworst validation error: ${fmt(worst, 3)} dB`);

    writeFileSync(
      join(here, 'gate0', 'meter-scale.json'),
      `${JSON.stringify({ rate: RATE, exactAboveDbfs: -20, formula: 'percent = (33 + dBFS) / 33', table, validation, worstValidationErrorDb: worst }, null, 2)}\n`,
    );
    console.log('wrote gate0/meter-scale.json');
  } finally {
    await track.delete().catch((error) => console.log(`could not delete the table track: ${error?.code ?? error}`));
    await luna.close();
  }
}

await main();
