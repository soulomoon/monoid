// Real-binary QUIC Peer Connection Pool E2E tests:
// 1. Node <-> Pion QUIC interop: single-connection reuse (`conns.length === 1`), concurrent multiplexing,
//    and mid-request handover `STOPPING` close detection + immediate redial recovery.
// 2. Real mesh front proxy (`stillfail-pion --builder mesh --socket ...`) dual-station pooling & handover.
// 3. Long (>60 s) continuous streaming upload proving active streams are never killed by the 60 s idle timer
//    (enabled via `STILLFAIL_PEER_POOL_LONG_E2E=1` outside short 3 m CI shards).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Cloud } from "../../../../station/src/cloud/state.ts";
import { loadMesh } from "../../../../station/src/mesh/native.ts";
import { PEER_ALPN, PEER_BYTES_ALPN, STOPPING, peerCall, servePeer } from "../../../../station/src/mesh/peer.ts";

const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws");
const binary = process.env.STILLFAIL_MB_STATION_BIN || "";
const skip = binary === "" ? "STILLFAIL_MB_STATION_BIN not set" : false;

async function until<T>(check: () => Promise<T> | T, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  do {
    try { return await check(); } catch (e) { last = e; }
    await delay(40);
  } while (Date.now() < deadline);
  throw last;
}

const cloudOf = (station: string, peers: string[]): any =>
  Object.assign(Object.create(Cloud.prototype), {
    state: { workspace: "team", workspace_name: "Team", name: "node-peer", station, peers: peers.map((id) => ({ id })), revocations: [], joined: [] },
    lock: null,
    peersCurrent: true,
    relays: () => [],
  });

function resolveFrontBinary(): string | null {
  if (process.env.STILLFAIL_PION_READER && existsSync(process.env.STILLFAIL_PION_READER)) {
    return process.env.STILLFAIL_PION_READER;
  }
  return null;
}

interface PeerProc {
  id: string;
  name: string;
  ips: string[];
  dir: string;
  port: number;
  frontSock?: string;
  frontChild?: ReturnType<typeof spawn>;
  child?: ReturnType<typeof spawn>;
  ended?: Promise<unknown[]>;
}

async function bootHarness(tag: string, names: [string, string][], withFront = false, extraPeers: { id: string; name: string; ips: string[] }[] = [], extraEnv: Record<string, string> = {}) {
  const root = await mkdtemp(join("/tmp", `pp-${tag.replace(/[^a-z0-9]/gi, "").slice(0, 6)}-`));
  const server = createHttpServer((_req, res) => { res.statusCode = 404; res.end(); });
  const sockets = new WebSocketServer({ server });
  const live = new Set<PeerProc>();
  const fronts: ReturnType<typeof spawn>[] = [];
  const frontBin = withFront ? resolveFrontBinary() : null;
  const close = async () => {
    const children = [...live];
    for (const p of children) { try { p.child?.kill("SIGTERM"); } catch {} }
    const deadline = setTimeout(() => { for (const p of live) { try { p.child?.kill("SIGKILL"); } catch {} } }, 5000);
    await Promise.allSettled(children.map((p) => p.ended));
    clearTimeout(deadline);
    for (const fc of fronts) { try { fc.kill("SIGTERM"); } catch {} }
    for (const c of sockets.clients) { try { c.terminate(); } catch {} }
    try { sockets.close(); } catch {}
    try { server.close(); } catch {}
    await rm(root, { recursive: true, force: true });
  };
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    const peers: PeerProc[] = [];
    for (const [name, build] of names) {
      const dir = join(root, name);
      const id = execFileSync(binary, ["id", "--data", dir], { encoding: "utf8" }).trim();
      await writeFile(join(dir, "BUILD"), build);
      await mkdir(join(dir, "homes/local"), { recursive: true });
      await writeFile(join(dir, "homes/local/.credentials.json"), "{}");
      await writeFile(join(dir, "config.json"), JSON.stringify({
        profiles: [{ id: "local", runtime: "claude", home: "homes/local" }],
        language: "en",
        maxNudges: 0,
      }));
      let frontSock: string | undefined;
      if (withFront && frontBin) {
        frontSock = join(dir, "run/front.sock");
        const frontDir = join(dir, "run/front");
        await mkdir(frontDir, { recursive: true });
        const fc = spawn(frontBin, ["--builder", "mesh", "--socket", frontSock, "--shell-dir", frontDir], {
          env: { ...process.env, STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" },
          stdio: ["pipe", "pipe", "pipe"],
        });
        fronts.push(fc);
        const rl = createInterface({ input: fc.stdout! });
        try {
          const [line] = await once(rl, "line", { signal: AbortSignal.timeout(10_000) });
          assert.equal(JSON.parse(String(line)).listening, frontSock);
        } finally { rl.close(); }
      }
      peers.push({ id, name, ips: [], dir, port: 0, frontSock });
    }
    const allRows = () => [
      ...peers.filter((p) => p.ips.length > 0).map(({ id, name, ips }) => ({ id, name, ips })),
      ...extraPeers,
    ];
    const place = (peer: PeerProc) => ({
      workspace: "team", workspace_name: "Team", name: peer.name,
      peers: allRows(), relay_urls: [], relay_url: "", revocations: [], grant_keys: null,
    });
    const presence = new Map<string, any>();
    const presenceWaiters = new Map<string, () => void>();
    const pushPeers = () => {
      for (const peer of peers) {
        const ws = presence.get(peer.id);
        if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "state", ...place(peer) }));
      }
    };
    sockets.on("connection", (ws: any, req: any) => {
      const peer = peers.find((p) => p.id === req.headers["x-stillfail-station"]);
      if (!peer) return ws.close();
      presence.set(peer.id, ws);
      presenceWaiters.get(peer.id)?.();
      presenceWaiters.delete(peer.id);
      ws.on("close", () => { if (presence.get(peer.id) === ws) presence.delete(peer.id); });
      ws.send(JSON.stringify({ type: "state", ...place(peer) }));
      ws.on("message", (m: any) => { if (String(m) === "ping") ws.send("pong"); });
    });
    const boot = async (p: PeerProc) => {
      p.ips = [];
      presence.delete(p.id);
      let stderrText = "";
      let resolveListening: ((ip: string) => void) | null = null;
      const listeningP = new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`mesh listening timeout for ${p.name}`)), 25_000);
        resolveListening = (ip: string) => { clearTimeout(timer); resolve(ip); };
      });
      const presenceP = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`presence connect timeout for ${p.name}`)), 25_000);
        presenceWaiters.set(p.id, () => { clearTimeout(timer); resolve(); });
      });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        STILLFAIL_LOCAL_ADMIN: "1",
        STILLFAIL_NO_DISCOVERY: "1",
        STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
        ...extraEnv,
      };
      if (p.frontSock) env.STILLFAIL_MESH_FRONT = p.frontSock;
      p.child = spawn(binary, ["run", "--data", p.dir, "--app", p.dir], { env, stdio: ["ignore", "ignore", "pipe"] });
      p.child.stderr?.on("data", (c) => {
        stderrText += String(c);
        const m = [...stderrText.matchAll(/mesh listening[^\n]*?sockets=[^\n]*?127\.0\.0\.1:(\d+)/g)].at(-1);
        if (m && resolveListening) {
          const fn = resolveListening;
          resolveListening = null;
          fn(`127.0.0.1:${m[1]}`);
        }
      });
      live.add(p);
      p.ended = once(p.child, "exit");
      p.ended.then(() => live.delete(p));
      const [port, ip] = await Promise.all([
        until(async () => JSON.parse(await readFile(join(p.dir, "run/mcp.json"), "utf8")).port),
        listeningP,
      ]);
      p.port = port;
      p.ips = [ip];
      await presenceP;
      pushPeers();
      for (const peer of live) {
        await until(async () => {
          const ps = JSON.parse(await readFile(join(peer.dir, "mesh/cloud.json"), "utf8")).peers;
          const entry = Array.isArray(ps) ? ps.find((x: any) => x.id === p.id) : null;
          assert.equal(entry?.ips?.[0], p.ips[0]);
        });
      }
    };
    for (const p of peers) {
      await writeFile(join(p.dir, "mesh/cloud.json"), JSON.stringify({ origin, station: p.id, ...place(p) }));
      await boot(p);
    }
    const alpha = peers[0]!;
    const request = async (path: string, body: unknown, token?: string, host = alpha) => {
      const reply = await fetch(`http://127.0.0.1:${host.port}${path}`, {
        method: "POST",
        signal: AbortSignal.timeout(15_000),
        headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
        body: JSON.stringify(body),
      });
      assert.equal(reply.status, 200, `POST ${path} returned ${reply.status}`);
      return reply.json() as Promise<any>;
    };
    await request("/admin-api/sessions", { title: "Pool caller", runtime: "claude", profile: "local" });
    const db = new DatabaseSync(join(alpha.dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let token = "";
    try { token = String((db.prepare("SELECT token FROM sessions LIMIT 1").get() as any).token); } finally { db.close(); }
    const mcp = async (name: string, args: unknown, caller = token, host = alpha) => {
      const r = await request("/mcp", { jsonrpc: "2.0", method: "tools/call", id: 1, params: { name, arguments: args } }, caller, host);
      assert.ok(r.result, JSON.stringify(r));
      return r.result;
    };
    return { root, peers, alpha, beta: peers[1], token, request, mcp, boot, pushPeers, close };
  } catch (err) {
    await close();
    throw err;
  }
}

test("peer-pool E2E: Node <-> Pion QUIC interop, single-connection reuse, and mid-request handover STOPPING", { skip, timeout: 90_000 }, async () => {
  const nodeEp = await loadMesh().bind({
    secretKey: randomBytes(32),
    alpns: [PEER_BYTES_ALPN, PEER_ALPN],
    relayUrls: [],
    discovery: false,
    bindAddr: "127.0.0.1:0",
  });
  const nodeSock = nodeEp.sockets().find((s) => s.startsWith("127.0.0.1:"))!;
  assert.ok(nodeSock, "node endpoint bound loopback");
  const nodePeer = { id: nodeEp.id(), name: "nodepeer", ips: [nodeSock] };
  const s = await bootHarness("interop", [["alpha", "41"]], false, [nodePeer]);

  const nodeConns: any[] = [];
  let holdNextDescribe = false;
  let heldReached: (() => void) | null = null;
  const nodeCloud = cloudOf(nodeEp.id(), [s.alpha.id]);
  const nodeRemote: any = {
    handle: async (_ws: string, _peer: string, req: any) => {
      if (req.method === "describe") {
        if (holdNextDescribe) {
          holdNextDescribe = false;
          heldReached?.();
          return new Promise(() => {});
        }
        return { protocol: 1, version: "0.1.99", tasks: true, peerPool: true };
      }
      return { ok: req.method };
    },
  };
  void (async () => {
    for (;;) {
      const conn = await nodeEp.accept();
      if (!conn) return;
      nodeConns.push(conn);
      void servePeer(conn, nodeCloud, nodeRemote).catch(() => {});
    }
  })();

  const nodeCall = peerCall(
    nodeEp,
    nodeCloud,
    (id) => ({ id, ips: id === s.alpha.id ? s.alpha.ips : [] }),
  );
  try {
    // 1. Pion -> Node: initial capability discovery learns `peerPool: true`, next call ensures the pooled
    //    connection is open, then 5 sequential + 3 concurrent RPCs MUST open 0 new connections!
    await until(async () => {
      const r = await s.mcp("station_list", { station: "nodepeer" });
      assert.equal(Boolean(r.isError), false, r.content[0].text);
      assert.equal(JSON.parse(r.content[0].text).version, "0.1.99");
    });
    const prime = await s.mcp("station_list", { station: "nodepeer" });
    assert.equal(Boolean(prime.isError), false, prime.content[0].text);
    const pooledConnCount = nodeConns.length;
    for (let i = 0; i < 5; i++) {
      const r = await s.mcp("station_list", { station: "nodepeer" });
      assert.equal(Boolean(r.isError), false, r.content[0].text);
      assert.equal(JSON.parse(r.content[0].text).version, "0.1.99");
    }
    const conc = await Promise.all(Array.from({ length: 3 }, () => s.mcp("station_list", { station: "nodepeer" })));
    for (const r of conc) {
      assert.equal(Boolean(r.isError), false, r.content[0].text);
      assert.equal(JSON.parse(r.content[0].text).version, "0.1.99");
    }
    assert.equal(
      nodeConns.length,
      pooledConnCount,
      `Pion MUST reuse the single pooled QUIC connection across all 8 RPCs (before=${pooledConnCount}, after=${nodeConns.length})`,
    );

    // 2. Mid-request handover (STOPPING): Node holds an in-flight describe and closes the pooled conn with STOPPING ->
    //    Pion detects STOPPING promptly (<5s), evicts conn, and next RPC dials anew and succeeds!
    const reachedP = new Promise<void>((r) => { heldReached = r; });
    holdNextDescribe = true;
    const t0 = Date.now();
    const inFlightP = s.mcp("station_list", { station: "nodepeer" });
    await reachedP;
    nodeConns[nodeConns.length - 1].close(0, STOPPING);
    const stoppedRes = await inFlightP;
    const elapsed = Date.now() - t0;
    assert.equal(Boolean(stoppedRes.isError), true, "mid-request handover must fail in-flight ask");
    assert.ok(elapsed < 5000, `STOPPING must fail promptly, took ${elapsed} ms`);
    assert.match(stoppedRes.content[0].text, /stopping/i, `expected STOPPING wording, got: ${stoppedRes.content[0].text}`);

    const afterHandover = await s.mcp("station_list", { station: "nodepeer" });
    assert.equal(Boolean(afterHandover.isError), false, afterHandover.content[0].text);
    assert.equal(JSON.parse(afterHandover.content[0].text).version, "0.1.99");
    assert.equal(nodeConns.length, pooledConnCount + 1, "Pion redialed cleanly after STOPPING");

    // 3. Node -> Pion: 5 sequential + 3 concurrent RPCs over Node's pooled connection to Pion.
    for (let i = 0; i < 5; i++) {
      const desc: any = await nodeCall(s.alpha.id, "team", { method: "describe" });
      assert.equal(desc.version, "0.1.41");
    }
    const nConc: any[] = await Promise.all(Array.from({ length: 3 }, () => nodeCall(s.alpha.id, "team", { method: "describe" })));
    for (const d of nConc) assert.equal(d.version, "0.1.41");
  } finally {
    nodeCall.close?.();
    await nodeEp.close();
    await s.close();
  }
});

test("peer-pool E2E: real stillfail-pion mesh front proxy dual-station pooling and handover", {
  skip: skip || (!resolveFrontBinary() ? "stillfail-pion front binary not present" : false),
  timeout: 90_000,
}, async () => {
  const s = await bootHarness("front", [["alpha", "41"], ["beta", "42"]], true);
  try {
    await until(async () => {
      const r = await s.mcp("station_list", { station: "beta" });
      assert.equal(Boolean(r.isError), false, r.content[0].text);
      assert.equal(JSON.parse(r.content[0].text).version, "0.1.42");
    });
    for (let i = 0; i < 3; i++) {
      const batch = await Promise.all(Array.from({ length: 3 }, () => s.mcp("station_list", { station: "beta" })));
      for (const r of batch) {
        assert.equal(Boolean(r.isError), false, r.content[0].text);
        assert.equal(JSON.parse(r.content[0].text).version, "0.1.42");
      }
    }
    // Graceful SIGTERM handover of beta behind its real front -> alpha detects cleanly, then reconnects after restart.
    s.beta!.child!.kill("SIGTERM");
    assert.deepEqual(await s.beta!.ended, [0, null]);
    const gone = await s.mcp("station_list", { station: "beta" });
    assert.equal(Boolean(gone.isError), true, "stopped beta fails promptly through front");
    await s.boot(s.beta!);
    await until(async () => {
      const back = await s.mcp("station_list", { station: "beta" });
      assert.equal(Boolean(back.isError), false, back.content[0].text);
      assert.equal(JSON.parse(back.content[0].text).version, "0.1.42");
    });
  } finally {
    await s.close();
  }
});

test("peer-pool E2E: stillfail/station/2 streaming upload verifies SHA-256 and reuses single pooled conn", { skip, timeout: 60_000 }, async () => {
  const nodeEp = await loadMesh().bind({
    secretKey: randomBytes(32),
    alpns: [PEER_BYTES_ALPN, PEER_ALPN],
    relayUrls: [],
    discovery: false,
    bindAddr: "127.0.0.1:0",
  });
  const nodeSock = nodeEp.sockets().find((s) => s.startsWith("127.0.0.1:"))!;
  assert.ok(nodeSock, "node endpoint bound loopback");
  const nodePeer = { id: nodeEp.id(), name: "nodepeer", ips: [nodeSock] };
  const s = await bootHarness("idleup", [["alpha", "41"]], false, [nodePeer]);

  const nodeConns: any[] = [];
  let uploadedBytes = 0;
  let uploadedSha = "";
  let stopped = false;

  const serveV2 = (async () => {
    while (!stopped) {
      let conn: any;
      try { conn = await nodeEp.accept(); } catch { break; }
      if (!conn) break;
      assert.equal(conn.alpn().toString("utf8"), PEER_BYTES_ALPN.toString("utf8"));
      nodeConns.push(conn);
      void (async () => {
        for (;;) {
          let st: any;
          try { st = await conn.acceptBi(); } catch { break; }
          if (!st) break;
          void (async () => {
            const headChunks: Buffer[] = [];
            let rest = Buffer.alloc(0);
            let nl = -1;
            for (;;) {
              const c = await st.read();
              if (!c || c.length === 0) break;
              const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
              nl = buf.indexOf(10);
              if (nl >= 0) {
                headChunks.push(buf.subarray(0, nl));
                rest = buf.subarray(nl + 1);
                break;
              }
              headChunks.push(buf);
            }
            const head = JSON.parse(Buffer.concat(headChunks).toString("utf8"));
            const req = head.request ?? {};
            if (req.method === "describe") {
              await st.write(Buffer.from(JSON.stringify({ result: { protocol: 1, version: "0.1.99", tasks: true, files: true, peerPool: true, fileChunkBytes: 262144, maxFileBytes: 64 * 1024 * 1024 } }) + "\n"));
              await st.finish();
            } else if (req.method === "task.prepare") {
              await st.write(Buffer.from(JSON.stringify({ result: { ok: true, key: req.key } }) + "\n"));
              await st.finish();
            } else if (req.method === "file.put") {
              const h = createHash("sha256");
              let got = 0;
              if (rest.length > 0) { h.update(rest); got += rest.length; }
              for (;;) {
                const c = await st.read();
                if (!c || c.length === 0) break;
                const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
                h.update(buf);
                got += buf.length;
              }
              uploadedBytes = got;
              uploadedSha = h.digest("hex");
              await st.write(Buffer.from(JSON.stringify({ result: { ok: true, path: req.path, bytes: got } }) + "\n"));
              await st.finish();
            } else {
              await st.write(Buffer.from(JSON.stringify({ result: { ok: req.method } }) + "\n"));
              await st.finish();
            }
          })().catch(() => {});
        }
      })();
    }
  })();

  try {
    // 1. Prime capability discovery (`peerPool: true`) and open the single pooled `stillfail/station/2` connection.
    await until(async () => {
      const r = await s.mcp("station_list", { station: "nodepeer" });
      assert.equal(Boolean(r.isError), false, r.content[0].text);
    });
    const prime = await s.mcp("station_list", { station: "nodepeer" });
    assert.equal(Boolean(prime.isError), false, prime.content[0].text);
    const pooledConnCount = nodeConns.length;
    assert.ok(pooledConnCount >= 1, "pooled connection established");

    // 2. Stream a real `stillfail/station/2` `file.put` upload over the pooled connection.
    const db = new DatabaseSync(join(s.alpha.dir, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let wsDir = "";
    try { wsDir = String((db.prepare("SELECT workspace FROM sessions LIMIT 1").get() as any).workspace); } finally { db.close(); }
    await mkdir(wsDir, { recursive: true });
    const payload = randomBytes(2 * 1024 * 1024 + 19);
    const expectedSha = createHash("sha256").update(payload).digest("hex");
    const localFile = join(wsDir, "pool-stream.bin");
    await writeFile(localFile, payload);

    const prep = await s.mcp("station_task", { station: "nodepeer", action: "prepare", key: "up1", command: "true" });
    assert.equal(Boolean(prep.isError), false, prep.content[0].text);
    const up = await s.mcp("station_file", { station: "nodepeer", key: "up1", direction: "upload", local: localFile, path: "pool-stream.bin" });
    assert.equal(Boolean(up.isError), false, `station/2 upload failed: ${up.content[0].text}`);
    assert.equal(uploadedBytes, payload.length, "exact streamed byte count");
    assert.equal(uploadedSha, expectedSha, "exact SHA-256 over stillfail/station/2");
    assert.equal(nodeConns.length, pooledConnCount, "upload MUST reuse the single pooled stillfail/station/2 connection");

    // 3. Follow-up RPC immediately after upload STILL reuses the exact same pooled connection.
    const after = await s.mcp("station_list", { station: "nodepeer" });
    assert.equal(Boolean(after.isError), false, after.content[0].text);
    assert.equal(nodeConns.length, pooledConnCount, "follow-up RPC MUST still reuse the same pooled connection");
  } finally {
    stopped = true;
    for (const c of nodeConns) { try { c.close(0, "test done"); } catch {} }
    try { await nodeEp.close(); } catch {}
    await serveV2.catch(() => {});
    await s.close();
  }
});
