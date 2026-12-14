import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { PlainStore } from "../src/vault/plain.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";
import { vaultWriteGate } from "../src/vault/write-gate.ts";
import { initializeUseIndex } from "../src/vault/use-index.ts";
import { UnaccountedSchema, installSchema } from "../src/vault/schema-install.ts";
import { withoutUseReader } from "./vault-no-reader.ts";

// A new station process makes its vault on the database the one serving writes to (a handover). Its connections here
// wait for no one (SQLite's default busy timeout, 0): what the new one does must not need the write the old one holds.

const common = (dir: string) => ({ proxy: {} as never, data: dir, now: () => 1_000_000, home: () => "w", lock: () => null,
  hub: { store: { getSession: () => ({ archivedAt: null }), subscribe: () => {} } } as never });

function vault(db: DatabaseSync, dir: string) {
  return new Secrets({ ...common(dir), db: withoutUseReader(db), plain: new PlainStore(db), vaults: new VaultStore(db) });
}

function serving() {
  const dir = mkdtempSync(join(tmpdir(), "vault-schema-handover-")), path = join(dir, "stillfail.db");
  const old = new DatabaseSync(path);
  old.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE vault_grants(ws TEXT NOT NULL,id TEXT NOT NULL,session TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(ws,id))`);
  vault(old, dir);
  return { dir, path, old };
}

test("a new process makes its vault while the one serving holds the write: nothing of it waits for that write", () => {
  const { dir, path, old } = serving();
  // (the one serving in the middle of a write: before, the new one's use index read its schema in a deferred
  // transaction and then wrote, refused at once, "database is locked", and the station stopped by itself)
  old.exec("BEGIN IMMEDIATE");
  old.prepare("INSERT INTO vault_grants(ws,id,session,body) VALUES('w','g','s','{}')").run();
  const next = new DatabaseSync(path);
  try {
    assert.doesNotThrow(() => vault(next, dir));
    assert.equal(next.isTransaction, false, "no transaction left open");
    old.exec("COMMIT");
    assert.equal((next.prepare("SELECT count(*) AS n FROM vault_grants").get() as { n: number }).n, 1, "the old one's write went in");
  } finally { next.close(); old.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("what a vault index lacks is put in with the write taken first, all of it at once", () => {
  const { dir, path, old } = serving();
  // (a station of before: a trigger and a backfill's first row not there yet)
  old.exec("DROP TRIGGER vault_use_lookup_add; DELETE FROM vault_use_backfill_all; DELETE FROM vault_rebox_backfill");
  // While another holds the write it is not begun at all (here, waiting for no one, refused at its start)...
  old.exec("BEGIN IMMEDIATE");
  const next = new DatabaseSync(path);
  try {
    assert.throws(() => vault(next, dir), /database is locked/);
    assert.equal(next.isTransaction, false, "refused before it began");
    assert.equal(next.prepare("SELECT 1 FROM sqlite_master WHERE name = 'vault_use_lookup_add'").get(), undefined);
    // ...and taken once it is free.
    old.exec("COMMIT");
    vault(next, dir);
    assert.equal(next.isTransaction, false);
    assert.ok(next.prepare("SELECT 1 FROM sqlite_master WHERE name = 'vault_use_lookup_add'").get(), "the trigger made");
    assert.ok(next.prepare("SELECT 1 FROM vault_use_backfill_all WHERE id = 1").get(), "the use index's backfill begun again");
    assert.ok(next.prepare("SELECT 1 FROM vault_rebox_backfill WHERE id = 1").get(), "the rebox index's too");
  } finally { next.close(); old.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("inside a transaction of its caller's, a vault index's schema goes in that transaction", () => {
  const { dir, old } = serving();
  try {
    old.exec("DROP TRIGGER vault_use_lookup_add; BEGIN IMMEDIATE");
    initializeUseIndex(old);
    assert.ok(old.prepare("SELECT 1 FROM sqlite_master WHERE name = 'vault_use_lookup_add'").get());
    assert.equal(old.isTransaction, true, "the caller's transaction is still its own");
    old.exec("ROLLBACK");
    assert.equal(old.prepare("SELECT 1 FROM sqlite_master WHERE name = 'vault_use_lookup_add'").get(), undefined, "rolled back with it");
  } finally { old.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a vault schema with a statement installSchema cannot tell is done is refused at once, saying which", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const base = `CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY) WITHOUT ROWID;
      -- a comment; with a semicolon
      CREATE TRIGGER IF NOT EXISTS t_add AFTER INSERT ON t BEGIN DELETE FROM t WHERE id < 0; END;
      INSERT OR IGNORE INTO t (id) VALUES (1);`;
    installSchema(db, "fine", base, ["SELECT 1 FROM t WHERE id = 1"]);
    for (const [what, extra, rows] of [
      ["a trigger from before dropped", "DROP TRIGGER IF EXISTS t_old;", ["SELECT 1 FROM t WHERE id = 1"]],
      ["a column added", "ALTER TABLE t ADD COLUMN x TEXT;", ["SELECT 1 FROM t WHERE id = 1"]],
      ["a row changed", "UPDATE t SET id = 2 WHERE id = 1;", ["SELECT 1 FROM t WHERE id = 1"]],
      ["a trigger made without IF NOT EXISTS", "CREATE TRIGGER t_new AFTER DELETE ON t BEGIN SELECT 1; END;", ["SELECT 1 FROM t WHERE id = 1"]],
      ["an insert no row query looks for", "", []],
    ] as const) {
      assert.throws(() => installSchema(db, "bad", `${base}\n${extra}`, [...rows]), UnaccountedSchema, what);
    }
    assert.equal(db.isTransaction, false, "refused before anything began");
  } finally { db.close(); }
});

const legacyTables = `
  CREATE TABLE IF NOT EXISTS vaults(ws TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(ws,id));
  INSERT INTO vaults VALUES ('w','v',1,'{}');
  CREATE TABLE vault_boxes(ws TEXT, device TEXT, body TEXT, PRIMARY KEY(ws, device));
  CREATE TABLE vault_asks(ws TEXT, vault TEXT, device TEXT, box TEXT, at INTEGER, body TEXT, PRIMARY KEY(ws, vault, device)) WITHOUT ROWID;
  CREATE INDEX vault_asks_vault_at ON vault_asks(ws, vault, at DESC, device);
`;

const legacyTriggers = `
  CREATE TRIGGER vault_deleted_asks_insert AFTER INSERT ON vaults WHEN json_extract(NEW.body,'$.deleted')
    BEGIN DELETE FROM vault_asks WHERE ws=NEW.ws AND vault=NEW.id; END;
  CREATE TRIGGER vault_deleted_asks_update AFTER UPDATE OF body ON vaults WHEN json_extract(NEW.body,'$.deleted')
    BEGIN DELETE FROM vault_asks WHERE ws=NEW.ws AND vault=NEW.id; END;
`;

function oldRows(db: DatabaseSync, device: string, at: number, body: string) {
  db.prepare("INSERT OR REPLACE INTO vault_boxes VALUES ('w', ?, ?)").run(device, body);
  db.prepare("INSERT OR REPLACE INTO vault_asks VALUES ('w', 'v', ?, 'old', ?, ?)").run(device, at, body);
}

function legacyNames(db: DatabaseSync) {
  return db.prepare(`SELECT name FROM sqlite_master WHERE name IN
    ('vault_boxes','vault_asks','vault_asks_vault_at','vault_deleted_asks_insert','vault_deleted_asks_update')`).all();
}

test("a legacy-only vault keeps signed bytes, skips malformed rows and reopens without a writer", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(legacyTables);
    const body = '{ "sig": {"key":"a"}, "at": 3 }';
    oldRows(db, "d", 3, body);
    oldRows(db, "bad", 1, "{broken");
    oldRows(db, "unsigned", 1, "{}");
    const store = new VaultStore(db);
    assert.equal(store.boxSnapshot("w", "d", "a")?.body, body);
    assert.equal(store.askSnapshot("w", "v", "d", "a")?.body, body);
    assert.equal(store.boxSnapshot("w", "unsigned", "")?.body, "{}");
    assert.equal(store.askSnapshot("w", "v", "unsigned", "")?.body, "{}");
    assert.equal(store.boxes("w").length, 2);
    assert.equal(store.asksForVaults("w", ["v"], 10).length, 2);
    assert.deepEqual(legacyNames(db), []);
    db.exec("PRAGMA query_only = ON");
    new VaultStore(db).retireLegacyVaultTables();
  } finally { db.close(); }
});

test("handover copies both generations and drops old triggers before vault deletes", async () => {
  const { dir, path, old } = serving();
  const db = new DatabaseSync(path);
  try {
    old.exec(legacyTables + legacyTriggers);
    const fresh = '{"sig":{"key":"a"},"at":2}';
    const other = '{"sig":{"key":"b"},"at":2}';
    for (const at of [1, 2, 3]) {
      const device = String(at);
      for (const [key, body] of [["a", fresh], ["b", other]] as const) {
        db.prepare("INSERT INTO vault_box_signers VALUES ('w', ?, ?, ?)").run(device, key, body);
        db.prepare("INSERT INTO vault_ask_signers VALUES ('w','v', ?, ?, 'new', 2, ?)").run(device, key, body);
      }
      oldRows(db, device, at, JSON.stringify({ at, sig: { key: "a" }, box: "old" }));
    }
    const lateBox = old.prepare("INSERT INTO vault_boxes VALUES ('w','late',?)");
    const lateAsk = old.prepare("INSERT INTO vault_asks VALUES ('w','v','late','old',2,?)");
    const store = new VaultStore(db, false);
    assert.equal(legacyNames(db).length, 5);
    assert.equal(store.boxSnapshot("w", "3", "a")?.value.at, 3);
    assert.equal(store.askSnapshot("w", "v", "3", "a")?.value.at, 3);
    lateBox.run(fresh);
    lateAsk.run(fresh);
    assert.equal(old.prepare("SELECT body FROM vault_boxes WHERE device='late'").get()?.body, fresh);
    const version = store.version();
    old.exec("BEGIN IMMEDIATE");
    const gate = vaultWriteGate(Promise.resolve(), undefined, () => {
      try { store.retireLegacyVaultTables(); return true; }
      catch (e) { assert.match(String(e), /locked/); return false; }
    });
    assert.equal(await gate.wait(), false);
    assert.equal(legacyNames(db).length, 5);
    old.exec("COMMIT");
    db.exec("BEGIN IMMEDIATE");
    assert.equal(gate.wait(), undefined);
    assert.equal(db.isTransaction, true);
    db.exec("COMMIT");
    gate.close();
    assert.ok(store.version() > version);
    assert.deepEqual(legacyNames(db), []);
    assert.equal(store.boxSnapshot("w", "late", "a")?.body, fresh);
    assert.equal(store.askSnapshot("w", "v", "late", "a")?.body, fresh);
    for (const at of [1, 2, 3]) {
      const device = String(at);
      const expected = at < 2 ? fresh : JSON.stringify({ at, sig: { key: "a" }, box: "old" });
      assert.equal(store.boxSnapshot("w", device)?.body, expected);
      assert.equal(store.askSnapshot("w", "v", device)?.body, expected);
      assert.equal(store.boxSnapshot("w", device, "b")?.body, other);
      assert.equal(store.askSnapshot("w", "v", device, "b")?.body, other);
      const row = db.prepare("SELECT box, at FROM vault_ask_signers WHERE device=? AND signer='a'").get(device);
      assert.equal(row?.box, at < 2 ? "new" : "old");
      assert.equal(row?.at, Math.max(at, 2));
    }
    db.exec(`INSERT INTO vault_ask_signers VALUES ('w','u','d','a','b',1,'{}');
      INSERT INTO vaults VALUES ('w','u',1,'{"deleted":true}');
      UPDATE vaults SET body='{"deleted":true}' WHERE id='v';`);
    assert.equal(db.prepare("SELECT 1 FROM vault_ask_signers").get(), undefined);
    db.exec("PRAGMA query_only = ON");
    store.retireLegacyVaultTables();
  } finally { db.close(); old.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("an ask migration failure rolls back the box copy and leaves both old tables intact", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new VaultStore(db);
    db.exec(legacyTables + "CREATE TRIGGER reject_migration BEFORE INSERT ON vault_ask_signers BEGIN SELECT RAISE(ABORT, 'reject migration'); END;");
    oldRows(db, "d", 1, "{}");
    assert.throws(() => store.retireLegacyVaultTables(), /reject migration/);
    assert.equal(db.isTransaction, false);
    assert.equal(legacyNames(db).length, 3);
    assert.equal(store.boxSnapshot("w", "d"), null);
  } finally { db.close(); }
});

test("a busy handover reads signer rows without waiting and copies the old writer's commit on demand", () => {
  const { dir, path, old } = serving();
  const next = new DatabaseSync(path);
  try {
    old.exec(legacyTables + legacyTriggers);
    const body = '{"sig":{"key":"a"},"at":2}';
    oldRows(old, "early", 2, body);
    next.exec("PRAGMA busy_timeout=5000");
    const timeout = () => next.prepare("PRAGMA busy_timeout").get()?.timeout;
    // Check the timeout at the lock attempt itself, independent of machine speed.
    const exec = next.exec.bind(next);
    let attempts = 0;
    next.exec = (sql) => {
      if (sql === "BEGIN IMMEDIATE") {
        assert.equal(timeout(), 0);
        attempts++;
      }
      exec(sql);
    };
    old.exec("BEGIN IMMEDIATE");
    oldRows(old, "late", 2, body);
    const store = new VaultStore(next, false);
    assert.equal(next.isTransaction, false);
    assert.equal(timeout(), 5000);
    const version = store.version();
    assert.deepEqual(store.boxes("w"), []);
    assert.deepEqual(store.boxesFor("w", ["early"]), []);
    assert.equal(store.boxSnapshot("w", "early"), null);
    assert.deepEqual(store.asksForVaults("w", ["v"], 10), []);
    assert.equal(store.askSnapshot("w", "v", "early"), null);
    assert.equal(attempts, 6);
    assert.equal(store.version(), version);
    assert.equal(next.isTransaction, false);
    assert.equal(timeout(), 5000);
    old.exec("COMMIT");
    assert.equal(store.askSnapshot("w", "v", "late")?.body, body);
    assert.equal(store.boxes("w").length, 2);
    assert.equal(store.asksForVaults("w", ["v"], 10).length, 2);
    assert.equal(store.version(), version + 1);
    assert.equal(attempts, 7);
    assert.equal(timeout(), 5000);
    assert.equal(legacyNames(next).length, 5);
    next.exec = exec;
    store.retireLegacyVaultTables();
    assert.deepEqual(legacyNames(next), []);
    assert.equal(store.version(), version + 2);
  } finally { next.close(); old.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("neither copy nor retirement revives asks for deleted or forgotten vaults", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(legacyTables + `INSERT INTO vaults VALUES ('w','deleted',1,'{"deleted":true}'),('other','missing',1,'{}');
      INSERT INTO vault_asks VALUES ('w','deleted','d','b',1,'{}'),('w','missing','d','b',1,'{}'),('w','v','d','b',1,'{}');`);
    const store = new VaultStore(db, false);
    assert.deepEqual(db.prepare("SELECT vault FROM vault_ask_signers").all().map(row => row.vault), ["v"]);
    store.forgetVault("w", "v");
    assert.equal(db.prepare("SELECT count(*) AS n FROM vault_asks").get()?.n, 3);
    store.retireLegacyVaultTables();
    assert.equal(db.prepare("SELECT 1 FROM vault_ask_signers").get(), undefined);
  } finally { db.close(); }
});
