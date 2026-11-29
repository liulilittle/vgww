#!/usr/bin/env node
// Gate: route_key_consumption
//
// WHY THIS EXISTS
// ---------------
// P276: `iaid` has been published by GET /api/dhcp6/leases since that endpoint
// existed, and NEITHER console ever rendered it - even though the DHCPv6 lease
// map is keyed by (DUID, IAID), so one client legitimately holds one address
// per IAID and the lease table showed several rows that read identically.
//
// `check-stats-surface-coverage` cannot catch this class: it only parses the
// /api/status handler. Every OTHER GET route (leases, bindings, console,
// system, config, apply-status, portmap, bans, ratelimit) published keys with
// no coverage gate at all. Scanning all of them for the first time found
// `iaid` plus a set of false positives that this gate must NOT report:
//
//   * `bridge_error`  - a duplicate top-level publication of the SAME
//     `GetBridgeError()` value the `bridge.error` sibling carries; the Web code
//     reads the nested one.
//   * `ui_language` / `bind` / `static_bindings` - consumed as a round trip by
//     POST /api/config (read-modify-write), which a bare "did www mention this
//     key" test cannot see.
//   * `available` - a degraded-mode flag of a route MAIN always wires a
//     provider into (main.cpp:1006), so the false branch is test-only.
//   * `attempt_id` - the Web client completes on `completed_id`; attempt_id is
//     the request half of an already-consumed pair.
//
// The contract is therefore deliberately narrow: a key must be read by at
// least one of (www/index.html, src/ui/**/*.cpp, src/web/*.cpp). Keys that are
// deliberately publish-only are listed below WITH the reason, so adding one is
// a decision rather than an oversight.
//
// Usage: node scripts/check-route-key-consumption.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL. Never silently skips.
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'route-key-consumption';

function fail(detail) {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
}

const root = process.argv[2];
if (!root) {
  fail('missing <repo-root> argument (usage: node scripts/check-route-key-consumption.mjs <repo-root>)');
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

function walk(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (/\.(cpp|h)$/.test(entry.name)) out.push(p);
  }
  return out;
}

// Every place a consumer may read a published key: the native UI (src/ui) and
// the Web page. `src/web/web_api.cpp` is deliberately NOT a reader - it is the
// producer, and its own JSON literals would otherwise "consume" every key and
// make this gate pass forever (the P276 self-read trap). The POST round trips
// live in that same file, so they are handled by the ROUND_TRIP set instead of
// a text search.
//
// Line comments are stripped before searching: a doc comment naming a field in
// backticks (`element.h:206` documents `available`) is NOT a reader, and a
// backtick was enough to make this gate immune to its own G3 mutant.
function stripLineComments(text) {
  return text
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, '').replace(/^\s*\*.*$/, ''))
    .join('\n');
}

let readers = stripLineComments(read('www/index.html'));
for (const p of walk(join(base, 'src', 'ui'), [])) {
  readers += '\n' + stripLineComments(readFileSync(p, 'utf8'));
}
// i18n identifiers are DOTTED string literals ("le.iaid", "nav.leases"). Their
// dot satisfied the member-access test, so keeping only the caption made this
// gate survive its own G1 mutant (both real readers deleted, still green).
//
// The pattern is deliberately NARROW: exactly two segments with a lowercase
// first segment, which is the i18n key shape. A config PATH ("dhcp.lease_hours",
// read by SET_FIELDS through getByPath) is a REAL consumer and must survive -
// blanking it produced a false positive in the other direction.
const i18nLabel = /["'][a-z][A-Za-z0-9_]*\.[A-Za-z0-9_]+["']/g;
readers = readers.replace(i18nLabel, '""');

// A TableColumn's first argument is a column ID, not a read of the JSON field:
// `TableColumn{"iaid", Str::ColIaid, ...}` DECLARES the column that renders the
// value; the value itself comes from `row.cells.push_back(...)`. Accepting the
// id made this gate survive its own G5 mutant (both real readers removed, the
// declaration alone still counted).
readers = readers.replace(/TableColumn\{\s*["'][^"']*["']/g, 'TableColumn{""');

// --- 1. Split web_api.cpp into per-route bodies -----------------------------
const routeRe = /server\.Route\(\s*"([A-Z]+)"\s*,\s*"(\/[^"]*)"/g;
const routes = [];
let m;
while ((m = routeRe.exec(api)) !== null) {
  routes.push({ method: m[1], path: m[2], at: m.index, stop: api.length });
}
for (let i = 0; i + 1 < routes.length; i++) routes[i].stop = routes[i + 1].at;

const gets = routes.filter((r) => r.method === 'GET');
if (gets.length === 0) {
  fail('parsed 0 GET route(s) from src/web/web_api.cpp - the route pattern drifted, this gate would pass forever');
}

// --- 2. Publish-only keys, each with the reason it has no reader ------------
const ALLOWED = new Map([
  ['bridge_error', 'duplicate of bridge.error - both call dataplane.GetBridgeError(); the Web client reads the sibling'],
  ['attempt_id', 'request half of the apply-status pair; the client completes on completed_id'],
  ['available', 'degraded-mode flag of a route main.cpp:1006 always wires a provider into (the false branch is test-only)'],
  ['memory', 'raw engine name ("crt ucrt") deliberately NOT shown: both consoles render the plain "system default" label (about.cpp:107-111, index.html:5282, batch29)'],
]);

// Keys the req/res round trip handles inside web_api.cpp itself. They are
// produced by GET and consumed by the matching POST, so a "did the console read
// it" test is the wrong question for them.
//
// `lease_hours` rides the same way: the Settings form owns it through
// SET_FIELDS (`path: "dhcp.lease_hours"`, index.html:5530), so it is read and
// written by getByPath/setByPath with a DYNAMIC path - no literal `.lease_hours`
// member access exists to find.
const ROUND_TRIP = new Set(['static_bindings', 'ui_language', 'ui_scale', 'bind', 'theme', 'lease_hours']);

// --- 3. Check every key of every GET route ----------------------------------
const unread = [];
let totalKeys = 0;
for (const r of gets) {
  const body = api.slice(r.at, r.stop);
  const keys = new Set();
  for (const km of body.matchAll(/\\"([a-z][a-z0-9_]*)\\"\s*:/g)) keys.add(km[1]);
  if (keys.size === 0) {
    fail(`parsed 0 key(s) from the ${r.path} handler - the key pattern drifted, this gate would pass forever`);
  }
  totalKeys += keys.size;
  for (const k of keys) {
    if (ALLOWED.has(k) || ROUND_TRIP.has(k)) continue;
    // A member access or a quoted lookup anywhere a consumer lives. A bare word
    // is not enough - "leases" appears in navigation links and route names.
    //
    // A quoted lookup must be the key ON ITS OWN: an i18n identifier such as
    // "le.iaid" is a LABEL, not a read of the JSON field, and accepting it made
    // this gate survive its own G1 mutant (delete both readers, keep the
    // caption, still green).
    const memberRe = new RegExp(`\\.${k}\\b(?![\\s]*=(?!=))`);
    const quotedRe = new RegExp(`["']${k}["']`);
    if (!memberRe.test(readers) && !quotedRe.test(readers)) {
      unread.push(`${r.path}: ${k}`);
    }
  }
}

// Every allowlist entry must still correspond to a key some route publishes,
// otherwise the list rots into a blanket exemption.
const published = new Set();
for (const r of gets) {
  for (const km of api.slice(r.at, r.stop).matchAll(/\\"([a-z][a-z0-9_]*)\\"\s*:/g)) published.add(km[1]);
}
for (const k of ALLOWED.keys()) {
  if (!published.has(k)) {
    fail(`allowlist entry "${k}" is no longer published by any GET route - drop it instead of carrying a stale exemption`);
  }
}

if (unread.length > 0) {
  console.error(`FAIL ${NAME}: ${unread.length} GET-route key(s) are published and read by NEITHER console nor any server handler:`);
  for (const u of unread) console.error(`  - ${u}`);
  console.error(`  ${gets.length} GET route(s), ${totalKeys} published key(s) checked`);
  process.exit(1);
}

console.log(`OK ${NAME} (${gets.length} GET route(s), ${totalKeys} published key(s), every one read by the Web page, the native UI, or a server handler; ${ALLOWED.size} documented publish-only key(s), ${ROUND_TRIP.size} round-trip key(s))`);
