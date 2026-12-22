/**
 * Gate 0, step 1 — read-only. What the master bus meter really publishes.
 *
 *   node tools/gate0-probe.mjs
 *
 * The typed surface (Luna.Meter) exposes level/peak/clip. This dumps the raw nodes underneath
 * the master bus instead, where the engine may publish more than the SDK types: the meters
 * folder holds `level`, `tape` and `sidechain`, every meter carries an undocumented `units`
 * property, and the bus level itself has a `ConsoleInput` meter.
 */

import { engineTree } from './luna-connect.mjs';

const tree = await engineTree();
if (!tree) process.exit(1);

const { luna, session, raw } = tree;
console.log(`LUNA engine connected; session ${session.uid} (${session.name.value ?? 'unnamed'})\n`);

await session.buses.load();
const master = session.master;
if (!master) {
  console.log('no master bus published');
  process.exit(1);
}
console.log(`master bus: ${master.id}  name=${master.name.value}  busType=${master.busType.value}\n`);

for (const [label, path] of [
  ['bus meter (ConsoleInput)', `/sessions/${session.uid}/buses/${master.id}/meters/level`],
  ['main output: level', `/sessions/${session.uid}/buses/${master.id}/outputs/main/meters/level`],
  ['main output: tape', `/sessions/${session.uid}/buses/${master.id}/outputs/main/meters/tape`],
  ['main output: sidechain', `/sessions/${session.uid}/buses/${master.id}/outputs/main/meters/sidechain`],
]) {
  const props = await raw.get(path, { children: false, commands: false });
  const shown = props?.properties ?? props ?? {};
  console.log(`${label}:`);
  for (const key of ['name', 'description', 'units', 'enabled', 'num_streams', 'level', 'peak', 'clip']) {
    if (key in shown) console.log(`    ${key} = ${JSON.stringify(shown[key]?.value ?? shown[key])}`);
  }
  console.log();
}

// The typed view, for comparison with the raw one above.
const meter = master.meter;
await meter.load();
console.log('typed meter view:');
console.log(`    numStreams = ${meter.numStreams.value}`);
console.log(`    level      = ${JSON.stringify(meter.level.value)}`);
console.log(`    peak       = ${JSON.stringify(meter.peak.value)}`);
console.log(`    clip       = ${JSON.stringify(meter.clip.value)}`);
console.log(`    max        = ${meter.max}`);
console.log(`    streams    = ${meter.streams}`);

await luna.close();
