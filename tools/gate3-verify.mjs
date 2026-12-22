/**
 * Gate 3 — the Add-On's panel checked against the real engine, both live at once.
 *
 *   node tools/gate3-verify.mjs
 *
 * The page is served to a headless browser by `ua-builder probe` (the runtime LUNA uses is
 * WebKit; this checks the engine side of the contract, not the compositor), while this script
 * plays a known tone through the real session and samples the real master meter at the same time.
 *
 * The check is: the number the panel shows must agree with what the engine's own meter means,
 * converted with the measured scale from docs/gate0-meter-scale.md. The tone is -18 dBFS, which
 * the default calibration calls 0 VU — through the master bus's default extensions (Summing extension,
 * the Tape-machine extension and an Bus compressor) the master meter reads about -16.6 dBFS for it, so the panel
 * is expected to agree with that rather than with -18: the Add-On meters what leaves the master.
 */

import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { engineTree, Luna } from './luna-connect.mjs';

const here = dirname(fileURLToPath(import.meta.url));
// The SDK's CLI, from the Add-On's dev dependency or from a clone beside these tools.
const cliCandidates = [
  join(here, '..', 'addon', 'yazata-meter', 'node_modules', '@uaudio', 'luna-builder-sdk', 'plugins', 'ua-luna-builder', 'sdk', 'cli.js'),
  join(here, 'luna-builder-sdk', 'plugins', 'ua-luna-builder', 'sdk', 'cli.js'),
];
const cli = cliCandidates.find((candidate) => existsSync(candidate));
if (!cli) throw new Error('the LUNA Builder SDK CLI is not installed: run npm install in addon/yazata-meter');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : Number.NaN);

/** The measured scale's inverse, mirroring core/src/meter_scale.rs. */
const RULER = [
  [0, 1],
  [-21, 12 / 33],
  [-27, 9 / 33],
  [-36, 6 / 33],
  [-46, 3 / 33],
  [-60, 0],
];
function meterPercentToDbfs(percent) {
  if (!Number.isFinite(percent) || percent <= 0) return Number.NEGATIVE_INFINITY;
  if (percent >= 1) return (percent - 1) * 33;
  for (let i = 0; i < RULER.length - 1; i += 1) {
    const [upperDbfs, upperPercent] = RULER[i];
    const [lowerDbfs, lowerPercent] = RULER[i + 1];
    if (percent <= upperPercent && percent >= lowerPercent) {
      const span = upperPercent - lowerPercent;
      const t = span > 0 ? (upperPercent - percent) / span : 0;
      return upperDbfs + t * (lowerDbfs - upperDbfs);
    }
  }
  return -60;
}

/** A needle angle back to the reading it represents, so the panel's needle can be checked too. */
function needleDegToDbfs(degrees, calibrationDbfs) {
  const deflection = (degrees + 45) / 90;
  if (deflection <= 0) return Number.NEGATIVE_INFINITY;
  const vu = 20 * Math.log10(deflection / 0.7);
  return vu + calibrationDbfs;
}

async function main() {
  const tree = await engineTree();
  if (!tree) process.exit(1);
  const { luna, session, raw } = tree;
  await session.tracks.load();
  const track = session.tracks.items.find((t) => /calibration/i.test(t.name.value ?? ''));
  if (!track) {
    console.log('no calibration track found: run tools/gate0-dynamics.mjs first');
    await luna.close();
    process.exit(1);
  }
  await session.buses.load();
  const master = session.master;
  const meterPath = `/sessions/${session.uid}/buses/${master.id}/outputs/main/meters/level`;
  const readPercent = async () => {
    const reply = await raw.get(meterPath, { children: false, commands: false });
    const props = reply?.properties ?? reply ?? {};
    const value = props.level;
    const unwrapped = value && typeof value === 'object' && 'value' in value ? value.value : value;
    return Array.isArray(unwrapped) ? unwrapped[0] : unwrapped;
  };

  const samples = [];
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const percent = await readPercent();
      if (Number.isFinite(percent)) samples.push(percent);
      await sleep(100);
    }
  })();

  await session.transport.seek(0);
  await session.transport.play();
  await sleep(2500);
  samples.length = 0; // discard the meter's rise

  const probeUrl = 'http://localhost:8790/?port=4718';
  const wait = "(() => { const t = document.querySelector('.needle')?.style.transform ?? ''; const m = t.match(/-?[0-9.]+/); return m ? Math.abs(Number(m[0])) < 40 : false; })()";
  const expr = "(() => ({ needleL: document.querySelectorAll('.needle')[0]?.style.transform, readout: document.querySelector('.readout')?.dataset.value, aria: document.querySelector('.readout')?.getAttribute('aria-label'), leds: Array.from(document.querySelectorAll('.led')).map((l,i)=>l.getAttribute('opacity')==='1'?i:null).filter(v=>v!==null), status: document.getElementById('status')?.textContent, session: document.getElementById('session')?.textContent }))()";

  console.log('probing the panel while the tone plays...');
  const stdout = await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [cli, 'probe', probeUrl, '--wait', wait, '--timeout', '45000', '--expr', expr],
      { cwd: join(here, '..', 'addon', 'yazata-meter'), timeout: 120_000, maxBuffer: 8 * 1024 * 1024 },
      (error, out) => (error && !out ? reject(error) : resolve(out)),
    );
  });

  sampling = false;
  await sampler;
  await session.transport.stop();

  const match = stdout.match(/\{[\s\S]*\}/);
  const panel = match ? JSON.parse(match[0]) : {};
  const engineMedian = median(samples);
  const engineDbfs = meterPercentToDbfs(engineMedian);
  const needleDegrees = Number((panel.needleL ?? '').match(/-?[0-9.]+/)?.[0] ?? Number.NaN);
  const needleDbfs = needleDegToDbfs(needleDegrees, -18);
  const readoutDbfs = Number(panel.readout ?? Number.NaN);

  console.log(`\nsession            ${panel.session}   (${panel.status})`);
  console.log(`engine samples     ${samples.length}, median percent ${engineMedian.toFixed(4)} -> ${engineDbfs.toFixed(2)} dBFS`);
  console.log(`panel needle       ${panel.needleL} -> ${needleDbfs.toFixed(2)} dBFS at the -18 dBFS calibration`);
  console.log(`panel readout      "${panel.readout}"  (aria: ${panel.aria})`);
  console.log(`panel LEDs lit     ${JSON.stringify(panel.leds)}  (indices are thresholds -30..+3, so 0..4 = -30..-18)`);

  const needleError = Math.abs(needleDbfs - engineDbfs);
  const readoutError = Number.isFinite(readoutDbfs) ? readoutDbfs - engineDbfs : Number.NaN;
  console.log(`\nneedle vs engine   ${needleError.toFixed(2)} dB apart`);
  console.log(
    `readout vs engine  ${Number.isFinite(readoutError) ? `${readoutError.toFixed(2)} dB (the readout holds the loudest reading, so it should be at or above the live level)` : 'no readout value reported'}`,
  );
  const ok = needleError < 1.5 && Number.isFinite(readoutDbfs) && readoutDbfs >= engineDbfs - 1.5;
  console.log(ok ? '\nPASS: the panel agrees with the engine it is metering' : '\nFAIL: the panel disagrees with the engine');

  await luna.close();
  process.exit(ok ? 0 : 1);
}

await main();
