import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { listWorkdirPids, runSubprocess, stopWorkdirProcesses } from "../scripts/pion-station-e2e-gate.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

test("entry guard runs main() when invoked through a symlinked directory", () => {
  const linkBase = mkdtempSync(join(tmpdir(), "pe2e-symlink-"));
  const linkRepo = join(linkBase, "repo-link");
  symlinkSync(ROOT, linkRepo);
  const linkedScript = join(linkRepo, "scripts/pion-station-e2e-gate.mjs");
  try {
    const listRes = spawnSync(process.execPath, [linkedScript, "--list"], { encoding: "utf8" });
    assert.equal(listRes.status, 0, listRes.stderr);
    assert.match(listRes.stdout, /login-peer-e2e/);

    const badBinRes = spawnSync(process.execPath, [linkedScript, "--bin", "/nonexistent-pion-bin-xyz"], {
      encoding: "utf8",
    });
    assert.notEqual(badBinRes.status, 0, "gate must fail closed when invoked through a symlink with a missing binary");
    assert.match(badBinRes.stderr, /Pion station binary does not exist/);
  } finally {
    rmSync(linkBase, { recursive: true, force: true });
  }
});

test("stopWorkdirProcesses terminates detached processes outside the subprocess group before rmSync", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe2e-detached-"));
  const activePids = new Set();
  // Spawns a detached grandchild (own process group, like launcher's process_group(0) or
  // runner's setsid) that ignores SIGTERM and continuously writes under `dir/`.
  const parentScript = `
    const { spawn } = require("node:child_process");
    const { mkdirSync, writeFileSync } = require("node:fs");
    const { join } = require("node:path");
    const dir = process.argv[1];
    mkdirSync(join(dir, "sub"), { recursive: true });
    const marker = join(dir, "sub", "writer.arg");
    const writer = spawn(process.execPath, ["-e", \`
      const { mkdirSync, writeFileSync } = require("node:fs");
      const { join } = require("node:path");
      const dir = process.argv[1];
      process.on("SIGTERM", () => {});
      let n = 0;
      setInterval(() => {
        try {
          mkdirSync(join(dir, "sub"), { recursive: true });
          writeFileSync(join(dir, "sub", "f-" + (n++ % 4)), "x");
        } catch {}
      }, 5);
    \`, dir, marker], { detached: true, stdio: "ignore" });
    writer.unref();
    writeFileSync(join(dir, "detached.pid"), String(writer.pid));
    setTimeout(() => process.exit(0), 60);
  `;

  let detachedPid = 0;
  try {
    const res = await runSubprocess({
      cmd: process.execPath,
      args: ["-e", parentScript, dir],
      cwd: dir,
      env: process.env,
      timeoutSec: 15,
      activePids,
    });
    assert.equal(res.code, 0);
    assert.equal(res.timedOut, false);
    assert.equal(activePids.size, 0);

    detachedPid = Number(readFileSync(join(dir, "detached.pid"), "utf8").trim());
    assert.ok(Number.isInteger(detachedPid) && detachedPid > 1);
    // Negative proof: process-group SIGKILL in runSubprocess does NOT reach detached
    // process_group(0)/setsid grandchildren, so the writer is still alive and found by listWorkdirPids.
    assert.equal(isAlive(detachedPid), true, "detached grandchild should survive subprocess process-group kill");
    assert.ok(listWorkdirPids(dir).includes(detachedPid));

    // stopWorkdirProcesses sends SIGTERM, escalates to SIGKILL, and waits until exit.
    const { remaining } = await stopWorkdirProcesses(dir, { timeoutMs: 2000, escalateAfterMs: 120 });
    assert.deepEqual(remaining, []);
    assert.equal(isAlive(detachedPid), false, "detached writer must be dead before rmSync");

    // Single-shot rmSync with zero retries must now succeed cleanly.
    rmSync(dir, { recursive: true, force: true });
    assert.equal(existsSync(dir), false);
  } finally {
    if (detachedPid > 1 && isAlive(detachedPid)) {
      try {
        process.kill(-detachedPid, "SIGKILL");
      } catch {}
      try {
        process.kill(detachedPid, "SIGKILL");
      } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runSubprocess waits for killed same-group grandchildren before returning", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pe2e-pg-test-"));
  const activePids = new Set();
  const childScript = `
    const { spawn } = require("node:child_process");
    const { writeFileSync } = require("node:fs");
    const { join } = require("node:path");
    const dir = process.argv[1];
    const writer = spawn(process.execPath, ["-e", \`
      const { writeFileSync } = require("node:fs");
      const { join } = require("node:path");
      let n = 0;
      setInterval(() => {
        try { writeFileSync(join(process.argv[1], "tick-" + (n++ % 4)), "x"); } catch {}
      }, 5);
    \`, dir], { stdio: "ignore" });
    writer.unref();
    setTimeout(() => {
      writeFileSync(join(dir, "ready"), String(writer.pid));
      process.exit(0);
    }, 60);
  `;

  try {
    const res = await runSubprocess({
      cmd: process.execPath,
      args: ["-e", childScript, dir],
      cwd: dir,
      env: process.env,
      timeoutSec: 15,
      activePids,
    });
    assert.equal(res.code, 0);
    assert.equal(res.timedOut, false);
    assert.equal(activePids.size, 0);

    rmSync(dir, { recursive: true, force: true });
    assert.equal(existsSync(dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
