#!/usr/bin/env node
// Gate: toast_label_ellipsized
//
// ToastHost::RenderCore painted the whole label with ctx.DrawText (wrapping
// mode, unbounded horizontal overflow) over a fixed 240 px toast. A long
// message - e.g. a server error echoed by ShowText - ran past the rounded
// rectangle and could overlap the screen edge, and nothing constrained it to
// the toast box. The single-line text contract elsewhere is EllipsizeToWidth +
// DrawTextSingleLine; this gate pins the same contract on the toast paint path.
//
// Usage: node scripts/check-toast-label-ellipsized.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'toast-label-ellipsized';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-toast-label-ellipsized.mjs <repo-root>)');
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

const fnAt = src.indexOf('void ToastHost::RenderCore(RenderCtx& ctx) {');
if (fnAt < 0) fail('ToastHost::RenderCore moved - update this gate');
const fnEnd = src.indexOf('\n        }', fnAt + 10);
const body = src.slice(fnAt, fnEnd < 0 ? src.length : fnEnd);

if (!body.includes('EllipsizeToWidth(')) {
  fail('the toast label is not run through EllipsizeToWidth - a long message ' +
       'paints past the toast rect');
}
if (!body.includes('ctx.DrawTextSingleLine(')) {
  fail('the toast label is not drawn with DrawTextSingleLine - wrapping text ' +
       'overflows the fixed-height toast');
}
if (/ctx\.DrawText\(\s*label\s*,/.test(body)) {
  fail('the raw ctx.DrawText(label, ...) call is back - wrapping draw has no ' +
       'horizontal constraint');
}
// The ellipsized label must be the text that is drawn: the DrawTextSingleLine
// call's first argument has to be the variable fed by EllipsizeToWidth.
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
console.log(`OK ${NAME} (ToastHost ellipsizes to its padded text box and draws ` +
            'it single-line)');
