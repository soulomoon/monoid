// Black-box HTTP member-door parity tests (Batch 10): threads CRUD, entries, letters, messages & title
// (corresponds to station/test/hub.test.ts: POST /threads, GET /threads, GET /threads/:id,
// GET /threads/:id/entries, GET /threads/:id/letters, POST /threads/:id/messages, PUT /threads/:id/title,
// viewer 403 RBAC & cross-workspace 404 isolation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /threads CRUD, /threads/:id/{entries,letters,messages,title} enforce RBAC, validation & workspace isolation", { skip, timeout: 60000 }, async () => {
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

    // 1. Create a session + thread in w1.
    const s = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Hub Thread" });
    assert.equal(s.status, 200, s.text);
    const tid = s.json.thread.id as number;

    // 2. GET /threads, /threads/:id, /threads/:id/entries, /threads/:id/letters succeed for w1 owner & viewer.
    assert.equal((await ask(homeOwner, "GET", "/threads")).status, 200);
    const tDetail = await ask(homeOwner, "GET", `/threads/${tid}`);
    assert.equal(tDetail.status, 200, tDetail.text);
    assert.equal((await ask(homeViewer, "GET", `/threads/${tid}`)).status, 200);
    assert.equal((await ask(homeOwner, "GET", `/threads/${tid}/entries`)).status, 200);
    assert.equal((await ask(homeOwner, "GET", `/threads/${tid}/letters`)).status, 200);

    // 3. PUT /threads/:id/title: viewer 403, invalid payload 400, owner updates title & persists.
    assert.equal((await ask(homeViewer, "PUT", `/threads/${tid}/title`, { title: "No" })).status, 403);
    assert.equal((await ask(homeOwner, "PUT", `/threads/${tid}/title`, "{bad")).status, 400);
    const renamed = await ask(homeOwner, "PUT", `/threads/${tid}/title`, { title: "Renamed Hub Thread" });
    assert.equal(renamed.status, 200, renamed.text);

    // 4. POST /threads/:id/messages: viewer 403, empty/bad body 400, valid message dispatches live agent turn & records reply in entries.
    assert.equal((await ask(homeViewer, "POST", `/threads/${tid}/messages`, { text: "hi" })).status, 403);
    assert.equal((await ask(homeOwner, "POST", `/threads/${tid}/messages`, "{bad")).status, 400);
    assert.equal((await ask(homeOwner, "POST", `/threads/${tid}/messages`, {})).status, 400);
    const posted = await ask(homeOwner, "POST", `/threads/${tid}/messages`, { text: "hello live hub turn" });
    assert.equal(posted.status, 200, posted.text);
    await given("live agent turn records user message and agent reply in entries", async () => {
      const e = await ask(homeOwner, "GET", `/threads/${tid}/entries`);
      const list = e.json?.entries ?? [];
      return e.status === 200 && e.text.includes("hello live hub turn") && list.some((x: any) => x.author_kind === "agent" || x.authorKind === "agent");
    }, station.err);
    const detailAfter = await ask(homeOwner, "GET", `/threads/${tid}`);
    assert.equal(detailAfter.status, 200, detailAfter.text);
    assert.equal(detailAfter.json?.thread?.title ?? detailAfter.json?.title, "Renamed Hub Thread", detailAfter.text);

    // 5. Cross-workspace isolation: w2 owner gets 404 on w1 thread reads & mutations.
    assert.equal((await ask(joinedOwner, "GET", `/threads/${tid}`)).status, 404);
    assert.equal((await ask(joinedOwner, "GET", `/threads/${tid}/entries`)).status, 404);
    assert.equal((await ask(joinedOwner, "GET", `/threads/${tid}/letters`)).status, 404);
    assert.equal((await ask(joinedOwner, "PUT", `/threads/${tid}/title`, { title: "Hijack" })).status, 404);
    assert.equal((await ask(joinedOwner, "POST", `/threads/${tid}/messages`, { text: "Hijack" })).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
