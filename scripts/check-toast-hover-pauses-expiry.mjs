#!/usr/bin/env node
// Gate: toast-hover-pauses-expiry
//
// A toast auto-dismisses after TOAST_MS. Without a hover pause, a notification
// the operator is reading (or selecting text in) vanishes under the cursor.
// Each toast node must bind mouseenter (clear the timer) and mouseleave
// (re-arm it), and the expiry callback must not delete a hovered entry.
//
// Usage: node scripts/check-toast-hover-pauses-expiry.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';

const NAME = 'toast-hover-pauses-expiry';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument ` +
                '(usage: node scripts/check-toast-hover-pauses-expiry.mjs <repo-root>)');
  process.exit(1);
}
let html;
try {
  html = readFileSync(join(resolve(root), 'www/index.html'), 'utf8');
} catch (e) {
  console.error(`FAIL ${NAME}: cannot read www/index.html: ${e.message}`);
  process.exit(1);
}
const fail = (detail) => {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
};
if (!html.includes('addEventListener("mouseenter"') ||
    !html.includes('addEventListener("mouseleave"') ||
    !html.includes('if (item.hovered) return;')) {
  fail('toast nodes do not pause expiry on hover');
}

function sliceFn(name) {
  const sig = '\nfunction ' + name + '(';
  const start = html.indexOf(sig);
  if (start < 0) fail(name + ' definition moved - update this gate');
  const from = start + 1;
  const m = /\n(?:async\s+)?function\s/.exec(html.slice(from + 1));
  return html.slice(from, m ? from + 1 + m.index : html.length);
}
const code = [
  'const TOAST_MAX = 3; const TOAST_MS = 2600; let toastSeq = 0; const toasts = [];',
  sliceFn('renderToasts'), sliceFn('toast'), sliceFn('scheduleToastExpiry'),
  'this.toast = toast; this.toasts = toasts;',
].join('\n');

function run() {
  let cancelled = 0;
  const timers = [];
  const handlers = {};
  const box = {
    children: [], classList: { toggle() {} },
    getAttribute() { return null; }, setAttribute() {},
    appendChild(el) { box.children.push(el); },
    removeChild(el) { const i = box.children.indexOf(el); if (i >= 0) box.children.splice(i, 1); },
  };
  const ctx = vm.createContext({
    document: {
      createElement: () => ({
        className: '', textContent: '',
        addEventListener: (ev, fn) => { handlers[ev] = fn; },
      }),
    },
    $: () => box, t: (k) => k,
    setTimeout: (f) => { timers.push(f); return timers.length - 1; },
    clearTimeout: () => { cancelled++; },
  });
  try { vm.runInContext(code, ctx); } catch (e) { fail('vm load failed: ' + e.message); }
  ctx.toast('hello', 'info');
  const r = {};
  r.initial = ctx.toasts.length;
  if (typeof handlers.mouseenter !== 'function' || typeof handlers.mouseleave !== 'function') {
    fail('toast node did not register mouseenter/mouseleave handlers');
  }
  handlers.mouseenter();
  r.cancelledOnEnter = cancelled;
  timers[timers.length - 1]();
  r.remainingWhileHovered = ctx.toasts.length;
  handlers.mouseleave();
  r.rearmed = timers.length >= 2;
  timers[timers.length - 1]();
  r.remainingAfterLeave = ctx.toasts.length;
  return r;
}

const r = run();
if (r.initial !== 1) fail('a single toast did not enqueue, got ' + r.initial);
if (r.cancelledOnEnter < 1) fail('mouseenter did not clear the expiry timer');
if (r.remainingWhileHovered !== 1) {
  fail('the toast expired while hovered, remaining=' + r.remainingWhileHovered);
}
if (!r.rearmed) fail('mouseleave did not re-arm the expiry timer');
if (r.remainingAfterLeave !== 0) {
  fail('the toast did not expire after leaving, remaining=' + r.remainingAfterLeave);
}
console.log('OK toast-hover-pauses-expiry (hover pauses, leave re-arms)');
