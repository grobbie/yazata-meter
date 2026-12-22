/**
 * Shared connection helper for the Gate 0 scripts.
 *
 * Resolves the SDK from the Add-On's dev dependency — fetched from its public repository — and falls
 * back to a clone beside these tools, which is how it used to arrive. These tools live outside the
 * Add-On folder and are never packed into the distributed .lunaaddon.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const SDK_FILES = ['plugins', 'ua-luna-builder', 'sdk', 'index.cjs'];
const sdkCandidates = [
  join(here, '..', 'addon', 'yazata-meter', 'node_modules', '@uaudio', 'luna-builder-sdk', ...SDK_FILES),
  join(here, 'luna-builder-sdk', ...SDK_FILES),
];
const sdkEntry = sdkCandidates.find((candidate) => existsSync(candidate));
if (!sdkEntry) {
  throw new Error(`the LUNA Builder SDK is not installed. Run npm install in addon/yazata-meter, or clone it to ${join(here, 'luna-builder-sdk')}`);
}

const require = createRequire(import.meta.url);
const sdk = require(sdkEntry);
export const Luna = sdk.Luna ?? sdk.default?.Luna ?? sdk.default;

/** Connects to the running LUNA and returns the pieces the Gate 0 scripts need. */
export async function engineTree() {
  let luna;
  try {
    luna = await Luna.connect();
  } catch (error) {
    console.log(`no LUNA engine: ${error?.code ?? error?.message ?? error}`);
    return null;
  }
  const session = await luna.session();
  if (!session) {
    console.log('LUNA is running but has no session open');
    await luna.close();
    return null;
  }
  await session.ready();
  return { luna, session, raw: luna.raw, Luna };
}
