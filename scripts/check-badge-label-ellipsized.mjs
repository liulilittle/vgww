#!/usr/bin/env node
// Gate: badge_label_ellipsized
//
// BadgeElement::RenderCore painted its label with the wrapping ctx.DrawText
// into the fixed-height pill (content_h = max(20, text.h + 6)). When the
// badge is narrower than its label - a stretched parent, a long state word,
// a localized translation - the wrapping draw breaks the text out of the
// pill. The single-line contract elsewhere (Text::RenderCore, table cells,
// Select rows, ToastHost, ContextMenu) is EllipsizeToWidth + DrawTextSingleLine.
//
// Usage: node scripts/check-badge-label-ellipsized.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'badge-label-ellipsized';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-badge-label-ellipsized.mjs <repo-root>)');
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

const fnAt = src.indexOf('void BadgeElement::RenderCore(RenderCtx& ctx) {');
if (fnAt < 0) fail('BadgeElement::RenderCore moved - update this gate');
const fnEnd = src.indexOf('\n        }', fnAt + 10);
const body = src.slice(fnAt, fnEnd < 0 ? src.length : fnEnd);

if (!body.includes('EllipsizeToWidth(')) {
  fail('the badge label is not run through EllipsizeToWidth - a long label ' +
       'wraps out of the fixed-height pill');
}
const bind = 'const std::wstring shown = EllipsizeToWidth(';
const bindAt = body.indexOf(bind);
if (bindAt < 0) {
  fail('the ellipsized result is not bound to the drawn label');
}
if (body.indexOf('ctx.DrawTextSingleLine(', bindAt) < 0) {
  fail('the ellipsized label is not the argument of DrawTextSingleLine');
}
if (!/ctx\.DrawTextSingleLine\(\s*shown,/.test(body)) {
  fail('DrawTextSingleLine must receive the ellipsized label');
}
if (/ctx\.DrawText\(\s*text_\s*,/.test(body)) {
  fail('the raw ctx.DrawText(text_, ...) call is back - wrapping draw has no ' +
       'horizontal constraint');
}
console.log(`OK ${NAME} (BadgeElement ellipsizes its label into the pill and ` +
            'draws it single-line)');
