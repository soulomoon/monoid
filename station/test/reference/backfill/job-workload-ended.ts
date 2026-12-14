// Reference step for `job-workload-ended` (`station/src/store/job-workload-ended.ts`), matching `stillfail-pion`
// `job_workload_ended_step` and `pion/station` `builders_legacy` `job_workload_ended_step`.
import type { DatabaseSync } from "node:sqlite";
import { BATCH, hasJobWorkloadEnded, jobWorkloadEndedMeta, VERSION } from "../../../src/store/job-workload-ended.ts";

export * from "../../../src/store/job-workload-ended.ts";

export function jobWorkloadEndedStep(db: DatabaseSync): { done: boolean; visited: number } {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!hasJobWorkloadEnded(db)) { db.exec("COMMIT"); return { done: true, visited: 0 }; }
    const m = jobWorkloadEndedMeta(db);
    if (!m || m.version !== VERSION || (m.complete !== 0 && m.complete !== 1))
      throw new Error("unsupported preparation of the jobs' workload index");
    if (m.complete === 1 || m.end_id === null) {
      if (m.complete === 0) db.prepare("UPDATE job_workload_meta SET complete=1 WHERE id=1").run();
      db.exec("COMMIT");
      return { done: true, visited: 0 };
    }
    const rows = (m.cursor === null
      ? db.prepare("SELECT CAST(rowid AS TEXT) id FROM jobs WHERE rowid<=CAST(? AS INTEGER) ORDER BY rowid LIMIT ?").all(m.end_id, BATCH)
      : db.prepare("SELECT CAST(rowid AS TEXT) id FROM jobs WHERE rowid>CAST(? AS INTEGER) AND rowid<=CAST(? AS INTEGER) ORDER BY rowid LIMIT ?").all(m.cursor, m.end_id, BATCH)) as { id: string }[];
    const put = db.prepare(`INSERT INTO job_workload_by_id(id, ended_at) SELECT j.id, j.ended_at FROM jobs j
      WHERE j.rowid=CAST(? AS INTEGER) AND j.id IS NOT NULL AND j.ended_at IS NOT NULL AND COALESCE(j.watch, 0) = 0 AND j.port IS NULL
      ON CONFLICT(id) DO UPDATE SET ended_at=excluded.ended_at`);
    for (const r of rows) put.run(r.id);
    const done = rows.length < BATCH || rows.at(-1)?.id === m.end_id;
    db.prepare("UPDATE job_workload_meta SET cursor=CAST(? AS INTEGER),complete=? WHERE id=1").run(rows.at(-1)?.id ?? m.cursor, done ? 1 : 0);
    db.exec("COMMIT");
    return { done, visited: rows.length };
  } catch (error) { try { db.exec("ROLLBACK"); } catch {} throw error; }
}
