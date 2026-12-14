// Reference step for `turn-workload-ended` (`station/src/store/turn-workload-ended.ts`), matching `stillfail-pion`
// `turn_workload_ended_step` and `pion/station` `builders_legacy` `turn_workload_ended_step`.
import type { DatabaseSync } from "node:sqlite";
import { BATCH, hasTurnWorkloadEnded, turnWorkloadEndedMeta, VERSION } from "../../../src/store/turn-workload-ended.ts";

export * from "../../../src/store/turn-workload-ended.ts";

export function turnWorkloadEndedStep(db: DatabaseSync): { done: boolean; visited: number } {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!hasTurnWorkloadEnded(db)) { db.exec("COMMIT"); return { done: true, visited: 0 }; }
    const m = turnWorkloadEndedMeta(db);
    if (!m || m.version !== VERSION || (m.complete !== 0 && m.complete !== 1))
      throw new Error("unsupported preparation of the turns' workload index");
    if (m.complete === 1 || m.end_id === null) {
      if (m.complete === 0) db.prepare("UPDATE turn_workload_meta SET complete=1 WHERE id=1").run();
      db.exec("COMMIT");
      return { done: true, visited: 0 };
    }
    const rows = (m.cursor === null
      ? db.prepare("SELECT CAST(rowid AS TEXT) id FROM turns WHERE rowid<=CAST(? AS INTEGER) ORDER BY rowid LIMIT ?").all(m.end_id, BATCH)
      : db.prepare("SELECT CAST(rowid AS TEXT) id FROM turns WHERE rowid>CAST(? AS INTEGER) AND rowid<=CAST(? AS INTEGER) ORDER BY rowid LIMIT ?").all(m.cursor, m.end_id, BATCH)) as { id: string }[];
    const put = db.prepare(`INSERT INTO turn_workload_by_id(id, ended_at) SELECT t.id, t.ended_at FROM turns t
      WHERE t.rowid=CAST(? AS INTEGER) AND t.id IS NOT NULL AND t.ended_at IS NOT NULL AND t.started_at IS NOT NULL
        AND COALESCE(t.kind, '') != 'title' AND t.ended_at > t.started_at
      ON CONFLICT(id) DO UPDATE SET ended_at=excluded.ended_at`);
    for (const r of rows) put.run(r.id);
    const done = rows.length < BATCH || rows.at(-1)?.id === m.end_id;
    db.prepare("UPDATE turn_workload_meta SET cursor=CAST(? AS INTEGER),complete=? WHERE id=1").run(rows.at(-1)?.id ?? m.cursor, done ? 1 : 0);
    db.exec("COMMIT");
    return { done, visited: rows.length };
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
}
