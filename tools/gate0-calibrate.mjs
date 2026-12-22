/**
 * Gate 0, step 2 — measures the master bus meter's 0..1 scale against known signal levels.
 *
 *   node tools/gate0-calibrate.mjs [--keep]
 *
 * Writes reference tones at known peak levels, imports each into the open session, plays it
 * through the master bus, and records what the meter nodes publish. This is the mapping the VU
 * calibration depends on — the "-18 dBFS" reference is meaningless until it is measured.
 *
 * Three signal shapes, because they separate a peak meter from an averaging one:
 *   sine    — RMS is 3.01 dB below peak, so a peak meter and an RMS meter differ by 3 dB
 *   square  — RMS equals peak, so both kinds of meter agree
 *   burst   — a 100 ms on / 100 ms off sine: an integrating meter reads roughly 3 dB low,
 *             an instantaneous one reads the same as a plain sine
 *
 * It edits the session it runs against: one audio track, one clip per signal, and no tempo write
 * (`set_tempo` answers device.database_error on this build — SDK fact 95). The track is deleted
 * at the end (`--keep` leaves it), but LUNA cannot delete a source from a session package, so the
 * imported tones remain as unused sources. Run it on a scratch session or close without saving.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { engineTree, Luna } from './luna-connect.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const audioDir = join(here, 'gate0', 'audio');
const keep = process.argv.includes('--keep');

const RATE = 48000;
const SECONDS = 4;
const CAPTURE_MS = 2500;
const POLL_MS = 40;

const SIGNALS = [];
for (const level of [-0.5, -6, -12, -18, -24, -30, -40]) {
  SIGNALS.push({ shape: 'sine', level });
}
for (const level of [-0.5, -6, -18]) {
  SIGNALS.push({ shape: 'square', level });
  SIGNALS.push({ shape: 'burst', level });
}

const fileFor = (signal) => join(audioDir, `${signal.shape}-${String(signal.level).replace('.', 'p')}dBFS.wav`);

/** Stereo 32-bit float WAV at a known peak level, in the requested shape. */
function writeSignal(signal) {
  const amplitude = 10 ** (signal.level / 20);
  const frames = RATE * SECONDS;
  const data = Buffer.alloc(frames * 2 * 4);
  const period = RATE / 1000; // 1 kHz
  for (let n = 0; n < frames; n += 1) {
    const phase = (n % period) / period;
    let value = Math.sin(2 * Math.PI * phase);
    if (signal.shape === 'square') value = phase < 0.5 ? 1 : -1;
    if (signal.shape === 'burst' && phase < 0.5) value = 0; // half-wave bursts, 100 ms period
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
  header.writeUInt16LE(3, 20); // IEEE float
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2 * 4, 28);
  header.writeUInt16LE(2 * 4, 32);
  header.writeUInt16LE(32, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  writeFileSync(fileFor(signal), Buffer.concat([header, data]));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (xs) => {
  if (!xs.length) return NaN;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};
const db = (value) => (value > 0 ? 20 * Math.log10(value) : -Infinity);
const fmt = (value, digits = 4) => (Number.isFinite(value) ? value.toFixed(digits) : '  -inf');

async function main() {
  mkdirSync(audioDir, { recursive: true });
  for (const signal of SIGNALS) writeSignal(signal);
  console.log(`wrote ${SIGNALS.length} reference signals to ${audioDir}\n`);

  const tree = await engineTree();
  if (!tree) process.exit(1);
  const { luna, session, raw } = tree;
  await session.buses.load();
  const master = session.master;
  const base = `/sessions/${session.uid}/buses/${master.id}/outputs/main/meters`;
  const nodes = { level: `${base}/level`, tape: `${base}/tape` };

  /** Reads every property of both meter nodes. A `get` also holds the meter open for ~2 s. */
  const read = async (path) => {
    const reply = await raw.get(path, { children: false, commands: false });
    const props = reply?.properties ?? reply ?? {};
    const pick = (key) => {
      const raw = props[key];
      const value = raw && typeof raw === 'object' && 'value' in raw ? raw.value : raw;
      return Array.isArray(value) ? value : undefined;
    };
    return { level: pick('level'), peak: pick('peak'), clip: pick('clip'), units: pick('units') };
  };

  let track;
  try {
    const tempo = session.transport.tempo.value ?? 120;
    const clipTicks = Math.ceil(SECONDS * (tempo / 60) * Luna.TICKS_PER_BEAT);
    [track] = await session.newTrack({ name: "Yazata's Meter calibration", trackType: 'audio', stemFormat: 'stereo' });
    console.log(`track ${track.id} created; session tempo ${tempo} bpm; clip length ${clipTicks} ticks\n`);

    const header = 'signal        peak dBFS   pushes   level med    level max    peak max   |   20log(level med)   20log(peak max)   units';
    console.log(header);
    console.log('-'.repeat(header.length));

    for (const [index, signal] of SIGNALS.entries()) {
      const source = await session.importPath(fileFor(signal));
      const startTick = index * clipTicks;
      await session.insertClip({
        trackUid: track.id,
        sourceUid: source.id,
        startTick,
        stopTick: startTick + clipTicks,
        sourceStopNs: source.length.value ?? SECONDS * 1e9,
      });

      const samples = [];
      await session.transport.seek(startTick);
      await session.transport.play();
      const deadline = Date.now() + CAPTURE_MS;
      while (Date.now() < deadline) {
        const level = await read(nodes.level);
        const tape = await read(nodes.tape);
        samples.push({ level, tape });
        await sleep(POLL_MS);
      }
      await session.transport.stop();

      const levels = samples.map((s) => s.level.level?.[0]).filter((v) => typeof v === 'number');
      const peaks = samples.map((s) => s.level.peak?.[0]).filter((v) => typeof v === 'number');
      const tapeLevels = samples.map((s) => s.tape.level?.[0]).filter((v) => typeof v === 'number');
      const tapePeaks = samples.map((s) => s.tape.peak?.[0]).filter((v) => typeof v === 'number');
      const clips = samples.flatMap((s) => s.level.clip ?? []).filter((v) => typeof v === 'number');
      const units = samples.find((s) => s.level.units)?.level.units;

      const levelMedian = median(levels);
      const levelMax = levels.length ? Math.max(...levels) : NaN;
      const peakMax = peaks.length ? Math.max(...peaks) : NaN;
      const tapeLevelMedian = median(tapeLevels);
      const tapePeakMax = tapePeaks.length ? Math.max(...tapePeaks) : NaN;
      const clipMax = clips.length ? Math.max(...clips) : '-';

      const label = `${signal.shape} ${String(signal.level).padStart(6)}`;
      console.log(
        `${label}   ${String(samples.length).padStart(5)}   ${fmt(levelMedian)}   ${fmt(levelMax)}   ` +
          `${fmt(peakMax)}   |   ${fmt(db(levelMedian), 3).padStart(7)}   ${fmt(db(peakMax), 3).padStart(7)}   ${units}`,
      );
      console.log(
        `              tape node: level med=${fmt(tapeLevelMedian)} (${fmt(db(tapeLevelMedian), 3)} dB)  ` +
          `peak max=${fmt(tapePeakMax)} (${fmt(db(tapePeakMax), 3)} dB)  clip max=${clipMax}`,
      );
    }

    console.log('\npre/post fader test: does either node follow the master gain?');
    const probe = async () => {
      const level = await read(nodes.level);
      const tape = await read(nodes.tape);
      return `level=${fmt(level.level?.[0])} peak=${fmt(level.peak?.[0])}  tape=${fmt(tape.level?.[0])} peak=${fmt(tape.peak?.[0])}`;
    };
    await session.transport.seek(0);
    await session.transport.play();
    await sleep(1200);
    console.log(`  master gain   0 dB : ${await probe()}`);
    await master.gain.real.set(-20);
    await sleep(1200);
    console.log(`  master gain -20 dB : ${await probe()}`);
    await master.gain.real.set(0);
    await sleep(600);
    console.log(`  master gain   0 dB : ${await probe()}`);
    await session.transport.stop();
  } finally {
    if (track && !keep) {
      await track.delete().catch((error) => console.log(`could not delete the track: ${error?.code ?? error}`));
    }
    await luna.close();
  }
}

await main();
