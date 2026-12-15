// ============================================================================
// check-json-string-controls.mjs
//
// RFC 8259 7: an unescaped character inside a JSON string may only be
// %x20-21 / %x23-5B / %x5D-10FFFF. Every C0 control byte (NUL, 0x01-0x1F) has
// to arrive as an escape; the short escapes and \u00XX are all handled by the
// branches above the pass-through.
//
// The hand-written JsonGetString scanned for the closing quote and pushed every
// other byte straight into the value, so a raw 0x01 was accepted as data. That
// is worse than a cosmetic parser bug: the value is STORED (a DHCP binding's
// hostname is persisted and re-served) and logged verbatim.
//
// This gate pins the rejection and the boundary that makes it correct: the
// guard must reject bytes BELOW 0x20 and must NOT reject bytes at or above
// 0x80, because those are the UTF-8 continuation/lead bytes of legal Japanese,
// Chinese and emoji values. An over-strict guard is as wrong as a missing one.
//
// Exit: 0 = OK, 1 = FAIL.
// ============================================================================
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'json-string-controls';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-json-string-controls.mjs <repo-root>)');
  process.exit(1);
}

const REL = 'src/web/web_api.cpp';
let src;
try {
  src = readFileSync(join(resolve(root), REL), 'utf8');
} catch (e) {
  console.error(`FAIL ${NAME}: cannot read ${REL}: ${e.message}`);
  process.exit(1);
}

const fail = (detail) => {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
};

// --- locate the pass-through in JsonGetString -------------------------------
const FN = 'bool JsonGetString(const std::string& body, const char* key,';
const fnAt = src.indexOf(FN);
if (fnAt < 0) {
  fail(`no ${JSON.stringify(FN)} in ${REL} - the JSON string reader moved`);
}
// The function ends at the first "\n        }\n" after it (8-space indent).
const fnEnd = src.indexOf('\n        }\n', fnAt);
if (fnEnd < 0) {
  fail('cannot find the end of JsonGetString - update this gate');
}
const fn = src.slice(fnAt, fnEnd);

// --- A. the closing-quote branch still exists -------------------------------
if (!/'\"' == c/.test(fn) || !/out = std::move\(value\)/.test(fn)) {
  fail('JsonGetString no longer terminates on the closing quote');
}

// --- B. there is a control-byte guard BEFORE the pass-through ---------------
// Anchor on the single remaining value.push_back(c) + ++i pair that is the
// unescaped-byte fall-through. If the guard is gone that pair sits right after
// the closing-quote branch with nothing in between.
const passAt = fn.lastIndexOf('value.push_back(c);');
if (passAt < 0) {
  fail('cannot find the unescaped-byte pass-through in JsonGetString');
}
const before = fn.slice(0, passAt);
const guardAt = before.lastIndexOf('byte < 0x20');
if (guardAt < 0) {
  fail('the unescaped-byte pass-through has no control-byte guard - a raw ' +
       '0x01 in a JSON string is accepted as data (RFC 8259 7)');
}
const guard = before.slice(Math.max(0, guardAt - 200), guardAt + 200);
if (!/return false/.test(before.slice(guardAt))) {
  fail('the control-byte guard does not reject the string');
}

// --- C. the guard must not reject non-ASCII --------------------------------
// `byte >= 0x80` (or any equivalent upper bound) would refuse legal UTF-8.
if (/byte\s*>=\s*0x80/.test(guard) || /byte\s*>\s*0x7f/.test(guard)) {
  fail('the control-byte guard also rejects bytes >= 0x80 - that is every ' +
       'UTF-8 lead/continuation byte, so a legal Japanese or Chinese value ' +
       'would be refused');
}

console.log(`OK ${NAME} (JSON strings reject raw C0 controls, keep UTF-8)`);
