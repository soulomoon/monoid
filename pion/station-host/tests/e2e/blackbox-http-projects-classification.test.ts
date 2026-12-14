// Black-box HTTP member-door parity tests (Batch 9C): projects classification & info routes
// (corresponds to station/test/projects-classification.test.ts: GET/PUT /projects/info
// validation + persistence, PUT /threads/:id/classification project_locked + >3 tags validation,
// POST /projects/rename & /projects/merge, viewer 403 RBAC even with cached Idempotency-Key,
// and cross-workspace isolation) against `stillfail-station-pion`. The agent's side (project_manage, chat_configure,
// chat_post, chat_state) is called at the agents' door with each session's own token, as its agent would.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /projects/{info,rename,merge} & /threads/:id/classification enforce RBAC, validation, idempotency & workspace isolation", { skip, timeout: 60000 }, async () => {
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

    // 1. PUT /projects/info validation + persistence + idempotency key isolation against viewer.
    assert.equal((await ask(homeOwner, "PUT", "/projects/info", { note: "missing name" })).status, 400);
    assert.equal((await ask(homeOwner, "PUT", "/projects/info", { name: "Pion", refs: [123] })).status, 400);
    const idem = "idem-proj-info-1";
    const putOk = await ask(homeOwner, "PUT", "/projects/info", { name: "Pion", note: "the language", refs: ["https://example.test/pion"] }, { "idempotency-key": idem });
    assert.equal(putOk.status, 200, putOk.text);

    // Read-only viewer is refused 403 EVEN with the exact cached Idempotency-Key!
    const viewerReplay = await ask(homeViewer, "PUT", "/projects/info", { name: "Pion", note: "hijack" }, { "idempotency-key": idem });
    assert.equal(viewerReplay.status, 403, viewerReplay.text);

    // GET /projects/info returns Pion for w1 (and viewer can read), isolated from w2.
    const infoW1 = await ask(homeViewer, "GET", "/projects/info");
    assert.equal(infoW1.status, 200, infoW1.text);
    assert.ok(infoW1.text.includes("Pion"), infoW1.text);
    const infoW2 = await ask(joinedOwner, "GET", "/projects/info");
    assert.equal(infoW2.status, 200, infoW2.text);
    assert.ok(!infoW2.text.includes("the language"), `w2 leaked w1 project info: ${infoW2.text}`);

    // 2. Create a chat in w1 and classify it via PUT /threads/:id/classification.
    const s1 = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Classify Me" });
    assert.equal(s1.status, 200, s1.text);
    const tid = s1.json.thread.id as number;

    // >3 tags rejected 400; viewer rejected 403; w2 rejected 404.
    assert.equal((await ask(homeViewer, "PUT", `/threads/${tid}/classification`, { project: "Pion", tags: ["a"] })).status, 403);
    assert.equal((await ask(homeOwner, "PUT", `/threads/${tid}/classification`, { project: "Pion", tags: ["t1", "t2", "t3", "t4"] })).status, 400);
    assert.equal((await ask(joinedOwner, "PUT", `/threads/${tid}/classification`, { project: "Pion", tags: ["a"] })).status, 404);

    const clsOk = await ask(homeOwner, "PUT", `/threads/${tid}/classification`, { project: "Pion", tags: ["ui", "perf"] });
    assert.equal(clsOk.status, 200, clsOk.text);

    // 3. POST /projects/rename and POST /projects/merge: viewer 403, missing args 400, valid rename 200.
    assert.equal((await ask(homeViewer, "POST", "/projects/rename", { from: "Pion", to: "PionLang" })).status, 403);
    assert.equal((await ask(homeOwner, "POST", "/projects/rename", { from: "", to: "PionLang" })).status, 400);
    const ren = await ask(homeOwner, "POST", "/projects/rename", { from: "Pion", to: "PionLang" });
    assert.equal(ren.status, 200, ren.text);

    const infoAfter = await ask(homeOwner, "GET", "/projects/info");
    assert.equal(infoAfter.status, 200, infoAfter.text);
    assert.ok(infoAfter.text.includes("PionLang"), infoAfter.text);

    // Unknown proposal resolve returns 404.
    assert.equal((await ask(homeOwner, "POST", `/threads/${tid}/proposals/999/resolve`, { action: "dismiss" })).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }

  // Part 2: MCP chat_list project/offset/compact pagination, project_manage propose/reclassify/merge & thread/chats projection.
  {
    const { grantKeys: gk2, signMemberJwt: sign2 } = makeGrantKeysAndSigner();
    const a2 = stationDir({
      language: "en",
      profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    });
    const peers2 = [{ id: a2.id, name: "a", ips: [] as string[] }];
    const membership2 = { workspace: "w1", workspace_name: "Home", name: "a", peers: peers2, grant_keys: gk2, joined: [] };
    const p2 = await plane(() => ({ ...membership2, workspaces: [] }));
    mkdirSync(join(a2.data, "mesh"), { recursive: true });
    writeFileSync(join(a2.data, "mesh", "cloud.json"), JSON.stringify({ ...membership2, station: a2.id, origin: p2.origin, revocations: [] }));

    const env2 = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
    const ep2 = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
    const station2 = await launch(a2.data, a2.app, env2);
    try {
      const port2 = await given("mesh listening", () => station2.meshPort(), station2.err);
      await given("online", () => readJson(join(a2.data, "run", "presence.json"))?.online === true, station2.err);
      const mcpInfo = await given("mcp.json written", () => readJson(join(a2.data, "run", "mcp.json")), station2.err);
      const mcpUrl = `http://127.0.0.1:${mcpInfo.port}/mcp`;
      const owner = await openAdminConn(ep2, a2.id, `127.0.0.1:${port2}`, sign2("w1", ep2.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
      assert.ok(owner.helloReply.ok);
      const a = a2;

    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    assert.equal((await ask("PUT", "/projects/info", { name: "monoid", note: "core" })).status, 200);
    assert.equal((await ask("PUT", "/projects/info", { name: "merge-dst", note: "dest" })).status, 200);
    const sCaller = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Caller Chat" });
    const sNull = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Null Unclassified" });
    const sEmpty = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Empty Unclassified" });
    const sNamed = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Named Monoid" });
    assert.equal(sCaller.status, 200);
    assert.equal(sNull.status, 200);
    assert.equal(sEmpty.status, 200);
    assert.equal(sNamed.status, 200);
    const tidNull = sNull.json.thread.id as number;
    const tidEmpty = sEmpty.json.thread.id as number;
    const tidNamed = sNamed.json.thread.id as number;
    const callerKey = sCaller.json.key as string;
    const thNull = await ask("GET", `/threads/${tidNull}`);
    assert.equal(thNull.status, 200, thNull.text);
    const nullAddr = `${thNull.json.channel}/${thNull.json.threadTs}`;

    assert.equal((await ask("PUT", `/threads/${tidEmpty}/classification`, { project: "" })).status, 200);
    assert.equal((await ask("PUT", `/threads/${tidNamed}/classification`, { project: "monoid", tags: ["bug"] })).status, 200);

    // Fetch caller session MCP token.
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let token = "";
    try {
      token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(callerKey) as { token: string }).token;
    } finally {
      db.close();
    }
    const callMcp = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(mcpUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200, `${name} HTTP ${res.status}`);
      const json: any = await res.json();
      assert.ok(!json.error, `${name} JSON-RPC error: ${JSON.stringify(json)}`);
      return String(json.result?.content?.[0]?.text ?? "");
    };

    // 1. chat_list project="" unifies NULL and "", excludes "monoid", compact emits exact thread address.
    const unclass = await callMcp("chat_list", { project: "", compact: true, limit: 100 });
    assert.match(unclass, /Null Unclassified/);
    assert.match(unclass, /Empty Unclassified/);
    assert.doesNotMatch(unclass, /Named Monoid/);
    assert.ok(unclass.includes(nullAddr), `compact output must include thread address ${nullAddr}: ${unclass}`);

    // 2. chat_list project="monoid" returns only monoid chats with project & tags.
    const named = await callMcp("chat_list", { project: "monoid" });
    assert.match(named, /Named Monoid/);
    assert.match(named, /project: monoid/);
    assert.match(named, /tags: bug/);
    assert.doesNotMatch(named, /Null Unclassified/);

    // 3. offset pagination slices cleanly and reports next offset when more exist.
    const page1 = await callMcp("chat_list", { compact: true, limit: 2, offset: 0 });
    assert.match(page1, /next offset=2/);
    const page2 = await callMcp("chat_list", { compact: true, limit: 2, offset: 2 });
    assert.notEqual(page1, page2);
    const pageEnd = await callMcp("chat_list", { compact: true, limit: 10, offset: 2 });
    assert.doesNotMatch(pageEnd, /next offset=/);

    // 4. project_manage propose -> GET /threads/:id/entries surfaces pending proposal -> resolve confirm creates project.
    const propOut = await callMcp("project_manage", { action: "propose", args: { name: "ProposedProj", note: "new stream" } });
    assert.ok(propOut.includes("ProposedProj") || propOut.includes("proposed") || propOut.includes("ok"), propOut);
    const callerTid = sCaller.json.thread.id as number;
    const ent = await ask("GET", `/threads/${callerTid}/entries`);
    assert.equal(ent.status, 200, ent.text);
    const propEntry = ent.json?.entries?.find((e: any) => e.proposal?.name === "ProposedProj");
    assert.ok(propEntry, `expected proposal entry in GET /threads/:id/entries: ${ent.text}`);
    assert.equal(propEntry.proposal.status, "pending");

    const resolved = await ask("POST", `/threads/${callerTid}/proposals/${propEntry.n}/resolve`, { action: "accept" });
    assert.equal(resolved.status, 200, resolved.text);
    const infoAfterProp = await ask("GET", "/projects/info");
    assert.ok(infoAfterProp.text.includes("ProposedProj"), infoAfterProp.text);

    // 5. GET /threads/:id projects project, projectLocked=true & tags; POST /projects/merge merges monoid -> merge-dst.
    const thNamed = await ask("GET", `/threads/${tidNamed}`);
    assert.equal(thNamed.status, 200, thNamed.text);
    assert.equal(thNamed.json?.project, "monoid");
    assert.equal(thNamed.json?.projectLocked, true);
    assert.deepEqual(thNamed.json?.tags, ["bug"]);

    const merged = await ask("POST", "/projects/merge", { from: "monoid", to: "merge-dst" });
    assert.equal(merged.status, 200, merged.text);
    const thAfterMerge = await ask("GET", `/threads/${tidNamed}`);
    assert.equal(thAfterMerge.json?.project, "merge-dst");
    const chatsAfter = await ask("GET", "/chats");
    assert.equal(chatsAfter.status, 200, chatsAfter.text);
    assert.ok(chatsAfter.text.includes("merge-dst"), chatsAfter.text);
    } finally {
      await ep2.close();
      await station2.stop();
    }
  }
});

/// A station in workspace w1 with an owner, a member and a viewer at its member door, and the agents' door.
async function projectsStation(extraPath = "") {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const out = fresh("out");
  const station = await launch(a.data, a.app, { PATH: `${extraPath}${binOf("a-reply")}`, FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const eps = [
    await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" }),
    await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" }),
  ];
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  const at = `127.0.0.1:${port}`;
  const member = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "member", { sub: "u1", email: "ada@example.com" }));
  const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-ro", email: "ro@example.com" }));
  assert.ok(member.helloReply.ok && viewer.helloReply.ok);
  const ask = async (c: typeof member, method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...extra, ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  };
  const mcp = await given("mcp.json written", () => readJson(join(a.data, "run", "mcp.json")), station.err);
  const db = () => new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
  const all = (sql: string, ...params: (string | number)[]) => {
    const d = db();
    try { return d.prepare(sql).all(...params) as any[]; } finally { d.close(); }
  };
  /// A new chat of the member's: its thread, its address and its agent's tool calls (`call` answers the text, or
  /// throws with the tool's error).
  const chat = async (title: string) => {
    const made = await ask(member, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title });
    assert.equal(made.status, 200, made.text);
    const tid = Number(made.json.thread?.id ?? made.json.threadId);
    const th = await ask(member, "GET", `/threads/${tid}`);
    assert.equal(th.status, 200, th.text);
    const token = all("SELECT token FROM sessions WHERE key = ?", made.json.key)[0].token as string;
    const call = async (name: string, args: unknown) => {
      const res = await fetch(`http://127.0.0.1:${mcp.port}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      assert.equal(res.status, 200);
      const json: any = await res.json();
      if (json.error) throw new Error(String(json.error.message ?? JSON.stringify(json.error)));
      const text = String(json.result?.content?.[0]?.text ?? "");
      if (json.result?.isError) throw new Error(text);
      return text;
    };
    return { key: made.json.key as string, tid, to: `${th.json.channel}/${th.json.threadTs}`, call };
  };
  const pendingCards = (tid: number) => all("SELECT n FROM pending_cards WHERE thread = ? ORDER BY n", tid).map((r) => Number(r.n));
  const entry = (tid: number, n: number) => all("SELECT kind, card, options, proposal FROM entries WHERE thread = ? AND n = ?", tid, n)[0];
  const shownProposal = async (tid: number, n: number) => {
    const r = await ask(member, "GET", `/threads/${tid}/entries`);
    assert.equal(r.status, 200, r.text);
    return (r.json.entries as any[]).find((e) => e.n === n)?.proposal;
  };
  const stop = async () => {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  };
  return { a, out, station, ask, member, viewer, chat, all, pendingCards, entry, shownProposal, stop };
}

const options = (labels: string[]) => ({ type: "options", assignee: "ada@example.com", options: labels.map((label) => ({ label })) });
const lastN = (s: { all: (sql: string, ...p: (string | number)[]) => any[] }, tid: number) => Number(s.all("SELECT MAX(n) AS n FROM entries WHERE thread = ?", tid)[0].n);
/// The entry an agent's `chat_post` of `text` made: never the thread's last, which may be its agent's own words after a
/// person's message woke it.
const postedN = (s: { all: (sql: string, ...p: (string | number)[]) => any[] }, tid: number, text: string) => {
  const rows = s.all("SELECT n FROM entries WHERE thread = ? AND kind = 'message' AND text = ?", tid, text);
  assert.equal(rows.length, 1, `one entry says ${JSON.stringify(text)}`);
  return Number(rows[0].n);
};

test("blackbox HTTP: a project proposal beside an options card: never a pending card, left pending by a person's message, resolved once (accept / dismiss with and without markCross) with entries append-only", { skip, timeout: 90000 }, async () => {
  const s = await projectsStation();
  try {
    const c = await s.chat("Billing chat");
    // 1. An options card first: the pending card.
    await c.call("chat_post", { to: c.to, text: "Pick deployment strategy?", card: options(["Canary", "Full"]) });
    const optN = postedN(s, c.tid, "Pick deployment strategy?");
    assert.deepEqual(s.pendingCards(c.tid), [optN]);

    // 2. A proposal: the options card stays the pending card; the proposal is in neither pending table.
    const prop = JSON.parse(await c.call("project_manage", { action: "propose", args: { name: "monoid-billing", note: "Billing & invoices", refs: ["https://github.com/AFK-surf/billing"] } }));
    assert.equal(prop.proposed, true);
    assert.equal(prop.name, "monoid-billing");
    assert.match(prop.reminder, /need_human/);
    assert.deepEqual(s.pendingCards(c.tid), [optN]);
    assert.equal(s.all("SELECT COUNT(*) AS n FROM pending_system_cards WHERE thread = ?", c.tid)[0].n, 0);
    const propRow = s.entry(c.tid, prop.n);
    assert.equal(propRow.kind, "message");
    assert.equal(propRow.card, null);
    assert.equal(propRow.options, null);
    assert.equal(JSON.parse(propRow.proposal).name, "monoid-billing");
    assert.equal(JSON.parse(propRow.proposal).status, "pending");
    assert.equal((await s.shownProposal(c.tid, prop.n))?.status, "pending");

    // 3. A person's message closes the options card; the proposal stays pending.
    const said = await s.ask(s.member, "POST", `/threads/${c.tid}/messages`, { text: "Let's do Canary" });
    assert.ok(said.status < 300, said.text);
    await given("the options card closed", () => s.pendingCards(c.tid).length === 0, s.station.err);
    assert.equal((await s.shownProposal(c.tid, prop.n))?.status, "pending");

    // 4. Another proposal, then an options card: the card is pending, the proposal untouched.
    const prop2 = JSON.parse(await c.call("project_manage", { action: "propose", args: { name: "monoid-docs" } }));
    await c.call("chat_post", { to: c.to, text: "Ship now?", card: options(["Ship"]) });
    const opt2N = postedN(s, c.tid, "Ship now?");
    assert.deepEqual(s.pendingCards(c.tid), [opt2N]);

    // 5. Accepted: the project registered with its note and refs, the chat neither assigned nor locked; the stored
    // proposal unchanged, its outcome apart.
    const acc = await s.ask(s.member, "POST", `/threads/${c.tid}/proposals/${prop.n}/resolve`, { action: "accept", name: "billing-v2", note: "Billing & subscriptions", refs: ["tokyo:~/code/billing"] });
    assert.equal(acc.status, 200, acc.text);
    assert.equal(acc.json.alreadyResolved, false);
    assert.equal(acc.json.proposal.status, "accepted");
    assert.equal(acc.json.proposal.resolvedProject, "billing-v2");
    assert.equal(acc.json.thread.project, undefined);
    assert.equal(acc.json.thread.projectLocked, undefined);
    const info = (await s.ask(s.member, "GET", "/projects/info")).json;
    assert.equal(info.projects["billing-v2"]?.note, "Billing & subscriptions");
    assert.deepEqual(info.projects["billing-v2"]?.refs, ["tokyo:~/code/billing"]);
    assert.equal(JSON.parse(s.entry(c.tid, prop.n).proposal).status, "pending", "entries are append-only");
    assert.deepEqual(s.all("SELECT status, project FROM proposal_outcomes WHERE thread = ? AND n = ?", c.tid, prop.n).map((r) => ({ ...r })), [{ status: "accepted", project: "billing-v2" }]);
    assert.equal((await s.shownProposal(c.tid, prop.n))?.status, "accepted");

    // Resolved once: a dismiss after it is answered as already resolved, and stale accepts change nothing.
    const again = await s.ask(s.member, "POST", `/threads/${c.tid}/proposals/${prop.n}/resolve`, { action: "dismiss", markCross: true });
    assert.equal(again.status, 200, again.text);
    assert.equal(again.json.alreadyResolved, true);
    assert.equal(again.json.proposal.status, "accepted");
    assert.equal(again.json.thread.project, undefined);
    assert.equal((await s.ask(s.member, "POST", `/threads/${c.tid}/proposals/${prop.n}/resolve`, { action: "accept", name: "stale-other", note: "STALE-OVERWRITE" })).status, 200);
    assert.equal((await s.ask(s.member, "POST", `/threads/${c.tid}/proposals/${prop.n}/resolve`, { action: "accept", name: "billing-v2", note: "STALE-OVERWRITE-2" })).status, 200);
    const clean = (await s.ask(s.member, "GET", "/projects/info")).json;
    assert.equal(clean.projects["billing-v2"]?.note, "Billing & subscriptions");
    assert.equal(clean.projects["stale-other"], undefined);

    // 6. Dismissed without markCross in a chat with a project: no project in the outcome, the chat's left as it was.
    const d = await s.chat("Dismiss chat");
    s.all("UPDATE threads SET project = 'existing-p' WHERE id = ? RETURNING id", d.tid);
    const pd = JSON.parse(await d.call("project_manage", { action: "propose", args: { name: "ignore-me" } }));
    const plain = await s.ask(s.member, "POST", `/threads/${d.tid}/proposals/${pd.n}/resolve`, { action: "dismiss", markCross: false });
    assert.equal(plain.status, 200, plain.text);
    assert.equal(plain.json.proposal.status, "dismissed");
    assert.equal(plain.json.proposal.resolvedProject, undefined);
    assert.equal(plain.json.thread.project, "existing-p");
    assert.equal(plain.json.thread.projectLocked, undefined);
    const shownDis = await s.shownProposal(d.tid, pd.n);
    assert.equal(shownDis?.status, "dismissed");
    assert.equal(shownDis?.resolvedProject, undefined);
    assert.deepEqual(s.all("SELECT status, project FROM proposal_outcomes WHERE thread = ? AND n = ?", d.tid, pd.n).map((r) => ({ ...r })), [{ status: "dismissed", project: null }]);

    // 7. Dismissed with markCross: resolvedProject "", the chat neither put in an empty project nor locked; its agent
    // classifies it after; the options card still pending.
    const dis = await s.ask(s.member, "POST", `/threads/${c.tid}/proposals/${prop2.n}/resolve`, { action: "dismiss", markCross: true });
    assert.equal(dis.status, 200, dis.text);
    assert.equal(dis.json.proposal.status, "dismissed");
    assert.equal(dis.json.proposal.resolvedProject, "");
    assert.equal(dis.json.thread.project, undefined, "dismiss+markCross must not trap thread in empty project");
    assert.equal(dis.json.thread.projectLocked, undefined, "dismiss+markCross must not lock thread");
    const after = JSON.parse(await c.call("chat_configure", { project: "billing-v2" }));
    assert.equal(after.updated, true);
    assert.equal(after.project, "billing-v2");
    assert.deepEqual(s.pendingCards(c.tid), [opt2N]);
  } finally {
    await s.stop();
  }
});

test("blackbox HTTP: a viewer is refused proposal, classification and project writes (a member's cached Idempotency-Key too); keys are per workspace; PUT /projects/info refuses a whole map and wrong types; an accept with no note registers the project", { skip, timeout: 60000 }, async () => {
  const s = await projectsStation();
  try {
    const c = await s.chat("Alpha chat");
    const prop = JSON.parse(await c.call("project_manage", { action: "propose", args: { name: "alpha" } }));
    assert.equal((await s.ask(s.viewer, "POST", `/threads/${c.tid}/proposals/${prop.n}/resolve`, { action: "accept" })).status, 403);
    assert.equal((await s.ask(s.viewer, "PUT", `/threads/${c.tid}/classification`, { project: "alpha" })).status, 403);
    assert.equal((await s.ask(s.viewer, "PUT", "/projects/info", { name: "alpha", note: "nope" })).status, 403);
    assert.equal((await s.ask(s.viewer, "GET", "/projects/info")).status, 200);
    const ok = await s.ask(s.member, "PUT", "/projects/info", { name: "alpha", note: "v1" }, { "idempotency-key": "k-idem-1" });
    assert.equal(ok.status, 200, ok.text);
    assert.equal((await s.ask(s.viewer, "PUT", "/projects/info", { name: "alpha", note: "v1" }, { "idempotency-key": "k-idem-1" })).status, 403);
    assert.equal((await s.ask(s.member, "PUT", "/projects/info", { projects: { wipe: {} } })).status, 400);
    assert.equal((await s.ask(s.member, "PUT", "/projects/info", { name: "alpha", note: 123 })).status, 400);
    assert.equal((await s.ask(s.member, "PUT", "/projects/info", { name: "alpha", refs: [123] })).status, 400);
    assert.equal((await s.ask(s.member, "GET", "/projects/info")).json.projects.alpha?.note, "v1");
    // A proposal accepted with no note or refs still registers its project (the one PUT before kept as it was).
    const acc = await s.ask(s.member, "POST", `/threads/${c.tid}/proposals/${prop.n}/resolve`, { action: "accept" });
    assert.equal(acc.status, 200, acc.text);
    assert.ok("alpha" in (await s.ask(s.member, "GET", "/projects/info")).json.projects);
    const p2 = JSON.parse(await c.call("project_manage", { action: "propose", args: { name: "gamma-new" } }));
    assert.equal((await s.ask(s.member, "POST", `/threads/${c.tid}/proposals/${p2.n}/resolve`, { action: "accept" })).status, 200);
    assert.ok("gamma-new" in (await s.ask(s.member, "GET", "/projects/info")).json.projects);
  } finally {
    await s.stop();
  }
});

/// A Claude Code whose every turn makes the tool calls `$FAKE_OUT/calls` holds (one JSON-RPC body a line, in the turn),
/// keeps each answer a line in `$FAKE_OUT/answers`, and ends the turn all_done.
const CALLING_CLAUDE = `#!/bin/sh
sid=""; cfg=""
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id|--resume) sid="$2"; shift ;;
    --mcp-config) cfg="$2"; shift ;;
  esac
  shift
done
url=$(printf '%s' "$cfg" | /usr/bin/sed -n 's/.*"stillfail":{[^}]*"url":"\\([^"]*\\)".*/\\1/p')
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  printf '%s\\n' '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  while IFS= read -r call; do
    /usr/bin/curl -s -X POST "$url" -H 'content-type: application/json' -H "authorization: Bearer $STILLFAIL_MCP_TOKEN" -d "$call" >> "$FAKE_OUT/answers"
    printf '\\n' >> "$FAKE_OUT/answers"
  done < "$FAKE_OUT/calls"
  /usr/bin/curl -s -X POST "$url" -H 'content-type: application/json' -H "authorization: Bearer $STILLFAIL_MCP_TOKEN" -d '{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"chat_state","arguments":{"kind":"all_done","done":"checked"}}}' > /dev/null
  : > "$FAKE_OUT/turn-done"
  printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"ok"}'
done
`;

test("blackbox HTTP: need_human refuses about pointing to a proposal entry, by chat_state and chat_post, within a turn", { skip, timeout: 60000 }, async () => {
  const bin = fresh("calling");
  writeFileSync(join(bin, "claude"), CALLING_CLAUDE);
  chmodSync(join(bin, "claude"), 0o755);
  const s = await projectsStation(`${bin}:`);
  try {
    const c = await s.chat("Gamma chat");
    const prop = JSON.parse(await c.call("project_manage", { action: "propose", args: { name: "gamma" } }));
    const rpc = (id: number, name: string, args: unknown) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    writeFileSync(join(s.out, "calls"), [
      rpc(1, "chat_state", { kind: "need_human", need: "confirm project", about: prop.ts }),
      rpc(2, "chat_post", { to: c.to, text: "Waiting", kind: "need_human", need: "confirm project", about: prop.ts }),
    ].join("\n") + "\n");
    const sent = await s.ask(s.member, "POST", `/threads/${c.tid}/messages`, { text: "go on" });
    assert.ok(sent.status < 300, sent.text);
    await given("the turn made its calls", () => existsSync(join(s.out, "turn-done")), s.station.err);
    const answers = readFileSync(join(s.out, "answers"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(answers.length, 2, JSON.stringify(answers));
    for (const a of answers) {
      const words = String(a.error?.message ?? (a.result?.isError ? a.result.content?.[0]?.text : ""));
      assert.match(words, /project proposal is not a blocking question/, JSON.stringify(a));
    }
    assert.equal(s.all("SELECT COUNT(*) AS n FROM entries WHERE thread = ? AND text = 'Waiting'", c.tid)[0].n, 0, "the refused post is not kept");
  } finally {
    await s.stop();
  }
});

test("blackbox HTTP: chat_configure refuses unknown projects, more than 3 tags and commas, classifies silently (tags trimmed and deduped), never with a model, and never over a member's lock; project_manage has no create", { skip, timeout: 60000 }, async () => {
  const s = await projectsStation();
  try {
    const c = await s.chat("Locked chat");
    assert.equal((await s.ask(s.member, "PUT", "/projects/info", { name: "still.fail", note: "core" })).status, 200);
    await assert.rejects(() => c.call("chat_configure", { project: "brand-new-unknown" }), /unknown project/);
    await assert.rejects(() => c.call("project_manage", { action: "set_info", args: { name: "brand-new-unknown", note: "nope" } }), /unknown project/);
    await assert.rejects(() => c.call("chat_configure", { tags: ["a", "b", "c", "d"] }), /at most 3 tags/);
    await assert.rejects(() => c.call("chat_configure", { tags: ["bad,tag"] }), /control characters or commas/);
    // Silent: no entry posted.
    const before = lastN(s, c.tid);
    const res = JSON.parse(await c.call("chat_configure", { project: "still.fail", tags: ["bug", "  bug ", "ui", "extra1"] }));
    assert.equal(res.updated, true);
    assert.equal(res.project, "still.fail");
    assert.deepEqual(res.tags, ["bug", "ui", "extra1"]);
    assert.equal(lastN(s, c.tid), before, "project/tags are silent");
    await assert.rejects(() => c.call("chat_configure", { chat: c.to, model: "claude-opus-5-5", project: "still.fail" }), /cannot be combined/);
    // A member locks it: the agent changes neither its project nor its tags.
    const lock = await s.ask(s.member, "PUT", `/threads/${c.tid}/classification`, { project: "locked-proj", tags: ["core"] });
    assert.equal(lock.status, 200, lock.text);
    assert.equal(s.all("SELECT project_locked FROM threads WHERE id = ?", c.tid)[0].project_locked, 1);
    await assert.rejects(() => c.call("chat_configure", { chat: c.to, project: "still.fail" }), /locked by a member/);
    await assert.rejects(() => c.call("chat_configure", { chat: c.to, tags_add: ["urgent"] }), /locked by a member/);
    const inspected = JSON.parse(await c.call("chat_configure", { chat: c.to }));
    assert.equal(inspected.project, "locked-proj");
    assert.equal(inspected.project_locked, true);
    assert.deepEqual(inspected.tags, ["core"]);
    await assert.rejects(() => c.call("project_manage", { action: "create", args: { name: "nope" } }), /use action "propose"/);
  } finally {
    await s.stop();
  }
});
