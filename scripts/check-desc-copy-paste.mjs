#!/usr/bin/env node
// Gate: desc-copy-paste
// A settings field's help text is written per field. When two DIFFERENT fields
// ship the SAME sentence, at least one of them is describing something else -
// the text was copied and not adapted.
//
// P371 found the real case: `set.desc.autostart` carried
// "Start this app automatically when Windows starts. Appearance only; the
// service is unaffected." - the second half is `set.desc.theme`'s sentence,
// verbatim. Autostart is a functional switch, not an appearance setting, so the
// hint actively misinformed the operator about what the checkbox does. The
// native About page said the right thing all along
// (`AboutAutostartHint`: "starts in the background after you sign in"), and no
// gate compared the two consoles' wording, so the wrong sentence shipped in
// three languages.
//
// Invariant: within ONE language block, no two distinct set.desc.* keys may
// carry byte-identical text. Cross-language identity is not checked (a short
// sentence can legitimately translate to itself).
//
// Usage: node scripts/check-desc-copy-paste.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'desc-copy-paste';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument (usage: node scripts/check-desc-copy-paste.mjs <repo-root>)`);
  process.exit(1);
}
function fail(detail) {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
}

let html;
try {
  html = readFileSync(join(resolve(root), 'www', 'index.html'), 'utf8');
} catch (e) {
  fail(`cannot read www/index.html: ${e.message}`);
}

// Every "lang": { ... } block. The blocks are large; a non-greedy match to the
// closing "\n  }," is what the file layout guarantees.
const blocks = [...html.matchAll(/\n  "([a-zA-Z-]+)": \{([\s\S]*?)\n  \},/g)];
if (blocks.length === 0) {
  fail('found no language blocks in www/index.html - the i18n layout changed');
}

const problems = [];
let keysChecked = 0;
for (const b of blocks) {
  const lang = b[1];
  const byText = new Map();
  for (const m of b[2].matchAll(/"(set\.desc\.[a-z0-9]+)"\s*:\s*"((?:[^"\\]|\\.)*)"/g)) {
    const key = m[1];
    const text = m[2];
    if (!byText.has(text)) {
      byText.set(text, []);
    }
    byText.get(text).push(key);
    keysChecked += 1;
  }
  for (const [text, keys] of byText) {
    if (keys.length > 1) {
      problems.push(
        `${lang}: ${keys.join(' == ')} carry the SAME help text ` +
        `(${JSON.stringify(text.slice(0, 60))}${text.length > 60 ? '...' : ''}) ` +
        `- one of them was copied and not adapted`);
    }
  }
}

if (keysChecked === 0) {
  fail('found no set.desc.* keys - the key naming changed');
}
if (problems.length > 0) {
  fail(
    `${problems.length} duplicated help-text pair(s):\n  ` + problems.join('\n  '));
}

console.log(
  `OK ${NAME} (${blocks.length} language block(s), ${keysChecked} description(s): ` +
  `no two distinct fields share one sentence)`);
