#!/usr/bin/env node
// Gate: persistence_paused_parity
//
// WHY THIS EXISTS
// ---------------
// /api/status publishes THREE "the writer is PAUSED" flags:
//   dhcp.persistence_paused, dhcp6.persistence_paused, rules.persist_blocked
// A paused writer is not the same state as a FAILED write. The store refuses to
// attempt a write while blocked (`dhcp.cpp:1102`, `web_api.cpp:688`), so
// `persist_failures` stays 0 while the on-disk document no longer matches
// memory - and a restart silently drops every change made since. The Web
// console has tested the paused flag directly since batch85/86
// (www/index.html:4922 for rules, :5432/:5443 for the two lease families).
//
// P275 measured the native side: `UiSnapshot` carried NO paused field at all,
// and the leases page (src/ui/pages/leases.cpp) and firewall page
// (src/ui/pages/firewall.cpp) both tested only the failure COUNTERS. A paused
// store therefore rendered the calm "these bindings live only for this process"
// hint (leases) and no hint at all (firewall) - the exact opposite of the
// warning the browser showed for the same state.
//
// check-stats-surface-coverage could not catch this: its contract is "read by
// the native UI **and/or** the Web console", so a key that only the browser
// reads passes. That leniency is deliberate - the two sides spell the same
// value differently (`bridge.state` vs `snapshot.bridge_state`), so requiring
// both would be 50 false positives. This gate pins the NARROW, checkable part:
// the flags that mean "nothing on disk matches memory" must reach BOTH
// surfaces, because "your configuration is not saved" is not a hint one console
// may keep to itself.
//
// Usage: node scripts/check-persistence-paused-parity.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL. Never silently skips.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'persistence-paused-parity';

function fail(detail) {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
}

const root = process.argv[2];
if (!root) {
  fail('missing <repo-root> argument (usage: node scripts/check-persistence-paused-parity.mjs <repo-root>)');
}
const base = resolve(root);

function read(rel) {
  try {
    return readFileSync(join(base, rel), 'utf8');
  } catch (e) {
    fail(`cannot read ${rel}: ${e.message}`);
  }
}

const api = read('src/web/web_api.cpp');
const snap = read('src/ui/snapshot.h');
const controller = read('src/ui/controller.cpp');
const web = read('www/index.html');
const leases = read('src/ui/pages/leases.cpp');
const firewall = read('src/ui/pages/firewall.cpp');

const problems = [];

// --- 1. The published flags --------------------------------------------------
// Each entry: the JSON flag, the object that carries it, and the C++ accessor
// that reads the real state. The accessor is asserted so this gate cannot pass
// by pattern-matching a name that no longer exists.
const FLAGS = [
  {
    json: 'persistence_paused',
    object: 'dhcp',
    accessor: 'DhcpPersistBlocked',
    snapshotField: 'dhcp_persist_paused',
    consumer: { file: 'src/ui/pages/leases.cpp', label: 'leases page' },
  },
  {
    json: 'persistence_paused',
    object: 'dhcp6',
    accessor: 'Dhcp6PersistBlocked',
    snapshotField: 'dhcp6_persist_paused',
    consumer: { file: 'src/ui/pages/leases.cpp', label: 'leases page' },
  },
  {
    json: 'persist_blocked',
    object: 'rules',
    accessor: 'PersistBlocked',
    snapshotField: 'rules_persist_paused',
    consumer: { file: 'src/ui/pages/firewall.cpp', label: 'firewall page' },
  },
];

// The published side: each flag must actually be emitted inside its object.
for (const f of FLAGS) {
  const marker = `\\"${f.object}\\":{`;
  const at = api.indexOf(marker);
  if (at < 0) fail(`cannot find the "${f.object}" object in /api/status - the pattern drifted, this gate would pass forever`);
  // The object ends at the next sibling opener or at the handler tail; a simple
  // bounded window is enough because every flag is emitted inside its own block.
  const window = api.slice(at, at + 3000);
  if (!window.includes(`\\"${f.json}\\":`)) {
    problems.push(`/api/status.${f.object} does not emit "${f.json}" - the Web console reads it, so the key vanished from under it`);
  }
}

// --- 2. The Web side must still READ each flag -------------------------------
for (const f of FLAGS) {
  if (!new RegExp(`\\b${f.json}\\b`).test(web)) {
    problems.push(`www/index.html no longer reads "${f.json}" - the browser stopped warning about a paused ${f.object} writer, which is the P275 defect in reverse`);
  }
}

// --- 3. UiSnapshot must CARRY the state (the native side's only channel) -----
for (const f of FLAGS) {
  if (!new RegExp(`\\b${f.snapshotField}\\b`).test(snap)) {
    problems.push(`UiSnapshot has no "${f.snapshotField}" member - the native console has no way to see that the ${f.object} writer is paused`);
  }
  if (!new RegExp(`\\b${f.snapshotField}\\b`).test(controller)) {
    problems.push(`controller.cpp never publishes "${f.snapshotField}" - the snapshot field stays at its default, so every native page reads "not paused" forever`);
  }
}

// --- 4. The publisher must read the REAL state, not a constant ---------------
for (const f of FLAGS) {
  if (!new RegExp(`\\b${f.accessor}\\s*\\(`).test(api) && !new RegExp(`\\b${f.accessor}\\s*\\(`).test(controller)) {
    problems.push(`neither web_api.cpp nor controller.cpp calls "${f.accessor}()" - the paused state is not read anywhere`);
  }
}

// --- 5. The consumer page must TEST the paused flag, not only the counters ---
// This is the P275 shape: `persist_failures > 0` alone renders a paused store as
// healthy because a blocked writer never increments the failure counter.
for (const f of FLAGS) {
  const consumer = read(f.consumer.file);
  if (!new RegExp(`\\b${f.snapshotField}\\b`).test(consumer)) {
    problems.push(`${f.consumer.file} does not read snapshot.${f.snapshotField} - the ${f.consumer.label} cannot warn about a paused ${f.object} writer (P275)`);
  }
}

// A paused store and a failed write are DIFFERENT states; the consumer must
// accept either. Requiring the field NAME to merely appear is a fake test: the
// first version of this gate passed mutation M1, which deleted
// `|| persist_paused` from the leases branch while leaving the declaration in
// place. The real invariant is REACHABILITY - the flag must flow into an
// `if`/`else if` condition. Two shapes are legal:
//   A. the field is tested directly inside a condition
//   B. `bool local = ... field ...;` and `local` is tested inside a condition
function matchBrace(text, openAt) {
  let depth = 0;
  for (let i = openAt; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"') { i += 1; while (i < text.length && text[i] !== '"') { if (text[i] === '\\') i += 1; i += 1; } continue; }
    if (c === '(') depth += 1;
    else if (c === ')') { depth -= 1; if (depth === 0) return i + 1; }
  }
  return -1;
}
function conditionsOf(text) {
  const out = [];
  for (const m of text.matchAll(/\b(?:else\s+)?if\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = matchBrace(text, open);
    if (close > 0) out.push(text.slice(open, close));
  }
  return out;
}
function consumerTestsFlag(consumer, field) {
  if (conditionsOf(consumer).some((c) => new RegExp(`\\b${field}\\b`).test(c))) {
    return { ok: true, how: `${field} is tested directly in a condition` };
  }
  const decl = new RegExp(`(?:const\\s+)?bool\\s+([A-Za-z_]\\w*)\\s*=(?:(?!;)[\\s\\S])*?\\b${field}\\b(?:(?!;)[\\s\\S])*?;`).exec(consumer);
  if (!decl) {
    return { ok: false, how: `${field} is neither tested in a condition nor carried by a bool local` };
  }
  const local = decl[1];
  if (conditionsOf(consumer).some((c) => new RegExp(`\\b${local}\\b`).test(c))) {
    return { ok: true, how: `${field} feeds bool "${local}", which is tested in a condition` };
  }
  return { ok: false, how: `${field} feeds bool "${local}", but "${local}" never reaches an if/else-if condition` };
}
for (const f of FLAGS) {
  const consumer = read(f.consumer.file);
  const verdict = consumerTestsFlag(consumer, f.snapshotField);
  if (!verdict.ok) {
    problems.push(`${f.consumer.file}: ${verdict.how} - the ${f.consumer.label} would render a paused ${f.object} writer as healthy (P275)`);
  }
}

// --- 6. Refuse a vacuous pass ------------------------------------------------
// The three flags above are the whole population today. If a future refactor
// renames them, the FLAGS table becomes dead and this gate would print OK while
// checking nothing.
let liveFlags = 0;
for (const f of FLAGS) {
  if (new RegExp(`\\b${f.snapshotField}\\b`).test(snap) && new RegExp(`\\b${f.json}\\b`).test(web)) liveFlags += 1;
}
if (liveFlags === 0) {
  fail('checked 0 live persistence-paused flag(s) - every entry in FLAGS is dead, refusing to report OK');
}

if (problems.length > 0) {
  console.error(`FAIL ${NAME}: ${problems.length} persistence-paused gap(s):`);
  for (const p of problems) console.error(`  - ${p}`);
  console.error(`  ${liveFlags}/${FLAGS.length} flag(s) verified across /api/status, UiSnapshot, controller.cpp and the consuming native page`);
  process.exit(1);
}

console.log(`OK ${NAME} (${FLAGS.length} paused-writer flag(s): each is published under /api/status, read by the Web console, carried by UiSnapshot, published by controller.cpp and tested by its native page)`);
