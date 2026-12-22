#!/usr/bin/env node
// Gate: stats_surface_coverage
// /api/status publishes a `stats` object. A counter that reaches the API but is
// rendered by NEITHER console is invisible work: the data plane increments it on
// every frame, the JSON carries it, and no operator can ever see it. That is how
// arp_replies / icmp_replies went unnoticed - both were published and mirrored
// into UiSnapshot, and neither the native dashboard nor the Web console ever
// displayed them.
//
// Contract: every published `stats` key must be READ by at least one console
// (native: src/ui/**/*.cpp, web: www/index.html). A key that is only assigned
// (native `counters.<k> = ...`) does not count - that is plumbing, not a reader.
//
// Usage: node scripts/check-stats-surface-coverage.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL. Never silently skips.
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'stats-surface-coverage';

function fail(detail) {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
}

const root = process.argv[2];
if (!root) {
  fail('missing <repo-root> argument (usage: node scripts/check-stats-surface-coverage.mjs <repo-root>)');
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

// --- 1. Extract the `stats` object keys from the /api/status handler ---------
const routeAt = api.indexOf('"/api/status"');
if (routeAt < 0) {
  fail('cannot find the "/api/status" route in src/web/web_api.cpp - pattern drifted, this gate would pass forever');
}
// The handler body ends at the next server.Route( call.
const nextRoute = api.indexOf('server.Route(', routeAt);
const handler = api.slice(routeAt, nextRoute < 0 ? api.length : nextRoute);

const statsAt = handler.indexOf('\\"stats\\":{');
if (statsAt < 0) {
  fail('cannot find the `stats` object inside the /api/status handler - pattern drifted');
}
// It closes at `},\"dataplane_error\"` (the next top-level member).
const statsEnd = handler.indexOf('},\\"dataplane_error\\"', statsAt);
if (statsEnd < 0) {
  fail('cannot find the end of the `stats` object (no `},\\"dataplane_error\\"` marker) - pattern drifted');
}
const statsBody = handler.slice(statsAt, statsEnd);

// `<< ",\"key\":"` emits one key. The leading `stats` literal is not a member.
const published = [];
for (const m of statsBody.matchAll(/\\"([a-z][a-z0-9_]*)\\"\s*:/g)) {
  if (m[1] !== 'stats' && !published.includes(m[1])) published.push(m[1]);
}
if (published.length === 0) {
  fail('parsed 0 stats key(s) from the /api/status handler - the emitting pattern drifted, this gate would pass forever');
}

// --- 1b. The OTHER sub-objects of /api/status ------------------------------
// P253: the gate originally covered only `stats`, so the same defect class
// survived in the sibling objects - `leases6_count`, `bindings6_count` and
// `rules.recoveries` were published and read by neither console. Each object is
// delimited by brace matching (they are emitted as `\"name\":{ ... }`).
const subObjects = ['dhcp', 'dhcp6', 'bridge', 'web', 'rules', 'portmap_health'];
const byObject = new Map();
for (const obj of subObjects) {
  const at = handler.indexOf('\\"' + obj + '\\":{');
  if (at < 0) continue; // not every build emits every object; absence is not a defect
  const bodyStart = at + ('\\"' + obj + '\\":{').length - 1;
  let depth = 0;
  let end = -1;
  for (let p = bodyStart; p < handler.length; p += 1) {
    const ch = handler[p];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) { end = p + 1; break; }
    }
  }
  if (end < 0) {
    fail(`cannot find the end of the "${obj}" object in the /api/status handler - pattern drifted`);
  }
  const body = handler.slice(at, end);
  const keys = [];
  for (const m of body.matchAll(/\\"([a-z][a-z0-9_]*)\\"\s*:/g)) {
    if (m[1] !== obj && !keys.includes(m[1])) keys.push(m[1]);
  }
  if (keys.length === 0) {
    fail(`parsed 0 key(s) from the "${obj}" object - pattern drifted, this gate would pass forever`);
  }
  byObject.set(obj, keys);
}

// --- 2. Native console: src/ui/**/*.cpp ------------------------------------
function walk(dir, out) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.cpp$/.test(e.name)) out.push(p);
  }
  return out;
}
const nativeFiles = walk(join(base, 'src', 'ui'), []);
if (nativeFiles.length === 0) fail('found 0 native UI source file(s) - refusing to report OK');
const native = nativeFiles.map((p) => readFileSync(p, 'utf8')).join('\n');

const web = read('www/index.html');

// --- 3. A key needs a RENDERER, not just a copy -----------------------------
// Trap this gate fell into on the first run: the data plane's `Stats` and the
// UI's `Counters` carry the SAME member names, and `controller.cpp` contains
// `stats.arp_replies.load(...)` followed by `out.arp_replies = ...`. A plain
// `\.<k>` search matched the Stats READ (which only feeds the snapshot) and
// reported OK for a counter no console ever paints.
//
// So the native side only counts a use that starts at `counters.<k>` and is NOT
// an assignment - that is the snapshot member being handed to a formatter.
const unread = [];
for (const k of published) {
  // Native: `counters.<k>` read (assignment to it is plumbing, not a renderer).
  const nativeRead = new RegExp(`counters\\.${k}\\b(?![\\s]*=(?!=))`);
  const inNative = nativeRead.test(native);
  const inWeb = new RegExp(`\\b${k}\\b`).test(web);
  if (!inNative && !inWeb) unread.push(k);
}

// --- 3b. Controller-to-dashboard DATA-FLOW ---------------------------------
// P2 (LoadCounters miss): a counter can be READ by the dashboard and still be
// dead - if the controller never ASSIGNS it, the snapshot field stays at its
// default 0 forever. The check above ("is the key read by a console?") went
// green for `rate_table_dropped` / `handler_errors` even though LoadCounters
// mirrored neither: dashboard.cpp summed both into the faults tile, but the
// snapshot value was always 0. A reader exists; the producer is missing.
//
// Contract: every `counters.<k>` the native dashboard READS must be ASSIGNED
// by the controller (LoadCounters for plane counters, Collect for the two
// relay counters). This is the whole bug class, not just these two fields.
const controller = read('src/ui/controller.cpp');
const dashboard = read('src/ui/pages/dashboard.cpp');

const dashboardReadSet = new Set();
for (const m of dashboard.matchAll(/counters\.([a-z][a-z0-9_]*)\b(?![\s]*=(?!=))/g)) {
  dashboardReadSet.add(m[1]);
}
const controllerAssignedSet = new Set();
for (const m of controller.matchAll(/\b(?:out|counters)\.([a-z][a-z0-9_]*)\s*=(?!=)/g)) {
  controllerAssignedSet.add(m[1]);
}
if (dashboardReadSet.size === 0) {
  fail('parsed 0 `counters.<k>` reads from dashboard.cpp - pattern drifted, this gate would pass forever');
}
if (controllerAssignedSet.size === 0) {
  fail('parsed 0 counter assignments from controller.cpp - pattern drifted, this gate would pass forever');
}
const unmapped = [...dashboardReadSet].filter((k) => !controllerAssignedSet.has(k)).sort();

// --- 1d. Array-valued members of /api/status -------------------------------
// P266: the scalar sweep below still missed the ARRAY shape. `\"name\":[` is a
// list, not a scalar, so the negative lookahead skipped it entirely - the same
// blind spot the object/scalar split had before P265. Arrays are checked with
// the same member/quoted standard as the scalar and sibling cases.
const arrayKeys = [];
for (const m of handler.matchAll(/\\"([a-z][a-z0-9_]*)\\"\s*:\s*\[/g)) {
  if (!arrayKeys.includes(m[1])) arrayKeys.push(m[1]);
}
const unreadArrays = [];
for (const k of arrayKeys) {
  const memberAccess = new RegExp(`\\.${k}\\b(?![\\s]*=(?!=))`);
  const quotedLookup = new RegExp(`["\x27]${k}["\x27]`);
  const inNative = memberAccess.test(native);
  const inWeb = memberAccess.test(web) || quotedLookup.test(web);
  if (!inNative && !inWeb) unreadArrays.push(k);
}
// Sibling objects use their own JSON names on both sides (the native snapshot
// carries the same identifiers), so a plain word search is the right test.
//
// P253: a BARE word search is not enough for these - `leases` matches the
// navigation link `href="#leases"` and a comment header, so a count key looked
// "consumed" while no code ever read the number. Require a member access or a
// quoted lookup: `.key` (both sides; the Web code uses
// `num(d4, "persist_failures")` so the quoted form must count too).
const unreadObjectKeys = [];
for (const [obj, keys] of byObject) {
  for (const k of keys) {
    const memberAccess = new RegExp(`\\.${k}\\b(?![\\s]*=(?!=))`);
    const quotedLookup = new RegExp(`["']${k}["']`);
    const inNative = memberAccess.test(native);
    const inWeb = memberAccess.test(web) || quotedLookup.test(web);
    if (!inNative && !inWeb) unreadObjectKeys.push(`${obj}.${k}`);
  }
}

// --- 1c. The TOP-LEVEL scalars of /api/status -----------------------------
// P265: this gate covered `stats` and six sibling objects, so the scalars that
// sit directly on /api/status - alongside dataplane_running and dataplane_error
// - were never checked. `dhcp_active` and `dhcp6_active` were published there
// and read by neither console: the operator could see the plane running and the
// DHCP counters, but not whether either DHCP server was actually serving.
//
// A top-level scalar is `\"name\":` whose value is NOT an object/array opener;
// objects and arrays are covered above.
const scalarKeys = [];
for (const m of handler.matchAll(/\\"([a-z][a-z0-9_]*)\\"\s*:\s*(?!\{|\[)/g)) {
  if (!scalarKeys.includes(m[1])) scalarKeys.push(m[1]);
}
if (scalarKeys.length === 0) {
  fail('parsed 0 top-level scalar key(s) from the /api/status handler - pattern drifted, this gate would pass forever');
}

const unreadScalars = [];
for (const k of scalarKeys) {
  // Same standard as the siblings: a member access or a quoted lookup on either
  // side. A bare word is not enough - "dhcp" appears in navigation links.
  const memberAccess = new RegExp(`\\.${k}\\b(?![\\s]*=(?!=))`);
  const quotedLookup = new RegExp(`["']${k}["']`);
  const inNative = memberAccess.test(native);
  const inWeb = memberAccess.test(web) || quotedLookup.test(web);
  if (!inNative && !inWeb) unreadScalars.push(k);
}

if (unread.length > 0 || unreadObjectKeys.length > 0 || unreadScalars.length > 0 || unreadArrays.length > 0 || unmapped.length > 0) {
  const total = unread.length + unreadObjectKeys.length + unreadScalars.length + unreadArrays.length + unmapped.length;
  console.error(`FAIL ${NAME}: ${total} /api/status key(s) are published but rendered by NEITHER console - the data plane counts them and no operator can see them:`);
  for (const k of unread) console.error(`  - stats.${k}`);
  for (const k of unreadObjectKeys) console.error(`  - ${k}`);
  for (const k of unreadScalars) console.error(`  - ${k} (top-level)`);
  for (const k of unreadArrays) console.error(`  - ${k} (array)`);
  for (const k of unmapped) console.error(`  - counters.${k} (dashboard reads it, but LoadCounters/Collect never assigns it - snapshot value is always 0)`);
  console.error(`  ${published.length} stats key(s) + ${[...byObject].reduce((a, [, v]) => a + v.length, 0)} sibling key(s) + ${scalarKeys.length} top-level scalar(s) + ${arrayKeys.length} array(s) checked; ${dashboardReadSet.size} dashboard counters checked for controller assignment`);
  process.exit(1);
}

const siblingTotal = [...byObject].reduce((a, [, v]) => a + v.length, 0);
// Diagnostics: print the per-key side table so a tightening of the standard can
// be sized before it lands. Enabled by env var only; the default run is unchanged.
if (process.env.STATS_COVERAGE_TABLE) {
  const rows = [];
  for (const k of published) {
    const memberAccess = new RegExp(`\\.${k}\\b(?![\\s]*=(?!=))`);
    const quotedLookup = new RegExp(`["']${k}["']`);
    rows.push({
      key: 'stats.' + k,
      n: new RegExp(`counters\\.${k}\\b(?![\\s]*=(?!=))`).test(native),
      w: new RegExp(`\\b${k}\\b`).test(web),
    });
  }
  for (const [obj, keys] of byObject) {
    for (const k of keys) {
      const memberAccess = new RegExp(`\\.${k}\\b(?![\\s]*=(?!=))`);
      const quoted = new RegExp(`["']${k}["']`);
      rows.push({ key: obj + '.' + k, n: memberAccess.test(native), w: memberAccess.test(web) || quoted.test(web) });
    }
  }
  for (const k of scalarKeys) {
    const memberAccess = new RegExp(`\\.${k}\\b(?![\\s]*=(?!=))`);
    const quoted = new RegExp(`["']${k}["']`);
    rows.push({ key: '(scalar) ' + k, n: memberAccess.test(native), w: memberAccess.test(web) || quoted.test(web) });
  }
  for (const k of arrayKeys) {
    const memberAccess = new RegExp(`\\.${k}\\b(?![\\s]*=(?!=))`);
    const quoted = new RegExp(`["']${k}["']`);
    rows.push({ key: '(array) ' + k, n: memberAccess.test(native), w: memberAccess.test(web) || quoted.test(web) });
  }
  const onlyN = rows.filter((r) => r.n && !r.w);
  const onlyW = rows.filter((r) => !r.n && r.w);
  console.log(`TABLE rows=${rows.length} both=${rows.length - onlyN.length - onlyW.length} nativeOnly=${onlyN.length} webOnly=${onlyW.length}`);
  for (const r of onlyN) console.log('  native-only ' + r.key);
  for (const r of onlyW) console.log('  web-only    ' + r.key);
}

console.log(`OK ${NAME} (${published.length} stats key(s) + ${siblingTotal} sibling key(s) across ${byObject.size} object(s) + ${scalarKeys.length} top-level scalar(s) + ${arrayKeys.length} array(s), each read by the native UI and/or the Web console)`);
