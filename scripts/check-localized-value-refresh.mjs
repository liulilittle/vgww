#!/usr/bin/env node
// Gate: localized-value-refresh
// A page builds its widgets once and then refreshes them from snapshots. A
// string from the translation table is part of that refresh: when the operator
// switches language, every such string has to be rewritten, or the row keeps
// the language it was BUILT in.
//
// P356 found one: the About page's "memory backend" value wrote
// I18n::T(Str::AboutMemoryManaged) exactly once, in Build(). RefreshLabels
// retranslated every label and four other static strings but not this value, so
// the page could read "Memory backend / System default" with the two halves in
// different languages. No test could see it: the existing assertions compared
// the row against I18n::T(key) in the SAME language, so both sides moved
// together.
//
// This gate finds the structural shape that made it possible. For every
// `I18n::...T(Str::KEY)` in a page:
//
//   - if KEY appears more than once in the file, some other site is a refresh
//     path (or the same key is reused), so nothing to do;
//   - if it appears once, the enclosing function decides: a Build() body is the
//     defect, a refresh body (Update / RefreshLabels / Relabel / UpdateTables)
//     or a per-call dialog path is fine.
//
// The enclosing function is resolved from the nearest preceding `Class::Name(`
// - not from a global lastIndexOf of each candidate, which is what let the
// first version of this gate stay green on the very defect it exists for.
//
// Usage: node scripts/check-localized-value-refresh.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'localized-value-refresh';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument (usage: node scripts/check-localized-value-refresh.mjs <repo-root>)`);
  process.exit(1);
}
function fail(detail) {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
}

// Functions that legitimately translate once: they rebuild their Text nodes on
// every call, so there is no long-lived value to refresh.
const PER_CALL = new Set([
  'ShowMessage',
  'ShowMessageText',
  'ShowConfirm',
  'ShowConfirmText',
  'ShowConfirmActionsText',
  'ShowForm',
  'ShowLeavePrompt',
  'ShowMessageActionText',
]);

const PAGES = join(resolve(root), 'src', 'ui', 'pages');
let files;
try {
  files = readdirSync(PAGES).filter((f) => f.endsWith('.cpp'));
} catch (e) {
  fail(`cannot read ${PAGES}: ${e.message}`);
}

// One regex for every shape in the codebase: `I18n::T(...)` and
// `I18n::Instance().T(...)`. `i18n.T(...)` (the reference passed into Update)
// is a third spelling and counts as an occurrence too.
const CALL = /(?:\bI18n::(?:Instance\(\)\.)?T|\bi18n\.T)\(\s*Str::(\w+)\s*\)/g;
// The nearest preceding out-of-line member definition: `Foo::Bar(`.
const DEFINITION = /\b([A-Za-z_]\w*)::([A-Za-z_]\w*)\s*\(/g;

function enclosingFunction(src, offset) {
  let name = null;
  let m;
  DEFINITION.lastIndex = 0;
  while ((m = DEFINITION.exec(src)) !== null) {
    if (m.index >= offset) break;
    name = m[2];
  }
  return name;
}

const problems = [];
let scannedFiles = 0;
let scannedCalls = 0;

for (const name of files) {
  const src = readFileSync(join(PAGES, name), 'utf8');
  const calls = [...src.matchAll(CALL)];
  if (calls.length === 0) continue;
  scannedFiles += 1;
  scannedCalls += calls.length;

  const countByKey = new Map();
  for (const c of calls) {
    countByKey.set(c[1], (countByKey.get(c[1]) || 0) + 1);
  }

  for (const c of calls) {
    const key = c[1];
    if (countByKey.get(key) > 1) continue;  // written elsewhere too
    const fn = enclosingFunction(src, c.index);
    if (fn === null) continue;              // not inside a member body
    if (PER_CALL.has(fn)) continue;
    if (fn !== 'Build') {
      // Some other single-use function: e.g. RefreshWebRow (a refresh path).
      continue;
    }
    problems.push(
      `${name}: Str::${key} is written only inside Build() - a language switch would leave it in the build-time language`,
    );
  }
}

if (scannedFiles === 0 || scannedCalls === 0) {
  fail(`scanned ${scannedFiles} file(s) / ${scannedCalls} call(s) - the scan is broken, a pass would be vacuous`);
}

if (problems.length) {
  for (const p of problems) console.error(`  - ${p}`);
  fail(`${problems.length} localized value(s) never refreshed`);
}

console.log(`OK ${NAME} (${scannedFiles} page(s), ${scannedCalls} translated call(s): no Str is written only in Build())`);
