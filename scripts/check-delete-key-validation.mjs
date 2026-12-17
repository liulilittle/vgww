// ============================================================================
// check-delete-key-validation.mjs
//
// Gate: delete_key_validation
//
// Every key-addressed DELETE route answers a key it cannot parse with the SAME
// 404 as a key that matched nothing. P410 measured all three:
//
//   DELETE /api/dhcp/bindings?mac=02-00-00-00-b4-1   -> 404 "binding not found"
//   DELETE /api/dhcp6/bindings?duid=not-a-duid       -> 404 "binding not found"
//   DELETE /api/ratelimit?mac=not-a-mac              -> 404 "no such ratelimit"
//
// The rule was still in force in each case; the operator is told it does not
// exist, and the POST sibling refuses the same spelling with 400. A miss and a
// malformed key are different facts: 404 says "nothing matched", 400 says "this
// is not a key".
//
// The gate pins, per route:
//   A. the key is parsed with the SAME parser the POST sibling uses;
//   B. a parse failure answers 400 with a token naming the key grammar;
//   C. the check runs BEFORE the store lookup (a check after the lookup would
//      only be reachable for keys that already failed to match - i.e. it would
//      turn every miss into a 400).
//
// Exit: 0 = OK, 1 = FAIL.
// ============================================================================
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'delete-key-validation';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-delete-key-validation.mjs <repo-root>)');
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

// The handler body of one route: from its registration up to the next
// registration, which is where the lambda ends in this file.
function routeBody(path) {
  const at = src.indexOf(`server.Route("DELETE", "${path}"`);
  if (at < 0) fail(`cannot find DELETE ${path} in ${REL} - the signature moved`);
  const next = src.indexOf('server.Route(', at + 1);
  return src.slice(at, next < 0 ? src.length : next);
}

const ROUTES = [
  {
    path: '/api/dhcp/bindings',
    // The v4 binding store keys on the parsed MAC bytes; ParseMac is what the
    // POST route validates with, so the same spelling rules apply both ways.
    parser: /if\s*\(\s*!core::ParseMac\(it->second,\s*parsed\)\)/,
    lookup: 'dataplane.RemoveDhcpBinding(',
    token: '"invalid mac"',
    label: 'v4 binding',
  },
  {
    path: '/api/dhcp6/bindings',
    parser: /if\s*\(\s*!runtime::ParseDuidText\(it->second,\s*parsed\)\)/,
    lookup: 'dataplane.RemoveDhcp6Binding(',
    token: '"invalid duid"',
    label: 'v6 binding',
  },
  {
    path: '/api/ratelimit',
    // The rate-limit route canonicalises its key; the parse must be a REFUSAL,
    // not the old `if (ParseMac(...))` canonicalise-only fallback that let a
    // malformed key travel to the store and come back as a 404 miss.
    parser: /if\s*\(\s*!core::ParseMac\(mac,\s*m\)\)/,
    lookup: 'RemoveRateLimit(',
    token: '"invalid mac address"',
    label: 'ratelimit',
  },
];

for (const route of ROUTES) {
  const body = routeBody(route.path);
  if (!route.parser.test(body)) {
    fail(`DELETE ${route.path} does not refuse an unparseable ${route.label} ` +
         'key - a malformed key is answered with the same 404 as an absent one');
  }
  const parseAt = body.search(route.parser);
  if (!body.includes(route.token)) {
    fail(`DELETE ${route.path} has no ${route.token} answer - the refusal must ` +
         'name the key grammar, like the POST sibling does');
  }
  if (!/return\s+Response::Error\(400,\s*/.test(body.slice(parseAt))) {
    fail(`DELETE ${route.path} parses the key but does not answer 400`);
  }
  const lookupAt = body.indexOf(route.lookup);
  if (lookupAt < 0) {
    fail(`DELETE ${route.path} never reaches ${route.lookup} - the store call moved`);
  }
  if (!(parseAt < lookupAt)) {
    fail(`DELETE ${route.path} checks the key AFTER the store lookup - every ` +
         'mere miss would then be reported as a malformed key (400)');
  }
  if (!/rejected \(invalid/.test(body.slice(parseAt, lookupAt))) {
    fail(`DELETE ${route.path} does not audit the refusal - a malformed key is ` +
         'a privileged-change outcome and must be recorded');
  }
}

console.log(`OK ${NAME} (${ROUTES.length} key-addressed DELETE route(s) refuse a ` +
            'malformed key with 400 before the store lookup, and audit it)');
