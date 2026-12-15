// ============================================================================
// check-header-value-controls.mjs
//
// RFC 9110 5.5: a field value is *field-content, whose atoms are VCHAR, SP/HTAB
// and obs-text (%x80-FF). Every OTHER control byte is outside the grammar, and
// RFC 9112 2.2 singles out a bare CR as making the element invalid (the
// recipient MUST reject it or replace it with SP).
//
// The parser validated the field NAME strictly (1*tchar) but only trimmed OWS
// from the value, so a NUL, BEL or DEL in the middle travelled into the header
// map and on into whatever consumes it - a log line, a JSON value, a
// comparison key.
//
// This gate pins the scan and the exact character classes, because the two
// easy ways to get it wrong are opposite:
//   * rejecting HTAB breaks legal folded-ish values (over-strict), and
//   * forgetting 0x7F lets DEL through (under-strict).
//
// Exit: 0 = OK, 1 = FAIL.
// ============================================================================
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'header-value-controls';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-header-value-controls.mjs <repo-root>)');
  process.exit(1);
}

const REL = 'src/web/http_server.cpp';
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

// --- locate the value scan ---------------------------------------------------
// Anchor on the LAST rejection: the scan has two of them (C0 and DEL), and the
// slice must span both or the DEL check falls outside the window.
const REJECT = 'error = "control byte in header value";';
const at = src.lastIndexOf(REJECT);
if (at < 0) {
  fail(`no ${JSON.stringify(REJECT)} in ${REL} - a NUL/BEL/DEL in a header ` +
       'value would be accepted (RFC 9110 5.5)');
}
const loopStart = src.lastIndexOf('for (const char c : value)', at);
if (loopStart < 0) {
  fail('the control-byte rejection is not inside a per-character scan of the ' +
       'field value');
}
const scan = src.slice(loopStart, at + REJECT.length);

// --- HTAB must stay legal ---------------------------------------------------
if (!/'\t' != c|'\\t' != c/.test(scan)) {
  fail('the scan does not exempt HTAB - a horizontal tab is legal field ' +
       'content (RFC 9110 5.5) and rejecting it breaks valid clients');
}
// --- DEL must be rejected ---------------------------------------------------
if (!/0x7f\s*==\s*u|u\s*==\s*0x7f/.test(scan)) {
  fail('the scan does not reject DEL (0x7F) - it is a control byte, outside ' +
       '*field-content just like NUL and BEL');
}
// --- the other C0 controls ---------------------------------------------
if (!/u\s*<\s*0x20/.test(scan)) {
  fail('the scan does not reject the remaining C0 controls (u < 0x20)');
}
// --- and it must actually reject ---------------------------------------
if (!/return false/.test(scan)) {
  fail('the scan detects a control byte but does not reject the request');
}

console.log(`OK ${NAME} (header values reject C0 and DEL, keep HTAB)`);
