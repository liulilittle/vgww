#!/usr/bin/env node
// P325: the combined stop-persist verdict must equal the OR of the split ones.
//
// /api/status publishes three values:
//   stop_persist_failed   - the combined verdict (kept for older consumers)
//   stop_persist_failed4  - the v4 half
//   stop_persist_failed6  - the v6 half
//
// The Web leases page uses the split ones to NAME the affected table; the
// combined one is only a fallback. That fallback is CORRECT only while
// combined == split4 || split6. The page's family attribution depends on it:
// if the server ever set the combined flag without either half (or set a half
// without the combined), the page would attribute a loss to the wrong table -
// the exact class of defect P322 fixed in the native page.
//
// Runtime-side proof lives in dataplane.cpp (Stop() stores all three from the
// same two locals); this gate pins the PUBLISHING side so a future edit cannot
// emit a fourth, inconsistent value.
//
// Usage: node scripts/check-stop-persist-split-parity.mjs <repo-root>
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = process.argv[2];
if (!root) {
  console.error('FAIL stop-persist-split: missing <repo-root> argument');
  process.exit(1);
}
const repo = resolve(root);
const NAME = 'stop-persist-split';
function fail(d) {
  console.error(`FAIL ${NAME}: ${d}`);
  process.exit(1);
}

function read(rel) {
  try {
    return readFileSync(join(repo, rel), 'utf8');
  } catch {
    fail(`cannot read ${rel}`);
  }
  return '';
}

const api = read('src/web/web_api.cpp');
const dataplane = read('src/runtime/dataplane.cpp');
const page = read('www/index.html');

// 1. Runtime: Stop() must write all three, with the combined one derived from
//    the two locals (not from an independent read).
if (!/stop_persist_failed4_\.store\s*\(\s*lease4_persist_failed\s*\)/.test(dataplane)) {
  fail(
    'dataplane.cpp no longer stores stop_persist_failed4_ from ' +
      'lease4_persist_failed - the v4 verdict has no single writer',
  );
}
if (!/stop_persist_failed6_\.store\s*\(\s*lease6_persist_failed\s*\)/.test(dataplane)) {
  fail(
    'dataplane.cpp no longer stores stop_persist_failed6_ from ' +
      'lease6_persist_failed - the v6 verdict has no single writer',
  );
}
if (
  !/stop_persist_failed_\.store\s*\(\s*lease4_persist_failed\s*\|\|\s*lease6_persist_failed\s*\)/.test(
    dataplane,
  )
) {
  fail(
    'the combined stop_persist_failed_ is no longer the OR of the two ' +
      'per-family locals - a page attributing a loss to one table could be wrong',
  );
}

// 2. Publishing: /api/status must emit the two split keys next to the combined
//    one, and the dhcp object must carry the v4 half (it IS the v4 object).
for (const key of ['stop_persist_failed4', 'stop_persist_failed6']) {
  if (!api.includes(`\\"${key}\\":`)) {
    fail(
      `/api/status does not publish ${key} - the Web leases page cannot name ` +
        `which table lost its document`,
    );
  }
}

// 3. The publisher must read the accessor that matches the key: a key emitted
//    from the wrong accessor is worse than a missing one.
const pairs = [
  ['stop_persist_failed4', 'StopPersistFailed4'],
  ['stop_persist_failed6', 'StopPersistFailed6'],
];
for (const [key, accessor] of pairs) {
  const at = api.indexOf(`\\"${key}\\":`);
  if (at < 0) continue;
  const window = api.slice(at, at + 200);
  if (!window.includes(`${accessor}()`)) {
    fail(
      `the "${key}" field is not emitted from ${accessor}() - a split key ` +
        `filled from another family's state would misattribute the loss`,
    );
  }
}

// 4. The Web page must consume the split keys (not just the combined one), or
//    the split has no user-visible effect.
for (const key of ['stop_persist_failed4', 'stop_persist_failed6']) {
  if (!new RegExp(`\\b${key}\\b`).test(page)) {
    fail(
      `www/index.html never reads ${key} - the per-family verdict is published ` +
        `but the leases hint cannot name the affected table`,
    );
  }
}

// 5. The page must not keep a per-family persist branch reading the COMBINED
//    flag: that branch is unreachable (the combined flag is built from the same
//    terms) and, if it ever became reachable, would attribute a v4 loss to v6.
{
  const removed = /else if\s*\(\s*d6\.persistence_paused\s*\|\|\s*num\(d6,\s*"persist_failures"\)\s*>\s*0\s*\|\|\s*st\.stop_persist_failed\s*\)/.test(
    page,
  );
  if (removed) {
    fail(
      'www/index.html still has a v6 persist branch testing the COMBINED flag ' +
        'st.stop_persist_failed - it is unreachable today and would misattribute ' +
        'a v4 loss to the v6 table if the server invariant ever drifted',
    );
  }
}

console.log(
  `OK ${NAME} (runtime writes all three verdicts from two locals; /api/status ` +
    `publishes the split; the leases page reads it)`,
);
