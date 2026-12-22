/**
 * Where should the true-peak scan's render go?
 *
 *   node tools/gate3-scan-debug.mjs
 *
 * The Add-On can write a render but the SDK has no way to delete a file, so the location matters:
 * a stray WAV in the user's session package would linger and — this session lives in iCloud Drive
 * — would also sync. This tries three candidates and reports which the engine will write and
 * serve:
 *
 *   1. a subfolder of the session package (does the engine create it?)
 *   2. the session package root
 *   3. the system temp directory, which keeps the user's project untouched
 *
 * Cleans up what it can; iCloud's `Mobile Documents` is protected from this shell, so a render
 * left there has to be removed by hand.
 */

import { existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { engineTree } from './luna-connect.mjs';

const ADD_ON_ID = 'com.grobbie.yazatameter';

async function main() {
  const tree = await engineTree();
  if (!tree) process.exit(1);
  const { luna, session } = tree;
  const packagePath = session.sessionPackagePath.value;
  console.log('session package:', packagePath);
  console.log('temp directory :', tmpdir(), '\n');

  const candidates = [
    { label: 'package subfolder', path: `${packagePath}/yazata-meter/yzm-scan-debug.wav` },
    { label: 'package root     ', path: `${packagePath}/yzm-scan-debug.wav` },
    { label: 'temp directory   ', path: join(tmpdir(), `yzm-scan-debug-${session.uid.slice(0, 8)}.wav`) },
  ];

  for (const candidate of candidates) {
    console.log(`--- ${candidate.label}  ${candidate.path}`);
    let bounced;
    try {
      bounced = await session.bounceMain({ outputPath: candidate.path, name: "Yazata's Meter scan debug" });
    } catch (error) {
      console.log(`    bounceMain threw: ${error.code ?? error.name}: ${error.message}`);
      continue;
    }
    console.log(`    reported file: ${bounced.file === candidate.path ? 'the path asked for' : JSON.stringify(bounced.file)}`);
    try {
      await bounced.render.done();
      console.log('    render done');
    } catch (error) {
      console.log(`    render.done() rejected: ${error.code ?? error.message}`);
    }

    let onDisk = 'unknown (not readable from here)';
    try {
      const stats = statSync(bounced.file);
      onDisk = `${stats.size} bytes`;
    } catch (error) {
      onDisk = error.code === 'EPERM' ? 'not readable from here (protected)' : `${error.code}`;
    }
    console.log(`    on disk: ${onDisk}`);

    try {
      const url = await luna.gui.serveMediaFile(ADD_ON_ID, bounced.file);
      console.log(`    serveMediaFile: ok (${url.slice(0, 60)}...)`);
    } catch (error) {
      console.log(`    serveMediaFile: ${error.code}: ${error.message}`);
    }

    await bounced.render.delete().catch(() => undefined);
  }

  await luna.close();
}

await main();
