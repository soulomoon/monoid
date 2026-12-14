// Use the web core's real statement cache and meter. No persistent VFS or account database.
import { WasmSql, wasmCapiOf } from "../../../web/src/core/wasm-sql.ts";

export function memoryDatabase(sqlite, meter) {
  const capi = wasmCapiOf(sqlite);
  if (!capi) throw new Error("Missing SQLite C API");
  return () => {
    const db = new sqlite.oo1.DB(":memory:");
    const sql = new WasmSql(db, capi, meter);
    sql.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    return sql;
  };
}
