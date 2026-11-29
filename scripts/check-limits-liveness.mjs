#!/usr/bin/env node
// Gate: limits_liveness
//
// WHY THIS EXISTS
// ---------------
// `src/core/limits.h` documents itself as the single source for every compiled
// -in budget ("Single-sourced here so the config path, the runtime upsert, and
// the reply-frame clamp cannot drift apart"). A constant in that file is a
// claim that some code enforces it. `kMaxStatusEntries` sat there from the
// initial public snapshot and NOTHING ever read it - in either direction: no
// source file, no test. A reader planning a change has no way to tell a real
// budget from a leftover, and the header's whole premise ("the numbers live
// here and the code uses them") quietly stops being true.
//
// This is the same defect class as P257 (`relay_count_` maintained but never
// published) one layer up: a definition that is maintained (kept in the file,
// kept compiling) but never used.
//
// CONTRACT
//   Every `constexpr ... kFoo = ...` in src/core/limits.h must be referenced by
//   name at least once OUTSIDE that header. A constant whose only mention is its
//   own definition is dead by construction: nothing can enforce a budget it
//   never reads.
//
//   Aliases are allowed and expected (`kMaxLeases6Bytes = kMaxLeasesBytes`):
//   an alias still has to be READ somewhere to count as live, exactly like any
//   other constant. That is the point - an alias nobody reads is just as dead.
//
// Usage: node scripts/check-limits-liveness.mjs <repo-root>
// Exit:  0 = every constant is read somewhere; 1 = at least one is dead.
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'limits-liveness';
const HEADER = 'src/core/limits.h';

function fail(detail) {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
}

const root = process.argv[2];
if (!root) {
  fail('missing <repo-root> argument (usage: node scripts/check-limits-liveness.mjs <repo-root>)');
}
const base = resolve(root);

function read(rel) {
  try {
    return readFileSync(join(base, rel), 'utf8');
  } catch (e) {
    fail(`cannot read ${rel}: ${e.message}`);
  }
}

// Every `constexpr <type> kName =` in the header.
const header = read(HEADER);
const declared = [];
for (const m of header.matchAll(/constexpr\s+[A-Za-z_][A-Za-z0-9_:<>]*\s+(k[A-Za-z0-9_]+)\s*=/g)) {
  declared.push(m[1]);
}
if (declared.length === 0) {
  fail(`parsed 0 constant(s) from ${HEADER} - the pattern drifted, this gate would pass forever`);
}

// Every C++ source under src/ and tests/, excluding the header itself.
function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'third_party' || e.name.startsWith('build') || e.name === '_deps') continue;
      walk(p, out);
    } else if (/\.(cpp|h)$/.test(e.name)) {
      out.push(p);
    }
  }
  return out;
}
const sources = [
  ...walk(join(base, 'src'), []),
  ...walk(join(base, 'tests'), []),
].filter((p) => !p.endsWith('limits.h'));
if (sources.length === 0) {
  fail('found 0 source file(s) to search - refusing to report OK');
}

// Build the searchable text once (these trees are small enough).
let haystack = '';
for (const p of sources) {
  try {
    haystack += readFileSync(p, 'utf8');
    haystack += '\n';
  } catch {
    // An unreadable file is a different gate's problem; skipping keeps the
    // liveness answer conservative only if the symbol really is unused, which
    // an unreadable file cannot prove. Fail loudly instead of guessing.
    fail(`cannot read ${p}`);
  }
}

const dead = [];
for (const name of declared) {
  // Word-boundary match: `kMaxDns` must not be satisfied by `kMaxDns6`.
  const re = new RegExp(`\\b${name}\\b`);
  if (!re.test(haystack)) dead.push(name);
}

if (dead.length > 0) {
  console.error(`FAIL ${NAME}: ${dead.length} constant(s) in ${HEADER} are never read outside it - a budget nothing enforces is not a budget:`);
  for (const n of dead) console.error(`  - ${n}`);
  console.error(`  ${declared.length} constant(s) declared; ${declared.length - dead.length} read somewhere.`);
  console.error(`  Fix: delete the constant, or use it where the budget is actually enforced.`);
  process.exit(1);
}

console.log(`OK ${NAME} (${declared.length} constant(s) in ${HEADER}, each read by src/ or tests/)`);
