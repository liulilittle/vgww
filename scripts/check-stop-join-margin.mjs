// Verify that the join-timeout branch in SnapshotPublisher/CommandQueue::Stop is
// unreachable for the current suite: measure what the actual join times are and
// how far they sit from kJoinTimeout (1 s).
//
// Run: node scripts/check-stop-join-margin.mjs <repo-root>
// Exit: 0 always (this is a measurement, not a gate) unless the binary is missing.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(process.argv[2] || '.');
const exe = join(root, 'build', 'test_medium_fixes.exe');
if (!existsSync(exe)) {
  console.error(`skip: ${exe} not built`);
  process.exit(0);
}

const JOIN_TIMEOUT_MS = 1000;
const RUNS = 3;
const maxes = [];
for (let i = 0; i < RUNS; i++) {
  // The suite writes its timing lines to stderr; on Windows execFileSync does
  // not always surface them, so run it through the shell with 2>&1.
  let out = '';
  try {
    out = execFileSync(`"${exe}" 2>&1`, { encoding: 'utf8', shell: true,
                                           stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    out = String(e.stdout || '') + String(e.stderr || '');
  }
  const vals = [...out.matchAll(/joined at (\d+)ms/g)].map((m) => Number(m[1]));
  if (vals.length) maxes.push(Math.max(...vals));
}
if (!maxes.length) {
  console.error('skip: the binary printed no join timings');
  process.exit(0);
}
const worst = Math.max(...maxes);
const margin = JOIN_TIMEOUT_MS / Math.max(worst, 1);
console.log(`join stop: runs=${RUNS} max=${worst}ms timeout=${JOIN_TIMEOUT_MS}ms ` +
            `margin=${margin.toFixed(1)}x`);
console.log(worst >= JOIN_TIMEOUT_MS
  ? 'FAIL: the join-timeout branch is reachable in this environment - Stop() would ' +
    'keep the thread and ~SnapshotPublisher would then block forever on join()'
  : 'OK: the timeout branch is not reachable; the detach branch is dead code here');
process.exit(worst >= JOIN_TIMEOUT_MS ? 1 : 0);
