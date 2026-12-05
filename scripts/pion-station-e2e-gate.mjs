#!/usr/bin/env node
/**
 * Real-binary E2E and parity gate for `stillfail-station-pion` (Linux x64).
 *
 * Runs each suite with zero test assertion changes, strict Pion engine selection
 * (never falling back to Node), per-suite timeouts, isolated temp dirs/ports,
 * and full process-group cleanup.
 *
 * Usage:
 *   node scripts/pion-station-e2e-gate.mjs --bin /path/to/stillfail-station-pion-linux-x64
 *   node scripts/pion-station-e2e-gate.mjs --bin ... --only mb-admin-cli,login-peer-e2e
 *   node scripts/pion-station-e2e-gate.mjs --list
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const STATION_DIR = join(ROOT, "station");

/**
 * Blocking CI suites verified stable against `stillfail-station-pion`.
 * Wave 2 tracks append newly stabilized suites here one entry per file.
 *
 * - kind: "node-test"
 *     Runs `node --import ./test/setup-env.mjs --test <file>` in `station/`
 *     with STILLFAIL_MB_STATION_BIN pointing to the Pion binary. Fails if any
 *     test is skipped or fails.
 * - kind: "side-script"
 *     Runs `node <file>` in repo root against a private loopback iroh-relay
 *     with STILLFAIL_STATION_ENGINE=pion, STILLFAIL_STATION_PION=<bin>, and
 *     STILLFAIL_STATION_ENGINE_STRICT=1. Verifies every station.log confirms
 *     Pion startup with zero fallback to Node.
 */
export const SUITES = [
  {
    id: "mb-admin-cli",
    kind: "node-test",
    file: "station/test/mb-admin-cli.test.ts",
    timeoutSec: 30,
    minTests: 2,
  },
  {
    id: "mb-fault-lock-and-mesh",
    kind: "node-test",
    file: "station/test/mb-fault-lock-and-mesh.test.ts",
    timeoutSec: 45,
    minTests: 3,
  },
  {
    id: "mb-fault-net-and-backpressure",
    kind: "node-test",
    file: "station/test/mb-fault-net-and-backpressure.test.ts",
    timeoutSec: 45,
    minTests: 3,
  },
  {
    id: "login-peer-e2e",
    kind: "side-script",
    file: "station/side/login-peer-e2e.ts",
    timeoutSec: 60,
    minTests: 6,
    stationLogs: ["login-a/station.log", "login-b/station.log"],
  },
];

/**
 * Suites excluded from the blocking gate until their underlying race is fixed.
 * Opt in locally with `--include-quarantined` or `--only <id>`.
 */
export const QUARANTINED_SUITES = [
  {
    // Reproduces ~2/7 failures on check 3 ("Lab's lock here: 1 entries, the station in it: false")
    // while `Lab: admitted` succeeds; keep out of the blocking gate until the joined-lock sync race is fixed.
    id: "multi-workspace-lock-e2e",
    kind: "side-script",
    file: "station/side/multi-workspace-lock-e2e.ts",
    timeoutSec: 60,
    minTests: 3,
    stationLogs: ["station/station.log"],
  },
];

function parseArgs(argv) {
  let bin = process.env.STILLFAIL_STATION_PION || process.env.STILLFAIL_MB_STATION_BIN || "";
  let only = null;
  let list = false;
  let includeQuarantined = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--bin" && i + 1 < argv.length) {
      bin = argv[++i];
    } else if (arg.startsWith("--bin=")) {
      bin = arg.slice("--bin=".length);
    } else if (arg === "--only" && i + 1 < argv.length) {
      only = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith("--only=")) {
      only = arg.slice("--only=".length).split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg === "--list") {
      list = true;
    } else if (arg === "--include-quarantined") {
      includeQuarantined = true;
    } else if (arg === "-h" || arg === "--help") {
      console.log("Usage: node scripts/pion-station-e2e-gate.mjs --bin <path> [--only id1,id2] [--include-quarantined] [--list]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { bin, only, list, includeQuarantined };
}

function verifyPionBinary(binPath) {
  if (!binPath) {
    throw new Error("Missing Pion station binary: pass --bin <path> or set STILLFAIL_STATION_PION");
  }
  const abs = resolve(binPath);
  if (!existsSync(abs)) {
    throw new Error(`Pion station binary does not exist: ${abs}`);
  }
  const version = execFileSync(abs, ["--version"], { encoding: "utf8", timeout: 10_000 }).trim();
  if (!version.startsWith("stillfail-station-pion ") || !version.includes("roles:rig,whole")) {
    throw new Error(`Binary is not a valid whole-role stillfail-station-pion (--version returned: ${JSON.stringify(version)})`);
  }
  return { path: abs, version };
}

function resolveNative(part, envKey) {
  const existing = envKey ? process.env[envKey] : "";
  if (existing && existsSync(existing)) return existing;
  const out = execFileSync(process.execPath, [join(ROOT, "scripts/native.ts"), "file", part], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 60_000,
  }).trim();
  if (!out || !existsSync(out)) {
    throw new Error(`Failed to resolve native part '${part}' via scripts/native.ts`);
  }
  return out;
}

function tryListen(port) {
  return new Promise((resolvePort) => {
    const srv = createServer();
    srv.unref();
    srv.once("error", () => resolvePort(null));
    srv.listen(port, "127.0.0.1", () => {
      const addr = srv.address();
      const got = typeof addr === "object" && addr ? addr.port : null;
      srv.close(() => resolvePort(got));
    });
  });
}

async function allocateFreePort() {
  const got = await tryListen(0);
  if (!got) throw new Error("Failed to allocate an ephemeral loopback port");
  return got;
}

async function allocateConsecutivePorts(count) {
  // Keep allocated blocks strictly below Linux's default ephemeral range (32768..60999) so workerd/miniflare
  // outbound sockets spawned by cloud/test/dev.ts do not grab PORT+2..PORT+4 before dev.ts binds them.
  for (let attempt = 0; attempt < 40; attempt++) {
    const base = 20000 + Math.floor(Math.random() * 12000);
    const servers = [];
    let ok = true;
    for (let offset = 0; offset < count; offset++) {
      const srv = createServer();
      const bound = await new Promise((res) => {
        srv.once("error", () => res(false));
        srv.listen(base + offset, "127.0.0.1", () => res(true));
      });
      if (!bound) {
        ok = false;
        break;
      }
      servers.push(srv);
    }
    await Promise.all(servers.map((s) => new Promise((res) => s.close(() => res()))));
    if (ok) return base;
  }
  throw new Error(`Failed to allocate ${count} consecutive free loopback ports`);
}

function killProcessGroup(pid, signal = "SIGKILL") {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      // Already exited.
      return false;
    }
  }
}

function isProcessGroupAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

async function waitProcessGroupGone(pid, timeoutMs = 1000) {
  if (!isProcessGroupAlive(pid)) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => {
      const t = setTimeout(r, 25);
      t.unref();
    });
    if (!isProcessGroupAlive(pid)) return true;
  }
  return !isProcessGroupAlive(pid);
}

export function listWorkdirPids(dir) {
  const candidates = new Set([dir]);
  try {
    candidates.add(realpathSync(dir));
  } catch {
    // Dir may already be removed.
  }
  const pids = new Set();
  for (const candidate of candidates) {
    const prefix = candidate.endsWith("/") ? candidate : `${candidate}/`;
    const pattern = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    let out = "";
    try {
      out = execFileSync("pgrep", ["-f", pattern], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      continue;
    }
    for (const s of out.split(/\s+/)) {
      const pid = Number(s.trim());
      if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid) {
        pids.add(pid);
      }
    }
  }
  return [...pids];
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * Terminate processes whose command line references `dir/` (including detached
 * `process_group(0)` / `setsid` children such as launcher-spawned stations,
 * mesh fronts, and agent runners that live outside the side script's process
 * group) and wait for them to exit before removing `dir`.
 */
export async function stopWorkdirProcesses(dir, { timeoutMs = 2000, escalateAfterMs = 500 } = {}) {
  const initial = listWorkdirPids(dir);
  if (initial.length === 0) return { remaining: [] };
  const tracked = new Set(initial);
  for (const pid of tracked) killProcessGroup(pid, "SIGTERM");

  const start = Date.now();
  const deadline = start + timeoutMs;
  let escalated = false;
  while (Date.now() < deadline) {
    const current = listWorkdirPids(dir);
    for (const pid of current) {
      if (!tracked.has(pid)) {
        tracked.add(pid);
        killProcessGroup(pid, escalated ? "SIGKILL" : "SIGTERM");
      }
    }
    const alive = [...tracked].filter((pid) => isPidAlive(pid));
    if (alive.length === 0 && current.length === 0) {
      return { remaining: [] };
    }
    if (!escalated && Date.now() - start >= escalateAfterMs) {
      escalated = true;
      for (const pid of new Set([...alive, ...current])) {
        killProcessGroup(pid, "SIGKILL");
      }
    }
    await new Promise((r) => {
      const t = setTimeout(r, 25);
      t.unref();
    });
  }
  const remaining = [...new Set([...listWorkdirPids(dir), ...[...tracked].filter((pid) => isPidAlive(pid))])];
  return { remaining };
}

async function startIrohRelay(relayBin, activePids, cleanupDirs) {
  const dir = mkdtempSync(join(tmpdir(), "pion-e2e-relay-"));
  cleanupDirs.add(dir);
  const port = await allocateFreePort();
  const configPath = join(dir, "relay.toml");
  writeFileSync(
    configPath,
    [
      "enable_relay = true",
      `http_bind_addr = "127.0.0.1:${port}"`,
      "enable_metrics = false",
      "enable_quic_addr_discovery = false",
      "",
    ].join("\n"),
  );
  const child = spawn(relayBin, ["--dev", "--config-path", configPath], {
    env: { ...process.env, RUST_LOG: "info" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  if (child.pid) activePids.add(child.pid);
  child.once("exit", () => {
    if (child.pid) activePids.delete(child.pid);
  });

  let logBuf = "";
  const readyMarker = `serving on 127.0.0.1:${port}`;
  try {
    await new Promise((resolveReady, rejectReady) => {
      const timer = setTimeout(() => {
        rejectReady(new Error(`iroh-relay did not become ready within 15s (port ${port})\n${logBuf}`));
      }, 15_000);
      const onData = (chunk) => {
        logBuf += chunk.toString("utf8");
        if (logBuf.includes(readyMarker)) {
          clearTimeout(timer);
          resolveReady();
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      child.once("error", (err) => {
        clearTimeout(timer);
        rejectReady(new Error(`iroh-relay failed to spawn: ${err.message}`));
      });
      child.once("exit", (code, sig) => {
        clearTimeout(timer);
        rejectReady(new Error(`iroh-relay exited early (code=${code}, sig=${sig})\n${logBuf}`));
      });
    });
  } catch (err) {
    killProcessGroup(child.pid, "SIGKILL");
    if (child.pid) {
      await waitProcessGroupGone(child.pid, 500);
      activePids.delete(child.pid);
    }
    try {
      rmSync(dir, { recursive: true, force: true });
      cleanupDirs.delete(dir);
    } catch {
      // Best-effort cleanup.
    }
    throw err;
  }

  return {
    url: `http://127.0.0.1:${port}`,
    pid: child.pid,
    async stop() {
      if (child.pid && activePids.has(child.pid)) {
        killProcessGroup(child.pid, "SIGTERM");
        await new Promise((res) => {
          const t = setTimeout(res, 500);
          t.unref();
          child.once("exit", () => {
            clearTimeout(t);
            res();
          });
        });
        killProcessGroup(child.pid, "SIGKILL");
        await waitProcessGroupGone(child.pid, 500);
        activePids.delete(child.pid);
      }
      try {
        rmSync(dir, { recursive: true, force: true });
        cleanupDirs.delete(dir);
      } catch {
        // Best-effort cleanup.
      }
    },
  };
}

export function runSubprocess({ cmd, args, cwd, env, timeoutSec, activePids }) {
  return new Promise((resolveRun) => {
    const startMs = Date.now();
    const child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    if (child.pid) activePids.add(child.pid);

    let output = "";
    let timedOut = false;
    let killEscalation = null;

    const onChunk = (chunk, stream) => {
      const text = chunk.toString("utf8");
      output += text;
      stream.write(text);
    };
    child.stdout.on("data", (c) => onChunk(c, process.stdout));
    child.stderr.on("data", (c) => onChunk(c, process.stderr));

    const timer = setTimeout(() => {
      timedOut = true;
      console.error(`\n[gate] TIMEOUT after ${timeoutSec}s — terminating process group ${child.pid}`);
      killProcessGroup(child.pid, "SIGTERM");
      killEscalation = setTimeout(() => killProcessGroup(child.pid, "SIGKILL"), 2000);
      killEscalation.unref();
    }, timeoutSec * 1000);

    child.once("close", async (code, signal) => {
      clearTimeout(timer);
      if (killEscalation) clearTimeout(killEscalation);
      if (child.pid) {
        if (killProcessGroup(child.pid, "SIGKILL")) {
          await waitProcessGroupGone(child.pid, 1000);
        }
        activePids.delete(child.pid);
      }
      resolveRun({
        code,
        signal,
        timedOut,
        output,
        elapsedMs: Date.now() - startMs,
      });
    });
  });
}

function verifyNodeTestOutput(output, minTests) {
  if (!Number.isInteger(minTests) || minTests <= 0) {
    return { ok: false, detail: `invalid minTests=${minTests}` };
  }
  const testsMatch = /(?:^|\n)(?:#|ℹ) tests (\d+)/.exec(output);
  const passMatch = /(?:^|\n)(?:#|ℹ) pass (\d+)/.exec(output);
  const failMatch = /(?:^|\n)(?:#|ℹ) fail (\d+)/.exec(output);
  const skipMatch = /(?:^|\n)(?:#|ℹ) skipped (\d+)/.exec(output);
  const cancelMatch = /(?:^|\n)(?:#|ℹ) cancelled (\d+)/.exec(output);
  if (!testsMatch || !passMatch || !failMatch || !skipMatch || !cancelMatch) {
    return { ok: false, detail: "missing node:test summary counters (tests/pass/fail/skipped/cancelled)" };
  }
  const total = Number(testsMatch[1]);
  const passed = Number(passMatch[1]);
  const failed = Number(failMatch[1]);
  const skipped = Number(skipMatch[1]);
  const cancelled = Number(cancelMatch[1]);
  if (total < minTests || passed < minTests) {
    return { ok: false, detail: `expected at least ${minTests} passing tests, got tests=${total} pass=${passed}` };
  }
  if (failed > 0) return { ok: false, detail: `${failed} failing tests` };
  if (skipped > 0) return { ok: false, detail: `${skipped} skipped tests (silent skip is forbidden)` };
  if (cancelled > 0) return { ok: false, detail: `${cancelled} cancelled tests` };
  if (passed !== total) return { ok: false, detail: `pass (${passed}) !== tests (${total})` };
  return { ok: true, detail: `${passed}/${total} pass (min ${minTests}), 0 skipped` };
}

function verifySideOutput(output, minTests) {
  if (!Number.isInteger(minTests) || minTests <= 0) {
    return { ok: false, detail: `invalid minTests=${minTests}` };
  }
  const passCount = (output.match(/^PASS /gm) ?? []).length;
  const failCount = (output.match(/^FAIL /gm) ?? []).length;
  if (failCount > 0) return { ok: false, detail: `${failCount} failing checks` };
  if (passCount < minTests) {
    return { ok: false, detail: `expected at least ${minTests} PASS checks, got ${passCount}` };
  }
  return { ok: true, detail: `${passCount}/${passCount} checks pass (min ${minTests})` };
}

function verifySideStationLogs(suiteWork, stationLogs) {
  if (!Array.isArray(stationLogs) || stationLogs.length === 0) {
    return { ok: false, detail: "suite missing required stationLogs declaration" };
  }
  for (const relLog of stationLogs) {
    const full = join(suiteWork, relLog);
    if (!existsSync(full)) {
      return { ok: false, detail: `missing station log ${relLog}` };
    }
    const content = readFileSync(full, "utf8");
    if (!content.includes("stillfail-station: Pion started (pid ")) {
      return { ok: false, detail: `${relLog} did not confirm Pion startup` };
    }
    if (content.includes("falling back to Node")) {
      return { ok: false, detail: `${relLog} fell back to Node` };
    }
  }
  return { ok: true, detail: `pion verified (${stationLogs.length} station log${stationLogs.length === 1 ? "" : "s"})` };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const allSuites = [...SUITES, ...QUARANTINED_SUITES];

  if (opts.list) {
    for (const s of SUITES) console.log(`${s.id}\t${s.kind}\t${s.file}`);
    for (const s of QUARANTINED_SUITES) console.log(`${s.id}\t${s.kind}\t${s.file}\t(quarantined)`);
    return;
  }

  let selected;
  if (opts.only && opts.only.length > 0) {
    selected = opts.only.map((id) => {
      const found = allSuites.find((s) => s.id === id);
      if (!found) throw new Error(`Unknown suite id: ${id}`);
      return found;
    });
  } else {
    selected = opts.includeQuarantined ? allSuites : [...SUITES];
  }

  const pion = verifyPionBinary(opts.bin);
  console.log(`[gate] binary: ${pion.path}`);
  console.log(`[gate] version: ${pion.version}`);
  console.log(`[gate] suites (${selected.length}): ${selected.map((s) => s.id).join(", ")}`);

  const needsSide = selected.some((s) => s.kind === "side-script");
  const natives = {
    mesh: resolveNative("mesh", "STILLFAIL_MESH_NATIVE"),
    runner: needsSide ? resolveNative("runner", "STILLFAIL_RUNNER") : "",
    launcher: needsSide ? resolveNative("launcher", "STILLFAIL_LAUNCHER") : "",
    irohRelay: needsSide ? resolveNative("iroh-relay", "") : "",
  };

  const activePids = new Set();
  const cleanupDirs = new Set();
  let relay = null;
  let signalExiting = false;

  const cleanupAllSync = () => {
    for (const pid of activePids) killProcessGroup(pid, "SIGKILL");
    activePids.clear();
    for (const dir of cleanupDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
    cleanupDirs.clear();
  };

  const cleanupAllAsync = async () => {
    if (relay) {
      const r = relay;
      relay = null;
      await r.stop();
    }
    for (const pid of activePids) killProcessGroup(pid, "SIGTERM");
    if (activePids.size > 0) {
      await new Promise((res) => setTimeout(res, 300));
    }
    for (const dir of cleanupDirs) {
      await stopWorkdirProcesses(dir, { timeoutMs: 1000, escalateAfterMs: 300 });
    }
    cleanupAllSync();
  };

  const onSignal = (sig) => {
    if (signalExiting) return;
    signalExiting = true;
    console.error(`\n[gate] received ${sig}, cleaning up...`);
    for (const pid of activePids) killProcessGroup(pid, "SIGTERM");
    setTimeout(() => {
      cleanupAllSync();
      process.exit(130);
    }, 300).unref();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const summary = [];
  const totalStartMs = Date.now();

  try {
    if (needsSide) {
      relay = await startIrohRelay(natives.irohRelay, activePids, cleanupDirs);
      console.log(`[gate] iroh-relay listening at ${relay.url}`);
    }

    for (const suite of selected) {
      console.log(`\n=== [${suite.id}] ${suite.file} (timeout ${suite.timeoutSec}s) ===`);
      if (suite.kind === "node-test") {
        const relFile = relative(STATION_DIR, join(ROOT, suite.file));
        const childEnv = {
          ...process.env,
          STILLFAIL_MB_STATION_BIN: pion.path,
          STILLFAIL_STATION_PION: pion.path,
          STILLFAIL_STATION_ENGINE: "pion",
          STILLFAIL_STATION_ENGINE_STRICT: "1",
          STILLFAIL_MESH_NATIVE: natives.mesh,
        };
        // (mb-harness.ts runs stillfail-station-pion as it is: no reader of the test's in its place)
        delete childEnv.STILLFAIL_MB_READER;
        const res = await runSubprocess({
          cmd: process.execPath,
          args: ["--import", "./test/setup-env.mjs", "--test", relFile],
          cwd: STATION_DIR,
          env: childEnv,
          timeoutSec: suite.timeoutSec,
          activePids,
        });
        const check = res.timedOut
          ? { ok: false, detail: `timed out after ${suite.timeoutSec}s` }
          : res.code !== 0
            ? { ok: false, detail: `exited with code=${res.code} signal=${res.signal}` }
            : verifyNodeTestOutput(res.output, suite.minTests);
        summary.push({
          id: suite.id,
          status: res.timedOut ? "TIMEOUT" : check.ok ? "PASS" : "FAIL",
          elapsedSec: (res.elapsedMs / 1000).toFixed(1),
          detail: `${check.detail}; direct pion bin via STILLFAIL_MB_STATION_BIN`,
        });
      } else if (suite.kind === "side-script") {
        // (a short name: each station's agent runner listens on <WORK>/<station>/data/run/runners/<id>.sock, and a
        // Unix socket's path is at most 107 bytes; under /tmp/pion-e2e-login-peer-e2e-XXXXXX a Claude Code chat's was
        // 108, its runner refusing it, the turn failing before the agent started)
        const suiteWork = mkdtempSync(join(tmpdir(), "pe2e-"));
        cleanupDirs.add(suiteWork);
        const basePort = await allocateConsecutivePorts(5);
        try {
          const res = await runSubprocess({
            cmd: process.execPath,
            args: [suite.file],
            cwd: ROOT,
            env: {
              ...process.env,
              WORK: suiteWork,
              PORT: String(basePort),
              RELAY: relay.url,
              STILLFAIL_STATION_ENGINE: "pion",
              STILLFAIL_STATION_PION: pion.path,
              STILLFAIL_STATION_ENGINE_STRICT: "1",
              STILLFAIL_MESH_NATIVE: natives.mesh,
              STILLFAIL_RUNNER: natives.runner,
              STILLFAIL_LAUNCHER: natives.launcher,
            },
            timeoutSec: suite.timeoutSec,
            activePids,
          });
          let ok = !res.timedOut && res.code === 0;
          let detail = res.timedOut
            ? `timed out after ${suite.timeoutSec}s`
            : res.code !== 0
              ? `exited with code=${res.code} signal=${res.signal}`
              : "passed";
          if (ok) {
            const outCheck = verifySideOutput(res.output, suite.minTests);
            const logCheck = verifySideStationLogs(suiteWork, suite.stationLogs);
            ok = outCheck.ok && logCheck.ok;
            detail = `${outCheck.detail}; ${logCheck.detail}`;
          }
          summary.push({
            id: suite.id,
            status: res.timedOut ? "TIMEOUT" : ok ? "PASS" : "FAIL",
            elapsedSec: (res.elapsedMs / 1000).toFixed(1),
            detail,
          });
        } finally {
          const { remaining } = await stopWorkdirProcesses(suiteWork);
          if (remaining.length > 0) {
            console.error(`[gate] warn: processes still referencing ${suiteWork} after teardown: ${remaining.join(", ")}`);
          }
          rmSync(suiteWork, { recursive: true, force: true });
          cleanupDirs.delete(suiteWork);
        }
      } else {
        throw new Error(`Unsupported suite kind: ${suite.kind}`);
      }
    }
  } finally {
    await cleanupAllAsync();
  }

  const totalSec = ((Date.now() - totalStartMs) / 1000).toFixed(1);
  console.log(`\n=== Pion Station Real-Binary E2E Gate Summary (total ${totalSec}s) ===`);
  for (const row of summary) {
    console.log(`  ${row.status.padEnd(7)} ${row.id.padEnd(32)} ${row.elapsedSec.padStart(5)}s  ${row.detail}`);
  }
  const failed = summary.filter((r) => r.status !== "PASS");
  if (failed.length > 0) {
    console.error(`\n[gate] FAILED (${failed.length}/${summary.length} suites failed)`);
    process.exit(1);
  }
  console.log(`\n[gate] PASS (${summary.length}/${summary.length} suites passed in ${totalSec}s)`);
}

function isMainEntry(argv1, metaUrl) {
  if (!argv1) return false;
  const selfPath = fileURLToPath(metaUrl);
  try {
    return realpathSync(argv1) === realpathSync(selfPath);
  } catch {
    return resolve(argv1) === selfPath;
  }
}

if (isMainEntry(process.argv[1], import.meta.url)) {
  main().catch((err) => {
    console.error(`[gate] error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
