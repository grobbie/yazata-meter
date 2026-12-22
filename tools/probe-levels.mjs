/**
 * What LUNA's master meter `level` and `peak` actually report, in dBFS.
 *
 *   node tools/probe-levels.mjs [seconds]
 *
 * `level` drives the VU needle and `peak` (held) drives the LED ladder, so whether the needle is
 * peak-driven or average-responding turns on what `level` means. A sine at -18 dBFS RMS has a sample
 * peak of -15 dBFS, so the two answers are 3 dB apart and this tells them apart:
 *
 *   level reads -15 dBFS  -> it is a block peak; the needle is peak-driven
 *   level reads -18 dBFS  -> it is an RMS/average value; the needle is average-responding
 *
 * Plays the session for the requested time (default 2.5 s) and stops it.
 */

import { engineTree } from './luna-connect.mjs';

/** percent -> dBFS, the inverse of the measured LUNA meter scale (docs/gate0-meter-scale.md). */
function percentToDbfs(percent) {
  if (percent <= 0) return Number.NEGATIVE_INFINITY;
  if (percent >= 0.3939) return 33 * percent - 33;
  const points = [
    [0.39394, -20], [0.363636, -21], [0.272727, -27], [0.181818, -36], [0.090909, -46], [0, -60],
  ];
  for (let i = 0; i < points.length - 1; i += 1) {
    const [p0, d0] = points[i];
    const [p1, d1] = points[i + 1];
    if (percent <= p0 && percent >= p1) return d0 + ((percent - p0) * (d1 - d0)) / (p1 - p0);
  }
  return -60;
}

const seconds = Number(process.argv[2] ?? 2.5);
const tree = await engineTree();
if (!tree) process.exit(1);
const { luna, session } = tree;
const meter = session.master?.meter;
if (!meter) {
  console.log('this session has no master bus');
  await luna.close();
  process.exit(1);
}
await meter.load();

const transport = session.transport;
const setPlaying = async (value) => {
  try {
    transport.playing.value = value;
  } catch {
    await transport.playing.set(value);
  }
};

const fmt = (values) =>
  values.map((p) => percentToDbfs(p ?? 0)).map((d) => (d === -Infinity ? '  -inf' : d.toFixed(2).padStart(6))).join('  ');

console.log('  t(ms)   level[dBFS per stream]            peak[dBFS per stream]');
console.log(`  ${'0'.padStart(5)}   (starting playback)`);
await setPlaying(true);
const t0 = Date.now();
let maxLevel = Number.NEGATIVE_INFINITY;
let maxPeak = Number.NEGATIVE_INFINITY;
while (Date.now() - t0 < seconds * 1000) {
  await new Promise((resolve) => setTimeout(resolve, 120));
  const level = [...(meter.level.value ?? [])];
  const peak = [...(meter.peak.value ?? [])];
  for (const d of level.map(percentToDbfs)) if (d > maxLevel) maxLevel = d;
  for (const d of peak.map(percentToDbfs)) if (d > maxPeak) maxPeak = d;
  console.log(`  ${String(Date.now() - t0).padStart(5)}   ${fmt(level)}   ${fmt(peak)}`);
}
await setPlaying(false);
console.log(`\n  loudest level during playback: ${maxLevel.toFixed(2)} dBFS`);
console.log(`  loudest peak  during playback: ${maxPeak.toFixed(2)} dBFS`);
console.log(`  difference (peak - level):     ${(maxPeak - maxLevel).toFixed(2)} dB`);
console.log('\n  A -18 dBFS RMS sine has a -15 dBFS sample peak: read the sine track and compare with -18.');
await luna.close();
