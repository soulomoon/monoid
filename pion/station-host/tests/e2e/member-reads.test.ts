// What a member reads and writes over the member door of a station in two workspaces (api/admin.ts, mesh/served.ts):
// on a fresh store, a chat made over the door reads back whole (`/sessions/:key`, `/threads/:id`, `/chats`); a job,
// a chat or a thread of the other workspace is none for them, its log too; `GET /status` names their workspace and
// counts its connects alone; a keyed write is answered once, two of it at once too, and every answer says the station
// does so (`stillfail-idempotent`, with its build: admin.ts `handle`). A store another writer held as the station
// opened has its read indexes made once it can be. Under scripts/native.ts run (mesh runner), as
// overview-workspaces.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

/// A request over the member door, its head's headers too.
async function ask(conn: Connection, method: string, path: string, headers: Record<string, string> = {}, body?: unknown) {
  const stream = await conn.openBi();
  const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
  await writeLine(stream, { method, path: "/admin/api" + path, headers: bytes ? { "content-type": "application/json", ...headers } : headers });
  if (bytes) await stream.write(bytes);
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  const text = (await reader.rest()).toString("utf8");
  return { status: head.status as number, headers: (head.headers ?? {}) as Record<string, string>, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

test("a member reads their own workspace's chats, jobs and status on a fresh store, none of the other's; a keyed write is answered once", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    connects: [
      { id: "s1", kind: "slack", enabled: true, bind: { runtime: "claude", profile: "p" }, slack: { appToken: "xapp-1-fixture", botToken: "xoxb-fixture" } },
      { id: "f2", workspace: "w2", kind: "feishu", enabled: false, bind: { runtime: "claude", profile: "p" }, feishu: { appId: "cli_fixture", appSecret: "fixture" } },
      { id: "f3", workspace: "w2", kind: "feishu", enabled: true, bind: { runtime: "claude", profile: "p" }, feishu: { appId: "cli_other", appSecret: "fixture" } },
    ],
  });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], grant_keys: grantKeys, joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], revocations: [] }] };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: binOf("r-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_SLACK_API: "http://127.0.0.1:9" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const [homeEp, joinedEp] = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const home = (await openAdminConn(homeEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", homeEp.id()))).conn;
    const joined = (await openAdminConn(joinedEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w2", joinedEp.id(), "member"))).conn;

    // A chat made over the door on a store that never had one reads back whole.
    const made = await ask(home, "POST", "/sessions", {}, { runtime: "claude", profile: "p", title: "Home chat" });
    assert.equal(made.status, 200, made.text);
    const key = made.json.key as string;
    const thread = made.json.thread.id as number;
    for (const path of [`/sessions/${encodeURIComponent(key)}`, `/threads/${thread}`, "/chats"]) {
      const r = await ask(home, "GET", path);
      assert.equal(r.status, 200, `${path}: ${r.text}`);
    }
    assert.ok((await ask(home, "GET", "/chats")).text.includes("Home chat"), "the chat listed for its workspace");
    assert.ok(!(await ask(joined, "GET", "/chats")).text.includes("Home chat"), "and not for the other's");

    // A job of the home's chat: read by the home's member, none for the other workspace's, its log neither.
    // (the station writes beside it: waited for, as every writer of the store waits for another, store.ts)
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    db.prepare("INSERT INTO jobs (id, session_key, name, command, cwd, token, state, started_at, log) VALUES ('job-home', ?, 'build', 'true', '/tmp', 'tok-home', 'exited', ?, '/tmp/none.log')").run(key, Date.now());
    db.close();
    assert.notEqual((await ask(home, "GET", "/jobs/job-home")).status, 404, "the home's member reads its job");
    for (const path of ["/jobs/job-home", "/jobs/job-home/log", `/sessions/${encodeURIComponent(key)}`, `/threads/${thread}`]) {
      const r = await ask(joined, "GET", path);
      assert.equal(r.status, 404, `another workspace's ${path} is none for them: ${r.text}`);
    }
    const written = await ask(joined, "POST", `/threads/${thread}/messages`, { "idempotency-key": "x1" }, { text: "not theirs" });
    assert.equal(written.status, 404, `another workspace's thread takes no message: ${written.text}`);
    // Another station's task here for a chat of the joined workspace (no session of it here: rows.ts `seesMissing`):
    // its job and log are the joined workspace's member's, none for the home's.
    const logFile = join(a.data, "remote-task.log");
    writeFileSync(logFile, "remote log line\n");
    const jdb = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    jdb.prepare("INSERT INTO jobs (id, session_key, name, command, cwd, token, state, started_at, log) VALUES ('job-remote', 'remote:w2:st-x:s1', 'task', 'true', '/tmp', 'tok-remote', 'exited', ?, ?)").run(Date.now(), logFile);
    jdb.close();
    const rj = await ask(joined, "GET", "/jobs/job-remote");
    assert.equal(rj.status, 200, rj.text);
    const rl = await ask(joined, "GET", "/jobs/job-remote/log");
    assert.equal(rl.status, 200, rl.text);
    assert.ok(rl.text.includes("remote log line"), rl.text);
    for (const path of ["/jobs/job-remote", "/jobs/job-remote/log"]) assert.equal((await ask(home, "GET", path)).status, 404, `the joined workspace's task is none for the home's: ${path}`);

    // Each member's status: their workspace's name and connects alone.
    const sh = await ask(home, "GET", "/status");
    const sj = await ask(joined, "GET", "/status");
    assert.equal(sh.status, 200, sh.text);
    assert.equal(sj.status, 200, sj.text);
    assert.deepEqual([sh.json.workspace, sh.json.workspaceName, sh.json.edge.connects.enabledInConfig, sh.json.edge.connects.total], ["w1", "Home", 1, 1], sh.text);
    assert.deepEqual([sj.json.workspace, sj.json.workspaceName, sj.json.edge.connects.enabledInConfig, sj.json.edge.connects.total], ["w2", "Joined", 1, 2], sj.text);

    // A keyed write answered once, and said to be; a read and a route that keeps no key say nothing of it.
    const first = await ask(home, "POST", `/threads/${thread}/messages`, { "idempotency-key": "k1" }, { text: "once" });
    const again = await ask(home, "POST", `/threads/${thread}/messages`, { "idempotency-key": "k1" }, { text: "once" });
    assert.equal(first.status, 200, first.text);
    assert.equal(again.text, first.text, "the retry gets the first answer");
    assert.equal(first.headers["stillfail-idempotent"], "1", JSON.stringify(first.headers));
    assert.equal(again.headers["stillfail-idempotent"], "1");
    // (said with the station's build, or a core takes it for a station from before builds were said: oldest.ts)
    assert.match(first.headers["stillfail-build"] ?? "", /^0\.\d+\.\d+$/, JSON.stringify(first.headers));
    const rows = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const n = (rows.prepare("SELECT COUNT(*) AS c FROM entries WHERE thread = ? AND text = 'once'").get(thread) as { c: number }).c;
    rows.close();
    assert.equal(n, 1, "written once");
    const kept = readJson(join(a.data, "run", "kept-sends.json")).keptSends;
    const homeSend = kept.find((send: { key: string }) => send.key === "k1");
    assert.ok(homeSend);
    assert.equal(homeSend.workspace, "w1", "the kept send preserves the home JWT workspace as Node does");
    assert.equal(Buffer.from(homeSend.body, "base64").toString("utf8"), first.text);
    // Two of a keyed write at once: the second waits for the first's answer, and is given it.
    const [x, y] = await Promise.all([1, 2].map(() => ask(home, "POST", `/threads/${thread}/messages`, { "idempotency-key": "k2" }, { text: "twice at once" })));
    assert.equal(x.status, 200, x.text);
    assert.equal(y.text, x.text, "the one under way's answer");
    const rows2 = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    assert.equal((rows2.prepare("SELECT COUNT(*) AS c FROM entries WHERE thread = ? AND text = 'twice at once'").get(thread) as { c: number }).c, 1, "written once");
    rows2.close();
    // A write the member door answers itself is answered once too: A, then B, then A's retry under A's key is given
    // A's answer and leaves B kept (mesh/ways.ts behind admin.ts `once`).
    const wayA = await ask(home, "POST", "/ways", { "idempotency-key": "wa" }, { relays: ["https://a.relay.invalid"] });
    assert.equal(wayA.status, 200, wayA.text);
    assert.equal((await ask(home, "POST", "/ways", { "idempotency-key": "wb" }, { relays: ["https://b.relay.invalid"] })).status, 200);
    assert.equal((await ask(home, "POST", "/ways", { "idempotency-key": "wa" }, { relays: ["https://a.relay.invalid"] })).text, wayA.text, "A's retry: A's answer");
    assert.deepEqual((await ask(home, "GET", "/ways")).json.relays.map((r: { url: string }) => r.url), ["https://b.relay.invalid"], "B kept, not A again");
    // Every answer says it, a read's and another part's too: a core keeps it for the station (mesh-wire.ts).
    for (const r of [await ask(home, "GET", "/rigs"), await ask(home, "GET", "/status"), await ask(joined, "GET", "/jobs/job-home")]) {
      assert.equal(r.headers["stillfail-idempotent"], "1", JSON.stringify(r.headers));
      assert.match(r.headers["stillfail-build"] ?? "", /^0\.\d+\.\d+$/);
    }
    // What is asked is checked theirs before a kept answer is looked for (admin.ts `elsewhere` before `once`): a write
    // to a thread not there yet is refused and not kept, so once the thread is there the same key writes; a chat no
    // longer of their workspace is none for them, its kept answer not given again.
    const peek = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const next = (peek.prepare("SELECT MAX(id) AS m FROM threads").get() as { m: number }).m + 1;
    peek.close();
    assert.equal((await ask(home, "POST", `/threads/${next}/messages`, { "idempotency-key": "k-404" }, { text: "early" })).status, 404);
    const later = await ask(home, "POST", "/sessions", {}, { runtime: "claude", profile: "p", title: "Later chat" });
    assert.equal(later.json.thread.id, next, later.text);
    const early = await ask(home, "POST", `/threads/${next}/messages`, { "idempotency-key": "k-404" }, { text: "early" });
    assert.equal(early.status, 200, early.text);
    // A thread's entries read in the window asked, as the core asks them (channel-kinds.ts `ENTRIES`), its last said.
    const paged = await ask(home, "POST", "/sessions", {}, { runtime: "claude", profile: "p", title: "Paged chat" });
    const pt = paged.json.thread.id as number;
    const pdb = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    const put = pdb.prepare("INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (?, ?, 'message', 'person', 'lin@example.com', ?, ?)");
    for (let i = 1; i <= 125; i++) put.run(pt, i, `m${i}`, Date.now());
    pdb.close();
    for (const [q, first, last] of [["limit=50", 76, 125], ["before=76&limit=50", 26, 75], ["after=120&limit=50", 121, 125], ["from=5&to=5", 5, 5]] as const) {
      const r = await ask(home, "GET", `/threads/${pt}/entries?${q}`);
      assert.equal(r.status, 200, `${q}: ${r.text}`);
      const ns = (r.json.entries as { n: number }[]).map((e) => e.n);
      assert.deepEqual([ns[0], ns.at(-1), ns.length, r.json.last], [first, last, last - first + 1, 125], `${q}: ${r.text.slice(0, 300)}`);
      // (who wrote, by the name their credential says, admin.ts `names`: never their email)
      assert.equal((r.json.entries as { authorName?: string }[])[0]!.authorName, "Lin", `${q}: ${r.text.slice(0, 300)}`);
    }

    // That chat handed to another station of the workspace and shown there (Store.handOff): a write to it is told where
    // it went (409, `moved`: client requests.ts), its kept answer not given again; a read of it is none.
    const moved = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    moved.prepare("INSERT INTO handed_over (session, station, ws, thread, there, at) VALUES (?, 'st-there', 'w1', ?, 35, ?)").run(later.json.key, next, Date.now());
    moved.prepare("UPDATE sessions SET ws = 'handed:w1' WHERE key = ?").run(later.json.key);
    for (const [path, body, k] of [[`/threads/${next}/messages`, { text: "early" }, "k-404"], [`/sessions/${encodeURIComponent(later.json.key)}/settings`, { model: "claude-opus-5-5" }, "set"]] as const) {
      const r = await ask(home, "POST", path, { "idempotency-key": k }, body);
      assert.equal(r.status, 409, `${path}: ${r.text}`);
      assert.deepEqual(r.json.moved, { session: later.json.key, station: "st-there", thread: next, there: 35 }, r.text);
    }
    assert.equal((await ask(home, "GET", `/threads/${next}/entries`)).status, 404, "a read of it is none");
    // A chat no longer of their workspace at all: none for them, its kept answer not given again.
    moved.prepare("UPDATE sessions SET ws = 'w2' WHERE key = ?").run(key);
    moved.close();
    assert.equal((await ask(home, "POST", `/threads/${thread}/messages`, { "idempotency-key": "k1" }, { text: "once" })).status, 404, "no longer theirs: not given its kept answer");
  } finally {
    await homeEp.close();
    await joinedEp.close();
    await station.stop();
  }
});

test("a store another writer held as the station opened, its read indexes not made, reads whole once it is let go", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }] });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const env = { PATH: binOf("r-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_SLACK_API: "http://127.0.0.1:9" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const door = async (station: Awaited<ReturnType<typeof launch>>) => {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    return (await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id()))).conn;
  };
  let holder: DatabaseSync | null = null;
  try {
    // A chat made on a store of its time, then that store's read indexes taken out (one from before they were made).
    const first = await launch(a.data, a.app, env);
    const made = await ask(await door(first), "POST", "/sessions", {}, { runtime: "claude", profile: "p", title: "Old chat" });
    assert.equal(made.status, 200, made.text);
    await first.stop();
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    const like = "(name LIKE 'session_list%' OR name LIKE 'session_binding%' OR name LIKE 'card_post%' OR name LIKE 'cc_%')";
    for (const kind of ["trigger", "index", "table"]) {
      for (const { name } of db.prepare(`SELECT name FROM sqlite_master WHERE type = ? AND ${like}`).all(kind) as { name: string }[]) db.exec(`DROP ${kind.toUpperCase()} IF EXISTS "${name}"`);
    }
    db.close();
    // It opens while another process holds the store's write lock; once that is let go, its reads are whole.
    holder = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    holder.exec("BEGIN IMMEDIATE");
    const station = await launch(a.data, a.app, env);
    try {
      const conn = await door(station);
      holder.exec("ROLLBACK");
      holder.close();
      holder = null;
      for (const path of [`/sessions/${encodeURIComponent(made.json.key)}`, `/threads/${made.json.thread.id}`]) {
        const r = await ask(conn, "GET", path);
        assert.equal(r.status, 200, `${path}: ${r.text}`);
      }
    } finally {
      await station.stop();
    }
  } finally {
    if (holder !== null) { holder.exec("ROLLBACK"); holder.close(); }
    await ep.close();
  }
});

test("a message kept with no workspace is answered again to a joined workspace's member, not another's; one of eleven minutes ago is not", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }] });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], grant_keys: grantKeys, joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], revocations: [] }] };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const env = { PATH: binOf("r-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_SLACK_API: "http://127.0.0.1:9" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const [homeEp, joinedEp] = [await bound(), await bound()];
  const doors = async (station: Awaited<ReturnType<typeof launch>>) => {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    return {
      home: (await openAdminConn(homeEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", homeEp.id()))).conn,
      joined: (await openAdminConn(joinedEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w2", joinedEp.id(), "member"))).conn,
    };
  };
  const rows = (thread: number) => {
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const n = (db.prepare("SELECT COUNT(*) AS c FROM entries WHERE thread = ? AND text = 'again'").get(thread) as { c: number }).c;
    db.close();
    return n;
  };
  try {
    // A chat of each workspace, then the process before's messages handed over as Node kept them before workspaces
    // were (no `workspace`): one of the joined workspace's chat, one of the home's eleven minutes old.
    const first = await launch(a.data, a.app, env);
    let made: { home: number; joined: number };
    {
      const d = await doors(first);
      const h = await ask(d.home, "POST", "/sessions", {}, { runtime: "claude", profile: "p", title: "Home chat" });
      const j = await ask(d.joined, "POST", "/sessions", {}, { runtime: "claude", profile: "p", title: "Joined chat" });
      made = { home: h.json.thread.id, joined: j.json.thread.id };
    }
    await first.stop();
    const sent = (thread: number, key: string, at: number, n: number) => ({ viewer: "lin@example.com", thread, key, at, status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify({ n })).toString("base64") });
    mkdirSync(join(a.data, "run"), { recursive: true });
    writeFileSync(join(a.data, "run", "kept-sends.json"), JSON.stringify({ keptSends: [sent(made.joined, "kj", Date.now(), 1), sent(made.home, "ko", Date.now() - 11 * 60 * 1000, 99)] }));
    const station = await launch(a.data, a.app, env);
    try {
      const d = await doors(station);
      const again = await ask(d.joined, "POST", `/threads/${made.joined}/messages`, { "idempotency-key": "kj" }, { text: "again" });
      assert.equal(again.text, JSON.stringify({ n: 1 }), "the joined workspace's member: its answer as it was");
      assert.equal(rows(made.joined), 0, "not written again");
      assert.equal((await ask(d.home, "POST", `/threads/${made.joined}/messages`, { "idempotency-key": "kj" }, { text: "again" })).status, 404, "another workspace's member: none for them");
      const old = await ask(d.home, "POST", `/threads/${made.home}/messages`, { "idempotency-key": "ko" }, { text: "again" });
      assert.equal(old.status, 200, old.text);
      assert.notEqual(old.text, JSON.stringify({ n: 99 }), "eleven minutes old: written anew");
      assert.equal(rows(made.home), 1, "written");
    } finally {
      await station.stop();
    }
  } finally {
    await homeEp.close();
    await joinedEp.close();
  }
});
