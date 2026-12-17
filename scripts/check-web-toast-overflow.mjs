#!/usr/bin/env node
// Gate: web_toast_overflow
//
// #toast is a fixed-position toast stack anchored to a screen corner. Its
// children (.toast-item) had NO max-width and no overflow-wrap: a long message
// - e.g. a server error echoed into a toast - stretched the toast across the
// whole viewport (up to 100vw) and, when it contained an unbreakable token
// (URL, path, long hex), pushed past the right edge behind the scrollbar.
//
// The gate enforces:
//   1. #toast (or #toast .toast-item) declares a max-width bounded by the
//      viewport: either a vw-based expression or a fixed px width <= 640.
//   2. #toast .toast-item declares a wrapping break rule (overflow-wrap:anywhere
//      or word-break:break-word) so unbroken strings wrap inside the box.
//
// Usage: node scripts/check-web-toast-overflow.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'web-toast-overflow';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-web-toast-overflow.mjs <repo-root>)');
  process.exit(1);
}
const htmlPath = join(resolve(root), 'www', 'index.html');
let html;
try {
  html = readFileSync(htmlPath, 'utf8');
} catch (e) {
  console.error(`FAIL ${NAME}: cannot read www/index.html: ${e.message}`);
  process.exit(1);
}
const styleMatch = html.match(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/i);
if (!styleMatch) {
  console.error(`FAIL ${NAME}: no inline <style> block found`);
  process.exit(1);
}
const css = styleMatch[1].replace(/\/\*[\s\S]*?\*\//g, '');
if (css.length < 500) {
  console.error(`FAIL ${NAME}: inline CSS is only ${css.length} bytes - the slice drifted`);
  process.exit(1);
}

// Brace-aware rule scan (media rules included; their inner rules are still
// parsed because we key on the deepest open block).
const rules = [];
let buf = '';
let depth = 0;
const stack = [];
for (let i = 0; i < css.length; i++) {
  const ch = css[i];
  if (ch === '{') {
    const head = buf.trim().replace(/\s+/g, ' ');
    buf = '';
    if (/^@/.test(head)) {
      stack.push({ atRule: head });
      depth++;
    } else {
      const rule = { selector: head, body: '', depth };
      rules.push(rule);
      stack.push(rule);
    }
  } else if (ch === '}') {
    buf = '';
    stack.pop();
    depth = Math.max(0, depth - 1);
  } else {
    let open = null;
    for (let s = stack.length - 1; s >= 0; s--) {
      if (stack[s].body !== undefined) { open = stack[s]; break; }
    }
    if (open) open.body += ch;
    else buf += ch;
  }
}
const plain = rules.filter((r) => r.selector !== undefined);

function ruleBody(selector) {
  // Last matching rule wins in the cascade.
  let body = null;
  for (const r of plain) {
    for (const one of r.selector.split(',').map((s) => s.trim())) {
      if (one === selector) body = r.body;
    }
  }
  return body;
}
function prop(body, name) {
  if (body === null) return null;
  for (const d of body.split(';')) {
    const at = d.indexOf(':');
    if (at < 0) continue;
    if (d.slice(0, at).trim().toLowerCase() === name) {
      return d.slice(at + 1).trim();
    }
  }
  return null;
}

const toastBody = ruleBody('#toast');
const itemBody = ruleBody('#toast .toast-item');
if (toastBody === null && itemBody === null) {
  console.error(`FAIL ${NAME}: neither #toast nor #toast .toast-item rule found - ` +
                'the selector drifted');
  process.exit(1);
}

const fail = (detail) => {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
};

// 1. A bounded max-width on the toast container or the item.
const toastMax = prop(toastBody, 'max-width');
const itemMax = prop(itemBody, 'max-width');
const maxRaw = toastMax || itemMax;
if (!maxRaw) {
  fail('#toast/.toast-item has no max-width - a long message stretches the ' +
       'toast across the whole viewport');
}
const low = maxRaw.toLowerCase();
const px = /^(\d+(?:\.\d+)?)px$/.exec(low);
function firstArg(expr) {
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && depth === 0) return expr.slice(0, i);
  }
  return expr;
}
if (px) {
  if (parseFloat(px[1]) > 640) {
    fail(`max-width ${maxRaw} is wider than 640px - a long toast still spans ` +
         'the viewport');
  }
} else if (/^min\(/.test(low) && low.endsWith(')')) {
  // A min() is bounded only by its SMALLEST term: when the first term is a
  // fixed px <= 640 it caps the box, the rest can be a viewport expression.
  const inner = low.slice(4, -1);
  const head = /^(\d+(?:\.\d+)?)px/.exec(firstArg(inner).trim());
  if (!head) {
    fail(`max-width "${maxRaw}" has no px cap as the first min() term - ` +
         'nothing bounds the toast on a wide viewport');
  }
  if (parseFloat(head[1]) > 640) {
    fail(`max-width ${maxRaw} caps at ${head[1]}px (> 640px) - a long toast ` +
         'still spans the viewport');
  }
} else if (/^calc\(\s*100vw\s*-\s*\d+(?:\.\d+)?px\s*\)$/.test(low)) {
  // calc(100vw - margin) is viewport-bounded by construction (keeps a gutter).
} else {
  fail(`max-width "${maxRaw}" is not a bounded length - use a px cap <= 640, ` +
       'min(<px<=640>, ...) or calc(100vw - <margin>px); a bare vw is unbounded');
}

// 2. A break rule so an unbroken token wraps inside the toast.
const wrap = (prop(itemBody, 'overflow-wrap') || prop(itemBody, 'word-wrap') || '').toLowerCase();
const wordBreak = (prop(itemBody, 'word-break') || '').toLowerCase();
const breaks = wrap === 'anywhere' || wrap === 'break-word' || wordBreak === 'break-word' ||
               wordBreak === 'break-all';
if (!breaks) {
  fail('#toast .toast-item has no overflow-wrap:anywhere / word-break rule - ' +
       'an unbroken token (URL, path) overflows the toast box');
}

console.log(`OK ${NAME} (toast max-width ${maxRaw} is viewport-bounded and ` +
            '.toast-item wraps unbroken tokens)');
