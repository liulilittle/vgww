// ============================================================================
// check-expect-continue.mjs
//
// RFC 9110 10.1.1 (server requirements): a request whose method, target URI and
// complete header section carry a 100-continue expectation and a body
// indication MUST get either an immediate final status code or an immediate
// 100 (Continue). The server MUST NOT wait for the content before answering.
//
// The failure this gate prevents is a DEADLOCK, not a wrong status code: the
// client withholds its body until it sees 100, and a server that goes straight
// into the body-read loop waits for a body that will never come. Both sides sit
// until the request deadline.
//
// So the gate pins the ORDER, not just the presence:
//   A. the 100 (Continue) literal exists, and
//   B. it is written BEFORE the body-read loop starts.
//
// Also pinned: the expectation is only answered when there is a body to wait
// for and the request is HTTP/1.1 (10.1.1 requires ignoring it for 1.0, and
// with no content there is nothing to continue).
//
// Exit: 0 = OK, 1 = FAIL.
// ============================================================================
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'expect-continue';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-expect-continue.mjs <repo-root>)');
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

// --- A. the interim response exists ----------------------------------------
const CONTINUE_LITERAL = 'HTTP/1.1 100 Continue';
const continueAt = src.indexOf(CONTINUE_LITERAL);
if (continueAt < 0) {
  fail(`no ${JSON.stringify(CONTINUE_LITERAL)} in ${REL} - a client that waits ` +
       'for 100 (Continue) would deadlock against the body read');
}
if (!/"expect"\s*==|find\(\s*"expect"\s*\)/.test(src)) {
  fail('the server never looks for an Expect field - the 100-continue ' +
       'expectation can only be honoured by reading the header');
}
// The write must sit under a POSITIVE guard. A literal that still exists but
// can never be reached (if (false), a negated condition, ...) satisfies a
// text-presence check while leaving the client deadlocked - that mutation
// survived the first version of this gate, so the reachability is pinned.
if (!/if \(wants_continue\) \{/.test(src)) {
  fail('the 100 (Continue) write is not reachable under `if ' +
       '(wants_continue)` - a guard that is constant-false or inverted keeps ' +
       'the literal gated off and the client still deadlocks');
}

// --- B. the answer precedes the body read ----------------------------------
// Anchor: the loop that pulls the remaining content bytes. If the interim
// response is written after this point the client never sees it in time.
const bodyLoopAt = src.indexOf('while (out.body.size() < content_length)');
if (bodyLoopAt < 0) {
  fail('cannot find the body-read loop (while (out.body.size() < ' +
       'content_length)) - the framing shape moved; update this gate');
}
if (!(continueAt < bodyLoopAt)) {
  fail('the 100 (Continue) response is written AFTER the body-read loop ' +
       'starts - the client withholds its body until it sees 100, so both ' +
       'sides wait out the request deadline (RFC 9110 10.1.1: MUST NOT wait ' +
       'for the content before sending the interim response)');
}

// --- C. the guards ---------------------------------------------------------
// Everything from the Expect lookup to the body loop must both require content
// and require HTTP/1.1, otherwise a bodyless request gets a stray interim
// response and an HTTP/1.0 request gets one the RFC says to ignore.
const guardStart = src.lastIndexOf('find("expect")', continueAt);
if (guardStart < 0) {
  fail('cannot locate the Expect lookup that precedes the interim response');
}
const guard = src.slice(guardStart, continueAt);
if (!/content_length/.test(guard)) {
  fail('the 100 (Continue) response is not guarded on the request having ' +
       'content - 10.1.1 makes the expectation meaningless without a body');
}
if (!/"HTTP\/1\.1"/.test(guard)) {
  fail('the 100 (Continue) response is not guarded on HTTP/1.1 - 10.1.1 ' +
       'requires a server to IGNORE the expectation in an HTTP/1.0 request');
}

console.log(`OK ${NAME} (100-continue answered before the body read, on ` +
            'HTTP/1.1 requests that carry content)');
