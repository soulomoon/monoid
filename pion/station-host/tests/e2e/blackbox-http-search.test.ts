// Black-box HTTP member-door parity tests (Batch 10): search & search settings routes
// (corresponds to station/test/search.test.ts: GET /search query execution, empty query handling,
// PUT /search/settings RBAC & validation, and cross-workspace result isolation)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: GET /search & PUT /search/settings enforce RBAC, validation & cross-workspace isolation", { skip, timeout: 60000 }, async () => {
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
  const eps = [await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeMember = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-m1", email: "m1@example.com" }));
    const homeViewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w2", eps[3]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeMember.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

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

    // Create a uniquely named session in w1 and verify w1 search hits it while w2 sees zero hits.
    const s = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "UniqueZephyrToken99" });
    assert.equal(s.status, 200, s.text);
    const sKey = s.json.key as string;
    const sTid = s.json.thread.id as number;
    const postMsg = await ask(homeOwner, "POST", `/threads/${sTid}/messages`, { text: "UniqueZephyrToken99 payload in w1" });
    assert.equal(postMsg.status, 200, postMsg.text);

    // 1. GET /search with query hits the w1 session/chat for owner & viewer; w2 gets zero hits (true isolation).
    await given("w1 search indexes UniqueZephyrToken99", async () => {
      const r = await ask(homeOwner, "GET", "/search?q=UniqueZephyrToken99");
      return r.status === 200 && (r.text.includes(sKey) || r.text.includes("UniqueZephyrToken99"));
    }, station.err);
    const q1 = await ask(homeOwner, "GET", "/search?q=UniqueZephyrToken99");
    assert.equal(q1.status, 200, q1.text);
    assert.ok(q1.text.includes(sKey) || q1.text.includes("UniqueZephyrToken99"), `w1 owner must hit w1 chat: ${q1.text}`);
    const qV = await ask(homeViewer, "GET", "/search?q=UniqueZephyrToken99");
    assert.equal(qV.status, 200, qV.text);
    assert.ok(qV.text.includes(sKey) || qV.text.includes("UniqueZephyrToken99"), `w1 viewer must hit w1 chat: ${qV.text}`);
    const q2 = await ask(joinedOwner, "GET", "/search?q=UniqueZephyrToken99");
    assert.equal(q2.status, 200, q2.text);
    assert.equal(q2.text.includes("UniqueZephyrToken99"), false, `w2 search must not leak w1 title: ${q2.text}`);
    assert.equal(q2.text.includes(sKey), false, `w2 search must not leak w1 session key: ${q2.text}`);

    // Missing query returns exact 400 with error message (never 500).
    const qEmpty = await ask(homeOwner, "GET", "/search");
    assert.equal(qEmpty.status, 400, qEmpty.text);
    assert.equal(qEmpty.json?.error, "search requires a query", qEmpty.text);

    // 2. PUT /search/settings: viewer & member refused 403; bad JSON / invalid personal -> 400; owner toggle persists.
    assert.equal((await ask(homeViewer, "PUT", "/search/settings", { personal: false })).status, 403);
    assert.equal((await ask(homeMember, "PUT", "/search/settings", { personal: false })).status, 403);
    assert.equal((await ask(homeOwner, "PUT", "/search/settings", "{bad")).status, 400);
    assert.equal((await ask(homeOwner, "PUT", "/search/settings", { personal: "nope" })).status, 400);
    const setOff = await ask(homeOwner, "PUT", "/search/settings", { personal: false });
    assert.equal(setOff.status, 200, setOff.text);
    const setOn = await ask(homeOwner, "PUT", "/search/settings", { personal: true });
    assert.equal(setOn.status, 200, setOn.text);

    // 3. Incremental search updates: edit title -> searchable under new title; post message -> searchable via MCP `search` too.
    assert.equal((await ask(homeOwner, "PUT", `/threads/${sTid}/title`, { title: "UpdatedZephyrTitle88" })).status, 200);
    await given("renamed title indexed", async () => {
      const r = await ask(homeOwner, "GET", "/search?q=UpdatedZephyrTitle88&kinds=chat");
      return r.status === 200 && r.text.includes("UpdatedZephyrTitle88");
    }, station.err);

    // 4. Concurrent search burst returns consistent bounded hits without interference.
    const burst = await Promise.all([
      ask(homeOwner, "GET", "/search?q=UniqueZephyrToken99&kinds=message&limit=5"),
      ask(homeOwner, "GET", "/search?q=UpdatedZephyrTitle88&kinds=chat&limit=5"),
      ask(homeViewer, "GET", "/search?q=UniqueZephyrToken99&kinds=message&limit=5"),
    ]);
    for (const r of burst) assert.equal(r.status, 200, r.text);
    assert.ok(burst[0]!.text.includes("UniqueZephyrToken99"));
    assert.ok(burst[1]!.text.includes("UpdatedZephyrTitle88"));
    assert.ok(burst[2]!.text.includes("UniqueZephyrToken99"));
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }

  // Part 2: Two-station mesh MCP search fanout across peer stations.
  {
    const { grantKeys: gk2, signMemberJwt: sign2 } = makeGrantKeysAndSigner();
    const a2 = stationDir({
      language: "en",
      profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    });
    const b2 = stationDir({
      language: "en",
      profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    });
    let portA = 0;
    let portB = 0;
    const peersOf = () => [
      { id: a2.id, name: "alpha", ips: portA ? [`127.0.0.1:${portA}`] : [] },
      { id: b2.id, name: "beta", ips: portB ? [`127.0.0.1:${portB}`] : [] },
    ];
    const membership2 = (name: string) => ({
      workspace: "w1",
      workspace_name: "Home",
      name,
      peers: peersOf(),
      grant_keys: gk2,
      joined: [],
    });
    const p2 = await plane((id) => ({ ...membership2(id === a2.id ? "alpha" : "beta"), workspaces: [] }));
    for (const [st, name] of [[a2, "alpha"], [b2, "beta"]] as const) {
      mkdirSync(join(st.data, "mesh"), { recursive: true });
      writeFileSync(join(st.data, "mesh", "cloud.json"), JSON.stringify({ ...membership2(name), station: st.id, origin: p2.origin, revocations: [] }));
    }

    const bin = binOf("search-fanout");
    const stA = await launch(a2.data, a2.app, { PATH: bin, FAKE_OUT: fresh("out-a"), FAKE_STATION: "alpha", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
    const stB = await launch(b2.data, b2.app, { PATH: bin, FAKE_OUT: fresh("out-b"), FAKE_STATION: "beta", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
    const epA = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
    const epB = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
    const a = a2;
    const b = b2;
    const signMemberJwt = sign2;
    try {
    portA = await given("mesh A listening", () => stA.meshPort(), stA.err);
    portB = await given("mesh B listening", () => stB.meshPort(), stB.err);
    await given("A online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, stA.err);
    await given("B online", () => readJson(join(b.data, "run", "presence.json"))?.online === true, stB.err);
    // A station learns where the other listens only from the plane's state, sent as its presence socket opens: one
    // opened before the ports were read says none, and two stations knowing no address of each other never connect.
    // Tell both again and wait until each keeps the other's address.
    p2.push();
    const sees = (st: typeof a, peer: typeof a, port: number) => {
      const entry = readJson(join(st.data, "mesh", "cloud.json"))?.peers?.find((x: any) => x?.id === peer.id);
      return Array.isArray(entry?.ips) && entry.ips.includes(`127.0.0.1:${port}`);
    };
    await given("A sees B's address", () => sees(a, b, portB), stA.err);
    await given("B sees A's address", () => sees(b, a, portA), stB.err);
    const mcpA = await given("mcp A", () => readJson(join(a.data, "run", "mcp.json")), stA.err);

    const ownerA = await openAdminConn(epA, a.id, `127.0.0.1:${portA}`, signMemberJwt("w1", epA.id(), "owner", { sub: "u-1", email: "o@example.com" }));
    const ownerB = await openAdminConn(epB, b.id, `127.0.0.1:${portB}`, signMemberJwt("w1", epB.id(), "owner", { sub: "u-1", email: "o@example.com" }));
    assert.ok(ownerA.helloReply.ok && ownerB.helloReply.ok);

    const ask = async (c: typeof ownerA, method: string, path: string, body?: unknown) => {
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

    const sA = await ask(ownerA, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "AlphaLocalChat" });
    const sB = await ask(ownerB, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "BetaRemoteNeedle77" });
    assert.equal(sA.status, 200, sA.text);
    assert.equal(sB.status, 200, sB.text);
    const tidA = sA.json.thread.id as number;
    const tidB = sB.json.thread.id as number;
    assert.equal((await ask(ownerA, "POST", `/threads/${tidA}/messages`, { text: "BetaRemoteNeedle77 alpha local hit" })).status, 200);
    assert.equal((await ask(ownerB, "POST", `/threads/${tidB}/messages`, { text: "BetaRemoteNeedle77 message body one BetaExclusiveOnly99" })).status, 200);
    assert.equal((await ask(ownerB, "POST", `/threads/${tidB}/messages`, { text: "BetaRemoteNeedle77 message body two" })).status, 200);

    // Seed a remote-only skill with an extra file on station B (absent on station A) to verify MCP `skill_read` forwarding.
    const skillDirB = join(b.data, "agent", "skills", "remote-demo");
    mkdirSync(skillDirB, { recursive: true });
    writeFileSync(join(skillDirB, "SKILL.md"), "---\nname: remote-demo\ndescription: remote skill\n---\nRemote root body\n");
    writeFileSync(join(skillDirB, "extra.md"), "REMOTE_SKILL_EXTRA_PAYLOAD_42\n");

    const dbA = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let tokenA = "";
    try {
      tokenA = (dbA.prepare("SELECT token FROM sessions WHERE key = ?").get(sA.json.key as string) as { token: string }).token;
    } finally {
      dbA.close();
    }

    const mcpCall = async (id: number, name: string, args: Record<string, unknown>) => {
      const res = await fetch(`http://127.0.0.1:${mcpA.port}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${tokenA}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
      });
      const json: any = await res.json();
      return { status: res.status, isError: Boolean(json.result?.isError), text: String(json.result?.content?.[0]?.text ?? "") };
    };

    // Call undirected MCP `search` on station A and verify peer fanout returns station B's remote-only unique body
    // (in beta's section: the answer's first line repeats the query).
    await given("cross-station undirected search fanout finds BetaExclusiveOnly99", async () => {
      const r = await mcpCall(1, "search", { query: "BetaExclusiveOnly99", kinds: ["chat", "message"] });
      const at = r.text.indexOf("\n## beta\n");
      const beta = at < 0 ? "" : r.text.slice(at + 1).split("\n## ")[0]!;
      return r.status === 200 && !r.isError && beta.includes("BetaExclusiveOnly99");
    }, () => `A:\n${stA.err()}\nB:\n${stB.err()}`);

    // Verify top-level MCP `tools/call` search delivers station, kinds, limit, and query end-to-end:
    // targeting `station: "beta"`, `kinds: ["message"]`, `limit: 1` returns only beta's message (excludes alpha local hit, caps at 1, and excludes chat-only group).
    const targetedMsg = await mcpCall(2, "search", {
      query: "BetaRemoteNeedle77",
      kinds: ["message"],
      limit: 1,
      station: "beta",
    });
    assert.equal(targetedMsg.status, 200);
    assert.equal(targetedMsg.isError, false, targetedMsg.text);
    assert.ok(targetedMsg.text.includes("BetaRemoteNeedle77 message body"), `expected beta message hit: ${targetedMsg.text}`);
    assert.ok(!targetedMsg.text.includes("alpha local hit"), `station="beta" must exclude alpha local hit: ${targetedMsg.text}`);
    assert.ok(
      !(targetedMsg.text.includes("message body one") && targetedMsg.text.includes("message body two")),
      `limit=1 must cap message hits to 1: ${targetedMsg.text}`,
    );

    // Verify `kinds: ["chat"]` on `station: "beta"` returns the chat title hit and excludes message bodies.
    const targetedChat = await mcpCall(4, "search", {
      query: "BetaRemoteNeedle77",
      kinds: ["chat"],
      limit: 5,
      station: "beta",
    });
    assert.equal(targetedChat.status, 200);
    assert.equal(targetedChat.isError, false, targetedChat.text);
    assert.ok(targetedChat.text.includes("BetaRemoteNeedle77"), `expected beta chat hit: ${targetedChat.text}`);
    assert.ok(!targetedChat.text.includes("message body one") && !targetedChat.text.includes("message body two"), `kinds=["chat"] must exclude message bodies: ${targetedChat.text}`);

    // Verify top-level MCP `tools/call` skill_read delivers name, file, and station end-to-end to remote station B.
    const remoteSkill = await mcpCall(3, "skill_read", {
      name: "remote-demo",
      file: "extra.md",
      station: "beta",
    });
    assert.equal(remoteSkill.status, 200);
    assert.equal(remoteSkill.isError, false, remoteSkill.text);
    assert.ok(remoteSkill.text.includes("REMOTE_SKILL_EXTRA_PAYLOAD_42"), `expected remote skill file content: ${remoteSkill.text}`);
    } finally {
      await Promise.all([epA.close(), epB.close()]);
      await Promise.all([stA.stop(), stB.stop()]);
    }
  }
});
