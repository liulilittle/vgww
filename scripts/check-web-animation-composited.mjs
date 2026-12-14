#!/usr/bin/env node
// Gate: web-animation-composited
//
// A CSS animation that runs INDEFINITELY on an always-visible element must
// drive only properties the compositor can animate (transform / opacity /
// filter). Everything else - box-shadow, width, top, background-color - forces
// the browser to repaint (or re-layout) that area on every frame.
//
// Why this gate exists: the dashboard's traffic cue animated box-shadow on the
// two throughput cards, and it is `infinite`, so while the gateway carried
// traffic the page repainted those cards at 60 fps for as long as it stayed
// open. Nothing in the test suite can see that: the markup and the class names
// are all correct, and the animation "works". It is a cost, not a bug, so only
// a rule-level check catches it.
//
// Scope: keyframes referenced by an `animation` declaration with the
// `infinite` keyword. A one-shot animation (page-in, toast-in) costs a few
// frames and is not policed here.
//
// Usage: node scripts/check-web-animation-composited.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL. Never silently skips.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'web-animation-composited';

function fail(detail) {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
}

const root = process.argv[2];
if (!root) {
  fail('missing <repo-root> argument (usage: node scripts/check-web-animation-composited.mjs <repo-root>)');
}
const repo = resolve(root);
const htmlPath = join(repo, 'www', 'index.html');
let html;
try {
  html = readFileSync(htmlPath, 'utf8');
} catch (e) {
  fail(`cannot read www/index.html: ${e.message}`);
}

// Only the inline <style> block carries the page's own CSS.
const styleOpen = html.indexOf('<style');
const styleClose = html.indexOf('</style>');
if (styleOpen < 0 || styleClose < 0 || styleClose < styleOpen) {
  fail('no inline <style> block found - the gate would pass forever');
}
const css = html.slice(html.indexOf('>', styleOpen) + 1, styleClose);
if (css.length < 500) {
  fail(`inline CSS is only ${css.length} bytes - the slice drifted`);
}

// --- 1. Collect @keyframes declarations -------------------------------------
const keyframes = new Map(); // name -> Set<property>
const keyframesRe = /@keyframes\s+([A-Za-z_][\w-]*)\s*\{/g;
let km;
while ((km = keyframesRe.exec(css)) !== null) {
  const name = km[1];
  // Walk braces to the end of this at-rule.
  let depth = 0;
  let i = km.index + km[0].length - 1;
  const start = i;
  for (; i < css.length; ++i) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') {
      depth--;
      if (depth === 0) {
        i++;
        break;
      }
    }
  }
  const body = css.slice(start, i);
  const props = new Set();
  // Property names are the identifiers before ':' inside each step block.
  const propRe = /[{;]\s*([A-Za-z-]+)\s*:/g;
  let pm;
  while ((pm = propRe.exec(body)) !== null) props.add(pm[1].toLowerCase());
  keyframes.set(name, props);
}
if (keyframes.size === 0) {
  fail('parsed 0 @keyframes block(s) - the keyframes pattern drifted');
}

// --- 2. Find INFINITE animations and the keyframes they drive ---------------
const COMPOSITED = new Set(['transform', 'opacity', 'filter']);

const anims = [];
const animRe = /([^{}]+)\{([^{}]*animation\s*:([^;}]+)[^{}]*)\}/g;
let am;
while ((am = animRe.exec(css)) !== null) {
  const selector = am[1].trim();
  const value = am[3];
  if (!/\binfinite\b/.test(value)) continue; // one-shot: not policed
  // animation shorthand: <duration> <easing> <delay> <count> <name> ...
  // The name is the token that matches a known @keyframes.
  let driven = null;
  for (const name of keyframes.keys()) {
    const re = new RegExp('(^|[\\s,])' + name.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&') + '($|[\\s,])');
    if (re.test(value)) {
      driven = name;
      break;
    }
  }
  if (driven === null) {
    fail(`infinite animation on "${selector}" names no known @keyframes (value: ${value.trim()}) - the name pattern drifted`);
  }
  anims.push({ selector, keyframes: driven, value: value.trim() });
}

if (anims.length === 0) {
  // The page HAS an infinite pulse by design; zero means the pattern drifted.
  fail('found 0 infinite animation(s) - the page always has at least one, so the detection drifted');
}

// --- 3. Every property the infinite keyframes touch must be composited ------
const offenders = [];
for (const a of anims) {
  const props = keyframes.get(a.keyframes);
  for (const p of props) {
    if (!COMPOSITED.has(p)) {
      offenders.push(`${a.selector} -> @keyframes ${a.keyframes} animates "${p}"`);
    }
  }
}

if (offenders.length) {
  console.error(`FAIL ${NAME}: ${offenders.length} non-composited property change(s) in an INFINITE animation (the browser repaints that area every frame for as long as the element is visible):`);
  for (const o of offenders) console.error(`  - ${o}`);
  console.error('  Fix: drive only transform / opacity / filter (e.g. put the cue on a pseudo-element and animate its opacity).');
  process.exit(1);
}

const names = [...new Set(anims.map((a) => a.keyframes))].sort();
console.log(`OK ${NAME} (${anims.length} infinite animation(s) on ${names.join(', ')}; every animated property is composited: ${[...COMPOSITED].join(' / ')})`);
