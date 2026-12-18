#!/usr/bin/env node
// Gate: rdnss-field-validation
//
// The ipv6.dns (RDNSS) form field had no validation marker, so
// firstBadSettingField skipped it entirely while ValidateConfig
// (config.cpp:626-672) refuses a suffix, an unspecified address, a malformed
// entry, or more than kMaxRdnssServers (3) entries. An operator's bad value
// was POSTed and the server answered with a generic 400 naming no field.
//
// Usage: node scripts/check-rdnss-field-validation.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';

const NAME = 'rdnss-field-validation';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-rdnss-field-validation.mjs <repo-root>)');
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
if (!html.includes('function rdnssProblem(text) {')) {
  fail('no rdnssProblem validator - the RDNSS field is unchecked');
}
if (!/\{ path: "ipv6\.dns",[^\n]*dns6: true/.test(html)) {
  fail('the ipv6.dns field is not marked for RDNSS validation');
}

function sliceFn(name) {
  const sig = '\nfunction ' + name + '(';
  const start = html.indexOf(sig);
  if (start < 0) fail(name + ' definition moved - update this gate');
  const from = start + 1;
  const m = /\n(?:async\s+)?function\s/.exec(html.slice(from + 1));
  return html.slice(from, m ? from + 1 + m.index : html.length);
}
function sliceConst(name) {
  const start = html.indexOf('\nconst ' + name + ' = ');
  if (start < 0) fail(name + ' definition moved - update this gate');
  const from = start + 1;
  return html.slice(from, html.indexOf('\n];', from) + 3);
}
const code = [
  sliceConst('SET_FIELDS'), sliceFn('getByPath'), sliceFn('isIpv4Text'),
  sliceFn('isIpv4PrefixMask'), sliceFn('ipv4Value'), sliceFn('ulaPrefixProblem'),
  sliceFn('parseIpv6Text'), sliceFn('rdnssProblem'), sliceFn('firstBadSettingField'),
  'this.firstBadSettingField = firstBadSettingField;',
].join('\n');

function check(dnsValue) {
  const v = {
    'set-gw': { value: '192.168.1.1' }, 'set-mask': { value: '255.255.255.0' },
    'set-ipv6-enabled': { checked: true }, 'set-dhcp6-enabled': { checked: false },
    'set-ipv6-dns': { value: dnsValue },
  };
  const ctx = vm.createContext({
    document: { getElementById: (id) => v[id] || null },
    settingsTouched: new Set(['ipv6.dns']), lastConfigSnapshot: {},
  });
  try { vm.runInContext(code, ctx); } catch (e) { fail('vm load failed: ' + e.message); }
  return ctx.firstBadSettingField();
}

const bad = [
  '2001:db8::1/64', '::', 'not-an-ip',
  '2001:db8::1,2001:db8::2,2001:db8::3,2001:db8::4',
];
for (const value of bad) {
  const out = check(value);
  if (out === null || out.id !== 'set-ipv6-dns') {
    fail(`${JSON.stringify(value)} should name set-ipv6-dns, got ${JSON.stringify(out)}`);
  }
}
for (const value of ['2001:db8::1,2001:db8::2', '']) {
  const out = check(value);
  if (out !== null) fail(`${JSON.stringify(value)} should be accepted, got ${JSON.stringify(out)}`);
}
console.log('OK rdnss-field-validation (RDNSS entries are validated and named)');
