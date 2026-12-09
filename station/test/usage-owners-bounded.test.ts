import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "../src/store/store.ts";
import { makeStore } from "./reference/store.ts";
import { usage } from "./reference/usage.ts";

test("automated usage owner fallback stays O(1) bounded and index-ordered as session history grows", () => {
  const store = Store.open(":memory:");
  const db = store.db;
  try {
    store.insertSession({
      key: "cron",
      connect: "ember",
      runtime: "claude",
      profile: "cc",
      workspace: "/w/cron",
      token: "cron",
      createdAt: 1,
      lastActiveAt: 1,
      createdBy: null,
      ws: null,
    });
    const home = store.openThreadOf("ember", "CHAT", "100.1", "Cron chat", null, "cron");
    store.joinThread(home.id, "cron", "ember");

    // Populate an unowned automated session across N joined threads, N turns, N non-person entries,
    // and N automated usage_15m quarters (with the queried window covering only the latest day).
    const DAY = 86_400_000;
    const QUARTER = 900_000;
    const latestAt = 500 * DAY + 1000;
    const addHistory = (from: number, to: number) => {
      db.exec("BEGIN");
      const insTurn = db.prepare("INSERT INTO turns (id, session_key, kind, started_at, person) VALUES (?, 'cron', 'job', ?, 'system:auto')");
      const insEntry = db.prepare("INSERT INTO entries (thread, n, kind, author_kind, author, text, at) VALUES (?, ?, 'message', 'agent', 'cron', 'tick', ?)");
      for (let i = from; i <= to; i++) {
        const extra = store.openThread("slack:T1", "C1", `ts-${i}`, null, null);
        store.joinThread(extra.id, "cron", "slack:T1");
        insTurn.run(`t-${i}`, i * 1000);
        insEntry.run(home.id, i, i * 1000);
      }
      db.exec("COMMIT");
      const calls: unknown[] = [];
      for (let i = from; i <= to; i++) {
        calls.push([
          {
            id: `u-${i}`,
            at: i * QUARTER + 10,
            model: "claude-opus-5-5",
            subagent: false,
            fast: false,
            input: 10,
            cacheRead: 0,
            cacheWrite: 0,
            cacheWriteLong: 0,
            output: 5,
            calls: 1,
            context: null,
            window: null,
          },
          { turn: null, person: "system:auto", thread: home.id, profile: "cc" },
        ]);
      }
      store.recordUsage(`/cron-${from}.jsonl`, { session: "cron", offset: to, model: null }, "claude", calls as never);
    };

    // One automated call in the queried day window so owner fallback runs for `cron`.
    store.recordUsage("/cron-now.jsonl", { session: "cron", offset: 1, model: null }, "claude", [[
      {
        id: "u-now",
        at: latestAt,
        model: "claude-opus-5-5",
        subagent: false,
        fast: false,
        input: 10,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWriteLong: 0,
        output: 5,
        calls: 1,
        context: null,
        window: null,
      },
      { turn: null, person: "system:auto", thread: home.id, profile: "cc" },
    ]] as never);

    let visits = 0;
    let homeLookups = 0;
    const plans: Record<string, string[]> = {};
    db.function("visited_owner_fallback", (x) => {
      visits++;
      return x;
    });

    const instrument = (sql: string): { observed: string; label: string | null } => {
      if (sql === "SELECT id, surface, created_by FROM threads WHERE home = ? ORDER BY id ASC LIMIT 1") {
        homeLookups++;
        return {
          label: "threads_home",
          observed: sql.replace("WHERE home = ?", "WHERE home = ? AND visited_owner_fallback(id)=id"),
        };
      }
      if (sql === "SELECT t.created_by FROM thread_sessions ts JOIN threads t ON t.id = ts.thread WHERE ts.session = ? ORDER BY ts.rowid ASC LIMIT 1") {
        return {
          label: "thread_sessions",
          observed: sql.replace("WHERE ts.session = ?", "WHERE ts.session = ? AND visited_owner_fallback(ts.thread)=ts.thread"),
        };
      }
      if (sql === "SELECT person FROM turns WHERE session_key = ? ORDER BY started_at ASC LIMIT 1") {
        return {
          label: "turns",
          observed: sql.replace("WHERE session_key = ?", "WHERE session_key = ? AND visited_owner_fallback(started_at)=started_at"),
        };
      }
      if (sql === "SELECT author FROM entries WHERE thread = ? AND kind = 'message' AND author_kind = 'person' ORDER BY n ASC LIMIT 1") {
        return {
          label: "entries",
          observed: sql.replace("WHERE thread = ?", "WHERE thread = ? AND visited_owner_fallback(n)=n"),
        };
      }
      if (sql === "SELECT scope, quarter FROM usage_15m WHERE session = ? LIMIT 1") {
        return {
          label: "usage_15m_first_q",
          observed: sql.replace("WHERE session = ?", "WHERE session = ? AND visited_owner_fallback(quarter)=quarter"),
        };
      }
      if (sql === "SELECT person FROM usage_15m WHERE session = ? AND scope = ? AND quarter = ? AND person != '' AND person != 'system:auto' LIMIT 1") {
        return {
          label: "usage_15m_q_person",
          observed: sql.replace("WHERE session = ?", "WHERE session = ? AND visited_owner_fallback(quarter)=quarter"),
        };
      }
      return { label: null, observed: sql };
    };

    const runUsage = () => {
      visits = 0;
      homeLookups = 0;
      const reader = makeStore(db, ".");
      const traced = new Proxy(db, {
        get(target, property) {
          if (property === "prepare") return (sql: string) => {
            const { observed, label } = instrument(sql);
            if (label !== null) {
              const args = label === "entries" ? [home.id] : label === "usage_15m_q_person" ? ["cron", "", 1] : ["cron"];
              const origPlan = target.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => String(r.detail));
              const obsPlan = target.prepare(`EXPLAIN QUERY PLAN ${observed}`).all(...args).map((r) => String(r.detail));
              assert.deepEqual(obsPlan, origPlan, `instrumentation preserved query plan for ${label}`);
              plans[label] = origPlan;
              return target.prepare(observed);
            }
            return target.prepare(sql);
          };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      Object.defineProperty(reader, "db", { value: traced, configurable: true });
      const page = usage(reader, "en", BigInt(500 * DAY), BigInt(501 * DAY), 0n, false);
      assert.equal(page.owners, undefined, "unowned automated session stays unowned");
      assert.equal(homeLookups, 1, "threads WHERE home = ? is queried once per session");
      return visits;
    };

    addHistory(1, 40);
    const before = runUsage();
    assert.ok(before > 0, "fallback queries ran and were traced");

    addHistory(41, 400);
    const after = runUsage();
    assert.equal(after, before, `fallback visited ${before} rows at N=40, then ${after} rows at N=400`);

    for (const label of ["threads_home", "thread_sessions", "turns", "entries", "usage_15m_first_q", "usage_15m_q_person"]) {
      const detail = (plans[label] ?? []).join("\n");
      assert.ok(detail.length > 0, `observed query plan for ${label}`);
      assert.doesNotMatch(detail, /\bSCAN\b/, `${label} must not full-scan: ${detail}`);
      assert.doesNotMatch(detail, /TEMP B-TREE/, `${label} must not sort in temp B-tree: ${detail}`);
    }
  } finally {
    store.close();
  }
});
