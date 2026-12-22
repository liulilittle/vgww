#!/usr/bin/env node
// Gate: memory-integrity
// The four working-memory files under .opencode/ are the only durable state a
// fresh session has. They are NOT under git, so nothing else can notice when
// they rot - and they rot in a specific, silent way.
//
// P256: content was appended through a PowerShell double-quoted here-string.
// PowerShell treats the backtick - not the backslash - as its escape
// character, but the payload had already been through JSON decoding, so the
// bytes that reached PowerShell were single backslashes. PowerShell then
// consumed them: `\b` became 0x08, `\f` became 0x0C, `\t` became a TAB, `\n`
// became a line break, and in every case the following letter was eaten.
// The damage is invisible in a terminal - `bridge_error` renders as
// "ridge_error" and looks like a typo, not corruption.
//
// This gate rejects the byte patterns that exploit leaves behind.
//
// Usage: node scripts/check-memory-integrity.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL. Never silently skips.
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'memory-integrity';

function fail(detail) {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
}

const root = process.argv[2];
if (!root) {
  fail('missing <repo-root> argument (usage: node scripts/check-memory-integrity.mjs <repo-root>)');
}
const base = resolve(root);

const FILES = ['memory.md', 'plan.md', 'process.md', 'discover.md'];

// Control bytes that no Markdown file legitimately contains. TAB (0x09) is
// included because the primary corruption channel produces it from `\t`.
const BANNED = new Map([
  [0x00, 'NUL'],
  [0x07, 'BEL (from \\a)'],
  [0x08, 'BS (from \\b)'],
  [0x0B, 'VT (from \\v)'],
  [0x0C, 'FF (from \\f)'],
  [0x1B, 'ESC (from \\e)'],
  [0x09, 'TAB (from \\t)'],
]);

// A swallowed first letter: the escape consumed the letter AND left the tail
// of a word at the start of a line or right after a separator.
const TRUNCATED = [
  'ules_rev', 'ules.recoveries', 'ules/web', 'untime::Stats', 'untime::',
  'ests/', 'est_ui', 'est_web', 'est_sync', 'est_dhcp', 'est_dataplane',
  'ools/', 'hread_errors', 'ecoveries', 'w-health', 'w.recovered',
  'aults', 'ailed_ports', 'ridge_error', 'rp_replies',
];

const problems = [];

for (const name of FILES) {
  const path = join(base, '.opencode', name);
  if (!existsSync(path)) {
    problems.push(`${name}: missing - W1 requires all four memory files to exist`);
    continue;
  }
  let buf;
  try {
    buf = readFileSync(path);
  } catch (e) {
    problems.push(`${name}: cannot read: ${e.message}`);
    continue;
  }

  // 1. Control bytes.
  const seen = new Map();
  let strayCr = 0;
  let bareLf = 0;
  let firstBareLf = -1;
  for (let i = 0; i < buf.length; i++) {
    const v = buf[i];
    if (BANNED.has(v)) {
      if (!seen.has(v)) seen.set(v, []);
      if (seen.get(v).length < 3) seen.get(v).push(i);
    }
    if (v === 0x0D && (i + 1 >= buf.length || buf[i + 1] !== 0x0A)) strayCr++;
    // P274: the line below used to be the ONLY end-of-line check, and the OK
    // message still said "clean CRLF". A LONE 0x0A was never counted, so a file
    // with mixed endings passed: measured 48 such bytes across the four files,
    // which is invisible to a reader (a terminal shows one line break either
    // way) and breaks any byte-exact append that anchors on CRLF.
    if (v === 0x0A && (i === 0 || buf[i - 1] !== 0x0D)) {
      if (firstBareLf < 0) firstBareLf = i;
      bareLf++;
    }
  }
  for (const [byte, offsets] of seen) {
    problems.push(
      `${name}: contains ${BANNED.get(byte)} x${offsets.length}+ at byte offset(s) ` +
      `${offsets.join(', ')} - an escape was expanded instead of written literally`);
  }
  if (strayCr > 0) {
    problems.push(`${name}: ${strayCr} stray CR byte(s) not followed by LF`);
  }
  if (bareLf > 0) {
    problems.push(
      `${name}: ${bareLf} bare LF byte(s) not preceded by CR (first at byte offset ` +
      `${firstBareLf}) - these files must be pure CRLF`);
  }

  // 2. Invalid UTF-8 (replacement char after decoding).
  const text = buf.toString('utf8');
  const bad = (text.match(/\uFFFD/g) || []).length;
  if (bad > 0) {
    problems.push(`${name}: ${bad} invalid UTF-8 byte sequence(s) (U+FFFD after decode)`);
  }

  // 3. Swallowed letters.
  //
  // The repair procedure itself has to spell these fragments out (memory.md
  // records the mapping "ules_rev -> rules_rev"), so a fragment that is
  // wrapped in backticks is documentation, not damage. Strip inline code
  // spans before judging.
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const prose = lines[i].replace(/`[^`]*`/g, (span) => ' '.repeat(span.length));
    for (const frag of TRUNCATED) {
      // Every occurrence matters, not just the first: a single PowerShell
      // here-string can swallow the leading letter of two words on one line
      // ("bridge_error and ridge_error"), and indexOf() alone stops at the
      // first and lets the second rot past the gate.
      let from = 0;
      let at;
      while ((at = prose.indexOf(frag, from)) >= 0) {
        const before = at === 0 ? '' : prose[at - 1];
        // Only flag when the fragment is not part of a longer identifier.
        if (before === '' || !/[A-Za-z0-9_]/.test(before)) {
          problems.push(
            `${name}:${i + 1}: "${frag}" looks like a swallowed first letter ` +
            `(context: ${JSON.stringify(lines[i].slice(Math.max(0, at - 12), at + 28))})`);
        }
        // Advance by the fragment length (not by one) so a valid occurrence
        // cannot hide a later one, and overlapping candidates are still seen.
        from = at + frag.length;
      }
    }
  }
}

if (problems.length > 0) {
  console.error(`FAIL ${NAME}: the memory files are damaged:`);
  for (const p of problems) console.error(`  - ${p}`);
  console.error(
    'Do not append to .opencode/ through a PowerShell double-quoted here-string: ' +
    'it expands backslash escapes and eats the following letter. Use the write ' +
    'tool, or write a fragment file and join it with node.');
  process.exit(1);
}

console.log(`OK ${NAME} (4 memory files: no control bytes, clean CRLF, clean UTF-8, no swallowed letters)`);
