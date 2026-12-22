/**
 * What the Add-On costs LUNA's web view.
 *
 *   node tools/gate3-cost.mjs [secondsPerPhase]
 *
 * docs/DRAWING.md says to measure this from `com.apple.WebKit.GPU` rather than in a browser, so
 * this samples the WebKit helper processes' CPU with the transport stopped and then while a tone
 * plays, with the Add-On's window left exactly as the user has it.
 *
 * Caveat, stated rather than hidden: LUNA's own meters also animate during playback, so the
 * difference between the two phases is an **upper bound** on what this panel costs, not an
 * isolation of it. A true isolation would need the window closed for the first phase, which is the
 * user's window to close.
 */

import { execFileSync } from 'node:child_process';

const secondsPerPhase = Number(process.argv[2] ?? 10);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Per-process CPU for every WebKit helper, sampled from ps. */
function sampleWebKit() {
  const output = execFileSync('ps', ['-Ao', 'pid,%cpu,command'], { encoding: 'utf8' });
  const rows = [];
  for (const line of output.split('\n')) {
    if (!line.includes('com.apple.WebKit')) continue;
    const match = line.trim().match(/^(\d+)\s+([\d.]+)\s+(.*)$/);
    if (!match) continue;
    const [, pid, cpu, command] = match;
    const kind = command.includes('GPU.xpc') ? 'gpu' : command.includes('WebContent') ? 'webcontent' : command.includes('Networking') ? 'networking' : 'other';
    rows.push({ pid: Number(pid), cpu: Number(cpu), kind });
  }
  return rows;
}

async function measure(label, seconds) {
  const samples = [];
  const byProcess = new Map();
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const rows = sampleWebKit();
    const total = rows.reduce((sum, row) => sum + row.cpu, 0);
    samples.push(total);
    for (const row of rows) {
      const key = `${row.kind}:${row.pid}`;
      const entry = byProcess.get(key) ?? [];
      entry.push(row.cpu);
      byProcess.set(key, entry);
    }
    await sleep(1000);
  }
  const mean = samples.reduce((a, b) => a + b, 0) / Math.max(1, samples.length);
  const max = Math.max(...samples);
  console.log(`\n${label} (${samples.length} samples)`);
  console.log(`   total WebKit CPU   mean ${mean.toFixed(1)}%   max ${max.toFixed(1)}%`);
  for (const [key, values] of [...byProcess.entries()].sort()) {
    const average = values.reduce((a, b) => a + b, 0) / values.length;
    console.log(`     ${key.padEnd(20)} mean ${average.toFixed(1)}%  max ${Math.max(...values).toFixed(1)}%`);
  }
  return { mean, max };
}

const tree = await import('./luna-connect.mjs').then((module) => module.engineTree());
if (!tree) process.exit(1);
const { luna, session } = tree;

await session.transport.stop().catch(() => undefined);
await sleep(500);
const idle = await measure('transport stopped', secondsPerPhase);

await session.transport.seek(0);
await session.transport.play();
await sleep(1500); // let playback and both meter sets get going
const playing = await measure('transport playing', secondsPerPhase);

await session.transport.stop();
await luna.close();

console.log(`\ndifference: ${(playing.mean - idle.mean).toFixed(1)}% total WebKit CPU for a metering panel during playback`);
console.log('That difference is an upper bound: LUNA\'s own meters draw during playback too.');
