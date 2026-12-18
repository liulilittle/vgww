#!/usr/bin/env node
// Gate: dhcp-pool-semantics
//
// firstBadSettingField checked only a zero DHCP pool bound (P426); the loader
// (config.cpp:1244-1288) additionally refuses a bound outside the LAN subnet,
// a reversed range, a range containing the gateway, and (except /31 /32) the
// network/broadcast address. A bad pool was POSTed and answered with a generic
// 400. The field guard must name the bound that breaks the rule, only while
// DHCP is enabled (matching the loader's condition).
//
// Usage: node scripts/check-dhcp-pool-semantics.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';

const NAME = 'dhcp-pool-semantics';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-dhcp-pool-semantics.mjs <repo-root>)');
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
if (!html.includes('function dhcpPoolProblem(')) {
  fail('no dhcpPoolProblem validator - pool semantics are unchecked');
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
  sliceFn('parseIpv6Text'), sliceFn('rdnssProblem'), sliceFn('dhcpDnsProblem'),
  sliceFn('dhcpPoolProblem'), sliceFn('macBytes'), sliceFn('isGatewayMacText'),
  sliceFn('firstBadSettingField'),
  'this.firstBadSettingField = firstBadSettingField;',
].join('\n');
function check(dhcpOn, start, end) {
  const v = {
    'set-gw': { value: '192.168.1.1' }, 'set-mask': { value: '255.255.255.0' },
    'set-mac': { value: '00:11:22:33:44:55' },
    'set-ipv6-enabled': { checked: false }, 'set-dhcp6-enabled': { checked: false },
    'set-dhcp-enabled': { checked: dhcpOn },
    'set-dhcp-poolstart': { value: start }, 'set-dhcp-poolend': { value: end },
  };
  const ctx = vm.createContext({
    document: { getElementById: (id) => v[id] || null },
    settingsTouched: new Set(['gateway.ipv4','gateway.mask','dhcp.pool.0','dhcp.pool.1']),
    lastConfigSnapshot: {},
  });
  try { vm.runInContext(code, ctx); } catch (e) { fail('vm load failed: ' + e.message); }
  return ctx.firstBadSettingField();
}
const rejects = [
  { s: '10.0.0.1', e: '10.0.0.10', id: 'set-dhcp-poolstart' },
  { s: '192.168.1.200', e: '192.168.1.100', id: 'set-dhcp-poolend' },
  { s: '192.168.1.1', e: '192.168.1.200', id: 'set-dhcp-poolstart' },
  { s: '192.168.1.0', e: '192.168.1.200', id: 'set-dhcp-poolstart' },
];
for (const { s, e, id } of rejects) {
  const out = check(true, s, e);
  if (out === null || out.id !== id) {
    fail(`${s}/${e} should name ${id}, got ${JSON.stringify(out)}`);
  }
}
const legal = [
  [true, '192.168.1.100', '192.168.1.200'],
  [false, '10.0.0.1', '10.0.0.10'],
  [false, '0.0.0.0', '192.168.1.200'],
];
for (const [on, s, e] of legal) {
  const out = check(on, s, e);
  if (out !== null) fail(`${s}/${e} (dhcp ${on}) should pass, got ${JSON.stringify(out)}`);
}
console.log('OK dhcp-pool-semantics (bad pools are named, only while DHCP runs)');
