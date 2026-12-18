#!/usr/bin/env node
// Gate: gateway-zero-address
//
// firstBadSettingField only checked the SYNTAX of an IPv4 field (isIpv4Text)
// and the contiguity of a mask. A required gateway.ipv4 / gateway.mask of
// 0.0.0.0 is syntactically valid but ValidateConfig refuses it with an
// unnamed error (config.cpp:1198-1205), so the operator got a generic 400
// instead of the field being named. Leading-zero spellings canonicalise to the
// same zero and must be refused too.
//
// Usage: node scripts/check-gateway-zero-address.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';

const NAME = 'gateway-zero-address';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-gateway-zero-address.mjs <repo-root>)');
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

function sliceFn(name) {
  const sig = '\nfunction ' + name + '(';
  const start = html.indexOf(sig);
  if (start < 0) fail(name + ' definition moved - update this gate');
  const from = start + 1;
  const rest = html.slice(from + 1);
  const m = /\n(?:async\s+)?function\s/.exec(rest);
  return html.slice(from, m ? from + 1 + m.index : html.length);
}
function sliceConst(name) {
  const start = html.indexOf('\nconst ' + name + ' = ');
  if (start < 0) fail(name + ' definition moved - update this gate');
  const from = start + 1;
  return html.slice(from, html.indexOf('\n];', from) + 3);
}
if (!html.includes('ipv4Value(raw) === 0')) {
  fail('no zero-address value check - a zero gateway or mask reaches the ' +
       'server with no field named');
}

const code = [
  sliceConst('SET_FIELDS'),
  sliceFn('getByPath'),
  sliceFn('isIpv4Text'),
  sliceFn('isIpv4PrefixMask'),
  sliceFn('ipv4Value'),
  sliceFn('ulaPrefixProblem'),
  sliceFn('parseIpv6Text'),
  sliceFn('firstBadSettingField'),
  'this.firstBadSettingField = firstBadSettingField;',
].join('\n');

function check(gw, mask) {
  const values = {
    'set-gw': { value: gw },
    'set-mask': { value: mask },
    'set-ipv6-enabled': { checked: false },
    'set-dhcp6-enabled': { checked: false },
  };
  const ctx = vm.createContext({
    document: { getElementById: (id) => values[id] || null },
    settingsTouched: new Set(['gateway.ipv4', 'gateway.mask']),
    lastConfigSnapshot: {},
  });
  try { vm.runInContext(code, ctx); } catch (e) { fail('vm load failed: ' + e.message); }
  return ctx.firstBadSettingField();
}

const rejects = [
  { gw: '0.0.0.0', mask: '255.255.255.0', id: 'set-gw' },
  { gw: '192.168.1.1', mask: '0.0.0.0', id: 'set-mask' },
  { gw: '000.000.000.000', mask: '255.255.255.0', id: 'set-gw' },
];
for (const { gw, mask, id } of rejects) {
  const out = check(gw, mask);
  if (out === null || out.id !== id) {
    fail(`${gw}/${mask} should be refused naming ${id}, got ${JSON.stringify(out)}`);
  }
}
const ok = check('192.168.1.1', '255.255.255.0');
if (ok !== null) fail('a valid gateway/mask pair was refused: ' + JSON.stringify(ok));
const wrong = check('300.1.1.1', '255.255.255.0');
if (wrong === null || wrong.id !== 'set-gw') {
  fail('a malformed gateway was not refused naming set-gw: ' + JSON.stringify(wrong));
}
console.log('OK gateway-zero-address (a zero required address is named locally)');
