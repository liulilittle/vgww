#!/usr/bin/env node
// Gate: dhcp6-gateway-exclusion
//
// The v4 DHCP server never leases its own gateway address, but the v6 server
// only excluded IID all-zero / all-ones. The gateway also owns a ULA in the
// advertised prefix (prefix + EUI-64 IID of its MAC, claimed via NDP); a pool
// spanning that IID leased the gateway's own address to a client.
// Pin the derived gateway_iid_ and its use in both the requested-IAADDR and
// pool-walk branches of Acquire.
//
// Usage: node scripts/check-dhcp6-gateway-exclusion.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'dhcp6-gateway-exclusion';
const root = process.argv[2];
if (!root) { console.error(`FAIL ${NAME}: missing <repo-root>`); process.exit(1); }
const fail = (d) => { console.error(`FAIL ${NAME}: ${d}`); process.exit(1); };
let cpp, h;
try {
  cpp = readFileSync(join(resolve(root), 'src/proto/dhcp6.cpp'), 'utf8');
  h = readFileSync(join(resolve(root), 'src/proto/dhcp6.h'), 'utf8');
} catch (e) { fail('cannot read source: ' + e.message); }

if (!/gateway_iid_ = IidIndex\(gateway_ula\)/.test(cpp)) {
  fail('the gateway ULA IID is not derived from the config');
}
if (!h.includes('gateway_iid_')) {
  fail('the gateway IID is not stored on the server');
}
if (!cpp.includes('req_index != gateway_iid_')) {
  fail('the requested-IAADDR branch can hand out the gateway address');
}
if (!/index == gateway_iid_ \|\|/.test(cpp)) {
  fail('the pool-walk branch can hand out the gateway address');
}
console.log('OK dhcp6-gateway-exclusion (gateway ULA is excluded in both paths)');
