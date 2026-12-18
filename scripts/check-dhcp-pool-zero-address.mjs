#!/usr/bin/env node
// Gate: dhcp-pool-zero-address
//
// firstBadSettingField checked IPv4 syntax for the DHCP pool bounds but not
// the loader's semantic rule: config.cpp:1254-1255 refuses a zero pool bound
// while the address services run. An explicit 0.0.0.0 bound was therefore
// POSTed and the server answered with an unnamed error. A BLANK bound is the
// separate "not configured" spelling handled by saveSettings and must stay
// legal; a zero pool with DHCP off is likewise a legal saved-but-unused value.
//
// Usage: node scripts/check-dhcp-pool-zero-address.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';

const NAME = 'dhcp-pool-zero-address';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-dhcp-pool-zero-address.mjs <repo-root>)');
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
if (!html.includes('field.path.indexOf("dhcp.pool.") === 0') ||
    !html.includes('ipv4Value(raw) === 0')) {
  fail('no zero-pool-bound guard - an explicit 0.0.0.0 bound reaches the server');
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
  sliceFn('parseIpv6Text'), sliceFn('dhcpPoolProblem'), sliceFn('firstBadSettingField'),
  'this.firstBadSettingField = firstBadSettingField;',
].join('\n');

function check(start, end, dhcpOn) {
  const v = {
    'set-gw': { value: '192.168.1.1' }, 'set-mask': { value: '255.255.255.0' },
    'set-ipv6-enabled': { checked: false }, 'set-dhcp6-enabled': { checked: false },
    'set-dhcp-enabled': { checked: dhcpOn },
    'set-dhcp-poolstart': { value: start }, 'set-dhcp-poolend': { value: end },
  };
  const ctx = vm.createContext({
    document: { getElementById: (id) => v[id] || null },
    settingsTouched: new Set(['gateway.ipv4', 'gateway.mask', 'dhcp.pool.0', 'dhcp.pool.1']),
    lastConfigSnapshot: {},
  });
  try { vm.runInContext(code, ctx); } catch (e) { fail('vm load failed: ' + e.message); }
  return ctx.firstBadSettingField();
}

const rejects = [
  { s: '0.0.0.0', e: '192.168.1.100', id: 'set-dhcp-poolstart' },
  { s: '192.168.1.100', e: '0.0.0.0', id: 'set-dhcp-poolend' },
  { s: '000.000.000.000', e: '192.168.1.100', id: 'set-dhcp-poolstart' },
];
for (const { s, e, id } of rejects) {
  const out = check(s, e, true);
  if (out === null || out.id !== id) {
    fail(`${s}/${e} (dhcp on) should name ${id}, got ${JSON.stringify(out)}`);
  }
}
const legal = [
  { s: '', e: '', on: true, label: 'blank pool' },
  { s: '0.0.0.0', e: '192.168.1.100', on: false, label: 'zero pool with dhcp off' },
  { s: '192.168.1.100', e: '192.168.1.200', on: true, label: 'valid pair' },
];
for (const { s, e, on, label } of legal) {
  const out = check(s, e, on);
  if (out !== null) fail(`${label} should be accepted, got ${JSON.stringify(out)}`);
}
console.log('OK dhcp-pool-zero-address (a zero bound is named only while DHCP runs)');
