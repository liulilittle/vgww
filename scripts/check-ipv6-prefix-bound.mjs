#!/usr/bin/env node
// Gate: ipv6-prefix-bound
//
// parseIpv6Text folds the "/len" suffix one digit at a time. Checking
// `value > 128` BEFORE folding the next digit let "/129" through as len 129
// (and "/999" as 999): the guard saw 12 <= 128, then the loop produced 129 and
// never looked again. The loader config.cpp rejects such a prefix, so the
// front-end guard must report "malformed", not pass a bogus len upstream as a
// "len-mismatch" against the prefix-length box.
//
// Usage: node scripts/check-ipv6-prefix-bound.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';

const NAME = 'ipv6-prefix-bound';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-ipv6-prefix-bound.mjs <repo-root>)');
  process.exit(1);
}
let html;
try {
  html = readFileSync(join(resolve(root), 'www/index.html'), 'utf8');
} catch (e) {
  console.error(`FAIL ${NAME}: cannot read www/index.html: ${e.message}`);
  process.exit(1);
}
const fail = (detail) => {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
};

const start = html.indexOf('function parseIpv6Text(text) {');
if (start < 0) fail('parseIpv6Text definition moved - update this gate');
const end = html.indexOf('\nfunction ', start + 10);
if (end < 0) fail('parseIpv6Text tail moved - update this gate');
const ctx = vm.createContext({});
try {
  vm.runInContext(html.slice(start, end) + '\nthis.parseIpv6Text = parseIpv6Text;', ctx);
} catch (e) {
  fail('parseIpv6Text does not parse standalone: ' + e.message);
}
const parse = ctx.parseIpv6Text;
if (typeof parse !== 'function') fail('parseIpv6Text was not defined');

const rejects = ['::/129', '::/130', '::/999', '::/1280', 'fd00::/129'];
for (const input of rejects) {
  let out;
  try { out = parse(input); } catch (e) { fail(input + ' threw: ' + e.message); }
  if (out !== null) fail(input + ' was accepted with len=' + JSON.stringify(out.len));
}
const accepts = [
  { input: '::/0', len: 0 },
  { input: '::/64', len: 64 },
  { input: '::/128', len: 128 },
  { input: 'fd00::/64', len: 64 },
];
for (const { input, len } of accepts) {
  const out = parse(input);
  if (out === null || out.len !== len) {
    fail(input + ' should parse with len=' + len + ', got ' + JSON.stringify(out));
  }
}
console.log('OK ipv6-prefix-bound (the /len suffix is rejected once it exceeds 128)');
