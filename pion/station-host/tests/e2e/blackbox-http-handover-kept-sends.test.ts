// Black-box HTTP member-door parity tests (Batch 5B): handover-kept-sends.test.ts
// (Idempotency-Key persistence in <data>/run/kept-sends.json across station restart/handover,
// duplicate-free retry replay, distinct-key write acceptance, and kept-sends survival when
// handover.json is oversized/corrupt) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

function messageRows(dataDir: string, threadId: number): number {
  const db = new DatabaseSync(join(dataDir, "stillfail.db"), { timeout: 5000 });
  try {
    return (db.prepare("SELECT COUNT(*) AS n FROM entries WHERE thread = ? AND kind = 'message' AND author_kind = 'person'").get(threadId) as { n: number }).n;
  } finally {
    db.close();
  }
}

test("blackbox HTTP: Idempotency-Key survives station restart in kept-sends.json even when handover.json is oversized", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Lab", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const env = {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  };

  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  let s1 = await launch(a.data, a.app, env);
  let s2: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    const port1 = await given("mesh listening #1", () => s1.meshPort(), s1.err);
    await given("online #1", () => readJson(join(a.data, "run", "presence.json"))?.online === true, s1.err);

    const c1 = await openAdminConn(ep, a.id, `127.0.0.1:${port1}`, signMemberJwt("w1", ep.id(), "member", { sub: "u-lin", email: "lin@example.com" }));
    assert.ok(c1.helloReply.ok);

    const created = await adminRaw(c1.conn, "POST", "/sessions", { "content-type": "application/json" }, Buffer.from(JSON.stringify({ runtime: "claude", profile: "cc" })));
    assert.equal(created.status, 200, created.body.toString());
    const threadId = JSON.parse(created.body.toString()).thread.id as number;
    const before = messageRows(a.data, threadId);

    const body1 = Buffer.from(JSON.stringify({ text: "only once across restart" }));
    const sent = await adminRaw(c1.conn, "POST", `/threads/${threadId}/messages`, {
      "content-type": "application/json",
      "idempotency-key": "retry-across-handover-1",
    }, body1);
    assert.equal(sent.status, 200, sent.body.toString());
    assert.equal(messageRows(a.data, threadId), before + 1);

    // Graceful shutdown persists kept-sends.json.
    await s1.stop();
    const keptPath = join(a.data, "run", "kept-sends.json");
    assert.equal(existsSync(keptPath), true, "kept-sends.json must be persisted on shutdown");
    const keptJson = readJson(keptPath);
    assert.ok(Array.isArray(keptJson?.keptSends) && keptJson.keptSends.some((k: any) => k.key === "retry-across-handover-1"), JSON.stringify(keptJson));

    // Corrupt/oversize handover.json to verify kept-sends.json stands independently.
    writeFileSync(join(a.data, "run", "handover.json"), "x".repeat(2 * 1024 * 1024));

    // Restart station on the same data directory.
    s2 = await launch(a.data, a.app, env);
    const port2 = await given("mesh listening #2", () => s2!.meshPort(), s2.err);
    await given("online #2", () => readJson(join(a.data, "run", "presence.json"))?.online === true, s2.err);

    const c2 = await openAdminConn(ep, a.id, `127.0.0.1:${port2}`, signMemberJwt("w1", ep.id(), "member", { sub: "u-lin", email: "lin@example.com" }));
    assert.ok(c2.helloReply.ok);

    // Retry with the same Idempotency-Key -> same status & body, no duplicate message row!
    const retry = await adminRaw(c2.conn, "POST", `/threads/${threadId}/messages`, {
      "content-type": "application/json",
      "idempotency-key": "retry-across-handover-1",
    }, body1);
    assert.equal(retry.status, sent.status, retry.body.toString());
    assert.deepEqual(retry.body, sent.body, "replayed answer must match original byte-for-byte");
    assert.equal(messageRows(a.data, threadId), before + 1, "message must not be written twice");

    // Different Idempotency-Key -> new message written!
    const other = await adminRaw(c2.conn, "POST", `/threads/${threadId}/messages`, {
      "content-type": "application/json",
      "idempotency-key": "retry-across-handover-2",
    }, Buffer.from(JSON.stringify({ text: "second distinct message" })));
    assert.equal(other.status, 200, other.body.toString());
    assert.equal(messageRows(a.data, threadId), before + 2, "distinct key must write a new message");
  } finally {
    await ep.close();
    await s1.stop().catch(() => {});
    if (s2) await s2.stop().catch(() => {});
  }
});
