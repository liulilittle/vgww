#!/usr/bin/env node
// Run real behavioral mutations against www/index.html copies in an isolated
// temp root. Product files in the repository are never edited.
//
// P353: this harness is a MANUAL tool, deliberately not wired into ctest or
// CI. Each of its mutations re-runs the whole logic suite (178 cases, ~60 s),
// so a full pass costs ~9 minutes - and the selftest would pay that twice
// (clean + mutated). That is longer than every other gate combined, on every
// build, for coverage `gates-selftest` already provides by injecting one
// known defect per gate. Run it by hand when changing the logic suite itself:
//
//     node scripts/check-web-logic-mutations.mjs .
//
// It was never registered, and by the time anyone ran it again it CRASHED
// instead of testing (one mutation dropped the loop decrements and the runner
// died of heap exhaustion; another anchored on CRLF while the page is pure LF).
// A harness nobody runs decays silently - which is why the two fixes below
// carry the real value, not a green line in CI.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(process.argv[2] || '.');
const pagePath = join(repoRoot, 'www', 'index.html');
const gatePath = fileURLToPath(new URL('./check-web-logic.mjs', import.meta.url));
const original = readFileSync(pagePath, 'utf8');
const mutations = [
  {
    name: 'empty drops tooltip',
    expected: 'P278 drops total and tooltip',
    before: 'tip: dashboardTooltip("dash.drops.tip", dropTotal, dropParts) },',
    after: 'tip: "" },',
  },
  {
    name: 'neighbor_rejections wrong API path',
    expected: 'P278 drops total and tooltip',
    before: '{ path: "bridge.neighbor_rejections", slot: 5 },',
    after: '{ path: "neighbor_rejections", slot: 5 },',
  },
  {
    name: 'swap neighbor and MAC source labels',
    expected: 'P278 drops total and tooltip',
    before: '{ path: "stats.mac_misses", slot: 4 },\n    { path: "bridge.neighbor_rejections", slot: 5 },',
    after: '{ path: "stats.mac_misses", slot: 5 },\n    { path: "bridge.neighbor_rejections", slot: 4 },',
  },
  {
    name: 'drop total drifts from sources',
    expected: 'P278 drops total and tooltip',
    before: 'const dropTotal = dashboardTotal(dropParts);',
    after: 'const dropTotal = addDashboardCounters(dashboardTotal(dropParts), "1");',
  },
  {
    name: 'string plus number concatenation',
    expected: 'P278 counts a quoted unsafe uint64',
    // P353: this mutation used to replace the whole digit expression with
    // `Number(left) + Number(right)`, which also removed the `i--` / `j--`
    // decrements - so `while (i >= 0 || j >= 0 || carry)` never terminated and
    // the runner grew `sum` until the process died with "JavaScript heap out
    // of memory". The gate lives outside CI (see the registration note at the
    // bottom), so nothing ever noticed it was crashing instead of testing.
    // Keep the decrements, break only the arithmetic.
    before: 'const digit = (i >= 0 ? left.charCodeAt(i--) - 48 : 0) +\n      (j >= 0 ? right.charCodeAt(j--) - 48 : 0) + carry;',
    after: 'const digit = (i >= 0 ? i-- : 0) + (j >= 0 ? j-- : 0) + carry;',
  },
  {
    name: 'quoted unsafe uint64 loses exact parsing',
    expected: 'P278 preserves a quoted unsafe uint64 counter',
    before: 'Math.abs(Number(raw)) > Number.MAX_SAFE_INTEGER',
    after: 'false',
  },
  {
    name: 'malformed counter is accepted as zero',
    expected: 'P278 malformed counter refresh',
    before: 'if (!/^\\d+$/.test(text)) throw new Error("err.network");',
    after: 'if (!/^\\d+$/.test(text)) return "0";',
  },
  {
    name: 'HTTP error keeps stale cards',
    expected: 'P278 HTTP error refresh',
    before: 'paintCards($("#cards"), [{ k: "-", v: t("err.network"), small: "" }]);',
    after: 'void 0;',
  },
  {
    name: 'malformed JSON keeps stale cards',
    expected: 'P278 malformed JSON refresh',
    before: 'return JSON.parse(quoteUnsafeIntegers(bodyText));\n  } catch (e) {\n    throw new Error("err.network");\n  }',
    after: 'return { gateway: { ip: "198.51.100.77", ipv6: "" }, stats: {}, bridge: {} };\n  } catch (e) {\n    throw new Error("err.network");\n  }',
  },
];

function replaceOnce(source, before, after, name) {
  const at = source.indexOf(before);
  if (at < 0 || source.indexOf(before, at + before.length) >= 0) {
    throw new Error(`${name}: expected exactly one mutation anchor`);
  }
  return source.slice(0, at) + after + source.slice(at + before.length);
}

const tempRoot = mkdtempSync(join(tmpdir(), 'vgww-web-logic-mut-'));
try {
  const wwwDir = join(tempRoot, 'www');
  mkdirSync(wwwDir, { recursive: true });
  for (const mutation of mutations) {
    const mutated = replaceOnce(original, mutation.before, mutation.after, mutation.name);
    writeFileSync(join(wwwDir, basename(pagePath)), mutated, 'utf8');
    const result = spawnSync(process.execPath, [gatePath, tempRoot], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 120000,
    });
    const output = String(result.stdout || '') + String(result.stderr || '');
    if (result.error) throw result.error;
    if (result.status === 0) {
      throw new Error(`${mutation.name}: mutant survived (gate exit 0)`);
    }
    if (!output.includes(mutation.expected)) {
      throw new Error(`${mutation.name}: failed for the wrong reason; expected case ` +
        `${JSON.stringify(mutation.expected)} in output:\n${output}`);
    }
    console.log(`KILLED ${mutation.name} (exit=${result.status}; ${mutation.expected})`);
  }
  console.log(`OK web_logic mutations (${mutations.length} killed; repository page untouched)`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
