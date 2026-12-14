// The station host as Windows' launcher runs it (run_windows.rs `spawn`): its channel a named pipe the launcher serves
// (`--launcher-pipe`), the launcher's own ports told as its (`--launcher-ports`), its run directory held by host.lock and
// answered on an AF_UNIX status.sock. Usage: node pion/station-host/tests/windows_lifecycle.mjs <stillfail-station-pion.exe>
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const run = promisify(execFile);
const binary = process.argv[2];
assert.ok(binary, "usage: windows_lifecycle.mjs <stillfail-station-pion.exe>");
const data = await mkdtemp(join(tmpdir(), "host-win-"));
const active = new Set();
const servers = [];
const cli = async (...args) => (await run(binary, [...args, "--data", data], { timeout: 20000 })).stdout.trim();
// The version its `--version` says (the release's BUILD, as Node's `appDir`: 0.1.<n>), which `status` says too.
const releaseVersion = async () => (await run(binary, ["--version"], { timeout: 20000 })).stdout.trim().split(/\s+/)[1];
const step = (what) => console.log(`windows_lifecycle: ${what}`);

// A launcher's end of the channel: the pipe it serves, the one connection the station opens, its lines.
async function start(n, ports) {
  const name = `\\\\.\\pipe\\stillfail-host-test-${process.pid}-${n}`;
  const server = createServer();
  servers.push(server);
  server.listen(name);
  await once(server, "listening");
  const connected = once(server, "connection");
  const child = spawn(binary, ["run", "--app", data, "--data", data, "--launcher-pipe", name, "--launcher-ports", ports.join(","), "--launcher-carries"], {
    env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_SCREEN_SVC: join(data, "missing-screen-service.exe") },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const ended = once(child, "exit");
  active.add({ child, ended });
  const [socket] = await Promise.race([connected, ended.then(([code]) => { throw new Error(`station ${n} ended (${code}) before opening its pipe`); })]);
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  return {
    child,
    ended,
    send(message) { socket.write(JSON.stringify(message) + "\n"); },
    async next(key) {
      for (;;) {
        const { value, done } = await lines.next();
        if (done) break;
        const message = JSON.parse(value);
        if (Object.hasOwn(message, key)) return message;
      }
      throw new Error(`station ${n}'s channel ended before ${key}`);
    },
  };
}

try {
  // --version: one line of four tokens (pion/station-main/AGENTS.md), what the launcher's probe takes.
  const version = (await run(binary, ["--version"], { timeout: 20000 })).stdout.trim();
  step(`--version: ${version}`);
  const tokens = version.split(/\s+/);
  assert.equal(tokens.length, 4, version);
  assert.equal(tokens[0], "stillfail-station-pion");
  assert.match(tokens[2], /^roles:\S*whole/);
  assert.match(tokens[3], /^commands:\S*\bid\b/);

  // id: the same key however many ask at once (16 first starts racing), the station's Ed25519 seed kept in mesh/secret.key.
  const ids = await Promise.all(Array.from({ length: 16 }, () => cli("id")));
  const seed = await readFile(join(data, "mesh", "secret.key"));
  assert.equal(seed.length, 32);
  const key = createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]) });
  const expected = createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  assert.ok(ids.every((id) => id === expected), `ids ${ids.join(", ")} are not ${expected}`);
  step(`id: ${expected}`);

  await writeFile(join(data, "BUILD"), "");
  const runDir = join(data, "run");
  const ports = [47713, 47714];
  const a = await start(1, ports);
  assert.equal((await a.next("ready")).ready, true);
  const served = [await a.next("serving"), await a.next("serving")];
  assert.deepEqual(served.map((s) => s.serving).sort(), ["admin", "mcp"]);
  for (const s of served) assert.ok(s.port > 0 && s.port < 65536, JSON.stringify(s));
  step(`serving: ${JSON.stringify(served)}`);
  // Its run directory: the lock it holds, its status socket (AF_UNIX), the launcher's ports as the ones it is reached on.
  for (const name of ["host.lock", "status.sock", "ports.json"]) await access(join(runDir, name));
  const told = JSON.parse(await readFile(join(runDir, "ports.json"), "utf8"));
  assert.equal(told.admin, ports[1], JSON.stringify(told));
  assert.equal(JSON.parse(await readFile(join(runDir, "mcp.json"), "utf8")).port, ports[0]);
  assert.ok((await cli("status")).includes(await releaseVersion()), "status says the release's version");
  step("status answered on status.sock");

  // The agents door serves these local administration routes. The fake launcher does not forward its public port.
  const { port: agentsPort } = served.find(({ serving }) => serving === "mcp");
  const admin = `http://127.0.0.1:${agentsPort}/admin-api`;
  const overview = await fetch(admin + "/overview", { signal: AbortSignal.timeout(10000) });
  assert.equal(overview.status, 200);
  assert.deepEqual((await overview.json()).screenService, {
    on: false, running: false, canChange: false, available: false, manage: true,
  });
  const changeScreenService = body => fetch(admin + "/screen-service", {
    method: "PUT", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(20000),
  });
  assert.equal((await changeScreenService('{"on":"true"}')).status, 400);
  const unavailable = await changeScreenService('{"on":true}');
  assert.equal(unavailable.status, 409, await unavailable.text());
  step("screen service unavailable with no bundled binary");

  // A second station on its own finds the directory held, and says so.
  const second = await run(binary, ["run", "--app", data, "--data", data, "--port", "0"], { timeout: 20000 }).then(() => 0, (e) => e.code);
  assert.equal(second, 3, "a second station took a held run directory");
  step("a second station refused the held directory (exit 3)");

  // Handed over to the next on another pipe, carrying what the launcher gave it.
  // Vault raw payload fields (rawSecretJunk) must be stripped on import, while valid vault state
  // (keeper.boxes) must be re-exported cleanly across both Windows handovers (a -> b -> c).
  const carriedBox = ["r_lc_box", Buffer.from("0123456789abcdef0123456789abcdef").toString("base64"), "ws_lc", Math.floor(Date.now() / 1000) + 3600];
  const carry = {
    "live.plans": [["a", 3]],
    "live.tails": [1],
    vault: {
      keeper: { boxes: [carriedBox], held: [] },
      unsaved: [],
      rawSecretJunk: "must-be-stripped",
    },
  };
  // (where the transcripts' readings stood as it took over is no word of where they stand now: handed none, the next
  // station asks its readers)
  const expectedCarry = {
    "live.plans": [],
    "live.tails": [],
    vault: {
      keeper: { boxes: [carriedBox], held: [], pool: [] },
      unsaved: [],
    },
  };
  a.send({ op: "carried", carried: carry });
  const b = await start(2, ports);
  assert.equal((await b.next("taking")).taking, true);
  a.send({ op: "handover" });
  const carried = (await a.next("carry")).carry;
  assert.deepEqual(carried, expectedCarry, "handover must strip raw vault payload and re-export imported vault state");
  assert.deepEqual(await a.ended, [0, null]);
  // The launcher gives the next what the first handed it (run_windows.rs), which it hands on as it came at its own turn.
  b.send({ op: "carried", carried });
  // (its ready said before it waited, as it took the channel: lifecycle.pion `acquire`)
  await b.next("serving");
  step("handed over: the first ended 0, the next serving");
  assert.ok((await cli("status")).includes(await releaseVersion()), "status says the release's version");
  const c = await start(3, ports);
  assert.equal((await c.next("taking")).taking, true);
  b.send({ op: "handover" });
  assert.deepEqual((await b.next("carry")).carry, expectedCarry);
  assert.deepEqual(await b.ended, [0, null]);
  await c.next("serving");
  step("handed over again: what it was given handed on as it came");

  // Stopped by its launcher: exit 0, nothing of its own left in run/ but the launcher's ports.json and mcp.json (the
  // port the agents left running know, which the next launcher takes again).
  c.send({ op: "stop" });
  assert.deepEqual(await c.ended, [0, null]);
  for (const name of ["status.sock", "hub.json", "health.json"]) {
    await assert.rejects(access(join(runDir, name)), `${name} left behind`);
  }
  assert.ok((await stat(join(runDir, "ports.json"))).isFile(), "the launcher's ports.json taken away");
  assert.ok((await stat(join(runDir, "mcp.json"))).isFile(), "the launcher's mcp.json taken away");
  step("stopped: exit 0, run/ left clean");
} finally {
  for (const { child, ended } of active) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await ended;
  }
  for (const s of servers) s.close();
  await rm(data, { recursive: true, force: true, maxRetries: 5 });
}
