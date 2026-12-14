// Accounts reads the cooldowns kept in profile_spent once, on the station writer, as it first weighs an account. This
// Store query has no reader READ_OPS entry, so its scale check lives here instead of scale-reads.test.ts: its rows past
// strike decay are deleted by `profile_spent_until`, and what is left is read by it, newest first, a thousand at most.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PROFILE_SPENT_LIST, PROFILE_SPENT_PURGE, Store } from "../src/store/store.ts";

for (const scale of [1, 3]) {
  const stale = 2000 * scale;
  const live = 400 * scale;
  test(`profile_spent drops ${stale} decayed rows and reads at most 1000 of ${live} live ones by its index`, () => {
    const store = Store.open(":memory:");
    try {
      const db = store.db;
      const put = db.prepare("INSERT INTO profile_spent (account, scope, spent_at, until_at, strikes, is_api) VALUES (?1, '', ?2, ?3, 1, 0)");
      const since = 1_000_000;
      db.exec("BEGIN IMMEDIATE");
      for (let i = 0; i < stale; i++) put.run(`stale-${i}`, since - 10_000 - i, since - 1 - i);
      for (let i = 0; i < live; i++) put.run(`live-${i}`, since, since + i);
      db.exec("COMMIT");

      const purge = db.prepare(`EXPLAIN QUERY PLAN ${PROFILE_SPENT_PURGE}`).all(since).map((r) => r.detail).join("\n");
      assert.match(purge, /SEARCH profile_spent USING (COVERING )?INDEX profile_spent_until \(until_at<\?\)/, purge);
      const list = db.prepare(`EXPLAIN QUERY PLAN ${PROFILE_SPENT_LIST}`).all().map((r) => r.detail).join("\n");
      assert.match(list, /USING (COVERING )?INDEX profile_spent_until/, list);
      assert.doesNotMatch(list, /TEMP B-TREE/, list);

      const rows = store.listProfileSpent(since);
      assert.equal(rows.length, Math.min(live, 1000));
      assert.equal(rows[0]!.account, `live-${live - 1}`, "newest end first");
      assert.equal((db.prepare("SELECT count(*) AS n FROM profile_spent WHERE until_at < ?1").get(since) as { n: number }).n, 0, "decayed rows deleted");
    } finally {
      store.close();
    }
  });
}
