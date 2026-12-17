// ============================================================================
// check-host-header-required.mjs
//
// RFC 9112 3.2: a server MUST respond with 400 to any HTTP/1.1 request message
// that lacks a Host header field, and to any request message that contains
// more than one Host field line or a Host field with an invalid value.
//
// The parser already rejects ANY duplicate field name ("duplicate header
// field"), which covers the "more than one Host" half. This gate pins the
// half that was missing - the absent/empty value - plus the scoping rule that
// makes it correct: the requirement is HTTP/1.1 only, so the guard must name
// 1.1 and must not accidentally reject 1.0.
//
// Exit: 0 = OK, 1 = FAIL.
// ============================================================================
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'host-header-required';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-host-header-required.mjs <repo-root>)');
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

// --- A. the Host lookup exists and is reachable -----------------------------
const LOOKUP = 'out.headers.find("host")';
const lookupAt = src.indexOf(LOOKUP);
if (lookupAt < 0) {
  fail(`no ${JSON.stringify(LOOKUP)} in ${REL} - a request with no Host ` +
       'header would be served instead of answered 400 (RFC 9112 3.2)');
}

// --- B. both the absent and the empty value are rejected -------------------
// `find()` returning end() covers "absent". An empty field value is still a
// present header and a distinct case - a Host that names nothing is not a
// valid authority, so it must be rejected too.
const blockEnd = src.indexOf('}', lookupAt);
const block = src.slice(src.lastIndexOf('if (', lookupAt), blockEnd + 1);
if (!/out\.headers\.end\(\) == host_it/.test(block)) {
  fail('the Host check does not cover the absent field (end() == host_it)');
}
if (!/host_it->second\.empty\(\)/.test(block)) {
  fail('the Host check does not cover an EMPTY value - "Host: " is a present ' +
       'field naming no authority, which RFC 9112 3.2 counts as invalid');
}
if (!/return false/.test(block)) {
  fail('the Host check does not reject the request (no `return false`)');
}

// --- C. scoped to HTTP/1.1 only -------------------------------------------
// 3.2 states the requirement for HTTP/1.1 messages; HTTP/1.0 has none. A guard
// on 1.0 (or an inverted comparison) would break every 1.0 client while
// letting the 1.1 violation through.
if (!/"HTTP\/1\.1" == http_version/.test(block)) {
  fail('the Host check is not scoped to HTTP/1.1 - RFC 9112 3.2 requires Host ' +
       'for 1.1 messages and HTTP/1.0 has no such requirement');
}

// --- D. a present Host with an invalid VALUE is rejected too (P409) -------
// RFC 9112 3.2 requires a 400 for a Host field "with an invalid value". The
// empty check alone accepted "a b", "a/b", "::1" without brackets or a port
// like ":abc"; the value must be validated against the RFC 9110 7.2 Host
// grammar and refused with the same 400 path.
const h11At = src.lastIndexOf('if ("HTTP/1.1" == http_version) {', lookupAt);
if (h11At < 0) fail('cannot find the HTTP/1.1 Host scope block');
{
  let depth = 0;
  let i = src.indexOf('{', h11At);
  const open = i;
  for (; i < src.length; ++i) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) { ++i; break; }
    }
  }
  const scope = src.slice(open, i);
  if (!/IsValidHostHeaderValue\(host_it->second\)/.test(scope)) {
    fail('the Host check never validates the VALUE against the Host grammar - ' +
         'a malformed Host ("a b", "::1" without brackets, a non-digit port) ' +
         'would be served instead of answered 400');
  }
  if (!/error\s*=\s*"invalid host header"/.test(scope) ||
      !/return false/.test(scope)) {
    fail('the invalid-Host branch does not reject the request with a 400');
  }
}

console.log(`OK ${NAME} (HTTP/1.1 Host required, empty value rejected, ` +
            'HTTP/1.0 exempt, invalid value rejected)');
