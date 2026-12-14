// Black-box HTTP member-door parity tests (Batch 9D): unlocked plain vault CRUD & isolation
// (corresponds to station/test/vault-personal-lock.test.ts: GET/PUT /vault/plain,
// GET /vault/plain/item, PUT /vault/plain/lasts, viewer 403 RBAC on writes, secret round-trip
// + deletion, and strict workspace isolation between w1 and w2) against `stillfail-station-pion`; and, without security
// mode, the members' roles GET /vault/boxes says (vault-personal-lock.test.ts "non-security mode personalVaultLock
// preserves member roles"), each admitted hello kept.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /vault/plain CRUD, /plain/item, /plain/lasts, RBAC & cross-workspace isolation", { skip, timeout: 60000 }, async () => {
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

    // 1. Viewer is refused 403 on PUT /vault/plain and PUT /vault/plain/lasts.
    assert.equal((await ask(homeViewer, "PUT", "/vault/plain", { id: "s1", name: "Test" })).status, 403);
    assert.equal((await ask(homeViewer, "PUT", "/vault/plain/lasts", { id: "s1" })).status, 403);

    // 2. GET /vault/plain initially empty for w1 and w2.
    const list0 = await ask(homeOwner, "GET", "/vault/plain");
    assert.equal(list0.status, 200, list0.text);
    assert.ok(Array.isArray(list0.json?.items), list0.text);
    assert.equal(list0.json.items.length, 0);

    // 3. PUT /vault/plain validates item id format (400 vault_invalid), enforces optimistic
    //    concurrency (wrong version -> 409 vault_conflict), then creates a secret item at
    //    version 0 in w1, visible in w1 GET /vault/plain & /plain/item, and hidden from w2.
    const badId = await ask(homeOwner, "PUT", "/vault/plain", {
      id: "not-a-ulid",
      version: 0,
      kind: "env",
      name: "Bad Id",
      fields: { K: "v" },
    });
    assert.equal(badId.status, 400, badId.text);
    assert.equal(badId.json?.code, "vault_invalid");

    const itemId = "i_01J00000000000000000000001";
    const badVer = await ask(homeOwner, "PUT", "/vault/plain", {
      id: itemId,
      version: 5,
      kind: "env",
      name: "Stripe Test",
      fields: { STRIPE_KEY: "sk_test_fixture_123" },
    });
    assert.equal(badVer.status, 409, badVer.text);
    assert.equal(badVer.json?.code, "vault_conflict");

    const nowSec = Math.floor(Date.now() / 1000);
    const put1 = await ask(homeOwner, "PUT", "/vault/plain", {
      id: itemId,
      version: 0,
      at: nowSec,
      kind: "token",
      name: "Stripe Test",
      notes: "",
      fields: { value: "sk_test_fixture_123" },
    });
    assert.equal(put1.status, 200, put1.text);

    const list1 = await ask(homeOwner, "GET", "/vault/plain");
    assert.equal(list1.status, 200, list1.text);
    assert.equal(list1.json.items.length, 1);
    assert.equal(list1.json.items[0].id, itemId);

    const item1 = await ask(homeOwner, "GET", `/vault/plain/item?id=${encodeURIComponent(itemId)}`);
    assert.equal(item1.status, 200, item1.text);
    assert.ok(item1.text.includes("sk_test_fixture_123"), item1.text);

    // Cross-workspace isolation: w2 sees 0 items and 404 on w1's item.
    const w2List = await ask(joinedOwner, "GET", "/vault/plain");
    assert.equal(w2List.status, 200, w2List.text);
    assert.equal(w2List.json.items.length, 0);
    assert.equal((await ask(joinedOwner, "GET", `/vault/plain/item?id=${encodeURIComponent(itemId)}`)).status, 404);

    // 4. Delete item via PUT /vault/plain { id, version: 1, at, deleted: true } -> tombstone recorded.
    const del = await ask(homeOwner, "PUT", "/vault/plain", { id: itemId, version: 1, at: nowSec + 1, deleted: true });
    assert.equal(del.status, 200, del.text);
    const list2 = await ask(homeOwner, "GET", "/vault/plain");
    assert.equal(list2.status, 200, list2.text);
    assert.equal(list2.json.items.length, 1);
    assert.equal(list2.json.items[0].deleted, true);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

test("blackbox HTTP: a workspace not in security mode: GET /vault/boxes says its members' roles as they came, a later hello's role over an older one, each workspace its own", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en" });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }] };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const eps: any[] = [];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const connect = async (ws: string, role: string, sub: string) => {
      const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
      eps.push(ep);
      const c = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt(ws, ep.id(), role, { sub, email: `${sub}@x.com` }));
      assert.ok(c.helloReply.ok, JSON.stringify(c.helloReply));
      return c;
    };
    const boxes = async (c: Awaited<ReturnType<typeof connect>>) => {
      const r = await adminRaw(c.conn, "GET", "/vault/boxes", { "stillfail-lang": "en" });
      const text = r.body.toString("utf8");
      assert.equal(r.status, 200, text);
      return JSON.parse(text);
    };
    const alice = await connect("w1", "owner", "alice");
    const bob = await connect("w1", "admin", "bob");
    const carol = await connect("w2", "owner", "carol");
    // (each hello kept before it is answered, as serve.ts `seenDevicesOf(cloud).saw` keeps it)
    const seen = await boxes(alice);
    assert.deepEqual(seen.boxes, []);
    assert.deepEqual(seen.roles, { alice: "owner", bob: "admin" });
    assert.deepEqual((await boxes(bob)).roles, { alice: "owner", bob: "admin" }, "bob reads the same members");
    assert.deepEqual(seen.chains ?? {}, {}, "no person's own log heard: none");
    assert.deepEqual((await boxes(carol)).roles, { carol: "owner" }, "another workspace's members are its own");
    // Bob comes again as a member: his newer role stands.
    await connect("w1", "member", "bob");
    assert.deepEqual((await boxes(alice)).roles, { alice: "owner", bob: "member" });
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
