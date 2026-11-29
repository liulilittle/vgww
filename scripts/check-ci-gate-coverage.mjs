#!/usr/bin/env node
// Gate: ci_gate_coverage
// The CI "Gates" step and the CMake gate tests are two INDEPENDENT lists, and
// nothing compared them. `check-web-contrast.mjs` was added to CMakeLists.txt
// (registering ctest test 49) but never appended to the CI array, so a colour
// regression passed CI while `ctest` caught it locally - the merge gate was
// weaker than the developer loop.
//
// Both directions are defects:
//   * a gate test registered in CMake but absent from the CI list  -> CI never
//     runs it, so it cannot block a merge;
//   * a name in the CI list with no corresponding script on disk -> the CI step
//     calls `node scripts/check-<name>.mjs` and dies with MODULE_NOT_FOUND.
//
// Usage: node scripts/check-ci-gate-coverage.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL. Never silently skips.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'ci-gate-coverage';

function fail(detail) {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
}

const root = process.argv[2];
if (!root) {
  fail('missing <repo-root> argument (usage: node scripts/check-ci-gate-coverage.mjs <repo-root>)');
}
const base = resolve(root);

function read(rel) {
  const p = join(base, rel);
  try {
    return readFileSync(p, 'utf8');
  } catch (e) {
    fail(`cannot read ${rel}: ${e.message}`);
  }
}

const cmake = read('CMakeLists.txt');
const workflow = read('.github/workflows/build.yml');

// Gate scripts CMake registers as ctest cases: add_test(NAME <n> COMMAND
// ${VGWW_NODE_EXECUTABLE} .../scripts/check-<x>.mjs). Anchoring on the node
// executable keeps non-gate tests (plain exes) out of this set.
const registered = new Set();
const addTest = /add_test\s*\(\s*NAME\s+([A-Za-z0-9_]+)\s+COMMAND\s+\$\{VGWW_NODE_EXECUTABLE\}[^\n]*?scripts\/check-([A-Za-z0-9-]+)\.mjs/g;
let m;
while ((m = addTest.exec(cmake)) !== null) {
  registered.add(m[2]);
}
if (registered.size === 0) {
  fail('parsed 0 gate test(s) from CMakeLists.txt - the add_test pattern drifted, this gate would pass forever');
}

// The CI array is the `$gates = @( "a", "b", ... )` literal in the Gates step.
const arr = workflow.match(/\$gates\s*=\s*@\(([\s\S]*?)\)/);
if (!arr) {
  fail('.github/workflows/build.yml: could not find the `$gates = @( ... )` array - pattern drifted, this gate would pass forever');
}
const listed = new Set([...arr[1].matchAll(/"([A-Za-z0-9-]+)"/g)].map((x) => x[1]));
if (listed.size === 0) {
  fail('.github/workflows/build.yml: the `$gates` array is empty - CI would run no gate at all');
}

const problems = [];

// 1. Registered but not run by CI.
for (const g of [...registered].sort()) {
  if (!listed.has(g)) problems.push(`${g}: registered as a ctest gate (CMakeLists.txt) but ABSENT from the CI $gates array - a regression it catches can still be merged`);
}

// 2. Run by CI but not a registered gate (typo / deleted script).
for (const g of [...listed].sort()) {
  if (!registered.has(g)) problems.push(`${g}: listed in the CI $gates array but NOT registered in CMakeLists.txt`);
  if (!existsSync(join(base, 'scripts', `check-${g}.mjs`))) problems.push(`${g}: listed in CI but scripts/check-${g}.mjs does not exist - the CI step would die with MODULE_NOT_FOUND`);
}

if (problems.length > 0) {
  console.error(`FAIL ${NAME}: ${problems.length} mismatch(es) between the CI Gates step and the ctest gate registrations:`);
  for (const p of problems) console.error(`  - ${p}`);
  console.error(`  registered (${registered.size}): ${[...registered].sort().join(', ')}`);
  console.error(`  CI list    (${listed.size}): ${[...listed].sort().join(', ')}`);
  process.exit(1);
}

console.log(`OK ${NAME} (${registered.size} gate(s) registered in CMake and all present in the CI Gates step: ${[...registered].sort().join(', ')})`);
