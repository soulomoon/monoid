// Real-process POSIX SIGTERM/SIGKILL verification for `probeAgyProxyVersion` (`scripts/side.sh station`).
// Kept out of `station/test/` because real child processes and wall-clock kill windows belong in `station/side/`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { probeAgyProxyVersion } from "../src/agents/agy.ts";

const root = mkdtempSync(join(tmpdir(), "agy-probe-sigkill-"));
after(() => rmSync(root, { recursive: true, force: true }));

async function waitGone(pid: number, tries = 80): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

test("probeAgyProxyVersion SIGKILLs SIGTERM-ignoring shims and process-group grandchildren", async () => {
  if (process.platform === "win32") return;

  // 1. Direct shim traps SIGTERM and stays alive after printing a verified version.
  const shimDir = join(root, "sigterm-ignore");
  mkdirSync(shimDir, { recursive: true });
  const pidFile = join(shimDir, "shim.pid");
  const termFile = join(shimDir, "shim.term");
  const shimJs = join(shimDir, "shim.mjs");
  writeFileSync(
    shimJs,
    `import { writeFileSync } from "node:fs";
if (process.argv.includes("--noop")) process.exit(0);
process.on("SIGTERM", () => { writeFileSync(${JSON.stringify(termFile)}, "TERM\\n"); });
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.stdout.write("1.5.20\\n");
setInterval(() => {}, 10000);
`,
  );
  const shim = join(shimDir, "agy");
  writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(shimJs)} "$@"\n`);
  chmodSync(shim, 0o755);
  assert.equal(spawnSync(shim, ["--noop"]).status, 0);

  let shimPid = 0;
  try {
    const ok = await probeAgyProxyVersion(shim, { PATH: process.env.PATH ?? "/usr/bin:/bin" }, 600, 250);
    assert.equal(ok, false, "SIGTERM-ignoring shim must time out and return false");
    shimPid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(shimPid > 1);
    assert.equal(await waitGone(shimPid), true, "SIGTERM-ignoring shim must be SIGKILLed");
    assert.match(readFileSync(termFile, "utf8"), /TERM/, "shim must have received and trapped SIGTERM");
  } finally {
    if (shimPid > 1) {
      try {
        process.kill(shimPid, "SIGKILL");
      } catch {}
    }
  }

  // 2. Leader exits on SIGTERM while a grandchild in the same process group traps SIGTERM:
  //    group SIGKILL must stay armed for hardKillMs and still terminate the grandchild.
  const gcDir = join(root, "sigterm-gc");
  mkdirSync(gcDir, { recursive: true });
  const gcPidFile = join(gcDir, "gc.pid");
  const gcTermFile = join(gcDir, "gc.term");
  const gcJs = join(gcDir, "gc.mjs");
  writeFileSync(
    gcJs,
    `import { writeFileSync } from "node:fs";
if (process.argv.includes("--noop")) process.exit(0);
process.on("SIGTERM", () => { writeFileSync(${JSON.stringify(gcTermFile)}, "TERM\\n"); });
writeFileSync(${JSON.stringify(gcPidFile)}, String(process.pid));
setInterval(() => {}, 10000);
`,
  );
  const gcLeaderJs = join(gcDir, "leader.mjs");
  writeFileSync(
    gcLeaderJs,
    `import { spawn } from "node:child_process";
if (process.argv.includes("--noop")) process.exit(0);
spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(gcJs)}], { stdio: "ignore", detached: false });
setInterval(() => {}, 10000);
`,
  );
  const gcLeader = join(gcDir, "agy");
  writeFileSync(gcLeader, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(gcLeaderJs)} "$@"\n`);
  chmodSync(gcLeader, 0o755);
  assert.equal(spawnSync(process.execPath, [gcJs, "--noop"]).status, 0);
  assert.equal(spawnSync(gcLeader, ["--noop"]).status, 0);

  let gcPid = 0;
  try {
    const okGc = await probeAgyProxyVersion(gcLeader, { PATH: process.env.PATH ?? "/usr/bin:/bin" }, 800, 250);
    assert.equal(okGc, false, "leader+grandchild timeout returns false");
    gcPid = Number(readFileSync(gcPidFile, "utf8").trim());
    assert.ok(gcPid > 1);
    assert.equal(await waitGone(gcPid), true, "SIGTERM-trapping grandchild must still be SIGKILLed after leader exits on SIGTERM");
    assert.match(readFileSync(gcTermFile, "utf8"), /TERM/, "grandchild must have received SIGTERM before SIGKILL");
  } finally {
    if (gcPid > 1) {
      try {
        process.kill(gcPid, "SIGKILL");
      } catch {}
    }
  }
});
