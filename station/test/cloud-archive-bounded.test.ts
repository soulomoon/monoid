// The store's reads for the cloud archive (src/store/cloud-archive.ts) seek by a key or an index, whatever else the
// station holds: none walks every thread, entry, session or turn.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cloudConversation, cloudEvictInTx, cloudEvictedThreads, cloudReceipts, cloudRows, transcriptReferencedOutside } from "../src/store/cloud-archive.ts";
import { Store } from "../src/store/store.ts";

const BIG = new Set(["threads", "entries", "letters", "sessions", "turns", "thread_sessions", "runtime_sessions", "opened_chats", "cloud_archives", "deliveries", "pending_cards", "pending_system_cards"]);

test("a conversation's reads for its cloud archive seek, whatever else the station holds", () => {
  const store = Store.open(":memory:");
  const db = store.db;
  try {
    db.exec("BEGIN");
    const session = db.prepare("INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, archived_at) VALUES (?, 'c', 'thread', 'claude', 'cc', '/w', ?, 1, 1, 2)");
    const thread = db.prepare("INSERT INTO threads (id, surface, channel, thread_ts, created_at) VALUES (?, 's', 'C', ?, 1)");
    const joined = db.prepare("INSERT INTO thread_sessions (thread, session, connect, joined_at) VALUES (?, ?, 'c', 1)");
    const entry = db.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at) VALUES (?, ?, 'message', ?, 'person', 'p', 't', 1)");
    const turn = db.prepare("INSERT INTO turns (id, session_key, kind, started_at, ended_at) VALUES (?, ?, 'prompt', ?, ?)");
    for (let i = 1; i <= 800; i++) {
      session.run(`s${i}`, `tok${i}`);
      thread.run(i, `t${i}`);
      joined.run(i, `s${i}`);
      for (let n = 1; n <= 5; n++) entry.run(i, n, `m${i}-${n}`);
      turn.run(`u${i}`, `s${i}`, i, i + 1);
    }
    db.exec("COMMIT");
    db.exec("ANALYZE");
    const asked: string[] = [];
    const prepare = (sql: string) => db.prepare(sql);
    const seen = new Proxy(db, {
      get(target, property) {
        if (property === "prepare") return (sql: string) => { asked.push(sql); return target.prepare(sql); };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const conv = cloudConversation(seen, "s7");
    assert.deepEqual(conv.threads, [7]);
    assert.equal(conv.blocked, null);
    for (const _ of cloudRows(seen, conv)) { /* each page */ }
    cloudReceipts(seen, "s7");
    cloudEvictedThreads(seen, [7]);
    transcriptReferencedOutside(seen, "claude", "r1", new Set(["s7"]));
    db.exec("BEGIN IMMEDIATE");
    assert.equal(cloudEvictInTx(seen, { anchor: "s7", members: ["s7"], threads: [7], maxArchivedAt: 2, maxN: { "7": [5, 0] }, targets: [] }, 3), true);
    db.exec("ROLLBACK");
    const scans: string[] = [];
    for (const sql of new Set(asked)) {
      if (sql.startsWith("PRAGMA") || /^\s*(BEGIN|COMMIT|ROLLBACK)/.test(sql)) continue;
      const numbered = [...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1]));
      const args = numbered.length > 0 ? Math.max(...numbered) : (sql.match(/\?/g) ?? []).length;
      const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array.from({ length: Math.max(args, 0) }, () => null)).map((r) => String((r as { detail: string }).detail));
      for (const step of plan) {
        const m = /^SCAN (\w+)(?! USING)/.exec(step);
        if (m !== null && BIG.has(m[1]!) && !/USING (COVERING )?INDEX|USING INTEGER PRIMARY KEY|USING ROWID/.test(step)) scans.push(`${step} :: ${sql.replace(/\s+/g, " ").slice(0, 160)}`);
      }
    }
    assert.deepEqual(scans, [], "every read seeks");
  } finally {
    store.close();
  }
});
