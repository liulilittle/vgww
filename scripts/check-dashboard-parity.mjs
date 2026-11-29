#!/usr/bin/env node
// Gate: dashboard_parity
// The native dashboard and the Web console must count the SAME counters in the
// SAME tile. They drifted three separate times before this gate existed:
//   * P219/P224: relay send-side losses were summed by the Web console but not
//     by the native tile, so the two consoles disagreed on the very fault both
//     were displaying.
//   * P241: the WebUI folded the loss family and the fault family into one
//     "Drops" number, so a capacity refusal read as a packet loss.
// Each time the fix was hand-applied to one side. This gate reads both
// expressions and compares their key sets.
//
// P269: the original gate compared only the two COMPOSITE totals (`lost`,
// `faults`). Every other dashboard tile reads exactly ONE counter, so a tile
// that pointed at the wrong field - or at a field the other console never
// showed - was outside its reach entirely. All three historical drift bugs were
// on single-counter tiles, so the narrow scope never covered the class of
// defect this gate exists to stop. The single-key tiles are compared too.
//
// Usage: node scripts/check-dashboard-parity.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL. Never silently skips.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'dashboard-parity';

function fail(detail) {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
}

const root = process.argv[2];
if (!root) {
  fail('missing <repo-root> argument (usage: node scripts/check-dashboard-parity.mjs <repo-root>)');
}
const base = resolve(root);

function read(rel) {
  try {
    return readFileSync(join(base, rel), 'utf8');
  } catch (e) {
    fail(`cannot read ${rel}: ${e.message}`);
  }
}

const nativeSrc = read('src/ui/pages/dashboard.cpp');
const webSrc = read('www/index.html');

// --- Native: `const uint64_t lost = ...;` / `const uint64_t faults = ...;` ----
function nativeSet(varName) {
  const re = new RegExp(`const uint64_t\\s+${varName}\\s*=([\\s\\S]*?);`);
  const m = re.exec(nativeSrc);
  if (!m) {
    fail(`cannot find \`const uint64_t ${varName} = ...;\` in src/ui/pages/dashboard.cpp - pattern drifted`);
  }
  const body = m[1].replace(/\/\/[^\n]*/g, ''); // drop trailing comments
  const keys = new Set();
  for (const k of body.matchAll(/\.(\w+)\b/g)) {
    // `snapshot.counters.rx_dropped` -> rx_dropped; `snapshot.neighbor_rejections`
    // -> neighbor_rejections. Skip the container names themselves.
    if (k[1] === 'counters' || k[1] === 'stats') continue;
    keys.add(k[1]);
  }
  if (keys.size === 0) {
    fail(`parsed 0 key(s) from the native \`${varName}\` total - pattern drifted, this gate would pass forever`);
  }
  return keys;
}

// --- Native: a tile assigned exactly one counter -----------------------------
// `rx_->SetValue(FormatCount(snapshot.counters.rx_frames));`
function nativeTileKeys(member) {
  const re = new RegExp(`${member}->SetValue\\(([\\s\\S]*?)\\);`);
  const m = re.exec(nativeSrc);
  if (!m) {
    fail(`cannot find \`${member}->SetValue(...)\` in src/ui/pages/dashboard.cpp - pattern drifted`);
  }
  const body = m[1].replace(/\/\/[^\n]*/g, '');
  const keys = new Set();
  for (const k of body.matchAll(/\.(\w+)\b/g)) {
    if (k[1] === 'counters' || k[1] === 'stats') continue;
    keys.add(k[1]);
  }
  return keys;
}

// --- Web: the tile object that renders a given i18n label --------------------
function webSet(label) {
  const at = webSrc.indexOf(`k: t("${label}")`);
  if (at < 0) {
    fail(`cannot find \`k: t("${label}")\` in www/index.html - pattern drifted`);
  }
  const end = webSrc.indexOf('small:', at);
  if (end < 0) {
    fail(`cannot find the end of the "${label}" tile (no \`small:\` marker) - pattern drifted`);
  }
  const seg = webSrc.slice(at, end);
  const keys = new Set();
  // Counters may be written as `s.stats.<k>` or the top-level `s.<k>`.
  for (const k of seg.matchAll(/s\.(?:stats\.)?(\w+)\b/g)) {
    keys.add(k[1]);
  }
  if (keys.size === 0) {
    fail(`parsed 0 key(s) from the Web "${label}" tile - pattern drifted, this gate would pass forever`);
  }
  return keys;
}

// The native tile's total is a local named `lost` (dashboard.cpp:1748); the
// faults total is `faults` (dashboard.cpp:1779).
const totalPairs = [
  ['lost', 'dash.drops'],
  ['faults', 'dash.faults'],
];

// P269: the single-counter tiles. Each native tile member maps to the i18n
// label of the Web tile that must show the SAME field. A tile reading a
// different field on the two consoles is the exact defect P219/P224/P241 were.
const tilePairs = [
  ['rx_', 'dash.rx'],
  ['tx_', 'dash.tx'],
  ['tcp_', 'dash.tcp'],
  ['pass_', 'dash.pass'],
  ['vlan_rx_', 'dash.vrx'],
  ['vlan_tx_', 'dash.vtx'],
  ['arp_', 'dash.arp'],
  ['icmp_', 'dash.icmp'],
];

const problems = [];
for (const [nativeVar, webLabel] of totalPairs) {
  const n = nativeSet(nativeVar);
  const w = webSet(webLabel);
  const onlyNative = [...n].filter((k) => !w.has(k)).sort();
  const onlyWeb = [...w].filter((k) => !n.has(k)).sort();
  if (onlyNative.length > 0) {
    problems.push(`${nativeVar}: counted by the native tile but NOT by the Web "${webLabel}" tile: ${onlyNative.join(', ')}`);
  }
  if (onlyWeb.length > 0) {
    problems.push(`${nativeVar}: counted by the Web "${webLabel}" tile but NOT by the native ${nativeVar} total: ${onlyWeb.join(', ')}`);
  }
}

for (const [member, webLabel] of tilePairs) {
  const n = nativeTileKeys(member);
  const w = webSet(webLabel);
  if (n.size === 0) {
    fail(`parsed 0 key(s) from the native \`${member}\` tile - pattern drifted`);
  }
  const onlyNative = [...n].filter((k) => !w.has(k)).sort();
  const onlyWeb = [...w].filter((k) => !n.has(k)).sort();
  if (onlyNative.length > 0) {
    problems.push(`${member}: the native tile reads ${[...n].join(', ')} but the Web "${webLabel}" tile never reads ${onlyNative.join(', ')}`);
  }
  if (onlyWeb.length > 0) {
    problems.push(`${member}: the Web "${webLabel}" tile reads ${onlyWeb.join(', ')} but the native tile reads ${[...n].join(', ')}`);
  }
}

if (problems.length > 0) {
  console.error(`FAIL ${NAME}: the two consoles disagree on what a tile counts:`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

const summary = totalPairs
  .map(([v, l]) => `${v}/${l}=${nativeSet(v).size}`)
  .join(', ');
const tileSummary = tilePairs
  .map(([m, l]) => `${m}/${l}=1`)
  .join(', ');
console.log(`OK ${NAME} (native and Web tiles count identical key sets: ${summary}; single-counter tiles: ${tileSummary})`);
