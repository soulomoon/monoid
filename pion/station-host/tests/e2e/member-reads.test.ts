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
import { conformTy } from "../../../../shared/conform.ts";
import { host as shownHost } from "../../../../client/core-ts/src/present.ts";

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
    // (its answer kept in the store with it, in its transaction: no file is written while the station runs, only as it
    // hands over, in Node's shape: below)
    const receipts = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const homeSend = receipts.prepare("SELECT viewer, workspace, thread, status, headers, body FROM kept_sends WHERE key = 'k1'").all() as { viewer: string; workspace: string; thread: number; status: number; headers: string; body: string }[];
    receipts.close();
    assert.equal(homeSend.length, 1, "one row");
    assert.equal(homeSend[0]!.workspace, "w1", "the kept send preserves the home JWT workspace as Node does");
    assert.deepEqual([homeSend[0]!.thread, homeSend[0]!.status, JSON.parse(homeSend[0]!.headers)["content-type"]], [thread, 200, "application/json"]);
    assert.equal(homeSend[0]!.body, first.text, "the answer given");
    assert.equal(readJson(join(a.data, "run", "kept-sends.json")), null, "no file written while running");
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
      assert.equal(readJson(join(a.data, "run", "kept-sends.json")), null, "the file taken up into the store, then removed");
    } finally {
      await station.stop();
    }
    // Stopped (handed over): its kept messages written once for the next process in Node's shape, the one taken up with
    // no workspace still with none.
    const handed = readJson(join(a.data, "run", "kept-sends.json")).keptSends as { key: string; workspace?: string; thread: number; body: string; headers: Record<string, string> }[];
    const kj = handed.find((x) => x.key === "kj");
    assert.ok(kj, JSON.stringify(handed));
    assert.equal(kj.workspace, undefined, "with no workspace, as it came");
    assert.deepEqual([kj.thread, Buffer.from(kj.body, "base64").toString("utf8")], [made.joined, JSON.stringify({ n: 1 })]);
    assert.ok(handed.some((x) => x.key === "ko" && x.workspace === "w1"), "the one written anew, under its workspace");
  } finally {
    await homeEp.close();
    await joinedEp.close();
  }
});

// A keyed message's answer kept in the store in its own transaction (host_mesh member_once_store.pion): one whose
// answer fails to be kept is not written either, and once it is, the station killed (no handover, no file) and started
// again answers the retry as it was, one row, nothing written again.
test("a keyed message is kept with its answer: a failed keep writes nothing, a kill keeps it for the next process", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }] });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], grant_keys: grantKeys };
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
  const count = (sql: string, ...args: (string | number)[]) => {
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const n = (db.prepare(sql).get(...args) as { c: number }).c;
    db.close();
    return n;
  };
  try {
    const first = await launch(a.data, a.app, env);
    let thread = 0;
    let sent = "";
    try {
      const conn = await door(first);
      thread = (await ask(conn, "POST", "/sessions", {}, { runtime: "claude", profile: "p", title: "Kept chat" })).json.thread.id;
      // (the store refusing the answer: the message rolled back with it, nothing kept, the key free)
      const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      db.exec("CREATE TRIGGER fail_kept BEFORE INSERT ON kept_sends BEGIN SELECT RAISE(ABORT, 'injected'); END");
      db.close();
      const failed = await ask(conn, "POST", `/threads/${thread}/messages`, { "idempotency-key": "kk" }, { text: "kept once" });
      assert.ok(failed.status >= 500, failed.text);
      assert.equal(count("SELECT COUNT(*) AS c FROM entries WHERE thread = ? AND text = 'kept once'", thread), 0, "not written");
      assert.equal(count("SELECT COUNT(*) AS c FROM kept_sends"), 0, "nothing kept");
      const undo = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
      undo.exec("DROP TRIGGER fail_kept");
      undo.close();
      const ok = await ask(conn, "POST", `/threads/${thread}/messages`, { "idempotency-key": "kk" }, { text: "kept once" });
      assert.equal(ok.status, 200, ok.text);
      sent = ok.text;
      assert.equal(count("SELECT COUNT(*) AS c FROM entries WHERE thread = ? AND text = 'kept once'", thread), 1, "written once");
    } finally {
      // (killed: nothing handed over, no file written)
      await first.kill();
    }
    assert.equal(readJson(join(a.data, "run", "kept-sends.json")), null, "no file");
    const second = await launch(a.data, a.app, env);
    try {
      const conn = await door(second);
      const again = await ask(conn, "POST", `/threads/${thread}/messages`, { "idempotency-key": "kk" }, { text: "kept once" });
      assert.equal(again.status, 200, again.text);
      assert.equal(again.text, sent, "the first answer, from the store");
      assert.equal(count("SELECT COUNT(*) AS c FROM entries WHERE thread = ? AND text = 'kept once'", thread), 1, "not written again");
      assert.equal(count("SELECT COUNT(*) AS c FROM kept_sends WHERE key = 'kk'"), 1, "one row");
    } finally {
      await second.stop();
    }
  } finally {
    await ep.close();
  }
});

/// A station of workspace w1 with one Claude account, ready, and its member door opened by an owner.
async function oneStation(recording = false, agy = false, subscription = false, extra = false) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [{ id: "p", name: "p", runtime: agy ? "agy" : "claude", home: "homes/p", access: agy || subscription ? { kind: "subscription" } : { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: [agy ? "gemini-4-neon" : "claude-opus-5-5"] }, ...(extra ? [{ id: "other", name: "other", runtime: "claude", home: "homes/other", access: { kind: "subscription" }, models: ["claude-sonnet-4-6"] }] : [])] });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], grant_keys: grantKeys };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, { STILLFAIL_TEST_HOST: recording ? "1" : "0", PATH: binOf("r-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_SLACK_API: "http://127.0.0.1:9" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  const conn = (await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id()))).conn;
  return { a, conn, ep };
}

// What a `host=1` stream says of the machine is the `Host` both cores read (station/src/api/host.ts `hostInfo`, the
// cores' `hostFits`): a reading they cannot read has every core say the station 版本不兼容, its meters empty.
test("a host=1 stream says the station's machine as the Host the cores read", { skip, timeout: 60000 }, async () => {
  const { conn, ep } = await oneStation();
  try {
    const stream = await conn.openBi();
    await writeLine(stream, { method: "GET", path: "/admin/api/events?host=1", headers: { accept: "text/event-stream" } });
    await stream.finish();
    const reader = new LineReader(stream);
    const head = await reader.line();
    assert.equal(head.status, 200, JSON.stringify(head));
    let text = "";
    while (!/event: host\ndata: .*\n/.test(text)) {
      const chunk = await reader.chunk();
      assert.ok(chunk !== null, `the stream said a host reading: ${text}`);
      text += chunk.toString("utf8");
    }
    await stream.reset(0).catch(() => {});
    const reading = JSON.parse(/event: host\ndata: (.*)\n/.exec(text)![1]!);
    const fits = conformTy("Host", shownHost(reading));
    assert.ok("ok" in fits, `the cores read it: ${JSON.stringify(fits)} of ${JSON.stringify(reading)}`);
    assert.ok(typeof reading.hostname === "string" && reading.hostname !== "", JSON.stringify(reading));
    assert.ok(reading.memory.usedBytes >= 0 && reading.memory.usedBytes <= reading.memory.totalBytes, JSON.stringify(reading.memory));
  } finally {
    await ep.close();
  }
});

// A new chat on a station whose one account failed its check (a key refused) is made, as Node makes it (pool.ts
// `pickProfile`: still one that runs its model, so the failure shows in the session), never refused with no chat.
test("a new chat is made on a station whose one account failed its check", { skip, timeout: 60000 }, async () => {
  const { a, conn, ep } = await oneStation();
  try {
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    db.prepare("INSERT OR REPLACE INTO profile_status (profile, check_json, checked_at) VALUES ('p', ?, ?)").run(JSON.stringify({ state: "failed", detail: "Anthropic refused this key (401)", models: null, checkedAt: Date.now() }), Date.now());
    db.close();
    const made = await ask(conn, "POST", "/sessions", { "idempotency-key": "new-1" }, { runtime: "claude", model: "claude-opus-5-5", clientKey: "new-1" });
    assert.equal(made.status, 200, `made: ${made.text}`);
    assert.match(made.json?.key ?? "", /^chat:c-/, made.text);
    assert.ok((await ask(conn, "GET", "/chats")).text.includes(made.json.key), "listed");
  } finally {
    await ep.close();
  }
});

test("a new chat is refused a model its one failed account does not run", { skip, timeout: 60000 }, async () => {
  const { a, conn, ep } = await oneStation();
  try {
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    db.prepare("INSERT OR REPLACE INTO profile_status (profile, check_json, checked_at) VALUES ('p', ?, ?)").run(JSON.stringify({ state: "failed", detail: "Anthropic refused this key (401)", models: null, checkedAt: Date.now() }), Date.now());
    db.close();
    const made = await ask(conn, "POST", "/sessions", { "idempotency-key": "new-1" }, { runtime: "claude", model: "not-in-the-catalog", clientKey: "new-1" });
    assert.equal(made.status, 400, "model must be enabled before the account can serve it");
  } finally {
    await ep.close();
  }
});

test("a new chat is made on a station whose one AGY account awaits verification, its allowance blocked", { skip, timeout: 60000 }, async () => {
  const { a, conn, ep } = await oneStation(false, true);
  try {
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    db.prepare("INSERT OR REPLACE INTO profile_status (profile, check_json, checked_at) VALUES ('p', ?, ?)").run(JSON.stringify({ state: "failed", detail: "Verify your account", models: null, checkedAt: Date.now() }), Date.now());
    const options = { runtime: "agy", model: "gemini-4-neon" };
    const control = await ask(conn, "POST", "/sessions", {}, { ...options, clientKey: "before-quota" });
    assert.equal(control.status, 200, control.text);
    const quota = { state: "blocked", windows: [], detail: "Verify your account", checkedAt: Date.now() };
    db.prepare("UPDATE profile_status SET quota_json = ?, quota_at = ? WHERE profile = 'p'").run(JSON.stringify(quota), quota.checkedAt);
    db.close();
    const made = await ask(conn, "POST", "/sessions", { "idempotency-key": "new-1" }, { ...options, clientKey: "new-1" });
    assert.equal(made.status, 200, `made: ${made.text}`);
    assert.match(made.json?.key ?? "", /^chat:c-/, made.text);
    assert.ok((await ask(conn, "GET", "/chats")).text.includes(made.json.key), "listed");
  } finally {
    await ep.close();
  }
});

test("a recording says its made-up machine on GET /host and on a host=1 stream alike", { skip, timeout: 60000 }, async () => {
  const { conn, ep } = await oneStation(true);
  try {
    const stream = await conn.openBi();
    await writeLine(stream, { method: "GET", path: "/admin/api/events?host=1", headers: { accept: "text/event-stream" } });
    await stream.finish();
    const reader = new LineReader(stream);
    const head = await reader.line();
    assert.equal(head.status, 200, JSON.stringify(head));
    let text = "";
    while (!/event: host\ndata: .*\n/.test(text)) {
      const chunk = await reader.chunk();
      assert.ok(chunk !== null, `the stream said a host reading: ${text}`);
      text += chunk.toString("utf8");
    }
    await stream.reset(0).catch(() => {});
    const reading = JSON.parse(/event: host\ndata: (.*)\n/.exec(text)![1]!);
    const get = await ask(conn, "GET", "/host");
    assert.equal(get.json.hostname, "test-station");
    assert.equal(reading.hostname === get.json.hostname, true, "GET and SSE must agree on the fictional hostname");
    const fits = conformTy("Host", shownHost(reading));
    assert.ok("ok" in fits, `the cores read it: ${JSON.stringify(fits)} of ${JSON.stringify(reading)}`);
    assert.ok(typeof reading.hostname === "string" && reading.hostname !== "", JSON.stringify(reading));
    assert.ok(reading.memory.usedBytes >= 0 && reading.memory.usedBytes <= reading.memory.totalBytes, JSON.stringify(reading.memory));
  } finally {
    await ep.close();
  }
});

test("a new chat on a model its account's check found is made while its allowance cannot be read", { skip, timeout: 60000 }, async () => {
  const { a, conn, ep } = await oneStation(false, false, true);
  const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
  try {
    const configured = "claude-opus-5-5";
    const discovered = "claude-sonnet-4-6";
    const checkedAt = Date.now();
    const check = { state: "ok", models: [configured, discovered], detail: "verified", checkedAt };
    db.prepare("INSERT OR REPLACE INTO profile_status (profile, check_json, checked_at) VALUES ('p', ?, ?)").run(JSON.stringify(check), checkedAt);
    const create = async (key: string) => ask(conn, "POST", "/sessions", {}, {
      runtime: "claude", profile: "p", model: discovered, clientKey: key,
    });
    const before = await create("quota-before");
    assert.equal(before.status, 200, before.text);
    const quota = { state: "unavailable", windows: [], detail: "quota lookup timed out", checkedAt };
    db.prepare("UPDATE profile_status SET quota_json = ?, quota_at = ? WHERE profile = 'p'").run(JSON.stringify(quota), checkedAt);
    const after = await create("quota-after");
    assert.equal(after.status, 200, after.text);
    assert.equal(db.prepare("SELECT model FROM sessions WHERE key = ?").get(after.json.key)?.model, discovered);
  } finally {
    db.close();
    await ep.close();
  }
});

test("a new chat goes to the subscription running its model while its allowance cannot be read, never to a failed account", { skip, timeout: 60000 }, async () => {
  const { a, conn, ep } = await oneStation(false, false, true, true);
  const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
  const checkedAt = Date.now();
  const model = "claude-sonnet-4-6";
  try {
    const put = db.prepare("INSERT OR REPLACE INTO profile_status (profile, check_json, checked_at) VALUES (?, ?, ?)");
    put.run("other", JSON.stringify({ state: "failed", detail: "sign-in failed", models: null, checkedAt }), checkedAt);
    put.run("p", JSON.stringify({ state: "ok", models: ["claude-opus-5-5", model], detail: "verified", checkedAt }), checkedAt);
    const create = async (clientKey: string) => {
      const made = await ask(conn, "POST", "/sessions", {}, { runtime: "claude", model, clientKey });
      assert.equal(made.status, 200, made.text);
      return db.prepare("SELECT profile, model FROM sessions WHERE key = ?").get(made.json.key);
    };
    const before = await create("mixed-before");
    const quota = { state: "unavailable", windows: [], detail: "quota lookup timed out", checkedAt };
    db.prepare("UPDATE profile_status SET quota_json = ?, quota_at = ? WHERE profile = 'p'").run(JSON.stringify(quota), checkedAt);
    const after = await create("mixed-after");
    assert.equal(before?.profile, "p");
    assert.equal(after?.profile, "p");
  } finally {
    db.close();
    await ep.close();
  }
});

// Each account as Node's `Accounts.settings()` reads it (sessions/config.ts `hubConfig` over its last check), and the
// new chat's pick counting those running its model before their health (pool.ts `pickProfile`'s `serving`): asked for
// Opus, it goes to the one account running Opus whose check failed, so its first turn says why, never to the well one
// whose check finds Sonnet alone.
test("a new chat goes to the account running its model though its check failed, never to a well one not running it", { skip, timeout: 60000 }, async () => {
  const { a, conn, ep } = await oneStation(false, false, true, true);
  const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
  const checkedAt = Date.now();
  try {
    const put = db.prepare("INSERT OR REPLACE INTO profile_status (profile, check_json, checked_at) VALUES (?, ?, ?)");
    put.run("p", JSON.stringify({ state: "failed", detail: "sign-in failed", models: null, checkedAt }), checkedAt);
    put.run("other", JSON.stringify({ state: "ok", models: ["claude-sonnet-4-6"], detail: "verified", checkedAt }), checkedAt);
    const made = await ask(conn, "POST", "/sessions", {}, { runtime: "claude", model: "claude-opus-5-5", clientKey: "serving-1" });
    assert.equal(made.status, 200, made.text);
    assert.equal(db.prepare("SELECT profile FROM sessions WHERE key = ?").get(made.json.key)?.profile, "p");
    // (its check finding Opus now, a sign-in mended, it is the well one: the tier's Sonnet alone is the other's)
    put.run("p", JSON.stringify({ state: "ok", models: ["claude-opus-5-5"], detail: "verified", checkedAt }), checkedAt);
    const again = await ask(conn, "POST", "/sessions", {}, { runtime: "claude", model: "claude-sonnet-4-6", clientKey: "serving-2" });
    assert.equal(again.status, 200, again.text);
    assert.equal(db.prepare("SELECT profile FROM sessions WHERE key = ?").get(again.json.key)?.profile, "other");
  } finally {
    db.close();
    await ep.close();
  }
});
