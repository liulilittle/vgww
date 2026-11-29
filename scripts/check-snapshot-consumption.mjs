#!/usr/bin/env node
// Gate: snapshot_consumption
// Every field of `UiSnapshot` is written by the controller on each publish tick,
// so a field that NOBODY reads is pure cost: the controller still pays whatever
// the getter costs (DhcpActive() takes a shared_mutex; RuleStore::Rev() walks a
// store) at 4 Hz, and the reader gets nothing. That is dead code by C12.
//
// This gate pins the contract: each UiSnapshot member must be read somewhere
// under src/ui (a page, app.cpp, or the controller's own use). Writes
// (`x.field = ...`) do not count.
//
// Usage: node scripts/check-snapshot-consumption.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL. Never silently skips.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';

const NAME = 'snapshot-consumption';

function fail(detail) {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
}

const root = process.argv[2];
if (!root) {
  fail('missing <repo-root> argument (usage: node scripts/check-snapshot-consumption.mjs <repo-root>)');
}
const base = resolve(root);

const headerPath = join(base, 'src', 'ui', 'snapshot.h');
let header;
try {
  header = readFileSync(headerPath, 'utf8');
} catch (e) {
  fail(`cannot read src/ui/snapshot.h: ${e.message}`);
}

// --- 1. Parse the UiSnapshot body -------------------------------------------
const startRe = /struct\s+UiSnapshot\s*\{/;
const sm = startRe.exec(header);
if (!sm) {
  fail('cannot find `struct UiSnapshot {` in src/ui/snapshot.h - pattern drifted, this gate would pass forever');
}
const bodyStart = sm.index + sm[0].length;

// Walk braces to find the matching close of the struct.
let depth = 1;
let i = bodyStart;
while (i < header.length && depth > 0) {
  const c = header[i];
  if (c === '{') depth += 1;
  else if (c === '}') depth -= 1;
  i += 1;
}
if (depth !== 0) {
  fail('unbalanced braces while scanning `struct UiSnapshot` - cannot determine its extent');
}
const body = header.slice(bodyStart, i - 1);

// Member declarations: `Type name = init;` or `Type name;` at struct depth.
// Nested structs/bodies are excluded by only taking lines whose leading depth
// is zero relative to the struct body.
const fields = [];
let relDepth = 0;
for (const rawLine of body.split(/\r?\n/)) {
  // Strip a trailing `//` comment BEFORE matching: the declarations carry
  // `///<` doc comments after the semicolon (`uint64_t seq = 0;  ///< ...`),
  // and an end-anchored regex silently dropped those members - the gate then
  // under-reported instead of failing loudly.
  const code = rawLine.replace(/\/\/.*$/, '').trim();
  if (relDepth === 0 && code.length > 0) {
    const m = /^([A-Za-z_][A-Za-z0-9_:<>, ]*?)\s+([a-z_][A-Za-z0-9_]*)\s*(?:=[^;]*)?;$/.exec(code);
    if (m && !/^(return|using|typedef|friend|static)$/.test(m[1])) {
      fields.push(m[2]);
    }
  }
  for (const ch of rawLine) {
    if (ch === '{') relDepth += 1;
    else if (ch === '}') relDepth -= 1;
  }
}
if (fields.length === 0) {
  fail('parsed 0 UiSnapshot member(s) - the declaration pattern drifted, this gate would pass forever');
}

// --- 2. Collect every read of `.field` under src/ui -------------------------
function walk(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (/\.(cpp|h)$/.test(entry.name)) out.push(p);
  }
  return out;
}

const uiDir = join(base, 'src', 'ui');
let uiFiles;
try {
  uiFiles = walk(uiDir, []);
} catch (e) {
  fail(`cannot walk src/ui: ${e.message}`);
}
if (uiFiles.length === 0) {
  fail('found 0 source file(s) under src/ui - refusing to report OK');
}

// deps for `.field`
const reads = new Map();
for (const p of uiFiles) {
  const text = readFileSync(p, 'utf8');
  const rel = relative(base, p).replace(/\\/g, '/');
  for (const f of fields) {
    const re = new RegExp(`\\.${f}\\b`, 'g');
    let m;
    while ((m = re.exec(text)) !== null) {
      // A WRITE is `.field =` (not `==`), or `.field(` mutation? Only the
      // simple assignment form is excluded; comparisons and calls count as reads.
      const after = text.slice(m.index + m[0].length);
      const isWrite = /^\s*=(?!=)/.test(after);
      if (isWrite) continue;
      if (!reads.has(f)) reads.set(f, []);
      reads.get(f).push(rel);
    }
  }
}

// --- 3. Report unread fields ------------------------------------------------
const unread = fields.filter((f) => !reads.has(f));
if (unread.length > 0) {
  console.error(`FAIL ${NAME}: ${unread.length} UiSnapshot field(s) are written but never read - the controller pays for them on every publish tick and no reader benefits (C12 dead code):`);
  for (const f of unread) console.error(`  - ${f}`);
  console.error(`  ${fields.length} member(s) parsed: ${fields.join(', ')}`);
  process.exit(1);
}

console.log(`OK ${NAME} (${fields.length} UiSnapshot member(s), all read somewhere under src/ui)`);
