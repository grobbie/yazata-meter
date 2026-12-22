/**
 * Gate 0, step 8 — is the master bus clean now?
 *
 *   node tools/gate0-mastercheck.mjs
 *
 * Plays the three tones the dynamics script left on the "Yazata's Meter calibration" track and prints
 * the master meter against the value the track meter's exact scale predicts. If the master still
 * carries extensions, its reading will not match; a clean master matches to the last decimal.
 */

import { engineTree, Luna } from './luna-connect.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fmt = (value, digits = 4) => (Number.isFinite(value) ? value.toFixed(digits) : '  -inf');

async function main() {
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
  const readProps = async (path, keys) => {
    const reply = await raw.get(path, { children: false, commands: false });
    const props = reply?.properties ?? reply ?? {};
    return Object.fromEntries(
      keys.map((key) => {
        const value = props[key];
        return [key, value && typeof value === 'object' && 'value' in value ? value.value : value];
      }),
    );
  };

  await session.tracks.load();
  const track = session.tracks.items.find((t) => /calibration/i.test(t.name.value ?? ''));
  if (!track) {
    console.log('no calibration track found: run tools/gate0-dynamics.mjs first');
    await luna.close();
    process.exit(1);
  }

  const base = `/sessions/${session.uid}/buses/${master.id}/outputs/main/meters`;
  console.log(`master tape  : ${JSON.stringify(await readProps(`/sessions/${session.uid}/buses/${master.id}/effects/tape`, ['enabled', 'plugin_name']))}`);
  console.log(`master bus_in: ${JSON.stringify(await readProps(`/sessions/${session.uid}/buses/${master.id}/effects/bus_input`, ['enabled', 'plugin_name']))}`);
  console.log(`master conso : ${JSON.stringify(await readProps(`/sessions/${session.uid}/buses/${master.id}/effects/console`, ['enabled', 'plugin_name']))}`);
  console.log(`master comp  : ${JSON.stringify(await readProps(`/sessions/${session.uid}/buses/${master.id}/effects/bus_compressor`, ['enabled', 'plugin_name']))}`);
  console.log(`input trims  : ${JSON.stringify(await readProps(`/sessions/${session.uid}/buses/${master.id}/controls/input_trim_left`, ['real_value', 'normalized_value']))}\n`);

  const clipTicks = Math.ceil(6 * ((session.transport.tempo.value ?? 120) / 60) * Luna.TICKS_PER_BEAT);
  console.log('tone     predicted percent   master level   master peak   track level');
  for (const [index, level] of [[0, -18], [1, -6], [2, -0.5]]) {
    await session.transport.seek(index * clipTicks);
    await session.transport.play();
    await sleep(1800);
    const masterMeter = await readMeter(`${base}/level`);
    const trackMeter = await readMeter(`/sessions/${session.uid}/tracks/${track.id}/outputs/main/meters/level`);
    await session.transport.stop();
    await sleep(300);
    console.log(
      `${String(level).padStart(6)} dBFS   ${fmt((33 + level) / 33)}          ${fmt(masterMeter.level)}       ${fmt(masterMeter.peak)}      ${fmt(trackMeter.level)}`,
    );
  }

  await luna.close();
}

await main();
