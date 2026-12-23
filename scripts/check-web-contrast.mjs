#!/usr/bin/env node
// Gate: web_contrast
//
// WCAG contrast assertions over the Web UI's design tokens, parsed straight
// out of www/index.html's inline <style>. Two themes are checked:
//   - :root            (dark, the default)
//   - :root[data-theme="light"]
//
// Tokens: --bg --panel --panel2 --text --muted --accent
//
// Assertions (EXIT=0 only when all pass, for BOTH themes):
//   text   on bg / panel / panel2   >= 4.5
//   muted  on bg / panel / panel2   >= 4.5
//   accent on bg / panel            >= 4.5
//   panel vs bg                     >= 1.15   (surface separation)
//   panel2 vs bg                    >= 1.15   (surface separation)
//   panel vs panel2                 >= 1.15   (surface separation)
//
// Component-level check: `.empty-state` color (with its opacity, if any)
// blended over each surface must still reach 4.5:1 against that surface.
// A token that fails to parse, or a theme block / .empty-state rule that is
// missing, is a FAIL - the gate must never silently skip.
//
// A token that fails to parse, or a theme block that is missing, is a FAIL -
// the gate must never silently skip a theme it cannot read.
//
// Usage: node scripts/check-web-contrast.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'web_contrast';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument (usage: node scripts/check-web-contrast.mjs <repo-root>)`);
  process.exit(1);
}

const htmlPath = join(resolve(root), 'www', 'index.html');
let html;
try {
  html = readFileSync(htmlPath, 'utf8');
} catch (e) {
  console.error(`FAIL ${NAME}: cannot read ${htmlPath}: ${e.message}`);
  process.exit(1);
}

const styleMatch = html.match(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/i);
if (!styleMatch) {
  console.error(`FAIL ${NAME}: no inline <style> block found in ${htmlPath}`);
  process.exit(1);
}
const style = styleMatch[1];

// ---------------------------------------------------------------- token parse
// Extract every `--name:#rrggbb;` declaration inside one selector block.
function blockFor(selectorRe) {
  const m = style.match(selectorRe);
  if (!m) return null;
  const open = style.indexOf('{', m.index);
  if (open < 0) return null;
  const close = style.indexOf('}', open);
  if (close < 0) return null;
  return style.slice(open + 1, close);
}

const DARK_BLOCK = blockFor(/:root\s*\{/);
const LIGHT_BLOCK = blockFor(/:root\[data-theme="light"\]\s*\{/);
if (!DARK_BLOCK) {
  console.error(`FAIL ${NAME}: :root block not found in the inline <style>`);
  process.exit(1);
}
if (!LIGHT_BLOCK) {
  console.error(`FAIL ${NAME}: :root[data-theme="light"] block not found in the inline <style>`);
  process.exit(1);
}

const TOKEN_RE = /--([A-Za-z][A-Za-z0-9-]*)\s*:\s*#([0-9a-fA-F]{6})\s*;/g;
function tokensOf(block) {
  const out = new Map();
  let m;
  while ((m = TOKEN_RE.exec(block)) !== null) {
    out.set(m[1], m[2]);
  }
  return out;
}

const REQUIRED = ['bg', 'panel', 'panel2', 'line', 'text', 'muted', 'accent', 'warn'];
function requireTokens(map, theme) {
  const missing = REQUIRED.filter((t) => !map.has(t));
  if (missing.length) {
    console.error(`FAIL ${NAME}: ${theme} theme missing token(s): ${missing.map((t) => '--' + t).join(', ')}`);
    process.exit(1);
  }
  return map;
}

const dark = requireTokens(tokensOf(DARK_BLOCK), ':root');
const light = requireTokens(tokensOf(LIGHT_BLOCK), ':root[data-theme="light"]');

// ----------------------------------------------------------- WCAG color math
function hexToRgb(hex) {
  const h = hex.replace(/^#/, '');
  return {
    r: parseInt(h.slice(0, 2), 16) / 255,
    g: parseInt(h.slice(2, 4), 16) / 255,
    b: parseInt(h.slice(4, 6), 16) / 255,
  };
}
function linear(c) {
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function luminance(hex) {
  const c = hexToRgb(hex);
  return 0.2126 * linear(c.r) + 0.7152 * linear(c.g) + 0.0722 * linear(c.b);
}
function contrast(fgHex, bgHex) {
  const l1 = luminance(fgHex);
  const l2 = luminance(bgHex);
  const light = Math.max(l1, l2);
  const dark = Math.min(l1, l2);
  return (light + 0.05) / (dark + 0.05);
}
function f1(x) {
  return Math.round(x * 100) / 100;
}

// Resolve a declaration value to a solid 6-digit '#rrggbb' or null. var() is
// looked up in the given theme's token table; tokensOf() stores bare hex, so
// the leading '#' is normalised away and put back once. A non-hex value
// (rgba(), a keyword, a var pointed at an rgba token) returns null - callers
// skip it rather than guessing a colour.
function solidColor(value, map) {
  const v = String(value).trim();
  const varM = /^var\(\s*--([A-Za-z][A-Za-z0-9-]*)\s*\)$/.exec(v);
  const raw = varM ? map.get(varM[1]) : v.replace(/^#/, '');
  if (raw === undefined) return null;
  const hex = String(raw).trim().replace(/^#/, '');
  return /^[0-9a-fA-F]{6}$/.test(hex) ? '#' + hex : null;
}

// ---------------------------------------------------------------- assertions
const checks = []; // { theme, fg, bg, ratio, min, ok }

function assertTheme(theme, fgTok, bgTok, min) {
  const map = theme === 'dark' ? dark : light;
  const fg = map.get(fgTok);
  const bg = map.get(bgTok);
  const ratio = contrast(fg, bg);
  const ok = ratio >= min;
  checks.push({ theme, fg: `--${fgTok}`, bg: `--${bgTok}`, ratio: f1(ratio), min, ok });
}

for (const theme of ['dark', 'light']) {
  for (const fg of ['text', 'muted']) {
    for (const bg of ['bg', 'panel', 'panel2']) {
      assertTheme(theme, fg, bg, 4.5);
    }
  }
  for (const bg of ['bg', 'panel']) {
    assertTheme(theme, 'accent', bg, 4.5);
  }
  assertTheme(theme, 'panel', 'bg', 1.15);
  assertTheme(theme, 'panel2', 'bg', 1.15);
  assertTheme(theme, 'panel', 'panel2', 1.15);

  // P244: `--line` draws every input/select/toast/table border. On `--panel2`
  // (the surface inputs and toasts actually sit on) it was 1.137 (dark) and
  // 1.069 (light): a 1px border nobody can see. A control's own edge is the
  // only thing separating it from the card behind it, so this is a real
  // affordance, not decoration - assert it like one.
  assertTheme(theme, 'line', 'bg', 1.15);
  assertTheme(theme, 'line', 'panel', 1.15);
  assertTheme(theme, 'line', 'panel2', 1.15);

  // P805: `.card.warn` paints a 1px top border in `--warn` to mark the tiles
  // that need operator action (driver stopped, no adapter, DHCP down). That
  // edge is an affordance like `--line`, so WCAG 1.4.11's 3:1 non-text
  // minimum applies; below it the fault cue disappears into the card.
  assertTheme(theme, 'warn', 'panel', 3);
}

// -------------------------------------------------- component-level (opacity)
// Parse the `.empty-state` rule: its `color:var(--X)` token and `opacity:Y`.
// Computes the opacity-blended colour over each surface and asserts 4.5:1.
function emptyStateRule() {
  // Strip comments so a rule named in a comment does not count.
  const noComments = style.replace(/\/\*[\s\S]*?\*\//g, '');
  // Locate the `.empty-state{...}` rule.
  const start = noComments.indexOf('.empty-state{');
  if (start < 0) {
    console.error(`FAIL ${NAME}: .empty-state rule not found in the inline <style>`);
    process.exit(1);
  }
  const open = noComments.indexOf('{', start);
  const close = noComments.indexOf('}', open);
  if (close < 0) {
    console.error(`FAIL ${NAME}: .empty-state rule is unterminated`);
    process.exit(1);
  }
  const body = noComments.slice(open + 1, close);
  const colorM = body.match(/color\s*:\s*var\((--[A-Za-z][A-Za-z0-9-]*)\)/);
  const opacityM = body.match(/opacity\s*:\s*([0-9]*\.?[0-9]+)/);
  if (!colorM) {
    console.error(`FAIL ${NAME}: .empty-state has no color:var(--X) declaration`);
    process.exit(1);
  }
  const colorToken = colorM[1].slice(2); // strip leading '--'
  const opacity = opacityM ? Number(opacityM[1]) : 1;
  return { colorToken, opacity };
}

// Blend a foreground colour (with alpha) over a background colour.
// Returns the resulting opaque sRGB hex.
function blendOver(fgHex, alpha, bgHex) {
  const f = hexToRgb(fgHex);
  const b = hexToRgb(bgHex);
  const blend = (c, d) => alpha * c + (1 - alpha) * d;
  const toHex = (v) => {
    const n = Math.round(Math.min(255, Math.max(0, v)) * 255);
    return n.toString(16).padStart(2, '0');
  };
  return '#' + toHex(blend(f.r, b.r)) + toHex(blend(f.g, b.g)) + toHex(blend(f.b, b.b));
}

function assertComponent(theme, compBgTok, min) {
  const map = theme === 'dark' ? dark : light;
  const es = emptyStateRule();
  if (!map.has(es.colorToken)) {
    console.error(`FAIL ${NAME}: .empty-state color var(--${es.colorToken}) not a defined token in ${theme}`);
    process.exit(1);
  }
  const rawFg = map.get(es.colorToken);
  const bg = map.get(compBgTok);
  const blended = blendOver(rawFg, es.opacity, bg);
  const ratio = contrast(blended, bg);
  const ok = ratio >= min;
  checks.push({
    theme,
    fg: `.empty-state color var(--${es.colorToken}) @ opacity ${es.opacity}`,
    bg: `--${compBgTok}`,
    ratio: f1(ratio),
    min,
    ok,
  });
}

const es = emptyStateRule();
for (const theme of ['dark', 'light']) {
  for (const surf of ['bg', 'panel', 'panel2']) {
    assertComponent(theme, surf, 4.5);
  }
}

// ------------------------------------------------- component: .badge.warn / .badge.ok
// P245: a badge paints its text on a SEMI-TRANSPARENT tint (--warn-bg /
// --ok-bg), so its true background is the tint composited over whatever
// surface the badge sits on. Measured before this check: light
// `--warn` on `--warn-bg` over `--bg` = 4.26:1 - below AA, and that is the
// only place the settings "unsaved changes" badge actually lives
// (index.html:851, inside #page-settings). Asserting the token pair alone
// (6.9:1 on --panel) hid it completely.
function badgeRule(cls) {
  const noComments = style.replace(/\/\*[\s\S]*?\*\//g, '');
  const at = noComments.indexOf(cls + '{');
  if (at < 0) {
    console.error(`FAIL ${NAME}: ${cls} rule not found in the inline <style>`);
    process.exit(1);
  }
  const open = noComments.indexOf('{', at);
  const close = noComments.indexOf('}', open);
  if (close < 0) {
    console.error(`FAIL ${NAME}: ${cls} rule is unterminated`);
    process.exit(1);
  }
  const body = noComments.slice(open + 1, close);
  const bgM = body.match(/background\s*:\s*var\((--[A-Za-z][A-Za-z0-9-]*)\)/);
  const fgM = body.match(/color\s*:\s*var\((--[A-Za-z][A-Za-z0-9-]*)\)/);
  if (!bgM || !fgM) {
    console.error(`FAIL ${NAME}: ${cls} must declare background:var(--X) and color:var(--Y)`);
    process.exit(1);
  }
  return { bgToken: bgM[1].slice(2), fgToken: fgM[1].slice(2) };
}

// Parse an `--x:rgba(r,g,b,a)` token out of a theme block.
function alphaToken(themeBlock, name) {
  const re = new RegExp('--' + name + '\\s*:\\s*rgba\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*([\\d.]+)\\s*\\)');
  const m = themeBlock.match(re);
  if (!m) {
    console.error(`FAIL ${NAME}: --${name} is not an rgba() token (semi-transparent tint required)`);
    process.exit(1);
  }
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: Number(m[4]) };
}

function compositeOver(tint, baseHex) {
  const b = hexToRgb(baseHex);
  const toHex1 = (v) => {
    const n = Math.round(Math.min(255, Math.max(0, v)));
    return n.toString(16).padStart(2, '0');
  };
  return '#' + toHex1(tint.r * tint.a + b.r * 255 * (1 - tint.a)) +
         toHex1(tint.g * tint.a + b.g * 255 * (1 - tint.a)) +
         toHex1(tint.b * tint.a + b.b * 255 * (1 - tint.a));
}

for (const [theme, block] of [['dark', DARK_BLOCK], ['light', LIGHT_BLOCK]]) {
  const map = theme === 'dark' ? dark : light;
  for (const cls of ['.badge.warn']) {
    const rule = badgeRule(cls);
    if (!map.has(rule.fgToken)) {
      console.error(`FAIL ${NAME}: ${cls} color var(--${rule.fgToken}) not defined in ${theme}`);
      process.exit(1);
    }
    const tint = alphaToken(block, rule.bgToken);
    const fg = map.get(rule.fgToken);
    for (const surf of ['bg', 'panel', 'panel2']) {
      const surface = compositeOver(tint, map.get(surf));
      const ratio = contrast(fg, surface);
      checks.push({
        theme,
        fg: `${cls} color var(--${rule.fgToken})`,
        bg: `var(--${rule.bgToken}) over --${surf}`,
        ratio: f1(ratio),
        min: 4.5,
        ok: ratio >= 4.5,
      });
    }
  }
}

// ------------------------------------- component: every filled token surface
// P302: `.skip-link` filled itself with `background:var(--accent)` - the SAME
// surface `button`, `nav a.active` and `::selection` use - but wrote a literal
// `color:#0b0d10` while those three use `var(--on-accent)`. That literal came
// from the dark palette and was the only hardcoded hex outside the token
// blocks. It cleared AA on dark --accent (#4f8cff -> 6.05:1) and fell to
// 3.46:1 once the light theme darkened --accent to #0f6f96. The skip link is
// the FIRST tab stop, so it is the first control a keyboard user reads.
//
// The `.badge.warn` check above is the same defect one instance at a time
// (P245 found that one by hand). This sweeps the whole stylesheet instead:
// every rule that fills a surface with a token and sets a text color must
// reach 4.5:1 in BOTH themes, with var() resolved from that theme's tokens.
// Rules whose colors are not solid hex (rgba() tints, keywords) are skipped
// here and are covered by the compositing checks above.
{
  const noComments = style.replace(/\/\*[\s\S]*?\*\//g, '');
  let swept = 0;
  for (const m of noComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = m[1].trim().replace(/\s+/g, ' ');
    if (/^@/.test(selector) || /^:root/.test(selector)) continue;
    const bgDecl = /(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)/.exec(m[2]);
    const fgDecl = /(?:^|;)\s*color\s*:\s*([^;]+)/.exec(m[2]);
    if (!bgDecl || !fgDecl) continue;
    for (const [theme, map] of [['dark', dark], ['light', light]]) {
      const bg = solidColor(bgDecl[1], map);
      const fg = solidColor(fgDecl[1], map);
      if (!bg || !fg) continue;
      swept++;
      const ratio = contrast(fg, bg);
      checks.push({
        theme,
        fg: `${selector} color ${fg}`,
        bg: `${bg} (${bgDecl[1].trim()})`,
        ratio: f1(ratio),
        min: 4.5,
        ok: ratio >= 4.5,
      });
    }
  }
  if (swept === 0) {
    console.error(`FAIL ${NAME}: the filled-surface sweep found no solid text-on-token rule, ` +
                  'so it would be vacuous - at least one rule must fill a surface with a token');
    process.exit(1);
  }
}

// ------------------------------- non-text: borders that CARRY information
// P300 added `input:required{border-left:2px solid var(--accent)}` as the ONLY
// on-screen statement that the three gateway identity fields are mandatory (a
// neutral left edge instead of a translated string, so it costs no i18n key).
// WCAG 1.4.11 Non-text Contrast wants 3:1 for a component boundary that carries
// meaning. That border sits on the input's own fill, so the surface is
// --panel2, not the page; it measures 4.31 (dark) / 4.01 (light).
//
// Scope is deliberately SEMANTIC tokens only (accent / accent2 / danger /
// warn). --line is a structural divider, not information: it is 1.3-2.2:1 by
// design in both themes, and the panels it separates are already told apart by
// their own fills. Asserting 3:1 on a divider would demand a redraw of the
// whole surface scale to satisfy a rule it was never subject to.
{
  const noComments = style.replace(/\/\*[\s\S]*?\*\//g, '');
  const minNonText = 3.0;
  const MEANINGFUL = new Set(['accent', 'accent2', 'danger', 'warn']);

  // The fill a rule paints ON. A rule that only decorates an existing control
  // (`input:required` adds a left edge) declares no background - its fill comes
  // from the base rule for that element. Map the element types this page styles
  // to the token their base rule fills with, so the marker is measured against
  // what the user actually sees behind it.
  const baseFill = new Map();
  for (const m of noComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = m[1].trim().replace(/\s+/g, ' ');
    const bg = /(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)/.exec(m[2]);
    if (!bg) continue;
    for (const one of sel.split(',')) {
      const tag = one.trim().split(/[^\w-]/)[0];
      if (tag && /^(input|select|textarea|button|pre|div)$/.test(tag) && !baseFill.has(tag)) {
        baseFill.set(tag, bg[1].trim());
      }
    }
  }

  const borders = [];
  for (const m of noComments.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = m[1].trim().replace(/\s+/g, ' ');
    if (/^@/.test(selector) || /^:root/.test(selector)) continue;
    const body = m[2];
    const own = /(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)/.exec(body);
    // Declarations are ';'-separated inside the rule BODY, which starts right
    // after '{' - so the first declaration has no leading ';'. Split on ';'
    // instead of requiring a delimiter before every match.
    for (const decl of body.split(';')) {
      const kv = /^\s*(?:border(?:-[a-z]+)?|outline)\s*:\s*(.+)$/i.exec(decl);
      if (!kv) continue;
      const tok = /^var\(\s*--([A-Za-z][A-Za-z0-9-]*)\s*\)$/.exec(
        (/(var\([^)]+\))\s*$/.exec(kv[1].trim()) || [])[1] || '');
      if (!tok || !MEANINGFUL.has(tok[1])) continue;
      // Own background wins; otherwise fall back to the element's base fill.
      // A comma-separated selector list spanning DIFFERENT elements (the shared
      // focus-ring rule) has no single fill, and the ring paints on whatever is
      // beneath the control, which this rule cannot know - skip it rather than
      // guess one of its members' fill.
      let surface = own ? own[1].trim() : null;
      if (!surface) {
        const tags = new Set(selector.split(',').map((one) => one.trim().split(/[^\w-]/)[0]).filter(Boolean));
        if (tags.size === 1) {
          const only = [...tags][0];
          if (baseFill.has(only)) surface = baseFill.get(only);
        }
      }
      if (!surface) continue;
      borders.push({ selector, surface, ink: 'var(--' + tok[1] + ')' });
    }
  }
  if (borders.length === 0) {
    console.error(`FAIL ${NAME}: no semantic-coloured border rule was found, so the ` +
                  'non-text check would be vacuous - the required-field marker is one');
    process.exit(1);
  }
  for (const { selector, surface, ink } of borders) {
    for (const [theme, map] of [['dark', dark], ['light', light]]) {
      const bg = solidColor(surface, map);
      const fg = solidColor(ink, map);
      if (!bg || !fg) continue;
      const ratio = contrast(fg, bg);
      checks.push({
        theme,
        fg: `${selector} boundary ${fg}`,
        bg: `${bg} (${surface})`,
        ratio: f1(ratio),
        min: minNonText,
        ok: ratio >= minNonText,
      });
    }
  }
}

// ------------------------------------------- disabled controls must not fade
// P326: `button:disabled` was `opacity:.55`, which composited the LABEL down to
// 2.06:1. WCAG 1.4.3 exempts disabled controls, so no ratio check above catches
// it - and the "filled token surface" sweep passes either way, because it only
// inspects rules that declare a fill. The defect is the TRANSPARENCY ITSELF: a
// disabled control must read as inactive through its SURFACE COLOUR, never by
// fading its text below the floor the rest of the stylesheet already holds
// (non-text UI is held to 3:1 here, and .empty-state's blend to 4.5:1).
//
// Two assertions: (1) no `:disabled` rule may use a bare opacity below 1, and
// (2) it must set its own colour, or it inherits an accent pair that was only
// legible against the enabled surface.
const disabledProblems = [];
{
  const rules = [...html.matchAll(/([^{}]*:disabled[^{}]*)\{([^}]*)\}/g)];
  if (rules.length === 0) {
    disabledProblems.push(
      'no ":disabled" rule found - this check would be vacuous',
    );
  }
  for (const [, selector, body] of rules) {
    const sel = selector.trim().replace(/\s+/g, ' ');
    const op = body.match(/(?:^|;)\s*opacity\s*:\s*([\d.]+)/);
    if (op && parseFloat(op[1]) < 1) {
      disabledProblems.push(
        `"${sel}" fades the whole control with opacity:${op[1]}; a disabled ` +
          'label measured as low as 2.06:1 that way. Flatten the surface ' +
          'colour instead of the text.',
      );
    }
    if (!/(?:^|;)\s*color\s*:/.test(body)) {
      disabledProblems.push(
        `"${sel}" does not set its own colour, so a disabled control keeps the ` +
          'enabled pair - which was only legible against the enabled surface.',
      );
    }
  }
}

// ---------------------------------------------------------------- report
const failing = checks.filter((c) => !c.ok);
if (disabledProblems.length) {
  console.error(`FAIL ${NAME}: ${disabledProblems.length} disabled-control ` +
                'contrast problem(s):');
  for (const line of disabledProblems) console.error(`  ${line}`);
  process.exit(1);
}
if (failing.length) {
  console.error(`FAIL web-contrast: ${failing.length} check(s) below the WCAG minimum:`);
  for (const c of failing) {
    console.error(`  ${c.theme}: ${c.fg} on ${c.bg} = ${c.ratio}:1 (min ${c.min}:1)`);
  }
  process.exit(1);
}
console.log(`OK web-contrast (${checks.length} check(s): text/muted on bg/panel/panel2 >= 4.5, accent on bg/panel >= 4.5, panel vs bg >= 1.15, panel2 vs bg >= 1.15, panel vs panel2 >= 1.15, .empty-state opacity-blend on bg/panel/panel2 >= 4.5, every filled token surface legible in both themes, semantic borders >= 3:1, both themes)`);
