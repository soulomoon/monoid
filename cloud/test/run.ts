// `pnpm test`: the cloud's tests, with the Workers bundled once for all of them (test/bundles.ts) rather than by
// each file's process. Arguments go to `node --test`; any not starting with "-" are the files to run instead of all.
// The tests stay on tsx: the sources import each other without extensions (some 250 imports), which Node's own
// TypeScript does not resolve. This file and test/bundles.ts import none, so Node runs them itself.
import { spawn } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { BUNDLES_ENV, writeBundles } from "./bundles.ts";

// Measured on Linux x64 (pvg-office-2, 2026-12-07, all 55 files, 4-way, sum 491.4 s / wall 138.7 s): run the heaviest
// files first so install.test.ts (~107 s) and feedback.test.ts (~32 s) start at t=0 rather than mid-alphabet at the tail.
// Like scripts/core-slice.sh, re-measure periodically as test files grow or are renamed (missing names are skipped).
const SLOW_FIRST = [
  "test/install.test.ts",
  "test/feedback.test.ts",
  "test/workspaces.test.ts",
  "test/lifecycle.test.ts",
  "test/telemetry.test.ts",
  "test/memberships.test.ts",
  "test/sockets.test.ts",
  "test/events.test.ts",
  "test/revoked-events.test.ts",
  "test/admin.test.ts",
  "test/hub-load.test.ts",
  "test/added-mail.test.ts",
  "test/rigs.test.ts",
  "test/relay.test.ts",
  "test/push.test.ts",
  "test/email-login.test.ts",
  "test/lock-coordination.test.ts",
  "test/admin-operations.test.ts",
  "test/lock-forks.test.ts",
];

const args = process.argv.slice(2);
const flags = args.filter((a) => a.startsWith("-"));
const named = args.filter((a) => !a.startsWith("-"));
// Each file by name, never a glob: a process naming one test file is taken for that file's by scripts/check.sh
// (`open_tests`), which signals it to say what hung.
const files = (() => {
  if (named.length > 0) return named;
  const all = new Set(readdirSync("test").filter((f) => f.endsWith(".test.ts")).sort().map((f) => `test/${f}`));
  const ordered: string[] = [];
  for (const f of SLOW_FIRST) if (all.delete(f)) ordered.push(f);
  for (const f of all) ordered.push(f);
  return ordered;
})();

// Each harness's Miniflare keeps its Durable Objects' SQLite in a directory of its own under the temporary directory,
// and SQLite syncs every write it commits: on a Linux disk (CI's, a btrfs one) that was half of a test's time
// (revoked-events.test.ts: 25 s, 12 s on tmpfs). On Linux the run's temporary directory is in memory, where a sync
// costs nothing; what is written and read is the same. (A Mac's sync does not wait for the disk.)
const memory = (() => {
  if (process.platform !== "linux") return null;
  try {
    accessSync("/dev/shm", constants.W_OK);
    return "/dev/shm";
  } catch {
    return null;
  }
})();
const dir = mkdtempSync(join(memory ?? tmpdir(), "stillfail-cloud-tests-"));
const bundles = join(dir, "bundles"), temporary = join(dir, "tmp");
let code = 1;
try {
  mkdirSync(bundles);
  mkdirSync(temporary);
  await writeBundles(bundles);
  if (flags.length === 0) {
    // Node's --test CLI sorts positional files alphabetically; run() preserves our longest-first order.
    process.env[BUNDLES_ENV] = bundles;
    if (memory) process.env.TMPDIR = temporary;
    const parsedJobs = Number(process.env.STILLFAIL_NODE_TEST_JOBS);
    const concurrency = Number.isInteger(parsedJobs) && parsedJobs > 0 ? parsedJobs : true;
    const controller = new AbortController();
    let signalled = false;
    const onSignal = () => {
      signalled = true;
      controller.abort();
    };
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, onSignal);
    let failed = false;
    try {
      const stream = run({
        files,
        concurrency,
        timeout: 60000,
        execArgv: ["--import", "tsx"],
        signal: controller.signal,
      });
      stream.on("test:fail", () => { failed = true; });
      stream.on("error", (error) => {
        if (!signalled) console.error(error);
        failed = true;
      });
      const out = stream.compose(spec);
      out.pipe(process.stdout);
      await new Promise<void>((resolve) => {
        out.on("end", resolve);
        out.on("close", resolve);
        out.on("error", () => { failed = true; resolve(); });
      });
    } finally {
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, onSignal);
    }
    code = signalled ? 128 : failed ? 1 : 0;
  } else {
    const child = spawn(process.execPath, ["--import", "tsx", "--test", "--test-timeout=60000", ...flags, ...files], {
      stdio: "inherit",
      env: { ...process.env, [BUNDLES_ENV]: bundles, ...(memory ? { TMPDIR: temporary } : {}) },
    });
    // ^C and a runner's stop reach the tests too (one process group); this waits for them to end before cleaning up.
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
    code = await new Promise<number>((resolve) => child.on("exit", (exit, signal) => resolve(exit ?? (signal ? 128 : 1))));
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exitCode = code;
