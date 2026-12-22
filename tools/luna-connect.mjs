/**
 * Shared connection helper for the Gate 0 scripts.
 *
 * Imports the vendored SDK by path rather than by package name, so these tools live outside the
 * Add-On folder and are never packed into the distributed .lunaaddon.
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const sdkEntry = join(here, 'luna-builder-sdk', 'plugins', 'ua-luna-builder', 'sdk', 'index.cjs');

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
