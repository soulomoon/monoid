// An account's SQLite as `client/core-ts` keeps it, opened and written by that core's own database layer
// (`client/core-ts/src/db/account.ts` `AccountDb`'s open: `migrate`, the `meta` account, the tables and indexes beside
// them, then `DocsStore` and `ChatsStore` writing what `/v1/me`, a workspace and a station's chat list say), with no
// Effect runtime under it: what a device that ran the TypeScript core leaves on its disk, for the Pion core to open in
// place, and what the TypeScript core reads of one the Pion core wrote. Nothing here writes SQL of its own.

import { DatabaseSync } from "node:sqlite";
import { ChatsStore } from "../../../client/core-ts/src/db/chats.ts";
import { Cache } from "../../../client/core-ts/src/db/collection.ts";
import { DocsStore } from "../../../client/core-ts/src/db/docs.ts";
import { KEPT_ALL, KeptValues } from "../../../client/core-ts/src/db/kept.ts";
import { ensureChatColumns, ensureLetters, ensureLogNumbersOnOpen, migrate, readSchemaSnapshot } from "../../../client/core-ts/src/db/schema.ts";

/// `data.ts` `NO_DERIVE`: the derivations a core with no views makes of a row.
const NO_DERIVE = { tone: () => null, asks: () => false, state: () => null, watched: () => false };

/// `host.ts` `Sql` over `node:sqlite`.
export function nodeSql(file, { readOnly = false } = {}) {
  const db = new DatabaseSync(file, readOnly ? { readOnly: true } : {});
  return {
    raw: db,
    exec: (sql) => db.exec(sql),
    run: (sql, params = []) => Number(db.prepare(sql).run(...params).changes ?? 0),
    all: (sql, params = []) => {
      const s = db.prepare(sql);
      s.setReturnArrays(true);
      return s.all(...params);
    },
    close: () => db.close(),
  };
}

/// What `sqlite_master` holds of the account's schema: each table, index and trigger by its statement.
export function schemaOf(sql) {
  return sql.all("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name").map((r) => r.join("|"));
}

/// The account database at `file` opened as `AccountDb` opens it for `sub`: its stores, each write committed as it
/// is made (one burst a write).
export function openTsAccount(file, sub) {
  const sql = nodeSql(file);
  const cache = new Cache(4096);
  let docs = null;
  let chats = null;
  const kept = new KeptValues({
    sql,
    write: (fn) => fn(),
    run: (q, p) => void sql.run(q, p),
    cache,
    held: () => undefined,
    record: (source, owner) => (source === "chat" ? chats?.chat(owner[0], owner[1]) : docs?.stationDoc(owner[0], "overview")),
  });
  const readOnly = !migrate(sql);
  const write = (fn) => {
    sql.exec("BEGIN IMMEDIATE");
    try {
      fn();
      sql.exec("COMMIT");
    } catch (e) {
      sql.exec("ROLLBACK");
      throw e;
    }
  };
  let depth = 0;
  const env = {
    sql,
    readOnly,
    kept,
    cache,
    derive: NO_DERIVE,
    full: () => false,
    failed: () => false,
    write: (fn) => {
      if (depth > 0) return fn();
      depth++;
      try { write(fn); } finally { depth--; }
    },
    run: (q, p) => sql.run(q, p),
    tell: () => {},
    tellChat: () => {},
    tellChatRead: () => {},
    tellLogChange: () => {},
    tellFreed: () => {},
    tellCame: () => {},
    listed: () => true,
    markListed: () => {},
    bumpRev: () => {},
    loadedList: () => undefined,
    byKey: (found, all, byKey, keyOf, make) => found.map(([key]) => { const r = byKey(key)[0]; return r === undefined ? undefined : make(r); }),
    cached: (key, json, make) => {
      const v = typeof json === "string" ? JSON.parse(json) : undefined;
      return make && v !== undefined ? make(v) : v;
    },
  };
  docs = new DocsStore(env);
  chats = new ChatsStore(env, () => undefined);
  const snapshot = readSchemaSnapshot(sql);
  if (!readOnly) {
    if (sql.all("SELECT value FROM meta WHERE key = 'account'")[0]?.[0] === undefined) sql.run("INSERT INTO meta (key, value) VALUES ('account', ?)", [sub]);
    ensureLetters(sql, snapshot);
    ensureLogNumbersOnOpen(sql, snapshot);
    chats.openMoved(snapshot);
    chats.openSharedSidecar(snapshot);
    docs.openParts(false, snapshot);
    kept.open(KEPT_ALL, snapshot);
    ensureChatColumns(sql, (agents) => ({ state: NO_DERIVE.state({ agents }), watched: NO_DERIVE.watched({ agents }) }), snapshot);
  } else {
    docs.openParts(true, snapshot);
  }
  return { sql, docs, chats, readOnly, close: () => sql.close() };
}
