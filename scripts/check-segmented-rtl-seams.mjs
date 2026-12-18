#!/usr/bin/env node
// Gate: segmented-rtl-seams
//
// SegmentedControl mirrors segment positions under RTL (logical i paints at
// physical N-1-i), but its interior seam used the LTR neighbour pair (i-1, i)
// for the LEFT edge. Under RTL that edge's real neighbours are (i, i+1), so a
// seam was drawn at the control's outer edge and dropped beside the last
// segment. Pin the direction-aware neighbour selection in RenderCore.
//
// Usage: node scripts/check-segmented-rtl-seams.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'segmented-rtl-seams';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument`);
  process.exit(1);
}
const fail = (d) => { console.error(`FAIL ${NAME}: ${d}`); process.exit(1); };
let src;
try {
  src = readFileSync(join(resolve(root), 'src/ui/controls.cpp'), 'utf8');
} catch (e) { fail('cannot read source: ' + e.message); }

const fnAt = src.indexOf('void SegmentedControl::RenderCore(RenderCtx& ctx) {');
if (fnAt < 0) fail('RenderCore moved - update this gate');
const body = src.slice(fnAt, src.indexOf('\n        }', fnAt + 10));
if (!/has_left_neighbour = rtl[\s\S]{0,120}\(i \+ 1 < labels_\.size\(\)\)/.test(body)) {
  fail('RTL left-edge neighbour bound is not direction-aware');
}
if (!/left_neighbour = rtl \? \(i \+ 1\) : \(i - 1\)/.test(body)) {
  fail('the seam neighbour pair is not mirrored under RTL');
}

console.log('OK segmented-rtl-seams (seams use the physical neighbour pair)');
