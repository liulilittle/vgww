#!/usr/bin/env node
// Gate: dhcp4-reserved-lease
//
// The DHCPv4 loader was the only address-accepting path that let the subnet
// network (host == net) or broadcast (host == net | host_bits) address into
// the lease table from a persisted file. ParseDhcp, ValidateConfig and
// ReplaceBinding all refuse both (except /31 and /32, which have no such
// addresses). A hand-edited lease file could therefore make the server hand
// a permanently unusable address to a client after restart.
// Pin the loader's refusal so it cannot silently disappear.
//
// Usage: node scripts/check-dhcp4-reserved-lease.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'dhcp4-reserved-lease';
const root = process.argv[2];
if (!root) { console.error(`FAIL ${NAME}: missing <repo-root>`); process.exit(1); }
const fail = (d) => { console.error(`FAIL ${NAME}: ${d}`); process.exit(1); };
let cpp;
try {
  cpp = readFileSync(join(resolve(root), 'src/proto/dhcp.cpp'), 'utf8');
} catch (e) { fail('cannot read source: ' + e.message); }

// The loader's network/broadcast guard must be present and keep the /31,/32
// exemption (host_bits > 1). Pin the distinctive pieces rather than a
// line-for-line copy so whitespace-only edits do not false-alarm.
// One contiguous block anchored on the unique P437 comment. Checking the
// pieces separately false-greened: the same host==net expression also lives
// in ReplaceBinding, so mutating the loader's copy left the gate satisfied.
const guard = [
  '                // P437: ParseDhcp, ValidateConfig and ReplaceBinding all',
  '                // refuse the subnet\'s network and broadcast addresses; the',
  '                // loader was the only entry that let a persisted lease claim',
  '                // one. /31 and /32 have no network/broadcast concept.',
  '                if (0 != config_.gateway.mask) {',
  '                    const uint32_t mask = config_.gateway.mask;',
  '                    const uint32_t host_bits = ~ToHost(mask);',
  '                    if (host_bits > 1u) {',
  '                        const uint32_t host = ToHost(net_ip);',
  '                        const uint32_t net = host & ToHost(mask);',
  '                        if (host == net || host == (net | host_bits)) {',
  '                            ++dropped;',
  '                            continue;',
  '                        }',
  '                    }',
  '                }',
].join('\n');
if (!cpp.includes(guard)) {
  fail('the loader network/broadcast guard is missing or weakened');
}
console.log('OK dhcp4-reserved-lease (loader refuses network/broadcast, /31 /32 exempt)');
