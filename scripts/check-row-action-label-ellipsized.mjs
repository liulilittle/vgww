#!/usr/bin/env node
// Gate: row_action_label_ellipsized
//
// TableElement::RenderCore painted the hover row-action caption with the
// wrapping ctx.DrawText into a fixed kTableActionW x kTableRowH zone, so a
// long translation wrapped out of the hover zone. The caption must be
// ellipsized into the padded budget and drawn single-line.
//
// Usage: node scripts/check-row-action-label-ellipsized.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'row-action-label-ellipsized';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-row-action-label-ellipsized.mjs <repo-root>)');
  process.exit(1);
}
let src;
try {
  src = readFileSync(join(resolve(root), 'src/ui/controls.cpp'), 'utf8');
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
if (!body.includes('action_text = EllipsizeToWidth(')) {
  fail('the row-action caption is not ellipsized - a long translation wraps out');
}
if (!/DrawTextSingleLine\(\s*action_text,/.test(body)) {
  fail('the ellipsized row-action caption is not drawn single-line');
}
if (!body.includes('action_budget')) {
  fail('no padded action budget - the caption could reach the zone edge');
}
if (/ctx\.DrawText\(\s*I18n::Instance\(\)\.T\(actions_\[a\]\)/.test(body)) {
  fail('the raw wrapping ctx.DrawText(action) call is back');
}
console.log(`OK ${NAME} (row-action captions are ellipsized single-line into ` +
            'the padded hover zone)');
