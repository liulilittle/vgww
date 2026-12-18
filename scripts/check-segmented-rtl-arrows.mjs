#!/usr/bin/env node
// Gate: segmented-rtl-arrows
//
// SegmentedControl lays out and hit-tests its segments right-to-left under RTL
// (HitSegment / RenderCore), and TextInputElement mirrors its caret arrows.
// OnKeyDown, however, hard-coded Right=+1 / Left=-1, so the keyboard highlight
// jumped opposite to the painted order and to what a mouse click selects.
//
// Usage: node scripts/check-segmented-rtl-arrows.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'segmented-rtl-arrows';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-segmented-rtl-arrows.mjs <repo-root>)');
  process.exit(1);
}
const fail = (detail) => {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
};
let src;
try {
  src = readFileSync(join(resolve(root), 'src/ui/controls.cpp'), 'utf8');
} catch (e) {
  console.error(`FAIL ${NAME}: cannot read source: ${e.message}`);
  process.exit(1);
}

const fnAt = src.indexOf('bool SegmentedControl::OnKeyDown(uint32_t vk) {');
if (fnAt < 0) fail('SegmentedControl::OnKeyDown moved - update this gate');
const body = src.slice(fnAt, src.indexOf('\n        }', fnAt + 10));
if (!body.includes('I18n::Instance().IsRtl()')) {
  fail('OnKeyDown does not consult RTL - arrows ignore the mirrored segment order');
}
if (!/\(vk == kVkRight\)\s*!=\s*rtl/.test(body)) {
  fail('the Right arrow is not mirrored against the RTL flag');
}

console.log('OK segmented-rtl-arrows (arrow keys follow the mirrored segment order)');
