// Run the launcher protocol without mesh or an agent runtime.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { once } from "node:events";
import { watch } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { psField } from "../../../station/test/child-processes.ts";
import { setTimeout as delay } from "node:timers/promises";

const binary = process.argv[2];

// Everything this run starts or makes it owns, registered as it is made: each process (the leader of a process group of
// its own, so what it starts goes with it), listener and directory. A case that fails halts the run: no process starts
// after that (checked as one is spawned, never before an await), and at the end every process group is killed and
// waited for, every listener closed, then every directory removed, and the first failure thrown.
const owned = { procs: new Set(), servers: new Set(), dirs: new Set() };
let halted = false;
let firstFailure;
function launch(command, args, options = {}) {
  if (halted) throw new Error("halted: another case failed");
  const child = spawn(command, args, { ...options, detached: true });
  const proc = { child, ended: once(child, "exit") };
  owned.procs.add(proc);
  return proc;
}
const killGroup = (child) => { try { process.kill(-child.pid, "SIGKILL"); } catch {} };
/// A command's output, refused on an exit other than 0 or past `timeout` ms (its group killed then).
async function run(command, args, { timeout, env } = {}) {
  const { child } = launch(command, args, { stdio: ["ignore", "pipe", "pipe"], env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  const timer = setTimeout(() => killGroup(child), timeout);
  const [code, signal] = await once(child, "close");
  clearTimeout(timer);
  if (code !== 0) throw Object.assign(new Error(`${command} ${args.join(" ")} ended ${code ?? signal}: ${stderr}`), { stdout, stderr });
  return { stdout, stderr };
}
async function tempDir(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  owned.dirs.add(dir);
  return dir;
}
async function listening(server) {
  owned.servers.add(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}
/// The end of the run: every process group killed and gone (its leader's exit waited for, then the group's last
/// member, at most 5 s), every listener closed, every directory removed.
async function reapAll() {
  for (const { child } of owned.procs) killGroup(child);
  for (const { child, ended } of owned.procs) {
    await ended;
    for (const until = Date.now() + 5000; Date.now() < until; await delay(10)) {
      try { process.kill(-child.pid, 0); } catch { break; }
    }
  }
  for (const server of owned.servers) server.close();
  for (const dir of owned.dirs) await rm(dir, { recursive: true, force: true });
}

const data = await tempDir("host-life-");
const chromePath = process.env.STILLFAIL_TEST_CHROME_HANDOVER;
const chromeFixture = chromePath ? await import("./chrome_handover_fixture.mjs") : null;
const farviewRelease = process.env.STILLFAIL_TEST_FARVIEW_HANDOVER;
const farviewFixture = farviewRelease ? (await import("./farview_handover_fixture.mjs")).farviewHandoverFixture(data, farviewRelease) : null;
let chrome;
const cli = async (...args) => (await run(binary, [...args, "--data", data], { timeout: 5000 })).stdout.trim();
// The version its `--version` says (the release's BUILD, as Node's `appDir`: 0.1.<n>), which `status` says too.
const releaseVersion = async () => (await run(binary, ["--version"], { timeout: 20000 })).stdout.trim().split(/\s+/)[1];

/// Resolves once `file` exists: looked at as anything under its directory's parent changes (and once at first),
/// failing after `ms`.
const appears = (file, ms) => new Promise((resolve, reject) => {
  const watcher = watch(dirname(dirname(file)), { recursive: true }, () => look());
  const timer = setTimeout(() => { watcher.close(); reject(new Error(`${file} never appeared`)); }, ms);
  const look = () => access(file).then(() => { clearTimeout(timer); watcher.close(); resolve(); }, () => {});
  look();
});

async function start(env = {}, extraArgs = ["--launcher-carries"], dir = data) {
  const listeners = [];
  try {
    for (let i = 0; i < 2; i++) {
      const s = createServer();
      listeners.push(s);
      s.listen(0, "127.0.0.1");
      await once(s, "listening");
    }
    const { child, ended } = launch(binary, ["run", "--app", dir, "--data", dir, "--launcher-fds", "3,4,5", ...extraArgs], {
      stdio: ["ignore", "ignore", "inherit", ...listeners.map(s => s._handle.fd), "pipe"],
      env: { ...process.env, STILLFAIL_JOB_CGROUP: "0", ...env },
    });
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
  // a, b taking over from it, then the test standing in for the next one: one chain, in this data directory.
  const handedOver = async () => {
    // (all four waited for, a failed one too, before its failure is thrown: none writes after the run ends)
    const asked = await Promise.allSettled(Array.from({ length: 4 }, () => cli("id")));
    const refused = asked.find((r) => r.status === "rejected");
    if (refused) throw refused.reason;
    const ids = asked.map((r) => r.value);
    const path = join(data, "mesh", "secret.key");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const seed = await readFile(path);
    assert.equal(seed.length, 32);
    const key = createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]) });
    const expected = createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
    assert.ok(ids.every(id => id === expected));

    await writeFile(join(data, "BUILD"), "");
    if (chromeFixture || farviewFixture) await writeFile(join(data, "config.json"), JSON.stringify({ browser: { binary: chromePath, farview: farviewRelease },
      profiles: [{ id: "local", runtime: "claude", home: join(data, "account"), access: { kind: "subscription" } }] }));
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
    assert.ok((await cli("status")).includes(await releaseVersion()), "status says the release's version");
    const mcpSock = join(data, "run", "mcp.sock");
    const unixReq = (sockPath, path, method, body = "") => new Promise((resolve, reject) => {
      const req = http.request({ socketPath: sockPath, path, method, headers: { Host: "localhost", "Content-Type": "application/json" } }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.end(body);
    });
    assert.equal((await stat(mcpSock)).mode & 0o777, 0o600, "mcp.sock must be 0o600");
    assert.equal((await unixReq(mcpSock, "/mcp", "POST", "{}")).status, 401, "mcp.sock accepts Host: localhost and reaches /mcp auth");
    assert.equal((await unixReq(mcpSock, "/health", "GET")).status, 404, "mcp.sock exposes only /mcp");
    const snapshot = JSON.parse(await cli("heap", "--json")).path;
    assert.equal(JSON.parse(await readFile(snapshot)).pid, a.child.pid);
    assert.equal((await stat(snapshot)).mode & 0o777, 0o600);
    assert.equal(await cli("channel", "beta"), "beta");
    assert.equal(await cli("channel"), "beta");
    if (chromeFixture) chrome = await chromeFixture.chromeHandoverBefore(local, data);
    await farviewFixture?.open(local);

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
    const b = await start();
    assert.equal(await b.next("taking"), true);
    a.send({ op: "handover" });
    const outA = await a.next("carry");
    assert.deepEqual(outA, expectedCarry, "handover must strip raw vault payload, re-export imported vault state, and hand no live readings it was given");
    assert.deepEqual(await a.ended, [0, null]);
    b.send({ op: "carried", carried: outA });
    assert.equal(await b.next("serving"), "admin");
    // b first writes run/health.json once it holds the run directory, before it says it is serving.
    assert.equal(JSON.parse(await readFile(join(data, "run", "health.json"), "utf8")).pid, b.child.pid, "health.json is the next station's");
    assert.equal((await stat(mcpSock)).mode & 0o777, 0o600, "mcp.sock recreated 0o600 after handover");
    assert.equal((await unixReq(mcpSock, "/mcp", "POST", "{}")).status, 401, "mcp.sock serves /mcp after handover");
    if (chromeFixture) await chromeFixture.chromeHandoverAfter(`http://127.0.0.1:${b.mcpPort}`, data, chrome);
    await farviewFixture?.adopted(`http://127.0.0.1:${b.mcpPort}`);
    b.send({ op: "drain" });
    assert.equal(await b.next("drained"), "idle");
    // A station taking over writes its own in run/ before this one has gone (a Node one's ports.json as it starts, its
    // status.sock and mcp.sock renamed in, hub.json as it takes the sessions up): this one leaves what is not its own as it stops.
    const runDir = join(data, "run");
    const taker = { hub: `{"pid":${process.pid}}\n`, ports: `{"admin":${b.child.pid}}\n`, mcp: `{"port":${b.child.pid}}\n` };
    for (const [name, text] of Object.entries(taker)) {
      await writeFile(join(runDir, `${name}.json.next`), text);
      await rename(join(runDir, `${name}.json.next`), join(runDir, `${name}.json`));
    }
    await writeFile(join(runDir, "status.sock.next"), "");
    await rename(join(runDir, "status.sock.next"), join(runDir, "status.sock"));
    await writeFile(join(runDir, "mcp.sock.next"), "");
    await rename(join(runDir, "mcp.sock.next"), join(runDir, "mcp.sock"));
    b.send({ op: "handover" });
    assert.deepEqual(await b.next("carry"), expectedCarry);
    assert.deepEqual(await b.ended, [0, null]);
    for (const [name, text] of Object.entries(taker)) assert.equal(await readFile(join(runDir, `${name}.json`), "utf8"), text, `the next station's ${name}.json left as it wrote it`);
    await access(join(runDir, "status.sock"));
    await access(join(runDir, "mcp.sock"));

    await farviewFixture?.nodeAdopted();
  };
  // The cases below each have a directory of their own and run beside that chain, not after it: a station starts in
  // seconds on a slow runner, and six of them one after another were all of the 20 s this file is given.
  const oldLauncher = async () => {
    // Old launcher without --launcher-carries must NOT receive a carry frame on handover and must still exit cleanly.
    const oldDir = await tempDir("host-old-launcher-");
    await writeFile(join(oldDir, "BUILD"), "");
    const oldLauncher = await start({}, [], oldDir);
    assert.equal(await oldLauncher.next("ready"), true);
    assert.equal(await oldLauncher.next("serving"), "admin");
    oldLauncher.send({ op: "handover" });
    await assert.rejects(() => oldLauncher.next("carry"), /control channel ended before carry/);
    assert.deepEqual(await oldLauncher.ended, [0, null]);
  };
  const closedLauncher = async () => {
    // Parity(launcher-carry): launcher closing its end of the control channel first stops the station cleanly once (exit 0, no crash/SIGPIPE).
    const closedDir = await tempDir("host-launcher-closed-");
    await writeFile(join(closedDir, "BUILD"), "");
    const closedLauncher = await start({}, ["--launcher-carries", "--launcher-heartbeat"], closedDir);
    assert.equal(await closedLauncher.next("ready"), true);
    assert.equal(await closedLauncher.next("serving"), "admin");
    closedLauncher.child.stdio[5].destroy();
    assert.deepEqual(await closedLauncher.ended, [0, null]);
  };
  const onItsOwn = async () => {
    // On its own, it leaves nothing of its own in run/ as it stops.
    const alone = await tempDir("host-alone-");
    await writeFile(join(alone, "BUILD"), "");
    const { child: c, ended: cEnded } = launch(binary, ["run", "--app", alone, "--data", alone, "--port", "0"], { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, STILLFAIL_JOB_CGROUP: "0" } });
    await appears(join(alone, "run", "mcp.json"), 10_000);
    for (const name of ["ports.json", "mcp.json", "hub.json", "health.json", "status.sock", "mcp.sock"]) await access(join(alone, "run", name));
    c.kill("SIGTERM");
    assert.deepEqual(await cEnded, [0, null]);
    for (const name of ["ports.json", "mcp.json", "hub.json", "health.json", "status.sock", "mcp.sock"]) {
      await assert.rejects(access(join(alone, "run", name)), `${name} left behind`);
    }
  };
  const agyProxy = async () => {
    // Real-binary CLI E2E for `stillfail-station-pion agy-upstream-proxy`: complete stdout/stderr drain on exit,
    // live CONNECT relay + env scrubbing + unverified fail-open, and abrupt wrapper SIGKILL recovery (child stdin EOF).
    if (process.platform !== "win32") {
      const proxyDir = await tempDir("host-agy-proxy-");
      const echoSrv = createServer((sock) => sock.pipe(sock));
      try {
        await listening(echoSrv);
        const echoPort = echoSrv.address().port;
        const stateDir = join(proxyDir, "state");
        await mkdir(stateDir, { recursive: true });

        // (a) Complete drain: child writes 2 MiB stdout + 512 KiB stderr and exits 0 immediately; zero truncation.
        const drainScript = join(proxyDir, "drain.mjs");
        await writeFile(
          drainScript,
          `import { createHash } from "node:crypto";
const out = Buffer.concat([Buffer.alloc(2 * 1024 * 1024 - 8, 0x41), Buffer.from("END_OUT!")]);
const err = Buffer.concat([Buffer.alloc(512 * 1024 - 8, 0x45), Buffer.from("END_ERR!")]);
process.stdout.write(out);
process.stderr.write(err);
process.stdout.end(() => process.stderr.end(() => process.exit(0)));
`,
        );
        const { child: drainChild } = launch(binary, ["agy-upstream-proxy", "--verified", "--", process.execPath, drainScript], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, STILLFAIL_AGY_STATE_DIR: stateDir },
        });
        const outChunks = [];
        const errChunks = [];
        drainChild.stdout.on("data", (c) => outChunks.push(c));
        drainChild.stderr.on("data", (c) => errChunks.push(c));
        const [drainCode] = await once(drainChild, "close");
        assert.equal(drainCode, 0, "drain wrapper must exit 0");
        const gotOut = Buffer.concat(outChunks);
        const gotErr = Buffer.concat(errChunks);
        assert.equal(gotOut.length, 2 * 1024 * 1024, "2 MiB stdout drained completely without truncation");
        assert.equal(gotErr.length, 512 * 1024, "512 KiB stderr drained completely without truncation");
        assert.equal(gotOut.subarray(-8).toString("utf8"), "END_OUT!");
        assert.equal(gotErr.subarray(-8).toString("utf8"), "END_ERR!");
        const wantOutSha = createHash("sha256").update(Buffer.concat([Buffer.alloc(2 * 1024 * 1024 - 8, 0x41), Buffer.from("END_OUT!")])).digest("hex");
        assert.equal(createHash("sha256").update(gotOut).digest("hex"), wantOutSha, "stdout byte-for-byte SHA-256");

        // (b) Live CONNECT tunnel through AGY_LLM_GATEWAY_PROXY_URL + diagnostic env scrubbing.
        const relayScript = join(proxyDir, "relay.mjs");
        await writeFile(
          relayScript,
          `import { connect } from "node:net";
const rawUrl = process.env.AGY_LLM_GATEWAY_PROXY_URL ?? "";
const u = new URL(rawUrl);
const auth = Buffer.from(u.username + ":" + u.password).toString("base64");
const sock = connect(Number(u.port), u.hostname, () => {
  sock.write("CONNECT 127.0.0.1:${echoPort} HTTP/1.1\\r\\nHost: 127.0.0.1:${echoPort}\\r\\nProxy-Authorization: Basic " + auth + "\\r\\n\\r\\n");
});
let buf = Buffer.alloc(0);
let tunneled = false;
sock.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  if (!tunneled) {
    const idx = buf.indexOf("\\r\\n\\r\\n");
    if (idx < 0) return;
    const head = buf.subarray(0, idx).toString("utf8");
    if (!head.startsWith("HTTP/1.1 200 ")) process.exit(4);
    tunneled = true;
    buf = buf.subarray(idx + 4);
    sock.write("PING_PURE_PION_RELAY");
  }
  if (tunneled && buf.toString("utf8") === "PING_PURE_PION_RELAY") {
    process.stdout.write(JSON.stringify({
      url: rawUrl,
      nodeDebug: process.env.NODE_DEBUG ?? null,
      ca: process.env.NODE_EXTRA_CA_CERTS ?? null,
      echo: buf.toString("utf8"),
    }) + "\\n");
    sock.end();
    process.exit(0);
  }
});
`,
        );
        const relayRes = await run(
          binary,
          ["agy-upstream-proxy", "--verified", "--", process.execPath, relayScript],
          {
            timeout: 5000,
            env: {
              ...process.env,
              STILLFAIL_AGY_STATE_DIR: stateDir,
              NODE_DEBUG: "http",
              NODE_EXTRA_CA_CERTS: "/tmp/keep-ca.pem",
            },
          },
        );
        const relayInfo = JSON.parse(relayRes.stdout.trim());
        assert.match(relayInfo.url, /^http:\/\/p:[0-9a-f]{48}@127\.0\.0\.1:\d+$/);
        assert.equal(relayInfo.nodeDebug, null, "NODE_DEBUG scrubbed");
        assert.equal(relayInfo.ca, "/tmp/keep-ca.pem", "NODE_EXTRA_CA_CERTS preserved");
        assert.equal(relayInfo.echo, "PING_PURE_PION_RELAY");

        // (c) Unverified version fails open (no AGY_LLM_GATEWAY_PROXY_URL, NODE_DEBUG preserved).
        const fakeUnver = join(proxyDir, "fake-unver.sh");
        await writeFile(
          fakeUnver,
          `#!/bin/sh
if [ "$1" = "--version" ]; then printf '1.5.20-rc.1\\n'; exit 0; fi
printf '%s|%s\\n' "\${AGY_LLM_GATEWAY_PROXY_URL:-NONE}" "\${NODE_DEBUG:-NONE}"
`,
          { mode: 0o755 },
        );
        const unverRes = await run(
          binary,
          ["agy-upstream-proxy", "--", fakeUnver, "acp"],
          {
            timeout: 5000,
            env: { ...process.env, STILLFAIL_AGY_STATE_DIR: stateDir, NODE_DEBUG: "http" },
          },
        );
        assert.equal(unverRes.stdout.trim(), "NONE|http", "unverified version fails open cleanly");

        // (d) Abrupt wrapper SIGKILL: child observes immediate stdin EOF and exits (no silent hang / orphan).
        const pidFile = join(proxyDir, "child.pid");
        const eofChildScript = join(proxyDir, "eof-child.mjs");
        let lifeline;
        let killWrap;
        let childPid = 0;
        try {
          // (the child holds a connection to this test as long as it lives: its end is told as the connection closes)
          lifeline = await listening(createServer());
          const held = once(lifeline, "connection").then(([sock]) => { sock.resume(); return once(sock, "close"); });
          await writeFile(
            eofChildScript,
            `import { writeFileSync } from "node:fs";
import { connect } from "node:net";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
connect(${lifeline.address().port}, "127.0.0.1", () => process.stdout.write("READY\\n"));
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
setTimeout(() => process.exit(99), 30000);
`,
          );
          killWrap = launch(binary, ["agy-upstream-proxy", "--verified", "--", process.execPath, eofChildScript], {
            stdio: ["pipe", "pipe", "pipe"],
            env: { ...process.env, STILLFAIL_AGY_STATE_DIR: stateDir },
          }).child;
          await new Promise((resolve, reject) => {
            let s = "";
            const t = setTimeout(() => reject(new Error("eof-child not ready")), 5000);
            killWrap.stdout.on("data", (c) => {
              s += c.toString("utf8");
              if (s.includes("READY\n")) { clearTimeout(t); resolve(); }
            });
          });
          childPid = Number((await readFile(pidFile, "utf8")).trim());
          assert.ok(childPid > 1);
          killWrap.kill("SIGKILL");
          await once(killWrap, "exit");
          // (its connection closed, and then the process itself no longer runs: gone, or a zombie not yet reaped)
          const closed = await Promise.race([held.then(() => true), delay(1500).then(() => false)]);
          const state = closed ? psField(childPid, "stat") : "running";
          const childGone = state === "" || state.startsWith("Z");
          assert.equal(childGone, true, `child must exit on stdin EOF immediately after abrupt wrapper SIGKILL (closed ${closed}, state ${JSON.stringify(state)})`);
        } finally {
          lifeline?.close();
          if (killWrap && killWrap.exitCode === null && killWrap.signalCode === null) killWrap.kill("SIGKILL");
          // (its PID is in the file before it says READY: read here when READY never came)
          if (childPid <= 1) childPid = Number(await readFile(pidFile, "utf8").catch(() => "0"));
          if (childPid > 1 && !["", "Z"].includes(psField(childPid, "stat").slice(0, 1))) process.kill(childPid, "SIGKILL");
        }

        // (e) Grandchild inheriting fd 1/2 stays alive after agy exits: wrapper must exit with child's
        //     status after bounded post-exit drain rather than hanging forever for stdout/stderr EOF.
        const gcPidFile = join(proxyDir, "grandchild.pid");
        const gcScript = join(proxyDir, "grandchild-holder.sh");
        await writeFile(
          gcScript,
          `#!/bin/sh
sleep 30 &
printf '%s\\n' "$!" > ${JSON.stringify(gcPidFile)}
printf 'CHILD_DONE\\n'
exit 7
`,
          { mode: 0o755 },
        );
        let gcPid = 0;
        try {
          const { child: gcProc } = launch(binary, ["agy-upstream-proxy", "--verified", "--", gcScript], {
            stdio: ["pipe", "pipe", "pipe"],
            env: { ...process.env, STILLFAIL_AGY_STATE_DIR: stateDir },
          });
          let gcOut = "";
          gcProc.stdout.on("data", (c) => { gcOut += c.toString("utf8"); });
          const gcExit = await new Promise((resolve, reject) => {
            const t = setTimeout(() => { gcProc.kill("SIGKILL"); reject(new Error("wrapper hung waiting on grandchild stdout/stderr EOF")); }, 4000);
            gcProc.on("exit", (code, sig) => { clearTimeout(t); resolve({ code, sig }); });
          });
          gcPid = Number((await readFile(gcPidFile, "utf8")).trim());
          assert.equal(gcExit.code, 7, "wrapper must return child's exact exit code without hanging on grandchild fds");
          assert.equal(gcExit.sig, null);
          assert.ok(gcOut.includes("CHILD_DONE\n"), "wrapper must still drain child's own stdout before exiting");
        } finally {
          if (gcPid > 1) {
            try { process.kill(gcPid, "SIGKILL"); } catch {}
          }
        }
      } finally {
        echoSrv.close();
      }
    }
  };
  const jsonStartup = async () => {
    // Parity(json-startup): real compiled binary `run --app ... --launcher-pipe unused` refuses unreadable
    // cloud.json and config.json with exit 1, writes matching <data>/run/handoff-error, and leaks neither SyntaxError nor contents.
    {
      const jsDir = await tempDir("pion-json-startup-");
      await mkdir(join(jsDir, "mesh"), { recursive: true });
      const hidden = "%TSD-Header-###%private-content";
      const cfgPath = join(jsDir, "config.json");
      const cloudPath = join(jsDir, "mesh", "cloud.json");
      await writeFile(cfgPath, JSON.stringify({ language: "en" }));
      await writeFile(cloudPath, hidden);
      const runStart = (extraEnv = {}) =>
        new Promise((resolve) => {
          const { child: p } = launch(binary, ["run", "--app", join(jsDir, "app"), "--launcher-pipe", "unused", "--data", jsDir], {
            stdio: ["ignore", "pipe", "pipe"],
            env: { ...process.env, STILLFAIL_CONFIG: cfgPath, ...extraEnv },
          });
          let stderr = "";
          p.stderr.on("data", (c) => { stderr += c.toString("utf8"); });
          p.on("close", (code) => resolve({ code, stderr }));
        });
      const r1 = await runStart();
      assert.equal(r1.code, 1, `unreadable cloud.json must exit 1: ${r1.stderr}`);
      assert.doesNotMatch(r1.stderr, /SyntaxError|private-content/);
      const ho1 = await readFile(join(jsDir, "run", "handoff-error"), "utf8");
      assert.equal(ho1.trim(), r1.stderr.trim(), "handoff-error must match stderr for cloud.json");

      await writeFile(cfgPath, hidden);
      await writeFile(cloudPath, JSON.stringify({ origin: "https://example.test" }));
      const r2 = await runStart();
      assert.equal(r2.code, 1, `unreadable config.json must exit 1: ${r2.stderr}`);
      assert.doesNotMatch(r2.stderr, /SyntaxError|private-content/);
      const ho2 = await readFile(join(jsDir, "run", "handoff-error"), "utf8");
      assert.equal(ho2.trim(), r2.stderr.trim(), "handoff-error must match stderr for config.json");
      assert.equal(await readFile(cfgPath, "utf8"), hidden, "config.json must not be clobbered");
    }
  };
  // (two lanes, so at most two stations start at once, each starting three: the chain and then a launcher closing its
  // end, and the other cases one after another)
  // A lane that fails halts the run (no process starts after it, every process group killed) and both lanes are waited
  // for before anything is removed.
  const lane = async (cases) => {
    try {
      for (const each of cases) await each();
    } catch (error) {
      if (!halted) firstFailure = error;
      halted = true;
      for (const { child } of owned.procs) killGroup(child);
      throw error;
    }
  };
  await Promise.allSettled([lane([handedOver, closedLauncher]), lane([oldLauncher, onItsOwn, agyProxy, jsonStartup])]);
} catch (error) {
  // (a failure outside the lanes)
  if (!halted) firstFailure = error;
  halted = true;
} finally {
  try {
    await farviewFixture?.close();
    if (chromeFixture) await chromeFixture.closeFixtureChrome(chrome);
  } finally {
    await reapAll();
  }
}
if (halted) throw firstFailure;
