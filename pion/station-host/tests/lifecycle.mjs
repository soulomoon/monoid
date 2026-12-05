// Run the launcher protocol without mesh or an agent runtime.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const run = promisify(execFile);
const binary = process.argv[2];
const data = await mkdtemp(join(tmpdir(), "host-life-"));
const active = new Set();
const cli = async (...args) => (await run(binary, [...args, "--data", data], { timeout: 5000 })).stdout.trim();

async function start(env = {}) {
  const listeners = [];
  try {
    for (let i = 0; i < 2; i++) {
      const s = createServer();
      listeners.push(s);
      s.listen(0, "127.0.0.1");
      await once(s, "listening");
    }
    const child = spawn(binary, ["run", "--app", data, "--data", data, "--launcher-fds", "3,4,5"], {
      stdio: ["ignore", "ignore", "inherit", ...listeners.map(s => s._handle.fd), "pipe"],
      env: { ...process.env, ...env },
    });
    const ended = once(child, "exit");
    const peer = { child, ended };
    active.add(peer);
    const fd = child.stdio[5];
    const lines = createInterface({ input: fd })[Symbol.asyncIterator]();
    return {
      child, ended,
      mcpPort: listeners[0].address().port,
      send(message) { fd.write(JSON.stringify(message) + "\n"); },
      async next(key) {
        for (;;) {
          const { value, done } = await lines.next();
          if (done) break;
          const message = JSON.parse(value);
          if (Object.hasOwn(message, key)) return message[key];
        }
        throw new Error("control channel ended before " + key);
      },
    };
  } finally {
    for (const s of listeners) s.close();
  }
}

try {
  const ids = await Promise.all(Array.from({ length: 4 }, () => cli("id")));
  const path = join(data, "mesh", "secret.key");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const seed = await readFile(path);
  assert.equal(seed.length, 32);
  const key = createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]) });
  const expected = createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  assert.ok(ids.every(id => id === expected));

  await writeFile(join(data, "BUILD"), "");
  const gpuBin = join(data, "gpu-bin");
  await mkdir(gpuBin);
  await writeFile(join(gpuBin, "nvidia-smi"), "#!/bin/sh\nprintf '%s\\n' 'Fixture NVIDIA, 8192, 1024, 17'\n", { mode: 0o700 });
  const a = await start({
    PATH: `${gpuBin}:${process.env.PATH ?? ""}`,
    STILLFAIL_LOCAL_ADMIN: "1",
    STILLFAIL_PARTS_DOOR: "1",
  });
  assert.equal(await a.next("ready"), true);
  assert.equal(await a.next("serving"), "admin");

  const local = `http://127.0.0.1:${a.mcpPort}`;
  const expectedGpu = { name: "Fixture NVIDIA", memoryTotalBytes: 8589934592, memoryUsedBytes: 1073741824, busy: 0.17 };
  const deadline = AbortSignal.timeout(5000);
  for (;;) {
    const host = await fetch(local + "/admin-api/host", { signal: deadline });
    assert.equal(host.status, 200);
    const sampled = (await host.json()).gpus;
    if (sampled !== null) {
      assert.deepEqual(sampled.find(gpu => gpu.name === expectedGpu.name), expectedGpu);
      break;
    }
    await delay(25, undefined, { signal: deadline });
  }
  const describe = await fetch(local + "/parts/ask/remote.describe", {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: deadline,
  });
  assert.equal(describe.status, 200);
  assert.deepEqual((await describe.json()).load.gpus.find(gpu => gpu.name === expectedGpu.name), expectedGpu);
  assert.match(await cli("status"), /0\.1\.0/);
  const snapshot = JSON.parse(await cli("heap", "--json")).path;
  assert.equal(JSON.parse(await readFile(snapshot)).pid, a.child.pid);
  assert.equal((await stat(snapshot)).mode & 0o777, 0o600);
  assert.equal(await cli("channel", "beta"), "beta");
  assert.equal(await cli("channel"), "beta");

  const carry = { "live.plans": [["a", 3]], "live.tails": [1], vault: { queued: [] } };
  a.send({ op: "carried", carried: carry });
  const b = await start();
  assert.equal(await b.next("taking"), true);
  a.send({ op: "handover" });
  assert.deepEqual(await a.next("carry"), carry);
  assert.deepEqual(await a.ended, [0, null]);
  b.send({ op: "carried", carried: carry });
  assert.equal(await b.next("serving"), "admin");
  b.send({ op: "drain" });
  assert.equal(await b.next("drained"), "idle");
  // A station taking over writes its own in run/ before this one has gone (a Node one's ports.json as it starts, its
  // status.sock renamed in, hub.json as it takes the sessions up): this one leaves what is not its own as it stops.
  const runDir = join(data, "run");
  const taker = { hub: `{"pid":${process.pid}}\n`, ports: `{"admin":${b.child.pid}}\n`, health: `{"pid":${process.pid}}\n`, mcp: `{"port":${b.child.pid}}\n` };
  for (const [name, text] of Object.entries(taker)) {
    await writeFile(join(runDir, `${name}.json.next`), text);
    await rename(join(runDir, `${name}.json.next`), join(runDir, `${name}.json`));
  }
  await writeFile(join(runDir, "status.sock.next"), "");
  await rename(join(runDir, "status.sock.next"), join(runDir, "status.sock"));
  b.send({ op: "handover" });
  assert.deepEqual(await b.next("carry"), carry);
  assert.deepEqual(await b.ended, [0, null]);
  for (const [name, text] of Object.entries(taker)) assert.equal(await readFile(join(runDir, `${name}.json`), "utf8"), text, `the next station's ${name}.json left as it wrote it`);
  await access(join(runDir, "status.sock"));

  // On its own, it leaves nothing of its own in run/ as it stops.
  const alone = await mkdtemp(join(tmpdir(), "host-alone-"));
  try {
    await writeFile(join(alone, "BUILD"), "");
    const c = spawn(binary, ["run", "--app", alone, "--data", alone, "--port", "0"], { stdio: ["ignore", "ignore", "inherit"] });
    const cEnded = once(c, "exit");
    active.add({ child: c, ended: cEnded });
    for (let i = 0; ; i++) {
      try { await access(join(alone, "run", "mcp.json")); break; } catch { assert.ok(i < 200, "the station on its own never served"); await new Promise(r => setTimeout(r, 50)); }
    }
    for (const name of ["ports.json", "mcp.json", "hub.json", "health.json", "status.sock"]) await access(join(alone, "run", name));
    c.kill("SIGTERM");
    assert.deepEqual(await cEnded, [0, null]);
    for (const name of ["ports.json", "mcp.json", "hub.json", "health.json", "status.sock"]) {
      await assert.rejects(access(join(alone, "run", name)), `${name} left behind`);
    }
  } finally {
    await rm(alone, { recursive: true, force: true });
  }
} finally {
  for (const { child, ended } of active) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await ended;
  }
  await rm(data, { recursive: true, force: true });
}
