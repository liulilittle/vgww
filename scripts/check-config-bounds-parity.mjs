#!/usr/bin/env node
// Gate: config-bounds-parity
// Every numeric setting exists twice: ValidateConfig() in src/core/config.cpp
// rejects out-of-range values (the place that actually decides), and the Web
// settings form carries its own min/max so the operator gets a field-level
// error instead of a rejected save. Those are two hand-written copies of the
// same numbers.
//
// A drift is not cosmetic. If the Web max is LOWER than the native one the
// operator cannot enter a value the daemon accepts (the form refuses it before
// the request is even sent). If it is HIGHER, the form accepts a value the
// daemon then rejects, and the error surfaces as a generic save failure rather
// than "this field is out of range" - the exact usability problem the per-field
// min/max exists to prevent.
//
// This gate reads the native bounds from ValidateConfig's own error strings
// ("perf.max_conns must be in [1, 1048576]") and the Web bounds from
// SET_FIELDS, then requires every path that appears in both to agree on both
// ends. A path that only one side knows about is reported, not failed: the form
// legitimately omits internal knobs, and ValidateConfig legitimately checks
// things the form never shows (vlan.id).
//
// Usage: node scripts/check-config-bounds-parity.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'config-bounds-parity';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument (usage: node scripts/check-config-bounds-parity.mjs <repo-root>)`);
  process.exit(1);
}
function fail(detail) {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
}
function read(rel) {
  try {
    return readFileSync(join(resolve(root), rel), 'utf8');
  } catch (e) {
    fail(`cannot read ${rel}: ${e.message}`);
  }
}

const cfg = read('src/core/config.cpp');
const web = read('www/index.html');

// ---- native: "<path> must be in [lo, hi]" ----
const native = new Map();
for (const m of cfg.matchAll(/"([a-z0-9_.]+) must be in \[(-?\d+), (-?\d+)\]/g)) {
  // A path can be mentioned twice (the parse stage and ValidateConfig). The
  // LAST occurrence is ValidateConfig's, and both carry the same numbers, so
  // first-or-last makes no difference - but keep the first for stability.
  if (!native.has(m[1])) {
    native.set(m[1], { lo: Number(m[2]), hi: Number(m[3]) });
  }
}
if (native.size === 0) {
  fail('found no "X must be in [lo, hi]" strings in config.cpp - the ValidateConfig messages changed');
}

// ---- Web: SET_FIELDS entries with min/max ----
const webBounds = new Map();
for (const m of web.matchAll(
  /\{\s*path:\s*"([^"]+)"[^}]*?kind:\s*"number"[^}]*?min:\s*(-?\d+)[^}]*?max:\s*(-?\d+)/g)) {
  webBounds.set(m[1], { lo: Number(m[2]), hi: Number(m[3]) });
}
// Some entries put max before min; scan them independently so a reordering of
// the object literal cannot silently drop a field from this gate.
for (const m of web.matchAll(/\{\s*path:\s*"([^"]+)"[^}]*?kind:\s*"number"([^}]*)\}/g)) {
  if (webBounds.has(m[1])) {
    continue;
  }
  const body = m[2];
  const lo = /\bmin:\s*(-?\d+)/.exec(body);
  const hi = /\bmax:\s*(-?\d+)/.exec(body);
  if (lo && hi) {
    webBounds.set(m[1], { lo: Number(lo[1]), hi: Number(hi[1]) });
  }
}
if (webBounds.size === 0) {
  fail('found no numeric SET_FIELDS entries with min/max in index.html - the field table changed');
}

// ---- the placeholder hint is a THIRD copy of the same range ----
// A number field carries e.g. ph: "set.ph.pmmax", and the English block defines
// that key as "1-1048576". The operator reads THAT sentence to learn what the
// field accepts, so a hint that disagrees with the field's own min/max tells
// them the wrong rule - and unlike the ValidateConfig drift, this one shows up
// before they type anything.
//
// Two shapes are checked:
//   "a-b"   -> must equal the field's [min, max] exactly
//   "a"     -> a single suggested value; only required to be inside the range
// A hint with no digits (a sample address) is not a range statement.
const hintRanges = new Map();
for (const m of web.matchAll(/"(set\.ph\.[a-z0-9]+)"\s*:\s*"([^"]*)"/g)) {
  if (!hintRanges.has(m[1])) {
    hintRanges.set(m[1], m[2]);
  }
}
const webByPh = new Map();
for (const m of web.matchAll(
  /\{\s*path:\s*"([^"]+)"[^}]*?kind:\s*"number"[^}]*?min:\s*(-?\d+)[^}]*?max:\s*(-?\d+)[^}]*?ph:\s*"(set\.ph\.[a-z0-9]+)"/g)) {
  webByPh.set(m[4], { path: m[1], lo: Number(m[2]), hi: Number(m[3]) });
}

const hintProblems = [];
let hintChecked = 0;
for (const [phKey, field] of webByPh) {
  const hint = hintRanges.get(phKey);
  if (hint === undefined) {
    continue;
  }
  const range = /^\s*(-?\d+)\s*-\s*(-?\d+)\s*$/.exec(hint);
  const single = /^\s*(-?\d+)\s*$/.exec(hint);
  if (range) {
    hintChecked += 1;
    const lo = Number(range[1]);
    const hi = Number(range[2]);
    // The established convention (check-api-contract.mjs): a hint never writes
    // the "off" sentinel into its range - 0 is documented in set.desc.*. So a
    // field accepting [0, N] legitimately advertises "1-N".
    const loOk = lo === field.lo || (field.lo === 0 && lo === 1);
    if (!loOk || hi !== field.hi) {
      hintProblems.push(
        `${phKey} ("${hint}") advertises [${lo}, ${hi}] but ${field.path} accepts [${field.lo}, ${field.hi}]`);
    }
  } else if (single) {
    hintChecked += 1;
    const v = Number(single[1]);
    if (v < field.lo || v > field.hi) {
      hintProblems.push(
        `${phKey} suggests ${v}, outside ${field.path}'s [${field.lo}, ${field.hi}]`);
    }
  }
}
if (hintChecked === 0) {
  fail('found no set.ph.* hint carrying a range - the placeholder keys changed');
}
if (hintProblems.length > 0) {
  fail(
    `${hintProblems.length} placeholder hint(s) disagree with their field's bounds:\n  ` +
    hintProblems.join('\n  '));
}

// ---- compare the intersection ----
// Some validations guard a SENTINEL value before applying the range:
//   if (0 != config.vlan.id && (config.vlan.id < 1 || > 4094)) reject
// i.e. 0 is legal (untagged) even though the error string says "[1, 4094]".
// The string alone cannot tell that apart, so a path whose check is wrapped in
// such a guard is EXEMPT from the numeric comparison - comparing it would
// report a false mismatch, and "fixing" the form to min:1 would break untagged
// VLANs. Detect the guard by looking for `0 != config.<member>` shortly before
// the error string.
const sentinelPaths = new Set();
for (const m of cfg.matchAll(/0\s*!=\s*config\.(\w+(?:\.\w+)*)\s*&&[\s\S]{0,400}?"([a-z0-9_.]+) must be in \[/g)) {
  // The guarded member and the reported path name differ only by the "vlan" /
  // "vlan.id" style split, so match on the reported path's last segment.
  if (m[2] === m[1] || m[2].endsWith('.' + m[1]) || m[1].endsWith('.' + m[2])) {
    sentinelPaths.add(m[2]);
  }
}

const problems = [];
const compared = [];
const exempt = [];
for (const [path, w] of webBounds) {
  const n = native.get(path);
  if (!n) {
    continue;  // the form may expose a knob ValidateConfig does not bound
  }
  if (sentinelPaths.has(path)) {
    exempt.push(path);
    continue;  // 0 (or another sentinel) is legal; the range message omits it
  }
  compared.push(path);
  if (w.lo !== n.lo) {
    problems.push(`${path}: min ${w.lo} in the Web form vs ${n.lo} in ValidateConfig`);
  }
  if (w.hi !== n.hi) {
    problems.push(`${path}: max ${w.hi} in the Web form vs ${n.hi} in ValidateConfig`);
  }
}

if (compared.length === 0) {
  fail('no path appears in both the Web form bounds and ValidateConfig - the gate would check nothing');
}
if (problems.length > 0) {
  fail(
    `${problems.length} bound mismatch(es) between the Web form and ValidateConfig:\n  ` +
    problems.join('\n  '));
}

// Report (not fail) the one-sided paths, so a future reader can see the shape
// without having to re-derive which knobs are form-only or validation-only.
const webOnly = [...webBounds.keys()].filter((p) => !native.has(p));
const nativeOnly = [...native.keys()].filter((p) => !webBounds.has(p));
console.log(
  `OK ${NAME} (${compared.length} shared path(s) agree on both ends; ` +
  `${exempt.length} sentinel-guarded, ${hintChecked} hint(s) match their field, ` +
  `${webOnly.length} form-only, ${nativeOnly.length} validation-only)`);
