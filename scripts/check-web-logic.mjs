#!/usr/bin/env node
// Gate: web_logic
//
// The other five web gates are STATIC: they parse the inline script and assert
// shapes (keys exist, interpolations are escaped, syntax parses). None of them
// can tell whether a UI flow actually behaves, so a state-machine bug - the
// kind that silently deletes a user's rule - sails through all of them.
//
// This gate runs the REAL inline script of www/index.html inside a minimal DOM
// stub and drives it through the rate-limit editor, which owns the only piece
// of cross-render mutable state in the console (`editingMac`). It asserts the
// observable contract - the JSON body the console POSTs - so a regression is a
// red test here rather than a user losing a rule in production.
//
// The stub is deliberately small: only the DOM surface the script touches at
// load time and in the rate-limit page. Anything the script does not exercise
// is not modelled (and must not be, or the gate would test the stub).
//
// Usage: node scripts/check-web-logic.mjs <repo-root>
// Exit:  0 = OK, 1 = FAIL (or unreadable input).
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const NAME = 'web_logic';

// Unhandled promise rejections are a real defect class here: the page is a pile
// of fire-and-forget async helpers, and a rejection nobody catches is invisible
// to the operator (no toast) while still showing up as an error in the console.
// Node turns any unhandled rejection into this event, including ones whose
// promise belongs to the vm context.
const rejections = [];
process.on('unhandledRejection', (r) => {
  rejections.push(String((r && r.message) || r));
});

const REL = 'www/index.html';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument (usage: node scripts/check-web-logic.mjs <repo-root>)`);
  process.exit(1);
}

function replaceExactlyOnce(source, before, after, label) {
  const first = source.indexOf(before);
  if (first < 0 || source.indexOf(before, first + before.length) >= 0) {
    throw new Error(`${label}: expected one source anchor, found ${first < 0 ? 0 : 'multiple'}`);
  }
  return source.slice(0, first) + after + source.slice(first + before.length);
}

function p278Mutations() {
  return [
    {
      id: 'tip_empty',
      expectedFailures: [
        'the drops tile names its six sources, not one of them',
        'P278 drops total and tooltip use the bridge API source and exact source labels',
        'P278 counts a quoted unsafe uint64 from bridge.neighbor_rejections without string concatenation',
      ],
      mutate: (source) => replaceExactlyOnce(source,
        'tip: dashboardTooltip("dash.drops.tip", dropTotal, dropParts) },',
        'tip: "" },', 'empty drops tooltip'),
    },
    {
      id: 'neighbor_wrong_path',
      expectedFailures: [
        'the Web console counts every loss source the native UI sums',
        'the Web console has a separate limits-and-faults tile matching the native set',
        'the drops tile names its six sources, not one of them',
        'P278 drops total and tooltip use the bridge API source and exact source labels',
        'P278 counts a quoted unsafe uint64 from bridge.neighbor_rejections without string concatenation',
        'P279: saturated counters still render the dashboard tiles',
      ],
      mutate: (source) => replaceExactlyOnce(source,
        '{ path: "bridge.neighbor_rejections", slot: 5 }',
        '{ path: "neighbor_rejections", slot: 5 }', 'neighbor counter path'),
    },
    {
      id: 'source_slots_swapped',
      expectedFailures: [
        'P278 drops total and tooltip use the bridge API source and exact source labels',
        'P278 counts a quoted unsafe uint64 from bridge.neighbor_rejections without string concatenation',
      ],
      mutate: (source) => replaceExactlyOnce(
        replaceExactlyOnce(source,
          '{ path: "bridge.neighbor_rejections", slot: 5 }',
          '{ path: "bridge.neighbor_rejections", slot: 6 }', 'neighbor slot'),
        '{ path: "udp_flow_evictions", slot: 6 }',
        '{ path: "udp_flow_evictions", slot: 5 }', 'UDP slot'),
    },
    {
      id: 'total_constant',
      expectedFailures: [
        'the drops tile counts only the loss family; accept refusals move to faults',
        'the Web console counts every loss source the native UI sums',
        'the Web console has a separate limits-and-faults tile matching the native set',
        'P278 drops total and tooltip use the bridge API source and exact source labels',
        'P278 counts a quoted unsafe uint64 from bridge.neighbor_rejections without string concatenation',
        'every dashboard counter uses the same number formatting',
        'a missing counter shows a number, never the word undefined',
        'P279: saturated counters still render the dashboard tiles',
      ],
      mutate: (source) => replaceExactlyOnce(source,
        'const dropTotal = dashboardTotal(dropParts);',
        'const dropTotal = "1";', 'drops total'),
    },
    {
      id: 'numeric_string_concatenation',
      expectedFailures: [
        'the drops tile counts only the loss family; accept refusals move to faults',
        'the Web console counts every loss source the native UI sums',
        'the Web console faults tile matches the native faults total',
        'the Web console has a separate limits-and-faults tile matching the native set',
        'P278 drops total and tooltip use the bridge API source and exact source labels',
        'P278 faults total and tooltip use the same twelve named sources',
        'P278 counts a quoted unsafe uint64 from bridge.neighbor_rejections without string concatenation',
        'P278 preserves quoted unsafe uint64 fault sources in both total and tooltip',
        'every dashboard counter uses the same number formatting',
        'P279: saturated counters still render the dashboard tiles',
      ],
      mutate: (source) => replaceExactlyOnce(source,
        'return parts.reduce((total, part) => addDashboardCounters(total, part.value), "0");',
        'return parts.reduce((total, part) => total + part.value, "0");', 'decimal sum'),
    },
    {
      id: 'unsafe_parse_rounding',
      expectedFailures: [
        'P278 preserves a quoted unsafe uint64 counter through the real status API parser',
        'P278 counts a quoted unsafe uint64 from bridge.neighbor_rejections without string concatenation',
        'P278 preserves quoted unsafe uint64 fault sources in both total and tooltip',
      ],
      mutate: (source) => replaceExactlyOnce(source,
        'JSON.parse(quoteUnsafeIntegers(bodyText))',
        'JSON.parse(bodyText)', 'unsafe integer parser'),
    },
    {
      id: 'malformed_counter_stale',
      expectedFailures: [
        'P278 malformed counter refresh replaces stale dashboard cards',
      ],
      mutate: (source) => replaceExactlyOnce(
        replaceExactlyOnce(source,
          'if (!/^\\d+$/.test(text)) throw new Error("err.network");',
          'if (!/^\\d+$/.test(text)) throw new Error("err.counter");', 'counter validation'),
        'if (!statusReady) {',
        'if (!statusReady && e.message !== "err.counter") {', 'counter error render'),
    },
    {
      id: 'http_error_stale',
      expectedFailures: [
        'P278 HTTP error refresh replaces stale dashboard cards',
      ],
      mutate: (source) => replaceExactlyOnce(source,
        'if (!statusReady) {',
        'if (!statusReady && e.message !== "err.offline") {', 'HTTP error render'),
    },
    {
      id: 'refresh_stale_cards',
      expectedFailures: [
        'P278 HTTP error refresh replaces stale dashboard cards',
        'P278 malformed JSON refresh replaces stale dashboard cards',
        'P278 malformed counter refresh replaces stale dashboard cards',
      ],
      mutate: (source) => replaceExactlyOnce(source,
        'if (!statusReady) {',
        'if (!statusReady && false) {', 'refresh stale-card repaint'),
    },
  ];
}

async function runWebLogicOnceInWorker(repoRoot, runnerPath) {
  const source = readFileSync(runnerPath, 'utf8');
  const marker = 'const NAME =';
  const bodyStart = source.indexOf(marker);
  if (bodyStart < 0) throw new Error('worker: web_logic source marker moved');
  const sourceBody = `(async () => {
${source.slice(bodyStart).replace('const root = process.argv[2];', `const root = ${JSON.stringify(repoRoot)};`)}
})()`.replaceAll(
    'new URL(import.meta.url)',
    `new URL(${JSON.stringify(pathToFileURL(runnerPath).href)})`,
  ).replaceAll(
    "if (process.argv.includes('--p278-mutations')) {",
    "if (false && process.argv.includes('--p278-mutations')) {",
  ).replaceAll(
    "if (process.argv.includes('--p278-worker')) {",
    "if (false && process.argv.includes('--p278-worker')) {",
  );
  const output = [];
  const unhandledRejectionListeners = [];
  const workerProcess = {
    argv: { 2: repoRoot, includes: () => false },
    execPath: process.execPath,
    exitCode: 0,
    on(type, listener) {
      if (type === 'unhandledRejection') {
        process.on(type, listener);
        unhandledRejectionListeners.push(listener);
      }
      return this;
    },
    removeListener(type, listener) {
      if (type === 'unhandledRejection') process.removeListener(type, listener);
      return this;
    },
    exit(code) {
      const error = new Error(`web_logic exited ${code}`);
      error.__webLogicExitCode = code;
      throw error;
    },
  };
  const workerConsole = {
    log(...args) { output.push(args.join(' ')); },
    error(...args) { output.push(args.join(' ')); },
    warn(...args) { output.push(args.join(' ')); },
  };
  const context = vm.createContext({
    console: workerConsole,
    process: workerProcess,
    root: repoRoot,
    vm,
    readFileSync,
    mkdtempSync,
    mkdirSync,
    rmSync,
    writeFileSync,
    tmpdir,
    join,
    resolve,
    pathToFileURL,
    URL,
    setImmediate,
    clearImmediate,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Buffer,
  });
  try {
    await vm.runInContext(sourceBody, context, { filename: runnerPath });
    return { code: 0, output: output.join('\n') };
  } catch (e) {
    const didExit = e && e.__webLogicExitCode !== undefined;
    const code = didExit ? e.__webLogicExitCode : 1;
    if (!didExit) output.push(`FAIL worker: ${e && e.stack ? e.stack : e}`);
    return { code, output: output.join('\n') };
  } finally {
    for (const listener of unhandledRejectionListeners) {
      workerProcess.removeListener('unhandledRejection', listener);
    }
  }
}

async function runP278MutationWorker(repoRoot, repositoryRoot) {
  function canonicalRoot(candidate) {
    let canonical = realpathSync.native(resolve(candidate));
    if (canonical.startsWith('\\\\?\\UNC\\')) canonical = `\\\\${canonical.slice(8)}`;
    else if (canonical.startsWith('\\\\?\\')) canonical = canonical.slice(4);
    return canonical;
  }
  function isContained(parent, child) {
    const rel = relative(parent, child);
    return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
  }
  function assertTempRoot(candidate, repository) {
    let candidateReal;
    let tempReal;
    let repositoryReal;
    try {
      candidateReal = canonicalRoot(candidate);
      tempReal = canonicalRoot(tmpdir());
      repositoryReal = canonicalRoot(repository);
    } catch (error) {
      throw new Error(`worker: cannot resolve mutation root ${resolve(candidate)}: ${error.message}`);
    }
    if (isContained(repositoryReal, candidateReal)) {
      throw new Error(`worker: refusing repository root ${candidateReal}`);
    }
    if (!isContained(tempReal, candidateReal)) {
      throw new Error(`worker: refusing non-temporary root ${candidateReal}`);
    }
    return candidateReal;
  }
  const root = assertTempRoot(repoRoot, repositoryRoot);
  const productPath = join(root, REL);
  const product = readFileSync(productPath, 'utf8');
  const runnerPath = new URL(import.meta.url);
  const runnerFile = runnerPath.protocol === 'file:' ? runnerPath : pathToFileURL(resolve(process.argv[1]));
  const mutations = p278Mutations();
  const failures = [];
  for (const mutation of mutations) {
    try {
      const mutatedProduct = mutation.mutate(product);
      writeFileSync(productPath, mutatedProduct, 'utf8');
      const result = await runWebLogicOnceInWorker(root, fileURLToPath(runnerFile));
      const failureLines = result.output.split(/\r?\n/).filter((line) => line.startsWith('  - '));
      const expectedFailures = Array.isArray(mutation.expectedFailures)
        ? mutation.expectedFailures
        : [];
      const actualFailures = failureLines.map((line) => {
        const matchingCases = expectedFailures.filter((name) =>
          line.startsWith(`  - ${name}:`));
        return matchingCases.length === 1 ? matchingCases[0] : null;
      });
      const expectedIsValid = expectedFailures.length > 0 &&
        expectedFailures.every((name) => typeof name === 'string' && name.length > 0) &&
        new Set(expectedFailures).size === expectedFailures.length;
      const expectedSorted = [...expectedFailures].sort();
      const actualSorted = [...actualFailures].sort();
      const killed = result.code === 1 && expectedIsValid &&
        actualFailures.every((name) => name !== null) &&
        actualSorted.length === expectedSorted.length &&
        actualSorted.every((name, index) => name === expectedSorted[index]);
      if (!killed) failures.push(mutation.id);
      console.log(`${killed ? 'OK' : 'FAIL'} MUTATION ${mutation.id} EXIT=${result.code} EXPECTED_FAIL=${expectedFailures[0]}`);
      console.log(`EXPECTED_FAILURES ${mutation.id} ${JSON.stringify(expectedSorted)}`);
      console.log(`ACTUAL_FAILURES ${mutation.id} ${JSON.stringify(failureLines.map((line) => line.slice(4)))}`);
      if (!killed) console.log(result.output.trim());
    } catch (e) {
      throw e;
    } finally {
      writeFileSync(productPath, product, 'utf8');
    }
  }
  if (failures.length) console.error(`FAIL web_logic: P278 worker killed ${mutations.length - failures.length}/${mutations.length}; failed=${failures.join(',')}`);
  else console.log(`OK web_logic: P278 isolated mutation matrix (${mutations.length}/${mutations.length} killed by named FAIL cases)`);
  return { failures, total: mutations.length };
}

function runP278MutationMatrix(repoRoot) {
  return (async () => {
  const productPath = join(repoRoot, REL);
  const product = readFileSync(productPath, 'utf8');
  const runner = readFileSync(new URL(import.meta.url));
  const mutations = p278Mutations();

  const tempRoot = mkdtempSync(join(tmpdir(), 'vgww-p278-mutations-'));
  let failed = false;
  try {
    const scriptsDir = join(tempRoot, 'scripts');
    const wwwDir = join(tempRoot, 'www');
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(wwwDir, { recursive: true });
    const runnerPath = join(scriptsDir, 'check-web-logic.mjs');
    writeFileSync(runnerPath, runner);
    writeFileSync(join(wwwDir, 'index.html'), product, 'utf8');
    const baselineBefore = await runWebLogicOnceInWorker(tempRoot, runnerPath);
    const baselineBeforeOk = baselineBefore.code === 0 &&
      baselineBefore.output.includes('OK web_logic (200 console flow case(s)');
    console.log(`BASELINE pristine ${baselineBeforeOk ? '200/200 GREEN' : 'FAIL'}`);
    if (!baselineBeforeOk) {
      console.error(baselineBefore.output.trim());
      failed = true;
    } else {
  const matrix = await runP278MutationWorker(tempRoot, repoRoot);
      if (matrix.failures.length || matrix.total !== mutations.length) failed = true;
      const baselineAfter = await runWebLogicOnceInWorker(tempRoot, runnerPath);
      const baselineAfterOk = baselineAfter.code === 0 &&
        baselineAfter.output.includes('OK web_logic (200 console flow case(s)');
      console.log(`BASELINE restored ${baselineAfterOk ? '200/200 GREEN' : 'FAIL'}`);
      if (!baselineAfterOk) {
        console.error(baselineAfter.output.trim());
        failed = true;
      }
    }
  } catch (e) {
    console.error(`FAIL ${NAME}: P278 isolated mutation matrix could not run: ${e && e.message ? e.message : e}`);
    failed = true;
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }

  if (failed) process.exitCode = 1;
  else console.log(`OK ${NAME}: P278 isolated mutation matrix (${mutations.length}/${mutations.length} killed by named FAIL cases)`);
  })();
}

if (process.argv.includes('--p278-mutations')) {
  await runP278MutationMatrix(resolve(root));
  process.exit(process.exitCode || 0);
}

let html;
try {
  html = readFileSync(join(resolve(root), REL), 'utf8');
} catch (e) {
  console.error(`FAIL ${NAME}: cannot read ${REL}: ${e.message}`);
  process.exit(1);
}

// ------------------------------------------------------------ script extraction
// Only inline scripts: an external src= would not be runnable here, and the
// page has none (it is a single-file distribution).
const scripts = [];
{
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const attrs = m[1] || '';
    if (/\bsrc\s*=/i.test(attrs)) continue;
    scripts.push(m[2]);
  }
}
if (scripts.length === 0) {
  console.error(`FAIL ${NAME}: no inline <script> block found in ${REL}`);
  process.exit(1);
}

// ------------------------------------------------------------------- DOM stub
function makeElement(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    id: '',
    hidden: false,
    value: '',
    disabled: false,
    checked: false,
    placeholder: '',
    options: [],
    dataset: {},
    style: {},
    children: [],
    classList: null,
    attrs: {},
    setAttribute(name, value) { this.attrs[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
    removeAttribute(name) { delete this.attrs[name]; },
    // Event wiring is part of the behaviour: a double-registered or duplicated
    // activation path is invisible unless the harness can dispatch. Listeners
    // are recorded so a case can call them the way the browser would.
    __on: {},
    addEventListener(type, fn) {
      (this.__on[type] || (this.__on[type] = [])).push(fn);
    },
    removeEventListener(type, fn) {
      const list = this.__on[type];
      if (!list) return;
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    // Parent linkage is what makes `closest` and "which row owns this node"
    // answerable at all; without it a row's structure is invisible.
    get parentElement() { return this.__parent || null; },
    closest(sel) {
      const want = String(sel).replace(/^[.#]/, '').toUpperCase();
      let n = this;
      while (n) {
        if (String(n.tagName || '').toUpperCase() === want) return n;
        if (String(sel) === 'a' && String(n.tagName || '').toUpperCase() === 'A') return n;
        n = n.__parent || null;
      }
      return String(sel) === 'a' ? this : null;
    },
    appendChild(child) {
      this.children.push(child);
      child.__parent = this;
      return child;
    },
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) this.children.splice(i, 1);
      child.__parent = null;
      dropFocusWithin(child);
      return child;
    },
    // batch216: the language filter now reconciles the <select> in place instead
    // of rebuilding it, so the page needs insertBefore. The stub must model the
    // real contract, including the "move an existing node" case (a node already
    // in this parent is removed from its old position first, not duplicated) and
    // `ref === null` meaning append.
    insertBefore(child, ref) {
      if (ref === undefined) throw new TypeError('insertBefore needs a reference node');
      const prev = this.children.indexOf(child);
      if (prev >= 0) this.children.splice(prev, 1);
      if (ref === null) {
        this.children.push(child);
      } else {
        const at = this.children.indexOf(ref);
        if (at < 0) throw new Error('insertBefore: reference node is not a child');
        this.children.splice(at, 0, child);
      }
      child.__parent = this;
      return child;
    },
    querySelector() { return makeElement(); },
    // Descendant lookup by tag name (all the product code needs: "the buttons
    // inside this row").
    querySelectorAll(sel) {
      const want = String(sel).replace(/^[.#]/, '').toUpperCase();
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (String(c.tagName || '').toUpperCase() === want) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    },
    __focused: false,
    focus() {
      this.__focused = true;
      this.__focusCount = (this.__focusCount || 0) + 1;
      if (typeof setActiveNode === 'function') setActiveNode(this);
    },
    blur() {
      this.__focused = false;
      if (typeof setActiveNode === 'function' && activeNode === this) setActiveNode(null);
    },
    click() {},
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
    // Scroll model: the three properties the console page cares about. A
    // real element clamps scrollTop when its content changes, so assigning
    // textContent / innerHTML resets it here too - that reset is exactly the
    // defect the console had (the 3 s repaint yanked the view back to top).
    scrollTop: 0,
    scrollHeight: 0,
    clientHeight: 0,
  };
  // textContent / innerHTML behave like the DOM, not like two independent
  // strings: assigning either one REPLACES the children, and reading
  // textContent includes the children's text. Without this, a loader that
  // writes rows with `textContent = ""` + appendChild() (fillRows) looks empty
  // to an innerHTML assertion no matter what it rendered - which would make an
  // ordering test pass even when the guard was removed (a fake test).
  let ownText = '';
  let ownHtml = '';
  // Stub-only observable: how many times the node was REPLACED. Assigning
  // textContent/innerHTML throws the children away - in a browser that also
  // collapses the operator's text selection - so a "did you repaint?" question
  // needs a counter, not a value comparison.
  el.__writes = 0;
  // classList and className are ONE thing in a browser: `classList.add("x")`
  // changes `className`, and assigning `className` resets the set. Keeping them
  // independent here made `classList.toggle("spd", ...)` invisible to any
  // assertion written against className - exactly the kind of stub unfaithfulness
  // that turns a real regression into a green test.
  const classSet = new Set();
  el.classList = {
    add(...names) { for (const n of names) classSet.add(String(n)); },
    remove(...names) { for (const n of names) classSet.delete(String(n)); },
    toggle(name, force) {
      const on = force === undefined ? !classSet.has(name) : !!force;
      if (on) classSet.add(name); else classSet.delete(name);
      return on;
    },
    contains(name) { return classSet.has(name); },
  };
  // batch187: count className writes the way __writes counts textContent
  // writes. A writer that strips a class and re-adds it on every repaint is
  // invisible to a "does the list contain spd" assertion - the end state
  // matches - so counting the writes is the only way to see the churn.
  el.__classWrites = 0;
  Object.defineProperty(el, 'className', {
    get() { return [...classSet].join(' '); },
    set(v) {
      el.__classWrites++;
      classSet.clear();
      for (const tok of String(v == null ? '' : v).split(/\s+/)) {
        if (tok) classSet.add(tok);
      }
    },
  });
  Object.defineProperty(el, 'textContent', {
    get() {
      let out = ownText;
      for (const c of el.children) out += c.textContent;
      return out;
    },
    set(v) {
      el.__writes++;
      // batch185: textContent is a DOMString. Assigning null/undefined does NOT
      // clear it - WebIDL converts to the strings "null"/"undefined", which is
      // exactly how a missing counter reaches the screen. Dropping them to ''
      // here made that class of defect invisible to every assertion in this file.
      ownText = String(v);
      ownHtml = '';
      for (const c of el.children) { c.__parent = null; dropFocusWithin(c); }
      el.children.length = 0;
      el.scrollTop = 0;   // browser: replacing the children clamps the scroll
      // A scroll box's height follows its content; the console case depends on
      // reading the NEW height after a write, so model it (1 unit per line).
      if (el.clientHeight > 0) el.scrollHeight = Math.max(1, String(v).split('\n').length);
    },
  });
  Object.defineProperty(el, 'innerHTML', {
    get() { return ownHtml; },
    set(v) {
      el.__writes++;
      ownHtml = v == null ? '' : String(v);
      ownText = '';
      for (const c of el.children) { c.__parent = null; dropFocusWithin(c); }
      el.children.length = 0;
      // A browser PARSES the markup into real elements. Leaving children empty
      // here would make every row invisible to the harness - which is exactly
      // how a page that destroys its rows on each repaint stayed untested.
      for (const child of parseHtml(ownHtml)) { el.children.push(child); child.__parent = el; }
      el.scrollTop = 0;   // browser: replacing the children clamps the scroll
      if (el.clientHeight > 0) el.scrollHeight = Math.max(1, el.children.length);
    },
  });
  return el;
}

// Minimal tag parser for the row markup the console builds. It is deliberately
// small: text content plus nested elements, void tags, self-closing handled,
// and quoted attribute values. HTML entities are decoded the few ways the
// product writes them, because assertions read textContent.
const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link']);
function decodeEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}
function parseHtml(html) {
  const root = [];
  const stack = [{ children: root, tag: '' }];
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(String(html))) !== null) {
    if (m[0].startsWith('<!--')) continue;
    const top = stack[stack.length - 1];
    if (m[1]) {
      // closing tag: pop to the matching element (tolerates stray closes)
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === m[1].toLowerCase()) { stack.length = i; break; }
      }
      continue;
    }
    if (m[2]) {
      const tag = m[2].toLowerCase();
      const node = makeElement(tag);
      for (const a of m[3].matchAll(/([^\s=]+)(?:\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
        const name = a[1];
        const val = a[3] !== undefined ? a[3] : a[4] !== undefined ? a[4] : a[5] !== undefined ? a[5] : '';
        node.setAttribute(name, decodeEntities(val));
      }
      top.children.push(node);
      node.__parent = top.children === root ? null : null;
      if (!m[4] && !VOID_TAGS.has(tag)) stack.push({ children: node.children, tag, el: node });
      else node.__parent = null;
      continue;
    }
    if (m[5] !== undefined) {
      const text = decodeEntities(m[5]);
      if (text) {
        // A real browser has a TEXT NODE here, not a bare string. Keeping it a
        // node means "walk the children" and "reparent" behave uniformly.
        const textNode = makeElement('#text');
        textNode.textContent = text;
        top.children.push(textNode);
      }
    }
  }
  return root.filter((n) => typeof n !== 'string');
}

// Focus helpers. `setActiveNode` is what `focus()` calls; `dropFocusWithin` is
// what every "the children are gone" path calls. Together they reproduce the
// browser rule that matters here: a focused element removed from the document
// does not stay focused - focus falls back to <body>.
let activeNodeSetter = null;
function setActiveNode(node) {
  activeNodeSetter(node);
  if (node) node.__focused = true;
}
function dropFocusWithin(node) {
  if (!node) return;
  if (activeNode === node) { activeNodeSetter(null); node.__focused = false; return; }
  for (const c of node.children) dropFocusWithin(c);
}

// Every selector resolves to ONE stable element, so a test can set `#rl-mac`
// and the code under test reads the same object back.
//
// batch179: an element's TAG has to match the page, not default to <div>. The
// page distinguishes input from select in real code (`el.tagName === "SELECT"`
// decides who owns the Enter key), and a stub where everything is a div makes
// that distinction unobservable - a hijacked select looks identical to a text
// field. Read the tag for each id out of the markup once.
const TAG_BY_ID = new Map(
  [...html.matchAll(/<(input|select|textarea|button)\b([^>]*\bid="([\w-]+)")/gi)]
    .map((m) => [m[3], m[1].toLowerCase()]),
);
const nodes = new Map();
function nodeFor(selector) {
  if (!nodes.has(selector)) {
    const id = String(selector).replace(/^#/, '').replace(/\s.*$/, '');
    nodes.set(selector, makeElement(TAG_BY_ID.get(id) || 'div'));
  }
  return nodes.get(selector);
}

// Selector groups the script reads as a LIST (e.g. the settings form fields).
// Each element is created through nodeFor() so it is the same object the code
// later reaches by id - otherwise a value written through getElementById()
// would be invisible to readSettingsDirtyState().
const lists = new Map();
// P296: what document.execCommand('copy') answers, and whether it was called.
// Default true so the ordinary "clipboard API missing" path is the one the
// existing cases exercise; a case flips it to prove both branches.
let execCommandCalls = [];
let execCommandResult = true;
function registerList(selector, ids) {
  lists.set(selector, ids.map((id) => {
    const el = nodeFor(`#${id}`);
    el.id = id;
    return el;
  }));
}

// Listeners registered on the window/document, so a case can dispatch them in
// the order the browser would (click handler first, then the default action
// changes the hash, then hashchange fires).
const windowListeners = {};
function recordWindowListener(type, fn) {
  (windowListeners[type] || (windowListeners[type] = [])).push(fn);
}

// Focus is a DOCUMENT-level fact, not a per-node flag: in a browser the focused
// element becomes document.activeElement, and when that element is removed from
// the tree the browser moves focus to <body>. Without modelling both, a page
// that destroys the focused row on every repaint looks perfectly fine - the
// node keeps its stale __focused flag - while the keyboard operator is actually
// thrown back to the top of the document.
let activeNode = null;
activeNodeSetter = (node) => { activeNode = node; };
const document = {
  readyState: 'complete',
  hidden: false,   // real Document.hidden; polls must idle when the tab is in the background
  title: '',
  documentElement: makeElement('html'),
  body: makeElement('body'),
  get activeElement() { return activeNode; },
  getElementById(id) { return nodeFor(`#${id}`); },
  querySelector(selector) { return nodeFor(selector); },
  querySelectorAll(selector) { return lists.get(selector) || []; },
  // P296: the fallback copy path. `navigator.clipboard` only exists in a
  // SECURE context, and this app is served over plain HTTP when the listener is
  // bound off loopback - so the console's Copy button had no working
  // implementation there. The pre-clipboard API (execCommand) is the only one
  // left in that situation, and the stub must model it or the fallback cannot
  // be observed. The result is scriptable so a case can prove both branches.
  execCommand(command) {
    execCommandCalls.push(String(command));
    return execCommandResult;
  },
  // batch206: the real createElement() throws InvalidCharacterError for a
  // name that is not a valid HTML tag (a caller that passes a DOM nodeName
  // such as "#text" was silently accepted here, so the browser crash this
  // gate exists to catch was never observed). Reject the same names the
  // platform does, so such a bug fails the suite instead of the page.
  createElement(tag) {
    const name = String(tag == null ? '' : tag);
    if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(name)) {
      const err = new Error(
        "Failed to execute 'createElement': the tag name '" + name +
        "' is not a valid element name");
      err.name = 'InvalidCharacterError';
      throw err;
    }
    return makeElement(name);
  },
  addEventListener(type, fn) { recordWindowListener(type, fn); },
};

const store = new Map();
// P146 D2/D9: a browser can refuse storage outright (private mode, a storage
// policy, a full quota): every getItem/setItem call THROWS SecurityError /
// QuotaExceededError rather than returning null or false. The stub used to be
// the friendliest possible storage, so the page's unguarded calls were
// invisible. `storageThrows` makes the real methods raise on demand.
let storageThrows = false;
const localStorage = {
  getItem(k) {
    if (storageThrows) throw new Error('SecurityError: storage is not available');
    return store.has(k) ? store.get(k) : null;
  },
  setItem(k, v) {
    if (storageThrows) throw new Error('QuotaExceededError');
    store.set(k, String(v));
  },
  removeItem(k) {
    if (storageThrows) throw new Error('SecurityError: storage is not available');
    store.delete(k);
  },
};

// ------------------------------------------------------------- fetch recording
// `requests` is the observable the assertions read: the JSON body the console
// actually posts. `failNext` makes exactly the next POST reject, which is how
// the "a failed save must not lose the edit context" case is driven.
const requests = [];
let ratelimitRules = [];
let portmapRules = [];
let bansList = [];
let clientList = [];
let leaseList = [];
let bind4List = [];
let bind6List = [];
let lease6List = [];
// The console ring snapshot the /api/console stub serves.
let consoleText = '';
let statusPayload = {
  gateway: { ip: '192.168.0.1', ipv6: '' },
  stats: { rx_frames: 0, tx_frames: 0, tcp_accepted: 0 },
  bridge: {},
};
// /api/system feeds the host tiles (CPU / memory / live throughput). Kept
// separate so a test can make two overlapping refreshes disagree on the value.
let systemPayload = {
  proc: { cpu_percent: 0, ws_bytes: 0, virt_bytes: 0, cores: 4 },
  throughput: { up_bps: 0, down_bps: 0 },
  uptime_s: 1,
  version: 'test',
};
let failNextPost = false;
// The server-side config the settings page reads. Mutated by the save cases.
let configPayload = null;
// Paths whose GET response is held back so a test can control the ORDER in
// which two overlapping requests come back (the out-of-order render case).
// batch181: config POST / apply-status replies, so the apply-outcome path is
// reachable from a case.
let configPostReply = { ok: true };
// The status the config POST answers with. A rejected save is a 400 whose body
// carries {"error":"<token>","reason":"<field detail>"}; the stub used to be
// able to answer 200 only, so the reason-passthrough path was unreachable.
let configPostStatus = 200;
// path -> { status, body }: a path whose GET answers a raw (non-JSON) error page.
let rawErrorPaths = new Map();
let applyStatusReply = { attempt_id: 0, completed_id: 0, ok: true, error: '' };
let applyStatusPolls = 0;
// P146 D7: GET /api/autostart answers the state the registry actually holds.
// The stub used to answer {} for every unmodelled GET, which is not a smaller
// server: the page would read `r.enabled` as undefined and the checkbox would
// be pinned off. Keep the value mutable so a case can flip it.
let autostartEnabled = false;
// P146 D12: how many times the (now deleted) WebView2 handshake called
// postMessage. Nothing may write to window.chrome.webview any more.
let postMessageCalls = 0;
const deferredPaths = new Set();
const deferredResponses = new Map(); // path -> [release]

// A non-JSON error body: an nginx/proxy 404/502 HTML page. The real api()
// reads .text() and tries JSON.parse; a page that leaks this verbatim shows the
// operator raw markup instead of a translated sentence.
function rawTextResponse(text, status) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return JSON.parse(text); },
    async text() { return text; },
  };
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return payload; },
    async text() { return JSON.stringify(payload); },
  };
}

function payloadFor(path) {
  if (path === '/api/ratelimit') return JSON.parse(JSON.stringify(ratelimitRules));
  if (path === '/api/portmap') return JSON.parse(JSON.stringify(portmapRules));
  if (path === '/api/bans') return JSON.parse(JSON.stringify(bansList));
  if (path === '/api/clients') return { clients: JSON.parse(JSON.stringify(clientList)) };
  if (path === '/api/status') return JSON.parse(JSON.stringify(statusPayload));
  if (path === '/api/system') return JSON.parse(JSON.stringify(systemPayload));
  if (path === '/api/console') return { text: consoleText };
  if (path === '/api/dhcp/leases') return JSON.parse(JSON.stringify(leaseList));
  if (path === '/api/dhcp/bindings') return JSON.parse(JSON.stringify(bind4List));
  if (path === '/api/dhcp6/bindings') return JSON.parse(JSON.stringify(bind6List));
  if (path === '/api/dhcp6/leases') return JSON.parse(JSON.stringify(lease6List));
  if (path === '/api/config') return JSON.parse(JSON.stringify(configPayload || {}));
  // P146 D7: the read half of the autostart toggle.
  if (path === '/api/autostart') return { enabled: autostartEnabled };
  return {};
}

async function fetchStub(path, opts) {
  const method = (opts && opts.method) || 'GET';
  const body = opts && opts.body ? String(opts.body) : '';
  requests.push({ path: String(path), method, body });
  if (rawErrorPaths.has(path)) {
    const e = rawErrorPaths.get(path);
    return rawTextResponse(e.body, e.status);
  }
  if (method === 'POST' && path === '/api/config') {
    // batch181: the real endpoint answers {"ok":true,"note":"applied",
    // "apply_id":N} and the page then polls /api/config/apply-status until
    // completed_id catches up. The stub used to answer {} for every config
    // POST, so `saved.note` was never 'applied', the poll never ran, and the
    // "apply failed / apply timed out" branches were dead code under test.
    return jsonResponse(configPostReply, configPostStatus);
  }
  if (method === 'GET' && path === '/api/config/apply-status') {
    applyStatusPolls++;
    return jsonResponse(applyStatusReply);
  }
  if (method === 'POST' && path === '/api/ratelimit') {
    if (failNextPost) {
      failNextPost = false;
      return jsonResponse({ error: 'too many ratelimits' }, 400);
    }
    return jsonResponse({ ok: true });
  }
  if (method === 'GET' && deferredPaths.has(path)) {
    // Snapshot now, deliver later: that is exactly what a slow response is.
    const payload = payloadFor(path);
    return new Promise((resolve) => {
      if (!deferredResponses.has(path)) deferredResponses.set(path, []);
      deferredResponses.get(path).push({
        resolveOk: () => resolve(jsonResponse(payload)),
        resolveError: () => resolve(jsonResponse({ error: 'read failed' }, 500)),
      });
    });
  }
  return jsonResponse(payloadFor(path));
}

// ------------------------------------------------------------------ sandbox
// Repeating work is driven by timers, so the harness records them the way it
// records listeners: a case can fire the 2 s poll (or the 3 s live-page poll)
// on demand instead of waiting in real time.
const intervals = [];
// batch181: see the setTimeout note in the sandbox below.
const timers = [];
let timerSeq = 0;
function recordTimer(fn, ms) {
  const delay = Number(ms) || 0;
  // A short delay is a poll interval: the code under test is WAITING on it to
  // make progress (pollApplyStatus sleeps 250 ms between requests), and holding
  // it back would deadlock the case. A long delay is an expiry (a toast lives
  // 2600 ms): running that inline would delete the message before the case can
  // assert on it, so it is queued for drainTimers().
  if (delay <= 300) { if (typeof fn === "function") fn(); return ++timerSeq; }
  timers.push({ id: ++timerSeq, fn, ms: delay });
  return timerSeq;
}
/// Run every queued timer callback once, earliest delay first. A callback that
/// queues another timer is NOT run in the same drain (that would loop forever on
/// a self-rescheduling poll); call drainTimers() again to run the next round.
function drainTimers() {
  const batch = timers.splice(0, timers.length).sort((a, b) => a.ms - b.ms);
  let ran = 0;
  for (const t of batch) { if (typeof t.fn === "function") { t.fn(); ran++; } }
  return ran;
}
function recordInterval(fn, ms) {
  intervals.push({ fn, ms: Number(ms) || 0 });
  return intervals.length;
}

const sandbox = {
  console,
  document,
  localStorage,
  navigator: { language: 'en' },
  // A real Location always has string `port` ('' for the default port) and
  // string `hostname`. Leaving them undefined made "is the port about to
  // change?" (String(cfg.web.port) !== String(location.port)) ALWAYS true, so
  // every save took the "the server moved" early return and the post-save
  // reload path was never executed by any test.
  location: { hash: '', href: 'http://127.0.0.1/', protocol: 'http:', host: '127.0.0.1', hostname: '127.0.0.1', port: '8080' },
  fetch: fetchStub,
  confirm: () => true,
  alert: () => {},
  // batch181: setTimeout used to be a no-op that never called back, so any code
  // awaiting a timer (pollApplyStatus waits 250 ms between apply-status polls)
  // hung forever and the apply-outcome path was untestable. It cannot just fire
  // synchronously either: toast() uses a 2600 ms timer to expire an entry, and
  // running it inline removes every toast before the caller can look at it.
  // Queue the callback with its delay instead, and let a test drain the queue
  // (drainTimers).
  setTimeout: (fn, ms) => recordTimer(fn, ms),
  clearTimeout: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
  setInterval: (fn, ms) => recordInterval(fn, ms),
  clearInterval: () => {},
  requestAnimationFrame: (fn) => { if (typeof fn === 'function') fn(); return 0; },
  encodeURIComponent,
  decodeURIComponent,
  isFinite,
  Math,
  Date,
  JSON,
  String,
  Number,
  Object,
  Array,
  Promise,
  Error,
  Map,
  Set,
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.window.addEventListener = (type, fn) => recordWindowListener(type, fn);
sandbox.window.matchMedia = undefined;
// P146 D12: the WebView2 host is gone (README.md:31, src/main.cpp:5). A host
// object is still installed here so a page that writes to it is OBSERVABLE
// rather than silently passing: the deleted handshake must make zero calls.
sandbox.chrome = {
  webview: {
    postMessage() { postMessageCalls++; },
  },
};

// The language picker's list is markup, and the script snapshots it at load:
// `const langOptions = Array.from(langsel.options).map(...)`. A stub whose
// #langsel has no children makes that snapshot empty, so filterLangs() always
// rebuilds zero entries - the filter, its "current language is pinned" rule and
// its reset-on-choice behaviour all become untestable. Seed the real options
// from the page itself (never from a literal list here: that would let the
// test and the page drift apart).
(function seedLanguageOptions() {
  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*)<\/body\s*>/i);
  const markup = bodyMatch ? bodyMatch[1].slice(0, bodyMatch[1].search(/<script\b/i)) : '';
  const sel = markup.match(/<select id="langsel"[\s\S]*?<\/select\s*>/i);
  if (!sel) return;
  const host = nodeFor('#langsel');
  for (const m of sel[0].matchAll(/<option\b[^>]*\bvalue="([^"]+)"[^>]*>([^<]*)<\/option>/g)) {
    const opt = makeElement('option');
    opt.value = m[1];
    opt.textContent = m[2];
    host.appendChild(opt);
  }
  host.options = host.children.slice();
})();

const context = vm.createContext(sandbox);
try {
  vm.runInContext(scripts.join('\n;\n'), context, { filename: REL });
} catch (e) {
  console.error(`FAIL ${NAME}: the inline script threw at load time: ${e && e.message ? e.message : e}`);
  process.exit(1);
}

// The functions the gate drives. A missing one means the page was restructured
// and this gate must be updated rather than silently passing.
// batch168: this list used to be written by hand and had drifted - it named
// three functions no case ever calls and missed eight that cases DO call. A
// hand-maintained list cannot stay correct, and its failure mode is the wrong
// one: it reports "the page was restructured" only for names someone remembered
// to add. It is derived instead: every sandbox function a case actually calls
// must exist, plus the two entry points a case reaches indirectly (api() is the
// transport every loader goes through, readSettingsDirtyState() is the draft
// state the snapshot cases compare against).
// Read the source, drop comment lines (the only place a bare `sandbox.name(`
// appears outside a real call is in prose) and drop this very statement so the
// extractor cannot match its own pattern text.
const SELF_SOURCE = readFileSync(new URL(import.meta.url), 'utf8')
  .split('\n')
  .filter((l) => !/^\s*\/\//.test(l) && !/SELF_SOURCE|const required/.test(l) && !/matchAll\(\/sandbox/.test(l))
  .join('\n');
const required = ['api', 'readSettingsDirtyState'].concat(
  [...new Set([...SELF_SOURCE.matchAll(/sandbox\.([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]))]);
const missing = required.filter((n) => typeof sandbox[n] !== 'function');
if (missing.length) {
  console.error(`FAIL ${NAME}: inline script no longer defines: ${missing.join(', ')}`);
  process.exit(1);
}

// --------------------------------------------------------------------- cases
const failures = [];
function check(name, fn) {
  try {
    fn();
  } catch (e) {
    failures.push(`${name}: ${e && e.message ? e.message : e}`);
  }
}
function eq(actual, expected, what) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}: expected ${b}, got ${a}`);
}
function ok(cond, what) {
  if (!cond) throw new Error(what);
}
// Tables are painted with elements now (not markup strings), so assertions read
// structure: the body's text for content, and the cell attributes for spans.
function tableText(tbody) {
  let out = '';
  for (const tr of tbody.children) out += tr.textContent;
  return out;
}
function firstCell(tbody) {
  return tbody.children.length ? tbody.children[0].children[0] : null;
}

const RULE_A = { mac: 'AA:BB:CC:DD:EE:01', uplink_kbps: 100, downlink_kbps: 200 };

function setForm(mac, up, down) {
  nodeFor('#rl-mac').value = mac;
  nodeFor('#rl-up').value = String(up);
  nodeFor('#rl-down').value = String(down);
}
function lastPost() {
  for (let i = requests.length - 1; i >= 0; i--) {
    const r = requests[i];
    if (r.method === 'POST' && r.path === '/api/ratelimit') return r;
  }
  return null;
}
function postCount() {
  return requests.filter((r) => r.method === 'POST' && r.path === '/api/ratelimit').length;
}
function bodyOf(request) {
  ok(request !== null, 'no POST /api/ratelimit was issued');
  return JSON.parse(request.body);
}
// Drain every pending microtask so a chain of awaits (api() -> json()) that is
// still unwinding can issue its next request before the test looks.
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

const cases = [];
async function run(name, fn) {
  try {
    await fn();
  } catch (e) {
    failures.push(`${name}: ${e && e.message ? e.message : e}`);
  } finally {
    // batch169: the page's render tickets are a monotonic counter shared by every
    // case. Once one case triggers a load (a language switch does), the counter
    // moves on and any later direct `renderX()` call becomes a silent no-op:
    // the loader takes a ticket, sees a newer one exists and returns before
    // painting. A case that then asserts "the error row was painted" fails for a
    // reason that has nothing to do with the code under test - and, worse, a
    // case that asserts nothing fails silently. Reset the counter between cases
    // so each one starts from a known ticket state. The row-reconcile cache is
    // keyed by tbody ELEMENT identity, so a placeholder text cached by an earlier
    // case would make paintTable() decide "already showing that" and skip the
    // repaint - clear it for the same reason.
    try {
      vm.runInContext("renderTicket.clear();", context);
      vm.runInContext("paintedRows.clear();", context);
    }
    catch (e) { failures.push("[harness] renderTicket reset failed: " + (e && e.message)); }
  }
}

// Case 1 (batch147, bug a): the edit context must die with the render it came
// from. Clicking [edit] on rule A, navigating away and back, then saving a NEW
// MAC must be a plain add - not "replace A", which would delete a rule the
// operator never touched.
cases.push(['edit context does not survive a re-render', async () => {
  ratelimitRules = [RULE_A];
  await sandbox.loadRateLimits();
  sandbox.editRateLimit(RULE_A.mac);
  // Navigation away and back re-renders the table.
  await sandbox.loadRateLimits();
  setForm('AA:BB:CC:DD:EE:02', 500, 500);
  const before = postCount();
  await sandbox.addRateLimit();
  ok(postCount() === before + 1, 'a save must issue exactly one POST');
  const body = bodyOf(lastPost());
  eq(body.replace_mac, undefined, 'replace_mac after a re-render');
  eq(body.mac, 'AA:BB:CC:DD:EE:02', 'mac');
  eq(body.uplink_kbps, 500, 'uplink_kbps');
  eq(body.downlink_kbps, 500, 'downlink_kbps');
}]);

// Case 2 (batch147, bug b): a FAILED save must keep the edit context so a retry
// still replaces the old rule. Clearing it before the request turns the retry
// into a plain add: two rules for one client, and the token bucket honours the
// FIRST match, so the stale cap stays in force.
cases.push(['a failed save keeps the edit context for the retry', async () => {
  ratelimitRules = [RULE_A];
  await sandbox.loadRateLimits();
  sandbox.editRateLimit(RULE_A.mac);
  setForm('AA:BB:CC:DD:EE:03', 700, 700);
  failNextPost = true;
  const before = postCount();
  await sandbox.addRateLimit();
  ok(postCount() === before + 1, 'the failing save must still POST once');
  eq(bodyOf(lastPost()).replace_mac, RULE_A.mac, 'first (failing) attempt');
  // Retry, same form, backend healthy now.
  await sandbox.addRateLimit();
  ok(postCount() === before + 2, 'the retry must POST again');
  eq(bodyOf(lastPost()).replace_mac, RULE_A.mac, 'retry replace_mac');
  eq(bodyOf(lastPost()).mac, 'AA:BB:CC:DD:EE:03', 'retry mac');
}]);

// Case 3 (regression guard): a successful edit of the SAME mac is an upsert,
// not a re-key, and the context must be dropped afterwards so the next plain
// add does not carry a stale replace_mac.
cases.push(['a successful edit clears the context', async () => {
  ratelimitRules = [RULE_A];
  await sandbox.loadRateLimits();
  sandbox.editRateLimit(RULE_A.mac);
  setForm(RULE_A.mac, 900, 900);
  const before = postCount();
  await sandbox.addRateLimit();
  eq(bodyOf(lastPost()).replace_mac, undefined, 'same-mac edit must not re-key');
  setForm('AA:BB:CC:DD:EE:04', 400, 400);
  await sandbox.addRateLimit();
  ok(postCount() === before + 2, 'the follow-up add must POST');
  eq(bodyOf(lastPost()).replace_mac, undefined, 'context cleared after success');
}]);

// Case 4: the delete path still targets the MAC it was given (a plain guard
// against the row_id/encodeURIComponent pair drifting apart).
cases.push(['delete targets the given MAC', async () => {
  ratelimitRules = [RULE_A];
  await sandbox.loadRateLimits();
  const before = requests.length;
  await sandbox.delRateLimit(RULE_A.mac);
  const del = requests.slice(before).find((r) => r.method === 'DELETE');
  ok(del !== undefined, 'delete must issue a DELETE');
  eq(del.path, `/api/ratelimit?mac=${encodeURIComponent(RULE_A.mac)}`, 'delete path');
}]);

// The rendered text of a tbody: what the operator actually sees. The action
// tables are built as elements (batch165), so their body has no innerHTML
// string to search - reading textContent is the faithful question either way.
const tableTextOf = (tbody) => tbody.textContent;
const labelsIn = (tbody) => {
  const out = [];
  const walk = (n) => {
    for (const c of n.children) {
      const l = c.getAttribute && c.getAttribute('aria-label');
      if (l) out.push(l);
      walk(c);
    }
  };
  walk(tbody);
  return out;
};

// ---------------------------------------------------------------- settings
// batch148: the settings form is the operator's DRAFT as soon as they type.
// Every unasked-for reload refilled the fields from the server and then reset
// the dirty snapshot to match, so the edits vanished AND the badge claimed
// "clean". A language switch does exactly that (applyI18n -> load(page)).
// Derive the settings controls from the page markup instead of listing three of
// them by hand: a hand-written subset silently made two thirds of the form
// invisible to every case that reads or writes a setting (the dirty badge, the
// numeric checks, the save path). set-dirty is a badge and set-save a button,
// so only the real inputs/selects are registered.
const SETTINGS_CONTROL_IDS = [...new Set(
  [...html.matchAll(/<(?:input|select)\b[^>]*\bid="(set-[a-z0-9-]+)"/g)].map((m) => m[1]),
)].filter((id) => id !== 'set-dirty' && id !== 'set-save');
registerList('#page-settings input, #page-settings select', SETTINGS_CONTROL_IDS);

// batch163: this fixture must mirror what GET /api/config ACTUALLY emits - every
// numeric setting it omits would load into its input as "" and then trip the new
// range check. src/web/web_api.cpp emits all of these unconditionally (bridge.
// mac_table_size, ipv6.prefix_len / ra_lifetime_s, ipv6.dhcpv6.lease_seconds),
// so a fixture without them is not a smaller server, it is a DIFFERENT one.
// batch222: ipv6.enabled and ipv6.ula_prefix belong here for the same reason -
// web_api.cpp:1859-1869 always emits them, and an all-zero prefix comes back as
// the compressed "::" (asio::ip::make_address_v6), never as "".
const SERVER_CONFIG = {
  adapter: 'eth0',
  gateway: { ipv4: '192.168.0.1', mask: '255.255.255.0', mac: '02:00:00:00:00:01' },
  perf: { workers: 8, max_conns: 4096 },
  vlan: { id: 0 },
  mode: 'main',
  web: { port: 8080 },
  bridge: { mac_table_size: 4096 },
  dhcp: { enabled: true, pool: ['192.168.0.100', '192.168.0.200'], lease_hours: 24, dns: [] },
  ipv6: {
    enabled: false,
    ula_prefix: '::',
    prefix_len: 64,
    ra_lifetime_s: 1800,
    dhcpv6: { lease_seconds: 3600 },
  },
};

function resetSettingsForm() {
  nodeFor('#set-dirty').hidden = true;
  nodeFor('#set-adapter').value = '';
  nodeFor('#set-workers').value = '';
  nodeFor('#set-dhcp-poolstart').value = '';
}

// Case 5: an unsaved edit survives an unasked-for reload.
cases.push(['an unsaved settings draft survives a reload', async () => {
  configPayload = SERVER_CONFIG;
  resetSettingsForm();
  await sandbox.loadSettings();
  eq(nodeFor('#set-workers').value, '8', 'initial fill from the server');
  eq(nodeFor('#set-adapter').value, 'eth0', 'initial adapter');

  // The operator types a new worker count.
  nodeFor('#set-workers').value = '16';
  eq(sandbox.syncDirty(), true, 'typing must mark the form dirty');

  // An unasked-for reload (language switch re-renders the current page).
  await sandbox.loadSettings();
  eq(nodeFor('#set-workers').value, '16', 'draft after a reload');
  eq(sandbox.syncDirty(), true, 'the draft must still be reported dirty');
  ok(nodeFor('#set-dirty').hidden === false, 'the dirty badge must stay visible');
}]);

// Case 6 (the escape hatch): an EXPLICIT reload - the one a successful save
// performs - must adopt the server's values, so server-side normalisation is
// never hidden behind a stale draft.
cases.push(['an explicit reload adopts the server values', async () => {
  configPayload = SERVER_CONFIG;
  resetSettingsForm();
  await sandbox.loadSettings();
  nodeFor('#set-workers').value = '99999';
  eq(sandbox.syncDirty(), true, 'dirty before the explicit reload');
  await sandbox.loadSettings(true);
  eq(nodeFor('#set-workers').value, '8', 'explicit reload adopts the server value');
  eq(sandbox.syncDirty(), false, 'explicit reload clears the dirty state');
}]);

// ------------------------------------------------- out-of-order responses
// batch150: a page's data is requested more than once in quick succession - the
// router loads it on navigation and every CRUD action reloads after it lands.
// The two responses ride separate connections, so the OLDER one can arrive
// LAST. Nothing stopped it from repainting: a rule the operator just deleted
// reappeared, and a stale FAILURE painted "network error" over good rows.
// These cases pin "only the newest request for a table may render".
function releaseDeferred(path) {
  const q = deferredResponses.get(path);
  ok(q && q.length > 0, `expected a held-back ${path} response`);
  q.shift().resolveOk();
}
function releaseDeferredError(path) {
  const q = deferredResponses.get(path);
  ok(q && q.length > 0, `expected a held-back ${path} response`);
  q.shift().resolveError();
}

cases.push(['a late, older response cannot repaint the rate-limit table', async () => {
  ratelimitRules = [RULE_A];
  deferredPaths.add('/api/ratelimit');
  const stale = sandbox.loadRateLimits();   // request #1: held back
  deferredPaths.delete('/api/ratelimit');

  ratelimitRules = [];                      // the rule was deleted meanwhile
  await sandbox.loadRateLimits();           // request #2: renders "empty"
  const tbody = nodeFor('#rl-table tbody');
  ok(!tableTextOf(tbody).includes(RULE_A.mac), 'the fresh render must show no rule');

  releaseDeferred('/api/ratelimit');        // now the OLD answer arrives
  await stale;
  ok(!tableTextOf(tbody).includes(RULE_A.mac),
     `a deleted rule must not reappear, got: ${tableTextOf(tbody)}`);
}]);

cases.push(['a late failure cannot replace good rows with "network error"', async () => {
  ratelimitRules = [RULE_A];
  deferredPaths.add('/api/ratelimit');
  const stale = sandbox.loadRateLimits();   // request #1: held back
  deferredPaths.delete('/api/ratelimit');
  await sandbox.loadRateLimits();           // request #2: renders the rule
  const tbody = nodeFor('#rl-table tbody');
  ok(tableTextOf(tbody).includes(RULE_A.mac), 'the fresh render must show the rule');

  // The held-back request now fails (its connection died).
  releaseDeferredError('/api/ratelimit');
  await stale;
  ok(tableTextOf(tbody).includes(RULE_A.mac),
     `a stale FAILURE must not wipe good rows, got: ${tableTextOf(tbody)}`);
}]);

cases.push(['the port-map table obeys the same ordering rule', async () => {
  portmapRules = [{ id: 7, proto: 'tcp', wan_port: 8080, lan_ip: '192.168.1.10', lan_port: 80 }];
  deferredPaths.add('/api/portmap');
  const stale = sandbox.loadPortMap();      // request #1: held back
  deferredPaths.delete('/api/portmap');

  portmapRules = [];                        // deleted meanwhile
  await sandbox.loadPortMap();              // request #2
  const tbody = nodeFor('#pm-table tbody');
  ok(!tableTextOf(tbody).includes('192.168.1.10'), 'the fresh render must show no rule');

  releaseDeferred('/api/portmap');
  await stale;
  ok(!tableTextOf(tbody).includes('192.168.1.10'),
     `a deleted port-map rule must not reappear, got: ${tableTextOf(tbody)}`);
}]);

// The device table caches a count for the "clients" tile, so a stale answer
// would also corrupt that tile's next read - the guard has to cover the cache,
// not just the DOM.
cases.push(['a stale device list cannot repaint the table or its cached count', async () => {
  // The scope filter defaults to "WAN only", which would hide a lan:true client
  // and make the table assertion vacuous - select "all" so the row really renders.
  nodeFor('#dev-scope').value = 'all';
  nodeFor('#dev-sort').value = 'rate';
  nodeFor('#dev-dir').value = 'desc';
  clientList = [{ ip: '192.168.1.77', mac: 'AA:BB:CC:00:11:22', up_bps: 1, down_bps: 1, last_seen_s: 1, lan: true }];
  deferredPaths.add('/api/clients');
  const stale = sandbox.renderDevices();    // request #1: held back
  deferredPaths.delete('/api/clients');

  clientList = [];
  await sandbox.renderDevices();            // request #2
  const tbody = nodeFor('#dev-table tbody');
  ok(!tableText(tbody).includes('192.168.1.77'), 'the fresh render must show no device');

  releaseDeferred('/api/clients');
  await stale;
  ok(!tableText(tbody).includes('192.168.1.77'),
     `a vanished device must not reappear, got: ${tableText(tbody)}`);
  eq(sandbox.window.__clientCount, 0, 'cached client count');
}]);

// Three sequential awaits: the guard must sit before the WRITES, not after the
// first await - otherwise a newer load that finishes in between is clobbered by
// the tail of the older one.
cases.push(['the lease tables guard after all four reads', async () => {
  leaseList = [{ mac: 'AA:BB:CC:DD:EE:99', ip: '192.168.1.99', expires_in_s: 60, is_static: false, hostname: 'gone' }];
  lease6List = [{ duid: '00:03:00:01:aa:bb', iaid: 7, ip: 'fd00::99', expires_in_s: 60, is_static: false, hostname: 'gone6' }];
  bind4List = [{ mac: 'AA:BB:CC:DD:EE:98', ip: '192.168.1.98', hostname: 'gone4b' }];
  bind6List = [{ duid: '00:03:00:01:aa:cc', ip: 'fd00::98', hostname: 'gone6b' }];

  // Determinism: a plain load must really render all FOUR tables, otherwise
  // the "must not reappear" assertions below would pass on an empty table.
  // fillRows() writes rows with textContent + appendChild, so these assertions
  // read textContent (the stub composes it from the children).
  const tbody = nodeFor('#le-table tbody');
  const tbodyV6 = nodeFor('#le-v6 tbody');
  const tbodyB4 = nodeFor('#le-bind tbody');
  const tbodyB6 = nodeFor('#le-bind6 tbody');
  await sandbox.loadLeases();
  ok(tbody.textContent.includes('192.168.1.99'), 'a plain load renders v4 leases');
  ok(tbodyV6.textContent.includes('fd00::99'), 'a plain load renders v6 leases');
  ok(tbodyB4.textContent.includes('192.168.1.98'), 'a plain load renders v4 bindings');
  ok(tbodyB6.textContent.includes('fd00::98'), 'a plain load renders v6 bindings');

  // Hold the LAST read: by then #1 has snapshotted all four responses, so
  // releasing it after #2 has painted must not bring ANY of them back. This is
  // what pins the guard to "immediately before the writes" - a guard placed
  // after any earlier await lets that await's data win instead.
  deferredPaths.add('/api/dhcp6/bindings');
  const stale = sandbox.loadLeases();       // request #1
  await flush();
  ok(deferredResponses.has('/api/dhcp6/bindings'),
     'the older load never reached the last read');
  deferredPaths.delete('/api/dhcp6/bindings');

  leaseList = [];
  lease6List = [];
  bind4List = [];
  bind6List = [];
  await sandbox.loadLeases();               // request #2: renders empty
  ok(!tbody.textContent.includes('192.168.1.99'), 'the fresh render must show no lease');
  ok(!tbodyV6.textContent.includes('fd00::99'), 'the fresh render must show no v6 lease');
  ok(!tbodyB4.textContent.includes('192.168.1.98'), 'the fresh render must show no v4 binding');
  ok(!tbodyB6.textContent.includes('fd00::98'), 'the fresh render must show no v6 binding');

  releaseDeferred('/api/dhcp6/bindings');
  await stale;
  ok(!tbody.textContent.includes('192.168.1.99'),
     `an expired lease must not reappear, got: ${tbody.textContent}`);
  ok(!tbodyV6.textContent.includes('fd00::99'),
     `an expired v6 lease must not reappear, got: ${tbodyV6.textContent}`);
  ok(!tbodyB4.textContent.includes('192.168.1.98'),
     `an expired binding must not reappear, got: ${tbodyB4.textContent}`);
  ok(!tbodyB6.textContent.includes('fd00::98'),
     `an expired v6 binding must not reappear, got: ${tbodyB6.textContent}`);
}]);
// The dashboard has its own 2 s refresh, so it needs the same guard - and it is
// also the one path with no other coverage: an undefined identifier in its
// error branch only shows up when /api/status actually fails, which is exactly
// when the operator is already having a bad day.
// batch200: /api/dhcp/leases, /api/dhcp6/leases, /api/dhcp/bindings and
// /api/dhcp6/bindings are four INDEPENDENT read-only snapshots, and the page
// fetched them one after another - four round-trips of wall clock for one
// repaint, repeated every 3 s while the page is open, against a server that
// serves connections from only two workers (http_server.cpp:215). Nothing in
// the four reads depends on anything in the other three.
cases.push(['the four lease reads are issued together, not one after another', async () => {
  leaseList = [];
  lease6List = [];
  bind4List = [];
  bind6List = [];
  requests.length = 0;

  // Hold the FIRST of the four. Under a serial fetch the remaining three
  // cannot even be issued until this one answers, so the count stays at 1.
  // Under a concurrent fetch all four are in flight immediately.
  deferredPaths.add('/api/dhcp/leases');
  let done;
  try {
    const load = sandbox.loadLeases();
    await flush();
    const issued = requests.filter((r) => r.method === 'GET').map((r) => r.path);
    const leaseReads = issued.filter((x) => /^\/api\/dhcp6?\/leases$/.test(x));
    const bindReads = issued.filter((x) => /^\/api\/dhcp6?\/bindings$/.test(x));
    eq(leaseReads.length, 2, 'both lease lists must be requested, got: ' + JSON.stringify(issued));
    eq(bindReads.length, 2, 'both binding lists must be requested, got: ' + JSON.stringify(issued));
    eq(issued.length, 4, 'all four reads must ride at once, got: ' + JSON.stringify(issued));
    done = load;
  } finally {
    deferredPaths.delete('/api/dhcp/leases');
    releaseDeferred('/api/dhcp/leases');
  }
  await done;

  // The whole point is that the LAST of the four no longer gates the row
  // count: one failing read must not leave the other three unpainted. Each
  // table is filled independently, so a single 500 still fills three.
  requests.length = 0;
  leaseList = [{ mac: 'AA:BB:CC:DD:EE:01', ip: '192.168.1.10', expires_in_s: 60, is_static: false, hostname: 'kept4' }];
  lease6List = [{ duid: '00:03:00:01:aa:0a', iaid: 1, ip: 'fd00::0a', expires_in_s: 60, is_static: false, hostname: 'kept6' }];
  bind4List = [{ mac: 'AA:BB:CC:DD:EE:0b', ip: '192.168.1.11', hostname: 'bound4' }];
  bind6List = [{ duid: '00:03:00:01:aa:0b', ip: 'fd00::0b', hostname: 'bound6' }];
  await sandbox.loadLeases();
  const t4 = nodeFor('#le-table tbody');
  const t6 = nodeFor('#le-v6 tbody');
  const b4 = nodeFor('#le-bind tbody');
  const b6 = nodeFor('#le-bind6 tbody');
  ok(t4.textContent.includes('192.168.1.10'), 'the v4 lease table is filled');
  ok(t6.textContent.includes('fd00::0a'), 'the v6 lease table is filled');
  ok(b4.textContent.includes('192.168.1.11'), 'the v4 binding table is filled');
  ok(b6.textContent.includes('fd00::0b'), 'the v6 binding table is filled');

  // A well-formed but non-list answer must render as an EMPTY table, not as
  // garbage. The old code guarded each payload with Array.isArray at the call
  // site; folding the four reads into one Promise.allSettled hands the raw
  // value to fillRows, so that guard now lives in value() - and without it
  // rows.map would throw and the four tables would keep whatever they showed
  // before. One endpoint changing shape must not freeze the page.
  leaseList = { not: 'a list' };
  lease6List = 'nope';
  bind4List = { length: 3 };
  bind6List = 42;
  await sandbox.loadLeases();
  ok(!nodeFor('#le-table tbody').textContent.includes('192.168.1.10'),
     'a non-list v4 lease answer must leave the table empty');
  ok(!nodeFor('#le-v6 tbody').textContent.includes('fd00::0a'),
     'a non-list v6 lease answer must leave the table empty');
  ok(!nodeFor('#le-bind tbody').textContent.includes('192.168.1.11'),
     'a non-list v4 binding answer must leave the table empty');
  ok(!nodeFor('#le-bind6 tbody').textContent.includes('fd00::0b'),
     'a non-list v6 binding answer must leave the table empty');
}]);

cases.push(['the dashboard cards obey the ordering rule and its error branch runs', async () => {
  statusPayload.stats.rx_frames = 111;
  deferredPaths.add('/api/status');
  const stale = sandbox.refreshStatus();     // request #1: held back
  deferredPaths.delete('/api/status');

  statusPayload.stats.rx_frames = 222;
  await sandbox.refreshStatus();             // request #2
  const cards = nodeFor('#cards');
  ok(tableText(cards).includes('222'), 'the fresh render must show the new count');

  releaseDeferred('/api/status');
  await stale;
  ok(!tableText(cards).includes('111'),
     `a stale status must not repaint the cards, got: ${tableText(cards)}`);

  // Error branch: it must run without throwing (no undefined identifiers) and
  // must not leave the table claiming old data.
  const tbody = nodeFor('#dev-table tbody');
  const realFetch = sandbox.fetch;
  sandbox.fetch = async (p, o) => {
    if (String(p) === '/api/status') {
      return { ok: false, status: 500, async json() { return {}; }, async text() { return 'boom'; } };
    }
    return realFetch(p, o);
  };
  try {
    await sandbox.refreshStatus();
  } finally {
    sandbox.fetch = realFetch;
  }
  const cell = firstCell(tbody);
  ok(cell && cell.getAttribute('colspan') === '6',
     `the dashboard error branch must mark the table, got: ${tableText(tbody)}`);
}]);

// batch151: refreshStatus checked its ticket right after /api/status and then
// went on to await renderDevices + renderSystem. Two consequences, both real:
// a superseded refresh still issued a /api/system request, and renderSystem
// itself painted with no ticket at all - so two overlapping host-tile refreshes
// could land out of order and leave the OLD cpu/throughput on screen. The
// dashboard is the only page that repaints on a timer, so this repeats forever
// while the operator watches it.
cases.push(['the host tiles obey the ordering rule too', async () => {
  const hc = nodeFor('#host-cards');
  systemPayload.proc = { cpu_percent: 11, ws_bytes: 1048576, virt_bytes: 1048576, cores: 4 };
  deferredPaths.add('/api/system');
  const older = sandbox.renderSystem();       // request #1: held back
  deferredPaths.delete('/api/system');

  systemPayload.proc = { cpu_percent: 22, ws_bytes: 1048576, virt_bytes: 1048576, cores: 4 };
  await sandbox.renderSystem();               // request #2
  ok(tableText(hc).includes('22.0%'), 'the fresh render must show the new cpu');

  releaseDeferred('/api/system');             // request #1 arrives last
  await older;
  ok(!tableText(hc).includes('11.0%'),
     `a stale /api/system must not repaint the host tiles, got: ${tableText(hc)}`);
}]);

cases.push(['a superseded dashboard refresh stops before the host tiles', async () => {
  // #1 passes its own /api/status gate, then stalls inside renderDevices.
  // refreshStatus awaits /api/status first, so the held /api/clients request is
  // only issued a few microtasks later - flush them before releasing.
  statusPayload.stats.rx_frames = 501;
  deferredPaths.add('/api/clients');
  const stale = sandbox.refreshStatus();
  await flush();
  ok(deferredResponses.has('/api/clients'),
     'the superseded refresh never asked for the client list');
  deferredPaths.delete('/api/clients');

  // #2 runs to completion while #1 is still waiting for /api/clients.
  statusPayload.stats.rx_frames = 502;
  await sandbox.refreshStatus();

  const before = requests.filter((r) => r.path === '/api/system').length;
  releaseDeferred('/api/clients');
  await stale;
  const after = requests.filter((r) => r.path === '/api/system').length;
  ok(after === before,
     `a superseded refresh must not fetch /api/system (before=${before}, after=${after})`);
}]);

// batch152: /api/status used to nest "bridge" inside "dhcp6", so st.bridge came
// back undefined and the Bridge page rendered five blank rows. The fix is on
// the server (the object is top level again); this case pins the CONSUMER half
// so a future frontend edit cannot quietly start reading the nested shape.
cases.push(['the bridge page reads a top-level bridge object', async () => {
  statusPayload.bridge = { enabled: true, upstream: 'eth0', downstream: 'eth1',
                           mac_count: 3, state: 'running' };
  await sandbox.loadBridge();
  eq(nodeFor('#br-state').textContent, 'running', 'bridge state row');
  ok(nodeFor('#br-enabled').textContent.length > 0, 'the enabled row must be filled');
  eq(nodeFor('#br-up').textContent, 'eth0', 'upstream row');
  eq(nodeFor('#br-down').textContent, 'eth1', 'downstream row');
  eq(nodeFor('#br-maccount').textContent, '3', 'mac count row');

  delete statusPayload.bridge;
  statusPayload.dhcp6 = { bridge: { enabled: true, upstream: 'n0',
                                    downstream: 'n1', mac_count: 9,
                                    state: 'listening' } };
  await sandbox.loadBridge();
  eq(nodeFor('#br-state').textContent, '', 'a nested bridge must not feed the page');
  eq(nodeFor('#br-up').textContent, '', 'nested upstream must not be shown');
}]);

cases.push(['the bridge page shows the failure reason the native banner shows', async () => {
  // P247: when the bridge halts (port vanished / read error) the native UI
  // swaps its banner text to LocalizeBridgeError(bridge_error) (app.cpp:912-914).
  // The Web console rendered only the bare state word, so an operator had to
  // guess WHY forwarding stopped. /api/status.bridge now carries `error`; this
  // pins the consumer half so the row cannot go back to being unfed.
  statusPayload.bridge = {
    enabled: true, upstream: 'eth0', downstream: 'eth1',
    mac_count: 0, state: 'failed',
    error: 'bridge port disappeared',
  };
  await sandbox.loadBridge();
  eq(nodeFor('#br-state').textContent, 'failed', 'state row');
  eq(nodeFor('#br-error').textContent, 'bridge port disappeared',
     'the failure reason must be shown');

  // Healthy: an empty reason must render blank, never "undefined"/"null".
  statusPayload.bridge = {
    enabled: true, upstream: 'eth0', downstream: 'eth1',
    mac_count: 3, state: 'running', error: '',
  };
  await sandbox.loadBridge();
  eq(nodeFor('#br-error').textContent, '', 'a healthy bridge has no reason');
}]);

cases.push(['the bridge page shows every diagnostic the native bridge page shows', async () => {
  // P220: the native bridge page surfaces three counters a bridge operator
  // needs when traffic stops flowing - frames lost in transit (dropped_frames),
  // MAC-table evictions and neighbour-table refusals. The Web console's bridge
  // table stopped at state/enabled/upstream/downstream/mac_count, so the same
  // outage read differently in the two consoles and these three left no trace.
  statusPayload.bridge = {
    enabled: true, upstream: 'eth0', downstream: 'eth1',
    mac_count: 3, state: 'running',
    dropped_frames: 7, mac_evictions: 2, neighbor_rejections: 1,
  };
  await sandbox.loadBridge();
  const fmt = (n) => String(vm.runInContext('fmt(' + n + ')', context));
  eq(nodeFor('#br-dropped').textContent, fmt(7),
     'the bridge page must show dropped frames');
  eq(nodeFor('#br-macev').textContent, fmt(2),
     'the bridge page must show MAC-table evictions');
  eq(nodeFor('#br-neighborrej').textContent, fmt(1),
     'the bridge page must show neighbour-table refusals');

  // Older /api/status without the counters must degrade to blank, never NaN.
  statusPayload.bridge = {
    enabled: false, upstream: '', downstream: '',
    mac_count: 0, state: 'stopped',
  };
  await sandbox.loadBridge();
  eq(nodeFor('#br-dropped').textContent, '', 'no dropped_frames key must stay blank');
  eq(nodeFor('#br-macev').textContent, '', 'no mac_evictions key must stay blank');
}]);

cases.push(['the bridge page shows the MAC table capacity the native page shows', async () => {
  // P234: the native bridge page carries a CONFIGURATION row beside the live
  // count - "MAC table size" (bridge_page.cpp:87/133, from
  // config.bridge.mac_table_size). The Web console had only the live entry
  // count, so an operator could not tell "the table is full" from "the table is
  // configured small": 3 entries out of 4096 and 3 out of 8 read identically.
  // /api/config has published bridge.mac_table_size since batch38; /api/status
  // carried neither it nor any reader.
  const fmt = (n) => String(vm.runInContext('fmt(' + n + ')', context));
  statusPayload.bridge = {
    enabled: true, upstream: 'eth0', downstream: 'eth1',
    mac_count: 3, state: 'running', table_size: 8,
  };
  await sandbox.loadBridge();
  eq(nodeFor('#br-tablesize').textContent, fmt(8),
     'the bridge page must show the configured MAC table capacity');

  // An absent table_size (older /api/status) must stay blank, never NaN.
  statusPayload.bridge = {
    enabled: false, upstream: '', downstream: '',
    mac_count: 0, state: 'stopped',
  };
  await sandbox.loadBridge();
  eq(nodeFor('#br-tablesize').textContent, '',
     'a missing table_size key must stay blank, got: ' +
       JSON.stringify(nodeFor('#br-tablesize').textContent));
}]);

// batch153: the console page is the one page that repaints every 3 s WHILE the
// operator is looking at it. Assigning textContent replaces the text node, and
// a replaced node takes the operator's selection with it - so selecting a log
// line to copy was impossible: the next poll wiped it. The snapshot is also up
// to 2000 lines, and re-running layout for unchanged text is pure waste.
cases.push(['the console is not repainted when the snapshot did not change', async () => {
  consoleText = 'line one\nline two';
  const out = nodeFor('#cl-out');
  await sandbox.loadConsole();
  eq(out.textContent, 'line one\nline two', 'the first load paints the log');
  const afterFirst = out.__writes;
  ok(afterFirst > 0, 'the first load must write the snapshot');

  // The 3 s poll: the ring did not grow, so the visible text is identical.
  await sandbox.loadConsole();
  eq(out.__writes, afterFirst,
     'an identical snapshot must not be rewritten (that would destroy the selection)');

  // A new line really must appear, so the guard cannot be "never repaint".
  consoleText = 'line one\nline two\nline three';
  await sandbox.loadConsole();
  ok(out.__writes > afterFirst, 'a changed snapshot must be repainted');
  ok(out.textContent.includes('line three'), `the new line must appear, got: ${out.textContent}`);

  // An empty ring still has to show the placeholder - and must update when the
  // ring goes from empty to non-empty and back.
  consoleText = '';
  await sandbox.loadConsole();
  eq(out.textContent, sandbox.t('cl.empty'), 'an empty ring shows the placeholder');
  const afterEmpty = out.__writes;
  await sandbox.loadConsole();
  eq(out.__writes, afterEmpty, 'the placeholder is not rewritten either');
}]);
cases.push(['the console page names the lines the ring buffer evicted', async () => {
  // P227: batch126 made /api/console report `dropped` because evicted log lines
  // are a silent loss, and the native console page shows it. The Web console
  // read only `text`, so an operator looking at a truncated log had no idea it
  // was truncated.
  let consoleDropped = 3;
  const realPayload = payloadFor('/api/console');
  const originalStub = sandbox.fetch;
  // Re-stub just this path with the dropped field; other paths unchanged.
  const prevPayloadFor = null;
  void prevPayloadFor;
  const baseFetch = sandbox.fetch;
  sandbox.fetch = async (p, o) => {
    const r = await baseFetch(p, o);
    if (String(p) === '/api/console' && r && typeof r.json === 'function') {
      return {
        ok: r.ok, status: r.status,
        async json() { return { text: consoleText, count: 1, available: true, dropped: consoleDropped }; },
        async text() { return JSON.stringify({ text: consoleText, dropped: consoleDropped }); },
      };
    }
    return r;
  };
  try {
    consoleText = 'line one';
    vm.runInContext('renderTicket.clear();', context);
    await sandbox.loadConsole();
    const hint = nodeFor('#cl-dropped');
    ok(hint != null, 'the console page must expose a dropped-lines element');
    const fmt = (n) => String(vm.runInContext('fmt(' + n + ')', context));
    eq(hint.textContent.indexOf(fmt(3)) >= 0, true,
       'the dropped count must be visible, got: ' + JSON.stringify(hint.textContent));

    consoleDropped = 0;
    vm.runInContext('renderTicket.clear();', context);
    await sandbox.loadConsole();
    eq(hint.textContent, '', 'no drops must leave the line blank');
  } finally {
    sandbox.fetch = originalStub;
    void realPayload;
  }
}]);

// batch154: the "Devices" table is the one place the Web UI and the native UI
// show the same data with the same three controls, and the labels promise the
// same meaning ("all/lan/wan, rate/up/down/activity, asc/desc"). The activity
// key is `last_seen_s`, which the API defines as SECONDS SINCE the last packet
// - an AGE. The native page maps it to (0xFFFFFFFF - age) so that "larger" is
// "more recent" and the default Descending list leads with the busiest client.
// The Web page sorted by the raw age, so Descending led with the client that
// had been silent the longest: the same three controls produced the opposite
// list, and the operator's "who is active right now" question got the wrong
// answer first.
cases.push(['device sorting means the same thing as the native page', async () => {
  const tbody = nodeFor('#dev-table tbody');
  nodeFor('#dev-scope').value = 'all';
  const mk = (n, seen, up, down) => ({
    ip: `10.0.0.${n}`, mac: `AA:AA:AA:AA:AA:0${n}`,
    up_bps: up, down_bps: down, last_seen_s: seen, lan: true,
  });
  // seen: 1 = active a second ago, 300 = silent for five minutes.
  clientList = [mk(1, 300, 0, 0), mk(2, 1, 0, 0), mk(3, 60, 0, 0)];

  const order = async (sort, dir) => {
    nodeFor('#dev-sort').value = sort;
    nodeFor('#dev-dir').value = dir;
    await sandbox.renderDevices();
    const text = tableText(tbody);
    return [1, 2, 3]
      .map((n) => ({ n, at: text.indexOf(`10.0.0.${n}`) }))
      .sort((a, b) => a.at - b.at)
      .map((x) => x.n);
  };

  // Descending activity = most recently active first (matches the native page).
  eq(await order('seen', 'desc'), [2, 3, 1], 'desc = most recently active first');
  // Ascending = the quietest last-seen first.
  eq(await order('seen', 'asc'), [1, 3, 2], 'asc = least recently active first');

  // The other keys are "bigger value = busier", so desc must lead with the
  // largest. This pins the fix to the ONE inverted key instead of flipping
  // the whole comparator.
  clientList = [mk(1, 5, 100, 0), mk(2, 5, 900, 0), mk(3, 5, 400, 0)];
  eq(await order('up', 'desc'), [2, 3, 1], 'desc = most upload first');
  eq(await order('up', 'asc'), [1, 3, 2], 'asc = least upload first');
}]);
// batch154: clicking a nav link runs the loader TWICE. The click handler
// activates the page immediately, and then the browser's default action
// changes location.hash, which fires hashchange, which activates the SAME page
// again - so every navigation issued its request burst twice (for the
// dashboard: two /api/status + two /api/clients + two /api/system, one of the
// pairs always thrown away as stale by the render tickets). The harness records
// listeners now, so this is a red/green case instead of a browser-only hunch.
cases.push(['one nav click activates a page exactly once', async () => {
  const navEl = nodeFor('#nav');
  ok(Array.isArray(navEl.__on.click) && navEl.__on.click.length > 0,
     'the nav click handler must be registered');
  ok(Array.isArray(windowListeners.hashchange) && windowListeners.hashchange.length > 0,
     'the hashchange handler must be registered');

  const click = (hash) => {
    const anchor = { hash, closest: () => anchor };
    for (const fn of navEl.__on.click) fn({ target: anchor });
  };
  const hashchange = () => { for (const fn of windowListeners.hashchange) fn(); };
  const count = (path) => requests.filter((r) => r.path === path).length;

  // (1) Navigate to a page we are NOT on: the click handler runs while
  // location.hash is still the old value, then the default action moves it and
  // hashchange fires. The loader must run once in total.
  sandbox.location.hash = '#dashboard';
  const before = count('/api/portmap');
  click('#portmap');
  sandbox.location.hash = '#portmap';   // the default action
  hashchange();
  eq(count('/api/portmap') - before, 1, 'a navigation must load the page once, not twice');

  // (2) Clicking the page we are ALREADY on produces no hashchange at all, so
  // the click handler is the only thing that can serve it - exactly once.
  const beforeSame = count('/api/portmap');
  click('#portmap');
  eq(count('/api/portmap') - beforeSame, 1, 're-clicking the active page refreshes it once');
}]);
// batch154 (same class as the nav click): a language switch re-rendered the
// dashboard TWICE - `applyI18n` special-cased the dashboard with refreshStatus()
// and then called load(), which for the dashboard IS refreshStatus. Startup was
// worse: applyI18n did both of those and then activate() loaded the dashboard a
// third time. Three identical bursts on boot, two on every language switch.
cases.push(['a page is loaded once per activation, not once per code path', async () => {
  const count = (path) => requests.filter((r) => r.path === path).length;

  // Boot: exactly one dashboard burst.
  eq(startupRequests.filter((r) => r.path === '/api/status').length, 1, 'boot loads /api/status once');
  eq(startupRequests.filter((r) => r.path === '/api/clients').length, 1, 'boot loads /api/clients once');
  eq(startupRequests.filter((r) => r.path === '/api/system').length, 1, 'boot loads /api/system once');

  // Language switch while the dashboard is showing.
  sandbox.location.hash = '#dashboard';
  const before = count('/api/status');
  sandbox.applyI18n();
  await flush();
  await flush();
  eq(count('/api/status') - before, 1, 'a language switch reloads the page once');
}]);
// batch155: the dashboard poll had no in-flight guard, while the 3 s live-page
// poll did. That asymmetry is backwards: the dashboard is the HEAVIER loader
// (three sequential requests: /api/status -> /api/clients -> /api/system), and
// each request may burn the server's full 5 s IO budget. Against a slow or
// wedged listener one refresh can therefore take 15 s, during which the 2 s
// timer fires seven more times - eight overlapping chains, up to 24 requests
// queued behind a server that has TWO connection workers. The page slows the
// very server it is polling. A tick that lands while the previous refresh is
// still running must be skipped, and the poll must resume on the next tick.
cases.push(['a non-JSON error page is shown as a translated sentence, not raw markup', async () => {
  // A proxy/nginx 502 answers with an HTML page; api() reads .text(), JSON.parse
  // fails, and the old code threw the whole markup as the message - the operator
  // saw "<!DOCTYPE HTML>...Error code 404" in the toast (seen in a live capture).
  const html = '<!DOCTYPE HTML><html><body><h1>Error response</h1><p>Error code 502</p></body></html>';
  rawErrorPaths.set('/api/ratelimit', { status: 502, body: html });
  try {
    setForm('AA:BB:CC:00:00:01', 1000, 1000);
    await sandbox.addRateLimit();
    const box = nodeFor('#toast');
    const last = box.children.length ? box.children[box.children.length - 1].textContent : '';
    ok(!/<!DOCTYPE|<html|Error code|Error response/i.test(last),
       `raw markup must never reach the toast (got: ${last.slice(0, 90)})`);
    ok(last.length > 0, 'the failure must still surface as a message');
  } finally {
    rawErrorPaths.delete('/api/ratelimit');
  }
}]);
cases.push(['background tab idles both polls instead of hammering the server', async () => {
  const dash = intervals.filter((x) => x.ms === 2000);
  const live = intervals.filter((x) => x.ms === 3000);
  eq(dash.length, 1, 'exactly one 2 s dashboard poll must be registered');
  eq(live.length, 1, 'exactly one 3 s live-page poll must be registered');
  const statusCount = () => requests.filter((r) => r.path === '/api/status').length;
  nodeFor('#page-dashboard').hidden = false;
  const before = statusCount();
  sandbox.document.hidden = true;
  try {
    dash[0].fn();
    live[0].fn();
    await flush();
    eq(statusCount() - before, 0,
       'a hidden tab must not fire the 2 s dashboard poll (server has only two workers)');
  } finally {
    sandbox.document.hidden = false;
  }
}]);
cases.push(['the dashboard poll does not stack up when a refresh is slow', async () => {
  const poll = intervals.filter((x) => x.ms === 2000);
  eq(poll.length, 1, 'exactly one 2 s dashboard poll must be registered');
  const tick = poll[0].fn;
  const statusCount = () => requests.filter((r) => r.path === '/api/status').length;

  // The listener is slow: /api/status stays unanswered across several ticks.
  nodeFor('#page-dashboard').hidden = false;
  deferredPaths.add('/api/status');
  const before = statusCount();
  tick();
  await flush();
  eq(statusCount() - before, 1, 'the first tick must issue one request');
  tick();
  tick();
  tick();
  await flush();
  eq(statusCount() - before, 1,
     'ticks that land while a refresh is in flight must be dropped, not queued');

  // Let it finish. The guard must clear, or the dashboard would freeze forever.
  releaseDeferred('/api/status');
  await flush();
  await flush();
  deferredPaths.delete('/api/status');
  const afterFinish = statusCount();
  tick();
  await flush();
  ok(statusCount() > afterFinish,
     `the poll must resume after the slow refresh completes (before=${afterFinish}, after=${statusCount()})`);
}]);
// batch155: "Sort by" and the LAN/All filter are pure client-side operations on
// data the page already holds - yet each change re-fetched /api/clients. The
// table therefore waited for a round-trip before it re-ordered, and when the
// link failed the dropdown REPLACED the visible table with "network error",
// throwing away rows the page had in memory. Two assertions: a local repaint
// works with no network at all, and a real load still reports its failure.
cases.push(['filter and sort repaint from memory, without the network', async () => {
  const tbody = nodeFor('#dev-table tbody');
  nodeFor('#dev-scope').value = 'all';
  nodeFor('#dev-sort').value = 'rate';
  nodeFor('#dev-dir').value = 'desc';
  clientList = [
    { ip: '10.0.0.1', mac: 'AA:AA:AA:AA:AA:01', up_bps: 10, down_bps: 0, last_seen_s: 5, lan: true },
    { ip: '10.0.0.2', mac: 'AA:AA:AA:AA:AA:02', up_bps: 900, down_bps: 0, last_seen_s: 5, lan: true },
  ];
  await sandbox.renderDevices();
  ok(tableText(tbody).includes('10.0.0.1'), 'the initial load must paint both rows');

  // The link is down from here on.
  const realFetch = sandbox.fetch;
  sandbox.fetch = async () => { throw new Error('offline'); };
  try {
    nodeFor('#dev-sort').value = 'up';
    nodeFor('#dev-dir').value = 'desc';
    sandbox.resortDevices();
    // The repaint must be SYNCHRONOUS. Flush first, so an implementation that
    // quietly re-fetched in the background would have landed its answer (or its
    // error row) before the assertions look - otherwise "it still shows rows"
    // is true only because the request has not resolved yet (a fake test).
    await flush();
    await flush();

    const shown = tableText(tbody);
    ok(shown.includes('10.0.0.1') && shown.includes('10.0.0.2'),
       `a sort change must keep the rows already on screen, got: ${shown}`);
    ok(shown.indexOf('10.0.0.2') < shown.indexOf('10.0.0.1'),
       `the new order must be applied locally (most upload first), got: ${shown}`);

    // Negative control: a real load still surfaces the failure, so the cache
    // cannot be silently papering over a dead link.
    await sandbox.renderDevices();
    const errCell = firstCell(tbody);

    ok(errCell && errCell.getAttribute('colspan') === '6',
       `a real load must still report the failure, got: ${tableText(tbody)}`);
  } finally {
    sandbox.fetch = realFetch;
  }
}]);
// batch156: the devices table is rebuilt from scratch on EVERY 2 s poll, and
// the neighbour table it mirrors holds up to 4096 entries - so each tick threw
// away and recreated up to 4096 <tr> elements (six cells each). Worse than the
// cost: replacing the rows also throws away the operator's text selection, so
// an IP or MAC in that table could never be selected long enough to copy. The
// table must be reconciled instead: same row identity in the same order means
// only the cells whose text actually changed get rewritten.
cases.push(['a poll repaint only rewrites the cells that changed', async () => {
  const tbody = nodeFor('#dev-table tbody');
  nodeFor('#dev-scope').value = 'all';
  nodeFor('#dev-sort').value = 'rate';
  nodeFor('#dev-dir').value = 'desc';
  clientList = [
    { ip: '10.1.0.1', mac: 'BB:BB:BB:BB:BB:01', up_bps: 900, down_bps: 0, last_seen_s: 5, lan: true },
    { ip: '10.1.0.2', mac: 'BB:BB:BB:BB:BB:02', up_bps: 100, down_bps: 0, last_seen_s: 9, lan: true },
  ];
  await sandbox.renderDevices();
  eq(tbody.children.length, 2, 'two device rows');
  const row0 = tbody.children[0];
  const ipCell = row0.children[0];
  const seenCell = row0.children[4];
  ok(ipCell.textContent === '10.1.0.1', `first row must be the busier client, got ${ipCell.textContent}`);
  const ipWrites = ipCell.__writes;
  const seenWrites = seenCell.__writes;

  // Next tick: only the "seen" age advanced; nothing else in the table changed.
  clientList[0].last_seen_s = 6;
  await sandbox.renderDevices();
  ok(tbody.children[0] === row0, 'the row element must be REUSED, not recreated');
  eq(tbody.children[0].children[0].__writes, ipWrites,
     'an unchanged cell must not be rewritten (that is what kills the selection)');
  ok(tbody.children[0].children[4].__writes > seenWrites,
     'the cell that changed must be rewritten');
  eq(tbody.children[0].children[4].textContent, sandbox.fmtFixedTime(6), 'the new age is painted');

  // A device leaves: the row set changed, so the body must be rebuilt and the
  // remaining row must be correct (not "patched" into the old shape).
  clientList = [clientList[1]];
  await sandbox.renderDevices();
  eq(tbody.children.length, 1, 'one device row after the removal');
  eq(tbody.children[0].children[1].textContent, 'BB:BB:BB:BB:BB:02', 'the surviving device is shown');

  // Empty list: the placeholder must span the table and carry the empty text.
  clientList = [];
  await sandbox.renderDevices();
  eq(tbody.children.length, 1, 'an empty list still renders one placeholder row');
  eq(tbody.children[0].children[0].getAttribute('colspan'), '6', 'the placeholder spans every column');
  eq(tbody.children[0].children[0].textContent, sandbox.t('dev.empty'), 'the placeholder text');
}]);
// The lease page repaints every 3 s while it is visible, and the cell that
// usually changes is "expires". It uses the same reconciler, but with no
// placeholder text: an empty lease list must leave the body EMPTY, not gain a
// one-cell row that would render as a stray bordered line.
cases.push(['lease tables reconcile and an empty list leaves no stray row', async () => {
  leaseList = [{ mac: 'AA:BB:CC:DD:EE:99', ip: '192.168.1.99', expires_in_s: 60,
                 is_static: false, hostname: 'h' }];
  lease6List = [];
  bind4List = [];
  bind6List = [];
  await sandbox.loadLeases();
  const tbody = nodeFor('#le-table tbody');
  eq(tbody.children.length, 1, 'one lease row');
  const row = tbody.children[0];
  const macWrites = row.children[0].__writes;
  const expWrites = row.children[2].__writes;

  leaseList[0].expires_in_s = 50;   // only the expiry cell changes
  await sandbox.loadLeases();
  ok(tbody.children[0] === row, 'the lease row element must be reused');
  eq(tbody.children[0].children[0].__writes, macWrites, 'the unchanged MAC cell must not be rewritten');
  ok(tbody.children[0].children[2].__writes > expWrites, 'the expiry cell must be rewritten');

  leaseList = [];
  await sandbox.loadLeases();
  eq(tbody.children.length, 0, 'an empty lease list must leave no row at all');
}]);
// batch157: both dashboard tile rows were rebuilt wholesale on every 2 s poll
// (`innerHTML = ...`), 9 tiles plus 7 host tiles. Same two costs as the tables:
// every element recreated each tick, and the operator's selection destroyed -
// on the dashboard the gateway IP is the one value people actually copy.
cases.push(['the dashboard tiles are patched, not rebuilt', async () => {
  statusPayload.gateway = { ip: '192.168.50.1', ipv6: false };
  statusPayload.stats = { rx_frames: 1, tx_frames: 2, tcp_accepted: 3 };
  systemPayload.proc = { cpu_percent: 5, ws_bytes: 2097152, virt_bytes: 3145728, cores: 4 };
  systemPayload.throughput = { up_bps: 0, down_bps: 0 };
  systemPayload.uptime_s = 30;

  const statusCards = nodeFor('#cards');
  const hostCards = nodeFor('#host-cards');
  await sandbox.refreshStatus();
  // P231: the adapter tile was added to this same list, so the fixed count moved
  // from 9 to 10. The tile is appended AFTER the counters (before the dataplane
  // error tile), so index 0 is still the gateway.
  // P252: ARP and ICMP reply tiles were added (two counters that were published
  // and rendered nowhere), so the fixed count moved from 11 to 13.
  // P265: the DHCP runtime tile (dhcp_active / dhcp6_active) was added, so the
  // fixed count moves from 13 to 14.
  eq(statusCards.children.length, 14, 'fourteen status tiles (P265: + DHCP runtime state)');
  eq(hostCards.children.length, 7, 'seven host tiles');

  const gwCard = statusCards.children[0];
  const gwKey = gwCard.children[0];
  const gwVal = gwCard.children[1];
  const gwValSpan = gwVal.children[0];
  eq(gwValSpan.textContent.trim(), '192.168.50.1', 'the gateway tile shows the address');
  const gwWrites = gwValSpan.__writes;

  // Next tick: a counter moved, nothing else.
  statusPayload.stats.rx_frames = 42;
  systemPayload.proc.cpu_percent = 6;
  await sandbox.refreshStatus();
  ok(statusCards.children[0] === gwCard, 'the tile element must be REUSED');
  eq(statusCards.children[0].children[1].children[0].__writes, gwWrites,
     'an unchanged tile value must not be rewritten (that is what kills the selection)');
  eq(statusCards.children[0].children[1].children[0].textContent.trim(), '192.168.50.1',
     'the address is still correct after the patch');
  // The counters that DID change are updated.
  ok(statusCards.children[2].children[1].children[0].textContent.includes('42'),
     `the RX tile must show the new count, got: ${statusCards.children[2].children[1].children[0].textContent}`);
  ok(hostCards.children[4].children[1].children[0].textContent.includes('6.0%'),
     `the CPU tile must show the new value, got: ${hostCards.children[4].children[1].children[0].textContent}`);

  // A tile that gains/loses the live-traffic cue keeps its element but changes
  // class; when traffic starts, the cue must actually appear.
  systemPayload.throughput = { up_bps: 2048, down_bps: 0 };
  await sandbox.refreshStatus();
  ok(hostCards.children[2].className.includes('spd'), 'the up tile must gain the live cue');
  ok(!hostCards.children[3].className.includes('spd'), 'the idle down tile must not have it');

  // fmtRate() already appends a per-second unit ("B/s", "KiB/s", ...), so a
  // hint that also says "per second" would read "2.0 KiB/s per second".
  const ratePer = vm.runInContext('t("rate.per")', context);
  for (const idx of [2, 3]) {
    const hint = hostCards.children[idx].children[1].children[1].textContent;
    ok(hint.indexOf(ratePer) < 0,
       `the rate tile hint must not repeat "${ratePer}", got: ${hint}`);
  }

  // The error branch still replaces the host tiles with a single message.
  const realFetch = sandbox.fetch;
  sandbox.fetch = async (p, o) => {
    if (String(p) === '/api/system') {
      return { ok: false, status: 500, async json() { return {}; }, async text() { return 'x'; } };
    }
    return realFetch(p, o);
  };
  try {
    await sandbox.renderSystem();
  } finally {
    sandbox.fetch = realFetch;
  }
  eq(hostCards.children.length, 1, 'the error state collapses the host tiles to one message');
  eq(hostCards.children[0].children[1].children[0].textContent, sandbox.t('err.network'),
     'the error message is shown');
}]);
// batch158: the settings form has NO client-side validation. A numeric field is
// read with Number(raw), so a typo ("8o" for "80") becomes NaN; JSON.stringify
// turns NaN into null and the WHOLE config is rejected by the server with the
// generic "invalid configuration rejected" - which names no field, so the
// operator has to guess among twenty inputs. Worse, the save looked like it was
// attempted: a request went out and nothing on the form pointed at the culprit.
cases.push(['a non-numeric setting is refused before it is sent', async () => {
  configPayload = SERVER_CONFIG;
  resetSettingsForm();
  await sandbox.loadSettings();
  const postCount = () => requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').length;

  nodeFor('#set-workers').__focused = false;
  const before = postCount();
  nodeFor('#set-workers').value = '8o';        // a typo, not a number
  await sandbox.saveSettings();
  eq(postCount(), before,
     'an unparseable number must not be posted (NaN would serialise as null)');
  // The exact English sentence, deliberately NOT built from t(): if the key is
  // missing, t() returns the key itself and a self-referential assertion would
  // stay green while the operator reads "set.badnumWorkers". Read the LAST
  // toast (earlier cases leave their own messages in the queue).
  const box = nodeFor('#toast');
  const lastToast = box.children.length
    ? box.children[box.children.length - 1].textContent : '';
  eq(lastToast, 'not a number: Workers',
     'the message must be translated AND name the offending field');
  ok(nodeFor('#set-workers').__focused === true,
     'the offending field must take focus so the operator sees where to fix it');

  // Overflow is the same corruption with a different spelling: "1e999" parses
  // to Infinity, and JSON.stringify(Infinity) is ALSO null. A check that only
  // rejects NaN would let this one through.
  const beforeOverflow = postCount();
  nodeFor('#set-workers').value = '1e999';
  await sandbox.saveSettings();
  eq(postCount(), beforeOverflow, 'an overflow must not be posted either');

  // The form must stay usable: a valid value saves, and it is posted as a
  // NUMBER (the backend loader is strictly typed).
  nodeFor('#set-workers').value = '8';
  await sandbox.saveSettings();
  eq(postCount(), before + 1, 'a valid draft must still post');
  const posted = requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').pop();
  eq(JSON.parse(posted.body).perf.workers, 8, 'the valid value is posted as a number');

  // batch163: clearing a field whose floor is above zero is NOT "unset" - the
  // 0 it would post is rejected by the loader (perf.workers must be in [1, 8]),
  // so it is refused locally like any other bad value. vlan.id is the one field
  // where 0 is a real value (untagged), and it must still save empty.
  nodeFor('#set-workers').value = '';
  await sandbox.saveSettings();
  eq(postCount(), before + 1, 'an empty field with a floor above zero must not post');
  nodeFor('#set-workers').value = '8';   // restore, so only vlan is under test
  nodeFor('#set-vlan').value = '';
  await sandbox.saveSettings();
  eq(postCount(), before + 2, 'vlan.id may be cleared (0 = untagged)');
}]);
// batch163: batch158 refused a field whose text is not a number, but checked
// only FINITENESS - never the RANGE the backend enforces. `workers = 99` is a
// perfectly finite number, so it was posted, the loader rejected the whole
// config, and the operator got the generic "invalid configuration rejected"
// naming none of the twenty inputs. The same held for a web port of 80 (below
// the documented 1024 floor), a VLAN id of 9999, a lease of 99999 hours, a
// prefix length of 128 - all silently turned into "the server refused
// everything", with the caret left nowhere.
//
// Bounds below are the ones src/core/config.cpp actually enforces, so the check
// cannot drift into refusing values the backend accepts.
cases.push(['an out-of-range setting is refused locally and names the field', async () => {
  configPayload = SERVER_CONFIG;
  resetSettingsForm();
  await sandbox.loadSettings();
  const postCount = () => requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').length;
  // The toast queue merges an identical consecutive message into "<text> xN"
  // (a real feature: two identical errors must not stack). Strip that counter so
  // the assertion reads the MESSAGE, which is what this case is about.
  const lastToast = () => {
    const box = nodeFor('#toast');
    const raw = box.children.length ? box.children[box.children.length - 1].textContent : '';
    return raw.replace(/ x\d+$/, '');
  };

  // (field id, bad value, expected toast) - each is out of range but finite.
  const cases = [
    ['#set-workers', '99', 'out of range: Workers'],
    ['#set-workers', '0', 'out of range: Workers'],
    ['#set-webport', '80', 'out of range: Web port'],
    ['#set-vlan', '9999', 'out of range: VLAN id'],
    ['#set-dhcp-lease', '99999', 'out of range: Lease (hours)'],
    ['#set-ipv6-prefix', '128', 'out of range: Prefix length'],
    ['#set-ipv6-ra', '0', 'out of range: RA lifetime (s)'],
    ['#set-bridge-macs', '0', 'out of range: MAC table size'],
    ['#set-maxconns', '0', 'out of range: Max connections'],
  ];
  for (const [id, value, expected] of cases) {
    resetSettingsForm();
    // force=true: a plain reload preserves a dirty draft, so the previous
    // iteration's bad value would survive into this one.
    await sandbox.loadSettings(true);
    nodeFor(id).__focused = false;
    const before = postCount();
    nodeFor(id).value = value;
    await sandbox.saveSettings();
    eq(postCount(), before, `${id}="${value}" must not be posted - the loader would reject the whole config`);
    eq(lastToast(), expected, `the message must name ${id} and say it is out of range`);
    ok(nodeFor(id).__focused === true, `${id} must take focus`);
  }

  // The boundary values the backend DOES accept must still save - otherwise the
  // local check is stricter than the server and blocks legal configurations.
  const boundaries = [
    ['#set-workers', '8'], ['#set-webport', '1024'], ['#set-vlan', '4094'],
    ['#set-dhcp-lease', '8760'], ['#set-ipv6-prefix', '64'],
    ['#set-ipv6-ra', '65535'], ['#set-bridge-macs', '65536'],
    ['#set-maxconns', '1048576'],
  ];
  for (const [id, value] of boundaries) {
    resetSettingsForm();
    await sandbox.loadSettings(true);
    const before = postCount();
    nodeFor(id).value = value;
    await sandbox.saveSettings();
    eq(postCount(), before + 1, `${id}="${value}" is legal and must still be posted`);
  }

  // A FRACTION is refused as "not a number": ReadInteger rejects 64.9
  // ("must be a whole number"), so posting it would fail the whole config.
  // Without this case the integer guard could be deleted and every other
  // assertion would still pass.
  resetSettingsForm();
  await sandbox.loadSettings(true);
  const beforeFrac = postCount();
  nodeFor('#set-ipv6-prefix').value = '64.9';
  await sandbox.saveSettings();
  eq(postCount(), beforeFrac, 'a fractional value must not be posted');
  eq(lastToast(), 'not a number: Prefix length',
     'a fraction is refused as "not a number" and names the field');

  // vlan.id = 0 is the documented "untagged" case, not an out-of-range value.
  resetSettingsForm();
  await sandbox.loadSettings(true);
  const beforeZero = postCount();
  nodeFor('#set-vlan').value = '0';
  await sandbox.saveSettings();
  eq(postCount(), beforeZero + 1, 'vlan id 0 means "off" and must remain saveable');
  // "Saveable" has to mean the request the server ACCEPTS, not merely that a
  // request left the page. src/core/config.cpp:800 pins vlan.id to [1, 4094]
  // with kMinVlanId = 1, so an explicit 0 is rejected while an ABSENT id means
  // "VLAN off". The save path deletes it for exactly that reason; if it ever
  // sends the 0 through, the whole configuration is refused and the operator
  // sees a generic failure.
  const zeroBody = JSON.parse(requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').pop().body);
  eq(zeroBody.vlan === undefined || zeroBody.vlan.id === undefined, true,
     'vlan id 0 must be sent as an ABSENT id (0 fails kMinVlanId = 1)');
}]);
// batch159: the two CRUD forms had the same unguarded numeric coercion the
// settings form had (batch158), but here it was worse than a bad error message.
//   * rate limit: `+value || 0` turns NaN into 0, and 0 means UNLIMITED. So a
//     typo in "Kbps up" posted a rule whose uplink cap is off, the server
//     accepted it (0 is a legal number), and the console reported success - the
//     cap the operator believes is in force silently is not.
//   * port mapping: NaN serialises to null, the server reads that as "field
//     absent", and answers "ports must be non-zero" - which sends the operator
//     looking for a zero instead of at the field they mistyped.
cases.push(['the CRUD forms refuse an unparseable port or Kbps value', async () => {
  const posts = (path) => requests.filter(
    (r) => r.method === 'POST' && r.path === path).length;

  // --- rate limit: a bad uplink must not become "unlimited" ---
  nodeFor('#page-ratelimit').hidden = false;
  nodeFor('#rl-mac').value = 'AA:BB:CC:DD:EE:77';
  nodeFor('#rl-up').value = '8o';        // typo for 80
  nodeFor('#rl-down').value = '100';
  const rlBefore = posts('/api/ratelimit');
  await sandbox.addRateLimit();
  eq(posts('/api/ratelimit'), rlBefore,
     'a non-numeric Kbps must not be posted (it would become 0 = unlimited)');
  const box = nodeFor('#toast');
  const rlToast = box.children.length ? box.children[box.children.length - 1].textContent : '';
  eq(rlToast, 'not a number: Uplink Kbps',
     'the message must be translated AND name the offending field');

  // A fractional value is not a valid integer either, and must be refused
  // rather than truncated by the server into "field absent".
  nodeFor('#rl-up').value = '80.5';
  await sandbox.addRateLimit();
  eq(posts('/api/ratelimit'), rlBefore, 'a fractional Kbps must not be posted');

  // A legal value still goes through, as an integer.
  nodeFor('#rl-up').value = '80';
  await sandbox.addRateLimit();
  eq(posts('/api/ratelimit'), rlBefore + 1, 'a valid rate limit must still post');
  const rlBody = JSON.parse(requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/ratelimit').pop().body);
  eq(rlBody.uplink_kbps, 80, 'the uplink is posted as a number');

  // --- port mapping: a bad port must be rejected locally ---
  nodeFor('#page-portmap').hidden = false;
  nodeFor('#pm-proto').value = 'tcp';
  nodeFor('#pm-wan').value = '8080';
  nodeFor('#pm-lanip').value = '192.168.0.50';
  nodeFor('#pm-lanport').value = '9o';   // typo for 90
  const pmBefore = posts('/api/portmap');
  await sandbox.addMapping();
  eq(posts('/api/portmap'), pmBefore,
     'a non-numeric port must not be posted');
  const pmToast = box.children.length ? box.children[box.children.length - 1].textContent : '';
  eq(pmToast, 'not a number: LAN port',
     'the message must be translated AND name the offending field');

  // Out of range is still refused, with the range stated.
  nodeFor('#pm-lanport').value = '70000';
  await sandbox.addMapping();
  eq(posts('/api/portmap'), pmBefore, 'an out-of-range port must not be posted');
  const rangeToast = box.children.length ? box.children[box.children.length - 1].textContent : '';
  eq(rangeToast, 'out of range: LAN port',
     'the range message must name the field and the problem');

  // P299: the toast names the field, but a screen reader has no way to connect
  // that announcement to the control. The toast is a live region, so it is READ
  // - and then it expires after 2.6 s. Focus moves to the field (rejectField
  // does that), but the field itself says nothing about being invalid, so a
  // non-visual user who tabs back later has no record of which input was
  // refused. aria-invalid is the field's own statement that its value is not
  // acceptable, and it must survive as long as the value does.
  eq(nodeFor('#pm-lanport').getAttribute('aria-invalid'), 'true',
     'a refused field must carry aria-invalid="true", got: ' +
     JSON.stringify(nodeFor('#pm-lanport').getAttribute('aria-invalid')));
  eq(nodeFor('#pm-wan').getAttribute('aria-invalid'), null,
     'a field that was not refused must not be marked invalid');
  // P299: the rate-limit field was refused EARLIER in this case and is still a
  // different field, so marking the port must retire its stale mark. Only one
  // field is the current offender; two red inputs would tell the operator to go
  // fix a value nothing is complaining about.
  eq(nodeFor('#rl-up').getAttribute('aria-invalid'), null,
     'a refusal on another field must retire the previous mark, got: ' +
     JSON.stringify(nodeFor('#rl-up').getAttribute('aria-invalid')));

  // P299 reverse direction: the refusal describes the OLD value, so editing the
  // field retires it. Without this the mark would outlive the problem and the
  // operator would be told a corrected field is still wrong.
  {
    const field = nodeFor('#pm-lanport');
    const listeners = (field.__on && field.__on.input) || [];
    ok(listeners.length > 0,
       'the refused field must carry an input listener that clears the mark');
    for (const fn of listeners) fn({ target: field });
    eq(field.getAttribute('aria-invalid'), null,
       'editing the field must clear aria-invalid, got: ' +
       JSON.stringify(field.getAttribute('aria-invalid')));
  }

  // A legal mapping still posts, and the ports are numbers.
  nodeFor('#pm-lanport').value = '90';
  await sandbox.addMapping();
  eq(posts('/api/portmap'), pmBefore + 1, 'a valid mapping must still post');
  const pmBody = JSON.parse(requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/portmap').pop().body);
  eq(pmBody.wan_port, 8080, 'the WAN port is posted as a number');
  eq(pmBody.lan_port, 90, 'the LAN port is posted as a number');
}]);

// batch212: readUintField() maps an EMPTY box to {ok:true, value:0} whenever
// min<=0, and both rate-limit fields pass min=0. Zero is a legal cap in this
// backend but it means UNLIMITED in that direction (batch159's own comment on
// addRateLimit: "0 means UNLIMITED in that direction"). The console then
// reports "Limit applied" while the direction the operator left blank is
// throttled by nothing. Note the two failure shapes differ, so both are driven:
//   * BOTH boxes blank -> the page posts {0,0} -> the server answers 400
//     (web_api.cpp:2284 "at least one direction > 0") -> a baffling error.
//   * ONE box blank    -> the page posts e.g. {100,0} -> the server ACCEPTS it,
//     and that direction silently becomes unlimited.
// The existing case only covered a TYPO, which batch159 fixed. A blank field is
// the same silent zero with a different spelling and was never exercised.
cases.push(['a blank rate-limit Kbps is refused, not silently sent as 0', async () => {
  const rlPosts = () => requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/ratelimit');
  nodeFor('#page-ratelimit').hidden = false;
  nodeFor('#rl-mac').value = 'AA:BB:CC:DD:EE:88';

  // --- ONE box blank: the shape the server would accept ---
  nodeFor('#rl-up').value = '';
  nodeFor('#rl-down').value = '100';
  const before = rlPosts().length;
  await sandbox.addRateLimit();
  eq(rlPosts().length, before,
     'a blank uplink must not be posted as 0 - 0 means UNLIMITED in that direction');
  const box = nodeFor('#toast');
  const lastToast = box.children.length
    ? box.children[box.children.length - 1].textContent : '';
  eq(lastToast, 'not a number: Uplink Kbps',
     'the message must be translated AND name the blank field');

  // The downlink is a separate readUintField call on the same blank branch.
  nodeFor('#rl-up').value = '100';
  nodeFor('#rl-down').value = '';
  await sandbox.addRateLimit();
  eq(rlPosts().length, before, 'a blank downlink must not be posted either');
  const downToast = box.children.length
    ? box.children[box.children.length - 1].textContent : '';
  eq(downToast, 'not a number: Downlink Kbps',
     'the downlink must be named, not the uplink');

  // --- BOTH blank: the shape the server rejects with a message that names
  // neither field, so it must be caught here too (the first read refuses).
  nodeFor('#rl-up').value = '';
  nodeFor('#rl-down').value = '';
  await sandbox.addRateLimit();
  eq(rlPosts().length, before, 'two blank boxes must not reach the server at all');

  // --- An explicit 0 IS how one says "no limit" for a direction, and it must
  // keep working: this is the behaviour the blank branch was written to allow,
  // the mistake was conflating "not filled in" with "deliberately zero".
  nodeFor('#rl-up').value = '0';
  nodeFor('#rl-down').value = '100';
  await sandbox.addRateLimit();
  eq(rlPosts().length, before + 1, 'an explicit 0 must still post');
  const posted = JSON.parse(rlPosts().pop().body);
  eq(posted.uplink_kbps, 0, 'an explicit 0 is posted as the number 0');
  eq(posted.downlink_kbps, 100, 'the filled direction is posted as a number');
}]);

// batch213: the four lease reads use Promise.allSettled so one failing endpoint
// cannot discard the other three answers (batch200). The GOOD half of that is
// covered. The FAILING half was not: value() returns [] for a rejected read,
// and fillRows passes [] straight to paintTable - so a single transient 500
// ERASES that one table's rows while the page keeps polling every 3 s. Before
// batch200 a throw skipped every remaining table, which is what the comment
// describes; the modern failure mode is different and nobody looked at it.
cases.push(['a failed lease read keeps its rows instead of blanking the table', async () => {
  leaseList = [{ mac: 'AA:BB:CC:DD:EE:21', ip: '192.168.9.21', expires_in_s: 60, is_static: false, hostname: 'keepv4' }];
  lease6List = [{ duid: '00:03:00:01:aa:09', iaid: 1, ip: 'fd00::21', expires_in_s: 60, is_static: false, hostname: 'keepv6' }];
  bind4List = [{ mac: 'AA:BB:CC:DD:EE:22', ip: '192.168.9.22', hostname: 'keepb4' }];
  bind6List = [{ duid: '00:03:00:01:aa:0b', iaid: 1, ip: 'fd00::22', hostname: 'keepb6' }];
  await sandbox.loadLeases();
  const t4 = nodeFor('#le-table tbody');
  const t6 = nodeFor('#le-v6 tbody');
  const b4 = nodeFor('#le-bind tbody');
  const b6 = nodeFor('#le-bind6 tbody');
  ok(t4.textContent.includes('192.168.9.21'), 'setup: v4 lease row is painted');
  ok(t6.textContent.includes('fd00::21'), 'setup: v6 lease row is painted');

  // Only the v4 lease endpoint fails. The other three still answer.
  deferredPaths.add('/api/dhcp/leases');
  let done;
  try {
    done = sandbox.loadLeases();
    await flush();
  } finally {
    deferredPaths.delete('/api/dhcp/leases');
    releaseDeferredError('/api/dhcp/leases');
  }
  await done;
  // A transient failure is not evidence that the lease table is empty. Wiping
  // it tells the operator every lease vanished, and the 3 s poll will not put
  // them back until the endpoint recovers - long enough to act on bad data.
  ok(t4.textContent.includes('192.168.9.21'),
     'a failed v4 lease read must keep the last known rows, got: ' + t4.textContent);
  // The three reads that DID answer must still repaint normally - the point of
  // allSettled is that one failure does not block the others.
  ok(t6.textContent.includes('fd00::21'), 'the healthy v6 table keeps rendering');
  ok(b4.textContent.includes('192.168.9.22'), 'the healthy v4 binding table keeps rendering');
  ok(b6.textContent.includes('fd00::22'), 'the healthy v6 binding table keeps rendering');

  // Each of the four tables is its own fillRowsIfKnown call, so each needs its
  // own failure probe: wiring only one of them leaves the other three blanking
  // on a transient error while this case would stay green.
  const failOne = async (path) => {
    deferredPaths.add(path);
    let d;
    try {
      d = sandbox.loadLeases();
      await flush();
    } finally {
      deferredPaths.delete(path);
      releaseDeferredError(path);
    }
    await d;
  };
  await failOne('/api/dhcp6/leases');
  ok(t6.textContent.includes('fd00::21'),
     'a failed v6 lease read must keep the last known rows, got: ' + t6.textContent);
  await failOne('/api/dhcp/bindings');
  ok(b4.textContent.includes('192.168.9.22'),
     'a failed v4 binding read must keep the last known rows, got: ' + b4.textContent);
  await failOne('/api/dhcp6/bindings');
  ok(b6.textContent.includes('fd00::22'),
     'a failed v6 binding read must keep the last known rows, got: ' + b6.textContent);
  // ...and the healthy three must still be repainted by those same loads.
  ok(t4.textContent.includes('192.168.9.21'), 'the healthy v4 lease table still renders');
}]);

// batch214: the dashboard's "Clients" tile reads window.__clientCount, and when
// that cache is empty it fetches /api/clients itself. The catch turned ANY
// failure into clientCount = 0, so the tile confidently reported "0 clients" -
// a server that is restarting, an auth hiccup, a dropped connection - while the
// dashboard re-polls every 2 s. That is the same class as batch213: a failure
// rendered as a concrete value. "I do not know" must not look like "zero".
//
// The distinction that must survive: a well-formed answer that is NOT a list
// really does mean the count is unusable, and batch189 deliberately renders 0
// for it (the server answered; its answer is garbage). Only the rejected call
// is unknown.
cases.push(['a failed client count reads as unknown, not as zero clients', async () => {
  // Make the dashboard ask: no device render has populated the cache.
  vm.runInContext('window.__clientCount = null;', context);
  deferredPaths.add('/api/clients');
  let done;
  try {
    done = sandbox.renderSystem();
    await flush();
  } finally {
    deferredPaths.delete('/api/clients');
    releaseDeferredError('/api/clients');
  }
  await done;
  const cards = nodeFor('#host-cards');
  const text = cards.textContent;
  const clientsLabel = vm.runInContext('t("dash.clients")', context);
  // The tile must still exist (the other six readings are fine), but it must
  // not claim a count it never obtained.
  ok(text.includes(clientsLabel), 'the clients tile is still rendered, got: ' + text);
  ok(!new RegExp(clientsLabel + '\\s*0(?!\\d)').test(text),
     'a failed client read must not be painted as 0 clients, got: ' + text);
  // The unknown marker must be the translated one, not a bare dash or blank.
  ok(text.includes(vm.runInContext('t("dash.unknown")', context)),
     'the tile must say the count is unknown, got: ' + text);

  // Control: a NON-LIST answer is a real answer, and batch189 renders 0 for it.
  // If the fix above accidentally treats that as unknown too, this breaks.
  clientList = { not: 'a list' };
  vm.runInContext('window.__clientCount = null;', context);
  await sandbox.renderSystem();
  const text2 = nodeFor('#host-cards').textContent;
  ok(new RegExp(clientsLabel + '\\s*0(?!\\d)').test(text2),
     'a non-list clients payload is still a real answer and reads as 0, got: ' + text2);
}]);

// batch215: paintTable() decides whether to rebuild by comparing row KEYS and
// the row count - not the cell count. The patch path assumes the existing <tr>
// already has a <td> for every cell and silently skips when it does not
// (`if (td && ...)`). So if one payload for the same key carries fewer or more
// columns than the last, the table keeps the old cell layout and the extra
// values are dropped without a word. A server that gained or lost a column
// (or a list whose rows are ragged) renders a table that does not match its
// data, and every later poll keeps it that way because the keys still match.
cases.push(['a row that changes its cell count is rebuilt, not silently truncated', async () => {
  const tbody = nodeFor('#le-table tbody');
  // First paint: two cells under the key.
  sandbox.fillRows('le-table', [{ mac: 'AA:BB:CC:DD:EE:31', ip: '192.168.7.31' }],
                   (r) => [r.mac, r.ip]);
  eq(tbody.children.length, 1, 'setup: one row is painted');
  eq(tbody.children[0].children.length, 2, 'setup: the row has two cells');
  // Same key, but now three cells. A key-only comparison says "nothing to do",
  // the patch path finds no third <td>, and the third value vanishes.
  sandbox.fillRows('le-table', [{ mac: 'AA:BB:CC:DD:EE:31', ip: '192.168.7.31', hostname: 'grew' }],
                   (r) => [r.mac, r.ip, r.hostname]);
  eq(tbody.children[0].children.length, 3,
     'a row that gained a cell must render it, got cells: ' + tbody.children[0].children.length);
  ok(tbody.children[0].textContent.includes('grew'),
     'the new value must be visible, got: ' + tbody.children[0].textContent);
  // And the other direction: a row that shrinks must not keep a stale cell.
  sandbox.fillRows('le-table', [{ mac: 'AA:BB:CC:DD:EE:31', ip: '192.168.7.31' }],
                   (r) => [r.mac, r.ip]);
  eq(tbody.children[0].children.length, 2,
     'a row that lost a cell must drop it, got cells: ' + tbody.children[0].children.length);
  ok(!tbody.children[0].textContent.includes('grew'),
     'the dropped value must disappear, got: ' + tbody.children[0].textContent);

  // batch215: the column count is remembered between repaints, so a shape
  // change must still be noticed AFTER a normal patch has run. Without this,
  // recording the wrong width once would make every later change invisible.
  sandbox.fillRows('le-table', [{ mac: 'AA:BB:CC:DD:EE:41', ip: '10.0.0.41' }],
                   (r) => [r.mac, r.ip]);
  eq(tbody.children[0].children.length, 2, 'setup: two cells again');
  // A pure content patch: same key, same width, different text.
  sandbox.fillRows('le-table', [{ mac: 'AA:BB:CC:DD:EE:41', ip: '10.0.0.99' }],
                   (r) => [r.mac, r.ip]);
  ok(tbody.children[0].textContent.includes('10.0.0.99'), 'setup: the patch path ran');
  eq(tbody.children[0].children.length, 2, 'setup: still two cells');
  // NOW change the width - the remembered count came from the patch path.
  sandbox.fillRows('le-table', [{ mac: 'AA:BB:CC:DD:EE:41', ip: '10.0.0.99', hostname: 'afterpatch' }],
                   (r) => [r.mac, r.ip, r.hostname]);
  eq(tbody.children[0].children.length, 3,
     'a width change AFTER a patch must still rebuild, got cells: ' + tbody.children[0].children.length);
  ok(tbody.children[0].textContent.includes('afterpatch'),
     'the new value must be visible after a patch, got: ' + tbody.children[0].textContent);

  // A ragged list (rows with different widths) must not be patched into the
  // first row's shape: the extra cells would silently vanish.
  sandbox.fillRows('le-table',
                   [{ mac: 'AA:BB:CC:DD:EE:51', ip: '10.0.0.51' }],
                   (r) => [r.mac, r.ip]);
  sandbox.fillRows('le-table',
                   [{ mac: 'AA:BB:CC:DD:EE:51', ip: '10.0.0.51', hostname: 'wide' },
                    { mac: 'AA:BB:CC:DD:EE:52', ip: '10.0.0.52' }],
                   (r) => (r.hostname ? [r.mac, r.ip, r.hostname] : [r.mac, r.ip]));
  eq(tbody.children.length, 2, 'setup: two rows');
  eq(tbody.children[0].children.length, 3,
     'a ragged first row must keep its three cells, got: ' + tbody.children[0].children.length);
  eq(tbody.children[1].children.length, 2,
     'a ragged second row must keep its two cells, got: ' + tbody.children[1].children.length);

  // The ragged case above is painted onto a DIFFERENT key set, so it rebuilds
  // for that reason alone and never reaches the width comparison. Re-paint the
  // SAME ragged list: the keys match and the first row's width is unchanged,
  // so only the per-row width check can keep the patch path from writing two
  // cells into the three-cell second row and leaving a stale third <td>.
  sandbox.fillRows('le-table',
                   [{ mac: 'AA:BB:CC:DD:EE:51', ip: '10.0.0.51', hostname: 'wide' },
                    { mac: 'AA:BB:CC:DD:EE:52', ip: '10.0.0.52' }],
                   (r) => (r.hostname ? [r.mac, r.ip, r.hostname] : [r.mac, r.ip]));
  eq(tbody.children.length, 2, 'setup: same two rows');
  // Second paint of the SAME ragged list: now the keys and the first row's
  // width both match, so only the per-row width check keeps the patch path
  // from writing two cells into the three-cell row and leaving a stale <td>.
  sandbox.fillRows('le-table',
                   [{ mac: 'AA:BB:CC:DD:EE:51', ip: '10.0.0.51', hostname: 'wide' },
                    { mac: 'AA:BB:CC:DD:EE:52', ip: '10.0.0.52' }],
                   (r) => (r.hostname ? [r.mac, r.ip, r.hostname] : [r.mac, r.ip]));
  eq(tbody.children.length, 2, 'still two rows after the repeat');
  eq(tbody.children[1].children.length, 2,
     'a re-painted ragged second row must not keep a stale cell, got: ' + tbody.children[1].children.length);
  ok(!tbody.children[1].textContent.includes('wide'),
     'the narrow row must not inherit the wide row value, got: ' + tbody.children[1].textContent);

  // The decisive ragged case: the SECOND row gains a cell while the FIRST row
  // keeps its width, so `cols` and every key are unchanged. Only the per-row
  // width check can stop the patch path: without it the new third cell of row 2
  // finds no <td> to write and is dropped, and the table silently shows one
  // column fewer than the data.
  sandbox.fillRows('le-table',
                   [{ mac: 'AA:BB:CC:DD:EE:61', ip: '10.0.1.61', hostname: 'r1' },
                    { mac: 'AA:BB:CC:DD:EE:62', ip: '10.0.1.62' }],
                   (r) => (r.hostname ? [r.mac, r.ip, r.hostname] : [r.mac, r.ip]));
  eq(tbody.children.length, 2, 'setup: two rows, widths 3 and 2');
  eq(tbody.children[1].children.length, 2, 'setup: row 2 has two cells');
  sandbox.fillRows('le-table',
                   [{ mac: 'AA:BB:CC:DD:EE:61', ip: '10.0.1.61', hostname: 'r1' },
                    { mac: 'AA:BB:CC:DD:EE:62', ip: '10.0.1.62', hostname: 'grew2' }],
                   (r) => (r.hostname ? [r.mac, r.ip, r.hostname] : [r.mac, r.ip]));
  eq(tbody.children[1].children.length, 3,
     'a second row that gained a cell must render it, got: ' + tbody.children[1].children.length);
  ok(tbody.children[1].textContent.includes('grew2'),
     'the new second-row value must be visible, got: ' + tbody.children[1].textContent);
}]);

// batch216: filterLangs() emptied #langsel and recreated every <option> on each
// input event - typing "japan" built the list five times, about 2300 elements
// created and thrown away. batch164 already established the rule for the toast
// queue: rebuild only what changed, keep the nodes that stay. The cost here is
// not just CPU: the dropdown's open state, its scroll offset and any keyboard
// focus inside it belong to those nodes, so they are thrown away too.
//
// The check is element IDENTITY: filter twice from a full list narrowing one
// character at a time, and an <option> that survives both filters must be the
// SAME node (its textContent write counter only grows). A rebuild makes a new
// node whose counter restarts at 1.
cases.push(['the language filter reuses the options it keeps', async () => {
  const sel = nodeFor('#langsel');
  const filter = nodeFor('#lang-filter');
  filter.value = '';
  sandbox.filterLangs();
  const full = sel.children.length;
  ok(full > 100, 'setup: the full list is populated, got ' + full);
  // Filter by LANGUAGE CODE. The option labels are endonyms ("日本語"), so an
  // English word like "japan" matches nothing but the pinned current language;
  // the value is what the filter also matches on (index.html filterLangs).
  const target = sel.children.find((o) => o.value === 'ja');
  ok(!!target, 'setup: the Japanese option exists by code');
  const targetText = target.textContent;
  const beforeWrites = target.__writes;
  filter.value = 'j';
  sandbox.filterLangs();
  const kept = sel.children.filter((o) => o.value === 'ja');
  eq(kept.length, 1, 'the pinned/filtered list still holds exactly one Japanese option');
  ok(kept[0] === target,
     'an option that survives the filter must be the SAME element, not a rebuilt one');
  // Reconcile must leave an unchanged label alone: the element survived AND its
  // text was not rewritten (a rebuild would have made a node with __writes = 1).
  eq(kept[0].__writes, beforeWrites,
     'an unchanged label must not be rewritten, got writes: ' + kept[0].__writes);
  eq(kept[0].textContent, targetText, 'the surviving option keeps its label');
  filter.value = '';
  sandbox.filterLangs();
  eq(sel.children.length, full, 'clearing the filter restores the whole list');
  // The options that were REMOVED by the filter are re-created when the filter
  // clears, and each must come back with its own label - a reconcile that only
  // restores the value leaves 460 blank rows in the picker.
  const back = sel.children.filter((o) => o.value === 'ja');
  eq(back.length, 1, 'the Japanese option is back exactly once');
  ok(back[0].textContent.length > 0,
     'a re-created option must carry its label, got: ' + JSON.stringify(back[0].textContent));
  eq(back[0].textContent, targetText, 'the re-created option has the same label as before');
  // Every option must have a non-empty label, not just the one we tracked.
  const blank = Array.from(sel.children).filter((o) => !o.textContent);
  eq(blank.length, 0, 'no option may come back unlabelled, got ' + blank.length);
}]);

// batch217: paintTable() keeps a record of what it last painted, keyed by the
// tbody element. That record can outlive the DOM it describes: the page is a
// single document, but the body can be replaced under the painter (an error
// paint, a language switch that rebuilds, or any other writer). If the record
// were trusted blindly the patcher would write into rows that no longer exist
// and the table would stay half-empty. The comparison must therefore consult
// the DOM's current CHILD COUNT as well as the remembered keys - a stale
// record with a matching key list must still rebuild when the body is empty.
cases.push(['paintTable rebuilds when the remembered record outlives its DOM', async () => {
  const tbody = nodeFor('#le-table tbody');
  sandbox.fillRows('le-table', [{ mac: 'AA:BB:CC:DD:EE:71', ip: '10.9.0.71' }],
                   (r) => [r.mac, r.ip]);
  eq(tbody.children.length, 1, 'setup: one row');
  // Wipe the body WITHOUT telling the painter. This is what an external writer
  // or a replaced element looks like to paintTable.
  tbody.textContent = '';
  eq(tbody.children.length, 0, 'setup: the body is now empty');
  // Same keys as the remembered record. The patch path would index into
  // tbody.children[0] and throw (or, worse, write nothing).
  sandbox.fillRows('le-table', [{ mac: 'AA:BB:CC:DD:EE:71', ip: '10.9.0.71' }],
                   (r) => [r.mac, r.ip]);
  eq(tbody.children.length, 1, 'the row must come back, got ' + tbody.children.length);
  ok(tbody.children[0] && tbody.children[0].textContent.includes('10.9.0.71'),
     'the rebuilt row must carry the data, got: ' + (tbody.children[0] && tbody.children[0].textContent));
  // And the reverse order: a record that says "empty" while the DOM holds rows
  // (another writer added something) must not be treated as nothing to do.
  sandbox.fillRows('le-table', [], (r) => [r.mac]);
  eq(tbody.children.length, 0, 'setup: emptied through the painter');
  const stray = document.createElement('tr');
  stray.appendChild(document.createElement('td'));
  tbody.appendChild(stray);
  sandbox.fillRows('le-table', [], (r) => [r.mac]);
  eq(tbody.children.length, 0, 'a stray row must be cleared by the next paint, got ' + tbody.children.length);
}]);

// batch219: the port-mapping form validates the two PORTS strictly (a typo, a
// fraction and an out-of-range value are all refused locally and named), but
// the LAN address beside them is sent exactly as typed. The backend rejects a
// non-dotted-quad with 400 "invalid ip address" (web_api.cpp:2021-2026), so the
// operator's typo comes back as a generic failure with an English server string
// and no field name - the same class batch159 fixed for the ports, left
// unfinished for the address in the middle of the same form.
cases.push(['an unparseable LAN address is refused and named, like the ports', async () => {
  const posts = () => requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/portmap').length;
  nodeFor('#page-portmap').hidden = false;
  nodeFor('#pm-proto').value = 'tcp';
  nodeFor('#pm-wan').value = '8080';
  nodeFor('#pm-lanport').value = '90';
  const box = nodeFor('#toast');
  const last = () => (box.children.length ? box.children[box.children.length - 1].textContent : '');

  // The stubbed server accepts everything (see the CRUD case), so "was it
  // posted" is the only observation that can distinguish a local refusal from
  // the generic server error.
  const bad = ['', 'not-an-ip', '192.168.0', '192.168.0.999', '192.168.0.1.5', '192.168.0.1a', '-1.2.3.4', '1.2.3.4.5.6'];
  for (const value of bad) {
    const before = posts();
    nodeFor('#pm-lanip').value = value;
    await sandbox.addMapping();
    eq(posts(), before,
       'an unusable LAN address must be refused before the wire, got ' + JSON.stringify(value));
    // A refusal must NAME the field: "add failed" leaves the operator hunting
    // through four inputs.
    const want = vm.runInContext('t("set.badnum") + t("pm.lanip")', context);
    // The toast queue collapses identical messages into one entry whose text
    // gains a " xN" repeat counter, so strip that suffix before comparing:
    // what matters is that the refusal NAMES the field, not how many times the
    // same sentence has been raised.
    const got = last().replace(/ x[0-9]+$/, '');
    eq(got, want,
       'the message must name the LAN address field, got: ' + JSON.stringify(last()) + ' for ' + JSON.stringify(value));
  }

  // Leading zeros are LEGAL to the backend (ParseIpv4, config.cpp:2219-2249;
  // batch140 relies on it), so the front-end must not refuse them - it is a
  // guard, not a second, stricter contract.
  const zeroBefore = posts();
  nodeFor('#pm-lanip').value = '192.168.001.050';
  await sandbox.addMapping();
  eq(posts(), zeroBefore + 1, 'a leading-zero octet is legal and must post');
  const zeroSent = JSON.parse(requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/portmap').pop().body);
  eq(zeroSent.lan_ip, '192.168.001.050', 'the legal spelling is posted as typed (the server canonicalises)');
  // Surrounding whitespace is not part of an address: the box trims it (every
  // other field in this file is read with .trim()), and the trimmed value is
  // what must be posted - an untrimmed one would be refused by the server for
  // a reason the operator cannot see.
  nodeFor('#pm-wan').value = '8080';
  nodeFor('#pm-lanport').value = '90';
  const trimBefore = posts();
  nodeFor('#pm-lanip').value = '  192.168.0.60  ';
  await sandbox.addMapping();
  eq(posts(), trimBefore + 1, 'an address with surrounding spaces must still post');
  const trimSent = JSON.parse(requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/portmap').pop().body);
  eq(trimSent.lan_ip, '192.168.0.60', 'the trimmed address is what goes on the wire, got: ' + trimSent.lan_ip);

  // A successful add CLEARS the form (batch174), so the fields must be filled
  // again before the next attempt - otherwise this control would be refusing
  // an empty WAN port and would prove nothing about the address.
  nodeFor('#pm-wan').value = '8080';
  nodeFor('#pm-lanport').value = '90';

  // A legal address still posts, and it goes out unchanged.
  const okBefore = posts();
  nodeFor('#pm-lanip').value = '192.168.0.50';
  await sandbox.addMapping();
  eq(posts(), okBefore + 1, 'a valid address must still post');
  const sent = requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/portmap').pop();
  eq(JSON.parse(sent.body).lan_ip, '192.168.0.50', 'the address is posted as typed');
}]);

// batch220: the settings form validates every NUMERIC field before sending
// (batch158/163: refuse locally, name the field, put the caret in it), but the
// ADDRESS fields go out exactly as typed. The loader rejects any of them with
// 400 "invalid configuration rejected" (config.cpp:152-155 for
// gateway.ipv4/mask, :261-273 for the dhcp pool) - one generic sentence for a
// form with twenty inputs and no indication which one is wrong. This is the
// same unfinished work batch219 fixed for the port-mapping form; here it costs
// more, because the WHOLE configuration is refused, not one rule.
cases.push(['an unparseable address in the settings form is refused and named', async () => {
  const posts = () => requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').length;
  const box = nodeFor('#toast');
  const last = () => (box.children.length
    ? box.children[box.children.length - 1].textContent : '').replace(/ x[0-9]+$/, '');

  const cases = [
    ['set-gw', 'set.gw', ['', 'nope', '192.168.0', '192.168.0.999', '300.1.1.1']],
    ['set-mask', 'set.mask', ['nope', '255.255.255', '255.255.255.256']],
    ['set-dhcp-poolstart', 'set.dhcp.poolstart', ['nope', '192.168.0']],
    ['set-dhcp-poolend', 'set.dhcp.poolend', ['nope', '1.2.3.4.5']],
  ];
  for (const [id, labelKey, bad] of cases) {
    for (const value of bad) {
      resetSettingsForm();
      configPayload = SERVER_CONFIG;
      await sandbox.loadSettings(true);
      const before = posts();
      nodeFor('#' + id).value = value;
      await sandbox.saveSettings();
      eq(posts(), before,
         id + ' = ' + JSON.stringify(value) + ' must be refused before the wire');
      eq(last(), vm.runInContext('t("set.badnum") + t("' + labelKey + '")', context),
         id + ' refusal must name the field, got: ' + JSON.stringify(last()));
    }
  }

  // P300: `required: true` in SET_FIELDS makes firstBadSettingField refuse a
  // BLANK, but the markup carried no `required` attribute - so neither the
  // screen reader nor the browser's own validation knew the field is mandatory.
  // A non-visual user was told "not a number: Gateway IPv4" only AFTER trying to
  // save, with nothing beforehand saying the box could not be left empty.
  //
  // The markup half is asserted against the source (nodeFor never parses the
  // document - same boundary as P285/P289/P297). The semantic half is derived:
  // every SET_FIELDS entry with required:true must have a matching `required`
  // attribute, and the two must not drift apart in either direction.
  {
    const markup = readFileSync(join(resolve(root), REL), 'utf8');
    const requiredFields = vm.runInContext(
      'SET_FIELDS.filter(f => f.required === true).map(f => f.id)', context);
    ok(requiredFields.length > 0,
       'the settings form must declare at least one required field');
    for (const id of requiredFields) {
      // Find the input's own tag and look for the attribute in it. A bare
      // /id="set-gw"[^>]*required/ would also match `required` inside a LATER
      // input, so the tag is bounded at its closing '>'.
      const tagRe = new RegExp('<input\\b[^>]*\\bid="' + id + '"[^>]*>');
      const tag = tagRe.exec(markup);
      ok(tag, 'the required field #' + id + ' must exist as an <input>');
      ok(/\brequired\b/.test(tag[0]),
         '#' + id + ' is required in SET_FIELDS but its <input> carries no ' +
         'required attribute, so assistive tech cannot say so: ' + tag[0]);
    }
    // Reverse: a markup `required` on a field SET_FIELDS does NOT require would
    // make the browser block a submission the app allows.
    for (const m of markup.matchAll(/<input\b[^>]*\brequired\b[^>]*>/g)) {
      const id = (/\bid="([^"]*)"/.exec(m[0]) || [])[1] || '(no id)';
      ok(requiredFields.indexOf(id) >= 0,
         '#' + id + ' carries required in the markup but not in SET_FIELDS - ' +
         'the browser would block a save the page allows');
    }
  }

  // Control: legal values still save, and each goes out as typed.
  resetSettingsForm();
  configPayload = SERVER_CONFIG;
  await sandbox.loadSettings(true);
  const okBefore = posts();
  nodeFor('#set-gw').value = '192.168.5.1';
  nodeFor('#set-mask').value = '255.255.255.0';
  // P430: the seeded pool belongs to the old subnet; a new gateway makes it
  // invalid to the loader too. Clear it so this case isolates the address.
  nodeFor('#set-dhcp-poolstart').value = '';
  nodeFor('#set-dhcp-poolend').value = '';
  await sandbox.saveSettings();
  eq(posts(), okBefore + 1, 'legal addresses must still save');
  const sent = JSON.parse(requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').pop().body);
  eq(sent.gateway.ipv4, '192.168.5.1', 'the gateway address is posted');
  eq(sent.gateway.mask, '255.255.255.0', 'the netmask is posted');

  // A LEADING-ZERO octet is legal to the loader (ParseIpv4, config.cpp:2219-
  // 2249; batch140 relies on it), so the guard must not be stricter than the
  // contract it defends - the same control batch219 needed.
  resetSettingsForm();
  configPayload = SERVER_CONFIG;
  await sandbox.loadSettings(true);
  const zeroBefore = posts();
  nodeFor('#set-gw').value = '192.168.005.001';
  // P430: the seeded pool is on the old subnet; clear it so this case
  // isolates the leading-zero spelling rule.
  nodeFor('#set-dhcp-poolstart').value = '';
  nodeFor('#set-dhcp-poolend').value = '';
  await sandbox.saveSettings();
  eq(posts(), zeroBefore + 1, 'a leading-zero octet is legal and must save');
}]);

// batch221: batch220 taught the settings form to refuse an address that is not
// a dotted quad, but two rules from the same validator are still unguarded:
//   * gateway.mask must be a CONTIGUOUS run of 1 bits (config.cpp:1099-1112:
//     "(~h & (~h + 1)) is zero exactly when h's leading 1-run has no gap").
//     255.0.255.0 parses as a dotted quad and is still refused by the loader,
//     so a per-octet range check is not enough - the whole configuration is
//     rejected with no field named.
//   * gateway.mac must parse as a MAC (config.cpp:154-155 via JsonToMac ->
//     ParseMac) and must be neither all-zero (:1089-1092) nor multicast
//     (:1093-1097). It is a plain text field today, sent exactly as typed.
cases.push(['the netmask must be a contiguous prefix and the MAC must parse', async () => {
  const posts = () => requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').length;
  const box = nodeFor('#toast');
  const last = () => (box.children.length
    ? box.children[box.children.length - 1].textContent : '').replace(/ x[0-9]+$/, '');
  const setup = async () => {
    resetSettingsForm();
    configPayload = SERVER_CONFIG;
    await sandbox.loadSettings(true);
  };

  // --- netmask: legal dotted quads that are NOT a prefix ---
  for (const value of ['255.0.255.0', '255.255.0.255', '0.255.255.255']) {
    await setup();
    const before = posts();
    nodeFor('#set-mask').value = value;
    await sandbox.saveSettings();
    eq(posts(), before, 'netmask ' + JSON.stringify(value) + ' must be refused before the wire');
    eq(last(), vm.runInContext('t("set.badnum") + t("set.mask")', context),
       'the refusal must name the netmask, got: ' + JSON.stringify(last()));
  }

  // --- MAC: unparseable, all-zero, and multicast ---
  const badMacs = ['', 'nope', '02:00:00:00:00', '02:00:00:00:00:01:02',
                   '00:00:00:00:00:00', '01:00:00:00:00:01'];
  for (const value of badMacs) {
    await setup();
    const before = posts();
    nodeFor('#set-mac').value = value;
    await sandbox.saveSettings();
    eq(posts(), before, 'MAC ' + JSON.stringify(value) + ' must be refused before the wire');
    eq(last(), vm.runInContext('t("set.badnum") + t("set.mac")', context),
       'the refusal must name the MAC, got: ' + JSON.stringify(last()));
  }

  // --- controls: legal values must still save ---
  await setup();
  const okBefore = posts();
  nodeFor('#set-mask').value = '255.255.255.0';   // /24
  nodeFor('#set-mac').value = '02:00:00:00:00:01';
  await sandbox.saveSettings();
  eq(posts(), okBefore + 1, 'a /24 mask and a unicast MAC must save');

  // A non-byte-aligned prefix is legal (config.cpp:1104-1106 says /25-/31 pass).
  await setup();
  const slashBefore = posts();
  nodeFor('#set-mask').value = '255.255.255.128';   // /25
  nodeFor('#set-mac').value = '02:00:00:00:00:01';
  // P430: the seeded pool reaches .200, outside a /25; the loader would
  // refuse it. Clear it so this case isolates the mask rule.
  nodeFor('#set-dhcp-poolstart').value = '';
  nodeFor('#set-dhcp-poolend').value = '';
  await sandbox.saveSettings();
  eq(posts(), slashBefore + 1, 'a /25 mask is a contiguous prefix and must save');

  // MAC spelling: the loader's ParseMac accepts other separators - the guard
  // must mirror it rather than insist on the colon form the UI happens to use.
  await setup();
  const dashBefore = posts();
  nodeFor('#set-mask').value = '255.255.255.0';
  nodeFor('#set-mac').value = '02-00-00-00-00-01';
  await sandbox.saveSettings();
  eq(posts(), dashBefore + 1, 'a dash-separated MAC is legal to ParseMac and must save');
}]);

// batch222: two more text fields the loader refuses outright were still sent
// exactly as typed, so one bad value killed the WHOLE save with no field named:
//   * bridge.upstream / bridge.downstream are capped at limits::kMaxAdapterBytes
//     (256; config.cpp:851-855 / :862-866) and, while bridge.enabled is true,
//     must both be non-empty and must differ (config.cpp:1316-1328).
//   * ipv6.ula_prefix must parse as an IPv6 address, optionally with a "/len"
//     suffix that matches ipv6.prefix_len (config.cpp:496-522), and when
//     ipv6.enabled is true it must additionally be a ULA (fc00::/7) whose host
//     bits past prefix_len are clear (config.cpp:1174-1202).
// The guard must never be STRICTER than the loader: an empty ULA box is legal
// (the key is simply not sent), and a blank bridge name is legal while the
// bridge is off.
cases.push(['bridge ports and the ULA prefix are checked against the loader', async () => {
  const posts = () => requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').length;
  const box = nodeFor('#toast');
  const last = () => (box.children.length
    ? box.children[box.children.length - 1].textContent : '').replace(/ x[0-9]+$/, '');
  const setup = async () => {
    resetSettingsForm();
    configPayload = SERVER_CONFIG;
    await sandbox.loadSettings(true);
  };
  const refused = async (mutate, why) => {
    await setup();
    mutate();
    const before = posts();
    await sandbox.saveSettings();
    eq(posts(), before, why + ' must be refused before the wire');
    return last();
  };

  // --- bridge: a blank name while the bridge is ON is refused by the loader ---
  let msg = await refused(() => {
    nodeFor('#set-bridge-enabled').checked = true;
    nodeFor('#set-bridge-up').value = '';
    nodeFor('#set-bridge-down').value = 'Ethernet 2';
  }, 'a blank upstream while the bridge is enabled');
  eq(msg, vm.runInContext('t("set.badnum") + t("set.bridge.up")', context),
     'the refusal must name upstream, got: ' + JSON.stringify(msg));

  msg = await refused(() => {
    nodeFor('#set-bridge-enabled').checked = true;
    nodeFor('#set-bridge-up').value = 'Ethernet 1';
    nodeFor('#set-bridge-down').value = '';
  }, 'a blank downstream while the bridge is enabled');
  eq(msg, vm.runInContext('t("set.badnum") + t("set.bridge.down")', context),
     'the refusal must name downstream, got: ' + JSON.stringify(msg));

  // Same name on both sides: config.cpp:1323-1327 refuses it.
  msg = await refused(() => {
    nodeFor('#set-bridge-enabled').checked = true;
    nodeFor('#set-bridge-up').value = 'Ethernet 1';
    nodeFor('#set-bridge-down').value = 'Ethernet 1';
  }, 'the same adapter on both bridge sides');
  // The two names being equal makes BOTH fields wrong; SET_FIELDS lists
  // upstream first, so that is the one named - the operator still sees a field,
  // and fixing it fixes the pair.
  eq(msg, vm.runInContext('t("set.badnum") + t("set.bridge.up")', context),
     'a shared bridge port must name a bridge field, got: ' + JSON.stringify(msg));

  // Over-long names are refused regardless of the enable flag (parse-time).
  const tooLong = 'X'.repeat(257);
  msg = await refused(() => {
    nodeFor('#set-bridge-enabled').checked = false;
    nodeFor('#set-bridge-up').value = tooLong;
  }, 'a 257-byte upstream with the bridge off');
  eq(msg, vm.runInContext('t("set.badnum") + t("set.bridge.up")', context),
     'an over-long upstream must be named even while the bridge is off, got: ' + JSON.stringify(msg));

  // 256 bytes is exactly the cap and is legal.
  await setup();
  const exactBefore = posts();
  nodeFor('#set-bridge-enabled').checked = false;
  nodeFor('#set-bridge-up').value = 'X'.repeat(256);
  await sandbox.saveSettings();
  eq(posts(), exactBefore + 1, 'a 256-byte upstream is at the cap and must save');

  // The adapter name carries the same parse-time cap (config.cpp:1743-1746), and
  // it is the same field kind as the bridge ports - so it gets the same guard.
  msg = await refused(() => {
    nodeFor('#set-adapter').value = 'X'.repeat(257);
  }, 'a 257-byte adapter name');
  eq(msg, vm.runInContext('t("set.badnum") + t("set.adapter")', context),
     'an over-long adapter must be named, got: ' + JSON.stringify(msg));

  // --- ULA prefix ---
  for (const value of ['not-an-ipv6', 'fdaa:0:0', 'fdaa:0:0::/x', 'fdaa:0:0::/',
                       '1:2:3:4:5:6:7:8::', 'fdaa:0:0:00000::', '1:2:3:4:5:6:7',
                       'fdaa::1::2']) {
    msg = await refused(() => {
      nodeFor('#set-ipv6-enabled').checked = false;
      nodeFor('#set-ipv6-ula').value = value;
    }, 'ULA ' + JSON.stringify(value));
    eq(msg, vm.runInContext('t("set.badnum") + t("set.ipv6.ula")', context),
       'the refusal must name the ULA prefix, got: ' + JSON.stringify(msg));
  }

  // The "/len" suffix must agree with the prefix-length field (config.cpp:515-520).
  msg = await refused(() => {
    nodeFor('#set-ipv6-enabled').checked = false;
    nodeFor('#set-ipv6-ula').value = 'fdaa:0:0::/48';
    nodeFor('#set-ipv6-prefix').value = '64';
  }, 'a /48 ULA suffix against prefix_len 64');
  eq(msg, vm.runInContext('t("set.badnum") + t("set.ipv6.ula")', context),
     'the mismatch must name the ULA prefix, got: ' + JSON.stringify(msg));

  // Enabled + zero prefix: config.cpp:1179-1182 refuses it outright.
  msg = await refused(() => {
    nodeFor('#set-ipv6-enabled').checked = true;
    nodeFor('#set-ipv6-ula').value = '::';
  }, 'an all-zero ULA while ipv6 is enabled');
  eq(msg, vm.runInContext('t("set.badnum") + t("set.ipv6.ula")', context),
     'a missing ULA must be named, got: ' + JSON.stringify(msg));

  // Enabled + a global (non-fc00::/7) address: config.cpp:1184-1188.
  msg = await refused(() => {
    nodeFor('#set-ipv6-enabled').checked = true;
    nodeFor('#set-ipv6-ula').value = '2001:db8::';
    nodeFor('#set-ipv6-prefix').value = '64';
  }, 'a non-ULA prefix while ipv6 is enabled');
  eq(msg, vm.runInContext('t("set.badnum") + t("set.ipv6.ula")', context),
     'a non-ULA prefix must be named, got: ' + JSON.stringify(msg));

  // Enabled + host bits past prefix_len: config.cpp:1192-1202. The fourth group
  // (bits 48-63) is still inside a /64, so the offending bit must sit PAST it.
  msg = await refused(() => {
    nodeFor('#set-ipv6-enabled').checked = true;
    nodeFor('#set-ipv6-ula').value = 'fdaa:0:0:0:1::';
    nodeFor('#set-ipv6-prefix').value = '64';
  }, 'a /64 ULA with host bits set');
  eq(msg, vm.runInContext('t("set.badnum") + t("set.ipv6.ula")', context),
     'host bits past the prefix length must be named, got: ' + JSON.stringify(msg));

  // The same rule with the offending bit on the RIGHT of "::". This is the shape
  // that catches a "::" that is not expanded to the full eight groups: the byte
  // array falls short, the host-bit loop reads past its end and every undefined
  // byte compares as zero, so the address would slip through.
  msg = await refused(() => {
    nodeFor('#set-ipv6-enabled').checked = true;
    nodeFor('#set-ipv6-ula').value = 'fdaa::1';
    nodeFor('#set-ipv6-prefix').value = '64';
  }, 'a /64 ULA whose "::" hides host bits on the right');
  eq(msg, vm.runInContext('t("set.badnum") + t("set.ipv6.ula")', context),
     'host bits past the prefix length must be named, got: ' + JSON.stringify(msg));

  // --- controls that must still save ---
  await setup();
  let before = posts();
  nodeFor('#set-ipv6-enabled').checked = true;
  nodeFor('#set-ipv6-ula').value = 'fdaa:0:0::';
  nodeFor('#set-ipv6-prefix').value = '64';
  nodeFor('#set-bridge-enabled').checked = true;
  nodeFor('#set-bridge-up').value = 'Ethernet 1';
  nodeFor('#set-bridge-down').value = 'Ethernet 2';
  await sandbox.saveSettings();
  eq(posts(), before + 1, 'a legal ULA plus two distinct bridge ports must save');

  // A ULA suffix whose length MATCHES prefix_len is legal (config.cpp:515-521).
  await setup();
  before = posts();
  nodeFor('#set-ipv6-enabled').checked = true;
  nodeFor('#set-ipv6-ula').value = 'fdaa:0:0::/48';
  nodeFor('#set-ipv6-prefix').value = '48';
  await sandbox.saveSettings();
  eq(posts(), before + 1, 'a /48 suffix agreeing with prefix_len 48 must save');

  // /7 is the widest ULA prefix and must pass (the /len bound is [1,64]).
  await setup();
  before = posts();
  nodeFor('#set-ipv6-enabled').checked = true;
  nodeFor('#set-ipv6-ula').value = 'fc00::';
  nodeFor('#set-ipv6-prefix').value = '7';
  await sandbox.saveSettings();
  eq(posts(), before + 1, 'fc00::/7 is the widest ULA and must save');

  // A blank ULA is NOT legal, whatever the enable flag says: setByPath writes
  // the empty string as ipv6.ula_prefix, and the loader runs ParseIpv6Address on
  // any present key - which rejects "" at config.cpp:971-973 ("addr.empty()").
  // The GET never produces a blank (an all-zero prefix formats as
  // 0000:0000:...:0000, config.cpp:2004), so a blank only appears after the
  // operator clears the box, and then the whole save would 400 without naming it.
  msg = await refused(() => {
    nodeFor('#set-ipv6-enabled').checked = false;
    nodeFor('#set-ipv6-ula').value = '';
  }, 'a blank ULA with ipv6 off');
  eq(msg, vm.runInContext('t("set.badnum") + t("set.ipv6.ula")', context),
     'a blank ULA must be named, got: ' + JSON.stringify(msg));

  // Blank bridge names with the bridge OFF are legal too.
  await setup();
  before = posts();
  nodeFor('#set-bridge-enabled').checked = false;
  nodeFor('#set-bridge-up').value = '';
  nodeFor('#set-bridge-down').value = '';
  await sandbox.saveSettings();
  eq(posts(), before + 1, 'blank bridge names with the bridge off must save');
}]);

// BUG-1: the main adapter (path "adapter") shares the isAdapter branch with the
// two bridge ports, but the "both set and different" cross-check
// (config.cpp:1501-1512) applies ONLY to bridge.upstream / bridge.downstream.
// config.adapter has just a length cap (config.cpp:1525). With the bridge on,
// the main adapter must still be free to be blank or to match a bridge port.
cases.push(['a blank main adapter is legal while the bridge is enabled', async () => {
  const posts = () => requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').length;
  resetSettingsForm();
  configPayload = SERVER_CONFIG;
  await sandbox.loadSettings(true);
  nodeFor('#set-bridge-enabled').checked = true;
  nodeFor('#set-bridge-up').value = 'Ethernet 1';
  nodeFor('#set-bridge-down').value = 'Ethernet 2';

  // The "both set" rule (config.cpp:1501-1512) applies only to the two bridge
  // names; the main adapter (path "adapter") has only a length cap. A blank
  // main adapter is a legal "not configured" state even with the bridge on.
  const before = posts();
  nodeFor('#set-adapter').value = '';
  await sandbox.saveSettings();
  eq(posts(), before + 1,
     'a blank main adapter while the bridge is enabled must save');
}]);

cases.push(['a main adapter equal to bridge.upstream is legal while bridging', async () => {
  const posts = () => requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').length;
  resetSettingsForm();
  configPayload = SERVER_CONFIG;
  await sandbox.loadSettings(true);
  nodeFor('#set-bridge-enabled').checked = true;
  nodeFor('#set-bridge-up').value = 'Ethernet 1';
  nodeFor('#set-bridge-down').value = 'Ethernet 2';

  // The "different" rule compares bridge.upstream to bridge.downstream only.
  // A main adapter equal to bridge.upstream is not a violation.
  const before = posts();
  nodeFor('#set-adapter').value = 'Ethernet 1';
  await sandbox.saveSettings();
  eq(posts(), before + 1,
     'a main adapter equal to bridge.upstream while the bridge is enabled must save');
}]);

// batch223: two free-text fields that the loader refuses outright were still
// sent exactly as typed, and a refusal there kills the WHOLE save with no field
// named:
//   * dhcp.dns is a comma-separated list of IPv4 resolvers. Every entry must
//     parse (config.cpp:326-335) and be neither unspecified (0.0.0.0, :336-338),
//     loopback 127/8 (:350-353), multicast/broadcast >=224 (:354-358), the
//     gateway itself (:359-363), nor the LAN's network/broadcast address
//     (:364-378). At most kMaxDhcpDns = 4 entries (limits.h:25, :322-325).
//   * ipv6.dhcpv6.pool_start / pool_end are FULL IPv6 addresses with no "/len"
//     suffix (config.cpp:596-616). While DHCPv6 runs they must be both set or
//     both zero (:1219-1225), ordered (:1241-1245) and inside the ULA prefix
//     (:1246-1250).
// The guard must never be STRICTER than the loader: a blank DNS list is legal
// (the key is simply written as []), and blank pool bounds are the documented
// "derive the default range" spelling.
cases.push(['DHCP DNS entries and DHCPv6 pool bounds are checked against the loader', async () => {
  const posts = () => requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').length;
  const box = nodeFor('#toast');
  const last = () => (box.children.length
    ? box.children[box.children.length - 1].textContent : '').replace(/ x[0-9]+$/, '');
  const setup = async () => {
    resetSettingsForm();
    configPayload = SERVER_CONFIG;
    await sandbox.loadSettings(true);
  };
  const refused = async (mutate, why) => {
    await setup();
    mutate();
    const before = posts();
    await sandbox.saveSettings();
    eq(posts(), before, why + ' must be refused before the wire');
    return last();
  };

  // --- dhcp.dns ---
  const dnsBlame = vm.runInContext('t("set.badnum") + t("set.dhcp.dns")', context);
  let msg = await refused(() => {
    nodeFor('#set-dhcp-dns').value = 'not-an-ip,1.1.1.1';
  }, 'a DNS list with an unparseable entry');
  eq(msg, dnsBlame, 'the refusal must name the DNS list, got: ' + JSON.stringify(msg));

  for (const bad of ['0.0.0.0', '127.0.0.1', '224.0.0.1', '255.255.255.255',
                     '192.168.0.1', '192.168.0.255', '192.168.0.0']) {
    msg = await refused(() => {
      nodeFor('#set-dhcp-dns').value = bad;
    }, 'DNS ' + JSON.stringify(bad));
    eq(msg, dnsBlame, 'DNS ' + JSON.stringify(bad) + ' must be refused and named, got: ' + JSON.stringify(msg));
  }

  // At most four resolvers (limits.h:25).
  msg = await refused(() => {
    nodeFor('#set-dhcp-dns').value = '1.1.1.1,8.8.8.8,9.9.9.9,1.0.0.1,8.8.4.4';
  }, 'five DNS entries');
  eq(msg, dnsBlame, 'too many resolvers must be refused and named, got: ' + JSON.stringify(msg));

  // The unspecified address is refused on its own (config.cpp:336-338), NOT via
  // the subnet-edge test - and on a /31 or /32 that test is deliberately exempt
  // (host_bits <= 1), so this is the only rule standing between 0.0.0.0 and the
  // wire. Without a narrow mask here the two rules are indistinguishable.
  msg = await refused(() => {
    nodeFor('#set-mask').value = '255.255.255.254';   // /31
    // P430: the configured pool (192.168.0.100) is outside a /31, so the
    // loader would refuse the pool before it ever reaches the DNS entry.
    // Clear the pool here so this case isolates the DNS rule.
    nodeFor('#set-dhcp-poolstart').value = '';
    nodeFor('#set-dhcp-poolend').value = '';
    nodeFor('#set-dhcp-dns').value = '0.0.0.0';
  }, '0.0.0.0 as a resolver on a /31');
  eq(msg, dnsBlame, '0.0.0.0 must be refused and named, got: ' + JSON.stringify(msg));

  // Exactly four is the cap and is legal; a subnet host is fine.
  await setup();
  let before = posts();
  nodeFor('#set-dhcp-dns').value = '1.1.1.1, 8.8.8.8, 9.9.9.9, 1.0.0.1';
  await sandbox.saveSettings();
  eq(posts(), before + 1, 'four distinct public resolvers must save');

  // A blank list is legal (an empty array is the server's "use the host's").
  await setup();
  before = posts();
  nodeFor('#set-dhcp-dns').value = '';
  await sandbox.saveSettings();
  eq(posts(), before + 1, 'a blank DNS list must save');

  // --- ipv6.dhcpv6 pool bounds ---
  const poolBlame = vm.runInContext('t("set.badnum") + t("set.dhcpv6.poolstart")', context);
  for (const bad of ['not-an-ipv6', 'fdaa::/64', 'fdaa:0:0:::1', '1:2:3:4:5:6:7']) {
    msg = await refused(() => {
      nodeFor('#set-ipv6-enabled').checked = true;
      nodeFor('#set-ipv6-ula').value = 'fdaa:0:0::';
      nodeFor('#set-ipv6-prefix').value = '64';
      nodeFor('#set-dhcp6-enabled').checked = true;
      nodeFor('#set-dhcp6-poolstart').value = bad;
      nodeFor('#set-dhcp6-poolend').value = 'fdaa:0:0::1fff';
    }, 'DHCPv6 pool start ' + JSON.stringify(bad));
    eq(msg, poolBlame, 'pool start ' + JSON.stringify(bad) + ' must be refused and named, got: ' + JSON.stringify(msg));
  }

  // A "/len" suffix is explicitly refused (config.cpp:606-613).
  msg = await refused(() => {
    nodeFor('#set-ipv6-enabled').checked = true;
    nodeFor('#set-ipv6-ula').value = 'fdaa:0:0::';
    nodeFor('#set-ipv6-prefix').value = '64';
    nodeFor('#set-dhcp6-enabled').checked = true;
    nodeFor('#set-dhcp6-poolstart').value = 'fdaa:0:0::1000/64';
    nodeFor('#set-dhcp6-poolend').value = 'fdaa:0:0::1fff';
  }, 'a pool bound with a prefix suffix');
  eq(msg, poolBlame, 'a pool bound with "/len" must be named, got: ' + JSON.stringify(msg));

  // Only one bound set is refused (config.cpp:1219-1225).
  msg = await refused(() => {
    nodeFor('#set-ipv6-enabled').checked = true;
    nodeFor('#set-ipv6-ula').value = 'fdaa:0:0::';
    nodeFor('#set-ipv6-prefix').value = '64';
    nodeFor('#set-dhcp6-enabled').checked = true;
    nodeFor('#set-dhcp6-poolstart').value = 'fdaa:0:0::1000';
    nodeFor('#set-dhcp6-poolend').value = '';
  }, 'a pool with only one bound set');
  eq(msg, vm.runInContext('t("set.badnum") + t("set.dhcpv6.poolend")', context),
     'the half-set pool must name the missing bound, got: ' + JSON.stringify(msg));

  // The mirror image: an empty START with a set END must blame the start box.
  // Without this direction a "start-missing" that wrongly points at pool_end
  // looks identical, because that is the answer this direction already gives.
  msg = await refused(() => {
    nodeFor('#set-ipv6-enabled').checked = true;
    nodeFor('#set-ipv6-ula').value = 'fdaa:0:0::';
    nodeFor('#set-ipv6-prefix').value = '64';
    nodeFor('#set-dhcp6-enabled').checked = true;
    nodeFor('#set-dhcp6-poolstart').value = '';
    nodeFor('#set-dhcp6-poolend').value = 'fdaa:0:0::1fff';
  }, 'a pool whose start bound is the empty half');
  eq(msg, vm.runInContext('t("set.badnum") + t("set.dhcpv6.poolstart")', context),
     'an empty pool start must name the start box, got: ' + JSON.stringify(msg));

  // Out of order (config.cpp:1241-1245).
  msg = await refused(() => {
    nodeFor('#set-ipv6-enabled').checked = true;
    nodeFor('#set-ipv6-ula').value = 'fdaa:0:0::';
    nodeFor('#set-ipv6-prefix').value = '64';
    nodeFor('#set-dhcp6-enabled').checked = true;
    nodeFor('#set-dhcp6-poolstart').value = 'fdaa:0:0::1fff';
    nodeFor('#set-dhcp6-poolend').value = 'fdaa:0:0::1000';
  }, 'a reversed DHCPv6 pool');
  eq(msg, vm.runInContext('t("set.badnum") + t("set.dhcpv6.poolend")', context),
     'a reversed pool must name the end bound, got: ' + JSON.stringify(msg));

  // Outside the advertised ULA prefix (config.cpp:1246-1250).
  msg = await refused(() => {
    nodeFor('#set-ipv6-enabled').checked = true;
    nodeFor('#set-ipv6-ula').value = 'fdaa:0:0::';
    nodeFor('#set-ipv6-prefix').value = '64';
    nodeFor('#set-dhcp6-enabled').checked = true;
    nodeFor('#set-dhcp6-poolstart').value = 'fdaa:0:1::1000';
    nodeFor('#set-dhcp6-poolend').value = 'fdaa:0:1::1fff';
  }, 'a pool outside the ULA prefix');
  eq(msg, poolBlame, 'a pool outside the prefix must be named, got: ' + JSON.stringify(msg));

  // Only the END outside the prefix: the start box is correct, so blaming it
  // would send the operator to the wrong control. A single "outside" verdict
  // cannot tell these apart, which is exactly why this direction exists.
  msg = await refused(() => {
    nodeFor('#set-ipv6-enabled').checked = true;
    nodeFor('#set-ipv6-ula').value = 'fdaa:0:0::';
    nodeFor('#set-ipv6-prefix').value = '64';
    nodeFor('#set-dhcp6-enabled').checked = true;
    nodeFor('#set-dhcp6-poolstart').value = 'fdaa:0:0::1000';
    nodeFor('#set-dhcp6-poolend').value = 'fdaa:0:1::1fff';
  }, 'a pool whose END alone is outside the ULA prefix');
  eq(msg, vm.runInContext('t("set.badnum") + t("set.dhcpv6.poolend")', context),
     'an out-of-prefix end bound must name the end box, got: ' + JSON.stringify(msg));

  // --- controls that must still save ---
  await setup();
  before = posts();
  nodeFor('#set-ipv6-enabled').checked = true;
  nodeFor('#set-ipv6-ula').value = 'fdaa:0:0::';
  nodeFor('#set-ipv6-prefix').value = '64';
  nodeFor('#set-dhcp6-enabled').checked = true;
  nodeFor('#set-dhcp6-poolstart').value = 'fdaa:0:0::1000';
  nodeFor('#set-dhcp6-poolend').value = 'fdaa:0:0::1fff';
  await sandbox.saveSettings();
  eq(posts(), before + 1, 'a pool inside the ULA prefix must save');

  // Both bounds blank is the documented default range (config.cpp:1207-1208).
  // P268: "blank" is the FORM spelling of the default, not the WIRE spelling.
  // The loader reads each present bound with ParseIpv6Address, which rejects
  // the empty string outright (config.cpp:1101-1103), so a literal "" in the
  // body is a 400 that names no field - the operator clears both boxes, the
  // save is refused, and nothing on the page says why. The default range is
  // spelled with the all-zero address (config.cpp:1349-1354 treats both-zero
  // as "derive ::1000-::1fff"). Assert the BODY, not just that a POST left:
  // "a request was sent" stays true when the request is one the server
  // refuses, which is exactly how this survived.
  await setup();
  before = posts();
  nodeFor('#set-ipv6-enabled').checked = true;
  nodeFor('#set-ipv6-ula').value = 'fdaa:0:0::';
  nodeFor('#set-ipv6-prefix').value = '64';
  nodeFor('#set-dhcp6-enabled').checked = true;
  nodeFor('#set-dhcp6-poolstart').value = '';
  nodeFor('#set-dhcp6-poolend').value = '';
  await sandbox.saveSettings();
  eq(posts(), before + 1, 'both pool bounds blank is the default range and must save');

  // P268: clearing a pool that WAS set is the case the operator actually hits.
  // The blank-boxes case above starts from a config with no pool, so the field
  // is absent and the loop skips it - the empty string never reaches the wire.
  // A pool that is configured and then cleared DOES reach it, because the key
  // is present in the loaded config.
  {
    resetSettingsForm();
    configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
    configPayload.ipv6 = {
      enabled: true,
      ula_prefix: 'fdaa:0:0::',
      prefix_len: 64,
      ra_lifetime_s: 1800,
      dhcpv6: {
        enabled: true,
        pool_start: 'fdaa:0:0::1000',
        pool_end: 'fdaa:0:0::1fff',
        lease_seconds: 3600,
        static_bindings: [],
      },
    };
    await sandbox.loadSettings(true);
    eq(nodeFor('#set-dhcp6-poolstart').value, 'fdaa:0:0::1000',
       'the configured pool start must load into its box');
    nodeFor('#set-dhcp6-poolstart').value = '';
    nodeFor('#set-dhcp6-poolend').value = '';
    const beforeClear = posts();
    await sandbox.saveSettings();
    eq(posts(), beforeClear + 1,
       'clearing a configured DHCPv6 pool must save, not be refused on the wire');
    const cleared = JSON.parse(requests.filter(
      (r) => r.method === 'POST' && r.path === '/api/config').pop().body);
    eq(cleared.ipv6.dhcpv6.pool_start, '::',
       'a cleared pool start must post the zero address');
    eq(cleared.ipv6.dhcpv6.pool_end, '::',
       'a cleared pool end must post the zero address');
  }

  // DHCPv6 off: bounds are parsed but the ordering/prefix rules do not run
  // (config.cpp:1209 gates them on the service actually running). A reversed
  // pool that the loader would accept must NOT be refused here - the guard may
  // never be stricter than the contract it is guarding.
  await setup();
  before = posts();
  nodeFor('#set-dhcp6-enabled').checked = false;
  nodeFor('#set-dhcp6-poolstart').value = 'fdaa:0:0::1fff';
  nodeFor('#set-dhcp6-poolend').value = 'fdaa:0:0::1000';
  await sandbox.saveSettings();
  eq(posts(), before + 1,
     'a reversed pool with DHCPv6 off is accepted by the loader and must save');
}]);

// `currentLang` is a top-level `let` inside the script, so it lives in the
// vm's lexical scope and is NOT a property of the sandbox object: assigning
// sandbox.currentLang silently does nothing (which would make every
// translation assertion below a no-op that always passes). Change it from
// inside the context instead.
function setScriptLang(lang) {
  vm.runInContext(`currentLang = ${JSON.stringify(lang)};`, context);
}

// batch211: detectLang() decides which language the operator wakes up to, and
// its steps are order-sensitive - the page's own comments spell out the exact
// obligations ("zh-tw must land on zh-TW, never on the zh-CN prefix
// fallback", "Traditional-script variants (hk/mo/hant) must land on zh-TW").
// None of that was executed before: every other case SETS the language rather
// than detecting it, so reordering the steps left the whole suite green.
cases.push(['detectLang honours every documented fallback in order', async () => {
  // Drive it directly with a stubbed navigator and storage.
  const detectCases = [
    // [navigator.language, saved language, expected, why]
    ['en-US', null, 'en', 'an English locale stays English'],
    ['zh-TW', null, 'zh-TW', 'an exact match wins over every prefix rule'],
    ['zh-HK', null, 'zh-TW', 'Hong Kong is Traditional script - never zh-CN'],
    ['zh-MO', null, 'zh-TW', 'Macau is Traditional script - never zh-CN'],
    ['zh-Hant', null, 'zh-TW', 'an explicit Traditional tag is never zh-CN'],
    ['zh-CN', null, 'zh-CN', 'Simplified stays Simplified'],
    ['pt-BR', null, 'pt', 'a regional variant falls back to its base language'],
    ['ja-JP', null, 'ja', 'a base match wins over the prefix sweep'],
  ['xx-YY', null, 'en', 'an unknown locale falls back to en'],
  // P294: the last fallback is a prefix sweep
  // (`k.toLowerCase().startsWith(base)`). The direction matters and is easy to
  // get wrong when reading it: the SUPPORTED key is the receiver and the
  // browser's base subtag is the argument, so "nb".startsWith("nai") is false
  // and an unknown n-locale cannot be captured. These two pin that direction -
  // written while investigating a suspected prefix bug that turned out not to
  // exist ("nan" is itself a supported language, so it is not a counterexample).
  ['nai', null, 'en', 'an unknown n-locale must not become Norwegian'],
  ['nq', null, 'en', 'a two-letter unknown n-locale must not become Norwegian'],
  // ...and the sweep must still do its job for a REAL prefix relationship: a
  // multi-subtag tag whose base IS supported.
  ['nb-NO', null, 'nb', 'nb-NO must still reach Norwegian Bokmal'],
  // batch211: a browser that reports NO language is not an unknown language -
  // it must still default to en, not to whatever the last fallback happens to be.
  [undefined, null, 'en', 'a missing navigator.language defaults to en'],
  ['', null, 'en', 'an empty navigator.language defaults to en'],
    ['ja-JP', 'de', 'de', 'a SAVED choice overrides the browser locale'],
    ['ja-JP', 'not-a-language', 'ja', 'a saved value that is not a language is ignored'],
    // P576: a crafted/stale localStorage value must not hit Object.prototype.
    ['ja-JP', 'constructor', 'ja', 'a prototype key is not a language'],
    ['ja-JP', 'toString', 'ja', 'a prototype method is not a language'],
    ['ja-JP', '__proto__', 'ja', 'the prototype itself is not a language'],
  ];
  const realNav211 = sandbox.navigator;
  try {
    for (const [nav, saved, want, why] of detectCases) {
      sandbox.navigator = { language: nav };
      if (saved === null) localStorage.removeItem('vgww_lang');
      else localStorage.setItem('vgww_lang', saved);
      const got = sandbox.detectLang();
      eq(got, want, `detectLang(${nav}, saved=${JSON.stringify(saved)}) must be ${want} - ${why}, got ${got}`);
      // The answer must be a REAL language block, not a prefix that happens to
      // look right: t() would fall back to en for an unknown code.
      const known = vm.runInContext(`Object.prototype.hasOwnProperty.call(I18N, ${JSON.stringify(got)})`, context);
      eq(known, true, `detectLang returned ${got}, which is not a language block in I18N`);
    }
  } finally {
    sandbox.navigator = realNav211;
    localStorage.removeItem('vgww_lang');
  }
}]);

// batch160: the accessible name of every control is now translated at runtime
// (`data-i18n-aria` -> aria-label). That path is only real if applyI18n sets
// it, and it must be re-applied when the language changes - a name left in the
// previous language is worse than no name for someone using a screen reader in
// their own language. The markup side (every control HAS such an attribute) is
// covered by the web_a11y gate; this case covers the runtime half on a
// representative subset.
const ariaNamed = {
  '#dev-scope': 'a11y.devscope',
  '#dev-sort': 'a11y.devsort',
  '#dev-dir': 'a11y.devdir',
  '#tk': 'a11y.token',
  '#pm-lanph': 'pm.lanph',
};
registerList('[data-i18n-aria]', Object.keys(ariaNamed).map((s) => s.slice(1)));
for (const [sel, key] of Object.entries(ariaNamed)) {
  nodeFor(sel).setAttribute('data-i18n-aria', key);
}

cases.push(['control names follow the language switch', async () => {
  try {
    setScriptLang('en');
    sandbox.applyI18n(false);
    eq(nodeFor('#dev-scope').getAttribute('aria-label'), 'Filter devices by side',
       'the device filter is named in English');
    eq(nodeFor('#tk').getAttribute('aria-label'), 'Auth token field',
       'the token field is named in English');
    // The three device controls must NOT share a name - that was the bug this
    // whole batch exists for.
    const names = ['#dev-scope', '#dev-sort', '#dev-dir']
      .map((s) => nodeFor(s).getAttribute('aria-label'));
    ok(new Set(names).size === 3,
       `the three device controls need three different names, got: ${names.join(' | ')}`);

    setScriptLang('zh-CN');
    sandbox.applyI18n(false);
    eq(nodeFor('#dev-scope').getAttribute('aria-label'), '按侧筛选设备',
       'the name is translated, not left in the previous language');
    eq(nodeFor('#pm-lanph').getAttribute('aria-label'), 'LAN 端口',
       'a name that reuses an existing label key still resolves');
  } finally {
    setScriptLang('en');
    sandbox.applyI18n(false);
  }
}]);
// batch161: every row's action button used to have the SAME name ("Delete",
// "Edit", "Unblock" x N). A screen reader then lists N identical buttons and
// the operator cannot tell which entry will be removed. The name must carry the
// row's own data, and it must be rebuilt (not cached) when the language changes
// or the data changes.
cases.push(['row action buttons name the row they act on', async () => {
  try {
    setScriptLang('en');
    sandbox.applyI18n(false);
    ratelimitRules = [
      { mac: 'AA:BB:CC:DD:EE:11', uplink_kbps: 100, downlink_kbps: 200 },
      { mac: 'AA:BB:CC:DD:EE:22', uplink_kbps: 300, downlink_kbps: 400 },
    ];
    await sandbox.loadRateLimits();
    const labels = labelsIn(nodeFor('#rl-table tbody'));
    eq(labels.length, 4, 'two rules x (edit + remove) must each carry a name');
    ok(labels.includes('Edit AA:BB:CC:DD:EE:11'),
       `the edit button must name its MAC, got: ${labels.join(' | ')}`);
    ok(labels.includes('Remove AA:BB:CC:DD:EE:22'),
       `the remove button must name its MAC, got: ${labels.join(' | ')}`);
    ok(!labels.includes('Edit') && !labels.includes('Remove'),
       `no button may fall back to the bare verb, got: ${labels.join(' | ')}`);

    // Language switch: the same rows, re-rendered, must speak Chinese.
    setScriptLang('zh-CN');
    await sandbox.loadRateLimits();
    const zh = labelsIn(nodeFor('#rl-table tbody'));
    ok(zh.some((s) => s.includes('AA:BB:CC:DD:EE:11')),
       `the Chinese name must still identify the row, got: ${zh.join(' | ')}`);
    ok(!zh.some((s) => s.startsWith('Edit') || s.startsWith('Remove')),
       `the verb must be translated too, got: ${zh.join(' | ')}`);
  } finally {
    setScriptLang('en');
    sandbox.applyI18n(false);
  }
}]);
// batch162: a table's <caption> is its accessible name, and it is translated
// through the ordinary data-i18n path like any other visible string. The four
// lease tables sit on ONE page - if their names did not differ, a screen reader
// would announce four identical names and the operator could never tell the v4
// leases from the static IPv6 bindings.
//
// The keys are read FROM THE MARKUP, not listed here: an earlier version of
// this case hard-coded four distinct keys and then asserted they were distinct,
// which is a tautology - mutating the page so that two tables shared one key
// still passed. Whatever the page declares is what must come out translated and
// pairwise different.
cases.push(['table captions are translated and pairwise distinct', async () => {
  const capKeys = [];
  for (const m of html.matchAll(/<caption\b([^>]*)>/gi)) {
    const key = (m[1].match(/\bdata-i18n\s*=\s*"([^"]+)"/i) || [])[1];
    if (key) capKeys.push(key);
  }
  ok(capKeys.length >= 4,
     `expected at least the four lease-table captions in the markup, found ${capKeys.length}`);
  ok(new Set(capKeys).size === capKeys.length,
     `the markup gives two tables the same caption key: ${capKeys.join(', ')}`);

  // Drive the real translate path over one element per key.
  const ids = capKeys.map((_, i) => `cap-test-${i}`);
  registerList('[data-i18n]', ids);
  ids.forEach((id, i) => nodeFor(`#${id}`).setAttribute('data-i18n', capKeys[i]));
  const read = () => ids.map((id) => nodeFor(`#${id}`).textContent);
  try {
    setScriptLang('en');
    sandbox.applyI18n(false);
    const en = read();
    ok(en.every((s) => s && s !== capKeys[ids.indexOf(s)]),
       `every caption must resolve to text, got: ${en.join(' | ')}`);
    ok(new Set(en).size === en.length,
       `the rendered captions must all differ, got: ${en.join(' | ')}`);

    setScriptLang('zh-CN');
    sandbox.applyI18n(false);
    const zh = read();
    ok(zh.every((s, i) => s !== en[i]),
       `the captions must be translated, got: ${zh.join(' | ')}`);
    ok(new Set(zh).size === zh.length,
       `the translated captions must still all differ, got: ${zh.join(' | ')}`);
  } finally {
    setScriptLang('en');
    sandbox.applyI18n(false);
  }
}]);
// ------------------------------------------------------------- table spans
// batch149: an "empty" / "error" row has to span the whole table. The devices
// error row used to hardcode 5 while the table has 6 columns, so it stopped
// short of the right edge - a small but visible glitch that no static gate
// could see. The span is now derived from the table's own <thead>, which is
// also the only way this can stay correct when a column is added.
registerList('#dev-table thead th', ['ip', 'mac', 'up', 'down', 'seen', 'lan']);
registerList('#pm-table thead th', ['proto', 'wan', 'lan', 'del']);
registerList('#ban-table thead th', ['kind', 'value', 'unblock']);
registerList('#rl-table thead th', ['mac', 'up', 'down', 'remove']);
registerList('#le-v6 thead th', ['duid', 'ip6', 'expires', 'static', 'host']);
registerList('#le-table thead th', ['mac', 'ip', 'expires', 'static', 'host']);

// batch165: focus must survive the repaint that follows a delete.
// The three mutable tables are repainted after every CRUD action. The focused
// control lives INSIDE a row, so a repaint that recreates the rows destroys it
// and the browser drops focus to <body> - a keyboard user is thrown back to the
// top of the document after each delete and has to tab in again from scratch.
// Deleting is the worst case: the row holding the focus disappears, so the
// caret must be placed somewhere deliberate (the next row's button, or the
// table's add button when the list empties).
cases.push(['deleting a row keeps the keyboard focus in the table', async () => {
  const rowCount = () => nodeFor('#rl-table tbody').children.length;
  // Buttons live in the row's last cell; between them the renderer inserts a
  // text node (the visual separator, as the old markup had). Read by tag, not
  // by child index - the index would land on the separator.
  const buttonIn = (row, idx) => row.querySelectorAll('button')[idx];

  ratelimitRules = [
    { mac: 'AA:BB:CC:DD:EE:11', uplink_kbps: 100, downlink_kbps: 200 },
    { mac: 'AA:BB:CC:DD:EE:22', uplink_kbps: 300, downlink_kbps: 400 },
    { mac: 'AA:BB:CC:DD:EE:33', uplink_kbps: 500, downlink_kbps: 600 },
  ];
  await sandbox.loadRateLimits();
  eq(rowCount(), 3, 'three rows are painted');

  // The operator tabs to the [remove] button of the SECOND row and activates it.
  const secondRow = nodeFor('#rl-table tbody').children[1];
  const removeBtn = buttonIn(secondRow, 1);
  removeBtn.focus();
  ok(sandbox.document.activeElement === removeBtn,
     'the harness must model document.activeElement (focus has to be observable)');

  ratelimitRules.splice(1, 1);   // the server drops it
  await sandbox.delRateLimit('AA:BB:CC:DD:EE:22');
  await flush();                 // the loader repaints asynchronously
  eq(rowCount(), 2, 'the row is gone');

  const active = sandbox.document.activeElement;
  ok(active !== sandbox.document.body,
     'focus must not fall back to <body> when the focused row is deleted');
  ok(active && active !== removeBtn,
     'the destroyed button cannot stay focused - focus has to move to a live control');
  const remaining = nodeFor('#rl-table tbody').children;
  const ownsActive = (row) => {
    let found = false;
    const walk = (n) => { if (n === active) found = true; for (const c of n.children) walk(c); };
    walk(row);
    return found;
  };
  ok(remaining.some(ownsActive),
     'focus must land on a control of the row that took the deleted row\'s place');
  // Concretely: the row that followed the deleted one is now at index 1, and it
  // is the SAME control kind the operator was on (the [remove] button).
  const nowSecond = remaining[1];
  ok(ownsActive(nowSecond), 'focus goes to the row that moved into the deleted row\'s place');
  const nowRemove = buttonIn(nowSecond, 1);
  ok(active === nowRemove,
     `focus lands on the SAME kind of control (the remove button), got: `
     + `${active && active.getAttribute && active.getAttribute('aria-label')}`);
  eq(nowRemove.getAttribute('aria-label'), 'Remove AA:BB:CC:DD:EE:33',
     'the recovered focus is on the next row, not a stale name');

  // Emptying the table must move focus to the page's own action button - the
  // table body now holds a placeholder row, which has nothing focusable.
  // Drive it the way it happens: focus the last row's [remove], delete it, and
  // the list is empty.
  const lastRow = nodeFor('#rl-table tbody').children[1];
  const lastRemove = buttonIn(lastRow, 1);
  lastRemove.focus();
  ratelimitRules = [];
  await sandbox.delRateLimit('AA:BB:CC:DD:EE:33');
  await flush();
  eq(rowCount(), 1, 'an empty list paints its placeholder row');
  ok(!nodeFor('#rl-table tbody').querySelectorAll('button').length,
     'the placeholder row carries no button');
  eq(sandbox.document.activeElement, nodeFor('#rl-add'),
     'focus falls back to the page add button when the last row is deleted');
}]);
// batch169: the language picker is a filter box plus a list. Typing filters the
// list; picking a language then re-renders the whole page. The filter TEXT was
// never cleared, so after switching language the box still showed e.g. "japan"
// while the list below held the single pinned entry - the two controls
// disagreed, and the obvious next move (clear the box to get the full list
// back) required the operator to notice a filter they had already used.
cases.push(['the language filter is reset when a language is chosen', async () => {
  const filter = nodeFor('#lang-filter');
  const sel = nodeFor('#langsel');
  filter.value = 'japan';
  sandbox.filterLangs();
  const filtered = sel.children.length;
  ok(filtered < 461, `the filter must actually narrow the list, got ${filtered}`);

  // Choosing a language runs the change handler, which applies the language.
  const realFetch = sandbox.fetch;
  sandbox.fetch = async () => ({ ok: true, status: 200, async json() { return {}; }, async text() { return '{}'; } });
  try {
    await sel.__on['change'][0]({ target: { value: 'ja' } });
    // applyI18n() starts a page load WITHOUT awaiting it. That background chain
    // calls renderDevices/renderSystem, and any of them that is still in flight
    // when this case ends would take a render ticket during the NEXT case and
    // make its direct renderX() call a no-op. Let the chain land here, while the
    // stubbed fetch is still installed.
    await flush();
    await flush();
    await flush();
    await flush();
  } finally {
    sandbox.fetch = realFetch;
  }
  eq(filter.value, '', 'the filter box must be cleared once a language is chosen');
  // The change handler also persists the language to /api/config; that path is
  // stubbed above, so nothing here depends on the network.
  eq(sel.children.length, 461, 'the full language list must be back after switching');
  // Leave the page exactly as this case found it. NO applyI18n() here: even with
  // reload=false it walks the whole page, and the language switch above already
  // bumped the render tickets - the next case drives renderDevices() directly
  // and would silently become a no-op. Only the two things this case changed
  // are restored: the filter text, and the current language.
  filter.value = '';
  sandbox.filterLangs();
  filter.blur();
  setScriptLang('en');
  await flush();
}]);
// batch164: #toast is a live region (role="status" aria-live="polite"), and it
// used to be painted by clearing every child and rebuilding the whole queue on
// each change. Two consequences that no test could see before:
//   * a screen reader re-announces the ENTIRE queue whenever one message
//     arrives or expires (three toasts -> six announcements);
//   * every rebuild replays the `toast-in` entry animation on messages that
//     were already on screen, and destroys any text the operator selected.
// The queue must therefore be reconciled by identity, like the tables and the
// cards are: a change rewrites only the node it belongs to.
cases.push(['a new toast reuses the messages already on screen', async () => {
  const box = nodeFor('#toast');
  const tag = 'b164-' + Date.now();
  sandbox.toast(tag + '-A', 'info');
  const aEl = box.children[box.children.length - 1];
  eq(aEl.textContent, tag + '-A', 'the first message is painted');

  const writesBefore = box.__writes;
  // Per-node write counter: an unchanged message must not be rewritten at all.
  // Rewriting text that reads the same still counts as a mutation in a live
  // region, so the guard has to be "did the text change", not "render ran".
  const aWritesBefore = aEl.__writes;
  sandbox.toast(tag + '-B', 'error');
  eq(box.__writes, writesBefore,
     'adding a toast must not clear the live region (that re-announces the whole queue)');
  eq(aEl.__writes, aWritesBefore,
     'a message whose text did not change must not be rewritten');
  ok(box.children[box.children.length - 2] === aEl,
     'the message already on screen must keep its node');
  const bEl = box.children[box.children.length - 1];
  eq(bEl.textContent, tag + '-B', 'the new message is appended');

  // A merged duplicate ("<text> xN") must rewrite that one node, not replace
  // it - replacing re-announces and re-animates it.
  sandbox.toast(tag + '-B', 'error');
  ok(box.children[box.children.length - 1] === bEl,
     'a merged duplicate must keep its node');
  eq(bEl.textContent, tag + '-B x2', 'the merge counter goes into that node');

  // Eviction (the queue holds TOAST_MAX) must drop only the evicted node.
  sandbox.toast(tag + '-C', 'info');
  sandbox.toast(tag + '-D', 'info');
  const texts = box.children.map((c) => c.textContent);
  eq(texts.length, 3, 'the queue never holds more than three entries');
  ok(!texts.some((x) => x.indexOf(tag + '-A') === 0), 'the oldest entry is the one evicted');
  ok(box.children.indexOf(bEl) >= 0, 'the surviving entries are the same nodes');
}]);
// batch180: a toast that is still on screen must follow a language switch.
// toast() stores the ALREADY-TRANSLATED string (`t("pm.added")` and friends),
// so a message painted before the switch keeps the old language for its whole
// 2.6 s life while every other string on the page changes around it. The case
// is worst exactly when it matters: an error toast is often on screen at the
// moment the operator gives up and switches language.
//
// The queue must therefore remember the KEY it was built from and re-render
// through t() on a language change. A message with no key (a raw server string
// or a concatenation that cannot be re-derived) keeps its text - re-deriving
// that is impossible, and silently dropping it would lose the operator's only
// notification.
cases.push(['a toast still on screen follows a language switch', async () => {
  const box = nodeFor('#toast');
  setScriptLang('en');
  sandbox.applyI18n(false);
  // Use a real key the page ships, so the assertion reads the shipped text.
  vm.runInContext('toastT("pm.added", "success");', context);
  const el = box.children[box.children.length - 1];
  const enText = el.textContent;
  ok(enText && enText.length > 0, 'the toast is painted');

  setScriptLang('zh-CN');
  sandbox.applyI18n(false);
  const zhText = el.textContent;
  ok(zhText !== enText,
     'a toast on screen must be re-translated, not left in the old language');
  eq(zhText, vm.runInContext('t("pm.added")', context),
     'the toast must read exactly like the shipped string in the new language');
  ok(box.children[box.children.length - 1] === el,
     're-translation must reuse the node (a live region must not re-announce the queue)');

  setScriptLang('en');
  sandbox.applyI18n(false);
  eq(el.textContent, enText, 'switching back restores the original text');

  // P635: every pure-key toast must go through toastT so it carries the key;
  // a plain toast(t("key")) freezes the first language for the toast's life.
  // The autostart-failure branch used toast(t("st.fail")) while its sibling
  // success branch correctly used toastT("st.ok").
  ok(/toastT\("st\.fail"/.test(html),
     'the autostart failure toast must carry its key via toastT');
  ok(!/toast\(t\("st\.fail"\)/.test(html),
     'a pure-key toast must not be emitted as a frozen translated string');

  // A message built at runtime carries text, not a key, so re-translating it is
  // impossible. What matters is that it is not LOST: the entry survives the
  // switch and still shows the text it was raised with. (Whether the text also
  // happens to be substitutable by t() is moot - a real server string is never a
  // key, and a mutation that routes it through t() is indistinguishable here.)
  vm.runInContext('toast("disk full at /var", "error");', context);
  const rawEl = box.children[box.children.length - 1];
  eq(rawEl.textContent, 'disk full at /var', 'the runtime message is painted verbatim');
  setScriptLang('zh-CN');
  sandbox.applyI18n(false);
  ok(rawEl.textContent && rawEl.textContent.length > 0,
     'a message with no key must not vanish across a language switch');
  eq(rawEl.textContent, 'disk full at /var',
     'a message with no key keeps the text it was raised with');
  setScriptLang('en');
  sandbox.applyI18n(false);

  // Merge must be decided by KEY, not by the rendered text: the same key raised
  // before and after a switch is the same message and has to accumulate, while
  // two different keys must never merge even when their current text collides.
  // Start from an empty queue: the entries raised above are this case's own
  // props and would otherwise be counted as extra "Rule added" entries.
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  for (const l of ['en', 'zh-CN', 'en']) {
    setScriptLang(l);
    sandbox.applyI18n(false);
    vm.runInContext('toastT("pm.added", "success");', context);
  }
  const texts = box.children.map((c) => c.textContent);
  const added = texts.filter((x) => x.startsWith(vm.runInContext('t("pm.added")', context)));
  ok(added.length === 1 && added[0].endsWith(' x3'),
     'one key raised three times must merge into "<text> x3" even across language switches');
  vm.runInContext('toastT("fw.blocked", "success");', context);
  const afterDifferent = box.children.map((c) => c.textContent);
  ok(afterDifferent.some((x) => x.startsWith(vm.runInContext('t("fw.blocked")', context))),
     'a different key must stay a separate entry');
  ok(afterDifferent.some((x) => x.startsWith(vm.runInContext('t("pm.added")', context))),
     'the x3 entry must survive a later different key (merge only touches the tail)');

  // Leave the queue as this case found it for the cases that follow.
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  eq(box.children.length, 0, 'the queue is left empty again');
}]);

// batch191: saving an UNRELATED setting must not resurrect an omitted DHCP pool.
// GET /api/config omits `dhcp.pool` entirely while either bound is 0
// (web_api.cpp:1818-1824). loadSettings fills the two inputs with "" - and
// saveSettings writes EVERY SET_FIELDS path back through setByPath, so those
// two empty strings became pool:["",""] . The loader accepts a present
// `pool` only as exactly [start,end] with two parseable addresses
// (config.cpp:256-275), so it answered 400 "dhcp.pool malformed ipv4 entry"
// and the WHOLE save failed - on a form the operator never touched, and with
// no field named. The fix is in setByPath's caller: an empty pool bound means
// "this pool is not configured", so the key must not be created at all.
cases.push(['an omitted DHCP pool is not resurrected as two empty strings', async () => {
  vm.runInContext('renderTicket.clear();', context);
  // DHCP disabled and no pool: the GET leaves the key out, exactly like the
  // real server does for an all-zero pool.
  configPayload = {
    adapter: 'eth0',
    gateway: { ipv4: '192.168.0.1', mask: '255.255.255.0', mac: '02:00:00:00:00:01' },
  perf: { workers: 8, max_conns: 4096, dial_timeout_ms: 10000 },
    vlan: {},
    mode: 'main',
    web: { port: 8080 },
    bridge: { mac_table_size: 4096 },
    dhcp: { enabled: false, lease_hours: 24, dns: [] },
    // batch222: the real GET always emits these (web_api.cpp:1859-1869), so a
    // fixture without them leaves the ULA box blank - which the loader refuses.
    ipv6: {
      enabled: false, ula_prefix: '::', prefix_len: 64, ra_lifetime_s: 1800,
      dhcpv6: { lease_seconds: 3600 },
    },
  };
  resetSettingsForm();
  await sandbox.loadSettings(true);
  eq(nodeFor('#set-dhcp-poolstart').value, '', 'an unset pool start loads as empty text');
  eq(nodeFor('#set-dhcp-poolend').value, '', 'an unset pool end loads as empty text');

  // The operator changes ONLY the worker count and saves.
  nodeFor('#set-workers').value = '4';
  configPostReply = { ok: true };
  applyStatusReply = { attempt_id: 0, completed_id: 0, ok: true, error: '' };
  applyStatusPolls = 0;
  const before = requests.length;
  await sandbox.saveSettings();
  const posts = requests.slice(before).filter(r => r.method === 'POST' && r.path === '/api/config');
  eq(posts.length, 1, 'the save must post exactly once');

  const sent = JSON.parse(posts[0].body);
  eq(sent.perf.workers, 4, 'the edit the operator made must land');
  ok(!('pool' in (sent.dhcp || {})),
     'an unset pool must stay OMITTED, not become ["",""]: ' + JSON.stringify(sent.dhcp));

  // And the three other sections the GET omits when unset must not come back
  // as empty values either.
  ok(sent.dhcp.pool_start === undefined && sent.dhcp.pool_end === undefined,
     'the compat spelling must not appear either: ' + JSON.stringify(sent.dhcp));

  configPayload = null;
  vm.runInContext('renderTicket.clear();', context);
}]);

// batch191 (second half): a CONFIGURED pool that the operator clears must
// remove the key, not send ["",""] . The loader parses both bounds
// (config.cpp:256-275 through JsonToIpv4, whose ParseIpv4 rejects an empty
// part), so two empty strings are 400 "dhcp.pool malformed ipv4 entry" and
// the whole save dies - the pool cannot be cleared at all. Omitting the key
// is the server's own "not configured" spelling (web_api.cpp:1818-1824 only
// emits it when both bounds are non-zero).
// batch192: the token box said "Token saved" without ever asking the server.
// setToken() wrote localStorage and reported success in the same breath, but
// the ONLY thing that decides whether a token is accepted is the write guard
// on the server (web_api.cpp:1587-1612: no credential configured -> 403,
// wrong or empty -> 401). So a typo, or clearing the box, produced a green
// "Token saved" and then every subsequent request quietly failed with 401 -
// the operator's next discovery was an empty page, with nothing pointing at
// the token they had just changed.
// batch193: the device sort comparator subtracted raw fields.
// `a.up_bps - b.up_bps` yields NaN as soon as either side is missing or is not
// a number, and a comparator that returns NaN breaks its contract (it must
// answer negative / zero / positive). The engine is then free to leave the
// list in ANY order. batch188 added asNumber() for exactly this class - the
// formatters got it, the comparator did not.
// batch193 (the contract itself): a comparator must answer negative, zero or
// positive. NaN is none of those, and an engine handed NaN may leave the list
// in ANY order - which is why the rendered-order assertions above can pass
// while the comparator is still broken (V8 tidies up after a single NaN).
// This case asks the comparator directly, over malformed and mixed-type data,
// so the defect cannot hide behind the engine's tolerance.
// batch194: eight of the nine dashboard tiles run their counter through fmt(),
// which picks a unit (K/M/G) for large values. tcp_accepted was the one that
// printed the raw number, so a listener that has accepted 1,234,567
// connections painted "1234567" next to neighbours reading "1.2 M". The
// counter grows for the life of the process, so every long-running instance
// reaches a value where the mismatch is visible.
// batch195: copyConsole() called navigator.clipboard.writeText() and only
// handled the PROMISE - `.then(ok, fail)`. The call itself can throw
// synchronously: WebView2 and several browsers reject the call when the
// document is not focused, and a restricted context or an extension shim can
// throw outright. A synchronous throw skipped both callbacks and escaped the
// click handler, so the operator pressed Copy and NOTHING happened - no
// confirmation, no error, and no way to tell whether the text was copied.
// batch196: setToken() wrote the candidate to localStorage OUTSIDE its own
// try block. The page is opened in the system browser (ShellExecuteW "open",
// about.cpp:134), where localStorage.setItem CAN throw: private mode, a
// storage policy, or a full quota all raise instead of returning false. The
// throw escaped the click handler, so pressing Save token did nothing at all -
// no confirmation, no error, and the credential was not stored either. The
// restore path had the same hole: if the first write succeeded but the second
// (rollback) threw, the failure that mattered was hidden.
// batch197: applyAutostart() reported success whenever the request returned.
// The endpoint answers with the state the registry ACTUALLY holds
// (web_api.cpp:1679-1682 -> main.cpp:924-925 ignores SetAutostart's result and
// re-reads IsAutostartEnabled()), so `enabled` in the body can differ from what
// the operator asked for: a policy-blocked or permission-denied registry write
// leaves the old value in place. The page already wrote that value back into
// the checkbox, but then said "saved" anyway - it painted the truth and
// contradicted it in the next breath.
// batch198: two protections had NO regression coverage at all - `noDup` (the
// user-requested double-submit guard, batch39) and `repairDriver` (a
// privileged action that raises a UAC prompt). Both rot silently: dropping
// the busy flag changes nothing visible until an operator double-clicks and
// the action runs twice.
cases.push(['a double submit is dropped while the first is in flight', async () => {
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  const btn = nodeFor('#pm-add');
  btn.dataset.busy = '0';
  btn.disabled = false;

  let calls = 0;
  let release = null;
  const origFetch = sandbox.fetch;
  sandbox.fetch = async (path, opt) => {
    if (String(path) === '/api/portmap' && (opt && opt.method) === 'POST') {
      calls++;
      // Only the FIRST request is held open. If a broken guard lets a second
      // one through, it must resolve immediately - otherwise the case would
      // HANG, and a hang is silently reported as success by the runner.
      if (calls === 1) await new Promise((res) => { release = res; });
      return { ok: true, status: 200, async json() { return { ok: true }; }, async text() { return '{}'; } };
    }
    return { ok: true, status: 200, async json() { return {}; }, async text() { return '{}'; } };
  };

  nodeFor('#pm-wan').value = '8080';
  nodeFor('#pm-lanip').value = '192.168.0.10';
  nodeFor('#pm-lanport').value = '80';

  try {
    const first = sandbox.addMapping();
    eq(btn.dataset.busy, '1', 'the in-flight marker must be set');
    // Re-fill the form: a successful add clears it, and an empty field would
    // make the second call bail out in validation before the busy check runs.
    nodeFor('#pm-wan').value = '8080';
    nodeFor('#pm-lanip').value = '192.168.0.10';
    nodeFor('#pm-lanport').value = '80';
    await sandbox.addMapping();
    eq(calls, 1, 'the second click must not reach the server');
    if (release) release();
    await first;
  } finally {
    sandbox.fetch = origFetch;
  }

  eq(calls, 1, 'exactly one request in total');
  eq(btn.dataset.busy, '0', 'the in-flight marker must be cleared');

  // saveSettings is the consumer with NO inner button handling, so there the
  // wrapper's own disabled=true is the only thing protecting the button. The
  // call is driven with an immediate resolution: the point here is the guard's
  // state transitions, not the request pipeline (covered elsewhere).
  const saveBtn = nodeFor('#set-save');
  saveBtn.dataset.busy = '0';
  saveBtn.disabled = false;
  let saveCalls = 0;
  const saveFetch = sandbox.fetch;
  sandbox.fetch = async (path, opt) => {
    if (String(path) === '/api/config' && (opt && opt.method) === 'POST') saveCalls++;
    if (String(path) === '/api/config') {
      return { ok: true, status: 200, async json() { return JSON.parse(JSON.stringify(SERVER_CONFIG)); }, async text() { return '{}'; } };
    }
    return { ok: true, status: 200, async json() { return {}; }, async text() { return '{}'; } };
  };
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  const saving = sandbox.saveSettings();
  eq(saveBtn.disabled, true, 'Save must be disabled while a save is in flight');
  eq(saveBtn.dataset.busy, '1', 'Save must carry the in-flight marker');
  // A re-entry while busy must be dropped WITHOUT starting a second POST.
  await sandbox.saveSettings();
  ok(saveCalls <= 1, 'a second Save while one is in flight must not post again, got ' + saveCalls);
  await saving;
  sandbox.fetch = saveFetch;
  eq(saveBtn.disabled, false, 'Save must be usable again afterwards');
  eq(saveBtn.dataset.busy, '0', 'Save must drop the in-flight marker');

  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

// repairDriver raises a UAC prompt. It must ask first, send exactly one
// privileged request, and not claim the driver was REPAIRED - the endpoint
// answers `requested`, not `repaired` (web_api.cpp:1646).
cases.push(['the driver repair asks first and reports only that it was requested', async () => {
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  let calls = 0;
  const origFetch = sandbox.fetch;
  const realConfirm = sandbox.confirm;
  const stubFetch = async (path) => {
    if (String(path) === '/api/repair-driver') calls++;
    return { ok: true, status: 200, async json() { return { requested: true }; }, async text() { return '{"requested":true}'; } };
  };

  sandbox.confirm = () => false;
  sandbox.fetch = stubFetch;
  try { await sandbox.repairDriver(); } finally { sandbox.confirm = realConfirm; sandbox.fetch = origFetch; }
  eq(calls, 0, 'a cancelled confirmation must not raise the UAC prompt');

  sandbox.confirm = () => true;
  sandbox.fetch = stubFetch;
  try { await sandbox.repairDriver(); } finally { sandbox.confirm = realConfirm; sandbox.fetch = origFetch; }
  eq(calls, 1, 'a confirmed repair sends exactly one request');

  const texts = nodeFor('#toast').children.map(c => c.textContent);
  const requested = vm.runInContext('t("st.repair.ok")', context);
  const done = vm.runInContext('t("st.ok")', context);
  ok(texts.some(x => x.indexOf(requested) === 0),
     'the message must say the repair was REQUESTED, got: ' + JSON.stringify(texts));
  ok(!texts.some(x => x.indexOf(done) === 0),
     'a queued repair must not be announced as a completed action, got: ' + JSON.stringify(texts));

  // P295: repairDriver has no re-entry guard. Two activations while the first
  // UAC flow is in flight each ask confirm() and each POST - the operator sees
  // two elevation prompts for one intent, which is the exact hazard batch39 was
  // written to prevent for the submit buttons. The button carries an id
  // (#maint-repair) but it was never wrapped in noDup, so nothing here enforced
  // the rule the other four entry points follow.
  calls = 0;
  let releaseRepair;
  const repairGate = new Promise((r) => { releaseRepair = r; });
  const gatedFetch = async (path) => {
    if (String(path) === '/api/repair-driver') { calls++; await repairGate; }
    return { ok: true, status: 200, async json() { return { requested: true }; }, async text() { return '{"requested":true}'; } };
  };
  sandbox.confirm = () => true;
  sandbox.fetch = gatedFetch;
  try {
    const first = sandbox.repairDriver();
    const second = sandbox.repairDriver();   // double click while the first runs
    await Promise.resolve();
    await Promise.resolve();
    releaseRepair();
    await Promise.all([first, second]);
  } finally {
    sandbox.confirm = realConfirm; sandbox.fetch = origFetch;
  }
  eq(calls, 1,
     'a double activation must raise ONE privileged request, got: ' + calls);

  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

cases.push(['a refused autostart change is not reported as success', async () => {
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  const cb = nodeFor('#maint-autostart');
  cb.checked = true;   // the operator just switched it on

  const origFetch = sandbox.fetch;
  sandbox.fetch = async (path, opt) => {
    if (String(path) === '/api/autostart') {
      // The server could not write the Run key and reports the real state.
      return { ok: true, status: 200, async json() { return { enabled: false }; }, async text() { return '{"enabled":false}'; } };
    }
    return { ok: true, status: 200, async json() { return {}; }, async text() { return '{}'; } };
  };
  try {
    await sandbox.applyAutostart(true);
  } finally {
    sandbox.fetch = origFetch;
  }

  eq(cb.checked, false,
     'the checkbox must show what the registry actually holds');
  const texts = nodeFor('#toast').children.map(c => c.textContent);
  const okText = vm.runInContext('t("st.ok")', context);
  ok(!texts.some(x => x.indexOf(okText) === 0),
     'a change the server did NOT apply must not be announced as success, got: ' + JSON.stringify(texts));
  ok(texts.length > 0,
     'the operator must be told the change did not take effect, got none');

  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

// The other half: when the server confirms the requested value, the page must
// still say so - and a cancelled confirmation must not call the server at all.
cases.push(['a confirmed autostart change is reported, a cancelled one is not sent', async () => {
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  const cb = nodeFor('#maint-autostart');
  cb.checked = true;
  let calls = 0;
  const origFetch = sandbox.fetch;
  sandbox.fetch = async (path) => {
    if (String(path) === '/api/autostart') {
      calls++;
      return { ok: true, status: 200, async json() { return { enabled: true }; }, async text() { return '{"enabled":true}'; } };
    }
    return { ok: true, status: 200, async json() { return {}; }, async text() { return '{}'; } };
  };
  try {
    await sandbox.applyAutostart(true);
  } finally { sandbox.fetch = origFetch; }
  eq(calls, 1, 'a confirmed change still reaches the server once');
  let texts = nodeFor('#toast').children.map(c => c.textContent);
  ok(texts.some(x => x.indexOf(vm.runInContext('t("st.ok")', context)) === 0),
     'a confirmed change must be announced, got: ' + JSON.stringify(texts));

  // Cancelled confirmation: the box must go back and NO request may be sent.
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  const realConfirm = sandbox.confirm;
  sandbox.confirm = () => false;
  cb.checked = true;
  calls = 0;
  try {
    await sandbox.applyAutostart(true);
  } finally {
    sandbox.confirm = realConfirm;
  }
  eq(calls, 0, 'a cancelled confirmation must not reach the server');
  eq(cb.checked, false, 'a cancelled confirmation must restore the old state');

  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

// P279: two toggles overlap, and the FIRST reply lands LAST. The box must end
// on the newest intent; the stale reply may not repaint it nor toast. Before
// the sequence counter every reply painted unconditionally, so the arrival order
// decided the outcome instead of the click order.
cases.push(['P279: the slower autostart reply does not overwrite the newer intent', async () => {
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  const cb = nodeFor('#maint-autostart');
  cb.checked = false;
  const origFetch = sandbox.fetch;
  // Two resolvers the test fires by hand: replyOn (first request) and
  // replyOff (second request). Firing "on" LAST is the race.
  let releaseOn;
  let releaseOff;
  const onGate = new Promise((r) => { releaseOn = r; });
  const offGate = new Promise((r) => { releaseOff = r; });
  let n = 0;
  sandbox.fetch = async (path) => {
    if (String(path) !== '/api/autostart') {
      return { ok: true, status: 200, async json() { return {}; }, async text() { return '{}'; } };
    }
    const isFirst = (n++ === 0);
    await (isFirst ? onGate : offGate);
    const value = isFirst;
    return { ok: true, status: 200,
             async json() { return { enabled: value }; },
             async text() { return JSON.stringify({ enabled: value }); } };
  };
  let pOn;
  let pOff;
  try {
    pOn = sandbox.applyAutostart(true);   // click 1: switch ON
    pOff = sandbox.applyAutostart(false); // click 2: switch OFF (newest)
    releaseOff();                          // the NEWEST answers first
    await pOff;
    releaseOn();                           // the STALE one lands afterwards
    await pOn;
  } finally {
    sandbox.fetch = origFetch;
  }
  eq(cb.checked, false,
     'the checkbox must follow the newest toggle, not the last reply to arrive');
  const texts = nodeFor('#toast').children.map(c => c.textContent);
  const okText = vm.runInContext('t("st.ok")', context);
  eq(texts.filter(x => x.indexOf(okText) === 0).length, 1,
     'exactly one success toast: the stale reply must stay silent, got: ' +
     JSON.stringify(texts));
  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

cases.push(['a slow older autostart POST cannot leave the stale OS state', async () => {
  // P668: the seq guard only protects the UI reply, not the POST that changes
  // the registry. Record COMPLETION order (not issue order): if an older POST
  // finishes after the newer one, the OS ends on the stale value.
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  const cb = nodeFor('#maint-autostart');
  cb.checked = false;
  const origFetch = sandbox.fetch;
  const gate = {};
  gate.p = new Promise((r) => { gate.release = r; });
  const completed = [];
  let n = 0;
  sandbox.fetch = async (path, opt) => {
    if (String(path) === '/api/autostart' && (opt && opt.method) === 'POST') {
      const value = JSON.parse(opt.body).enabled;
      const isFirst = (n++ === 0);
      if (isFirst) await gate.p;
      completed.push(value);   // completion order = what the OS sees
      return { ok: true, status: 200, async json() { return { enabled: value }; }, async text() { return JSON.stringify({ enabled: value }); } };
    }
    return origFetch(path, opt);
  };
  try {
    const first = sandbox.applyAutostart(true);   // older: ON
    await flush(); await flush();
    const second = sandbox.applyAutostart(false); // newer: OFF
    await second;
    gate.release();
    await first;
  } finally { sandbox.fetch = origFetch; }
  const last = completed[completed.length - 1];
  ok(last !== true,
     'the last autostart write to reach the OS must not be the stale ON value, got: ' + JSON.stringify(completed));
  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

cases.push(['three rapid autostart toggles still end on the newest OFF state', async () => {
  // P672: verify the autostart compensation converges to the newest toggle
  // with three overlapping requests and out-of-order POST completion.
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  const cb = nodeFor('#maint-autostart');
  const origFetch = sandbox.fetch;
  const completed = [];
  const gates = [];
  for (let i = 0; i < 3; i++) { const g = {}; g.p = new Promise((r) => { g.release = r; }); gates.push(g); }
  let postNo = 0;
  sandbox.fetch = async (path, opt) => {
    if (String(path) === '/api/autostart' && (opt && opt.method) === 'POST') {
      const value = JSON.parse(opt.body).enabled;
      const idx = Math.min(postNo++, 2);
      if (idx < 2) await gates[idx].p;
      completed.push(value);
      return { ok: true, status: 200, async json() { return { enabled: value }; }, async text() { return JSON.stringify({ enabled: value }); } };
    }
    return origFetch(path, opt);
  };
  try {
    const a = sandbox.applyAutostart(true);
    await flush(); await flush();
    const b = sandbox.applyAutostart(false);
    await flush(); await flush();
    const cc = sandbox.applyAutostart(false);  // newest: OFF
    await cc;
    gates[1].release(); gates[0].release();
    await a; await b;
    await flush();
  } finally { sandbox.fetch = origFetch; }
  const last = completed[completed.length - 1];
  ok(last === false,
     'the final autostart state must be the newest OFF toggle, got: ' + JSON.stringify(completed));
  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

// P668 follow-up (applyAutostart cancel branch): a cancelled toggle is NOT an
// intent and must not supersede an older POST that is still in flight. Setting
// seq/latest before confirm() let a cancelled OFF poison the compensation of
// an in-flight ON, writing the cancelled value to the OS while the checkbox
// showed the rolled-back value - registry/UI divergence.
cases.push(['P668: a cancelled toggle does not make an in-flight POST write the cancelled value', async () => {
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  const cb = nodeFor('#maint-autostart');
  cb.checked = false;
  const origFetch = sandbox.fetch;
  const realConfirm = sandbox.confirm;
  // First toggle confirmed, second toggle cancelled.
  const answers = [true, false];
  sandbox.confirm = () => answers.shift();
  // "Registry" is the last value actually written to the OS.
  let registry = false;
  const writes = [];
  let releaseFirst;
  const firstGate = new Promise((r) => { releaseFirst = r; });
  let postNo = 0;
  sandbox.fetch = async (path, opt) => {
    if (String(path) === '/api/autostart' && (opt && opt.method) === 'POST') {
      const value = JSON.parse(opt.body).enabled;
      const isFirst = (postNo++ === 0);
      if (isFirst) await firstGate;   // first (confirmed ON) POST stays in flight
      writes.push(value);
      registry = value;               // the OS observes the value when the POST lands
      return { ok: true, status: 200,
               async json() { return { enabled: value }; },
               async text() { return JSON.stringify({ enabled: value }); } };
    }
    return origFetch(path, opt);
  };
  try {
    const first = sandbox.applyAutostart(true);   // confirmed ON, POST in flight
    await flush(); await flush();
    const second = sandbox.applyAutostart(false); // cancelled OFF
    await second;                                  // cancel returns immediately
    releaseFirst();                                // the older POST lands late
    await first;
    await flush();
  } finally {
    sandbox.fetch = origFetch;
    sandbox.confirm = realConfirm;
  }
  eq(writes.length, 1,
     'a cancelled toggle must not trigger a compensation write, got: ' + JSON.stringify(writes));
  eq(registry, cb.checked,
     'the registry must agree with the checkbox after a cancelled toggle; writes=' + JSON.stringify(writes));
  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

// P279: same class on the language picker. It persists by read-modify-write of
// the whole document; two interleaved selections used to replay the older GET
// snapshot over the newer choice, so the file ended on the previous language.
cases.push(['P279: an older language snapshot cannot overwrite the newer choice', async () => {
  const origFetch = sandbox.fetch;
  let getCount = 0;
  const gateA = {};
  const gateB = {};
  gateA.p = new Promise((r) => { gateA.release = r; });
  gateB.p = new Promise((r) => { gateB.release = r; });
  const posted = [];
  sandbox.fetch = async (path, opt) => {
    if (String(path) === '/api/config') {
      if ((opt && opt.method) === 'POST') {
        posted.push(JSON.parse(opt.body).ui_language);
        return { ok: true, status: 200, async json() { return { ok: true }; }, async text() { return '{"ok":true}'; } };
      }
      const mine = (getCount++ === 0) ? gateA : gateB;
      await mine.p;
      return { ok: true, status: 200,
               async json() { return { ui_language: 'en', dhcp: { enabled: true } }; },
               async text() { return '{"ui_language":"en","dhcp":{"enabled":true}}'; } };
    }
    return { ok: true, status: 200, async json() { return {}; }, async text() { return '{}'; } };
  };
  const sel = nodeFor('#langsel');
  const handler = (sel.__on.change || [])[0];
  ok(typeof handler === 'function', 'the language picker must have a change handler');
  const fire = (value) => {
    sel.value = value;
    return handler({ target: { value } });
  };
  try {
    const first = fire('ja');
    const second = fire('ko');
    gateB.release();      // the NEWER selection's GET answers first
    await second;
    gateA.release();      // the STALE one answers afterwards
    await first;
  } finally {
    sandbox.fetch = origFetch;
  }
  eq(posted, ['ko'],
     'only the newest language may be persisted; a stale snapshot must not ' +
     'replay over it, got: ' + JSON.stringify(posted));
  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

cases.push(['a slow older language POST cannot overwrite the newer choice', async () => {
  // P667: the seq guard only checks AFTER the GET, so it drops a stale GET that
  // resolves late. But if the first GET resolves while its seq is still current
  // (fast network), its POST is issued; a slower POST from the older choice can
  // then land AFTER the newer POST and persist the stale language to disk.
  const origFetch = sandbox.fetch;
  let postSeq = 0;
  const slowPost = {};
  slowPost.p = new Promise((r) => { slowPost.release = r; });
  const written = [];
  sandbox.fetch = async (path, opt) => {
    if (String(path) === '/api/config') {
      if ((opt && opt.method) === 'POST') {
        const lang = JSON.parse(opt.body).ui_language;
        postSeq++;
        if (postSeq === 1) { await slowPost.p; written.push(lang); }
        else written.push(lang);
        return { ok: true, status: 200, async json() { return { ok: true }; }, async text() { return '{"ok":true}'; } };
      }
      return { ok: true, status: 200, async json() { return { ui_language: 'en', dhcp: { enabled: true } }; }, async text() { return '{"ui_language":"en","dhcp":{"enabled":true}}'; } };
    }
    return origFetch(path, opt);
  };
  const sel = nodeFor('#langsel');
  const handler = (sel.__on.change || [])[0];
  const fire = (value) => { sel.value = value; return handler({ target: { value } }); };
  try {
    const first = fire('ja');
    // let the first GET resolve while its seq is still current, so its POST is issued
    await flush(); await flush();
    const second = fire('ko');
    await second;             // newer POST (ko) lands first
    slowPost.release();       // older POST (ja) lands afterwards
    await first;
  } finally {
    sandbox.fetch = origFetch;
  }
  const last = written[written.length - 1];
  ok(last !== 'ja',
     'the last config write must not be the older language choice, got: ' + JSON.stringify(written));
  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

cases.push(['three rapid language switches still end on the newest choice', async () => {
  // P671: verify the compensation mechanism converges to the newest choice
  // with three overlapping selections. GETs answer immediately; only POSTs are
  // ordered so the newest one lands first and the older ones land later.
  const origFetch = sandbox.fetch;
  const completed = [];
  const gates = [];
  for (let i = 0; i < 3; i++) { const g = {}; g.p = new Promise((r) => { g.release = r; }); gates.push(g); }
  let postNo = 0;
  sandbox.fetch = async (path, opt) => {
    if (String(path) === '/api/config') {
      if ((opt && opt.method) === 'POST') {
        const lang = JSON.parse(opt.body).ui_language;
        const idx = Math.min(postNo++, 2);
        if (idx < 2) await gates[idx].p;
        completed.push(lang);
        return { ok: true, status: 200, async json() { return { ok: true }; }, async text() { return '{"ok":true}'; } };
      }
      return { ok: true, status: 200, async json() { return { ui_language: 'en' }; }, async text() { return '{"ui_language":"en"}'; } };
    }
    return origFetch(path, opt);
  };
  const sel = nodeFor('#langsel');
  const handler = (sel.__on.change || [])[0];
  const fire = (v) => { sel.value = v; return handler({ target: { value: v } }); };
  try {
    const a = fire('ja');
    await flush(); await flush();
    const b = fire('ko');
    await flush(); await flush();
    const cc = fire('ar');
    await cc;                       // newest POST lands first
    gates[1].release(); gates[0].release();
    await a; await b;
    await flush();
  } finally { sandbox.fetch = origFetch; }
  const last = completed[completed.length - 1];
  ok(last === 'ar',
     'the final persisted language must be the newest choice, got: ' + JSON.stringify(completed));
  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

// P279: a failed list read leaves the health line undescribed. The table shows
// "network error" while the persistent hint element kept the previous poll's
// "Port forwarding is live" - an unknown state painted as a current fact.
cases.push(['P279: a failed port-map read clears the stale health hint', async () => {
  // Seed the element with the previous poll's text, the way a real success
  // would have left it.
  const el = nodeFor('#pm-status');
  el.textContent = 'Port forwarding is live';
  const origFetch = sandbox.fetch;
  sandbox.fetch = async (path) => {
    if (String(path) === '/api/portmap') {
      return { ok: false, status: 500, async json() { return {}; }, async text() { return 'boom'; } };
    }
    return { ok: true, status: 200, async json() { return {}; }, async text() { return '{}'; } };
  };
  try {
    await sandbox.loadPortMap();
  } finally {
    sandbox.fetch = origFetch;
  }
  eq(String(nodeFor('#pm-status').textContent), '',
     'a failed rules read must clear the health hint, not repaint the old text');
  // The table itself must still say the read failed.
  const rows = nodeFor('#pm-table tbody').children || [];
  const flat = JSON.stringify(rows.map(r => (r.children || []).map(c => c.textContent)));
  ok(flat.indexOf(vm.runInContext('t("err.network")', context)) >= 0,
     'the table must still report the network error, got: ' + flat);
}]);

cases.push(['P279: a failed ban read clears the stale health hint', async () => {
  const el = nodeFor('#fw-health');
  el.textContent = 'rule file could not be written';
  const origFetch = sandbox.fetch;
  sandbox.fetch = async (path) => {
    if (String(path) === '/api/bans') {
      return { ok: false, status: 500, async json() { return {}; }, async text() { return 'boom'; } };
    }
    return { ok: true, status: 200, async json() { return {}; }, async text() { return '{}'; } };
  };
  try {
    await sandbox.loadBans();
  } finally {
    sandbox.fetch = origFetch;
  }
  eq(String(nodeFor('#fw-health').textContent), '',
     'a failed ban read must clear the health hint, not repaint the old text');
}]);

// P279: renderDevices caches the client list for the host tile. When the read
// fails the cache must be dropped, otherwise the tile prints the previous
// poll's count beside a table that says "network error".
cases.push(['P279: a failed clients read invalidates the cached count', async () => {
  vm.runInContext('window.__clientList = [{ip:"10.0.0.9"}]; window.__clientCount = 7;', context);
  const origFetch = sandbox.fetch;
  sandbox.fetch = async (path) => {
    if (String(path) === '/api/clients') {
      return { ok: false, status: 500, async json() { return {}; }, async text() { return 'boom'; } };
    }
    return { ok: true, status: 200, async json() { return {}; }, async text() { return '{}'; } };
  };
  try {
    await sandbox.renderDevices();
  } finally {
    sandbox.fetch = origFetch;
  }
  eq(vm.runInContext('window.__clientCount', context), null,
     'a failed clients read must drop the cached count (a stale tile is a lie)');
  eq(vm.runInContext('window.__clientList', context), null,
     'a failed clients read must drop the cached list so the controls reload');
}]);

// P279: the drops/faults tiles are SUMS of six and thirteen uint64 readings, so
// a saturated machine totals more than uint64 can hold (six maxima reach
// 1.1e20, twenty-one digits). The uint64 bound belongs to each part; applying it
// to the total threw err.network and blanked the entire #cards row. This drives
// the REAL render path, so routing the sum back through the bounded formatter
// turns it red.
cases.push(['P279: saturated counters still render the dashboard tiles', async () => {
  vm.runInContext('renderTicket.clear();', context);
  const max = '18446744073709551615';
  statusPayload = {
    gateway: { ip: '192.168.0.1', ipv6: '' },
    stats: {
      rx_dropped: max, policy_dropped: max, portmap_send_dropped: max,
      mac_misses: max, ring_dropped: max, tx_dropped: max,
      rate_limited: max, icmp_tag_exhausted: max, icmp_too_big: max,
      rate_table_dropped: max, tx_send_failed_frames: max,
      tcp_accept_rejected: max, tcp_dial_failed: max,
      icmp_reply_build_failed: max, handler_errors: max,
      thread_errors: max, udp_relay_send_failures: max,
      icmp_relay_send_failures: max,
    },
    bridge: { neighbor_rejections: max },
  };
  await sandbox.refreshStatus();
  const cards = nodeFor('#cards').children || [];
  const errText = vm.runInContext('t("err.network")', context);
  const flat = JSON.stringify(cards.map((c) => {
    const collect = (n) => [(n.textContent || '')].concat(
      (n.children || []).map(collect));
    return collect(c);
  }));
  ok(flat.indexOf(errText) < 0,
     'saturated counters must not blank the cards row with ' + errText +
     ', got: ' + flat);
  ok(cards.length > 5,
     'the full tile row must still paint, got ' + cards.length + ' card(s)');
  // The totals print exactly (no Number() rounding) because they exceed 2^53.
  // drops = 5 saturated sources + 1 saturated bridge source = 6 x (2^64-1);
  // faults = 13 x (2^64-1). Assert the exact decimal, which a lossy Number()
  // would render as ...00000.
  const dropTotal = '92233720368547758075';  // 5 x (2^64-1)
  const faultTotal = '221360928884514619380';  // 12 x (2^64-1)
  ok(flat.indexOf(dropTotal) >= 0,
     'the saturated drops total must print exactly, expected ' + dropTotal +
     ', got: ' + flat);
  ok(flat.indexOf(faultTotal) >= 0,
     'the saturated faults total must print exactly, expected ' + faultTotal +
     ', got: ' + flat);
}]);

// P279: About and Bridge repaint every 3 s. Assigning textContent replaces the
// text node even when the value is identical, which collapses an operator's
// selection and forces layout. The console page already compared before
// writing; these two did not. The harness counts every textContent assignment
// in el.__writes, so an unchanged poll must not raise that counter.
cases.push(['P279: About does not rewrite unchanged rows', async () => {
  vm.runInContext('renderTicket.clear();', context);
  const el = nodeFor('#ab-version');
  systemPayload = { version: '9.9.9', config_path: 'x.json', uptime_s: 5, driver: 'running' };
  await sandbox.loadAbout();
  const afterFirst = el.__writes || 0;
  ok(afterFirst > 0, 'the first paint must write the row (got 0 writes)');
  await sandbox.loadAbout();   // identical payload: nothing may be rewritten
  eq(el.__writes || 0, afterFirst,
     'a second identical poll must not rewrite the About row, got ' +
     ((el.__writes || 0) - afterFirst) + ' extra assignment(s)');
}]);

cases.push(['P279: Bridge does not rewrite unchanged rows', async () => {
  vm.runInContext('renderTicket.clear();', context);
  const el = nodeFor('#br-state');
  statusPayload = {
    gateway: { ip: '192.168.0.1', ipv6: '' },
    stats: {},
    bridge: { state: 'running', error: '', enabled: true, upstream: 'a',
              downstream: 'b', table_size: 8, mac_count: 1 },
  };
  await sandbox.loadBridge();
  const afterFirst = el.__writes || 0;
  ok(afterFirst > 0, 'the first paint must write the row (got 0 writes)');
  await sandbox.loadBridge();
  eq(el.__writes || 0, afterFirst,
     'a second identical poll must not rewrite the Bridge row, got ' +
     ((el.__writes || 0) - afterFirst) + ' extra assignment(s)');
}]);

// P279: the two health hints are multi-line (lines.join("\n")) and the console
// region is the only scrollable one. Without white-space:pre-line the lines
// collapse; without tabindex the pre cannot be scrolled from the keyboard.
cases.push(['P279: a11y landmarks and focusable console exist', async () => {
  const src = readFileSync(join(resolve(root), REL), 'utf8');
  ok(src.length > 0, 'the page source must be readable');
  ok(/<a class="skip-link" href="#main"/.test(src),
     'a skip link to #main must be the first tab stop');
  ok(/<main id="main" tabindex="-1">/.test(src),
     '<main> must carry the skip target id and be focusable');
  ok(/id="cl-out" class="cl-out" tabindex="0"/.test(src),
     'the scrollable console pre must be reachable by keyboard');
  // One base rule, before any @media block. Searching the whole file would also
  // match the media-query rule, which is exactly the defect this pins.
  const cssSheet = src.slice(0, src.indexOf('</style>'));
  ok(/\n\.hint\{[^}]*white-space:pre-line/.test(cssSheet),
     'a .hint base rule with white-space:pre-line must exist outside the ' +
     'mobile media query (the old rule lived only inside it)');
}]);

// P279: the busy CURSOR rule had no writer - a submit in flight showed the
// same not-allowed cursor as a permanent disable. noDup must put the class on
// while the request runs and take it off after.
cases.push(['P279: a submit button shows the busy class while in flight', async () => {
  const btn = nodeFor('#pm-add');
  const origFetch = sandbox.fetch;
  let release;
  const gate = new Promise((r) => { release = r; });
  sandbox.fetch = async (path) => {
    if (String(path) === '/api/portmap') {
      await gate;
    }
    return { ok: true, status: 200, async json() { return {}; }, async text() { return '{}'; } };
  };
  nodeFor('#pm-wan').value = '8080';
  nodeFor('#pm-lanip').value = '192.168.0.50';
  nodeFor('#pm-lanport').value = '90';
  btn.dataset.busy = '0';
  btn.disabled = false;
  try {
    const pending = sandbox.addMapping();
    await Promise.resolve();
    await Promise.resolve();
    eq(btn.dataset.busy, '1', 'the button must be marked busy while in flight');
    ok(btn.classList.contains('busy'),
       'the busy CLASS must be set (the cursor rule keys off it), classes=' +
       JSON.stringify(Array.from(btn.classList)));
    ok(btn.disabled, 'the button must be disabled while in flight');
    // P294: `disabled` takes a control OUT of the tab order and off the
    // accessibility tree's list of usable controls, so the one signal a screen
    // reader had was "this button suddenly cannot be used" - with no statement
    // that anything is happening. aria-busy is the ARIA spelling of "working on
    // it"; it must be present for exactly the in-flight window.
    eq(btn.getAttribute('aria-busy'), 'true',
       'an in-flight submit must announce aria-busy (a disabled button alone ' +
       'reads as unusable, not as working), got: ' +
       JSON.stringify(btn.getAttribute('aria-busy')));
    release();
    await pending;
  } finally {
    sandbox.fetch = origFetch;
  }
  eq(btn.dataset.busy, '0', 'the busy flag must clear when the request settles');
  ok(!btn.classList.contains('busy'),
     'the busy class must be removed when the request settles');
  ok(!btn.disabled, 'the button must be re-enabled when the request settles');
  eq(btn.getAttribute('aria-busy'), null,
     'the settled button must drop aria-busy, got: ' +
     JSON.stringify(btn.getAttribute('aria-busy')));
}]);

cases.push(['saving a token survives a storage layer that throws', async () => {
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  vm.runInContext('warned401 = false;', context);
  localStorage.removeItem('vgww_token');

  const origFetch = sandbox.fetch;
  sandbox.fetch = async () => ({ ok: true, status: 200, async json() { return { ok: true }; }, async text() { return '{}'; } });

  // A storage that refuses every write, like a browser in private mode.
  const realStorage = sandbox.localStorage;
  const throwing = {
    getItem(k) { return realStorage.getItem(k); },
    setItem() { throw new Error('QuotaExceededError'); },
    removeItem(k) { realStorage.removeItem(k); },
  };
  sandbox.localStorage = throwing;

  let escaped = null;
  nodeFor('#tk').value = 'some-token';
  try {
    await sandbox.setToken();
  } catch (e) {
    escaped = e;
  } finally {
    sandbox.localStorage = realStorage;
    sandbox.fetch = origFetch;
  }

  eq(escaped, null,
     'a storage layer that throws must not escape the click handler: ' + (escaped && escaped.message));
  const texts = nodeFor('#toast').children.map(c => c.textContent);
  ok(texts.length > 0,
     'the operator must be told something when the token could not be stored, got none');
  ok(!texts.some(x => x.indexOf(vm.runInContext('t("auth.saved")', context)) === 0),
     'a token that could not be stored must not be announced as saved, got: ' + JSON.stringify(texts));

  vm.runInContext('toasts.length = 0; renderToasts();', context);
  localStorage.removeItem('vgww_token');
  vm.runInContext('warned401 = false;', context);
}]);

// P628 - a storage-denied browser refuses every write. The token must still
// apply for this session (ui.storefail promises it), and the raw browser
// English error must not leak into a localized page.
cases.push(['P628: a refused token write stays localized and works for the session', async () => {
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  vm.runInContext('warned401 = false;', context);
  localStorage.removeItem('vgww_token');
  vm.runInContext('sessionToken = "";', context);

  const origFetch = sandbox.fetch;
  sandbox.fetch = async () => ({ ok: true, status: 200, async json() { return { ok: true }; }, async text() { return '{}'; } });
  const realStorage = sandbox.localStorage;
  const throwing = {
    getItem() { throw new Error('SecurityError: access denied'); },
    setItem() { throw new Error('QuotaExceededError'); },
    removeItem() { throw new Error('SecurityError: access denied'); },
  };
  sandbox.localStorage = throwing;
  try {
    nodeFor('#tk').value = 'session-token';
    await sandbox.setToken();
    const texts = nodeFor('#toast').children.map(c => c.textContent);
    ok(texts.length > 0, 'the operator must be told storage failed');
    ok(!texts.some(x => /QuotaExceeded|SecurityError|access denied/i.test(x)),
       'raw browser English must not leak into a localized page: ' + JSON.stringify(texts));
    ok(texts.some(x => x.indexOf(vm.runInContext('t("ui.storefail")', context)) === 0),
       'the localized storage-failure message must be shown: ' + JSON.stringify(texts));
    eq(vm.runInContext('authToken()', context), 'session-token',
       'the token must still authenticate for this session when storage refuses the write');
  } finally {
    sandbox.localStorage = realStorage;
    sandbox.fetch = origFetch;
    vm.runInContext('sessionToken = "";', context);
    localStorage.removeItem('vgww_token');
  }
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  vm.runInContext('warned401 = false;', context);
}]);

cases.push(['Copy reports a failure even when writing throws synchronously', async () => {
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  const out = nodeFor('#cl-out');
  out.textContent = 'line one\nline two';

  const realNav = sandbox.navigator;
  sandbox.navigator = {
    clipboard: {
      writeText() { throw new Error('document is not focused'); },
    },
  };
  let escaped = null;
  try {
    sandbox.copyConsole();
  } catch (e) {
    escaped = e;
  } finally {
    sandbox.navigator = realNav;
  }
  eq(escaped, null, 'a clipboard that throws must not escape the click handler: ' + (escaped && escaped.message));

  const texts = nodeFor('#toast').children.map(c => c.textContent);
  const fail = vm.runInContext('t("cl.copyfail")', context);
  ok(texts.some(x => x.indexOf(fail) === 0),
     'the operator must be told the copy failed, got: ' + JSON.stringify(texts));
  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

// The other half: a rejected PROMISE already worked and must keep working,
// and a successful write must still confirm.
cases.push(['Copy confirms on success and reports a rejected promise', async () => {
  const out = nodeFor('#cl-out');
  out.textContent = 'x';
  const realNav = sandbox.navigator;

  // Rejected promise.
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  sandbox.navigator = { clipboard: { writeText: () => Promise.reject(new Error('denied')) } };
  try { sandbox.copyConsole(); await flush(); } finally { sandbox.navigator = realNav; }
  let texts = nodeFor('#toast').children.map(c => c.textContent);
  ok(texts.some(x => x.indexOf(vm.runInContext('t("cl.copyfail")', context)) === 0),
     'a rejected write must report failure, got: ' + JSON.stringify(texts));

  // Successful write.
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  sandbox.navigator = { clipboard: { writeText: () => Promise.resolve() } };
  try { sandbox.copyConsole(); await flush(); } finally { sandbox.navigator = realNav; }
  texts = nodeFor('#toast').children.map(c => c.textContent);
  ok(texts.some(x => x.indexOf(vm.runInContext('t("cl.copied")', context)) === 0),
     'a successful write must confirm, got: ' + JSON.stringify(texts));

  // A clipboard shim that returns a non-promise must still produce an
  // outcome: calling .then on it would throw, and a silent return would leave
  // the operator guessing. A TRUTHY non-thenable is the case that separates a
  // `typeof pending.then` guard from a bare truth test - `undefined` alone
  // would make both behave the same.
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  sandbox.navigator = { language: 'en', clipboard: { writeText: () => ({}) } };
  let escaped = null;
  try { sandbox.copyConsole(); } catch (e) { escaped = e; }
  sandbox.navigator = realNav;
  eq(escaped, null, 'a non-promise clipboard must not throw: ' + (escaped && escaped.message));
  texts = nodeFor('#toast').children.map(c => c.textContent);
  ok(texts.some(x => x.indexOf(vm.runInContext('t("cl.copied")', context)) === 0),
     'a synchronous clipboard reports success once the text is handed over, got: ' + JSON.stringify(texts));

  // No clipboard API at all. P296 changed what this means: the legacy
  // execCommand path is tried first, and the failure is reported only when BOTH
  // are unavailable. execCommandResult=false is that "both unavailable" state -
  // asserting failure with execCommand still succeeding would demand the very
  // defect P296 removes.
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  execCommandResult = false;
  sandbox.navigator = { language: 'en' };
  try { sandbox.copyConsole(); } finally { sandbox.navigator = realNav; }
  texts = nodeFor('#toast').children.map(c => c.textContent);
  ok(texts.some(x => x.indexOf(vm.runInContext('t("cl.copyfail")', context)) === 0),
     'with neither the clipboard API nor a working fallback the copy must ' +
     'report failure, got: ' + JSON.stringify(texts));

  // P296: "no clipboard API" is the NORMAL case for this app, not an edge: the
  // page is served over plain HTTP whenever the listener is bound off loopback,
  // and navigator.clipboard only exists in a secure context. The Copy button was
  // therefore dead on a LAN console. document.execCommand('copy') is the only
  // API left there, so it must be tried before reporting failure.
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  execCommandCalls = [];
  execCommandResult = true;
  sandbox.navigator = { language: 'en' };
  try { sandbox.copyConsole(); } finally { sandbox.navigator = realNav; }
  eq(execCommandCalls, ['copy'],
     'without navigator.clipboard the copy must fall back to ' +
     "document.execCommand('copy'), calls: " + JSON.stringify(execCommandCalls));
  texts = nodeFor('#toast').children.map(c => c.textContent);
  ok(texts.some(x => x.indexOf(vm.runInContext('t("cl.copied")', context)) === 0),
     'a successful fallback must report success, not failure, got: ' +
     JSON.stringify(texts));

  // ...and when the fallback ALSO fails, the failure is reported (no false
  // success - that would be the "told it copied, nothing was copied" lie).
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  execCommandResult = false;
  sandbox.navigator = { language: 'en' };
  try { sandbox.copyConsole(); } finally { sandbox.navigator = realNav; }
  texts = nodeFor('#toast').children.map(c => c.textContent);
  ok(texts.some(x => x.indexOf(vm.runInContext('t("cl.copyfail")', context)) === 0),
     'a failed fallback must still report failure, got: ' + JSON.stringify(texts));

  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

cases.push(['the drops tile counts only the loss family; accept refusals move to faults', async () => {
  // P207: tcp_accept_rejected is a connection the gateway REFUSED (its accept
  // backlog hit kMaxPendingAccepts). It is not a policy drop, but it IS a
  // service loss the operator must see - and before this case the WebUI tile
  // summed only rx_dropped, so a saturated backlog looked identical to an idle
  // gateway. The native UI folds it into its "limits and faults" summary; the
  // WebUI must not silently omit it.
  vm.runInContext('renderTicket.clear();', context);
  statusPayload = {
    gateway: { ip: '192.168.0.1', ipv6: '' },
    stats: { rx_dropped: 5, tcp_accept_rejected: 7 },
    bridge: {},
  };
  await sandbox.refreshStatus();
  const cards = nodeFor('#cards');
  const label = vm.runInContext('t("dash.drops")', context);
  let shown = null;
  for (const card of cards.children) {
    if (card.children.length === 2 && card.children[0].textContent === label) {
      const v = card.children[1];
      shown = v.children.length ? v.children[0].textContent : null;
      break;
    }
  }
  const fmt = (n) => String(vm.runInContext('fmt(' + n + ')', context));
  eq(shown, fmt(5) + ' ',
     'the drops tile must count ONLY the loss sources (rx_dropped=5), got: ' +
        JSON.stringify(shown));

  // Absent key (older build / truncated body) must degrade to rx_dropped alone,
  // never to undefined and never to NaN.
  statusPayload = {
    gateway: { ip: '192.168.0.1', ipv6: '' },
    stats: { rx_dropped: 9 },
    bridge: {},
  };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.refreshStatus();
  let shownAlone = null;
  for (const card of nodeFor('#cards').children) {
    if (card.children.length === 2 && card.children[0].textContent === label) {
      const v = card.children[1];
      shownAlone = v.children.length ? v.children[0].textContent : null;
      break;
    }
  }
  eq(shownAlone, String(fmt(9)) + ' ',
     'without tcp_accept_rejected the tile must show rx_dropped alone, got: ' + JSON.stringify(shownAlone));
}]);

cases.push(['the Web console counts every loss source the native UI sums', async () => {
  // P208: the native dashboard's "dropped packets" is the SUM of five
  // sources (rx_dropped, port-map queue overruns, no neighbour entry,
  // neighbour-table refusals, UDP flow evictions). The Web console summed only
  // two, so the same outage read a different number in the two consoles and
  // three real losses left no trace at all. Same family as P207.
  vm.runInContext('renderTicket.clear();', context);
  statusPayload = {
    gateway: { ip: '192.168.0.1', ipv6: '' },
    stats: {
      rx_dropped: 1, tcp_accept_rejected: 2,
      portmap_send_dropped: 4, mac_misses: 8,
    },
    bridge: { neighbor_rejections: 16 },
    udp_flow_evictions: 32,
  };
  await sandbox.refreshStatus();
  const cards = nodeFor('#cards');
  const label = vm.runInContext('t("dash.drops")', context);
  let shown = null;
  for (const card of cards.children) {
    if (card.children.length === 2 && card.children[0].textContent === label) {
      const v = card.children[1];
      shown = v.children.length ? v.children[0].textContent : null;
      break;
    }
  }
  const fmt = (n) => String(vm.runInContext('fmt(' + n + ')', context));
  // P241: the accept-backlog refusal moved to the faults tile, so the loss
  // family is 1 + 4 + 8 + 16 + 32 = 61.
  eq(shown, fmt(61) + ' ',
     'the drop tile must sum ALL five native-UI loss sources, got: ' +
       JSON.stringify(shown));

  // A response from an older build (only the original keys) must degrade to
  // those keys, never to NaN/undefined.
  statusPayload = {
    gateway: { ip: '192.168.0.1', ipv6: '' },
    stats: { rx_dropped: 5, tcp_accept_rejected: 7 },
    bridge: {},
  };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.refreshStatus();
  let shownOld = null;
  for (const card of nodeFor('#cards').children) {
    if (card.children.length === 2 && card.children[0].textContent === label) {
      const v = card.children[1];
      shownOld = v.children.length ? v.children[0].textContent : null;
      break;
    }
  }
  eq(shownOld, fmt(5) + ' ',
     'older /api/status without the extra counters must keep working on the drops tile, got: ' +
       JSON.stringify(shownOld));
}]);

cases.push(['the Web console faults tile matches the native faults total', async () => {
  // P219/P241: the native dashboard's "limits and faults" is a wider set than
  // the packet-loss sources. Since P210-A/P212/P215/P216 it also counts
  // upstream dial failures, failed ICMP reply rebuilds, UDP/ICMP relay send
  // failures, completion-body errors and worker-thread escapes. P241 split
  // the WebUI into two tiles; this pins the fault family.
  vm.runInContext('renderTicket.clear();', context);
  statusPayload = {
    gateway: { ip: '192.168.0.1', ipv6: '' },
    stats: {
      tcp_accept_rejected: 2, tcp_dial_failed: 128,
      icmp_reply_build_failed: 256, udp_relay_send_failures: 512,
      icmp_relay_send_failures: 1024, handler_errors: 2048,
      thread_errors: 4096, rate_limited: 8192, icmp_tag_exhausted: 16384,
      icmp_too_big: 32768, rate_table_dropped: 65536,
      tx_send_failed_frames: 131072,
    },
    bridge: {},
  };
  await sandbox.refreshStatus();
  const label = vm.runInContext('t("dash.faults")', context);
  let shown = null;
  for (const card of nodeFor('#cards').children) {
    if (card.children.length === 2 && card.children[0].textContent === label) {
      const v = card.children[1];
      shown = v.children.length ? v.children[0].textContent : null;
      break;
    }
  }
  const fmt = (n) => String(vm.runInContext('fmt(' + n + ')', context));
  // 2+128+256+512+1024+2048+4096+8192+16384+32768+65536+131072 = 262022.
  eq(shown, fmt(262022) + ' ',
     'the faults tile must sum every source the native faults total sums, got: ' +
       JSON.stringify(shown));
}]);
cases.push(['the Web console has a separate limits-and-faults tile matching the native set', async () => {
  // P241: the native dashboard publishes TWO tiles with disjoint sets -
  // "drops" (packet-loss sources) and "limits and faults" (capacity,
  // driver, dial and thread failures). The WebUI has ONE tile that folds
  // both families into `dash.drops`, so a capacity refusal (tag pool
  // exhausted, driver send failure) reads as a packet loss and a reply the
  // client never received has no surface of its own.
  vm.runInContext('renderTicket.clear();', context);
  statusPayload = {
    gateway: { ip: '192.168.0.1', ipv6: '' },
    stats: {
      rx_dropped: 1, portmap_send_dropped: 2, mac_misses: 4,
      tcp_accept_rejected: 8, tcp_dial_failed: 16, icmp_reply_build_failed: 32,
      handler_errors: 64, thread_errors: 128, udp_relay_send_failures: 256,
      icmp_relay_send_failures: 512, rate_limited: 1024,
      icmp_tag_exhausted: 2048, icmp_too_big: 4096,
      rate_table_dropped: 8192, tx_send_failed_frames: 16384,
    },
    bridge: { neighbor_rejections: 32768 }, udp_flow_evictions: 65536,
  };
  await sandbox.refreshStatus();
  const dropLabel = vm.runInContext('t("dash.drops")', context);
  const faultLabel = vm.runInContext('t("dash.faults")', context);
  const readTile = (label) => {
    for (const card of nodeFor('#cards').children) {
      if (card.children.length === 2 && card.children[0].textContent === label) {
        const v = card.children[1];
        return v.children.length ? v.children[0].textContent : null;
      }
    }
    return undefined;
  };
  const fmt = (n) => String(vm.runInContext('fmt(' + n + ')', context));
  const dropsShown = readTile(dropLabel);
  const faultsShown = readTile(faultLabel);
  // Loss family only: 1+2+4 + 32768+65536 = 98311.
  eq(dropsShown, fmt(98311) + ' ',
     'the drops tile must count ONLY the loss sources, got: ' +
       JSON.stringify(dropsShown));
  // Fault family: 8+16+32+64+128+256+512+1024+2048+4096+8192+16384 = 32752.
  eq(faultsShown, fmt(32752) + ' ',
     'a dedicated faults tile must exist and sum the native fault set, got: ' +
       JSON.stringify(faultsShown));
}]);
cases.push(['the drops tile names its six sources, not one of them', async () => {
  // P278: the drops tile sums six families (rx_dropped, policy_dropped,
  // portmap_send_dropped, mac_misses, neighbor_rejections,
  // udp_flow_evictions) but its hint said "rx dropped" - the name of ONE
  // family. An operator reading "1.2 K rx dropped" concludes every one of
  // those frames failed to arrive, when most of them were policy refusals
  // (P263 says those need the OPPOSITE response: check the ban list, do not
  // raise ring_capacity). The native tile carries a seven-slot breakdown
  // tooltip; the Web tile carried none, so the only text on screen was the
  // wrong half-name.
  vm.runInContext('renderTicket.clear();', context);
  statusPayload = {
    gateway: { ip: '192.168.0.1', ipv6: '' },
    stats: {
      rx_dropped: 1, policy_dropped: 2, portmap_send_dropped: 4,
      mac_misses: 8,
    },
    bridge: { neighbor_rejections: 16 }, udp_flow_evictions: 32,
  };
  await sandbox.refreshStatus();
  const label = vm.runInContext('t("dash.drops")', context);
  let card = null;
  for (const c of nodeFor('#cards').children) {
    if (c.children.length === 2 && c.children[0].textContent === label) card = c;
  }
  ok(card, 'the dashboard must still render a "' + label + '" tile');
  const hint = card.children[1].children[1].textContent;
  // The hint must not name a single family. `dash.rxdrp` is the rx-only name.
  const rxOnly = vm.runInContext('t("dash.rxdrp")', context);
  ok(hint !== rxOnly,
     'the drops tile sums six families but its hint is still the rx-only name ' +
     JSON.stringify(rxOnly) + ' - an operator reads "rx dropped" and cannot ' +
     'tell a policy refusal (check the ban list) from ring pressure ' +
     '(raise ring_capacity); the two need opposite responses');
  // And the full breakdown must be reachable from the tile: the native tile
  // exposes all six sources on hover, so the Web tile must too.
  const tip = card.children[1].attrs.title;
  ok(typeof tip === 'string' && tip.length > 0,
     'the drops tile must carry a title breakdown like the native ' +
     'SetValueTooltip - got ' + JSON.stringify(tip));
  // Compare WHOLE digit tokens: a substring test would let "1" match "16".
  const tokens = tip.split(/\D+/).filter((t) => t !== '');
  for (const want of ['1', '2', '4', '8', '16', '32']) {
    ok(tokens.includes(want),
       'the drops breakdown must name every source; ' + want + ' is missing ' +
       'from ' + JSON.stringify(tip));
  }
}]);
cases.push(['the faults tile exposes the same twelve-source breakdown as the native', async () => {
  // P272 fixed a native template that carried six %s slots for thirteen
  // values, silently discarding seven counters. The Web faults tile had no
  // breakdown at all, so there was nothing to compare - and the same
  // "total exceeds the sum of the visible parts" reading was available there.
  vm.runInContext('renderTicket.clear();', context);
  statusPayload = {
    gateway: { ip: '192.168.0.1', ipv6: '' },
    stats: {
      rate_limited: 11, icmp_tag_exhausted: 22, icmp_too_big: 33,
      rate_table_dropped: 44, tx_send_failed_frames: 55,
      tcp_accept_rejected: 66, tcp_dial_failed: 77,
      icmp_reply_build_failed: 88, handler_errors: 99,
      thread_errors: 111, udp_relay_send_failures: 222,
      icmp_relay_send_failures: 333,
    },
    bridge: {},
  };
  await sandbox.refreshStatus();
  const label = vm.runInContext('t("dash.faults")', context);
  let card = null;
  for (const c of nodeFor('#cards').children) {
    if (c.children.length === 2 && c.children[0].textContent === label) card = c;
  }
  ok(card, 'the dashboard must still render a "' + label + '" tile');
  const tip = card.children[1].attrs.title;
  ok(typeof tip === 'string' && tip.length > 0,
     'the faults tile must carry a title breakdown like the native ' +
     'SetValueTooltip - got ' + JSON.stringify(tip));
  // Every value stays below 1000, so fmt() renders plain digits and each
  // source is one whole token - "111" and "11" stay distinguishable.
  const tokens = tip.split(/\D+/).filter((t) => t !== '');
  for (const want of ['11', '22', '33', '44', '55', '66', '77', '88', '99',
                      '111', '222', '333']) {
    ok(tokens.includes(want),
       'the faults breakdown must name every source; ' + want + ' is missing ' +
       'from ' + JSON.stringify(tip));
  }
}]);

cases.push(['P278 drops total and tooltip use the bridge API source and exact source labels', async () => {
  const priorLang = vm.runInContext('currentLang', context);
  vm.runInContext('currentLang = "en";', context);
  try {
    vm.runInContext('renderTicket.clear();', context);
    const counts = {
      rx_dropped: 5,
      policy_dropped: 7,
      portmap_send_dropped: 11,
      mac_misses: 13,
      neighbor_rejections: 17,
      udp_flow_evictions: 19,
    };
    const realFetch = sandbox.fetch;
    const rawStatus = JSON.stringify({
      gateway: { ip: '192.0.2.1', ipv6: '' },
      stats: {
        rx_dropped: counts.rx_dropped,
        policy_dropped: counts.policy_dropped,
        portmap_send_dropped: counts.portmap_send_dropped,
        mac_misses: counts.mac_misses,
      },
      bridge: { neighbor_rejections: String(counts.neighbor_rejections) },
      udp_flow_evictions: counts.udp_flow_evictions,
    });
    sandbox.fetch = async (path, opts) => String(path) === '/api/status'
      ? rawTextResponse(rawStatus, 200)
      : realFetch(path, opts);
    try {
      await sandbox.refreshStatus();
    } finally {
      sandbox.fetch = realFetch;
    }

    const label = vm.runInContext('t("dash.drops")', context);
    const card = nodeFor('#cards').children.find((c) =>
      c.children.length === 2 && c.children[0].textContent === label);
    ok(card, 'the drops card must be rendered');
    const total = counts.rx_dropped + counts.policy_dropped +
      counts.portmap_send_dropped + counts.mac_misses +
      counts.neighbor_rejections + counts.udp_flow_evictions;
    const fmt = (n) => String(vm.runInContext('fmt(' + n + ')', context));
    const shown = card.children[1].children[0].textContent;
    eq(shown, fmt(total) + ' ', 'the drops total must sum the six API sources');

    const expectedTip = `Drops: ${fmt(total)} total (rx dropped ${fmt(counts.rx_dropped)}, ` +
      `policy refusals ${fmt(counts.policy_dropped)}, port-map queue ${fmt(counts.portmap_send_dropped)}, ` +
      `no neighbour ${fmt(counts.mac_misses)}, neighbour-table refusals ${fmt(counts.neighbor_rejections)}, ` +
      `UDP flows evicted ${fmt(counts.udp_flow_evictions)})`;
    const tip = card.children[1].attrs.title;
    eq(tip, expectedTip,
       'the tooltip must bind every exact source label/value and repeat the card total');
  } finally {
    vm.runInContext('currentLang = ' + JSON.stringify(priorLang) + ';', context);
  }
}]);

cases.push(['P278 faults total and tooltip use the same twelve named sources', async () => {
  const priorLang = vm.runInContext('currentLang', context);
  vm.runInContext('currentLang = "en";', context);
  try {
    vm.runInContext('renderTicket.clear();', context);
    const sources = [
      ['rate_limited', 11], ['icmp_tag_exhausted', 23], ['icmp_too_big', 37],
      ['rate_table_dropped', 41], ['tx_send_failed_frames', 53],
      ['tcp_accept_rejected', 67], ['tcp_dial_failed', 71],
      ['icmp_reply_build_failed', 83], ['handler_errors', 89],
      ['thread_errors', 97], ['udp_relay_send_failures', 101],
      ['icmp_relay_send_failures', 107],
    ];
    const stats = Object.fromEntries(sources);
    statusPayload = {
      gateway: { ip: '192.0.2.1', ipv6: '' }, stats,
      bridge: { neighbor_rejections: 0 }, udp_flow_evictions: 0,
    };
    await sandbox.refreshStatus();

    const label = vm.runInContext('t("dash.faults")', context);
    const card = nodeFor('#cards').children.find((c) =>
      c.children.length === 2 && c.children[0].textContent === label);
    ok(card, 'the faults card must be rendered');
    const total = sources.reduce((sum, [, value]) => sum + value, 0);
    const fmt = (n) => String(vm.runInContext('fmt(' + n + ')', context));
    eq(card.children[1].children[0].textContent, fmt(total) + ' ',
       'the faults total must sum all twelve sources');

    const labels = [
      'rate limited', 'ICMP tag pool exhausted', 'reply too large',
      'source-rate-table refusals', 'driver send failures', 'accept refusals',
      'upstream dial failures', 'ICMP reply rebuild failures', 'handler errors',
      'worker thread escapes', 'UDP relay send failures', 'ICMP relay send failures',
    ];
    const parts = sources.map(([, value], i) => `${labels[i]} ${fmt(value)}`);
    const expectedTip = `Limits and faults: ${fmt(total)} total (${parts.join(', ')})`;
    eq(card.children[1].attrs.title, expectedTip,
       'the tooltip must bind all twelve exact labels/values and repeat the card total');
  } finally {
    vm.runInContext('currentLang = ' + JSON.stringify(priorLang) + ';', context);
  }
}]);

cases.push(['P278 preserves a quoted unsafe uint64 counter through the real status API parser', async () => {
  const realFetch = sandbox.fetch;
  const raw = '{"gateway":{"ip":"192.0.2.1","ipv6":""},' +
    '"stats":{"rx_dropped":0},' +
    '"bridge":{"neighbor_rejections":9007199254740993},' +
    '"udp_flow_evictions":0}';
  sandbox.fetch = async (path, opts) => String(path) === '/api/status'
    ? rawTextResponse(raw, 200)
    : realFetch(path, opts);
  try {
    const parsed = await sandbox.api('/api/status');
    eq(parsed.bridge.neighbor_rejections, '9007199254740993',
       'the unsafe uint64 must survive quoteUnsafeIntegers without Number rounding');
    eq(typeof parsed.bridge.neighbor_rejections, 'string',
       'an unsafe uint64 must be represented as its exact decimal string');
    ok(!Object.prototype.hasOwnProperty.call(parsed, 'neighbor_rejections'),
       'the parsed fixture must use bridge.neighbor_rejections, not a legacy top-level field');
  } finally {
    sandbox.fetch = realFetch;
  }
}]);

cases.push(['a long fractional number in a status response is not corrupted by the safe-int pass', async () => {
  // P658: quoteUnsafeIntegers scanned the integer part, saw a decimal point,
  // emitted the integer, then re-entered the loop at the FRACTION and treated
  // its 20 digits as a bare integer - inserting a quote after the dot and
  // producing invalid JSON ({"x":8."721..."}). api() then threw err.network
  // for the WHOLE response, so one long float blanked every dashboard tile.
  const realFetch = sandbox.fetch;
  const raw = '{"gateway":{"ip":"192.0.2.1","ipv6":""},' +
    '"stats":{"rx_dropped":0},' +
    '"bridge":{"neighbor_rejections":0},' +
    '"udp_flow_evictions":0,' +
    '"cpu_ratio":8.72111383722654442297}';
  sandbox.fetch = async (path, opts) => String(path) === '/api/status'
    ? rawTextResponse(raw, 200)
    : realFetch(path, opts);
  try {
    const parsed = await sandbox.api('/api/status');
    eq(parsed.gateway.ip, '192.0.2.1',
       'a long fractional field must not turn the whole response into err.network');
    ok(typeof parsed.cpu_ratio === 'number' && parsed.cpu_ratio > 8 && parsed.cpu_ratio < 9,
       'the fractional number must survive as a number, got: ' + JSON.stringify(parsed.cpu_ratio));
  } finally {
    sandbox.fetch = realFetch;
  }
}]);

cases.push(['P278 counts a quoted unsafe uint64 from bridge.neighbor_rejections without string concatenation', async () => {
  const realFetch = sandbox.fetch;
  const unsafe = '9007199254740993';
  const raw = '{"gateway":{"ip":"192.0.2.1","ipv6":""},' +
    '"stats":{"rx_dropped":5,"policy_dropped":7,"portmap_send_dropped":11,"mac_misses":13},' +
    '"bridge":{"neighbor_rejections":' + unsafe + '},"udp_flow_evictions":17}';
  sandbox.fetch = async (path, opts) => String(path) === '/api/status'
    ? rawTextResponse(raw, 200)
    : realFetch(path, opts);
  try {
    vm.runInContext('renderTicket.clear();', context);
    await sandbox.refreshStatus();
    const label = vm.runInContext('t("dash.drops")', context);
    const card = nodeFor('#cards').children.find((c) =>
      c.children.length === 2 && c.children[0].textContent === label);
    ok(card, 'the drops card must be rendered for a quoted uint64 source');
    const fmtExact = (decimal) => decimal;
    const exactTotal = (BigInt(unsafe) + 5n + 7n + 11n + 13n + 17n).toString();
    eq(card.children[1].children[0].textContent, fmtExact(exactTotal) + ' ',
       'the total must add an exact quoted uint64 to the numeric sibling sources');
    const tip = card.children[1].attrs.title;
    ok(tip.includes(`neighbour-table refusals ${fmtExact(unsafe)}`),
       'the tooltip must retain the quoted uint64 source value, got: ' + JSON.stringify(tip));
    ok(tip.includes(`Drops: ${fmtExact(exactTotal)} total`),
       'the tooltip total must equal the exact source sum, got: ' + JSON.stringify(tip));
  } finally {
    sandbox.fetch = realFetch;
  }
}]);

cases.push(['P278 preserves quoted unsafe uint64 fault sources in both total and tooltip', async () => {
  const realFetch = sandbox.fetch;
  const unsafe = '9007199254740993';
  const raw = '{"gateway":{"ip":"192.0.2.1","ipv6":""},' +
    '"stats":{"rate_limited":5,"icmp_tag_exhausted":7,' +
    '"icmp_too_big":11,"rate_table_dropped":13,' +
    '"tx_send_failed_frames":17,"tcp_accept_rejected":19,' +
    '"tcp_dial_failed":23,"icmp_reply_build_failed":29,' +
    '"handler_errors":31,"thread_errors":37,"udp_relay_send_failures":41,' +
    '"icmp_relay_send_failures":' + unsafe + '},' +
    '"bridge":{"neighbor_rejections":0},"udp_flow_evictions":0}';
  sandbox.fetch = async (path, opts) => String(path) === '/api/status'
    ? rawTextResponse(raw, 200)
    : realFetch(path, opts);
  try {
    vm.runInContext('renderTicket.clear();', context);
    await sandbox.refreshStatus();
    const label = vm.runInContext('t("dash.faults")', context);
    const card = nodeFor('#cards').children.find((c) =>
      c.children.length === 2 && c.children[0].textContent === label);
    ok(card, 'the faults card must be rendered for a quoted uint64 source');
    const fmtExact = (decimal) => decimal;
    const exactTotal = (BigInt(unsafe) + 5n + 7n + 11n + 13n + 17n + 19n +
      23n + 29n + 31n + 37n + 41n).toString();
    eq(card.children[1].children[0].textContent, fmtExact(exactTotal) + ' ',
       'the faults total must add an exact quoted uint64 to its numeric sources');
    const tip = card.children[1].attrs.title;
    ok(tip.includes(`ICMP relay send failures ${fmtExact(unsafe)}`),
       'the faults tooltip must preserve the quoted uint64 source value, got: ' +
         JSON.stringify(tip));
    ok(tip.includes(`Limits and faults: ${fmtExact(exactTotal)} total`),
       'the faults tooltip total must equal the exact source sum, got: ' +
         JSON.stringify(tip));
  } finally {
    sandbox.fetch = realFetch;
  }
}]);

async function p278SeedStaleCards(realFetch) {
  statusPayload = {
    gateway: { ip: '198.51.100.77', ipv6: '' },
    stats: { rx_frames: 123, tx_frames: 45, tcp_accepted: 6,
      rx_dropped: 7654321, policy_dropped: 0,
      portmap_send_dropped: 0, mac_misses: 0 },
    bridge: { neighbor_rejections: 0 }, udp_flow_evictions: 0,
  };
  sandbox.fetch = async (path, opts) => String(path) === '/api/status'
    ? rawTextResponse(JSON.stringify(statusPayload), 200)
    : realFetch(path, opts);
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.refreshStatus();
  ok(nodeFor('#cards').textContent.includes('198.51.100.77'),
     'the successful seed must paint the old gateway: ' +
       JSON.stringify(nodeFor('#cards').textContent));
  ok(!nodeFor('#cards').textContent.includes('err.network'),
     'the successful seed must not paint a dashboard error, got: ' +
       JSON.stringify(nodeFor('#cards').textContent));
}

function p278AssertCardsCleared(kind) {
  const cards = nodeFor('#cards').textContent;
  ok(!cards.includes('198.51.100.77'),
     kind + ' status failure left the previous gateway card visible: ' +
       JSON.stringify(cards));
  ok(!cards.includes('7.7 M'),
     kind + ' status failure left the previous counter card visible: ' +
       JSON.stringify(cards));
  ok(cards.includes(vm.runInContext('t("err.network")', context)),
     kind + ' status failure must paint the translated error placeholder, got: ' +
       JSON.stringify(cards));
}

cases.push(['P278 HTTP error refresh replaces stale dashboard cards', async () => {
  const realFetch = sandbox.fetch;
  try {
    await p278SeedStaleCards(realFetch);
    sandbox.fetch = async (path, opts) => String(path) === '/api/status'
      ? rawTextResponse('{"error":"offline"}', 500)
      : realFetch(path, opts);
    await sandbox.refreshStatus();
    p278AssertCardsCleared('HTTP error');
  } finally {
    sandbox.fetch = realFetch;
    vm.runInContext('renderTicket.clear();', context);
  }
}]);

cases.push(['P278 malformed JSON refresh replaces stale dashboard cards', async () => {
  const realFetch = sandbox.fetch;
  try {
    await p278SeedStaleCards(realFetch);
    sandbox.fetch = async (path, opts) => String(path) === '/api/status'
      ? rawTextResponse('{"gateway":{"ip":"198.51.100.77"', 200)
      : realFetch(path, opts);
    await sandbox.refreshStatus();
    p278AssertCardsCleared('malformed JSON');
  } finally {
    sandbox.fetch = realFetch;
    vm.runInContext('renderTicket.clear();', context);
  }
}]);

cases.push(['P278 malformed counter refresh replaces stale dashboard cards', async () => {
  const realFetch = sandbox.fetch;
  try {
    await p278SeedStaleCards(realFetch);
    sandbox.fetch = async (path, opts) => String(path) === '/api/status'
      ? rawTextResponse(JSON.stringify({
          gateway: { ip: '198.51.100.77', ipv6: '' },
          stats: { rx_dropped: 'not-a-counter' },
          bridge: { neighbor_rejections: 0 }, udp_flow_evictions: 0,
        }), 200)
      : realFetch(path, opts);
    await sandbox.refreshStatus();
    p278AssertCardsCleared('malformed counter');
  } finally {
    sandbox.fetch = realFetch;
    vm.runInContext('renderTicket.clear();', context);
  }
}]);

cases.push(['every dashboard counter uses the same number formatting', async () => {
  vm.runInContext('renderTicket.clear();', context);
  statusPayload = {
    gateway: { ip: '192.168.0.1', ipv6: '' },
    stats: {
      rx_frames: 1234567, tx_frames: 1234567, tcp_accepted: 1234567,
      rx_dropped: 1234567, host_passthrough: 1234567,
      rx_vlan_frames: 1234567, tx_vlan_frames: 1234567,
    },
    bridge: {},
  };
  await sandbox.refreshStatus();

  const cards = nodeFor('#cards');
  // The card value is the element whose text the number lands in; find each
  // tile by its label so the assertion names the tile it is about.
  // paintCards builds: div.card > (div.k label, div.v > (span value, small hint))
  const valueFor = (labelKey) => {
    const label = vm.runInContext('t(' + JSON.stringify(labelKey) + ')', context);
    for (const card of cards.children) {
      if (card.children.length === 2 && card.children[0].textContent === label) {
        const v = card.children[1];
        return v.children.length ? v.children[0].textContent : null;
      }
    }
    return undefined;
  };

  // paintCards writes the number (and, when the tile has a hint, one separator
  // space) into the value span, with the hint text in a sibling <small>.
  const number = vm.runInContext('String(fmt(1234567))', context);
  ok(number.indexOf('M') >= 0, 'the fixture must be large enough to carry a unit, got: ' + number);
  const withHint = number + ' ';

  // Only dash.tcp carries a hint; every other counter is bare.
  const hinted = { 'dash.tcp': true, 'dash.drops': true, 'dash.pass': true, 'dash.vrx': true, 'dash.vtx': true };
  for (const key of ['dash.rx', 'dash.tx', 'dash.tcp', 'dash.drops', 'dash.pass', 'dash.vrx', 'dash.vtx']) {
    const shown = valueFor(key);
    eq(shown, hinted[key] ? withHint : number,
       key + ' must use the shared counter formatting; every tile shows the same counter here, so they must agree on the number');
  }

  statusPayload = {
    gateway: { ip: '192.168.0.1', ipv6: '' },
    stats: { rx_frames: 0, tx_frames: 0, tcp_accepted: 0 },
    bridge: {},
  };
  vm.runInContext('renderTicket.clear(); window.__clientCount = null; window.__clientList = null;', context);
}]);

cases.push(['the device comparator never answers NaN', async () => {
  const pairs = [
    [{}, {}],
    [{ up_bps: 100 }, {}],
    [{ up_bps: {} }, { up_bps: 200 }],
    [{ up_bps: '20' }, { up_bps: '100' }],
    [{ down_bps: true }, { down_bps: [] }],
    [{ last_seen_s: 'x' }, {}],
  ];
  const kinds = ['up', 'down', 'seen', 'rate'];
  for (const key of kinds) {
    for (const [a, b] of pairs) {
      const r = sandbox.deviceCompare(key, a, b);
      ok(typeof r === 'number' && !Number.isNaN(r),
         'deviceCompare(' + key + ') must answer a number, got: ' + String(r) +
         ' for ' + JSON.stringify([a, b]));
    }
  }
  // And it must still order real data correctly in both directions.
  ok(sandbox.deviceCompare('up', { up_bps: 1 }, { up_bps: 2 }) < 0,
     'a smaller upload must compare negative');
  ok(sandbox.deviceCompare('seen', { last_seen_s: 5 }, { last_seen_s: 1 }) < 0,
     'the LONGER-silent client must compare first (age is negated)');
  ok(sandbox.deviceCompare('rate', { up_bps: 1, down_bps: 1 }, { up_bps: 1, down_bps: 1 }) === 0,
     'equal rates must compare zero');
}]);

cases.push(['the device sort compares numbers even when a field is missing', async () => {
  vm.runInContext('renderTicket.clear();', context);
  // Two clients with comparable traffic, plus one whose counter is absent:
  // a response with a missing field must not corrupt the whole ordering.
  clientList = [
    { ip: '10.0.0.1', mac: 'AA:AA:AA:AA:AA:01', up_bps: 100, down_bps: 0, last_seen_s: 1, lan: true },
    { ip: '10.0.0.2', mac: 'AA:AA:AA:AA:AA:02', up_bps: 300, down_bps: 0, last_seen_s: 2, lan: true },
    { ip: '10.0.0.3', mac: 'AA:AA:AA:AA:AA:03', down_bps: 0, last_seen_s: 3, lan: true },
  ];
  nodeFor('#dev-sort').value = 'up';
  nodeFor('#dev-dir').value = 'asc';
  await sandbox.renderDevices();
  // The stub's single-node querySelector returns a fresh element, so read the
  // real rows through the DOM tree the product code actually built.
  const tbody = nodeFor('#dev-table tbody');
  const order = () => tbody.children.map(tr => tr.children[0].textContent);
  const asc = order();
  eq(asc.length, 3, 'all three rows must be painted');
  eq(asc[asc.length - 1], '10.0.0.2',
     'ascending by upload must end with the largest rate, got: ' + JSON.stringify(asc));
  eq(asc[0], '10.0.0.3',
     'the client with no counter sorts as zero, so it comes first, got: ' + JSON.stringify(asc));

  // Descending must be the exact reverse of ascending - that is the promise the
  // shared direction control makes. A NaN in the comparator breaks it.
  nodeFor('#dev-dir').value = 'desc';
  await sandbox.resortDevices();
  const desc = order();
  eq(JSON.stringify(desc), JSON.stringify(asc.slice().reverse()),
     'descending must be the exact reverse of ascending, got: ' + JSON.stringify(desc));

  // A string counter (a listener that formats numbers) must compare as a
  // number, not as text: "20" must sort below "100".
  clientList = [
    { ip: '10.0.0.9', mac: 'BB:BB:BB:BB:BB:09', up_bps: '20', down_bps: 0, last_seen_s: 1, lan: true },
    { ip: '10.0.0.10', mac: 'BB:BB:BB:BB:BB:10', up_bps: '100', down_bps: 0, last_seen_s: 2, lan: true },
  ];
  nodeFor('#dev-dir').value = 'asc';
  // renderDevices() refetches; resortDevices() would repaint the OLD cache.
  await sandbox.renderDevices();
  const numeric = order();
  eq(numeric[0], '10.0.0.9',
     'a numeric STRING must sort numerically, not lexically ("20" < "100"), got: ' + JSON.stringify(numeric));

  // The other three keys must survive the same malformed data. Each one is a
  // separate branch of the comparator, and a branch that still subtracts raw
  // fields would return NaN for the very same input.
  const sortWith = async (key, list) => {
    clientList = list;
    nodeFor('#dev-sort').value = key;
    nodeFor('#dev-dir').value = 'asc';
    await sandbox.renderDevices();
    return order();
  };
  // One entry is missing BOTH counters and its age. Raw arithmetic turns each
  // of those into NaN, and a NaN comparator result lets the engine leave the
  // list in any order - so the property that has to hold is the ORDER OF THE
  // OTHER rows, not the position of the malformed one.
  const malformed = [
    { ip: '10.0.0.1', mac: 'CC:CC:CC:CC:CC:01', up_bps: 100, down_bps: 10, last_seen_s: 5, lan: true },
    { ip: '10.0.0.2', mac: 'CC:CC:CC:CC:CC:02', lan: true },
    { ip: '10.0.0.3', mac: 'CC:CC:CC:CC:CC:03', up_bps: 200, down_bps: 30, last_seen_s: 1, lan: true },
  ];

  // down_bps: 10, (missing -> 0), 30. The two real values must stay ordered
  // regardless of where the malformed row lands.
  const byDown = await sortWith('down', malformed);
  ok(byDown.indexOf('10.0.0.1') < byDown.indexOf('10.0.0.3'),
     'downlink sort must keep the two real counters in order, got: ' + JSON.stringify(byDown));
  // last_seen_s is an AGE (batch154): the comparator negates it so ascending
  // puts the LONGEST silent client first. Real ages are 5 and 1, so 10.0.0.1
  // must come before 10.0.0.3 whichever side the malformed row settles on.
  const bySeen = await sortWith('seen', malformed);
  ok(bySeen.indexOf('10.0.0.1') < bySeen.indexOf('10.0.0.3'),
     'age sort must keep the two real ages in order, got: ' + JSON.stringify(bySeen));
  // combined rate: 110, (missing -> 0), 230.
  const byRate = await sortWith('rate', malformed);
  ok(byRate.indexOf('10.0.0.1') < byRate.indexOf('10.0.0.3'),
     'combined-rate sort must keep the two real rates in order, got: ' + JSON.stringify(byRate));

  clientList = [];
  vm.runInContext('window.__clientList = null; renderTicket.clear();', context);
}]);

cases.push(['saving a token proves it before reporting success', async () => {
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  vm.runInContext('warned401 = false;', context);
  localStorage.removeItem('vgww_token');
  const origFetch = sandbox.fetch;
  let probed = 0;
  let seenAuth = null;
  let probePath = null;
  let probeMethod = null;
  sandbox.fetch = async (path, opt) => {
    const h = (opt && opt.headers) || {};
    seenAuth = h['x-auth-token'] === undefined ? null : h['x-auth-token'];
    if (String(path).indexOf('/api/') === 0) {
      probed++;
      probePath = String(path);
      probeMethod = (opt && opt.method) || 'GET';
    }
    return { ok: true, status: 200, async json() { return { ok: true }; }, async text() { return '{}'; } };
  };
  try {
    nodeFor('#tk').value = 'good-token';
    await sandbox.setToken();
  } finally { sandbox.fetch = origFetch; }

  ok(probed > 0, 'saving must ASK the server, not just write localStorage');
  eq(seenAuth, 'good-token', 'the probe must carry the token being saved');
  // batch207: WHICH request proves the credential is the whole point. The
  // guard authenticates non-GET/HEAD requests only, so a GET probe returns 200
  // for ANY token - the old GET /api/config probe "verified" every typo. And
  // POST /api/config must not be used either: it is a FULL replacement, so
  // asking "is this token right?" would rewrite the configuration. Only a
  // read-only write-guarded route answers the question without a side effect.
  eq(probePath, '/api/auth/verify', 'the probe must be the read-only credential endpoint');
  eq(probeMethod, 'POST', 'the probe must be a write request, else the guard never runs');
  eq(localStorage.getItem('vgww_token'), 'good-token', 'an accepted token is stored');
  const texts = nodeFor('#toast').children.map(c => c.textContent);
  const saved = vm.runInContext('t("auth.saved")', context);
  ok(texts.some(x => x.indexOf(saved) === 0), 'a verified token reports success, got: ' + JSON.stringify(texts));
  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

// The other half: a REJECTED token must not be reported as saved, and must
// not replace the token that still works.
cases.push(['a rejected token is not stored and not called saved', async () => {
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  vm.runInContext('warned401 = false;', context);
  localStorage.setItem('vgww_token', 'good-token');
  const origFetch = sandbox.fetch;
  sandbox.fetch = async (path, opt) => {
    if (String(path).indexOf('/api/') === 0) {
      return { ok: false, status: 401, async json() { return { error: 'unauthorized' }; }, async text() { return '{"error":"unauthorized"}'; } };
    }
    return { ok: true, status: 200, async json() { return {}; }, async text() { return '{}'; } };
  };
  try {
    nodeFor('#tk').value = 'wrong-token';
    await sandbox.setToken();
  } finally { sandbox.fetch = origFetch; }

  eq(localStorage.getItem('vgww_token'), 'good-token',
     'a rejected token must NOT replace the working one');
  const texts = nodeFor('#toast').children.map(c => c.textContent);
  const saved = vm.runInContext('t("auth.saved")', context);
  ok(!texts.some(x => x.indexOf(saved) === 0),
     'a rejected token must not be announced as saved, got: ' + JSON.stringify(texts));
  const unauth = vm.runInContext('t("auth.unauthorized")', context);
  ok(texts.some(x => x.indexOf(unauth) === 0),
     'the operator must be told the token was rejected, got: ' + JSON.stringify(texts));
  localStorage.removeItem('vgww_token');
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  vm.runInContext('warned401 = false;', context);
}]);

cases.push(['a rejected token is reported even after a background 401 already warned', async () => {
  // P637: warned401 is a sticky flag cleared only by a SUCCESSFUL request.
  // A dashboard poll while the token is wrong sets it; the dismissible toast
  // expires after 2.6 s but the flag stays. Later the operator explicitly
  // saves ANOTHER wrong token: api() suppresses the 401 toast (warned401 is
  // still true) and saveTokenCandidate suppresses its own report for the
  // auth.unauthorized message - so a deliberate click produces NO feedback.
  // The throttle must distinguish "already warned about the background poll"
  // from "the user just tried to save a bad credential".
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  vm.runInContext('warned401 = true;', context);
  localStorage.setItem('vgww_token', 'good-token');
  const origFetch = sandbox.fetch;
  sandbox.fetch = async (path, opt) => {
    if (String(path).indexOf('/api/auth/verify') >= 0) {
      return { ok: false, status: 401, async json() { return { error: 'unauthorized' }; }, async text() { return '{"error":"unauthorized"}'; } };
    }
    return { ok: true, status: 200, async json() { return {}; }, async text() { return '{}'; } };
  };
  try {
    nodeFor('#tk').value = 'still-wrong';
    await sandbox.setToken();
  } finally { sandbox.fetch = origFetch; }

  eq(localStorage.getItem('vgww_token'), 'good-token',
     'a rejected token must NOT replace the working one');
  const texts = nodeFor('#toast').children.map(c => c.textContent);
  const unauth = vm.runInContext('t("auth.unauthorized")', context);
  ok(texts.some(x => x.indexOf(unauth) === 0),
     'an explicit save of a rejected token must always produce a visible warning, got: ' + JSON.stringify(texts));
  localStorage.removeItem('vgww_token');
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  vm.runInContext('warned401 = false;', context);
}]);

cases.push(['clearing a configured DHCP pool drops the key', async () => {
  vm.runInContext('renderTicket.clear();', context);
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  resetSettingsForm();
  await sandbox.loadSettings(true);
  eq(nodeFor('#set-dhcp-poolstart').value, '192.168.0.100', 'a configured pool loads');
  nodeFor('#set-dhcp-poolstart').value = '';
  nodeFor('#set-dhcp-poolend').value = '';
  configPostReply = { ok: true };
  applyStatusReply = { attempt_id: 0, completed_id: 0, ok: true, error: '' };
  const before = requests.length;
  await sandbox.saveSettings();
  const posts = requests.slice(before).filter(r => r.method === 'POST' && r.path === '/api/config');
  eq(posts.length, 1, 'clearing the pool must still post');
  const cleared = JSON.parse(posts[0].body);
  ok(!('pool' in cleared.dhcp),
     'clearing a CONFIGURED pool must OMIT the key, got: ' + JSON.stringify(cleared.dhcp));
  ok(!('pool_start' in cleared.dhcp) && !('pool_end' in cleared.dhcp),
     'the compat spelling must not appear either, got: ' + JSON.stringify(cleared.dhcp));
  configPayload = null;
  vm.runInContext('renderTicket.clear();', context);
}]);

// batch191 (third half): one bound cleared, the other left in place. The pair
// is unusable, so the key must be dropped rather than posted half-empty.
cases.push(['a half-filled DHCP pool is dropped, not posted', async () => {
  vm.runInContext('renderTicket.clear();', context);
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  resetSettingsForm();
  await sandbox.loadSettings(true);
  nodeFor('#set-dhcp-poolstart').value = '192.168.0.100';
  nodeFor('#set-dhcp-poolend').value = '';
  configPostReply = { ok: true };
  applyStatusReply = { attempt_id: 0, completed_id: 0, ok: true, error: '' };
  const before = requests.length;
  await sandbox.saveSettings();
  const posts = requests.slice(before).filter(r => r.method === 'POST' && r.path === '/api/config');
  eq(posts.length, 1, 'a half-cleared pool must still post');
  const half = JSON.parse(posts[0].body);
  ok(!('pool' in half.dhcp),
     'a half-filled pool must not be posted, got: ' + JSON.stringify(half.dhcp));
  configPayload = null;
  vm.runInContext('renderTicket.clear();', context);
}]);

// batch181: an apply that never reports back must NOT be announced as applied.
// POST /api/config answers {ok:true,note:'applied',apply_id:N} as soon as the
// apply is QUEUED - in UI mode QueueConfigSaveFromWeb() returns immediately and
// the real outcome arrives later through ConfigApplyStatus::Record. The page
// polls /api/config/apply-status for 20 x 250 ms and pollApplyStatus() returns
// null on timeout, treating it the same as "the old origin is gone".
// saveSettings then fell through to `toastT(appliedNote, "success")` - so a slow
// apply (UI thread busy, listener restart, port still held) told the operator the
// configuration was live when it had never been confirmed. Unknown is not success.
cases.push(['an unconfirmed apply is not reported as applied', async () => {
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  await sandbox.loadSettings(true);
  // Port unchanged, so the save takes the normal (non-port-move) path.
  nodeFor('#set-workers').value = '4';
  // Applied, but the outcome is never observed: completed_id stays at 0.
  configPostReply = { ok: true, note: 'applied', apply_id: 7 };
  applyStatusReply = { attempt_id: 7, completed_id: 0, ok: false, error: '' };
  applyStatusPolls = 0;
  vm.runInContext('toasts.length = 0; renderToasts();', context);

  const before = requests.length;
  await sandbox.saveSettings();
  const posts = requests.slice(before).filter(r => r.method === 'POST' && r.path === '/api/config');
  eq(posts.length, 1, 'the save must still post the configuration once');
  ok(applyStatusPolls > 0, 'the page must actually poll for the apply outcome');

  const texts = nodeFor('#toast').children.map(c => c.textContent);
  const applied = vm.runInContext('t("set.saved.applied")', context);
  ok(!texts.some(x => x.startsWith(applied)),
     'an apply whose outcome was never confirmed must not be announced as applied, got: ' + JSON.stringify(texts));
  ok(texts.length > 0, 'the operator must be told something - silence is worse, got none');

  configPostReply = { ok: true };
  applyStatusReply = { attempt_id: 0, completed_id: 0, ok: true, error: '' };
  applyStatusPolls = 0;
  // batch182: the pending message must NOT be painted as an error.
  // "Saved to the file, but the live apply was not confirmed" is deliberately
  // neither success nor failure: the write really happened. Rendering it with
  // the error level paints a var(--danger) red bar and, because #toast is a
  // role=status live region, a screen reader announces it as the failure it is
  // not. The page already ships a neutral .toast-info style - use it.
  const pendingKeyText = vm.runInContext('t("set.saved.pending")', context);
  // batch191: four debug console.error probes were left behind by the
  // batch181. They printed the toast text on every GREEN run - which is
  // exactly how a debug probe hides: the gate still passes, so nothing
  // flags it, and the only symptom is noise nobody reads. The assertions
  // below already carry the same information in their failure messages.
  const kids = nodeFor('#toast').children;
  const pendingEl = kids.find(c => c.textContent.indexOf(pendingKeyText) === 0);
  ok(pendingEl, 'the pending message must be on screen, got: ' + JSON.stringify(texts));
  ok(pendingEl.className.indexOf('toast-error') < 0,
     'an unconfirmed apply is not a failure - it must not be painted as one, class: ' + pendingEl.className);
  ok(pendingEl.className.indexOf('toast-info') >= 0,
     'the unconfirmed apply must use the neutral info level, class: ' + pendingEl.className);
  vm.runInContext('toasts.length = 0; renderToasts();', context);

}]);

// batch181 (the other half): when the apply DOES report back a failure, the
// operator must see that failure named - not the success toast. Both branches
// were dead code under the old stub, because the config POST never answered
// with note:'applied' and apply-status did not exist at all.
cases.push(['a failed apply is reported as a failure, not as success', async () => {
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  await sandbox.loadSettings(true);
  nodeFor('#set-workers').value = '4';
  configPostReply = { ok: true, note: 'applied', apply_id: 9 };
  applyStatusReply = { attempt_id: 9, completed_id: 9, ok: false, error: 'port 8080 is in use' };
  applyStatusPolls = 0;
  vm.runInContext('toasts.length = 0; renderToasts();', context);

  await sandbox.saveSettings();
  const texts = nodeFor('#toast').children.map(c => c.textContent);
  // The named-failure assertion comes FIRST: when both are broken, the message
  // that identifies the defect (the backend's error never arrived) is the
  // useful one - the generic "success was shown" would hide it.
  ok(texts.some(x => x.includes('port 8080 is in use')),
     'the failure the backend named must reach the operator, got: ' + JSON.stringify(texts));
  const applied = vm.runInContext('t("set.saved.applied")', context);
  ok(!texts.some(x => x.startsWith(applied)),
     'a failed apply must not be announced as applied, got: ' + JSON.stringify(texts));

  configPostReply = { ok: true };
  applyStatusReply = { attempt_id: 0, completed_id: 0, ok: true, error: '' };
  applyStatusPolls = 0;
  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

// batch183: a rate must never render as a value that belongs to the next unit.
// fmtRate() rounds to one decimal AFTER choosing the unit from the raw value:
// 1048575 is below 1 MiB, so it takes the KiB branch, and 1048575/1024 =
// 1023.999... rounds up to the string "1024.0KiB". Two numbers one apart then
// read as "1024.0KiB" and "1.0MiB" - a whole unit apart - and "1024.0KiB" is
// a self-contradictory reading, since 1024 KiB IS 1 MiB. The rounding has to
// happen BEFORE the unit is chosen, so a value that rounds up to 1024 moves to
// the next unit instead of printing an impossible number.
// batch184: the same unit-boundary bug the rate formatter had, in the counter
// formatter. fmt() chooses its suffix from the RAW value and rounds afterwards,
// so 999999 prints "1000.0 K" instead of "1.0 M", and 999999999 prints
// "1000.0 M" instead of "1.00 G". These are the dashboard's frame counters
// (dash.rx / dash.tx / dash.drops / dash.pass / dash.vrx / dash.vtx), which grow
// monotonically for as long as the appliance runs - they WILL cross both
// boundaries in normal use, and at that moment two numbers one apart read a whole
// unit apart. Note fmt() also uses a different precision per unit (2 decimals
// for G, 1 for M and K), so the promotion threshold has to respect each one.
// batch185: a missing counter must not reach the screen as the word "undefined".
// refreshStatus() guards four of the nine tiles with `?? 0` but leaves three
// (rx_frames, tx_frames, tcp_accepted) unguarded, and paintCards() writes
// `item.v` straight into textContent. So a /api/status response without those
// keys - an older build, a truncated body, a proxy that drops nulls - paints the
// literal text "undefined" on the dashboard. The asymmetry inside ONE card list
// is the tell: either all the counters are defensive or none are, and the ones
// that already say `?? 0` prove the authors expected the key could be absent.
// batch186: paintCards() itself must never print undefined.
// batch185 patched three CALL SITES with `?? 0`, which fixed the dashboard but
// left the writer fragile: the next card anyone adds is one forgotten `??` away
// from painting "undefined" again. Every other text writer in this file already
// normalises null (makeCell 3339, the table painter 3390, the about/bridge
// setters 3903/3923) - paintCards was the only one that did not. Fix the writer,
// then the call sites stop being load-bearing.
// batch187: repainting a live tile must not strip and re-add its cue.
// paintCards() guards the layout class with `if (card.className !== "card")
// card.className = "card"`. Once a tile is live its className is "card spd",
// so that guard is TRUE on every repaint - it wipes the class list (dropping
// spd) and then classList.toggle() puts spd back. The end state is correct,
// which is why every existing assertion passed, but the element is mutated
// twice per 2-second poll: a real style recalculation and, wherever a
// transition exists, a replayed animation. The base class must be ensured
// without discarding the classes the function itself manages.
cases.push(['a live tile keeps its cue without being rewritten', async () => {
  const host = nodeFor('#cards');
  vm.runInContext('renderTicket.clear();', context);
  sandbox.paintCards(host, [{ k: 'up', v: 1, small: '', spd: true }, { k: 'down', v: 2, small: '' }]);
  const live = host.children[0];
  ok(live.className.indexOf('spd') >= 0, 'the live cue is applied, got: ' + live.className);

  // Repaint the SAME data: nothing about this tile changed.
  const before = live.__classWrites;
  sandbox.paintCards(host, [{ k: 'up', v: 1, small: '', spd: true }, { k: 'down', v: 2, small: '' }]);
  eq(live.__classWrites, before,
     'an unchanged live tile must not be restyled, got ' + (live.__classWrites - before) + ' className write(s)');

  // Turning the cue off must still work, and must not churn the base class.
  const beforeOff = live.__classWrites;
  sandbox.paintCards(host, [{ k: 'up', v: 1, small: '' }, { k: 'down', v: 2, small: '' }]);
  ok(live.className.indexOf('spd') < 0, 'the cue must clear when traffic stops, got: ' + live.className);
  ok(live.className.indexOf('card') >= 0, 'the base class must survive, got: ' + live.className);

  // batch187: if something else stripped the base class (another writer, a
  // restored snapshot), the writer must put it back - otherwise the tile loses
  // its padding/border while the cue keeps working.
  live.className = "spd";
  sandbox.paintCards(host, [{ k: 'up', v: 1, small: '', spd: true }, { k: 'down', v: 2, small: '' }]);
  ok(live.classList.contains('card'),
     'the base class must be restored when it is missing, got: ' + live.className);
  ok(live.__classWrites - beforeOff <= 1,
     'clearing the cue must be a single class change, got ' + (live.__classWrites - beforeOff));

  vm.runInContext('renderTicket.clear();', context);
}]);

cases.push(['the card writer never prints undefined', async () => {
  const host = nodeFor('#cards');
  vm.runInContext('renderTicket.clear();', context);
  // A card with no value, no hint and no label at all: exactly what a
  // half-written row or a renamed API field produces.
  sandbox.paintCards(host, [{ k: 'label', v: 7, small: '' }, { }]);
  const texts = host.children.map(c => c.children[1].textContent);
  eq(texts.length, 2, 'both cards are painted');
  ok(texts[0] === '7', 'a real value is shown as-is, got: ' + JSON.stringify(texts[0]));
  eq(texts[1], '',
     'a card with no value must render empty, not the word undefined, got: ' + JSON.stringify(texts[1]));
  const labels = host.children.map(c => c.children[0].textContent);
  ok(labels.every(x => x.indexOf('undefined') < 0),
     'no label may read undefined, got: ' + JSON.stringify(labels));
  const hints = host.children.map(c => c.children[1].children[1].textContent);
  ok(hints.every(x => x.indexOf('undefined') < 0),
     'no hint may read undefined, got: ' + JSON.stringify(hints));
  // A present hint still gets its separating space, and an absent one does not.
  sandbox.paintCards(host, [{ k: 'a', v: 1, small: '' }, { k: 'b', v: 2, small: 'u' }]);
  eq(host.children[0].children[1].textContent, '1', 'no trailing space without a hint');
  eq(host.children[1].children[1].textContent, '2 u', 'a hint keeps its separating space');
  vm.runInContext('renderTicket.clear();', context);
}]);

// batch189: a client count must come from a LIST, not from whatever .length
// happens to return. `(c.clients || []).length` guards absence but not type:
// an object or a number has no .length (so the tile reads "undefined"), and a
// STRING has one (so "abc" reads as 3 clients). Every other payload read in
// this file already uses Array.isArray - eight of them - so this pair
// (refreshStatus and renderDevices) is the odd one out.
// batch190: Escape must not steal the in-progress edit while an IME is composing.
// The two Enter wirings (ENTER_SUBMITS and the settings form) both skip the key
// while `e.isComposing || e.keyCode === 229`, because during Chinese/Japanese
// composition Enter/Escape belong to the candidate window, not to the page.
// The Escape cancel path - the third keyboard handler, added in batch176 - never
// got that guard. So a half-typed MAC whose candidates are still open is thrown
// away by an Escape that was meant to close the candidate list.
cases.push(['Escape leaves a composing IME alone', async () => {
  const saved = ratelimitRules;
  ratelimitRules = [{ mac: 'AA:BB:CC:DD:EE:09', uplink_kbps: 10, downlink_kbps: 10 }];
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadRateLimits();
  sandbox.editRateLimit('AA:BB:CC:DD:EE:09');
  const macEl = nodeFor('#rl-mac');
  const handlers = (macEl.__on && macEl.__on.keydown) || [];
  const esc = handlers.filter((fn) => {
    let hit = false;
    fn({ key: 'Escape', preventDefault() { hit = true; } });
    return hit;
  });
  ok(handlers.length > 0, 'the MAC field must listen for keys');

  // Re-enter edit mode (the probing call above cancelled it) and check the
  // composition case: Escape during composition must be left to the IME.
  sandbox.editRateLimit('AA:BB:CC:DD:EE:09');
  ok(vm.runInContext('editingMac', context) === 'AA:BB:CC:DD:EE:09',
     'edit mode is active before the composing Escape');
  for (const fn of handlers) {
    fn({ key: 'Escape', isComposing: true, preventDefault() {} });
  }
  eq(vm.runInContext('editingMac', context), 'AA:BB:CC:DD:EE:09',
     'an Escape that belongs to the IME must not abandon the edit');
  // keyCode 229 is the legacy marker some IME paths still send.
  for (const fn of handlers) {
    fn({ key: 'Escape', keyCode: 229, preventDefault() {} });
  }
  eq(vm.runInContext('editingMac', context), 'AA:BB:CC:DD:EE:09',
     'keyCode 229 must be treated as composition too');

  // The language filter is the one input whose whole purpose is typing names,
  // so its Enter handler must skip composition too - otherwise selecting an IME
  // candidate jumps focus into the select and drops the candidates.
  const filter = nodeFor('#lang-filter');
  const fHandlers = (filter.__on && filter.__on.keydown) || [];
  ok(fHandlers.length > 0, 'the language filter must listen for Enter');
  const langsel = nodeFor('#langsel');
  const shownSel = () => {
    langsel.__focused = false;
    return langsel.__focused;
  };
  // During composition the handler must return BEFORE moving focus.
  for (const fn of fHandlers) {
    fn({ key: 'Enter', isComposing: true, preventDefault() {} });
  }
  ok(!langsel.__focused,
     'a composing Enter must not move focus out of the filter');
  for (const fn of fHandlers) {
    fn({ key: 'Enter', keyCode: 229, preventDefault() {} });
  }
  ok(!langsel.__focused,
     'keyCode 229 must not move focus either');
  // And a plain Enter still does move it - otherwise the guard ate the feature.
  for (const fn of fHandlers) {
    fn({ key: 'Enter', preventDefault() {} });
  }
  ok(langsel.__focused,
     'a plain Enter still jumps to the language list');

  // A real Escape must still cancel.
  for (const fn of handlers) fn({ key: 'Escape', preventDefault() {} });
  eq(vm.runInContext('editingMac', context), null, 'a plain Escape still cancels');

  ratelimitRules = saved;
  vm.runInContext('renderTicket.clear();', context);
}]);

cases.push(['a client count is taken from a list, not from .length', async () => {
  const savedClients = clientList.slice();
  vm.runInContext('renderTicket.clear(); window.__clientCount = null; window.__clientList = null;', context);

  for (const bad of [{}, 42, 'abc', true]) {
    clientList = bad;
    vm.runInContext('window.__clientCount = null; window.__clientList = null;', context);
    await sandbox.renderDevices();
    const count = vm.runInContext('window.__clientCount', context);
    eq(count, 0,
       'a non-list clients field must count as zero, got ' + String(count) + ' for ' + JSON.stringify(bad));
  }

  // The tile that displays the count must not read undefined either.
  clientList = {};
  vm.runInContext('window.__clientCount = null; window.__clientList = null; renderTicket.clear();', context);
  await sandbox.refreshStatus();
  const texts = nodeFor('#cards').children.map(c => c.children[1].textContent);
  ok(texts.every(x => x.indexOf('undefined') < 0),

     'the clients tile must not read undefined, got: ' + JSON.stringify(texts));
  // The clients tile is the first card refreshStatus paints, and it is painted
  // The clients tile lives in renderSystem's #host-cards, not refreshStatus's
  // #cards, and it is painted from window.__clientCount. The fallback count
  // refreshStatus computes is written into __clientCount only when it was null
  // and no renderDevices() has run yet.
  // NOTE (batch189): the `clientCount` fallback inside refreshStatus is NOT
  // reachable from this harness - refreshStatus() calls renderDevices() (which
  // fills __clientCount) before renderSystem() paints #host-cards. A sentinel
  // planted in that branch kept every case green, which is how that was proved.
  // The branch is left in place as defensive code, deliberately NOT asserted;
  // asserting it would be a test of code no path executes.
  ok(true, 'see the note above: the fallback branch is defensive, not exercised');
  // The rate-limit and port-map caches must also hold a LIST: editRateLimit()
  // calls .find on the rate-limit cache, and a non-array there is a latent
  // TypeError the moment a future caller reaches it.
  clientList = savedClients;
  ratelimitRules = { not: 'an array' };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadRateLimits();
  ok(Array.isArray(vm.runInContext('window.__rlRules', context)),
     'the rate-limit cache must always be an array');
  // P146 D14: the port-map page no longer caches its list at all (window.__pmRules
  // had no reader), so there is no cache to normalise. What still matters is that
  // a non-list answer cannot break the paint: loadPortMap() guards with
  // Array.isArray at the call site, and the table must render the empty state.
  portmapRules = { not: 'an array' };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadPortMap();
  ok(typeof vm.runInContext('window.__pmRules', context) === 'undefined',
     'the write-only port-map cache must stay gone');
  eq(tableTextOf(nodeFor('#pm-table tbody')), 'No rules yet',
     'a non-list port-map answer must paint the empty state, not a broken row');
  portmapRules = [];
  ratelimitRules = [];

  clientList = savedClients;
  vm.runInContext('window.__clientCount = null; window.__clientList = null; renderTicket.clear();', context);
}]);

cases.push(['a missing counter shows a number, never the word undefined', async () => {
  const saved = JSON.parse(JSON.stringify(statusPayload));
  // The shape an older/partial listener would send: the tier-1 counters absent.
  statusPayload = JSON.parse(JSON.stringify(saved));
  // All three unguarded counters absent, plus one GUARDED one present so the case
  // also proves this is not a test that simply blanks every tile.
  statusPayload.stats = { rx_dropped: 7 };
  statusPayload.gateway = { ip: '192.168.50.1', ipv6: false };
  statusPayload.bridge = { enabled: false };
  statusPayload.dhcp6 = { bridge: { enabled: false } };
  vm.runInContext('renderTicket.clear(); paintCards.clear ? 0 : 0;', context);
  await sandbox.refreshStatus();

  const cards = nodeFor('#cards');
  const texts = cards.children.map(c => c.children[1].textContent);
  ok(texts.length > 0, 'the tiles must be painted');
  const bogus = texts.filter(t2 => t2.indexOf('undefined') >= 0 || t2.indexOf('NaN') >= 0);
  eq(bogus.length, 0,
     'no tile may read undefined/NaN when a counter is absent, got: ' + JSON.stringify(bogus));
  // The PRESENT counter must still show its real value - this is not a test that
  // simply blanks everything.
  ok(texts.some(t2 => t2.indexOf('7') === 0),
     'the counter that WAS sent must still be shown, got: ' + JSON.stringify(texts));

  statusPayload = saved;
  vm.runInContext('renderTicket.clear();', context);
}]);

cases.push(['a counter never prints a value that belongs to the next unit', async () => {
  const fmt = (n) => vm.runInContext('fmt(' + n + ')', context);

  // The invariant first: "1000.0" (and "1000.00") are never correct readings in
  // a scaled unit - they are the next unit spelled wrong.
  const offenders = [];
  const probe = (lo, hi, step) => {
    for (let v = lo; v <= hi; v += step) {
      const txt = String(fmt(v));
      if (/1000(\.0+)?\s*[KMG]/.test(txt)) offenders.push(v + ' -> ' + txt);
    }
  };
  // Coarse sweep of every magnitude, plus a dense sweep of each rounding window.
  probe(1000, 2e9, 100003);
  probe(1e6 - 100, 1e6 - 1, 1);
  probe(1e9 - 100, 1e9 - 1, 1);
  eq(offenders.length, 0,
     'no counter may print 1000 in a scaled unit: ' + offenders.slice(0, 4).join(', '));

  // The two boundaries themselves, as adjacent integers.
  eq(fmt(1e6 - 1), '1.0 M',
     'a value that rounds up to 1000 K is 1.0 M, got: ' + fmt(1e6 - 1));
  eq(fmt(1e9 - 1), '1.00 G',
     'a value that rounds up to 1000 M is 1.00 G, got: ' + fmt(1e9 - 1));

  // Boundaries that were already right and must stay so.
  // Below a thousand the formatter returns the NUMBER unchanged, not a string.
  // Read it through String() so the assertion is about the displayed text and
  // does not silently demand a type change the fix never intended.
  eq(String(fmt(0)), '0', 'zero is not scaled');
  eq(String(fmt(999)), '999', 'just under a thousand stays plain');
  eq(fmt(1000), '1.0 K', 'exactly a thousand');
  eq(fmt(1e6), '1.0 M', 'exactly a million');
  eq(fmt(1e9), '1.00 G', 'exactly a billion');
}]);

// batch188: a formatter must never print NaN or a JSON type name.
// fmt() and fmtRate() guard with `n || 0` / `bps || 0`, which only catches the
// FALSY values. A non-empty string, an object or `true` all pass that guard and
// then either compute NaN (printed as "NaN KiB/s") or concatenate the value
// straight into the unit ("true B/s"). The API sends numbers today, so this is
// about the shape of the guard, not a live backend bug - but the same guard is
// what makes a malformed/truncated response visible on screen as garbage rather
// than as a missing value, and the truncation case is real: JSON cut inside a
// number yields a string or breaks the parse upstream.
cases.push(['a formatter never prints NaN or a type name', async () => {
  // NOTE: the expression is pasted INTO the script source, so a JS STRING value
  // needs its own quotes inside the outer one. `fmtRate('1024')` would pass the
  // NUMBER 1024 (the quotes only delimit the outer string) and quietly stop
  // covering the string path - which is exactly the bug this case exists for.
  const call = (fn, expr) => String(vm.runInContext(fn + '(' + expr + ')', context));
  const rate = (expr) => call('fmtRate', expr);
  const cnt = (expr) => call('fmt', expr);
  const KIB = vm.runInContext('t("rate.kib")', context);
  const B = vm.runInContext('t("rate.b")', context);

  // Things a JSON field can be when it is not the number we expect.
  const badValues = ['"abc"', 'true', '{}', '[]', '"12.5x"', 'null', 'undefined', '""', '" "', 'NaN', 'Infinity', '-Infinity'];
  for (const expr of badValues) {
    const out = rate(expr);
    ok(out.indexOf('NaN') < 0, 'fmtRate(' + expr + ') must not print NaN, got: ' + JSON.stringify(out));
    ok(out.indexOf('true') < 0 && out.indexOf('false') < 0,
       'fmtRate(' + expr + ') must not print a boolean, got: ' + JSON.stringify(out));
    ok(out.indexOf('[object') < 0,
       'fmtRate(' + expr + ') must not print an object, got: ' + JSON.stringify(out));
    const out2 = cnt(expr);
    ok(out2.indexOf('NaN') < 0, 'fmt(' + expr + ') must not print NaN, got: ' + JSON.stringify(out2));
    ok(out2.indexOf('[object') < 0,
       'fmt(' + expr + ') must not print an object, got: ' + JSON.stringify(out2));
    ok(!/^true|^false/.test(out2),
       'fmt(' + expr + ') must not print a boolean, got: ' + JSON.stringify(out2));
  }

  // A numeric string is still usable data - accept it rather than blanking it.
  eq(rate('"1024"'), '1.0' + KIB, 'a numeric string still formats as a rate');
  eq(cnt('"1000"'), '1.0 K', 'a numeric string still formats as a count');
  // A value that cannot be a number falls back to zero, the same meaning the
  // existing `|| 0` guard already gives an absent field.
  eq(rate('"abc"'), '0' + B, 'an unusable value reads as zero');
  eq(cnt('"abc"'), '0', 'an unusable value reads as zero');
  // A boolean is NOT a reading: Number(true) === 1 would have made a malformed
  // field look like one byte per second (or one frame).
  eq(rate('true'), '0' + B, 'a boolean is not a rate');
  eq(cnt('true'), '0', 'a boolean is not a count');
  // An array would coerce to 0 - but that is a coincidence, not a reading.
  eq(rate('[]'), '0' + B, 'an array is not a rate');
  eq(rate('[5]'), '0' + B, 'a non-empty array is not a rate either');
}]);

cases.push(['a rate never prints a value that belongs to the next unit', async () => {
  const render = (bps) => vm.runInContext('fmtRate(' + bps + ')', context);
  const KIB = vm.runInContext('t("rate.kib")', context);
  const MIB = vm.runInContext('t("rate.mib")', context);
  const B = vm.runInContext('t("rate.b")', context);

  // The invariant comes FIRST, and it is checked over a range rather than at two
  // hand-picked points. "1024.0" can never be a correct reading in any unit -
  // it is always the next unit spelled wrong (1024 KiB IS 1 MiB) - so one sweep
  // covers every way the unit choice can go wrong, including ones a later
  // boundary assertion would short-circuit before reaching.
  const offenders = [];
  for (let v = 1024; v <= 3 * 1048576; v += 617) {
    const txt = render(v);
    if (txt.indexOf('1024.0') >= 0) offenders.push(v + ' -> ' + txt);
  // The window that can round UP into "1024.0" is narrow - about 51 counts just
  // below 1 MiB - so the coarse stride above walks straight over it. Sweep every
  // value in that window too.
  for (let v = 1048576 - 80; v < 1048576; v++) {
    const txt = render(v);
    if (txt.indexOf('1024.0') >= 0) offenders.push(v + ' -> ' + txt);
  }
  }
  eq(offenders.length, 0,
     'no unit may print "1024.0": ' + offenders.slice(0, 4).join(', '));

  // Adjacent integers must not straddle a unit boundary in the display either.
  const justUnder = render(1048576 - 1);
  eq(justUnder, '1.0' + MIB,
     'a value that rounds up to 1024 KiB must be shown as 1.0 MiB, got: ' + justUnder);

  // Boundaries that were already right and must stay so.
  eq(render(0), '0' + B, 'zero');
  eq(render(512), '512' + B, 'bytes stay bytes');
  eq(render(1023), '1023' + B, 'just under a KiB');
  eq(render(1024), '1.0' + KIB, 'exactly a KiB');
  eq(render(1048576), '1.0' + MIB, 'exactly a MiB');
}]);

// batch331: the MiB promotion threshold was wrong. fmtRate chose its unit from
// tenths of a MiB (`Math.round(bps / 104857.6) >= 10`), which promotes at
// 1 000 000 B - NOT at 1 MiB (1048576 B). So 996147 B (972.8 KiB) printed
// "1.0 MiB/s", 5.3% high, and the whole 972.8-1023.9 KiB band was unreachable:
// no input could ever produce those readings. The boundary must be where the
// KiB DISPLAY rounds to 1024.0, i.e. 1023.95 KiB = 1048524.8 B.
cases.push(['a rate below one MiB is never shown as "1.0 MiB"', async () => {
  const render = (bps) => vm.runInContext('fmtRate(' + bps + ')', context);
  const KIB = vm.runInContext('t("rate.kib")', context);
  const MIB = vm.runInContext('t("rate.mib")', context);

  // The live values the dashboard actually shows. 996147 B is 972.8 KiB and
  // used to read "1.0 MiB/s" - a 5.3% overstatement.
  eq(render(996147), '972.8' + KIB,
     '996147 B is 972.8 KiB, got: ' + render(996147));
  eq(render(1000000), '976.6' + KIB,
     '1000000 B is 976.6 KiB, got: ' + render(1000000));
  eq(render(1023 * 1024), '1023.0' + KIB,
     'the top of the KiB band stays in KiB, got: ' + render(1023 * 1024));

  // The boundary itself: the largest KiB that still rounds to 1023.9, then the
  // first value whose KiB display would be 1024.0 (so it belongs to MiB).
  eq(render(1048524), '1023.9' + KIB,
     '1048524 B rounds to 1023.9 KiB, got: ' + render(1048524));
  eq(render(1048524.8), '1.0' + MIB,
     'the first value that rounds to 1024.0 KiB is 1.0 MiB, got: ' + render(1048524.8));

  // The whole band below the boundary must never print a MiB unit - this is
  // the range the old threshold made unreachable.
  const offenders = [];
  for (let v = 1024; v < 1048524.8; v += 613) {
    const txt = render(v);
    if (txt.indexOf(MIB) >= 0) offenders.push(v + ' -> ' + txt);
  }
  eq(offenders.length, 0,
     'no rate under 1048524.8 B may print MiB: ' + offenders.slice(0, 4).join(', '));
}]);

// P354: fmtRate() stopped at MiB while the native FormatBps() goes B/KiB/MiB/
// GiB/TiB. On a 10GbE link the Web tile therefore printed "1024.0 MiB/s" where
// the native dashboard printed "1.0 GiB/s" - the exact self-contradictory
// reading batch183/batch331 removed from the KiB/MiB boundary, just one unit
// higher. Both numbers come from the same /api/system payload, so an operator
// comparing the two consoles sees them disagree by a whole unit.
cases.push(['a rate at a GiB never prints "1024.0 MiB"', async () => {
  const render = (bps) => vm.runInContext('fmtRate(' + bps + ')', context);
  const MIB = vm.runInContext('t("rate.mib")', context);
  const GIB = vm.runInContext('t("rate.gib")', context);

  // 1 GiB/s exactly: the native side says "1.0 GiB".
  eq(render(1073741824), '1.0' + GIB,
     'exactly a GiB, got: ' + render(1073741824));
  // The largest value whose KiB/MiB display rounds up still belongs to MiB.
  eq(render(1073689395), '1023.9' + MIB,
     'just below a GiB is 1023.9 MiB, got: ' + render(1073689395));
  eq(render(1073689395.2), '1.0' + GIB,
     'the first value that rounds to 1024.0 MiB is 1.0 GiB, got: ' +
       render(1073689395.2));

  // No rate between 1 MiB and 1 TiB may print a MiB value of 1024.0 or more:
  // that reading contradicts itself (1024 MiB IS a GiB).
  const offenders = [];
  for (let v = 1048576; v < 1099511627776; v *= 1.07) {
    const txt = render(Math.round(v));
    const num = parseFloat(txt);
    if (txt.indexOf(MIB) >= 0 && num >= 1024) {
      offenders.push(Math.round(v) + ' -> ' + txt);
    }
    if (txt.indexOf(MIB) >= 0 && num < 1024) continue;  // legal
  }
  eq(offenders.length, 0,
     'no MiB reading may reach 1024.0: ' + offenders.slice(0, 4).join(', '));
}]);

// batch331: fmt() had no T bucket, so a counter at 1e12 printed "1000.00 G" -
// exactly the self-contradictory reading the function's own comment says it
// removes (1000 G IS 1 T). G is displayed to two decimals, so it promotes when
// ITS display rounds to 1000.00, at 999.995 G = 999995000000 - the same
// "choose the suffix from the ROUNDED display" rule K and M already follow.
cases.push(['a counter at a trillion never prints "1000.00 G"', async () => {
  const fmt = (n) => String(vm.runInContext('fmt(' + n + ')', context));

  eq(fmt(1e12), '1.00 T', 'a trillion is 1.00 T, got: ' + fmt(1e12));
  eq(fmt(5e12), '5.00 T', 'five trillion is 5.00 T, got: ' + fmt(5e12));
  // The boundary as adjacent integers: just below it is still a legal G value.
  eq(fmt(999994999999), '999.99 G',
     'the value below the T boundary is 999.99 G, got: ' + fmt(999994999999));
  eq(fmt(999995000000), '1.00 T',
     'the first value that rounds to 1000.00 G is 1.00 T, got: ' + fmt(999995000000));

  // The invariant over the whole magnitude: "1000" is never correct inside a
  // scaled unit - it is always the next unit spelled wrong.
  const offenders = [];
  for (let v = 1e9; v <= 3e12; v += 1000003) {
    const txt = fmt(v);
    if (/1000(\.0+)?\s*[KMG]/.test(txt)) offenders.push(v + ' -> ' + txt);
  }
  for (let v = 999995000000 - 200; v < 999995000000 + 200; v += 7) {
    const txt = fmt(v);
    if (/1000(\.0+)?\s*[KMG]/.test(txt)) offenders.push(v + ' -> ' + txt);
  }
  eq(offenders.length, 0,
     'no counter may print 1000 in a scaled unit: ' + offenders.slice(0, 4).join(', '));
}]);

// batch331: paintDevices() ran the scope predicate through Array.filter, and
// the predicate itself called $("#dev-scope") on every invocation. The
// neighbour table reaches 4096 rows, so a single 2 s tick issued 4096
// whole-document selector queries for a value that never changes during the
// paint. Read it once and hand it to the pure predicate.
cases.push(['painting the device table reads the scope control once per paint', async () => {
  const tbody = nodeFor('#dev-table tbody');
  nodeFor('#dev-scope').value = 'lan';
  // A full neighbour table: 4096 clients, as the product's own comment states
  // is reachable.
  clientList = [];
  for (let i = 0; i < 4096; i++) {
    clientList.push({
      ip: '10.1.' + ((i >> 8) & 0xff) + '.' + (i & 0xff),
      mac: 'AA:BB:CC:00:' + ((i >> 8) & 0xff).toString(16).padStart(2, '0') +
           ':' + (i & 0xff).toString(16).padStart(2, '0'),
      up_bps: 1000, down_bps: 1000, last_seen_s: 1, lan: (i & 1) === 0,
    });
  }

  // Count document-level selector queries during ONE paint.
  const realQuerySelector = document.querySelector;
  const seen = [];
  document.querySelector = function (sel) {
    seen.push(String(sel));
    return realQuerySelector.call(this, sel);
  };
  try {
    sandbox.window.__clientList = clientList;
    vm.runInContext('paintDevices();', context);
  } finally {
    document.querySelector = realQuerySelector;
  }

  const scopeReads = seen.filter((s) => s === '#dev-scope').length;
  eq(scopeReads, 1,
     'the scope control must be read once per paint, not once per client ' +
     '(got ' + scopeReads + ' reads for ' + clientList.length + ' clients)');
  // A per-client read would be 4096; a per-paint read is a handful, so the
  // whole paint must stay far below the row count.
  ok(seen.length < 16,
     'a paint must not issue a document query per row (got ' + seen.length + ')');

  // The filter still works: half the clients are LAN, so half the rows paint.
  eq(tbody.children.length, 2048, 'the LAN filter must still select half the rows');

  clientList = [];
  nodeFor('#dev-scope').value = 'all';
}]);

cases.push(['an empty/error row spans every column of its table', async () => {
  eq(sandbox.tableSpan('dev-table'), 6, 'dev-table span');
  eq(sandbox.tableSpan('pm-table'), 4, 'pm-table span');
  eq(sandbox.tableSpan('ban-table'), 3, 'ban-table span');
  eq(sandbox.tableSpan('rl-table'), 4, 'rl-table span');
  eq(sandbox.tableSpan('le-v6'), 5, 'le-v6 span');

  // Drive the real failure path: /api/clients refuses, renderDevices writes the
  // network-error row. Its colspan must come from the header, not a stale
  // literal. The tbody is read back from the document AFTER the paint (the
  // paintedRows cache is keyed by element identity, and an earlier case may
  // already have cached this same placeholder - reading the live node is what
  // the operator actually sees either way).
  const tbody = nodeFor('#dev-table tbody');
  tbody.textContent = '';
  const realFetch = sandbox.fetch;
  sandbox.fetch = async () => ({ ok: false, status: 500, async json() { return {}; }, async text() { return 'boom'; } });
  try {
    await sandbox.renderDevices();
  } finally {
    sandbox.fetch = realFetch;
  }
  const live = vm.runInContext("document.querySelector('#dev-table tbody')", context);
  const errCell = firstCell(live);
  ok(errCell && errCell.getAttribute('colspan') === '6',
     `devices error row must span 6 columns, got: ${tableText(live)}`);
}]);

// Let the boot-time chain (activate -> load -> refreshStatus -> renderDevices
// -> renderSystem) settle, then freeze what the page asked for on its own.
// Startup must be ONE burst: the dashboard is loaded exactly once whether the
// first paint comes from applyI18n() or from activate().
await flush();
await flush();
const startupRequests = requests.slice();

// batch170: after a save the page re-reads /api/config so the form shows what
// the server actually stored (it may normalise a value). That reload was
// fire-and-forget: `loadSettings(true)` returns a promise nobody awaited, so a
// failure inside it (the GET after the POST, a normal case right after a
// web-port change moves the listener) became an UNHANDLED REJECTION - the
// console logs an error, no toast is shown, and settingsSnapshot keeps the
// pre-save values, so the dirty badge disagrees with what is on screen.
cases.push(['a failed post-save refresh cannot become an unhandled rejection', async () => {
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  await sandbox.loadSettings(true);

  const realFetch = sandbox.fetch;
  let afterPost = false;
  sandbox.fetch = async (p, o) => {
    const path = String(p);
    if (path === '/api/config' && o && o.method === 'POST') {
      afterPost = true;
      return realFetch(p, o);
    }
    // The save landed; the follow-up read of the same endpoint fails.
    if (path === '/api/config' && afterPost) {
      return { ok: false, status: 500, async json() { return {}; }, async text() { return 'reload-boom'; } };
    }
    return realFetch(p, o);
  };
  const before = rejections.length;
  const toastsBefore = nodeFor('#toast').children.length;
  try {
    await sandbox.saveSettings();
    for (let i = 0; i < 8; i++) await flush();
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
  } finally {
    sandbox.fetch = realFetch;
  }
  ok(afterPost, 'the save itself must have been posted');
  eq(rejections.length, before,
     `a failed post-save refresh must be handled, unhandled: ${JSON.stringify(rejections.slice(before))}`);
  // Swallowing it with `.catch(() => {})` would also satisfy the line above, so
  // require that the operator is actually told: the refresh failure has to
  // reach the live region.
  const text = tableText(nodeFor('#toast'));
  // P201: a non-JSON error body is no longer echoed verbatim (raw markup used to
  // reach the toast). The observable is now the localized network sentence; the
  // intent - the operator is told the refresh failed - is unchanged.
  ok(text.includes(sandbox.t('set.savefail')) && text.includes(sandbox.t('err.network')),
     `a failed post-save refresh must be reported, got: ${JSON.stringify(text)}`);
}]);

// batch171: the router has FOUR parallel statements of "which pages exist":
// the `pages` array (activate()'s allow-list), the `loaders` map (what a page
// actually loads), the nav links in the markup, and the page <section> ids.
// Any one of them can fall out of step, and the failure is silent in the worst
// way: a page missing from `pages` is simply never activated (blank screen, no
// error); a page missing from `loaders` returns Promise.resolve() and never
// fills in. Nothing throws, so no test noticed. Derive all four from the real
// sources and require them to agree.
cases.push(['every advertised page is routable, loadable and painted', async () => {
  const unique = (a) => [...new Set(a)];
  const declared = vm.runInContext('pages.slice()', context);
  const loaderKeys = Object.keys(vm.runInContext('loaders', context));
  // Read the other two from the page itself - never from a list written here.
  // Strip <style> and <script> by replacing them with same-length blanks so the
  // line numbers would still line up, then read the two sets from the markup.
  const markup = html
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, (s) => ' '.repeat(s.length))
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, (s) => ' '.repeat(s.length));
  const navHrefs = unique([...markup.matchAll(/<a\b[^>]*\bhref="#([\w-]+)"/g)].map(m => m[1]));
  const sectionIds = unique([...markup.matchAll(/<section\b[^>]*\bid="page-([\w-]+)"/g)].map(m => m[1]));

  ok(declared.length > 0, 'the router must declare at least one page');
  ok(navHrefs.length > 0, 'the nav must advertise at least one page');
  ok(sectionIds.length > 0, 'the main element must contain at least one page section');

  const missingLoader = declared.filter(p => !loaderKeys.includes(p));
  eq(missingLoader.join(','), '', 'a page in the allow-list with no loader never fills in');
  const extraLoader = loaderKeys.filter(p => !declared.includes(p));
  eq(extraLoader.join(','), '', 'a loader the allow-list cannot reach is dead code');
  const missingSection = declared.filter(p => !sectionIds.includes(p));
  eq(missingSection.join(','), '', 'an activated page with no <section> shows nothing');
  const missingNav = declared.filter(p => !navHrefs.includes(p));
  eq(missingNav.join(','), '', 'a page with no nav link cannot be reached by the operator');
  const orphanSection = sectionIds.filter(p => !declared.includes(p));
  eq(orphanSection.join(','), '', 'a <section> the router cannot activate is unreachable');
}]);

// P575: a crafted deep link (#constructor, #toString) reaches load() through
// applyI18n's reload path without activate()'s whitelist. A plain `loaders[page]`
// lookup hits Object.prototype and CALLS the constructor, whose return value
// has no .catch -> TypeError. Only own keys are real pages.
cases.push(['load() rejects prototype keys from a crafted hash', async () => {
  const poisoned = ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf'];
  const result = vm.runInContext(`(function(){
    var out=[];
    for (var i=0;i<${JSON.stringify(poisoned)}.length;i++){
      var k=${JSON.stringify(poisoned)}[i];
      var threw=false;
      try{ load(k); }catch(e){ threw=true; }
      out.push({key:k, threw:threw});
    }
    return out;
  })()`, context);
  for (const r of result) ok(!r.threw, `load("${r.key}") must not call a prototype method`);
}]);

// batch172: api() returns r.json() with no guard. A 200 whose body is not
// valid JSON (a truncated response while the listener is restarting, a proxy
// that injects an HTML error page, a byte-level cut) makes fetch's json()
// throw a native SyntaxError. errMsg() passes anything without the "err."/"
// "auth." prefix straight through, so the operator sees browser English
// ("Unexpected end of JSON input") in a translated page - the one thing the
// comment above errMsg() says must never happen.
cases.push(['a malformed success body is reported as a network error, not browser English', async () => {
  const realFetch = sandbox.fetch;
  sandbox.fetch = async () => ({
    ok: true,
    status: 200,
    async json() { throw new SyntaxError('Unexpected end of JSON input'); },
    async text() { return '{"gateway":{"ipv4":"192.168.0.1"'; },
  });
  // Drive api() inside the vm so the thrown value and the message the operator
  // would read are both produced by the real code, in its own realm.
  const shown = await vm.runInContext(
    '(async () => { try { await api("/api/system"); return "<no throw>"; }' +
    ' catch (e) { return errMsg(e); } })()', context);
  sandbox.fetch = realFetch;
  eq(shown, sandbox.t('err.network'),
     `a malformed body must read as a network error, got: ${JSON.stringify(shown)}`);
}]);

// P405: api() reads the ERROR body with `await r.text()` outside any
// try/catch. When the connection drops while the response is being read (a
// listener killed mid-answer, a proxy cutting the body), the browser rejects
// that promise with a native English error ("NetworkError: Failed to fetch" /
// "body stream already read") which has no err./auth. prefix - errMsg() passed
// it straight to the toast, the same English leak batch172 fixed for the
// SUCCESS path. A failed body read is a network failure like any other.
cases.push(['a failed error-body read is reported as a network error, not browser English', async () => {
  const realFetch = sandbox.fetch;
  sandbox.fetch = async () => ({
    ok: false,
    status: 500,
    async json() { throw new Error('body stream already read'); },
    async text() { throw new TypeError('NetworkError: Failed to fetch'); },
  });
  const shown = await vm.runInContext(
    '(async () => { try { await api("/api/system"); return "<no throw>"; }' +
    ' catch (e) { return errMsg(e); } })()', context);
  sandbox.fetch = realFetch;
  eq(shown, sandbox.t('err.network'),
     `a failed error-body read must read as a network error, got: ${JSON.stringify(shown)}`);
}]);

// P406: the rule routes answer {"ok":true,"persisted":<bool>}. A mutation
// that landed in memory but could not be written to the rule file is LOST on
// restart; the native UI reports that verdict (controller.cpp:70), and the
// rule health line already carries the same fw.persist_failed sentence - but
// the Web CRUD toasts threw the answer away and announced a plain success.
cases.push(['a rule change that did not reach disk is not toasted as saved', async () => {
  const realFetch = sandbox.fetch;
  const reply = { ok: true, status: 200, async json() { return { ok: true, persisted: false }; }, async text() { return '{"ok":true,"persisted":false}'; } };
  sandbox.fetch = async (path, opts) => {
    if (opts && ((opts.method === 'POST') || (opts.method === 'DELETE'))) return reply;
    return realFetch(path, opts);
  };
  try {
    nodeFor('#page-portmap').hidden = false;
    nodeFor('#pm-proto').value = 'tcp';
    nodeFor('#pm-wan').value = '8080';
    nodeFor('#pm-lanip').value = '192.168.0.7';
    nodeFor('#pm-lanport').value = '80';
    nodeFor('#pm-add').disabled = false;
    vm.runInContext('toasts.length = 0; renderToasts();', context);
    await sandbox.addMapping();
    const box = nodeFor('#toast');
    const texts = box.children.map(c => c.textContent);
    const failed = sandbox.t('fw.persist_failed');
    const added = sandbox.t('pm.added');
    ok(texts.some(x => x.includes(failed)),
       'a persisted:false rule add must report the durability failure, got: ' + JSON.stringify(texts));
    ok(!texts.some(x => x.includes(added)),
       'a persisted:false rule add must NOT report plain success, got: ' + JSON.stringify(texts));

    vm.runInContext('toasts.length = 0; renderToasts();', context);
    await sandbox.delMapping('1', 'tcp 8080');
    const delTexts = box.children.map(c => c.textContent);
    const deleted = sandbox.t('pm.deleted');
    ok(delTexts.some(x => x.includes(failed)),
       'a persisted:false delete must report the durability failure, got: ' + JSON.stringify(delTexts));
    ok(!delTexts.some(x => x.includes(deleted)),
       'a persisted:false delete must NOT report plain success, got: ' + JSON.stringify(delTexts));
  } finally {
    sandbox.fetch = realFetch;
  }
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  nodeFor('#pm-add').disabled = false;
  nodeFor('#pm-wan').value = '8080';
  nodeFor('#pm-lanip').value = '192.168.0.7';
  nodeFor('#pm-lanport').value = '80';
  await sandbox.addMapping();
  ok(nodeFor('#toast').children.map(c => c.textContent).some(x => x.includes(sandbox.t('pm.added'))),
     'a persisted:true rule add must still report success, got: ' + JSON.stringify(nodeFor('#toast').children.map(c => c.textContent)));
  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

// batch173: all three destructive pages asked the same three words:
// "Delete this entry?" - for a port mapping, a firewall entry and a rate limit
// alike. The row buttons already carry the entry in their accessible name
// (batch161), so a screen-reader user hears which one they are on; the
// confirmation dialog - the LAST chance to notice a mis-click - threw that away
// and asked the identical question every time. Derive the text from the row.
cases.push(['a delete confirmation names the entry it is about to remove', async () => {
  const seen = [];
  const realConfirm = sandbox.confirm;
  sandbox.confirm = (msg) => { seen.push(String(msg)); return false; };  // always cancel
  try {
    // Drive the real button, not the handler with invented arguments: the row
    // text reaches the dialog through the generated onclick string, and calling
    // delMapping(7) directly would bypass exactly the thing under test.
    const clickRow = async (tableId, prefix) => {
      const row = nodeFor('#' + tableId + ' tbody').children[0];
      const btn = row.querySelectorAll('button').find(b => b.textContent &&
        String(b.getAttribute('onclick') || '').startsWith(prefix));
      ok(btn, 'the row must expose a ' + prefix + ' button');
      await vm.runInContext(btn.getAttribute('onclick'), context);
    };
    portmapRules = [{ id: 7, proto: 'tcp', wan_port: 8080, lan_ip: '192.168.0.10', lan_port: 80 }];
    await sandbox.loadPortMap();
    await clickRow('pm-table', 'delMapping(');
    bansList = [{ id: 3, kind: 'mac', value: 'AA:BB:CC:DD:EE:FF' }];
    await sandbox.loadBans();
    await clickRow('ban-table', 'delBan(');
    ratelimitRules = [{ mac: 'AA:BB:CC:DD:EE:11', uplink_kbps: 100, downlink_kbps: 200 }];
    await sandbox.loadRateLimits();
    await clickRow('rl-table', 'delRateLimit(');
  } finally {
    sandbox.confirm = realConfirm;
  }
  eq(seen.length, 3, 'each delete must ask exactly once');
  // Every prompt has to contain the data of the row it is about; the shared
  // "Delete this entry?" tail alone is what this case exists to catch.
  ok(seen[0].includes('8080') && seen[0].includes('tcp'),
     `the port-mapping prompt must name the rule, got: ${JSON.stringify(seen[0])}`);
  ok(seen[1].includes('AA:BB:CC:DD:EE:FF'),
     `the firewall prompt must name the value, got: ${JSON.stringify(seen[1])}`);
  ok(seen[2].includes('AA:BB:CC:DD:EE:11'),
     `the rate-limit prompt must name the MAC, got: ${JSON.stringify(seen[2])}`);
  eq(new Set(seen).size, 3, 'the three prompts must not be identical');
}]);

// batch174: a successful add left every field exactly as it was. The obvious
// next action - click "Add rule" again because the form still looks filled in -
// re-sends the identical rule: the server refuses it as a duplicate (or stores a
// second copy), and the operator has no way to tell whether the first one
// landed, because the form still shows it. A successful submit must leave the
// form ready for the NEXT entry, not for a repeat of this one.
cases.push(['a successful add clears the form for the next entry', async () => {
  const setValues = (ids, v) => ids.forEach(id => { nodeFor('#' + id).value = v; });

  // Port mapping: three text fields, one select.
  nodeFor('#pm-add').disabled = false;
  setValues(['pm-wan', 'pm-lanip', 'pm-lanport'], '');
  nodeFor('#pm-wan').value = '8080';
  nodeFor('#pm-lanip').value = '192.168.0.10';
  nodeFor('#pm-lanport').value = '80';
  nodeFor('#pm-proto').value = 'tcp';
  await sandbox.addMapping();
  eq(nodeFor('#pm-wan').value, '',
     'the WAN port must be cleared after a successful add');
  eq(nodeFor('#pm-lanip').value, '',
     'the LAN IP must be cleared after a successful add');
  eq(nodeFor('#pm-lanport').value, '',
     'the LAN port must be cleared after a successful add');

  // Firewall: two fields.
  nodeFor('#ban-add').disabled = false;
  nodeFor('#ban-value').value = 'AA:BB:CC:DD:EE:FF';
  await sandbox.addBan();
  eq(nodeFor('#ban-value').value, '',
     'the value must be cleared after a successful block');

  // Rate limit: three fields.
  nodeFor('#rl-add').disabled = false;
  nodeFor('#rl-mac').value = 'AA:BB:CC:DD:EE:01';
  nodeFor('#rl-up').value = '100';
  nodeFor('#rl-down').value = '200';
  await sandbox.addRateLimit();
  eq(nodeFor('#rl-mac').value, '',
     'the MAC must be cleared after a successful limit');
  eq(nodeFor('#rl-up').value, '',
     'the uplink must be cleared after a successful limit');
  eq(nodeFor('#rl-down').value, '',
     'the downlink must be cleared after a successful limit');
}]);

// batch176: hitting [Edit] filled the three fields and set editingMac, but
// nothing on screen changed - the button still said "Limit" and nothing marked
// the row or the form as being in an edit. An operator who changed their mind
// had no way out: there was no cancel, and the only exits were to reload the
// page, to hand-edit all three fields, or to submit - and submitting would
// replace the rule they had just decided not to touch.
cases.push(['entering the rate-limit edit state is visible and cancellable', async () => {
  ratelimitRules = [{ mac: 'AA:BB:CC:DD:EE:22', uplink_kbps: 100, downlink_kbps: 200 }];
  await sandbox.loadRateLimits();

  sandbox.editRateLimit('AA:BB:CC:DD:EE:22');
  eq(nodeFor('#rl-mac').value, 'AA:BB:CC:DD:EE:22', 'edit fills the MAC');
  // 1. The submit button must announce what it will now do. "Limit" would
  //    silently replace an existing rule instead of adding one.
  // The button's label lives in its data-i18n attribute (applyI18n renders it);
  // asserting the KEY is what product code actually changes, and it does not
  // depend on the stub having walked the whole markup.
  eq(nodeFor('#rl-add').getAttribute('data-i18n'), 'set.save',
     'the button must say Save while editing, so a click is not read as "add another"');

  // 2. Escape must abandon the edit: fields cleared, button back to Limit, and
  //    the next submit must be a plain add (no replace_mac on the wire).
  const esc = nodeFor('#rl-mac').__on && nodeFor('#rl-mac').__on.keydown;
  ok(Array.isArray(esc) && esc.length > 0, 'the MAC field must listen for Escape');
  let prevented = false;
  for (const fn of esc) fn({ key: 'Escape', preventDefault() { prevented = true; } });
  ok(prevented, 'Escape must be consumed, not bubble to the page');

  eq(nodeFor('#rl-mac').value, '', 'cancelling clears the MAC');
  eq(nodeFor('#rl-up').value, '', 'cancelling clears the uplink');
  eq(nodeFor('#rl-down').value, '', 'cancelling clears the downlink');
  eq(nodeFor('#rl-add').getAttribute('data-i18n'), 'rl.limit',
     'the button must read Limit again once the edit is abandoned');

  const before = requests.length;
  nodeFor('#rl-add').disabled = false;
  nodeFor('#rl-mac').value = 'AA:BB:CC:DD:EE:33';
  nodeFor('#rl-up').value = '7';
  nodeFor('#rl-down').value = '8';
  await sandbox.addRateLimit();
  const posted = requests.slice(before).filter(r => r.method === 'POST' && r.path === '/api/ratelimit');
  eq(posted.length, 1, 'the add must be one POST');
  const body = JSON.parse(posted[0].body);
  eq(body.replace_mac, undefined,
     'after cancelling, the add must not carry the abandoned replace_mac');
}]);

// batch176: batch147 deliberately drops editingMac on every re-render so a stale
// edit context cannot modify a rule the operator stopped looking at. batch176
// then gave the edit state a visible half (the button switches to "Save"). The
// two halves disagree: after a re-render editingMac is null but the button still
// says Save and the fields still hold the old values - so pressing it does a
// PLAIN ADD of the rule that was being edited, creating a duplicate instead of
// modifying it. A mode that is half-reset is worse than one that is never reset.
cases.push(['a re-render leaves no half-open edit state behind', async () => {
  ratelimitRules = [{ mac: 'AA:BB:CC:DD:EE:44', uplink_kbps: 100, downlink_kbps: 200 }];
  await sandbox.loadRateLimits();
  sandbox.editRateLimit('AA:BB:CC:DD:EE:44');
  eq(nodeFor('#rl-add').getAttribute('data-i18n'), 'set.save', 'the edit is on');

  // Any re-render (navigating away and back, or the 3 s live poll) invalidates
  // the edit context.
  await sandbox.loadRateLimits();

  eq(nodeFor('#rl-add').getAttribute('data-i18n'), 'rl.limit',
     'the button must stop offering "Save" once the edit context is gone');
  eq(nodeFor('#rl-mac').value, '',
     'the fields of the abandoned edit must not stay behind');
  eq(nodeFor('#rl-up').value, '', 'the uplink must be cleared with the context');
  eq(nodeFor('#rl-down').value, '', 'the downlink must be cleared with the context');

  // Behavioural proof: the next submit is a plain add, carrying no replace_mac.
  const before = requests.length;
  nodeFor('#rl-add').disabled = false;
  nodeFor('#rl-mac').value = 'AA:BB:CC:DD:EE:44';
  nodeFor('#rl-up').value = '5';
  nodeFor('#rl-down').value = '6';
  await sandbox.addRateLimit();
  const posted = requests.slice(before).filter(r => r.method === 'POST' && r.path === '/api/ratelimit');
  eq(posted.length, 1, 'one POST');
  eq(JSON.parse(posted[0].body).replace_mac, undefined,
     'a re-rendered edit must not silently become a replacement');
}]);

// batch177: a successful save that moves the Web port returns early - it has to,
// because the old origin is about to disappear and the follow-up read would hit
// a dead listener. But that early return also skipped the snapshot refresh, so
// settingsSnapshot kept the PRE-save values. The dirty badge then showed
// "unsaved changes" for a configuration that had just been stored, and the
// operator - who is at that moment being told to move to a new URL - sees a
// form claiming their work is unsaved.
cases.push(['a port-move save still ends the dirty state it created', async () => {
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  await sandbox.loadSettings(true);
  eq(sandbox.syncDirty(), false, 'a freshly loaded form is clean');

  // Change the port so the save takes the "the console moved" exit.
  nodeFor('#set-webport').value = '9090';
  eq(sandbox.syncDirty(), true, 'editing a field must mark the draft dirty');

  const before = requests.length;
  await sandbox.saveSettings();
  const posted = requests.slice(before).filter(r => r.method === 'POST' && r.path === '/api/config');
  eq(posted.length, 1, 'the save must be sent');
  eq(JSON.parse(posted[0].body).web.port, 9090, 'with the edited port');

  eq(sandbox.syncDirty(), false,
     'a save that succeeded must clear the dirty badge, even when it returns early for a port move');
}]);

// P2 port-move BUG: changing web.port makes the POST answer note=applied with
// an apply_id, so saveSettings polls apply-status. The old origin dies during
// the move, so the poll throws err.network and pollApplyStatus reports
// "unreachable". The pending/unreachable branch returned early, so the
// set.moved "new URL" guidance below it was unreachable: the operator was
// told "saved, apply unconfirmed, see logs" but never WHERE to go. This case
// drives the production path (note=applied + apply_id, poll -> err.network)
// and asserts the new address actually reaches the operator.
cases.push(['a port-move whose apply is unreachable still hands out the new URL', async () => {
  vm.runInContext('renderTicket.clear();', context);
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  resetSettingsForm();
  await sandbox.loadSettings(true);
  eq(sandbox.syncDirty(), false, 'a freshly loaded form is clean');

  nodeFor('#set-webport').value = '9090';
  configPostReply = { ok: true, note: 'applied', apply_id: 31 };
  configPostStatus = 200;
  applyStatusPolls = 0;
  const realFetch = sandbox.fetch;
  // The old listener is gone: the apply-status read can never be answered,
  // so pollApplyStatus returns "unreachable" and the pending branch runs.
  sandbox.fetch = async (path, opt) => {
    if (String(path) === '/api/config/apply-status') throw new Error('offline');
    return realFetch(path, opt);
  };
  clearToasts();
  try {
    await sandbox.saveSettings();
  } finally {
    sandbox.fetch = realFetch;
  }

  eq(applyStatusPolls, 0, 'the poll must go through the real transport (stub counts real GETs only)');
  const texts = toastTexts();
  const moved = vm.runInContext('t("set.moved")', context);
  ok(texts.some(x => x.includes(moved) && x.includes(':9090/')),
     'a port move whose apply is unreachable must still show the new URL, got: ' + JSON.stringify(texts));
  eq(sandbox.syncDirty(), false,
     'a stored config is not a draft, even when its live apply is unreachable');

  configPostReply = { ok: true };
  applyStatusPolls = 0;
  clearToasts();
  configPayload = null;
  vm.runInContext('renderTicket.clear();', context);
}]);

cases.push(['a failed live-apply still ends the dirty state of a stored config', async () => {
  // P639: the config POST SUCCEEDED (the file is on disk), but the live apply
  // reported a failure. The page names the failure and returns - without
  // refreshing settingsSnapshot. The form still shows the saved values while
  // the badge keeps saying "unsaved changes", so the operator believes the
  // write never happened and may save again. The pending/unreachable branch
  // already refreshes the snapshot for the same "file was written" reason;
  // the done-but-failed branch must do the same.
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  await sandbox.loadSettings(true);
  eq(sandbox.syncDirty(), false, 'a freshly loaded form is clean');

  nodeFor('#set-workers').value = '4';
  eq(sandbox.syncDirty(), true, 'editing a field must mark the draft dirty');
  configPostReply = { ok: true, note: 'applied', apply_id: 11 };
  applyStatusReply = { attempt_id: 11, completed_id: 11, ok: false, error: 'port 8080 is in use' };
  applyStatusPolls = 0;
  vm.runInContext('toasts.length = 0; renderToasts();', context);

  await sandbox.saveSettings();
  const texts = nodeFor('#toast').children.map(c => c.textContent);
  ok(texts.some(x => x.includes('port 8080 is in use')),
     'the named apply failure must still reach the operator, got: ' + JSON.stringify(texts));
  eq(sandbox.syncDirty(), false,
     'a stored config is not a draft, even when its live apply failed');

  configPostReply = { ok: true };
  applyStatusReply = { attempt_id: 0, completed_id: 0, ok: true, error: '' };
  applyStatusPolls = 0;
  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

// batch179: the page contains no <form> element at all - the four editing areas
// are plain <div class="row">. So pressing Enter in any of their inputs does
// nothing: a keyboard operator has to fill the fields, then Tab all the way to
// the submit button before the entry goes out. Every other desktop form accepts
// Enter as "submit what I just typed"; this one silently swallows it.
cases.push(['Enter submits the add forms instead of doing nothing', async () => {
  const pressEnter = (id) => {
    const el = nodeFor('#' + id);
    const handlers = (el.__on && el.__on.keydown) || [];
    ok(handlers.length > 0, id + ' must listen for keys');
    let prevented = false;
    for (const fn of handlers) fn({ key: 'Enter', preventDefault() { prevented = true; } });
    return prevented;
  };

  // Port mapping: three fields; Enter from any of them must submit once.
  portmapRules = [];
  nodeFor('#pm-add').disabled = false;
  nodeFor('#pm-wan').value = '8080';
  nodeFor('#pm-lanip').value = '192.168.0.10';
  nodeFor('#pm-lanport').value = '80';
  let before = requests.length;
  ok(pressEnter('pm-lanport'), 'Enter must be consumed, not left to the browser');
  await flush();
  eq(requests.slice(before).filter(r => r.method === 'POST' && r.path === '/api/portmap').length, 1,
     'Enter in the port-mapping row must add exactly one rule');

  // Firewall.
  bansList = [];
  nodeFor('#ban-add').disabled = false;
  nodeFor('#ban-value').value = 'AA:BB:CC:DD:EE:99';
  before = requests.length;
  ok(pressEnter('ban-value'), 'Enter must be consumed in the firewall row');
  await flush();
  eq(requests.slice(before).filter(r => r.method === 'POST' && r.path === '/api/bans').length, 1,
     'Enter in the firewall row must block exactly one entry');

  // Rate limit.
  ratelimitRules = [];
  nodeFor('#rl-add').disabled = false;
  nodeFor('#rl-mac').value = 'AA:BB:CC:DD:EE:77';
  nodeFor('#rl-up').value = '10';
  nodeFor('#rl-down').value = '20';
  before = requests.length;
  ok(pressEnter('rl-down'), 'Enter must be consumed in the rate-limit row');
  await flush();
  eq(requests.slice(before).filter(r => r.method === 'POST' && r.path === '/api/ratelimit').length, 1,
     'Enter in the rate-limit row must apply exactly one limit');
}]);

// batch179 (settings half): the settings form has twenty-odd fields and the same
// no-<form> problem. Its Enter handling must be derived from SET_FIELDS, because
// a hand-written list of ids goes stale the moment a field is added - and the
// staleness is silent (the new field simply ignores Enter).
cases.push(['Enter submits the settings form from any of its numeric fields', async () => {
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  await sandbox.loadSettings(true);

  const pressEnter = (id) => {
    const el = nodeFor('#' + id);
    const handlers = (el.__on && el.__on.keydown) || [];
    ok(handlers.length > 0, id + ' must answer Enter');
    let prevented = false;
    for (const fn of handlers) fn({ key: 'Enter', preventDefault() { prevented = true; } });
    return prevented;
  };

  // A field the hand-written list would most likely have missed: the DHCPv6
  // lease seconds, near the end of SET_FIELDS.
  nodeFor('#set-dhcp6-lease').value = '3600';
  const before = requests.length;
  ok(pressEnter('set-dhcp6-lease'), 'Enter must be consumed, not left to the browser');
  await flush();
  eq(requests.slice(before).filter(r => r.method === 'POST' && r.path === '/api/config').length, 1,
     'Enter in a settings field must save exactly once');

  // A <select> is not wired: Enter belongs to the control there.
  eq(((nodeFor('#set-mode').__on || {}).keydown || []).length, 0,
     'Enter must not be hijacked on a select');
}]);

// A rejected save must name the field. The server answers 400 with
// {"error":"invalid configuration rejected","reason":"perf.workers must be a
// number"}; api() translates the error token and appends the reason, so the
// operator reads which of the twenty inputs the loader refused instead of one
// generic sentence. The stub could only answer 200 before, so this path was
// unreachable from any case.
cases.push(['a rejected save shows the field the server named', async () => {
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  resetSettingsForm();
  await sandbox.loadSettings(true);
  nodeFor('#set-workers').value = '8';
  configPostReply = {
    error: 'invalid configuration rejected',
    reason: 'perf.workers must be a number',
  };
  configPostStatus = 400;
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  try {
    await sandbox.saveSettings();
  } finally {
    configPostReply = { ok: true };
    configPostStatus = 200;
  }
  const texts = nodeFor('#toast').children.map(c => c.textContent);
  const translated = vm.runInContext('t("err.invalid configuration rejected")', context);
  ok(texts.some(x => x.includes(translated)),
     'the error token must still be translated, got: ' + JSON.stringify(texts));
  ok(texts.some(x => x.includes('perf.workers must be a number')),
     'the reason the server named must reach the operator, got: ' + JSON.stringify(texts));
  // The token must stay a TOKEN. Folding the reason into the error value would
  // make t("err." + j.error) miss and paint the raw key text ("err.invalid
  // configuration rejected: ...") into the toast.
  ok(!texts.some(x => x.includes('err.invalid configuration rejected')),
     'the error token must be translated, not shown as a key, got: ' + JSON.stringify(texts));
  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

// P129: the binding-cap refusal used to answer 409 with a server-composed
// English sentence ("binding cap reached: N disk binding(s) not merged; ...").
// The page translates the error value with t("err." + j.error), so a composed
// value made the lookup miss and the 461-language fallback painted the raw
// English (and the bare "err." prefix) into the toast. The value must be a
// bare token that the language tables carry.
// P133 W11: the assertion below proves the page translates the token, not
// that the toast is LOCALIZED. Both halves read t() at the moment of the
// check, so a page stuck on the default language scored green: the case
// never called setScriptLang, so currentLang was "en" and t() returned the
// English value on both sides of the comparison. zh-CN carries this token
// ("绑定条目过多"), so the case pins the page to zh-CN and then requires
// the toast to read the zh-CN string. A switch back to en must fail it,
// which is what makes this a test of localization rather than of t().
cases.push(['the binding-cap refusal is a translated token', async () => {
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  resetSettingsForm();
  await sandbox.loadSettings(true);
  configPostReply = { error: 'too many bindings' };
  configPostStatus = 409;
  setScriptLang('zh-CN');
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  try {
    await sandbox.saveSettings();
  } finally {
    configPostReply = { ok: true };
    configPostStatus = 200;
  }
  const texts = nodeFor('#toast').children.map(c => c.textContent);
  const translated = vm.runInContext('t("err.too many bindings")', context);
  ok(translated !== 'too many bindings',
     'the page must be localized for this assertion to mean anything, t() returned the English: ' + JSON.stringify(translated));
  ok(texts.some(x => x.includes(translated)),
     'the error token must be translated, got: ' + JSON.stringify(texts));
  ok(!texts.some(x => x.includes('err.')),
     'the toast must never show the bare "err." key prefix, got: ' + JSON.stringify(texts));
  ok(!texts.some(x => x.includes('binding cap reached')),
     'the server-composed prose must not reach the toast, got: ' + JSON.stringify(texts));
  ok(!texts.some(x => x.includes('disk binding')),
     'the server-composed prose must not reach the toast, got: ' + JSON.stringify(texts));
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  // B1 seam boundary: the stub above feeds the token, so the toast assertions
  // prove the PAGE translates it. The server side of this contract is proven by
  // test_web.cpp:3558/3559/3783/3784 (the 409 body must be the bare token).
  // To keep this case from passing vacuously, re-run the page against the OLD
  // composed value: t("err." + j.error) must miss and paint the bare key into
  // the toast. That is the exact regression the token fixes.
  configPostReply = {
    error: 'binding cap reached: 2 disk binding(s) not merged; remove entries on the bindings page',
  };
  configPostStatus = 409;
  vm.runInContext('toasts.length = 0; renderToasts();', context);
  try {
    await sandbox.saveSettings();
  } finally {
    configPostReply = { ok: true };
    configPostStatus = 200;
  }
  const composedTexts = nodeFor('#toast').children.map(c => c.textContent);
  ok(composedTexts.some(x => x.includes('err.')),
     'a composed error value must miss t() and show the bare "err." prefix, got: ' + JSON.stringify(composedTexts));
  ok(composedTexts.some(x => x.includes('binding cap reached')),
     'a composed error value must reach the toast verbatim, got: ' + JSON.stringify(composedTexts));
  vm.runInContext('toasts.length = 0; renderToasts();', context);
}]);

// ===========================================================================
// P146 W11: the fifteen defects the two-auditor review settled on
// (docs/audit/P146_定案清单.md). Each case names its decision id (D1..D15).
// ===========================================================================
// P279: a merged toast must live a FULL TOAST_MS from the merge, not from the
// first occurrence. The defect: toast() did only `count++` on a merge and kept
// the ORIGINAL expiry timer, so repeating a message shortly before its deadline
// made the "<text> x2" entry vanish immediately - the repeat looked dropped
// while the queue had in fact recorded it.
cases.push(['P279: a merged toast restarts its expiry instead of inheriting the first one', async () => {
  clearToasts();
  timers.length = 0;
  sandbox.toast('same failure', 'error');
  eq(toastTexts(), ['same failure'], 'the first message must be on screen');
  eq(timers.length, 1, 'one on-screen message must own exactly one expiry timer');
  const firstId = timers[0].id;
  const firstMs = timers[0].ms;

  sandbox.toast('same failure', 'error');
  eq(toastTexts(), ['same failure x2'], 'the repeat must merge into the existing entry');
  eq(timers.length, 1, 'the merge must leave exactly ONE pending expiry, not two');
  ok(timers[0].id !== firstId,
     'the surviving expiry must be the one scheduled by the merge, not the first entry\'s');
  eq(timers[0].ms, firstMs, 'the restarted expiry must use the same TOAST_MS window');

  // Drain: the merged entry expires once, exactly at its new deadline.
  eq(drainTimers(), 1, 'exactly one expiry callback is queued');
  eq(toastTexts(), [], 'the merged entry must be gone after its restarted expiry');
}]);

cases.push(['P280: navigating to a page moves focus into it, not just the nav', async () => {
  // Every page container must be programmatically focusable; without
  // tabindex a <section> cannot take focus at all.
  const markup = readFileSync(join(resolve(root), REL), 'utf8');
  const pageNames = vm.runInContext('pages', context);
  for (const name of pageNames) {
    ok(markup.includes(`<section id="page-${name}" tabindex="-1"`),
       `#page-${name} must carry tabindex="-1" so activate() can focus it`);
  }

  // Drive a real navigation and check where focus lands.
  sandbox.location.hash = "#firewall";
  vm.runInContext('activate("#firewall", true)', context);
  for (let i = 0; i < 8; i++) await flush();
  const page = nodeFor("#page-firewall");
  eq(page.hidden, false, "the target page must be shown");
  ok(sandbox.document.activeElement === page,
     "focus must move to the page container, got: " +
     (sandbox.document.activeElement && sandbox.document.activeElement.id));

  // A second navigation must move it again (not stick on the first page).
  vm.runInContext('activate("#about", true)', context);
  for (let i = 0; i < 8; i++) await flush();
  ok(sandbox.document.activeElement === nodeFor("#page-about"),
     "a second navigation must move focus to the new page");
}]);
cases.push(['P282: the real navigation entries move focus, not just activate()', async () => {
  // Both entries reach activate() through the app's own wiring:
  //   * a hashchange (the default action of a nav link click),
  //   * the same-page click handler (no hashchange is produced).
  // The #nav listener lives on the ELEMENT (the stub records it in __on),
  // while hashchange is a window listener.
  const navEl = nodeFor("#nav");
  const navClick = (navEl.__on && navEl.__on.click) || [];
  const hashChange = windowListeners["hashchange"] || [];
  eq(navClick.length, 1, "the #nav click handler must be registered on the element");
  ok(hashChange.length >= 1, "the hashchange listener must be registered");

  // (a) hashchange path - the normal "click a different page" case.
  sandbox.location.hash = "#settings";
  for (const fn of hashChange) fn();
  for (let i = 0; i < 8; i++) await flush();
  ok(sandbox.document.activeElement === nodeFor("#page-settings"),
     "hashchange navigation must move focus into the page, got: " +
     (sandbox.document.activeElement && sandbox.document.activeElement.id));

  // (b) same-page click path - no hashchange, the click handler serves it.
  navClick[0]({ target: { closest: () => ({ hash: "#settings" }) } });
  for (let i = 0; i < 8; i++) await flush();
  ok(sandbox.document.activeElement === nodeFor("#page-settings"),
     "the same-page click handler must move focus into the page");
}]);
cases.push(['P285: the tab title follows the active page, in both directions', async () => {
  // applyI18n() hard-coded "VGWW · " + t("dash.title"), so the browser tab,
  // the taskbar and the history entry said "Dashboard" on EVERY page.
  // Two directions must hold: navigating updates the title, and a language
  // switch re-renders the CURRENT page title (not Dashboard).
  const navEl = nodeFor("#nav");
  const navClick = (navEl.__on && navEl.__on.click) || [];
  const hashChange = windowListeners["hashchange"] || [];

  sandbox.location.hash = "#console";
  for (const fn of hashChange) fn();
  for (let i = 0; i < 8; i++) await flush();
  eq(sandbox.document.title, 'VGWW \u00b7 ' + vm.runInContext('t("cl.title")', context),
     "the title must name the page that is actually open");

  // A same-page click (no hashchange) must not clobber it back to Dashboard.
  navClick[0]({ target: { closest: () => ({ hash: "#console" }) } });
  for (let i = 0; i < 8; i++) await flush();
  eq(sandbox.document.title, 'VGWW \u00b7 ' + vm.runInContext('t("cl.title")', context),
     "a redundant same-page activation must keep the current title");

  // Navigating again must follow.
  sandbox.location.hash = "#settings";
  for (const fn of hashChange) fn();
  for (let i = 0; i < 8; i++) await flush();
  eq(sandbox.document.title, 'VGWW \u00b7 ' + vm.runInContext('t("set.title")', context),
     "a second navigation must update the title again");
}]);
cases.push(['P286: an unsaved settings draft warns before the tab is closed', async () => {
  // The badge already told the operator "unsaved changes", but closing or
  // reloading the tab discarded them without a word: there was no
  // beforeunload handler at all. The browser can only ask on the user's
  // behalf if the page registers one, and it must fire only while the form is
  // actually dirty - a permanent listener trains the user to dismiss it.
  const beforeUnload = windowListeners["beforeunload"] || [];
  eq(beforeUnload.length, 1, "exactly one beforeunload listener must be registered");

  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  sandbox.loadSettings(true);
  for (let i = 0; i < 4; i++) await flush();
  eq(sandbox.syncDirty(), false, "a freshly loaded form is clean");
  eq(beforeUnload[0]({}), undefined,
     "a CLEAN form must not warn (returning a string would show the browser dialog)");

  // Dirty it: the handler must now return a string to trigger the prompt.
  nodeFor("#set-workers").value = "5";
  eq(sandbox.syncDirty(), true, "the edit really made the form dirty");
  ok(typeof beforeUnload[0]({}) === "string",
     "a DIRTY form must ask the browser to confirm, got: " + JSON.stringify(beforeUnload[0]({})));

  // Saving clears it again, so the warning does not outlive the draft.
  configPostReply = { ok: true };
  await sandbox.saveSettings();
  for (let i = 0; i < 4; i++) await flush();
  eq(sandbox.syncDirty(), false, "the save cleared the draft");
  eq(beforeUnload[0]({}), undefined,
     "after saving, the warning must be gone");
  configPostReply = { ok: true };
  configPayload = null;
  clearToasts();
}]);
cases.push(['P287: returning to the tab refreshes immediately, not after a full poll period', async () => {
  // The polls skip while hidden (good), but nothing woke them when the tab
  // came back: the operator switched to the console and saw stale numbers for
  // up to 2 s (dashboard) or 3 s (live pages) before the next tick. There was
  // no visibilitychange handler at all.
  const onVisible = windowListeners["visibilitychange"] || [];
  eq(onVisible.length, 1, "exactly one visibilitychange listener must be registered");

  const statusCount = () => requests.filter((r) => r.path === "/api/status").length;
  nodeFor("#page-dashboard").hidden = false;

  // Coming back to a VISIBLE dashboard page must refresh at once.
  sandbox.document.hidden = false;
  const beforeVisible = statusCount();
  onVisible[0]();
  for (let i = 0; i < 8; i++) await flush();
  ok(statusCount() > beforeVisible,
     "returning to the tab must refresh the dashboard without waiting for the poll");

  // A hidden document must NOT refresh (that is the poll-skip contract).
  sandbox.document.hidden = true;
  try {
    const beforeHidden = statusCount();
    onVisible[0]();
    for (let i = 0; i < 8; i++) await flush();
    eq(statusCount(), beforeHidden,
       "a visibility change while still hidden must not fetch");
  } finally {
    sandbox.document.hidden = false;
  }
}]);
cases.push(['P288: a repaint must not yank the console reader back to the top', async () => {
  // The console repaints every 3 s while the operator is reading it. Replacing
  // textContent clamps scrollTop back to 0, so a reader who had scrolled down
  // to inspect an earlier line was thrown back to the top on every poll - the
  // log was effectively unreadable past the first screen.
  const out = nodeFor("#cl-out");
  // The stub models scrollHeight as one unit per line (a real box grows with
  // its content), so clientHeight is expressed in the same unit.
  out.clientHeight = 10;

  // A long snapshot, scrolled part-way down: the reader is mid-log.
  consoleText = Array.from({ length: 200 }, (_, i) => "line " + i).join("\n");
  await sandbox.loadConsole();
  const midOffset = 70;
  out.scrollTop = midOffset;

  // A new line arrives -> a real repaint is required.
  const before = out.__writes;
  consoleText += "\nline 200";
  await sandbox.loadConsole();
  ok(out.__writes > before, "a changed snapshot must still be repainted");
  ok(out.textContent.includes("line 200"), "the new line must appear");
  eq(out.scrollTop, midOffset,
     "the reader's scroll position must survive the repaint");

  // A reader parked at the BOTTOM must stay pinned, so new lines arrive in
  // view. That is scrollTop == scrollHeight - clientHeight, not 0.
  out.scrollTop = out.scrollHeight - out.clientHeight;
  consoleText += "\nline 201";
  await sandbox.loadConsole();
  eq(out.scrollTop, out.scrollHeight,
     "a reader parked at the bottom stays pinned to the newest line");
}]);
cases.push(['P289: the toast live region announces only the message that changed', async () => {
  // role="status" IMPLIES aria-atomic="true", so any change inside the region
  // makes a screen reader read the WHOLE queue again. With three messages on
  // screen and one arrival (or one language switch, which rewrites every
  // node), the operator hears all three - and the newest may not even be the
  // one announced. The region must opt out of atomicity explicitly.
  clearToasts();
  // The markup must carry the opt-out; role="status" alone implies true.
  const markup = readFileSync(join(resolve(root), REL), "utf8");
  ok(/<div id="toast"[^>]*aria-atomic="false"/.test(markup),
     "the toast live region must declare aria-atomic=\"false\" (role=status implies true)");

  // Behavioural half: the reconciliation must keep one node per message and
  // never rewrite the unchanged ones (that is what makes non-atomic meaningful).
  const box = nodeFor("#toast");
  sandbox.toast("first", "info");
  const nodeA = box.children[box.children.length - 1];
  const writesA = nodeA.__writes;
  sandbox.toast("second", "info");
  sandbox.toast("third", "info");
  eq(toastTexts(), ["first", "second", "third"], "all three are on screen");
  eq(nodeA.__writes, writesA,
     "an unchanged message must not be rewritten (that is what re-announces it)");
  clearToasts();
}]);
function clearToasts() {
  vm.runInContext('toasts.length = 0; renderToasts();', context);
}
function toastTexts() {
  return nodeFor('#toast').children.map((c) => c.textContent);
}

// D1 (P1) - the DHCP pool is ONE [start,end] pair. Clearing only the START
// used to leave the END in the form and post pool:[null,"x"] (setByPath builds
// a JS array, JSON.stringify turns the hole into null, JsonToIpv4(null) is
// false) -> 400 "dhcp.pool malformed ipv4 entry". Clearing only the END
// dropped the whole key and saved. The two directions disagree, and one of
// them cannot be saved at all.
cases.push(['D1: clearing either DHCP pool bound drops the whole pair', async () => {
  for (const [start, end, what] of [['', '192.168.0.200', 'start cleared'],
                                    ['192.168.0.100', '', 'end cleared']]) {
    vm.runInContext('renderTicket.clear();', context);
    configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
    resetSettingsForm();
    await sandbox.loadSettings(true);
    nodeFor('#set-dhcp-poolstart').value = start;
    nodeFor('#set-dhcp-poolend').value = end;
    configPostReply = { ok: true };
    configPostStatus = 200;
    applyStatusReply = { attempt_id: 0, completed_id: 0, ok: true, error: '' };
    const before = requests.length;
    await sandbox.saveSettings();
    const posts = requests.slice(before).filter(r => r.method === 'POST' && r.path === '/api/config');
    eq(posts.length, 1, `${what}: the save must still post once`);
    const sent = JSON.parse(posts[0].body);
    ok(!('pool' in (sent.dhcp || {})),
       `${what}: a half-filled pool is not a value the loader takes - the key must be dropped, got: ` +
       JSON.stringify((sent.dhcp || {}).pool));
    ok(sent.perf.workers === 8,
       `${what}: the rest of the form must still be submitted, got workers=` +
       (sent.perf || {}).workers);
  }
  configPayload = null;
  configPostReply = { ok: true };
  vm.runInContext('renderTicket.clear();', context);
}]);

// D2 (P1) - localStorage can THROW. In a storage-denied context every getItem
// raises SecurityError, and the three unguarded readers sat on the BOOT path
// (authToken -> detectLang -> applyTheme), so the page never got to activate().
cases.push(['D2: a storage layer that throws cannot break the boot chain', async () => {
  const run = (expr) => vm.runInContext(expr, context);
  const realStore = sandbox.localStorage;
  const savedToken = realStore.getItem('vgww_token');
  const savedLang = realStore.getItem('vgww_lang');
  const savedTheme = realStore.getItem('vgww_theme');
  // P628: this case models a fresh session with no in-memory token; clear the
  // session fallback so a refused read falls back to the empty default.
  const savedSessionToken = run('sessionToken');
  run('sessionToken = "";');
  clearToasts();

  const throwing = {
    getItem() { throw new Error('SecurityError: storage is not available'); },
    setItem() { throw new Error('QuotaExceededError'); },
    removeItem() { throw new Error('SecurityError: storage is not available'); },
  };
  sandbox.localStorage = throwing;
  try {
    // Each reader must answer a defensible default instead of raising.
    eq(run('authToken()'), '', 'the token reader must fall back to an empty token');
    clearToasts();
    let langErr = null;
    try { run('detectLang()'); } catch (e) { langErr = e; }
    eq(langErr && langErr.message, null,
       'detectLang must not raise when storage refuses a read: ' + (langErr && langErr.message));
    const lang = run('detectLang()');
    eq(typeof lang === 'string', true, 'detectLang must still answer a language code');
    ok(!!run(`I18N[${JSON.stringify(lang)}]`), 'the answered language must exist in the table');
    clearToasts();
    let themeErr = null;
    try { run('applyTheme()'); } catch (e) { themeErr = e; }
    eq(themeErr && themeErr.message, null,
       'applyTheme must not raise when storage refuses a read: ' + (themeErr && themeErr.message));
    eq(run('document.documentElement.dataset.theme'), 'dark',
       'a refused theme read falls back to the dark default');
    // The boot chain, in order, as the page runs it.
    let bootErr = null;
    try {
      run('document.getElementById("tk").value = authToken();');
      run('currentLang = detectLang();');
      run('applyTheme();');
      run('document.getElementById("langsel").value = currentLang;');
      run('applyI18n(false);');
    } catch (e) { bootErr = e; }
    eq(bootErr && bootErr.message, null,
       'the boot chain must complete with storage denied: ' + (bootErr && bootErr.message));
  } finally {
    sandbox.localStorage = realStore;
    run('sessionToken = ' + JSON.stringify(savedSessionToken || '') + ';');
    if (savedToken !== null) realStore.setItem('vgww_token', savedToken); else realStore.removeItem('vgww_token');
    if (savedLang !== null) realStore.setItem('vgww_lang', savedLang); else realStore.removeItem('vgww_lang');
    if (savedTheme !== null) realStore.setItem('vgww_theme', savedTheme); else realStore.removeItem('vgww_theme');
    run('currentLang = "en"; applyI18n(false);');
  }

  clearToasts();
}]);

// P627 - the storage-denied promise: ui.storefail says "the change applies to
// this session only", so a theme switch MUST take effect for this session even
// when every localStorage write throws. The language switch keeps a session
// variable (currentLang); the theme switch used to re-read localStorage, which
// keeps returning the default, so the switch silently did nothing.
cases.push(['P627: a refused theme write still applies the theme for this session', async () => {
  const run = (expr) => vm.runInContext(expr, context);
  const realStore = sandbox.localStorage;
  const savedTheme = realStore.getItem('vgww_theme');
  clearToasts();

  const throwing = {
    getItem() { throw new Error('SecurityError: storage is not available'); },
    setItem() { throw new Error('QuotaExceededError'); },
    removeItem() { throw new Error('SecurityError: storage is not available'); },
  };
  sandbox.localStorage = throwing;
  try {
    // Start from the dark default, then request light with storage refusing writes.
    run('document.documentElement.dataset.theme = "dark";');
    // Drive the real change handler the way the browser would.
    const sel = nodeFor("#theme-sel");
    sel.value = "light";
    const handlers = (sel.__on && sel.__on.change) || [];
    ok(handlers.length > 0, "the theme picker must register a change handler");
    for (const fn of handlers) fn({ target: sel });
    eq(run('document.documentElement.dataset.theme'), 'light',
       'a refused theme write must still apply the requested theme for this session');
    eq(run('themePref()'), 'light',
       'the session theme preference must survive a refused storage read');
  } finally {
    sandbox.localStorage = realStore;
    if (savedTheme !== null) realStore.setItem('vgww_theme', savedTheme); else realStore.removeItem('vgww_theme');
    run('sessionThemePref = "dark"; sessionThemeOverride = false; applyTheme();');
  }
  clearToasts();
}]);

// D3 (P1) - the device list can only ever hold LAN clients
// P723 (P1) - a FULL QUOTA keeps reads working but refuses writes. P627 made
// the session fallback win only when getItem throws; when the old value is
// still readable, themePref() returned that stale value and the switch was lost.
cases.push(['P723: a full-quota theme write (read still works) applies the session choice', async () => {
  const run = (expr) => vm.runInContext(expr, context);
  const realStore = sandbox.localStorage;
  const savedTheme = realStore.getItem('vgww_theme');
  clearToasts();
  realStore.setItem('vgww_theme', 'dark');
  const quotaStore = {
    getItem(k) { return realStore.getItem(k); },
    setItem() { throw new Error('QuotaExceededError'); },
    removeItem(k) { realStore.removeItem(k); },
  };
  sandbox.localStorage = quotaStore;
  try {
    run("document.documentElement.dataset.theme = 'dark';");
    run("sessionThemePref = 'dark';");
    const sel = nodeFor("#theme-sel");
    sel.value = "light";
    const handlers = (sel.__on && sel.__on.change) || [];
    ok(handlers.length > 0, "the theme picker must register a change handler");
    for (const fn of handlers) fn({ target: sel });
    eq(run("document.documentElement.dataset.theme"), "light",
       "a full-quota theme write must still apply the requested theme for this session");
    eq(run("themePref()"), "light",
       "the session preference must win over the stale stored value when the write failed");
  } finally {
    sandbox.localStorage = realStore;
    run("sessionThemePref = 'dark'; sessionThemeOverride = false; applyTheme();");
    if (savedTheme !== null) realStore.setItem('vgww_theme', savedTheme); else realStore.removeItem('vgww_theme');
  }
  clearToasts();
}]);
// (dataplane.cpp:4093-4099 skips non-LAN, web_api.cpp:2575 emits lan=true), so
// a WAN filter is a control that can only ever show an empty table. Option (a):
// the option is gone, the copy no longer promises WAN traffic, and the filter
// predicate has no branch that no data can reach.
// P724 (P1) - V7 sibling of P723: a FULL QUOTA keeps reads working but refuses
// writes. P628 kept a refused token for the session via sessionToken, but
// authToken() read the stale stored value first, so the newly entered token
// was ignored on every request - the opposite of ui.storefail.
cases.push(['P724: a full-quota token write (read still works) authenticates with the new token', async () => {
  const run = (expr) => vm.runInContext(expr, context);
  const realStore = sandbox.localStorage;
  const savedToken = realStore.getItem('vgww_token');
  clearToasts();
  realStore.setItem('vgww_token', 'old-token');
  run("sessionToken = ''; tokenSaveBusy = false;");
  const quotaStore = {
    getItem(k) { return realStore.getItem(k); },
    setItem() { throw new Error('QuotaExceededError'); },
    removeItem(k) { realStore.removeItem(k); },
  };
  sandbox.localStorage = quotaStore;
  try {
    nodeFor('#tk').value = 'new-token';
    await sandbox.setToken();
    eq(run("authToken()"), "new-token",
       "a full-quota token write must authenticate with the new token for this session");
  } finally {
    sandbox.localStorage = realStore;
    run("sessionToken = ''; tokenSaveBusy = false;");
    if (savedToken !== null) realStore.setItem('vgww_token', savedToken); else realStore.removeItem('vgww_token');
  }
  clearToasts();
}]);
cases.push(['D3: the device page offers no filter that can only be empty', async () => {
  const markup = html
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, (s) => ' '.repeat(s.length))
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, (s) => ' '.repeat(s.length));
  const scope = markup.match(/<select id="dev-scope"[\s\S]*?<\/select\s*>/i);
  ok(scope, 'the device scope control must exist');
  ok(!/value="wan"/i.test(scope[0]),
     'a WAN option can only ever select an empty table; it must not be offered');
  ok(/value="lan"/i.test(scope[0]), 'the LAN option must stay');
  ok(/value="all"/i.test(scope[0]), 'the All option must stay');

  // The predicate is the whole filter: every value the control can hold must
  // select a subset that can actually be non-empty.
  clientList = [
    { ip: '10.0.0.1', mac: 'AA:AA:AA:AA:AA:01', up_bps: 1, down_bps: 1, last_seen_s: 1, lan: true },
    { ip: '10.0.0.2', mac: 'AA:AA:AA:AA:AA:02', up_bps: 1, down_bps: 1, last_seen_s: 1, lan: false },
  ];
  eq(clientList.filter((c) => sandbox.devScopeOf(c, 'lan')).length, 1,
     'the LAN scope must select LAN clients');
  eq(clientList.filter((c) => sandbox.devScopeOf(c, 'all')).length, 2,
     'the All scope must select everything');
  // A stale/hand-written hash of a removed option must not resurrect a filter
  // with no data behind it: an unknown scope falls back to "no filtering"
  // rather than "show nothing".
  eq(clientList.filter((c) => sandbox.devScopeOf(c, 'wan')).length, 2,
     'a scope the control no longer offers must not filter everything out');
  clientList = [];

  // The subtitle must not promise WAN traffic: it appears once per language
  // block and every copy is checked.
  const subs = [...html.matchAll(/"dev\.sub":"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
  ok(subs.length > 400, 'the dev.sub key must be present in the language table');
  const promisesWan = subs.filter((s) => /\bWAN\b/i.test(s) || /外网|外網/.test(s));
  eq(promisesWan.length, 0,
     'no dev.sub translation may promise WAN traffic, got: ' + JSON.stringify(promisesWan.slice(0, 3)));
  ok(subs.every((s) => /\bLAN\b|内网|內網|局域网|局域網/.test(s)),
     'every dev.sub translation must still say the list is the LAN side');
}]);

// D4 (P2) - `.badge{display:inline-block}` is an author rule, and an author
// rule beats the UA sheet's `[hidden]{display:none}`, so the "unsaved changes"
// badge was ALWAYS visible. A stylesheet cannot be computed in this stub, so
// the case pins the two halves that make it work: the page ships an author
// rule that wins, and syncDirty() drives the attribute.
cases.push(['D4: the dirty badge is hidden while the form is clean', async () => {
  const style = (html.match(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/i) || [])[1] || '';
  ok(/\[hidden\]\s*\{[^}]*display\s*:\s*none\s*!important/.test(style),
     'the page must carry an author [hidden]{display:none!important} rule: ' +
     'a UA rule loses to .badge{display:inline-block}');
  const hiddenAt = style.search(/\[hidden\]\s*\{[^}]*display\s*:\s*none\s*!important/);
  const badgeAt = style.search(/\.badge\s*\{/);
  ok(hiddenAt >= 0 && badgeAt >= 0, 'both rules must be present');
  // An author rule wins on !important, not on order... but keep the ordering
  // irrelevant by asserting the important flag (done above). This one only
  // records that the badge rule is still the inline-block one that loses.
  ok(/\.badge\s*\{[^}]*display\s*:\s*inline-block/.test(style),
     'the badge rule is expected to still be inline-block (that is what it must beat)');

  vm.runInContext('renderTicket.clear();', context);
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  resetSettingsForm();
  await sandbox.loadSettings(true);
  const badge = nodeFor('#set-dirty');
  eq(sandbox.syncDirty(), false, 'a freshly loaded form is clean');
  eq(badge.hidden, true, 'a clean form must hide the badge');
  nodeFor('#set-workers').value = '7';
  eq(sandbox.syncDirty(), true, 'an edit is dirty');
  eq(badge.hidden, false, 'a dirty form must show the badge');
  // And a single change back to the server value hides it again.
  nodeFor('#set-workers').value = '8';
  eq(sandbox.syncDirty(), false, 'back to the server value is clean');
  eq(badge.hidden, true, 'the badge must follow the state back');
  configPayload = null;
  vm.runInContext('renderTicket.clear();', context);
}]);

// D5 (P2) - an apply whose outcome cannot be observed is NOT "applied".
// pollApplyStatus returns {state:"unreachable"} when the poll's request fails
// with err.network, and saveSettings had no branch for it, so it fell through
// to the success toast. The page's own batch181 comment says "no answer is not
// applied".
cases.push(['D5: an unobservable apply is reported as pending, not as applied', async () => {
  vm.runInContext('renderTicket.clear();', context);
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  resetSettingsForm();
  await sandbox.loadSettings(true);
  nodeFor('#set-workers').value = '3';
  configPostReply = { ok: true, note: 'applied', apply_id: 11 };
  configPostStatus = 200;
  applyStatusPolls = 0;
  const realFetch = sandbox.fetch;
  // The listener is gone: the apply-status read can never be answered.
  sandbox.fetch = async (path, opt) => {
    const p = String(path);
    if (p === '/api/config/apply-status') throw new Error('offline');
    return realFetch(p, opt);
  };
  clearToasts();
  try {
    await sandbox.saveSettings();
  } finally {
    sandbox.fetch = realFetch;
  }
  eq(applyStatusPolls, 0, 'the poll must go through the real transport (stub counts real GETs only)');
  const texts = toastTexts();
  const applied = vm.runInContext('t("set.saved.applied")', context);
  const pending = vm.runInContext('t("set.saved.pending")', context);
  ok(!texts.some((x) => x.startsWith(applied)),
     'an apply nobody could observe must not be announced as applied, got: ' + JSON.stringify(texts));
  ok(!texts.some((x) => x.startsWith(vm.runInContext('t("set.saved")', context))),
     'nor as the plain "saved" note, which also implies it is in effect, got: ' + JSON.stringify(texts));
  ok(texts.some((x) => x.startsWith(pending)),
     'the honest state is "saved to the file, apply unconfirmed", got: ' + JSON.stringify(texts));
  configPostReply = { ok: true };
  applyStatusPolls = 0;
  configPayload = null;
  vm.runInContext('renderTicket.clear();', context);
  clearToasts();
}]);

// D6 (P2) - the post-save reload is `loadSettings(true)`, which ADOPTS the
// server's values. If the operator typed into the form while the save was in
// flight, that reload overwrites the new draft with pre-save data. Keep the
// draft; only adopt when nothing was typed since the submit.
cases.push(['D6: typing during a save keeps the newer draft', async () => {
  vm.runInContext('renderTicket.clear();', context);
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  resetSettingsForm();
  await sandbox.loadSettings(true);
  nodeFor('#set-workers').value = '4';
  // The save is in flight: the config POST itself is held open (deferredPaths
  // only models GETs - a held POST is the honest way to make the window in
  // which the operator can type exist).
  configPostReply = { ok: true };
  configPostStatus = 200;
  applyStatusReply = { attempt_id: 0, completed_id: 0, ok: true, error: '' };
  const realFetch = sandbox.fetch;
  let release = null;
  let posts = 0;
  sandbox.fetch = async (path, opt) => {
    if (String(path) === '/api/config' && opt && opt.method === 'POST') {
      posts++;
      // Only the FIRST POST is held. A broken implementation that posts again
      // must not hang the case.
      if (posts === 1) await new Promise((res) => { release = res; });
      return { ok: true, status: 200, async json() { return { ok: true }; }, async text() { return '{"ok":true}'; } };
    }
    return realFetch(path, opt);
  };
  const saving = sandbox.saveSettings();
  await flush();
  await flush();
  ok(release !== null, 'the save must be in flight for this case');
  nodeFor('#set-workers').value = 'typed-mid-save';
  release();
  try {
    await saving;
  } finally {
    sandbox.fetch = realFetch;
  }
  await flush();
  eq(nodeFor('#set-workers').value, 'typed-mid-save',
     'a value typed while the save was in flight must survive the post-save reload');
  eq(sandbox.syncDirty(), true,
     'the form must still be reported as a draft (it differs from what was saved)');
  configPayload = null;
  vm.runInContext('renderTicket.clear();', context);
  clearToasts();
}]);

cases.push(['a port-move save keeps a draft typed during the POST', async () => {
  // P645: the port-move branch adopts the LIVE form as the clean snapshot
  // unconditionally (unlike the success and apply-failed branches, which
  // compare against the submit-time key). A value typed while the POST was in
  // flight is therefore declared clean - the badge lies about a draft that
  // still exists. The page is about to move, but until it does the operator
  // sees "no changes" over text they just typed.
  vm.runInContext('renderTicket.clear();', context);
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  resetSettingsForm();
  await sandbox.loadSettings(true);
  nodeFor('#set-webport').value = '9090';
  configPostReply = { ok: true, note: 'applied', apply_id: 21 };
  applyStatusReply = { attempt_id: 21, completed_id: 21, ok: true, error: '' };
  const realFetch = sandbox.fetch;
  let release = null;
  let posts = 0;
  sandbox.fetch = async (path, opt) => {
    if (String(path) === '/api/config' && opt && opt.method === 'POST') {
      posts++;
      if (posts === 1) await new Promise((res) => { release = res; });
      return { ok: true, status: 200, async json() { return { ok: true, note: 'applied', apply_id: 21 }; }, async text() { return '{"ok":true,"note":"applied","apply_id":21}'; } };
    }
    if (String(path).indexOf('/api/config/apply-status') >= 0) {
      return { ok: true, status: 200, async json() { return { attempt_id: 21, completed_id: 21, ok: true, error: '' }; }, async text() { return '{"attempt_id":21,"completed_id":21,"ok":true,"error":""}'; } };
    }
    return realFetch(path, opt);
  };
  const saving = sandbox.saveSettings();
  await flush(); await flush();
  ok(release !== null, 'the save must be in flight for this case');
  nodeFor('#set-workers').value = 'typed-mid-port-move';
  release();
  try { await saving; } finally { sandbox.fetch = realFetch; }
  await flush();
  eq(nodeFor('#set-workers').value, 'typed-mid-port-move',
     'a draft typed during the POST must survive the port-move path');
  eq(sandbox.syncDirty(), true,
     'a port-move save must not clear the badge over a draft typed during the POST');
  configPayload = null;
  vm.runInContext('renderTicket.clear();', context);
  clearToasts();
}]);

// D7 (P2) - "Start with Windows" never echoed the registry. The page only had
// POST /api/autostart; the checkbox reflected nothing and stayed unchecked on
// a machine whose Run key was already set. Nothing on the page may now read it
// from anywhere but the server: the read is the new GET /api/autostart.
// D6b (P146 D6 regression, P146-W11 甲审): the D6 guard must be about a draft
// typed DURING the POST, not about "the form differs from the last snapshot".
// settingsSnapshot is the value the form had at the last load/save - so after
// ANY edit that comparison is true, every ordinary save took the "keep the
// draft" branch, the post-save reload never ran, and the dirty badge stayed lit
// on a configuration that had just been stored. This is the opposite direction
// of D6 and has to be asserted separately: no typing during the POST means the
// server's normalised values MUST come back and the form MUST read clean.
cases.push(['D6b: a normal save adopts the server values and clears the badge', async () => {
  vm.runInContext('renderTicket.clear();', context);
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  resetSettingsForm();
  await sandbox.loadSettings(true);
  eq(sandbox.syncDirty(), false, 'a freshly loaded form is clean');

  // The operator types a value the server will normalise (4 -> 8).
  nodeFor('#set-workers').value = '4';
  eq(sandbox.syncDirty(), true, 'editing must mark the form dirty');

  // The POST succeeds with NO typing in flight. The server keeps its own value,
  // which is what the post-save reload must adopt.
  configPostReply = { ok: true };
  configPostStatus = 200;
  applyStatusReply = { attempt_id: 0, completed_id: 0, ok: true, error: '' };
  const realFetch = sandbox.fetch;
  let posted = 0;
  sandbox.fetch = async (path, opt) => {
    if (String(path) === '/api/config' && opt && opt.method === 'POST') {
      posted++;
      configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG)); // normalised: workers 8
      return { ok: true, status: 200, async json() { return { ok: true }; }, async text() { return '{"ok":true}'; } };
    }
    return realFetch(path, opt);
  };
  try {
    await sandbox.saveSettings();
  } finally {
    sandbox.fetch = realFetch;
  }
  await flush();
  eq(posted, 1, 'the save must have posted once');
  eq(nodeFor('#set-workers').value, '8',
     'a save with nothing typed in flight must adopt the server normalised value, got: ' +
     nodeFor('#set-workers').value);
  eq(sandbox.syncDirty(), false, 'a completed save must leave the form clean');
  eq(nodeFor('#set-dirty').hidden, true,
     'the "unsaved changes" badge must be hidden after a completed save');
  configPostReply = { ok: true };
  configPayload = null;
  vm.runInContext('renderTicket.clear();', context);
  clearToasts();
}]);
cases.push(['D7: the autostart checkbox echoes the stored state', async () => {
  const cb = nodeFor('#maint-autostart');
  // The page must ECHO the registry on load, not only after an operator action:
  // a loader nobody calls at boot leaves the box blank forever.
  ok(bootRequests.some((r) => r.method === 'GET' && r.path === '/api/autostart'),
     'the boot chain must read the autostart state (loadAutostart at startup)');
  const reads = () => requests.filter((r) => r.method === 'GET' && r.path === '/api/autostart').length;
  for (const state of [true, false, true]) {
    autostartEnabled = state;
    cb.checked = !state;
    const before = reads();
    await sandbox.loadAutostart();
    eq(reads(), before + 1, 'the box must be filled from GET /api/autostart, not from a guess');
    eq(cb.checked, state,
       'the checkbox must show the state the server reports (enabled=' + state + ')');
  }
  // A failed read must not silently claim "off": it leaves the box alone and
  // says so.
  autostartEnabled = false;
  cb.checked = true;
  clearToasts();
  const realFetch = sandbox.fetch;
  sandbox.fetch = async (path, opt) => {
    if (String(path) === '/api/autostart') return jsonResponse({ error: 'unavailable' }, 503);
    return realFetch(path, opt);
  };
  try {
    await sandbox.loadAutostart();
  } finally {
    sandbox.fetch = realFetch;
  }
  eq(cb.checked, true, 'a failed read must not flip the box to a state nobody reported');
  ok(toastTexts().length > 0, 'a failed read must be reported, got no toast');
  autostartEnabled = false;
  clearToasts();
}]);

// D8 (P2) - the "Save token" button had no in-flight guard. Two clicks while
// the first verification is pending: the second reads the value the first just
// stored, fails, and rolls back to THAT ("bad"), so the rejected token is what
// persists and every later request answers 401.
cases.push(['D8: a double-click cannot leave a rejected token in storage', async () => {
  clearToasts();
  vm.runInContext('warned401 = false;', context);
  localStorage.removeItem('vgww_token');
  localStorage.setItem('vgww_token', 'old-token');
  nodeFor('#tk').value = 'bad-token';

  // Both verifications are answered 401; the first is held open so the second
  // click lands while it is in flight.
  const realFetch = sandbox.fetch;
  const holds = [];
  sandbox.fetch = async (path, opt) => {
    if (String(path) === '/api/auth/verify') {
      return new Promise((resolve) => holds.push(resolve));
    }
    return realFetch(path, opt);
  };
  try {
    const first = sandbox.setToken();
    await flush();
    eq(holds.length, 1, 'the first click must reach the server');
    // The operator clicks again: the guard must drop it before it reads or
    // writes anything.
    const second = sandbox.setToken();
    await flush();
    eq(holds.length, 1, 'a second click while one is in flight must not reach the server');
    for (const h of holds) h(jsonResponse({ error: 'unauthorized' }, 401));
    await first;
    await second;
  } finally {
    sandbox.fetch = realFetch;
  }
  eq(localStorage.getItem('vgww_token'), 'old-token',
     'the working token must be restored, not the rejected candidate');
  localStorage.removeItem('vgww_token');
  vm.runInContext('warned401 = false;', context);
  clearToasts();
}]);

// D9 (P2) - choosing a language wrote localStorage FIRST. When that write
// throws, the handler aborted before `currentLang = ...`: the language did not
// switch and nothing said why.
cases.push(['D9: a refused language persist still switches this session', async () => {
  const sel = nodeFor('#langsel');
  clearToasts();
  const realStore = sandbox.localStorage;
  const throwing = {
    getItem(k) { return realStore.getItem(k); },
    setItem() { throw new Error('QuotaExceededError'); },
    removeItem(k) { realStore.removeItem(k); },
  };
  sandbox.localStorage = throwing;
  let escaped = null;
  const realFetch = sandbox.fetch;
  sandbox.fetch = async () => ({ ok: true, status: 200, async json() { return { ok: true }; }, async text() { return '{}'; } });
  try {
    await sel.__on['change'][0]({ target: { value: 'ja' } });
    await flush();
    await flush();
    await flush();
  } catch (e) {
    escaped = e;
  } finally {
    sandbox.fetch = realFetch;
    sandbox.localStorage = realStore;
  }
  eq(escaped, null, 'a refused persist must not escape the change handler: ' + (escaped && escaped.message));
  eq(vm.runInContext('currentLang', context), 'ja',
     'the language must still switch for THIS session');
  eq(vm.runInContext('document.documentElement.lang', context), 'ja',
     'applyI18n must have run, so the page is in the chosen language');
  ok(toastTexts().length > 0,
     'the operator must be told the choice will not be remembered, got no toast');
  // A silent refusal is not enough: the page must still say the change is live.
  setScriptLang('en');
  sandbox.applyI18n(false);
  clearToasts();
}]);

// D10 (P3) - the rate-limit fields capped at 1e9 while the backend stores a
// uint32_t. Two UIs, two legal ranges: a 2 Gbps cap saves natively and is
// refused by the console.
cases.push(['D10: the rate-limit cap accepts the whole uint32 range', async () => {
  nodeFor('#page-ratelimit').hidden = false;
  nodeFor('#rl-mac').value = 'AA:BB:CC:DD:EE:99';
  nodeFor('#rl-up').value = '4294967295';
  nodeFor('#rl-down').value = '1000';
  const before = requests.filter((r) => r.method === 'POST' && r.path === '/api/ratelimit').length;
  await sandbox.addRateLimit();
  eq(requests.filter((r) => r.method === 'POST' && r.path === '/api/ratelimit').length, before + 1,
     'the largest uint32 cap must be accepted (web_api.cpp stores uint32_t)');
  const body = JSON.parse(requests.filter((r) => r.method === 'POST' && r.path === '/api/ratelimit').pop().body);
  eq(body.uplink_kbps, 4294967295, 'the value must reach the server unmangled');
  // One past it is still out of range for the backend, and must be refused
  // locally with the field named.
  clearToasts();
  nodeFor('#rl-up').value = '4294967296';
  await sandbox.addRateLimit();
  eq(requests.filter((r) => r.method === 'POST' && r.path === '/api/ratelimit').length, before + 1,
     'a value the backend cannot store must be refused before it is sent');
  const texts = toastTexts();
  ok(texts.some((x) => x.indexOf(vm.runInContext('t("set.badrange")', context)) === 0),
     'the refusal must say "out of range", got: ' + JSON.stringify(texts));
  clearToasts();
}]);

// D11 (P2) - /api/status carries dataplane_running / dataplane_error and the
// console ignored both. A --web-only run (README.md:64) has the dataplane OFF
// as its NORMAL state, and the dashboard painted "RX 0 / TX 0" all the same.
cases.push(['the dashboard shows the adapter line the native dashboard shows', async () => {
  // P231: /api/status has published adapter_name / adapter_link_up since
  // batch130 and (since P230-adjacent work) adapter_ipv4 / adapter_ipv6 /
  // adapter_if_type, but the Web console read none of them: the dashboard
  // could not say which NIC the plane bound, nor whether its link was up. The
  // native page reads "adapter · ethernet · ip/prefix · v6".
  statusPayload.adapter_name = 'Intel I211';
  statusPayload.adapter_link_up = true;
  statusPayload.adapter_ipv4 = ['192.168.0.24/24'];
  statusPayload.adapter_ipv6 = ['fd00::1'];
  statusPayload.adapter_if_type = 6;   // IF_TYPE_ETHERNET_CSMACD
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.refreshStatus();
  const text = tableText(nodeFor('#cards'));
  ok(text.indexOf('Intel I211') >= 0,
     'the bound adapter must be named, got: ' + JSON.stringify(text));
  ok(text.indexOf('192.168.0.24/24') >= 0,
     'the bound IPv4 with prefix must be shown, got: ' + JSON.stringify(text));
  ok(text.indexOf('Ethernet') >= 0,
     'the connection type must be shown, got: ' + JSON.stringify(text));

  // An adapter whose link is down is exactly the failure this line exists for:
  // it must be visible, not silently green.
  statusPayload.adapter_link_up = false;
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.refreshStatus();
  ok(tableText(nodeFor('#cards')).indexOf('Intel I211') >= 0,
     'a down adapter must still be named');

  delete statusPayload.adapter_name;
  delete statusPayload.adapter_link_up;
  delete statusPayload.adapter_ipv4;
  delete statusPayload.adapter_ipv6;
  delete statusPayload.adapter_if_type;
}]);


// P265: /api/status publishes dhcp_active / dhcp6_active - whether the DHCP
// servers were actually CONSTRUCTED, which is not the same as the config
// checkbox. `dhcp_` is only built when mode == kMain AND dhcp.enabled
// (dataplane.cpp:1216), so a bridge-mode gateway with DHCP ticked serves
// nothing while every settings page says it is on. Neither console read the
// flag, so that divergence had no symptom anywhere.
cases.push(['P265: the dashboard shows whether each DHCP server is actually running', async () => {
  vm.runInContext('renderTicket.clear();', context);
  statusPayload.dhcp_active = true;
  statusPayload.dhcp6_active = false;
  await sandbox.refreshStatus();
  const onText = tableText(nodeFor('#cards'));
  ok(onText.indexOf('DHCP') >= 0,
     'the DHCP runtime state must appear on the dashboard, got: ' + JSON.stringify(onText));

  // Both off must read differently from both on - a flag that never changes
  // the output is not rendered.
  statusPayload.dhcp_active = false;
  statusPayload.dhcp6_active = false;
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.refreshStatus();
  const offText = tableText(nodeFor('#cards'));
  ok(offText !== onText,
     'switching the DHCP flags must change the dashboard, got identical text: ' + JSON.stringify(offText));

  delete statusPayload.dhcp_active;
  delete statusPayload.dhcp6_active;
}]);

cases.push(['the dashboard DHCP state never prints the same service twice', async () => {
  // P636: dash.dhcp.off is a family-neutral "not serving". The old code used
  // it for BOTH v4 and v6, so with neither server constructed the tile read
  // "not serving · not serving" - the same claim twice, which reads like a
  // rendering bug and hides that v4 and v6 are separate servers. The native
  // dashboard already prints one state when both families agree. Keep the
  // v4/v6-labelled ON wording (it names WHICH family serves), but collapse
  // the neutral OFF wording to a single mention.
  const cards = nodeFor('#cards');
  const valueFor = (labelKey) => {
    const label = vm.runInContext('t(' + JSON.stringify(labelKey) + ')', context);
    for (const card of cards.children) {
      if (card.children.length === 2 && card.children[0].textContent === label) {
        const v = card.children[1];
        return v.children.length ? v.children[0].textContent : null;
      }
    }
    return undefined;
  };
  const render = async (v4, v6) => {
    statusPayload.dhcp_active = v4;
    statusPayload.dhcp6_active = v6;
    vm.runInContext('renderTicket.clear();', context);
    await sandbox.refreshStatus();
    return valueFor('dash.dhcp');
  };
  const off = vm.runInContext('t("dash.dhcp.off")', context);
  const on4 = vm.runInContext('t("dash.dhcp.on")', context);
  const on6 = vm.runInContext('t("dash.dhcp6.on")', context);
  ok(off && off !== 'dash.dhcp.off' && on4 !== on6,
     'fixture must use distinct translated family wording, got: ' +
       JSON.stringify([off, on4, on6]));

  let shown = await render(false, false);
  ok(shown != null && shown.indexOf(off) >= 0,
     'both families off must still say the service is not serving, got: ' + JSON.stringify(shown));
  ok(shown.split(off).length - 1 === 1,
     'both families off must name "not serving" once, not twice, got: ' + JSON.stringify(shown));

  shown = await render(true, true);
  ok(shown.indexOf(on4) >= 0 && shown.indexOf(on6) >= 0,
     'both families on must still name each family, got: ' + JSON.stringify(shown));

  shown = await render(true, false);
  ok(shown.indexOf(on4) >= 0 && shown.indexOf(off) >= 0,
     'v4 on / v6 off must name both states, got: ' + JSON.stringify(shown));

  shown = await render(false, true);
  ok(shown.indexOf(off) >= 0 && shown.indexOf(on6) >= 0,
     'v4 off / v6 on must name both states, got: ' + JSON.stringify(shown));

  delete statusPayload.dhcp_active;
  delete statusPayload.dhcp6_active;
}]);

cases.push(['D11: a stopped dataplane is visible on the dashboard', async () => {
  vm.runInContext('renderTicket.clear();', context);
  clientList = [];
  statusPayload = {
    gateway: { ip: '192.168.0.1', ipv6: '' },
    stats: { rx_frames: 0, tx_frames: 0, tcp_accepted: 0 },
    bridge: {},
    dataplane_running: false,
    dataplane_error: 'adapter open failed',
  };
  await sandbox.refreshStatus();
  const shown = tableText(nodeFor('#cards'));
  ok(shown.indexOf('adapter open failed') >= 0,
     'the dataplane failure the status endpoint reports must reach the dashboard, got: ' + shown);
  // It is a STATE, not a transient: the next tick must keep saying it.
  await sandbox.refreshStatus();
  ok(tableText(nodeFor('#cards')).indexOf('adapter open failed') >= 0,
     'the banner must survive the next poll');
  // And a healthy plane must remove it again.
  statusPayload.dataplane_running = true;
  statusPayload.dataplane_error = '';
  await sandbox.refreshStatus();
  ok(tableText(nodeFor('#cards')).indexOf('adapter open failed') < 0,
     'a running dataplane must clear the message, got: ' + tableText(nodeFor('#cards')));
  statusPayload = {
    gateway: { ip: '192.168.0.1', ipv6: '' },
    stats: { rx_frames: 0, tx_frames: 0, tcp_accepted: 0 },
    bridge: {},
  };
  vm.runInContext('renderTicket.clear();', context);
}]);

// D12 (P3) - the WebView2 handshake is dead code: the embedded shell is gone
// (README.md:31, src/main.cpp:5) and no source hosts it. Nothing may post to
// window.chrome.webview any more.
cases.push(['D12: the page no longer posts a WebView2 handshake', async () => {
  ok(postMessageCalls === 0,
     'the deleted handshake must make no postMessage call, got ' + postMessageCalls);
  const body = html.replace(/<style\b[\s\S]*?<\/style\s*>/gi, (s) => ' '.repeat(s.length));
  ok(!/chrome\.webview|postMessage\s*\(\s*["']vgww-ui-ready/.test(body),
     'no WebView2 handshake may remain in the page');
}]);

// D13 (P3) - formatter edges: fmt() has no unit above T, so 1e15 printed
// "1000.00 T" (the same self-contradictory reading batch331 removed from G);
// fmtRate() passed a negative through as "-1024 B/s".
cases.push(['D13: no counter prints a number that belongs to a missing unit', async () => {
  const fmt = (n) => String(vm.runInContext('fmt(' + n + ')', context));
  eq(fmt(1e15), '1.00 P', 'a quadrillion is 1.00 P, got: ' + fmt(1e15));
  eq(fmt(5e15), '5.00 P', 'five quadrillion is 5.00 P, got: ' + fmt(5e15));
  // The boundary is where the T display itself rounds to 1000.00 T.
  eq(fmt(999994999999999), '999.99 T',
     'the value below the P boundary is still a legal T reading, got: ' + fmt(999994999999999));
  eq(fmt(999995000000000), '1.00 P',
     'the first value that rounds to 1000.00 T is 1.00 P, got: ' + fmt(999995000000000));
  // The invariant: "1000" may never appear inside a scaled unit.
  const offenders = [];
  for (let v = 1e12; v <= 3e16; v += 1e12) {
    const txt = fmt(v);
    if (/^1000(\.0+)?\s*[KMGTP]$/.test(txt)) offenders.push(v + ' -> ' + txt);
  }
  eq(offenders.length, 0, 'no counter may print 1000 in a scaled unit: ' + offenders.slice(0, 4).join(', '));

  // A rate is a magnitude: a negative cannot be a reading.
  const render = (bps) => String(vm.runInContext('fmtRate(' + bps + ')', context));
  const B = vm.runInContext('t("rate.b")', context);
  eq(render(-1024), '0' + B, 'a negative rate reads as zero, got: ' + render(-1024));
  eq(render(-1), '0' + B, 'a negative byte rate reads as zero, got: ' + render(-1));
  // Positive values keep their meaning.
  eq(render(1024), '1.0' + vm.runInContext('t("rate.kib")', context), 'a positive rate is unchanged');
}]);

// D14 (P3) - window.__pmRules was written and never read (dead state). Unlike
// __rlRules (read by editRateLimit) and __clientList (read by paintDevices),
// nothing consumed it: a "cache" no code path consults only misleads the next
// reader into thinking a repaint-from-memory exists. The write is removed; the
// table keeps loading from the server, which is the truth after a mutation.
cases.push(['D14: the port-map table holds no write-only cache', async () => {
  vm.runInContext('renderTicket.clear();', context);
  ok(!/window\.__pmRules\s*=/.test(html),
     'window.__pmRules had no reader; a write-only cache must not be assigned');
  // The table itself must still work: load paints, and a mutation re-reads.
  portmapRules = [
    { id: 1, proto: 'tcp', wan_port: 1001, lan_ip: '10.9.9.1', lan_port: 80 },
    { id: 2, proto: 'tcp', wan_port: 1002, lan_ip: '10.9.9.2', lan_port: 80 },
  ];
  await sandbox.loadPortMap();
  const tbody = nodeFor('#pm-table tbody');
  ok(tableTextOf(tbody).includes('10.9.9.1') && tableTextOf(tbody).includes('10.9.9.2'),
     'the load must paint both rows, got: ' + tableTextOf(tbody));
  // A delete reloads from the server (ids can be renumbered), so the repaint
  // must never come from a stale local list.
  portmapRules = [{ id: 2, proto: 'tcp', wan_port: 1002, lan_ip: '10.9.9.2', lan_port: 80 }];
  const before = requests.filter((r) => r.method === 'GET' && r.path === '/api/portmap').length;
  await sandbox.delMapping(1, 'tcp 1001');
  await flush();
  const after = requests.filter((r) => r.method === 'GET' && r.path === '/api/portmap').length;
  ok(after > before, 'a delete must re-read the list from the server (ids are server-owned)');
  ok(!tableTextOf(tbody).includes('10.9.9.1'),
     'the deleted rule must be gone after the reload, got: ' + tableTextOf(tbody));
  portmapRules = [];
  vm.runInContext('renderTicket.clear();', context);
  clearToasts();
}]);

cases.push(['the port-map page shows the runtime health line the native page shows', async () => {
  // P221: a rule in the table does NOT prove an acceptor exists, and the native
  // page has carried that warning since batch34f (portmap.status): accepted /
  // dial_failed while live, and the summed forwarding faults when non-zero.
  // The Web console never read /api/status.portmap_health, so "no traffic"
  // stayed indistinguishable from "traffic was dropped" here.
  statusPayload.portmap_health = {
    accepted: 5, dial_failed: 2, accept_errors: 1,
    handler_errors: 4, loop_errors: 8, rearm_errors: 16,
    escaped_handler_errors: 32, relay_cap_refused: 64, rule_cap_refused: 128,
  };
  portmapRules = [{ id: 1, proto: 'tcp', wan_port: 1001,
                    lan_ip: '10.9.9.1', lan_port: 80 }];
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadPortMap();
  const text = nodeFor('#pm-status').textContent;
  const fmt = (n) => String(vm.runInContext('fmt(' + n + ')', context));
  // The fault summary must list the five counters the native template carries.
  ok(text.indexOf(fmt(1)) >= 0 && text.indexOf(fmt(4)) >= 0 &&
     text.indexOf(fmt(8)) >= 0 && text.indexOf(fmt(16)) >= 0 &&
     text.indexOf(fmt(32)) >= 0,
     'the fault summary must carry all five counters, got: ' + JSON.stringify(text));

  // Both capacity refusals are PART of the fault condition even though the
  // native template has no slot for them: a WAN connection closed because
  // max_relays / max_relays_per_rule was reached is exactly the case that looks
  // like a rule forwarding fine. With ONLY the two refusals set (all five other
  // counters zero) the line must still appear - not fall through to "live".
  statusPayload.portmap_health = {
    accepted: 0, dial_failed: 0, accept_errors: 0,
    handler_errors: 0, loop_errors: 0, rearm_errors: 0,
    escaped_handler_errors: 0, relay_cap_refused: 64, rule_cap_refused: 128,
  };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadPortMap();
  const capText = nodeFor('#pm-status').textContent;
  ok(capText.indexOf('Forwarding faults') >= 0,
     'capacity refusals alone must surface a fault line, got: ' + JSON.stringify(capText));

  // P264: the capacity refusals used to be part of the fault CONDITION with no
  // slot in the summary - so the only symptom of a WAN connection closed by
  // max_relays was a line reading "Forwarding faults: accept errors 0,
  // completion failures 0, loop errors 0, re-arm failures 0, escaped 0".
  // Claiming a fault while printing five zeros is worse than staying silent:
  // it tells the operator something is wrong and then hides what. The two
  // numbers must appear on the line that counts them.
  {
    statusPayload.portmap_health = {
      accepted: 0, dial_failed: 0, accept_errors: 0,
      handler_errors: 0, loop_errors: 0, rearm_errors: 0,
      escaped_handler_errors: 0, relay_cap_refused: 64, rule_cap_refused: 128,
    };
    vm.runInContext('renderTicket.clear();', context);
    await sandbox.loadPortMap();
    const capOnly = nodeFor('#pm-status').textContent;
    ok(capOnly.indexOf('64') >= 0 && capOnly.indexOf('128') >= 0,
       'a capacity-only fault line must show the refusal counts it is counting, got: ' +
       JSON.stringify(capOnly));
  }
  // A single capacity refusal on its own must also count. If either term is
  // dropped from the fault condition this flips to the live summary.
  statusPayload.portmap_health = { accepted: 3, dial_failed: 1,
                                   relay_cap_refused: 9 };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadPortMap();
  ok(nodeFor('#pm-status').textContent.indexOf('Forwarding faults') >= 0,
     'a lone relay_cap_refused must count as a fault');

  // No faults and at least one rule -> the live summary (accepted / dial_failed).
  statusPayload.portmap_health = { accepted: 5, dial_failed: 2 };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadPortMap();
  const liveText = nodeFor('#pm-status').textContent;
  ok(liveText.indexOf(fmt(5)) >= 0 && liveText.indexOf(fmt(2)) >= 0,
     'the live summary must carry accepted and dial_failed, got: ' + JSON.stringify(liveText));

  // Older /api/status without portmap_health must degrade to blank, not NaN.
  // `delete` is required: assigning a fresh object replaces the binding for
  // later cases, and restoring it here re-copies the old reference.
  const savedHealth = statusPayload;
  delete statusPayload.portmap_health;
  portmapRules = [];
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadPortMap();
  const blankText = nodeFor('#pm-status').textContent;
  statusPayload = savedHealth;
  eq(blankText, '', 'no portmap_health key must leave the line blank');
}]);

cases.push(['the port-map page names the ports that failed to bind', async () => {
  // P229: batch34f made the native page name the exact WAN ports whose bind
  // failed (and append the fault summary), so a rule sitting in the table
  // while nothing is forwarded is diagnosable. /api/status.portmap_health has
  // published bind_failed + failed_ports for a long time; the Web console's
  // health line only rendered faults / live, so an operator saw a silently
  // dead rule with no reason.
  statusPayload.portmap_health = {
    accepted: 0, dial_failed: 0, accept_errors: 0,
    handler_errors: 0, loop_errors: 0, rearm_errors: 0,
    escaped_handler_errors: 0, relay_cap_refused: 0, rule_cap_refused: 0,
    bind_failed: 2, failed_ports: [8080, 443],
  };
  portmapRules = [{ id: 1, proto: 'tcp', wan_port: 8080,
                    lan_ip: '10.9.9.1', lan_port: 80 }];
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadPortMap();
  const text = nodeFor('#pm-status').textContent;
  ok(text.indexOf('8080') >= 0 && text.indexOf('443') >= 0,
     'both busy ports must be named, got: ' + JSON.stringify(text));

  // A bind failure alone (no forwarding faults) must still surface the line;
  // otherwise the two conditions would mask each other.
  statusPayload.portmap_health = {
    accepted: 0, dial_failed: 0, accept_errors: 0,
    handler_errors: 0, loop_errors: 0, rearm_errors: 0,
    escaped_handler_errors: 0, relay_cap_refused: 0, rule_cap_refused: 0,
    bind_failed: 1, failed_ports: [22],
  };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadPortMap();
  ok(nodeFor('#pm-status').textContent.indexOf('22') >= 0,
     'a lone bind failure must name its port, got: ' +
       JSON.stringify(nodeFor('#pm-status').textContent));

  // No bind failure -> no port list (a stale list must not survive).
  statusPayload.portmap_health = { accepted: 5, dial_failed: 0 };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadPortMap();
  eq(nodeFor('#pm-status').textContent.indexOf('8080'), -1,
     'a recovered port must not keep being named as busy');
}]);

cases.push(['the settings form can edit the IPv6 DNS servers the native page edits', async () => {
  // P258: the native settings page has edited ipv6.dns (RDNSS servers) since
  // batch119 and GET /api/config has always published it, but the Web form had
  // no field. A value set natively was invisible here and could never be
  // changed; because the form round-trips the whole object the key survived a
  // save, so the gap was silent rather than destructive.
  const posts = () => requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').length;
  // nodeFor() CREATES a stub for any selector, so reaching the field through
  // the sandbox proves nothing about the shipped markup. The real contract is
  // that the control exists in www/index.html - assert the source directly.
  ok(/id="set-ipv6-dns"/.test(html),
     'www/index.html must ship an input with id="set-ipv6-dns"');
  ok(/SET_FIELDS[\s\S]*?path:\s*"ipv6\.dns"/.test(html),
     'SET_FIELDS must list ipv6.dns so the form loads and saves it');
  resetSettingsForm();
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  configPayload.ipv6 = configPayload.ipv6 || {};
  configPayload.ipv6.dns = ['2001:4860:4860::8888', '2001:4860:4860::8844'];
  await sandbox.loadSettings(true);

  // The field must exist and carry the published values, comma-joined.
  const el = nodeFor('#set-ipv6-dns');
  ok(el != null, 'the settings form must have an IPv6 DNS field');
  ok(String(el.value).indexOf('2001:4860:4860::8888') >= 0,
     'the published RDNSS servers must load into the field, got: ' + JSON.stringify(el.value));

  // Editing it must reach the wire as an ARRAY (the server stores a list).
  const before = posts();
  el.value = '2001:db8::53, 2001:db8::54';
  await sandbox.saveSettings();
  eq(posts(), before + 1, 'a legal IPv6 DNS edit must save');
  const sent = JSON.parse(requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').pop().body);
  ok(Array.isArray(sent.ipv6.dns),
     'ipv6.dns must be posted as an array, got: ' + JSON.stringify(sent.ipv6.dns));
  eq(sent.ipv6.dns.length, 2, 'both servers are posted');
  eq(sent.ipv6.dns[0], '2001:db8::53', 'the first server is posted verbatim');

  // Emptying the field must CLEAR the list, not post [''] - an empty string
  // is not a usable address and the loader would refuse the whole config.
  resetSettingsForm();
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  configPayload.ipv6 = configPayload.ipv6 || {};
  configPayload.ipv6.dns = ['2001:db8::53'];
  await sandbox.loadSettings(true);
  const clearBefore = posts();
  nodeFor('#set-ipv6-dns').value = '';
  await sandbox.saveSettings();
  eq(posts(), clearBefore + 1, 'clearing the field must still save');
  const cleared = JSON.parse(requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').pop().body);
  ok(!cleared.ipv6 || !Array.isArray(cleared.ipv6.dns) ||
     cleared.ipv6.dns.length === 0,
     'an emptied field must clear the list, got: ' +
       JSON.stringify(cleared.ipv6 && cleared.ipv6.dns));
}]);
cases.push(['the settings form can turn the web console off (web.enabled)', async () => {
  // P259: Config::ToJsonString persists web.enabled, the native settings page
  // edits it and GET /api/config publishes it - but SET_FIELDS had no entry, so
  // the Web console could never be disabled from the browser (P147 P2-4 fixed
  // only the GET half). The value round-trips, so nothing was lost and nothing
  // crashed: the gap is only visible as "this switch does not exist here".
  const posts = () => requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').length;
  // nodeFor() fabricates a stub for any selector, so the shipped markup must be
  // asserted directly (the same lesson as the ipv6.dns case).
  ok(/id="set-web-enabled"/.test(html),
     'www/index.html must ship a checkbox with id="set-web-enabled"');
  ok(/SET_FIELDS[\s\S]*?path:\s*"web\.enabled"/.test(html),
     'SET_FIELDS must list web.enabled so the form loads and saves it');

  resetSettingsForm();
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  configPayload.web = configPayload.web || {};
  configPayload.web.enabled = true;
  await sandbox.loadSettings(true);
  const box = nodeFor('#set-web-enabled');
  ok(box != null, 'the settings form must have a web.enabled checkbox');
  eq(box.checked, true, 'a published enabled=true must load as checked');

  const before = posts();
  box.checked = false;
  await sandbox.saveSettings();
  eq(posts(), before + 1, 'clearing the switch must save');
  const sent = JSON.parse(requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').pop().body);
  eq(sent.web && sent.web.enabled, false,
     'an unchecked box must post web.enabled=false, got: ' +
       JSON.stringify(sent.web && sent.web.enabled));

  // ...and the other direction must not get stuck off.
  resetSettingsForm();
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  configPayload.web = configPayload.web || {};
  configPayload.web.enabled = false;
  await sandbox.loadSettings(true);
  eq(nodeFor('#set-web-enabled').checked, false, 'a published false must load unchecked');
  const reBefore = posts();
  nodeFor('#set-web-enabled').checked = true;
  await sandbox.saveSettings();
  eq(posts(), reBefore + 1, 're-enabling must save');
  const reSent = JSON.parse(requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').pop().body);
  eq(reSent.web && reSent.web.enabled, true,
     'a checked box must post web.enabled=true, got: ' +
       JSON.stringify(reSent.web && reSent.web.enabled));
}]);
cases.push(['the port-map page shows how many relays are live right now', async () => {
  // P257: /api/status.portmap_health carried accepted (cumulative) but not the
  // live relay count, and the rules come from a different endpoint. So 'the
  // table has 3 rules' and '3 connections are actually being forwarded'
  // rendered identically - the page could not tell a working mapping from an
  // idle one. idle_reaped covers the mirror case: clients opening mappings
  // and abandoning them left no trace either.
  statusPayload.portmap_health = { accepted: 7, dial_failed: 0,
                                   live_relays: 4, idle_reaped: 0 };
  portmapRules = [{ id: 1, proto: 'tcp', wan_port: 8080,
                    lan_ip: '10.9.9.1', lan_port: 80 }];
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadPortMap();
  const t1 = nodeFor('#pm-status').textContent;
  ok(t1.indexOf('4') >= 0,
     'live_relays must appear in the status line, got: ' + JSON.stringify(t1));

  // Zero live relays with rules present is the diagnostic case: the mapping is
  // configured but nothing is being forwarded. It must NOT claim anything is
  // live, so the live-relays line is omitted rather than printing '0'.
  statusPayload.portmap_health = { accepted: 7, dial_failed: 0,
                                   live_relays: 0, idle_reaped: 0 };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadPortMap();
  const t2 = nodeFor('#pm-status').textContent;
  ok(t2.indexOf('Live relays') === -1,
     'zero live relays must not print a live-relays line, got: ' + JSON.stringify(t2));

  // Idle reaps are cumulative; any non-zero value is reportable.
  statusPayload.portmap_health = { accepted: 7, dial_failed: 0,
                                   live_relays: 2, idle_reaped: 13 };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadPortMap();
  const t3 = nodeFor('#pm-status').textContent;
  ok(t3.indexOf('13') >= 0,
     'idle_reaped must appear in the status line, got: ' + JSON.stringify(t3));

  // An older /api/status without these keys must not print NaN or 'undefined'.
  statusPayload.portmap_health = { accepted: 7, dial_failed: 0 };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadPortMap();
  const t4 = nodeFor('#pm-status').textContent;
  ok(t4.indexOf('NaN') === -1 && t4.indexOf('undefined') === -1,
     'missing live_relays/idle_reaped must not leak NaN/undefined, got: ' + JSON.stringify(t4));
}]);
cases.push(['the leases page surfaces the DHCPv6 silent drops the native page surfaces', async () => {
  // P223: the native leases page has carried four per-family hints since
  // batch119-121 (dropped / corrupt / parse-rejected) plus, since P222, the v6
  // rate-budget refusal. The Web console rendered four tables and NO hint, so a
  // client whose DHCPv6 solicitations were being refused by the rate budget -
  // or whose persisted leases were dropped - looked identical to an idle LAN.
  statusPayload.dhcp6 = {
    leases6_count: 0, persistence_paused: false, persist_failures: 0,
    pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
    parse_rejected: 0, bindings6_count: 0, rate_limit_resets: 0,
    rate_limited_frames: 7,
  };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
  const fmt = (n) => String(vm.runInContext('fmt(' + n + ')', context));
  const text = nodeFor('#le-hint').textContent;
  ok(text.indexOf(fmt(7)) >= 0,
     'the v6 rate-budget drop must be named with its counter, got: ' + JSON.stringify(text));

  // Zero counter -> no fault line. The element falls back to the neutral
  // runtime-binding note (P233), which is what the native page does too.
  statusPayload.dhcp6.rate_limited_frames = 0;
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
  const neutral = vm.runInContext('t("le.runtime")', context);
  eq(nodeFor('#le-hint').textContent, neutral,
     'no v6 drops must leave only the neutral note, got: ' +
       JSON.stringify(nodeFor('#le-hint').textContent));
}]);

cases.push(['the leases page reports a failed stop-time lease write', async () => {
  // P248: the native leases page treats `lease_persist_failed` as one of the
  // two persist-failure conditions (leases.cpp:487-493), and that snapshot
  // field is `StopPersistFailed() || dhcp6_persist_failures > 0`
  // (controller.cpp:1077-1079). StopPersistFailed() covers BOTH families
  // (dataplane.h:519-523: "v4 and/or v6"), so a Stop() that failed to write
  // the lease document loses mappings the operator cannot recover - yet the
  // Web console never read the flag and showed the neutral runtime note as if
  // everything had been saved.
  // P325: the warning now always names the family (the page shows both tables
  // at once). This case keeps its original point - a lost stop-time write must
  // be reported at all - and pins that the family comes along with it.
  statusPayload.stop_persist_failed = true;
  statusPayload.stop_persist_failed4 = false;
  statusPayload.stop_persist_failed6 = true;
  statusPayload.dhcp = {
    leases: 0, persistence_paused: false, persist_failures: 0,
    pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
    parse_rejected: 0, rate_limit_resets: 0, stop_persist_failed: false,
  };
  statusPayload.dhcp6 = {
    leases6_count: 0, persistence_paused: false, persist_failures: 0,
    pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
    parse_rejected: 0, bindings6_count: 0, rate_limit_resets: 0,
    rate_limited_frames: 0,
  };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
  {
    const text = nodeFor('#le-hint').textContent;
    ok(text.indexOf(vm.runInContext('t("le.persist_failed")', context)) >= 0,
       'a failed stop-time lease write must be named, got: ' + JSON.stringify(text));
    ok(text.indexOf(vm.runInContext('t("le.v6")', context)) >= 0 ||
       text.indexOf('DHCPv6') >= 0,
       'the lost write must name the family, got: ' + JSON.stringify(text));
  }

  // Clearing the flags must restore the neutral note, not leave the warning.
  statusPayload.stop_persist_failed = false;
  statusPayload.stop_persist_failed4 = false;
  statusPayload.stop_persist_failed6 = false;
  statusPayload.dhcp.stop_persist_failed = false;
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
  eq(nodeFor('#le-hint').textContent, vm.runInContext('t("le.runtime")', context),
     'a clean stop must not leave the persist warning behind');
}]);

cases.push(['the leases persist warning names the family it is about', async () => {
  // P324: the Web leases page renders BOTH tables at once (unlike the native
  // page, which shows one family per tab), yet the single hint line says only
  // "the lease file could not be saved". The operator sees two tables and no
  // way to tell which one is affected - the native page does not need the name
  // because the tab already says it, the Web page does.
  //
  // /api/status publishes the per-family verdicts (stop_persist_failed4/6)
  // since P322 in the runtime; this case pins that the Web console USES them
  // for attribution, not just to decide whether to warn.
  statusPayload.stop_persist_failed = true;
  statusPayload.stop_persist_failed4 = false;
  statusPayload.stop_persist_failed6 = true;
  statusPayload.dhcp = {
    leases: 0, persistence_paused: false, persist_failures: 0,
    pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
    parse_rejected: 0, rate_limit_resets: 0, stop_persist_failed: false,
  };
  statusPayload.dhcp6 = {
    leases6_count: 0, persistence_paused: false, persist_failures: 0,
    pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
    parse_rejected: 0, bindings6_count: 0, rate_limit_resets: 0,
    rate_limited_frames: 0,
  };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
  {
    const text = nodeFor('#le-hint').textContent;
    const base = vm.runInContext('t("le.persist_failed")', context);
    const v6 = vm.runInContext('t("le.v6")', context);
    ok(text.indexOf(base) >= 0,
       'the persist warning itself must still be there, got: ' + JSON.stringify(text));
    ok(text.indexOf(v6) >= 0 || text.indexOf('DHCPv6') >= 0,
       'a v6-only lost lease document must NAME the v6 family, got: ' +
         JSON.stringify(text));
  }

  // And the v4 half must be named when IT is the one that failed.
  statusPayload.stop_persist_failed4 = true;
  statusPayload.stop_persist_failed6 = false;
  statusPayload.dhcp.stop_persist_failed = true;
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
  {
    const text = nodeFor('#le-hint').textContent;
    const base = vm.runInContext('t("le.persist_failed")', context);
    const v4 = vm.runInContext('t("le.v4")', context);
    ok(text.indexOf(base) >= 0,
       'the persist warning itself must still be there, got: ' + JSON.stringify(text));
    ok(text.indexOf(v4) >= 0 || text.indexOf('DHCPv4') >= 0,
       'a v4-only lost lease document must NAME the v4 family, got: ' +
         JSON.stringify(text));
  }

  // Restore the shared payload completely for the cases that follow.
  statusPayload.stop_persist_failed = false;
  statusPayload.stop_persist_failed4 = false;
  statusPayload.stop_persist_failed6 = false;
  statusPayload.dhcp.stop_persist_failed = false;
}]);

cases.push(['the v6-only persist warning names the family on the v6 branch too', async () => {
  // P325: P324 added the family attribution, but the v4 branch consumed it
  // first, so a payload where ONLY v6 is dirty fell through to the v6 branch
  // at the bottom - which still tested the COMBINED flag and printed no
  // family. The P324 case passed because the v4 branch matched its
  // persistOwner first; this case isolates the v6 branch.
  statusPayload.stop_persist_failed = true;
  statusPayload.stop_persist_failed4 = false;
  statusPayload.stop_persist_failed6 = true;
  // v4 completely clean, so the v4 conditions are all false and the chain
  // reaches the v6 persist check.
  statusPayload.dhcp = {
    leases: 0, persistence_paused: false, persist_failures: 0,
    pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
    parse_rejected: 0, rate_limit_resets: 0, stop_persist_failed: false,
  };
  statusPayload.dhcp6 = {
    leases6_count: 0, persistence_paused: false, persist_failures: 0,
    pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
    parse_rejected: 0, bindings6_count: 0, rate_limit_resets: 0,
    rate_limited_frames: 0,
  };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
  {
    const text = nodeFor('#le-hint').textContent;
    const base = vm.runInContext('t("le.persist_failed")', context);
    const v6 = vm.runInContext('t("le.v6")', context);
    ok(text.indexOf(base) >= 0,
       'the persist warning itself must be there, got: ' + JSON.stringify(text));
    ok(text.indexOf(v6) >= 0 || text.indexOf('DHCPv6') >= 0,
       'the v6 branch must NAME the v6 family too, got: ' + JSON.stringify(text));
  }

  // A v4-only loss must NOT be attributed to v6 on this branch either: with
  // the v4 half dirty the v4 branch handles it, but the combined flag alone
  // must never make the v6 branch claim v6.
  statusPayload.stop_persist_failed = false;
  statusPayload.stop_persist_failed4 = false;
  statusPayload.stop_persist_failed6 = false;
  statusPayload.dhcp.stop_persist_failed = false;
}]);

cases.push(['a v6-only lost lease file is never attributed to v4', async () => {
  // P335: the page reads `d4.stop_persist_failed` for the v4 half, but that
  // field is NOT a v4 verdict - /api/status publishes the COMBINED one there
  // (web_api.cpp:2700 uses StopPersistFailed(), the OR of both families).
  // P325 pinned the invariant `combined == split4 || split6`, so with ONLY v6
  // dirty the combined flag is true and `f4` became `true || false` = true:
  // the hint said "DHCPv4 + DHCPv6" while the v4 lease file was never even
  // attempted. Every earlier case sidestepped this by ALSO forcing
  // `dhcp.stop_persist_failed` to false, which the real server never does.
  statusPayload.stop_persist_failed = true;
  statusPayload.stop_persist_failed4 = false;
  statusPayload.stop_persist_failed6 = true;
  statusPayload.dhcp = {
    leases: 0, persistence_paused: false, persist_failures: 0,
    pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
    parse_rejected: 0, rate_limit_resets: 0,
    // The REAL payload value: the combined verdict, which is true here.
    stop_persist_failed: true,
  };
  statusPayload.dhcp6 = {
    leases6_count: 0, persistence_paused: false, persist_failures: 0,
    pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
    parse_rejected: 0, bindings6_count: 0, rate_limit_resets: 0,
    rate_limited_frames: 0,
  };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
  {
    const text = nodeFor('#le-hint').textContent;
    const v4 = vm.runInContext('t("le.v4")', context);
    const v6 = vm.runInContext('t("le.v6")', context);
    ok(text.indexOf(v6) >= 0 || text.indexOf('DHCPv6') >= 0,
       'the v6 loss must still be named, got: ' + JSON.stringify(text));
    ok(text.indexOf(v4) < 0 && text.indexOf('DHCPv4') < 0,
       'a v6-only loss must NOT name the v4 family, got: ' + JSON.stringify(text));
  }

  statusPayload.stop_persist_failed = false;
  statusPayload.stop_persist_failed4 = false;
  statusPayload.stop_persist_failed6 = false;
  statusPayload.dhcp.stop_persist_failed = false;
  vm.runInContext('renderTicket.clear();', context);
}]);

cases.push(['the firewall page shows the rule-document health the native page shows', async () => {
  // P228: batch115/118 made the native firewall page warn when the rule file
  // could not be written (changes are memory-only and die on restart) and when
  // invalid entries were skipped at load. /api/status.rules has published those
  // three counters since; the Web console's ban table read only /api/bans, so a
  // user who just unblocked an address had no way to see that the change was
  // never persisted - identical to the leases hint gap P223 closed.
  statusPayload.rules = {
    persist_failures: 3, persist_blocked: true, recoveries: 0, discarded: 5,
  };
  await sandbox.loadBans();
  const text = nodeFor('#fw-health').textContent;
  ok(text.indexOf('rule file could not be written') >= 0,
     'a failed rule write must be named, got: ' + JSON.stringify(text));
  ok(text.indexOf('skipped and never took effect') >= 0,
     'discarded entries must be named, got: ' + JSON.stringify(text));

  // A clean document must leave the line blank, never a stale warning.
  statusPayload.rules = {
    persist_failures: 0, persist_blocked: false, recoveries: 0, discarded: 0,
  };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadBans();
  eq(nodeFor('#fw-health').textContent, '',
     'a healthy rule file must leave the line blank');


  // P253: a recovery proves the document WAS broken (or its writes WERE
  // paused). The count is published and neither console showed it, so the one
  // event an operator must know about left no trace.
  statusPayload.rules = {
    persist_failures: 0, persist_blocked: false, recoveries: 2, discarded: 0,
  };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadBans();
  ok(nodeFor('#fw-health').textContent.indexOf('recovered') >= 0,
     'a recovered rule document must be named, got: ' +
       JSON.stringify(nodeFor('#fw-health').textContent));
  // persist_blocked without any failure is still a loss: writes are paused, so
  // the operator must be told even when the counter is zero.
  statusPayload.rules = {
    persist_failures: 0, persist_blocked: true, recoveries: 0, discarded: 0,
  };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadBans();
  ok(nodeFor('#fw-health').textContent.indexOf('rule file could not be written') >= 0,
     'a blocked writer alone must warn, got: ' +
       JSON.stringify(nodeFor('#fw-health').textContent));

  statusPayload.rules = null;
}]);

cases.push(['the leases page surfaces the DHCP anti-storm window reset', async () => {
  // P226: when the per-client rate-window map hits its entry cap it is cleared
  // wholesale, so EVERY client loses rate protection for a moment. The native
  // page now warns (P225); the Web console still had no trace of it.
  statusPayload.dhcp = {
    leases: 1, persistence_paused: false, persist_failures: 0,
    pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
    parse_rejected: 0, rate_limit_resets: 4,
  };
  statusPayload.dhcp6 = {
    leases6_count: 0, persistence_paused: false, persist_failures: 0,
    pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
    parse_rejected: 0, bindings6_count: 0, rate_limit_resets: 6,
    rate_limited_frames: 0,
  };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
  const text = nodeFor('#le-hint').textContent;
  const fmt = (n) => String(vm.runInContext('fmt(' + n + ')', context));
  ok(text.indexOf(fmt(10)) >= 0,
     'the storm reset must be named with the v4+v6 sum (4+6=10), got: ' +
       JSON.stringify(text));

  // Zero both -> the fault line is gone, leaving the neutral note (P233).
  statusPayload.dhcp.rate_limit_resets = 0;
  statusPayload.dhcp6.rate_limit_resets = 0;
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
  const neutral2 = vm.runInContext('t("le.runtime")', context);
  eq(nodeFor('#le-hint').textContent, neutral2,
     'no resets must leave only the neutral note, got: ' +
       JSON.stringify(nodeFor('#le-hint').textContent));
}]);

cases.push(['the leases page carries the neutral runtime-binding note the native page carries', async () => {
  // P233 (P223's recorded leftover): the native leases page ALWAYS shows one of
  // three sentences - pool exhausted / persist failed / the neutral
  // "runtime bindings last for this session; save them on Settings to persist"
  // (leases.cpp:494-506, re-applied on every language switch at :698-700).
  // The WebUI's #le-hint only ever renders the FAULT branches (P223/P226); with
  // no fault it stays empty, so a healthy page reads as "the page has nothing to
  // say" instead of telling the operator that a binding added here dies with the
  // process unless it is saved. That is the one sentence about this page that
  // applies to EVERY row, and it was missing.
  const runtimeNote = vm.runInContext('t("le.runtime")', context);
  ok(runtimeNote && runtimeNote !== 'le.runtime',
     'the runtime note key must resolve to text, got: ' + JSON.stringify(runtimeNote));

  leaseList = [{ mac: 'AA:BB:CC:DD:EE:51', ip: '192.168.10.51',
                 expires_in_s: 60, is_static: false, hostname: 'h' }];
  lease6List = [];
  bind4List = [];
  bind6List = [];
  statusPayload.dhcp = { leases: 1, persistence_paused: false,
    persist_failures: 0, pool_exhausted: 0, leases_dropped: 0,
    leases_corrupt: false, parse_rejected: 0, rate_limit_resets: 0 };
  statusPayload.dhcp6 = { leases6_count: 0, persistence_paused: false,
    persist_failures: 0, pool_exhausted: 0, leases_dropped: 0,
    leases_corrupt: false, parse_rejected: 0, bindings6_count: 0,
    rate_limit_resets: 0, rate_limited_frames: 0 };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
  eq(nodeFor('#le-hint').textContent, runtimeNote,
     'a healthy leases page must carry the runtime-binding note');

  // A fault outranks it, exactly as in the native page's if/else chain.
  statusPayload.dhcp.pool_exhausted = 4;
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
  ok(nodeFor('#le-hint').textContent.indexOf(runtimeNote) < 0,
     'pool exhaustion must replace the neutral note, got: ' +
       JSON.stringify(nodeFor('#le-hint').textContent));
  ok(nodeFor('#le-hint').textContent.length > 0,
     'the fault line must not be empty');

  statusPayload.dhcp = null;
  statusPayload.dhcp6 = null;
  leaseList = [];
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
}]);

cases.push(['the leases hint names a stopped DHCP service', async () => {
  // P344 (the Web sibling of P343): this page renders BOTH lease tables, and
  // an empty grid plus the calm "runtime bindings last for this session" note
  // reads as "no clients right now" when the truth is "nothing is serving".
  // The native leases page got a dedicated line in P343; this one did not, even
  // though /api/status has published dhcp_active / dhcp6_active since P265 and
  // the dashboard tiles above already use them.
  const stopped = vm.runInContext('t("le.notrunning")', context);
  const runtimeNote = vm.runInContext('t("le.runtime")', context);
  ok(stopped && stopped !== 'le.notrunning',
     'the not-running key must resolve to text, got: ' + JSON.stringify(stopped));

  const clean4 = () => ({
    leases: 0, persistence_paused: false, persist_failures: 0,
    pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
    parse_rejected: 0, rate_limit_resets: 0, stop_persist_failed: false,
  });
  const clean6 = () => ({
    leases6_count: 0, persistence_paused: false, persist_failures: 0,
    pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
    parse_rejected: 0, bindings6_count: 0, rate_limit_resets: 0,
    rate_limited_frames: 0,
  });
  const render = async (mut) => {
    statusPayload.dhcp = clean4();
    statusPayload.dhcp6 = clean6();
    statusPayload.stop_persist_failed = false;
    statusPayload.stop_persist_failed4 = false;
    statusPayload.stop_persist_failed6 = false;
    mut();
    leaseList = [];
    lease6List = [];
    vm.runInContext('renderTicket.clear();', context);
    await sandbox.loadLeases();
    return nodeFor('#le-hint').textContent;
  };

  // Both families explicitly stopped: the hint must say so.
  let text = await render(() => {
    statusPayload.dhcp_active = false;
    statusPayload.dhcp6_active = false;
  });
  eq(text, stopped, 'a fully stopped service must be named');
  ok(text.indexOf(runtimeNote) < 0,
     'a stopped service must NOT show the runtime-binding note, got: ' +
       JSON.stringify(text));

  // Either family serving means some table is real: the note applies again.
  text = await render(() => {
    statusPayload.dhcp_active = true;
    statusPayload.dhcp6_active = false;
  });
  eq(text, runtimeNote, 'one serving family must restore the runtime note');

  text = await render(() => {
    statusPayload.dhcp_active = false;
    statusPayload.dhcp6_active = true;
  });
  eq(text, runtimeNote, 'the v6 family alone must also restore the note');

  // An OLD server omits both keys: "unknown" must not be reported as "stopped".
  text = await render(() => {
    delete statusPayload.dhcp_active;
    delete statusPayload.dhcp6_active;
  });
  eq(text, runtimeNote, 'a payload without the flags must keep the older wording');

  // A real fault still outranks it.
  text = await render(() => {
    statusPayload.dhcp_active = false;
    statusPayload.dhcp6_active = false;
    statusPayload.dhcp.pool_exhausted = 3;
  });
  ok(text !== stopped && text.indexOf(vm.runInContext('t("le.pool_exhausted")', context)) >= 0,
     'pool exhaustion must outrank the not-running line, got: ' + JSON.stringify(text));

  delete statusPayload.dhcp_active;
  delete statusPayload.dhcp6_active;
  statusPayload.dhcp = null;
  statusPayload.dhcp6 = null;
  vm.runInContext('renderTicket.clear();', context);
}]);

cases.push(['a v6-only pool exhaustion is never reported as a v4 one', async () => {
  // P337: P324/P335 established that this page shows BOTH lease tables, so a
  // single hint line must say WHICH family it is about - the persist warning
  // names it. The two pool-exhaustion branches did not: they printed the bare
  // "DHCP pool exhausted - no free address to hand out.", which on a page with
  // a v4 table and a v6 table says nothing about which pool ran dry. The
  // operator tunes pools per family, so the missing name is the whole answer.
  statusPayload.dhcp = {
    leases: 0, persistence_paused: false, persist_failures: 0,
    pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
    parse_rejected: 0, rate_limit_resets: 0, stop_persist_failed: false,
  };
  statusPayload.dhcp6 = {
    leases6_count: 0, persistence_paused: false, persist_failures: 0,
    pool_exhausted: 7, leases_dropped: 0, leases_corrupt: false,
    parse_rejected: 0, bindings6_count: 0, rate_limit_resets: 0,
    rate_limited_frames: 0,
  };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
  {
    const text = nodeFor('#le-hint').textContent;
    const v4 = vm.runInContext('t("le.v4")', context);
    const v6 = vm.runInContext('t("le.v6")', context);
    ok(text.indexOf(v6) >= 0 || text.indexOf('DHCPv6') >= 0,
       'a v6 pool exhaustion must NAME the v6 family, got: ' + JSON.stringify(text));
    ok(text.indexOf(v4) < 0 && text.indexOf('DHCPv4') < 0,
       'a v6-only exhaustion must not name the v4 family, got: ' + JSON.stringify(text));
  }

  // And the v4 half must name v4 when IT is the exhausted one.
  statusPayload.dhcp.pool_exhausted = 3;
  statusPayload.dhcp6.pool_exhausted = 0;
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
  {
    const text = nodeFor('#le-hint').textContent;
    const v4 = vm.runInContext('t("le.v4")', context);
    ok(text.indexOf(v4) >= 0 || text.indexOf('DHCPv4') >= 0,
       'a v4 pool exhaustion must NAME the v4 family, got: ' + JSON.stringify(text));
  }

  statusPayload.dhcp = null;
  statusPayload.dhcp6 = null;
  vm.runInContext('renderTicket.clear();', context);
}]);

cases.push(['the lease-loss lines name the family they belong to', async () => {
  // P338: P337 gave the pool-exhaustion line a family name because this page
  // renders BOTH lease tables and the two pools are tuned independently. The
  // three DATA-LOSS lines below it have the same shape and did not: "Some
  // persisted lease entries were dropped at load", "The lease file is corrupt",
  // "Some DHCP messages were refused" each describe ONE family's document, but
  // on a page showing both tables they read as if they described both. An
  // operator who has to decide whether to re-pair the v6 table or the v4 one
  // gets no answer.
  const clean = () => ({
    leases: 0, persistence_paused: false, persist_failures: 0,
    pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
    parse_rejected: 0, rate_limit_resets: 0, stop_persist_failed: false,
  });
  const clean6 = () => ({
    leases6_count: 0, persistence_paused: false, persist_failures: 0,
    pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
    parse_rejected: 0, bindings6_count: 0, rate_limit_resets: 0,
    rate_limited_frames: 0,
  });
  const v4 = vm.runInContext('t("le.v4")', context);
  const v6 = vm.runInContext('t("le.v6")', context);
  const namesV4 = (s) => s.indexOf(v4) >= 0 || s.indexOf('DHCPv4') >= 0;
  const namesV6 = (s) => s.indexOf(v6) >= 0 || s.indexOf('DHCPv6') >= 0;

  // (family, key, truthy) triples: each is a v6-only fault that must name v6
  // and must not claim v4.
  const cases6 = [
    ['dropped', (o) => { o.leases_dropped = 5; }],
    ['corrupt', (o) => { o.leases_corrupt = true; }],
    ['parse_rejected', (o) => { o.parse_rejected = 9; }],
  ];
  for (const [name, apply] of cases6) {
    statusPayload.dhcp = clean();
    statusPayload.dhcp6 = clean6();
    apply(statusPayload.dhcp6);
    vm.runInContext('renderTicket.clear();', context);
    await sandbox.loadLeases();
    const text = nodeFor('#le-hint').textContent;
    ok(namesV6(text), 'v6 ' + name + ' must name the v6 family, got: ' + JSON.stringify(text));
    ok(!namesV4(text), 'v6-only ' + name + ' must not name v4, got: ' + JSON.stringify(text));

    statusPayload.dhcp = clean();
    statusPayload.dhcp6 = clean6();
    apply(statusPayload.dhcp);
    vm.runInContext('renderTicket.clear();', context);
    await sandbox.loadLeases();
    const text4 = nodeFor('#le-hint').textContent;
    ok(namesV4(text4), 'v4 ' + name + ' must name the v4 family, got: ' + JSON.stringify(text4));
    ok(!namesV6(text4), 'v4-only ' + name + ' must not name v6, got: ' + JSON.stringify(text4));
  }

  statusPayload.dhcp = null;
  statusPayload.dhcp6 = null;
  vm.runInContext('renderTicket.clear();', context);
}]);

cases.push(['the DHCPv6 lease table carries the static marker the native table carries', async () => {
  // P232: the native leases page builds FIVE columns for BOTH families -
  // mac|ip|hostname|expiry|type (leases.cpp:90-101), and fills the same five
  // cells for v4 and v6 (:610-644). The WebUI's v4 table has all five, but the
  // v6 table dropped "static": a DHCPv6 client with a runtime static binding
  // (dhcp6.cpp SetDhcp6Binding -> is_static) read as an ordinary dynamic lease,
  // and "which of my v6 addresses survive a restart" was answerable only in the
  // native console. /api/dhcp6/leases has published is_static since batch152.
  const staticLabel = vm.runInContext('t("le.static")', context);
  // The column count is read from the PAGE MARKUP (not from a registered stub
  // list): a fixture that hardcodes the columns would stay green when the page
  // drops one - the exact fake-green this case exists to prevent.
  const headerCount = (tableId) => {
    const m = html.match(new RegExp('<table id="' + tableId + '"[\\s\\S]*?<\\/thead>', 'i'));
    return m ? (m[0].match(/<th\b/gi) || []).length : -1;
  };
    eq(headerCount('le-table'), 5, 'the v4 lease table keeps its five columns');
    // P276: the v6 table gained the IAID column (the lease map is keyed by
    // (DUID, IAID), so one client holds one address per IAID and the DUID alone
    // rendered several rows that read identically). The invariant that matters
    // is "v6 = v4 plus IAID", not the absolute count.
    eq(headerCount('le-v6'), 6,
       'the v6 lease table must carry the v4 columns plus IAID, got ' +
         headerCount('le-v6'));

  lease6List = [
    { duid: '00:03:00:01:aa:01', iaid: 1, ip: 'fd00::01',
      expires_in_s: 3600, is_static: true, hostname: 'pinned' },
    { duid: '00:03:00:01:aa:02', iaid: 2, ip: 'fd00::02',
      expires_in_s: 3600, is_static: false, hostname: 'dynamic' },
  ];
  leaseList = [];
  bind4List = [];
  bind6List = [];
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
  const t6 = nodeFor('#le-v6 tbody');
  eq(t6.children.length, 2, 'two v6 lease rows');
  const row0 = Array.from(t6.children[0].children).map((c) => c.textContent.trim());
  eq(row0.length, 6, 'the v6 row carries six cells (v4 columns + IAID)');
  ok(row0.includes(staticLabel),
     'a runtime-static v6 lease must be marked static, got: ' + JSON.stringify(row0));
  const row1 = Array.from(t6.children[1].children).map((c) => c.textContent.trim());
  ok(!row1.includes(staticLabel),
     'a dynamic v6 lease must NOT carry the static marker, got: ' + JSON.stringify(row1));

  // An absent is_static (older /api/dhcp6/leases body) must degrade to the
  // neutral marker, never to undefined.
  lease6List = [{ duid: '00:03:00:01:aa:03', iaid: 3, ip: 'fd00::03',
                  expires_in_s: 60, hostname: 'legacy' }];
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
  const legacy = Array.from(nodeFor('#le-v6 tbody').children[0].children)
                       .map((c) => c.textContent.trim());
  ok(legacy.every((x) => x.indexOf('undefined') < 0),
     'a missing is_static must not paint "undefined", got: ' + JSON.stringify(legacy));

  lease6List = [];
  leaseList = [];
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
}]);

// P235: the native settings page exposes THREE performance fields (workers /
// max connections / upstream dial timeout, settings.cpp:1147-1158). The Web
// form carried only two, so the dial timeout - the timer that turns a slow
// upstream connect into an RST instead of a silent hang (dataplane.cpp:
// 3857-3867) - was unreachable here even though GET /api/config has emitted
// perf.dial_timeout_ms since batch28 and the loader validates [1, 3600000].
cases.push(['the settings page edits the dial timeout the native page edits', async () => {
  // P235: the fixture synthesises a node for ANY selector, so a behavioural
  // assertion alone cannot tell "the field exists" from "the page dropped it".
  // The control is therefore read from the PAGE MARKUP, like the table-header
  // cases - a hard-coded id list here would stay green when the markup loses it.
  ok(/id="set-dialtimeout"/.test(html),
     'the settings form markup must contain the dial-timeout input');
  ok(/data-i18n-ph="set\.ph\.dialtimeout"/.test(html),
     'the input must carry its own placeholder key');

  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  configPayload.perf.dial_timeout_ms = 10000;
  resetSettingsForm();
  await sandbox.loadSettings(true);
  eq(nodeFor('#set-dialtimeout').value, '10000',
     'the field must be filled from /api/config');

  nodeFor('#set-dialtimeout').__focused = false;
  nodeFor('#set-dialtimeout').value = '45000';
  await sandbox.saveSettings();
  const posted = requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').pop();
  const body = JSON.parse(posted.body);
  eq(body.perf.dial_timeout_ms, 45000,
     'the posted value must be the number 45000 on perf.dial_timeout_ms');

  for (const bad of ['0', '3600001']) {
    resetSettingsForm();
    await sandbox.loadSettings(true);
    nodeFor('#set-dialtimeout').__focused = false;
    const before = requests.filter(
      (r) => r.method === 'POST' && r.path === '/api/config').length;
    nodeFor('#set-dialtimeout').value = bad;
    await sandbox.saveSettings();
    eq(requests.filter((r) => r.method === 'POST' &&
      r.path === '/api/config').length, before,
      `${bad} is outside [1, 3600000] and must not be posted`);
    const box = nodeFor('#toast');
    const last = box.children.length
      ? box.children[box.children.length - 1].textContent : '';
    eq(last.replace(/ x\d+$/, ''), 'out of range: Dial timeout (ms)',
       `the refusal must name the dial-timeout field for ${bad}, got: ` +
         JSON.stringify(last));
    ok(nodeFor('#set-dialtimeout').__focused === true,
       'the offending field must take focus');
  }
}]);

// D15 (P3) - the DHCPv6 lease field pointed at the key "set.dhcp6.lease",
// which no language block defines (the blocks say "set.dhcpv6.lease"), so an
// out-of-range lease refused with the raw key in the toast. Every SET_FIELDS
// label must be a key the table actually has - see check-i18n.mjs, which now
// enforces that too.
cases.push(['D15: every settings field label is a key the table defines', async () => {
  const fields = vm.runInContext('SET_FIELDS', context);
  ok(Array.isArray(fields) && fields.length > 20, 'SET_FIELDS must be readable');
  const en = vm.runInContext('I18N["en"]', context);
  const missing = fields.filter((f) => f.label && !(f.label in en));
  eq(missing.map((f) => f.path + ' -> ' + f.label).join(', '), '',
     'a label the table does not define renders as the raw key');
  // The DHCPv6 lease field names itself, not its key.
  const lease = fields.find((f) => f.path === 'ipv6.dhcpv6.lease_seconds');
  ok(lease, 'the DHCPv6 lease field must still exist');
  eq(lease.label, 'set.dhcpv6.lease', 'the DHCPv6 lease label must use the key the table defines');
  const text = vm.runInContext('t("set.dhcpv6.lease")', context);
  ok(text !== 'set.dhcpv6.lease', 't() must resolve it to real text, got the raw key');
}]);

// P236: five performance fields - rx_batch, udp_flow_cap, ring_capacity,
// rx_poll_ms and rx_flush_eager - are persisted (config.cpp:1028-1070), range
// validated (:1399-1434) and emitted by GET /api/config (web_api.cpp:3189-3206),
// yet no surface edits them: not the Web form (SET_FIELDS 27 entries without
// them), not the native settings page (settings.cpp has only workers/max_conns/
// dial_timeout). The docs tell operators to raise ring_capacity when rx_dropped
// climbs and to lower rx_poll_ms for latency (docs/en/performance.md:72,124;
// docs/en/troubleshooting.md:93), but there is no way to do either without
// hand-editing vgww.json. The bounds are the ones src/core/config.cpp enforces.
cases.push(['the settings page edits the portmap budget knobs', async () => {
  // P238: portmap.max_relays / max_relays_per_rule / idle_timeout_s are
  // persisted (config.cpp:2306-2309), range-guarded (:1442-1461) and emitted
  // by GET /api/config (web_api.cpp:3237-3242), but the form had no entry.
  for (const [id, ph] of [
    ['set-pmmax', 'set.ph.pmmax'],
    ['set-pmperrule', 'set.ph.pmperrule'],
    ['set-pmidle', 'set.ph.pmidle'],
  ]) {
    ok(html.includes(`id="${id}"`), `the settings form must contain #${id}`);
    ok(html.includes(`data-i18n-ph="${ph}"`), `#${id} must carry its placeholder key`);
  }

  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  configPayload.portmap = { max_relays: 2048, max_relays_per_rule: 1024,
    idle_timeout_s: 300 };
  resetSettingsForm();
  await sandbox.loadSettings(true);
  eq(nodeFor('#set-pmmax').value, '2048', 'max_relays loads from /api/config');
  eq(nodeFor('#set-pmperrule').value, '1024',
    'max_relays_per_rule loads from /api/config');
  eq(nodeFor('#set-pmidle').value, '300',
    'idle_timeout_s loads from /api/config');

  nodeFor('#set-pmmax').value = '4096';
  nodeFor('#set-pmperrule').value = '2048';
  nodeFor('#set-pmidle').value = '900';
  await sandbox.saveSettings();
  const posted = requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').pop();
  const body = JSON.parse(posted.body);
  eq(body.portmap.max_relays, 4096, 'max_relays posts as the number 4096');
  eq(body.portmap.max_relays_per_rule, 2048,
    'max_relays_per_rule posts as the number 2048');
  eq(body.portmap.idle_timeout_s, 900,
    'idle_timeout_s posts as the number 900');


  // P267: config.cpp:1297-1301 refuses `ipv6.dhcpv6.enabled && !ipv6.enabled`
  // ("the DHCPv6 server only runs with IPv6 on") and names no field. The form
  // must catch it here: otherwise ticking the DHCPv6 box while IPv6 is off
  // reaches the loader and the whole save is refused with a message that does
  // not say which checkbox is wrong.
  {
    resetSettingsForm();
    await sandbox.loadSettings(true);
    nodeFor('#set-ipv6-enabled').checked = false;
    nodeFor('#set-dhcp6-enabled').checked = true;
    const before = requests.filter(
      (r) => r.method === 'POST' && r.path === '/api/config').length;
    await sandbox.saveSettings();
    eq(requests.filter((r) => r.method === 'POST' &&
      r.path === '/api/config').length, before,
      'DHCPv6 without IPv6 must not be posted');
    const box = nodeFor('#toast');
    ok(box.children.length > 0, 'the refusal must be shown to the operator');

    // The same pair WITH IPv6 on must post - otherwise the check is a blanket
    // refusal of DHCPv6 rather than a cross-field rule. Turning IPv6 on makes
    // the loader demand a ULA prefix (config.cpp:1310), so supply one: this
    // case is about the cross-field rule, not about the ULA guard.
    nodeFor('#set-ipv6-enabled').checked = true;
    nodeFor('#set-ipv6-ula').value = 'fd00:1234:5678::';
    nodeFor('#set-dhcp6-enabled').checked = true;
    await sandbox.saveSettings();
    ok(requests.filter((r) => r.method === 'POST' &&
      r.path === '/api/config').length > before,
      'DHCPv6 with IPv6 on must be accepted');
  }

  // Out-of-range is refused locally AND names the field, with the backend bound.
  for (const [id, bad] of [
    ['#set-pmmax', '0'],
    ['#set-pmperrule', '1048577'],
    ['#set-pmidle', '315360001'],
  ]) {
    resetSettingsForm();
    await sandbox.loadSettings(true);
    nodeFor(id).__focused = false;
    const before = requests.filter(
      (r) => r.method === 'POST' && r.path === '/api/config').length;
    nodeFor(id).value = bad;
    await sandbox.saveSettings();
    eq(requests.filter((r) => r.method === 'POST' &&
      r.path === '/api/config').length, before,
      `${bad} must not be posted`);
  }
}]);
// P271: the native bridge page turns two cumulative counters into a WARNING
// with an explanation (bridge_page.cpp:147-161):
//   dropped_frames > 0  -> "Bridge frames could not be sent to the peer port."
//   mac_evictions  > 0  -> "The MAC table is full; ... Raise the table size."
//   otherwise           -> "Enable or change bridging on the Settings page"
// The Web console rendered the same two numbers as bare digits in a table, so
// an operator watching frames disappear had to already know which counter
// mattered. The two consoles must describe the same condition the same way.
cases.push(['the bridge page explains its counters like the native hint', async () => {
  ok(html.includes('id="br-hint"'),
     "the bridge page must carry a hint element (#br-hint)");
  for (const key of ["br.hint_dropped", "br.hint_macev", "br.hint_restart"]) {
    ok(html.includes(`"${key}"`), `the bridge hint needs its i18n key ${key}`);
  }
  // The loader must CHOOSE between them from the same two counters the native
  // page uses, with the same precedence (a dropped frame outranks a full
  // table). A hint element that is never filled is no better than none.
  ok(/b\.dropped_frames/.test(html), "the hint must read dropped_frames");
  ok(/b\.mac_evictions/.test(html), "the hint must read mac_evictions");
  // Precedence, as source order: the dropped test must appear BEFORE the
  // eviction test, or a full table would hide actual frame loss.
  ok(html.indexOf("hint_dropped") < html.indexOf("hint_macev"),
     "a dropped frame must outrank a full MAC table in the hint");
  ok(html.indexOf("hint_macev") < html.indexOf("hint_restart"),
     "the idle restart hint must be the last fallback");
  // Drive it: the markup alone cannot prove the loader picks the right text.
  // loadBridge() reads GET /api/status, i.e. the `statusPayload` stub.
  const hintText = async (payload) => {
    statusPayload = payload;
    await sandbox.loadBridge();
    return nodeFor("#br-hint").textContent;
  };
  const base = { bridge: { state: "running", enabled: true, upstream: "a",
                            downstream: "b", table_size: 4096, mac_count: 3,
                            dropped_frames: 0, mac_evictions: 0,
                            neighbor_rejections: 0 } };
  eq(await hintText(base), vm.runInContext('t("br.hint_restart")', context),
     "a healthy bridge must show the restart hint");
  const evict = JSON.parse(JSON.stringify(base));
  evict.bridge.mac_evictions = 7;
  eq(await hintText(evict), vm.runInContext('t("br.hint_macev")', context),
     "a full MAC table must show its own explanation");
  const both = JSON.parse(JSON.stringify(evict));
  both.bridge.dropped_frames = 4;
  eq(await hintText(both), vm.runInContext('t("br.hint_dropped")', context),
     "actual frame loss must outrank a full MAC table");
}]);

cases.push(['the settings page edits the remaining performance knobs', async () => {
  // Structure first: the fixture synthesises a node for ANY selector, so these
  // ids must be read from the PAGE MARKUP (the same rule as the table headers).
  for (const [id, ph] of [
    ['set-rxbatch', 'set.ph.rxbatch'],
    ['set-flowcap', 'set.ph.flowcap'],
    ['set-ringcap', 'set.ph.ringcap'],
    ['set-rxpoll', 'set.ph.rxpoll'],
  ]) {
    ok(html.includes(`id="${id}"`), `the settings form must contain #${id}`);
    ok(html.includes(`data-i18n-ph="${ph}"`), `#${id} must carry its placeholder key`);
  }
  // The flush switch is a checkbox: its label names it, so it carries the label
  // key instead of a placeholder.
  ok(html.includes('id="set-flusheager"'), 'the settings form must contain #set-flusheager');
  ok(/<input type="checkbox" id="set-flusheager">/.test(html),
     'the eager-flush control must be a checkbox');

  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  configPayload.perf.rx_batch = 64;
  configPayload.perf.udp_flow_cap = 8192;
  configPayload.perf.ring_capacity = 4096;
  configPayload.perf.rx_poll_ms = 10;
  configPayload.perf.rx_flush_eager = true;
  resetSettingsForm();
  await sandbox.loadSettings(true);
  eq(nodeFor('#set-rxbatch').value, '64', 'rx_batch loads from /api/config');
  eq(nodeFor('#set-flowcap').value, '8192', 'udp_flow_cap loads from /api/config');
  eq(nodeFor('#set-ringcap').value, '4096', 'ring_capacity loads from /api/config');
  eq(nodeFor('#set-rxpoll').value, '10', 'rx_poll_ms loads from /api/config');
  eq(nodeFor('#set-flusheager').checked, true, 'rx_flush_eager loads from /api/config');

  nodeFor('#set-rxbatch').value = '128';
  nodeFor('#set-flowcap').value = '16384';
  nodeFor('#set-ringcap').value = '8192';
  nodeFor('#set-rxpoll').value = '5';
  nodeFor('#set-flusheager').checked = false;
  await sandbox.saveSettings();
  const posted = requests.filter(
    (r) => r.method === 'POST' && r.path === '/api/config').pop();
  const body = JSON.parse(posted.body);
  eq(body.perf.rx_batch, 128, 'rx_batch posts as the number 128');
  eq(body.perf.udp_flow_cap, 16384, 'udp_flow_cap posts as the number 16384');
  eq(body.perf.ring_capacity, 8192, 'ring_capacity posts as the number 8192');
  eq(body.perf.rx_poll_ms, 5, 'rx_poll_ms posts as the number 5');
  eq(body.perf.rx_flush_eager, false, 'rx_flush_eager posts as the boolean false');

  // P239: config.cpp:1422 refuses rx_batch > ring_capacity (a full read batch
  // must fit the ring) and names no field. The form must catch it here -
  // otherwise the save reaches the loader and is refused wholesale.
  {
    resetSettingsForm();
    await sandbox.loadSettings(true);
    nodeFor('#set-rxbatch').value = '4096';
    nodeFor('#set-ringcap').__focused = false;
    const beforeX = requests.filter(
      (r) => r.method === 'POST' && r.path === '/api/config').length;
    nodeFor('#set-ringcap').value = '2048';
    await sandbox.saveSettings();
    eq(requests.filter((r) => r.method === 'POST' &&
      r.path === '/api/config').length, beforeX,
      'rx_batch above ring_capacity must not be posted');
    const boxX = nodeFor('#toast');
    ok(boxX.children.length > 0, 'the refusal must be shown to the operator');
  }

  // Out-of-range is refused locally AND names the field, with the backend bound.
  for (const [id, bad, label] of [
    ['#set-rxbatch', '4097', 'RX batch'],
    ['#set-flowcap', '0', 'UDP flow cap'],
    ['#set-ringcap', '1048577', 'Ring capacity'],
    ['#set-rxpoll', '201', 'RX poll (ms)'],
  ]) {
    resetSettingsForm();
    await sandbox.loadSettings(true);
    nodeFor(id).__focused = false;
    const before = requests.filter(
      (r) => r.method === 'POST' && r.path === '/api/config').length;
    nodeFor(id).value = bad;
    await sandbox.saveSettings();
    eq(requests.filter((r) => r.method === 'POST' &&
      r.path === '/api/config').length, before,
      `${bad} must not be posted`);
    const box = nodeFor('#toast');
    const last = box.children.length
      ? box.children[box.children.length - 1].textContent : '';
    eq(last.replace(/ x\d+$/, ''), 'out of range: ' + label,
      `the refusal must name ${id}, got: ` + JSON.stringify(last));
    ok(nodeFor(id).__focused === true, `${id} must take focus`);
  }
}]);

// ===========================================================================
// P147: the four leftovers the P146 double review settled on (F14, F13, F11,
// applied-pending). Same rules: each case must be red before the fix.
// ===========================================================================

// F14 (P3) - the sidebar version was a hardcoded "v0.1.0" that nothing ever
// wrote, while the About page already reads sys.version from /api/system.
// loadAbout() must push the SAME value into #ver ("v" + version); an empty
// answer must leave the placeholder alone rather than paint "vundefined".
cases.push(['F14: the sidebar version follows the server build', async () => {
  vm.runInContext('renderTicket.clear();', context);
  const ver = nodeFor('#ver');
  systemPayload.version = '9.9.9';
  await sandbox.loadAbout();
  eq(ver.textContent, 'v9.9.9',
     'the sidebar must show the version /api/system reports, got: ' + ver.textContent);
  systemPayload.version = '';
  await sandbox.loadAbout();
  ok(ver.textContent.indexOf('undefined') < 0,
     'an absent version must not paint "vundefined", got: ' + ver.textContent);
  eq(ver.textContent, 'v9.9.9',
     'an absent version leaves the last real version in place, got: ' + ver.textContent);
  systemPayload.version = 'test';
  vm.runInContext('renderTicket.clear();', context);
}]);

// P291: #ver lives in the sidebar, which is painted on EVERY page - but the only
// writer was loadAbout(), and About is one of nine lazily loaded pages. An
// operator who never opened About saw the literal placeholder "v0.1.0" in the
// sidebar for the whole session, on a binary whose real version the dashboard
// had already fetched - renderSystem() reads the SAME /api/system and threw the
// version field away. The F14 case above cannot see this: it calls loadAbout()
// directly, which is not the path a default session takes.
//
// The version is a property of the server, not of the About page, so it is
// written from the response that already carries it. This case drives the
// dashboard path only, exactly like a fresh session does.
cases.push(['P291: the sidebar version is filled without ever opening About', async () => {
  vm.runInContext('renderTicket.clear();', context);
  const ver = nodeFor('#ver');
  // Start from the placeholder the markup ships with.
  ver.textContent = 'v0.1.0';
  systemPayload.version = '7.7.7';
  systemPayload.proc = { cpu_percent: 1, ws_bytes: 0, virt_bytes: 0, cores: 2 };
  systemPayload.throughput = { up_bps: 0, down_bps: 0 };
  await sandbox.renderSystem();
  eq(ver.textContent, 'v7.7.7',
     'the dashboard refresh already receives the version and must publish it to ' +
     'the sidebar, got: ' + ver.textContent);
  systemPayload.version = 'test';
  vm.runInContext('renderTicket.clear();', context);
}]);

// F13 (P3) - refreshStatus' catch only repainted the DEVICE table; the host
// tiles kept the previous poll's numbers, so one failed refresh left the page
// saying "network error" over a device list while the CPU/uptime tiles still
// claimed to be live. Both halves must show the same failure state.
cases.push(['F13: a failed dashboard refresh also marks the host tiles', async () => {
  vm.runInContext('renderTicket.clear();', context);
  const hc = nodeFor('#host-cards');
  statusPayload = {
    gateway: { ip: '192.168.0.1', ipv6: '' },
    stats: { rx_frames: 5, tx_frames: 5, tcp_accepted: 1 },
    bridge: {},
  };
  systemPayload.proc = { cpu_percent: 77.7, ws_bytes: 1048576, virt_bytes: 1048576, cores: 4 };
  clientList = [{ ip: '10.0.0.5', mac: 'AA:BB:CC:DD:EE:05', up_bps: 0, down_bps: 0, seen_s: 1 }];
  await sandbox.refreshStatus();
  ok(tableText(hc).indexOf('77.7%') >= 0,
     'the successful refresh must paint the cpu, got: ' + tableText(hc));

  // Break the whole status read: refreshStatus' OWN catch must mark both
  // halves (the /api/clients failure is swallowed inside renderDevices, so the
  // outer catch is only reachable through /api/status).
  const realFetch = sandbox.fetch;
  sandbox.fetch = async (p, o) => {
    if (String(p) === '/api/status') {
      return { ok: false, status: 500, async json() { return {}; }, async text() { return 'boom'; } };
    }
    return realFetch(p, o);
  };
  try {
    await sandbox.refreshStatus();
  } finally {
    sandbox.fetch = realFetch;
  }
  const net = vm.runInContext('t("err.network")', context);
  ok(tableText(hc).indexOf(net) >= 0,
     'a failed status refresh must mark the host tiles (refreshStatus catch), got: ' + tableText(hc));
  ok(tableText(hc).indexOf('77.7%') < 0,
     'the host tiles must not keep stale numbers next to an error, got: ' + tableText(hc));

  // A clients-only failure is NOT this case: renderDevices swallows it and
  // renderSystem then repaints the tiles from a live /api/system answer, so
  // they are fresh, not stale. Pin that division so a later edit cannot
  // "fix" it by freezing the tiles on every client hiccup.
  vm.runInContext('renderTicket.clear();', context);
  systemPayload.proc = { cpu_percent: 88.8, ws_bytes: 1048576, virt_bytes: 1048576, cores: 4 };
  await sandbox.refreshStatus();
  sandbox.fetch = async (p, o) => {
    if (String(p) === '/api/clients') {
      return { ok: false, status: 500, async json() { return {}; }, async text() { return 'boom'; } };
    }
    return realFetch(p, o);
  };
  try {
    await sandbox.refreshStatus();
  } finally {
    sandbox.fetch = realFetch;
  }
  ok(tableText(hc).indexOf('88.8%') >= 0,
     'a clients-only failure must still leave live host tiles, got: ' + tableText(hc));
  ok(tableText(hc).indexOf(net) < 0,
     'a clients-only failure must not paint the host tiles as failed, got: ' + tableText(hc));
  clientList = [];
  systemPayload.proc = { cpu_percent: 0, ws_bytes: 0, virt_bytes: 0, cores: 4 };
  vm.runInContext('renderTicket.clear();', context);
}]);

// F11 (P3) - the toast container was a fixed aria-live="polite" region, so an
// error was announced at the next pause instead of immediately. The container
// is shared, so the LEVEL of the queue decides: any error entry makes the
// region assertive; once no error is left it must fall back to polite.
cases.push(['F11: error toasts switch the live region to assertive', async () => {
  const box = nodeFor('#toast');
  clearToasts();
  eq(box.getAttribute('aria-live'), 'polite',
     'an empty queue is a polite region');
  sandbox.toast('plain info', 'info');
  eq(box.getAttribute('aria-live'), 'polite',
     'a non-error toast keeps the polite region');
  sandbox.toast('an error', 'error');
  eq(box.getAttribute('aria-live'), 'assertive',
     'an error on screen must make the region assertive');
  // An info arriving after the error must not downgrade the region while the
  // error is still on screen.
  sandbox.toast('more info', 'info');
  eq(box.getAttribute('aria-live'), 'assertive',
     'a still-visible error keeps the region assertive');
  clearToasts();
  eq(box.getAttribute('aria-live'), 'polite',
     'the region must fall back to polite once no error is left');
}]);

// P290: the .hint base rule was written inside @media (max-width:767px). Its
// own comment says the opposite - it claims to be the fix for "a desktop browser
// had NO .hint rule at all" - so the fix was shipped as a comment and never
// landed. Consequences on the desktop, which is the normal case:
//   * #pm-status / #fw-health build multi-line text (lines.join("\n")) and
//     without white-space:pre-line the conditions collapse onto one line;
//   * the whole settings card layout (.set-card and its children) is mobile-only,
//     so labels stay beside their inputs and every input is its natural width.
// check-web-css only asks whether a token has SOME rule, so a rule that only
// exists behind a max-width query satisfies it. This case asks the question the
// gate cannot: does the rule apply when no media query matches?
//
// The markup half is asserted against the source because nodeFor() never parses
// the document (same stub boundary as P285/P289). The CSS half is computed from
// the real stylesheet, not pattern-matched, so a re-nesting of the file is
// caught rather than a specific string.
cases.push(['P290: the .hint base rule applies without any media query', async () => {
  const markup = readFileSync(join(resolve(root), REL), 'utf8');
  const styleMatch = markup.match(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/i);
  ok(styleMatch, 'the page must carry an inline <style> block');
  const css = styleMatch[1].replace(/\/\*[\s\S]*?\*\//g, '');

  // Collect every rule whose last compound is exactly `.hint`, together with
  // the media conditions enclosing it.
  const stack = [];
  const hintRules = [];
  const setCardRules = [];
  let buf = '';
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === '{') {
      const head = buf.trim().replace(/\s+/g, ' ');
      const media = stack.filter(s => s.type === 'media').map(s => s.head);
      const frame = /^@/.test(head)
        ? { type: 'media', head }
        : { type: 'rule', head, media };
      stack.push(frame);
      if (frame.type === 'rule') {
        const last = head.split(',').map(s => s.trim()).pop() || '';
        const compound = last.split(/\s+|>|\+|~/).filter(Boolean).pop() || '';
        // Only the BARE `.hint` selector styles every hint regardless of its
        // ancestor. `.set-card .hint{margin-top:-2px}` also ends in `.hint` but
        // it is a refinement that only applies INSIDE a card, so it cannot be
        // the base rule.
        if (compound === '.hint' && head.split(',').some(s => s.trim() === '.hint')) {
          hintRules.push(frame);
        }
        // Same rule for `.set-card`: a bare `.set-card` selector styles the card
        // itself. `.set-card .hint` styles a descendant and must not count.
        if (compound === '.set-card' && head.split(',').some(s => s.trim() === '.set-card')) {
          setCardRules.push(frame);
        }
      }
      buf = '';
    } else if (ch === '}') {
      stack.pop();
      buf = '';
    } else {
      buf += ch;
    }
  }
  ok(hintRules.length > 0, 'a .hint rule must exist at all');
  const unconditional = hintRules.filter(r => r.media.length === 0);
  eq(unconditional.length, 1,
     '.hint must be declared exactly once OUTSIDE every media query - that base ' +
     'rule is what styles a desktop browser; found ' + unconditional.length +
     ' (all .hint rules: ' + hintRules.map(r => r.media.join(' & ') || '(top level)').join(', ') + ')');

  // The base rule must carry the declarations the multi-line writers rely on.
  const at = css.indexOf(unconditional[0].head);
  eq(at >= 0, true, 'the base .hint rule must be locatable in the stylesheet');
  const body = css.slice(at, css.indexOf('}', at));
  ok(/white-space:\s*pre-line/.test(body),
     'the base .hint rule must set white-space:pre-line (P221/P279: pm-status and ' +
     'fw-health join lines with \\n), body was: ' + body.slice(0, 120));

  // The settings card layout must be unconditional too. Reacting to the media
  // nesting (not to the raw text) is the point: this assertion was first written
  // as a bare /\.set-card\{/ test on the stylesheet, and the mutation that put
  // the rule BACK inside @media (max-width:767px) still passed - the regex
  // cannot see nesting. Same question as above, asked of the other selector.
  ok(setCardRules.length > 0, 'a bare .set-card rule must exist at all');
  const cardBase = setCardRules.filter(r => r.media.length === 0);
  eq(cardBase.length, 1,
     'the .set-card layout rule must exist exactly once OUTSIDE every media query - ' +
     'the settings page is a card layout on desktop, not only on a phone; found ' +
     cardBase.length + ' (all: ' +
     setCardRules.map(r => r.media.join(' & ') || '(top level)').join(', ') + ')');
}]);

// P297: every element the page makes keyboard-reachable must show WHERE the
// focus is. The focus ring rule lists its selectors by hand
// (`button:focus-visible, nav a:focus-visible, input:focus-visible,
// select:focus-visible`), and #cl-out is reachable with tabindex="0" - it is a
// scrollable log the operator is expected to focus and select text from. It was
// not in that list, so a keyboard user tabbing to the console saw no indication
// at all: the ring is the only feedback that says "the keyboard is here now".
//
// The assertion derives the requirement from the MARKUP rather than restating
// the selector list: any element carrying tabindex >= 0 must be matched by some
// :focus-visible (or :focus) rule. Adding another focusable element without a
// ring then fails here instead of shipping silently.
cases.push(['P297: every tabbable element has a visible focus ring', async () => {
  const markup = readFileSync(join(resolve(root), REL), 'utf8');
  const styleMatch = markup.match(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/i);
  ok(styleMatch, 'the page must carry an inline <style> block');
  const css = styleMatch[1].replace(/\/\*[\s\S]*?\*\//g, '');

  // Every focus-visible rule, flattened to its selector list.
  const focusSelectors = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = m[1].trim();
    const body = m[2];
    if (!/:focus(-visible)?\b/.test(sel)) continue;
    // Only a rule that actually draws something counts; a bare
    // `.skip-link:focus{left:0}` repositions, it does not mark focus.
    if (!/outline|box-shadow|border-color/.test(body)) continue;
    for (const one of sel.split(',')) focusSelectors.push(one.trim().replace(/\s+/g, ' '));
  }
  ok(focusSelectors.length > 0, 'the page must declare a focus ring somewhere');

  // Tabbable elements from the markup (tabindex >= 0), with their id/class so
  // the message can name the offender.
  const tabbable = [];
  for (const m of markup.matchAll(/<([a-zA-Z][\w-]*)\b([^>]*)>/g)) {
    const tag = m[1].toLowerCase();
    const attrs = m[2];
    const ti = /\btabindex\s*=\s*"(-?\d+)"/.exec(attrs);
    if (!ti || Number(ti[1]) < 0) continue;
    const id = (/\bid\s*=\s*"([^"]*)"/.exec(attrs) || [])[1] || '';
    const cls = (/\bclass\s*=\s*"([^"]*)"/.exec(attrs) || [])[1] || '';
    tabbable.push({ tag, id, cls });
  }
  ok(tabbable.length > 0, 'the page must have at least one tabindex>=0 element');

  const uncovered = tabbable.filter((el) => {
    // Match by tag, by #id, or by .class - any of them is a valid way for the
    // stylesheet to reach the element. The pseudo-class must be stripped FIRST:
    // `.cl-out:focus-visible` is a class selector whose text does not literally
    // start with the class name once the `:focus-visible` is appended.
    return !focusSelectors.some((sel) => {
      const head = sel.split(/\s+|>|\+|~/).pop();   // the styled compound
      if (!head) return false;
      const base = head.split(':')[0];              // drop :focus-visible etc.
      if (!base) return false;
      if (base.startsWith('#') && base === '#' + el.id) return true;
      if (base.startsWith('.') && el.cls.split(/\s+/).includes(base.slice(1))) return true;
      // A bare tag selector (e.g. `pre:focus-visible`) covers every such tag.
      return new RegExp('^' + base + '(?![-\\w])').test(el.tag);
    });
  });
  eq(uncovered.map((e) => e.tag + (e.id ? '#' + e.id : '')), [],
     'these tabbable elements have no focus ring rule: ' +
     JSON.stringify(uncovered) + ' (focus rules found: ' +
     JSON.stringify(focusSelectors) + ')');
}]);

// P367: the native UI clamps an uptime/lease clock to TWO hour digits (P141
// B-7: `FixedTimeText` caps hours at 99, so "8760:00:00" never widens the
// column). The Web formatter copied the HH:MM:SS shape but not the cap, so a
// one-year DHCPv6 lease rendered "8760:00:00" on the Web leases page while the
// native leases page showed "99:00:00" for the same row. Two views of one
// fact, two different strings.
//
// The lease column is the case that matters: `fmtFixedTime(r.expires_in_s)` at
// index.html:6855/6869. A device's last-seen age and the uptime row can also
// cross the boundary (an app left running for four days).
cases.push(['P367: the Web clock clamps hours at two digits like the native one', async () => {
  // Below an hour: SS? no - the shared contract is always HH:MM:SS.
  eq(sandbox.fmtFixedTime(0), '00:00:00', 'zero renders as 00:00:00');
  eq(sandbox.fmtFixedTime(65), '00:01:05', '65 s is 00:01:05');
  eq(sandbox.fmtFixedTime(3661), '01:01:01', '3661 s is 01:01:01');
  // The last value that still fits two digits.
  eq(sandbox.fmtFixedTime(99 * 3600 + 59 * 60 + 59), '99:59:59',
     '99:59:59 is the widest value the column was designed for');
  // The native rule (P141 B-7) clamps the HOUR FIELD only: minutes and seconds
  // keep counting, so 100 h reads 99:00:00, not 99:59:59.
  eq(sandbox.fmtFixedTime(100 * 3600), '99:00:00',
     'the hundredth hour must clamp to 99:00:00 (P141 B-7), got: ' +
     JSON.stringify(sandbox.fmtFixedTime(100 * 3600)));
  // A one-year DHCPv6 lease is the real-world case: the native leases page
  // shows 99:00:00 for it, so the Web page must too.
  eq(sandbox.fmtFixedTime(8760 * 3600), '99:00:00',
     'a one-year lease must not print 8760:00:00, got: ' +
     JSON.stringify(sandbox.fmtFixedTime(8760 * 3600)));
  // Minutes/seconds are NOT clamped with the hour: 100 h 30 m 15 s keeps its
  // minute/second fields, which is what FixedTimeText does.
  eq(sandbox.fmtFixedTime(100 * 3600 + 30 * 60 + 15), '99:30:15',
     'only the hour field is capped, got: ' +
     JSON.stringify(sandbox.fmtFixedTime(100 * 3600 + 30 * 60 + 15)));
}]);

// P301: a container that scrolls must be keyboard-reachable. Below 768px the
// tables get `min-width:520px` and `white-space:nowrap`, so `.tablewrap`'s
// `overflow-x:auto` really does overflow - and a keyboard-only user could not
// move that scroll position: the arrow keys act on the focused element, and
// nothing inside the wrapper is a horizontal scroller. The columns at the right
// edge (the delete / unblock buttons) were reachable only by mouse wheel.
//
// P297 asks the opposite question ("everything tabbable has a ring"); this asks
// "everything that scrolls is tabbable". Both are needed: adding tabindex here
// would have been caught by P297 only if someone remembered to add the ring too.
cases.push(['P301: every horizontally scrolling container is keyboard reachable', async () => {
  const markup = readFileSync(join(resolve(root), REL), 'utf8');
  const styleMatch = markup.match(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/i);
  ok(styleMatch, 'the page must carry an inline <style> block');
  const css = styleMatch[1].replace(/\/\*[\s\S]*?\*\//g, '');

  // Class tokens whose rule asks for horizontal scrolling.
  const hScrollClasses = new Set();
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/overflow-x\s*:\s*(auto|scroll)/.test(m[2])) continue;
    const last = m[1].trim().split(',').pop();
    const compound = last.split(/\s+|>|\+|~/).filter(Boolean).pop() || '';
    for (const c of compound.matchAll(/\.(-?[A-Za-z_][A-Za-z0-9_-]*)/g)) {
      hScrollClasses.add(c[1]);
    }
  }
  ok(hScrollClasses.size > 0,
     'the stylesheet must declare at least one overflow-x scroller - found none, ' +
     'so this gate would be vacuous');

  // Every element carrying one of those classes must be focusable: tabindex>=0,
  // or a natively focusable tag (pre with tabindex, etc.).
  const offenders = [];
  for (const m of markup.matchAll(/<([a-zA-Z][\w-]*)\b([^>]*)>/g)) {
    const tag = m[1].toLowerCase();
    const attrs = m[2];
    const cls = (/\bclass\s*=\s*"([^"]*)"/.exec(attrs) || [])[1] || '';
    const toks = cls.split(/\s+/).filter(Boolean);
    if (!toks.some((t) => hScrollClasses.has(t))) continue;
    const ti = /\btabindex\s*=\s*"(-?\d+)"/.exec(attrs);
    if (ti && Number(ti[1]) >= 0) continue;
    offenders.push('<' + tag + ' class="' + cls + '">');
  }
  eq(offenders, [],
     'these horizontal scrollers cannot be focused, so their scroll position is ' +
     'unreachable by keyboard: ' + JSON.stringify(offenders) +
     ' (scrolling classes: ' + JSON.stringify([...hScrollClasses]) + ')');
}]);

// applied-pending (P3) - the "saved to the file, apply unconfirmed" branch
// adopted the LIVE form as the clean snapshot. A draft typed while the POST was
// in flight was therefore declared clean, and the next non-forced reload
// silently overwrote it. Same rule as D6: compare against the submit-time key.
cases.push(['P147: a pending save keeps a draft typed while it was in flight', async () => {
  vm.runInContext('renderTicket.clear();', context);
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  resetSettingsForm();
  await sandbox.loadSettings(true);
  eq(sandbox.syncDirty(), false, 'a freshly loaded form is clean');

  nodeFor('#set-workers').value = '4';
  configPostReply = { ok: true, note: 'applied', apply_id: 21 };
  configPostStatus = 200;
  const realFetch = sandbox.fetch;
  let release = null;
  let posts = 0;
  sandbox.fetch = async (path, opt) => {
    const p = String(path);
    if (p === '/api/config' && opt && opt.method === 'POST') {
      posts++;
      if (posts === 1) await new Promise((res) => { release = res; });
      return jsonResponse(configPostReply);
    }
    if (p === '/api/config/apply-status') throw new Error('offline');
    return realFetch(p, opt);
  };
  clearToasts();
  const saving = sandbox.saveSettings();
  await flush();
  await flush();
  ok(release !== null, 'the save must be in flight for this case');
  nodeFor('#set-workers').value = 'typed-mid-save';
  release();
  try {
    await saving;
  } finally {
    sandbox.fetch = realFetch;
  }
  await flush();
  eq(sandbox.syncDirty(), true,
     'an unconfirmed apply must not declare the newer draft clean');
  // The next ordinary (non-forced) reload must leave the draft alone.
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  await sandbox.loadSettings();
  eq(nodeFor('#set-workers').value, 'typed-mid-save',
     'a pending save must not let the next reload overwrite the draft, got: ' +
     nodeFor('#set-workers').value);

  // The other direction: with nothing typed after submit the form must read
  // clean, or every pending save would leave a permanent "unsaved changes".
  vm.runInContext('renderTicket.clear();', context);
  configPayload = JSON.parse(JSON.stringify(SERVER_CONFIG));
  resetSettingsForm();
  await sandbox.loadSettings(true);
  nodeFor('#set-workers').value = '5';
  configPostReply = { ok: true, note: 'applied', apply_id: 22 };
  posts = 0;
  let polls = 0;
  sandbox.fetch = async (path, opt) => {
    const p = String(path);
    if (p === '/api/config' && opt && opt.method === 'POST') return jsonResponse(configPostReply);
    if (p === '/api/config/apply-status') { polls++; throw new Error('offline'); }
    return realFetch(p, opt);
  };
  try {
    await sandbox.saveSettings();
  } finally {
    sandbox.fetch = realFetch;
  }
  await flush();
  ok(polls > 0, 'the pending path must actually be exercised');
  eq(sandbox.syncDirty(), false,
     'a pending save with nothing typed in flight must leave the form clean');
  configPostReply = { ok: true };
  configPayload = null;
  vm.runInContext('renderTicket.clear();', context);
  clearToasts();
}]);

// P292: four hint lines are rebuilt and assigned on every 3 s live-page poll
// even when the text is byte-identical: #pm-status, #fw-health and #br-hint.
// Each assignment replaces the text node, which drops the operator's text
// selection and forces layout for text that did not change - the same cost
// batch153 fixed for #cl-out and P279 fixed for the About/Bridge VALUE rows.
// These are the remaining writers, and the set() helper in the very same
// function already guards with an equality test, so the omission is an
// inconsistency inside one function rather than a different policy.
//
// Asserting on __writes (not on textContent) is the point: the visible text is
// identical either way, so only the write count can tell "computed it and saw
// it was equal" apart from "destroyed the node and rebuilt it".
cases.push(['P292: an unchanged hint line is not rewritten on every poll', async () => {
  const pollTwice = async (load, node, label) => {
    await load();
    const el = nodeFor(node);
    const afterFirst = el.__writes;
    ok(afterFirst > 0, label + ': the first load must write the hint');
    await load();
    eq(el.__writes, afterFirst,
       label + ': an identical poll must not rewrite the hint (it costs the ' +
       'selection and a layout for text that did not change)');
    return el;
  };

  // #pm-status: loadPortMap reads /api/portmap, then /api/status for the health.
  statusPayload = {
    gateway: { ip: '192.168.0.1', ipv6: '' },
    stats: { rx_frames: 0, tx_frames: 0, tcp_accepted: 0 },
    bridge: {},
    portmap_health: { bind_failed: 0, accept_errors: 0, handler_errors: 0,
                      loop_errors: 0, rearm_errors: 0, escaped_handler_errors: 0,
                      relay_cap_refused: 0, rule_cap_refused: 0 },
  };
  await pollTwice(() => sandbox.loadPortMap(), '#pm-status', '#pm-status');

  // #fw-health: loadBans reads /api/bans, then /api/status.rules.
  statusPayload.rules = { persist_failures: 0, persist_blocked: false,
                          discarded: 0, recoveries: 0 };
  await pollTwice(() => sandbox.loadBans(), '#fw-health', '#fw-health');

  // #br-hint: loadBridge reads /api/status.bridge.
  statusPayload.bridge = { state: 'running', enabled: true, upstream: 'a',
                           downstream: 'b', table_size: 4096, mac_count: 3,
                           dropped_frames: 0, mac_evictions: 0,
                           neighbor_rejections: 0 };
  const brEl = await pollTwice(() => sandbox.loadBridge(), '#br-hint', '#br-hint');
  eq(brEl.textContent, sandbox.t('br.hint_restart'),
     'the healthy case is the restart hint, got: ' + brEl.textContent);

  // #le-counts and #le-hint: loadLeases reads the four lease endpoints and then
  // /api/status for the two hint lines. A healthy response keeps both stable,
  // so the second poll must not touch either node.
  statusPayload.dhcp = { leases: 1, persistence_paused: false, persist_failures: 0,
                         pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
                         parse_rejected: 0, rate_limit_resets: 0 };
  statusPayload.dhcp6 = { leases6_count: 1, bindings6_count: 1,
                          persistence_paused: false, persist_failures: 0,
                          pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
                          parse_rejected: 0, rate_limit_resets: 0,
                          rate_limited_frames: 0 };
  await pollTwice(() => sandbox.loadLeases(), '#le-counts', '#le-counts');
  await pollTwice(() => sandbox.loadLeases(), '#le-hint', '#le-hint');

  vm.runInContext('renderTicket.clear();', context);
}]);

// P305: #le-counts and #le-hint are two lines under the lease tables that are
// fed by the SAME /api/status read - but only one of them gave up its text
// when that read failed. #le-hint sits after the try/catch and is always
// written (to ""), so a dead link blanks it. #le-counts was assigned INSIDE
// `if (st)`, so a rejected /api/status left the previous poll's
// "v6 leases N / bindings N" standing, presented as current. That is exactly
// the P279 failure one function below, already fixed for #pm-status: "a dead
// network made the table say network error while the line under it still
// announced ... live". The lease page re-polls every 3 s, so the stale count
// survives for as long as the outage does.
cases.push(['P305: a failed status read clears the lease counters, not just the hint', async () => {
  // Establish a real, non-empty count line first.
  statusPayload.dhcp = { leases: 1, persistence_paused: false, persist_failures: 0,
                         pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
                         parse_rejected: 0, rate_limit_resets: 0 };
  statusPayload.dhcp6 = { leases6_count: 7, bindings6_count: 3,
                          persistence_paused: false, persist_failures: 0,
                          pool_exhausted: 0, leases_dropped: 0, leases_corrupt: false,
                          parse_rejected: 0, rate_limit_resets: 0,
                          rate_limited_frames: 0 };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
  const countsEl = nodeFor('#le-counts');
  ok(countsEl.textContent.length > 0,
     'setup: a healthy status read must paint the counters, got: ' +
     JSON.stringify(countsEl.textContent));
  const painted = countsEl.textContent;
  ok(painted.indexOf('7') >= 0 && painted.indexOf('3') >= 0,
     'setup: the counters must carry the published numbers (7 leases / 3 bindings), got: ' +
     JSON.stringify(painted));

  // Now the status read fails. The hint is written unconditionally and blanks;
  // the counters must do the same, because neither number is known any more.
  rawErrorPaths.set('/api/status', { status: 502, body: 'upstream down' });
  try {
    vm.runInContext('renderTicket.clear();', context);
    await sandbox.loadLeases();
  } finally {
    rawErrorPaths.delete('/api/status');
  }
  eq(nodeFor('#le-counts').textContent, '',
     'a failed status read must not leave the previous poll\'s v6 lease/binding ' +
     'counts on screen: they are not known any more, and this page re-polls every ' +
     '3 s, so the stale numbers outlive the outage. Got: ' +
     JSON.stringify(nodeFor('#le-counts').textContent) +
     ' (a healthy poll had painted ' + JSON.stringify(painted) + ')');
  eq(nodeFor('#le-hint').textContent, '',
     'the sibling hint line already blanks on the same failure - the two must agree');

  // A recovered read must paint them again (the clear must not be permanent).
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadLeases();
  ok(nodeFor('#le-counts').textContent.indexOf('7') >= 0,
     'a recovered status read must repaint the counters, got: ' +
     JSON.stringify(nodeFor('#le-counts').textContent));

  vm.runInContext('renderTicket.clear();', context);
}]);

// P306: the console page is the one loader with NO try/catch of its own. When
// /api/console rejects, loadConsole aborts at the `await` and both nodes it owns
// keep the previous poll's contents: the log body still shows lines the reader
// believes are live, and #cl-dropped still shows the last eviction count. The
// rest of this file already establishes the rule - loadPortMap and loadBans both
// blank their health line in `catch` ("P279: same rule as pm-status", "A failed
// list read leaves the health line undescribed, so it must clear"). loadLeases
// blanks both of its lines (P305). This page re-polls every 3 s, so the stale
// contents outlive the outage.
//
// The log body cannot just be blanked the way a health line can - it is the
// page's whole payload, and clearing it would be a worse lie than keeping it.
// What must not survive is the CLAIM that it is current. So: the eviction
// counter (a live number, unknown after a failure) clears, and the body is
// marked off with the same "network error" text the neighbouring pages use for
// their failed lists - that is what the operator needs to know before trusting
// a line they are about to read.
cases.push(['P306: a failed console read must not leave the log claiming to be current', async () => {
  // payloadFor('/api/console') answers {text} with no `dropped`, so restub this
  // one path to carry both fields the real endpoint publishes.
  let dropped = 5;
  const baseFetch = sandbox.fetch;
  sandbox.fetch = async (p, o) => {
    if (String(p) === '/api/console') {
      requests.push({ path: String(p), method: (o && o.method) || 'GET', body: '' });
      if (rawErrorPaths.has('/api/console')) {
        const e = rawErrorPaths.get('/api/console');
        return rawTextResponse(e.body, e.status);
      }
      return jsonResponse({ text: consoleText, count: 1, available: true, dropped });
    }
    return baseFetch(p, o);
  };
  try {
  // Establish real contents first.
  consoleText = 'line one\nline two';
  dropped = 5;
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadConsole();
  const fmt = (n) => String(vm.runInContext('fmt(' + n + ')', context));
  ok(nodeFor('#cl-out').textContent.indexOf('line two') >= 0,
     'setup: a healthy read must paint the log body, got: ' +
     JSON.stringify(nodeFor('#cl-out').textContent));
  ok(nodeFor('#cl-dropped').textContent.indexOf(fmt(5)) >= 0,
     'setup: a healthy read must paint the eviction count, got: ' +
     JSON.stringify(nodeFor('#cl-dropped').textContent));

  // Now the read fails.
  rawErrorPaths.set('/api/console', { status: 502, body: 'upstream down' });
  try {
    vm.runInContext('renderTicket.clear();', context);
    await sandbox.loadConsole();
  } finally {
    rawErrorPaths.delete('/api/console');
  }
  eq(nodeFor('#cl-dropped').textContent, '',
     'a failed console read must clear the eviction counter: it is a live number ' +
     'and is not known any more. Got: ' +
     JSON.stringify(nodeFor('#cl-dropped').textContent));
  ok(nodeFor('#cl-out').textContent !== 'line one\nline two',
     'a failed console read must not leave the previous log body standing as if ' +
     'it were the current tail - the page re-polls every 3 s, so nothing else ' +
     'will correct it until the endpoint recovers. Got: ' +
     JSON.stringify(nodeFor('#cl-out').textContent));

  // A recovered read must paint real contents again (the failure state must not
  // be sticky).
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadConsole();
  ok(nodeFor('#cl-out').textContent.indexOf('line two') >= 0,
     'a recovered console read must repaint the log body, got: ' +
     JSON.stringify(nodeFor('#cl-out').textContent));

  vm.runInContext('renderTicket.clear();', context);
  } finally {
    sandbox.fetch = baseFetch;
  }
}]);

// P315: the native console page distinguishes "nothing logged yet" from "the
// capture pipe was never installed" (console.cpp:938-940 picks
// ConsoleEmptyHintNoCapture over ConsoleEmptyHint when console_log::installed()
// is false), and /api/console already publishes that fact as
// {"available": false}. The Web console read neither: it rendered "no output
// yet" for both, so an operator whose process never captured anything was sent
// hunting for a logging problem in code that had no logger at all.
//
// This is the P220/P231 shape - one fact, two surfaces, only one of them states
// it - so the Web half must publish the same distinction.
cases.push(['P315: the console says "not captured", not "no output", when capture is off', async () => {
  let available = false;
  const baseFetch = sandbox.fetch;
  sandbox.fetch = async (p, o) => {
    if (String(p) === '/api/console') {
      requests.push({ path: String(p), method: (o && o.method) || 'GET', body: '' });
      if (rawErrorPaths.has('/api/console')) {
        const e = rawErrorPaths.get('/api/console');
        return rawTextResponse(e.body, e.status);
      }
      return jsonResponse({ text: consoleText, count: 0, dropped: 0,
                            available: available });
    }
    return baseFetch(p, o);
  };
  try {
    // (1) Capture is OFF. The body must NOT claim "no output yet".
    consoleText = '';
    available = false;
    vm.runInContext('renderTicket.clear();', context);
    await sandbox.loadConsole();
    const notCaptured = vm.runInContext('t("cl.nocapture")', context);
    const noOutput = vm.runInContext('t("cl.empty")', context);
    eq(nodeFor('#cl-out').textContent, notCaptured,
       'with available:false the console must say the capture is not active, not ' +
       'that there is no output yet. Got: ' +
       JSON.stringify(nodeFor('#cl-out').textContent) +
       ' (cl.empty = ' + JSON.stringify(noOutput) + ')');
    ok(notCaptured !== noOutput,
       'the two states must not share one string - a key that resolves to the same ' +
       'text cannot tell the operator which situation they are in');

    // (2) Capture is ON and the ring is empty: the ordinary "no output yet".
    available = true;
    vm.runInContext('renderTicket.clear();', context);
    await sandbox.loadConsole();
    eq(nodeFor('#cl-out').textContent, noOutput,
       'with capture active and an empty ring the ordinary hint must come back, got: ' +
       JSON.stringify(nodeFor('#cl-out').textContent));

    // (3) Capture ON with real lines must still show the lines.
    consoleText = 'line one\nline two';
    vm.runInContext('renderTicket.clear();', context);
    await sandbox.loadConsole();
    ok(nodeFor('#cl-out').textContent.indexOf('line two') >= 0,
       'a populated ring must still paint its lines, got: ' +
       JSON.stringify(nodeFor('#cl-out').textContent));

    // (4) An OLD server that does not publish `available` must not be read as
    // "capture off" - absence is not false. The ordinary hint stays.
    consoleText = '';
    const oldServerFetch = sandbox.fetch;
    sandbox.fetch = async (p, o) => {
      if (String(p) === '/api/console') {
        requests.push({ path: String(p), method: (o && o.method) || 'GET', body: '' });
        return jsonResponse({ text: consoleText, count: 0, dropped: 0 });
      }
      return oldServerFetch(p, o);
    };
    try {
      vm.runInContext('renderTicket.clear();', context);
      await sandbox.loadConsole();
    } finally {
      sandbox.fetch = oldServerFetch;
    }
    eq(nodeFor('#cl-out').textContent, noOutput,
       'a response without the `available` key means an older server, NOT "capture ' +
       'off"; the ordinary hint must stay. Got: ' +
       JSON.stringify(nodeFor('#cl-out').textContent));

    vm.runInContext('renderTicket.clear();', context);
  } finally {
    sandbox.fetch = baseFetch;
  }
}]);

// P307: loadBridge and loadAbout are the last two loaders with no catch of
// their own. Both read a single endpoint and write every cell of a whole page
// (Bridge: 10 rows + the hint; About: 5 rows), so a rejected read leaves the
// entire page stating the previous poll's values as if they were current - and
// both pages re-poll every 3 s, so nothing corrects it until the endpoint
// recovers. loadConsole (P306), loadPortMap and loadBans already clear or mark
// their cells on failure; this is the same rule applied to the remaining two.
//
// A row that only ever shows a fact has no fallback text of its own, so the
// page states the read failed once, in the row that carries the page's verdict
// (br-state / ab-version is identity and is left alone: a version string does
// not become wrong because the status read failed).
cases.push(['P307: a failed bridge or about read must not leave the page claiming to be current', async () => {
  // ---- Bridge ----
  statusPayload.bridge = { enabled: true, upstream: 'eth0', downstream: 'eth1',
                           mac_count: 3, state: 'running', dropped_frames: 0,
                           mac_evictions: 0, table_size: 4096,
                           neighbor_rejections: 0 };
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadBridge();
  eq(nodeFor('#br-state').textContent, 'running',
     'setup: a healthy read must paint the state row');

  rawErrorPaths.set('/api/status', { status: 502, body: 'upstream down' });
  try {
    vm.runInContext('renderTicket.clear();', context);
    await sandbox.loadBridge();
  } finally {
    rawErrorPaths.delete('/api/status');
  }
  eq(nodeFor('#br-state').textContent, '',
     'a failed status read must clear the bridge state row: it is not known any ' +
     'more, and this page re-polls every 3 s. Got: ' +
     JSON.stringify(nodeFor('#br-state').textContent));
  eq(nodeFor('#br-up').textContent, '',
     'the upstream row is equally unknown after a failed read, got: ' +
     JSON.stringify(nodeFor('#br-up').textContent));
  eq(nodeFor('#br-maccount').textContent, '',
     'the live MAC count is unknown after a failed read, got: ' +
     JSON.stringify(nodeFor('#br-maccount').textContent));
  eq(nodeFor('#br-hint').textContent, '',
     'the hint line is unknown after a failed read, got: ' +
     JSON.stringify(nodeFor('#br-hint').textContent));

  // A recovered read must paint real values again (the failure state must not
  // be sticky).
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadBridge();
  eq(nodeFor('#br-state').textContent, 'running',
     'a recovered read must repaint the state row');

  // ---- About ----
  systemPayload.version = '9.9.9';
  systemPayload.config_path = 'C:/x/vgww.json';
  systemPayload.uptime_s = 42;
  systemPayload.driver = 'running';
  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadAbout();
  eq(nodeFor('#ab-config').textContent, 'C:/x/vgww.json',
     'setup: a healthy read must paint the config path row');

  rawErrorPaths.set('/api/system', { status: 502, body: 'upstream down' });
  try {
    vm.runInContext('renderTicket.clear();', context);
    await sandbox.loadAbout();
  } finally {
    rawErrorPaths.delete('/api/system');
  }
  // The About page's own blank representation is the em dash U+2014 - set()
  // maps a null/"" value to it on the success path, so "unknown" must look the
  // same however it was reached (one page, one blank).
  const DASH = "\u2014";
  eq(nodeFor('#ab-config').textContent, DASH,
     'a failed system read must blank the config path row: it is not known any ' +
     'more. Got: ' + JSON.stringify(nodeFor('#ab-config').textContent));
  eq(nodeFor('#ab-uptime').textContent, DASH,
     'the uptime row is equally unknown after a failed read, got: ' +
     JSON.stringify(nodeFor('#ab-uptime').textContent));
  eq(nodeFor('#ab-driver').textContent, DASH,
     'the driver row is equally unknown after a failed read, got: ' +
     JSON.stringify(nodeFor('#ab-driver').textContent));
  // Identity is NOT cleared: the build version does not become wrong because a
  // status read failed, and blanking it would be its own lie.
  eq(nodeFor('#ab-version').textContent, '9.9.9',
     'the build version is identity, not a status reading - a failed read must ' +
     'not blank it');

  vm.runInContext('renderTicket.clear();', context);
  await sandbox.loadAbout();
  eq(nodeFor('#ab-config').textContent, 'C:/x/vgww.json',
     'a recovered read must repaint the config path row');

  vm.runInContext('renderTicket.clear();', context);
}]);

// P146 D7: the boot chain runs loadAutostart() fire-and-forget. Let its
// microtasks land, then snapshot what boot asked for - a function that exists
// but is never called at boot is exactly the defect this pins.
await flush();
await flush();
const bootRequests = requests.slice();

for (const [name, fn] of cases) {
  await run(name, fn);
}

// batch209: a test suite must not be able to shrink silently. Deleting a case
// left the gate printing OK with a smaller count - the count is reported but
// never checked, so the suite could erode one case at a time all the way to
// zero while every run stayed green. This floor makes a deletion fail loudly.
// Raise it when adding cases; the message says exactly what to do.
//
// The floor is raised whenever cases are added; removing a case without
// lowering it fails loudly.
const MIN_CASES = 195;
if (cases.length < MIN_CASES) {
  console.error(`FAIL ${NAME}: only ${cases.length} case(s) are registered, but at least ${MIN_CASES} are required.`);
  console.error('  A case was deleted (or never registered). Restore it, or - if the deletion was');
  console.error('  intentional - lower MIN_CASES in the same commit so the removal is reviewed.');
  process.exit(1);
}

if (failures.length) {
  console.error(`FAIL ${NAME}: ${failures.length} case(s) failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`OK ${NAME} (${cases.length} console flow case(s) driven through the real inline script)`);
