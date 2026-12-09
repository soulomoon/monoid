// The jobs' ends read by the readers (read/pool.ts `jobsEnds`, `internalJobsEnds`: stillfail-pion,
// pion/station readops_core jobs_ends.pion) as the station's own writer reads them (store/job-ends.ts `readJobsEnds`,
// Store.jobsEnds) and the reader thread of before: byte for byte, on a store whose job_ends holds every job and on one
// still being copied (answered by jobs), with an end that is a number and one that is none, an id the store has not, an
// id asked twice, and none asked.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { Readers } from "../src/read/pool.ts";
import { Store } from "../src/store/store.ts";
import { REFERENCE, readersOf } from "./reference.ts";

const mb = pionBinary();
const pion = pionBinary();

test("the readers read the jobs' ends as the store does, from job_ends once it holds every job and from jobs before", { skip: mb === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-jobs-ends-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const T = 1_795_580_000_000;
  const row = (id: string, state: string, endedAt: number | null) => ({
    id, sessionKey: "s1", name: id, command: "true", cwd: data, port: null, token: `t-${id}`, state, pgid: null,
    exitCode: state === "running" ? null : 0, startedAt: T - 1000, endedAt, restarts: 0, log: join(data, `${id}.log`), watch: false,
  });
  store.insertJob(row("ended", "exited", T));
  store.insertJob(row("failed", "failed", T + 1));
  store.insertJob(row("running", "running", null));
  store.insertJob(row("remote_task", "exited", null));
  const asks: string[][] = [[], ["ended"], ["ended", "failed", "running", "remote_task"], ["missing"], ["running", "missing", "ended", "ended"]];
  const engines: [string, Readers][] = [["reference", new Readers(data, 1, REFERENCE)], ["mb", readersOf(data, mb)]];
  if (pion !== null) engines.push(["pion", new Readers(data, 1, undefined, 1, {})]);
  const read = async (readers: Readers) => {
    const out: string[] = [];
    for (const ids of asks) out.push(ids.length === 0 ? JSON.stringify(await readers.jobsEnds(ids)) : await readers.read("internalJobsEnds", { ids }, "zh", { background: true }));
    return out;
  };
  const writer = () => asks.map((ids) => JSON.stringify(store.jobsEnds(ids)));
  try {
    assert.equal((store.db.prepare("SELECT complete FROM job_ends_meta WHERE id=1").get() as { complete: number }).complete, 1);
    const copied = writer();
    assert.deepEqual(JSON.parse(copied[2]!), {
      ended: { state: "exited", endedAt: T }, failed: { state: "failed", endedAt: T + 1 },
      running: { state: "running", endedAt: null }, remote_task: { state: "exited", endedAt: null },
    });
    assert.equal(copied[3], "{}", "an id the store has not is left out");
    for (const [name, readers] of engines) assert.deepEqual(await read(readers), copied, `${name}, job_ends complete`);
    assert.deepEqual(await engines[0]![1].jobsEnds(["ended"]), { ended: { state: "exited", endedAt: T } });
    assert.deepEqual(await engines[0]![1].jobsEnds(["ended"], undefined, { background: false }), { ended: { state: "exited", endedAt: T } });

    // A store still being copied: job_ends says nothing of a job the copy has not reached, jobs answers.
    store.db.exec("UPDATE job_ends_meta SET complete=0; DELETE FROM job_ends WHERE id='failed'; UPDATE job_ends SET state='stale' WHERE id='ended'");
    for (const [name, readers] of engines) {
      const answers = await read(readers);
      assert.deepEqual(answers.map((a) => JSON.parse(a)), asks.map((ids) => {
        const out: Record<string, unknown> = {};
        for (const id of ids) {
          const r = store.db.prepare("SELECT state, ended_at FROM jobs WHERE id=?").get(id) as { state: string; ended_at: number | null } | undefined;
          if (r) out[id] = { state: r.state, endedAt: r.ended_at };
        }
        return out;
      }), `${name}, job_ends being copied: read from jobs`);
      assert.ok(answers[2]!.includes('"failed"') && !answers[2]!.includes("stale"), `${name}: ${answers[2]}`);
    }
  } finally {
    for (const [, readers] of engines) readers.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});
