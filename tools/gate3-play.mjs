/**
 * Gate 3 driver: keeps a known tone playing on the calibration track so the Add-On's page can be
 * checked against the real engine.
 *
 *   node tools/gate3-play.mjs [seconds]
 *
 * Loops the -18 dBFS clip that the dynamics run left on the "WS Meter calibration" track, because
 * a 6-second clip is shorter than the time a probe needs to start a browser and connect. The tone
 * is the one the default calibration calls 0 VU, so the page should read 0 VU and -18.0 dBFS while
 * this runs.
 */

import { engineTree, Luna } from './luna-connect.mjs';

const seconds = Number(process.argv[2] ?? 90);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const tree = await engineTree();
if (!tree) process.exit(1);
const { luna, session } = tree;
await session.tracks.load();
const track = session.tracks.items.find((t) => t.name.value === 'WS Meter calibration');
if (!track) {
  console.log('no "WS Meter calibration" track in this session: run tools/gate0-dynamics.mjs first');
  await luna.close();
  process.exit(1);
}

const tempo = session.transport.tempo.value ?? 120;
const clipTicks = Math.ceil(6 * (tempo / 60) * Luna.TICKS_PER_BEAT);
console.log(`playing -18 dBFS on "${track.name.value}" for ${seconds}s (0 VU at the default calibration)`);

const deadline = Date.now() + seconds * 1000;
try {
  while (Date.now() < deadline) {
    await session.transport.seek(0);
    await session.transport.play();
    await sleep(Math.min(5600, deadline - Date.now()));
  }
} finally {
  await session.transport.stop().catch(() => undefined);
  await luna.close();
  console.log('stopped');
}
