#!/usr/bin/env node
// Gate: settings_draft_coverage
//
// WHY THIS EXISTS
// ---------------
// P310 found a lease table that DISPLAYED `iaid` and used it as the row key,
// but excluded it from the "did anything change?" comparison - so a re-keyed
// lease kept the old IAID on screen. P311 found the mirror shape one layer up:
// three receivers of the same intent, one of them not normalising.
//
// Both are the same defect in different clothes: a field that is part of a
// three-part contract (load -> edit -> save, or display -> compare -> rebuild)
// and is present in two of the three parts. Nothing crashes, no gate fires,
// and the value is silently wrong.
//
// `SettingsDraft` is exactly that shape, with 41 fields:
//   FromConfig  - reads the field out of the config view  (load)
//   ToConfig    - writes the field back into the config   (save)
//   Equals      - decides whether there is anything to save (dirty tracking)
//
// A field missing from FromConfig never shows the real value; missing from
// ToConfig is silently not saved; missing from Equals makes an edit invisible
// so the Save button stays disabled. All three were verified BY HAND during
// P312 - this gate makes the check mechanical, so the next field added cannot
// quietly land in only two of the three.
//
// Only `web_token` / `web_token_clear` are exempt from FromConfig: the token is
// write-only by design (it is never read back from the config document).
//
// Usage: node scripts/check-settings-draft-coverage.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'settings-draft-coverage';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-settings-draft-coverage.mjs <repo-root>)');
  process.exit(1);
}

const srcPath = join(resolve(root), 'src', 'ui', 'pages', 'settings.cpp');
let src;
try {
  src = readFileSync(srcPath, 'utf8');
} catch (e) {
  console.error(`FAIL ${NAME}: cannot read ${srcPath}: ${e.message}`);
  process.exit(1);
}

function sliceBetween(startNeedle, endNeedle) {
  const i = src.indexOf(startNeedle);
  if (i < 0) {
    console.error(`FAIL ${NAME}: cannot find ${JSON.stringify(startNeedle)} in settings.cpp ` +
                  '- the shape of the file changed, update this gate');
    process.exit(1);
  }
  const j = src.indexOf(endNeedle, i + startNeedle.length);
  if (j < 0) {
    console.error(`FAIL ${NAME}: cannot find ${JSON.stringify(endNeedle)} after it`);
    process.exit(1);
  }
  return src.slice(i, j);
}

// --- the field set ---------------------------------------------------------
const structBody = sliceBetween('struct SettingsDraft {', 'static SettingsDraft FromConfig');
const fields = [...structBody.matchAll(/^\s*(?:std::wstring|bool)\s+(\w+)\s*(?:=|;)/gm)]
  .map((m) => m[1]);
if (fields.length < 20) {
  console.error(`FAIL ${NAME}: only ${fields.length} field(s) parsed out of SettingsDraft - ` +
                'the declaration style changed and this gate is no longer looking at the ' +
                'real field list');
  process.exit(1);
}

// --- the three implementations --------------------------------------------
const fromBody = sliceBetween('SettingsDraft SettingsDraft::FromConfig',
                               'bool SettingsDraft::ToConfig');
const toBody = sliceBetween('bool SettingsDraft::ToConfig', 'bool SettingsDraft::Equals');
const eqBody = sliceBetween('bool SettingsDraft::Equals', 'class SettingsPage final');

// The token pair is write-only: ToConfig consumes it, FromConfig must NOT read
// it back (there is nothing to read - the server never publishes the secret).
const WRITE_ONLY = new Set(['web_token', 'web_token_clear']);

const problems = [];

// FromConfig assigns every field it can read.
const assigned = new Set([...fromBody.matchAll(/draft\.(\w+)\s*=/g)].map((m) => m[1]));
for (const f of fields) {
  if (WRITE_ONLY.has(f)) continue;
  if (!assigned.has(f)) problems.push(`FromConfig never assigns "${f}" - the page would ` +
                                      'show a default instead of the configured value');
}

// ToConfig mentions every field (it both reads and writes them).
const toNames = new Set([...toBody.matchAll(/\b(\w+)\b/g)].map((m) => m[1]));
for (const f of fields) {
  if (!toNames.has(f)) problems.push(`ToConfig never reads "${f}" - an edit to it would ` +
                                     'not reach the config');
}

// Equals compares every field against the same member of `other`.
const compared = new Set([...eqBody.matchAll(/(\w+)\s*==\s*other\.(\w+)\b/g)]
  .filter((m) => m[1] === m[2])
  .map((m) => m[1]));
for (const f of fields) {
  if (!compared.has(f)) problems.push(`Equals never compares "${f}" - editing it would ` +
                                      'leave the form believing it is clean');
}

if (problems.length) {
  console.error(`FAIL ${NAME}: ${problems.length} field(s) missing from one of the three ` +
                'SettingsDraft parts (load / save / dirty):');
  for (const p of problems) console.error('  - ' + p);
  process.exit(1);
}

console.log(`OK ${NAME} (${fields.length} SettingsDraft field(s) present in ` +
            `FromConfig, ToConfig and Equals; ${WRITE_ONLY.size} write-only exempt from load)`);
