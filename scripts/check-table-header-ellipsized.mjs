#!/usr/bin/env node
// Gate: table_header_ellipsized
//
// TableElement::RenderCore painted column captions with the wrapping
// ctx.DrawText while every visible cell went through EllipsizeToWidth +
// DrawTextSingleLine. A user-resized or narrow column wrapped its caption out
// of the fixed-height header band. The caption must be ellipsized into the
// header budget and drawn single-line, with the result memoised against the
// quantised column width and the language code so a steady frame performs no
// re-measuring.
//
// Usage: node scripts/check-table-header-ellipsized.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'table-header-ellipsized';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-table-header-ellipsized.mjs <repo-root>)');
  process.exit(1);
}
const CPP = 'src/ui/controls.cpp';
const H = 'src/ui/controls.h';
let src, header;
try {
  src = readFileSync(join(resolve(root), CPP), 'utf8');
  header = readFileSync(join(resolve(root), H), 'utf8');
} catch (e) {
  console.error(`FAIL ${NAME}: cannot read source: ${e.message}`);
  process.exit(1);
}
const fail = (detail) => {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
};

const fnAt = src.indexOf('void TableElement::RenderCore(RenderCtx& ctx) {');
if (fnAt < 0) fail('TableElement::RenderCore moved - update this gate');
const body = src.slice(fnAt, src.indexOf('\n        }', fnAt + 10));
if (!body.includes('header_shown_')) {
  fail('column captions are not memoised - a steady frame would re-measure');
}
if (!body.includes('header_shown_[i] = EllipsizeToWidth(')) {
  fail('column captions are not ellipsized - a narrow column wraps its caption');
}
if (!/DrawTextSingleLine\(\s*header_shown_\[i\]/.test(body)) {
  fail('the ellipsized caption is not drawn single-line');
}
if (/ctx\.DrawText\(\s*I18n::Instance\(\)\.T\(cols_\[i\]\.header\)/.test(body)) {
  fail('the raw wrapping ctx.DrawText(caption) call is back');
}
if (!header.includes('header_shown_')) {
  fail('the header caption memo is not declared - it cannot survive a frame');
}
if (!body.includes('header_shown_lang_')) {
  fail('the caption memo is not keyed by language - a language switch keeps ' +
       'stale translated captions');
}
console.log(`OK ${NAME} (column captions are ellipsized single-line and ` +
            'memoised against width + language)');
