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
import { JOB_NOTICES_BATCH, PUSH_NOTICES_LIMIT, readJobsEnds } from "../src/store/job-ends.ts";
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
  // Notices: tie-breaking on identical `at` (rowid DESC), >20 cap on `failed`, empty on `running`/`remote_task`.
  const insertNotice = store.db.prepare("INSERT INTO job_notices (job_id, at, text) VALUES (?, ?, ?)");
  insertNotice.run("ended", T + 10, "first-at-10");
  insertNotice.run("ended", T + 10, "second-at-10");
  insertNotice.run("ended", T + 20, "latest-at-20");
  for (let i = 0; i < PUSH_NOTICES_LIMIT + 5; i++) {
    insertNotice.run("failed", T + i, `notice-${i}`);
  }

  // Verify JOB_NOTICES_BATCH streams directly from job_notices_by_job without a temp B-tree sort.
  const plan = (store.db.prepare(`EXPLAIN QUERY PLAN ${JOB_NOTICES_BATCH}`).all(JSON.stringify(["ended", "failed"])) as { detail: string }[])
    .map((r) => r.detail).join(" | ");
  assert.ok(plan.includes("job_notices_by_job"), `expected job_notices_by_job in plan: ${plan}`);
  assert.ok(!plan.includes("TEMP B-TREE"), `unexpected temp B-tree sort in plan: ${plan}`);

  const asks: string[][] = [[], ["ended"], ["ended", "failed", "running", "remote_task"], ["missing"], ["running", "missing", "ended", "ended"]];
  const engines: [string, Readers][] = [["reference", new Readers(data, 1, REFERENCE)], ["mb", readersOf(data, mb)]];
  if (pion !== null) engines.push(["pion", new Readers(data, 1, undefined, 1, {})]);
  const read = async (readers: Readers, withNotices = false) => {
    const out: string[] = [];
    for (const ids of asks) {
      if (ids.length === 0) out.push(JSON.stringify(await readers.jobsEnds(ids, undefined, { withNotices })));
      else out.push(await readers.read("internalJobsEnds", withNotices ? { ids, withNotices: true } : { ids }, "zh", { background: true }));
    }
    return out;
  };
  const writer = (withNotices = false) => asks.map((ids) => JSON.stringify(store.jobsEnds(ids, withNotices)));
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

    // withNotices=true: matches Store.jobsEnds(ids, true) and Store.jobNotices(id, 20) byte-for-byte.
    const copiedWithNotices = writer(true);
    const parsedWithNotices = JSON.parse(copiedWithNotices[2]!) as Record<string, { state: string; endedAt: number | null; notices: { at: number; text: string }[] }>;
    assert.deepEqual(parsedWithNotices.ended!.notices, store.jobNotices("ended", PUSH_NOTICES_LIMIT));
    assert.deepEqual(parsedWithNotices.ended!.notices.map((n) => n.text), ["latest-at-20", "second-at-10", "first-at-10"]);
    assert.equal(parsedWithNotices.failed!.notices.length, PUSH_NOTICES_LIMIT);
    assert.deepEqual(parsedWithNotices.failed!.notices, store.jobNotices("failed", PUSH_NOTICES_LIMIT));
    assert.deepEqual(parsedWithNotices.running!.notices, []);
    assert.deepEqual(parsedWithNotices.remote_task!.notices, []);
    for (const [name, readers] of engines) {
      assert.deepEqual(await read(readers, true), copiedWithNotices, `${name}, withNotices job_ends complete`);
      assert.deepEqual(
        await readers.jobsEnds(["ended", "running"], undefined, { background: true, withNotices: true }),
        store.jobsEnds(["ended", "running"], true),
        `${name}, jobsEnds helper withNotices`,
      );
    }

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

      const answersNotices = await read(readers, true);
      assert.deepEqual(
        answersNotices.map((a) => JSON.parse(a)),
        asks.map((ids) => readJobsEnds(store.db, ids, false, true)),
        `${name}, withNotices job_ends being copied: read from jobs`,
      );
      assert.ok(answersNotices[2]!.includes('"failed"') && !answersNotices[2]!.includes("stale"), `${name} withNotices: ${answersNotices[2]}`);
    }
  } finally {
    for (const [, readers] of engines) readers.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});
