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
// Pin the EUI-64 bytes themselves: if the mapping drifts from the one the
// gateway uses for NDP (dataplane.cpp), the derived IID no longer names the
// gateway even though the "exclude gateway_iid_" lines below stay intact.
const eui64 = [
  'gateway_ula[8] = static_cast<uint8_t>(config_.gateway.mac[0] ^ 0x02);',
  'gateway_ula[9] = config_.gateway.mac[1];',
  'gateway_ula[10] = config_.gateway.mac[2];',
  'gateway_ula[11] = 0xFF;',
  'gateway_ula[12] = 0xFE;',
  'gateway_ula[13] = config_.gateway.mac[3];',
  'gateway_ula[14] = config_.gateway.mac[4];',
  'gateway_ula[15] = config_.gateway.mac[5];',
];
for (const line of eui64) {
  if (!cpp.includes(line)) {
    fail(`the gateway EUI-64 mapping drifted (missing: ${line}) - the excluded IID may no longer be the gateway's`);
  }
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
// P434: the two dynamic paths above are not the only way a client can get
// the gateway ULA. A runtime static binding and a restored lease are separate
// paths; v4 refuses its gateway on both, so pin the v6 equivalents too.
if (!/bind_iid == gateway_iid_ \|\| 0 == bind_iid \|\|\s*\n\s*~0ULL == bind_iid/.test(cpp)) {
  fail('a runtime static binding can claim the gateway, network or broadcast ULA');
}
if (!/load_iid == gateway_iid_ \|\| 0 == load_iid \|\|\s*\n\s*~0ULL == load_iid/.test(cpp)) {
  fail('a restored lease can claim the gateway, network or broadcast ULA');
}
const cfg = readFileSync(join(resolve(root), 'src/core/config.cpp'), 'utf8');
if (!/b\.ip == gw_ula/.test(cfg)) {
  fail('ValidateConfig accepts a v6 static binding equal to the gateway ULA');
}
// P438: validation must also refuse the network (IID all-zero) and
// subnet-broadcast (IID all-ones) addresses on a v6 static binding.
if (!/0 == iid \|\| ~0ULL == iid/.test(cfg)) {
  fail('ValidateConfig accepts a v6 static binding on the network or broadcast address');
}
console.log('OK dhcp6-gateway-exclusion (gateway ULA excluded in all paths)');
