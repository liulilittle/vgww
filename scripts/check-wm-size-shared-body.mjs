#!/usr/bin/env node
// Gate: wm_size_shared_body
//
// WHY THIS EXISTS
// ---------------
// P387: the minimize state had to be derived from WM_SIZE/wparam, but WndProc
// is private and a headless test cannot deliver a real WM_SIZE. The repo's
// established answer is to extract the case body into a named method and have
// BOTH the case and a test seam call it - that is what makes the seam prove
// something about the product path.
//
// Measured while writing P387: the first version had SendSizeForTest
// RE-IMPLEMENT the state transition (`SetMinimizedForTest(kind ==
// SIZE_MINIMIZED)`) instead of calling the shared body. Deleting the entire
// SIZE_MINIMIZED branch from the WM_SIZE case then left the test GREEN - the
// test proved nothing. Two mutations (v2/v3) survived for exactly that reason.
//
// This gate pins the two things a headless test cannot:
//   1. the WM_SIZE case calls the shared body (not an inline re-derivation);
//   2. the test seam calls that same body (not a copy of its logic).
//
// Usage: node scripts/check-wm-size-shared-body.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL. Never silently skips.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'wm-size-shared-body';

function fail(detail) {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
}

const root = resolve(process.argv[2] ?? '.');
const srcPath = join(root, 'src', 'ui', 'window.cpp');

let src;
try {
  src = readFileSync(srcPath, 'utf8');
} catch {
  fail(`cannot read ${srcPath}`);
}

// The shared body must exist and own the size-kind decision.
const bodyDecl = src.indexOf('void VgwwWindow::HandleSizeMessage(UINT size_kind)');
if (bodyDecl < 0) {
  fail('HandleSizeMessage(UINT) definition is missing - the WM_SIZE body must ' +
       'be a named method so the seam can call it');
}

// Exactly one definition (a duplicate means two bodies that can drift).
const bodyCount = src.split('void VgwwWindow::HandleSizeMessage(').length - 1;
if (bodyCount !== 1) {
  fail(`HandleSizeMessage has ${bodyCount} definitions; expected exactly 1`);
}

// Extract the body block (brace matching from the opening brace).
const openBrace = src.indexOf('{', bodyDecl);
if (openBrace < 0) {
  fail('HandleSizeMessage has no body');
}
let depth = 0;
let closeBrace = -1;
for (let i = openBrace; i < src.length; i += 1) {
  if (src[i] === '{') depth += 1;
  else if (src[i] === '}') {
    depth -= 1;
    if (depth === 0) {
      closeBrace = i;
      break;
    }
  }
}
if (closeBrace < 0) {
  fail('HandleSizeMessage body braces are unbalanced');
}
const body = src.slice(openBrace + 1, closeBrace);

// The body must actually decide from the size kind.
if (!/SIZE_MINIMIZED/.test(body)) {
  fail('HandleSizeMessage does not mention SIZE_MINIMIZED - the size-kind ' +
       'decision must live in the shared body, not at a call site');
}
if (!/SetMinimizedForTest/.test(body)) {
  fail('HandleSizeMessage does not drive the minimize state');
}

// (1) The WM_SIZE case must CALL it. Anchor on the case label and take the
// slice up to the next case label.
const caseIdx = src.indexOf('case WM_SIZE:');
if (caseIdx < 0) {
  fail('the WM_SIZE case is missing from WndProc');
}
const nextCase = src.indexOf('case ', caseIdx + 'case WM_SIZE:'.length);
const caseBlock = src.slice(caseIdx, nextCase < 0 ? src.length : nextCase);
if (!/HandleSizeMessage\s*\(/.test(caseBlock)) {
  fail('the WM_SIZE case does not call HandleSizeMessage - the product path ' +
       'no longer reads wparam, so a hand minimize leaves the clock running');
}

// (2) The test seam must delegate, not re-implement.
const seamIdx = src.indexOf('void VgwwWindow::SendSizeForTest(');
if (seamIdx < 0) {
  fail('SendSizeForTest definition is missing');
}
const seamOpen = src.indexOf('{', seamIdx);
let seamDepth = 0;
let seamClose = -1;
for (let i = seamOpen; i < src.length; i += 1) {
  if (src[i] === '{') seamDepth += 1;
  else if (src[i] === '}') {
    seamDepth -= 1;
    if (seamDepth === 0) {
      seamClose = i;
      break;
    }
  }
}
if (seamClose < 0) {
  fail('SendSizeForTest body braces are unbalanced');
}
const seamBody = src.slice(seamOpen + 1, seamClose);
if (!/HandleSizeMessage\s*\(/.test(seamBody)) {
  fail('SendSizeForTest does not call HandleSizeMessage - a re-implemented ' +
       'seam lets the WM_SIZE case rot while the test stays green (measured)');
}
// Strip // comments before looking for a re-derivation: the seam's comment
// legitimately names the branch it is delegating to.
const seamCode = seamBody
  .split('\n')
  .map((line) => {
    const slash = line.indexOf('//');
    return slash < 0 ? line : line.slice(0, slash);
  })
  .join('\n');
if (/SIZE_MINIMIZED/.test(seamCode)) {
  fail('SendSizeForTest re-derives the size-kind decision; it must delegate ' +
       'to HandleSizeMessage so the tested path IS the product path');
}

console.log(`OK ${NAME} (shared WM_SIZE body is called by the case and the seam)`);
