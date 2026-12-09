// An agent's plugin install card (the Pion station's host_plugins posts it) is a system card (store/card-kinds.ts): a
// person's message never closes it, several wait in one chat beside a conversational card, a store made before the kind
// takes its waiting ones apart as it opens (no user_version), and its outcome goes through the card outbox, whose
// CHECK widens for it. The Node station answers no plugin ask: it keeps a card while the ask the Pion station left in
// the same store waits, and closes one whose ask is not here (a chat handed in from another station).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { cardRequest, pluginAskWaits, SYSTEM_CARD_KINDS, SystemCards } from "../src/sessions/system-cards.ts";
import { cardOutcomeHeads, saveWithCardOutcome } from "../src/store/card-outbox.ts";
import { isSystemCard } from "../src/store/card-kinds.ts";
import { SCHEMA_VERSION } from "../src/store/schema.ts";
import { newMessage } from "../src/store/rows.ts";
import { Store } from "../src/store/store.ts";

const plugin = (request: string) => ({ type: "plugin", plugin: { request, ws: "w", kind: "install", pluginId: "monoid.example.vn", version: "0.1.0", name: "VN", wasmSize: 64 } });

function rig(path = ":memory:") {
  const store = Store.open(path, null);
  store.insertSession({ key: "a", connect: "chat", runtime: "claude", profile: "cc", workspace: "/w/a", token: "a", createdAt: 1, lastActiveAt: 1 });
  const thread = store.openThread("ember", "C1", "1.1", null, null);
  store.joinThread(thread.id, "a", "chat");
  return { store, thread };
}

const waiting = (store: Store) => (store.db.prepare("SELECT n FROM pending_system_cards ORDER BY n").all() as { n: number }[]).map((r) => r.n);

test("a plugin install card is a system card, read as Node's cardRequest reads the others", () => {
  assert.equal(isSystemCard(plugin("pa_1")), true);
  assert.equal(isSystemCard({ type: "options", options: [] }), false);
  assert.ok(SYSTEM_CARD_KINDS.includes("plugin"));
  assert.deepEqual(cardRequest(plugin("pa_1")), { kind: "plugin", id: "pa_1" });
  assert.deepEqual(cardRequest({ type: "plugin", plugin: {} }), { kind: "plugin", id: "" });
});

test("plugin cards wait through what people say, two at once in one chat beside a conversational card, each closed alone", () => {
  const { store, thread } = rig();
  try {
    const [one] = store.insertMessage({ ...newMessage(thread.id, "1.2", "agent", "a", "Plugin install request"), card: plugin("pa_1") });
    const [two] = store.insertMessage({ ...newMessage(thread.id, "1.3", "agent", "a", "Plugin install request"), card: plugin("pa_2") });
    store.insertMessage({ ...newMessage(thread.id, "1.4", "agent", "a", "选一个？"), card: { type: "options", options: [{ label: "A" }] } });
    assert.deepEqual(waiting(store), [one, two]);
    store.insertMessage(newMessage(thread.id, "1.5", "person", "U1", "稍等"));
    assert.deepEqual(waiting(store), [one, two], "a person's message closes neither");
    assert.ok(["1.2", "1.3"].includes(store.pendingCard(thread.id)?.[0].ts ?? ""), "a plugin card, not the conversational one, is what the chat waits on");
    assert.equal(store.withdrawCard("a", thread.id, "1.2"), true);
    assert.deepEqual(waiting(store), [two], "the second still waits");
  } finally { store.close(); }
});

test("the Node station keeps a plugin card while the ask the Pion station left in its store waits, and closes one handed in from another station", () => {
  const { store, thread } = rig();
  try {
    const [kept] = store.insertMessage({ ...newMessage(thread.id, "1.2", "agent", "a", "Plugin install request"), card: plugin("pa_kept") });
    const [handed] = store.insertMessage({ ...newMessage(thread.id, "1.3", "agent", "a", "Plugin install request"), card: plugin("pa_handed") });
    const told: string[] = [];
    const cards = new SystemCards(store, (session, text) => void told.push(`${session}: ${text}`));
    cards.holds("plugin", (card) => pluginAskWaits(store, card.request.id));
    // a store the Pion station never ran in holds no ask: both would close, so the table is made as host_plugins makes it
    assert.equal(pluginAskWaits(store, "pa_kept"), false);
    store.db.exec("CREATE TABLE plugin_asks (id TEXT PRIMARY KEY, status TEXT NOT NULL, expires_at INTEGER NOT NULL)");
    const day = Math.floor(store.now() / 1000) + 86400;
    store.db.prepare("INSERT INTO plugin_asks VALUES ('pa_kept', 'pending', ?)").run(day);
    cards.start();
    assert.equal(cards.settle(["plugin"], thread.id), 0, "the start's pass closed it already");
    assert.deepEqual(waiting(store), [kept], "the waiting ask's card kept, the handed-in one closed");
    assert.equal(store.db.prepare("SELECT viewer FROM closed_cards WHERE thread = ? AND n = ?").get(thread.id, handed)?.viewer, "a", "closed as its author");
    // answered on the Pion station (or past its time): closed as the chat is next looked at
    store.db.prepare("UPDATE plugin_asks SET status = 'approved' WHERE id = 'pa_kept'").run();
    assert.equal(cards.settle(["plugin"], thread.id), 1);
    assert.deepEqual(waiting(store), []);
    assert.ok(told.at(-1)?.startsWith("a: Your card for plugin request pa_kept was closed"), JSON.stringify(told));
  } finally { store.close(); }
});

test("a store made before plugin cards takes its waiting one apart as it opens, keeps user_version, and widens the outbox for its outcome", () => {
  const dir = mkdtempSync(join(tmpdir(), "plugin-cards-"));
  const file = join(dir, "stillfail.db");
  try {
    const before = rig(file);
    const old = (col: string) => `(CASE WHEN ${col} IS NULL OR NOT json_valid(${col}) THEN 0 ELSE COALESCE(json_extract(${col}, '$.type') = 'login' OR json_type(${col}, '$.vault') = 'object' OR json_type(${col}, '$.adb') = 'object' OR json_type(${col}, '$.rig') = 'object' OR json_type(${col}, '$.signin') = 'object' OR json_type(${col}, '$.password') = 'object', 0) END)`;
    before.store.db.exec(`DROP TRIGGER pending_system_cards_post; DROP TRIGGER pending_cards_post;
      CREATE TRIGGER pending_system_cards_post AFTER INSERT ON entries WHEN NEW.kind = 'message' AND ${old("NEW.card")} BEGIN
        INSERT OR IGNORE INTO pending_system_cards VALUES (NEW.thread, NEW.n); END;
      CREATE TRIGGER pending_cards_post AFTER INSERT ON entries WHEN NEW.kind = 'message' AND (NEW.card IS NOT NULL OR NEW.options IS NOT NULL) AND NOT ${old("NEW.card")} BEGIN
        INSERT INTO pending_cards VALUES (NEW.thread, NEW.n) ON CONFLICT (thread) DO UPDATE SET n = excluded.n WHERE excluded.n > pending_cards.n; END;
      DROP TABLE IF EXISTS card_outbox; DROP TABLE IF EXISTS card_outbox_head; DROP TABLE IF EXISTS card_outbox_meta;
      CREATE TABLE card_outbox_meta(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL,next_id INTEGER NOT NULL) WITHOUT ROWID;
      INSERT INTO card_outbox_meta VALUES(1,1,0);
      CREATE TABLE card_outbox(thread INTEGER NOT NULL,ts TEXT NOT NULL,id INTEGER NOT NULL,agent TEXT NOT NULL,
        field TEXT NOT NULL CHECK(field IN ('adb','password','rig','signin','vault')),close_card INTEGER NOT NULL CHECK(close_card IN (0,1)),
        outcome TEXT NOT NULL,PRIMARY KEY(thread,ts,id)) WITHOUT ROWID;
      CREATE TABLE card_outbox_head(id INTEGER PRIMARY KEY,thread INTEGER NOT NULL,ts TEXT NOT NULL);`);
    const [n] = before.store.insertMessage({ ...newMessage(before.thread.id, "1.2", "agent", "a", "Plugin install request"), card: plugin("pa_1") });
    assert.deepEqual(waiting(before.store), [], "as before: waiting as a conversational card");
    assert.equal(before.store.db.prepare("SELECT n FROM pending_cards WHERE thread = ?").get(before.thread.id)?.n, n);
    const pw = { thread: before.thread.id, ts: "pw", agent: "a", field: "password" as const, close: true, outcome: { status: "granted" } };
    saveWithCardOutcome(before.store.db, pw, () => {});
    before.store.close();

    const after = Store.open(file, null);
    try {
      assert.deepEqual(waiting(after), [n], "taken apart: waiting as a system card");
      assert.equal(after.db.prepare("SELECT COUNT(*) AS n FROM pending_cards").get()?.n, 0);
      assert.equal(after.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name IN ('pending_system_cards_post', 'pending_cards_post') AND sql LIKE '%$.plugin%'").get()?.n, 2);
      assert.equal(after.db.prepare("PRAGMA user_version").get()?.user_version, SCHEMA_VERSION);
      after.insertMessage(newMessage(before.thread.id, "1.3", "person", "U1", "ok"));
      assert.deepEqual(waiting(after), [n], "a person's message no longer closes it");
      const outcome = { thread: before.thread.id, ts: "1.2", agent: "a", field: "plugin" as const, close: true, outcome: { status: "approved", by: "lin@example.com" } };
      saveWithCardOutcome(after.db, outcome, () => {});
      assert.deepEqual(cardOutcomeHeads(after.db, "0").map(({ id: _id, ...rest }) => rest), [pw, outcome], "the one waiting kept, the plugin's queued");
    } finally { after.close(); }
    // opened once more: nothing to change
    const sqlOf = (db: DatabaseSync) => db.prepare("SELECT group_concat(sql, ';') AS s FROM sqlite_master WHERE name IN ('pending_system_cards_post', 'pending_cards_post')").get()?.s;
    const raw = new DatabaseSync(file);
    const was = sqlOf(raw);
    raw.close();
    const again = Store.open(file, null);
    try { assert.equal(sqlOf(again.db), was); } finally { again.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
