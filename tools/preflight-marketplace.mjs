/**
 * Pre-flight check against the LUNA Add On Marketplace's own rules.
 *
 *   node tools/preflight-marketplace.mjs [--zip <file.lunaaddon>] [--rules <dir>]
 *
 * The marketplace's submission check lives at uaudio-labs/marketplace-tools, and its rules are plain
 * text files. This runs those same rules over the packed `.lunaaddon` and the repository's text
 * files, so a submission can be checked before it is sent rather than after a maintainer reads it.
 *
 * What it reproduces, from `scripts/check_add_on.py`:
 *   * the brand list (`rules/trademarks.txt`) — whole-word, with a space in a name also matching
 *     "-", "_", "." or nothing, and an optional trailing "s";
 *   * the blocked list (`rules/blocked_words.txt`) — the same, with verb endings, over the repo and
 *     Add On names, the release's name and notes, and the `.lunaaddon`'s text files;
 *   * the third-party terms rules (`rules/third_party_terms.txt`, regexes) over the `.lunaaddon`'s
 *     text files, this repository's sources, and the release's name and notes;
 *   * the hardware rules (`rules/hardware.txt`) — USB vendor ids and SysEx maker ids in code;
 *   * media files, by extension *and* by magic bytes, and `data:` audio/video URIs;
 *   * notices marking content confidential or not for distribution.
 *
 * What it cannot reproduce: the parts that need GitHub (the release, its assets, their SHA-256s) and
 * the `Rights` box on the submission issue. Run the real checker before submitting:
 *
 *   git clone https://github.com/uaudio-labs/marketplace-tools
 *   python3 marketplace-tools/scripts/check_add_on.py https://github.com/<owner>/<repo>
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, statSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, relative } from 'node:path';

const here = new URL('..', import.meta.url).pathname;
const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const at = args.indexOf(name);
  return at === -1 ? fallback : args[at + 1];
};
const zipPath = argOf('--zip', join(here, 'addon', 'yazata-meter', 'yazata-meter.lunaaddon'));
const rulesDir = argOf('--rules', null);

// ---- the rules, as the checker reads them ------------------------------------------------------

const RULE_FILES = ['trademarks.txt', 'blocked_words.txt', 'third_party_terms.txt', 'hardware.txt', 'network_hosts.txt'];

function loadRules() {
  const dir = rulesDir ?? mkdtempSync(join(tmpdir(), 'ua-rules-'));
  if (!rulesDir) {
    const base = 'https://raw.githubusercontent.com/uaudio-labs/marketplace-tools/main/scripts/rules';
    for (const name of RULE_FILES) {
      const body = execFileSync('curl', ['-sfL', `${base}/${name}`]).toString();
      writeFileSync(join(dir, name), body);
    }
  }
  return dir;
}

const ruleLines = (dir, name) =>
  readFileSync(join(dir, name), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));

/** The checker's `rule_pattern`: a space in a name also matches "-", "_", "." or nothing. */
function namePattern(names, endings = '') {
  const alternatives = [...names]
    .sort((a, b) => b.length - a.length)
    .map((name) => name.split(/[\s-]+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s_.-]*'));
  return new RegExp(`(?<![A-Za-z0-9])(?:${alternatives.join('|')})${endings}(?![A-Za-z0-9])`, 'gi');
}

// ---- what gets scanned ------------------------------------------------------------------------

const TEXT_EXTENSIONS = new Set([
  '', '.html', '.htm', '.js', '.mjs', '.cjs', '.ts', '.jsx', '.tsx', '.vue', '.css', '.json', '.map',
  '.webmanifest', '.md', '.txt', '.svg', '.xml',
]);
const SOURCE_EXTENSIONS = new Set([
  ...TEXT_EXTENSIONS, '.swift', '.m', '.mm', '.c', '.cc', '.cpp', '.h', '.hpp', '.py', '.rs', '.go',
  '.java', '.kt', '.cs', '.rb', '.sh', '.command', '.ps1', '.toml', '.yml', '.yaml', '.plist',
]);
const MEDIA_EXTENSIONS = new Set([
  '.wav', '.wave', '.aif', '.aiff', '.aifc', '.caf', '.mp3', '.flac', '.ogg', '.oga', '.opus', '.m4a',
  '.aac', '.wma', '.mp4', '.m4v', '.mov', '.webm', '.avi', '.mkv', '.mid', '.midi', '.sf2', '.sfz',
  '.nki', '.nkx', '.exs', '.rex', '.rx2',
]);
const MEDIA_MAGIC = /^(?:RIFF....WAVE|FORM....AIF[FC]|ID3|fLaC|OggS|MThd|....ftyp)/s;
const MEDIA_BASE64 = /^(?:UklGR|Rk9STQ|SUQz|ZkxhQw|T2dnUw|TVRoZA|AAAA[A-Za-z0-9+/]{2}ZnR5c)/;
const MEDIA_URI = /data:(?:audio|video)\//gi;
const NOTICE = /(?<![A-Za-z])(?:confidential|do not (?:re)?distribute|not for (?:re)?distribution|internal use only|trade secret|unauthori[sz]ed (?:copying|reproduction|distribution))(?![A-Za-z])/gi;
const SDK_BUNDLE = 'luna.global.js';
const MAX_SCAN_BYTES = 8 * 1024 * 1024;

function walk(root, into = []) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) walk(path, into);
    else into.push(path);
  }
  return into;
}

const textOf = (path) => {
  if (statSync(path).size > MAX_SCAN_BYTES) return null;
  const bytes = readFileSync(path);
  if (bytes.includes(0)) return null; // binary
  return bytes.toString('utf8');
};

// ---- the check ---------------------------------------------------------------------------------

const rules = loadRules();
const trademark = namePattern(ruleLines(rules, 'trademarks.txt'), 's?');
const profanity = namePattern(ruleLines(rules, 'blocked_words.txt'), '(?:s|es|ed|er|ers|ing|in)?');
const terms = ruleLines(rules, 'third_party_terms.txt')
  .map((line) => {
    const parts = line.split(' | ');
    return { why: (parts[0] ?? '').trim(), regex: parts[1] ? new RegExp(parts[1].trim(), 'gi') : null };
  })
  .filter((rule) => rule.regex);
const hardwareUsb = ruleLines(rules, 'hardware.txt')
  .filter((line) => line.startsWith('usb '))
  .map((line) => parseInt(line.split(' | ')[0].split(' ')[1], 16));
const vendorId = /(?<![A-Za-z0-9_])(?:vendor_?id|id_?vendor|vendor|vid)\s*[:=]\s*(0x[0-9a-f]{1,4}|\d{3,5})(?![0-9a-z])/gi;
/** A vendor id in code counts whether it is written in hex or decimal. */
const vendorValue = (raw) => (raw.toLowerCase().startsWith('0x') ? parseInt(raw, 16) : parseInt(raw, 10));

const findings = [];
const add = (kind, where, what) => findings.push({ kind, where, what });

// The packed Add On: text files, media, notices, and the names inside its manifest.
const unpacked = mkdtempSync(join(tmpdir(), 'ua-addon-'));
execFileSync('unzip', ['-o', '-q', zipPath, '-d', unpacked]);
const packed = walk(unpacked);
const packedText = [];
for (const path of packed) {
  const name = relative(unpacked, path);
  const extension = extname(path).toLowerCase();
  if (MEDIA_EXTENSIONS.has(extension)) add('media', name, `a ${extension} file`);
  const head = readFileSync(path).subarray(0, 16);
  if (MEDIA_MAGIC.test(head.toString('latin1')) || MEDIA_BASE64.test(head.toString('latin1'))) {
    add('media', name, 'an audio/video file by its content, whatever it is named');
  }
  if (!TEXT_EXTENSIONS.has(extension)) continue;
  const text = textOf(path);
  if (text === null) continue;
  packedText.push(name);
  const blanked = text.replace(/[A-Za-z0-9+/=]{200,}/g, '');
  if (name.endsWith(SDK_BUNDLE)) continue; // the SDK's own bundle names other companies
  for (const match of blanked.matchAll(MEDIA_URI)) add('media', name, `an embedded data:${match[0]} URI`);
  for (const match of blanked.matchAll(NOTICE)) add('notice', name, `"${match[0]}"`);
  for (const match of blanked.matchAll(profanity)) add('profanity', name, `"${match[0]}"`);
  for (const rule of terms) for (const match of blanked.matchAll(rule.regex)) add('terms', name, `${rule.why}: "${match[0]}"`);
  for (const match of blanked.matchAll(vendorId)) {
    if (hardwareUsb.includes(vendorValue(match[1]))) add('hardware', name, `${match[0]} (a maker the rules name)`);
  }
}

// The repository's own text files, which the release's source scan covers.
const repoText = [];
for (const path of walk(here)) {
  if (path.includes('node_modules') || path.includes('/.git/') || path.includes('luna-builder-sdk') || path.includes('/target/')) continue;
  const extension = extname(path).toLowerCase();
  if (!SOURCE_EXTENSIONS.has(extension)) continue;
  const text = textOf(path);
  if (text === null) continue;
  const name = relative(here, path);
  repoText.push(name);
  const blanked = text.replace(/[A-Za-z0-9+/=]{200,}/g, '');
  for (const rule of terms) for (const match of blanked.matchAll(rule.regex)) add('terms', name, `${rule.why}: "${match[0]}"`);
  for (const match of blanked.matchAll(vendorId)) {
    if (hardwareUsb.includes(vendorValue(match[1]))) add('hardware', name, `${match[0]} (a maker the rules name)`);
  }
}

// The names, which the trademark check reads (and the profanity check too).
// LUNA reads the shallowest manifest.json outside __MACOSX; find it rather than assume a folder name.
const manifests = packed
  .filter((path) => path.endsWith('manifest.json') && !path.includes('__MACOSX'))
  .sort((a, b) => a.split('/').length - b.split('/').length);
if (manifests.length === 0) {
  console.log('no manifest.json inside the .lunaaddon: nothing to check');
  process.exit(2);
}
const manifest = JSON.parse(readFileSync(manifests[0], 'utf8'));
const names = [['Add On name', manifest.title ?? manifest.name ?? ''], ['Add On id', manifest.id ?? '']];
const flavours = [['Add On name', manifest.title ?? ''], ['Add On id', manifest.id ?? ''], ['manifest description', manifest.description ?? ''], ['package_name', manifest.package_name ?? ''], ['manufacturer', manifest.manufacturer ?? '']];
for (const [what, value] of flavours) {
  for (const match of String(value).matchAll(trademark)) add('trademark', `manifest ${what}`, `"${match[0]}"`);
}
for (const [what, value] of names) {
  for (const match of String(value).matchAll(profanity)) add('profanity', what, `"${match[0]}"`);
}

// ---- report ------------------------------------------------------------------------------------

const grouped = findings.reduce((into, finding) => {
  (into[finding.kind] ??= []).push(`${finding.where}: ${finding.what}`);
  return into;
}, {});
console.log(`rules      ${rules}`);
console.log(`addon      ${zipPath} (${packed.length} files, ${packedText.length} text)`);
console.log(`repo       ${repoText.length} text/source files scanned`);
console.log('');
if (findings.length === 0) {
  console.log('no findings: nothing for a maintainer to review under these rules');
} else {
  console.log(`findings (these hold a submission for review, they do not fail it):`);
  for (const [kind, list] of Object.entries(grouped)) {
    console.log(`\n  ${kind} (${list.length})`);
    for (const line of list.slice(0, 12)) console.log(`    ${line}`);
    if (list.length > 12) console.log(`    ... and ${list.length - 12} more`);
  }
}
rmSync(unpacked, { recursive: true, force: true });
process.exit(findings.length === 0 ? 0 : 1);
