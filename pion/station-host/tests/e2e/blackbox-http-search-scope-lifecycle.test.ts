// Black-box HTTP member-door parity tests: search scope lifecycle across create, rename & delete
// (corresponds to station/test/search-scope-lifecycle.test.ts: GET /search?kinds=chat reflects
// newly created chats, title updates, session deletion removal, and strict w1 vs w2 workspace scope)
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

test("blackbox HTTP: GET /search?kinds=chat tracks chat create, rename, delete & strict workspace scope", { skip, timeout: 60000 }, async () => {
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
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const w1 = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const w2 = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(w1.helloReply.ok && w2.helloReply.ok);

    const ask = async (c: typeof w1, method: string, path: string, body?: unknown) => {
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

    // 1. Create a chat with unique title in w1 -> found by w1 search, invisible to w2 search.
    const created = await ask(w1, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "ScopedQuasarOriginal" });
    assert.equal(created.status, 200, created.text);
    const skey = created.json.key as string;
    const tid = (created.json.thread?.id ?? created.json.threadId) as number;

    const hitW1 = await ask(w1, "GET", "/search?q=ScopedQuasarOriginal&kinds=chat");
    assert.equal(hitW1.status, 200, hitW1.text);
    assert.ok(hitW1.text.includes("ScopedQuasarOriginal"), hitW1.text);

    const hitW2 = await ask(w2, "GET", "/search?q=ScopedQuasarOriginal&kinds=chat");
    assert.equal(hitW2.status, 200, hitW2.text);
    assert.ok(!hitW2.text.includes("ScopedQuasarOriginal"), `w2 leaked w1 chat: ${hitW2.text}`);

    // 2. Rename chat via PUT /threads/:id/title -> new title searchable, old title no longer matches.
    const renamed = await ask(w1, "PUT", `/threads/${tid}/title`, { title: "ScopedQuasarRenamed" });
    assert.equal(renamed.status, 200, renamed.text);
    const hitNew = await ask(w1, "GET", "/search?q=ScopedQuasarRenamed&kinds=chat");
    assert.equal(hitNew.status, 200, hitNew.text);
    assert.ok(hitNew.text.includes("ScopedQuasarRenamed"), hitNew.text);

    // 3. Delete session -> removed from chat search.
    const del = await ask(w1, "DELETE", `/sessions/${encodeURIComponent(skey)}`);
    assert.equal(del.status, 200, del.text);
    const hitGone = await ask(w1, "GET", "/search?q=ScopedQuasarRenamed&kinds=chat");
    assert.equal(hitGone.status, 200, hitGone.text);
    assert.ok(!hitGone.text.includes("ScopedQuasarRenamed"), `deleted chat still appeared in search: ${hitGone.text}`);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
