#!/usr/bin/env node
// Gate: wm_size_shared_body
//
// WHY THIS EXISTS
// ---------------
// P387: the minimize state had to be derived from WM_SIZE/wparam, but WndProc
// is private and a headless test cannot deliver a real WM_SIZE. The repo's
// established answer is to extract the case body into a named method and have
// BOTH the case and a test seam call it - that is what makes the seam prove
// something about the product path.
//
// Measured while writing P387: the first version had SendSizeForTest
// RE-IMPLEMENT the state transition (`SetMinimizedForTest(kind ==
// SIZE_MINIMIZED)`) instead of calling the shared body. Deleting the entire
// SIZE_MINIMIZED branch from the WM_SIZE case then left the test GREEN - the
// test proved nothing. Two mutations (v2/v3) survived for exactly that reason.
//
// This gate pins the two things a headless test cannot:
//   1. the WM_SIZE case calls the shared body (not an inline re-derivation);
//   2. the test seam calls that same body (not a copy of its logic).
//
// Usage: node scripts/check-wm-size-shared-body.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL. Never silently skips.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME = 'wm-size-shared-body';

function fail(detail) {
  console.error(`FAIL ${NAME}: ${detail}`);
  process.exit(1);
}

const root = resolve(process.argv[2] ?? '.');
const srcPath = join(root, 'src', 'ui', 'window.cpp');

let src;
try {
  src = readFileSync(srcPath, 'utf8');
} catch {
  fail(`cannot read ${srcPath}`);
}

// The shared body must exist and own the size-kind decision.
const bodyDecl = src.indexOf('void VgwwWindow::HandleSizeMessage(UINT size_kind)');
if (bodyDecl < 0) {
  fail('HandleSizeMessage(UINT) definition is missing - the WM_SIZE body must ' +
       'be a named method so the seam can call it');
}

// Exactly one definition (a duplicate means two bodies that can drift).
const bodyCount = src.split('void VgwwWindow::HandleSizeMessage(').length - 1;
if (bodyCount !== 1) {
  fail(`HandleSizeMessage has ${bodyCount} definitions; expected exactly 1`);
}

// Extract the body block (brace matching from the opening brace).
const openBrace = src.indexOf('{', bodyDecl);
if (openBrace < 0) {
  fail('HandleSizeMessage has no body');
}
let depth = 0;
let closeBrace = -1;
for (let i = openBrace; i < src.length; i += 1) {
  if (src[i] === '{') depth += 1;
  else if (src[i] === '}') {
    depth -= 1;
    if (depth === 0) {
      closeBrace = i;
      break;
    }
  }
}
if (closeBrace < 0) {
  fail('HandleSizeMessage body braces are unbalanced');
}
const body = src.slice(openBrace + 1, closeBrace);

// The body must actually decide from the size kind.
if (!/SIZE_MINIMIZED/.test(body)) {
  fail('HandleSizeMessage does not mention SIZE_MINIMIZED - the size-kind ' +
       'decision must live in the shared body, not at a call site');
}
if (!/SetMinimizedForTest/.test(body)) {
  fail('HandleSizeMessage does not drive the minimize state');
}

// (1) The WM_SIZE case must CALL it. Anchor on the case label and take the
// slice up to the next case label.
const caseIdx = src.indexOf('case WM_SIZE:');
if (caseIdx < 0) {
  fail('the WM_SIZE case is missing from WndProc');
}
const nextCase = src.indexOf('case ', caseIdx + 'case WM_SIZE:'.length);
const caseBlock = src.slice(caseIdx, nextCase < 0 ? src.length : nextCase);
if (!/HandleSizeMessage\s*\(/.test(caseBlock)) {
  fail('the WM_SIZE case does not call HandleSizeMessage - the product path ' +
       'no longer reads wparam, so a hand minimize leaves the clock running');
}

// (2) The test seam must delegate, not re-implement.
const seamIdx = src.indexOf('void VgwwWindow::SendSizeForTest(');
if (seamIdx < 0) {
  fail('SendSizeForTest definition is missing');
}
const seamOpen = src.indexOf('{', seamIdx);
let seamDepth = 0;
let seamClose = -1;
for (let i = seamOpen; i < src.length; i += 1) {
  if (src[i] === '{') seamDepth += 1;
  else if (src[i] === '}') {
    seamDepth -= 1;
    if (seamDepth === 0) {
      seamClose = i;
      break;
    }
  }
}
if (seamClose < 0) {
  fail('SendSizeForTest body braces are unbalanced');
}
const seamBody = src.slice(seamOpen + 1, seamClose);
if (!/HandleSizeMessage\s*\(/.test(seamBody)) {
  fail('SendSizeForTest does not call HandleSizeMessage - a re-implemented ' +
       'seam lets the WM_SIZE case rot while the test stays green (measured)');
}
// Strip // comments before looking for a re-derivation: the seam's comment
// legitimately names the branch it is delegating to.
const seamCode = seamBody
  .split('\n')
  .map((line) => {
    const slash = line.indexOf('//');
    return slash < 0 ? line : line.slice(0, slash);
  })
  .join('\n');
if (/SIZE_MINIMIZED/.test(seamCode)) {
  fail('SendSizeForTest re-derives the size-kind decision; it must delegate ' +
       'to HandleSizeMessage so the tested path IS the product path');
}

// (3) P388: the SAME shape on the restore side. The tray callbacks and the
// second-launch activation message must both go through RestoreFromTray();
// the activation message is a private WndProc case, so a headless test cannot
// reach it - measured, bypassing it left every test green.
const activateIdx = src.indexOf('case kActivateMessage:');
if (activateIdx < 0) {
  fail('the kActivateMessage case is missing from WndProc');
}
const activateEnd = src.indexOf('case WM_DPICHANGED:', activateIdx);
const activateBlock = src.slice(activateIdx,
                                  activateEnd < 0 ? src.length : activateEnd);
if (!/RestoreFromTray\s*\(/.test(activateBlock)) {
  fail('the kActivateMessage case bypasses RestoreFromTray() - a second ' +
       'launch would restore the window without clearing hidden_to_tray_ ' +
       'or re-arming the frame clock');
}

// (4) P388: the tray callbacks must drive both shared bodies rather than raw
// ShowWindow calls.
const trayIdx = src.indexOf('tray::SetCallbacks(tray::Callbacks{');
if (trayIdx < 0) {
  fail('the tray SetCallbacks block is missing');
}
const trayEnd = src.indexOf('});', trayIdx);
const trayBlock = src.slice(trayIdx, trayEnd < 0 ? src.length : trayEnd);
if (!/RestoreFromTray\s*\(/.test(trayBlock)) {
  fail('the tray callbacks do not call RestoreFromTray()');
}
if (!/ApplyTrayHidden\s*\(/.test(trayBlock)) {
  fail('the tray callbacks do not call ApplyTrayHidden() - the "Hide" item ' +
       'would skip hidden_to_tray_ and leave the clock running');
}
if (/ShowWindow\s*\(/.test(trayBlock)) {
  fail('the tray callbacks call ShowWindow directly; they must go through ' +
       'RestoreFromTray()/ApplyTrayHidden() so the occlusion state stays ' +
       'consistent');
}

// (5) P389: the --minimized launch is a headless-impossible path (Create needs
// a real HINSTANCE/HWND). Its branch used a raw ShowWindow(SW_HIDE), which
// left the window invisible while window_occluded() stayed false; UiApp then
// mounted the shell, whose pulsing dot armed the 33 ms clock. Pin the branch
// to the shared body, which itself must delegate to ApplyTrayHidden.
const createBranchIdx = src.indexOf('if (start_minimized) {');
if (createBranchIdx < 0) {
  fail('the Create(start_minimized) branch is missing');
}
const createBranchEnd = src.indexOf('} else if (has_pending_restore()',
                                    createBranchIdx);
const createBranch = src.slice(createBranchIdx,
                              createBranchEnd < 0 ? src.length : createBranchEnd);
if (!/ApplyStartMinimized\s*\(/.test(createBranch)) {
  fail('the Create(start_minimized) branch bypasses ApplyStartMinimized() - ' +
       'a --minimized launch would stay visible to window_occluded() and ' +
       'leave the frame clock armed');
}

const startMinIdx = src.indexOf('void VgwwWindow::ApplyStartMinimized()');
if (startMinIdx < 0) {
  fail('ApplyStartMinimized definition is missing');
}
const startMinOpen = src.indexOf('{', startMinIdx);
let startMinDepth = 0;
let startMinClose = -1;
for (let i = startMinOpen; i < src.length; i += 1) {
  if (src[i] === '{') startMinDepth += 1;
  else if (src[i] === '}') {
    startMinDepth -= 1;
    if (startMinDepth === 0) {
      startMinClose = i;
      break;
    }
  }
}
if (startMinClose < 0) {
  fail('ApplyStartMinimized body braces are unbalanced');
}
const startMinBody = src.slice(startMinOpen + 1, startMinClose);
if (!/ApplyTrayHidden\s*\(/.test(startMinBody)) {
  fail('ApplyStartMinimized does not delegate to ApplyTrayHidden - it must ' +
       'reuse the one hide body so the occlusion flag and the clock stop ' +
       'stay consistent');
}
const startMinCode = startMinBody
  .split('\n')
  .map((line) => {
    const slash = line.indexOf('//');
    return slash < 0 ? line : line.slice(0, slash);
  })
  .join('\n');
if (/ShowWindow\s*\(/.test(startMinCode)) {
  fail('ApplyStartMinimized still calls ShowWindow directly');
}

// (6) P398: the 500 ms caret timer is the SECOND periodic timer the window
// runs. It must be gated on window_occluded() like the 33 ms clock, and the
// headless seam must call the same shared body (a seam that reproduces the
// headless path inline is exactly how the missing guard stayed invisible).
function bodySlice(sig) {
  const at = src.indexOf(sig);
  if (at < 0) return '';
  const open = src.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  return '';
}
const caretBody = bodySlice('bool VgwwWindow::AdvanceCaretPhase()');
if (caretBody === '') {
  fail('AdvanceCaretPhase() definition is missing - the caret phase body must ' +
       'be a named method so the timer handler and the seam share it (P398)');
}
if (!caretBody.includes('window_occluded()')) {
  fail('AdvanceCaretPhase does not consult window_occluded() - a tray-hidden ' +
       'or minimized window keeps flipping the caret phase and posting ' +
       'repaints (P398)');
}
const tickBody = bodySlice('void VgwwWindow::OnCaretBlinkTick() noexcept');
if (tickBody === '') {
  fail('OnCaretBlinkTick() definition is missing');
}
if (!tickBody.includes('AdvanceCaretPhase(')) {
  fail('OnCaretBlinkTick does not call AdvanceCaretPhase() - the timer path ' +
       'and the tested path would drift apart (P398)');
}
const caretSeamBody = bodySlice('void VgwwWindow::OnCaretBlinkTickForTest(');
if (caretSeamBody === '') {
  fail('OnCaretBlinkTickForTest definition is missing');
}
if (!caretSeamBody.includes('AdvanceCaretPhase(')) {
  fail('OnCaretBlinkTickForTest does not call AdvanceCaretPhase() - a ' +
       're-implemented seam lets the occlusion guard rot while the test stays ' +
       'green (P398)');
}
// (7) P404: the 200 ms snapshot tick must not walk the shell tree while the
// window is occluded. P386/P387/P388/P389/P398 suspended the 33 ms animation
// clock and the 500 ms caret blink, but UiApp::OnTick still called Update()
// over the whole tree at 5 Hz for a hidden window. Pin the occlusion guard on
// that Update and keep the tray service label reading the FRESH snapshot (the
// tray menu stays reachable while hidden).
const appPath = join(root, 'src', 'ui', 'app.cpp');
let appSrc;
try {
  appSrc = readFileSync(appPath, 'utf8');
} catch {
  fail('cannot read ' + appPath);
}
const tickIdx = appSrc.indexOf('void UiApp::OnTick() {');
if (tickIdx < 0) {
  fail('UiApp::OnTick definition is missing (P404)');
}
const tickEnd = appSrc.indexOf('\n        }\n', tickIdx);
const appTickBody = appSrc.slice(tickIdx, tickEnd < 0 ? appSrc.length : tickEnd);
if (!appTickBody.includes('window_.window_occluded()')) {
  fail('UiApp::OnTick does not consult window_.window_occluded() - the 200 ms ' +
       'tick keeps walking the shell tree at 5 Hz for a hidden window (P404)');
}
if (!/if \(!occluded && snapshot &&/.test(appTickBody)) {
  fail('the occlusion guard does not gate the snapshot Update() call - the ' +
       'hidden tick still adopts a new snapshot and repaints (P404)');
}
if (!/tray::SetServiceRunning\(live_running\)/.test(appTickBody)) {
  fail('the tray service label no longer follows the freshly loaded snapshot ' +
       'while the window is hidden - the hidden tray menu would show a stale ' +
       'Start/Stop label (P404)');
}
if (!/snapshot != nullptr\s*\? snapshot->dataplane_running/.test(appTickBody)) {
  fail('live_running does not read the freshly loaded snapshot first - a ' +
       'hidden window would keep a stale tray service label (P404)');
}

console.log(`OK ${NAME} (shared WM_SIZE body is called by the case and the ` +
            `seam; tray restore/hide and the --minimized launch go through ` +
            `their shared bodies)`);
