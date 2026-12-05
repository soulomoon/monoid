// A change to one chat must not read the viewer's marks and answers, nor any chat's shares, openers or snapshots, for
// every other chat.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ops } from "./reference/ops.ts";
import { answersSince, dismissed, keptChats, makeStore, openStore, SEEN_OF, SHARES_OF } from "./reference/store.ts";
import { CcIndexPreparation } from "./reference/backfill/cc-thread-index.ts";
import { MANUAL, Store, newMessage } from "../src/store/store.ts";

test("a scoped chat update reads marks and answers only for those chats", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE dismissed (viewer TEXT, thread INTEGER, n INTEGER, at INTEGER, PRIMARY KEY (viewer, thread, n));
    CREATE TABLE kept_chats (viewer TEXT, thread INTEGER, PRIMARY KEY (viewer, thread));
    CREATE TABLE closed_cards (thread INTEGER, n INTEGER, viewer TEXT, at INTEGER, PRIMARY KEY (thread, n));
    CREATE INDEX closed_cards_thread_at ON closed_cards(thread, at);
    CREATE TABLE entries (thread INTEGER, n INTEGER, kind TEXT, author_kind TEXT, at INTEGER, card TEXT, options TEXT);
    CREATE INDEX entries_people_since ON entries (thread, at) WHERE author_kind = 'person' AND kind = 'message';
    CREATE INDEX entries_cards ON entries (thread, n) WHERE card IS NOT NULL;
    CREATE INDEX entries_options ON entries (thread, n) WHERE options IS NOT NULL;`);
  const mark = db.prepare("INSERT INTO dismissed VALUES ('person', ?, 1, 100)");
  const keep = db.prepare("INSERT INTO kept_chats VALUES ('person', ?)");
  const close = db.prepare("INSERT INTO closed_cards VALUES (?, 1, 'person', 100)");
  for (let i = 1; i <= 2000; i++) { mark.run(i); keep.run(i); close.run(i); }
  const counts: Record<string, number> = {};
  const observed = {
    exec(sql: string) { db.exec(sql); },
    prepare(sql: string) {
      const statement = db.prepare(sql);
      const table = /\bFROM (dismissed|kept_chats|closed_cards)\b/i.exec(sql)?.[1];
      return {
        all: (...params: any[]) => {
          const rows = statement.all(...params);
          if (table) counts[table] = (counts[table] ?? 0) + rows.length;
          return rows;
        },
        get: (...params: any[]) => statement.get(...params),
      };
    },
  } as unknown as DatabaseSync;
  try {
    const s = makeStore(observed, ".");
    assert.deepEqual([...dismissed(s, "person", [1])], ["1:1"]);
    assert.deepEqual([...keptChats(s, "person", [1])], [1]);
    // The closed card for thread 1 is before the time window; the other 1,999 cannot be relevant.
    db.prepare("UPDATE closed_cards SET at = 0 WHERE thread = 1").run();
    assert.deepEqual(answersSince(s, 50, [1]), []);
    assert.deepEqual(counts, { dismissed: 1, kept_chats: 1, closed_cards: 0 });
  } finally {
    db.close();
  }
});

test("a change's sidebar items and a chat's view read their own shares and openers, not every chat's", () => {
  // Each read every chat ever shared or opened by an agent: at every sidebar change, and every chat told.
  const dir = mkdtempSync(join(tmpdir(), "chat-row-scope-"));
  const store = Store.open(join(dir, "stillfail.db"), join(dir, "archive"));
  try {
    store.insertSession({ key: "k", connect: "chat", runtime: "claude", profile: "cc", workspace: "/w", token: "t", createdAt: 1, lastActiveAt: 1, createdBy: "ada@x.com" } as any);
    const chat = store.openThread("chat", "CHAT", "1.1", null, "ada@x.com");
    store.joinThread(chat.id, "k", "chat");
    store.insertMessage(newMessage(chat.id, "1.2", "person", "ada@x.com", "看一下"));
    const shared = JSON.stringify([{ workspace: "w2", name: "W2", used: Date.now() }]);
    const share = store.db.prepare("INSERT INTO chat_shares (session, shared, write, by, at) VALUES (?, ?, 0, 'ada@x.com', ?)");
    const open = store.db.prepare("INSERT INTO opened_chats (child_station, child, parent_station, parent, key, created_at) VALUES ('', ?, '', ?, ?, 1)");
    share.run("k", shared, Date.now());
    // (the chat its share gives, kept with it: its view shows the share)
    store.db.prepare("UPDATE chat_shares SET thread = ? WHERE session = 'k'").run(chat.id);
    open.run("k", "p", "o");
    for (let i = 0; i < 500; i++) {
      store.insertSession({ key: `s${i}`, connect: "chat", runtime: "claude", profile: "cc", workspace: `/w/${i}`, token: `t${i}`, createdAt: 1, lastActiveAt: 1, createdBy: "ada@x.com" } as any);
      share.run(`s${i}`, shared, Date.now());
      open.run(`c${i}`, `p${i}`, `o${i}`);
      open.run(`d${i}`, "k2", `q${i}`);
    }
    // This test calls the read operations directly, without the Readers pool that prepares pending copy destinations.
    const cc = new CcIndexPreparation();
    while (!cc.step(store.db, "k").done) {}
    const reader = openStore(dir);
    const counts: Record<string, number> = {};
    const db = reader.db;
    const selectedSessions: string[] = [];
    let selectionSql: string | null = null;
    db.function("scope_test_session", (key) => { selectedSessions.push(String(key)); return 1; });
    (reader as any).db = new Proxy(db, {
      get: (target, property) => {
        if (property !== "prepare") {
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) => {
          if (sql.includes("LEFT JOIN sessions visible_session ON visible_session.key = visible_member.session")) {
            selectionSql = sql;
            sql = sql.replace("visible_session.key = visible_member.session", "visible_session.key = visible_member.session AND scope_test_session(visible_session.key)");
          }
          const statement = target.prepare(sql);
          const table = /\bFROM (chat_shares|opened_chats)\b/i.exec(sql)?.[1]
            ?? (/\bFROM sessions INDEXED BY sessions_ws\b/i.test(sql) ? "visibility_sessions" : undefined);
          return new Proxy(statement, {
            get: (s, p) => {
              const v = Reflect.get(s, p, s);
              if (p !== "all" && p !== "get") return typeof v === "function" ? v.bind(s) : v;
              return (...args: any[]) => {
                const rows = v.apply(s, args);
                if (table) counts[table] = (counts[table] ?? 0) + (Array.isArray(rows) ? rows.length : rows ? 1 : 0);
                return rows;
              };
            },
          });
        };
      },
    });
    try {
      const viewer = { sub: "ada@x.com", email: "ada@x.com", name: "Ada", role: "member", workspace: "w", device: "d" };
      const rows = (ops.chatRows!(reader, { viewer, sessions: ["k"], threads: [chat.id] }) as any).rows;
      assert.deepEqual(rows.map((r: any) => [r.id, r.opener?.session, r.xshare?.to]), [["k", "p", ["w2"]]]);
      const view = ops.thread!(reader, { viewer, id: String(chat.id), lang: "zh" }) as any;
      assert.deepEqual(view.xshare?.to.map((t: any) => t.workspace), ["w2"]);
      delete counts.visibility_sessions;
      // (its row's opener, and its view's: the chat's own alone)
      assert.deepEqual(counts, { chat_shares: 2, opened_chats: 2 });
      for (const key of Object.keys(counts)) delete (counts as Record<string, number>)[key];
      const list = ops.threads!(reader, { viewer, session: "k", lang: "zh" }) as any[];
      assert.deepEqual(list.map((t) => [t.id, t.xshare?.to.map((x: any) => x.workspace)]), [[chat.id, ["w2"]]]);
      assert.deepEqual(counts, { chat_shares: 1, opened_chats: 1 }, "one session's threads do not fetch other shares or openers");
      assert.deepEqual(selectedSessions, ["k"], "workspace selection checks only the thread's member");
      assert.ok(selectionSql);
      const scopePlan = (db.prepare(`EXPLAIN QUERY PLAN ${selectionSql}`).all(viewer.email, "k", viewer.workspace, 1) as { detail: string }[]).map((row) => row.detail).join(" | ");
      assert.match(scopePlan, /SEARCH visible_session USING INDEX .*\(key=\?\)/);
      const plan = (sql: string, keys: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(keys) as { detail: string }[]).map((row) => row.detail).join(" | ");
      assert.match(plan(`${SEEN_OF} WHERE key IN (SELECT value FROM json_each(?))`, '["k"]'), /SEARCH sessions USING COVERING INDEX sessions_ws \(key=\?\)/);
      assert.match(plan(SHARES_OF, '["k"]'), /SEARCH chat_shares USING INDEX .*\(session=\?\)/);
    } finally {
      db.close();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the jobs up are listed with their own chats, not every job and chat the station ever had", () => {
  // Read with every job ever run, the whole sidebar and, for a job whose session had no listed chat of its own, the
  // whole archive: 56 s a read on a station short of memory (2026-11-02), read again by every device that read the station.
  const dir = mkdtempSync(join(tmpdir(), "chat-row-scope-"));
  const store = Store.open(join(dir, "stillfail.db"), join(dir, "archive"));
  try {
    const session = (key: string, at: number) => store.insertSession({ key, connect: "chat", runtime: "claude", profile: "cc", workspace: `/w/${key}`, token: key, createdAt: at, lastActiveAt: at, createdBy: "ada@x.com" } as any);
    const job = (id: string, key: string, state: string, at: number, port: number | null = null) =>
      store.insertJob({ id, sessionKey: key, name: id, command: "sleep 9", cwd: "/", port, token: id, state, pgid: null, exitCode: null, startedAt: at, endedAt: null, restarts: 0, log: "/dev/null", watch: false });
    // A job running in a listed chat, and a service up in one whose chat is archived.
    session("k", 10);
    const chat = store.openThread("chat", "CHAT", "1.1", null, "ada@x.com");
    store.joinThread(chat.id, "k", "chat");
    store.setThreadTitle(chat.id, "修登录");
    session("old", 5);
    const gone = store.openThread("chat", "CHAT", "2.1", null, "ada@x.com");
    store.joinThread(gone.id, "old", "chat");
    store.setArchived("old", true, MANUAL);
    job("j1", "k", "running", 3);
    job("j2", "old", "exited", 2, 8080);
    // And 300 chats, listed and archived, each with jobs long over.
    for (let i = 0; i < 300; i++) {
      session(`s${i}`, 1);
      const t = store.openThread("chat", "CHAT", `3.${i}`, null, "ada@x.com");
      store.joinThread(t.id, `s${i}`, "chat");
      if (i % 2 === 0) store.setArchived(`s${i}`, true, MANUAL);
      job(`x${i}`, `s${i}`, "exited", 1);
    }
    const reader = openStore(dir);
    const counts: Record<string, number> = {};
    const db = reader.db;
    (reader as any).db = new Proxy(db, {
      get: (target, property) => {
        if (property !== "prepare") {
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) => {
          const statement = target.prepare(sql);
          const table = /\bFROM (jobs|sessions|threads)\b/i.exec(sql)?.[1];
          return new Proxy(statement, {
            get: (s, p) => {
              const v = Reflect.get(s, p, s);
              if (p !== "all" && p !== "get") return typeof v === "function" ? v.bind(s) : v;
              return (...args: any[]) => {
                const rows = v.apply(s, args);
                if (table) counts[table] = (counts[table] ?? 0) + (Array.isArray(rows) ? rows.length : rows ? 1 : 0);
                return rows;
              };
            },
          });
        };
      },
    });
    try {
      const viewer = { sub: "ada@x.com", email: "ada@x.com", name: "Ada", role: "member", workspace: "w", device: "d" };
      const open = ops.openJobs!(reader, { viewer, lang: "zh" }) as any[];
      assert.deepEqual(open.map((j) => [j.id, j.chat?.id, j.chat?.archived]), [["j1", "k", false], ["j2", "old", true]]);
      for (const table of ["jobs", "sessions", "threads"]) assert.ok((counts[table] ?? 0) < 30, `${table}: ${counts[table]} rows read`);
      // Scoped archived chatRows returns the archived row when archived=true and omits it when archived is omitted/false,
      // reading only the scoped chat's rows rather than scanning all 300 chats.
      store.setThreadHidden(gone.id, true, MANUAL);
      const activeScoped = ops.chatRows!(reader, { viewer, sessions: ["old"], threads: [] }) as any;
      assert.deepEqual(activeScoped.rows, []);
      for (const k of Object.keys(counts)) delete counts[k];
      const archivedScoped = ops.chatRows!(reader, { viewer, sessions: ["old"], threads: [], archived: true }) as any;
      assert.equal(archivedScoped.rows.length, 1);
      assert.equal(archivedScoped.rows[0].id, "old");
      assert.equal(archivedScoped.rows[0].thread, gone.id);
      assert.ok(archivedScoped.rows[0].archived);
      for (const table of ["jobs", "sessions", "threads"]) {
        assert.ok((counts[table] ?? 0) < 10, `scoped archived chatRows ${table}: ${counts[table]} rows read`);
      }
      // Cross-workspace thread lookup leaks neither rows nor member session keys in scope; explicit session requests
      // echo the requested key uniformly for both unauthorized and non-existent sessions (zero existence oracle) while
      // never expanding unauthorized thread members.
      store.insertSession({ key: "wsb-old", connect: "chat", runtime: "claude", profile: "cc", workspace: "/w/wsb", token: "wsb", createdAt: 5, lastActiveAt: 5, createdBy: "bob@x.com", ws: "ws-b" } as any);
      store.insertSession({ key: "wsb-peer", connect: "chat", runtime: "claude", profile: "cc", workspace: "/w/wsb2", token: "wsb2", createdAt: 5, lastActiveAt: 5, createdBy: "bob@x.com", ws: "ws-b" } as any);
      const wsbThread = store.openThread("chat", "CHAT", "9.1", null, "bob@x.com");
      store.joinThread(wsbThread.id, "wsb-old", "chat");
      store.joinThread(wsbThread.id, "wsb-peer", "chat");
      store.setArchived("wsb-old", true, MANUAL);
      store.setThreadHidden(wsbThread.id, true, MANUAL);
      const wsaViewer = { sub: "ada@x.com", email: "ada@x.com", name: "Ada", role: "member", workspace: "ws-a", home: false, device: "d" };
      assert.deepEqual(ops.chatRows!(reader, { viewer: wsaViewer, sessions: [], threads: [wsbThread.id], archived: true }), { rows: [], scope: [] });
      assert.deepEqual(ops.chatRows!(reader, { viewer: wsaViewer, sessions: ["wsb-old"], threads: [], archived: true }), { rows: [], scope: ["wsb-old"] });
      assert.deepEqual(ops.chatRows!(reader, { viewer: wsaViewer, sessions: ["deleted-key"], threads: [], archived: true }), { rows: [], scope: ["deleted-key"] });

      // Shared Slack origin thread (home=NULL) with a foreign first member (ws-a) and a visible second member (ws-b):
      // scoped chatRows preserves origin/named/connect identically to whole-table chats while excluding ws-a from scope.
      store.insertSession({ key: "slack-wsa", connect: "slack:T1", runtime: "claude", profile: "cc", workspace: "/w/sa", token: "sa", createdAt: 6, lastActiveAt: 6, createdBy: "ada@x.com", ws: "ws-a" } as any);
      store.insertSession({ key: "slack-wsb", connect: "slack:T1", runtime: "claude", profile: "cc", workspace: "/w/sb", token: "sb", createdAt: 7, lastActiveAt: 7, createdBy: "bob@x.com", ws: "ws-b" } as any);
      const sharedSlack = store.openThread("slack:T1", "C1", "77.1", null, "bob@x.com");
      store.insertMessage(newMessage(sharedSlack.id, "77.1", "person", "bob@x.com", "fix the login bug"));
      store.joinThread(sharedSlack.id, "slack-wsa", "slack:T1");
      store.joinThread(sharedSlack.id, "slack-wsb", "slack:T1");
      store.db.prepare("UPDATE sessions SET conv = NULL WHERE key IN ('slack-wsa', 'slack-wsb')").run();
      store.setArchived("slack-wsa", true, MANUAL);
      store.setArchived("slack-wsb", true, MANUAL);
      const wsbViewer = { sub: "bob@x.com", email: "bob@x.com", name: "Bob", role: "member", workspace: "ws-b", home: false, device: "d" };
      const wholeWsb = (ops.chats!(reader, { viewer: wsbViewer, archived: true }) as any[]).find((r) => r.id === "slack-wsb");
      const scopedWsb = ops.chatRows!(reader, { viewer: wsbViewer, sessions: ["slack-wsb"], threads: [], archived: true }) as any;
      assert.ok(wholeWsb, "whole-table archived row for slack-wsb must exist");
      assert.equal(scopedWsb.rows.length, 1);
      assert.deepEqual(scopedWsb.rows[0].origin, wholeWsb.origin);
      assert.deepEqual(scopedWsb.rows[0].named, wholeWsb.named);
      assert.deepEqual(scopedWsb.rows[0].connect, wholeWsb.connect);
      assert.ok(!scopedWsb.scope.includes("slack-wsa"), "foreign ws-a member must not leak into scope");

      // Single-workspace home viewer: first member moved away (ws="handed:ws-b"), remaining member is Slack-only archived
      // (ws=NULL, conv=NULL). Scoped chatRows preserves origin/named identically to whole-table chats without leaking handed key.
      store.insertSession({ key: "handed-first", connect: "slack:T1", runtime: "claude", profile: "cc", workspace: "/w/hf", token: "hf", createdAt: 8, lastActiveAt: 8, createdBy: "ada@x.com", ws: "handed:ws-b" } as any);
      store.insertSession({ key: "slack-home-only", connect: "slack:T1", runtime: "claude", profile: "cc", workspace: "/w/sh", token: "sh", createdAt: 9, lastActiveAt: 9, createdBy: "ada@x.com", ws: null } as any);
      const handedSlack = store.openThread("slack:T1", "C2", "88.1", null, "ada@x.com");
      store.insertMessage(newMessage(handedSlack.id, "88.1", "person", "ada@x.com", "fix the login bug"));
      store.joinThread(handedSlack.id, "handed-first", "slack:T1");
      store.joinThread(handedSlack.id, "slack-home-only", "slack:T1");
      store.db.prepare("UPDATE sessions SET conv = NULL WHERE key IN ('handed-first', 'slack-home-only')").run();
      store.setArchived("handed-first", true, MANUAL);
      store.setArchived("slack-home-only", true, MANUAL);
      const wholeHome = (ops.chats!(reader, { viewer, archived: true }) as any[]).find((r) => r.id === "slack-home-only");
      const scopedHome = ops.chatRows!(reader, { viewer, sessions: ["slack-home-only"], threads: [], archived: true }) as any;
      assert.ok(wholeHome, "whole-table archived row for slack-home-only must exist");
      assert.equal(scopedHome.rows.length, 1);
      assert.deepEqual(scopedHome.rows[0].origin, wholeHome.origin);
      assert.deepEqual(scopedHome.rows[0].named, wholeHome.named);
      assert.ok(!scopedHome.scope.includes("handed-first"), "handed-away member must not leak into scope");

      // Long migrated archived thread (>64 consecutive same-author messages with said_other_known=0) resolves O(1)
      // without triggering SaidUnavailable / SAID_PENDING.
      store.insertMessage(newMessage(gone.id, "2.1", "agent", "old", "earlier agent reply"));
      for (let m = 2; m <= 201; m++) {
        store.insertMessage(newMessage(gone.id, `2.${m}`, "person", "ada@x.com", `person follow-up ${m}`));
      }
      store.db.prepare("UPDATE thread_state SET said_other_known = 0, said_other_n = NULL WHERE thread = ?").run(gone.id);
      const longArchived = ops.chatRows!(reader, { viewer, sessions: ["old"], threads: [], archived: true }) as any;
      assert.equal(longArchived.rows.length, 1);
      assert.equal(longArchived.rows[0].id, "old");
      assert.equal(longArchived.rows[0].last?.text, "person follow-up 201");
    } finally {
      db.close();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
