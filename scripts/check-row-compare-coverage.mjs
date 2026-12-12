#!/usr/bin/env node
// Gate: row-compare-coverage
//
// WHY THIS EXISTS
// ---------------
// P310: the DHCPv6 lease table DISPLAYED `iaid` and used it as half the row
// key (`row_id = duid + "/" + iaid`), but `SameLease6Rows` - the function that
// decides whether the table needs rebuilding - compared only duid/ip/hostname/
// is_static/expiry. A client that re-keyed the SAME record with a new IAID (the
// normal case: dhcp6.cpp:677-693 re-keys one record) produced a snapshot the
// page declared unchanged, so the old IAID stayed on screen. The existing test
// missed it because it changed `iaid` AND `is_static` in the same step, so the
// rebuild happened for the OTHER field.
//
// This is the same shape as P312's SettingsDraft gate: a struct whose fields
// must all appear in a companion function, checked by hand until it rots.
//
// The rule: for a row struct rendered into a table and compared by a
// `Same*Rows` function, every field of the struct must either appear in that
// comparison or be listed here as deliberately excluded with a reason.
//
// `expires_in_s` is the one legitimate exclusion in this repo: it is compared
// through `ExpiryBucket()`, which buckets the seconds value so the table is not
// rebuilt on every tick for a countdown that changes every second. The gate
// accepts that by requiring the comparison to mention `ExpiryBucket`.
//
// Usage: node scripts/check-row-compare-coverage.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'row-compare-coverage';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-row-compare-coverage.mjs <repo-root>)');
  process.exit(1);
}

const read = (rel) => {
  const p = join(resolve(root), rel);
  try {
    return readFileSync(p, 'utf8');
  } catch (e) {
    console.error(`FAIL ${NAME}: cannot read ${rel}: ${e.message}`);
    process.exit(1);
  }
};

const dataplane = read('src/runtime/dataplane.h');
const leases = read('src/ui/pages/leases.cpp');

// The row structs and the comparison each one must be covered by. Adding a
// table means adding a line here; that is intentional - the list is the
// contract, and a table without a comparison does not need one.
const PAIRS = [
  { struct: 'LeaseView', compare: 'SameLeaseRows' },
  { struct: 'Lease6View', compare: 'SameLease6Rows' },
  { struct: 'BindingView', compare: 'SameBindingRows' },
  { struct: 'Binding6View', compare: 'SameBinding6Rows' },
];

// Fields compared through a helper rather than by name.
const VIA_HELPER = new Map([
  ['expires_in_s', 'ExpiryBucket'],
]);

function structFields(name) {
  const i = dataplane.indexOf('struct ' + name + ' {');
  if (i < 0) return null;
  const j = dataplane.indexOf('};', i);
  if (j < 0) return null;
  const body = dataplane.slice(i, j);
  return [...body.matchAll(/^\s+(?:std::[\w:]+|uint\d+_t|bool|float)\s+(\w+)\s*(?:=|;)/gm)]
    .map((m) => m[1]);
}

function compareBody(name) {
  const i = leases.indexOf('bool ' + name + '(');
  if (i < 0) return null;
  const j = leases.indexOf('\n            }', i);
  if (j < 0) return null;
  return leases.slice(i, j);
}

const problems = [];
for (const { struct, compare } of PAIRS) {
  const fields = structFields(struct);
  if (!fields || !fields.length) {
    problems.push(`cannot parse struct ${struct} out of src/runtime/dataplane.h - ` +
                  'the declaration style changed and this gate is blind');
    continue;
  }
  const body = compareBody(compare);
  if (!body) {
    problems.push(`cannot find ${compare}() in src/ui/pages/leases.cpp - ` +
                  'renaming it must update this gate, otherwise it checks nothing');
    continue;
  }
  for (const f of fields) {
    const helper = VIA_HELPER.get(f);
    if (helper) {
      if (!body.includes(helper)) {
        problems.push(`${compare} must compare "${f}" through ${helper}() - it is ` +
                      'neither compared by name nor bucketed, so a change to it would ' +
                      'never rebuild the table');
      }
      continue;
    }
    // The field must be named in a comparison against the other snapshot.
    const named = new RegExp('\\b[ab]\\[i\\]\\.' + f + '\\s*!=').test(body) ||
                  new RegExp('\\b\\w+\\.' + f + '\\s*!=\\s*\\w+\\.' + f + '\\b').test(body);
    if (!named) {
      problems.push(`${compare} never compares "${f}" - ${struct}.${f} would be ` +
                    'changed without the table rebuilding (P310 shape)');
    }
  }
}

if (problems.length) {
  console.error(`FAIL ${NAME}: ${problems.length} row-comparison gap(s):`);
  for (const p of problems) console.error('  - ' + p);
  process.exit(1);
}

const total = PAIRS.reduce((n, p) => n + (structFields(p.struct) || []).length, 0);
console.log(`OK ${NAME} (${PAIRS.length} row struct(s), ${total} field(s): every one ` +
            'is compared by its own Same*Rows, directly or through its bucket helper)');
