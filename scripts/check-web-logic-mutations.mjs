#!/usr/bin/env node
// Run real behavioral mutations against www/index.html copies in an isolated
// temp root. Product files in the repository are never edited.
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
    before: 'const digit = (i >= 0 ? left.charCodeAt(i--) - 48 : 0) +\n      (j >= 0 ? right.charCodeAt(j--) - 48 : 0) + carry;',
    after: 'const digit = Number(left) + Number(right);',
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
    before: 'return JSON.parse(quoteUnsafeIntegers(bodyText));\r\n  } catch (e) {\r\n    throw new Error("err.network");\r\n  }',
    after: 'return { gateway: { ip: "198.51.100.77", ipv6: "" }, stats: {}, bridge: {} };\r\n  } catch (e) {\r\n    throw new Error("err.network");\r\n  }',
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
