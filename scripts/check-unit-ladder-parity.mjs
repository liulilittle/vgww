#!/usr/bin/env node
// Gate: unit-ladder-parity
// The native UI and the Web console render the SAME /api/system numbers side by
// side, so a unit ladder that is shorter on one side puts them a whole unit
// apart. That is exactly what happened in P354: FormatBps() ran
// B/KiB/MiB/GiB/TiB while fmtRate() stopped at MiB, so a 10GbE link read
// "1.0 GiB/s" natively and "1024.0 MiB/s" on the Web - a self-contradictory
// reading (1024 MiB IS a GiB) that had already been fixed twice at the KiB/MiB
// boundary in the Web function alone.
//
// Only the RATE ladders are compared. The dashboard COUNTER formatters
// (FormatCount vs fmt) are deliberately different - thousands separators versus
// K/M/G/T/P abbreviations, documented at dashboard.cpp:5342 - and are out of
// scope.
//
// Everything is read structurally and every parse step FAILs loudly when the
// shape it expects is gone, so a drifted pattern can never pass vacuously.
//
// Usage: node scripts/check-unit-ladder-parity.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'unit-ladder-parity';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument (usage: node scripts/check-unit-ladder-parity.mjs <repo-root>)`);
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

// --- native: the kUnits[] initialiser in src/ui/format.cpp -------------------
const nativeSrc = read('src/ui/format.cpp');
const kUnitsAt = nativeSrc.indexOf('kUnits[kUnitCount]');
if (kUnitsAt < 0) {
  fail('cannot find `kUnits[kUnitCount]` in src/ui/format.cpp - pattern drifted');
}
const braceOpen = nativeSrc.indexOf('{', kUnitsAt);
const braceClose = nativeSrc.indexOf('}', braceOpen);
if (braceOpen < 0 || braceClose < 0) {
  fail('cannot find the kUnits[] initialiser body in src/ui/format.cpp');
}
const nativeUnits = [...nativeSrc.slice(braceOpen, braceClose).matchAll(/L"([^"]*)"/g)]
  .map((m) => m[1].trim())
  .filter((u) => u.length > 0);
if (nativeUnits.length < 2) {
  fail(`parsed only ${nativeUnits.length} native unit(s) - the kUnits[] shape changed`);
}

// --- web: every "rate.<unit>" i18n key --------------------------------------
// "rate.per" is the per-second SUFFIX ("/s"), not a magnitude, so it is not
// part of the ladder and must not be compared against kUnits[].
const NOT_A_MAGNITUDE = new Set(['per']);
const webSrc = read('www/index.html');
const webKeyHits = [...webSrc.matchAll(/"rate\.([a-z0-9]+)"/g)];
if (webKeyHits.length === 0) {
  fail('no "rate.<unit>" i18n key found in www/index.html - pattern drifted');
}
// Count how many language blocks define each magnitude. All magnitudes must
// appear the same number of times, or one locale renders a shorter ladder than
// the rest. "rate.per" (the "/s" suffix) is excluded: it is not a magnitude.
const perUnitCount = new Map();
for (const m of webKeyHits) {
  const unit = m[1];
  if (NOT_A_MAGNITUDE.has(unit)) continue;
  perUnitCount.set(unit, (perUnitCount.get(unit) || 0) + 1);
}
const counts = new Set(perUnitCount.values());
if (counts.size !== 1) {
  const detail = [...perUnitCount.entries()].map(([u, c]) => `${u}=${c}`).join(', ');
  fail(`the rate unit keys are not defined in the same number of language blocks (${detail}) - a locale would render a shorter ladder`);
}
const blocksPerUnit = [...counts][0];
const webUnits = [...perUnitCount.keys()];

// "kib" -> "KiB", "mib" -> "MiB", "gib" -> "GiB", "tib" -> "TiB", "b" -> "B".
// The binary prefixes capitalise BOTH letters (Ki, Mi, Gi, Ti), so a naive
// first-letter uppercase would produce "Kib" and falsely report a mismatch.
function canonical(unit) {
  const lower = unit.toLowerCase();
  if (lower === 'b') return 'B';
  const m = /^([kmgt])ib$/.exec(lower);
  if (m) return m[1].toUpperCase() + 'iB';
  return lower[0].toUpperCase() + lower.slice(1);
}
const webCanonical = new Set(webUnits.map(canonical));
const nativeSet = new Set(nativeUnits);

const problems = [];
for (const unit of nativeSet) {
  if (!webCanonical.has(unit)) {
    problems.push(`native ladder has "${unit}" but the Web console has no rate.<unit> key for it`);
  }
}
for (const unit of webCanonical) {
  if (!nativeSet.has(unit)) {
    problems.push(`the Web console has "${unit}" but the native ladder does not`);
  }
}
// Same magnitude, different spelling (MiB vs MB) is the same disagreement.
for (const unit of webCanonical) {
  if (nativeSet.has(unit)) continue;
  const near = [...nativeSet].find((u) => u.toLowerCase() === unit.toLowerCase());
  if (near) problems.push(`unit spelling differs: Web "${unit}" vs native "${near}"`);
}
if (problems.length) {
  for (const p of problems) console.error(`  - ${p}`);
  fail(`${problems.length} unit-ladder problem(s): the two consoles would label the same magnitude differently`);
}

// P367: the clock formatter is a second cross-console rule. The native
// FixedTimeText caps the HOUR FIELD at 99 (P141 B-7) so a one-year DHCPv6
// lease reads 99:00:00 and the column never widens past eight characters; the
// Web fmtFixedTime copied the HH:MM:SS shape but not the cap, so the same lease
// read 8760:00:00 there. Both sides must declare the same cap.
const nativeHourCap = (() => {
  const m = /min\)\(\s*seconds\s*\/\s*3600\s*,\s*static_cast<uint64_t>\((\d+)\)\)/.exec(nativeSrc);
  if (!m) {
    fail('cannot find the hour cap in format.cpp FixedTimeText - update check-unit-ladder-parity');
  }
  return Number(m[1]);
})();
const webHourCap = (() => {
  const m = /const\s+h\s*=\s*Math\.min\((\d+)\s*,\s*Math\.floor\(s\s*\/\s*3600\)\)/.exec(webSrc);
  if (!m) {
    fail('cannot find the hour cap in the Web fmtFixedTime - update check-unit-ladder-parity');
  }
  return Number(m[1]);
})();
if (nativeHourCap !== webHourCap) {
  fail(`clock hour cap differs: native ${nativeHourCap} vs Web ${webHourCap} - the same lease would read differently on the two consoles`);
}

console.log(`OK ${NAME} (${nativeUnits.length} unit(s) on both sides: ${nativeUnits.join(' / ')}; ${blocksPerUnit} language block(s) each; clock hour cap ${nativeHourCap} on both sides)`);
