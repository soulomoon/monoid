// The actor checks context on the station writer when a cap blocks a turn. This Store query has no
// reader READ_OPS entry, so its scale check lives here instead of scale-reads.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HAS_RUN_IN_CONTEXT, Store } from "../src/store/store.ts";

for (const scale of [1, 3]) {
  const others = 200 * scale;
  const earlier = 1000 * scale;
  test(`cap context seeks only the current transcript with ${others} unrelated sessions and ${earlier} earlier turns`, () => {
    const store = Store.open(":memory:");
    try {
      const db = store.db;
      const session = db.prepare(`INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, runtime_session_id)
        VALUES (?1, 'ember', 'chat', 'claude', 'a', '/w', ?1, 0, 0, 'current')`);
      const transcript = db.prepare(`INSERT INTO runtime_sessions (session_key, id, profile, at, runtime)
        VALUES (?, ?, 'a', ?, 'claude')`);
      const turn = db.prepare(`INSERT INTO turns (id, session_key, kind, profile, started_at, ended_at, outcome, detail)
        VALUES (?1, ?2, 'input', 'a', ?3, ?3, ?4, ?5)`);
      const since = 10_000;
      db.exec("BEGIN IMMEDIATE");
      session.run("mine");
      transcript.run("mine", "old", 0);
      transcript.run("mine", "current", since);
      for (let i = 1; i <= earlier; i++) turn.run(`old-${i}`, "mine", since - i, "completed", null);
      for (let i = 0; i < others; i++) {
        const key = `other-${i}`;
        session.run(key);
        transcript.run(key, "current", since);
        turn.run(key, key, since + i, "completed", null);
      }
      turn.run("queued", "mine", since + 1, "failed", "other: session_cap");
      db.exec("COMMIT");

      const row = store.getSession("mine")!;
      const check = (expected: boolean) => {
        assert.equal(store.hasRunInContext(row), expected);
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${HAS_RUN_IN_CONTEXT}`)
          .all(row.key, row.runtimeSessionId, row.runtime, row.profile).map((r) => r.detail).join("\n");
        assert.match(plan, /SEARCH s USING INDEX .*\(key=\?\)/, plan);
        assert.match(plan, /SEARCH r USING INDEX .*\(session_key=\? AND id=\?\)/, plan);
        assert.match(plan, /SEARCH prior USING COVERING INDEX sqlite_autoindex_runtime_sessions_\d+ \(session_key=\?\)/, plan);
        assert.match(plan, /SEARCH t USING INDEX turns_by_end \(session_key=\? AND ended_at>\?\)/, plan);
        assert.doesNotMatch(plan, /\bSCAN\b|TEMP B-TREE/, plan);
      };
      check(false);
      db.exec("UPDATE sessions SET cwd = '/project' WHERE key = 'mine'");
      check(true);
      db.exec("UPDATE runtime_sessions SET runtime = 'codex' WHERE session_key = 'mine' AND id = 'current'");
      check(false);
      db.exec("UPDATE runtime_sessions SET runtime = 'claude', profile = 'b' WHERE session_key = 'mine' AND id = 'current'");
      check(false);
      db.exec("UPDATE sessions SET cwd = NULL WHERE key = 'mine'");
      db.exec("DELETE FROM runtime_sessions WHERE session_key = 'mine' AND id = 'current'");
      check(true);
      transcript.run("mine", "current", since);
      check(false);
      db.exec("UPDATE runtime_sessions SET profile = NULL WHERE session_key = 'mine' AND id = 'current'");
      check(false);
      db.exec("DELETE FROM runtime_sessions WHERE session_key = 'mine' AND id = 'old'");
      check(true);
      transcript.run("mine", "old", 0);
      check(false);
      turn.run("first", "mine", since, "completed", null);
      check(true);
    } finally {
      store.close();
    }
  });
}
