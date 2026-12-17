#!/usr/bin/env node
// Gate: web_rtl_mirrored_edges
//
// The page ships RTL languages (scripts/rtl-languages.txt: ar, he, fa, ur, ...)
// and applyI18n() sets <html dir="rtl">. Several rules already mirror physical
// "leading edge" geometry by hand: `[dir="rtl"] aside`, `[dir="rtl"] nav
// a.active` (inset shadow), `[dir="rtl"] th, [dir="rtl"] td` (text-align),
// `[dir="rtl"] #toast` (anchor side). The remaining physical-side declarations
// were never mirrored:
//   * `caption{text-align:left}` - a table caption is its visible heading; under
//     RTL the cells right-align while the caption alone stays left-aligned;
//   * `#toast .toast-item.toast-info/success/error{border-left:3px solid ...}` -
//     the level stripe sits on the physical left (the screen-edge side once the
//     RTL container moves to the left) instead of the logical start edge;
//   * `input:required{border-left:2px solid var(--accent)}` - the required-field
//     marker sits on the trailing edge in RTL;
//   * `.card.spd{border-left-color:var(--accent2)}` - the live-traffic cue edge
//     sits on the trailing edge in RTL.
//
// This gate requires every physical leading-edge rule (a text-align:left that is
// not the deliberately-LTR .cl-out log, or an emphasis border / border-color on
// a physical side) to have an `[dir="rtl"] <selector>` mirror that puts the same
// emphasis on the opposite side and neutralises the original side. The existing
// mirrors (th/td, aside, nav) satisfy it without change.
//
// Usage: node scripts/check-web-rtl-mirrored-edges.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'web-rtl-mirrored-edges';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-web-rtl-mirrored-edges.mjs <repo-root>)');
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
const rawCss = styleMatch[1];
const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
if (css.length < 500) {
  console.error(`FAIL ${NAME}: inline CSS is only ${css.length} bytes - the slice drifted`);
  process.exit(1);
}

// Brace-aware rule scan: skips @-rule headers, keeps the media context.
const rules = [];
let buf = '';
let mediaDepth = 0;
for (let i = 0; i < css.length; i++) {
  const ch = css[i];
  if (ch === '{') {
    const head = buf.trim().replace(/\s+/g, ' ');
    buf = '';
    if (/^@/.test(head)) {
      mediaDepth++;
      rules.push({ atRule: head });
    } else {
      rules.push({ selector: head, body: '', media: mediaDepth });
    }
  } else if (ch === '}') {
    buf = '';
    if (mediaDepth > 0) mediaDepth--;
    // close the innermost rule that is still open
    for (let r = rules.length - 1; r >= 0; r--) {
      if (rules[r].body !== undefined && rules[r].closed !== true) {
        rules[r].closed = true;
        break;
      }
    }
  } else {
    // append to the innermost open rule's body, or the header buffer
    let open = null;
    for (let r = rules.length - 1; r >= 0; r--) {
      if (rules[r].body !== undefined && rules[r].closed !== true) {
        open = rules[r];
        break;
      }
    }
    if (open) open.body += ch;
    else buf += ch;
  }
}
const plain = rules.filter((r) => r.selector !== undefined);

function decls(body) {
  return body.split(';').map((d) => d.trim()).filter((d) => d !== '');
}
function propValue(body, prop) {
  for (const d of decls(body)) {
    const at = d.indexOf(':');
    if (at < 0) continue;
    if (d.slice(0, at).trim().toLowerCase() === prop) {
      return d.slice(at + 1).trim();
    }
  }
  return null;
}

const ACCENT_TOKEN = /^var\(--(?!line\b|border\b|bg\b|panel\b)[a-z0-9-]+\)$/i;
const SIDE_EMPHASIS =
  /^border-(left|right)\s*:\s*(\d+(?:\.\d+)?)px\s+solid\s+(var\(--[a-z0-9-]+\))$/i;
const SIDE_COLOR = /^border-(left|right)-color\s*:\s*(var\(--[a-z0-9-]+\))$/i;

// Existing [dir="rtl"] mirrors, keyed by the exact base selector they serve.
const mirrors = new Map(); // base selector -> { body }
for (const r of plain) {
  for (const one of r.selector.split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^\[dir="rtl"\]\s+(.+)$/.exec(one);
    if (!m) continue;
    mirrors.set(m[1].trim().replace(/\s+/g, ' '), r.body);
  }
}

function isRtlSelector(sel) {
  return /\[dir="rtl"\]/.test(sel);
}
function isExempt(sel) {
  // The console log is deliberately LTR regardless of the UI language
  // (`direction:ltr;text-align:left`), so its left alignment is not a defect.
  return sel.includes('.cl-out');
}
function neutralised(body, side, emphasis) {
  const prop = 'border-' + side;
  const val = propValue(body, prop);
  if (val === null) return false; // base rule's emphasis still matches in RTL
  const low = val.toLowerCase();
  if (low === 'none' || low === '0') return true;
  const m = SIDE_EMPHASIS.exec(`${prop}:${val.replace(/\s+/g, ' ')}`);
  if (m) {
    return parseFloat(m[2]) < 2 &&
           m[3].toLowerCase() === 'var(--line)';
  }
  return !val.toLowerCase().includes(emphasis.toLowerCase());
}

const offenders = [];
let flagged = 0;
for (const r of plain) {
  const sels = r.selector.split(',').map((s) => s.trim()).filter(Boolean);
  for (const sel of sels) {
    if (isRtlSelector(sel) || isExempt(sel)) continue;
    const align = propValue(r.body, 'text-align');
    if (align === 'left') {
      flagged++;
      const mir = mirrors.get(sel);
      if (mir === undefined) {
        offenders.push(`${sel}: text-align:left has no [dir="rtl"] mirror ` +
                       '(the page would stay LTR-aligned under an RTL language)');
      } else if ((propValue(mir, 'text-align') || '').toLowerCase() !== 'right') {
        offenders.push(`${sel}: [dir="rtl"] mirror does not set text-align:right`);
      }
    }
    for (const d of decls(r.body)) {
      const em = SIDE_EMPHASIS.exec(d);
      if (em) {
        const side = em[1].toLowerCase();
        const width = parseFloat(em[2]);
        const token = em[3];
        if (width < 2 || !ACCENT_TOKEN.test(token)) continue;
        flagged++;
        const other = side === 'left' ? 'right' : 'left';
        const mir = mirrors.get(sel);
        const need = `border-${other}:${em[2]}px solid ${token}`.replace(/\s+/g, ' ');
        if (mir === undefined) {
          offenders.push(`${sel}: ${d} has no [dir="rtl"] mirror (emphasis ` +
                         `stays on the physical ${side} side)`);
        } else {
          const got = (propValue(mir, `border-${other}`) || '').replace(/\s+/g, ' ');
          if (got.toLowerCase() !== need.split(':')[1].toLowerCase()) {
            offenders.push(`${sel}: [dir="rtl"] mirror must set ` +
                           `border-${other}:${em[2]}px solid ${token} (got: ${got || 'none'})`);
          } else if (!neutralised(mir, side, token)) {
            offenders.push(`${sel}: [dir="rtl"] mirror leaves the ${side} edge emphasized`);
          }
        }
        continue;
      }
      const col = SIDE_COLOR.exec(d);
      if (col) {
        const side = col[1].toLowerCase();
        const token = col[2];
        if (!ACCENT_TOKEN.test(token)) continue;
        flagged++;
        const other = side === 'left' ? 'right' : 'left';
        const mir = mirrors.get(sel);
        if (mir === undefined) {
          offenders.push(`${sel}: ${d} has no [dir="rtl"] mirror (cue stays on ` +
                         `the physical ${side} side)`);
        } else {
          const got = propValue(mir, `border-${other}-color`);
          if ((got || '').toLowerCase() !== token.toLowerCase()) {
            offenders.push(`${sel}: [dir="rtl"] mirror must set ` +
                           `border-${other}-color:${token} (got: ${got || 'none'})`);
          } else {
            const left = propValue(mir, `border-${side}-color`);
            if (left === null || left.toLowerCase() === token.toLowerCase()) {
              offenders.push(`${sel}: [dir="rtl"] mirror leaves the ${side} edge ` +
                             'tinted with the cue colour');
            }
          }
        }
      }
    }
  }
}

if (flagged === 0) {
  console.error(`FAIL ${NAME}: found 0 physical leading-edge rule(s) - the detection drifted`);
  process.exit(1);
}
if (offenders.length) {
  console.error(`FAIL ${NAME}: ${offenders.length} physical-side rule(s) lack an RTL mirror:`);
  for (const o of offenders) console.error(`  - ${o}`);
  process.exit(1);
}
console.log(`OK ${NAME} (${flagged} physical leading-edge rule(s) mirrored under [dir="rtl"])`);
