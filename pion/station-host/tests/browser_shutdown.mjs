import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, watch, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [binary] = process.argv.slice(2);
assert.ok(binary, "pass the compiled Station Host");
const data = await mkdtemp(join(tmpdir(), "pion-browser-shutdown-"));
const run = join(data, "run");
const chrome = join(data, "chrome");
const abort = new AbortController();
await mkdir(run);
await writeFile(join(data, "BUILD"), "1\n");
await writeFile(chrome, [
  '#!/bin/sh',
  'marker="${0%/*}/run/chrome-started"',
  'printf "%s\\n" "$$" > "$marker.tmp"',
  'mv "$marker.tmp" "$marker"',
  'exec sleep 60',
  '',
].join("\n"), { mode: 0o700 });
await writeFile(join(data, "config.json"), JSON.stringify({ browser: { binary: chrome, headless: true } }));

const waitFor = async (file, timeout) => {
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(timeout)]);
  const watcher = watch(run, { signal });
  let event = watcher.next();
  try {
    for (;;) {
      try {
        return await readFile(join(run, file), "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await event;
      event = watcher.next();
    }
  } finally {
    await watcher.return();
  }
};
const ready = waitFor("mcp.json", 10000);
const station = spawn(binary, ["run", "--data", data, "--app", data], {
  env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_PARTS_DOOR: "1" },
  stdio: ["ignore", "ignore", "inherit"],
});
const exited = once(station, "exit");
let launch;
let chromePid;
try {
  const { port } = JSON.parse(await ready);
  const origin = "http://127.0.0.1:" + port;
  launch = fetch(origin + "/admin-api/screens/browser", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "u_0123456789ab", url: "https://example.test/" }),
    signal: abort.signal,
  }).then(response => response.status, () => undefined);
  const pid = Number(await waitFor("chrome-started", 4000));
  assert.ok(Number.isInteger(pid) && pid > 0);
  chromePid = pid;
  process.kill(pid, 0);

  const overview = await fetch(origin + "/admin-api/connects", { signal: AbortSignal.timeout(2000) });
  assert.equal(overview.status, 200);
  assert.ok(Array.isArray((await overview.json()).connects));

  const shutdown = once(station, "exit", { signal: AbortSignal.timeout(5000) });
  station.kill("SIGTERM");
  assert.deepEqual(await shutdown, [0, null]);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  chromePid = undefined;
  const status = await launch;
  assert.ok(status === undefined || status === 503, "shutdown must not complete the browser open");
} finally {
  abort.abort();
  if (station.exitCode === null && station.signalCode === null) station.kill("SIGKILL");
  await exited;
  if (chromePid !== undefined) {
    try { process.kill(chromePid, "SIGKILL"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  }
  await launch;
  await rm(data, { recursive: true, force: true });
}
