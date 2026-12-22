/**
 * Gate 0, step 5 — A/B the tape extension against the meter readings.
 *
 *   node tools/gate0-tapecheck.mjs
 *
 * The sweep read above 1.0 "percent" at high levels and did not track the input, which is what a
 * saturating tape machine in the signal path looks like, not what a meter looks like. This plays
 * the same tones twice — tape as found, then tape bypassed on both the track and the master — and
 * prints both meter nodes each time, so the difference is attributable.
 *
 * It restores the tape slots to the state it found them in.
 */

import { engineTree } from './luna-connect.mjs';
import { Luna } from './luna-connect.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fmt = (value, digits = 4) => (Number.isFinite(value) ? value.toFixed(digits) : '  -inf');
const db = (value) => (value > 0 ? 20 * Math.log10(value) : Number.NEGATIVE_INFINITY);

async function main() {
  const tree = await engineTree();
  if (!tree) process.exit(1);
  const { luna, session, raw } = tree;
  await session.buses.load();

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

  const slotted = async (path) => {
    const reply = await raw.get(path, { children: false, commands: false });
    const props = reply?.properties ?? reply ?? {};
    const pick = (key) => {
      const value = props[key];
      return value && typeof value === 'object' && 'value' in value ? value.value : value;
    };
    return { enabled: pick('enabled'), pluginName: pick('plugin_name'), presetName: pick('preset_name') };
  };

  // The track the dynamics script left behind.
  await session.tracks.load();
  const calibration = session.tracks.items.find((t) => t.name.value === 'WS Meter calibration');
  if (!calibration) {
    console.log('no "WS Meter calibration" track: run tools/gate0-dynamics.mjs first');
    await luna.close();
    process.exit(1);
  }

  const master = session.master;
  const trackTape = `/sessions/${session.uid}/tracks/${calibration.id}/effects/tape`;
  const masterTape = `/sessions/${session.uid}/buses/${master.id}/effects/tape`;
  const meters = {
    level: `/sessions/${session.uid}/buses/${master.id}/outputs/main/meters/level`,
    tape: `/sessions/${session.uid}/buses/${master.id}/outputs/main/meters/tape`,
  };

  console.log(`track tape slot : ${JSON.stringify(await slotted(trackTape))}`);
  console.log(`master tape slot: ${JSON.stringify(await slotted(masterTape))}\n`);

  const clipTicks = Math.ceil(6 * ((session.transport.tempo.value ?? 120) / 60) * Luna.TICKS_PER_BEAT);

  const measure = async (label) => {
    console.log(`--- ${label}`);
    for (const [index, level] of [[0, -18], [1, -6]]) {
      await session.transport.seek(index * clipTicks);
      await session.transport.play();
      await sleep(1400);
      const levelNode = await readNode(meters.level);
      const tapeNode = await readNode(meters.tape);
      await session.transport.stop();
      await sleep(200);
      console.log(
        `    tone ${String(level).padStart(4)} dBFS   master level=${fmt(levelNode.level)} (${fmt(db(levelNode.level), 3)} dB)   ` +
          `tape=${fmt(tapeNode.level)} (${fmt(db(tapeNode.level), 3)} dB)`,
      );
    }
  };

  const found = { track: await slotted(trackTape), master: await slotted(masterTape) };

  await measure('tape as found');

  // Bypass both slots; some slots may not exist on the track, which is fine (throws are caught).
  await raw.set(`${trackTape}/enabled`, false).catch((error) => console.log(`    track tape: ${error?.code ?? error}`));
  await raw.set(`${masterTape}/enabled`, false).catch((error) => console.log(`    master tape: ${error?.code ?? error}`));
  await sleep(300);
  console.log(`\n  after bypass: track=${JSON.stringify(await slotted(trackTape))} master=${JSON.stringify(await slotted(masterTape))}\n`);

  await measure('tape bypassed');

  // Put the slots back as they were.
  if (found.track.enabled !== undefined) await raw.set(`${trackTape}/enabled`, found.track.enabled).catch(() => {});
  if (found.master.enabled !== undefined) await raw.set(`${masterTape}/enabled`, found.master.enabled).catch(() => {});
  console.log(`\nrestored: track=${JSON.stringify(await slotted(trackTape))} master=${JSON.stringify(await slotted(masterTape))}`);

  await luna.close();
}

await main();
