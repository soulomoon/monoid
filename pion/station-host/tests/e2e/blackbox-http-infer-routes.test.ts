// Black-box HTTP member-door parity tests (Batch 8C): /threads/:id/regenerate-title &
// /threads/:id/selection-intent (viewer 403 RBAC, unknown/foreign thread 404, empty selection 400,
// and real end-to-end text-only title regeneration + selection-intent against a local mock
// OpenAI-compatible chat-completions HTTP server, verifying thread title updates in GET /threads/:id)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /threads/:id/regenerate-title & /selection-intent enforce RBAC, validation & local chat-completions E2E", { skip, timeout: 60000 }, async () => {
  const receivedCalls: Array<{ path: string; body: any }> = [];
  const mockLlm = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body: any = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
      receivedCalls.push({ path: req.url ?? "", body });
      const isIntent = receivedCalls.length === 2;
      const content = isIntent
        ? JSON.stringify({ intent: "Explain rate limit", reply: "Explain why the API returned 429" })
        : "API Rate Limit Triage";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-fixture",
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      }));
    });
  });
  await new Promise<void>((resolve) => mockLlm.listen(0, "127.0.0.1", () => resolve()));
  const llmPort = (mockLlm.address() as { port: number }).port;

  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      {
        id: "local-oai",
        name: "Local OpenAI",
        runtime: "dsh",
        runtimes: ["dsh"],
        home: "homes/local-oai",
        access: { kind: "api-provider", provider: "ollama", endpoint: `http://127.0.0.1:${llmPort}/v1` },
        models: ["gpt-mini-fixture"],
      },
    ],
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

  const env = {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-view", email: "viewer@example.com" }));
    const w2Owner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(owner.helloReply.ok && viewer.helloReply.ok && w2Owner.helloReply.ok);

    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // Create a chat in w1 and discover its thread id.
    const sess = await ask(owner, "POST", "/sessions", { runtime: "dsh", profile: "local-oai", model: "gpt-mini-fixture", title: "Original Title" });
    assert.equal(sess.status, 200, sess.text);
    const threads = await ask(owner, "GET", "/threads");
    assert.equal(threads.status, 200, threads.text);
    const threadId = threads.json?.[0]?.id as number;
    assert.ok(typeof threadId === "number" && threadId > 0, threads.text);

    // 1. Viewer is refused 403 on both routes.
    assert.equal((await ask(viewer, "POST", `/threads/${threadId}/regenerate-title`, {})).status, 403);
    assert.equal((await ask(viewer, "POST", `/threads/${threadId}/selection-intent`, { selection: "429" })).status, 403);

    // 2. Unknown thread and foreign-workspace thread return 404; empty selection returns 400.
    assert.equal((await ask(owner, "POST", "/threads/999999/regenerate-title", {})).status, 404);
    assert.equal((await ask(owner, "POST", "/threads/not-a-num/selection-intent", { selection: "hi" })).status, 404);
    assert.equal((await ask(w2Owner, "POST", `/threads/${threadId}/regenerate-title`, {})).status, 404);
    assert.equal((await ask(owner, "POST", `/threads/${threadId}/selection-intent`, { selection: "   " })).status, 400);

    // 3. Empty conversation text -> 400 on regenerate-title; after seeding a message entry, it succeeds 200.
    const emptyRegen = await ask(owner, "POST", `/threads/${threadId}/regenerate-title`, {});
    assert.equal(emptyRegen.status, 400, emptyRegen.text);

    // Seed a deterministic person message entry directly in stillfail.db so regenerate-title has
    // conversation text without spawning a live agent turn.
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      db.prepare(`
        INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at)
        VALUES (?, 1, 'message', '1000.001', 'person', 'owner@example.com', 'Investigate HTTP 429 rate limit errors in API gateway', ?)
      `).run(threadId, Date.now());
    } finally {
      db.close();
    }

    const regen = await ask(owner, "POST", `/threads/${threadId}/regenerate-title`, {});
    assert.equal(regen.status, 200, regen.text);
    assert.equal(regen.json?.autoTitle, "API Rate Limit Triage", regen.text);

    const threadAfter = await ask(owner, "GET", `/threads/${threadId}`);
    assert.equal(threadAfter.status, 200, threadAfter.text);
    assert.equal(threadAfter.json?.autoTitle, "API Rate Limit Triage", threadAfter.text);

    // 4. Positive E2E: POST /threads/:id/selection-intent calls local mock LLM and returns inferred intent.
    const intent = await ask(owner, "POST", `/threads/${threadId}/selection-intent`, {
      selection: "HTTP 429 Too Many Requests",
      messageTs: "1000.001",
      author: "owner@example.com",
    });
    assert.equal(intent.status, 200, intent.text);
    assert.equal(receivedCalls.length, 2, `expected exactly 2 calls to mock LLM, got ${receivedCalls.length}`);
    assert.equal(receivedCalls[0]!.path, "/v1/chat/completions");
    assert.equal(receivedCalls[1]!.path, "/v1/chat/completions");
    assert.equal(intent.json?.intent, "Explain rate limit", intent.text);
    assert.equal(intent.json?.reply, "Explain why the API returned 429", intent.text);
    assert.equal(intent.json?.model, "gpt-mini-fixture", intent.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
    await new Promise<void>((resolve) => mockLlm.close(() => resolve()));
  }
});
