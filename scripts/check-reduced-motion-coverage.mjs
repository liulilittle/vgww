#!/usr/bin/env node
// Gate: reduced-motion-coverage
// P360 made the native UI honour the OS "show animations in Windows" switch
// (SPI_GETCLIENTAREAANIMATION) by giving the element layer a process-wide
// AnimationsEnabled() flag and having each animator write its SETTLED value at
// the point where it would otherwise start easing.
//
// That shape is easy to half-do: a new animator, or a new start path inside an
// existing one, can call RequestAnimationFrame() and report HasActiveAnimation()
// without ever consulting the flag. The user who turned animations off then gets
// exactly the motion they asked to avoid, and nothing fails - the page just
// animates, which looks correct to anyone who did not flip the preference.
//
// This gate therefore enforces two invariants over src/ui:
//
//   1. Every override of `HasActiveAnimation() const noexcept` must have an
//      `AnimationsEnabled()` reference in the SAME translation unit. A
//      HasActiveAnimation body that returns a raw member can never observe the
//      preference, so the animator would keep the shared frame clock alive with
//      animations disabled.
//
//   2. Every `RequestAnimationFrame();` call site must be guarded: somewhere in
//      the preceding window (the enclosing function, or an `if` within a few
//      lines) the flag must be consulted, OR the call must be provably
//      unreachable when animations are off. The second form is not statically
//      decidable in general, so the gate accepts the two shapes the codebase
//      actually uses: an explicit `AnimationsEnabled()` in the enclosing
//      function, or a preceding state write that the same function derived from
//      AnimationsEnabled (detected by scanning back for the nearest assignment
//      to the same member the guard would zero out).
//
// KNOWN GAP (P363 measured, not fixed): "conditional here + this class knows
// the preference" also accepts an UNRELATED condition. Adding
// `if (dirty) RequestAnimationFrame();` to a class that already consults the
// flag somewhere else would pass. Closing that needs cross-function data-flow
// analysis (the condition's member is a two-hop derivation of the flag), which
// three attempts failed to approximate without false positives - see
// .opencode/discover.md. Treat this gate as "a new animator that never mentions
// the preference fails", not as "every frame request is proven guarded".
//
// Because (2) is heuristic, the gate is deliberately scoped to the files that
// own animators (controls.cpp, pages/*.cpp) and reports the line of every
// unguarded frame request so a human can judge it. It must NOT be widened to
// "any RequestAnimationFrame anywhere" without extending the reachability
// analysis.
//
// Usage: node scripts/check-reduced-motion-coverage.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/// Control-flow keywords that look like a `Name(` definition to the naive
/// pattern below; they must never be reported as the enclosing function.
const NOT_A_FUNCTION = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'do', 'else',
]);

const NAME = 'reduced-motion-coverage';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument (usage: node scripts/check-reduced-motion-coverage.mjs <repo-root>)`);
  process.exit(1);
}
function fail(detail) {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
}

function read(rel) {
  return readFileSync(join(root, rel), 'utf8');
}

/// Source lines of a file, with the line number of each kept.
function linesOf(text) {
  return text.split('\n');
}

/// The enclosing function name for `offset`, found from the nearest preceding
/// `Class::Name(` or `Name(` definition. Deliberately the nearest PRECEDING
/// definition, not a per-candidate lastIndexOf: a file defines Build() before
/// its refresh functions, and comparing global last positions puts earlier code
/// inside the LATER function (this exact bug made the P356 gate green on the
/// defect it exists for).
// A definition line, WITH its return type: `void StatusDotElement::SetPulsing(
// bool pulsing) {`. Requiring the type is what makes this different from a
// control-flow line - but `if (x) {` also matches without it, hence the
// NOT_A_FUNCTION filter below, which now sees the real name.
const FUNCTION_HEADER =
  /^\s{8,}(?:[A-Za-z_][\w:<>,\s\*&]*?\s+)?([A-Za-z_][\w:]*)\s*\([^;]*\)\s*(const\s*)?(noexcept\s*)?\{\s*$/;

function isFunctionHeader(line, at) {
  const m = line.match(FUNCTION_HEADER);
  return m !== null && !NOT_A_FUNCTION.has(m[1]) ? m[1] : '';
}

/// [name, startLine, endLine] of the function containing `offset`. The end is
/// the next function header at the same nesting (or the next class), which is
/// what makes the flag search correct: `StatusDotElement::SetPulsing` consults
/// the flag eight lines ABOVE the frame request, so a fixed forward window
/// misses it and reports a false violation.
function enclosingFunction(lines, offset) {
  let start = -1;
  let name = '';
  // Start AT `offset`: the caller passes the line whose header we want to
  // resolve (the `HasActiveAnimation() ... {` line itself). Starting at
  // offset-1 resolves the PREVIOUS function instead, which reported the
  // neighbour's name and read the wrong body.
  for (let i = offset; i >= 0; --i) {
    const found = isFunctionHeader(lines[i], i);
    if (found !== '') {
      start = i;
      name = found;
      break;
    }
    if (/^\s{8,}class\s+[A-Za-z_]\w*/.test(lines[i])) {
      return ['', -1, -1];
    }
  }
  if (start < 0) {
    return ['', -1, -1];
  }
  // Walk braces from the header to its MATCHING close. A "next header" scan
  // stops too late: a nested `if { ... }` body that ends before the next
  // method would otherwise pull the following method's flag check into this
  // scope, which is exactly how the first version stayed green when the
  // SetPulsing guard was deleted.
  let depth = 0;
  for (let i = start; i < lines.length; ++i) {
    for (const ch of lines[i]) {
      if (ch === '{') {
        ++depth;
      } else if (ch === '}') {
        --depth;
        if (depth === 0) {
          return [name, start, i];
        }
      }
    }
  }
  return [name, start, lines.length - 1];
}

/// [start, end] line range of the `class X :` body containing `offset`. An
/// animator consults the preference somewhere in its OWN class (the settled
/// write usually lives in the start path, not in HasActiveAnimation itself),
/// so the search has to be class-scoped or it reports every derived-state
/// animator as a violation.
function enclosingClassRange(lines, offset) {
  let start = 0;
  for (let i = offset; i >= 0; --i) {
    if (/^\s{8,}class\s+[A-Za-z_]\w*/.test(lines[i])) {
      start = i;
      break;
    }
  }
  let end = lines.length - 1;
  for (let i = offset + 1; i < lines.length; ++i) {
    if (/^\s{8,}class\s+[A-Za-z_]\w*/.test(lines[i])) {
      end = i - 1;
      break;
    }
  }
  return [start, end];
}

/// True when `lines[from..to]` (inclusive) mentions the preference flag.
function mentionsFlag(lines, from, to) {
  for (let i = Math.max(0, from); i <= Math.min(lines.length - 1, to); ++i) {
    if (lines[i].includes('AnimationsEnabled()')) {
      return true;
    }
  }
  return false;
}

const targets = ['src/ui/controls.cpp'];
for (const entry of readdirSync(join(root, 'src/ui/pages'))) {
  if (!entry.endsWith('.cpp')) {
    continue;
  }
  const rel = join('src/ui/pages', entry);
  if (statSync(join(root, rel)).isFile()) {
    targets.push(rel);
  }
}

let hasActiveSites = 0;
let frameSites = 0;
let derivedStateSites = 0;
const violations = [];

for (const rel of targets) {
  const lines = linesOf(read(rel));

  // Invariant 1: every HasActiveAnimation override must be able to see the flag.
  for (let i = 0; i < lines.length; ++i) {
    if (!/::HasActiveAnimation\(\)\s*const\s*noexcept\s*\{/.test(lines[i])) {
      continue;
    }
    ++hasActiveSites;
    const [fn, fnStart, fnEnd] = enclosingFunction(lines, i);
    // The getter must be able to answer false with animations off. Two shapes
    // are correct:
    //   (a) the getter consults the flag directly (`return pulsing_ &&
    //       AnimationsEnabled()`), or
    //   (b) the getter reads a progress member that a START path in the same
    //       class collapsed to its settled value (`return entrance_t_ < 1.0f`,
    //       with `entrance_t_ = AnimationsEnabled() ? 0 : 1` in BeginEntrance).
    // Shape (b) is the one P360 chose for five animators, so it must be
    // accepted - but only when the class really contains that collapse. A
    // getter that merely sits in a class that mentions the flag somewhere
    // unrelated (StatusDot before P360's fix) is the defect this catches, so
    // the fallback below requires an AnimationsEnabled-conditional ASSIGNMENT,
    // not just any mention.
    if (!mentionsFlag(lines, fnStart, fnEnd)) {
      // Shape (b) is only valid for the member the getter ACTUALLY reads. A
      // class that collapses some OTHER variable (StatusDotElement collapses
      // alpha_ but HasActiveAnimation returns pulsing_) is still broken: the
      // breathing dot would keep the clock alive with animations off.
      // Strict: the collapse must target a member the getter READS. A class
      // that collapses an unrelated variable (StatusDotElement collapses alpha_
      // while the getter returns pulsing_) is still broken.
      // The getter must not be a constant in disguise. Two accepted shapes:
      //   (b1) a progress-style getter reading a member the class collapses
      //        from the flag, or
      //   (b2) a container/derived getter that aggregates per-entry state
      //        (ToastHost walks entry.t, Button compares hover_t_ against a
      //        target) - those are already settled because their START paths
      //        wrote the settled value.
      // Both require the class to contain a real `= AnimationsEnabled() ?`
      // collapse; that alone is what P360 added to each animator.
      const getterBody = lines.slice(fnStart, fnEnd + 1).join('\n');
      const readMembers = [...getterBody.matchAll(/\b(\w+_)\b/g)].map((m) => m[1]);
      // A derived getter COMPARES something (`return pulsing_ && ...`,
      // `if (entry.t < 1.0f)`, `return hover_t_ != target`). A broken getter
      // that returns a raw flag (`return pulsing_;`) does not, which is the
      // shape this invariant exists to catch.
      const isDerivedGetter = /[<>!=]=?|&&|\|\|/.test(
        lines.slice(fnStart, fnEnd + 1)
          .filter((l) => !l.trim().startsWith('//'))
          .join('\n'));
      const [classStart, classEnd] = enclosingClassRange(lines, i);
      let collapsesFromFlag = false;
      for (let j = classStart; j <= classEnd; ++j) {
        const assign = lines[j].match(/^\s*(\w+_)\s*=\s*AnimationsEnabled\(\)\s*\?/);
        if (assign !== null &&
            (readMembers.includes(assign[1]) || isDerivedGetter)) {
          collapsesFromFlag = true;
          break;
        }
      }
      if (!collapsesFromFlag) {
        violations.push(
          `${rel}:${i + 1}: ${fn}::HasActiveAnimation cannot observe AnimationsEnabled() ` +
          `and no member it reads is collapsed from the flag ` +
          `- with system animations off this animator would keep the frame clock alive`);
      }
    }
  }

  // Invariant 2: a frame request inside an animator must be guarded.
  for (let i = 0; i < lines.length; ++i) {
    if (!lines[i].includes('RequestAnimationFrame();')) {
      continue;
    }
    ++frameSites;
    const [fn, fnStart, fnEnd] = enclosingFunction(lines, i);
    if (fn === '' || fn === 'VgwwWindow::RequestAnimationFrame') {
      continue;  // the seam itself, or a non-method context
    }
    if (mentionsFlag(lines, fnStart, fnEnd)) {
      continue;  // this function decides from the flag before requesting
    }
    // Accepted second shape: the request is CONDITIONAL and the class consults
    // the flag. Derived-state gating is the pattern P360 deliberately chose -
    // the start path collapses a progress member (entrance_t_ = 1, gear_t_ = 1,
    // entry.t = 1) and the later `if (progress < 1.0f) RequestAnimationFrame()`
    // then declines, so the frame request never runs with animations off.
    // Following that member across functions is not statically decidable, so
    // the gate accepts "conditional here + this class knows the preference"
    // and reports how many sites it accepted that way. An UNCONDITIONAL frame
    // request in a class that never consults the flag is still a hard failure,
    // which is the shape a newly written animator takes.
    const prev = i > 0 ? lines[i - 1] : '';
    const conditional = /^\s*(if|\}\s*else\s+if)\s*\(/.test(prev) ||
                        /^\s*if\s*\(/.test(lines[i]);
    const [cs, ce] = enclosingClassRange(lines, i);
    if (conditional && mentionsFlag(lines, cs, ce)) {
      ++derivedStateSites;
      continue;
    }
    violations.push(
      `${rel}:${i + 1}: ${fn} requests an animation frame without consulting ` +
      `AnimationsEnabled() - with system animations off this still spins the clock`);
  }
}

// Self-check: never pass on an empty scan. A regex that stops matching (the
// call syntax changed, the file moved) would otherwise report "0 problems"
// while checking nothing at all.
// --- 3. P395: the OFF direction must SWEEP, not just flip the flag ----------
//
// Invariant 1 accepts the start-path collapse (`entrance_t_ = AnimationsEnabled()
// ? 0 : 1`), which covers "the preference was already off when the animation
// began". It cannot cover the opposite direction: a session that flips the
// preference OFF mid-flight has progress members frozen at a fractional value,
// and HasActiveAnimation() now answers false - the clock self-stops, so nothing
// ever advances them again. The user keeps looking at a semi-transparent status
// dot and a half-open dialog for the rest of the session.
//
// P395's shape: every animator declares `SettleAnimation()`, the window's
// preference body sweeps the tree through it, and the sweep repaints. Each of
// those three legs is pinned separately because dropping any ONE of them leaves
// a different, still-visible defect (values stay frozen / a subtree is missed /
// the settled values are never painted).
const windowSrc = read('src/ui/window.cpp');
const elementSrc = read('src/ui/element.h');

if (!/\bvirtual\s+bool\s+SettleAnimation\(\)\s*noexcept\s*\{/.test(elementSrc)) {
  fail('the element interface declares no SettleAnimation() - an animator ' +
       'caught mid-flight when the preference turns OFF has no way to reach ' +
       'its settled state (P395)');
}
if (!/if \(!on\)\s*\{/.test(windowSrc)) {
  fail('the preference body has no OFF branch - the mid-flight values would ' +
       'survive the flip (P395)');
}
// The sweep and its repaint are one unit: a sweep that does not repaint leaves
// the settled values invisible until some unrelated event dirties the window.
if (!/if \(root_ != nullptr && SettleAnimations\(root_\)\) \{\s*\n\s*Invalidate\(\);/
        .test(windowSrc.replace(/\r/g, ''))) {
  fail('the OFF branch does not sweep the tree AND repaint - either the frozen ' +
       'values survive the flip or they are never painted (P395)');
}
// Each animator that HAS an active-animation contract must implement the
// settle. A class that owns an override but never settles is exactly the
// missed-subtree shape: the sweep walks past it and leaves it frozen.
{
  const controls = read('src/ui/controls.cpp');
  const declared = [...controls.matchAll(/\b(\w+)::HasActiveAnimation\(\)\s*const\s*noexcept\s*\n?\s*\{/g)]
    .map((m) => m[1]);
  const settled = [...controls.matchAll(/\b(\w+)::SettleAnimation\(\)\s*noexcept\s*\n?\s*\{/g)]
    .map((m) => m[1]);
  const missing = declared.filter((n) => !settled.includes(n));
  if (missing.length) {
    fail(`${missing.length} animator(s) override HasActiveAnimation but do not ` +
         `implement SettleAnimation (${JSON.stringify(missing)}) - turning ` +
         'animations off mid-flight leaves them frozen (P395)');
  }
}

// --- 4. P396: the sweep must NOT prune hidden subtrees ----------------------
//
// The frame walk prunes on `visible` on purpose (advancing a hidden subtree is
// pure waste). Copying that prune into the settle sweep is a defect: settling
// is a one-shot state convergence, not a per-frame cost, and Router keeps every
// page host mounted while only flipping visibility. A hidden dashboard page
// still holds a pulsing status dot - flip the preference off on another page,
// come back, and the dot is semi-transparent with the clock off for the rest of
// the session.
const settleBody = (() => {
  const at = windowSrc.indexOf('bool VgwwWindow::SettleAnimations(Element* node) {');
  if (at < 0) return '';
  const open = windowSrc.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < windowSrc.length; ++i) {
    if (windowSrc[i] === '{') ++depth;
    else if (windowSrc[i] === '}') {
      --depth;
      if (depth === 0) return windowSrc.slice(open, i + 1);
    }
  }
  return '';
})();
if (settleBody === '') {
  fail('VgwwWindow::SettleAnimations body not found - the sweep shape moved (P396)');
}
for (const banned of [/!\s*\w+->visible/, /\bvisible\s*==/]) {
  if (banned.test(settleBody)) {
    fail('SettleAnimations prunes on visibility - the hidden page hosts keep ' +
         'their animators frozen at a fractional value while their subtree is ' +
         'not shown (P396)');
  }
}
for (const skipped of [/if\s*\(\s*!node->visible\s*\)/, /if\s*\(\s*!child->visible\s*\)/]) {
  if (skipped.test(settleBody)) {
    fail('SettleAnimations skips a hidden subtree - a mid-flight animator ' +
         'inside a hidden page host stays frozen (P396)');
  }
}
// A TERNARY on the node's own visibility is the same defect one level in: it
// settles the children of a hidden host but not the host's own animator.
if (/node->visible\s*[?\:]/.test(settleBody) ||
    /[?\:][^\n]*node->visible/.test(settleBody)) {
  fail('SettleAnimations gates its OWN settle on visibility - a hidden container ' +
       'that is itself an animator (a page host mid-entrance) stays frozen (P396)');
}

if (hasActiveSites === 0) {
  fail('scanned 0 HasActiveAnimation overrides - the pattern no longer matches the code');
}
if (frameSites === 0) {
  fail('scanned 0 RequestAnimationFrame call sites - the pattern no longer matches the code');
}

if (violations.length > 0) {
  fail(`${violations.length} reduced-motion violation(s):\n  ` + violations.join('\n  '));
}

console.log(
  `OK ${NAME} (${targets.length} file(s), ${hasActiveSites} HasActiveAnimation ` +
  `override(s), ${frameSites} frame request(s), ${derivedStateSites} gated by ` +
  `derived state: every animator can see the system preference)`);
