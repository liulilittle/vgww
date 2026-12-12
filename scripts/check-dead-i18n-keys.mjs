#!/usr/bin/env node
// P320: dead native i18n key gate.
//
// `i18n.h` declares the `Str` enum; a key earns its slot only if some product
// source reads it via `Str::Name`. A dead key is not free:
//   * it occupies a slot in every language table and in i18n_gen.bin;
//   * it keeps a stale sentence alive that nothing can correct. WizardSaved was
//     the P319 case - it still read "Settings saved. Starting the service..."
//     after batch37j deleted the restart chain, and stayed because nothing
//     failed when its only caller was removed.
//
// The enum's "append-only tail" comment protects the resource LAYOUT, not the
// individual keys: removing a key is fine as long as all language blocks and
// the generated resource are rebuilt together.
//
// This gate freezes the CURRENT set. It fails on any key that is dead but not
// in the baseline (new dead code) and prints shrink-only guidance for keys that
// came back to life, so the list can only get smaller.
//
// Usage: node scripts/check-dead-i18n-keys.mjs <repo-root> [--update]
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = process.argv[2];
let update = false;
for (let i = 3; i < process.argv.length; i++) {
  if (process.argv[i] === '--update') update = true;
}
if (!root) {
  console.error('FAIL dead-i18n: missing <repo-root> argument');
  process.exit(1);
}
const repo = resolve(root);
const NAME = 'dead-i18n';
function fail(d) {
  console.error(`FAIL ${NAME}: ${d}`);
  process.exit(1);
}

const headerPath = join(repo, 'src/ui/i18n.h');
let header;
try {
  header = readFileSync(headerPath, 'utf8');
} catch {
  fail('cannot read src/ui/i18n.h');
}

// The `enum class Str` body. `_Count` is the sentinel, not a key.
const enumBody = (() => {
  const at = header.indexOf('enum class Str');
  if (at < 0) fail('no `enum class Str` in src/ui/i18n.h');
  const open = header.indexOf('{', at);
  if (open < 0) fail('no enum body after `enum class Str`');
  let depth = 1;
  let i = open + 1;
  while (i < header.length && depth > 0) {
    const c = header[i];
    if (c === '/' && header[i + 1] === '/') {
      const nl = header.indexOf('\n', i);
      i = nl < 0 ? header.length : nl + 1;
      continue;
    }
    if (c === '/' && header[i + 1] === '*') {
      const e = header.indexOf('*/', i + 2);
      i = e < 0 ? header.length : e + 2;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') depth--;
    i++;
  }
  return header.slice(open + 1, i - 1);
})();

const keys = [];
for (const raw of enumBody.split('\n')) {
  const line = raw.replace(/\/\/.*$/, '').trim();
  const m = /^([A-Z][A-Za-z0-9_]*)\s*(?:=[^,]*)?,\s*$/.exec(line);
  if (!m) continue;
  if (m[1] === '_Count') continue;
  keys.push(m[1]);
}
if (keys.length === 0) fail('parsed zero keys from the Str enum');

// Collect `Str::Name` references from every product source. Skip the enum
// header, the language tables (their trailing `// Key` comments name entries
// without reading them), generated artifacts and nested checkouts.
const SKIP_DIRS = new Set(['.git', 'build', 'node_modules', '.opencode', 'out']);
const SKIP_FILES = new Set(['i18n.h', 'i18n.cpp']);
const SOURCE_EXT = /\.(cpp|h|hpp|cc|cxx|mjs|js|ts|tsx)$/i;

const referenced = new Set();
(function walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(full);
      continue;
    }
    if (!e.isFile()) continue;
    if (!SOURCE_EXT.test(e.name)) continue;
    if (SKIP_FILES.has(e.name)) continue;
    let text;
    try {
      if (statSync(full).size > 6 * 1024 * 1024) continue;
      text = readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    if (!text.includes('Str::')) continue;
    const re = /Str::([A-Z][A-Za-z0-9_]*)/g;
    let m;
    while ((m = re.exec(text)) !== null) referenced.add(m[1]);
  }
})(repo);

const dead = keys.filter((k) => !referenced.has(k));

const basePath = join(repo, 'scripts', 'dead-i18n-keys.txt');
const readBaseline = () => {
  let text;
  try {
    text = readFileSync(basePath, 'utf8');
  } catch {
    return null;
  }
  return new Set(
    text
      .split('\n')
      .map((l) => l.replace(/#.*$/, '').trim())
      .filter((l) => l.length > 0),
  );
};

if (update) {
  const body =
    '# Dead native i18n keys frozen by scripts/check-dead-i18n-keys.mjs.\n' +
    '# One key per line. This list may only SHRINK: a key that comes back to\n' +
    '# life must be removed here, and a NEW dead key is a build failure.\n' +
    '# Regenerate: node scripts/check-dead-i18n-keys.mjs <repo-root> --update\n' +
    dead.join('\n') +
    '\n';
  writeFileSync(basePath, body, 'utf8');
  console.log(`OK ${NAME}: baseline written (${dead.length} key(s))`);
  process.exit(0);
}

const baseline = readBaseline();
if (baseline === null) {
  fail(
    `missing scripts/dead-i18n-keys.txt (run with --update to create it from ` +
      `the current ${dead.length} dead key(s))`,
  );
}

const baseSet = baseline;
const newDead = dead.filter((k) => !baseSet.has(k));
const revived = [...baseSet].filter((k) => !dead.includes(k));

if (newDead.length > 0) {
  console.error(
    `FAIL ${NAME}: ${newDead.length} newly dead key(s) - declared in the Str ` +
      `enum but never read from any product source:`,
  );
  for (const k of newDead) console.error(`  - ${k}`);
  console.error(
    'Either wire the key back up, or delete it from src/ui/i18n.h and from ' +
      'every language block in src/ui/i18n.cpp, then run ' +
      'scripts/gen-native-i18n.mjs.',
  );
  process.exit(1);
}
if (revived.length > 0) {
  console.error(
    `FAIL ${NAME}: ${revived.length} key(s) in scripts/dead-i18n-keys.txt are ` +
      `referenced again - remove them from the baseline (this list only ` +
      `shrinks):`,
  );
  for (const k of revived) console.error(`  - ${k}`);
  process.exit(1);
}

console.log(
  `OK ${NAME} (${keys.length} keys, ${dead.length} frozen dead)`,
);
