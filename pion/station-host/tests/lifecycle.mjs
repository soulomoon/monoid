// Run the launcher protocol without mesh or an agent runtime.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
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
const chromePath = process.env.STILLFAIL_TEST_CHROME_HANDOVER;
const chromeFixture = chromePath ? await import("./chrome_handover_fixture.mjs") : null;
const farviewRelease = process.env.STILLFAIL_TEST_FARVIEW_HANDOVER;
const farviewFixture = farviewRelease ? (await import("./farview_handover_fixture.mjs")).farviewHandoverFixture(data, farviewRelease) : null;
let chrome;
const cli = async (...args) => (await run(binary, [...args, "--data", data], { timeout: 5000 })).stdout.trim();

async function start(env = {}, extraArgs = ["--launcher-carries"], dir = data) {
  const listeners = [];
  try {
    for (let i = 0; i < 2; i++) {
      const s = createServer();
      listeners.push(s);
      s.listen(0, "127.0.0.1");
      await once(s, "listening");
    }
    const child = spawn(binary, ["run", "--app", dir, "--data", dir, "--launcher-fds", "3,4,5", ...extraArgs], {
      stdio: ["ignore", "ignore", "inherit", ...listeners.map(s => s._handle.fd), "pipe"],
      env: { ...process.env, STILLFAIL_JOB_CGROUP: "0", ...env },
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
  assert.match(await cli("status"), /0\.1\.0/);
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
  const expectedCarry = {
    "live.plans": [["a", 3]],
    "live.tails": [1],
    vault: {
      keeper: { boxes: [carriedBox], held: [] },
      unsaved: [],
    },
  };
  a.send({ op: "carried", carried: carry });
  const b = await start();
  assert.equal(await b.next("taking"), true);
  a.send({ op: "handover" });
  const outA = await a.next("carry");
  assert.deepEqual(outA, expectedCarry, "handover must strip raw vault payload and re-export imported vault state");
  assert.deepEqual(await a.ended, [0, null]);
  b.send({ op: "carried", carried: outA });
  assert.equal(await b.next("serving"), "admin");
  assert.equal((await stat(mcpSock)).mode & 0o777, 0o600, "mcp.sock recreated 0o600 after handover");
  assert.equal((await unixReq(mcpSock, "/mcp", "POST", "{}")).status, 401, "mcp.sock serves /mcp after handover");
  if (chromeFixture) await chromeFixture.chromeHandoverAfter(`http://127.0.0.1:${b.mcpPort}`, data, chrome);
  await farviewFixture?.adopted(`http://127.0.0.1:${b.mcpPort}`);
  b.send({ op: "drain" });
  assert.equal(await b.next("drained"), "idle");
  // A station taking over writes its own in run/ before this one has gone (a Node one's ports.json as it starts, its
  // status.sock and mcp.sock renamed in, hub.json as it takes the sessions up): this one leaves what is not its own as it stops.
  const runDir = join(data, "run");
  const taker = { hub: `{"pid":${process.pid}}\n`, ports: `{"admin":${b.child.pid}}\n`, health: `{"pid":${process.pid}}\n`, mcp: `{"port":${b.child.pid}}\n` };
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

  // Old launcher without --launcher-carries must NOT receive a carry frame on handover and must still exit cleanly.
  const oldDir = await mkdtemp(join(tmpdir(), "host-old-launcher-"));
  try {
    await writeFile(join(oldDir, "BUILD"), "");
    const oldLauncher = await start({}, [], oldDir);
    assert.equal(await oldLauncher.next("ready"), true);
    assert.equal(await oldLauncher.next("serving"), "admin");
    oldLauncher.send({ op: "handover" });
    await assert.rejects(() => oldLauncher.next("carry"), /control channel ended before carry/);
    assert.deepEqual(await oldLauncher.ended, [0, null]);
  } finally {
    await rm(oldDir, { recursive: true, force: true });
  }

  // Parity(launcher-carry): launcher closing its end of the control channel first stops the station cleanly once (exit 0, no crash/SIGPIPE).
  const closedDir = await mkdtemp(join(tmpdir(), "host-launcher-closed-"));
  try {
    await writeFile(join(closedDir, "BUILD"), "");
    const closedLauncher = await start({}, ["--launcher-carries", "--launcher-heartbeat"], closedDir);
    assert.equal(await closedLauncher.next("ready"), true);
    assert.equal(await closedLauncher.next("serving"), "admin");
    closedLauncher.child.stdio[5].destroy();
    assert.deepEqual(await closedLauncher.ended, [0, null]);
  } finally {
    await rm(closedDir, { recursive: true, force: true });
  }

  // On its own, it leaves nothing of its own in run/ as it stops.
  await farviewFixture?.nodeAdopted();
  const alone = await mkdtemp(join(tmpdir(), "host-alone-"));
  try {
    await writeFile(join(alone, "BUILD"), "");
    const c = spawn(binary, ["run", "--app", alone, "--data", alone, "--port", "0"], { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, STILLFAIL_JOB_CGROUP: "0" } });
    const cEnded = once(c, "exit");
    active.add({ child: c, ended: cEnded });
    for (let i = 0; ; i++) {
      try { await access(join(alone, "run", "mcp.json")); break; } catch { assert.ok(i < 200, "the station on its own never served"); await new Promise(r => setTimeout(r, 50)); }
    }
    for (const name of ["ports.json", "mcp.json", "hub.json", "health.json", "status.sock", "mcp.sock"]) await access(join(alone, "run", name));
    c.kill("SIGTERM");
    assert.deepEqual(await cEnded, [0, null]);
    for (const name of ["ports.json", "mcp.json", "hub.json", "health.json", "status.sock", "mcp.sock"]) {
      await assert.rejects(access(join(alone, "run", name)), `${name} left behind`);
    }
  } finally {
    await rm(alone, { recursive: true, force: true });
  }

  // Real-binary CLI E2E for `stillfail-station-pion agy-upstream-proxy`: complete stdout/stderr drain on exit,
  // live CONNECT relay + env scrubbing + unverified fail-open, and abrupt wrapper SIGKILL recovery (child stdin EOF).
  if (process.platform !== "win32") {
    const proxyDir = await mkdtemp(join(tmpdir(), "host-agy-proxy-"));
    const echoSrv = createServer((sock) => sock.pipe(sock));
    try {
      echoSrv.listen(0, "127.0.0.1");
      await once(echoSrv, "listening");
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
      const drainChild = spawn(binary, ["agy-upstream-proxy", "--verified", "--", process.execPath, drainScript], {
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
      await writeFile(
        eofChildScript,
        `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.stdout.write("READY\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
setTimeout(() => process.exit(99), 30000);
`,
      );
      const killWrap = spawn(binary, ["agy-upstream-proxy", "--verified", "--", process.execPath, eofChildScript], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, STILLFAIL_AGY_STATE_DIR: stateDir },
      });
      await new Promise((resolve, reject) => {
        let s = "";
        const t = setTimeout(() => reject(new Error("eof-child not ready")), 5000);
        killWrap.stdout.on("data", (c) => {
          s += c.toString("utf8");
          if (s.includes("READY\n")) { clearTimeout(t); resolve(); }
        });
      });
      const childPid = Number((await readFile(pidFile, "utf8")).trim());
      assert.ok(childPid > 1);
      killWrap.kill("SIGKILL");
      await once(killWrap, "exit");
      let childGone = false;
      for (let i = 0; i < 60; i++) {
        try { process.kill(childPid, 0); } catch { childGone = true; break; }
        await delay(25);
      }
      assert.equal(childGone, true, "child must exit on stdin EOF immediately after abrupt wrapper SIGKILL");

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
        const gcProc = spawn(binary, ["agy-upstream-proxy", "--verified", "--", gcScript], {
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
      await rm(proxyDir, { recursive: true, force: true });
    }
  }
  // Parity(json-startup): real compiled binary `run --app ... --launcher-pipe unused` refuses unreadable
  // cloud.json and config.json with exit 1, writes matching <data>/run/handoff-error, and leaks neither SyntaxError nor contents.
  {
    const jsDir = await mkdtemp(join(tmpdir(), "pion-json-startup-"));
    try {
      await mkdir(join(jsDir, "mesh"), { recursive: true });
      const hidden = "%TSD-Header-###%private-content";
      const cfgPath = join(jsDir, "config.json");
      const cloudPath = join(jsDir, "mesh", "cloud.json");
      await writeFile(cfgPath, JSON.stringify({ language: "en" }));
      await writeFile(cloudPath, hidden);
      const runStart = (extraEnv = {}) =>
        new Promise((resolve) => {
          const p = spawn(binary, ["run", "--app", join(jsDir, "app"), "--launcher-pipe", "unused", "--data", jsDir], {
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
    } finally {
      await rm(jsDir, { recursive: true, force: true });
    }
  }
} finally {
  for (const { child, ended } of active) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await ended;
  }
  try {
    await farviewFixture?.close();
    if (chromeFixture) await chromeFixture.closeFixtureChrome(chrome);
  }
  finally { await rm(data, { recursive: true, force: true }); }
}
