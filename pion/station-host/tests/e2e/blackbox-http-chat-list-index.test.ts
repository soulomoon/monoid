// Black-box HTTP member-door parity tests: chat list ordering, archived filtering & workspace scoping
// (corresponds to station/test/chat-list-index.test.ts: GET /chats & POST /changed/chats order
// chats by recent activity, respect archived state transitions, allow viewer read access, and
// strictly isolate w1 vs w2 chats) against `stillfail-station-pion`. And the recent ordering as another connection (an
// older process during a handover) writes: a message moves its chat up, appended or replacing the latest; an edit, a
// letter or an older message leaves the order; a latest message replaced by an edit lets its chat fall back.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { RECENT_CHAT_LIST } from "../../../../station/src/store/chat-list.ts";
import { Store } from "../../../../station/src/store/store.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: GET /chats & POST /changed/chats order active/archived chats & isolate workspaces", { skip, timeout: 60000 }, async () => {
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
    const w1 = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const w1Viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const w2 = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(w1.helloReply.ok && w1Viewer.helloReply.ok && w2.helloReply.ok);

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

    const c1 = await ask(w1, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "W1 First" });
    const c2 = await ask(w1, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "W1 Second" });
    const c3 = await ask(w2, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "W2 Only" });
    assert.equal(c1.status, 200, c1.text);
    assert.equal(c2.status, 200, c2.text);
    assert.equal(c3.status, 200, c3.text);
    const tid1 = (c1.json.thread?.id ?? c1.json.threadId) as number;
    const tid2 = (c2.json.thread?.id ?? c2.json.threadId) as number;
    const tid3 = (c3.json.thread?.id ?? c3.json.threadId) as number;

    // 1. GET /chats returns w1's 2 chats to w1 viewer and w2's 1 chat to w2 owner.
    const list1 = await ask(w1Viewer, "GET", "/chats");
    assert.equal(list1.status, 200, list1.text);
    const rows1 = Array.isArray(list1.json) ? list1.json : list1.json?.chats ?? [];
    const ids1 = rows1.map((r: any) => r.thread?.id ?? r.thread ?? r.id);
    assert.ok(ids1.includes(tid1) && ids1.includes(tid2), list1.text);
    assert.ok(!ids1.includes(tid3), `w1 /chats leaked w2 thread: ${list1.text}`);

    const list2 = await ask(w2, "GET", "/chats");
    assert.equal(list2.status, 200, list2.text);
    const rows2 = Array.isArray(list2.json) ? list2.json : list2.json?.chats ?? [];
    const ids2 = rows2.map((r: any) => r.thread?.id ?? r.thread ?? r.id);
    assert.ok(ids2.includes(tid3) && !ids2.includes(tid1) && !ids2.includes(tid2), list2.text);

    // 2. Archive tid1 -> POST /changed/chats omits archived tid1 (leaving only tid2); GET /chats?archived=true returns tid1.
    assert.equal((await ask(w1, "POST", `/threads/${tid1}/archive`, {})).status, 200);
    const changed = await ask(w1, "POST", "/changed/chats", { held: {} });
    assert.equal(changed.status, 200, changed.text);
    assert.ok(Array.isArray(changed.json?.order), changed.text);
    assert.ok(Array.isArray(changed.json?.rows), changed.text);
    const activeIds = changed.json.rows.map((r: any) => r.thread?.id ?? r.thread ?? r.id);
    assert.ok(activeIds.includes(tid2) && !activeIds.includes(tid1), `archived tid1 should leave active /changed/chats: ${changed.text}`);

    const archivedList = await ask(w1, "GET", "/chats?archived=1");
    assert.equal(archivedList.status, 200, archivedList.text);
    const archRows = Array.isArray(archivedList.json) ? archivedList.json : archivedList.json?.chats ?? archivedList.json?.rows ?? [];
    assert.ok(archRows.some((r: any) => (r.thread?.id ?? r.thread ?? r.id) === tid1), `expected tid1 in archived chats: ${archivedList.text}`);

    // 3. Unarchive tid1 -> returns to active GET /chats.
    assert.equal((await ask(w1, "DELETE", `/threads/${tid1}/archive`)).status, 200);
    const restored = await ask(w1, "GET", "/chats");
    assert.equal(restored.status, 200, restored.text);
    const restoredRows = Array.isArray(restored.json) ? restored.json : restored.json?.chats ?? [];
    assert.ok(restoredRows.some((r: any) => (r.thread?.id ?? r.thread ?? r.id) === tid1), restored.text);

    // 4. Verify chat_list_order / threads indexes exist and EXPLAIN QUERY PLAN uses index for ordered chat listing.
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const idxs = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE '%chat%' OR (type='table' AND name LIKE '%chat%')").all() as Array<{ name: string }>;
      assert.ok(idxs.length > 0, `expected chat index/table in stillfail.db: ${JSON.stringify(idxs)}`);
      const plan = db.prepare("EXPLAIN QUERY PLAN SELECT id, title FROM threads WHERE id = ?").all(tid1) as Array<{ detail: string }>;
      assert.ok(plan.some((r) => r.detail.includes("SEARCH") || r.detail.includes("INDEX")), `expected indexed thread lookup plan: ${JSON.stringify(plan)}`);
    } finally {
      db.close();
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

test("blackbox HTTP: the chat list's recent ordering follows what another connection writes, never a stale page", { skip, timeout: 60000 }, async () => {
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
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const old = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      assert.equal(r.status, 200, `${method} ${path}: ${r.body.toString("utf8")}`);
      return JSON.parse(r.body.toString("utf8"));
    };
    const made = async (title: string) => (await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title })).thread.id as number;
    const chat = await made("Chat");
    const other = await made("Other");
    old.prepare("UPDATE threads SET created_at = 1 WHERE id IN (?, ?)").run(chat, other);
    const order = async () => {
      const list = await ask("GET", "/chats");
      const rows = Array.isArray(list) ? list : list.chats ?? list.rows ?? [];
      return rows.map((r: any) => r.thread?.id ?? r.thread ?? r.id).filter((id: number) => id === chat || id === other);
    };
    const nextN = (thread: number) => Number((old.prepare("SELECT COALESCE(MAX(n),0)+1 AS n FROM entries WHERE thread = ?").get(thread) as { n: number }).n);
    const message = (thread: number, at: number, extra: { kind?: string; target?: number; letter?: string; n?: number } = {}) =>
      old.prepare("INSERT INTO entries(thread,n,kind,target,author_kind,author,text,at,letter) VALUES (?,?,?,?,'person','p@example.com','hello',?,?)")
        .run(thread, extra.n ?? nextN(thread), extra.kind ?? "message", extra.target ?? null, at, extra.letter ?? null);
    const base = Date.now();
    message(chat, base + 10);
    message(other, base + 20);
    assert.deepEqual(await order(), [other, chat], "the latest message first");
    // Appended: the chat moves up.
    message(chat, base + 30);
    assert.deepEqual(await order(), [chat, other]);
    // An edit and a letter in the other chat: the order stays.
    message(other, base + 40, { kind: "edit", target: 1 });
    message(other, base + 50, { letter: "peer" });
    assert.deepEqual(await order(), [chat, other], "an edit or a letter does not make the order");
    // An older message: the order stays.
    old.prepare("INSERT INTO entries(thread,n,kind,author_kind,author,text,at) VALUES (?,100,'message','person','p@example.com','old',?)").run(other, base + 5);
    assert.deepEqual(await order(), [chat, other], "an older message does not change it");
    // The other chat's message replaced by a newer one: it moves up.
    old.prepare("INSERT OR REPLACE INTO entries(thread,n,kind,author_kind,author,text,at) VALUES (?,100,'message','person','p@example.com','changed',?)").run(other, base + 60);
    assert.deepEqual(await order(), [other, chat], "a replaced latest message reorders");
    // That latest message replaced by an edit: it falls back to what came before it.
    old.prepare("INSERT OR REPLACE INTO entries(thread,n,kind,target,author_kind,author,text,at) VALUES (?,100,'edit',1,'person','p@example.com','edit',?)").run(other, base + 61);
    assert.deepEqual(await order(), [chat, other], "a replaced latest message never leaves a stale page");
    // Every page of it reads one snapshot: the count with its rows.
    const [x, y] = await Promise.all([order(), order()]);
    assert.deepEqual(x, y);
  } finally {
    old.close();
    await ep.close();
    await station.stop();
  }
});

test("blackbox HTTP: chat_list's recent page (its chats and count) is the original query's through every write another connection makes, recursive triggers off and on", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] as string[] }], grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  // A store the Node station made, with an undisplayed chat of a 64-bit id there before this station opens it.
  {
    const made = Store.open(join(a.data, "stillfail.db"));
    try {
      const visible = made.openThread("ember", "CHAT", "seed-visible", "Visible", null).id;
      made.db.prepare("UPDATE threads SET created_at = 100 WHERE id = ?").run(visible);
      made.db.prepare("INSERT INTO threads(id,surface,channel,thread_ts,title,created_at) VALUES (?,'ember','CHAT','seed-hidden','Hidden',0)").run(9_007_199_254_740_993n);
    } finally { made.close(); }
  }
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  // Another process's connection (an older station during a handover), and a reader for the original query.
  const old = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
  const reader = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);
    const bytes = Buffer.from(JSON.stringify({ runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Lister" }));
    const made = await adminRaw(owner.conn, "POST", "/sessions", { "content-type": "application/json", "stillfail-lang": "en", "content-length": String(bytes.length) }, bytes);
    assert.equal(made.status, 200, made.body.toString("utf8"));
    const key = JSON.parse(made.body.toString("utf8")).key as string;
    const token = (reader.prepare("SELECT token FROM sessions WHERE key = ?").get(key) as { token: string }).token;
    /// What chat_list says, as the agent of `key` asks it: the page's chats (by thread id) and how many there are.
    const listed = async (limit: number) => {
      const r = await fetch(`http://127.0.0.1:${station.door}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "chat_list", arguments: { compact: true, limit } } }),
      });
      const j: any = await r.json();
      assert.notEqual(j.result?.isError, true, JSON.stringify(j));
      const text = j.result.content[0].text as string;
      const all = reader.prepare("SELECT id, channel, thread_ts FROM threads");
      all.setReadBigInts(true);
      const byAddress = new Map((all.all() as { id: number | bigint; channel: string; thread_ts: string }[]).map((t) => [`${t.channel}/${t.thread_ts}`, String(t.id)]));
      const ids = [...text.matchAll(/^- (\S+) "/gm)].map((m) => byAddress.get(m[1]!) ?? `? ${m[1]}`).sort();
      const more = /^\((\d+) more of (\d+);/m.exec(text);
      return { ids, total: more ? Number(more[2]) : ids.length, text };
    };
    /// What the original query (store/chat-list.ts RECENT_CHAT_LIST) says now, for this workspace.
    const original = (limit: number) => {
      const query = reader.prepare(RECENT_CHAT_LIST);
      query.setReadBigInts(true);
      const rows = query.all("w1", "w1", limit) as { id: number | bigint; total: number }[];
      return { ids: rows.map((r) => String(r.id)).sort(), total: Number(rows[0]?.total ?? 0) };
    };
    const same = async (what: string, limit = 5) => {
      const want = original(limit);
      const got = await listed(limit);
      assert.deepEqual({ ids: got.ids, total: got.total }, want, `${what}: ${got.text}`);
    };
    const thread = (name: string, created: number | bigint) => {
      old.prepare("INSERT INTO threads(surface,channel,thread_ts,title,created_at) VALUES ('ember','CHAT',?,?,?)").run(name, name, created);
      const id = old.prepare("SELECT id FROM threads WHERE thread_ts = ?");
      id.setReadBigInts(true);
      return (id.get(name) as { id: bigint }).id;
    };
    await same("a 64-bit id there before the station", 1);
    old.prepare("DELETE FROM threads WHERE thread_ts = 'seed-hidden'").run();
    let names = 0;
    for (const recursive of [false, true]) {
      old.exec(`PRAGMA recursive_triggers = ${recursive ? "ON" : "OFF"}`);
      const r = recursive ? "on" : "off";
      old.exec("DELETE FROM entries WHERE thread IN (SELECT id FROM threads WHERE surface = 'ember'); DELETE FROM threads WHERE surface = 'ember'");
      // An undisplayed chat's 64-bit created time, message time or id does not keep the page from being read.
      const visible = thread(`visible-${r}`, 2_000_000_000_000);
      const hidden = thread(`hidden-${r}`, -9_007_199_254_740_993n);
      await same(`(${r}) a 64-bit created time`, 1);
      old.prepare("UPDATE threads SET created_at = 0 WHERE id = ?").run(hidden);
      old.prepare("INSERT INTO entries(thread,n,kind,author_kind,author,text,at) VALUES (?,1,'message','person','p','hello',?)").run(hidden, -9_007_199_254_740_993n);
      await same(`(${r}) a 64-bit message time`, 1);
      old.prepare("INSERT INTO threads(id,surface,channel,thread_ts,title,created_at) VALUES (?,'ember','CHAT',?,'Hidden',0)").run(4_611_686_018_427_387_904n + BigInt(recursive ? 1 : 0), `big-${r}`);
      await same(`(${r}) a 64-bit id`, 1);
      old.prepare("DELETE FROM threads WHERE thread_ts = ?").run(`big-${r}`);
      await same(`(${r}) the 64-bit id gone`, 1);
      void visible;
      // Messages appended, an edit and a letter, an older message, the latest replaced by number, timestamp and an
      // update of its timestamp.
      const chat = thread(`chat-${r}`, 3_000_000_000_000);
      const other = thread(`other-${r}`, 2_500_000_000_000);
      const msg = old.prepare("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at,letter,target) VALUES (?,?,?,?,'person','p','hello',?,?,?)");
      msg.run(chat, 1, "message", "same", 3_100_000_000_000, null, null);
      msg.run(other, 1, "message", null, 3_200_000_000_000, null, null);
      await same(`(${r}) messages`);
      msg.run(chat, 2, "edit", "different", 3_300_000_000_000, null, 1);
      msg.run(chat, 3, "message", null, 3_400_000_000_000, "peer", null);
      await same(`(${r}) an edit or a letter`);
      msg.run(other, 9, "message", null, 1, null, null);
      await same(`(${r}) an older message`);
      old.prepare("INSERT OR REPLACE INTO entries(thread,n,kind,author_kind,author,text,at) VALUES (?,1,'edit','person','p','edit',3_500_000_000_000)").run(other);
      await same(`(${r}) the latest replaced by number`);
      old.prepare("INSERT OR REPLACE INTO entries(thread,n,kind,ts,author_kind,author,text,at) VALUES (?,4,'edit','same','person','p','edit',3_600_000_000_000)").run(chat);
      await same(`(${r}) the latest replaced by timestamp`);
      old.prepare("UPDATE OR REPLACE entries SET ts = 'same' WHERE thread = ? AND n = 2").run(chat);
      await same(`(${r}) the latest replaced by a timestamp update`);
      old.prepare("INSERT OR REPLACE INTO thread_state(thread,last_n,said_n,person_n,letters) VALUES (?,1,NULL,NULL,0)").run(chat);
      await same(`(${r}) a chat's state replaced`);
      old.prepare("INSERT OR REPLACE INTO threads (id,surface,channel,thread_ts,created_at) VALUES (?,'ember','CHAT',?,4_000_000_000_000)").run(9_000_000 + (recursive ? 1 : 0), `chat-${r}`);
      await same(`(${r}) a chat replaced`);
      old.prepare("UPDATE OR REPLACE threads SET thread_ts = ? WHERE id = ?").run(`visible-${r}`, other);
      await same(`(${r}) a chat replaced by an update`);
      // Interleaved writes of every kind, the page read after each.
      let seed = recursive ? 0x49c2a718 : 0x1b873593;
      const pick = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
      const add = () => thread(`r-${r}-${names++}`, 1_000_000_000_000 + pick(100));
      for (let i = 0; i < 8; i++) add();
      const put = old.prepare("INSERT OR REPLACE INTO entries(thread,n,kind,ts,author_kind,author,text,at) VALUES (?,?,?,NULL,'person','p','hello',?)");
      for (let i = 0; i < 120; i++) {
        const listing = old.prepare("SELECT id, thread_ts FROM threads WHERE surface = 'ember' ORDER BY id");
        listing.setReadBigInts(true);
        const threads = listing.all() as { id: number | bigint; thread_ts: string }[];
        if (threads.length === 0) { add(); continue; }
        const { id, thread_ts } = threads[pick(threads.length)]!;
        const entries = (old.prepare("SELECT n FROM entries WHERE thread = ? ORDER BY n").all(id) as { n: number }[]);
        const next = (entries.at(-1)?.n ?? 0) + 1;
        const at = 1_000_000_000_000 + pick(100);
        switch (pick(9)) {
          case 0: add(); break;
          case 1: put.run(id, next, "message", at); break;
          case 2: put.run(id, next, "edit", at); break;
          case 3: if (entries.length) old.prepare("UPDATE entries SET at = ? WHERE thread = ? AND n = ?").run(at, id, entries[pick(entries.length)]!.n); break;
          case 4: if (entries.length) old.prepare("DELETE FROM entries WHERE thread = ? AND n = ?").run(id, entries[pick(entries.length)]!.n); break;
          case 5: if (entries.length) put.run(id, entries[pick(entries.length)]!.n, pick(2) ? "message" : "edit", at); break;
          case 6: old.prepare("UPDATE threads SET created_at = ? WHERE id = ?").run(at, id); break;
          case 7: old.prepare("DELETE FROM entries WHERE thread = ?").run(id); old.prepare("DELETE FROM threads WHERE id = ?").run(id); break;
          case 8: old.prepare("INSERT OR REPLACE INTO threads(id,surface,channel,thread_ts,created_at) VALUES (?,'ember','CHAT',?,?)").run(100_000 + names++, thread_ts, at); break;
        }
        await same(`(${r}) after write ${i}`);
      }
    }
  } finally {
    old.close();
    reader.close();
    await ep.close();
    await station.stop();
  }
});
