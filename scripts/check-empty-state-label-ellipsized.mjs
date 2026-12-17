#!/usr/bin/env node
// Gate: empty_state_label_ellipsized
//
// EmptyState derives from Text with wrap=false and its MeasureCore delegates to
// Text::MeasureCore, which measures a single line. RenderCore, however, used
// the wrapping ctx.DrawText for its message - so a long hint broke into extra
// lines inside a band sized for one line. Every other single-line writer in
// controls.cpp (Text, table cells, Select rows, ToastHost, ContextMenu,
// BadgeElement, LinkElement, Button) goes through EllipsizeToWidth +
// DrawTextSingleLine.
//
// Usage: node scripts/check-empty-state-label-ellipsized.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'empty-state-label-ellipsized';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-empty-state-label-ellipsized.mjs <repo-root>)');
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

const fnAt = src.indexOf('void EmptyState::RenderCore(RenderCtx& ctx) {');
if (fnAt < 0) fail('EmptyState::RenderCore moved - update this gate');
const fnEnd = src.indexOf('\n        }', fnAt + 10);
const body = src.slice(fnAt, fnEnd < 0 ? src.length : fnEnd);

if (!body.includes('EllipsizeToWidth(')) {
  fail('the empty-state message is not run through EllipsizeToWidth - a long ' +
       'hint wraps out of the one-line band');
}
const bindAt = body.indexOf('const std::wstring shown = EllipsizeToWidth(');
if (bindAt < 0) {
  fail('the ellipsized result is not bound to the drawn label');
}
if (!/ctx\.DrawTextSingleLine\(\s*shown,/.test(body)) {
  fail('DrawTextSingleLine must receive the ellipsized message');
}
if (/ctx\.DrawText\(\s*text\(\)\s*,/.test(body)) {
  fail('the raw ctx.DrawText(text(), ...) call is back - wrapping draw has no ' +
       'single-line constraint');
}
console.log(`OK ${NAME} (EmptyState ellipsizes its message into the band and ` +
            'draws it single-line)');
