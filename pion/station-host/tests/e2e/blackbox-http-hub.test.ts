// Black-box HTTP member-door parity tests (Batch 10): threads CRUD, entries, letters, messages & title
// (corresponds to station/test/hub.test.ts: POST /threads, GET /threads, GET /threads/:id,
// GET /threads/:id/entries, GET /threads/:id/letters, POST /threads/:id/messages, PUT /threads/:id/title,
// viewer 403 RBAC & cross-workspace 404 isolation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

// hub.ts `deliver`: a thread's `-stop` / `-compact` is no message for the agent. A turn under way is stopped by `-stop`
// (it ends aborted, the agent never given the words, the message taken as delivered); with nothing under way `-compact`
// starts no `message` turn. The fake Claude Code here holds a turn it is given open (`HOLD`) until it is asked to
// interrupt it, and keeps every line it is given, a prompt's or a steer's.
test("blackbox: a thread's -stop stops the turn under way and -compact starts no message turn, neither given to the agent", { skip, timeout: 120000 }, async () => {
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
  const bin = binOf("a-reply");
  writeFileSync(join(bin, "claude"), `#!/bin/sh
sid=""
while [ $# -gt 0 ]; do
  case "$1" in --session-id|--resume) sid="$2"; shift ;; esac
  shift
done
while IFS= read -r line; do
  printf '%s\\n' "$line" >> "$FAKE_OUT/given"
  # (asked to interrupt: the turn ends with an error result, as Claude Code ends one: hub-actions.test.ts)
  case "$line" in *'"subtype":"interrupt"'*) printf '{"type":"result","subtype":"error_during_execution","is_error":true,"duration_ms":1,"num_turns":1,"session_id":"%s"}\\n' "$sid"; continue ;; esac
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  printf '{"type":"system","subtype":"init","session_id":"%s","model":"default","tools":[],"mcp_servers":[]}\\n' "$sid"
  case "$line" in *HOLD*) continue ;; esac
  printf '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"%s","result":"ok"}\\n' "$sid"
done
`);
  chmodSync(join(bin, "claude"), 0o755);
  const station = await launch(a.data, a.app, { PATH: bin, FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const ep = await loadAddon([process.env.STILLFAIL_MESH_NATIVE!]).bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const db = () => new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
  const rows = <T>(sql: string, ...args: (string | number)[]): T[] => { const d = db(); try { return d.prepare(sql).all(...args) as T[]; } finally { d.close(); } };
  const given_ = () => (existsSync(join(out, "given")) ? readFileSync(join(out, "given"), "utf8") : "");
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const made = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Commands" });
    assert.equal(made.status, 200, made.text);
    const key = made.json.key as string;
    const tid = rows<{ thread: number }>("SELECT thread FROM thread_sessions WHERE session = ? ORDER BY thread LIMIT 1", key)[0]!.thread;
    const say = async (text: string) => {
      const r = await ask("POST", `/threads/${tid}/messages`, { text });
      assert.equal(r.status, 200, r.text);
      return given("its entry", () => rows<{ n: number }>("SELECT n FROM entries WHERE thread = ? AND text = ? ORDER BY n DESC LIMIT 1", tid, text)[0]?.n, station.err);
    };
    const delivered = (n: number) => rows<{ at: number | null }>("SELECT delivered_at AS at FROM deliveries WHERE session = ? AND thread = ? AND n = ?", key, tid, n)[0]?.at != null;
    const turns = () => rows<{ id: string; kind: string; outcome: string | null; ended_at: number | null }>("SELECT id, kind, outcome, ended_at FROM turns WHERE session_key = ? ORDER BY started_at, rowid", key);

    // A turn under way, held open.
    await say("HOLD this turn");
    await given("the turn under way", () => given_().includes("HOLD this turn") && turns().some((t) => t.kind === "message" && t.ended_at == null), station.err);
    // -stop: the turn ends aborted; the words never reach the agent; the message taken as delivered.
    const held = turns().find((t) => t.kind === "message" && t.ended_at == null)!;
    const stopN = await say("-stop");
    await given("the turn stopped", () => turns().find((t) => t.id === held.id && t.ended_at != null), station.err);
    assert.equal(turns().find((t) => t.id === held.id)!.outcome, "aborted", JSON.stringify(turns()));
    assert.ok(delivered(stopN), "the -stop taken as delivered");
    assert.ok(!given_().includes("-stop"), `the agent was never given -stop: ${given_()}`);

    // -compact with nothing under way: taken as delivered, no message turn begun, the agent given no such words.
    const before = turns().filter((t) => t.kind === "message").length;
    const compactN = await say("-compact");
    await given("the -compact taken", () => delivered(compactN), station.err);
    await given("nothing under way", () => turns().every((t) => t.ended_at != null), station.err);
    assert.equal(turns().filter((t) => t.kind === "message").length, before, `no message turn: ${JSON.stringify(turns())}`);
    assert.ok(!given_().includes("-compact"), `the agent was never given -compact: ${given_()}`);
  } finally {
    await ep.close();
    await station.stop();
  }
});
