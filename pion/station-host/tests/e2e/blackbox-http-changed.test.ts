// Black-box HTTP member-door parity tests (Batch 8B): /changed/* delta routes
// (POST /changed/chats, /changed/threads, /changed/sessions, /changed/shared:
// read-only viewer allowed via reads_posted exemption, missing/invalid held 400,
// `{ order, rows }` wire shape returning all rows for empty held, omitting unchanged rows
// when matching digests are supplied, re-sending stale digests, and joined-workspace isolation)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { digest } from "../../../../station/test/reference/digest.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: POST /changed/{chats,threads,sessions,shared} enforces validation, viewer reads_posted, delta digests & workspace scoping", { skip, timeout: 60000 }, async () => {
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
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeViewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

    const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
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

    // Create a session in w1 and another in w2.
    const s1 = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Alpha Home" });
    assert.equal(s1.status, 200, s1.text);
    const s2 = await ask(joinedOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Beta Joined" });
    assert.equal(s2.status, 200, s2.text);

    // 1. Validation: missing `held` or non-object `held` -> 400 (even for viewer, proving reads_posted bypassed 403!).
    for (const ep of ["/changed/chats", "/changed/threads", "/changed/sessions", "/changed/shared"]) {
      const bad = await ask(homeViewer, "POST", ep, { notHeld: {} });
      assert.equal(bad.status, 400, `${ep} missing held: ${bad.text}`);
    }

    // 2. POST /changed/sessions with empty held returns w1's session (and never w2's), in `{ order, rows }`.
    const sess1 = await ask(homeViewer, "POST", "/changed/sessions", { held: {} });
    assert.equal(sess1.status, 200, sess1.text);
    assert.deepEqual(sess1.json?.order, [s1.json.key]);
    assert.ok(Array.isArray(sess1.json?.rows) && sess1.json.rows.length === 1, sess1.text);
    assert.equal(sess1.json.rows[0].key, s1.json.key);
    assert.ok(!sess1.text.includes(s2.json.key), `w1 /changed/sessions leaked w2 session: ${sess1.text}`);
    const s1Digest = digest(sess1.json.rows[0]);

    // Re-asking with exact digest + a nonexistent ghost key: order still has s1.key, rows=[] (unchanged omitted).
    const sess2 = await ask(homeViewer, "POST", "/changed/sessions", {
      held: { [s1.json.key]: s1Digest, "ghost-key": "deadbeef" },
    });
    assert.equal(sess2.status, 200, sess2.text);
    assert.deepEqual(sess2.json?.order, [s1.json.key]);
    assert.deepEqual(sess2.json?.rows, []);

    // Re-asking with a stale digest returns the full row again.
    const sess3 = await ask(homeViewer, "POST", "/changed/sessions", {
      held: { [s1.json.key]: "stale-digest" },
    });
    assert.equal(sess3.status, 200, sess3.text);
    assert.equal(sess3.json?.rows?.length, 1);

    // 3. POST /changed/chats and POST /changed/threads for viewer work & isolate workspaces.
    const chats1 = await ask(homeViewer, "POST", "/changed/chats", { held: {} });
    assert.equal(chats1.status, 200, chats1.text);
    assert.ok(Array.isArray(chats1.json?.rows) && chats1.json.rows.length === 1, chats1.text);
    const chatId = String(chats1.json.rows[0].id);
    const chatDigest = digest(chats1.json.rows[0]);
    assert.ok(!chats1.text.includes("Beta Joined"), chats1.text);

    const chats2 = await ask(homeViewer, "POST", "/changed/chats", { held: { [chatId]: chatDigest } });
    assert.equal(chats2.status, 200, chats2.text);
    assert.deepEqual(chats2.json?.order, [chats1.json.rows[0].id]);
    assert.deepEqual(chats2.json?.rows, []);

    const threads1 = await ask(homeViewer, "POST", "/changed/threads", { held: {} });
    assert.equal(threads1.status, 200, threads1.text);
    assert.ok(Array.isArray(threads1.json?.rows) && threads1.json.rows.length === 1, threads1.text);

    // 4. POST /changed/shared succeeds 200, returns w1's row without leaking w2, and deduplicates by digest.
    const shared1 = await ask(homeViewer, "POST", "/changed/shared", { held: {} });
    assert.equal(shared1.status, 200, shared1.text);
    assert.ok(Array.isArray(shared1.json?.order), shared1.text);
    assert.ok(!shared1.text.includes(s2.json.key), `w1 /changed/shared leaked w2: ${shared1.text}`);
    assert.equal(shared1.json?.rows?.length, 1, shared1.text);
    const shRow = shared1.json.rows[0];
    const shKey = String(shRow.id ?? shRow.key);
    const shared2 = await ask(homeViewer, "POST", "/changed/shared", { held: { [shKey]: digest(shRow) } });
    assert.equal(shared2.status, 200, shared2.text);
    assert.deepEqual(shared2.json?.rows, []);

    // 5. Joined workspace sees only its own session in /changed/sessions.
    const jSess = await ask(joinedOwner, "POST", "/changed/sessions", { held: {} });
    assert.equal(jSess.status, 200, jSess.text);
    assert.deepEqual(jSess.json?.order, [s2.json.key]);
    assert.deepEqual(jSess.json.rows.map((x: any) => x.key), [s2.json.key]);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
