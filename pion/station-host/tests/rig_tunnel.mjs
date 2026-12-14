// Real compiled-ELF `stillfail/http/1` multi-stream Rig device tunnel E2E:
// - Node `cloud.json` (`rig` + `joined[].rig`) & `rig/grants.json` Ed25519-signed devices (default `open: false`)
// - `(ws, station)` isolation (zero cross-workspace leakage)
// - `probe: true` zero-dial & zero `last-used` renewal
// - Single QUIC `stillfail/http/1` connection carrying concurrent streams + clean single-stream reclamation
// - Real-time workspace-leave immediate tunnel cut & restart recovery
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign as nodeSign } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { installFixtureClaude, readFixturePrompts } from "./claude_fixture.mjs";
import { psField } from "../../../station/test/child-processes.ts";

// station_use tells its agent its request in words (rigs/tool.ts `said`), the request id among them: the request is
// read from the asking station's store, as it keeps it.
function asked(res, dir) {
  const text = res.content?.[0]?.text ?? "";
  const id = /^Your request (\S+) for /.exec(text)?.[1];
  assert.ok(id, `station_use names its request: ${text}`);
  const db = new DatabaseSync(join(dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
  try {
    const row = db.prepare("SELECT body FROM rig_requests WHERE id = ?1").get(id);
    assert.ok(row, `request ${id} kept: ${text}`);
    return JSON.parse(row.body);
  } finally {
    db.close();
  }
}

// The host can reuse an idle HTTP connection just as Node closes it. WebSocket upgrades use a separate event.
function createControlPlane(handle) {
  return createHttpServer((req, res) => {
    res.setHeader("connection", "close");
    if (handle) return handle(req, res);
    res.statusCode = 404;
    res.end();
  });
}

// How many requests station_use's `done` says it handed back (rigs/module.ts `done`: "Handed back: a (id), b (id).").
function handedBack(res) {
  const text = res.content?.[0]?.text ?? "";
  return /^Handed back: (.*)\. What this chat ran there is stopped\.$/.exec(text)?.[1].split(", ").length ?? 0;
}

const require = createRequire(import.meta.url);
const { WebSocketServer } = createRequire(new URL("../../../station/package.json", import.meta.url))("ws");
const { RigGrants } = await import("../../../station/src/rig/grants.ts");
const { RigAdds } = await import("../../../station/src/rigs/adds.ts");
const { Cloud } = await import("../../../station/src/cloud/state.ts");
const { makeGrantKeysAndSigner, openAdminConn, adminCall } = await import("./e2e/member-door.ts");
// A card as the clients show it, and who decides it: the TypeScript core's `cardShown` (its `type`, `assignee`,
// options and `rigAsk`, all a rig's card says) and `decider`, written out here so this test needs no client core.
const trimmed = (v) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const cardShown = (card) => {
  const v = { type: typeof card?.type === "string" ? card.type : "" };
  for (const f of ["assignee", "assigneeText"]) if (card?.[f] !== undefined) v[f] = card[f];
  if (v.type === "options") {
    const all = (Array.isArray(card?.options) ? card.options : []).filter((o) => trimmed(o?.label) !== null);
    v.options = [...all.filter((o) => o?.recommended !== true), ...all.filter((o) => o?.recommended === true)];
  }
  const r = card?.rig;
  const req = trimmed(r?.request);
  const rig = trimmed(r?.rig);
  if (req !== null && rig !== null) {
    const out = {
      request: req, rig, name: typeof r?.name === "string" ? r.name : "",
      owner: typeof r?.owner === "string" ? r.owner : "",
      reason: typeof r?.reason === "string" ? r.reason : "",
      timeoutKind: typeof r?.timeout?.kind === "string" ? r.timeout.kind : "idle",
      timeoutSeconds: typeof r?.timeout?.seconds === "number" ? r.timeout.seconds : 0,
      session: typeof r?.session === "string" ? r.session : "",
      chat: typeof r?.chat === "string" ? r.chat : "",
      title: typeof r?.title === "string" ? r.title : "",
      by: typeof r?.by === "string" ? r.by : "",
    };
    for (const f of ["status", "why"]) {
      const s = trimmed(r?.outcome?.[f]);
      if (s !== null) out[f] = s;
    }
    const dev = trimmed(r?.device);
    if (dev !== null) {
      out.device = dev;
      out.deviceName = typeof r?.deviceName === "string" ? r.deviceName : "";
    }
    const targetStation = trimmed(r?.targetStation);
    if (targetStation !== null) out.station = targetStation;
    if (typeof r?.outcome?.delivered === "boolean") out.delivered = r.outcome.delivered;
    if (typeof r?.outcome?.until === "number") out.until = r.outcome.until;
    const granted = r?.outcome?.timeout;
    if (typeof granted?.kind === "string" && out.status === "granted") {
      out.grantedKind = granted.kind;
      out.grantedSeconds = typeof granted?.seconds === "number" ? granted.seconds : 0;
    }
    v.rigAsk = out;
  }
  return v;
};
const decider = (card, creator) => trimmed(card?.assignee) ?? trimmed(creator?.email) ?? trimmed(creator?.id);
const binary = process.argv[2];
const meshNative = process.env.STILLFAIL_MESH_NATIVE;

function canonical(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest();
}

function entryHash(e) {
  const { sig: _sig, ...rest } = e;
  return sha256(Buffer.from(`stillfail-lock/1\n${canonical(rest)}`)).toString("hex");
}

function makeOwner(sub) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pubHex = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const keyId = `ed25519:${pubHex}`;
  const signHex = (bytes) => nodeSign(null, bytes, privateKey).toString("hex");
  const base = {
    v: 1,
    ws: `person:${sub}`,
    seq: 0,
    prev: null,
    at: 1700000000,
    kind: "genesis",
    body: { sub, device: { key: keyId, id: "11".repeat(32), label: "Lin Phone" } },
  };
  const h = entryHash(base);
  const sig = signHex(Buffer.concat([Buffer.from("stillfail-lock/1 sig\0"), Buffer.from(h, "hex")]));
  const chain = [{ ...base, sig: { key: keyId, alg: "Ed25519", sig } }];
  const signRig = (kind, body) => {
    const digest = sha256(Buffer.from(canonical(body)));
    const msg = Buffer.concat([Buffer.from(`stillfail-rig-${kind}/1\0`), digest]);
    return { body, sig: { key: keyId, sig: signHex(msg) } };
  };
  const signLockEntry = (entryBase) => {
    const eh = entryHash(entryBase);
    const esig = signHex(Buffer.concat([Buffer.from("stillfail-lock/1 sig\0"), Buffer.from(eh, "hex")]));
    return { hash: eh, entry: { ...entryBase, sig: { key: keyId, alg: "Ed25519", sig: esig } } };
  };
  return { genesis: h, chain, keyId, pubHex, signRig, signLockEntry };
}

async function until(check, ms = 12000, stepMs = 50) {
  const deadline = Date.now() + ms;
  let lastErr;
  do {
    try { return await check(); } catch (e) { lastErr = e; }
    await delay(stepMs);
  } while (Date.now() < deadline);
  throw lastErr;
}

async function readHead(stream) {
  let buf = Buffer.alloc(0);
  while (true) {
    const nl = buf.indexOf(10);
    if (nl >= 0) {
      return { head: JSON.parse(buf.subarray(0, nl).toString("utf8")), carry: buf.subarray(nl + 1) };
    }
    const chunk = await stream.read();
    if (chunk === null) throw new Error("EOF before head line");
    buf = Buffer.concat([buf, chunk]);
  }
}

async function readAll(stream, carry = Buffer.alloc(0)) {
  const parts = carry.length > 0 ? [carry] : [];
  while (true) {
    const chunk = await stream.read();
    if (chunk === null) break;
    parts.push(chunk);
  }
  return Buffer.concat(parts).toString("utf8");
}

async function freeUdpAddr() {
  const sock = createSocket("udp4");
  sock.bind(0, "127.0.0.1");
  await once(sock, "listening");
  const addr = "127.0.0.1:" + sock.address().port;
  sock.close();
  await once(sock, "close");
  return addr;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isGroupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function readProcCmdline(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (process.platform === "linux") {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    } catch {
      return null;
    }
  }
  const out = psField(pid, "args");
  return out.length > 0 ? out : null;
}

function readProcPpid(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen < 0) return null;
      const ppid = Number(stat.slice(closeParen + 2).split(" ")[1]);
      return Number.isInteger(ppid) ? ppid : null;
    } catch {
      return null;
    }
  }
  const out = psField(pid, "ppid");
  const ppid = Number(out);
  return out !== "" && Number.isInteger(ppid) ? ppid : null;
}

// Reap detached `stillfail-runner` + child agent processes left behind when a test stops
// `stillfail-station-pion` with SIGTERM (by design, handover keeps runners alive). Every PID
// is identity-verified against `root` (or live ppid === verified runner) so reused PIDs are
// never signaled on shared hosts.
function collectOwnedRunnerTargets(root) {
  const needles = [root];
  try {
    const rp = realpathSync(root);
    if (rp !== root) needles.push(rp);
  } catch {}
  const dataDirs = [root];
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) dataDirs.push(join(root, entry.name));
    }
  } catch {}
  const children = new Map();
  const runners = new Set();
  const validPid = (v) => typeof v === "number" && Number.isInteger(v) && v > 1 && v !== process.pid && v !== process.ppid;
  for (const dataDir of dataDirs) {
    const runnersDir = join(dataDir, "run", "runners");
    if (!existsSync(runnersDir)) continue;
    for (const name of readdirSync(runnersDir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const info = JSON.parse(readFileSync(join(runnersDir, name), "utf8"));
        let verifiedRunner = null;
        if (validPid(info.runner)) {
          const cmd = readProcCmdline(info.runner);
          if (cmd && needles.some((d) => cmd.includes(d))) {
            verifiedRunner = info.runner;
            runners.add(info.runner);
          }
        }
        for (const [v, killGroup] of [[info.pgid, true], [info.pid, false]]) {
          if (!validPid(v)) continue;
          const cmd = readProcCmdline(v);
          const ownedByCmd = Boolean(cmd && needles.some((d) => cmd.includes(d)));
          const ownedByRunner = verifiedRunner !== null && readProcPpid(v) === verifiedRunner;
          if (ownedByCmd || ownedByRunner) {
            children.set(v, (children.get(v) ?? false) || killGroup);
          }
        }
      } catch {}
    }
  }
  const targets = [];
  for (const [pid, killGroup] of children) targets.push({ pid, killGroup });
  for (const pid of runners) {
    if (!children.has(pid)) targets.push({ pid, killGroup: false });
  }
  return targets;
}

async function cleanupTestRoot(root) {
  const targets = collectOwnedRunnerTargets(root);
  const killed = [];
  for (const { pid, killGroup } of targets) {
    if (isPidAlive(pid) || (killGroup && isGroupAlive(pid))) {
      killed.push({ pid, killGroup });
      if (killGroup) {
        try { process.kill(-pid, "SIGKILL"); } catch {}
      }
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  }
  if (killed.length > 0) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (killed.every(({ pid, killGroup }) => !isPidAlive(pid) && (!killGroup || !isGroupAlive(pid)))) break;
      await delay(25);
    }
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

describe("rig_tunnel", { concurrency: 3 }, () => {
// Once every case ended, the file ends: what a failed case left open (a station, a socket, an endpoint) is named and the
// process exits rather than waiting on it until the job's deadline cuts it.
after(() => {
  setTimeout(() => {
    process.stderr.write(`rig_tunnel: still open after every case ended: ${JSON.stringify(process.getActiveResourcesInfo())}\n`);
    process.exit(process.exitCode || 1);
  }, 5000).unref();
});
test("stillfail/http/1 multi-stream rig tunnel, cloud.json persistence, probe no-touch, workspace-leave cut, and restart recovery", async (t) => {
  assert.ok(binary, "pass compiled host binary as argv[2]");
  assert.ok(meshNative, "set STILLFAIL_MESH_NATIVE to mesh.node");

  const root = await mkdtemp(join(tmpdir(), "n3-rig-tunnel-"));
  t.after(() => cleanupTestRoot(root));
  const rigDir = join(root, "rig");
  const rigId = execFileSync(binary, ["id", "--data", rigDir], { encoding: "utf8" }).trim();
  const rigAddr = await freeUdpAddr();
  await writeFile(join(rigDir, "BUILD"), "99");
  await mkdir(join(rigDir, "homes/local"), { recursive: true });
  await mkdir(join(rigDir, "rig"), { recursive: true });
  await writeFile(join(rigDir, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: "homes/local" }] }));

  // Echo servers for ws-home and ws-joined devices, counting accepted TCP connections.
  let homeAccepted = 0;
  const echoHome = createNetServer((s) => {
    homeAccepted += 1;
    s.on("data", (d) => s.write(d));
    s.on("end", () => s.end());
    s.on("error", () => {});
  });
  let joinedAccepted = 0;
  const echoJoined = createNetServer((s) => {
    joinedAccepted += 1;
    s.on("data", (d) => s.write(d));
    s.on("end", () => s.end());
    s.on("error", () => {});
  });
  echoHome.listen(0, "127.0.0.1");
  echoJoined.listen(0, "127.0.0.1");
  await Promise.all([once(echoHome, "listening"), once(echoJoined, "listening")]);
  const homePort = echoHome.address().port;
  const joinedPort = echoJoined.address().port;

  // Real iroh QUIC peer station endpoint.
  const addon = require(meshNative);
  const peerEp = await addon.bind({
    secretKey: randomBytes(32),
    relayUrls: [],
    alpns: [],
    discovery: false,
    dht: false,
    bindAddr: "127.0.0.1:0",
  });
  const peerId = peerEp.id();

  const owner = makeOwner("user-lin");
  const nowSecs = Math.floor(Date.now() / 1000);
  const usedAtMs = (nowSecs - 120) * 1000;
  const expectedUntil = Math.floor(usedAtMs / 1000) + 3600;
  const devHome = "1111111111111111";
  const devJoined = "2222222222222222";

  const dHome = owner.signRig("device", {
    v: 1, sub: "user-lin", ws: "ws-home", rig: rigId, at: nowSecs - 200, removed: false,
    device: { id: devHome, name: "Home Box", kind: "tcp", target: `127.0.0.1:${homePort}` },
  });
  const dJoined = owner.signRig("device", {
    v: 1, sub: "user-lin", ws: "ws-joined", rig: rigId, at: nowSecs - 200, removed: false,
    device: { id: devJoined, name: "Joined Box", kind: "tcp", target: `127.0.0.1:${joinedPort}` },
  });
  const gHome = owner.signRig("grant", {
    v: 1, sub: "user-lin", ws: "ws-home", rig: rigId, station: peerId, session: "s1", chat: "CHAT/s1",
    request: "req-home-1", title: "Home Chat", by: "lin@example.com",
    timeout: { kind: "idle", seconds: 3600 }, at: nowSecs - 300, exp: nowSecs + 7200, device: devHome,
  });
  const gJoined = owner.signRig("grant", {
    v: 1, sub: "user-lin", ws: "ws-joined", rig: rigId, station: peerId, session: "s2", chat: "CHAT/s2",
    request: "req-joined-1", title: "Joined Chat", by: "lin@example.com",
    timeout: { kind: "idle", seconds: 3600 }, at: nowSecs - 300, exp: nowSecs + 7200, device: devJoined,
  });
  await writeFile(join(rigDir, "rig/grants.json"), JSON.stringify({
    chains: { [owner.genesis]: owner.chain },
    devices: { "ws-home": { [devHome]: dHome }, "ws-joined": { [devJoined]: dJoined } },
    scopedGrants: {
      "ws-home": { "req-home-1": { signed: gHome, usedAt: usedAtMs } },
      "ws-joined": { "req-joined-1": { signed: gJoined, usedAt: usedAtMs } },
    },
  }));

  const rigSelf = { owner: "user-lin", owner_email: "lin@example.com", owner_name: "Lin", person: owner.genesis };
  const peersList = [{ id: rigId, name: "rig-box", ips: [rigAddr] }, { id: peerId, name: "peer-box", ips: [] }];
  let includeJoined = true;
  const makeState = () => ({
    workspace: "ws-full",
    workspace_name: "Full",
    name: "rig-box",
    peers: peersList,
    relay_urls: [],
    relay_url: "",
    revocations: [],
    grant_keys: null,
    joined: [
      { workspace: "ws-home", workspace_name: "Home Rig", name: "rig-box", peers: peersList, revocations: [], rig: rigSelf },
      ...(includeJoined
        ? [{ workspace: "ws-joined", workspace_name: "Joined Rig", name: "rig-box", peers: peersList, revocations: [], rig: rigSelf }]
        : []),
    ],
  });

  const makeWsStateFrame = () => {
    const st = makeState();
    return { type: "state", ...st, workspaces: st.joined };
  };
  const httpServer = createControlPlane();
  const wss = new WebSocketServer({ server: httpServer });
  let liveWs = null;
  wss.on("connection", (ws) => {
    liveWs = ws;
    ws.send(JSON.stringify(makeWsStateFrame()));
    ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const origin = "http://127.0.0.1:" + httpServer.address().port;

  let child = null;
  let ended = null;
  const startRig = async () => {
    await writeFile(join(rigDir, "mesh/cloud.json"), JSON.stringify({ origin, station: rigId, ...makeState() }));
    child = spawn(binary, ["run", "--data", rigDir, "--app", rigDir], {
      env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: rigAddr },
      stdio: ["ignore", "ignore", "inherit"],
    });
    ended = once(child, "exit");
    const mcpPort = await until(async () => JSON.parse(await readFile(join(rigDir, "run/mcp.json"), "utf8")).port);
    await until(async () => assert.equal(JSON.parse(await readFile(join(rigDir, "run/presence.json"), "utf8")).online, true));
    // Wait until rig startup sync finishes loading ws-home rig.
    await until(async () => {
      const r = await fetch(`http://127.0.0.1:${mcpPort}/rigs?workspace=ws-home`);
      assert.equal(r.status, 200);
      const doc = await r.json();
      assert.equal(doc.rigs.length, 1);
      assert.equal(doc.rigs[0].devices.length, 1);
      assert.equal(doc.rigs[0].devices[0].open, false);
    });
    return mcpPort;
  };
  const stopRig = async () => {
    if (!child) return;
    child.kill("SIGTERM");
    assert.deepEqual(await ended, [0, null]);
    child = null;
    ended = null;
  };

  try {
    const mcpPort = await startRig();

    // Open ONE single `stillfail/http/1` QUIC control connection to the Rig!
    const conn = await peerEp.connect({ id: rigId, ips: [rigAddr] }, Buffer.from("stillfail/http/1"), []);

    // 1. Unapproved session -> 403 (default `open: false`).
    {
      const st = await conn.openBi();
      await st.write(Buffer.from(JSON.stringify({ workspace: "ws-home", device: devHome, session: "unapproved", tcp: true, probe: true }) + "\n"));
      await st.finish();
      const { head, carry } = await readHead(st);
      const body = await readAll(st, carry);
      assert.equal(head.status, 403, `expected 403, got ${head.status}: ${body}`);
    }

    // 2. Cross-workspace device (`devJoined` in `ws-home`) -> 404 (`(ws, station)` isolation).
    {
      const st = await conn.openBi();
      await st.write(Buffer.from(JSON.stringify({ workspace: "ws-home", device: devJoined, session: "s1", tcp: true, probe: true }) + "\n"));
      await st.finish();
      const { head } = await readHead(st);
      await readAll(st);
      assert.equal(head.status, 404, "cross-workspace device must return 404");
    }

    // 3. `probe: true` on granted session -> 200, ZERO dial (`homeAccepted === 0`), ZERO `last-used` renewal!
    {
      const st = await conn.openBi();
      await st.write(Buffer.from(JSON.stringify({ workspace: "ws-home", device: devHome, session: "s1", tcp: true, probe: true }) + "\n"));
      await st.finish();
      const { head, carry } = await readHead(st);
      assert.equal(head.status, 200);
      await readAll(st, carry);
      assert.equal(homeAccepted, 0, "probe must never dial the device target");
      const rigsAfterProbe = await (await fetch(`http://127.0.0.1:${mcpPort}/rigs?workspace=ws-home`)).json();
      assert.equal(rigsAfterProbe.rigs[0].grants[0].until, expectedUntil, "probe must never renew last-used");
    }

    // 4. Multi-stream concurrency on the SAME `conn`: Stream A (ws-home) + Stream B (ws-joined) simultaneously!
    const streamA = await conn.openBi();
    await streamA.write(Buffer.from(JSON.stringify({ workspace: "ws-home", device: devHome, session: "s1", tcp: true }) + "\n"));
    const headA = await readHead(streamA);
    assert.equal(headA.status ?? headA.head.status, 200);

    const streamB = await conn.openBi();
    await streamB.write(Buffer.from(JSON.stringify({ workspace: "ws-joined", device: devJoined, session: "s2", tcp: true }) + "\n"));
    const headB = await readHead(streamB);
    assert.equal(headB.head.status, 200);
    await until(() => {
      assert.equal(homeAccepted, 1);
      assert.equal(joinedAccepted, 1);
    }, 5000, 20);

    // Bidirectional echo + clean FIN half-close on Stream A; Stream B MUST remain completely unaffected!
    await streamA.write(Buffer.from("HELLO-HOME-STREAM"));
    await streamA.finish();
    assert.equal(await readAll(streamA, headA.carry), "HELLO-HOME-STREAM");

    // Stream B still echoes cleanly on the SAME `conn` after Stream A reclaimed!
    await streamB.write(Buffer.from("PING-JOINED-1"));
    const gotB1 = await streamB.read();
    assert.equal(gotB1.toString("utf8"), "PING-JOINED-1");

    // 4b. P1-1 + R2 P1-2: Verify Stream A renewed `until` > `expectedUntil` in SQLite AND wrote `usedAt` back to `rig/grants.json`
    // so production Node `RigGrants` immediately observes the renewed `until` on handover!
    const rigsAfterOpen = await (await fetch(`http://127.0.0.1:${mcpPort}/rigs?workspace=ws-home`)).json();
    const renewedUntil = rigsAfterOpen.rigs[0].grants[0].until;
    assert.ok(renewedUntil > expectedUntil, `expected renewed until (${renewedUntil}) > initial (${expectedUntil})`);
    const wsSelf = { id: rigId, workspace: "ws-home", owner: "user-lin", person: owner.genesis };
    const nodeGrants = new RigGrants({
      path: join(rigDir, "rig/grants.json"),
      selfFor: (ws) => (ws === "ws-home" ? wsSelf : null),
      workspaces: () => [wsSelf],
      busy: () => false,
      stop: () => {},
      running: () => [],
      ended: () => {},
      changed: () => {},
    });
    const nodeView = nodeGrants.view("ws-home");
    assert.ok(nodeView !== null && nodeView.grants.length === 1, "Node RigGrants must load ws-home grant from Pion-updated grants.json");
    assert.ok(
      nodeView.grants[0].until >= renewedUntil,
      `R2 P1-2: Node RigGrants until (${nodeView.grants[0].until}) must observe Pion renewal >= ${renewedUntil} (old ${expectedUntil})`,
    );
    nodeGrants.close();

    // 5. P1-2: Atomic hot-reload of `rig/grants.json` WITHOUT any roster change:
    // rename signed device in `ws-home` AND revoke `req-joined-1` -> `/rigs` updates AND Stream B is cut immediately!
    const dHomeRenamed = owner.signRig("device", {
      v: 1, sub: "user-lin", ws: "ws-home", rig: rigId, at: nowSecs - 100, removed: false,
      device: { id: devHome, name: "Home Box Renamed", kind: "tcp", target: `127.0.0.1:${homePort}` },
    });
    const grantsTmp = join(rigDir, "rig/grants.json.tmp");
    await writeFile(grantsTmp, JSON.stringify({
      chains: { [owner.genesis]: owner.chain },
      devices: { "ws-home": { [devHome]: dHomeRenamed }, "ws-joined": { [devJoined]: dJoined } },
      scopedGrants: { "ws-home": { "req-home-1": { signed: gHome, usedAt: usedAtMs } } },
      scopedRevoked: { "ws-joined": { "req-joined-1": nowSecs + 7200 } },
    }));
    await rename(grantsTmp, join(rigDir, "rig/grants.json"));

    await until(async () => {
      const doc = await (await fetch(`http://127.0.0.1:${mcpPort}/rigs?workspace=ws-home`)).json();
      assert.equal(doc.rigs[0].devices[0].name, "Home Box Renamed");
    }, 5000);

    // Stream B MUST be cut promptly on atomic `rig/grants.json` revocation (P2-1: assertions outside catch).
    let streamBCut = false;
    let streamBErr = null;
    try {
      const chunk = await Promise.race([streamB.read(), delay(3000).then(() => "WAIT")]);
      if (chunk === null) streamBCut = true;
      else if (chunk === "WAIT") streamBErr = new Error("Stream B timed out waiting for cut");
    } catch (e) {
      streamBCut = true;
    }
    assert.equal(streamBErr, null, streamBErr ? String(streamBErr) : "");
    assert.equal(streamBCut, true, "Stream B must be cut promptly on atomic grants.json revocation");

    // 5b. Real-time workspace leave: remove `ws-joined` from `cloud.json` + push state frame -> ws-joined rig disappears!
    includeJoined = false;
    await writeFile(join(rigDir, "mesh/cloud.json"), JSON.stringify({ origin, station: rigId, ...makeState() }));
    if (liveWs) liveWs.send(JSON.stringify(makeWsStateFrame()));
    await until(async () => {
      const doc = await (await fetch(`http://127.0.0.1:${mcpPort}/rigs?workspace=ws-joined`)).json();
      assert.equal(doc.rigs.length, 0);
    }, 5000);

    conn.close(0, "done");

    // 6. Restart recovery + R3 P1-1: after step 5 replaced grants.json with OLD `usedAt`, hot-reload MUST have
    // backfilled the newer SQLite `usedAt` into `rig/grants.json` so Node `RigGrants` sees `until >= renewedUntil`!
    await stopRig();
    const nodeGrantsAfterReload = new RigGrants({
      path: join(rigDir, "rig/grants.json"),
      selfFor: (ws) => (ws === "ws-home" ? wsSelf : null),
      workspaces: () => [wsSelf],
      busy: () => false,
      stop: () => {},
      running: () => [],
      ended: () => {},
      changed: () => {},
    });
    const nodeViewAfterReload = nodeGrantsAfterReload.view("ws-home");
    assert.ok(nodeViewAfterReload !== null && nodeViewAfterReload.grants.length === 1);
    assert.equal(nodeViewAfterReload.devices[0].name, "Home Box Renamed", "hot-reload backfill must preserve device rename");
    assert.ok(
      nodeViewAfterReload.grants[0].until >= renewedUntil,
      `R3 P1-1: Node RigGrants until (${nodeViewAfterReload.grants[0].until}) must NOT regress after external snapshot replace (expected >= ${renewedUntil})`,
    );
    nodeGrantsAfterReload.close();

    const mcpPort2 = await startRig();
    const rigsAfterRestart = await (await fetch(`http://127.0.0.1:${mcpPort2}/rigs?workspace=ws-home`)).json();
    assert.equal(rigsAfterRestart.rigs[0].devices[0].name, "Home Box Renamed");
    assert.ok(
      rigsAfterRestart.rigs[0].grants[0].until >= renewedUntil,
      `P1-1: renewed until (${rigsAfterRestart.rigs[0].grants[0].until}) must NOT regress below ${renewedUntil} (old JSON ${expectedUntil})`,
    );
    const conn2 = await peerEp.connect({ id: rigId, ips: [rigAddr] }, Buffer.from("stillfail/http/1"), []);
    const streamR = await conn2.openBi();
    await streamR.write(Buffer.from(JSON.stringify({ workspace: "ws-home", device: devHome, session: "s1", tcp: true }) + "\n"));
    const headR = await readHead(streamR);
    assert.equal(headR.head.status, 200);
    await streamR.write(Buffer.from("AFTER-RESTART"));
    await streamR.finish();
    assert.equal(await readAll(streamR, headR.carry), "AFTER-RESTART");
    conn2.close(0, "done");
  } finally {
    await stopRig();
    await peerEp.close();
    for (const c of wss.clients) c.terminate();
    wss.close();
    httpServer.close();
    echoHome.close();
    echoJoined.close();
    await cleanupTestRoot(root);
  }
});

test("pure rig-only station (0 full workspaces): allows stillfail/http/1 device tunnel, rejects port-forward and PEER_BYTES_ALPN", async (t) => {
  assert.ok(binary, "pass compiled host binary as argv[2]");
  assert.ok(meshNative, "set STILLFAIL_MESH_NATIVE to mesh.node");

  const root = await mkdtemp(join(tmpdir(), "n3-rig-only-"));
  // (each thing this case makes is let go as the case ends, however it ends: a setup failure included)
  t.after(() => cleanupTestRoot(root));
  const rigDir = join(root, "rig");
  const rigId = execFileSync(binary, ["id", "--data", rigDir], { encoding: "utf8" }).trim();
  const rigAddr = await freeUdpAddr();
  await writeFile(join(rigDir, "BUILD"), "99");
  await mkdir(join(rigDir, "homes/local"), { recursive: true });
  await mkdir(join(rigDir, "rig"), { recursive: true });
  await writeFile(join(rigDir, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: "homes/local" }] }));

  const echo = createNetServer((s) => {
    s.on("data", (d) => s.write(d));
    s.on("end", () => s.end());
    s.on("error", () => {});
  });
  let adbServerAccepted = 0;
  const adbServer = createNetServer((s) => {
    adbServerAccepted += 1;
    s.on("data", (d) => s.write(Buffer.concat([Buffer.from("ADB:"), d])));
    s.on("end", () => s.end());
    s.on("error", () => {});
  });
  let decoyAccepted = 0;
  const decoyTcp = createNetServer((s) => {
    decoyAccepted += 1;
    s.on("data", () => s.write("WRONG-DIRECT-TCP"));
    s.on("end", () => s.end());
    s.on("error", () => {});
  });
  echo.listen(0, "127.0.0.1");
  adbServer.listen(0, "127.0.0.1");
  decoyTcp.listen(0, "127.0.0.1");
  t.after(() => { echo.close(); adbServer.close(); decoyTcp.close(); });
  await Promise.all([once(echo, "listening"), once(adbServer, "listening"), once(decoyTcp, "listening")]);
  const echoPort = echo.address().port;
  const adbServerPort = adbServer.address().port;
  const decoyPort = decoyTcp.address().port;

  // R2 P1-1: Real POSIX PTY echo helper for `kind: "serial"` E2E verification.
  const ptyChild = spawn("python3", ["-u", "-c", `
import os, pty, select, sys
m, s = pty.openpty()
print(os.ttyname(s), flush=True)
while True:
    r, _, _ = select.select([m], [], [], 0.2)
    if r:
        try:
            d = os.read(m, 4096)
            if not d:
                break
            os.write(m, b"PTY:" + d)
        except OSError:
            break
`], { stdio: ["ignore", "pipe", "inherit"] });
  // (ended with the case however it ends, a failure in the setup below too: never left running once this file exits)
  t.after(() => { if (ptyChild.exitCode === null && ptyChild.signalCode === null) ptyChild.kill("SIGKILL"); });
  const ptyPath = await new Promise((resolve, reject) => {
    let buf = "";
    ptyChild.stdout.on("data", (c) => {
      buf += c.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) resolve(buf.slice(0, nl).trim());
    });
    ptyChild.once("exit", (code) => reject(new Error(`pty helper exited early: ${code}`)));
  });

  const addon = require(meshNative);
  const peerEp = await addon.bind({
    secretKey: randomBytes(32),
    relayUrls: [],
    alpns: [],
    discovery: false,
    dht: false,
    bindAddr: "127.0.0.1:0",
  });
  const peerId = peerEp.id();

  const owner = makeOwner("user-lin");
  const nowSecs = Math.floor(Date.now() / 1000);
  const devId = "3333333333333333";
  const adbDevId = "4444444444444444";
  const adbNetDevId = "5555555555555555";
  const serialDevId = "6666666666666666";
  const airplayDevId = "7777777777777777";
  const androidTvDevId = "8888888888888888";
  const androidTvAdbDevId = "9999999999999999";
  const dSigned = owner.signRig("device", {
    v: 1, sub: "user-lin", ws: "ws-rig-only", rig: rigId, at: nowSecs - 200, removed: false,
    device: { id: devId, name: "Pure Rig Box", kind: "tcp", target: `127.0.0.1:${echoPort}` },
  });
  const dAdbSigned = owner.signRig("device", {
    v: 1, sub: "user-lin", ws: "ws-rig-only", rig: rigId, at: nowSecs - 200, removed: false,
    device: { id: adbDevId, name: "Emulator ADB", kind: "adb", target: "emulator-5554" },
  });
  const dAdbNetSigned = owner.signRig("device", {
    v: 1, sub: "user-lin", ws: "ws-rig-only", rig: rigId, at: nowSecs - 200, removed: false,
    device: { id: adbNetDevId, name: "Network ADB", kind: "adb", target: `127.0.0.1:${decoyPort}` },
  });
  const dSerialSigned = owner.signRig("device", {
    v: 1, sub: "user-lin", ws: "ws-rig-only", rig: rigId, at: nowSecs - 200, removed: false,
    device: { id: serialDevId, name: "Serial PTY", kind: "serial", target: ptyPath, baud: 9600 },
  });
  const dAirplaySigned = owner.signRig("device", {
    v: 1, sub: "user-lin", ws: "ws-rig-only", rig: rigId, at: nowSecs - 200, removed: false,
    device: { id: airplayDevId, name: "Lab Apple TV", kind: "airplay", target: "127.0.0.1:7000", protocols: ["airplay", "companion"], paired: true },
  });
  const dAndroidTvSigned = owner.signRig("device", {
    v: 1, sub: "user-lin", ws: "ws-rig-only", rig: rigId, at: nowSecs - 200, removed: false,
    device: { id: androidTvDevId, name: "Lab Shield TV", kind: "android_tv", target: "192.0.2.21:5555", model: "SHIELD TV", protocols: ["atv_remote"], paired: true },
  });
  const dAndroidTvAdbSigned = owner.signRig("device", {
    v: 1, sub: "user-lin", ws: "ws-rig-only", rig: rigId, at: nowSecs - 200, removed: false,
    device: { id: androidTvAdbDevId, name: "Lab Shield TV ADB", kind: "android_tv", target: "192.0.2.21:5555", model: "SHIELD TV ADB", protocols: ["atv_remote", "adb"], paired: true },
  });
  const gSigned = owner.signRig("grant", {
    v: 1, sub: "user-lin", ws: "ws-rig-only", rig: rigId, station: peerId, session: "s-only", chat: "CHAT/s-only",
    request: "req-only-1", title: "Rig Only Chat", by: "lin@example.com",
    timeout: { kind: "idle", seconds: 3600 }, at: nowSecs - 300, exp: nowSecs + 7200, device: devId,
  });
  const gAdb = owner.signRig("grant", {
    v: 1, sub: "user-lin", ws: "ws-rig-only", rig: rigId, station: peerId, session: "s-adb", chat: "CHAT/s-adb",
    request: "req-adb-1", title: "ADB Chat", by: "lin@example.com",
    timeout: { kind: "idle", seconds: 3600 }, at: nowSecs - 300, exp: nowSecs + 7200,
  });
  const writeRigGrants = async (extraScoped = {}) => {
    const tmp = join(rigDir, "rig/grants.json.tmp");
    await writeFile(tmp, JSON.stringify({
      chains: { [owner.genesis]: owner.chain },
      devices: {
        "ws-rig-only": {
          [devId]: dSigned,
          [adbDevId]: dAdbSigned,
          [adbNetDevId]: dAdbNetSigned,
          [serialDevId]: dSerialSigned,
          [airplayDevId]: dAirplaySigned,
          [androidTvDevId]: dAndroidTvSigned,
          [androidTvAdbDevId]: dAndroidTvAdbSigned,
        },
      },
      scopedGrants: {
        "ws-rig-only": {
          "req-only-1": { signed: gSigned, usedAt: (nowSecs - 60) * 1000 },
          "req-adb-1": { signed: gAdb, usedAt: (nowSecs - 60) * 1000 },
          ...extraScoped,
        },
      },
    }));
    await rename(tmp, join(rigDir, "rig/grants.json"));
  };
  await writeRigGrants();

  // Pure rig-only state: top-level workspace has `rig` object, 0 full workspaces!
  const rigSelf = { owner: "user-lin", owner_email: "lin@example.com", owner_name: "Lin", person: owner.genesis };
  const peersList = [{ id: rigId, name: "pure-rig", ips: [rigAddr] }, { id: peerId, name: "peer-box", ips: [] }];
  const state = {
    workspace: "ws-rig-only",
    workspace_name: "Pure Rig",
    name: "pure-rig",
    peers: peersList,
    relay_urls: [],
    relay_url: "",
    revocations: [],
    grant_keys: null,
    rig: rigSelf,
    joined: [],
  };

  const httpServer = createControlPlane();
  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ type: "state", ...state, workspaces: [] }));
    ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const origin = "http://127.0.0.1:" + httpServer.address().port;

  await writeFile(join(rigDir, "mesh/cloud.json"), JSON.stringify({ origin, station: rigId, ...state }));
  const child = spawn(binary, ["run", "--data", rigDir, "--app", rigDir], {
    env: {
      ...process.env,
      STILLFAIL_LOCAL_ADMIN: "1",
      STILLFAIL_NO_DISCOVERY: "1",
      STILLFAIL_MESH_BIND_ADDR: rigAddr,
      ANDROID_ADB_SERVER_PORT: String(adbServerPort),
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const ended = once(child, "exit");

  try {
    const mcpPort = await until(async () => JSON.parse(await readFile(join(rigDir, "run/mcp.json"), "utf8")).port);
    await until(async () => assert.equal(JSON.parse(await readFile(join(rigDir, "run/presence.json"), "utf8")).online, true));
    await until(async () => {
      const r = await fetch(`http://127.0.0.1:${mcpPort}/rigs?workspace=ws-rig-only`);
      assert.equal(r.status, 200);
      const doc = await r.json();
      assert.equal(doc.rigs.length, 1);
      assert.equal(doc.rigs[0].devices.length, 7);
      const serialDev = doc.rigs[0].devices.find((d) => d.id === serialDevId);
      const tcpDev = doc.rigs[0].devices.find((d) => d.id === devId);
      const tvAdbDev = doc.rigs[0].devices.find((d) => d.id === androidTvAdbDevId);
      assert.equal(serialDev?.baud, 9600, "R5 P2-2: GET /rigs must expose signed serial baud");
      assert.equal(tcpDev?.baud, undefined, "non-serial device omits baud");
      assert.deepEqual(tvAdbDev?.protocols, ["atv_remote", "adb"], "GET /rigs must expose signed android_tv protocols");
    });

    // 1. `stillfail/http/1` device tunnel MUST succeed on a pure rig-only station.
    const httpConn = await peerEp.connect({ id: rigId, ips: [rigAddr] }, Buffer.from("stillfail/http/1"), []);
    const devStream = await httpConn.openBi();
    await devStream.write(Buffer.from(JSON.stringify({ workspace: "ws-rig-only", device: devId, session: "s-only", tcp: true }) + "\n"));
    const devHead = await readHead(devStream);
    assert.equal(devHead.head.status, 200, "pure rig-only station must accept stillfail/http/1 device tunnel");
    await devStream.write(Buffer.from("PURE-RIG-OK"));
    const devGot = await devStream.read();
    assert.equal(devGot.toString("utf8"), "PURE-RIG-OK");

    // 1b. R2 P1-1: Standard ADB serial (`emulator-5554`), network ADB (`127.0.0.1:decoyPort`), AND serial PTY (`ptyPath`)
    // MUST all dispatch strictly by `device.kind` (ADB -> local ADB server, serial -> POSIX PTY)!
    const adbProbe = await httpConn.openBi();
    await adbProbe.write(Buffer.from(JSON.stringify({ workspace: "ws-rig-only", device: adbDevId, session: "s-adb", tcp: true, probe: true }) + "\n"));
    await adbProbe.finish();
    const adbHead = await readHead(adbProbe);
    await readAll(adbProbe, adbHead.carry);
    assert.equal(adbHead.head.status, 200, "signed & granted ADB serial device (emulator-5554) probe must return 200");

    // USB ADB serial data exchange -> hits local ADB server.
    const adbUsbStream = await httpConn.openBi();
    await adbUsbStream.write(Buffer.from(JSON.stringify({ workspace: "ws-rig-only", device: adbDevId, session: "s-adb", tcp: true }) + "\n"));
    const adbUsbHead = await readHead(adbUsbStream);
    assert.equal(adbUsbHead.head.status, 200);
    await adbUsbStream.write(Buffer.from("USB-ADB"));
    await adbUsbStream.finish();
    assert.equal(await readAll(adbUsbStream, adbUsbHead.carry), "ADB:USB-ADB");

    // Network ADB serial (`127.0.0.1:decoyPort`) -> MUST still hit local ADB server, NEVER dial decoyPort!
    const adbNetStream = await httpConn.openBi();
    await adbNetStream.write(Buffer.from(JSON.stringify({ workspace: "ws-rig-only", device: adbNetDevId, session: "s-adb", tcp: true }) + "\n"));
    const adbNetHead = await readHead(adbNetStream);
    assert.equal(adbNetHead.head.status, 200);
    await adbNetStream.write(Buffer.from("NET-ADB"));
    await adbNetStream.finish();
    assert.equal(await readAll(adbNetStream, adbNetHead.carry), "ADB:NET-ADB");
    assert.equal(decoyAccepted, 0, "network ADB serial must NEVER bypass local ADB server to dial host:port directly");
    assert.equal(adbServerAccepted, 2, "both USB and network ADB devices must dial local ADB server");

    // Serial PTY device (`kind: "serial"`, signed `baud: 9600`) -> real bidirectional byte exchange + verify stty speed!
    const serialStream = await httpConn.openBi();
    await serialStream.write(Buffer.from(JSON.stringify({ workspace: "ws-rig-only", device: serialDevId, session: "s-adb", tcp: true }) + "\n"));
    const serialHead = await readHead(serialStream);
    assert.equal(serialHead.head.status, 200, "serial PTY device must open cleanly");
    await serialStream.write(Buffer.from("SERIAL-OK"));
    const serialGot = await serialStream.read();
    assert.equal(serialGot.toString("utf8"), "PTY:SERIAL-OK");
    const sttyFlag = process.platform === "darwin" ? "-f" : "-F";
    const sttyOut = execFileSync("stty", [sttyFlag, ptyPath, "-a"], { encoding: "utf8" });
    assert.match(sttyOut, /\b9600\b/, `R3 P1-2: stty must apply signed baud 9600, got: ${sttyOut}`);
    await serialStream.finish();

    // 1c. P1-4: Short-TTL fixed grant opens cleanly, then is AUTOMATICALLY cut on expiry while `devStream` (long grant) stays alive!
    // Issue via atomic grants.json hot-reload right before opening so process startup and prior checks cannot consume its 3s TTL.
    const shortNowMs = Date.now();
    const shortNow = Math.ceil(shortNowMs / 1000);
    const gShort = owner.signRig("grant", {
      v: 1, sub: "user-lin", ws: "ws-rig-only", rig: rigId, station: peerId, session: "s-short", chat: "CHAT/s-short",
      request: "req-short-1", title: "Short TTL Chat", by: "lin@example.com",
      timeout: { kind: "fixed", seconds: 60 }, at: shortNow - 57, exp: shortNow + 3, device: devId,
    });
    await writeRigGrants({ "req-short-1": { signed: gShort, usedAt: shortNowMs } });
    await until(async () => {
      const doc = await (await fetch(`http://127.0.0.1:${mcpPort}/rigs?workspace=ws-rig-only`)).json();
      assert.ok(doc.rigs[0]?.grants?.some((g) => g.session === "s-short"), "short-TTL grant hot-reloaded");
    }, 5000);
    const shortStream = await httpConn.openBi();
    await shortStream.write(Buffer.from(JSON.stringify({ workspace: "ws-rig-only", device: devId, session: "s-short", tcp: true }) + "\n"));
    const shortHead = await readHead(shortStream);
    assert.equal(shortHead.head.status, 200, "short-TTL fixed grant opens while valid");
    await shortStream.write(Buffer.from("BEFORE-EXPIRY"));
    const shortGot = await shortStream.read();
    assert.equal(shortGot.toString("utf8"), "BEFORE-EXPIRY");

    let shortCut = false;
    let shortErr = null;
    try {
      const afterExp = await Promise.race([shortStream.read(), delay(5000).then(() => "TIMEOUT")]);
      if (afterExp === null) shortCut = true;
      else if (afterExp === "TIMEOUT") shortErr = new Error("short-TTL stream was not cut after grant expiry");
    } catch {
      shortCut = true;
    }
    assert.equal(shortErr, null, shortErr ? String(shortErr) : "");
    assert.equal(shortCut, true, "short-TTL active stream must be cut automatically when fixed grant expires");

    // Longer-grant stream `devStream` MUST still be alive after `shortStream` expired!
    await devStream.write(Buffer.from("STILL-ALIVE"));
    await devStream.finish();
    assert.equal(await readAll(devStream), "STILL-ALIVE");

    // 2. Non-device TCP port forward on `stillfail/http/1` MUST still be rejected with 403 (requires full membership).
    const portStream = await httpConn.openBi();
    await portStream.write(Buffer.from(JSON.stringify({ workspace: "ws-rig-only", port: echoPort, tcp: true, probe: true }) + "\n"));
    await portStream.finish();
    const portHead = await readHead(portStream);
    await readAll(portStream, portHead.carry);
    assert.equal(portHead.head.status, 403, "pure rig-only station must reject non-device port forwards");
    httpConn.close(0, "done");

    // 3. `stillfail/station/2` (PEER_BYTES_ALPN) on pure rig-only station (unified RemoteHost):
    //    - rejects disallowed non-rig RPC methods, ungranted sessions, and device-only grants,
    //    - runs `task.prepare -> file.put (binary body) -> task.start -> task.get -> task.log -> task.files -> task.gets -> file.get (whole:true 300,000 bytes)`,
    //    - rejects post-start `file.put`,
    //    - survives clean restart (`task.get` recovers exited task from `<data>/remote/incoming`).
    const peerRpcOn = async (conn, request, bodyBuf = null) => {
      const s = await conn.openBi();
      const env = bodyBuf !== null
        ? { workspace: "ws-rig-only", request, bytes: true }
        : { workspace: "ws-rig-only", request };
      await s.write(Buffer.from(JSON.stringify(env) + "\n"));
      if (bodyBuf !== null && bodyBuf.length > 0) await s.write(bodyBuf);
      await s.finish();
      const { head, carry } = await readHead(s);
      if (head.bytes) {
        const chunks = carry.length > 0 ? [carry] : [];
        for (;;) {
          const ch = await s.read();
          if (ch === null) break;
          chunks.push(ch);
        }
        return { head, body: Buffer.concat(chunks) };
      }
      return { head, body: Buffer.alloc(0) };
    };
    let rpcConn = await peerEp.connect({ id: rigId, ips: [rigAddr] }, Buffer.from("stillfail/station/2"), []);
    const peerRpc = async (request, bodyBuf = null) => (await peerRpcOn(rpcConn, request, bodyBuf)).head;
    try {
      const disallowed = await peerRpc({ method: "move.vault.put", session: "s-adb" });
      assert.match(String(disallowed.error || ""), /method not allowed on rig/i, `disallowed method must be rejected: ${JSON.stringify(disallowed)}`);

      const ungranted = await peerRpc({ method: "task.prepare", session: "s-ungranted", key: "k-deny-1", spec: { name: "deny", command: "echo nope" } });
      assert.match(String(ungranted.error || ""), /no owner-signed grant/i, `ungranted session must be rejected: ${JSON.stringify(ungranted)}`);

      const devOnly = await peerRpc({ method: "task.prepare", session: "s-only", key: "k-deny-2", spec: { name: "deny-dev", command: "echo nope" } });
      assert.match(String(devOnly.error || ""), /no owner-signed grant/i, `device-only grant must not authorize tasks: ${JSON.stringify(devOnly)}`);

      const prep = await peerRpc({ method: "task.prepare", session: "s-adb", key: "k-ok-1", spec: { name: "ok-task", command: "echo RIG-TASK-E2E-OK", small: true } });
      assert.equal(prep.error, undefined, `task.prepare failed: ${JSON.stringify(prep)}`);
      assert.equal(prep.result?.prepared, true);

      const started = await peerRpc({ method: "task.start", session: "s-adb", key: "k-ok-1" });
      assert.equal(started.error, undefined, `task.start failed: ${JSON.stringify(started)}`);

      await until(async () => {
        const g = await peerRpc({ method: "task.get", session: "s-adb", key: "k-ok-1" });
        assert.equal(g.error, undefined, `task.get failed: ${JSON.stringify(g)}`);
        assert.equal(g.result?.job?.state, "exited");
        assert.equal(g.result?.job?.exitCode, 0);
      });

      const logged = await peerRpc({ method: "task.log", session: "s-adb", key: "k-ok-1", lines: 20 });
      assert.equal(logged.error, undefined, `task.log failed: ${JSON.stringify(logged)}`);
      assert.match(String(logged.result?.log || ""), /RIG-TASK-E2E-OK/);

      // P1-1 & P1-3: binary `file.put` -> `task.start` writing 300,000-byte output -> `task.files` -> `task.gets` -> `file.get (whole:true)`.
      const cmd300k = `node -e 'const fs=require("fs");const s=fs.readFileSync("in.txt","utf8");if(s!=="HELLO-RIG-INPUT")process.exit(2);fs.writeFileSync("out.bin",Buffer.alloc(300000,65));'`;
      const prepFile = await peerRpc({ method: "task.prepare", session: "s-adb", key: "k-file-1", spec: { name: "file-task", command: cmd300k, small: true } });
      assert.equal(prepFile.error, undefined, `task.prepare file failed: ${JSON.stringify(prepFile)}`);
      const putIn = await peerRpc({ method: "file.put", session: "s-adb", key: "k-file-1", path: "in.txt", offset: 0, size: 15, final: true }, Buffer.from("HELLO-RIG-INPUT"));
      assert.equal(putIn.error, undefined, `file.put binary body failed: ${JSON.stringify(putIn)}`);

      const startFile = await peerRpc({ method: "task.start", session: "s-adb", key: "k-file-1" });
      assert.equal(startFile.error, undefined, `task.start file failed: ${JSON.stringify(startFile)}`);
      await until(async () => {
        const g = await peerRpc({ method: "task.get", session: "s-adb", key: "k-file-1" });
        assert.equal(g.error, undefined, `task.get file failed: ${JSON.stringify(g)}`);
        assert.equal(g.result?.job?.state, "exited");
        assert.equal(g.result?.job?.exitCode, 0);
      });

      const putLate = await peerRpc({ method: "file.put", session: "s-adb", key: "k-file-1", path: "late.txt", offset: 0, size: 4, final: true }, Buffer.from("LATE"));
      assert.ok(putLate.error, `file.put after start must be rejected: ${JSON.stringify(putLate)}`);

      const filesRes = await peerRpc({ method: "task.files", session: "s-adb", key: "k-file-1", paths: ["out.bin"] });
      assert.equal(filesRes.error, undefined, `task.files failed: ${JSON.stringify(filesRes)}`);

      const getsRes = await peerRpc({ method: "task.gets", tasks: [{ session: "s-adb", key: "k-ok-1" }, { session: "s-adb", key: "k-file-1" }] });
      assert.equal(getsRes.error, undefined, `task.gets failed: ${JSON.stringify(getsRes)}`);
      assert.ok(Array.isArray(getsRes.result?.tasks) && getsRes.result.tasks.length >= 2, `task.gets must return both tasks: ${JSON.stringify(getsRes)}`);

      const gotWhole = await peerRpcOn(rpcConn, { method: "file.get", session: "s-adb", key: "k-file-1", path: "out.bin", whole: true });
      assert.equal(gotWhole.head.error, undefined, `file.get whole:true failed: ${JSON.stringify(gotWhole.head)}`);
      assert.equal(gotWhole.body.length, 300000, `file.get whole:true must return all 300000 bytes, got ${gotWhole.body.length}`);
      assert.equal(gotWhole.body[0], 65);
      assert.equal(gotWhole.body[299999], 65);

      // R8: `rig.*` methods must NOT be blocked by `missing session` in check_rig_peer_gate.
      const rigDesc = await peerRpc({ method: "rig.describe" });
      assert.doesNotMatch(String(rigDesc.error || ""), /missing session/i, `rig.* must bypass session gate: ${JSON.stringify(rigDesc)}`);

      // R8: SIGTERM-ignoring task stopped via `task.stop` escalates to SIGKILL via schedule.delay -> jobs.tick_stops.
      const prepSig = await peerRpc({ method: "task.prepare", session: "s-adb", key: "k-sig-1", spec: { name: "sig", command: "trap '' TERM; sleep 30", small: true } });
      assert.equal(prepSig.error, undefined, `task.prepare sig failed: ${JSON.stringify(prepSig)}`);
      const startSig = await peerRpc({ method: "task.start", session: "s-adb", key: "k-sig-1" });
      assert.equal(startSig.error, undefined, `task.start sig failed: ${JSON.stringify(startSig)}`);
      await delay(150);
      const stopSig = await peerRpc({ method: "task.stop", session: "s-adb", key: "k-sig-1" });
      assert.equal(stopSig.error, undefined, `task.stop sig failed: ${JSON.stringify(stopSig)}`);
      await until(async () => {
        const g = await peerRpc({ method: "task.get", session: "s-adb", key: "k-sig-1" });
        assert.equal(g.error, undefined);
        assert.equal(g.result?.job?.state, "stopped", `SIGTERM-ignoring task must reach stopped: ${JSON.stringify(g)}`);
      }, 10000);

      // R8: Grant expiry stops in-flight task WITHOUT deleting work dir (UNGATED file.get still reads output).
      // Issue via atomic grants.json hot-reload right before task.prepare so prior RPCs cannot consume its TTL.
      const taskNowMs = Date.now();
      const taskNow = Math.ceil(taskNowMs / 1000);
      const gShortTask = owner.signRig("grant", {
        v: 1, sub: "user-lin", ws: "ws-rig-only", rig: rigId, station: peerId, session: "s-short-task", chat: "CHAT/s-short-task",
        request: "req-short-task-1", title: "Short Task Chat", by: "lin@example.com",
        timeout: { kind: "fixed", seconds: 60 }, at: taskNow - 57, exp: taskNow + 3,
      });
      await writeRigGrants({ "req-short-task-1": { signed: gShortTask, usedAt: taskNowMs } });
      await until(async () => {
        const doc = await (await fetch(`http://127.0.0.1:${mcpPort}/rigs?workspace=ws-rig-only`)).json();
        assert.ok(doc.rigs[0]?.grants?.some((g) => g.session === "s-short-task"), "short-TTL task grant hot-reloaded");
      }, 5000);
      const prepExp = await peerRpc({ method: "task.prepare", session: "s-short-task", key: "k-exp-1", spec: { name: "exp", command: "printf KEPT-OUTPUT > kept.txt; sleep 30", small: true } });
      assert.equal(prepExp.error, undefined, `task.prepare exp failed: ${JSON.stringify(prepExp)}`);
      const startExp = await peerRpc({ method: "task.start", session: "s-short-task", key: "k-exp-1" });
      assert.equal(startExp.error, undefined, `task.start exp failed: ${JSON.stringify(startExp)}`);
      await until(async () => {
        const g = await peerRpc({ method: "task.get", session: "s-short-task", key: "k-exp-1" });
        assert.equal(g.error, undefined);
        assert.equal(g.result?.job?.state, "stopped", `expired grant must stop in-flight task: ${JSON.stringify(g)}`);
      }, 12000);
      const keptFile = await peerRpcOn(rpcConn, { method: "file.get", session: "s-short-task", key: "k-exp-1", path: "kept.txt", whole: true });
      assert.equal(keptFile.head.error, undefined, `output file must remain readable after grant expiry: ${JSON.stringify(keptFile.head)}`);
      assert.equal(keptFile.body.toString("utf8"), "KEPT-OUTPUT");
    } finally {
      try { rpcConn.close(0, "done"); } catch {}
    }

    // 4. Task-only rig AirPlay & Android TV streams over `stillfail/http/1` (runs AFTER short-TTL grant checks so no timing race):
    const apTvConn = await peerEp.connect({ id: rigId, ips: [rigAddr] }, Buffer.from("stillfail/http/1"), []);
    try {
      const rigDeviceHttp = async (deviceId, method, path, body, session = "s-adb") => {
        const stream = await apTvConn.openBi();
        await stream.write(Buffer.from(JSON.stringify({ workspace: "ws-rig-only", device: deviceId, session, tcp: true }) + "\n"));
        const opened = await readHead(stream);
        assert.equal(opened.head.status, 200, `rig device ${deviceId} stream must open with 200, got ${JSON.stringify(opened.head)}`);
        const lines = [`${method} ${path} HTTP/1.1`, "Host: 127.0.0.1:7340", "Connection: close"];
        const payload = body !== undefined ? Buffer.from(body) : null;
        if (payload !== null) lines.push(`Content-Length: ${payload.length}`);
        await stream.write(Buffer.from(lines.join("\r\n") + "\r\n\r\n"));
        if (payload !== null) await stream.write(payload);
        await stream.finish();
        const raw = await readAll(stream, opened.carry);
        const split = raw.indexOf("\r\n\r\n");
        assert.ok(split > 0, `expected HTTP/1.1 response from rig device ${deviceId}, got: ${raw}`);
        const statusLine = raw.slice(0, raw.indexOf("\r\n"));
        const httpStatus = Number(statusLine.slice(9, 12));
        return { status: httpStatus, body: JSON.parse(raw.slice(split + 4)) };
      };

      // Task-only rig AirPlay: opens 200 and serves real HTTP control routes over `handle_peer_rig_duplex_open`.
      const apNotFound = await rigDeviceHttp(airplayDevId, "GET", "/action");
      assert.equal(apNotFound.status, 404, `rig airplay GET /action must return 404: ${JSON.stringify(apNotFound)}`);
      assert.equal(apNotFound.body.error?.code, "not_found");
      const apStreamAudio = await rigDeviceHttp(airplayDevId, "POST", "/action", JSON.stringify({ action: "stream_audio" }));
      assert.equal(apStreamAudio.status, 400, `rig airplay POST /action stream_audio must return 400: ${JSON.stringify(apStreamAudio)}`);
      assert.equal(apStreamAudio.body.error?.code, "invalid_params");
      const apBogus = await rigDeviceHttp(airplayDevId, "POST", "/action", JSON.stringify({ action: "bogus_action" }));
      assert.equal(apBogus.status, 400, `rig airplay unknown action must return 400: ${JSON.stringify(apBogus)}`);
      assert.equal(apBogus.body.error?.code, "unknown_action");

      // Task-only rig Android TV (`atv_remote`-only): opens 200, serves HTTP control, and rejects ADB-only `apps`.
      const tvNotFound = await rigDeviceHttp(androidTvDevId, "GET", "/action");
      assert.equal(tvNotFound.status, 404, `rig android_tv GET /action must return 404: ${JSON.stringify(tvNotFound)}`);
      assert.equal(tvNotFound.body.error?.code, "not_found");
      const tvApps = await rigDeviceHttp(androidTvDevId, "POST", "/action", JSON.stringify({ action: "apps" }));
      assert.equal(tvApps.status, 422, `rig atv_remote-only android_tv apps must return 422 not_supported: ${JSON.stringify(tvApps)}`);
      assert.equal(tvApps.body.error?.code, "not_supported");
      const tvShot = await rigDeviceHttp(androidTvDevId, "POST", "/action", JSON.stringify({ action: "screenshot" }));
      assert.equal(tvShot.status, 400, `rig android_tv POST /action screenshot must return 400: ${JSON.stringify(tvShot)}`);
      assert.equal(tvShot.body.error?.code, "invalid_params");

      // Task-only rig Android TV (`atv_remote` + `adb`): 4-byte demux routes HTTP control AND raw ADB frames separately.
      const tvAdbHttp = await rigDeviceHttp(androidTvAdbDevId, "GET", "/action");
      assert.equal(tvAdbHttp.status, 404, `rig android_tv+adb HTTP demux must return 404: ${JSON.stringify(tvAdbHttp)}`);
      assert.equal(tvAdbHttp.body.error?.code, "not_found");
      const tvAdbRaw = await apTvConn.openBi();
      await tvAdbRaw.write(Buffer.from(JSON.stringify({ workspace: "ws-rig-only", device: androidTvAdbDevId, session: "s-adb", tcp: true }) + "\n00"));
      const tvAdbRawHead = await readHead(tvAdbRaw);
      assert.equal(tvAdbRawHead.head.status, 200, "rig android_tv+adb raw ADB stream must open with 200");
      await tvAdbRaw.write(Buffer.from("0chost:version"));
      await tvAdbRaw.finish();
      let tvAdbRawOut = "";
      let tvAdbAborted = false;
      try {
        tvAdbRawOut = await readAll(tvAdbRaw, tvAdbRawHead.carry);
      } catch {
        tvAdbAborted = true;
      }
      assert.ok(tvAdbAborted || !tvAdbRawOut.startsWith("HTTP/1.1"), `4-byte ADB frame must demux away from HTTP control, got: ${tvAdbRawOut}`);
    } finally {
      try { apTvConn.close(0, "done"); } catch {}
    }

    // P1-2: Restart pure rig cleanly on same data dir -> `task.get` recovers exited `k-ok-1`.
    child.kill("SIGTERM");
    assert.deepEqual(await ended, [0, null]);
    const child2 = spawn(binary, ["run", "--data", rigDir, "--app", rigDir], {
      env: {
        ...process.env,
        STILLFAIL_LOCAL_ADMIN: "1",
        STILLFAIL_NO_DISCOVERY: "1",
        STILLFAIL_MESH_BIND_ADDR: rigAddr,
        ANDROID_ADB_SERVER_PORT: String(adbServerPort),
      },
      stdio: ["ignore", "ignore", "inherit"],
    });
    const ended2 = once(child2, "exit");
    try {
      await until(async () => assert.equal(JSON.parse(await readFile(join(rigDir, "run/presence.json"), "utf8")).online, true));
      await until(async () => {
        const c2 = await peerEp.connect({ id: rigId, ips: [rigAddr] }, Buffer.from("stillfail/station/2"), []);
        try {
          const g = (await peerRpcOn(c2, { method: "task.get", session: "s-adb", key: "k-ok-1" })).head;
          assert.equal(g.error, undefined, `task.get after restart failed: ${JSON.stringify(g)}`);
          assert.equal(g.result?.job?.state, "exited", `unexpected task.get after restart: ${JSON.stringify(g)}`);
          assert.equal(g.result?.job?.exitCode, 0, `unexpected exitCode after restart: ${JSON.stringify(g)}`);
        } finally {
          try { c2.close(0, "done"); } catch {}
        }
      });
    } finally {
      child2.kill("SIGTERM");
      assert.deepEqual(await ended2, [0, null]);
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      assert.deepEqual(await ended, [0, null]);
    }
    await peerEp.close();
    for (const c of wss.clients) c.terminate();
    wss.close();
    httpServer.close();
    echo.close();
    adbServer.close();
    decoyTcp.close();
    ptyChild.kill("SIGTERM");
    await cleanupTestRoot(root);
  }
});

test("R5 P1: legacy bare rig_grant_usage migrates only uniquely owned workspace and never pollutes same request_id in another workspace (verified with Node RigGrants)", async (t) => {
  assert.ok(binary, "pass compiled host binary as argv[2]");

  const root = await mkdtemp(join(tmpdir(), "n3-rig-mig-"));
  t.after(() => cleanupTestRoot(root));
  const rigDir = join(root, "rig");
  const rigId = execFileSync(binary, ["id", "--data", rigDir], { encoding: "utf8" }).trim();
  const rigAddr = await freeUdpAddr();
  await writeFile(join(rigDir, "BUILD"), "99");
  await mkdir(join(rigDir, "homes/local"), { recursive: true });
  await mkdir(join(rigDir, "rig"), { recursive: true });
  await mkdir(join(rigDir, "mesh"), { recursive: true });
  await writeFile(join(rigDir, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: "homes/local" }] }));

  const owner = makeOwner("user-lin");
  const nowSecs = Math.floor(Date.now() / 1000);
  const devHome = "8888888888888888";
  const devJoined = "9999999999999999";
  const peerId = "a".repeat(64);

  const rigSelf = { owner: "user-lin", owner_email: "lin@example.com", owner_name: "Lin", person: owner.genesis };
  const peersList = [{ id: rigId, name: "mig-rig", ips: [rigAddr] }];
  const state = {
    workspace: "ws-home",
    workspace_name: "Home",
    name: "mig-rig",
    peers: peersList,
    relay_urls: [],
    relay_url: "",
    revocations: [],
    grant_keys: null,
    rig: rigSelf,
    joined: [{ workspace: "ws-joined", workspace_name: "Joined", peers: peersList, rig: rigSelf }],
  };

  const httpServer = createControlPlane();
  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({
      type: "state",
      ...state,
      workspaces: [
        { workspace: "ws-home", peers: peersList, rig: rigSelf },
        { workspace: "ws-joined", peers: peersList, rig: rigSelf },
      ],
    }));
    ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const origin = "http://127.0.0.1:" + httpServer.address().port;
  await writeFile(join(rigDir, "mesh/cloud.json"), JSON.stringify({ origin, station: rigId, ...state }));

  const spawnMig = () => spawn(binary, ["run", "--data", rigDir, "--app", rigDir], {
    env: {
      ...process.env,
      STILLFAIL_LOCAL_ADMIN: "1",
      STILLFAIL_NO_DISCOVERY: "1",
      STILLFAIL_MESH_BIND_ADDR: rigAddr,
    },
    stdio: ["ignore", "ignore", "inherit"],
  });

  // Bootstrap real station SQLite schema (`stillfail.db` at current user_version) first, then seed legacy bare rows.
  const boot = spawnMig();
  const bootEnded = once(boot, "exit");
  await until(async () => JSON.parse(await readFile(join(rigDir, "run/mcp.json"), "utf8")).port);
  boot.kill("SIGTERM");
  assert.deepEqual(await bootEnded, [0, null]);

  // Seed legacy bare `request_id` rows into `stillfail.db`:
  // 1. `req-mig-owned`: uniquely owned by `ws-home` in `rig_requests` (newer `last_used_at = nowSecs - 30`).
  // 2. `req-mig-unowned`: NO row in `rig_requests` (owner cannot be determined; newer `last_used_at = nowSecs - 20`).
  const ownedUsedSecs = nowSecs - 30;
  const unownedUsedSecs = nowSecs - 20;
  const ownedReqBody = JSON.stringify({
    id: "req-mig-owned",
    ws: "ws-home",
    session: "s1",
    chat: "CHAT/s1",
    station: peerId,
    rig: rigId,
    owner: "user-lin",
    reason: "legacy migration",
    timeout: { kind: "idle", seconds: 3600 },
    status: "ended",
    at: nowSecs - 3000,
    exp: nowSecs + 7200,
    device: devHome,
  });
  const db = new DatabaseSync(join(rigDir, "stillfail.db"), { timeout: 5000 });
  db.prepare("INSERT INTO rig_requests (id, ws, session, rig, owner, status, body) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run("req-mig-owned", "ws-home", "s1", rigId, "user-lin", "ended", ownedReqBody);
  db.prepare("INSERT INTO rig_grant_usage (request_id, last_used_at) VALUES (?, ?)").run("req-mig-owned", ownedUsedSecs);
  db.prepare("INSERT INTO rig_grant_usage (request_id, last_used_at) VALUES (?, ?)").run("req-mig-unowned", unownedUsedSecs);
  db.close();

  // Both `ws-home` and `ws-joined` have valid signed idle grants with the EXACT SAME request_ids,
  // with distinct older snapshot `usedAt` timestamps.
  const homeSnapSecs = nowSecs - 1800;
  const joinedSnapSecs = nowSecs - 2400;
  const dHome = owner.signRig("device", {
    v: 1, sub: "user-lin", ws: "ws-home", rig: rigId, at: nowSecs - 200, removed: false,
    device: { id: devHome, name: "Home Mig", kind: "tcp", target: "127.0.0.1:9101" },
  });
  const dJoined = owner.signRig("device", {
    v: 1, sub: "user-lin", ws: "ws-joined", rig: rigId, at: nowSecs - 200, removed: false,
    device: { id: devJoined, name: "Joined Mig", kind: "tcp", target: "127.0.0.1:9102" },
  });
  const makeIdleGrant = (ws, reqId, devId) => owner.signRig("grant", {
    v: 1, sub: "user-lin", ws, rig: rigId, station: peerId, session: "s1", chat: "CHAT/s1",
    request: reqId, title: "Mig Chat", by: "lin@example.com",
    timeout: { kind: "idle", seconds: 3600 }, at: nowSecs - 3000, exp: nowSecs + 7200, device: devId,
  });

  await writeFile(join(rigDir, "rig/grants.json"), JSON.stringify({
    chains: { [owner.genesis]: owner.chain },
    devices: { "ws-home": { [devHome]: dHome }, "ws-joined": { [devJoined]: dJoined } },
    scopedGrants: {
      "ws-home": {
        "req-mig-owned": { signed: makeIdleGrant("ws-home", "req-mig-owned", devHome), usedAt: homeSnapSecs * 1000 },
        "req-mig-unowned": { signed: makeIdleGrant("ws-home", "req-mig-unowned", devHome), usedAt: homeSnapSecs * 1000 },
      },
      "ws-joined": {
        "req-mig-owned": { signed: makeIdleGrant("ws-joined", "req-mig-owned", devJoined), usedAt: joinedSnapSecs * 1000 },
        "req-mig-unowned": { signed: makeIdleGrant("ws-joined", "req-mig-unowned", devJoined), usedAt: joinedSnapSecs * 1000 },
      },
    },
  }));

  const child = spawnMig();
  const ended = once(child, "exit");

  try {
    const mcpPort = await until(async () => JSON.parse(await readFile(join(rigDir, "run/mcp.json"), "utf8")).port);
    await until(async () => {
      const h = await (await fetch(`http://127.0.0.1:${mcpPort}/rigs?workspace=ws-home`)).json();
      const j = await (await fetch(`http://127.0.0.1:${mcpPort}/rigs?workspace=ws-joined`)).json();
      assert.equal(h.rigs.length, 1);
      assert.equal(j.rigs.length, 1);
      assert.equal(h.rigs[0].grants.length, 2);
      assert.equal(j.rigs[0].grants.length, 2);
    });

    const homeDoc = await (await fetch(`http://127.0.0.1:${mcpPort}/rigs?workspace=ws-home`)).json();
    const joinedDoc = await (await fetch(`http://127.0.0.1:${mcpPort}/rigs?workspace=ws-joined`)).json();
    const byReq = (grants) => Object.fromEntries(grants.map((g) => [g.request, g.until]));
    const homeUntil = byReq(homeDoc.rigs[0].grants);
    const joinedUntil = byReq(joinedDoc.rigs[0].grants);

    // 1. Uniquely owned `req-mig-owned` -> `ws-home` keeps migrated SQLite renewal; `ws-joined` is untouched!
    assert.equal(homeUntil["req-mig-owned"], ownedUsedSecs + 3600, "ws-home must keep uniquely-owned migrated renewal");
    assert.equal(joinedUntil["req-mig-owned"], joinedSnapSecs + 3600, "ws-joined must NOT be polluted by ws-home bare row");
    // 2. Unowned `req-mig-unowned` -> NEITHER workspace uses bare row; both keep their own snapshot `usedAt`!
    assert.equal(homeUntil["req-mig-unowned"], homeSnapSecs + 3600, "ws-home must keep snapshot usedAt for unowned bare row");
    assert.equal(joinedUntil["req-mig-unowned"], joinedSnapSecs + 3600, "ws-joined must keep snapshot usedAt for unowned bare row");

    // 3. Stop Pion and verify production Node `RigGrants.view` reads back exact same `until` for both workspaces!
    child.kill("SIGTERM");
    assert.deepEqual(await ended, [0, null]);

    const wsHomeSelf = { id: rigId, workspace: "ws-home", owner: "user-lin", person: owner.genesis };
    const wsJoinedSelf = { id: rigId, workspace: "ws-joined", owner: "user-lin", person: owner.genesis };
    const nodeGrants = new RigGrants({
      path: join(rigDir, "rig/grants.json"),
      selfFor: (ws) => (ws === "ws-home" ? wsHomeSelf : ws === "ws-joined" ? wsJoinedSelf : null),
      workspaces: () => [wsHomeSelf, wsJoinedSelf],
      busy: () => false,
      stop: () => {},
      running: () => [],
      ended: () => {},
      changed: () => {},
    });
    const nh = byReq(nodeGrants.view("ws-home").grants);
    const nj = byReq(nodeGrants.view("ws-joined").grants);
    assert.equal(nh["req-mig-owned"], ownedUsedSecs + 3600, "Node RigGrants ws-home owned until");
    assert.equal(nj["req-mig-owned"], joinedSnapSecs + 3600, "Node RigGrants ws-joined owned until untouched");
    assert.equal(nh["req-mig-unowned"], homeSnapSecs + 3600, "Node RigGrants ws-home unowned until");
    assert.equal(nj["req-mig-unowned"], joinedSnapSecs + 3600, "Node RigGrants ws-joined unowned until");
    nodeGrants.close();
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await ended;
    }
    for (const c of wss.clients) c.terminate();
    wss.close();
    httpServer.close();
    await cleanupTestRoot(root);
  }
});

test("R7 P0: mixed-role whole station (full ws-full + rig ws-rig) enforces owner-signed rig grant on ws-rig", async (t) => {
  assert.ok(binary, "pass compiled host binary as argv[2]");

  const root = await mkdtemp(join(tmpdir(), "n3-mixed-p0-"));
  t.after(() => cleanupTestRoot(root));
  const stDir = join(root, "mixed");
  const stId = execFileSync(binary, ["id", "--data", stDir], { encoding: "utf8" }).trim();
  const stAddr = await freeUdpAddr();
  await writeFile(join(stDir, "BUILD"), "99");
  await mkdir(join(stDir, "homes/local"), { recursive: true });
  await mkdir(join(stDir, "rig"), { recursive: true });
  await mkdir(join(stDir, "mesh"), { recursive: true });
  await writeFile(join(stDir, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: "homes/local" }] }));

  const addon = require(meshNative);
  const peerEp = await addon.bind({
    secretKey: randomBytes(32),
    relayUrls: [],
    alpns: [],
    discovery: false,
    dht: false,
    bindAddr: "127.0.0.1:0",
  });
  const peerId = peerEp.id();
  const owner = makeOwner("user-lin");
  const nowSecs = Math.floor(Date.now() / 1000);
  const rigSelf = { owner: "user-lin", owner_email: "lin@example.com", owner_name: "Lin", person: owner.genesis };
  const peersList = [{ id: stId, name: "mixed-host", ips: [stAddr] }, { id: peerId, name: "peer-box", ips: [] }];

  const gWhole = owner.signRig("grant", {
    v: 1, sub: "user-lin", ws: "ws-rig", rig: stId, station: peerId, session: "s-granted", chat: "CHAT/s-granted",
    request: "req-mix-1", title: "Mixed Rig Chat", by: "lin@example.com",
    timeout: { kind: "idle", seconds: 3600 }, at: nowSecs - 300, exp: nowSecs + 7200,
  });
  await writeFile(join(stDir, "rig/grants.json"), JSON.stringify({
    chains: { [owner.genesis]: owner.chain },
    devices: { "ws-rig": {} },
    scopedGrants: { "ws-rig": { "req-mix-1": { signed: gWhole, usedAt: (nowSecs - 60) * 1000 } } },
  }));

  // Mixed-role cloud state: home workspace `ws-full` is FULL (no `rig`), joined `ws-rig` is RIG (`rig: rigSelf`).
  const state = {
    workspace: "ws-full",
    workspace_name: "Full Home",
    name: "mixed-host",
    peers: peersList,
    relay_urls: [],
    relay_url: "",
    revocations: [],
    grant_keys: null,
    joined: [{ workspace: "ws-rig", workspace_name: "Joined Rig", peers: peersList, rig: rigSelf }],
  };
  const httpServer = createControlPlane();
  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({
      type: "state",
      ...state,
      workspaces: [
        { workspace: "ws-full", peers: peersList },
        { workspace: "ws-rig", peers: peersList, rig: rigSelf },
      ],
    }));
    ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const origin = "http://127.0.0.1:" + httpServer.address().port;
  await writeFile(join(stDir, "mesh/cloud.json"), JSON.stringify({ origin, station: stId, ...state }));

  const child = spawn(binary, ["run", "--data", stDir, "--app", stDir], {
    env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: stAddr },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const ended = once(child, "exit");
  try {
    const mcpPort = await until(async () => JSON.parse(await readFile(join(stDir, "run/mcp.json"), "utf8")).port);
    await until(async () => assert.equal(JSON.parse(await readFile(join(stDir, "run/presence.json"), "utf8")).online, true));
    await until(async () => {
      const r = await fetch(`http://127.0.0.1:${mcpPort}/rigs?workspace=ws-rig`);
      assert.equal(r.status, 200);
      const doc = await r.json();
      assert.equal(doc.rigs.length, 1);
      assert.equal(doc.rigs[0].grants.length, 1);
    });

    const rpcConn = await peerEp.connect({ id: stId, ips: [stAddr] }, Buffer.from("stillfail/station/2"), []);
    const askRig = async (request) => {
      const s = await rpcConn.openBi();
      await s.write(Buffer.from(JSON.stringify({ workspace: "ws-rig", request }) + "\n"));
      await s.finish();
      return (await readHead(s)).head;
    };
    try {
      const denied = await askRig({ method: "task.prepare", session: "s-ungranted", key: "k-mix-deny", spec: { name: "deny", command: "echo nope", small: true } });
      assert.match(String(denied.error || ""), /no owner-signed grant/i, `mixed-role rig workspace MUST reject ungranted session: ${JSON.stringify(denied)}`);

      const ok = await askRig({ method: "task.prepare", session: "s-granted", key: "k-mix-ok", spec: { name: "ok", command: "echo ok", small: true } });
      assert.equal(ok.error, undefined, `mixed-role rig workspace must allow granted session: ${JSON.stringify(ok)}`);
      assert.equal(ok.result?.prepared, true);
    } finally {
      try { rpcConn.close(0, "done"); } catch {}
    }
  } finally {
    child.kill("SIGTERM");
    assert.deepEqual(await ended, [0, null]);
    await peerEp.close();
    for (const c of wss.clients) c.terminate();
    wss.close();
    httpServer.close();
    await cleanupTestRoot(root);
  }
});

test("R9: rig.* RPCs without pre-written grants.json, 20 MiB spooled file.put, outbound task.changed, rig.revoke, and idle-grant busy renewal", async (t) => {
  assert.ok(binary, "pass compiled host binary as argv[2]");
  assert.ok(meshNative, "set STILLFAIL_MESH_NATIVE to mesh.node");

  const root = await mkdtemp(join(tmpdir(), "n3-r9-rig-"));
  t.after(() => cleanupTestRoot(root));
  const rigDir = join(root, "rig");
  const rigId = execFileSync(binary, ["id", "--data", rigDir], { encoding: "utf8" }).trim();
  const rigAddr = await freeUdpAddr();
  const peerAddr = await freeUdpAddr();
  await writeFile(join(rigDir, "BUILD"), "99");
  await mkdir(join(rigDir, "homes/local"), { recursive: true });
  await mkdir(join(rigDir, "mesh"), { recursive: true });
  await writeFile(join(rigDir, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: "homes/local" }] }));

  // Bind peer with `stillfail/station/2` ALPN so it can accept outbound `task.changed` pushes from the pure rig!
  const addon = require(meshNative);
  const peerEp = await addon.bind({
    secretKey: randomBytes(32),
    relayUrls: [],
    alpns: [Buffer.from("stillfail/station/2")],
    discovery: false,
    dht: false,
    bindAddr: peerAddr,
  });
  const peerId = peerEp.id();

  const receivedChanged = [];
  let acceptRunning = true;
  const acceptLoop = (async () => {
    while (acceptRunning) {
      let conn;
      try { conn = await peerEp.accept(); } catch { break; }
      if (!conn) break;
      (async () => {
        try {
          for (;;) {
            const s = await conn.acceptBi();
            if (!s) break;
            try {
              const { head } = await readHead(s);
              if (head?.request?.method === "task.changed") {
                receivedChanged.push(head);
              }
              await s.write(Buffer.from(JSON.stringify({ result: { ok: true } }) + "\n"));
              await s.finish();
            } catch {}
          }
        } catch {}
      })();
    }
  })();

  const owner = makeOwner("user-lin");
  const rigSelf = { owner: "user-lin", owner_email: "lin@example.com", owner_name: "Lin", person: owner.genesis };
  const peersList = [
    { id: rigId, name: "r9-rig", ips: [rigAddr] },
    { id: peerId, name: "r9-peer", ips: [peerAddr] },
  ];
  const state = {
    workspace: "ws-r9",
    workspace_name: "R9 Rig",
    name: "r9-rig",
    peers: peersList,
    relay_urls: [],
    relay_url: "",
    revocations: [],
    grant_keys: null,
    rig: rigSelf,
    joined: [],
  };

  const httpServer = createControlPlane();
  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ type: "state", ...state, workspaces: [] }));
    ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const origin = "http://127.0.0.1:" + httpServer.address().port;
  await writeFile(join(rigDir, "mesh/cloud.json"), JSON.stringify({ origin, station: rigId, ...state }));

  const spawnRig = () => spawn(binary, ["run", "--data", rigDir, "--app", rigDir], {
    env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: rigAddr },
    stdio: ["ignore", "ignore", "inherit"],
  });

  const peerRpcOn = async (conn, request, bodyBuf = null) => {
    const s = await conn.openBi();
    const env = bodyBuf !== null
      ? { workspace: "ws-r9", request, bytes: true }
      : { workspace: "ws-r9", request };
    await s.write(Buffer.from(JSON.stringify(env) + "\n"));
    const readP = (async () => {
      const { head, carry } = await readHead(s);
      const chunks = head.bytes && carry.length > 0 ? [carry] : [];
      for (;;) {
        const ch = await s.read();
        if (ch === null) break;
        if (head.bytes) chunks.push(ch);
      }
      return { head, body: head.bytes ? Buffer.concat(chunks) : Buffer.alloc(0) };
    })();
    if (bodyBuf !== null && bodyBuf.length > 0) {
      const CHUNK = 262144;
      for (let off = 0; off < bodyBuf.length; off += CHUNK) {
        await s.write(bodyBuf.subarray(off, Math.min(off + CHUNK, bodyBuf.length)));
      }
    }
    await s.finish();
    return await readP;
  };

  // NOTE: Intentionally NO `rig/grants.json` on disk at startup!
  const child = spawnRig();
  const ended = once(child, "exit");
  try {
    await until(async () => assert.equal(JSON.parse(await readFile(join(rigDir, "run/presence.json"), "utf8")).online, true));

    const rpcConn = await peerEp.connect({ id: rigId, ips: [rigAddr] }, Buffer.from("stillfail/station/2"), []);
    const ask = async (req, body = null) => (await peerRpcOn(rpcConn, req, body)).head;
    try {
      // 1. P1-1: `rig.describe` succeeds without pre-written grants.json.
      const desc = await ask({ method: "rig.describe" });
      assert.equal(desc.error, undefined, `rig.describe failed: ${JSON.stringify(desc)}`);
      assert.equal(desc.result?.sessions, false);
      assert.equal(desc.result?.rig?.owner, "user-lin");
      assert.equal(desc.result?.rig?.open, false);
      assert.ok(typeof desc.result?.boot === "string" && desc.result.boot.length > 0);

      // Before `rig.grant`, `task.prepare` is refused.
      const preGrant = await ask({ method: "task.prepare", session: "s-r9", key: "k-pre", spec: { name: "pre", command: "echo no", small: true } });
      assert.match(String(preGrant.error || ""), /no owner-signed grant/i);

      // Deliver owner-signed `rig.grant` over real `stillfail/station/2`.
      const nowSecs = Math.floor(Date.now() / 1000);
      const gLive = owner.signRig("grant", {
        v: 1, sub: "user-lin", ws: "ws-r9", rig: rigId, station: peerId, session: "s-r9", chat: "CHAT/s-r9",
        request: "req-r9-live", title: "R9 Live", by: "lin@example.com",
        timeout: { kind: "idle", seconds: 3600 }, at: nowSecs - 10, exp: nowSecs + 7200,
      });
      const granted = await ask({ method: "rig.grant", signed: gLive, chain: owner.chain });
      assert.equal(granted.error, undefined, `rig.grant failed: ${JSON.stringify(granted)}`);
      assert.equal(granted.result?.until, nowSecs + 7200);
      assert.ok(typeof granted.result?.rev === "number" && granted.result.rev >= 1);

      // 2. P1-2 (20 MiB spooled `file.put`) + P1-6 (outbound `task.changed` push to peer).
      const SIZE_20M = 20 * 1024 * 1024;
      const buf20m = Buffer.alloc(SIZE_20M, 0x5a);
      Buffer.from("HEAD20M!").copy(buf20m, 0);
      Buffer.from("!TAIL20M").copy(buf20m, SIZE_20M - 8);

      const check20mCmd = `node -e 'const fs=require("fs");const st=fs.statSync("big.bin");if(st.size!==${SIZE_20M})process.exit(2);const fd=fs.openSync("big.bin","r");const h=Buffer.alloc(8),t=Buffer.alloc(8);fs.readSync(fd,h,0,8,0);fs.readSync(fd,t,0,8,${SIZE_20M - 8});fs.closeSync(fd);if(h.toString()!=="HEAD20M!"||t.toString()!=="!TAIL20M")process.exit(3);console.log("BIG-20M-OK");'`;
      const prep20m = await ask({ method: "task.prepare", session: "s-r9", key: "k-20m", spec: { name: "big20m", command: check20mCmd, small: true } });
      assert.equal(prep20m.error, undefined, `task.prepare 20m failed: ${JSON.stringify(prep20m)}`);

      const put20m = await ask({ method: "file.put", session: "s-r9", key: "k-20m", path: "big.bin", offset: 0, size: SIZE_20M, final: true }, buf20m);
      assert.equal(put20m.error, undefined, `20 MiB spooled file.put failed: ${JSON.stringify(put20m)}`);
      assert.equal(put20m.result?.bytes, SIZE_20M);

      const pushRef = "c".repeat(64);
      const start20m = await ask({ method: "task.start", session: "s-r9", key: "k-20m", push: pushRef });
      assert.equal(start20m.error, undefined, `task.start 20m failed: ${JSON.stringify(start20m)}`);
      assert.equal(start20m.result?.push, true, `task.start must acknowledge push: ${JSON.stringify(start20m)}`);
      await until(async () => {
        const g = await ask({ method: "task.get", session: "s-r9", key: "k-20m" });
        assert.equal(g.error, undefined);
        assert.equal(g.result?.job?.state, "exited");
        assert.equal(g.result?.job?.exitCode, 0);
      }, 15000, 200);

      // P1-6: Pure rig MUST have pushed outbound `task.changed` to source peer!
      await until(async () => {
        assert.ok(receivedChanged.some((m) => m.workspace === "ws-r9" && m.request?.method === "task.changed"),
          `expected outbound task.changed from pure rig, got: ${JSON.stringify(receivedChanged)}`);
      }, 10000);

      // 3. P1-3 (explicit `rig.revoke` stops running task immediately & preserves workdir).
      const prepRev = await ask({ method: "task.prepare", session: "s-r9", key: "k-rev", spec: { name: "rev", command: "printf REVOKED-KEPT > kept.txt; sleep 30", small: true } });
      assert.equal(prepRev.error, undefined);
      const startRev = await ask({ method: "task.start", session: "s-r9", key: "k-rev" });
      assert.equal(startRev.error, undefined);
      await delay(250);

      const revokeSigned = owner.signRig("revoke", {
        v: 1, sub: "user-lin", ws: "ws-r9", rig: rigId, request: "req-r9-live", at: Math.floor(Date.now() / 1000),
      });
      const revoked = await ask({ method: "rig.revoke", signed: revokeSigned });
      assert.equal(revoked.error, undefined, `rig.revoke failed: ${JSON.stringify(revoked)}`);
      assert.equal(revoked.result?.ok, true);

      await until(async () => {
        const g = await ask({ method: "task.get", session: "s-r9", key: "k-rev" });
        assert.equal(g.error, undefined);
        assert.equal(g.result?.job?.state, "stopped", `rig.revoke must stop running task: ${JSON.stringify(g)}`);
      }, 10000);
      const keptRev = await peerRpcOn(rpcConn, { method: "file.get", session: "s-r9", key: "k-rev", path: "kept.txt", whole: true });
      assert.equal(keptRev.head.error, undefined);
      assert.equal(keptRev.body.toString("utf8"), "REVOKED-KEPT");

      // 4. P1-3: The 7s task must outlast the 4s left on the idle grant.
      // Reload the grant on the live rig so startup and reconnect cannot use up those 4s.
      await mkdir(join(rigDir, "rig"), { recursive: true });
      const grantsTmp = join(rigDir, "rig/grants.json.tmp");
      const now2 = Math.ceil(Date.now() / 1000);
      const gIdleBusy = owner.signRig("grant", {
        v: 1, sub: "user-lin", ws: "ws-r9", rig: rigId, station: peerId, session: "s-idle-busy", chat: "CHAT/s-idle-busy",
        request: "req-r9-idle-busy", title: "Idle Busy", by: "lin@example.com",
        timeout: { kind: "idle", seconds: 60 }, at: now2 - 56, exp: now2 + 7200,
      });
      await writeFile(grantsTmp, JSON.stringify({
        chains: { [owner.genesis]: owner.chain },
        devices: { "ws-r9": {} },
        scopedGrants: {
          "ws-r9": {
            "req-r9-idle-busy": { signed: gIdleBusy, usedAt: (now2 - 56) * 1000 },
          },
        },
      }));
      await rename(grantsTmp, join(rigDir, "rig/grants.json"));
      await until(async () => {
        const d = await ask({ method: "rig.describe" });
        assert.equal(d.error, undefined);
        assert.ok(d.result?.rig?.grants?.some((g) => g.request === "req-r9-idle-busy"), "rig.describe must show the idle-busy grant");
      }, 5000, 100);

      const prepBusy = await ask({ method: "task.prepare", session: "s-idle-busy", key: "k-busy", spec: { name: "busy", command: "sleep 7; echo BUSY-RENEWED-OK", small: true } });
      assert.equal(prepBusy.error, undefined, `task.prepare idle-busy failed: ${JSON.stringify(prepBusy)}`);
      const startBusy = await ask({ method: "task.start", session: "s-idle-busy", key: "k-busy" });
      assert.equal(startBusy.error, undefined, `task.start idle-busy failed: ${JSON.stringify(startBusy)}`);
      await until(async () => {
        const g = await ask({ method: "task.get", session: "s-idle-busy", key: "k-busy" });
        assert.equal(g.error, undefined);
        assert.notEqual(g.result?.job?.state, "stopped", `idle grant must NOT kill active running task: ${JSON.stringify(g)}`);
        assert.equal(g.result?.job?.state, "exited");
        assert.equal(g.result?.job?.exitCode, 0);
      }, 15000, 200);
    } finally {
      try { rpcConn.close(0, "done"); } catch {}
    }
  } finally {
    acceptRunning = false;
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      assert.deepEqual(await ended, [0, null]);
    }
    await peerEp.close();
    await acceptLoop.catch(() => {});
    for (const c of wss.clients) c.terminate();
    wss.close();
    httpServer.close();
    await cleanupTestRoot(root);
  }
});

test("R10: Pion whole <-> Pion rig interop, 20 MiB whole:true chunked download, rig.proof/log, read-only dir error, multi-owner chains handover to Node RigGrants, and seq/device floors", async (t) => {
  assert.ok(binary, "pass compiled host binary as argv[2]");
  assert.ok(meshNative, "set STILLFAIL_MESH_NATIVE to mesh.node");

  const root = await mkdtemp(join(tmpdir(), "n3-r10-interop-"));
  t.after(() => cleanupTestRoot(root));
  const rigDir = join(root, "rig");
  const wholeDir = join(root, "whole");
  const rigId = execFileSync(binary, ["id", "--data", rigDir], { encoding: "utf8" }).trim();
  const wholeId = execFileSync(binary, ["id", "--data", wholeDir], { encoding: "utf8" }).trim();
  const rigAddr = await freeUdpAddr();
  const wholeAddr = await freeUdpAddr();
  const peerAddr = await freeUdpAddr();

  for (const dir of [rigDir, wholeDir]) {
    await writeFile(join(dir, "BUILD"), "99");
    await mkdir(join(dir, "homes/local"), { recursive: true });
    await mkdir(join(dir, "mesh"), { recursive: true });
    await writeFile(join(dir, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: "homes/local" }] }));
  }

  const addon = require(meshNative);
  const peerEp = await addon.bind({
    secretKey: randomBytes(32),
    relayUrls: [],
    alpns: [],
    discovery: false,
    dht: false,
    bindAddr: peerAddr,
  });
  const peerId = peerEp.id();

  // Separate mock rig keypair to verify Pion whole station admits ONLY `task.changed` from a listed rig in `m.rigs`.
  const rigPeerEp = await addon.bind({
    secretKey: randomBytes(32),
    relayUrls: [],
    alpns: [],
    discovery: false,
    dht: false,
    bindAddr: "127.0.0.1:0",
  });
  const rigPeerId = rigPeerEp.id();

  const ownerA = makeOwner("user-owner-a");
  const ownerB = makeOwner("user-owner-b");
  const rigSelfB = { owner: "user-owner-b", owner_email: "ownerb@example.com", owner_name: "Owner B", person: ownerB.genesis };

  // Pre-seed `grants.json` on the rig with Owner A's chain to verify multi-owner `chains` preservation!
  await mkdir(join(rigDir, "rig"), { recursive: true });
  await writeFile(join(rigDir, "rig/grants.json"), JSON.stringify({
    chains: { [ownerA.genesis]: ownerA.chain },
  }));

  const peersList = [
    { id: wholeId, name: "pion-whole", ips: [wholeAddr] },
    { id: peerId, name: "test-peer", ips: [peerAddr] },
  ];
  const rigsList = [
    { id: rigId, name: "pion-rig", owner: "user-owner-b", person: ownerB.genesis, ips: [rigAddr] },
    { id: rigPeerId, name: "rig-sender", owner: "user-owner-b", person: ownerB.genesis, ips: [] },
  ];

  const wholeState = {
    workspace: "ws-r10",
    workspace_name: "R10 Interop",
    name: "pion-whole",
    peers: peersList,
    rigs: rigsList,
    relay_urls: [],
    relay_url: "",
    revocations: [],
    grant_keys: null,
    joined: [],
  };
  const rigState = {
    workspace: "ws-r10",
    workspace_name: "R10 Interop",
    name: "pion-rig",
    peers: [{ id: rigId, name: "pion-rig", ips: [rigAddr] }, ...peersList],
    rigs: rigsList,
    relay_urls: [],
    relay_url: "",
    revocations: [],
    grant_keys: null,
    rig: rigSelfB,
    joined: [],
  };

  const httpServer = createControlPlane();
  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (ws, req) => {
    const auth = String(req.headers.authorization || "");
    const st = auth.includes(rigId) ? rigState : wholeState;
    ws.send(JSON.stringify({ type: "state", ...st, workspaces: [] }));
    ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const origin = "http://127.0.0.1:" + httpServer.address().port;

  await writeFile(join(wholeDir, "mesh/cloud.json"), JSON.stringify({ origin, station: wholeId, ...wholeState }));
  await writeFile(join(rigDir, "mesh/cloud.json"), JSON.stringify({ origin, station: rigId, ...rigState }));

  const wholeChild = spawn(binary, ["run", "--data", wholeDir, "--app", wholeDir], {
    env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: wholeAddr },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const wholeEnded = once(wholeChild, "exit");
  const rigChild = spawn(binary, ["run", "--data", rigDir, "--app", rigDir], {
    env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: rigAddr },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const rigEnded = once(rigChild, "exit");

  const peerRpcOn = async (conn, request, bodyBuf = null) => {
    const s = await conn.openBi();
    const env = bodyBuf !== null
      ? { workspace: "ws-r10", request, bytes: true }
      : { workspace: "ws-r10", request };
    await s.write(Buffer.from(JSON.stringify(env) + "\n"));
    const readP = (async () => {
      const { head, carry } = await readHead(s);
      const chunks = head.bytes && carry.length > 0 ? [carry] : [];
      for (;;) {
        const ch = await s.read();
        if (ch === null) break;
        if (head.bytes) chunks.push(ch);
      }
      return { head, body: head.bytes ? Buffer.concat(chunks) : Buffer.alloc(0) };
    })();
    if (bodyBuf !== null && bodyBuf.length > 0) {
      const CHUNK = 262144;
      for (let off = 0; off < bodyBuf.length; off += CHUNK) {
        await s.write(bodyBuf.subarray(off, Math.min(off + CHUNK, bodyBuf.length)));
      }
    }
    await s.finish();
    return await readP;
  };

  try {
    await until(async () => assert.equal(JSON.parse(await readFile(join(wholeDir, "run/presence.json"), "utf8")).online, true));
    await until(async () => assert.equal(JSON.parse(await readFile(join(rigDir, "run/presence.json"), "utf8")).online, true));

    // 1. P1 #2: Real Pion whole station accepts `task.changed` from a listed rig (in `m.rigs`, NOT `m.peers`),
    //    and rejects non-notify methods from that rig!
    const rigToWhole = await rigPeerEp.connect({ id: wholeId, ips: [wholeAddr] }, Buffer.from("stillfail/station/2"), []);
    try {
      const changedResp = (await peerRpcOn(rigToWhole, { method: "task.changed", workspace: "ws-r10", ref: "d".repeat(64) })).head;
      assert.doesNotMatch(String(changedResp.error || ""), /peer not admitted|peer unavailable|missing session/i, `Pion whole must admit task.changed from listed rig into #remote: ${JSON.stringify(changedResp)}`);
      const deniedFromRig = (await peerRpcOn(rigToWhole, { method: "task.prepare", workspace: "ws-r10", session: "s1", key: "k1", spec: { name: "x", command: "echo hi" } })).head;
      assert.match(String(deniedFromRig.error || ""), /peer not admitted/i, `Pion whole must reject non-task.changed from rig: ${JSON.stringify(deniedFromRig)}`);
    } finally {
      try { rigToWhole.close(0, "done"); } catch {}
    }

    // 2. P1 #1/#3/#4/#5/#6: Real Pion rig RPCs via `station_rig::Rig` + 20 MiB upload + 20 MiB `whole:true` chunked download loop + `rig.log`!
    const rpcConn = await peerEp.connect({ id: rigId, ips: [rigAddr] }, Buffer.from("stillfail/station/2"), []);
    const ask = async (req, body = null) => (await peerRpcOn(rpcConn, req, body)).head;
    const nowSecs = Math.floor(Date.now() / 1000);
    try {
      const proof = await ask({ method: "rig.proof" });
      assert.equal(proof.error, undefined, `rig.proof failed: ${JSON.stringify(proof)}`);
      assert.equal(proof.result?.add, null);

      const gB = ownerB.signRig("grant", {
        v: 1, sub: "user-owner-b", ws: "ws-r10", rig: rigId, station: peerId, session: "s-r10", chat: "CHAT/s-r10",
        request: "req-r10-b", title: "R10 Task", by: "ownerb@example.com",
        timeout: { kind: "idle", seconds: 3600 }, at: nowSecs - 10, exp: nowSecs + 7200,
      });
      const gr = await ask({ method: "rig.grant", signed: gB, chain: ownerB.chain });
      assert.equal(gr.error, undefined, `rig.grant failed: ${JSON.stringify(gr)}`);

      // `rig.describe` MUST include `g.timeout.kind`, `owner_email`, `owner_name`.
      const desc = await ask({ method: "rig.describe" });
      assert.equal(desc.error, undefined);
      assert.equal(desc.result?.rig?.owner_email, "ownerb@example.com");
      assert.equal(desc.result?.rig?.grants?.length, 1);
      assert.equal(desc.result?.rig?.grants?.[0]?.timeout?.kind, "idle");
      assert.equal(desc.result?.rig?.grants?.[0]?.timeout?.seconds, 3600);

      // Upload 20 MiB via spooled `file.put` (atomic `publish_replace_under_nofollow`), run task, then download ALL 20 MiB
      // using the official Node `file.get` `{ whole: true }` loop (which receives 256 KiB `{ data, size, eof }` chunks > 16 MiB!).
      const SIZE_20M = 20 * 1024 * 1024;
      const buf20m = Buffer.alloc(SIZE_20M, 0x5a);
      Buffer.from("HEAD20M!").copy(buf20m, 0);
      Buffer.from("!TAIL20M").copy(buf20m, SIZE_20M - 8);

      const prep = await ask({ method: "task.prepare", session: "s-r10", key: "k-r10-20m", spec: { name: "copy20m", command: "cp big.bin out20m.bin && echo R10-OK", small: true } });
      assert.equal(prep.error, undefined, `task.prepare failed: ${JSON.stringify(prep)}`);
      const put = await ask({ method: "file.put", session: "s-r10", key: "k-r10-20m", path: "big.bin", offset: 0, size: SIZE_20M, final: true }, buf20m);
      assert.equal(put.error, undefined, `20 MiB file.put failed: ${JSON.stringify(put)}`);
      const st = await ask({ method: "task.start", session: "s-r10", key: "k-r10-20m" });
      assert.equal(st.error, undefined);
      await until(async () => {
        const g = await ask({ method: "task.get", session: "s-r10", key: "k-r10-20m" });
        assert.equal(g.error, undefined);
        assert.equal(g.result?.job?.state, "exited");
        assert.equal(g.result?.job?.exitCode, 0);
      }, 15000, 200);

      // Official Node client download loop with `whole: true`:
      const dlChunks = [];
      let offset = 0;
      for (;;) {
        const res = await peerRpcOn(rpcConn, { method: "file.get", session: "s-r10", key: "k-r10-20m", path: "out20m.bin", offset, whole: true });
        assert.equal(res.head.error, undefined, `file.get whole:true at offset ${offset} failed: ${JSON.stringify(res.head)}`);
        if (res.head.bytes) {
          dlChunks.push(res.body);
          offset += res.body.length;
          break;
        }
        const chunk = Buffer.from(res.head.result.data, "base64");
        dlChunks.push(chunk);
        offset += chunk.length;
        if (res.head.result.eof || chunk.length === 0) break;
      }
      const downloaded = Buffer.concat(dlChunks);
      assert.equal(downloaded.length, SIZE_20M, `20 MiB whole:true loop must download all ${SIZE_20M} bytes`);
      assert.equal(downloaded.subarray(0, 8).toString("utf8"), "HEAD20M!");
      assert.equal(downloaded.subarray(SIZE_20M - 8).toString("utf8"), "!TAIL20M");
      assert.equal(Buffer.compare(downloaded, buf20m), 0, "20 MiB downloaded bytes must match uploaded bytes exactly");

      // `rig.log` must return the recorded task command!
      const logRes = await ask({ method: "rig.log", limit: 10 });
      assert.equal(logRes.error, undefined, `rig.log failed: ${JSON.stringify(logRes)}`);
      assert.ok(Array.isArray(logRes.result?.commands) && logRes.result.commands.some((c) => c.key === "k-r10-20m" && c.command.includes("out20m.bin")),
        `rig.log must include k-r10-20m: ${JSON.stringify(logRes)}`);

      // P1 #6: Settings sequence monotonicity & device removal timestamp floor!
      const set2 = ownerB.signRig("settings", { v: 1, sub: "user-owner-b", ws: "ws-r10", rig: rigId, open: true, seq: 2, at: nowSecs });
      assert.equal((await ask({ method: "rig.settings", signed: set2 })).error, undefined);
      const set1 = ownerB.signRig("settings", { v: 1, sub: "user-owner-b", ws: "ws-r10", rig: rigId, open: false, seq: 1, at: nowSecs + 1 });
      assert.ok((await ask({ method: "rig.settings", signed: set1 })).error, "older settings seq 1 must be refused");
      const set2Tamper = ownerB.signRig("settings", { v: 1, sub: "user-owner-b", ws: "ws-r10", rig: rigId, open: false, seq: 2, at: nowSecs + 2 });
      assert.ok((await ask({ method: "rig.settings", signed: set2Tamper })).error, "same-seq tampered settings must be refused");
      const set3Close = ownerB.signRig("settings", { v: 1, sub: "user-owner-b", ws: "ws-r10", rig: rigId, open: false, seq: 3, at: nowSecs + 3 });
      assert.equal((await ask({ method: "rig.settings", signed: set3Close })).error, undefined);

      const devR10 = "aaaaaaaaaaaaaaaa";
      const devAdd = ownerB.signRig("device", { v: 1, sub: "user-owner-b", ws: "ws-r10", rig: rigId, at: nowSecs + 10, removed: false, device: { id: devR10, name: "Box", kind: "tcp", target: "127.0.0.1:9999" } });
      assert.equal((await ask({ method: "rig.device", signed: devAdd })).error, undefined);
      const devRem = ownerB.signRig("device", { v: 1, sub: "user-owner-b", ws: "ws-r10", rig: rigId, at: nowSecs + 20, removed: true, device: { id: devR10, name: "Box", kind: "tcp", target: "127.0.0.1:9999" } });
      assert.equal((await ask({ method: "rig.device", signed: devRem })).error, undefined);
      const devOldAdd = ownerB.signRig("device", { v: 1, sub: "user-owner-b", ws: "ws-r10", rig: rigId, at: nowSecs + 15, removed: false, device: { id: devR10, name: "Box", kind: "tcp", target: "127.0.0.1:9999" } });
      assert.ok((await ask({ method: "rig.device", signed: devOldAdd })).error, "stale add older than removal floor must be refused");

      // P1 #4: Read-only `rig/` directory MUST fail `rig.grant` / `rig.revoke` honestly!
      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        await chmod(join(rigDir, "rig"), 0o555);
        try {
          const gRo = ownerB.signRig("grant", {
            v: 1, sub: "user-owner-b", ws: "ws-r10", rig: rigId, station: peerId, session: "s-ro", chat: "CHAT/s-ro",
            request: "req-r10-ro", title: "RO", by: "ownerb@example.com",
            timeout: { kind: "fixed", seconds: 60 }, at: nowSecs, exp: nowSecs + 60,
          });
          const roRes = await ask({ method: "rig.grant", signed: gRo });
          assert.ok(roRes.error, `rig.grant on read-only rig/ dir MUST return error, got: ${JSON.stringify(roRes)}`);
        } finally {
          await chmod(join(rigDir, "rig"), 0o755);
        }
      }
    } finally {
      try { rpcConn.close(0, "done"); } catch {}
    }

    // 3. P1 #5: Multi-owner `chains` handover to real Node `station/src/rig/grants.ts` `RigGrants`!
    rigChild.kill("SIGTERM");
    assert.deepEqual(await rigEnded, [0, null]);

    const rawGrants = JSON.parse(await readFile(join(rigDir, "rig/grants.json"), "utf8"));
    assert.ok(Array.isArray(rawGrants.chains?.[ownerA.genesis]), "Owner A chain must be preserved in grants.json");
    assert.ok(Array.isArray(rawGrants.chains?.[ownerB.genesis]), "Owner B chain must be persisted in grants.json");

    const wsSelfB = { id: rigId, workspace: "ws-r10", owner: "user-owner-b", person: ownerB.genesis };
    const nodeGrants = new RigGrants({
      path: join(rigDir, "rig/grants.json"),
      selfFor: (ws) => (ws === "ws-r10" ? wsSelfB : null),
      workspaces: () => [wsSelfB],
      busy: () => false,
      stop: () => {},
      running: () => [],
      ended: () => {},
      changed: () => {},
    });
    assert.equal(nodeGrants.view("ws-r10")?.grants?.length, 1, "Node RigGrants must load Owner B grant written by Pion");
    const revB = ownerB.signRig("revoke", { v: 1, sub: "user-owner-b", ws: "ws-r10", rig: rigId, request: "req-r10-b", at: nowSecs + 30 });
    nodeGrants.revoke("ws-r10", revB);
    assert.equal(nodeGrants.view("ws-r10")?.grants?.length, 0, "Node RigGrants must revoke Owner B grant cleanly");
    nodeGrants.close();
  } finally {
    try { await chmod(join(rigDir, "rig"), 0o755); } catch {}
    if (wholeChild.exitCode === null && wholeChild.signalCode === null) {
      wholeChild.kill("SIGTERM");
      await wholeEnded;
    }
    if (rigChild.exitCode === null && rigChild.signalCode === null) {
      rigChild.kill("SIGTERM");
      await rigEnded;
    }
    await peerEp.close();
    await rigPeerEp.close();
    for (const c of wss.clients) c.terminate();
    wss.close();
    httpServer.close();
    await cleanupTestRoot(root);
  }
});


test("R11: Pion whole MCP -> Pion rig E2E (station_list, station_task by name & ID, task.changed, station_file), rig.log single entry, chunked file.put, rig.added lock-pending.json + verify_add, rig.full, rig.join", async (t) => {
  assert.ok(binary, "pass compiled host binary as argv[2]");
  assert.ok(meshNative, "set STILLFAIL_MESH_NATIVE to mesh.node");

  const root = await mkdtemp(join(tmpdir(), "n3-r11-e2e-"));
  t.after(() => cleanupTestRoot(root));
  const rigDir = join(root, "rig");
  const wholeDir = join(root, "whole");
  const rigId = execFileSync(binary, ["id", "--data", rigDir], { encoding: "utf8" }).trim();
  const wholeId = execFileSync(binary, ["id", "--data", wholeDir], { encoding: "utf8" }).trim();
  const rigAddr = await freeUdpAddr();
  const wholeAddr = await freeUdpAddr();
  const peerAddr = await freeUdpAddr();

  for (const dir of [rigDir, wholeDir]) {
    await writeFile(join(dir, "BUILD"), "99");
    await mkdir(join(dir, "homes/local"), { recursive: true });
    await mkdir(join(dir, "mesh"), { recursive: true });
    await writeFile(join(dir, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: "homes/local" }] }));
  }

  const fakeBin = join(root, "bin");
  await installFixtureClaude(fakeBin);
  await writeFile(join(wholeDir, "homes/local/.credentials.json"), "{}");

  const addon = require(meshNative);
  const peerEp = await addon.bind({
    secretKey: randomBytes(32),
    relayUrls: [],
    alpns: [],
    discovery: false,
    dht: false,
    bindAddr: peerAddr,
  });
  const peerId = peerEp.id();

  const ownerB = makeOwner("user-owner-b");
  const stranger = makeOwner("user-stranger");
  const rigSelfB = { owner: "user-owner-b", owner_email: "ownerb@example.com", owner_name: "Owner B", person: ownerB.genesis };

  const peersList = [
    { id: wholeId, name: "pion-whole", ips: [wholeAddr] },
    { id: peerId, name: "test-peer", ips: [peerAddr] },
  ];
  const rigsList = [
    { id: rigId, name: "pion-rig", owner: "user-owner-b", owner_email: "ownerb@example.com", owner_name: "Owner B", person: ownerB.genesis, ips: [rigAddr] },
  ];

  const wholeState = {
    workspace: "ws-r11",
    workspace_name: "R11 E2E",
    name: "pion-whole",
    peers: peersList,
    rigs: rigsList,
    relay_urls: [],
    relay_url: "",
    revocations: [],
    grant_keys: null,
    joined: [],
  };
  const rigState = {
    workspace: "ws-r11",
    workspace_name: "R11 E2E",
    name: "pion-rig",
    peers: [{ id: rigId, name: "pion-rig", ips: [rigAddr] }, ...peersList],
    rigs: rigsList,
    relay_urls: [],
    relay_url: "",
    revocations: [],
    grant_keys: null,
    rig: rigSelfB,
    joined: [],
  };

  let enrollRequests = [];
  const rigJoinedWorkspaces = [];
  const httpServer = createControlPlane((req, res) => {
    if (req.method === "POST" && req.url === "/v1/stations/join") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        enrollRequests.push(body);
        if (!rigJoinedWorkspaces.some((w) => w.workspace === "ws-r11-joined")) {
          rigJoinedWorkspaces.push({
            workspace: "ws-r11-joined",
            workspace_name: "Joined R11 WS",
            name: "pion-rig-joined",
            peers: [],
            rigs: [],
            revocations: [],
            grant_keys: null,
            rig: rigSelfB,
          });
        }
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({
          workspace: "ws-r11-joined",
          workspace_name: "Joined R11 WS",
          name: "pion-rig-joined",
          relay_url: "",
          relay_urls: [],
          rig: { owner: "user-owner-b", owner_email: "ownerb@example.com", owner_name: "Owner B" },
        }));
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (ws, req) => {
    const auth = String(req.headers.authorization || "");
    const isRig = auth.includes(rigId) || String(req.url || "").includes(rigId);
    const st = isRig ? rigState : wholeState;
    // Always include enrolled `rigJoinedWorkspaces` in `workspaces` (apply_state only prunes already-joined workspaces absent from `workspaces`,
    // so `whole` is unaffected while `rig` never has `ws-r11-joined` wiped on `reload_cloud` reconnect).
    ws.send(JSON.stringify({ type: "state", ...st, workspaces: rigJoinedWorkspaces }));
    ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const origin = "http://127.0.0.1:" + httpServer.address().port;

  await writeFile(join(wholeDir, "mesh/cloud.json"), JSON.stringify({ origin, station: wholeId, ...wholeState }));
  await writeFile(join(rigDir, "mesh/cloud.json"), JSON.stringify({ origin, station: rigId, ...rigState }));

  const wholeChild = spawn(binary, ["run", "--data", wholeDir, "--app", wholeDir], {
    env: { ...process.env, PATH: fakeBin + ":" + process.env.PATH, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: wholeAddr },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const wholeEnded = once(wholeChild, "exit");
  const rigChild = spawn(binary, ["run", "--data", rigDir, "--app", rigDir], {
    env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: rigAddr },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const rigEnded = once(rigChild, "exit");

  const peerRpcOn = async (conn, request, bodyBuf = null) => {
    const s = await conn.openBi();
    const env = bodyBuf !== null
      ? { workspace: "ws-r11", request, bytes: true }
      : { workspace: "ws-r11", request };
    await s.write(Buffer.from(JSON.stringify(env) + "\n"));
    const readP = (async () => {
      const { head, carry } = await readHead(s);
      const chunks = head.bytes && carry.length > 0 ? [carry] : [];
      for (;;) {
        const ch = await s.read();
        if (ch === null) break;
        if (head.bytes) chunks.push(ch);
      }
      return { head, body: head.bytes ? Buffer.concat(chunks) : Buffer.alloc(0) };
    })();
    if (bodyBuf !== null && bodyBuf.length > 0) {
      await s.write(bodyBuf);
    }
    await s.finish();
    return await readP;
  };

  try {
    const wholePort = await until(async () => JSON.parse(await readFile(join(wholeDir, "run/mcp.json"), "utf8")).port);
    await until(async () => assert.equal(JSON.parse(await readFile(join(wholeDir, "run/presence.json"), "utf8")).online, true));
    await until(async () => assert.equal(JSON.parse(await readFile(join(rigDir, "run/presence.json"), "utf8")).online, true));

    // Open rig via owner-signed `rig.settings` (`open: true`)
    const rpcConn = await peerEp.connect({ id: rigId, ips: [rigAddr] }, Buffer.from("stillfail/station/2"), []);
    const askRig = async (req, body = null) => (await peerRpcOn(rpcConn, req, body)).head;
    const nowSecs = Math.floor(Date.now() / 1000);
    try {
      const openSettings = ownerB.signRig("settings", { v: 1, sub: "user-owner-b", ws: "ws-r11", rig: rigId, open: true, seq: 1, at: nowSecs });
      const setResp = await askRig({ method: "rig.settings", signed: openSettings, chain: ownerB.chain });
      assert.equal(setResp.error, undefined, `rig.settings open failed: ${JSON.stringify(setResp)}`);
      const desc = await askRig({ method: "rig.describe" });
      assert.equal(desc.result?.rig?.open, true, `rig.describe must show open:true: ${JSON.stringify(desc)}`);

      // Create a real MCP session on Pion whole!
      const httpPost = async (path, body, token) => {
        const r = await fetch("http://127.0.0.1:" + wholePort + path, {
          method: "POST",
          signal: AbortSignal.timeout(15000),
          headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
          body: JSON.stringify(body),
        });
        assert.equal(r.status, 200, `POST ${path} returned ${r.status}`);
        return r.json();
      };
      await httpPost("/admin-api/sessions", { title: "R11 Rig MCP", runtime: "claude", profile: "local" });
      const db = new DatabaseSync(join(wholeDir, "stillfail.db"), { readOnly: true, timeout: 5000 });
      let token, sessWorkspace;
      try {
        const row = db.prepare("SELECT token, workspace FROM sessions LIMIT 1").get();
        token = row.token;
        sessWorkspace = row.workspace;
      } finally {
        db.close();
      }
      let nextMcpId = 1;
      const callMcp = async (name, args) => {
        const res = (await httpPost("/mcp", {
          jsonrpc: "2.0",
          method: "tools/call",
          id: nextMcpId++,
          params: { name, arguments: args },
        }, token)).result;
        return res;
      };

      // 1. P1 #1: `station_list` (all) includes `pion-rig` with `mode: "tasks"`, and `station_list(station="pion-rig")` describes it!
      const listAll = await callMcp("station_list", {});
      assert.ok(!listAll.isError, `station_list failed: ${listAll.content?.[0]?.text}`);
      const allStations = JSON.parse(listAll.content[0].text).stations;
      const rigRow = allStations.find((s) => s.id === rigId);
      assert.ok(rigRow, `station_list must include pion-rig (${rigId}), got: ${JSON.stringify(allStations)}`);
      assert.equal(rigRow.name, "pion-rig");
      assert.equal(rigRow.mode, "tasks");

      const listOne = await callMcp("station_list", { station: "pion-rig" });
      assert.ok(!listOne.isError, `station_list(pion-rig) failed: ${listOne.content?.[0]?.text}`);
      const oneObj = JSON.parse(listOne.content[0].text);
      assert.equal(oneObj.id, rigId);
      assert.equal(oneObj.tasks, true);

      // 2. P1 #1: `station_task` by rig NAME ("pion-rig") -> runs on rig + whole receives `task.changed` notice!
      const prepByName = await callMcp("station_task", {
        station: "pion-rig",
        action: "prepare",
        key: "k-by-name",
        name: "by-name",
        command: "echo BY-NAME-OUT > out-name.txt && echo DONE-NAME",
        small: true,
      });
      assert.ok(!prepByName.isError, `station_task(prepare by name) failed: ${prepByName.content?.[0]?.text}`);
      const startByName = await callMcp("station_task", {
        station: "pion-rig",
        action: "start",
        key: "k-by-name",
      });
      assert.ok(!startByName.isError, `station_task(start by name) failed: ${startByName.content?.[0]?.text}`);

      await until(async () => {
        const got = await callMcp("station_task", { station: "pion-rig", action: "get", key: "k-by-name" });
        assert.ok(!got.isError, got.content?.[0]?.text);
        const parsed = JSON.parse(got.content[0].text);
        assert.equal(parsed.job?.state, "exited");
        assert.equal(parsed.job?.exitCode, 0);
      }, 15000, 200);

      // The task receipt wakes the agent through its private inbox.
      await until(async () => {
        const prompts = await readFixturePrompts(sessWorkspace);
        const receipt = prompts.find((prompt) => prompt.includes("Remote task k-by-name on "));
        assert.match(receipt, /<message via="station" from="station" ts="\d+\.\d+">/);
      }, 10000, 200);
      const entries = new DatabaseSync(join(wholeDir, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try {
        assert.equal(entries.prepare("SELECT COUNT(*) AS n FROM entries WHERE text LIKE 'Remote task k-by-name on %'").get().n, 0);
      } finally {
        entries.close();
      }

      // 3. P1 #1: `station_task` by full rig ID + `station_file` upload & download round-trip!
      const prepById = await callMcp("station_task", {
        station: rigId,
        action: "prepare",
        key: "k-by-id",
        name: "by-id",
        command: "cat in.txt > out-id.txt && echo ID-OK >> out-id.txt",
        small: true,
      });
      assert.ok(!prepById.isError, `station_task(prepare by ID) failed: ${prepById.content?.[0]?.text}`);

      await writeFile(join(sessWorkspace, "in.txt"), "UPLOAD-PAYLOAD\n");
      const upRes = await callMcp("station_file", {
        station: "pion-rig",
        key: "k-by-id",
        direction: "upload",
        local: "in.txt",
        path: "in.txt",
      });
      assert.ok(!upRes.isError, `station_file upload failed: ${upRes.content?.[0]?.text}`);

      const startById = await callMcp("station_task", { station: rigId, action: "start", key: "k-by-id" });
      assert.ok(!startById.isError, `station_task(start by ID) failed: ${startById.content?.[0]?.text}`);
      await until(async () => {
        const got = await callMcp("station_task", { station: rigId, action: "get", key: "k-by-id" });
        assert.ok(!got.isError, got.content?.[0]?.text);
        const parsed = JSON.parse(got.content[0].text);
        assert.equal(parsed.job?.state, "exited");
        assert.equal(parsed.job?.exitCode, 0);
      }, 15000, 200);

      const dlRes = await callMcp("station_file", {
        station: rigId,
        key: "k-by-id",
        direction: "download",
        path: "out-id.txt",
        local: "got-id.txt",
      });
      assert.ok(!dlRes.isError, `station_file download failed: ${dlRes.content?.[0]?.text}`);
      assert.equal(await readFile(join(sessWorkspace, "got-id.txt"), "utf8"), "UPLOAD-PAYLOAD\nID-OK\n");

      // 4. P2: `rig.log` must record EACH `task.prepare` ONCE (not twice)!
      const logRes = await askRig({ method: "rig.log", limit: 20 });
      assert.equal(logRes.error, undefined, `rig.log failed: ${JSON.stringify(logRes)}`);
      const cmds = logRes.result?.commands || [];
      assert.equal(cmds.filter((c) => c.key === "k-by-name").length, 1, `k-by-name must appear once in rig.log: ${JSON.stringify(cmds)}`);
      assert.equal(cmds.filter((c) => c.key === "k-by-id").length, 1, `k-by-id must appear once in rig.log: ${JSON.stringify(cmds)}`);

      // 5. P1 #5: JSON chunked `file.put` via `write_at_put_under_nofollow` round-trip!
      const pChunk = await askRig({ method: "task.prepare", session: "s-chunk", key: "k-chunk", spec: { name: "chunk", command: "cat chunk.txt", small: true } });
      assert.equal(pChunk.error, undefined, `task.prepare chunk failed: ${JSON.stringify(pChunk)}`);
      const c1 = await askRig({ method: "file.put", session: "s-chunk", key: "k-chunk", path: "chunk.txt", offset: 0, data: Buffer.from("HELLO-").toString("base64"), final: false });
      assert.equal(c1.error, undefined, `chunk 1 failed: ${JSON.stringify(c1)}`);
      const c2 = await askRig({ method: "file.put", session: "s-chunk", key: "k-chunk", path: "chunk.txt", offset: 6, data: Buffer.from("NOFOLLOW").toString("base64"), final: true });
      assert.equal(c2.error, undefined, `chunk 2 failed: ${JSON.stringify(c2)}`);
      const gChunk = await askRig({ method: "file.get", session: "s-chunk", key: "k-chunk", path: "chunk.txt", offset: 0 });
      assert.equal(gChunk.error, undefined);
      assert.equal(Buffer.from(gChunk.result.data, "base64").toString("utf8"), "HELLO-NOFOLLOW");

      // 6. P1 #3b: `rig.join` enrolls against mock control plane and returns `{ok, workspace, workspace_name, name}`!
      const joinSigned = ownerB.signRig("join", { v: 1, sub: "user-owner-b", ws: "ws-r11-joined", rig: rigId, token: "tok-r11-join", at: nowSecs });
      const joinRes = await askRig({ method: "rig.join", signed: joinSigned, chain: ownerB.chain });
      assert.equal(joinRes.error, undefined, `rig.join failed: ${JSON.stringify(joinRes)}`);
      assert.equal(joinRes.result?.ok, true);
      assert.equal(joinRes.result?.workspace, "ws-r11-joined");
      assert.equal(joinRes.result?.workspace_name, "Joined R11 WS");
      assert.equal(joinRes.result?.name, "pion-rig-joined");
      assert.ok(enrollRequests.some((r) => r.token === "tok-r11-join" && r.rig === true), "mock control plane must receive rig enroll");
      const cloudAfterJoin = JSON.parse(await readFile(join(rigDir, "mesh/cloud.json"), "utf8"));
      assert.ok(Array.isArray(cloudAfterJoin.joined) && cloudAfterJoin.joined.some((j) => j.workspace === "ws-r11-joined"),
        `cloud.json joined must include ws-r11-joined: ${JSON.stringify(cloudAfterJoin.joined)}`);

      // Wait for rig to reconnect presence after `rig.join` triggered `reload_cloud()`!
      await until(async () => assert.equal(JSON.parse(await readFile(join(rigDir, "run/presence.json"), "utf8")).online, true));

      // 7. P1 #3a: `rig.full` persists `full_pending["ws-r11"]` into `cloud.json`!
      const fullAt = nowSecs + 300;
      const fullSigned = ownerB.signRig("full", { v: 1, sub: "user-owner-b", ws: "ws-r11", rig: rigId, at: fullAt });
      const fullRes = await askRig({ method: "rig.full", signed: fullSigned, chain: ownerB.chain });
      assert.equal(fullRes.error, undefined, `rig.full failed: ${JSON.stringify(fullRes)}`);
      const cloudAfterFull = JSON.parse(await readFile(join(rigDir, "mesh/cloud.json"), "utf8"));
      assert.equal(cloudAfterFull.full_pending?.["ws-r11"]?.at ?? cloudAfterFull.full_pending?.["ws-r11"], fullAt,
        `cloud.json must persist full_pending[ws-r11]: ${JSON.stringify(cloudAfterFull.full_pending)}`);

      // 8. P1 #2: `rig.added` writes `mesh/lock-pending.json` (NOT `mesh/pending-lock.json`) and transitions ws-r11 into lock-pending mode!
      const fakeLockHash = "a".repeat(64);
      const addBody = ownerB.signRig("add", { v: 1, sub: "user-owner-b", ws: "ws-r11", rig: rigId, at: nowSecs });
      const pinBody = ownerB.signRig("add", { v: 1, sub: "user-owner-b", ws: "ws-r11", rig: rigId, lock: fakeLockHash, at: nowSecs });
      const addedRes = await askRig({ method: "rig.added", signed: addBody, pin: pinBody, chain: ownerB.chain });
      assert.equal(addedRes.error, undefined, `rig.added failed: ${JSON.stringify(addedRes)}`);
      const pendingLock = JSON.parse(await readFile(join(rigDir, "mesh/lock-pending.json"), "utf8"));
      assert.equal(pendingLock.hash, fakeLockHash, `lock-pending.json must hold pinned hash: ${JSON.stringify(pendingLock)}`);
      let wrongPathExists = false;
      try { await readFile(join(rigDir, "mesh/pending-lock.json")); wrongPathExists = true; } catch {}
      assert.equal(wrongPathExists, false, "old wrong path mesh/pending-lock.json must NOT exist");

      // 9. P1 #4: After `lock-pending.json` is pinned, `ws-r11` is in bootstrap mode: non-bootstrap RPCs are rejected
      //    and untrusted outer `rig.added` is refused (`require_person_trust=true` + `set_verify_add`)!
      const nonBootstrap = await askRig({ method: "task.list", session: "s-chunk" });
      assert.match(String(nonBootstrap.error || ""), /peer not admitted/i, `non-bootstrap RPC must be refused while lock pending: ${JSON.stringify(nonBootstrap)}`);
      const strangerAdd = stranger.signRig("add", { v: 1, sub: "user-stranger", ws: "ws-r11", rig: rigId, at: nowSecs + 5 });
      const badAddRes = await askRig({ method: "rig.added", signed: strangerAdd, chain: stranger.chain });
      assert.ok(badAddRes.error, `untrusted stranger rig.added must be refused: ${JSON.stringify(badAddRes)}`);
    } finally {
      try { rpcConn.close(0, "done"); } catch {}
    }
  } finally {
    if (wholeChild.exitCode === null && wholeChild.signalCode === null) {
      wholeChild.kill("SIGTERM");
      await wholeEnded;
    }
    if (rigChild.exitCode === null && rigChild.signalCode === null) {
      rigChild.kill("SIGTERM");
      await rigEnded;
    }
    await peerEp.close();
    for (const c of wss.clients) c.terminate();
    wss.close();
    httpServer.close();
    await cleanupTestRoot(root);
  }
});


test("R12: 20 MiB MCP station_file download + default open:false station_use approval chain + security-mode RigAdds.holds via stillfail.db", async (t) => {
  assert.ok(binary, "pass compiled host binary as argv[2]");
  assert.ok(meshNative, "set STILLFAIL_MESH_NATIVE to mesh.node");

  // ── Part A: default open:false station_use (by name & ID) -> owner approval -> task + 20 MiB MCP station_file download ──
  {
    const root = await mkdtemp(join(tmpdir(), "n3-r12a-"));
    t.after(() => cleanupTestRoot(root));
    const rigDir = join(root, "rig");
    const wholeDir = join(root, "whole");
    const rigId = execFileSync(binary, ["id", "--data", rigDir], { encoding: "utf8" }).trim();
    const wholeId = execFileSync(binary, ["id", "--data", wholeDir], { encoding: "utf8" }).trim();
    const rigAddr = await freeUdpAddr();
    const wholeAddr = await freeUdpAddr();
    const peerAddr = await freeUdpAddr();

    for (const dir of [rigDir, wholeDir]) {
      await writeFile(join(dir, "BUILD"), "99");
      await mkdir(join(dir, "homes/local"), { recursive: true });
      await mkdir(join(dir, "mesh"), { recursive: true });
      await writeFile(join(dir, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: "homes/local" }] }));
    }

    const addon = require(meshNative);
    const peerEp = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: peerAddr });
    const peerId = peerEp.id();
    const ownerB = makeOwner("user-owner-b");
    const rigSelfB = { owner: "user-owner-b", owner_email: "ownerb@example.com", owner_name: "Owner B", person: ownerB.genesis };
    const peersList = [
      { id: wholeId, name: "pion-whole", ips: [wholeAddr] },
      { id: peerId, name: "test-peer", ips: [peerAddr] },
    ];
    const rigsList = [
      { id: rigId, name: "pion-rig", owner: "user-owner-b", owner_email: "ownerb@example.com", owner_name: "Owner B", person: ownerB.genesis, ips: [rigAddr] },
    ];
    const wholeState = { workspace: "ws-r12a", workspace_name: "R12A", name: "pion-whole", peers: peersList, rigs: rigsList, relay_urls: [], relay_url: "", revocations: [], grant_keys: null, joined: [] };
    const rigState = { workspace: "ws-r12a", workspace_name: "R12A", name: "pion-rig", peers: [{ id: rigId, name: "pion-rig", ips: [rigAddr] }, ...peersList], rigs: rigsList, relay_urls: [], relay_url: "", revocations: [], grant_keys: null, rig: rigSelfB, joined: [] };

    const httpServer = createControlPlane();
    const wss = new WebSocketServer({ server: httpServer });
    wss.on("connection", (ws, req) => {
      const auth = String(req.headers.authorization || "");
      ws.send(JSON.stringify({ type: "state", ...(auth.includes(rigId) ? rigState : wholeState), workspaces: [] }));
      ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
    });
    httpServer.listen(0, "127.0.0.1");
    await once(httpServer, "listening");
    const origin = "http://127.0.0.1:" + httpServer.address().port;
    await writeFile(join(wholeDir, "mesh/cloud.json"), JSON.stringify({ origin, station: wholeId, ...wholeState }));
    await writeFile(join(rigDir, "mesh/cloud.json"), JSON.stringify({ origin, station: rigId, ...rigState }));

    const wholeChild = spawn(binary, ["run", "--data", wholeDir, "--app", wholeDir], {
      env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: wholeAddr },
      stdio: ["ignore", "ignore", "inherit"],
    });
    const wholeEnded = once(wholeChild, "exit");
    const rigChild = spawn(binary, ["run", "--data", rigDir, "--app", rigDir], {
      env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: rigAddr },
      stdio: ["ignore", "ignore", "inherit"],
    });
    const rigEnded = once(rigChild, "exit");

    try {
      const wholePort = await until(async () => JSON.parse(await readFile(join(wholeDir, "run/mcp.json"), "utf8")).port);
      await until(async () => assert.equal(JSON.parse(await readFile(join(wholeDir, "run/presence.json"), "utf8")).online, true));
      await until(async () => assert.equal(JSON.parse(await readFile(join(rigDir, "run/presence.json"), "utf8")).online, true));

      // Confirm rig defaults to open: false via rig.describe
      const rpcConn = await peerEp.connect({ id: rigId, ips: [rigAddr] }, Buffer.from("stillfail/station/2"), []);
      try {
        const s = await rpcConn.openBi();
        await s.write(Buffer.from(JSON.stringify({ workspace: "ws-r12a", request: { method: "rig.describe" } }) + "\n"));
        await s.finish();
        const { head } = await readHead(s);
        assert.equal(head.result?.rig?.open, false, `rig must default to open:false: ${JSON.stringify(head)}`);
      } finally {
        try { rpcConn.close(0, "done"); } catch {}
      }

      const httpPost = async (path, body, token) => {
        const r = await fetch("http://127.0.0.1:" + wholePort + path, {
          method: "POST",
          signal: AbortSignal.timeout(30000),
          headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
          body: JSON.stringify(body),
        });
        const text = await r.text();
        assert.equal(r.status, 200, `POST ${path} returned ${r.status}: ${text}`);
        return JSON.parse(text);
      };
      await httpPost("/admin-api/sessions", { title: "R12A Session", runtime: "claude", profile: "local" });
      const db = new DatabaseSync(join(wholeDir, "stillfail.db"), { readOnly: true, timeout: 5000 });
      let sessionKey, token, sessWorkspace;
      try {
        const row = db.prepare("SELECT key, token, workspace FROM sessions LIMIT 1").get();
        sessionKey = row.key;
        token = row.token;
        sessWorkspace = row.workspace;
      } finally {
        db.close();
      }
      let nextMcpId = 1;
      const callMcp = async (name, args) => (await httpPost("/mcp", { jsonrpc: "2.0", method: "tools/call", id: nextMcpId++, params: { name, arguments: args } }, token)).result;

      // 1. P1 #2: `station_use` by rig NAME ("pion-rig") AND by full ID (`rigId`) both succeed!
      const useByName = await callMcp("station_use", { station: "pion-rig", reason: "run 20m build", timeout: { kind: "fixed", seconds: 3600 } });
      assert.ok(!useByName.isError, `station_use by name failed: ${useByName.content?.[0]?.text}`);
      const reqByName = asked(useByName, wholeDir);
      assert.equal(reqByName.rig, rigId);
      assert.equal(reqByName.rigName, "pion-rig");
      assert.equal(reqByName.owner, "user-owner-b");
      assert.equal(reqByName.status, "pending");

      const useById = await callMcp("station_use", { station: rigId, reason: "run by id", timeout: { kind: "idle", seconds: 1800 } });
      assert.ok(!useById.isError, `station_use by ID failed: ${useById.content?.[0]?.text}`);
      const reqById = asked(useById, wholeDir);
      assert.equal(reqById.rig, rigId);
      assert.equal(reqById.status, "pending");

      // Owner approves `reqByName` via `POST /rigs/requests/decide` -> forwards `rig.grant` over QUIC to `pion-rig`!
      const nowSecs = Math.floor(Date.now() / 1000);
      const signedGrant = ownerB.signRig("grant", {
        v: 1, sub: "user-owner-b", ws: "ws-r12a", rig: rigId, station: wholeId, session: sessionKey,
        chat: reqByName.chat, request: reqByName.id, title: reqByName.title, by: reqByName.by,
        timeout: { kind: "fixed", seconds: 3600 }, at: nowSecs, exp: nowSecs + 3600,
      });
      const decideRes = await httpPost("/rigs/requests/decide", {
        requestId: reqByName.id, workspace: "ws-r12a", allow: true, viewer: "user-owner-b",
        signed: signedGrant, chain: ownerB.chain,
      });
      assert.equal(decideRes.request?.status, "granted", `decide must grant: ${JSON.stringify(decideRes)}`);
      assert.equal(decideRes.request?.delivered, true);

      // 2. P1 #1 + #2: Original MCP chat session (with rig still `open: false`!) runs a task generating a 20 MiB file,
      //    then downloads all 20,971,520 bytes via MCP `station_file(direction="download")` and verifies exact SHA-256!
      const SIZE_20M = 20 * 1024 * 1024;
      const genCmd = `python3 -c 'import hashlib; data = (b"R12-20M-CHUNK-TEST!" * 1103765)[:20971520]; open("big20m.bin","wb").write(data); print(hashlib.sha256(data).hexdigest())' > big20m.sha256`;
      const prep20 = await callMcp("station_task", { station: "pion-rig", action: "prepare", key: "k-20m", name: "gen20m", command: genCmd, small: true });
      assert.ok(!prep20.isError, `station_task prepare on open:false rig after station_use approval failed: ${prep20.content?.[0]?.text}`);
      const start20 = await callMcp("station_task", { station: "pion-rig", action: "start", key: "k-20m" });
      assert.ok(!start20.isError, `station_task start failed: ${start20.content?.[0]?.text}`);
      await until(async () => {
        const got = await callMcp("station_task", { station: "pion-rig", action: "get", key: "k-20m" });
        assert.ok(!got.isError, got.content?.[0]?.text);
        const parsed = JSON.parse(got.content[0].text);
        assert.equal(parsed.job?.state, "exited");
        assert.equal(parsed.job?.exitCode, 0);
      }, 20000, 200);

      const dlSha = await callMcp("station_file", { station: "pion-rig", key: "k-20m", direction: "download", path: "big20m.sha256", local: "big20m.sha256" });
      assert.ok(!dlSha.isError, `download sha256 failed: ${dlSha.content?.[0]?.text}`);
      const expectedSha = (await readFile(join(sessWorkspace, "big20m.sha256"), "utf8")).trim();

      const dl20 = await callMcp("station_file", { station: "pion-rig", key: "k-20m", direction: "download", path: "big20m.bin", local: "big20m.bin" });
      assert.ok(!dl20.isError, `20 MiB MCP station_file download failed: ${dl20.content?.[0]?.text}`);
      const dl20Obj = JSON.parse(dl20.content[0].text);
      assert.equal(dl20Obj.bytes, SIZE_20M, `station_file must report ${SIZE_20M} bytes, got: ${JSON.stringify(dl20Obj)}`);
      const landed = await readFile(join(sessWorkspace, "big20m.bin"));
      assert.equal(landed.length, SIZE_20M, `landed file must be ${SIZE_20M} bytes`);
      assert.equal(sha256(landed).toString("hex"), expectedSha, "20 MiB downloaded file SHA-256 must match rig-generated file");
    } finally {
      if (wholeChild && wholeChild.exitCode === null && wholeChild.signalCode === null) { wholeChild.kill("SIGTERM"); await wholeEnded; }
      if (rigChild && rigChild.exitCode === null && rigChild.signalCode === null) { rigChild.kill("SIGTERM"); await rigEnded; }
      await peerEp.close();
      for (const c of wss.clients) c.terminate();
      wss.close();
      httpServer.close();
      await cleanupTestRoot(root);
    }
  }

  // ── Part B: P1 #3 — Security-mode workspace lock + real Node RigAdds.take -> Pion whole RigAdds.holds ──
  {
    const root = await mkdtemp(join(tmpdir(), "n3-r12b-"));
    t.after(() => cleanupTestRoot(root));
    const rigDir = join(root, "rig");
    const wholeDir = join(root, "whole");
    const rigId = execFileSync(binary, ["id", "--data", rigDir], { encoding: "utf8" }).trim();
    const wholeId = execFileSync(binary, ["id", "--data", wholeDir], { encoding: "utf8" }).trim();
    const unvouchedRigId = "9".repeat(64);
    const rigAddr = await freeUdpAddr();
    const wholeAddr = await freeUdpAddr();

    for (const dir of [rigDir, wholeDir]) {
      await writeFile(join(dir, "BUILD"), "99");
      await mkdir(join(dir, "homes/local"), { recursive: true });
      await mkdir(join(dir, "mesh"), { recursive: true });
      await writeFile(join(dir, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: "homes/local" }] }));
    }

    const ownerB = makeOwner("user-owner-b");
    const nowSecs = Math.floor(Date.now() / 1000);
    // Build a valid pinned workspace lock genesis entry admitting `wholeId` and ownerB's device.
    const wsLockGenesis = {
      v: 1,
      ws: "ws-r12b",
      seq: 0,
      prev: null,
      at: nowSecs - 300,
      kind: "genesis",
      body: {
        owner: "user-owner-b",
        rp_id: "still.fail",
        origins: ["https://still.fail"],
        members: [{ sub: "user-owner-b", email: "ownerb@example.com", role: "owner" }],
        devices: [{ id: ownerB.pubHex, sub: "user-owner-b", kind: "app", own: true, label: "OwnerBDevice", sign_key: ownerB.keyId }],
        stations: [{ key: wholeId, name: "pion-whole" }],
      },
    };
    const { hash: h1, entry: e1 } = ownerB.signLockEntry(wsLockGenesis);
    const wsLockDoc = { entries: [e1] };

    const rigSelfB = { owner: "user-owner-b", owner_email: "ownerb@example.com", owner_name: "Owner B", person: ownerB.genesis };
    const peersList = [{ id: wholeId, name: "pion-whole", ips: [wholeAddr] }];
    const rigsList = [
      { id: rigId, name: "vouched-rig", owner: "user-owner-b", owner_email: "ownerb@example.com", owner_name: "Owner B", person: ownerB.genesis, ips: [rigAddr] },
      { id: unvouchedRigId, name: "unvouched-rig", owner: "user-owner-b", owner_email: "ownerb@example.com", owner_name: "Owner B", person: ownerB.genesis, ips: [] },
    ];
    const wholeState = { workspace: "ws-r12b", workspace_name: "R12B Locked", name: "pion-whole", locked: true, peers: peersList, rigs: rigsList, relay_urls: [], relay_url: "", revocations: [], grant_keys: null, joined: [] };
    const rigState = { workspace: "ws-r12b", workspace_name: "R12B Locked", name: "vouched-rig", locked: true, peers: [{ id: rigId, name: "vouched-rig", ips: [rigAddr] }, ...peersList], rigs: rigsList, relay_urls: [], relay_url: "", revocations: [], grant_keys: null, rig: rigSelfB, joined: [] };

    const httpServer = createControlPlane();
    const wss = new WebSocketServer({ server: httpServer });
    wss.on("connection", (ws, req) => {
      const auth = String(req.headers.authorization || "");
      ws.send(JSON.stringify({ type: "state", ...(auth.includes(rigId) ? rigState : wholeState), workspaces: [] }));
      ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
    });
    httpServer.listen(0, "127.0.0.1");
    await once(httpServer, "listening");
    const origin = "http://127.0.0.1:" + httpServer.address().port;
    let wholeChild = null;
    let rigChild = null;
    let wholeEnded = null;
    let rigEnded = null;
    try {
    await writeFile(join(wholeDir, "mesh/cloud.json"), JSON.stringify({ origin, station: wholeId, ...wholeState }));
    await writeFile(join(rigDir, "mesh/cloud.json"), JSON.stringify({ origin, station: rigId, ...rigState }));
    await writeFile(join(wholeDir, "mesh/lock.json"), JSON.stringify(wsLockDoc));
    await writeFile(join(rigDir, "mesh/lock.json"), JSON.stringify(wsLockDoc));
    await writeFile(join(wholeDir, "mesh/person-chains.json"), JSON.stringify({ chains: { [ownerB.genesis]: ownerB.chain } }));

    // Verify `lock status --json` reports `pinned`!
    const lockSt = JSON.parse(execFileSync(binary, ["lock", "status", "--json", "--data", wholeDir], { encoding: "utf8" }));
    assert.equal(lockSt.state, "pinned", `wholeDir lock must be pinned: ${JSON.stringify(lockSt)}`);

    // Bootstrap real station SQLite schema (`stillfail.db` at current user_version) before seeding `rig_adds`.
    {
      const boot = spawn(binary, ["run", "--data", wholeDir, "--app", wholeDir], {
        env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: wholeAddr },
        stdio: ["ignore", "ignore", "inherit"],
      });
      const bootEnded = once(boot, "exit");
      await until(async () => JSON.parse(await readFile(join(wholeDir, "run/mcp.json"), "utf8")).port);
      boot.kill("SIGTERM");
      assert.deepEqual(await bootEnded, [0, null]);
    }

    // Use REAL Node `RigAdds.take` to write ownerB's signed AddBody for `vouched-rig` into `<wholeDir>/stillfail.db`!
    const seedDb = new DatabaseSync(join(wholeDir, "stillfail.db"), { timeout: 5000 });
    try {
      const nodeCloud = new Cloud(wholeDir);
      nodeCloud.reload(true);
      const nodeAdds = new RigAdds({
        db: seedDb,
        cloud: nodeCloud,
        chain: (g) => (g === ownerB.genesis ? ownerB.chain : null),
        now: () => Math.floor(Date.now() / 1000),
      });
      const signedAdd = ownerB.signRig("add", { v: 1, sub: "user-owner-b", ws: "ws-r12b", rig: rigId, lock: h1, at: nowSecs - 10 });
      const takeErr = nodeAdds.take("ws-r12b", rigsList[0], signedAdd);
      assert.equal(takeErr, null, `Node RigAdds.take failed: ${takeErr}`);
      assert.equal(nodeAdds.holds("ws-r12b", rigsList[0]), true, "Node RigAdds.holds must return true");
    } finally {
      seedDb.close();
    }

    // Pre-open `vouched-rig` via `rig/grants.json` so whole's MCP session can run a task on it directly.
    await mkdir(join(rigDir, "rig"), { recursive: true });
    const openSet = ownerB.signRig("settings", { v: 1, sub: "user-owner-b", ws: "ws-r12b", rig: rigId, open: true, seq: 1, at: nowSecs - 10 });
    await writeFile(join(rigDir, "rig/grants.json"), JSON.stringify({
      chains: { [ownerB.genesis]: ownerB.chain },
      settings: { "ws-r12b": openSet },
    }));

    wholeChild = spawn(binary, ["run", "--data", wholeDir, "--app", wholeDir], {
      env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: wholeAddr },
      stdio: ["ignore", "ignore", "inherit"],
    });
    wholeEnded = once(wholeChild, "exit");
    rigChild = spawn(binary, ["run", "--data", rigDir, "--app", rigDir], {
      env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: rigAddr },
      stdio: ["ignore", "ignore", "inherit"],
    });
    rigEnded = once(rigChild, "exit");
      const wholePort = await until(async () => JSON.parse(await readFile(join(wholeDir, "run/mcp.json"), "utf8")).port);
      await until(async () => assert.equal(JSON.parse(await readFile(join(wholeDir, "run/presence.json"), "utf8")).online, true));
      await until(async () => assert.equal(JSON.parse(await readFile(join(rigDir, "run/presence.json"), "utf8")).online, true));

      const httpPost = async (path, body, token) => {
        const r = await fetch("http://127.0.0.1:" + wholePort + path, {
          method: "POST",
          signal: AbortSignal.timeout(15000),
          headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
          body: JSON.stringify(body),
        });
        assert.equal(r.status, 200);
        return r.json();
      };
      await httpPost("/admin-api/sessions", { title: "R12B Locked Session", runtime: "claude", profile: "local" });
      const db = new DatabaseSync(join(wholeDir, "stillfail.db"), { readOnly: true, timeout: 5000 });
      let token;
      try { ({ token } = db.prepare("SELECT token FROM sessions LIMIT 1").get()); } finally { db.close(); }
      let nextMcpId = 1;
      const callMcp = async (name, args) => (await httpPost("/mcp", { jsonrpc: "2.0", method: "tools/call", id: nextMcpId++, params: { name, arguments: args } }, token)).result;

      // `station_list` must show `vouched-rig` WITHOUT `waiting: true`, and `unvouched-rig` WITH `waiting: true`!
      const listRes = await callMcp("station_list", {});
      assert.ok(!listRes.isError, `station_list failed: ${listRes.content?.[0]?.text}`);
      const stations = JSON.parse(listRes.content[0].text).stations;
      const vouchedRow = stations.find((s) => s.id === rigId);
      const unvouchedRow = stations.find((s) => s.id === unvouchedRigId);
      assert.ok(vouchedRow, `vouched-rig missing from station_list: ${JSON.stringify(stations)}`);
      assert.notEqual(vouchedRow.waiting, true, `vouched-rig must NOT be waiting: ${JSON.stringify(vouchedRow)}`);
      assert.ok(unvouchedRow && unvouchedRow.waiting === true, `unvouched-rig must be waiting:true: ${JSON.stringify(unvouchedRow)}`);

      // Dispatching a task to `vouched-rig` succeeds in locked mode!
      const prepOk = await callMcp("station_task", { station: "vouched-rig", action: "prepare", key: "k-locked", name: "locked-ok", command: "echo LOCKED-OK", small: true });
      assert.ok(!prepOk.isError, `vouched-rig task.prepare failed: ${prepOk.content?.[0]?.text}`);
      const startOk = await callMcp("station_task", { station: "vouched-rig", action: "start", key: "k-locked" });
      assert.ok(!startOk.isError, `vouched-rig task.start failed: ${startOk.content?.[0]?.text}`);
      await until(async () => {
        const got = await callMcp("station_task", { station: "vouched-rig", action: "get", key: "k-locked" });
        assert.ok(!got.isError, got.content?.[0]?.text);
        const parsed = JSON.parse(got.content[0].text);
        assert.equal(parsed.job?.state, "exited");
        assert.equal(parsed.job?.exitCode, 0);
      }, 15000, 200);

      // Dispatching a task or `station_use` to `unvouched-rig` is REFUSED with security-code waiting message!
      const prepDenied = await callMcp("station_task", { station: "unvouched-rig", action: "prepare", key: "k-bad", name: "bad", command: "echo NO", small: true });
      assert.equal(prepDenied.isError, true, `unvouched-rig task must fail: ${prepDenied.content?.[0]?.text}`);
      assert.match(prepDenied.content[0].text, /security code/i);

      const useDenied = await callMcp("station_use", { station: "unvouched-rig", reason: "nope", timeout: { kind: "fixed", seconds: 600 } });
      assert.equal(useDenied.isError, true, `unvouched-rig station_use must fail: ${useDenied.content?.[0]?.text}`);
      assert.match(useDenied.content[0].text, /security code/i);
    } finally {
      if (wholeChild && wholeChild.exitCode === null && wholeChild.signalCode === null) { wholeChild.kill("SIGTERM"); await wholeEnded; }
      if (rigChild && rigChild.exitCode === null && rigChild.signalCode === null) { rigChild.kill("SIGTERM"); await rigEnded; }
      for (const c of wss.clients) c.terminate();
      wss.close();
      httpServer.close();
      await cleanupTestRoot(root);
    }
  }
});

test("R13: real member-door stillfail/admin/1 GET /rigs + decide (120s<3600s) + approval card + 20 MiB back bring-back + station_use(done:true) + member-door revoke", async (t) => {
  assert.ok(binary, "pass compiled station-host binary path as argv[2]");
  assert.ok(meshNative, "set STILLFAIL_MESH_NATIVE to mesh.node path");
  const meshMod = require(meshNative);
  const root = await mkdtemp(join(tmpdir(), "n3-r13-"));
  t.after(() => cleanupTestRoot(root));
  const rigDir = join(root, "rig");
  const wholeDir = join(root, "whole");
  const rigId = execFileSync(binary, ["id", "--data", rigDir], { encoding: "utf8" }).trim();
  const wholeId = execFileSync(binary, ["id", "--data", wholeDir], { encoding: "utf8" }).trim();
  const rigAddr = await freeUdpAddr();
  const wholeAddr = await freeUdpAddr();

  for (const dir of [rigDir, wholeDir]) {
    await writeFile(join(dir, "BUILD"), "99");
    await mkdir(join(dir, "homes/local"), { recursive: true });
    await mkdir(join(dir, "mesh"), { recursive: true });
    await writeFile(join(dir, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: "homes/local" }] }));
  }

  const owner = makeOwner("user-lin");
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const rigSelf = { owner: "user-lin", owner_email: "lin@example.com", owner_name: "Lin", person: owner.genesis };
  const peersList = [
    { id: wholeId, name: "pion-whole", ips: [wholeAddr] },
  ];
  const rigsList = [{ id: rigId, name: "pion-rig", owner: "user-lin", owner_email: "lin@example.com", owner_name: "Lin", person: owner.genesis, ips: [rigAddr] }];
  const wholeState = { workspace: "ws-r13", workspace_name: "R13 Member", name: "pion-whole", locked: false, peers: peersList, rigs: rigsList, relay_urls: [], relay_url: "", revocations: [], grant_keys: grantKeys, joined: [] };
  const rigState = { workspace: "ws-r13", workspace_name: "R13 Member", name: "pion-rig", locked: false, peers: [{ id: rigId, name: "pion-rig", ips: [rigAddr] }, ...peersList], rigs: rigsList, relay_urls: [], relay_url: "", revocations: [], grant_keys: grantKeys, rig: rigSelf, joined: [] };

  const httpServer = createControlPlane();
  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (ws, req) => {
    const auth = String(req.headers.authorization || "");
    ws.send(JSON.stringify({ type: "state", ...(auth.includes(rigId) ? rigState : wholeState), workspaces: [] }));
    ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const origin = "http://127.0.0.1:" + httpServer.address().port;

  await writeFile(join(wholeDir, "mesh/cloud.json"), JSON.stringify({ origin, station: wholeId, ...wholeState }));
  await writeFile(join(rigDir, "mesh/cloud.json"), JSON.stringify({ origin, station: rigId, ...rigState }));

  const memberAddr = await freeUdpAddr();
  const memberEp = await meshMod.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: memberAddr });
  const wholeChild = spawn(binary, ["run", "--data", wholeDir, "--app", wholeDir], {
    env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: wholeAddr },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const wholeEnded = once(wholeChild, "exit");
  const rigChild = spawn(binary, ["run", "--data", rigDir, "--app", rigDir], {
    env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: rigAddr },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const rigEnded = once(rigChild, "exit");

  let adminConn = null;
  try {
    const wholePort = await until(async () => JSON.parse(await readFile(join(wholeDir, "run/mcp.json"), "utf8")).port);
    await until(async () => assert.equal(JSON.parse(await readFile(join(wholeDir, "run/presence.json"), "utf8")).online, true));
    await until(async () => assert.equal(JSON.parse(await readFile(join(rigDir, "run/presence.json"), "utf8")).online, true));

    const httpPost = async (path, body, token) => {
      const r = await fetch("http://127.0.0.1:" + wholePort + path, {
        method: "POST",
        signal: AbortSignal.timeout(15000),
        headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 200);
      return r.json();
    };
    await httpPost("/admin-api/sessions", { title: "R13 Active Chat", runtime: "claude", profile: "local" });
    const db = new DatabaseSync(join(wholeDir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let sessionKey;
    let token;
    let sessWorkspace;
    try {
      const row = db.prepare("SELECT key, token, workspace FROM sessions LIMIT 1").get();
      sessionKey = row.key;
      token = row.token;
      sessWorkspace = row.workspace;
    } finally {
      db.close();
    }
    let nextMcpId = 1;
    const callMcp = async (name, args) => (await httpPost("/mcp", { jsonrpc: "2.0", method: "tools/call", id: nextMcpId++, params: { name, arguments: args } }, token)).result;

    // 1. Open real member door (`stillfail/admin/1`) connection as owner `user-lin`
    const jwt = signMemberJwt("ws-r13", memberEp.id(), "owner");
    const opened = await openAdminConn(memberEp, wholeId, wholeAddr, jwt);
    assert.equal(opened.helloReply.ok, true, `member hello failed: ${JSON.stringify(opened.helloReply)}`);
    adminConn = opened.conn;

    // 1a. `GET /rigs` over real member door returns non-empty workspace rigs containing `pion-rig`!
    const rigsResp = await adminCall(adminConn, "GET", "/rigs");
    assert.equal(rigsResp.status, 200, `GET /rigs failed: ${rigsResp.body}`);
    const rigsJson = JSON.parse(rigsResp.body);
    assert.ok(rigsJson.rigs.some((r) => r.id === rigId && r.name === "pion-rig"), `GET /rigs missing pion-rig: ${rigsResp.body}`);

    // 1b. Same active-thread session calls `station_use` by name AND by ID -> deduplicated to the SAME request ID + approval card written in `entries`!
    const use1 = await callMcp("station_use", { station: "pion-rig", reason: "r13 build", timeout: { kind: "fixed", seconds: 3600 } });
    assert.ok(!use1.isError, `station_use by name failed: ${use1.content?.[0]?.text}`);
    const req1 = asked(use1, wholeDir);
    const use2 = await callMcp("station_use", { station: rigId, reason: "r13 build again", timeout: { kind: "idle", seconds: 1800 } });
    assert.ok(!use2.isError, `station_use by ID failed: ${use2.content?.[0]?.text}`);
    const req2 = asked(use2, wholeDir);
    assert.equal(req2.id, req1.id, `duplicate pending station_use must deduplicate: ${req1.id} vs ${req2.id}`);

    const cardDb = new DatabaseSync(join(wholeDir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const cardRow = cardDb.prepare("SELECT card FROM entries WHERE card LIKE ?1").get(`%${req1.id}%`);
      assert.ok(cardRow, `approval card for ${req1.id} missing in entries table`);
      const cardObj = JSON.parse(cardRow.card);
      assert.equal(cardObj.rig?.request, req1.id);
      assert.equal(cardObj.rig?.rig, rigId);
    } finally {
      cardDb.close();
    }

    // 2. Owner approves via REAL member door `POST /rigs/requests/:id/decide` with 120s (< requested 3600s)!
    const now1 = Math.floor(Date.now() / 1000);
    const exp120 = now1 + 120;
    const signed120 = owner.signRig("grant", {
      v: 1, sub: "user-lin", ws: "ws-r13", rig: rigId, station: wholeId, session: sessionKey,
      chat: req1.chat, request: req1.id, title: req1.title, by: req1.by,
      timeout: { kind: "fixed", seconds: 120 }, at: now1, exp: exp120,
    });
    const decResp = await adminCall(
      adminConn,
      "POST",
      `/rigs/requests/${req1.id}/decide`,
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ allow: true, signed: signed120, chain: owner.chain })),
    );
    assert.equal(decResp.status, 200, `member-door decide failed (must not deadlock): ${decResp.status} ${decResp.body}`);
    const decObj = JSON.parse(decResp.body);
    assert.equal(decObj.request?.status, "granted");
    assert.equal(decObj.request?.delivered, true);
    assert.equal(decObj.request?.timeout?.seconds, 120, `decided timeout must preserve owner-signed 120s: ${decResp.body}`);
    assert.equal(decObj.request?.until, exp120, `decided until must preserve confirmed 120s exp: ${decResp.body}`);

    // 3. Original session runs a 20 MiB task with `back: ["big20m.sha256", "big20m.bin"]` -> auto bring-back lands BOTH files with exact SHA-256!
    const SIZE_20M = 20 * 1024 * 1024;
    const genCmd = `python3 -c 'import hashlib; data = (b"R13-20M-BACK-TEST!!" * 1103765)[:20971520]; open("big20m.bin","wb").write(data); print(hashlib.sha256(data).hexdigest())' > big20m.sha256`;
    const prepBack = await callMcp("station_task", {
      station: "pion-rig", action: "prepare", key: "k-back20", name: "back20m",
      command: genCmd, small: true, back: ["big20m.sha256", "big20m.bin"],
    });
    assert.ok(!prepBack.isError, `station_task prepare with back failed: ${prepBack.content?.[0]?.text}`);
    const startBack = await callMcp("station_task", { station: "pion-rig", action: "start", key: "k-back20" });
    assert.ok(!startBack.isError, `station_task start with back failed: ${startBack.content?.[0]?.text}`);
    const backDir = join(sessWorkspace, "station-back", "k-back20");
    await until(async () => {
      const shaBuf = await readFile(join(backDir, "big20m.sha256"), "utf8");
      const binBuf = await readFile(join(backDir, "big20m.bin"));
      assert.equal(binBuf.length, SIZE_20M, `back big20m.bin size=${binBuf.length}`);
      assert.equal(sha256(binBuf).toString("hex"), shaBuf.trim(), "back big20m.bin SHA-256 mismatch");
    }, 25000, 250);

    // 4. Original session calls `station_use(station="pion-rig", done=true)` (NO reason!) -> releases grant on rig, next task refused!
    const relRes = await callMcp("station_use", { station: "pion-rig", done: true });
    assert.ok(!relRes.isError, `station_use done:true failed: ${relRes.content?.[0]?.text}`);
    const relObj = { released: handedBack(relRes) };
    assert.equal(relObj.released, 1, `expected 1 released grant: ${relRes.content[0].text}`);
    const afterRel = await callMcp("station_task", { station: "pion-rig", action: "prepare", key: "k-after-rel", name: "no", command: "echo NO", small: true });
    assert.equal(afterRel.isError, true, `task after station_use(done:true) must be refused: ${afterRel.content?.[0]?.text}`);

    // 5. Re-request, approve via member door, then owner revokes via REAL member door `POST /rigs/requests/:id/revoke` -> next task refused!
    const use3 = await callMcp("station_use", { station: "pion-rig", reason: "r13 revoke test", timeout: { kind: "fixed", seconds: 600 } });
    assert.ok(!use3.isError, `second station_use failed: ${use3.content?.[0]?.text}`);
    const req3 = asked(use3, wholeDir);
    assert.notEqual(req3.id, req1.id);
    const now2 = Math.floor(Date.now() / 1000);
    const signed2 = owner.signRig("grant", {
      v: 1, sub: "user-lin", ws: "ws-r13", rig: rigId, station: wholeId, session: sessionKey,
      chat: req3.chat, request: req3.id, title: req3.title, by: req3.by,
      timeout: { kind: "fixed", seconds: 600 }, at: now2, exp: now2 + 600,
    });
    const dec2 = await adminCall(
      adminConn,
      "POST",
      `/rigs/requests/${req3.id}/decide`,
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ allow: true, signed: signed2, chain: owner.chain })),
    );
    assert.equal(dec2.status, 200, `second decide failed: ${dec2.status} ${dec2.body}`);
    const signedRev = owner.signRig("revoke", { v: 1, sub: "user-lin", ws: "ws-r13", rig: rigId, request: req3.id, at: now2 });
    const revResp = await adminCall(
      adminConn,
      "POST",
      `/rigs/requests/${req3.id}/revoke`,
      { "content-type": "application/json" },
      Buffer.from(JSON.stringify({ signed: signedRev, chain: owner.chain })),
    );
    assert.equal(revResp.status, 200, `member-door revoke failed: ${revResp.status} ${revResp.body}`);
    assert.equal(JSON.parse(revResp.body).request?.status, "ended");
    const afterRev = await callMcp("station_task", { station: "pion-rig", action: "prepare", key: "k-after-rev", name: "no", command: "echo NO", small: true });
    assert.equal(afterRev.isError, true, `task after member-door revoke must be refused: ${afterRev.content?.[0]?.text}`);
  } finally {
    if (adminConn) { try { adminConn.close(0, "done"); } catch {} }
    if (wholeChild && wholeChild.exitCode === null && wholeChild.signalCode === null) { wholeChild.kill("SIGTERM"); await wholeEnded; }
    if (rigChild && rigChild.exitCode === null && rigChild.signalCode === null) { rigChild.kill("SIGTERM"); await rigEnded; }
    try { await Promise.race([memberEp.close(), delay(1000)]); } catch {}
    for (const c of wss.clients) c.terminate();
    wss.close();
    httpServer.close();
    await cleanupTestRoot(root);
  }
});

test("R14: client core cardShown+decider (as written above), GET /rigs+log+settings, whole restart revoke+done, offline rig_outbox auto-converge, and back overwrite vs explicit noreplace", async (t) => {
  assert.ok(binary, "pass compiled station-host binary path as argv[2]");
  assert.ok(meshNative, "set STILLFAIL_MESH_NATIVE to mesh.node path");
  const meshMod = require(meshNative);
  const root = await mkdtemp(join(tmpdir(), "n3-r14-"));
  t.after(() => cleanupTestRoot(root));
  const rigDir = join(root, "rig");
  const wholeDir = join(root, "whole");
  const rigId = execFileSync(binary, ["id", "--data", rigDir], { encoding: "utf8" }).trim();
  const wholeId = execFileSync(binary, ["id", "--data", wholeDir], { encoding: "utf8" }).trim();
  const rigAddr = await freeUdpAddr();
  const wholeAddr = await freeUdpAddr();

  for (const dir of [rigDir, wholeDir]) {
    await writeFile(join(dir, "BUILD"), "99");
    await mkdir(join(dir, "homes/local"), { recursive: true });
    await mkdir(join(dir, "mesh"), { recursive: true });
    await writeFile(join(dir, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: "homes/local" }] }));
  }

  const owner = makeOwner("user-lin");
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const rigSelf = { owner: "user-lin", owner_email: "lin@example.com", owner_name: "Lin", person: owner.genesis };
  const peersList = [{ id: wholeId, name: "pion-whole", ips: [wholeAddr] }];
  const rigsList = [{ id: rigId, name: "pion-rig", owner: "user-lin", owner_email: "lin@example.com", owner_name: "Lin", person: owner.genesis, ips: [rigAddr] }];
  const wholeState = { workspace: "ws-r14", workspace_name: "R14 Prod", name: "pion-whole", locked: false, peers: peersList, rigs: rigsList, relay_urls: [], relay_url: "", revocations: [], grant_keys: grantKeys, joined: [] };
  const rigState = { workspace: "ws-r14", workspace_name: "R14 Prod", name: "pion-rig", locked: false, peers: [{ id: rigId, name: "pion-rig", ips: [rigAddr] }, ...peersList], rigs: rigsList, relay_urls: [], relay_url: "", revocations: [], grant_keys: grantKeys, rig: rigSelf, joined: [] };

  const httpServer = createControlPlane();
  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (ws, req) => {
    const auth = String(req.headers.authorization || "");
    ws.send(JSON.stringify({ type: "state", ...(auth.includes(rigId) ? rigState : wholeState), workspaces: [] }));
    ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const origin = "http://127.0.0.1:" + httpServer.address().port;
  await writeFile(join(wholeDir, "mesh/cloud.json"), JSON.stringify({ origin, station: wholeId, ...wholeState }));
  await writeFile(join(rigDir, "mesh/cloud.json"), JSON.stringify({ origin, station: rigId, ...rigState }));

  const memberAddr = await freeUdpAddr();
  const memberEp = await meshMod.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: memberAddr });
  const spawnStation = (dir, addr) => spawn(binary, ["run", "--data", dir, "--app", dir], {
    env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: addr },
    stdio: ["ignore", "ignore", "inherit"],
  });

  let wholeChild = spawnStation(wholeDir, wholeAddr);
  let wholeEnded = once(wholeChild, "exit");
  let rigChild = spawnStation(rigDir, rigAddr);
  let rigEnded = once(rigChild, "exit");
  let adminConn = null;

  try {
    let wholePort = await until(async () => JSON.parse(await readFile(join(wholeDir, "run/mcp.json"), "utf8")).port);
    await until(async () => assert.equal(JSON.parse(await readFile(join(wholeDir, "run/presence.json"), "utf8")).online, true));
    await until(async () => assert.equal(JSON.parse(await readFile(join(rigDir, "run/presence.json"), "utf8")).online, true));

    const httpPost = async (path, body, token) => {
      const r = await fetch("http://127.0.0.1:" + wholePort + path, {
        method: "POST",
        signal: AbortSignal.timeout(15000),
        headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 200);
      return r.json();
    };
    await httpPost("/admin-api/sessions", { title: "R14 Session A", runtime: "claude", profile: "local" });
    await httpPost("/admin-api/sessions", { title: "R14 Session B", runtime: "claude", profile: "local" });
    const sdb = new DatabaseSync(join(wholeDir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let sessA;
    let sessB;
    try {
      const rows = sdb.prepare("SELECT key, token, workspace FROM sessions ORDER BY rowid ASC").all();
      sessA = rows[0];
      sessB = rows[1];
    } finally {
      sdb.close();
    }
    let nextMcpId = 1;
    const callMcp = async (tok, name, args) => (await httpPost("/mcp", { jsonrpc: "2.0", method: "tools/call", id: nextMcpId++, params: { name, arguments: args } }, tok)).result;

    const jwt = signMemberJwt("ws-r14", memberEp.id(), "owner");
    const connectAdmin = async () => {
      const o = await openAdminConn(memberEp, wholeId, wholeAddr, jwt);
      assert.equal(o.helloReply.ok, true);
      return o.conn;
    };
    adminConn = await connectAdmin();

    // ── 1. The client core's cardShown + decider (projected above) + GET /rigs + decide + GET /rigs/:id/log ──
    const useA = await callMcp(sessA.token, "station_use", { station: "pion-rig", reason: "r14 core-ts card", timeout: { kind: "fixed", seconds: 600 } });
    assert.ok(!useA.isError, useA.content?.[0]?.text);
    const reqA = asked(useA, wholeDir);

    // Read real card from SQLite `entries` and project it as the client core's `cardShown` & `decider` do (above)!
    const cdb = new DatabaseSync(join(wholeDir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let rawCard;
    try {
      const row = cdb.prepare("SELECT card FROM entries WHERE card LIKE ?1").get(`%${reqA.id}%`);
      assert.ok(row, "approval card missing in entries");
      rawCard = JSON.parse(row.card);
    } finally {
      cdb.close();
    }
    const shown = cardShown(rawCard);
    assert.equal(shown.type, "options", `cardShown type mismatch: ${JSON.stringify(shown)}`);
    assert.equal(shown.options?.length, 2, `cardShown options missing: ${JSON.stringify(shown)}`);
    assert.equal(decider(rawCard, { email: "starter@example.com" }), "lin@example.com", "decider must point to rig owner");
    assert.equal(shown.rigAsk?.request, reqA.id);
    assert.equal(shown.rigAsk?.name, "pion-rig");
    assert.equal(shown.rigAsk?.session, sessA.key);
    assert.equal(shown.rigAsk?.chat, reqA.chat);

    // `GET /rigs` returns full client/core-ts shape (`known: typeof open === "boolean"`, `reached: true`, `requests.length >= 1`)!
    const rigsBefore = await adminCall(adminConn, "GET", "/rigs");
    assert.equal(rigsBefore.status, 200);
    const rigRow = JSON.parse(rigsBefore.body).rigs.find((r) => r.id === rigId);
    assert.ok(rigRow, `GET /rigs missing pion-rig: ${rigsBefore.body}`);
    assert.equal(rigRow.reached, true, `rig must be reached: ${JSON.stringify(rigRow)}`);
    assert.equal(typeof rigRow.open, "boolean", `rig.open must be boolean for Rigs.value known:true: ${JSON.stringify(rigRow)}`);
    assert.equal(rigRow.open, false);
    const shortCodeOf = (id) => {
      const h = sha256(Buffer.from(`stillfail-lock-code/1\0${id}`, "utf8"));
      const alpha = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
      let out = "";
      for (let i = 0; i < 6; i++) {
        if (i === 3) out += "-";
        out += alpha[h[i] % 32];
      }
      return out;
    };
    assert.equal(shortCodeOf("0".repeat(64)), "3EL-E55");
    assert.equal(rigRow.code, shortCodeOf(rigId), `GET /rigs code must match client/core-ts shortCode(rigId): ${JSON.stringify(rigRow)}`);
    assert.ok(Array.isArray(rigRow.requests) && rigRow.requests.some((q) => q.id === reqA.id), `pending request missing in GET /rigs: ${JSON.stringify(rigRow)}`);

    // Sign grant directly from `shown.rigAsk` fields and approve via member door!
    const now1 = Math.floor(Date.now() / 1000);
    const grantA = owner.signRig("grant", {
      v: 1, sub: "user-lin", ws: "ws-r14", rig: shown.rigAsk.rig, station: wholeId, session: shown.rigAsk.session,
      chat: shown.rigAsk.chat, request: shown.rigAsk.request, title: shown.rigAsk.title, by: shown.rigAsk.by,
      timeout: { kind: "fixed", seconds: 600 }, at: now1, exp: now1 + 600,
    });
    const decA = await adminCall(adminConn, "POST", `/rigs/requests/${reqA.id}/decide`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ allow: true, signed: grantA, chain: owner.chain })));
    assert.equal(decA.status, 200, decA.body);

    // Verify card outcome updated; its agent told as a station notice (rigs/requests.ts `#settle`: hub.notify), never an
    // entry or a delivery of its chat (host_devices rig_notice_test.pion holds the notice itself).
    const ndb = new DatabaseSync(join(wholeDir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const c2 = ndb.prepare("SELECT card FROM entries WHERE card LIKE ?1").get(`%${reqA.id}%`);
      const shown2 = cardShown(JSON.parse(c2.card));
      assert.equal(shown2.rigAsk?.status, "granted", `card outcome not updated: ${JSON.stringify(shown2)}`);
      const notice = ndb.prepare("SELECT thread, n, text FROM entries WHERE author_kind = 'station' AND text LIKE ?1").get(`%${reqA.id}%`);
      assert.equal(notice, undefined, `the agent's notice kept in its chat: ${JSON.stringify(notice)}`);
    } finally {
      ndb.close();
    }

    // ── 4. `back` overwrites pre-existing 14-byte `out.bin` with 20 MiB + explicit `station_file` refuses overwrite ──
    const SIZE_20M = 20 * 1024 * 1024;
    const backDir = join(sessA.workspace, "station-back", "k-r14-back");
    await mkdir(backDir, { recursive: true });
    await writeFile(join(backDir, "out.bin"), "old-build-v1!\n");
    assert.equal((await readFile(join(backDir, "out.bin"))).length, 14);
    const genCmd = `python3 -c 'import hashlib; data = (b"R14-OVERWRITE-20M!!" * 1103765)[:20971520]; open("out.bin","wb").write(data); print(hashlib.sha256(data).hexdigest())' > out.sha256`;
    const pBack = await callMcp(sessA.token, "station_task", { station: "pion-rig", action: "prepare", key: "k-r14-back", name: "back20m", command: genCmd, small: true, back: ["out.sha256", "out.bin"] });
    assert.ok(!pBack.isError, pBack.content?.[0]?.text);
    const sBack = await callMcp(sessA.token, "station_task", { station: "pion-rig", action: "start", key: "k-r14-back" });
    assert.ok(!sBack.isError, sBack.content?.[0]?.text);
    await until(async () => {
      const sha = (await readFile(join(backDir, "out.sha256"), "utf8")).trim();
      const bin = await readFile(join(backDir, "out.bin"));
      assert.equal(bin.length, SIZE_20M);
      assert.equal(sha256(bin).toString("hex"), sha);
    }, 25000, 250);

    // Explicit `station_file(direction="download")` onto existing file MUST fail without overwriting!
    await writeFile(join(sessA.workspace, "existing.bin"), "keep-me-intact");
    const dlExisting = await callMcp(sessA.token, "station_file", { station: "pion-rig", key: "k-r14-back", direction: "download", path: "out.sha256", local: "existing.bin" });
    assert.equal(dlExisting.isError, true, `explicit download onto existing file must fail: ${dlExisting.content?.[0]?.text}`);
    assert.equal(await readFile(join(sessA.workspace, "existing.bin"), "utf8"), "keep-me-intact");

    // `GET /rigs/:id/log` returns command history with `stationName`!
    const logResp = await adminCall(adminConn, "GET", `/rigs/${rigId}/log?limit=10`);
    assert.equal(logResp.status, 200, logResp.body);
    const logObj = JSON.parse(logResp.body);
    assert.ok(Array.isArray(logObj.commands) && logObj.commands.length >= 1, `GET /rigs/:id/log empty: ${logResp.body}`);
    assert.equal(logObj.commands[0].stationName, "pion-whole");

    // ── 2. Whole clean restart -> revoke session A & `station_use(done:true)` session B ──
    const useB = await callMcp(sessB.token, "station_use", { station: "pion-rig", reason: "r14 restart done", timeout: { kind: "fixed", seconds: 600 } });
    assert.ok(!useB.isError, useB.content?.[0]?.text);
    const reqB = asked(useB, wholeDir);
    const grantB = owner.signRig("grant", {
      v: 1, sub: "user-lin", ws: "ws-r14", rig: rigId, station: wholeId, session: sessB.key,
      chat: reqB.chat, request: reqB.id, title: reqB.title, by: reqB.by,
      timeout: { kind: "fixed", seconds: 600 }, at: now1, exp: now1 + 600,
    });
    const decB = await adminCall(adminConn, "POST", `/rigs/requests/${reqB.id}/decide`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ allow: true, signed: grantB, chain: owner.chain })));
    assert.equal(decB.status, 200, decB.body);

    // Cleanly restart whole (rig keeps running!)
    adminConn.close(0, "restart");
    adminConn = null;
    wholeChild.kill("SIGTERM");
    await wholeEnded;
    await rm(join(wholeDir, "run/mcp.json"), { force: true });
    wholeChild = spawnStation(wholeDir, wholeAddr);
    wholeEnded = once(wholeChild, "exit");
    wholePort = await until(async () => JSON.parse(await readFile(join(wholeDir, "run/mcp.json"), "utf8")).port);
    await until(async () => assert.equal(JSON.parse(await readFile(join(wholeDir, "run/presence.json"), "utf8")).online, true));
    adminConn = await connectAdmin();

    // After whole restart: revoke session A via member door -> 200 & task refused!
    const revA = owner.signRig("revoke", { v: 1, sub: "user-lin", ws: "ws-r14", rig: rigId, request: reqA.id, at: Math.floor(Date.now() / 1000) });
    const revAResp = await adminCall(adminConn, "POST", `/rigs/requests/${reqA.id}/revoke`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ signed: revA, chain: owner.chain })));
    assert.equal(revAResp.status, 200, `post-restart revoke A failed: ${revAResp.status} ${revAResp.body}`);
    const afterRevA = await callMcp(sessA.token, "station_task", { station: "pion-rig", action: "prepare", key: "k-deny-a", name: "no", command: "echo NO", small: true });
    assert.equal(afterRevA.isError, true, "session A must be refused after post-restart revoke");

    // After whole restart: session B calls `station_use(done:true)` -> released >= 1 & task refused!
    const relB = await callMcp(sessB.token, "station_use", { station: "pion-rig", done: true });
    assert.ok(!relB.isError, relB.content?.[0]?.text);
    assert.ok(handedBack(relB) >= 1, `expected released>=1 after restart: ${relB.content[0].text}`);
    const afterRelB = await callMcp(sessB.token, "station_task", { station: "pion-rig", action: "prepare", key: "k-deny-b", name: "no", command: "echo NO", small: true });
    assert.equal(afterRelB.isError, true, "session B must be refused after post-restart done:true");

    // ── 3. Offline rig revoke -> `rig_outbox` -> Rig reconnects & auto-converges! ──
    const useOff = await callMcp(sessA.token, "station_use", { station: "pion-rig", reason: "r14 offline revoke", timeout: { kind: "fixed", seconds: 600 } });
    assert.ok(!useOff.isError, useOff.content?.[0]?.text);
    const reqOff = asked(useOff, wholeDir);
    const now3 = Math.floor(Date.now() / 1000);
    const grantOff = owner.signRig("grant", {
      v: 1, sub: "user-lin", ws: "ws-r14", rig: rigId, station: wholeId, session: sessA.key,
      chat: reqOff.chat, request: reqOff.id, title: reqOff.title, by: reqOff.by,
      timeout: { kind: "fixed", seconds: 600 }, at: now3, exp: now3 + 600,
    });
    const decOff = await adminCall(adminConn, "POST", `/rigs/requests/${reqOff.id}/decide`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ allow: true, signed: grantOff, chain: owner.chain })));
    assert.equal(decOff.status, 200, decOff.body);

    // Stop rig, then revoke via member door while rig is offline -> 200 + queued in `rig_outbox`!
    rigChild.kill("SIGTERM");
    await rigEnded;
    const revOff = owner.signRig("revoke", { v: 1, sub: "user-lin", ws: "ws-r14", rig: rigId, request: reqOff.id, at: now3 + 1 });
    const revOffResp = await adminCall(adminConn, "POST", `/rigs/requests/${reqOff.id}/revoke`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ signed: revOff, chain: owner.chain })));
    assert.equal(revOffResp.status, 200, `offline revoke must return 200: ${revOffResp.status} ${revOffResp.body}`);
    const odb1 = new DatabaseSync(join(wholeDir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const cnt = odb1.prepare("SELECT COUNT(*) AS c FROM rig_outbox WHERE ws = 'ws-r14' AND rig = ?1").get(rigId).c;
      assert.ok(cnt >= 1, `expected queued rig_outbox row while rig offline, got ${cnt}`);
    } finally {
      odb1.close();
    }

    // Restart rig on same data dir -> sends `rig.hello` -> whole flushes `rig_outbox` automatically!
    await rm(join(rigDir, "run/presence.json"), { force: true });
    rigChild = spawnStation(rigDir, rigAddr);
    rigEnded = once(rigChild, "exit");
    await until(async () => assert.equal(JSON.parse(await readFile(join(rigDir, "run/presence.json"), "utf8")).online, true));
    await until(async () => {
      const odb2 = new DatabaseSync(join(wholeDir, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try {
        const cnt = odb2.prepare("SELECT COUNT(*) AS c FROM rig_outbox WHERE ws = 'ws-r14' AND rig = ?1").get(rigId).c;
        assert.equal(cnt, 0, `rig_outbox not flushed yet: ${cnt}`);
      } finally {
        odb2.close();
      }
    }, 15000, 200);
    const afterOffRev = await callMcp(sessA.token, "station_task", { station: "pion-rig", action: "prepare", key: "k-deny-off", name: "no", command: "echo NO", small: true });
    assert.equal(afterOffRev.isError, true, `task after offline-revoke auto-converge must be refused: ${afterOffRev.content?.[0]?.text}`);

    // ── 1b. Member door `POST /rigs/:id/settings` (`open: true`) returns 200 `{ delivered: true }` and updates `GET /rigs` ──
    const setOpen = owner.signRig("settings", { v: 1, sub: "user-lin", ws: "ws-r14", rig: rigId, open: true, seq: 1, at: Math.floor(Date.now() / 1000) });
    const setResp = await adminCall(adminConn, "POST", `/rigs/${rigId}/settings`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ signed: setOpen, chain: owner.chain })));
    assert.equal(setResp.status, 200, `POST /rigs/:id/settings failed: ${setResp.status} ${setResp.body}`);
    assert.equal(JSON.parse(setResp.body).delivered, true);
    const rigsAfterSet = await adminCall(adminConn, "GET", "/rigs");
    const rigAfterRow = JSON.parse(rigsAfterSet.body).rigs.find((r) => r.id === rigId);
    assert.equal(rigAfterRow?.open, true, `GET /rigs must reflect open:true after settings: ${rigsAfterSet.body}`);
  } finally {
    if (adminConn) { try { adminConn.close(0, "done"); } catch {} }
    if (wholeChild && wholeChild.exitCode === null && wholeChild.signalCode === null) { wholeChild.kill("SIGTERM"); await wholeEnded; }
    if (rigChild && rigChild.exitCode === null && rigChild.signalCode === null) { rigChild.kill("SIGTERM"); await rigEnded; }
    try { await Promise.race([memberEp.close(), delay(1000)]); } catch {}
    for (const c of wss.clients) c.terminate();
    wss.close();
    httpServer.close();
    await cleanupTestRoot(root);
  }
});

test("R15: security-mode member-door POST /rigs/:id/add vouch + rigsWaiting 422 + rig-side grant expiry reconciliation on station_use", async (t) => {
  assert.ok(binary, "pass compiled station-host binary path as argv[2]");
  assert.ok(meshNative, "set STILLFAIL_MESH_NATIVE to mesh.node path");
  const meshMod = require(meshNative);
  const root = await mkdtemp(join(tmpdir(), "n3-r15-"));
  t.after(() => cleanupTestRoot(root));
  const rigDir = join(root, "rig");
  const wholeDir = join(root, "whole");
  const rigId = execFileSync(binary, ["id", "--data", rigDir], { encoding: "utf8" }).trim();
  const wholeId = execFileSync(binary, ["id", "--data", wholeDir], { encoding: "utf8" }).trim();
  const rigAddr = await freeUdpAddr();
  const wholeAddr = await freeUdpAddr();

  for (const dir of [rigDir, wholeDir]) {
    await writeFile(join(dir, "BUILD"), "99");
    await mkdir(join(dir, "homes/local"), { recursive: true });
    await mkdir(join(dir, "mesh"), { recursive: true });
    await writeFile(join(dir, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: "homes/local" }] }));
  }

  const memberAddr = await freeUdpAddr();
  const memberEp = await meshMod.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: memberAddr });
  const owner = makeOwner("user-lin");
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const nowS = Math.floor(Date.now() / 1000);
  // Build a real locked workspace lock genesis entry with `cloud_keys: grantKeys`, `memberEp.id()` as an admitted app device, and `wholeId` as an admitted station!
  const wsLockGenesis = {
    v: 1,
    ws: "ws-r15",
    seq: 0,
    prev: null,
    at: nowS - 300,
    kind: "genesis",
    body: {
      owner: "user-lin",
      rp_id: "still.fail",
      origins: ["https://still.fail"],
      cloud_keys: grantKeys,
      members: [{ sub: "user-lin", email: "lin@example.com", role: "owner" }],
      devices: [{ id: memberEp.id(), sub: "user-lin", kind: "app", own: true, label: "LinApp", sign_key: owner.keyId }],
      stations: [{ key: wholeId, name: "pion-whole" }],
    },
  };
  const { hash: h0, entry: e0 } = owner.signLockEntry(wsLockGenesis);
  const wsLockDoc = { entries: [e0] };
  for (const dir of [wholeDir, rigDir]) {
    await writeFile(join(dir, "mesh/lock.json"), JSON.stringify(wsLockDoc));
  }

  const rigSelf = { owner: "user-lin", owner_email: "lin@example.com", owner_name: "Lin", person: owner.genesis };
  const peersList = [{ id: wholeId, name: "pion-whole", ips: [wholeAddr] }];
  const rigsList = [{ id: rigId, name: "fresh-rig", owner: "user-lin", owner_email: "lin@example.com", owner_name: "Lin", person: owner.genesis, ips: [rigAddr] }];
  const wholeState = { workspace: "ws-r15", workspace_name: "R15 Locked", name: "pion-whole", locked: true, peers: peersList, rigs: rigsList, relay_urls: [], relay_url: "", revocations: [], grant_keys: grantKeys, joined: [] };
  const rigState = { workspace: "ws-r15", workspace_name: "R15 Locked", name: "fresh-rig", locked: true, peers: [{ id: rigId, name: "fresh-rig", ips: [rigAddr] }, ...peersList], rigs: rigsList, relay_urls: [], relay_url: "", revocations: [], grant_keys: grantKeys, rig: rigSelf, joined: [] };

  const httpServer = createControlPlane();
  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (ws, req) => {
    const auth = String(req.headers.authorization || "");
    ws.send(JSON.stringify({ type: "state", ...(auth.includes(rigId) ? rigState : wholeState), workspaces: [] }));
    ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const origin = "http://127.0.0.1:" + httpServer.address().port;
  await writeFile(join(wholeDir, "mesh/cloud.json"), JSON.stringify({ origin, station: wholeId, ...wholeState }));
  await writeFile(join(rigDir, "mesh/cloud.json"), JSON.stringify({ origin, station: rigId, ...rigState }));

  const spawnStation = (dir, addr) => spawn(binary, ["run", "--data", dir, "--app", dir], {
    env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: addr },
    stdio: ["ignore", "ignore", "inherit"],
  });

  let wholeChild = spawnStation(wholeDir, wholeAddr);
  let wholeEnded = once(wholeChild, "exit");
  let rigChild = spawnStation(rigDir, rigAddr);
  let rigEnded = once(rigChild, "exit");
  let adminConn = null;

  try {
    const wholePort = await until(async () => JSON.parse(await readFile(join(wholeDir, "run/mcp.json"), "utf8")).port);
    await until(async () => assert.equal(JSON.parse(await readFile(join(wholeDir, "run/presence.json"), "utf8")).online, true));
    await until(async () => assert.equal(JSON.parse(await readFile(join(rigDir, "run/presence.json"), "utf8")).online, true));

    const httpPost = async (path, body, token) => {
      const r = await fetch("http://127.0.0.1:" + wholePort + path, {
        method: "POST", signal: AbortSignal.timeout(15000),
        headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 200);
      return r.json();
    };
    await httpPost("/admin-api/sessions", { title: "R15 Session", runtime: "claude", profile: "local" });
    const sdb = new DatabaseSync(join(wholeDir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let sess;
    try { sess = sdb.prepare("SELECT key, token FROM sessions LIMIT 1").get(); } finally { sdb.close(); }
    let nextMcpId = 1;
    const callMcp = async (name, args) => (await httpPost("/mcp", { jsonrpc: "2.0", method: "tools/call", id: nextMcpId++, params: { name, arguments: args } }, sess.token)).result;

    const jwt = signMemberJwt("ws-r15", memberEp.id(), "owner");
    const o = await openAdminConn(memberEp, wholeId, wholeAddr, jwt);
    assert.equal(o.helloReply.ok, true, `member door hello failed: ${JSON.stringify(o.helloReply)}`);
    adminConn = o.conn;

    // 1. Fresh rig in locked workspace starts unvouched (`vouched: false`); settings on waiting rig returns 422!
    const rigs1 = JSON.parse((await adminCall(adminConn, "GET", "/rigs")).body).rigs;
    const r1 = rigs1.find((x) => x.id === rigId);
    assert.ok(r1 && r1.vouched === false, `fresh rig must be vouched:false: ${JSON.stringify(r1)}`);
    const setBlocked = owner.signRig("settings", { v: 1, sub: "user-lin", ws: "ws-r15", rig: rigId, open: true, seq: 1, at: nowS });
    const set422 = await adminCall(adminConn, "POST", `/rigs/${rigId}/settings`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ signed: setBlocked, chain: owner.chain })));
    assert.equal(set422.status, 422, `settings on unvouched rig must fail-closed 422: ${set422.status} ${set422.body}`);

    // 2. Owner vouches fresh rig via member-door `POST /rigs/:id/add` -> 200 `{ vouched: true }` -> `GET /rigs` flips to `vouched: true`!
    const signedAdd = owner.signRig("add", { v: 1, sub: "user-lin", ws: "ws-r15", rig: rigId, lock: h0, at: nowS });
    const addResp = await adminCall(adminConn, "POST", `/rigs/${rigId}/add`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ signed: signedAdd, chain: owner.chain })));
    assert.equal(addResp.status, 200, `POST /rigs/:id/add failed: ${addResp.status} ${addResp.body}`);
    assert.equal(JSON.parse(addResp.body).vouched, true);

    await until(async () => {
      const rigs2 = JSON.parse((await adminCall(adminConn, "GET", "/rigs")).body).rigs;
      const r2 = rigs2.find((x) => x.id === rigId);
      assert.equal(r2?.vouched, true, `rig must flip to vouched:true after POST /rigs/:id/add: ${JSON.stringify(r2)}`);
    }, 10000, 150);

    // 3. `station_use` is now allowed -> approve -> simulate rig-side grant expiry (wipe grants.json & restart rig) ->
    //    `station_use` reconciles and opens a BRAND-NEW pending request ID instead of returning the dead old grant!
    const use1 = await callMcp("station_use", { station: "fresh-rig", reason: "r15 first grant", timeout: { kind: "idle", seconds: 60 } });
    assert.ok(!use1.isError, `station_use after vouch failed: ${use1.content?.[0]?.text}`);
    const req1 = asked(use1, wholeDir);
    const grant1 = owner.signRig("grant", {
      v: 1, sub: "user-lin", ws: "ws-r15", rig: rigId, station: wholeId, session: sess.key,
      chat: req1.chat, request: req1.id, title: req1.title, by: req1.by,
      timeout: { kind: "idle", seconds: 60 }, at: nowS, exp: nowS + 86400,
    });
    const dec1 = await adminCall(adminConn, "POST", `/rigs/requests/${req1.id}/decide`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ allow: true, signed: grant1, chain: owner.chain })));
    assert.equal(dec1.status, 200, dec1.body);

    // Simulate rig-side expiry (drop grants on rig & restart rig so rig has empty grants and announces `rig.hello`)
    rigChild.kill("SIGTERM");
    await rigEnded;
    await rm(join(rigDir, "rig/grants.json"), { force: true });
    await rm(join(rigDir, "run/presence.json"), { force: true });
    rigChild = spawnStation(rigDir, rigAddr);
    rigEnded = once(rigChild, "exit");
    await until(async () => assert.equal(JSON.parse(await readFile(join(rigDir, "run/presence.json"), "utf8")).online, true));

    // Calling `station_use` again MUST reconcile against rig's empty grants and create a fresh pending request ID!
    const use2 = await callMcp("station_use", { station: "fresh-rig", reason: "r15 fresh after expiry", timeout: { kind: "idle", seconds: 60 } });
    assert.ok(!use2.isError, use2.content?.[0]?.text);
    const req2 = asked(use2, wholeDir);
    assert.notEqual(req2.id, req1.id, `station_use must create a brand-new request after rig-side grant ended, not return dead ${req1.id}`);
    assert.equal(req2.status, "pending", `fresh request must be pending: ${JSON.stringify(req2)}`);
  } finally {
    if (adminConn) { try { adminConn.close(0, "done"); } catch {} }
    if (wholeChild && wholeChild.exitCode === null && wholeChild.signalCode === null) { wholeChild.kill("SIGTERM"); await wholeEnded; }
    if (rigChild && rigChild.exitCode === null && rigChild.signalCode === null) { rigChild.kill("SIGTERM"); await rigEnded; }
    try { await Promise.race([memberEp.close(), delay(1000)]); } catch {}
    for (const c of wss.clients) c.terminate();
    wss.close();
    httpServer.close();
    await cleanupTestRoot(root);
  }
});

test("R16: dual-whole rig.proof auto-vouch, dual-sig rig_adds pin preservation, and admitted rig.hello/rig.changed with (boot,rev) ordering", async (t) => {
  assert.ok(binary, "pass compiled station-host binary path as argv[2]");
  assert.ok(meshNative, "set STILLFAIL_MESH_NATIVE to mesh.node path");
  const meshMod = require(meshNative);
  const root = await mkdtemp(join(tmpdir(), "n3-r16-"));
  t.after(() => cleanupTestRoot(root));
  const rigDir = join(root, "rig");
  const whole1Dir = join(root, "whole1");
  const whole2Dir = join(root, "whole2");
  const rigId = execFileSync(binary, ["id", "--data", rigDir], { encoding: "utf8" }).trim();
  const unvouchedId = "e".repeat(64);
  const whole1Id = execFileSync(binary, ["id", "--data", whole1Dir], { encoding: "utf8" }).trim();
  const whole2Id = execFileSync(binary, ["id", "--data", whole2Dir], { encoding: "utf8" }).trim();
  const rigAddr = await freeUdpAddr();
  const whole1Addr = await freeUdpAddr();
  const whole2Addr = await freeUdpAddr();

  for (const dir of [rigDir, whole1Dir, whole2Dir]) {
    await writeFile(join(dir, "BUILD"), "99");
    await mkdir(join(dir, "homes/local"), { recursive: true });
    await mkdir(join(dir, "mesh"), { recursive: true });
    await writeFile(join(dir, "config.json"), JSON.stringify({ profiles: [{ id: "local", runtime: "claude", home: "homes/local" }] }));
  }

  const memberAddr = await freeUdpAddr();
  const memberEp = await meshMod.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: memberAddr });
  const owner = makeOwner("user-lin");
  const wsSigner = makeOwner("user-lin");
  assert.notEqual(wsSigner.keyId, owner.keyId, "workspace lock key and personal lock key must be distinct");
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const nowS = Math.floor(Date.now() / 1000);
  const wsLockGenesis = {
    v: 1, ws: "ws-r16", seq: 0, prev: null, at: nowS - 300, kind: "genesis",
    body: {
      owner: "user-lin", rp_id: "still.fail", origins: ["https://still.fail"],
      cloud_keys: grantKeys,
      members: [{ sub: "user-lin", email: "lin@example.com", role: "owner" }],
      devices: [{ id: memberEp.id(), sub: "user-lin", kind: "app", own: true, label: "LinApp", sign_key: wsSigner.keyId }],
      stations: [{ key: whole1Id, name: "whole-1" }, { key: whole2Id, name: "whole-2" }],
    },
  };
  const { hash: h0, entry: e0 } = wsSigner.signLockEntry(wsLockGenesis);
  const wsLockDoc = { entries: [e0] };
  for (const dir of [whole1Dir, whole2Dir, rigDir]) {
    await writeFile(join(dir, "mesh/lock.json"), JSON.stringify(wsLockDoc));
  }

  const rigSelf = { owner: "user-lin", owner_email: "lin@example.com", owner_name: "Lin", person: owner.genesis };
  const peersList = [
    { id: whole1Id, name: "whole-1", ips: [whole1Addr] },
    { id: whole2Id, name: "whole-2", ips: [whole2Addr] },
  ];
  const rigsList = [
    { id: rigId, name: "rig-1", owner: "user-lin", owner_email: "lin@example.com", owner_name: "Lin", person: owner.genesis, ips: [rigAddr] },
    { id: unvouchedId, name: "rig-unvouched", owner: "user-lin", owner_email: "lin@example.com", owner_name: "Lin", person: owner.genesis, ips: [] },
  ];
  const baseWs = { workspace: "ws-r16", workspace_name: "R16 Locked", locked: true, peers: peersList, rigs: rigsList, relay_urls: [], relay_url: "", revocations: [], grant_keys: grantKeys, joined: [] };
  const whole1State = { ...baseWs, name: "whole-1" };
  const whole2State = { ...baseWs, name: "whole-2" };
  const rigState = { ...baseWs, name: "rig-1", peers: [{ id: rigId, name: "rig-1", ips: [rigAddr] }, ...peersList], rig: rigSelf };

  const httpServer = createControlPlane();
  const wss = new WebSocketServer({ server: httpServer });
  wss.on("connection", (ws, req) => {
    const auth = String(req.headers.authorization || "");
    const st = auth.includes(rigId) ? rigState : whole1State;
    ws.send(JSON.stringify({ type: "state", ...st, workspaces: [] }));
    ws.on("message", (m) => { if (String(m) === "ping") ws.send("pong"); });
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  const origin = "http://127.0.0.1:" + httpServer.address().port;
  await writeFile(join(whole1Dir, "mesh/cloud.json"), JSON.stringify({ origin, station: whole1Id, ...whole1State }));
  await writeFile(join(whole2Dir, "mesh/cloud.json"), JSON.stringify({ origin, station: whole2Id, ...whole2State }));
  await writeFile(join(rigDir, "mesh/cloud.json"), JSON.stringify({ origin, station: rigId, ...rigState }));

  const spawnStation = (dir, addr) => spawn(binary, ["run", "--data", dir, "--app", dir], {
    env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: addr },
    stdio: ["ignore", "ignore", "inherit"],
  });

  let whole1 = spawnStation(whole1Dir, whole1Addr);
  let whole1Ended = once(whole1, "exit");
  let rigChild = spawnStation(rigDir, rigAddr);
  let rigEnded = once(rigChild, "exit");
  let whole2 = null;
  let whole2Ended = null;
  let admin1 = null;
  let admin2 = null;

  try {
    await until(async () => assert.equal(JSON.parse(await readFile(join(whole1Dir, "run/presence.json"), "utf8")).online, true));
    await until(async () => assert.equal(JSON.parse(await readFile(join(rigDir, "run/presence.json"), "utf8")).online, true));

    const jwt = signMemberJwt("ws-r16", memberEp.id(), "owner");
    const o1 = await openAdminConn(memberEp, whole1Id, whole1Addr, jwt);
    assert.equal(o1.helloReply.ok, true);
    admin1 = o1.conn;

    // 1. P1 #2 + R17 P1 #1: Dual-key dual-signed `POST /rigs/:id/add` (`signed` by workspace-lock key `wsSigner`
    //    != personal-lock key `owner`, `pin` by `owner`) -> both persisted in `rig_adds`, subsequent body-only
    //    `POST /rigs/:id/add` preserves existing `pin`, AND first `grant()` on `rig-1` does NOT purge outer `add`!
    const addBody1 = wsSigner.signRig("add", { v: 1, sub: "user-lin", ws: "ws-r16", rig: rigId, lock: h0, at: nowS - 2 });
    const addPin = owner.signRig("add", { v: 1, sub: "user-lin", ws: "ws-r16", rig: rigId, lock: h0, at: nowS - 1 });
    const addResp1 = await adminCall(admin1, "POST", `/rigs/${rigId}/add`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ signed: addBody1, pin: addPin, chain: owner.chain })));
    assert.equal(addResp1.status, 200, addResp1.body);
    assert.equal(JSON.parse(addResp1.body).vouched, true);

    const db1 = new DatabaseSync(join(whole1Dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const row1 = db1.prepare("SELECT body, pin FROM rig_adds WHERE ws = 'ws-r16' AND rig = ?1").get(rigId);
      assert.ok(row1 && row1.body && row1.pin, `both body and pin must be persisted in rig_adds: ${JSON.stringify(row1)}`);
      assert.equal(JSON.parse(row1.pin).body.at, nowS - 1);
    } finally {
      db1.close();
    }

    // Re-vouch with updated `body` (still signed by `wsSigner`) and NO `pin`: `body` updates while existing `pin` is preserved!
    const addBody2 = wsSigner.signRig("add", { v: 1, sub: "user-lin", ws: "ws-r16", rig: rigId, lock: h0, at: nowS });
    const addResp2 = await adminCall(admin1, "POST", `/rigs/${rigId}/add`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ signed: addBody2, chain: owner.chain })));
    assert.equal(addResp2.status, 200, addResp2.body);
    const db1b = new DatabaseSync(join(whole1Dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const row2 = db1b.prepare("SELECT body, pin FROM rig_adds WHERE ws = 'ws-r16' AND rig = ?1").get(rigId);
      assert.equal(JSON.parse(row2.body).body.at, nowS, "body must be updated");
      assert.ok(row2.pin && JSON.parse(row2.pin).body.at === nowS - 1, `existing pin must be preserved: ${JSON.stringify(row2)}`);
    } finally {
      db1b.close();
    }

    // Complete first grant on `whole-1` (triggers rig-side `grant()` -> `purge_stale_person_state`), then shut down `whole-1`
    // so `whole-2` MUST recover `vouched: true` solely from `rig-1`'s `rig.proof`!
    const whole1Port = await until(async () => JSON.parse(await readFile(join(whole1Dir, "run/mcp.json"), "utf8")).port);
    const httpPost1 = async (path, body, token) => {
      const r = await fetch("http://127.0.0.1:" + whole1Port + path, {
        method: "POST", signal: AbortSignal.timeout(15000),
        headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 200);
      return r.json();
    };
    await httpPost1("/admin-api/sessions", { title: "R16 Whole1", runtime: "claude", profile: "local" });
    const sdb1 = new DatabaseSync(join(whole1Dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let sess1;
    try { sess1 = sdb1.prepare("SELECT key, token FROM sessions LIMIT 1").get(); } finally { sdb1.close(); }
    const use1 = (await httpPost1("/mcp", { jsonrpc: "2.0", method: "tools/call", id: 1, params: { name: "station_use", arguments: { station: "rig-1", reason: "r17 first grant", timeout: { kind: "fixed", seconds: 600 } } } }, sess1.token)).result;
    assert.ok(!use1.isError, `station_use on whole-1 failed: ${use1.content?.[0]?.text}`);
    const req1 = asked(use1, whole1Dir);
    const grant1 = owner.signRig("grant", {
      v: 1, sub: "user-lin", ws: "ws-r16", rig: rigId, station: whole1Id, session: sess1.key,
      chat: req1.chat, request: req1.id, title: req1.title, by: req1.by,
      timeout: { kind: "fixed", seconds: 600 }, at: nowS, exp: nowS + 600,
    });
    const dec1 = await adminCall(admin1, "POST", `/rigs/requests/${req1.id}/decide`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ allow: true, signed: grant1, chain: owner.chain })));
    assert.equal(dec1.status, 200, dec1.body);
    try { admin1.close(0, "done"); } catch {}
    admin1 = null;
    whole1.kill("SIGTERM");
    await whole1Ended;
    whole1 = null;

    // 2. P1 #1: Start late-joining `whole-2` (fresh DB, zero `rig_adds`, `whole-1` offline) -> automatically pulls `rig.proof` from `rig-1`,
    //    verifies against pinned workspace lock -> `vouched: true` (while `rig-unvouched` stays `vouched: false`) & `station_use` allowed!
    whole2 = spawnStation(whole2Dir, whole2Addr);
    whole2Ended = once(whole2, "exit");
    const whole2Port = await until(async () => JSON.parse(await readFile(join(whole2Dir, "run/mcp.json"), "utf8")).port);
    await until(async () => assert.equal(JSON.parse(await readFile(join(whole2Dir, "run/presence.json"), "utf8")).online, true));

    const o2 = await openAdminConn(memberEp, whole2Id, whole2Addr, jwt);
    assert.equal(o2.helloReply.ok, true);
    admin2 = o2.conn;

    await until(async () => {
      const list = JSON.parse((await adminCall(admin2, "GET", "/rigs")).body).rigs;
      const rV = list.find((x) => x.id === rigId);
      const rU = list.find((x) => x.id === unvouchedId);
      assert.equal(rV?.vouched, true, `whole-2 must auto-vouch rig-1 via rig.proof: ${JSON.stringify(rV)}`);
      assert.equal(rU?.vouched, false, `unvouched rig must stay vouched:false: ${JSON.stringify(rU)}`);
    }, 15000, 200);

    const httpPost2 = async (path, body, token) => {
      const r = await fetch("http://127.0.0.1:" + whole2Port + path, {
        method: "POST", signal: AbortSignal.timeout(15000),
        headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 200);
      return r.json();
    };
    await httpPost2("/admin-api/sessions", { title: "R16 Whole2", runtime: "claude", profile: "local" });
    const sdb2 = new DatabaseSync(join(whole2Dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let sess2;
    try { sess2 = sdb2.prepare("SELECT key, token FROM sessions LIMIT 1").get(); } finally { sdb2.close(); }
    let mcpId = 1;
    const callMcp2 = async (name, args) => (await httpPost2("/mcp", { jsonrpc: "2.0", method: "tools/call", id: mcpId++, params: { name, arguments: args } }, sess2.token)).result;

    const useBad = await callMcp2("station_use", { station: "rig-unvouched", reason: "must fail", timeout: { kind: "fixed", seconds: 600 } });
    assert.equal(useBad.isError, true, "unvouched rig must still be refused on whole-2");

    const useOk = await callMcp2("station_use", { station: "rig-1", reason: "r16 whole2 proof", timeout: { kind: "fixed", seconds: 600 } });
    assert.ok(!useOk.isError, `station_use on whole-2 after rig.proof failed: ${useOk.content?.[0]?.text}`);
    const req2 = asked(useOk, whole2Dir);
    const grant2 = owner.signRig("grant", {
      v: 1, sub: "user-lin", ws: "ws-r16", rig: rigId, station: whole2Id, session: sess2.key,
      chat: req2.chat, request: req2.id, title: req2.title, by: req2.by,
      timeout: { kind: "fixed", seconds: 600 }, at: nowS, exp: nowS + 600,
    });
    const dec2 = await adminCall(admin2, "POST", `/rigs/requests/${req2.id}/decide`, { "content-type": "application/json" }, Buffer.from(JSON.stringify({ allow: true, signed: grant2, chain: owner.chain })));
    assert.equal(dec2.status, 200, dec2.body);

    // 3. P1 #3: Admitted pure rig sends `rig.hello`/`rig.changed` over real mesh to `whole-2` -> accepted `ok: true` (NOT `peer not admitted`);
    //    stale `(boot, rev)` snapshot is dropped; newer `rig.changed` with empty `grants: []` converges the ended grant!
    rigChild.kill("SIGTERM");
    await rigEnded;
    const rigKeyBytes = await readFile(join(rigDir, "mesh/secret.key"));
    const rigPeerEp = await meshMod.bind({ secretKey: rigKeyBytes, relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: await freeUdpAddr() });
    try {
      const conn = await rigPeerEp.connect({ id: whole2Id, relays: [], ips: [whole2Addr] }, Buffer.from("stillfail/station/2"));
      const sendRigMsg = async (reqObj) => {
        const s = await conn.openBi();
        await s.write(Buffer.from(JSON.stringify({ workspace: "ws-r16", request: reqObj }) + "\n"));
        await s.finish();
        const { head } = await readHead(s);
        return head;
      };
      const helloOk = await sendRigMsg({
        method: "rig.hello", workspace: "ws-r16", boot: "b-r16", rev: 5,
        rig: { owner: "user-lin", person: owner.genesis, open: false, settings: 0, grants: [{ request: req2.id, station: whole2Id, session: sess2.key, chat: req2.chat, title: req2.title, by: req2.by, timeout: { kind: "fixed", seconds: 600 }, exp: nowS + 600, until: nowS + 600 }] },
      });
      assert.equal(helloOk.error, undefined, `admitted rig rig.hello must be accepted: ${JSON.stringify(helloOk)}`);
      assert.equal(helloOk.result?.ok, true);

      // Stale rev (3 < 5) with empty grants MUST be dropped (grant stays Granted)!
      const staleRes = await sendRigMsg({
        method: "rig.changed", workspace: "ws-r16", boot: "b-r16", rev: 3,
        rig: { owner: "user-lin", person: owner.genesis, open: false, settings: 0, grants: [] },
      });
      assert.equal(staleRes.error, undefined, `admitted rig rig.changed must be accepted: ${JSON.stringify(staleRes)}`);
      const db2a = new DatabaseSync(join(whole2Dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try {
        const stRow = JSON.parse(db2a.prepare("SELECT body FROM rig_requests WHERE id = ?1").get(req2.id).body);
        assert.equal(stRow.status, "granted", `stale (boot,rev) snapshot must not end grant: ${JSON.stringify(stRow)}`);
      } finally {
        db2a.close();
      }

      // Newer rev (6 > 5) with empty grants MUST end the grant on whole-2!
      const newerRes = await sendRigMsg({
        method: "rig.changed", workspace: "ws-r16", boot: "b-r16", rev: 6,
        rig: { owner: "user-lin", person: owner.genesis, open: false, settings: 0, grants: [] },
      });
      assert.equal(newerRes.error, undefined);
      await until(async () => {
        const db2b = new DatabaseSync(join(whole2Dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
        try {
          const stRow = JSON.parse(db2b.prepare("SELECT body FROM rig_requests WHERE id = ?1").get(req2.id).body);
          assert.equal(stRow.status, "ended", `newer rig.changed with empty grants must end grant: ${JSON.stringify(stRow)}`);
        } finally {
          db2b.close();
        }
      }, 5000, 100);
      try { conn.close(0, "done"); } catch {}
    } finally {
      try { await Promise.race([rigPeerEp.close(), delay(1000)]); } catch {}
    }
  } finally {
    if (admin1) { try { admin1.close(0, "done"); } catch {} }
    if (admin2) { try { admin2.close(0, "done"); } catch {} }
    if (whole1 && whole1.exitCode === null && whole1.signalCode === null) { whole1.kill("SIGTERM"); await whole1Ended; }
    if (whole2 && whole2.exitCode === null && whole2.signalCode === null) { whole2.kill("SIGTERM"); await whole2Ended; }
    if (rigChild && rigChild.exitCode === null && rigChild.signalCode === null) { rigChild.kill("SIGTERM"); await rigEnded; }
    try { await Promise.race([memberEp.close(), delay(1000)]); } catch {}
    for (const c of wss.clients) c.terminate();
    wss.close();
    httpServer.close();
    await cleanupTestRoot(root);
  }
});
});
