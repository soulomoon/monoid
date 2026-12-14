// The Directory's SQLite reads that go by an index of their own: accounts found by email along `email_lower` (as
// JavaScript lowers it, past ASCII too), no index kept twice, and a station's membership read of one lock entry.
import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import { DirectoryDb } from "../src/directory/db.ts";
import { DirectoryLocks, LOCK_LAST_SQL } from "../src/directory/locks.ts";
import { initSchema } from "../src/directory/schema.ts";
import type { DirectoryHost } from "../src/directory/db.ts";
import type { Env } from "../src/env.ts";

const migrations = { freePlan() {}, stationMembers() {}, stationCapFloor() {} };

/** A DirectoryDb on node's SQLite, counting the statements run on it. */
function directoryDb(sqlite: DatabaseSync) {
  const ran: string[] = [];
  const sql = {
    exec(query: string, ...args: SQLInputValue[]) {
      ran.push(query);
      if (/^\s*(SELECT|PRAGMA)\b/i.test(query)) {
        const rows = sqlite.prepare(query).all(...args);
        return { toArray: () => rows };
      }
      if (args.length === 0) sqlite.exec(query);
      else sqlite.prepare(query).run(...args);
      return { toArray: () => [] };
    },
  };
  const db = new DirectoryDb({ storage: { sql, transactionSync: <T>(f: () => T) => f() } } as unknown as DurableObjectState, {} as Env);
  return { db, ran };
}

const plan = (sqlite: DatabaseSync, query: string, ...args: SQLInputValue[]) =>
  sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...args).map((r) => (r as { detail: string }).detail);

test("accounts are found by email as JavaScript lowers it, along email_lower, past ASCII and before it was lowered", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const { db } = directoryDb(sqlite);
    initSchema(db, migrations);
    // Put in another way than upsertUser (a move's import, a test's rows): not lowered yet.
    sqlite.exec(`INSERT INTO users (sub, email, name, created_at) VALUES ('elodie', 'Élodie@Example.TEST', 'Élodie', 1), ('ann', 'Ann@Example.test', 'Ann', 2)`);
    // (SQLite's lower() lowers ASCII alone: what was found by it missed this account)
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE lower(email) = lower(?)").get("élodie@example.test")!.n, 0);
    assert.deepEqual(db.byEmail("élodie@example.test"), ["elodie"]);
    assert.deepEqual(db.byEmail("ÉLODIE@EXAMPLE.TEST"), ["elodie"]);
    assert.deepEqual(db.byEmail("ann@example.TEST"), ["ann"]);
    assert.deepEqual(db.byEmail(null), []);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE email_lower IS NULL").get()!.n, 0, "lowered as they were sought");
    sqlite.exec(`INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w', 'W', 'ann', 1);
      INSERT INTO invitations (id, workspace, token_hash, role, email, created_by, expires_at) VALUES ('i', 'w', 'h', 'member', 'élodie@example.test', 'ann', 4102444800)`);
    assert.deepEqual(db.invitees("w"), ["elodie"]);
    const byEmail = plan(sqlite, "SELECT sub FROM users WHERE email_lower = ?", "x");
    assert.ok(byEmail.some((l) => /USING (COVERING )?INDEX users_by_email_lower/.test(l)), byEmail.join(" | "));
    const invitees = plan(sqlite, "SELECT u.sub FROM invitations i JOIN users u ON u.email_lower = i.email WHERE i.workspace = ? AND i.expires_at > ?", "w", 0);
    assert.ok(invitees.every((l) => !/^SCAN /.test(l)), invitees.join(" | "));
  } finally {
    sqlite.close();
  }
});

test("a Directory from before drops the index on lower(email) and the one kept twice of admin keys, and gains its cleanup indexes", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(`CREATE TABLE users (sub TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', picture TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, last_seen INTEGER, admitted TEXT, beta INTEGER);
      CREATE INDEX users_by_email ON users (lower(email));
      CREATE TABLE admin_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, scopes TEXT, created_by TEXT NOT NULL, created_by_email TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER, last_used_at INTEGER, revoked_at INTEGER);
      CREATE INDEX admin_keys_hash ON admin_keys (key_hash);`);
    const { db } = directoryDb(sqlite);
    initSchema(db, migrations);
    initSchema(db, migrations);
    const indexes = new Set(sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => (r as { name: string }).name));
    for (const gone of ["users_by_email", "admin_keys_hash"]) assert.ok(!indexes.has(gone), gone);
    for (const kept of ["users_by_email_lower", "station_members_by_station", "station_members_whole_by_station", "enrollments_by_expires", "added_mails_by_at", "lock_requests_by_created"]) assert.ok(indexes.has(kept), kept);
    // A key is still found by its hash along an index (its UNIQUE one).
    const byHash = plan(sqlite, "SELECT id FROM admin_keys WHERE key_hash = ?", "h");
    assert.ok(byHash.some((l) => /USING INDEX sqlite_autoindex_admin_keys_/.test(l)), byHash.join(" | "));
    for (const [query, args] of [
      ["DELETE FROM enrollments WHERE expires_at <= ?", [1]],
      ["DELETE FROM added_mails WHERE at <= ?", [1]],
      ["DELETE FROM lock_requests WHERE workspace = ? AND created_at <= ?", ["w", 1]],
    ] as const) {
      const p = plan(sqlite, query, ...args);
      assert.ok(p.every((l) => !/^SCAN /.test(l)), `${query}: ${p.join(" | ")}`);
    }
  } finally {
    sqlite.close();
  }
});

test("whether a lock lets a station in reads the chain's last entry once", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    const { db, ran } = directoryDb(sqlite);
    initSchema(db, migrations);
    // (its chain checked already: what this asks of it alone is counted)
    const locks = new DirectoryLocks(db, {} as DirectoryHost, new Set(["none", "off", "moved"]));
    sqlite.exec(`INSERT INTO lock_entries (workspace, seq, hash, entry) VALUES
      ('off', 0, 'g', '{"kind":"genesis"}'), ('off', 1, 'd', '{"kind":"disable"}'),
      ('moved', 0, 'g', '{"kind":"genesis"}'), ('moved', 1, 'm', '{"kind":"moved"}')`);
    for (const [workspace, allowed] of [["none", true], ["off", true], ["moved", false]] as const) {
      ran.length = 0;
      assert.equal(locks.lockAllowsStation(workspace, "s"), allowed, workspace);
      assert.deepEqual(ran, [LOCK_LAST_SQL], workspace);
    }
    const last = plan(sqlite, LOCK_LAST_SQL, "w");
    assert.ok(last.some((l) => /^SEARCH lock_entries USING INDEX sqlite_autoindex_lock_entries_1/.test(l)), last.join(" | "));
  } finally {
    sqlite.close();
  }
});
