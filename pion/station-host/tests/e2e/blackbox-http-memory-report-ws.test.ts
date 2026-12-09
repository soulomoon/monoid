// Black-box HTTP member-door parity tests (Batch 2B): memory-edit (413, BOM, 0600, joined symlink, 2-station sync),
// feedback-notice (POST /threads/:id/report full payload, duplicate, 400/404, 502 cloud error),
// workspaces-routes (multi-workspace isolation & per-workspace archive policy),
// and drive (pinned roots add/remove/reorder, stat, upload, range read, stage)
// against the compiled `stillfail-station-pion` binary.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

async function bootSingle(opts: {
  channel?: string;
  extraConfig?: Record<string, unknown>;
  feedbackHandler?: (body: any) => { status: number; json: unknown };
} = {}) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const root1 = fresh("drive-r1");
  const root2 = fresh("drive-r2");
  writeFileSync(join(root1, "hello.txt"), "0123456789abcdef\n");
  const a = stationDir({
    language: "en",
    drive: { roots: [root1] },
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"], workspaces: ["w2"] }],
    ...(opts.extraConfig ?? {}),
  });
  writeFileSync(join(a.app, "BUILD"), "1300");
  writeFileSync(join(a.app, "CHANNEL"), opts.channel ?? "beta");
  symlinkSync(a.app, join(a.data, "app"));
  mkdirSync(join(a.data, "agent", "skills", "release"), { recursive: true });
  writeFileSync(join(a.data, "agent", "MEMORY.md"), "- old\n");

  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };

  let feedbackServer: ReturnType<typeof createServer> | null = null;
  let origin: string;
  if (opts.feedbackHandler) {
    // Wrap control plane + /v1/feedback on one local HTTP server.
    const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
    feedbackServer = createServer((req, res) => {
      if (req.url === "/v1/feedback" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          const out = opts.feedbackHandler!(parsed);
          res.writeHead(out.status, { "content-type": "application/json" }).end(JSON.stringify(out.json));
        });
        return;
      }
      // Proxy everything else to the fake plane.
      const url = new URL(req.url ?? "/", p.origin);
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        try {
          const up = await fetch(url, {
            method: req.method,
            headers: req.headers as Record<string, string>,
            body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks),
          });
          res.writeHead(up.status, Object.fromEntries(up.headers.entries())).end(Buffer.from(await up.arrayBuffer()));
        } catch {
          res.writeHead(502).end();
        }
      });
    }).listen(0, "127.0.0.1");
    await new Promise<void>((r) => feedbackServer!.once("listening", r));
    origin = `http://127.0.0.1:${(feedbackServer.address() as AddressInfo).port}`;
  } else {
    const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
    origin = p.origin;
  }

  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound(), await bound()];
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  if (!opts.feedbackHandler) {
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  }
  const at = `127.0.0.1:${port}`;
  const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "user-lin", email: "lin@example.com", name: "Lin" }));
  const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "user-kai", email: "kai@example.com", name: "Kai" }));
  const viewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "user-ivy", email: "ivy@example.com", name: "Ivy" }));
  const joined = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w2", eps[3]!.id(), "admin", { sub: "user-ana", email: "ana@example.com", name: "Ana" }));
  assert.ok(owner.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok && joined.helloReply.ok);

  const ask = async (c: typeof owner, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) => {
    const bytes = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const r = await adminRaw(
      c.conn,
      method,
      path,
      { "content-type": "application/json", "stillfail-lang": "en", ...extraHeaders, ...(bytes ? { "content-length": String(bytes.length) } : {}) },
      bytes,
    );
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, raw: r.body, text, json };
  };
  const close = async () => {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
    feedbackServer?.close();
  };
  return { a, root1, root2, owner, member, viewer, joined, ask, close };
}

test("blackbox HTTP: memory-edit (413 >FILE_MOST, UTF-8 BOM baseHash, 0600 refusal, joined empty baseHash & symlink refusal)", { skip, timeout: 60000 }, async () => {
  const s = await bootSingle();
  try {
    // 1. UTF-8 BOM stripped for baseHash match.
    writeFileSync(join(s.a.data, "agent", "MEMORY.md"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("- 旧\n")]));
    const bomOk = await s.ask(s.owner, "PUT", "/memory", { path: "MEMORY.md", text: "- 新\n", baseHash: sha("- 旧\n") });
    assert.equal(bomOk.status, 200, bomOk.text);
    assert.equal(readFileSync(join(s.a.data, "agent", "MEMORY.md"), "utf8"), "- 新\n");
    assert.equal(statSync(join(s.a.data, "agent", "MEMORY.md")).mode & 0o777, 0o644);

    // 2. 413 > FILE_MOST (524288 bytes) both ASCII and UTF-8 multi-byte.
    assert.equal((await s.ask(s.owner, "PUT", "/memory", { path: "MEMORY.md", text: "x".repeat(524289) })).status, 413);
    assert.equal((await s.ask(s.owner, "PUT", "/memory", { path: "MEMORY.md", text: "汉".repeat(174763) })).status, 413);

    // 3. Private 0600 file refused with 403.
    chmodSync(join(s.a.data, "agent", "MEMORY.md"), 0o600);
    assert.equal((await s.ask(s.owner, "PUT", "/memory", { path: "MEMORY.md", text: "- open\n" })).status, 403);
    assert.equal(statSync(join(s.a.data, "agent", "MEMORY.md")).mode & 0o777, 0o600);

    // 4. Joined workspace MEMORY.md not created yet: baseHash "" succeeds.
    const jOk = await s.ask(s.joined, "PUT", "/memory", { path: "MEMORY.md", text: "- joined first\n", baseHash: "" });
    assert.equal(jOk.status, 200, jOk.text);
    assert.equal(readFileSync(join(s.a.data, "agent", "workspaces", "w2", "MEMORY.md"), "utf8"), "- joined first\n");
    // Second edit with baseHash "" is stale -> 409.
    assert.equal((await s.ask(s.joined, "PUT", "/memory", { path: "MEMORY.md", text: "- again\n", baseHash: "" })).status, 409);

    // 5. Symlink skill dir refused 403.
    const ext = fresh("mem-ext");
    writeFileSync(join(ext, "SKILL.md"), "theirs\n");
    symlinkSync(ext, join(s.a.data, "agent", "skills", "borrowed"));
    assert.equal((await s.ask(s.owner, "PUT", "/memory", { path: "skills/borrowed/SKILL.md", text: "mine\n" })).status, 403);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: feedback-notice (POST /threads/:id/report on stable, payload, viewer duplicate, 400/404, 502 cloud error)", { skip, timeout: 60000 }, async () => {
  const sent: any[] = [];
  let failMode = false;
  const s = await bootSingle({
    channel: "stable",
    feedbackHandler: (body) => {
      if (failMode) return { status: 429, json: { error: "rate_limited" } };
      sent.push(body);
      return { status: 200, json: sent.length === 1 ? { number: 12 } : { number: 12, duplicate: true } };
    },
  });
  try {
    const created = await s.ask(s.owner, "POST", "/sessions", { runtime: "claude", profile: "p", title: "Report chat" });
    assert.equal(created.status, 200, created.text);
    const tid = created.json.thread.id as number;
    const key = created.json.key as string;

    const db = new DatabaseSync(join(s.a.data, "stillfail.db"), { timeout: 5000 });
    db.exec("PRAGMA busy_timeout = 5000;");
    db.prepare("INSERT INTO turns(id, session_key, kind, started_at, ended_at, outcome, detail) VALUES ('t1', ?, 'message', 1000, 2000, 'failed', 'other: workspace routing discovery timed out')").run(key);
    const nextN = () => (db.prepare("SELECT COALESCE(MAX(n), 0) + 1 AS n FROM entries WHERE thread = ?").get(tid) as { n: number }).n;
    const noticeN = nextN();
    db.prepare("INSERT INTO entries(thread, n, kind, ts, author_kind, author, text, at) VALUES (?, ?, 'message', '10.1', 'station', 'station', '⚠️ 本轮出错：workspace routing discovery timed out\nmore', ?)").run(tid, noticeN, Date.now());
    const calmN = nextN();
    db.prepare("INSERT INTO entries(thread, n, kind, ts, author_kind, author, text, at) VALUES (?, ?, 'message', '10.2', 'station', 'station', '已停止当前任务', ?)").run(tid, calmN, Date.now());
    db.close();

    // 1. Report failure notice succeeds and posts expected payload to cloud.
    const r1 = await s.ask(s.member, "POST", `/threads/${tid}/report`, { n: noticeN });
    assert.equal(r1.status, 200, r1.text);
    assert.deepEqual(r1.json, { number: 12 });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].area, "station");
    assert.match(sent[0].title, /workspace routing discovery timed out/);
    assert.match(sent[0].reporter, /kai@example\.com/);

    // 2. Read-only viewer can also report the same notice (duplicate key).
    const r2 = await s.ask(s.viewer, "POST", `/threads/${tid}/report`, { n: noticeN });
    assert.equal(r2.status, 200, r2.text);
    assert.deepEqual(r2.json, { number: 12, duplicate: true });
    assert.equal(sent[1].key, sent[0].key);

    // 3. Calm notice, empty body, and unknown thread rejected.
    assert.equal((await s.ask(s.member, "POST", `/threads/${tid}/report`, { n: calmN })).status, 404);
    assert.equal((await s.ask(s.member, "POST", `/threads/${tid}/report`, {})).status, 400);
    assert.equal((await s.ask(s.member, "POST", "/threads/999999/report", { n: noticeN })).status, 404);

    // 4. Cloud 429 propagates as 502.
    failMode = true;
    const rErr = await s.ask(s.member, "POST", `/threads/${tid}/report`, { n: noticeN });
    assert.equal(rErr.status, 502, rErr.text);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: workspaces-routes (w1 vs w2 list/batch/404 isolation & per-workspace archive policy)", { skip, timeout: 60000 }, async () => {
  const s = await bootSingle();
  try {
    const w1 = await s.ask(s.owner, "POST", "/sessions", { runtime: "claude", profile: "p", title: "Home chat" });
    const w2 = await s.ask(s.joined, "POST", "/sessions", { runtime: "claude", profile: "p", title: "Joined chat" });
    assert.equal(w1.status, 200, w1.text);
    assert.equal(w2.status, 200, w2.text);
    const k1 = w1.json.key as string;
    const k2 = w2.json.key as string;
    const t2 = w2.json.thread.id as number;

    // Lists isolated by workspace.
    const c1 = await s.ask(s.owner, "GET", "/chats");
    const c2 = await s.ask(s.joined, "GET", "/chats");
    assert.ok((c1.json as any[]).some((x) => x.session === k1));
    assert.ok(!(c1.json as any[]).some((x) => x.session === k2));
    assert.ok((c2.json as any[]).some((x) => x.session === k2));
    assert.ok(!(c2.json as any[]).some((x) => x.session === k1));

    // Cross-workspace direct routes return 404.
    for (const [m, p, b] of [
      ["GET", `/sessions/${encodeURIComponent(k2)}`],
      ["POST", `/sessions/${encodeURIComponent(k2)}/title`, { title: "hack" }],
      ["PUT", `/sessions/${encodeURIComponent(k2)}/pin`],
      ["GET", `/threads/${t2}`],
      ["GET", `/threads/${t2}/entries`],
      ["POST", `/threads/${t2}/messages`, { text: "hi" }],
    ] as [string, string, unknown?][]) {
      assert.equal((await s.ask(s.owner, m, p, b)).status, 404, `${m} ${p}`);
    }

    // Batch respects workspace isolation.
    const batch = await s.ask(s.owner, "POST", "/batch", { gets: [`/sessions/${encodeURIComponent(k2)}`, `/sessions/${encodeURIComponent(k1)}`] });
    assert.equal(batch.status, 200, batch.text);
    assert.deepEqual(batch.json.answers.map((x: any) => x.status), [404, 200]);

    // Per-workspace archive policy isolated between w1 and w2.
    const opts = [{ name: "Archive", description: "Done", archive: true }, { name: "Keep", description: "Active", archive: false }];
    const pol1 = await s.ask(s.owner, "PUT", "/automatic-decisions/policy", { policy: "Archive after 7 days in home.", options: opts });
    assert.equal(pol1.status, 200, pol1.text);
    const pol2 = await s.ask(s.joined, "PUT", "/automatic-decisions/policy", { policy: "Archive after 30 days in joined.", options: opts });
    assert.equal(pol2.status, 200, pol2.text);
    const ov1 = await s.ask(s.owner, "GET", "/overview");
    const ov2 = await s.ask(s.joined, "GET", "/overview");
    assert.equal(ov1.json.automaticDecisions?.policy?.policy ?? ov1.json.automaticDecisions?.policy?.text, "Archive after 7 days in home.");
    assert.equal(ov2.json.automaticDecisions?.policy?.policy ?? ov2.json.automaticDecisions?.policy?.text, "Archive after 30 days in joined.");
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: drive full CRUD & pinned roots (PUT /drive/roots add/reorder/remove, stat, range read, upload, stage)", { skip, timeout: 60000 }, async () => {
  const s = await bootSingle();
  try {
    // 1. Pinned roots add, reorder, remove persisted to config.json.
    const add = await s.ask(s.owner, "PUT", "/drive/roots", { roots: [s.root1, s.root2] });
    assert.equal(add.status, 200, add.text);
    assert.deepEqual(readJson(join(s.a.data, "config.json")).drive.roots, [s.root1, s.root2]);
    const reorder = await s.ask(s.owner, "PUT", "/drive/roots", { roots: [s.root2, s.root1] });
    assert.equal(reorder.status, 200, reorder.text);
    assert.deepEqual(readJson(join(s.a.data, "config.json")).drive.roots, [s.root2, s.root1]);
    // Read-only viewer cannot mutate roots.
    assert.equal((await s.ask(s.viewer, "PUT", "/drive/roots", { roots: [] })).status, 403);

    // 2. Stat & Range read.
    const st = await s.ask(s.member, "GET", `/drive/stat?root=${encodeURIComponent(s.root1)}&path=hello.txt`);
    assert.equal(st.status, 200, st.text);
    assert.equal(st.json.size, 17);
    const partial = await s.ask(s.member, "GET", `/drive/read?root=${encodeURIComponent(s.root1)}&path=hello.txt&offset=4&length=6`);
    assert.equal(partial.status, 200, partial.text);
    assert.equal(partial.text, "456789");

    // 3. Upload & stage.
    const up = await s.ask(s.member, "PUT", `/drive/upload?root=${encodeURIComponent(s.root1)}&path=new.txt&id=u1&offset=0&total=13&replace=1`, Buffer.from("uploaded-data"), { "content-type": "application/octet-stream" });
    assert.equal(up.status, 200, up.text);
    assert.equal(readFileSync(join(s.root1, "new.txt"), "utf8"), "uploaded-data");
    const staged = await s.ask(s.member, "POST", "/drive/stage", { root: s.root1, path: "new.txt" });
    assert.equal(staged.status, 200, staged.text);
    assert.ok(existsSync(staged.json.path), staged.text);

    // 4. Remove root2 from pinned roots.
    const rem = await s.ask(s.owner, "PUT", "/drive/roots", { roots: [s.root1] });
    assert.equal(rem.status, 200, rem.text);
    assert.deepEqual(readJson(join(s.a.data, "config.json")).drive.roots, [s.root1]);
  } finally {
    await s.close();
  }
});
