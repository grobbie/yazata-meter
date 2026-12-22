/**
 * Gate 0, step 9 — confirm one meter scale for both meters, with the master stripped clean.
 *
 *   node tools/gate0-masterclean.mjs
 *
 * A default LUNA session puts the summing extension, the tape-machine extension and the bus compressor on
 * the master bus. All three change the level before the master meter sees it, which is correct
 * behaviour for a meter but useless for measuring the meter's *scale* — and the compressor's
 * makeup gain is why a -60 dBFS tone read -16.5 dBFS at the master.
 *
 * This disables every extension slot on the master, then plays the three calibration tones and
 * compares the master meter against the track meter's exact scale, (33 + dBFS) / 33. Every slot
 * is restored to the state it was found in.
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

  await session.tracks.load();
  const track = session.tracks.items.find((t) => /calibration/i.test(t.name.value ?? ''));
  if (!track) {
    console.log('no calibration track found: run tools/gate0-dynamics.mjs first');
    await luna.close();
    process.exit(1);
  }

  const masterBase = `/sessions/${session.uid}/buses/${master.id}/effects`;
  const slots = ['tape', 'bus_input', 'console', 'bus_compressor'];
  const before = {};
  for (const slot of slots) {
    const reply = await raw.get(`${masterBase}/${slot}`, { children: false, commands: false });
    const props = reply?.properties ?? reply ?? {};
    const pick = (key) => {
      const value = props[key];
      return value && typeof value === 'object' && 'value' in value ? value.value : value;
    };
    before[slot] = { enabled: pick('enabled'), pluginName: pick('plugin_name') };
  }
  console.log('master slots before:');
  for (const slot of slots) console.log(`   ${slot.padEnd(15)} ${JSON.stringify(before[slot])}`);

  const clipTicks = Math.ceil(6 * ((session.transport.tempo.value ?? 120) / 60) * Luna.TICKS_PER_BEAT);
  const readBoth = async () => {
    const masterMeter = await readMeter(`/sessions/${session.uid}/buses/${master.id}/outputs/main/meters/level`);
    const trackMeter = await readMeter(`/sessions/${session.uid}/tracks/${track.id}/outputs/main/meters/level`);
    return { master: masterMeter, track: trackMeter };
  };

  const run = async (label) => {
    console.log(`\n${label}`);
    console.log('tone     predicted   master level   track level   agree?');
    for (const [index, level] of [[0, -18], [1, -6], [2, -0.5]]) {
      await session.transport.seek(index * clipTicks);
      await session.transport.play();
      await sleep(1800);
      const { master: m, track: t } = await readBoth();
      await session.transport.stop();
      await sleep(300);
      const predicted = (33 + level) / 33;
      const agrees = Math.abs(m.level - t.level) < 0.005;
      console.log(
        `${String(level).padStart(6)}   ${fmt(predicted)}      ${fmt(m.level)}        ${fmt(t.level)}      ${agrees ? 'yes' : 'NO'}`,
      );
    }
  };

  try {
    await run('as found');

    for (const slot of slots) {
      if (before[slot].enabled !== undefined) {
        await raw.set(`${masterBase}/${slot}/enabled`, false).catch((error) => console.log(`   ${slot}: ${error?.code ?? error}`));
      }
    }
    await sleep(400);
    await run('with every master extension disabled');

    // Does a silent master really read zero, or does the meter have a floor?
    await session.transport.stop();
    await sleep(2500);
    const silent = await readBoth();
    console.log(`\nmaster in silence: level ${fmt(silent.master.level)}  peak ${fmt(silent.master.peak)}  (track level ${fmt(silent.track.level)})`);
  } finally {
    for (const slot of slots) {
      if (before[slot].enabled !== undefined) {
        await raw.set(`${masterBase}/${slot}/enabled`, before[slot].enabled).catch(() => {});
      }
    }
    const after = {};
    for (const slot of slots) {
      const reply = await raw.get(`${masterBase}/${slot}`, { children: false, commands: false });
      const props = reply?.properties ?? reply ?? {};
      const value = props.enabled;
      after[slot] = value && typeof value === 'object' && 'value' in value ? value.value : value;
    }
    console.log(`\nrestored enabled flags: ${JSON.stringify(after)}`);
    await luna.close();
  }
}

await main();
