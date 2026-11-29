#!/usr/bin/env node
// Gate: portmap_status_parity
//
// WHY THIS EXISTS
// ---------------
// P270: the native portmap status line rendered its fault breakdown ONLY inside
// the busy-port branch (`bind_failed > 0 && !failed_ports.empty()`), while the
// Web console had a dedicated `else if (faults > 0)` branch. A relay that
// swallowed completion / loop / re-arm failures without also failing a bind
// therefore printed "Port forwarding is live" (or nothing) on the desktop page
// while the browser reported the faults. The two consoles disagreed on the one
// state an operator must not miss, and no gate looked at BRANCH STRUCTURE -
// dashboard_parity compares the counters inside each tile, not the conditions
// under which a status line is chosen.
//
// This gate pins the ordered set of branch conditions that decide the portmap
// status text. The order matters: a busy port outranks a fault (the rule never
// bound, so its fault line belongs under the same message), and a fault
// outranks the live summary (never claim forwarding works while work is being
// dropped).
//
// Usage: node scripts/check-portmap-status-parity.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL. Never silently skips.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'portmap-status-parity';

function fail(detail) {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
}

const root = process.argv[2];
if (!root) {
  fail('missing <repo-root> argument (usage: node scripts/check-portmap-status-parity.mjs <repo-root>)');
}
const base = resolve(root);

function read(rel) {
  try {
    return readFileSync(join(base, rel), 'utf8');
  } catch (e) {
    fail(`cannot read ${rel}: ${e.message}`);
  }
}

const nativeSrc = read('src/ui/pages/portmap.cpp');
const webSrc = read('www/index.html');

// --- Native: the conditions that select the status text ---------------------
// Each is an `if`/`else if` over the portmap stats. Comment lines are dropped
// first: the P270 rationale quotes the very conditions being matched, and
// matching a comment would make the gate agree with prose instead of code.
const nativeCode = nativeSrc
  .split(/\r?\n/)
  .filter((l) => !/^\s*\/\//.test(l))
  .join('\n');

const nativeBranches = [];
for (const m of nativeCode.matchAll(/\b(?:else\s+)?if\s*\(([^)]*(?:\([^)]*\)[^)]*)*)\)\s*\{/g)) {
  const cond = m[1].replace(/\s+/g, ' ').trim();
  if (/bind_failed|faults|portmaps\.empty/.test(cond)) nativeBranches.push(cond);
}
if (nativeBranches.length === 0) {
  fail('found no portmap status branch conditions in src/ui/pages/portmap.cpp - the pattern drifted, this gate would pass forever');
}

// --- Web: the same conditions ----------------------------------------------
const webCode = webSrc
  .split(/\r?\n/)
  .filter((l) => !/^\s*\/\//.test(l))
  .join('\n');

const webBranches = [];
for (const m of webCode.matchAll(/\b(?:else\s+)?if\s*\(([^)]*(?:\([^)]*\)[^)]*)*)\)\s*\{/g)) {
  const cond = m[1].replace(/\s+/g, ' ').trim();
  if (/bind_failed|faults|rules2\.length/.test(cond)) webBranches.push(cond);
}
if (webBranches.length === 0) {
  fail('found no portmap status branch conditions in www/index.html - the pattern drifted, this gate would pass forever');
}

// --- Normalise both sides to the SAME vocabulary ---------------------------
// The consoles spell the same three states differently:
//   busy  : native `st.bind_failed > 0 && !st.failed_ports.empty()`
//           web    `num("bind_failed") > 0 && busy.length > 0`
//   faults: native `faults > 0`          web `faults > 0`
//   live  : native `!snapshot.portmaps.empty()`   web `rules2.length > 0`
function classify(cond, side) {
  if (/bind_failed/.test(cond)) return 'busy';
  if (/faults/.test(cond)) return 'faults';
  if (side === 'native' && /portmaps\.empty/.test(cond)) return 'live';
  if (side === 'web' && /rules2\.length/.test(cond)) return 'live';
  return `other:${cond}`;
}

const nSeq = nativeBranches.map((c) => classify(c, 'native'));
const wSeq = webBranches.map((c) => classify(c, 'web'));

const problems = [];
if (nSeq.join('>') !== wSeq.join('>')) {
  problems.push(`the status-line branches differ:\n      native: ${nSeq.join(' > ')}\n      web   : ${wSeq.join(' > ')}`);
}
// The three states must ALL be present on both sides: a missing "faults" entry
// is exactly P270 (the desktop page could not show a fault without a busy port).
for (const [side, seq] of [['native', nSeq], ['web', wSeq]]) {
  for (const want of ['busy', 'faults', 'live']) {
    if (!seq.includes(want)) {
      problems.push(`${side} has no "${want}" branch (got: ${seq.join(' > ') || 'none'})`);
    }
  }
}

if (problems.length > 0) {
  console.error(`FAIL ${NAME}:`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

console.log(`OK ${NAME} (both consoles select the portmap status through the same ordered branches: ${nSeq.join(' > ')})`);
