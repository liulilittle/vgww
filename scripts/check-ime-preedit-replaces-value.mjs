#!/usr/bin/env node
// Gate: ime_preedit_replaces_value
//
// While an IME preedit is active, TextInputElement::RenderCore used to paint
// the WHOLE value first and then paint prefix / preedit / suffix on top. The
// suffix glyphs at the unshifted positions stayed visible underneath the
// preedit and were drawn a second time at the shifted position, so a CJK
// user's field showed duplicated, overlapping text while typing.
//
// The composition layout must REPLACE the value draw: the `value_` draw must
// come AFTER the composition branch (or inside an else), never before it.
//
// Usage: node scripts/check-ime-preedit-replaces-value.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'ime-preedit-replaces-value';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-ime-preedit-replaces-value.mjs <repo-root>)');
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

const fnAt = src.indexOf('void TextInputElement::RenderCore(RenderCtx& ctx) {');
if (fnAt < 0) fail('TextInputElement::RenderCore moved - update this gate');
const fnEnd = src.indexOf('\n        }', fnAt + 10);
const body = src.slice(fnAt, fnEnd < 0 ? src.length : fnEnd);

const compAt = body.indexOf('if (!composition_.empty()) {');
if (compAt < 0) fail('the composition branch moved - update this gate');
const valueDraw = 'ctx.DrawTextSingleLine(\n                value_,';
const valueAt = body.indexOf(valueDraw);
if (valueAt < 0) fail('the value draw moved - update this gate');
if (valueAt < compAt) {
  fail('the whole value is drawn BEFORE the composition branch - ' +
       'prefix/preedit/suffix are painted over unshifted suffix glyphs (P413)');
}
// Inside the composition branch the prefix, preedit and suffix three-part draw
// must be present.
const compRegion = body.slice(compAt, fnEnd < 0 ? body.length : body.length);
for (const needle of ['value_.substr(0, caret_)', 'composition_,', 'suffix,']) {
  if (!compRegion.includes(needle)) {
    fail(`the composition branch no longer draws its three parts (missing ${needle})`);
  }
}
console.log(`OK ${NAME} (composition layout replaces the value draw; ` +
            'prefix/preedit/suffix drawn once each)');
