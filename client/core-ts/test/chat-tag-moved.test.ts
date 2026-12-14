// `chat_tag_set` (schema.ts `chatTagsMoved`) writes only the tag rows that differ: the same tags said again (another
// order, one twice) with no column moved write no row of `chat_tag`; a tag added inserts that one row alone, a tag
// taken out deletes that one alone; a column moved updates each row in place. What it leaves is what the trigger made
// before (every row deleted and put again) leaves, over a random run of writes; and a database with that older trigger
// takes the new one without `chat_tag` made again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { CHAT_MADE, CHAT_MADE_ALT, CHAT_REMAKE, ensureChatColumns, migrate } from "../src/db/schema.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";

const derive = () => ({ state: null, watched: false });

function made(): NodeSql {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  migrate(sql);
  ensureChatColumns(sql, derive);
  return sql;
}

/// `chat_tag_set` as it was made before: every tag row of the record deleted and put again.
function withOldTrigger(sql: NodeSql): void {
  const now = String(sql.all("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'chat_tag_set'")[0]![0]);
  const begin = now.indexOf("BEGIN");
  const insert = String(sql.all("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'chat_tag_put'")[0]![0]);
  const put = insert.slice(insert.indexOf("INSERT OR REPLACE INTO chat_tag"), insert.lastIndexOf("END"));
  const old = `${now.slice(0, begin)}BEGIN
        DELETE FROM chat_tag WHERE station = old.station AND archived = old.archived AND id = old.id;
        ${put.trim()}
      END`;
  sql.exec("DROP TRIGGER chat_tag_set");
  sql.exec(old);
}

const put = (sql: NodeSql, id: string, json: unknown, cols: { last_active?: number; unread?: number | null; pinned_at?: number | null } = {}) =>
  sql.run("INSERT INTO chat (station, id, archived, ord, last_active, pinned_at, unread, mine, json, made) VALUES ('ws/st', ?, 0, 1, ?, ?, ?, 1, ?, ?)", [
    id,
    cols.last_active ?? 5,
    cols.pinned_at ?? null,
    cols.unread ?? null,
    JSON.stringify(json),
    CHAT_MADE,
  ]);

/// As this core's writer updates a record (collection.ts PUT_CHAT): its JSON and columns, `made` alternated.
const update = (sql: NodeSql, id: string, json: unknown, cols: { last_active?: number; unread?: number | null; pinned_at?: number | null; archived?: number } = {}) =>
  sql.run(
    `UPDATE chat SET json = ?, last_active = coalesce(?, last_active), pinned_at = ?, unread = ?, archived = coalesce(?, archived),
       made = CASE made WHEN ${CHAT_MADE} THEN ${CHAT_MADE_ALT} ELSE ${CHAT_MADE} END WHERE station = 'ws/st' AND id = ?`,
    [JSON.stringify(json), cols.last_active ?? null, cols.pinned_at ?? null, cols.unread ?? null, cols.archived ?? null, id],
  );

const tagRows = (sql: NodeSql) => sql.all("SELECT * FROM chat_tag ORDER BY station, archived, id, tag");
const changes = (sql: NodeSql) => Number(sql.all("SELECT total_changes()")[0]![0]);

/// The rows of `chat_tag` a write changed (inserted, updated or deleted by its triggers), its own row of `chat` apart.
function tagWrites(sql: NodeSql, write: () => void): number {
  const before = changes(sql);
  write();
  return changes(sql) - before;
}

test("the same tags said again write no row of chat_tag; one added or taken out writes that row alone", () => {
  const sql = made();
  // (`chat_counts` is kept by triggers of its own: the record's counted columns kept still, it writes nothing either)
  put(sql, "c1", { tags: ["a", "b", "c"] });
  assert.deepEqual(tagRows(sql).map((r) => r[0]), ["a", "b", "c"]);
  const counted = (write: () => void) => tagWrites(sql, write) - 1;

  assert.equal(counted(() => update(sql, "c1", { tags: ["c", "a", "b"] }, { last_active: 5 })), 0, "another order: no row written");
  assert.equal(counted(() => update(sql, "c1", { tags: ["a", "b", "c", "a"] }, { last_active: 5 })), 0, "a tag twice: no row written");
  assert.equal(counted(() => update(sql, "c1", { tags: ["a", "b", "c", "d"] }, { last_active: 5 })), 1, "a tag added: its row inserted alone");
  assert.deepEqual(tagRows(sql).map((r) => r[0]), ["a", "b", "c", "d"]);
  assert.equal(counted(() => update(sql, "c1", { tags: ["a", "c", "d"] }, { last_active: 5 })), 1, "a tag taken out: its row deleted alone");
  assert.deepEqual(tagRows(sql).map((r) => r[0]), ["a", "c", "d"]);
  assert.equal(counted(() => update(sql, "c1", { tags: ["c", "d", "e"] }, { last_active: 5 })), 2, "one for another: one deleted, one inserted");
  assert.equal(counted(() => update(sql, "c1", { tags: ["c", "d", "e"] }, { last_active: 9 })), 3, "a column moved: each row updated in place, none deleted");
  assert.deepEqual([...new Set(sql.all("SELECT last_active FROM chat_tag").map((r) => Number(r[0])))], [9]);

  // The trigger as it was before: each of those deleted every row and put them all again.
  const old = made();
  withOldTrigger(old);
  put(old, "c1", { tags: ["a", "b", "c"] });
  assert.equal(tagWrites(old, () => update(old, "c1", { tags: ["c", "a", "b"] }, { last_active: 5 })) - 1, 6, "before: 3 deleted, 3 put again");
  sql.close();
  old.close();
});

test("what the trigger leaves is what deleting every row and putting them again left, over a random run of writes", () => {
  const now = made();
  const old = made();
  withOldTrigger(old);
  let seed = 7;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const pool = ["a", "b", "c", "d", "", "a"];
  const ids = ["c1", "c2", "c3"];
  for (const sql of [now, old]) for (const id of ids) put(sql, id, { tags: ["a"] });
  for (let step = 0; step < 400; step++) {
    const id = ids[rand(ids.length)]!;
    const tags: unknown[] = [];
    for (let i = rand(5); i > 0; i--) tags.push(pool[rand(pool.length)]);
    if (rand(8) === 0) tags.push(7);
    const json = rand(10) === 0 ? { tags: "a" } : { tags, project: rand(3) === 0 ? "P" : undefined, hidden: rand(4) === 0 };
    const cols = { last_active: rand(3), unread: rand(3) === 0 ? null : rand(2), pinned_at: rand(4) === 0 ? 11 : null, archived: rand(20) === 0 ? 1 - Number(now.all("SELECT archived FROM chat WHERE id = ?", [id])[0]![0]) : undefined };
    for (const sql of [now, old]) update(sql, id, json, cols);
    assert.deepEqual(tagRows(now), tagRows(old), `step ${step}`);
  }
  assert.ok(tagRows(now).length > 0);
  now.close();
  old.close();
});

test("a database with the older chat_tag_set takes the new one without chat_tag made again", () => {
  const sql = made();
  withOldTrigger(sql);
  put(sql, "c1", { tags: ["a", "b"] });
  const before = tagRows(sql);
  const later: string[] = [];
  ensureChatColumns(sql, derive, undefined, later);
  assert.ok(!later.includes(CHAT_REMAKE), `nothing made again: ${later.join(", ")}`);
  assert.deepEqual(sql.all("SELECT value FROM meta WHERE key = ?", [CHAT_REMAKE]), []);
  assert.match(String(sql.all("SELECT sql FROM sqlite_master WHERE name = 'chat_tag_set'")[0]![0]), /NOT EXISTS \(SELECT 1 FROM chat_tag AS h/);
  assert.deepEqual(tagRows(sql), before);
  assert.equal(tagWrites(sql, () => update(sql, "c1", { tags: ["b", "a"] }, { last_active: 5 })) - 1, 0);
  // Opened again: nothing to do.
  const again: string[] = [];
  assert.deepEqual(ensureChatColumns(sql, derive, undefined, again), { rows: 0, read: 0, bytes: 0 });
  assert.deepEqual(again, []);
  sql.close();
});
