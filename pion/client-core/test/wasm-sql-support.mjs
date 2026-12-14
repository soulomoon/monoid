// An account's database for `parity_cli`'s `sql.*` asks (`Pion#answer`, parity-b6d2-budgets-support.mjs) in SQLite's WASM
// build with the statement kernel's meter (web/src/core/wasm-sql.ts, the web's host): what each statement
// cost, by its fingerprint, as the TypeScript core's rig counts it (topic-work-measure.ts), the same build both. Shaped
// as `nodeSql` is (`raw.isTransaction`, `raw.serialize`, `exec`, `run`, `all`, `close`).
import fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { SqlMeter } from "../../../web/src/core/sql-meter.ts";
import { WasmSql, wasmCapiOf } from "../../../web/src/core/wasm-sql.ts";

// (the build the root package declares, else the one `client/core-ts` installs: some CI jobs install that package's
// dependencies alone)
function sqliteWasm() {
  for (const pkg of ["../../../package.json", "../../../client/core-ts/package.json"]) {
    try {
      return createRequire(new URL(pkg, import.meta.url)).resolve("@sqlite.org/sqlite-wasm");
    } catch (e) {
      if (e?.code !== "MODULE_NOT_FOUND") throw e;
    }
  }
  throw new Error("@sqlite.org/sqlite-wasm is installed neither at the root nor in client/core-ts: run pnpm install");
}
const sqlite3 = await (await import(pathToFileURL(sqliteWasm()).href)).default();
const capi = wasmCapiOf(sqlite3);
const FREE_ON_CLOSE = 1;
const RESIZEABLE = 2;

/// The database of `file` (its bytes as they stand; nothing written back to it) in memory, measured into `meter`.
export function wasmSql(file, meter = new SqlMeter()) {
  const db = new sqlite3.oo1.DB(":memory:");
  if (file && fs.existsSync(file) && fs.statSync(file).size > 0) {
    const bytes = new Uint8Array(fs.readFileSync(file));
    const p = sqlite3.wasm.allocFromTypedArray(bytes);
    const rc = sqlite3.capi.sqlite3_deserialize(db.pointer, "main", p, bytes.length, bytes.length, FREE_ON_CLOSE | RESIZEABLE);
    if (rc !== 0) throw new Error(`deserialize ${file}: ${rc}`);
  }
  const sql = new WasmSql(db, capi, meter);
  const extState = { dirty: false };
  return {
    meter,
    extState,
    raw: {
      get isTransaction() {
        return !capi.autocommit(db.pointer);
      },
      selectValue: (s, ids) => db.selectValue(s, [ids]),
      serialize: () => sqlite3.capi.sqlite3_js_db_export(db.pointer),
    },
    exec: (s) => { extState.dirty = true; return sql.exec(s); },
    run: (s, params = []) => { extState.dirty = true; return sql.run(s, params); },
    all: (s, params = []) => sql.all(s, params),
    close: () => db.close(),
  };
}
