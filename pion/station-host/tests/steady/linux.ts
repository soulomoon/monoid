import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { binary, skip } from "../e2e/fault-replica-retire-harness.ts";

assert.equal(process.platform, "linux");
assert.equal(skip, false, String(skip));
assert.ok(binary);
console.log("steady host SHA256", createHash("sha256").update(readFileSync(binary)).digest("hex"));

const hz = Number(execFileSync("getconf", ["CLK_TCK"]));
function ticks(path: string) {
  const stat = readFileSync(path, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return Number(fields[11]) + Number(fields[12]);
}

export function sample(pid: number) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const get = (name: string) => {
    const n = Number(status.match(new RegExp(`^${name}:\\s+(\\d+)`, "m"))?.[1]);
    assert.ok(n > 0, name);
    return n;
  };
  return { ms: performance.now(), rss: get("VmRSS"), data: get("VmData"), threads: get("Threads"), ticks: ticks(`/proc/${pid}/stat`) };
}

// A bound on every thread (including host_sessions) without guessing a TID by CPU rank.
export function cpu(first: ReturnType<typeof sample>, last: ReturnType<typeof sample>) {
  return (last.ticks - first.ticks) * 100000 / (hz * (last.ms - first.ms));
}

export async function observe(root: string, config: string) {
  const observer = spawn("python3", [fileURLToPath(new URL("./opens.py", import.meta.url)), root, config], { stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(observer, "close");
  const lines = createInterface({ input: observer.stdout })[Symbol.asyncIterator]();
  assert.equal((await lines.next()).value, "ready");
  const read = async () => {
    observer.stdin.write("\n");
    const result = await lines.next();
    assert.ok(!result.done, "watcher terminated");
    return JSON.parse(result.value) as { directory: number; config: number; repaired?: number };
  };
  readdirSync(root);
  readFileSync(config);
  assert.deepEqual(await read(), { directory: 1, config: 1 }, "inotify positive control");
  return { read, close: async () => {
    observer.stdin.end();
    const [code] = await closed;
    assert.equal(code, 0, "inotify observer failed");
  } };
}
