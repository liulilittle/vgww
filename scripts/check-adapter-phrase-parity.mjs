#!/usr/bin/env node
// P323: the adapter-resolution phrase list must not fork.
//
// Two places classify the same dataplane error text:
//   * src/driver/error_class.cpp  ClassifyDriverFault - drives the banner text
//   * src/ui/app.cpp              MentionsAdapterResolutionError - drives the
//                                 first-run wizard
//
// They disagreed until P323: the banner knew only "no adapter matches" and
// matched case-sensitively, while the wizard knew that phrase AND "adapter
// matching is ambiguous" case-insensitively. The dataplane emits BOTH
// (dataplane.cpp) - the ambiguous one is precisely the case where the operator
// most needs "choose another adapter". So the same failure rendered as an
// actionable sentence through the wizard and as "Dataplane error, see details"
// on the banner.
//
// This gate pins the invariant: every phrase the dataplane can emit for an
// adapter-resolution failure is recognised by BOTH classifiers, and neither
// classifier compares case-sensitively against those phrases.
//
// Usage: node scripts/check-adapter-phrase-parity.mjs <repo-root>
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = process.argv[2];
if (!root) {
  console.error('FAIL adapter-phrase-parity: missing <repo-root> argument');
  process.exit(1);
}
const repo = resolve(root);
const NAME = 'adapter-phrase-parity';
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

const dataplane = read('src/runtime/dataplane.cpp');
const classifier = read('src/driver/error_class.cpp');
const wizard = read('src/ui/app.cpp');

// 1. Discover the phrases the dataplane actually emits. An adapter-resolution
//    failure is a `error = "<phrase>: ..."` assignment whose phrase contains
//    "adapter" (the two shapes P323 found). Collecting them from the producer
//    is what keeps this gate honest - it cannot go stale by listing phrases by
//    hand while the emitter gains another one.
const emitted = new Set();
{
  const re = /error\s*=\s*"([^"]{0,80})"/g;
  let m;
  while ((m = re.exec(dataplane)) !== null) {
    const text = m[1];
    const lower = text.toLowerCase();
    if (!lower.includes('adapter')) continue;
    // Only the FAILURE phrasings: they end with a colon right after the
    // sentence, e.g. `no adapter matches: "` / `adapter matching is ambiguous: "`
    const at = text.indexOf(':');
    if (at <= 0) continue;
    const phrase = text.slice(0, at).trim().toLowerCase();
    if (phrase.length < 8) continue;
    emitted.add(phrase);
  }
}
if (emitted.size === 0) {
  fail(
    'found no adapter-resolution failure phrase in src/runtime/dataplane.cpp - ' +
      'the emitter pattern moved, so this gate would pass forever',
  );
}

// 2. ClassifyDriverFault must know every one of them.
for (const phrase of emitted) {
  if (!classifier.toLowerCase().includes(`"${phrase}"`)) {
    fail(
      `ClassifyDriverFault does not know the phrase "${phrase}" that ` +
        `dataplane.cpp emits - that failure falls through to DriverFault::Other ` +
        `and the banner shows the generic "see details" line instead of the ` +
        `actionable adapter sentence`,
    );
  }
}

// 3. The wizard helper must know them too (it drives the first-run flow).
for (const phrase of emitted) {
  if (!wizard.toLowerCase().includes(`"${phrase}"`)) {
    fail(
      `MentionsAdapterResolutionError does not know the phrase "${phrase}" - ` +
        `the first-run wizard would not open for that failure`,
    );
  }
}

// 4. Neither may compare case-sensitively against these phrases: the text
//    crosses engine boundaries that do not promise a case. ClassifyDriverFault
//    must fold before matching; the wizard already does.
if (!/LoweredAscii\s*\(/.test(classifier) && !/std::tolower/.test(classifier)) {
  fail(
    'ClassifyDriverFault compares raw text (no case folding) - an upper-case ' +
      'spelling of the same failure is then classified as Other',
  );
}
if (!/tolower|LowerAscii|LoweredAscii|for\s*\(\s*char&\s*c/.test(wizard)) {
  fail(
    'MentionsAdapterResolutionError no longer folds case - it would stop ' +
      'recognising the same phrase in a different spelling',
  );
}

console.log(
  `OK ${NAME} (${emitted.size} adapter-resolution phrase(s) known to both ` +
    `classifiers and matched case-insensitively: ${[...emitted].join(', ')})`,
);
