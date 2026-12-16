// ============================================================================
// check-decoded-component-controls.mjs
//
// Percent-decoding re-creates bytes the RAW-request scan cannot see: %00 -> NUL,
// %0A -> LF, %7F -> DEL. RFC 3986 2.2 keeps such characters behind an escape
// exactly so they are never transmitted raw - which means a recipient that
// validates the wire form and THEN decodes has validated nothing. The NUL then
// reaches ServeFile's substr(), a route-key comparison, or a query value handed
// straight to a handler.
//
// This gate pins the validation on the DECODED text, in BOTH places that decode
// something servable: the path and each query key/value. It also pins the helper
// that decides, because the two easy mistakes are opposite (dropping the DEL
// half, or dropping the helper call from one of the two sites).
//
// Exit: 0 = OK, 1 = FAIL.
// ============================================================================
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'decoded-component-controls';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-decoded-component-controls.mjs <repo-root>)');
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

// --- A. the helper exists and rejects both classes ---------------------------
const HELPER = 'bool HasDecodedControlByte(';
const helperAt = src.indexOf(HELPER);
if (helperAt < 0) {
  fail(`no ${JSON.stringify(HELPER)} in ${REL} - a %00 in a path or query ` +
       'value decodes into a byte nothing ever checks');
}
const helperEnd = src.indexOf('\n            }', helperAt);
const helper = src.slice(helperAt, helperEnd + 14);
if (!/u\s*<\s*0x20/.test(helper)) {
  fail('the decoded-byte helper does not reject C0 controls (u < 0x20)');
}
if (!/0x7f\s*==\s*u/.test(helper)) {
  fail('the decoded-byte helper does not reject DEL (0x7F)');
}

// --- B. the path validates its decoded form ---------------------------------
const PATH_CALL = 'HasDecodedControlByte(decoded_path)';
const pathAt = src.indexOf(PATH_CALL);
if (pathAt < 0) {
  fail('the decoded PATH is never checked - %00/%0A/%7F in the path survive ' +
       'decoding and reach the file/route layer');
}
// It must sit after the decode and before the value is published.
const pathDecodeAt = src.indexOf('UrlDecode(out.path.substr(0, qmark), decoded_path, false)');
if (pathDecodeAt < 0 || !(pathDecodeAt < pathAt)) {
  fail('the path control check runs BEFORE the decode, so it inspects the ' +
       'still-escaped form and can never see the decoded byte');
}

// --- C. the query validates both halves -------------------------------------
const KEY_CALL = 'HasDecodedControlByte(key)';
const VALUE_CALL = 'HasDecodedControlByte(value)';
if (src.indexOf(KEY_CALL) < 0) {
  fail('decoded query KEYS are never checked - an escaped NUL in a key ' +
       'reaches the handler\'s map');
}
if (src.indexOf(VALUE_CALL) < 0) {
  fail('decoded query VALUES are never checked - an escaped NUL in a value ' +
       'reaches the handler');
}
// Both must be inside the same guard as the query decode, i.e. after it.
const queryDecodeAt = src.indexOf('UrlDecode(pair.substr(eq + 1), value)');
if (queryDecodeAt < 0 || !(queryDecodeAt < src.indexOf(KEY_CALL))) {
  fail('the query control check runs before the decode');
}

// --- D. a repeated query key is refused, not last-wins (P403) ----------------
// The DELETE routes read their target from request.query. std::map assignment
// silently keeps the LAST occurrence, so ?id=A&id=B deleted rule B while a
// first-wins proxy would expect rule A - a proxy/server split of the same
// class batch98 (headers) and P381 (JSON) refuse. The duplicate check must
// run on the DECODED key (so ?id=..&%69d=.. collides) and BEFORE the insert.
const dupCheck = 'if (out.query.end() != out.query.find(key)) {';
const dupAt = src.indexOf(dupCheck);
if (dupAt < 0) {
  fail('a repeated query key is silently resolved to its last value - a ' +
       'duplicate DELETE target would delete a rule the caller did not name (P403)');
}
if (!/duplicate query parameter/.test(src.slice(dupAt, dupAt + 160))) {
  fail('the query duplicate check does not answer a distinct ' +
       '"duplicate query parameter" (P403)');
}
const insertAt = src.indexOf('out.query[key] = value;', dupAt);
if (insertAt < 0 || insertAt < dupAt) {
  fail('the query duplicate check does not guard the map insert (P403)');
}
const keyDecodeAt = src.indexOf('UrlDecode(pair.substr(0, eq), key)');
if (keyDecodeAt < 0 || keyDecodeAt > dupAt) {
  fail('the query duplicate check runs before the key is decoded - ' +
       '?id=1&%69d=2 is the same key after decoding and still collides (P403)');
}

console.log(`OK ${NAME} (decoded path and query reject C0 and DEL after ` +
            'percent-decoding; repeated query keys are refused)');
