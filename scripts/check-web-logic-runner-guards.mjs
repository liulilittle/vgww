#!/usr/bin/env node
// Behavior guards for the P278 mutation worker and matrix. All runner slices
// are evaluated in this process; filesystem writes are confined to temp probes.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { join, resolve, sep, isAbsolute, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const repoRoot = realpathSync.native(resolve(process.argv[2] || '.'));
const runnerPath = join(repoRoot, 'scripts', 'check-web-logic.mjs');
const guardsPath = fileURLToPath(import.meta.url);
const failures = [];
const runnerSource = readFileSync(runnerPath, 'utf8');
const guardsSource = readFileSync(guardsPath, 'utf8');
const guardCommand = 'node scripts/check-web-logic-runner-guards.mjs .';

function guard(name, condition, detail = '') {
  if (condition) {
    console.log(`PASS ${name}`);
    return;
  }
  failures.push(name);
  console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`);
}

function replaceOnce(source, before, after, label) {
  const normalizeEol = (text) => text.replace(/\r\n?/g, '\n');
  const normalizedSource = normalizeEol(source);
  const normalizedBefore = normalizeEol(before);
  const normalizedAfter = normalizeEol(after);
  const first = normalizedSource.indexOf(normalizedBefore);
  if (first < 0 || normalizedSource.indexOf(normalizedBefore, first + normalizedBefore.length) >= 0) {
    throw new Error(`${label}: expected one source anchor, found ${first < 0 ? 0 : 'multiple'}`);
  }
  return normalizedSource.slice(0, first) + normalizedAfter +
    normalizedSource.slice(first + normalizedBefore.length);
}

function extractBetween(source, start, end) {
  const from = source.indexOf(start);
  if (from < 0) throw new Error(`missing source anchor: ${start}`);
  const to = source.indexOf(end, from + start.length);
  if (to < 0) throw new Error(`missing source end anchor: ${end}`);
  return source.slice(from, to);
}

function extractWorker(source = runnerSource) {
  const start = /async function runP278MutationWorker\([^)]*\)\s*\{/;
  const match = source.match(start);
  if (!match) throw new Error('missing source anchor: async function runP278MutationWorker(<args>) {');
  const end = source.indexOf('function runP278MutationMatrix(', match.index + match[0].length);
  if (end < 0) throw new Error('missing source end anchor: function runP278MutationMatrix(');
  return source.slice(match.index, end);
}

function extractMatrix(source = runnerSource) {
  return extractBetween(
    source,
    'function runP278MutationMatrix(repoRoot) {',
    "if (process.argv.includes('--p278-mutations')) {",
  );
}

const workerSource = extractWorker();
const matrixSource = extractMatrix();

function fakeMutation(expectedFailures = ['fixture target case'], id = 'guard-fixture') {
  return [{
    id,
    expectedFailures,
    mutate(source) { return source.replace('KNOWN_BASELINE', 'KNOWN_MUTANT'); },
  }];
}

function runnerUrlSource(source, tempRunnerPath) {
  return source.replaceAll(
    'new URL(import.meta.url)',
    `new URL(${JSON.stringify(pathToFileURL(tempRunnerPath).href)})`,
  );
}

function capturedConsole(logs) {
  return {
    log(...parts) { logs.push(parts.join(' ')); },
    error(...parts) { logs.push(parts.join(' ')); },
  };
}

function makeWorkerContext({
  root,
  repositoryRoot = repoRoot,
  tempRunnerPath,
  runOnce,
  logs,
  mutations = fakeMutation(),
  fsApi = { readFileSync, writeFileSync, realpathSync },
  processObject = { exitCode: 0, argv: [process.execPath, runnerPath] },
  pathApi = { resolve, join, relative, isAbsolute, sep },
}) {
  return {
    REL: 'www/index.html',
    URL,
    fileURLToPath,
    join: pathApi.join,
    pathToFileURL,
    p278Mutations: () => mutations,
    process: processObject,
    readFileSync: fsApi.readFileSync,
    realpathSync: fsApi.realpathSync,
    relative: pathApi.relative,
    isAbsolute: pathApi.isAbsolute,
    sep: pathApi.sep,
    tmpdir,
    resolve: pathApi.resolve,
    runWebLogicOnceInWorker: runOnce,
    writeFileSync: fsApi.writeFileSync,
    console: capturedConsole(logs),
    repositoryRoot,
    runnerFile: tempRunnerPath,
    tempRoot: root,
  };
}

function loadWorker(source, tempRunnerPath, context) {
  const prepared = runnerUrlSource(source, tempRunnerPath);
  return vm.runInNewContext(
    `(function () { ${prepared}; return runP278MutationWorker; })()`,
    context,
    { filename: tempRunnerPath },
  );
}

function createTempFixture() {
  const root = mkdtempSync(join(tmpdir(), 'vgww-p278-guards-'));
  const scripts = join(root, 'scripts');
  const www = join(root, 'www');
  mkdirSync(scripts, { recursive: true });
  mkdirSync(www, { recursive: true });
  const tempRunnerPath = join(scripts, 'check-web-logic.mjs');
  const productPath = join(www, 'index.html');
  const baseline = 'KNOWN_BASELINE fixture bytes\n';
  writeFileSync(tempRunnerPath, runnerSource, 'utf8');
  writeFileSync(productPath, baseline, 'utf8');
  return { root, tempRunnerPath, productPath, baseline };
}

function runWorkerCase({
  source = workerSource,
  output = '  - fixture target case: expected failure',
  code = 1,
  expectedFailures = ['fixture target case'],
  root,
  tempRunnerPath,
  mutations = fakeMutation(expectedFailures),
  runOnce = async () => ({ code, output }),
}) {
  const logs = [];
  writeFileSync(join(path.dirname(tempRunnerPath), 'worker-slice-under-test.mjs'), source, 'utf8');
  const worker = loadWorker(source, tempRunnerPath, makeWorkerContext({
    root,
    tempRunnerPath,
    runOnce,
    logs,
    mutations,
  }));
  return worker(root, repoRoot).then((result) => ({ result, logs }));
}

function weakenedWorker(source) {
  const weakenedJudge = /const killed = result\.code === 1 && expectedIsValid &&[\s\S]*?actualSorted\.every\(\(name, index\) => name === expectedSorted\[index\]\);/;
  if (!weakenedJudge.test(source)) throw new Error('could not locate precise expectedFailures judge to weaken');
  return source.replace(weakenedJudge,
    "const killed = result.code === 1 && failureLines.some((line) => line.startsWith(`  - ${expectedFailures[0]}:`));");
}

function isContained(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function matrixFixtureContext(state, matrixSlice) {
  const events = { mkdtemp: [], mkdir: [], write: [], remove: [], attempts: [], run: [], worker: [] };
  const root = mkdtempSync(join(tmpdir(), 'vgww-p278-matrix-probe-'));
  writeFileSync(join(root, 'matrix-slice-under-test.mjs'), matrixSlice, 'utf8');
  const expectedRoot = resolve(repoRoot);
  const map = new Map();
  const logs = [];
  const results = state.baselineResults.slice();
  const tempRunnerPath = join(root, 'scripts', 'check-web-logic.mjs');
  const fsApi = {
    mkdtempSync(prefix) {
      events.mkdtemp.push(prefix);
      if (resolve(prefix).toLowerCase().includes(expectedRoot.toLowerCase())) throw new Error('matrix temp prefix entered repository');
      return root;
    },
    mkdirSync(target, options) {
      events.mkdir.push([target, options]);
      if (isContained(expectedRoot, resolve(target))) throw new Error(`repository mkdir blocked: ${target}`);
    },
    readFileSync(target, encoding) {
      if (target instanceof URL) return Buffer.from(runnerSource);
      const resolved = resolve(target);
      if (resolved === join(expectedRoot, 'www', 'index.html')) return 'PRISTINE_REPOSITORY_PRODUCT\n';
      if (resolved === join(expectedRoot, 'scripts', 'check-web-logic.mjs')) return runnerSource;
      if (map.has(resolved)) return map.get(resolved);
      throw new Error(`matrix read not stubbed: ${target}`);
    },
    writeFileSync(target, bytes, encoding) {
      const resolved = resolve(target);
      events.attempts.push(resolved);
      if (isContained(expectedRoot, resolved)) throw new Error(`repository write blocked: ${target}`);
      events.write.push(resolved);
      map.set(resolved, bytes);
    },
    rmSync(target, options) {
      events.remove.push([target, options]);
      if (resolve(target) !== resolve(root)) throw new Error(`unexpected cleanup path: ${target}`);
      rmSync(target, options);
    },
  };
  const processObject = { exitCode: 0, argv: [process.execPath, runnerPath] };
  const workerStub = async () => {
    if (state.throwFromWorker) throw new Error('INJECTED_MATRIX_EXCEPTION');
    return state.matrixResult || { failures: [], total: 1 };
  };
  const matrixProgram = `${runnerUrlSource(matrixSlice, tempRunnerPath)}; return runP278MutationMatrix;`;
  const runMatrix = vm.runInNewContext(`(function () { ${matrixProgram} })()`, {
    REL: 'www/index.html',
    NAME: 'web_logic',
    URL,
    join,
    resolve,
    tmpdir,
    mkdtempSync: fsApi.mkdtempSync,
    mkdirSync: fsApi.mkdirSync,
    readFileSync: fsApi.readFileSync,
    writeFileSync: fsApi.writeFileSync,
    rmSync: fsApi.rmSync,
    pathToFileURL,
    importMetaUrl: pathToFileURL(tempRunnerPath).href,
    p278Mutations: () => fakeMutation(),
    process: processObject,
    console: capturedConsole(logs),
    async runWebLogicOnceInWorker(rootArg, runnerArg) {
      events.run.push([rootArg, runnerArg]);
      if (!results.length) throw new Error('matrix fixture has no scripted baseline result');
      return results.shift();
    },
    runP278MutationWorker(...args) {
      events.worker.push(args);
      return workerStub();
    },
  });
  return {
    root,
    tempRunnerPath,
    events,
    logs,
    processObject,
    runMatrix,
    async execute() {
      try {
        await runMatrix(repoRoot);
      } catch (error) {
        logs.push(`THREW ${error?.message || error}`);
        processObject.exitCode = 91;
      }
      try { rmSync(root, { recursive: true, force: true }); } catch {}
      return { exitCode: processObject.exitCode, logs, events };
    },
  };
}

const green = { code: 0, output: 'OK web_logic (200 console flow case(s)' };
const red = { code: 1, output: 'FAIL web_logic: baseline fixture failure' };

async function main() {
  const executableRunnerSlices = `${workerSource}\n${matrixSource}`;
  const spawnCalls = executableRunnerSlices.match(/\b(?:spawnSync|spawn|execSync|execFileSync|execFile|exec)\s*\(/g) || [];
  const guardImportLines = guardsSource.split(/\r?\n/).filter((line) => /^\s*import\b/.test(line));
  const processImports = guardImportLines.some((line) => /\bfrom\s*['"]node:/.test(line) &&
    line.includes('child') && line.includes('process'));
  guard('a: single-process runner call graph', spawnCalls.length === 0 && !processImports,
    `runner call count=${spawnCalls.length}, guards child-process import=${processImports}`);
  guard('worker extraction: current two-root signature and contract',
    /async function runP278MutationWorker\(repoRoot, repositoryRoot\)/.test(workerSource) &&
      workerSource.includes('expectedFailures') && workerSource.includes('finally'),
    'extracted worker lacks the current repositoryRoot / expectedFailures / finally contract');
  guard('matrix extraction: async IIFE implementation',
    /return\s*\(async\s*\(\)\s*=>\s*\{/.test(matrixSource) && matrixSource.includes('runP278MutationWorker(tempRoot, repoRoot)'),
    'matrix slice no longer contains the current async invocation with explicit repositoryRoot');

  // b2/b3: same fixture must reject extra/duplicate failures in the real
  // worker and be falsely accepted by a deliberately weakened VM-only copy.
  const fixture = createTempFixture();
  try {
    const cases = [
      ['b2', '  - fixture target case: expected failure\n  - unrelated fixture case: failed'],
      ['b3', '  - fixture target case: first failure\n  - fixture target case: duplicate failure'],
    ];
    for (const [name, output] of cases) {
      const strict = await runWorkerCase({ ...fixture, output });
      const weak = await runWorkerCase({ ...fixture, source: weakenedWorker(workerSource), output });
      const strictRejected = strict.result.failures.includes('guard-fixture') &&
        !strict.logs.some((line) => line.startsWith('OK MUTATION guard-fixture'));
      const weakFalseKill = weak.result.failures.length === 0 &&
        weak.logs.some((line) => line.startsWith('OK MUTATION guard-fixture EXIT=1'));
      guard(`${name}: real exact multiset rejects fixture`, strictRejected,
        `worker result=${JSON.stringify(strict.result)}; logs=${strict.logs.join(' | ')}`);
      guard(`${name}: weakened judge is caught by fixture`, weakFalseKill,
        `weak result=${JSON.stringify(weak.result)}; logs=${weak.logs.join(' | ')}`);
      console.log(`MUTATION COMMAND ${name}: ${guardCommand}; weakened judge result exit=${weak.result.failures.length ? 1 : 0}; ${weak.logs.find((line) => line.startsWith('OK MUTATION')) || weak.logs.join(' | ')}`);
      console.log(`RECOVERY COMMAND ${name}: ${guardCommand}; strict judge result exit=${strict.result.failures.length ? 1 : 0}; ${strict.logs.find((line) => line.startsWith('FAIL MUTATION')) || strict.logs.join(' | ')}`);
    }

    // b4: positive, code/output negatives, unordered multiset, and invalid lists.
    const positive = await runWorkerCase({ ...fixture, output: '  - fixture target case: expected' });
    guard('b4: single expected failure is KILLED', positive.result.failures.length === 0 &&
      positive.logs.some((line) => line.startsWith('OK MUTATION guard-fixture EXIT=1')),
    `result=${JSON.stringify(positive.result)}; logs=${positive.logs.join(' | ')}`);
    const wrongCode = await runWorkerCase({ ...fixture, code: 0, output: '  - fixture target case: x' });
    guard('b4: code 0 with target failure is not KILLED', wrongCode.result.failures.includes('guard-fixture') &&
      !wrongCode.logs.some((line) => line.startsWith('OK MUTATION guard-fixture')));
    const noFailureLine = await runWorkerCase({ ...fixture, code: 1, output: 'OK web_logic (200 console flow case(s)' });
    guard('b4: code 1 without failure line is not KILLED', noFailureLine.result.failures.includes('guard-fixture') &&
      !noFailureLine.logs.some((line) => line.startsWith('OK MUTATION guard-fixture')));
    const unordered = await runWorkerCase({
      ...fixture,
      expectedFailures: ['fixture a', 'fixture b'],
      mutations: fakeMutation(['fixture a', 'fixture b']),
      output: '  - fixture b: second\n  - fixture a: first',
    });
    guard('b4: exact multiset comparison is order-independent', unordered.result.failures.length === 0 &&
      unordered.logs.some((line) => line.startsWith('OK MUTATION guard-fixture EXIT=1')));
    for (const [label, invalid] of [['duplicate', ['fixture target case', 'fixture target case']], ['empty', ['']]]) {
      const invalidList = await runWorkerCase({
        ...fixture,
        expectedFailures: invalid,
        mutations: fakeMutation(invalid),
        output: invalid.map((name) => `  - ${name}: expected`).join('\n'),
      });
      guard(`b4: ${label} expectedFailures list is rejected`, invalidList.result.failures.includes('guard-fixture') &&
        !invalidList.logs.some((line) => line.startsWith('OK MUTATION guard-fixture')),
      `result=${JSON.stringify(invalidList.result)}; logs=${invalidList.logs.join(' | ')}`);
    }

    // c2 and the synthetic contract execute the exact extracted worker slice.
    const interruptedLogs = [];
    const interruptedWorker = loadWorker(workerSource, fixture.tempRunnerPath, makeWorkerContext({
      root: fixture.root,
      tempRunnerPath: fixture.tempRunnerPath,
      runOnce: async () => { throw new Error('INJECTED_AFTER_WORKER_WRITE'); },
      logs: interruptedLogs,
    }));
    let interruptedMessage = '';
    try { await interruptedWorker(fixture.root, repoRoot); } catch (error) { interruptedMessage = error.message; }
    guard('c2: worker restores temp bytes after injected exception',
      interruptedMessage === 'INJECTED_AFTER_WORKER_WRITE' && readFileSync(fixture.productPath, 'utf8') === fixture.baseline,
      `message=${JSON.stringify(interruptedMessage)}; fixture=${JSON.stringify(readFileSync(fixture.productPath, 'utf8'))}`);
    const synthetic = await runWorkerCase({ ...fixture, output: '  - fixture target case: expected' });
    guard('synthetic: exact extracted worker is green in same-process VM',
      extractWorker(runnerSource).replace(/\r\n/g, '\n') === workerSource.replace(/\r\n/g, '\n') &&
      synthetic.result.failures.length === 0 && synthetic.logs.some((line) => line.startsWith('OK MUTATION guard-fixture EXIT=1')),
      `result=${JSON.stringify(synthetic.result)}; logs=${synthetic.logs.join(' | ')}`);
    guard('synthetic: no child-process import or invocation',
      !processImports && spawnCalls.length === 0,
      'runner worker/matrix or guards imports/invokes a child-process API');
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }

  // c1: true worker slice with a real repositoryRoot and a sentinel filesystem.
  const repoCanonical = realpathSync.native(repoRoot);
  const osTempCanonical = realpathSync.native(tmpdir());
  if (isContained(osTempCanonical, repoCanonical)) {
    throw new Error('temp contains repository, cannot safely prove c1');
  }
  const legalRoot = join(realpathSync.native(tmpdir()), 'vgww-legal-root');
  const legalProduct = join(legalRoot, 'www', 'index.html');
  const c1Sentinel = (workerSlice, candidate) => {
    const baseline = 'KNOWN_BASELINE c1 fixture bytes\n';
    const writes = [];
    const reads = [];
    const log = [];
    let product = baseline;
    const canonical = (value) => {
      const resolved = resolve(value);
      if (resolved.toLowerCase() === repoRoot.toLowerCase()) return repoCanonical;
      if (resolved.toLowerCase() === tmpdir().toLowerCase()) return osTempCanonical;
      if (resolved.toLowerCase() === legalRoot.toLowerCase()) return legalRoot;
      if (resolved.toLowerCase().startsWith(`${repoRoot}${sep}`.toLowerCase())) return resolved;
      if (resolved.toLowerCase().startsWith(`${tmpdir()}${sep}`.toLowerCase())) return resolved;
      throw new Error(`sentinel cannot canonicalize ${resolved}`);
    };
    const realpathStub = (value) => canonical(value);
    realpathStub.native = realpathStub;
    const fsApi = {
      realpathSync: realpathStub,
      readFileSync(target) {
        const resolved = resolve(target);
        reads.push(resolved);
        if (resolved.toLowerCase() === legalProduct.toLowerCase()) return product;
        if (isContained(repoCanonical, resolved)) return 'PRISTINE_REPOSITORY_SENTINEL\n';
        throw new Error(`sentinel read blocked/unmapped: ${resolved}`);
      },
      writeFileSync(target, contents) {
        const resolved = resolve(target);
        writes.push(resolved);
        if (isContained(repoCanonical, resolved)) throw new Error(`SENTINEL_REPOSITORY_WRITE:${resolved}`);
        if (resolved.toLowerCase() !== legalProduct.toLowerCase()) throw new Error(`SENTINEL_UNEXPECTED_WRITE:${resolved}`);
        product = contents;
      },
    };
    const logs = [];
    const evidenceRoot = mkdtempSync(join(tmpdir(), 'vgww-p278-c1-probe-'));
    const tempRunnerPath = join(evidenceRoot, 'check-web-logic.mjs');
    writeFileSync(tempRunnerPath, workerSlice, 'utf8');
    const worker = loadWorker(workerSlice, tempRunnerPath, makeWorkerContext({
      root: candidate,
      repositoryRoot: repoRoot,
      tempRunnerPath,
      runOnce: async () => ({ code: 1, output: '  - fixture target case: expected' }),
      logs,
      fsApi,
    }));
    return worker(candidate, repoRoot).then((result) => ({ result, logs, writes, reads, product, baseline }))
      .catch((error) => ({ error: String(error?.message || error), logs, writes, reads, product, baseline }))
      .finally(() => rmSync(evidenceRoot, { recursive: true, force: true }));
  };

  for (const [label, candidate] of [['repository root', repoRoot], ['repository descendant', join(repoRoot, 'temp', 'probe')]]) {
    const outcome = await c1Sentinel(workerSource, candidate);
    const expectedMessage = `worker: refusing repository root ${label === 'repository root' ? repoCanonical : resolve(candidate)}`;
    guard(`c1: ${label} rejected with exact message and zero writes`,
      outcome.error === expectedMessage && outcome.writes.length === 0,
      `error=${JSON.stringify(outcome.error)} expected=${JSON.stringify(expectedMessage)} writes=${JSON.stringify(outcome.writes)}`);
  }
  const legal = await c1Sentinel(workerSource, legalRoot);
  guard('c1: legal non-temp-named OS temp root accepted and restored',
    !legal.error && legal.result.failures.length === 0 && legal.product === legal.baseline &&
      legal.writes.length === 2 && legal.writes.every((target) => target.toLowerCase() === legalProduct.toLowerCase()) &&
      legal.logs.some((line) => line.startsWith('OK MUTATION guard-fixture EXIT=1')),
    `error=${JSON.stringify(legal.error)} result=${JSON.stringify(legal.result)} writes=${JSON.stringify(legal.writes)} restored=${legal.product === legal.baseline}`);

  const noRootGuard = workerSource.replace(
    /  function assertTempRoot\(candidate, repository\) \{[\s\S]*?\r?\n  \}\r?\n  const root = assertTempRoot/,
    '  function assertTempRoot(candidate, repository) { return resolve(candidate); }\n  const root = assertTempRoot',
  );
  guard('c1 mutation setup: root guard removal changed worker slice', noRootGuard !== workerSource);
  for (const [label, candidate] of [['repository root', repoRoot], ['repository descendant', join(repoRoot, 'temp', 'probe')]]) {
    const outcome = await c1Sentinel(noRootGuard, candidate);
    const wronglyPassed = outcome.error === `worker: refusing repository root ${label === 'repository root' ? repoCanonical : resolve(candidate)}` && outcome.writes.length === 0;
    guard(`c1 mutation RED: removed root guard detected for ${label}`,
      !wronglyPassed && (outcome.writes.length > 0 || outcome.error?.startsWith('SENTINEL_REPOSITORY_WRITE:')),
      `error=${JSON.stringify(outcome.error)} attemptedWrites=${JSON.stringify(outcome.writes)}`);
    console.log(`MUTATION COMMAND c1 ${label}: ${guardCommand}; removed root guard result exit=${outcome.error ? 1 : 0}; error=${outcome.error || '<none>'}; writes=${outcome.writes.length}`);
  }

  // b1: execute the actual asynchronous matrix source against scripted fs and
  // gate results, including each baseline gate's failed=true mutation.
  const stateFor = (baselineResults, matrixResult) => ({ baselineResults, matrixResult });
  const s2GuardAccepts = (result) => result.exitCode !== 0 && result.events.worker.length === 0 &&
    !result.logs.some((line) => line.includes('BASELINE restored'));
  const s3GuardAccepts = (result) => result.exitCode !== 0 &&
    result.logs.some((line) => line.includes('BASELINE restored FAIL'));
  const matrixRuns = [
    ['S1 pristine green', stateFor([green, green], { failures: [], total: 1 }), 0, true, true],
    ['S2 baseline-before red', stateFor([red], { failures: [], total: 1 }), 1, false, false],
    ['S3 baseline-after red', stateFor([green, red], { failures: [], total: 1 }), 1, true, false],
    ['S4 worker failures', stateFor([green, green], { failures: ['fixture'], total: 1 }), 1, true, true],
    ['S4b worker total mismatch', stateFor([green, green], { failures: [], total: 2 }), 1, true, true],
    ['S5 matrix exception', stateFor([green, green], null), 1, true, false],
  ];
  for (const [name, state, expectedExit, expectPristine, expectRestored] of matrixRuns) {
    if (name === 'S5 matrix exception') state.throwFromWorker = true;
    const probe = matrixFixtureContext(state, matrixSource);
    const result = await probe.execute();
    const expectedRemove = result.events.mkdtemp.length === 1 && result.events.mkdir.length === 2 &&
      result.events.write.length === 2 && result.events.remove.length === 1 &&
      result.events.remove[0][1]?.recursive === true && result.events.remove[0][1]?.force === true;
    const pristineSeen = result.logs.some((line) => line.includes('BASELINE pristine 200/200 GREEN'));
    const restoredSeen = result.logs.some((line) => line.includes('BASELINE restored 200/200 GREEN'));
    const restoredFailSeen = result.logs.some((line) => line.includes('BASELINE restored FAIL'));
    guard(`b1: matrix ${name} state`, result.exitCode === expectedExit &&
      pristineSeen === expectPristine && restoredSeen === expectRestored &&
      (name !== 'S3 baseline-after red' || restoredFailSeen) &&
      (name !== 'S2 baseline-before red' || result.events.worker.length === 0) &&
      (name !== 'S1 pristine green' || (result.events.worker.length === 1 &&
        resolve(result.events.worker[0][0]) === resolve(result.events.remove[0][0]) &&
        resolve(result.events.worker[0][1]) === resolve(repoRoot))),
    `exit=${result.exitCode}, logs=${result.logs.join(' | ')}, workerCalls=${result.events.worker.length}`);
    guard(`d: ${name} outer finally cleanup once`, expectedRemove,
      `remove=${JSON.stringify(result.events.remove)}`);
    guard(`b1: ${name} filesystem never writes repository`,
      result.events.attempts.every((target) => !isContained(resolve(repoRoot), target)),
      `attempts=${JSON.stringify(result.events.attempts)}`);
  }

  // eol: anchor replacement must tolerate a CI checkout whose newlines are
  // CRLF while keeping missing/duplicate anchors rejected.
  const attemptReplace = (source, before, after, label) => {
    try { return { value: replaceOnce(source, before, after, label) }; }
    catch (error) { return { error: error?.message || String(error) }; }
  };
  const crlfMatrix = matrixSource.replace(/\r\n?/g, '\n').replace(/\n/g, '\r\n');
  const eolBefore = '      console.error(baselineBefore.output.trim());\n      failed = true;';
  const eolBeforeAfter = '      console.error(baselineBefore.output.trim());';
  const eolAfter = '        console.error(baselineAfter.output.trim());\n        failed = true;';
  const eolAfterAfter = '        console.error(baselineAfter.output.trim());';
  const lfBefore = attemptReplace(matrixSource, eolBefore, eolBeforeAfter, 'eol-before');
  guard('eol: LF matrix baseline-before anchor is replaced once',
    typeof lfBefore.value === 'string' && !lfBefore.value.includes(eolBefore),
    `error=${lfBefore.error || '<none>'}`);
  const crlfBefore = attemptReplace(crlfMatrix, eolBefore, eolBeforeAfter, 'eol-before');
  const crlfAfter = attemptReplace(crlfMatrix, eolAfter, eolAfterAfter, 'eol-after');
  guard('eol: CRLF matrix baseline-before anchor is replaced once',
    typeof crlfBefore.value === 'string' && !crlfBefore.value.includes(eolBefore) &&
      crlfBefore.value.includes(eolBeforeAfter),
    `error=${crlfBefore.error || '<none>'}`);
  guard('eol: CRLF matrix baseline-after anchor is replaced once',
    typeof crlfAfter.value === 'string' && !crlfAfter.value.includes(eolAfter) &&
      crlfAfter.value.includes(eolAfterAfter),
    `error=${crlfAfter.error || '<none>'}`);
  const crlfMissing = attemptReplace(crlfMatrix,
    '      console.error(baselineBefore.output.trim());\n      failed = false;', 'x', 'eol-missing');
  guard('eol: missing anchor still rejected as found 0',
    crlfMissing.error === 'eol-missing: expected one source anchor, found 0',
    `error=${crlfMissing.error || '<none>'}`);
  const crlfDuplicate = attemptReplace(
    `${crlfMatrix}\r\n${eolBefore.replace(/\n/g, '\r\n')}`, eolBefore, 'x', 'eol-duplicate');
  guard('eol: duplicate anchor still rejected as multiple',
    crlfDuplicate.error === 'eol-duplicate: expected one source anchor, found multiple',
    `error=${crlfDuplicate.error || '<none>'}`);
  if (typeof crlfBefore.value === 'string') {
    const crlfMutatedProbe = matrixFixtureContext(stateFor([red, green], { failures: [], total: 1 }), crlfBefore.value);
    const crlfMutated = await crlfMutatedProbe.execute();
    guard('eol: CRLF-sourced before mutation keeps S2 RED semantics',
      crlfMutated.exitCode === 0 && !s2GuardAccepts(crlfMutated),
      `mutated exit=${crlfMutated.exitCode}; logs=${crlfMutated.logs.join(' | ')}`);
  } else {
    guard('eol: CRLF-sourced before mutation keeps S2 RED semantics', false,
      'CRLF anchor replacement unavailable');
  }

  const beforeMutation = replaceOnce(matrixSource,
    '      console.error(baselineBefore.output.trim());\n      failed = true;',
    '      console.error(baselineBefore.output.trim());', 'baseline-before failed=true');
  const beforeProbe = matrixFixtureContext(stateFor([red, green], { failures: [], total: 1 }), beforeMutation);
  const beforeMutated = await beforeProbe.execute();
  const beforeRestoredProbe = matrixFixtureContext(stateFor([red, green], { failures: [], total: 1 }), matrixSource);
  const beforeRestored = await beforeRestoredProbe.execute();
  guard('b1 mutation RED: deleting baseline-before failed=true makes S2 green',
    beforeMutated.exitCode === 0 && !s2GuardAccepts(beforeMutated) && s2GuardAccepts(beforeRestored),
    `mutated exit=${beforeMutated.exitCode}; restored exit=${beforeRestored.exitCode}; mutated logs=${beforeMutated.logs.join(' | ')}`);
  console.log(`MUTATION COMMAND b1 baseline-before: ${guardCommand}; test-verdict=${s2GuardAccepts(beforeMutated) ? 'GREEN (unexpected)' : 'RED (expected)'}; matrix-exit=${beforeMutated.exitCode}; ${beforeMutated.logs.join(' | ')}`);
  console.log(`RECOVERY COMMAND b1 baseline-before: ${guardCommand}; guard-verdict=${s2GuardAccepts(beforeRestored) ? 'GREEN' : 'RED'}; matrix-exit=${beforeRestored.exitCode}; ${beforeRestored.logs.join(' | ')}`);

  const afterMutation = replaceOnce(matrixSource,
    '        console.error(baselineAfter.output.trim());\n        failed = true;',
    '        console.error(baselineAfter.output.trim());', 'baseline-after failed=true');
  const afterProbe = matrixFixtureContext(stateFor([green, red], { failures: [], total: 1 }), afterMutation);
  const afterMutated = await afterProbe.execute();
  const afterRestoredProbe = matrixFixtureContext(stateFor([green, red], { failures: [], total: 1 }), matrixSource);
  const afterRestored = await afterRestoredProbe.execute();
  guard('b1 mutation RED: deleting baseline-after failed=true makes S3 green',
    afterMutated.exitCode === 0 && !s3GuardAccepts(afterMutated) && s3GuardAccepts(afterRestored),
    `mutated exit=${afterMutated.exitCode}; restored exit=${afterRestored.exitCode}; mutated logs=${afterMutated.logs.join(' | ')}`);
  console.log(`MUTATION COMMAND b1 baseline-after: ${guardCommand}; test-verdict=${s3GuardAccepts(afterMutated) ? 'GREEN (unexpected)' : 'RED (expected)'}; matrix-exit=${afterMutated.exitCode}; ${afterMutated.logs.join(' | ')}`);
  console.log(`RECOVERY COMMAND b1 baseline-after: ${guardCommand}; guard-verdict=${s3GuardAccepts(afterRestored) ? 'GREEN' : 'RED'}; matrix-exit=${afterRestored.exitCode}; ${afterRestored.logs.join(' | ')}`);

  const expectedCases = [
    ['tip_empty', 3], ['neighbor_wrong_path', 6], ['source_slots_swapped', 2],
    ['total_constant', 8], ['numeric_string_concatenation', 10], ['unsafe_parse_rounding', 3],
    ['malformed_counter_stale', 1], ['http_error_stale', 1], ['refresh_stale_cards', 3],
  ];
  const mutationBlock = extractBetween(runnerSource, 'function p278Mutations() {', '\nasync function runWebLogicOnceInWorker');
  const frozenIds = [...mutationBlock.matchAll(/id: '([^']+)'/g)].map((match) => match[1]);
  const frozenBlocks = [...mutationBlock.matchAll(/expectedFailures: \[([\s\S]*?)\n\s*\]/g)];
  const frozenCounts = frozenBlocks.map((match) => [...match[1].matchAll(/^\s*'[^']*',?\s*$/gm)].length);
  const actualFreeze = expectedCases.every(([id], index) => frozenIds[index] === id) &&
    expectedCases.every(([, count], index) => frozenCounts[index] === count);
  guard('freeze: 9 mutation ids and expectedFailures counts preserved', actualFreeze,
    `ids=${JSON.stringify(frozenIds)} counts=${JSON.stringify(frozenCounts)}`);
  const casesPushCount = (runnerSource.match(/cases\.push\(/g) || []).length;
  guard('freeze: 200 cases and MIN_CASES preserved', casesPushCount === 200 && /const MIN_CASES = 195;/.test(runnerSource),
    `cases.push=${casesPushCount}; MIN_CASES=${/const MIN_CASES = 193;/.test(runnerSource)}`);
  // b4: the frozen counts alone cannot see the ACTUAL defect: an expected name
  // that no longer names any product case (or a newly failing case the matrix
  // forgot to list). The worker judges a mutation KILLED only when the exact
  // multiset of failure-line case names equals expectedFailures, so a stale or
  // missing name silently turns a real execution failure into a false kill.
  // Derive the live case names from cases.push(['<name>', ...]) and require
  // every expectedFailures entry to be one of them. This is read-only source
  // analysis - no 4-minute matrix spawn, no product-file writes - and it fails
  // the moment a product case is renamed/added out from under the frozen set.
  const liveCaseNames = new Set([...runnerSource.matchAll(/cases\.push\(\['([^']+)'/g)].map((m) => m[1]));
  const staleNames = [];
  frozenBlocks.forEach((block, index) => {
    for (const name of [...block[1].matchAll(/^\s*'([^']*)',?\s*$/gm)].map((m) => m[1])) {
      if (!liveCaseNames.has(name)) staleNames.push(`${frozenIds[index]}:${name}`);
    }
  });
  guard('sync: every expectedFailures name is a live product case', staleNames.length === 0,
    `stale expectedFailures names (matrix would misjudge these): ${staleNames.join(', ')}`);
  guard('sync: live case-name table is non-degenerate', liveCaseNames.size === 200 &&
    casesPushCount === liveCaseNames.size,
    `live names=${liveCaseNames.size}; cases.push=${casesPushCount}`);
  guard('freeze: baseline text and matrix success meaning preserved',
    (runnerSource.match(/OK web_logic \(200 console flow case\(s/g) || []).length === 2 &&
      runnerSource.includes('P278 isolated mutation matrix'),
    'baseline-before/after strings or matrix success marker changed');

  if (failures.length) {
    console.error(`FAIL web-logic-runner-guards: ${failures.length} guard assertion(s) failed`);
    process.exitCode = 1;
  } else {
    console.log('OK web-logic-runner-guards: all runner guards satisfied');
  }
}

main().catch((error) => {
  console.error(`FAIL web-logic-runner-guards: probe error: ${error?.stack || error}`);
  process.exitCode = 1;
});
