#!/usr/bin/env node
// Gate: button_label_ellipsized
//
// Button::RenderCore painted its label with the wrapping ctx.DrawText into a
// rect as wide as the control (bounds_.w - text_indent_). A label wider than
// the control - a squeezed GridLayout column, a long translation - wrapped
// into a second line inside the fixed-height button. Every other single-line
// writer in controls.cpp (Text, table cells, Select rows, ToastHost,
// ContextMenu, BadgeElement, LinkElement) goes through EllipsizeToWidth +
// DrawTextSingleLine.
//
// Usage: node scripts/check-button-label-ellipsized.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'button-label-ellipsized';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-button-label-ellipsized.mjs <repo-root>)');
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

const fnAt = src.indexOf('void Button::RenderCore(RenderCtx& ctx) {');
if (fnAt < 0) fail('Button::RenderCore moved - update this gate');
const fnEnd = src.indexOf('\n        }', fnAt + 10);
const body = src.slice(fnAt, fnEnd < 0 ? src.length : fnEnd);

if (!body.includes('EllipsizeToWidth(')) {
  fail('the button label is not run through EllipsizeToWidth - a long label ' +
       'wraps out of the fixed-height control');
}
const bindAt = body.indexOf('const std::wstring shown = EllipsizeToWidth(');
if (bindAt < 0) {
  fail('the ellipsized result is not bound to the drawn label');
}
if (!/ctx\.DrawTextSingleLine\(\s*shown,/.test(body)) {
  fail('DrawTextSingleLine must receive the ellipsized label');
}
if (/ctx\.DrawText\(\s*label_\s*,/.test(body)) {
  fail('the raw ctx.DrawText(label_, ...) call is back - wrapping draw has no ' +
       'single-line constraint');
}
console.log(`OK ${NAME} (Button ellipsizes its label into the control and ` +
            'draws it single-line)');
