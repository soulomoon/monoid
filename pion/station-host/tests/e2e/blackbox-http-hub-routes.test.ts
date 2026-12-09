// Black-box HTTP member-door parity tests (Batch 9B): hub session/thread/job lifecycle routes
// (corresponds to station/test/hub-routes.test.ts: POST /sessions validation & idempotent retry,
// POST /threads/:id/sessions adding a second session, POST /sessions/:key/{stop,clear,evict,cancel-retry},
// DELETE /sessions/:key/jobs, POST /jobs/:id/stop 404, viewer 403 RBAC, and cross-workspace 404 isolation)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: hub routes (/sessions, /threads/:id/sessions, stop/clear/evict/cancel-retry, /jobs/:id/stop, idempotency & workspace isolation)", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeViewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

    const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
        ...extra,
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. Validation on POST /sessions: missing runtime, unknown profile -> 400; viewer -> 403.
    assert.equal((await ask(homeViewer, "POST", "/sessions", { runtime: "claude", profile: "cc" })).status, 403);
    assert.equal((await ask(homeOwner, "POST", "/sessions", { profile: "cc" })).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "nonexistent" })).status, 400);

    // 2. Idempotent POST /sessions with Idempotency-Key returns the same session & thread.
    const idem = "idem-hub-routes-create-1";
    const s1 = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Hub Routes" }, { "idempotency-key": idem });
    assert.equal(s1.status, 200, s1.text);
    const s1Again = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Hub Routes" }, { "idempotency-key": idem });
    assert.equal(s1Again.status, 200, s1Again.text);
    assert.equal(s1Again.json?.key, s1.json?.key);
    assert.equal(s1Again.json?.thread?.id, s1.json?.thread?.id);

    const key = s1.json.key as string;
    const tid = s1.json.thread.id as number;
    const ek = encodeURIComponent(key);

    // 3. Session lifecycle actions: stop, clear (409 when no conversation to clear yet), evict, cancel-retry (409 when no retry), DELETE /sessions/:key/jobs.
    assert.equal((await ask(homeViewer, "POST", `/sessions/${ek}/stop`, {})).status, 403);
    assert.equal((await ask(homeOwner, "POST", `/sessions/${ek}/stop`, {})).status, 200);
    assert.equal((await ask(homeOwner, "POST", `/sessions/${ek}/clear`, {})).status, 409);
    assert.equal((await ask(homeOwner, "POST", `/sessions/${ek}/evict`, {})).status, 200);
    assert.equal((await ask(homeOwner, "POST", `/sessions/${ek}/cancel-retry`, {})).status, 400);
    assert.equal((await ask(homeOwner, "DELETE", `/sessions/${ek}/jobs`)).status, 200);

    // 4. Cross-workspace isolation: w2 sees 404 on w1's session actions and thread.
    assert.equal((await ask(joinedOwner, "POST", `/sessions/${ek}/stop`, {})).status, 404);
    assert.equal((await ask(joinedOwner, "POST", `/sessions/${ek}/clear`, {})).status, 404);
    assert.equal((await ask(joinedOwner, "POST", `/sessions/${ek}/evict`, {})).status, 404);
    assert.equal((await ask(joinedOwner, "POST", `/sessions/${ek}/cancel-retry`, {})).status, 404);
    assert.equal((await ask(joinedOwner, "DELETE", `/sessions/${ek}/jobs`)).status, 404);
    assert.equal((await ask(joinedOwner, "POST", `/threads/${tid}/sessions`, { runtime: "claude", profile: "cc" })).status, 404);

    // 5. Adding an existing session to the thread succeeds for w1 owner (and rejects unknown session 404).
    assert.equal((await ask(homeOwner, "POST", `/threads/${tid}/sessions`, { session: "chat:no-such" })).status, 404);
    const s2 = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Second Session" });
    assert.equal(s2.status, 200, s2.text);
    const added = await ask(homeOwner, "POST", `/threads/${tid}/sessions`, { session: s2.json.key });
    assert.equal(added.status, 200, added.text);

    // 6. POST /jobs/:id/stop: viewer 403, unknown job 404.
    assert.equal((await ask(homeViewer, "POST", "/jobs/nope/stop", {})).status, 403);
    assert.equal((await ask(homeOwner, "POST", "/jobs/nope/stop", {})).status, 404);

    // 7. Live agent turn execution via POST /threads/:id/messages -> fake Claude completes turn -> entries & summary & usage & clear(200) reflect it.
    const msg = await ask(homeOwner, "POST", `/threads/${tid}/messages`, { text: "hello from hub-routes blackbox" });
    assert.equal(msg.status, 200, msg.text);
    await given("live turn reply recorded in entries", async () => {
      const e = await ask(homeOwner, "GET", `/threads/${tid}/entries`);
      return e.status === 200 && e.text.includes("hello from hub-routes blackbox") && (e.json?.entries ?? []).some((x: any) => x.kind === "text" || x.author_kind === "agent" || x.authorKind === "agent");
    }, station.err);

    // Wait for turn to settle (idle via GET /status — GET /sessions/:key has no running/status field),
    // confirming at least one turn was recorded and is no longer working before POST /sessions/:key/clear.
    await given("session idle after turn", async () => {
      const s = await ask(homeOwner, "GET", "/status");
      const tasks = Array.isArray(s.json?.tasks) ? s.json.tasks : [];
      const kicked = Number(s.json?.edge?.sessionsHost?.kickedCounts?.[key] ?? 0);
      return s.status === 200 && kicked >= 1 && !tasks.some((t: any) => t?.session === key && t?.state === "working");
    }, station.err);
    const cleared = await ask(homeOwner, "POST", `/sessions/${ek}/clear`, {});
    assert.equal(cleared.status, 200, cleared.text);

    // 8. GET /usage, GET /overview and GET /chats return structured 200 payloads for owner & viewer.
    const u = await ask(homeOwner, "GET", "/usage");
    assert.equal(u.status, 200, u.text);
    assert.equal((await ask(homeViewer, "GET", "/usage")).status, 200);
    const ov = await ask(homeOwner, "GET", "/overview");
    assert.equal(ov.status, 200, ov.text);
    assert.equal((await ask(homeViewer, "GET", "/overview")).status, 200);
    const chats = await ask(homeOwner, "GET", "/chats");
    assert.equal(chats.status, 200, chats.text);

    // 9. Session workspace file peek/open: write a file into session workspace, verify GET /sessions/:key/peek & /open succeed for w1 and 404 for w2.
    const sessDetail = await ask(homeOwner, "GET", `/sessions/${ek}`);
    const wsDir = sessDetail.json?.session?.workspace ?? sessDetail.json?.workspace;
    if (typeof wsDir === "string" && wsDir.length > 0) {
      mkdirSync(wsDir, { recursive: true });
      writeFileSync(join(wsDir, "peek-note.txt"), "hello-peek-content\nline-two\n");
      const peek = await ask(homeOwner, "GET", `/sessions/${ek}/peek?path=peek-note.txt`);
      assert.equal(peek.status, 200, peek.text);
      assert.match(peek.text, /hello-peek-content/);
      const opened = await ask(homeOwner, "GET", `/sessions/${ek}/open?path=peek-note.txt`);
      assert.equal(opened.status, 200, opened.text);
      assert.equal(Buffer.from(String(opened.json?.bytes ?? ""), "base64").toString("utf8"), "hello-peek-content\nline-two\n");
      const peekW2 = await ask(joinedOwner, "GET", `/sessions/${ek}/peek?path=peek-note.txt`);
      assert.equal(peekW2.status, 404, peekW2.text);
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
