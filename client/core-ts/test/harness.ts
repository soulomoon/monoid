// Line-delimited JSON-RPC client for the core tests' stand-in station (`--builder harness-*`): the Pion
// `stillfail-pion-harness` (pion/station-test-harness/packages/station_core_harness) for `harness-rigs`, and the
// station's own Node code in this process (./node-station.ts) for `harness-lock` and `harness-core-routes`, each
// answering the same ops. Resolves the Pion binary from STILLFAIL_PION_HARNESS or its build directory and fails loudly
// if absent.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { onFlush } from "../src/testing.ts";
import { nodeStation } from "./node-station.ts";

const HOST_TARGET: Record<string, string> = {
  "darwin-arm64": "darwin-arm64",
  "linux-x64": "linux-x64",
  "linux-arm64": "linux-arm64",
  "win32-x64": "win32-x64.exe",
};

export function harnessBinary(): string {
  const fromEnv = process.env.STILLFAIL_PION_HARNESS;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const suffix = HOST_TARGET[`${process.platform}-${process.arch}`];
  const local = suffix
    ? fileURLToPath(new URL(`../../../pion/station-test-harness/_build/stillfail-pion-harness-${suffix}`, import.meta.url))
    : undefined;
  if (local && existsSync(local)) return local;
  throw new Error(
    "stillfail-pion-harness binary not found; build it with `bash pion/station-test-harness/build.sh --core` or run via `node scripts/native.ts run pion-harness -- ...`",
  );
}

export interface HarnessClient {
  call<T = any>(op: string, params?: Record<string, unknown>): Promise<T>;
  close(): Promise<void>;
}

export function startHarness(builder: string): HarnessClient {
  const here = nodeStation(builder);
  if (here !== null) return inProcess(builder, here);
  const binary = harnessBinary();
  const shellDir = mkdtempSync(join(tmpdir(), "core-harness-"));
  const child = spawn(binary, ["--builder", builder, "--shell-dir", shellDir], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  let nextId = 1;
  let closed = false;
  let stderr = "";
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; done: Promise<void> }>();

  const failAll = (reason: string) => {
    const err = new Error(stderr.trim() ? `${reason}\nstderr:\n${stderr.trim()}` : reason);
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };

  const offFlush = onFlush(() => {
    if (pending.size === 0) return Promise.resolve(false);
    // Snapshot only currently in-flight RPCs so self-retriggering fibers cannot starve `flush()`.
    const inflight = [...pending.values()].map((p) => p.done);
    return Promise.all(inflight).then(() => true);
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    if (stderr.length < 32_768) stderr += chunk;
  });

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (!line) return;
    let msg: { id?: number; ok?: unknown; error?: string };
    try {
      msg = JSON.parse(line);
    } catch (e) {
      failAll(`harness (${builder}) emitted non-JSON line: ${line} (${e})`);
      return;
    }
    if (typeof msg.id !== "number") return;
    const slot = pending.get(msg.id);
    if (!slot) return;
    pending.delete(msg.id);
    if (typeof msg.error === "string") slot.reject(new Error(msg.error));
    else slot.resolve(msg.ok);
  });

  const exitPromise = new Promise<void>((resolve) => {
    child.on("error", (err) => {
      failAll(`harness (${builder}) spawn error: ${err.message}`);
      resolve();
    });
    child.on("close", (code, signal) => {
      if (pending.size > 0) {
        failAll(`harness (${builder}) exited unexpectedly (code=${code}, signal=${signal})`);
      }
      resolve();
    });
  });

  return {
    call<T = any>(op: string, params: Record<string, unknown> = {}): Promise<T> {
      if (closed) return Promise.reject(new Error(`harness (${builder}) already closed`));
      if (child.exitCode !== null || child.signalCode !== null) {
        return Promise.reject(
          new Error(
            `harness (${builder}) already exited (code=${child.exitCode}, signal=${child.signalCode})${stderr.trim() ? `\nstderr:\n${stderr.trim()}` : ""}`,
          ),
        );
      }
      const id = nextId++;
      let finish!: () => void;
      const done = new Promise<void>((r) => { finish = r; });
      return new Promise<T>((resolve, reject) => {
        pending.set(id, {
          resolve: (v) => { finish(); resolve(v); },
          reject: (e) => { finish(); reject(e); },
          done,
        });
        child.stdin.write(`${JSON.stringify({ ...params, id, op })}\n`, (err) => {
          if (err) {
            pending.delete(id);
            finish();
            reject(err);
          }
        });
      });
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      offFlush();
      failAll(`harness (${builder}) closed`);
      try {
        rl.close();
        if (!child.stdin.destroyed) child.stdin.end();
        await exitPromise;
      } finally {
        rmSync(shellDir, { recursive: true, force: true });
      }
    },
  };
}

/// A stand-in answered in this process: each call settles as a line's answer would, tracked for `flush` the same way.
function inProcess(builder: string, answer: (op: string, params: Record<string, unknown>) => Promise<unknown>): HarnessClient {
  let closed = false;
  const pending = new Set<Promise<unknown>>();
  const offFlush = onFlush(() => {
    if (pending.size === 0) return Promise.resolve(false);
    return Promise.allSettled([...pending]).then(() => true);
  });
  return {
    call<T = any>(op: string, params: Record<string, unknown> = {}): Promise<T> {
      if (closed) return Promise.reject(new Error(`harness (${builder}) already closed`));
      const p = Promise.resolve().then(() => answer(op, params));
      pending.add(p);
      void p.then(() => pending.delete(p), () => pending.delete(p));
      return p as Promise<T>;
    },
    async close(): Promise<void> {
      closed = true;
      offFlush();
    },
  };
}
