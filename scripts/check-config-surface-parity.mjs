#!/usr/bin/env node
// Gate: config_surface_parity
//
// WHY THIS EXISTS
// ---------------
// P258 found `ipv6.dns` (the RDNSS server list): the native settings page could
// edit it, GET /api/config published it, and the Web form simply had no field.
// The value was never LOST - the settings form is a LOAD -> EDIT -> SAVE
// round-trip, so an untouched key is echoed straight back. The defect is
// invisible in every existing test: nothing crashes, nothing disappears, the
// operator just cannot change that value from the browser, ever.
//
// That gap was found BY HAND, one field at a time. Batch206/P147/P2-4 found the
// mirror-image gap (`rx_poll_ms`, `rx_flush_eager`, `web.enabled` published by
// the loader but omitted by GET, so a full-replacement save reset the operator's
// value to the default) - also by hand, also three separate times. The rule is
// the same in both directions and it was never executable:
//
//   every leaf of Config that round-trips through the config document must be
//   reachable from BOTH editing surfaces (native + Web), or be listed here with
//   a reason.
//
// WHY EXEMPTIONS ARE A FLAT FILE OF EXPLICIT PATHS
// ------------------------------------------------
// "missing" is not the same as "not wanted". `web.bind` is read-only natively,
// `web.token` is a secret that GET must never emit, `dhcp.static_bindings` are
// managed by the leases page. Each of those is a DELIBERATE decision, and a gate
// that cannot express "deliberate" forces the next author to either lie or
// bypass it. So every exemption carries a written reason and this file is the
// single place where the decision lives. An exemption that no longer matches a
// real gap is itself a defect (it would hide a future regression), so stale
// entries fail too.
//
// WHAT IT COMPARES (three independent sources)
//   persisted  `Config::ToJsonString` in src/core/config.cpp - the leaf keys of
//              the document that is written to disk and read back on start.
//   published  GET /api/config in src/web/web_api.cpp - the keys the Web form
//              loads. A full-replacement POST cannot preserve what it never saw.
//   webform    `SET_FIELDS` in www/index.html - the Web form's editable fields.
//   native     the `add_text`/`add_select`/... control ids in
//              src/ui/pages/settings.cpp mapped to Config paths by NATIVE_FIELDS.
//
// Usage: node scripts/check-config-surface-parity.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL. Never silently skips.
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'config-surface-parity';
const ALLOWLIST = 'scripts/config-surface.allowlist';

function fail(detail) {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
}

const root = process.argv[2];
if (!root) {
  fail('missing <repo-root> argument (usage: node scripts/check-config-surface-parity.mjs <repo-root>)');
}
const base = resolve(root);

function read(rel) {
  try {
    return readFileSync(join(base, rel), 'utf8');
  } catch (e) {
    fail(`cannot read ${rel}: ${e.message}`);
  }
}

// The native settings control id -> Config path map. A control that edits a
// value has exactly one path; the id is what Build() assigns, so a control
// deleted from the page also disappears from here and the field is reported.
const NATIVE_FIELDS = {
  'settings.mode': 'mode',
  'settings.adapter_pick': 'adapter',
  'settings.vlan_id': 'vlan.id',
  'settings.gateway_ip': 'gateway.ipv4',
  'settings.gateway_mask': 'gateway.mask',
  'settings.gateway_mac': 'gateway.mac',
  'settings.dhcp_enabled': 'dhcp.enabled',
  'settings.dhcp_pool_start': 'dhcp.pool',
  'settings.dhcp_pool_end': 'dhcp.pool',
  'settings.dhcp_lease_hours': 'dhcp.lease_hours',
  'settings.dhcp_dns': 'dhcp.dns',
  'settings.ipv6_enabled': 'ipv6.enabled',
  'settings.ipv6_ula': 'ipv6.ula_prefix',
  'settings.ipv6_prefix_len': 'ipv6.prefix_len',
  'settings.ipv6_ra_lifetime': 'ipv6.ra_lifetime_s',
  'settings.ipv6_dns': 'ipv6.dns',
  'settings.dhcp6_enabled': 'ipv6.dhcpv6.enabled',
  'settings.dhcp6_pool_start': 'ipv6.dhcpv6.pool_start',
  'settings.dhcp6_pool_end': 'ipv6.dhcpv6.pool_end',
  'settings.dhcp6_lease_seconds': 'ipv6.dhcpv6.lease_seconds',
  'settings.web_enabled': 'web.enabled',
  'settings.web_port': 'web.port',
  'settings.web_bind': 'web.bind',
  'settings.token': 'web.token',
  // The native language picker lives on the About page, not Settings: the
  // editing surface is the whole native application, not one page.
  'about.language': 'ui_language',
  'settings.theme': 'theme',
  'settings.ui_scale': 'ui_scale',
  'settings.perf_workers': 'perf.workers',
  'settings.perf_max_conns': 'perf.max_conns',
  'settings.perf_dial_timeout': 'perf.dial_timeout_ms',
  'settings.perf_rx_batch': 'perf.rx_batch',
  'settings.perf_udp_flow_cap': 'perf.udp_flow_cap',
  'settings.perf_ring_capacity': 'perf.ring_capacity',
  'settings.perf_rx_poll_ms': 'perf.rx_poll_ms',
  'settings.perf_flush_eager': 'perf.rx_flush_eager',
  'settings.bridge_enabled': 'bridge.enabled',
  'settings.bridge_up': 'bridge.upstream',
  'settings.bridge_down': 'bridge.downstream',
  'settings.bridge_table_size': 'bridge.mac_table_size',
  'settings.pm_max_relays': 'portmap.max_relays',
  'settings.pm_max_relays_per_rule': 'portmap.max_relays_per_rule',
  'settings.pm_idle_timeout_s': 'portmap.idle_timeout_s',
};

const cfg = read('src/core/config.cpp');
const webApi = read('src/web/web_api.cpp');
const html = read('www/index.html');
const NATIVE_SOURCES = ['src/ui/pages/settings.cpp', 'src/ui/pages/about.cpp'];

function sliceBetween(src, startRe, endMarker, what) {
  const m = startRe.exec(src);
  if (!m) fail(`cannot locate ${what} - the pattern drifted, this gate would pass forever`);
  const start = m.index + m[0].length;
  const end = src.indexOf(endMarker, start);
  if (end < 0) fail(`cannot locate the end of ${what} - the pattern drifted`);
  return src.slice(start, end);
}

// --- persisted: the leaves Config::ToJsonString writes -----------------------
const tjs = sliceBetween(cfg, /std::string Config::ToJsonString\(\) const\s*\{/,
                         '\n        std::string Config::MakeUniqueSiblingPath',
                         'Config::ToJsonString');

const persisted = new Set();
// Plain section writers: json["k"] = ... / xxx_json["k"] = ...
for (const m of tjs.matchAll(/\b[a-z_0-9]*json\["([a-z_0-9]+)"\]\s*=/gi)) persisted.add(m[1]);
// Nested initializer sections: root["perf"] = json{{"workers", ...}, ...}
for (const m of tjs.matchAll(/\{"([a-z_0-9]+)"\s*,/gi)) persisted.add(m[1]);
// Scalar root keys: root["mode"] = ...
for (const m of tjs.matchAll(/root\["([a-z_0-9]+)"\]\s*=/gi)) persisted.add(m[1]);

// Section ownership: a bare key is only meaningful inside its section. The
// document's section names come from the root[...] writers themselves.
const sections = new Set([...tjs.matchAll(/root\["([a-z_0-9]+)"\]/g)].map((m) => m[1]));
if (sections.size === 0) fail('parsed 0 section(s) from Config::ToJsonString');

// Assign every LEAF key to its owning section. Section names (perf, web,
// bridge, portmap, gateway, vlan, dhcp, ipv6) are containers, not values: they
// are never compared directly, only the leaves underneath them.
const qualified = new Set();
function collectBraced(section, startRe, endMarker) {
  const body = sliceBetween(tjs, startRe, endMarker, `Config::ToJsonString ${section} section`);
  // The section body starts AFTER the `{{` that opens the initializer list, so
  // the first key appears bare (`"workers", ...`) while later ones are preceded
  // by `{`. Both shapes must be collected - a rule that only accepted `{"key"`
  // silently dropped perf.workers and web.enabled (measured: deleting
  // web.enabled from GET stayed green because the field was never required).
  const keys = [...body.matchAll(/(?:^|[,{])\s*"([a-z_0-9]+)"\s*,/gim)].map((m) => m[1]);
  if (keys.length === 0) fail(`parsed 0 leaf key(s) from the ${section} section - the pattern drifted`);
  for (const k of keys) qualified.add(`${section}.${k}`);
}
collectBraced('gateway', /root\["gateway"\]\s*=\s*json\{\{/, 'json dhcp_json;');
collectBraced('perf', /root\["perf"\]\s*=\s*json\{\{/, 'root["web"]');
collectBraced('web', /root\["web"\]\s*=\s*json\{\{/, 'if (0 != vlan.id)');
collectBraced('bridge', /root\["bridge"\]\s*=\s*json\{\{/, 'root["portmap"]');
collectBraced('portmap', /root\["portmap"\]\s*=\s*json\{\{/, 'return root.dump();');
{
  const vlanBody = sliceBetween(tjs, /if \(0 != vlan\.id\)\s*\{/, 'root["bridge"]', 'vlan section');
  if (/\{"id"\s*,/.test(vlanBody)) qualified.add('vlan.id');
}
// dhcp / ipv6 / dhcpv6 hand-build their objects key by key.
function collectIndexed(prefix, owner, startRe, endMarker) {
  const body = sliceBetween(tjs, startRe, endMarker, `${prefix} section`);
  const keys = [...body.matchAll(new RegExp(`${owner}\\["([a-z_0-9]+)"\\]\\s*=`, 'g'))].map((m) => m[1]);
  if (keys.length === 0) fail(`parsed 0 leaf key(s) from the ${prefix} section - the pattern drifted`);
  for (const k of keys) qualified.add(`${prefix}.${k}`);
}
collectIndexed('dhcp', 'dhcp_json', /json dhcp_json;/, 'root["dhcp"] = std::move(dhcp_json);');
collectIndexed('ipv6', 'ipv6_json', /json ipv6_json;/, 'ipv6_json["dhcpv6"] = std::move(dhcpv6_json);');
collectIndexed('ipv6.dhcpv6', 'dhcpv6_json', /json dhcpv6_json;/, 'ipv6_json["dhcpv6"] = std::move(dhcpv6_json);');
// Scalar roots: a root[...] assigned a non-object value is a leaf; assigning a
// json object/array is a SECTION (its leaves were collected above).
for (const m of tjs.matchAll(/root\["([a-z_0-9]+)"\]\s*=\s*([^;]*);/g)) {
  const value = m[2].trim();
  // json{...} / std::move(...) are SECTION writers; their leaves were
  // collected above. Anything else (`(Mode::kMain == mode) ? ... : ...`,
  // `ui_scale`) is a scalar leaf.
  if (/^json\{/.test(value) || /^std::move\(/.test(value)) continue;
  qualified.add(m[1]);
}

if (qualified.size === 0) fail('parsed 0 persisted Config leaf/leaves - the ToJsonString pattern drifted');

// --- published: the keys GET /api/config emits -------------------------------
const getBody = sliceBetween(webApi, /"GET",\s*"\/api\/config",/,
                             '"GET", "/api/config\/apply-status"',
                             'the GET \/api\/config route');
// The GET body is hand-built with std::ostringstream (`json << "..."` chains),
// not a JSON value, so there is no structure to walk. What IS reliable is the
// SOURCE ORDER of the literals: a section opens with `,"<name>":{` and every
// leaf emitted before that section closes belongs to it. Reconstructing nesting
// from brace characters is fragile (fragments split mid-structure, e.g. the
// literal `"]}"` closes two levels at once), so this gate instead assigns each
// emitted leaf to the section whose opener most recently PRECEDED it, tracking
// closures only within a literal that contains them.
//
// A BARE NAME IS NOT ENOUGH: "enabled" appears under dhcp, ipv6, ipv6.dhcpv6,
// web and bridge. Dropping the web one kept a bare-name check green - measured
// as mutation M2, a fake test. Section paths are required.
const publishedBare = new Set();
const publishedPaths = new Set();
{
  const lits = [];
  for (let i = 0; i < getBody.length; i += 1) {
    if (getBody[i] !== '"') continue;
    let j = i + 1;
    let lit = '';
    let closed = false;
    while (j < getBody.length) {
      if (getBody[j] === '\\') { lit += getBody[j + 1]; j += 2; continue; }
      if (getBody[j] === '"') { closed = true; break; }
      lit += getBody[j]; j += 1;
    }
    lits.push(lit);
    if (!closed) break;
    i = j;
  }
  // Join the literals into one stream, separating fragments with a marker so a
  // key split from its value (`<< ",\"prefix_len\":" << value`) is still seen as
  // `"prefix_len":` and not glued to whatever the next literal starts with.
  const stream = lits.join('\u0000');
  // Section openers / leaf emissions, in source order. Ordering is all the
  // structure needed: a leaf belongs to the LAST opener emitted before it, and
  // an opener is nested inside an earlier one when the pair forms a known
  // parent.child chain.
  const openers = [];
  for (const m of stream.matchAll(/"([a-z_0-9]+)"\s*:\s*\{/g)) {
    openers.push({ name: m[1], at: m.index });
  }
  const leaves = [];
  for (const m of stream.matchAll(/"([a-z_0-9]+)"\s*:/g)) {
    leaves.push({ name: m[1], at: m.index });
  }
  // Parent/child pairs that exist in Config, so the chain is not guessed.
  const nestedPairs = new Set();
  for (const p of qualified) {
    const parts = p.split('.');
    for (let i = 1; i < parts.length; i += 1) {
      nestedPairs.add(parts.slice(0, i + 1).join('.'));
    }
  }
  for (const leaf of leaves) {
    publishedBare.add(leaf.name);
    // The nearest preceding opener owns it; earlier openers prepend only while
    // the pair is a real nesting (dhcp + ipv6 + dhcpv6), never a sibling
    // (gateway after dhcp is a sibling, so it replaces rather than nests).
    const before = openers.filter((o) => o.at < leaf.at);
    let chain = '';
    for (let i = before.length - 1; i >= 0; i -= 1) {
      const candidate = chain ? `${before[i].name}.${chain}` : before[i].name;
      if (chain === '' || nestedPairs.has(candidate)) {
        chain = candidate;
        continue;
      }
      break;
    }
    const withSection = chain ? `${chain}.${leaf.name}` : leaf.name;
    // The owner is only believed when it names a real Config path: the root
    // scalars (ui_language/ui_scale/theme) are emitted between the dhcp and
    // ipv6 sections, so the nearest-opener heuristic would otherwise file them
    // under dhcp.
    if (qualified.has(withSection)) publishedPaths.add(withSection);
    else if (qualified.has(leaf.name)) publishedPaths.add(leaf.name);
  }
}
if (publishedBare.size === 0) fail('parsed 0 published key(s) from GET /api/config - the pattern drifted');

// --- webform: SET_FIELDS paths ----------------------------------------------
const sfBlock = sliceBetween(html, /const SET_FIELDS = \[/, '];', 'the SET_FIELDS array');
const webPaths = new Set([...sfBlock.matchAll(/path:\s*"([a-zA-Z0-9_.]+)"/g)].map((m) => m[1]));
if (webPaths.size === 0) fail('parsed 0 path(s) from SET_FIELDS - the pattern drifted');

// --- native: control ids that actually exist in the native app --------------
// The editing surface is the whole native application: the language picker is
// on the About page, so the scan covers every page, not just settings.cpp.
const nativeSrc = NATIVE_SOURCES.map((p) => read(p)).join('\n');
const nativeIds = new Set([...nativeSrc.matchAll(/"((?:settings|about)\.[a-z0-9_]+)"/g)].map((m) => m[1]));
if (nativeIds.size === 0) fail('parsed 0 control id(s) from the native pages - the pattern drifted');
const nativePaths = new Set();
const unknownNative = [];
for (const [id, path] of Object.entries(NATIVE_FIELDS)) {
  if (nativeIds.has(id)) nativePaths.add(path);
  else unknownNative.push(id);
}

// --- the allowlist -----------------------------------------------------------
const allowRel = ALLOWLIST;
const allowText = existsSync(join(base, allowRel)) ? read(allowRel) : '';
const exempt = new Map();
for (const line of allowText.split(/\r?\n/)) {
  const t = line.trim();
  if (!t || t.startsWith('#')) continue;
  const idx = t.indexOf('|');
  if (idx <= 0) fail(`${allowRel}: malformed entry "${t}" - every exemption must be "<surface> <path> | reason"`);
  const [surfacePath, reason] = [t.slice(0, idx).trim(), t.slice(idx + 1).trim()];
  if (!reason) fail(`${allowRel}: "${surfacePath}" has no reason - an unexplained exemption is indistinguishable from a forgotten gap`);
  exempt.set(surfacePath, reason);
}

const missing = (surface) => {
  const out = [];
  for (const path of [...qualified].sort()) {
    if (surface === 'published') {
      // Match on the SECTION PATH, never the bare name: "enabled" appears
      // under five sections, so a bare-name check stays green when one of
      // them is dropped (measured: mutation M2 was a fake test until this
      // became path-exact). Array-valued leaves (pool, dns, static_bindings)
      // are published as the section-level key of the same name.
      if (publishedPaths.has(path)) continue;
      if (exempt.has(`published ${path}`)) continue;
      out.push(path);
    } else if (surface === 'webform') {
      if (webPaths.has(path)) continue;
      if (exempt.has(`webform ${path}`)) continue;
      out.push(path);
    } else if (surface === 'native') {
      if (nativePaths.has(path)) continue;
      if (exempt.has(`native ${path}`)) continue;
      out.push(path);
    }
  }
  return out;
};

const problems = [];
for (const surface of ['published', 'webform', 'native']) {
  for (const path of missing(surface)) {
    problems.push(`${surface}: "${path}" is written by Config::ToJsonString (it round-trips through the config file) but has no ${surface === 'published' ? 'key in GET /api/config' : surface === 'webform' ? 'entry in SET_FIELDS (www/index.html)' : 'editable control in src/ui/pages/settings.cpp'} - either add it or list "  ${surface} ${path} | <reason>" in ${allowRel}`);
  }
}

// A native id this gate knows about but that the page no longer creates means
// the page was changed without updating NATIVE_FIELDS: the field it edited would
// then look "covered" by a control that does not exist.
for (const id of unknownNative) {
  problems.push(`native: "${id}" is listed in this gate's NATIVE_FIELDS but src/ui/pages/settings.cpp no longer creates a control with that id - update the map (a stale entry hides the field it claims to cover)`);
}

// A stale exemption is a hole: it silences a future regression for a path that
// is already covered (or no longer exists).
for (const key of [...exempt.keys()].sort()) {
  const [surface, path] = [key.slice(0, key.indexOf(' ')), key.slice(key.indexOf(' ') + 1)];
  if (!['published', 'webform', 'native'].includes(surface)) {
    problems.push(`${allowRel}: "${key}" names an unknown surface (expected published/webform/native)`);
    continue;
  }
  if (!qualified.has(path)) {
    problems.push(`${allowRel}: "${key}" exempts a path that Config::ToJsonString does not write - remove the stale entry`);
    continue;
  }
  const covered = surface === 'published' ? publishedBare.has(path.split('.').pop())
    : surface === 'webform' ? webPaths.has(path)
    : nativePaths.has(path);
  if (covered) {
    problems.push(`${allowRel}: "${key}" exempts a path that IS covered on that surface - remove the stale entry`);
  }
}

if (problems.length > 0) {
  console.error(`FAIL ${NAME}: ${problems.length} config surface gap(s):`);
  for (const p of problems) console.error(`  - ${p}`);
  console.error(`  persisted (${qualified.size}): ${[...qualified].sort().join(', ')}`);
  console.error(`  webform   (${webPaths.size}): ${[...webPaths].sort().join(', ')}`);
  console.error(`  native    (${nativePaths.size}): ${[...nativePaths].sort().join(', ')}`);
  process.exit(1);
}

console.log(`OK ${NAME} (${qualified.size} persisted config path(s); every one is reachable from GET /api/config, the Web form and the native page, or has a written exemption in ${allowRel})`);
