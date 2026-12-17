#!/usr/bin/env node
// Gate: context_menu_label_ellipsized
//
// ContextMenu::RenderOverlay painted items_[i].label directly with
// DrawTextSingleLine inside the fixed-width card (260 px minus 12 px padding
// per side). The draw width was the clipped box width, so a long item label
// was cut off hard by the layout instead of showing an ellipsis, and no
// EllipsizeToWidth pass existed on this overlay path. The same single-line
// contract is enforced on Text, table cells, Select rows and toasts.
//
// Usage: node scripts/check-context-menu-label-ellipsized.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'context-menu-label-ellipsized';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-context-menu-label-ellipsized.mjs <repo-root>)');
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

const fnAt = src.indexOf('void ContextMenu::RenderOverlay(RenderCtx& ctx) {');
if (fnAt < 0) fail('ContextMenu::RenderOverlay moved - update this gate');
const fnEnd = src.indexOf('\n        }', fnAt + 10);
const body = src.slice(fnAt, fnEnd < 0 ? src.length : fnEnd);

if (!body.includes('EllipsizeToWidth(')) {
  fail('the menu item label is not run through EllipsizeToWidth - a long ' +
       'item is hard-clipped instead of ellipsized');
}
if (!/ctx\.DrawTextSingleLine\(\s*\n\s*shown,/.test(body)) {
  fail('DrawTextSingleLine must receive the ellipsized label (shown)');
}
if (/ctx\.DrawTextSingleLine\(\s*\n\s*items_\[i\]\.label,/.test(body)) {
  fail('the raw items_[i].label is still the drawn argument');
}
const bind = 'const std::wstring shown = EllipsizeToWidth(';
const bindAt = body.indexOf(bind);
if (bindAt < 0) {
  fail('the ellipsized result is not bound to the drawn label');
}
if (body.indexOf('ctx.DrawTextSingleLine(', bindAt) < 0) {
  fail('the ellipsized label is not the argument of DrawTextSingleLine');
}
console.log(`OK ${NAME} (ContextMenu ellipsizes its item labels and draws the ` +
            'ellipsized text single-line)');
