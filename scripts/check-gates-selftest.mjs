#!/usr/bin/env node
// Gate: gates_selftest (meta-gate)
//
// WHY THIS EXISTS
// ---------------
// Every gate in this directory is a rule that can silently stop policing. Six
// consecutive audits found the SAME class of defect, each time by hand:
//
//   batch201  api-contract compared paths but not HTTP methods
//   batch202  web-css counted a selector as a rule even with an empty body
//   batch203  html-safety knew only `innerHTML`, not insertAdjacentHTML & co.
//   batch204  web-a11y accepted aria-labelledby without resolving the target
//   batch205  i18n compared keys but never values (an empty translation passed)
//   batch206  native-i18n counted placeholders but not their order
//
// In each case the gate printed OK while the defect it exists to catch was
// present. Hand-running one mutation per batch does not scale and does not
// regress: nothing fails when a future edit weakens a gate.
//
// This gate makes "the gate can still fail" executable. For each checked gate
// it copies the minimal input into a temp tree, injects a defect the gate is
// SUPPOSED to reject, and asserts the gate exits non-zero. If any gate stays
// green on its own known-bad input, this gate fails.
//
// It also runs every gate once on the UNMODIFIED tree and asserts it passes -
// a gate that fails on good input is broken in the other direction, and the
// negative case alone would not reveal that.
//
// Usage: node scripts/check-gates-selftest.mjs <repo-root>
// Exit:  0 = every gate both passes on good input and fails on its known-bad
//        input; 1 = some gate is toothless (or crashed / timed out).
import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync, copyFileSync, existsSync, statSync, cpSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';

const NAME = 'gates-selftest';
const root = process.argv[2];
if (!root) {
  console.error(`FAIL ${NAME}: missing <repo-root> argument (usage: node scripts/check-gates-selftest.mjs <repo-root>)`);
  process.exit(1);
}
const repo = resolve(root);
const node = process.execPath;
const GATE_TIMEOUT_MS = 120000;

function runGate(script, repoRoot) {
  try {
    // The gate must be the one INSIDE the temp tree when it exists there: a
    // case may mutate the gate itself (the shrunken-suite case deletes a test
    // case), and running the pristine copy would silently test the wrong file.
    const gateFile = join(repoRoot, 'scripts', script);
    const scriptPath = existsSync(gateFile) ? gateFile : join(repo, 'scripts', script);
    const out = execFileSync(node, [scriptPath, repoRoot], {
      encoding: 'utf8', stdio: 'pipe', timeout: GATE_TIMEOUT_MS,
    });
    return { code: 0, out };
  } catch (e) {
    const out = String((e.stdout || '') + (e.stderr || ''));
    // A crash is not "the gate rejected the input" - but a gate whose JOB is to
    // report syntax errors prints "SyntaxError" on purpose (check-js-syntax
    // forwards node --check's message), so keying on that word alone marked a
    // correct detection as a crash. A crash is an uncaught exception: the
    // process died WITHOUT emitting its own FAIL line.
    const reported = /^FAIL /m.test(out);
    const crash = !reported && /SyntaxError|ReferenceError|TypeError|Cannot read propert|is not a function|ENOENT/.test(out);
    return { code: e.status === undefined ? -1 : e.status, out, crash, timedOut: e.killed === true };
  }
}

// Files each gate reads, relative to the repo root. Copied so the injected
// defect cannot touch the working tree.
const NEEDED = [
  'www/index.html',
  // P262: check-limits-liveness reads limits.h AND every reader under src/,
  // so the whole tree has to be present or its "every constant is read" answer
  // would be computed against a partial tree (and report false deaths).
  'src',
  'scripts/rtl-languages.txt',
  'scripts/i18n-missing.allowlist',
  'scripts/api-backend-only.allowlist',
  'scripts/html-safety.allowlist',
  'scripts/web-css.allowlist',
  'scripts/web-a11y.allowlist',
  'src/web/web_api.cpp',
  'src/web/http_server.cpp',
  'src/core/config.cpp',
  'src/ui/i18n.cpp',
  'src/ui/i18n_gen.bin',
  'src/ui/i18n.h',
  // (every scripts/check-*.mjs is copied by makeTree; see below)
  'scripts/gen-native-i18n.mjs',
  'scripts/native-i18n-map.json',
  'scripts/native-i18n-t2',
];

function makeTree() {
  const dir = mkdtempSync(join(tmpdir(), 'vgww-gates-'));
  for (const rel of NEEDED) {
    const src = join(repo, rel);
    if (!existsSync(src)) continue;
    const dst = join(dir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    if (statSync(src).isDirectory()) {
      // A whole directory (the per-language translation store).
      cpSync(src, dst, { recursive: true });
    } else {
      copyFileSync(src, dst);
    }
  }
  // batch209: copy EVERY gate script, not just the ones a case happens to
  // list. runGate prefers the copy inside the temp tree, and a case may
  // mutate a gate itself (the shrunken-suite case deletes a test case). With
  // a hand-written list, a case whose script was omitted silently ran the
  // PRISTINE gate and passed - measured: degrading check-web-css to accept
  // every class still printed '9 gate(s) verified'.
  const scriptsDir = join(repo, 'scripts');
  if (existsSync(scriptsDir)) {
    for (const entry of readdirSync(scriptsDir)) {
      if (!/^check-.*\.mjs$/.test(entry)) continue;
      if (NEEDED.includes('scripts/' + entry)) continue;   // already copied
      mkdirSync(join(dir, 'scripts'), { recursive: true });
      copyFileSync(join(scriptsDir, entry), join(dir, 'scripts', entry));
    }
  }
  return dir;
}

function readIn(dir, rel) { return readFileSync(join(dir, rel), 'utf8'); }
function writeIn(dir, rel, text) { writeFileSync(join(dir, rel), text, 'utf8'); }

// P278: the memory-integrity gate reads four files under .opencode/, and that
// directory is NOT under git. A fresh checkout therefore has none of them, so
// the gate cannot be exercised on the repo root at all - the gate case below
// has to build its own fixture inside this temp tree. Bytes are written with
// explicit CRLF so the case does not depend on any text-mode newline
// translation, and every file is re-read to assert that contract.
const MEMORY_FILES = ['memory.md', 'plan.md', 'process.md', 'discover.md'];
const MEMORY_TOKEN = 'p278-ci-synthetic-fixture';
function memoryFixtureText(name) {
  return `${MEMORY_TOKEN}\r\n# ${name} - synthetic P278 fixture\r\n\r\n` +
    'Generated by check-gates-selftest for the memory-integrity check.\r\n' +
    'No real session data is stored in this file.\r\n';
}
function memoryPath(dir, name) { return join(dir, '.opencode', name); }
function makeMemoryFixture(dir) {
  mkdirSync(join(dir, '.opencode'), { recursive: true });
  for (const name of MEMORY_FILES) {
    writeFileSync(memoryPath(dir, name), memoryFixtureText(name), 'utf8');
    const buf = readFileSync(memoryPath(dir, name));
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0A && (i === 0 || buf[i - 1] !== 0x0D)) {
        throw new Error(`memory fixture ${name}: bare LF after write - the CRLF contract broke`);
      }
      if (buf[i] === 0x0D && (i + 1 >= buf.length || buf[i + 1] !== 0x0A)) {
        throw new Error(`memory fixture ${name}: stray CR after write - the CRLF contract broke`);
      }
    }
  }
}
function mutateMemoryBytes(dir, name, fn) {
  const p = memoryPath(dir, name);
  writeFileSync(p, fn(readFileSync(p)));
}
function firstCrlf(buf) {
  for (let i = 0; i + 1 < buf.length; i++) if (buf[i] === 0x0D && buf[i + 1] === 0x0A) return i;
  return -1;
}
// A byte injected INTO a line body (just before the CR of the first CRLF).
// Injecting between CR and LF would break the EOL pair instead, and the gate
// would red for the line-ending rule - not the rule this case is testing.
function insertBeforeEol(buf, byte) {
  const at = firstCrlf(buf);
  const out = Buffer.alloc(buf.length + 1);
  buf.copy(out, 0, 0, at);
  out[at] = byte;
  buf.copy(out, at + 1, at);
  return out;
}
function dropCrOfFirstEol(buf) {
  const at = firstCrlf(buf);
  if (at < 0) throw new Error('memory fixture: no CRLF found - the fixture shape broke');
  const out = Buffer.alloc(buf.length - 1);
  buf.copy(out, 0, 0, at);
  buf.copy(out, at, at + 1);
  return out;
}

/// Each case: a gate that must PASS untouched and FAIL once `mutate` is applied.
/// `needle` is what the failure message must contain - a gate can exit non-zero
/// for an unrelated reason (the batch206 lesson: the first "red" was a stale
/// derived artifact, not the rule under test).
const CASES = [
  {
    // P432: the RTL seam used the LTR logical neighbour pair, drawing at
    // the outer edge and dropping the seam beside the last segment.
    script: 'check-segmented-rtl-seams.mjs',
    name: 'segmented-rtl-seams (LTR neighbour pair under RTL)',
    mutate(dir) {
      const p = 'src/ui/controls.cpp';
      const src = readIn(dir, p);
      const line = '                const std::size_t left_neighbour = rtl ? (i + 1) : (i - 1);';
      if (!src.includes(line)) {
        throw new Error('segmented-rtl-seams: neighbour line moved - update this case');
      }
      writeIn(dir, p, src.replace(line, '                const std::size_t left_neighbour = (i - 1);'));
    },
    needle: /seam neighbour pair is not mirrored/
  },
  {
    // P430: pool bounds outside the LAN / reversed were not checked locally.
    script: 'check-dhcp-pool-semantics.mjs',
    name: 'dhcp-pool-semantics (pool membership unchecked)',
    mutate(dir) {
      const p = 'www/index.html';
      const src = readIn(dir, p);
      const line = '  if (!inLan(e) || s > e) return "set-dhcp-poolend";';
      if (!src.includes(line)) {
        throw new Error('dhcp-pool-semantics: inLan line moved - update this case');
      }
      writeIn(dir, p, src.replace(line, '  if (false) return "set-dhcp-poolend";'));
    },
    needle: /should name set-dhcp-poolend, got null/
  },
  {
    // P429: the ipv6.dns (RDNSS) field had no validator, so bad values were
    // posted and the server refused them without naming the field.
    script: 'check-rdnss-field-validation.mjs',
    name: 'rdnss-field-validation (RDNSS field unchecked)',
    mutate(dir) {
      const p = 'www/index.html';
      const src = readIn(dir, p);
      const line = '  if (parts.length > 3) return "too-many";';
      if (!src.includes(line)) {
        throw new Error('rdnss-field-validation: cap line moved - update this case');
      }
      writeIn(dir, p, src.replace(line, '  if (parts.length > 99) return "too-many";'));
    },
    needle: /should name set-ipv6-dns, got null/
  },
  {
    // P433: the DHCPv6 gateway ULA was leased because neither the request
    // branch nor the pool walk excluded the gateway's own address.
    script: 'check-dhcp6-gateway-exclusion.mjs',
    name: 'dhcp6-gateway-exclusion (gateway ULA leased)',
    mutate(dir) {
      const p = 'src/proto/dhcp6.cpp';
      const src = readIn(dir, p);
      const line = '                    req_index != gateway_iid_ &&';
      if (!src.includes(line)) {
        throw new Error('dhcp6-gateway-exclusion: request guard line moved - update this case');
      }
      writeIn(dir, p, src.replace(line, '                    true &&'));
    },
    needle: /requested-IAADDR branch can hand out the gateway address/
  },
  {
    // P433 hardening: the excluded IID is only meaningful if the EUI-64
    // bytes still name the gateway the data plane announces via NDP.
    script: 'check-dhcp6-gateway-exclusion.mjs',
    name: 'dhcp6-gateway-exclusion (EUI-64 mapping drift)',
    mutate(dir) {
      const p = 'src/proto/dhcp6.cpp';
      const src = readIn(dir, p);
      const line = 'gateway_ula[11] = 0xFF;';
      if (!src.includes(line)) {
        throw new Error('dhcp6-gateway-exclusion: EUI-64 byte line moved - update this case');
      }
      writeIn(dir, p, src.replace(line, 'gateway_ula[11] = 0x00;'));
    },
    needle: /gateway EUI-64 mapping drifted/
  },
  {
    // P437: the DHCPv4 loader must refuse network/broadcast leases.
    script: 'check-dhcp4-reserved-lease.mjs',
    name: 'dhcp4-reserved-lease (loader weakened)',
    mutate(dir) {
      const p = 'src/proto/dhcp.cpp';
      const src = readIn(dir, p);
      const block = [
        '                    if (host_bits > 1u) {',
        '                        const uint32_t host = ToHost(net_ip);',
        '                        const uint32_t net = host & ToHost(mask);',
        '                        if (host == net || host == (net | host_bits)) {',
        '                            ++dropped;',
        '                            continue;',
        '                        }',
        '                    }',
      ].join('\n');
      if (!src.includes(block)) {
        throw new Error('dhcp4-reserved-lease: loader guard moved - update this case');
      }
      writeIn(dir, p, src.replace(block, '                    if (false) {\n                    }'));
    },
    needle: /loader network\/broadcast guard is missing or weakened/
  },
  {
    // P434: a runtime static binding must not claim the gateway ULA.
    script: 'check-dhcp6-gateway-exclusion.mjs',
    name: 'dhcp6-gateway-exclusion (runtime binding claims gateway)',
    mutate(dir) {
      const p = 'src/proto/dhcp6.cpp';
      const src = readIn(dir, p);
      const line = [
        '            const uint64_t bind_iid = IidIndex(ip);',
        '            if (bind_iid == gateway_iid_ || 0 == bind_iid ||',
        '                ~0ULL == bind_iid) {',
      ].join('\n');
      if (!src.includes(line)) {
        throw new Error('dhcp6-gateway-exclusion: binding guard moved - update this case');
      }
      writeIn(dir, p, src.replace(line, '            if (false) {'));
    },
    needle: /runtime static binding can claim the gateway, network or broadcast ULA/
  },
  {
    // P434: a restored lease must not claim the gateway ULA.
    script: 'check-dhcp6-gateway-exclusion.mjs',
    name: 'dhcp6-gateway-exclusion (restored lease claims gateway)',
    mutate(dir) {
      const p = 'src/proto/dhcp6.cpp';
      const src = readIn(dir, p);
      const line = [
        '                    load_iid == gateway_iid_ || 0 == load_iid ||',
        '                    ~0ULL == load_iid) {',
      ].join('\n');
      if (!src.includes(line)) {
        throw new Error('dhcp6-gateway-exclusion: lease guard moved - update this case');
      }
      writeIn(dir, p, src.replace(line, '                    load_iid == gateway_iid_) {'));
    },
    needle: /restored lease can claim the gateway, network or broadcast ULA/
  },
  {
    // P434: config validation must refuse a v6 binding on the gateway ULA.
    script: 'check-dhcp6-gateway-exclusion.mjs',
    name: 'dhcp6-gateway-exclusion (config accepts gateway binding)',
    mutate(dir) {
      const p = 'src/core/config.cpp';
      const src = readIn(dir, p);
      const line = '                    if (b.ip == gw_ula) {';
      if (!src.includes(line)) {
        throw new Error('dhcp6-gateway-exclusion: config guard moved - update this case');
      }
      writeIn(dir, p, src.replace(line, '                    if (false) {'));
    },
    needle: /ValidateConfig accepts a v6 static binding equal to the gateway ULA/
  },
  {
    // P438: validation must refuse network/broadcast v6 bindings.
    script: 'check-dhcp6-gateway-exclusion.mjs',
    name: 'dhcp6-gateway-exclusion (config accepts network binding)',
    mutate(dir) {
      const p = 'src/core/config.cpp';
      const src = readIn(dir, p);
      const line = '                if (0 == iid || ~0ULL == iid) {';
      if (!src.includes(line)) {
        throw new Error('dhcp6-gateway-exclusion: IID guard moved - update this case');
      }
      writeIn(dir, p, src.replace(line, '                if (false) {'));
    },
    needle: /ValidateConfig accepts a v6 static binding on the network or broadcast address/
  },
  {
    // P428: SegmentedControl arrow keys ignored the RTL-mirrored segment
    // order, jumping opposite to the painted order and mouse clicks.
    script: 'check-segmented-rtl-arrows.mjs',
    name: 'segmented-rtl-arrows (arrows ignore RTL)',
    mutate(dir) {
      const p = 'src/ui/controls.cpp';
      const src = readIn(dir, p);
      const line = '            const bool advances = (vk == kVkRight) != rtl;';
      if (!src.includes(line)) {
        throw new Error('segmented-rtl-arrows: advances line moved - update this case');
      }
      writeIn(dir, p, src.replace(line, '            const bool advances = (vk == kVkRight);'));
    },
    needle: /the Right arrow is not mirrored/
  },
  {
    // P427: a toast vanished under the cursor because hover never paused
    // its fixed auto-dismiss timer.
    script: 'check-toast-hover-pauses-expiry.mjs',
    name: 'toast-hover-pauses-expiry (no hover pause)',
    mutate(dir) {
      const p = 'www/index.html';
      const src = readIn(dir, p);
      const line = '        clearTimeout(item.timer);';
      if (!src.includes(line)) {
        throw new Error('toast-hover-pauses-expiry: pause line moved - update this case');
      }
      writeIn(dir, p, src.replace(line, '        /* no pause */;'));
    },
    needle: /mouseenter did not clear the expiry timer/
  },
  {
    // P426: an explicitly zero DHCP pool bound passed the local guard and
    // reached the server, which refused it without naming a field.
    script: 'check-dhcp-pool-zero-address.mjs',
    name: 'dhcp-pool-zero-address (zero bound passes)',
    mutate(dir) {
      const p = 'www/index.html';
      const src = readIn(dir, p);
      const gate = '      if (field.path.indexOf("dhcp.pool.") === 0) {';
      if (!src.includes(gate)) {
        throw new Error('dhcp-pool-zero-address: gate line moved - update this case');
      }
      writeIn(dir, p, src.replace(gate, '      if (false) {'));
    },
    needle: /no zero-pool-bound guard/
  },
  {
    // P425: a required gateway.ipv4/mask of 0.0.0.0 passed the local guard
    // and reached the server, which refused it without naming a field.
    script: 'check-gateway-zero-address.mjs',
    name: 'gateway-zero-address (zero required address passes)',
    mutate(dir) {
      const p = 'www/index.html';
      const src = readIn(dir, p);
      const guard = '      if (field.required === true && ipv4Value(raw) === 0) {';
      if (!src.includes(guard)) {
        throw new Error('gateway-zero-address: guard line moved - update this case');
      }
      writeIn(dir, p, src.replace(guard, '      if (field.required === false && ipv4Value(raw) === 0) {'));
    },
    needle: /should be refused naming set-gw, got null/
  },
  {
    // P424: the /len bound was checked before folding the next digit, so
    // "/129" parsed as len 129 instead of being rejected as malformed.
    script: 'check-ipv6-prefix-bound.mjs',
    name: 'ipv6-prefix-bound (bound checked before fold)',
    mutate(dir) {
      const p = 'www/index.html';
      const src = readIn(dir, p);
      const bound = '      if (value > 128) return null;';
      if (!src.includes(bound)) {
        throw new Error('ipv6-prefix-bound: bound line moved - update this case');
      }
      writeIn(dir, p, src.replace(bound, '      if (false) return null;'));
    },
    needle: /was accepted with len=129/  },
  {
    // P423: the hover row-action caption was painted with the wrapping
    // ctx.DrawText into a fixed kTableActionW x kTableRowH zone.
    script: 'check-row-action-label-ellipsized.mjs',
    name: 'row-action-label-ellipsized (raw wrapping action draw)',
    mutate(dir) {
      const p = 'src/ui/controls.cpp';
      const src = readIn(dir, p);
      const bind = [
        '                        const std::wstring action_text = EllipsizeToWidth(',
        '                            I18n::Instance().T(actions_[a]), FontToken::Small,',
        '                            action_budget, measure_clamps);',
      ].join('\n');
      if (!src.includes(bind)) {
        throw new Error('row-action-label-ellipsized: bind moved - update this case');
      }
      writeIn(dir, p, src.replace(
        bind,
        '                        const std::wstring action_text = I18n::Instance().T(actions_[a]);'));
    },
    needle: /not ellipsized - a long translation wraps out/
  },
  {
    script: 'check-js-syntax.mjs', name: 'js-syntax',
    mutate(dir) {
      const html = readIn(dir, 'www/index.html');
      // Break the inline script the way a bad merge would.
      writeIn(dir, 'www/index.html', html.replace('function detectLang() {', 'function detectLang( {'));
    },
    needle: /SyntaxError|Unexpected|Invalid or unexpected/i,
  },
  {
    script: 'check-api-contract.mjs', name: 'api-contract (method)',
    mutate(dir) {
      const html = readIn(dir, 'www/index.html');
      // A route that exists only as GET, called as POST -> 405 in production.
      // P306: the anchor was `const r = await api("/api/console");` until
      // loadConsole gained a catch - the call now assigns to a pre-declared
      // `r`. If the anchor stops matching, the substitution is a no-op, the
      // mutated tree still passes, and this selftest reports the gate as
      // broken when the gate is fine. Fail loudly on a non-matching anchor
      // instead of silently passing a tree with no mutation in it.
      const mutated = html.replace(
        '    r = await api("/api/console");',
        '    r = await api("/api/console", { method: "PUT" });');
      if (mutated === html) {
        throw new Error('api-contract mutation: the /api/console call site moved - ' +
                        'update this anchor (the gate itself is not at fault)');
      }
      writeIn(dir, 'www/index.html', mutated);
    },
    needle: /405/,
  },
  {
    script: 'check-api-contract.mjs', name: 'api-contract (range drift)',
    mutate(dir) {
      const html = readIn(dir, 'www/index.html');
      // The form offers workers up to 4 while config.cpp still validates [1, 8].
      // Keep the placeholder in sync so the older hint-agreement check stays
      // green: only the front/backend range cross-check can catch this.
      writeIn(dir, 'www/index.html', html
        .replace('label: "set.workers", min: 1, max: 8', 'label: "set.workers", min: 1, max: 4')
        .replace('"set.ph.workers":"1-8"', '"set.ph.workers":"1-4"'));
    },
    needle: /validates \[1, 8\]/,
  },
  {
    script: 'check-api-contract.mjs', name: 'api-contract (perf range drift)',
    // P236: RANGE_PATHS only named nine fields, and perf.rx_batch /
    // udp_flow_cap / ring_capacity / dial_timeout_ms / rx_poll_ms were among the
    // five it skipped - so a backend bound could tighten while the form still
    // offered the old one and the gate stayed green. The form's own bounds for
    // those five are the honest input: they must equal what config.cpp validates.
    mutate(dir) {
      const cfgPath = 'src/core/config.cpp';
      const cfg = readIn(dir, cfgPath);
      const narrowed = cfg.replace('"perf.rx_batch must be in [1, 4096]"',
                                  '"perf.rx_batch must be in [1, 512]"');
      if (narrowed === cfg) throw new Error('api-contract perf range: the rx_batch fixture moved - update this case');
      writeIn(dir, cfgPath, narrowed);
    },
    needle: /perf\.rx_batch/,
  },
  {
    // P345: the gate must fail when an INFINITE animation drives a property the
    // compositor cannot handle. Restore the historical box-shadow pulse on the
    // traffic cards (exactly the shape that forced a 60 fps repaint) and expect
    // that specific finding.
    script: 'check-web-animation-composited.mjs',
    name: 'web-animation-composited (repainting pulse)',
    mutate(dir) {
      const p = 'www/index.html';
      let html = readIn(dir, p);
      const from =
        '.card.spd::after{content:"";position:absolute;inset:0;border-radius:inherit;\n' +
        '  box-shadow:0 0 0 1px var(--accent2);pointer-events:none;opacity:0;\n' +
        '  animation:spd-ring 2.4s var(--ease) infinite}\n' +
        '@keyframes spd-ring{0%,100%{opacity:0}50%{opacity:1}}\n';
      const to =
        '@keyframes spd-pulse{0%,100%{box-shadow:var(--card-shadow)}50%{box-shadow:0 0 0 1px var(--accent2),var(--card-shadow-hover)}}\n' +
        '.card.spd{animation:spd-pulse 2.4s var(--ease) infinite}\n';
      if (!html.includes(from)) {
        throw new Error('web-animation-composited: the composited pulse moved - update this case');
      }
      writeIn(dir, p, html.replace(from, to));
    },
    needle: /non-composited property change/,
  },
  {
    // P346: the gate must fail when the status-line switch stops covering a
    // code the API layer actually emits. Removal is the exact regression shape:
    // the phrase silently became "Unknown" and only a human reading a log saw it.
    script: 'check-web-status-text.mjs',
    name: 'web-status-text (unphrased conflict)',
    mutate(dir) {
      const p = 'src/web/http_server.cpp';
      const src = readIn(dir, p);
      const trimmed = src.replace('                    case 409: return "Conflict";\n', '');
      if (trimmed === src) {
        throw new Error('web-status-text: the 409 case moved - update this case');
      }
      writeIn(dir, p, trimmed);
    },
    needle: /goes out as "409 Unknown"/,
  },
  {
    script: 'check-web-css.mjs', name: 'web-css (empty rule)',
    mutate(dir) {
      const html = readIn(dir, 'www/index.html');
      writeIn(dir, 'www/index.html', html.replace(
        '.card.spd{border-left-color:var(--accent2)}',
        '.card.spd{}'));
    },
    needle: /EMPTY declaration/,
  },
  {
    script: 'check-html-safety.mjs', name: 'html-safety (injection api)',
    mutate(dir) {
      const html = readIn(dir, 'www/index.html');
      writeIn(dir, 'www/index.html', html.replace(
        'function focusSlot(tbody) {',
        'function focusSlot(tbody) {\r\n  document.getElementById("x").insertAdjacentHTML("beforeend", "<b>" + window.__clientList[0].ip + "</b>");'));
    },
    needle: /markup-injection/,
  },
  {
    script: 'check-web-a11y.mjs', name: 'web-a11y (dangling labelledby)',
    mutate(dir) {
      const html = readIn(dir, 'www/index.html');
      writeIn(dir, 'www/index.html', html.replace(
        'aria-labelledby="lang-label"',
        'aria-labelledby="no-such-element"'));
    },
    needle: /does not exist/,
  },
  {
    script: 'check-i18n.mjs', name: 'i18n (empty en value)',
    mutate(dir) {
      const html = readIn(dir, 'www/index.html');
      writeIn(dir, 'www/index.html', html.replace('"dash.title":"Dashboard"', '"dash.title":""'));
    },
    needle: /EMPTY value in en/,
  },
  {
    script: 'check-native-i18n.mjs', name: 'native-i18n (placeholder order)',
    // batch208: this gate validates a DERIVED artifact against the source.
    // Mutating the source alone makes it fail with "resource != source" -
    // stale binary, not the rule. The defect is only reachable after the
    // resource is rebuilt, exactly as batch206 had to do by hand.
    rebuild: 'gen-native-i18n.mjs',
    mutate(dir) {
      const cppPath = 'src/ui/i18n.cpp';
      const cpp = readIn(dir, cppPath);
      // A translation that swaps two indexed placeholders: same count, so a
      // count-only check cannot see it, and the tooltip then renders the peak
      // where the current value belongs. Uses SparkCurrentPeakAvgFmt - the old
      // fixture's SparkCurrentPeakFmt key was removed by P320 (nothing read it
      // after the mean/range tooltip replaced it).
      const swapped = cpp.replace('L"当前 {0} · 峰值 {1} · 平均 {2}"',
                                  'L"当前 {1} · 峰值 {0} · 平均 {2}"');
      if (swapped === cpp) throw new Error('native-i18n: the zh placeholder fixture moved - update this case');
      writeIn(dir, cppPath, swapped);
    },
    needle: /placeholder #\d+/,
  },
  {
    script: 'check-native-i18n.mjs', name: 'native-i18n (zh-CN copied en)',
    // batch286: a core-language entry that is simply the English text used
    // to pass every structural check, so the Chinese UI shipped English.
    rebuild: 'gen-native-i18n.mjs',
    mutate(dir) {
      const cppPath = 'src/ui/i18n.cpp';
      const cpp = readIn(dir, cppPath);
      const copied = cpp.replace('L"租约",  // NavLeases', 'L"Leases",  // NavLeases');
      if (copied === cpp) throw new Error('native-i18n: the zh NavLeases fixture moved - update this case');
      writeIn(dir, cppPath, copied);
    },
    needle: /not translated \(identical to en\): NavLeases/,
  },
  {
    // P272: a %s template whose slot count does not match the caller's fill
    // array. The shipped defect summed twelve counters under a six-slot
    // sentence: the fill loop ran out of slots and dropped seven counters, so
    // the tooltip's named parts no longer added up to the total beside them.
    script: 'check-native-i18n.mjs', name: 'native-i18n (%s slots vs parts)',
    // This gate validates a DERIVED artifact against the source, so the
    // injected source change only becomes reachable after the resource is
    // rebuilt - the same reason the placeholder-order case rebuilds.
    rebuild: 'gen-native-i18n.mjs',
    mutate(dir) {
      const cppPath = 'src/ui/i18n.cpp';
      const cpp = readIn(dir, cppPath);
      // Drop the last six %s slots from the en sentence: the template then
      // carries 7 slots while dashboard.cpp still fills 13.
      const from = ', handler errors %s, worker thread escapes %s, UDP relay send failures %s, ICMP relay send failures %s)"';
      const to = ')"';
      const shrunk = cpp.replace(from, to);
      if (shrunk === cpp) {
        throw new Error('native-i18n: the DashFaultsBreakdown fixture moved - update this case');
      }
      writeIn(dir, cppPath, shrunk);
    },
    needle: /%s slots but parts\[\d+\] fills it/,
  },
  {
    // P273: a translation may carry FEWER %s slots than en. The parts[] check
    // above only reads the en template, and placeholderMismatch() only reads
    // {N}, so a Chinese sentence with six slots under a thirteen-slot English
    // one passed every check while the Chinese dashboard silently dropped
    // seven counters. Measured: this exact mutation left the gate green.
    script: 'check-native-i18n.mjs', name: 'native-i18n (translated %s slots)',
    rebuild: 'gen-native-i18n.mjs',
    mutate(dir) {
      const cppPath = 'src/ui/i18n.cpp';
      const cpp = readIn(dir, cppPath);
      // Keep the two extra enumerators in the sentence so only the SLOT COUNT
      // differs between the languages.
      const at2 = cpp.indexOf('L"异常 %s 个:主动限速');
      if (at2 < 0) {
        throw new Error('native-i18n: the zh DashFaultsBreakdown fixture moved - update this case');
      }
      const endQuote = cpp.indexOf('"', at2 + 2);
      // Replace the whole zh literal with a six-slot version.
      const lineEnd = cpp.indexOf('\n', at2);
      const line = cpp.slice(at2, lineEnd);
      if (!line.includes('ICMP 中继发送失败 %s')) {
        throw new Error('native-i18n: the zh fixture no longer ends with the ICMP relay slot');
      }
      const shrunkLine = line.replace(
        ',连接被拒 %s,上游拨号失败 %s,ICMP 应答重建失败 %s,处理异常 %s,线程异常 %s,UDP 中继发送失败 %s,ICMP 中继发送失败 %s', '');
      if (shrunkLine === line) {
        throw new Error('native-i18n: the zh tail slots moved - update this case');
      }
      writeIn(dir, cppPath, cpp.slice(0, at2) + shrunkLine + cpp.slice(lineEnd));
    },
    needle: /zh-CN DashFaultsBreakdown: \d+ %s slot\(s\), en has \d+/,
  },
  {
    // P408: the server error token extractor only matched Response::Error with
    // a bare literal argument. Three routes choose the token through a ternary
    // (refused ? "rule tombstone store is full" : "no such index"), so those
    // tokens never reached the en-coverage check. Removing one of them from the
    // en table now fails the gate.
    script: 'check-i18n.mjs', name: 'i18n (ternary server token unlocalized)',
    mutate(dir) {
      const htmlPath = 'www/index.html';
      const html = readIn(dir, htmlPath);
      const from = '"err.no such index":"no such index",';
      const mutated = html.split(/\r?\n/).join('\n').replace(from, '');
      if (mutated === html.split(/\r?\n/).join('\n')) {
        throw new Error('i18n: the err.no such index fixture moved - update this case');
      }
      writeIn(dir, htmlPath, mutated);
    },
    needle: /err\.no such index/,
  },
  {
    // P409: RFC 9112 3.2 also requires 400 for a Host field with an invalid
    // VALUE. Removing the grammar validation accepts "a b" and an unbracketed
    // IPv6 literal as a valid authority.
    script: 'check-host-header-required.mjs',
    name: 'host-header-required (invalid Host value accepted)',
    mutate(dir) {
      const p = 'src/web/http_server.cpp';
      const src = readIn(dir, p);
      const from = 'if (!IsValidHostHeaderValue(host_it->second)) {';
      if (!src.includes(from)) {
        throw new Error('host-header-required: the Host value guard moved - update this case');
      }
      writeIn(dir, p, src.replace(from, 'if (false) {'));
    },
    needle: /the Host check never validates the VALUE/,
  },
  {
    // P410: a malformed DELETE key must be a 400, not the same 404 as a miss.
    // Dropping the parse guard sends the raw key to the store, which matches
    // nothing and reports "binding not found" for a rule that is still live.
    script: 'check-delete-key-validation.mjs',
    name: 'delete-key-validation (malformed binding key treated as a miss)',
    mutate(dir) {
      const p = 'src/web/web_api.cpp';
      const src = readIn(dir, p);
      const from = `                              {
                                  core::MacAddress parsed{};
                                  if (!core::ParseMac(it->second, parsed)) {
                                      audit("dhcp binding delete rejected (invalid mac)");
                                      return Response::Error(400, "invalid mac");
                                  }
                              }
`;
      if (!src.includes(from)) {
        throw new Error('delete-key-validation: the v4 binding key guard moved - update this case');
      }
      writeIn(dir, p, src.replace(from, ''));
    },
    needle: /DELETE \/api\/dhcp\/bindings does not refuse an unparseable v4 binding key/,
  },
  {
    // P411: the portmap port pair needs a presence probe, or a present
    // non-number is answered "ports must be non-zero" (blaming a zero the
    // caller never sent).
    script: 'check-json-key-scanner.mjs',
    name: 'json-key-scanner (portmap port presence guard)',
    mutate(dir) {
      const p = 'src/web/web_api.cpp';
      const src = readIn(dir, p);
      const from = [
        '                if (std::string::npos !=',
        '                    FindJsonKeyOutsideStrings(request.body, "\\"wan_port\\"")) {',
      ].join('\n');
      if (!src.includes(from)) {
        throw new Error('json-key-scanner: the wan_port presence probe moved - update this case');
      }
      writeIn(dir, p, src.replace(from, '                if (true) {'));
    },
    needle: /\/api\/portmap never probes the presence of wan_port/,
  },
  {
    // P412: a required string field needs a presence probe, or a present
    // non-string answers "required" for a field the caller sent.
    script: 'check-json-key-scanner.mjs',
    name: 'json-key-scanner (required string field presence probe)',
    mutate(dir) {
      const p = 'src/web/web_api.cpp';
      const src = readIn(dir, p);
      const from = [
        '                if (std::string::npos ==',
        '                    FindJsonKeyOutsideStrings(request.body, "\\"lan_ip\\"")) {',
      ].join('\n');
      if (!src.includes(from)) {
        throw new Error('json-key-scanner: the lan_ip presence probe moved - update this case');
      }
      writeIn(dir, p, src.replace(from, '                if (false) {'));
    },
    needle: /portmap never probes lan_ip presence/,
  },
  {
    // P413: the IME composition layout must REPLACE the value draw, not
    // overpaint it (suffix glyphs showed through and repeated).
    script: 'check-ime-preedit-replaces-value.mjs',
    name: 'ime-preedit-replaces-value (value drawn under the preedit)',
    mutate(dir) {
      const p = 'src/ui/controls.cpp';
      const src = readIn(dir, p);
      const at = src.indexOf('            if (!composition_.empty()) {');
      if (at < 0) {
        throw new Error('ime-preedit-replaces-value: composition branch moved - update this case');
      }
      const drawLine = [
        '            ctx.DrawTextSingleLine(',
        '                value_, Rect{text_rect.x + shift, text_rect.y, text_rect.w,',
        '                             text_rect.h},',
        '                FontToken::Body, ColorFor(ColorToken::Text));',
        '',
      ].join('\n');
      writeIn(dir, p, src.slice(0, at) + drawLine + src.slice(at));
    },
    needle: /the whole value is drawn BEFORE the composition branch/,
  },
  {
    // P414: ToastHost painted the raw label with the wrapping DrawText; an
    // over-long toast message ran past its rounded rect.
    script: 'check-toast-label-ellipsized.mjs',
    name: 'toast-label-ellipsized (raw label drawn past the toast rect)',
    mutate(dir) {
      const p = 'src/ui/controls.cpp';
      const src = readIn(dir, p);
      const fn = src.indexOf('void ToastHost::RenderCore(RenderCtx& ctx) {');
      const at = fn < 0 ? -1 : src.indexOf('const std::wstring shown = EllipsizeToWidth(', fn);
      if (at < 0) {
        throw new Error('toast-label-ellipsized: ellipsize block moved - update this case');
      }
      const end = src.indexOf('ctx.DrawTextSingleLine(', at);
      if (end < 0) {
        throw new Error('toast-label-ellipsized: single-line draw moved - update this case');
      }
      const raw = [
        'ctx.DrawText(label, toast, FontToken::Body, text_color,',
        '                             Align::Center);',
        '',
      ].join('\n');
      writeIn(dir, p, src.slice(0, at) + raw + src.slice(end));
    },
    needle: /not run through EllipsizeToWidth/,
  },
  {
    // P415: ContextMenu painted items_[i].label verbatim inside its fixed
    // 260 px card; a long item label was hard-clipped, not ellipsized.
    script: 'check-context-menu-label-ellipsized.mjs',
    name: 'context-menu-label-ellipsized (raw item label drawn)',
    mutate(dir) {
      const p = 'src/ui/controls.cpp';
      const src = readIn(dir, p);
      const fn = src.indexOf('void ContextMenu::RenderOverlay(RenderCtx& ctx) {');
      const shown = 'const std::wstring shown = EllipsizeToWidth(';
      const at = fn < 0 ? -1 : src.indexOf(shown, fn);
      const drawAt = at < 0 ? -1 : src.indexOf('ctx.DrawTextSingleLine(', at);
      if (at < 0 || drawAt < 0) {
        throw new Error('context-menu-label-ellipsized: ellipsize block moved - update this case');
      }
      const rest = src.slice(drawAt).replace(/shown,/, 'items_[i].label,');
      writeIn(dir, p, src.slice(0, at) + rest);
    },
    needle: /not run through EllipsizeToWidth/
  },
  {
    // P416: the Web stylesheet ships RTL languages but several physical
    // leading edges (table caption alignment, toast level stripe, required
    // marker, live-traffic cue) had no [dir="rtl"] mirror.
    script: 'check-web-rtl-mirrored-edges.mjs',
    name: 'web-rtl-mirrored-edges (physical left edge not mirrored)',
    mutate(dir) {
      const p = 'www/index.html';
      const src = readIn(dir, p);
      const marker = '[dir="rtl"] caption{text-align:right}';
      const caption = 'caption{text-align:left;padding:11px 14px;font-size:.82rem;font-weight:600;color:var(--muted);letter-spacing:.3px;border-bottom:1px solid var(--line)}';
      if (!src.includes(caption) || !src.includes(marker)) {
        throw new Error('web-rtl-mirrored-edges: caption/mirror anchor moved - update this case');
      }
      writeIn(dir, p, src.replace(marker + '\n', ''));
    },
    needle: /text-align:left has no \[dir="rtl"\] mirror/
  },
  {
    // P417: #toast had no max-width and no overflow-wrap; a long message
    // stretched the toast across the whole viewport.
    script: 'check-web-toast-overflow.mjs',
    name: 'web-toast-overflow (toast max-width missing)',
    mutate(dir) {
      const p = 'www/index.html';
      const src = readIn(dir, p);
      const anchor = ';max-width:min(380px,calc(100vw - 48px));overflow-wrap:anywhere';
      if (!src.includes(anchor)) {
        throw new Error('web-toast-overflow: toast max-width anchor moved - update this case');
      }
      writeIn(dir, p, src.replace(anchor, ''));
    },
    needle: /has no max-width/
  },
  {
    // P418: BadgeElement painted its label with the wrapping DrawText
    // into the fixed-height pill; a long label wraps out of it.
    script: 'check-badge-label-ellipsized.mjs',
    name: 'badge-label-ellipsized (raw label wraps out of the pill)',
    mutate(dir) {
      const p = 'src/ui/controls.cpp';
      const src = readIn(dir, p);
      const fn = src.indexOf('void BadgeElement::RenderCore(RenderCtx& ctx) {');
      const bind = 'const std::wstring shown = EllipsizeToWidth(';
      const at = fn < 0 ? -1 : src.indexOf(bind, fn);
      const drawAt = at < 0 ? -1 : src.indexOf('ctx.DrawTextSingleLine(', at);
      if (at < 0 || drawAt < 0) {
        throw new Error('badge-label-ellipsized: ellipsize block moved - update this case');
      }
      const end = src.indexOf('Align::Center);', drawAt);
      if (end < 0) {
        throw new Error('badge-label-ellipsized: draw tail moved - update this case');
      }
      const raw = [
        'ctx.DrawText(text_, pill, FontToken::Small,',
        '                         warm ? WarmFillText() : ColorFor(ColorToken::Text),',
        '                         ',
      ].join('\n');
      writeIn(dir, p, src.slice(0, at) + raw + src.slice(end));
    },
    needle: /not run through EllipsizeToWidth/
  },
  {
    // P419: LinkElement painted its label at its unbounded natural width
    // with the wrapping DrawText, past the element bounds.
    script: 'check-link-label-ellipsized.mjs',
    name: 'link-label-ellipsized (raw link label drawn at natural width)',
    mutate(dir) {
      const p = 'src/ui/controls.cpp';
      const src = readIn(dir, p);
      const fn = src.indexOf('void LinkElement::RenderCore(RenderCtx& ctx) {');
      const start = fn < 0 ? -1 : src.indexOf('            const Size t = MeasureText(text_, FontToken::Body, kUnboundedWidth);', fn);
      const end = start < 0 ? -1 : src.indexOf('            if (underlined()) {', start);
      if (start < 0 || end < 0) {
        throw new Error('link-label-ellipsized: draw block moved - update this case');
      }
      const raw = [
        '            const Size t = MeasureText(text_, FontToken::Body, kUnboundedWidth);',
        '            ctx.DrawText(text_, Rect{bounds_.x, bounds_.y, t.w, bounds_.h},',
        '                         FontToken::Body, text_color, Align::Start);',
        '            float right = bounds_.x + t.w;',
        '            const Size arrow =',
        '                MeasureText(L"\\u2197", FontToken::Small, kUnboundedWidth);',
        '            if (arrow.w > 0.0f) {',
        '                const float ax = bounds_.x + t.w + kLinkArrowGap;',
        '                ctx.DrawText(L"\\u2197", Rect{ax, bounds_.y, arrow.w, bounds_.h},',
        '                             FontToken::Small, text_color, Align::Start);',
        '                right = ax + arrow.w;',
        '            }',
        '',
      ].join('\n');
      writeIn(dir, p, src.slice(0, start) + raw + src.slice(end));
    },
    needle: /not run through EllipsizeToWidth/
  },
  {
    // P420: Button painted its label with the wrapping DrawText into a
    // rect as wide as the control; a long label wraps out of it.
    script: 'check-button-label-ellipsized.mjs',
    name: 'button-label-ellipsized (raw button label wraps)',
    mutate(dir) {
      const p = 'src/ui/controls.cpp';
      const src = readIn(dir, p);
      const fn = src.indexOf('void Button::RenderCore(RenderCtx& ctx) {');
      const start = fn < 0 ? -1 : src.indexOf('            // P420: same single-line contract as Text::RenderCore - a label', fn);
      const end = start < 0 ? -1 : src.indexOf('            ctx.DrawTextSingleLine(shown, text_rect, FontToken::Body,', start);
      if (start < 0 || end < 0) {
        throw new Error('button-label-ellipsized: draw block moved - update this case');
      }
      const tail = src.indexOf('text_align_);', end);
      if (tail < 0) {
        throw new Error('button-label-ellipsized: draw tail moved - update this case');
      }
      const raw = [
        '            ctx.DrawText(label_, text_rect, FontToken::Body, text_color,',
        '                         ',
      ].join('\n');
      writeIn(dir, p, src.slice(0, start) + raw + src.slice(tail));
    },
    needle: /not run through EllipsizeToWidth/
  },
  {
    // P421: EmptyState painted its message with the wrapping DrawText
    // while MeasureCore measured a single line.
    script: 'check-empty-state-label-ellipsized.mjs',
    name: 'empty-state-label-ellipsized (raw empty-state message wraps)',
    mutate(dir) {
      const p = 'src/ui/controls.cpp';
      const src = readIn(dir, p);
      const fn = src.indexOf('void EmptyState::RenderCore(RenderCtx& ctx) {');
      const start = fn < 0 ? -1 : src.indexOf('            const std::wstring shown = EllipsizeToWidth(', fn);
      if (start < 0) {
        throw new Error('empty-state-label-ellipsized: ellipsize block moved - update this case');
      }
      const tail = src.indexOf('Align::Center);', start);
      if (tail < 0) {
        throw new Error('empty-state-label-ellipsized: draw tail moved - update this case');
      }
      const raw = [
        '            ctx.DrawText(text(), msg, font(), ColorFor(color()), Align::Center);',
        '',
      ].join('\n');
      writeIn(dir, p, src.slice(0, start) + raw + src.slice(tail + 13));
    },
    needle: /not run through EllipsizeToWidth/
  },
  {
    // P422: the table header caption was painted with the wrapping
    // ctx.DrawText, so a narrow column wrapped it out of the header band.
    script: 'check-table-header-ellipsized.mjs',
    name: 'table-header-ellipsized (raw caption drawn unwrapped)',
    mutate(dir) {
      const p = 'src/ui/controls.cpp';
      const src = readIn(dir, p);
      const bind = [
        '                    header_shown_[i] = EllipsizeToWidth(',
        '                        I18n::Instance().T(cols_[i].header), FontToken::Small,',
        '                        header_budget, measure_clamps);',
      ].join('\n');
      if (!src.includes(bind)) {
        throw new Error('table-header-ellipsized: ellipsize bind moved - update this case');
      }
      writeIn(dir, p, src.replace(
        bind,
        '                    header_shown_[i] = I18n::Instance().T(cols_[i].header);'));
    },
    needle: /not ellipsized - a narrow column wraps its caption/  },
  {
    // P274: the Web console fills {N} templates with a hand-written
    // .replace("{0}", ...) chain, and NOTHING checked the chain against the
    // sentence. P264 is the measured defect: `relay_cap_refused` and
    // `rule_cap_refused` were summed into `faults` with no slot, so a WAN
    // connection closed by `max_relays` printed a fault line of five zeros.
    // P272/P273 closed the same hole twice on the NATIVE side; the Web side had
    // no gate at all. This case drops the two capacity fills, which is exactly
    // the P264 shape: the sentence keeps its {5}/{6} slots and prints them as
    // literal text.
    script: 'check-i18n.mjs', name: 'i18n ({N} slots vs fills)',
    mutate(dir) {
      const htmlPath = 'www/index.html';
      const html = readIn(dir, htmlPath);
      const from = '                  .replace("{5}", fmt(num("relay_cap_refused")))\n' +
                   '                  .replace("{6}", fmt(num("rule_cap_refused")));';
      const trimmed = html
        .split(/\r?\n/)
        .join('\n')
        .replace(from, ';');
      if (trimmed === html.split(/\r?\n/).join('\n')) {
        throw new Error('i18n: the pm.faults capacity-fill fixture moved - update this case');
      }
      writeIn(dir, htmlPath, trimmed);
    },
    needle: /\{N\} slot contract/,
  },
  {
    // P274: a translation may carry a DIFFERENT slot set than en. This is the
    // same class P273 covered for native %s templates - one language silently
    // dropping a value the English sentence shows. Shrinking zh-CN's pm.faults
    // to six slots leaves the English console correct and the Chinese one
    // short, which no missing-key or empty-value check can see.
    script: 'check-i18n.mjs', name: 'i18n ({N} slots per language)',
    mutate(dir) {
      const htmlPath = 'www/index.html';
      const html = readIn(dir, htmlPath);
      const from = ',全局中继上限拒绝 {5},单条规则上限拒绝 {6}"';
      const trimmed = html.split(/\r?\n/).join('\n').replace(from, '"');
      if (trimmed === html.split(/\r?\n/).join('\n')) {
        throw new Error('i18n: the zh-CN pm.faults fixture moved - update this case');
      }
      writeIn(dir, htmlPath, trimmed);
    },
    needle: /zh-CN:pm\.faults declares slots/,
  },
  {
    script: 'check-source-hygiene.mjs', name: 'source-hygiene (editor leftover)',
    // batch226: an editor backup in src/ui/pages/ made every text query about
    // the tree answer with stale code (OnIntent appeared 11 times instead of 8).
    // It compiled into nothing, so only a scanning gate can see it.
    mutate(dir) {
      // www/ is always present in the temp tree (the page gates need it), so the
      // leftover lands under a scanned root without needing a new directory.
      writeIn(dir, 'www/batch226-leftover.js.bak',
              '// an editor backup that is not a build input\n');
    },
    needle: /editor\/merge leftover/,
  },
  {
    // P397: a closing brace must end its line. A statement written right after
    // "}" on the same line reads as if it were still inside the block that just
    // closed (four were hiding in src/ and tests/).
    script: 'check-source-hygiene.mjs', name: 'source-hygiene (brace-tail statement)',
    mutate(dir) {
      writeIn(dir, 'src/P397BraceTail.cpp',
              'void f() {\n    if (x) {\n        g();\n    }    if (y) {\n    }\n}\n');
    },
    needle: /follow a closing brace on the same line/,
  },
  {
    // P398: the 500 ms caret timer is the SECOND periodic timer the window
    // runs; it must consult window_occluded() like the 33 ms animation clock,
    // and the headless seam must run the same shared body.
    script: 'check-wm-size-shared-body.mjs', name: 'wm-size-shared-body (caret timer ignores occlusion)',
    mutate(dir) {
      const p = 'src/ui/window.cpp';
      const src = readIn(dir, p);
      const from = '            if (window_occluded()) {\n                // P398';
      if (!src.includes(from)) {
        throw new Error('wm-size-shared-body: the caret occlusion guard moved - update this case');
      }
      writeIn(dir, p, src.replace(from, '            if (false) {\n                // P398'));
    },
    needle: /AdvanceCaretPhase does not consult window_occluded/,
  },
  {
    script: 'check-web-logic.mjs', name: 'web-logic (double submit guard)',
    // The only gate that EXECUTES the page script. The defect below is valid
    // JavaScript and passes every static gate - it can only be seen by
    // driving the code: dropping the in-flight guard lets a double click fire
    // two POSTs, which is the behaviour batch39 was asked to prevent.
    mutate(dir) {
      const htmlPath = 'www/index.html';
      const html = readIn(dir, htmlPath);
      const from = '    if (btn && btn.dataset.busy === "1") return;';
      const swapped = html.replace(from, '    if (false) return;');
      if (swapped === html) throw new Error('web-logic: the noDup guard fixture moved - update this case');
      writeIn(dir, htmlPath, swapped);
    },
    needle: /double submit/,
  },
  {
    script: 'check-web-logic.mjs', name: 'web-logic (stale render ticket)',
    // batch150: beginRender() hands each request a ticket so a late answer
    // from an older request cannot repaint a table. Making every ticket look
    // current is valid JavaScript that passes all static gates - only the
    // executed flow cases can see a deleted rule reappear. Without this case
    // a future edit that weakens those flow assertions would go unnoticed.
    mutate(dir) {
      const htmlPath = 'www/index.html';
      const html = readIn(dir, htmlPath);
      const from = '  return () => renderTicket.get(key) === ticket;';
      const swapped = html.replace(from, '  return () => true;');
      if (swapped === html) throw new Error('web-logic: the render-ticket fixture moved - update this case');
      writeIn(dir, htmlPath, swapped);
    },
    needle: /a late, older response cannot repaint the rate-limit table/,
  },
  {
    script: 'check-web-logic.mjs', name: 'web-logic (shrunken suite)',
    // A suite that can shrink silently is a suite that can reach zero while
    // every run stays green. This case deletes whole registered cases and
    // requires the gate to notice the COUNT, not just the pass/fail of what is
    // left - the two are different properties and only one was covered.
    //
    // P227: deleting ONE case stopped being enough once MIN_CASES grew past
    // the deletion (the shrunken suite still met the floor, so the gate stayed
    // green). The floor is read from the gate itself and the loop removes
    // cases until the suite is BELOW it, which is the property under test.
    mutate(dir) {
      const gatePath = 'scripts/check-web-logic.mjs';
      let gate = readIn(dir, gatePath);
      const floor = Number((gate.match(/const MIN_CASES = (\d+)/) || [])[1] || 0);
      if (!(floor > 0)) {
        throw new Error('web-logic: MIN_CASES not found - update this case');
      }
      // Registered count as the gate itself computes it.
      const registered = (gate.match(/cases\.push\(/g) || []).length;
      const remove = Math.max(1, registered - floor + 1);
      let removed = 0;
      for (let i = 0; i < remove; ++i) {
        const idx = gate.indexOf("cases.push(['");
        if (idx < 0) break;
        const end = gate.indexOf('}]);', idx);
        if (end < 0) break;
        gate = gate.slice(0, idx) + gate.slice(end + 4);
        ++removed;
      }
      if (removed === 0) {
        throw new Error('web-logic: no case could be removed - update this case');
      }
      writeIn(dir, gatePath, gate);
    },
    needle: /MIN_CASES|at least \d+/,
  },
  {
    script: 'check-web-contrast.mjs', name: 'web-contrast (low contrast token)',
    mutate(dir) {
      const html = readIn(dir, 'www/index.html');
      // Make the light theme background identical to its panel so panel vs bg
      // collapses to 1:1 and every surface-separation assertion fails.
      const from = '--bg:#e8ecef;--panel:#ffffff;';
      const to = '--bg:#ffffff;--panel:#ffffff;';
      const swapped = html.replace(from, to);
      if (swapped === html) throw new Error('web-contrast: the light-theme bg fixture moved - update this case');
      writeIn(dir, 'www/index.html', swapped);
    },
        needle: /below the WCAG minimum/,
      },
      {
        // P244: the border token had its own unguarded blind spot - `--line` on
        // `--panel2` was 1.07:1 (light) / 1.14:1 (dark), i.e. the 1px edge of
        // every input, select and toast was invisible. Collapsing it onto the
        // surface it is drawn on must fail FOR THAT REASON, not because some
        // other pair happens to break first.
        script: 'check-web-contrast.mjs', name: 'web-contrast (invisible border token)',
        mutate(dir) {
          const html = readIn(dir, 'www/index.html');
          const from = '--panel2:#d6dae2;--line:#b3c1d6;';
          const to = '--panel2:#d6dae2;--line:#d6dae2;';
          const swapped = html.replace(from, to);
          if (swapped === html) throw new Error('web-contrast: the light-theme line fixture moved - update this case');
          writeIn(dir, 'www/index.html', swapped);
        },
        needle: /--line on --panel2/,
      },
      {
        // P245: badge text paints on a semi-transparent tint composited over
        // the page surface. Asserting the token pair alone read 6.9:1 while
        // the real badge (in #page-settings, over --bg) was 4.24:1. Reverting
        // --warn to the pre-fix value must fail FOR THAT REASON.
        script: 'check-web-contrast.mjs', name: 'web-contrast (badge tint contrast)',
        mutate(dir) {
          const html = readIn(dir, 'www/index.html');
          const from = '--warn:#6d4600;';
          const to = '--warn:#8a5a00;';
          const swapped = html.replace(from, to);
          if (swapped === html) throw new Error('web-contrast: the light-theme warn fixture moved - update this case');
          writeIn(dir, 'www/index.html', swapped);
        },
        needle: /\.badge\.warn color var\(--warn\)/,
      },
      {
        // P805/P809: `.card.warn` is a 1px top border in `--warn`, the cue that
        // marks a tile needing operator action. Collapsing it onto the panel
        // surface must fail FOR THAT REASON (WCAG 1.4.11, 3:1), not because a
        // badge pair breaks first.
        script: 'check-web-contrast.mjs', name: 'web-contrast (warn border vanished)',
        mutate(dir) {
          const html = readIn(dir, 'www/index.html');
          const from = '--warn:#ffb454;--danger:#ff6b6b;';
          const to = '--warn:#1a2233;--danger:#ff6b6b;';
          const swapped = html.replace(from, to);
          if (swapped === html) throw new Error('web-contrast: the dark-theme warn fixture moved - update this case');
          writeIn(dir, 'www/index.html', swapped);
        },
        needle: /--warn on --panel/,
      },
      {
        // P262: limits.h is the single source for every compiled-in budget, so
        // a constant there must be READ by something. `kMaxStatusEntries` sat
        // in the header from the initial snapshot with zero readers - a
        // "budget" nothing enforces, which also makes the header's premise
        // false. Re-introducing exactly that constant must fail FOR THAT
        // REASON (not because some other drift broke first).
        script: 'check-limits-liveness.mjs', name: 'limits-liveness (dead constant)',
        mutate(dir) {
          const p = 'src/core/limits.h';
          const header = readIn(dir, p);
          const from = 'constexpr size_t kMaxDhcpDns = 4;';
          if (!header.includes(from)) {
            throw new Error('limits-liveness: the kMaxDhcpDns anchor moved - update this case');
          }
          writeIn(dir, p, header.replace(
            from, 'constexpr size_t kMaxStatusEntries = 1024;\n    ' + from));
        },
        needle: /kMaxStatusEntries/,
      },
      {
        // P262, the other direction: a constant that WAS live must go red when
        // its last reader disappears. Without this case a gate that only ever
        // flags never-read-from-birth constants would pass while a future edit
        // silently orphaned a live budget.
        script: 'check-limits-liveness.mjs', name: 'limits-liveness (orphaned live constant)',
        mutate(dir) {
          const p = 'src/core/limits.h';
          const header = readIn(dir, p);
          // Pick a constant that is definitely read elsewhere, then strip every
          // reader. kMaxHostnameBytes is enforced at three layers.
          const name = 'kMaxHostnameBytes';
          if (!header.includes(`constexpr size_t ${name} = `)) {
            throw new Error('limits-liveness: the kMaxHostnameBytes anchor moved - update this case');
          }
          const targets = [];
          (function walk(x) {
            for (const e of readdirSync(x, { withFileTypes: true })) {
              const q = join(x, e.name);
              if (e.isDirectory()) walk(q);
              else if (/\.(cpp|h)$/.test(e.name) && !q.endsWith('limits.h')) targets.push(q);
            }
          })(join(dir, 'src'));
          let stripped = 0;
          for (const t of targets) {
            const s = readIn(dir, t.slice(dir.length + 1));
            if (!new RegExp(`\\b${name}\\b`).test(s)) continue;
            writeIn(dir, t.slice(dir.length + 1), s.replace(new RegExp(`\\b${name}\\b`, 'g'), 'kRenamedHostnameCap'));
            stripped += 1;
          }
          if (0 === stripped) {
            throw new Error('limits-liveness: no reader of kMaxHostnameBytes found - the tree layout changed');
          }
        },
        needle: /kMaxHostnameBytes/,
      },
      {
        // P266: the array sweep is the newest of the three shapes and the one
        // that was still uncovered. Stripping the web reads of adapter_ipv4 /
        // adapter_ipv6 must fail FOR THAT REASON - if the pattern ever stops
        // matching, the gate would silently skip every array again.
        script: 'check-stats-surface-coverage.mjs', name: 'stats-surface-coverage (unread array key)',
        mutate(dir) {
          const p = 'www/index.html';
          let html = readIn(dir, p);
          let hits = 0;
          for (const k of ['adapter_ipv4', 'adapter_ipv6']) {
            const re = new RegExp('\\.' + k + '\\b', 'g');
            hits += (html.match(re) || []).length;
            html = html.replace(re, '.__gone__');
          }
          if (0 === hits) {
            throw new Error('stats-surface-coverage: the adapter_ipv4/6 readers moved - update this case');
          }
          writeIn(dir, p, html);
        },
        needle: /adapter_ipv6 \(array\)/,
      },
      {
        // P266: same for the scalar sweep - the branch that P265 added. A gate
        // whose scalar pattern drifted would report OK forever.
        script: 'check-stats-surface-coverage.mjs', name: 'stats-surface-coverage (unread scalar)',
        mutate(dir) {
          // The gate passes if EITHER console reads the key, and P265 added both
          // readers, so the mutation has to strip BOTH sides or it proves nothing.
          // P343 added a THIRD reader (the leases page names a stopped service),
          // and the gate went green again until this list covered it - exactly
          // the drift this case exists to catch.
          for (const p of ['www/index.html', 'src/ui/pages/dashboard.cpp',
                           'src/ui/pages/leases.cpp']) {
            const text = readIn(dir, p);
            const from = '.dhcp_active';
            if (!text.includes(from)) {
              throw new Error('stats-surface-coverage: the dhcp_active reader moved in ' + p + ' - update this case');
            }
            writeIn(dir, p, text.split(from).join('.__unread__'));
          }
        },
        needle: /dhcp_active \(top-level\)/,
      },
      {
        // P269: the dashboard gate compared only the two COMPOSITE totals
        // (`lost`, `faults`). Every other tile reads exactly one counter, so a
        // tile pointing at the wrong field on one console was outside its
        // reach - and all three historical drift bugs (P219/P224/P241) were on
        // single-counter tiles. Swap the Web vrx tile to the tx counter: the
        // gate must fail FOR THE vlan_rx_ TILE, not for some other reason.
        script: 'check-dashboard-parity.mjs', name: 'dashboard-parity (single-counter tile drift)',
        mutate(dir) {
          const p = 'www/index.html';
          const html = readIn(dir, p);
          const from = '{ k: t("dash.vrx"), v: formatDashboardCounter(dashboardPath(s, "stats.rx_vlan_frames")), small: t("dash.tagged") },';
          if (!html.includes(from)) {
            throw new Error('dashboard-parity: the dash.vrx tile moved - update this case');
          }
          writeIn(dir, p, html.replace(from, from.replace('rx_vlan_frames', 'tx_vlan_frames')));
        },
        needle: /vlan_rx_/
      },
      {
        // P354: the gate must fail when ONE side's ladder is shorter. Drop the
        // GiB/TiB entries from the native kUnits[] - exactly the shape that let
        // "1024.0 MiB/s" coexist with "1.0 GiB/s".
        script: 'check-unit-ladder-parity.mjs',
        name: 'unit-ladder-parity (native ladder truncated)',
        mutate(dir) {
          const p = 'src/ui/format.cpp';
          const src = readIn(dir, p);
          const from = 'L"B", L"KiB", L"MiB", L"GiB", L"TiB"}';
          if (!src.includes(from)) {
            throw new Error('unit-ladder-parity: the kUnits[] initialiser moved - update this case');
          }
          writeIn(dir, p, src.replace(from, 'L"B", L"KiB", L"MiB"}'));
        },
        needle: /the Web console has "GiB" but the native ladder does not/,
      },
      {
        // P367: the clock hour cap must match on both consoles. Changing only
        // the Web side is exactly the drift that produced 8760:00:00 there.
        script: 'check-unit-ladder-parity.mjs',
        name: 'unit-ladder-parity (clock hour cap drift)',
        mutate(dir) {
          const p = 'www/index.html';
          const src = readIn(dir, p);
          const from = 'const h = Math.min(99, Math.floor(s / 3600));';
          if (!src.includes(from)) {
            throw new Error('unit-ladder-parity: the Web clock cap moved - update this case');
          }
          writeIn(dir, p, src.replace(from, 'const h = Math.min(98, Math.floor(s / 3600));'));
        },
        needle: /clock hour cap differs: native 99 vs Web 98/,
      },
      {
        // P369: a numeric setting is bounded twice - ValidateConfig decides,
        // and the Web form's min/max gives the field-level error. Lowering the
        // form's max below the native one is the drift that makes a legal
        // value unenterable.
        script: 'check-config-bounds-parity.mjs',
        name: 'config-bounds-parity (form max below ValidateConfig)',
        mutate(dir) {
          const p = 'www/index.html';
          const src = readIn(dir, p);
          // ipv6.ra_lifetime_s has NO ph key, so this mutation reaches only the
          // bound comparison. Using a field WITH a hint would fail on the hint
          // rule first and the selftest would report "failed but not for this
          // rule" - which is what happened when this case used portmap.max_relays.
          const from = 'min: 1, max: 65535 }';
          if (!src.includes(from)) {
            throw new Error('config-bounds-parity: the ipv6.ra_lifetime_s field moved - update this case');
          }
          writeIn(dir, p, src.replace(from, 'min: 1, max: 65534 }'));
        },
        needle: /ipv6.ra_lifetime_s: max 65534 in the Web form vs 65535/,
      },
      {
        // P371: set.desc.autostart once carried set.desc.theme's sentence
        // verbatim ("Appearance only; the service is unaffected") - a
        // functional switch described as a cosmetic one.
        script: 'check-desc-copy-paste.mjs',
        name: 'desc-copy-paste (autostart reuses the theme hint)',
        mutate(dir) {
          const p = 'www/index.html';
          const src = readIn(dir, p);
          const from = '"set.desc.autostart":"Start this app in the background when you sign in to Windows."';
          if (!src.includes(from)) {
            throw new Error('desc-copy-paste: the en autostart hint moved - update this case');
          }
          writeIn(dir, p, src.replace(from,
            '"set.desc.autostart":"Switches the light/dark look. Appearance only; the service is unaffected."'));
        },
        needle: /set\.desc\.theme == set\.desc\.autostart carry the SAME help text/,
      },
      {
        // P373: RFC 9110 15.5.6 wants every supported method in a 405's Allow
        // header, and 9.3.2 makes HEAD implicit wherever GET is served. A raw
        // route-table join omits it, so a client that trusts the header skips
        // a method the server actually answers.
        script: 'check-allow-header-completeness.mjs',
        name: 'allow-header-completeness (HEAD dropped from Allow)',
        mutate(dir) {
          const p = 'src/web/http_server.cpp';
          const src = readIn(dir, p);
          const from = 'if (0 != allow_set.count("GET")) {';
          if (!src.includes(from)) {
            throw new Error('allow-header-completeness: the GET guard moved - update this case');
          }
          writeIn(dir, p, src.replace(from, 'if (false) {'));
        },
        needle: /the 405 builder never tests for a GET route/,
      },
      {
        // P374: a client that withholds its body until it sees 100 (Continue)
        // deadlocks against a server that goes straight into the body read.
        // The write must stay reachable, not merely present in the source.
        script: 'check-expect-continue.mjs',
        name: 'expect-continue (interim response gated off)',
        mutate(dir) {
          const p = 'src/web/http_server.cpp';
          const src = readIn(dir, p);
          const from = 'if (wants_continue) {';
          if (!src.includes(from)) {
            throw new Error('expect-continue: the wants_continue guard moved - update this case');
          }
          writeIn(dir, p, src.replace(from, 'if (false) {'));
        },
        needle: /the 100 \(Continue\) write is not reachable/,
      },
      {
        // P375: RFC 9112 3.2 requires 400 for an HTTP/1.1 request with no Host.
        // Dropping the empty-value half leaves "Host: " (a present field
        // naming no authority) served as if it were valid.
        script: 'check-host-header-required.mjs',
        name: 'host-header-required (empty Host accepted)',
        mutate(dir) {
          const p = 'src/web/http_server.cpp';
          const src = readIn(dir, p);
          const from = 'if (out.headers.end() == host_it || host_it->second.empty()) {';
          if (!src.includes(from)) {
            throw new Error('host-header-required: the Host guard moved - update this case');
          }
          writeIn(dir, p, src.replace(from, 'if (out.headers.end() == host_it) {'));
        },
        needle: /the Host check does not cover an EMPTY value/,
      },
      {
        // P376: the two ways to get the control-byte scan wrong are opposite -
        // rejecting HTAB breaks legal values, forgetting DEL lets a control
        // byte through. The mutation picks the under-strict side.
        script: 'check-header-value-controls.mjs',
        name: 'header-value-controls (DEL accepted)',
        mutate(dir) {
          const p = 'src/web/http_server.cpp';
          const src = readIn(dir, p);
          const from = `                        if (0x7f == u) {  // DEL is a control byte too
                            error = "control byte in header value";
                            return false;
                        }
`;
          if (!src.includes(from)) {
            throw new Error('header-value-controls: the DEL branch moved - update this case');
          }
          writeIn(dir, p, src.replace(from, ''));
        },
        needle: /the scan does not reject DEL/,
      },
      {
        // P377: %00 decodes back into a NUL the raw-request scan cannot see.
        // Dropping the decoded-path check leaves the path reaching the file
        // layer with an embedded NUL.
        script: 'check-decoded-component-controls.mjs',
        name: 'decoded-component-controls (path unvalidated)',
        mutate(dir) {
          const p = 'src/web/http_server.cpp';
          const src = readIn(dir, p);
          const from = `            if (HasDecodedControlByte(decoded_path)) {
                error = "control byte in path";
                return false;
            }
`;
          if (!src.includes(from)) {
            throw new Error('decoded-component-controls: the path guard moved - update this case');
          }
          writeIn(dir, p, src.replace(from, ''));
        },
        needle: /the decoded PATH is never checked/,
      },
      {
        // P403: a repeated query key is silently last-wins. The DELETE routes
        // read their target from request.query, so ?id=A&id=B removed one rule
        // while a first-wins proxy would expect the other.
        script: 'check-decoded-component-controls.mjs',
        name: 'decoded-component-controls (duplicate query key last-wins)',
        mutate(dir) {
          const p = 'src/web/http_server.cpp';
          const src = readIn(dir, p);
          const from = [
            '                        if (out.query.end() != out.query.find(key)) {',
            '                            error = "duplicate query parameter";',
            '                            return false;',
            '                        }',
            '',
          ].join('\n');
          if (!src.includes(from)) {
            throw new Error('decoded-component-controls: the query duplicate guard moved - update this case');
          }
          writeIn(dir, p, src.replace(from, ''));
        },
        needle: /a repeated query key is silently resolved to its last value/,
      },
      {
        // P378: a raw 0x01 in a JSON string was pushed straight into the value.
        // The over-strict reverse (rejecting >= 0x80) breaks every UTF-8 value,
        // so the mutation picks the under-strict side.
        script: 'check-json-string-controls.mjs',
        name: 'json-string-controls (raw control accepted)',
        mutate(dir) {
          const p = 'src/web/web_api.cpp';
          const src = readIn(dir, p);
          const from = `                const unsigned char byte = static_cast<unsigned char>(c);
                if (byte < 0x20) {
                    return false;
                }
`;
          if (!src.includes(from)) {
            throw new Error('json-string-controls: the control guard moved - update this case');
          }
          writeIn(dir, p, src.replace(from, ''));
        },
        needle: /the unescaped-byte pass-through has no control-byte guard/,
      },

      {
        // P379: the key lookup scanned string VALUES, so a decoy key inside
        // another field's text was read instead of the real one.
        script: 'check-json-key-scanner.mjs',
        name: 'json-key-scanner (reader bypasses scanner)',
        mutate(dir) {
          const p = 'src/web/web_api.cpp';
          const src = readIn(dir, p);
          const from = 'const size_t at = FindJsonKeyOutsideStrings(body, needle);';
          if (!src.includes(from)) {
            throw new Error('json-key-scanner: the scanner call moved - update this case');
          }
          writeIn(dir, p, src.replace(from, 'const size_t at = body.find(needle);'));
        },
        needle: /does not use FindJsonKeyOutsideStrings/,
      },
      {
        // P393: the scanner accepted a literal whose text equals the key even
        // when a VALUE (not a key) sits at that position. /api/autostart then
        // latched onto a later field's colon and invoked the setter for a
        // field the caller never sent.
        script: 'check-json-key-scanner.mjs',
        name: 'json-key-scanner (colon not required after literal)',
        mutate(dir) {
          const p = 'src/web/web_api.cpp';
          const src = readIn(dir, p);
          const from = `                    if (1 == depth && i >= from &&
                        0 == body.compare(i, needle.size(), needle) &&
                        j < body.size() && '"' == body[j] &&
                        j + 1 == i + needle.size()) {
                        size_t after = j + 1;
                        while (after < body.size() &&
                               IsJsonWhitespace(body[after])) {
                            ++after;
                        }
                        if (after < body.size() && ':' == body[after]) {
                            return i;
                        }
                    }`;
          if (!src.includes(from)) {
            throw new Error('json-key-scanner: the key-match block moved - update this case');
          }
          writeIn(dir, p, src.replace(from,
            `                    if (0 == body.compare(i, needle.size(), needle)) {
                        return i;
                    }`));
        },
        needle: /does not require a colon after the matching literal/,
      },
      {
        // P394: the scanner matched a key nested inside another object or an
        // array element. Every JsonGet* call site names a FLAT field, so a
        // nested match is a field the caller never sent at the level the
        // route reads - {"outer":{"enabled":true}} drove the setter.
        script: 'check-json-key-scanner.mjs',
        name: 'json-key-scanner (nested key matches)',
        mutate(dir) {
          const p = 'src/web/web_api.cpp';
          const src = readIn(dir, p);
          const from = '                    if (1 == depth && i >= from &&';
          if (!src.includes(from)) {
            throw new Error('json-key-scanner: the depth guard moved - update this case');
          }
          writeIn(dir, p, src.replace(from, '                    if (i >= from &&'));
        },
        needle: /does not require depth 1 for a match/,
      },
      {
        // P399: the autostart boolean parse must require a token boundary after
        // "true"/"false" - a prefix compare accepted {"enabled":truex} and drove
        // the setter for a malformed request.
        script: 'check-json-key-scanner.mjs',
        name: 'json-key-scanner (boolean prefix match)',
        mutate(dir) {
          const p = 'src/web/web_api.cpp';
          const src = readIn(dir, p);
          const from = `                    if (!token_ok ||
                        (v < request.body.size() &&
                         !IsJsonWhitespace(request.body[v]) &&
                         ',' != request.body[v] && '}' != request.body[v] &&
                         ']' != request.body[v])) {`;
          if (!src.includes(from)) {
            throw new Error('json-key-scanner: the boolean boundary check moved - update this case');
          }
          writeIn(dir, p, src.replace(from, `                    if (!token_ok) {`));
        },
        needle: /autostart boolean parse accepts a prefix match/,
      },
      {
        // P400: JsonGetNumber must refuse a leading zero (RFC 8259 6). A
        // prefix read of "012" as 12 created a rule carrying a value the
        // caller never wrote.
        script: 'check-json-key-scanner.mjs',
        name: 'json-key-scanner (leading zero in number)',
        mutate(dir) {
          const p = 'src/web/web_api.cpp';
          const src = readIn(dir, p);
          const from = "            if (stop - start > 1 && '0' == body[start]) return false;";
          if (!src.includes(from)) {
            throw new Error('json-key-scanner: the leading-zero guard moved - update this case');
          }
          writeIn(dir, p, src.replace(from, '            /* leading-zero guard removed */'));
        },
        needle: /JsonGetNumber does not refuse a leading zero/,
      },
      {
        // P401: a PRESENT but unparseable field must be refused, not silently
        // read as "absent" and replaced by the default / an empty value.
        script: 'check-json-key-scanner.mjs',
        name: 'json-key-scanner (proto presence guard)',
        mutate(dir) {
          const p = 'src/web/web_api.cpp';
          const src = readIn(dir, p);
          const from = 'if (proto_present && !proto_ok) {';
          if (!src.includes(from)) {
            throw new Error('json-key-scanner: the proto presence guard moved - update this case');
          }
          writeIn(dir, p, src.replace(from, 'if (false && proto_present && !proto_ok) {'));
        },
        needle: /must refuse a present-but-unparseable proto/,
      },
      {
        // P401 same-shape sibling: the v4 and v6 optional hostname probes.
        script: 'check-json-key-scanner.mjs',
        name: 'json-key-scanner (v6 hostname presence guard)',
        mutate(dir) {
          const p = 'src/web/web_api.cpp';
          const src = readIn(dir, p);
          const from = 'if (v6_host_present &&';
          if (!src.includes(from)) {
            throw new Error('json-key-scanner: the v6 hostname guard moved - update this case');
          }
          writeIn(dir, p, src.replace(from, 'if (false && v6_host_present &&'));
        },
        needle: /dhcp v6 binding route accepts a present-but-unparseable hostname/,
      },
      {
        // P402: the autostart colon gap must go through IsJsonWhitespace, not a
        // SP/TAB-only loop - otherwise a pretty-printed body is refused.
        script: 'check-json-key-scanner.mjs',
        name: 'json-key-scanner (autostart colon gap whitespace)',
        mutate(dir) {
          const p = 'src/web/web_api.cpp';
          const src = readIn(dir, p);
          const from = [
            '                    while (v < request.body.size() &&',
            '                           IsJsonWhitespace(request.body[v])) {',
            '                        ++v;',
            '                    }',
          ].join('\n');
          if (!src.includes(from)) {
            throw new Error('json-key-scanner: the autostart colon whitespace loop moved - update this case');
          }
          const to = [
            '                    while (v < request.body.size() &&',
            "                           (request.body[v] == ' ' ||",
            "                            request.body[v] == '\\t')) {",
            '                        ++v;',
            '                    }',
          ].join('\n');
          writeIn(dir, p, src.replace(from, to));
        },
        needle: /autostart colon gap uses a hand-rolled SP\/TAB loop/,
      },
      {
        // P370: the placeholder hint is a third copy of the range. Widening
        // only the hint tells the operator a value is allowed when the field
        // will refuse it before a request is sent.
        script: 'check-config-bounds-parity.mjs',
        name: 'config-bounds-parity (hint widened past the field)',
        mutate(dir) {
          const p = 'www/index.html';
          const src = readIn(dir, p);
          const from = '"set.ph.workers":"1-8"';
          if (!src.includes(from)) {
            throw new Error('config-bounds-parity: the set.ph.workers hint moved - update this case');
          }
          writeIn(dir, p, src.replace(from, '"set.ph.workers":"1-9"'));
        },
        needle: /set\.ph\.workers \("1-9"\) advertises \[1, 9\] but perf\.workers accepts \[1, 8\]/,
      },
      {
        // P356: the gate must fail when a localized value is written only in a
        // Build() body. Delete the refresh-path line and expect the About page's
        // memory row to be named.
        script: 'check-localized-value-refresh.mjs',
        name: 'localized-value-refresh (build-only value)',
        mutate(dir) {
          const p = 'src/ui/pages/about.cpp';
          const src = readIn(dir, p);
          const from =
            'if (memory_.value != nullptr) {\n' +
            '                    memory_.value->SetText(i18n.T(Str::AboutMemoryManaged));\n' +
            '                }\n';
          if (!src.includes(from)) {
            throw new Error('localized-value-refresh: the memory refresh block moved - update this case');
          }
          writeIn(dir, p, src.replace(from, ''));
        },
        needle: /Str::AboutMemoryManaged is written only inside Build\(\)/,
      },
      {
        // P360: an animator whose START path stops consulting the system
        // preference keeps spinning the frame clock with animations off.
        script: 'check-reduced-motion-coverage.mjs',
        name: 'reduced-motion-coverage (unguarded frame request)',
        mutate(dir) {
          const p = 'src/ui/controls.cpp';
          const src = readIn(dir, p);
          const from = '            if (!pulsing_ || !AnimationsEnabled()) {\n';
          if (!src.includes(from)) {
            throw new Error('reduced-motion-coverage: the SetPulsing guard moved - update this case');
          }
          writeIn(dir, p, src.replace(from, '            if (!pulsing_) {\n'));
        },
        needle: /StatusDotElement::SetPulsing requests an animation frame/,
      },
      {
        // P395: the preference body must SWEEP the tree and repaint when
        // animations turn OFF, not just flip the flag - a mid-flight session
        // has fractional progress values that the start-path collapses cannot
        // touch (a semi-transparent status dot, a half-open dialog).
        script: 'check-reduced-motion-coverage.mjs',
        name: 'reduced-motion-coverage (OFF branch does not sweep)',
        mutate(dir) {
          const p = 'src/ui/window.cpp';
          const src = readIn(dir, p);
          const from = '                if (root_ != nullptr && SettleAnimations(root_)) {';
          if (!src.includes(from)) {
            throw new Error('reduced-motion-coverage: the settle sweep moved - update this case');
          }
          writeIn(dir, p, src.replace(from,
            '                if (false && root_ != nullptr && SettleAnimations(root_)) {'));
        },
        needle: /OFF branch does not sweep the tree AND repaint/,
      },
      {
        // P395: one animator that overrides HasActiveAnimation without a settle
        // is the missed-subtree shape - the sweep walks past it and it stays
        // frozen for the rest of the session.
        script: 'check-reduced-motion-coverage.mjs',
        name: 'reduced-motion-coverage (animator without settle)',
        mutate(dir) {
          const p = 'src/ui/controls.cpp';
          let src = readIn(dir, p);
          const a = src.indexOf('        bool ToastHost::SettleAnimation() noexcept {');
          const b = src.indexOf('        // --- Sidebar', a);
          if (a < 0 || b < 0) {
            throw new Error('reduced-motion-coverage: ToastHost::SettleAnimation moved - update this case');
          }
          writeIn(dir, p, src.slice(0, a) + src.slice(b));
        },
        needle: /override HasActiveAnimation but do not implement SettleAnimation/,
      },
      {
        // P396: the settle sweep must not copy the frame walk's visible prune.
        // Router keeps every page host mounted and only flips visibility, so a
        // hidden dashboard still holds a pulsing dot that would stay frozen.
        script: 'check-reduced-motion-coverage.mjs',
        name: 'reduced-motion-coverage (settle sweep prunes hidden)',
        mutate(dir) {
          const p = 'src/ui/window.cpp';
          const src = readIn(dir, p);
          const from = `            if (node == nullptr) {
                return false;
            }
            bool moved = node->SettleAnimation();`;
          if (!src.includes(from)) {
            throw new Error('reduced-motion-coverage: the settle body moved - update this case');
          }
          writeIn(dir, p, src.replace(from, `            if (node == nullptr || !node->visible) {
                return false;
            }
            bool moved = node->SettleAnimation();`));
        },
        needle: /SettleAnimations prunes on visibility/,
      },
      {
        // P270: the native portmap status line lost its standalone fault
        // branch, so a relay that swallowed failures WITHOUT failing a bind
        // said "forwarding is live" on the desktop page. The gate compares the
        // ordered branch conditions; disabling the native `faults > 0` branch
        // must fail FOR THAT REASON (the branch sequence, not a parse error).
        script: 'check-portmap-status-parity.mjs', name: 'portmap-status-parity (native fault branch removed)',
        mutate(dir) {
          const p = 'src/ui/pages/portmap.cpp';
          const text = readIn(dir, p);
          const from = text.indexOf("if (faults > 0) {");
          if (from < 0) {
            throw new Error('portmap-status-parity: the native fault branch moved - update this case');
          }
          // Disable the branch in place; keep the file EOL untouched.
          writeIn(dir, p,
            text.slice(0, from) + "if (false) {" + text.slice(from + "if (faults > 0) {".length));
        },
        needle: /status-line branches differ/
      },
      {
        // P275: the native leases page stopped testing the PAUSED flag, so a
        // blocked writer (which never increments persist_failures) rendered as
        // healthy on the desktop while the browser warned. The first version of
        // this gate stayed GREEN on exactly this mutation because the field name
        // survived in the declaration; the gate now requires the flag to reach
        // an if/else-if condition, directly or through a bool local.
        script: 'check-persistence-paused-parity.mjs', name: 'persistence-paused-parity (leases branch ignores pause)',
        mutate(dir) {
          const p = 'src/ui/pages/leases.cpp';
          const text = readIn(dir, p);
          const from = '} else if (persist_hits > 0 || persist_paused) {';
          if (!text.includes(from)) {
            throw new Error('persistence-paused-parity: the leases persist branch moved - update this case');
          }
          writeIn(dir, p, text.replace(from, '} else if (persist_hits > 0) {'));
        },
        needle: /never reaches an if\/else-if condition/,
      },
      {
        // P275: the publisher stops copying the real state into the snapshot, so
        // the field exists but stays at its default and every native page reads
        // "not paused" forever.
        script: 'check-persistence-paused-parity.mjs', name: 'persistence-paused-parity (controller stops publishing)',
        mutate(dir) {
          const p = 'src/ui/controller.cpp';
          const text = readIn(dir, p);
          const lines = text.split(/\r?\n/);
          const at = lines.findIndex((l) => l.includes('snapshot->rules_persist_paused'));
          if (at < 0) {
            throw new Error('persistence-paused-parity: the controller publish line moved - update this case');
          }
          lines.splice(at, 1);
          writeIn(dir, p, lines.join(text.includes('\r\n') ? '\r\n' : '\n'));
        },
        needle: /controller\.cpp never publishes "rules_persist_paused"/,
      },
      {
        // P276: a NEW unread key appears on a GET route. The gate must name it
        // rather than reporting OK - route_key_consumption is the only gate that
        // looks outside /api/status, so a silent pass here leaves every other
        // route unpoliced.
        script: 'check-route-key-consumption.mjs', name: 'route-key-consumption (unread key published)',
        mutate(dir) {
          const p = 'src/web/web_api.cpp';
          const text = readIn(dir, p);
          const from = '<< "\\",\\"iaid\\":" << lease.iaid';
          if (!text.includes(from)) {
            throw new Error('route-key-consumption: the dhcp6 lease key block moved - update this case');
          }
          writeIn(dir, p, text.replace(from,
            '<< "\\",\\"iaid\\":" << lease.iaid << ",\\"iaid_probe\\":" << lease.iaid'));
        },
        needle: /iaid_probe/,
      },
      {
        // P276: the exemption list rots into a blanket pass when an entry no
        // longer names a published key.
        script: 'check-route-key-consumption.mjs', name: 'route-key-consumption (stale exemption)',
        mutate(dir) {
          const p = 'scripts/check-route-key-consumption.mjs';
          const text = readIn(dir, p);
          const from = "  ['attempt_id', 'request half of the apply-status pair; the client completes on completed_id'],";
          if (!text.includes(from)) {
            throw new Error('route-key-consumption: the ALLOWED list shape moved - update this case');
          }
          writeIn(dir, p, text.replace(from,
            from + "\n  ['ghost_probe_key', 'stale exemption'],"));
        },
        needle: /ghost_probe_key/,
      },
      {
        // P312: the three-part contract gate must go red when a field is dropped
        // from ONE of the three parts. Equals is chosen because its absence is
        // the silent one: the edit simply never marks the form dirty, so Save
        // stays disabled and nothing else in the suite notices.
        script: 'check-settings-draft-coverage.mjs',
        name: 'settings-draft-coverage (field dropped from Equals)',
        mutate(dir) {
          const p = 'src/ui/pages/settings.cpp';
          const text = readIn(dir, p);
          const from = 'gateway_mac == other.gateway_mac &&';
          if (!text.includes(from)) {
            throw new Error('settings-draft-coverage: the Equals anchor moved - ' +
                            'update this case');
          }
          writeIn(dir, p, text.replace(from, ''));
        },
        needle: /Equals never compares "gateway_mac"/,
      },
      {
        // P313: the row-comparison gate must go red when a struct field is
        // dropped from its Same*Rows. This case reproduces P310 exactly - the
        // actual defect that shipped - rather than a synthetic one.
        script: 'check-row-compare-coverage.mjs',
        name: 'row-compare-coverage (iaid dropped, the P310 defect)',
        mutate(dir) {
          const p = 'src/ui/pages/leases.cpp';
          const text = readIn(dir, p);
          const from = 'if (x.duid != y.duid || x.iaid != y.iaid || x.ip != y.ip ||';
          if (!text.includes(from)) {
            throw new Error('row-compare-coverage: the SameLease6Rows anchor moved - ' +
                            'update this case');
          }
          writeIn(dir, p, text.replace(from, 'if (x.duid != y.duid || x.ip != y.ip ||'));
        },
        needle: /SameLease6Rows never compares "iaid"/,
      },
      {
        // P320: the dead-key gate must go red for a NEW dead key. This
        // reproduces the P319 shape - WizardSaved stayed in the enum after its
        // only caller was deleted - by declaring a key nothing reads. The
        // baseline file is generated by the gate itself in setup(), exactly as
        // the committed one was.
        script: 'check-dead-i18n-keys.mjs',
        name: 'dead-i18n-keys (key declared but never read)',
        setup(dir) {
          execFileSync(node, [join(repo, 'scripts', 'check-dead-i18n-keys.mjs'),
                              dir, '--update'],
                       { encoding: 'utf8', stdio: 'pipe', cwd: dir });
        },
        mutate(dir) {
          const p = 'src/ui/i18n.h';
          const text = readIn(dir, p);
          const from = 'CommonSaved,';
          if (!text.includes(from)) {
            throw new Error('dead-i18n-keys: the CommonSaved anchor moved - ' +
                            'update this case');
          }
          writeIn(dir, p, text.replace(from, 'CommonSaved,\n    P320ProbeDeadKey,'));
        },
        needle: /P320ProbeDeadKey/,
      },
      {
        // P323: the gate must go red when one of the two classifiers stops
        // knowing a phrase the dataplane emits. This reproduces the shipped
        // defect - the wizard knew both phrases, the banner knew one - by
        // removing the second phrase from the wizard (the other side of the
        // same divergence).
        script: 'check-adapter-phrase-parity.mjs',
        name: 'adapter-phrase-parity (phrase dropped from one classifier)',
        mutate(dir) {
          const p = 'src/ui/app.cpp';
          const text = readIn(dir, p);
          const from = 'lower.find("adapter matching is ambiguous")';
          if (!text.includes(from)) {
            throw new Error('adapter-phrase-parity: the wizard anchor moved - ' +
                            'update this case');
          }
          writeIn(dir, p, text.replace(from, 'lower.find("never emitted phrase")'));
        },
        needle: /does not know the phrase "adapter matching is ambiguous"/,
      },
      {
        // P325: the gate must go red when the combined stop-persist verdict
        // stops being the OR of the split ones. Reproduces the exact drift the
        // gate exists to catch: someone writes the combined flag from the v4
        // half alone, and the Web leases page then attributes a v6 loss to v4.
        script: 'check-stop-persist-split-parity.mjs',
        name: 'stop-persist-split (combined flag drops a family)',
        mutate(dir) {
          const p = 'src/runtime/dataplane.cpp';
          const text = readIn(dir, p);
          const from = `stop_persist_failed_.store(lease4_persist_failed ||
                                               lease6_persist_failed);`;
          if (!text.includes(from)) {
            throw new Error('stop-persist-split: the combined store anchor ' +
                            'moved - update this case');
          }
          writeIn(dir, p,
                  text.replace(from, 'stop_persist_failed_.store(lease4_persist_failed);'));
        },
        needle: /no longer the OR of the two/,
      },
      {
        // P278: .opencode/ is local runtime state and is not under git, so a
        // fresh checkout has no memory files and the gate could only ever
        // report them missing. Without this case the gate's RULES (control
        // bytes, line endings, UTF-8, swallowed letters) were exercised by
        // nothing in CI; a repo-root projection alone would only prove the
        // clean path. The fixture lives in this temp tree, is built by setup()
        // and uses only synthetic text.
        script: 'check-memory-integrity.mjs', name: 'memory-integrity (control byte)',
        setup: makeMemoryFixture,
        mutate(dir) {
          mutateMemoryBytes(dir, 'process.md', (buf) => insertBeforeEol(buf, 0x08));
        },
        needle: /BS \(from \\b\)/,
      },
      {
        // P274: a lone 0x0A was never counted, so a file with mixed endings
        // passed while the OK line still said "clean CRLF".
        script: 'check-memory-integrity.mjs', name: 'memory-integrity (bare LF)',
        setup: makeMemoryFixture,
        mutate(dir) {
          mutateMemoryBytes(dir, 'process.md', dropCrOfFirstEol);
        },
        needle: /bare LF/,
      },
      {
        script: 'check-memory-integrity.mjs', name: 'memory-integrity (stray CR)',
        setup: makeMemoryFixture,
        mutate(dir) {
          mutateMemoryBytes(dir, 'process.md', (buf) => {
            const at = firstCrlf(buf);
            if (at < 0) throw new Error('memory fixture: no CRLF found - the fixture shape broke');
            const out = Buffer.alloc(buf.length - 1);
            buf.copy(out, 0, 0, at + 1);
            buf.copy(out, at + 1, at + 2);
            return out;
          });
        },
        needle: /stray CR/,
      },
      {
        script: 'check-memory-integrity.mjs', name: 'memory-integrity (invalid UTF-8)',
        setup: makeMemoryFixture,
        mutate(dir) {
          mutateMemoryBytes(dir, 'process.md', (buf) => insertBeforeEol(buf, 0xFF));
        },
        needle: /invalid UTF-8/,
      },
      {
        // The P256 damage: `\b` expanded to 0x08 AND ate the following
        // letter, so the line reads "ridge_error" - a typo, not corruption.
        script: 'check-memory-integrity.mjs', name: 'memory-integrity (swallowed letter)',
        setup: makeMemoryFixture,
        mutate(dir) {
          mutateMemoryBytes(dir, 'process.md', (buf) =>
            Buffer.concat([buf, Buffer.from('ridge_error\r\n', 'utf8')]));
        },
        needle: /ridge_error/,
      },
      {
        // BUG2: the gate used prose.indexOf(frag), which stops at the FIRST
        // occurrence. "bridge_error and ridge_error" hides one damaged word
        // inside another ("bridge_error" contains "ridge_error"), so the first
        // match is dismissed by the identifier-prefix rule and the real second
        // damage is never seen - the gate stayed green on a line with two
        // corruptions. Walking every occurrence makes the second one red.
        script: 'check-memory-integrity.mjs', name: 'memory-integrity (two swallowed letters on one line)',
        setup: makeMemoryFixture,
        mutate(dir) {
          mutateMemoryBytes(dir, 'process.md', (buf) =>
            Buffer.concat([buf, Buffer.from('bridge_error and ridge_error\r\n', 'utf8')]));
        },
        needle: /ridge_error/,
      },
      {
        // Missing files must stay a FAILURE, never a skip: W1 requires all
        // four. A projection fix that turned missing into a warning would make
        // this case red, which is the point.
        script: 'check-memory-integrity.mjs', name: 'memory-integrity (missing file)',
        setup: makeMemoryFixture,
        mutate(dir) { rmSync(memoryPath(dir, 'plan.md')); },
        needle: /plan\.md: missing/,
      },
      {
        script: 'check-memory-integrity.mjs', name: 'memory-integrity (unreadable file)',
        setup: makeMemoryFixture,
        mutate(dir) {
          const p = memoryPath(dir, 'process.md');
          rmSync(p);
          mkdirSync(p);
        },
        needle: /process\.md: cannot read/,
      },
      {
        // P387: the WM_SIZE case stopped calling the shared body. A headless
        // test cannot deliver a real WM_SIZE, so nothing else notices - the
        // hand-minimize path would silently stop reading wparam again.
        script: 'check-wm-size-shared-body.mjs', name: 'wm-size-shared-body (case bypassed)',
        mutate(dir) {
          const p = 'src/ui/window.cpp';
          const text = readIn(dir, p);
          const from = '                    HandleSizeMessage(static_cast<UINT>(wparam));\n';
          if (!text.includes(from)) {
            throw new Error('wm-size-shared-body: the WM_SIZE call moved - update this case');
          }
          writeIn(dir, p, text.replace(from, ''));
        },
        needle: /WM_SIZE case does not call HandleSizeMessage/,
      },
      {
        // P387: the seam re-implemented the decision instead of delegating.
        // This is the shape that let both v2 and v3 survive during development.
        script: 'check-wm-size-shared-body.mjs', name: 'wm-size-shared-body (seam re-derives)',
        mutate(dir) {
          const p = 'src/ui/window.cpp';
          const text = readIn(dir, p);
          const from = '            HandleSizeMessage(size_kind);\n';
          if (!text.includes(from)) {
            throw new Error('wm-size-shared-body: the seam call moved - update this case');
          }
          writeIn(dir, p, text.replace(from,
            '            SetMinimizedForTest(size_kind == SIZE_MINIMIZED);\n'));
        },
        needle: /SendSizeForTest does not call HandleSizeMessage/,
      },
      {
        // P388: a second launch restores the window through kActivateMessage,
        // which is a private WndProc case. Bypassing the shared restore body
        // there leaves hidden_to_tray_ stale and the clock dead - and no
        // headless test can reach it.
        script: 'check-wm-size-shared-body.mjs', name: 'wm-size-shared-body (activation bypasses restore)',
        mutate(dir) {
          const p = 'src/ui/window.cpp';
          const text = readIn(dir, p);
          const from = `                    RestoreFromTray();
                    ::SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0,`;
          if (!text.includes(from)) {
            throw new Error('wm-size-shared-body: the activation restore call moved - update this case');
          }
          writeIn(dir, p, text.replace(from,
            `                    ::ShowWindow(hwnd, SW_SHOW);
                    ::SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0,`));
        },
        needle: /kActivateMessage case bypasses RestoreFromTray/,
      },
      {
        // P388: a tray callback calling ShowWindow directly would skip both
        // the occlusion flag and the clock suspension.
        script: 'check-wm-size-shared-body.mjs', name: 'wm-size-shared-body (tray callback hides raw)',
        mutate(dir) {
          const p = 'src/ui/window.cpp';
          const text = readIn(dir, p);
          const from = '                [this] { ApplyTrayHidden(); },';
          if (!text.includes(from)) {
            throw new Error('wm-size-shared-body: the tray hide callback moved - update this case');
          }
          writeIn(dir, p, text.replace(from,
            '                [this] { ::ShowWindow(hwnd_, SW_HIDE); ApplyTrayHidden(); },'));
        },
        needle: /tray callbacks call ShowWindow directly/,
      },
      {
        // P389: the --minimized launch is headless-impossible to drive (needs a
        // real HWND), so nothing else can tell the Create branch stopped using
        // the shared body. Measured: bypassing it left every test green.
        script: 'check-wm-size-shared-body.mjs', name: 'wm-size-shared-body (start-minimized bypass)',
        mutate(dir) {
          const p = 'src/ui/window.cpp';
          const text = readIn(dir, p);
          const from = `            if (start_minimized) {
                ApplyStartMinimized();`;
          if (!text.includes(from)) {
            throw new Error('wm-size-shared-body: the Create(start_minimized) call moved - update this case');
          }
          writeIn(dir, p, text.replace(from,
            `            if (start_minimized) {
                ::ShowWindow(hwnd_, SW_HIDE);`));
        },
        needle: /Create\(start_minimized\) branch bypasses ApplyStartMinimized/,
      },
      {
        // P404: the 200 ms snapshot tick must not walk the shell tree while the
        // window is occluded. Removing the occlusion guard leaves the hidden
        // tick adopting and repainting at 5 Hz.
        script: 'check-wm-size-shared-body.mjs',
        name: 'wm-size-shared-body (occluded tick still walks tree)',
        mutate(dir) {
          const p = 'src/ui/app.cpp';
          const src = readIn(dir, p);
          const from = 'if (!occluded && snapshot &&';
          if (!src.includes(from)) {
            throw new Error('wm-size-shared-body: the occluded-tick guard moved - update this case');
          }
          writeIn(dir, p, src.replace(from, 'if (snapshot &&'));
        },
        needle: /the occlusion guard does not gate the snapshot Update\(\) call/,
      },
    ];

const failures = [];
const notes = [];

/// batch224: the four judgements this gate makes about another gate's run, as a
/// named function so its own contract can be tested. Until now NOTHING checked
/// them: deleting any one of the four branches left this gate printing "9 gate(s)
/// verified" (measured - all four survived), which means a gate that started
/// failing for the WRONG reason, or on UNMODIFIED input, would never be noticed.
/// Returns null when the run looks right, or { why } describing the defect.
/// `dirty` may be null when the clean run already failed: the first check runs
/// first, so the later ones are never reached in that case.
function judgeRun(clean, dirty, needle) {
  if (clean.code !== 0) {
    return { why: `a gate reported a problem on UNMODIFIED input (exit ${clean.code}) - the self-test copy or the gate is wrong:\n${String(clean.out || '').trim().split('\n').slice(0, 4).join('\n')}` };
  }
  if (dirty === null) {
    return { why: 'internal: the clean run passed but no mutated run was made' };
  }
  if (dirty.code === 0) {
    return { why: 'the gate stayed GREEN on input it exists to reject - it no longer polices this rule' };
  }
  if (dirty.crash) {
    return { why: `the gate CRASHED instead of reporting (${dirty.out.trim().split('\n').slice(0, 2).join(' ')}). A crash is not a detection` };
  }
  if (!needle.test(dirty.out)) {
    return { why: `the gate failed but NOT for this rule - expected /${needle.source}/ in:\n${dirty.out.trim().split('\n').slice(0, 4).join('\n')}` };
  }
  return null;
}

// batch224: judgeRun has to reject ALL FOUR of these shapes. Driving it with
// synthetic results is the only way to test the judgements without a second
// copy of this gate: the real runs only ever exercise the "ok" path, so a
// deleted branch is invisible.
const JUDGE_CASES = [
  ['clean input failed', { code: 1, out: 'FAIL x: nope' }, null, /nope/, /UNMODIFIED input/],
  ['stayed green', { code: 0, out: 'OK' }, { code: 0, out: 'OK' }, /ANY/, /stayed GREEN/],
  ['crashed', { code: 0, out: 'OK' }, { code: 1, out: 'TypeError: boom', crash: true }, /ANY/, /CRASHED/],
  ['wrong reason', { code: 0, out: 'OK' }, { code: 1, out: 'FAIL x: something else' }, /needle-here/, /NOT for this rule/],
  ['all good', { code: 0, out: 'OK' }, { code: 1, out: 'FAIL x: needle-here found' }, /needle-here/, null],
  // Passing no mutated run alongside a PASSING clean run is a caller bug, not a
  // gate defect: judgeRun must say so instead of throwing "Cannot read
  // properties of null". The real loop never does this (it skips the run when
  // the clean pass failed), so this can only be reached by a future refactor.
  ['no mutated run', { code: 0, out: 'OK' }, null, /ANY/, /no mutated run/],
];
for (const [label, clean, dirty, needle, want] of JUDGE_CASES) {
  // A judge that THROWS has not diagnosed anything - the process would die with
  // a TypeError and the operator would see a stack trace instead of the reason.
  // Treating that as a failed self-check is the only way the "no mutated run"
  // contract can be policed without relying on the crash itself.
  let got;
  try {
    got = judgeRun(clean, dirty, needle);
  } catch (e) {
    failures.push(`judgeRun self-check (${label}): it THREW instead of reporting (${e.message}). A crash is not a diagnosis`);
    continue;
  }
  if (want === null) {
    if (got !== null) {
      failures.push(`judgeRun self-check (${label}): a correct run was reported as broken ("${got.why}")`);
    }
  } else if (got === null) {
    failures.push(`judgeRun self-check (${label}): this defect was accepted - the gate would print OK while a gate is toothless`);
  } else if (!want.test(got.why)) {
    failures.push(`judgeRun self-check (${label}): the wrong diagnosis, expected /${want.source}/ got "${got.why.split('\n')[0]}"`);
  }
}

for (const c of CASES) {
  const dir = makeTree();  try {
    // A case whose input cannot exist in a checkout (the memory files are
    // ignored runtime state) builds it here, before the clean run.
    if (c.setup) c.setup(dir);
    // (1) untouched input must PASS
    const clean = runGate(c.script, dir);
    if (clean.code !== 0) {
      failures.push(`${c.name}: ${judgeRun(clean, null, c.needle).why}`);
      continue;
    }
    c.mutate(dir);
    // A gate over a DERIVED artifact needs the artifact rebuilt, or its
    // "resource != source" check fires instead of the rule under test.
    if (c.rebuild) {
      try {
        execFileSync(node, [join(repo, 'scripts', c.rebuild), dir], {
          encoding: 'utf8', stdio: 'pipe', timeout: GATE_TIMEOUT_MS, cwd: dir,
        });
      } catch (e) {
        failures.push(`${c.name}: the rebuild step (${c.rebuild}) failed, so the derived artifact is stale and the gate cannot be tested:\n${String((e.stdout || '') + (e.stderr || '')).trim().split('\n').slice(0, 3).join('\n')}`);
        continue;
      }
    }
    const dirty = runGate(c.script, dir);
    const verdict = judgeRun(clean, dirty, c.needle);
    if (verdict) {
      failures.push(`${c.name}: ${verdict.why}`);
      continue;
    }
    notes.push(`${c.name}: ok`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (failures.length) {
  console.error(`FAIL ${NAME}: ${failures.length} gate(s) do not police their own rule:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`OK ${NAME} (${CASES.length} gate(s) verified: green on clean input, red on their known defect): ${notes.join('; ')}`);
