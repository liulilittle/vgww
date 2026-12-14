// ============================================================================
// check-allow-header-completeness.mjs
//
// RFC 9110 15.5.6 requires a 405 response to carry an Allow header naming every
// method the target resource supports. RFC 9110 9.3.2 makes HEAD implicit
// wherever GET is, so the list cannot be the raw route table: a GET route that
// answers HEAD with 200 must advertise HEAD as well.
//
// This gate pins the two halves of that rule against src/web/http_server.cpp:
//   A. the 405 builder gathers the route's methods into a SET (so a duplicate
//      registration can never emit "GET, GET"), and
//   B. it inserts HEAD whenever GET is present.
//
// A missing "Allow" header is caught too: the 405 branch must actually attach
// one (Response::Error alone would satisfy the status code but break 15.5.6).
//
// Exit: 0 = OK, 1 = FAIL.
// ============================================================================
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'allow-header-completeness';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-allow-header-completeness.mjs <repo-root>)');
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

// --- locate the 405 builder --------------------------------------------------
// Anchor on the textual marker rather than a line number: the block must exist,
// and everything this gate reads lives between the status literal and the
// return that follows it.
const marker = 'Response::Error(405, "method not allowed")';
const at = src.indexOf(marker);
if (at < 0) {
  fail(`no 405 builder (${JSON.stringify(marker)}) in ${REL} - ` +
       'the wrong-method response moved; update this gate');
}

// The builder's enclosing block: walk back to the `if (` that owns it.
const blockStart = src.lastIndexOf('if ("GET" != request.method', at);
if (blockStart < 0) {
  fail('the 405 builder is no longer guarded by a non-GET/HEAD check - ' +
       'HEAD would now be answered 405 instead of being served as GET');
}
const block = src.slice(blockStart, at);

// --- A. methods collected into a set ----------------------------------------
if (!/std::set<\s*std::string\s*>\s+allow_set\s*;/.test(block)) {
  fail('the 405 builder does not collect methods into std::set<std::string> - ' +
       'a plain string join can emit "GET, GET" when a path is registered twice');
}
if (!/allow_set\.insert\(\s*entry\.first\.first\s*\)/.test(block)) {
  fail('the 405 builder no longer inserts each registered method into allow_set');
}

// --- B. HEAD advertised wherever GET is -------------------------------------
if (!/allow_set\.count\(\s*"GET"\s*\)/.test(block)) {
  fail('the 405 builder never tests for a GET route, so HEAD is never added');
}
if (!/allow_set\.insert\(\s*"HEAD"\s*\)/.test(block)) {
  fail('a GET route answers HEAD with 200 (RFC 9110 9.3.2) but the 405 Allow ' +
       'list omits HEAD - a client that trusts the header skips a working method');
}

// --- C. the header is actually attached -------------------------------------
if (!/not_allowed\.extra_headers\.emplace_back\(\s*"Allow"\s*,/.test(src.slice(blockStart, at + 400))) {
  fail('the 405 response never attaches an Allow header - RFC 9110 15.5.6 ' +
       'requires it (a bare 405 without Allow is non-conformant)');
}

console.log(`OK ${NAME} (405 Allow lists every method, HEAD included wherever GET is served)`);
