#!/usr/bin/env node
// Gate: web_status_text
// The HTTP status line carries both a code and a reason phrase. The API layer
// decides the CODE (Response::Error(409, ...)), but the phrase comes from one
// switch in http_server.cpp. When that switch lags the codes the API actually
// emits, the wire carries "<code> Unknown" - a status line that contradicts
// itself. Clients key on the number so nothing fails; a human reading a proxy
// log, a `curl -v` transcript or a packet capture gets a phrase that says the
// server does not know its own answer.
//
// The rule: every 3-digit code reachable from a Response in src/web/ must have
// a case in StatusText() that returns the phrase RFC 9110 defines for it.
// Unknown codes are listed in UNKNOWN_ALLOWED only if the server truly may
// emit a status whose phrase is not standardised.
//
// Self-checks (both must hold, or the gate FAILs rather than passing vacuously):
//   - at least one code is harvested from src/web (a silently-empty scan would
//     otherwise "prove" every code is covered);
//   - StatusText() must be found in http_server.cpp, with cases parsed from it.
//
// Usage: node scripts/check-web-status-text.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const NAME = 'web-status-text';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument (usage: node scripts/check-web-status-text.mjs <repo-root>)`);
  process.exit(1);
}
function fail(detail) {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
}

// RFC 9110 section 15 reason phrases. Only the codes this server can emit are
// listed; a code outside this map must be added deliberately (with the right
// phrase) rather than silently inheriting "Unknown".
const REASON = new Map([
  [200, 'OK'],
  [400, 'Bad Request'],
  [401, 'Unauthorized'],
  [403, 'Forbidden'],
  [404, 'Not Found'],
  [405, 'Method Not Allowed'],
  [409, 'Conflict'],
  [500, 'Internal Server Error'],
  [503, 'Service Unavailable'],
]);

// A 3-digit code the server may legitimately emit whose phrase is not in the
// table above. Empty today: every code src/web can produce is standardised.
const UNKNOWN_ALLOWED = new Set();

const webDir = join(root, 'src', 'web');
let files;
try {
  files = readdirSync(webDir).filter((f) => f.endsWith('.cpp'));
} catch (e) {
  fail(`cannot read ${webDir}: ${e.message}`);
}

// Harvest every status code the API layer can put on the wire:
//   Response::Error(NNN, ...)            - the helper's own argument
//   response.status = NNN;               - a hand-built Response
//   Response::Text(body, NNN)            - the text helper's argument
const emitted = new Map(); // code -> first "file:line" sighting
const SIGHTINGS = [
  /Response::Error\(\s*(\d{3})/g,
  /\bstatus\s*=\s*(\d{3})\s*;/g,
  /Response::Text\([^,]+,\s*(\d{3})\s*\)/g,
];
for (const name of files) {
  const text = readFileSync(join(webDir, name), 'utf8');
  const lines = text.split('\n');
  for (const re of SIGHTINGS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const code = Number(m[1]);
      // A bare `status = 0` initialiser is not a response code.
      if (code < 100 || code > 599) continue;
      if (!emitted.has(code)) {
        const line = text.slice(0, m.index).split('\n').length;
        emitted.set(code, `${name}:${line}`);
      }
    }
  }
  void lines;
}

if (emitted.size === 0) {
  fail(`harvested 0 status codes from ${webDir} - the scan is broken, so a pass would be vacuous`);
}

// Parse StatusText()'s switch. Only `case NNN:` labels count; a code that is
// emitted but has no case falls through to `default` at runtime.
const serverPath = join(webDir, 'http_server.cpp');
let serverText;
try {
  serverText = readFileSync(serverPath, 'utf8');
} catch (e) {
  fail(`cannot read ${serverPath}: ${e.message}`);
}
const fnAt = serverText.indexOf('std::string StatusText(');
if (fnAt < 0) {
  fail('StatusText() not found in http_server.cpp - the gate cannot verify the phrase table');
}
// The body ends at the first `}` in column 12 (the function's own brace); scan
// a generous window and stop at the first `default:` so a later function that
// happens to contain `case 200:` cannot be attributed to this one.
const windowText = serverText.slice(fnAt, fnAt + 4096);
const defaultAt = windowText.indexOf('default:');
if (defaultAt < 0) {
  fail('StatusText() has no default branch - every code must be mapped or explicitly fall back');
}
const switchText = windowText.slice(0, defaultAt);
const mapped = new Map(); // code -> phrase
for (const m of switchText.matchAll(/case\s+(\d{3})\s*:\s*return\s+"([^"]*)"/g)) {
  mapped.set(Number(m[1]), m[2]);
}

const problems = [];
for (const [code, where] of [...emitted.entries()].sort((a, b) => a[0] - b[0])) {
  const want = REASON.get(code);
  if (want === undefined) {
    if (!UNKNOWN_ALLOWED.has(code)) {
      problems.push(`code ${code} is emitted (${where}) but this gate has no phrase for it - add it to REASON or UNKNOWN_ALLOWED`);
    }
    continue;
  }
  const got = mapped.get(code);
  if (got === undefined) {
    problems.push(`code ${code} is emitted (${where}) but StatusText() has no case for it - it goes out as "${code} Unknown"`);
  } else if (got !== want) {
    problems.push(`code ${code} maps to "${got}" but RFC 9110 gives "${want}"`);
  }
}

// The reverse direction: a case whose phrase disagrees with the table is wrong
// even when that code is never emitted today (it will be, the moment a route
// starts returning it).
for (const [code, got] of [...mapped.entries()].sort((a, b) => a[0] - b[0])) {
  const want = REASON.get(code);
  if (want !== undefined && got !== want) {
    problems.push(`StatusText() maps ${code} to "${got}" but RFC 9110 gives "${want}"`);
  }
}

if (problems.length) {
  for (const p of problems) console.error(`  - ${p}`);
  fail(`${problems.length} status-line problem(s): the wire would carry a phrase that is absent or wrong`);
}

console.log(`OK ${NAME} (${emitted.size} emitted code(s), ${mapped.size} mapped in StatusText, all phrases match RFC 9110)`);
