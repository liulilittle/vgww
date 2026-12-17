#!/usr/bin/env node
// Gate: link_label_ellipsized
//
// LinkElement::RenderCore painted its label with the wrapping DrawText and an
// UNBOUNDED natural-width rect (t.w from MeasureText(..., 1e9)), so a label
// wider than the element painted past its bounds and wrapped; the arrow glyph
// was then placed after the full natural width, outside the box too.
//
// The single-line contract elsewhere (Text::RenderCore, table cells, Select
// rows, ToastHost, ContextMenu, BadgeElement) is EllipsizeToWidth +
// DrawTextSingleLine. This gate pins it on LinkElement and requires the text
// budget to subtract the arrow glyph and its gap.
//
// Usage: node scripts/check-link-label-ellipsized.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'link-label-ellipsized';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-link-label-ellipsized.mjs <repo-root>)');
  process.exit(1);
}
const REL = 'src/ui/controls.cpp';
let src;
try {
  src = readFileSync(join(resolve(root), REL), 'utf8');
} catch (e) {
  console.error(`FAIL ${NAME}: cannot read ${REL}: ${e.message}`);
  process.exit(1);
}
const fail = (detail) => {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
};

const fnAt = src.indexOf('void LinkElement::RenderCore(RenderCtx& ctx) {');
if (fnAt < 0) fail('LinkElement::RenderCore moved - update this gate');
const fnEnd = src.indexOf('\n        }', fnAt + 10);
const body = src.slice(fnAt, fnEnd < 0 ? src.length : fnEnd);

if (!body.includes('EllipsizeToWidth(')) {
  fail('the link label is not run through EllipsizeToWidth - a long label ' +
       'paints past the element and wraps');
}
const bindAt = body.indexOf('const std::wstring shown = EllipsizeToWidth(');
if (bindAt < 0) {
  fail('the ellipsized result is not bound to the drawn label');
}
if (!/ctx\.DrawTextSingleLine\(\s*shown,/.test(body)) {
  fail('DrawTextSingleLine must receive the ellipsized label');
}
if (/ctx\.DrawText\(\s*text_\s*,/.test(body)) {
  fail('the raw ctx.DrawText(text_, ...) call is back - wrapping draw with ' +
       'the unbounded natural width');
}
if (!/text_budget\s*=\s*\n?\s*std::max\(bounds_\.w\s*-\s*\(arrow_w/.test(body)) {
  fail('the ellipsize budget does not subtract the arrow glyph + gap - the ' +
       'arrow lands outside the element');
}
console.log(`OK ${NAME} (LinkElement ellipsizes its label to the budget left ` +
            'after the arrow and draws it single-line)');
