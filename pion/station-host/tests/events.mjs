// A real local listener and a real restart with the same data directory.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, watch, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = await mkdtemp(join(tmpdir(), "station-host-events-"));
const binary = process.argv[2];
assert.ok(binary, "pass the host binary path");
let child;
let ended;
async function start() {
  // Watch before spawn so a fast startup cannot race registration.
  const changed = watch(root, { recursive: true, signal: AbortSignal.timeout(5000) });
  const pending = changed.next();
  child = spawn(binary, ["run", "--data-dir", root], { stdio: "inherit", env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_JOB_CGROUP: "0" } });
  ended = once(child, "exit");
  try {
    let event = await pending;
    while (!event.done) {
      try {
        await readFile(join(root, "run/mcp.json"));
        return JSON.parse(await readFile(join(root, "run/ports.json"))).admin;
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      event = await changed.next();
    }
  } finally {
    await changed.return();
  }
}
async function stop() {
  child.kill("SIGTERM");
  assert.deepEqual(await ended, [0, null]);
  child = undefined;
}
async function event(port, last) {
  const res = await fetch(`http://127.0.0.1:${port}/admin-api/events`, {
    signal: AbortSignal.timeout(5000), headers: last === null ? {} : { "Last-Event-ID": last },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  const reader = res.body.getReader();
  try {
    let text = "";
    for (;;) {
      const { value, done } = await reader.read();
      assert.ok(!done, "event stream closed");
      text += Buffer.from(value).toString();
      const m = /event: (\w+)\nid: (\d+)\ndata: ([^\n]+)\n\n/.exec(text);
      if (m) return { name: m[1], id: Number(m[2]), data: JSON.parse(m[3]) };
    }
  } finally {
    await reader.cancel();
  }
}
try {
  await writeFile(join(root, "config.json"), JSON.stringify({ disabledRuntimes: ["pi", "dsh", "invalid", "pi"] }));
  const first = await start();
  const mcpPort = JSON.parse(await readFile(join(root, "run/mcp.json"))).port;
  const ovRes = await fetch(`http://127.0.0.1:${mcpPort}/admin-api/overview`, { signal: AbortSignal.timeout(5000) });
  assert.equal(ovRes.status, 200);
  const ov = await ovRes.json();
  assert.deepEqual(ov.features, ["terminal", "projects", "stationMove", "scheduling"]);
  assert.deepEqual(ov.disabledRuntimes, ["dsh", "pi"]);
  const live = await event(first, null);
  assert.equal(live.name, "health");
  assert.equal(live.data.pid, child.pid);
  assert.equal((await event(first, "unknown")).name, "missed");
  const denied = await fetch(`http://127.0.0.1:${first}/admin-api/events`, { headers: { Origin: "null" } });
  assert.equal(denied.status, 403);
  await stop();
  const second = await start();
  const resumed = await event(second, String(live.id));
  assert.equal(resumed.id, live.id + 1);
  assert.equal(resumed.name, "ready");
  assert.equal(resumed.data.pid, child.pid);
  await stop();
} finally {
  if (child) { child.kill("SIGKILL"); await ended; }
  await rm(root, { recursive: true, force: true });
}
