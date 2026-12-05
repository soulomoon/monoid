// Jobs' files held to their bounds (src/jobs/jobs.ts `upkeep`, `collect`): a log cut where it is while its job appends
// to it, and read on across the cut; the files of jobs long over or gone collected; and what a job left running in its
// group when its shell ended made to end (a VM's jobs left orphans of ppid 1, 2026-11-15). Real jobs, as jobs.test.ts.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { appendFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { groupAlive } from "../src/ops/group.ts";
import { killGroups } from "./kill-groups.ts";
import { COLLECT_BATCH_SIZE, COLLECT_YIELD_EVERY, JOB_FILES_ORPHAN_MS, JOB_LOGS_KEPT_MS, Jobs, WRAPPER, tail } from "../src/jobs/jobs.ts";
import { JOB_LOG_CAP } from "../src/ops/storage.ts";
import { Store } from "../src/store/store.ts";
import { WINDOWS } from "../src/platform/index.ts";

const dirs: string[] = [];
const all: Jobs[] = [];
const stores: Store[] = [];
after(async () => {
  for (const j of all) {
    await j.shutdown().catch(() => undefined);
    await killGroups(j.store.listJobs(null).map((job) => job.pgid));
  }
  for (const s of stores) {
    try {
      s.close();
    } catch {}
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "jobs-logs-"));
  dirs.push(dir);
  const store = Store.open(":memory:");
  stores.push(store);
  const told: string[] = [];
  const jobs = new Jobs({ store, data: dir, notify: (_s, text) => void told.push(text), link: () => null });
  all.push(jobs);
  const work = join(dir, "work");
  mkdirSync(work, { recursive: true });
  return { dir, store, jobs, work, told };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/// What a real process does has no event here: looked at every 5 ms, no deadline.
async function until(check: () => boolean | Promise<boolean>) {
  while (!(await check())) await sleep(5);
}

function gate(dir: string): { wait: string; open: () => Promise<void> } {
  const path = join(dir, `gate-${Math.random().toString(36).slice(2)}`);
  if (WINDOWS) return { wait: `until [ -e '${path}' ]; do sleep 0.05; done`, open: () => writeFile(path, "go") };
  execFileSync("mkfifo", [path]);
  return { wait: `cat '${path}' >/dev/null`, open: () => writeFile(path, "go") };
}

describe("jobs' files", { concurrency: true }, () => {
  test("a running job's log past its cap is cut where it is, and read on across the cut", async () => {
    const r = rig();
    const g = gate(r.dir);
    const job = await r.jobs.start("s1", "long", `echo first; ${g.wait}; echo after; tail -f /dev/null`, r.work, null, false);
    await until(() => readFileSync(job.log, "utf8").includes("first"));
    // It said a great deal (the test writes it, as its shell would: appending).
    await appendFile(job.log, "pad\n".repeat(JOB_LOG_CAP / 4 + 16));
    const inode = statSync(job.log).ino;
    const { capped } = await r.jobs.upkeep(Date.now());
    assert.equal(capped, 1);
    assert.equal(statSync(job.log).ino, inode, "the same file its shell holds");
    assert.equal(statSync(job.log).size, 0);
    assert.ok(statSync(`${job.log}.1`).size <= JOB_LOG_CAP);
    assert.equal(await tail(job.log, 2), "pad\npad", "just cut: what came before is read from what it kept");
    await g.open();
    await until(() => readFileSync(job.log, "utf8") === "after\n");
    assert.equal(await tail(job.log, 3), "pad\npad\nafter", "its new lines after those it kept");
    assert.equal(await tail(job.log, 1), "after");
    await r.jobs.stop(job.id);
  });

  test("the files of a job long over, and of one the store no longer has, are collected; a running job's stay", async () => {
    const r = rig();
    const done = await r.jobs.start("s1", "done", "echo done", r.work, null, false);
    const g = gate(r.dir);
    const live = await r.jobs.start("s1", "live", g.wait, r.work, null, false);
    // The store says it ended before its end is taken in: until then its files are still a running job's.
    await until(() => r.store.getJob(done.id)!.state === "exited" && !r.jobs.isRunning(done.id));
    const endedAt = r.store.getJob(done.id)!.endedAt!;
    const logs = join(r.dir, "jobs", "logs");
    const exits = join(r.dir, "jobs", "exit");
    const now = endedAt + JOB_LOGS_KEPT_MS + 1;
    // Of jobs the store no longer has: one unchanged long, one written just now.
    writeFileSync(join(logs, "ghost.log"), "x");
    writeFileSync(join(logs, "ghost.log.1"), "x");
    writeFileSync(join(exits, "ghost"), "0");
    // (and what its shell was writing aside when it was killed)
    writeFileSync(join(exits, "ghost.tmp"), "");
    for (const f of [join(logs, "ghost.log"), join(logs, "ghost.log.1"), join(exits, "ghost"), join(exits, "ghost.tmp")]) utimesSync(f, (now - JOB_FILES_ORPHAN_MS - 1000) / 1000, (now - JOB_FILES_ORPHAN_MS - 1000) / 1000);
    writeFileSync(join(logs, "fresh.log"), "x");
    utimesSync(join(logs, "fresh.log"), (now - 1000) / 1000, (now - 1000) / 1000);
    // Within its time, an ended job's log stays.
    assert.deepEqual(await r.jobs.collect(endedAt + 1000), []);
    assert.ok(existsSync(done.log));
    const gone = await r.jobs.collect(now);
    assert.deepEqual(gone.sort(), [done.id, "ghost"].sort());
    assert.ok(!existsSync(done.log) && !existsSync(join(logs, "ghost.log")) && !existsSync(join(logs, "ghost.log.1")) && !existsSync(join(exits, "ghost")));
    assert.ok(!existsSync(join(exits, "ghost.tmp")));
    assert.ok(existsSync(join(logs, "fresh.log")), "a gone job's file written just now stays a while");
    assert.ok(existsSync(live.log), "a running job's log stays");
    assert.equal(await tail(done.log, 10), "", "its record stays, its log reads as empty");
    assert.equal(r.store.getJob(done.id)!.state, "exited");
    await g.open();
    await r.jobs.stop(live.id);
  });

  test("a job whose end the store has just kept is collected whole, though the program has yet to answer its end", async () => {
    const r = rig();
    // (collected the moment its end is kept, inside the program's `store.jobEnded`: before it tells its agent and
    // answers `exited`, while Node's own end of it is still waiting)
    let collected: Promise<string[]> | null = null;
    const jobEnded = r.store.jobEnded.bind(r.store);
    r.store.jobEnded = ((id: string, ...rest: unknown[]) => {
      const said = (jobEnded as (...a: unknown[]) => unknown)(id, ...rest);
      const job = r.store.getJob(id);
      if (collected === null && job?.endedAt != null) collected = r.jobs.collect(job.endedAt + JOB_LOGS_KEPT_MS + 1);
      return said;
    }) as typeof r.store.jobEnded;
    const done = await r.jobs.start("s1", "done", "echo done", r.work, null, false);
    await until(() => collected !== null);
    assert.deepEqual(await collected!, [done.id]);
    assert.ok(!existsSync(done.log), "its log went, as its exit file did");
    assert.ok(!existsSync(join(r.dir, "jobs", "exit", done.id)));
  });

  test("collecting goes through many kept jobs' files giving the loop back as it goes, and reads no job up", async () => {
    // (1,043 reads of the store in one turn of the loop held a station's main thread 4.5 s, 2026-11-18)
    const r = rig();
    const logs = join(r.dir, "jobs", "logs");
    const exits = join(r.dir, "jobs", "exit");
    mkdirSync(logs, { recursive: true });
    mkdirSync(exits, { recursive: true });
    const T = 1_000_000_000_000;
    const row = (id: string, state: string, endedAt: number | null) => ({
      id, sessionKey: "s1", name: id, command: "true", cwd: r.work, port: null, token: `t-${id}`, state, pgid: null, exitCode: state === "running" ? null : 0,
      startedAt: T - 1000, endedAt, restarts: 0, log: join(logs, `${id}.log`), watch: false,
    });
    const N = 1000;
    for (let i = 0; i < N; i++) {
      r.store.insertJob(row(`kept${i}`, "exited", T));
      writeFileSync(join(logs, `kept${i}.log`), "x");
      writeFileSync(join(exits, `kept${i}`), "0");
    }
    r.store.insertJob(row("up", "running", null));
    // (its files beside the exit files, so that jobs/logs holds the N kept logs alone: read in N / COLLECT_BATCH_SIZE)
    writeFileSync(join(exits, "up"), "0");
    writeFileSync(join(exits, "up.tmp"), "");
    let single = 0;
    const getJob = r.store.getJob.bind(r.store);
    r.store.getJob = (id: string) => (single++, getJob(id));
    const read: string[] = [];
    const batches: number[] = [];
    const jobsEnds = r.store.jobsEnds.bind(r.store);
    r.store.jobsEnds = (ids: readonly string[]) => (batches.push(ids.length), read.push(...ids), jobsEnds(ids));
    // what else the loop has to do while it collects: each turn it is given back, the files gone through counted by
    // the turns
    let turns = 0;
    let collecting = true;
    const other = () => {
      turns++;
      if (collecting) setImmediate(other);
    };
    setImmediate(other);
    const gone = await r.jobs.collect(T + 1000);
    collecting = false;
    assert.deepEqual(gone, [], "all within their time");
    assert.equal(single, 0, "no job read one at a time");
    assert.ok(!read.includes("up"), "a job up is not read");
    assert.equal(new Set(read).size, N, "each kept job read");
    assert.equal(read.length, N, "each kept job read once, for its log and its exit file both");
    assert.equal(batches.length, Math.ceil(N / COLLECT_BATCH_SIZE), `read in ${batches.join(", ")}`);
    assert.ok(batches.every((n) => n <= COLLECT_BATCH_SIZE), `read in ${batches.join(", ")}`);
    assert.ok(turns >= N / COLLECT_YIELD_EVERY, `the loop given back ${turns} times`);
  });

  test("a store that cannot say a batch's jobs keeps their files, and collects them once it can", async () => {
    const r = rig();
    const logs = join(r.dir, "jobs", "logs");
    mkdirSync(logs, { recursive: true });
    const T = 1_000_000_000_000;
    const old = (T - JOB_FILES_ORPHAN_MS - JOB_LOGS_KEPT_MS) / 1000;
    r.store.insertJob({
      id: "over", sessionKey: "s1", name: "over", command: "true", cwd: r.work, port: null, token: "t-over", state: "exited", pgid: null, exitCode: 0,
      startedAt: T - JOB_LOGS_KEPT_MS - 2000, endedAt: T - JOB_LOGS_KEPT_MS - 1000, restarts: 0, log: join(logs, "over.log"), watch: false,
    });
    for (const id of ["over", "ghost"]) {
      writeFileSync(join(logs, `${id}.log`), "x");
      utimesSync(join(logs, `${id}.log`), old, old);
    }
    const jobsEnds = r.store.jobsEnds.bind(r.store);
    let failing = true;
    r.store.jobsEnds = (ids: readonly string[]) => {
      if (failing) throw new Error("database is locked");
      return jobsEnds(ids);
    };
    assert.deepEqual(await r.jobs.collect(T), [], "nothing removed while the store cannot say");
    assert.ok(existsSync(join(logs, "over.log")) && existsSync(join(logs, "ghost.log")));
    failing = false;
    assert.deepEqual((await r.jobs.collect(T)).sort(), ["ghost", "over"]);
    assert.ok(!existsSync(join(logs, "over.log")) && !existsSync(join(logs, "ghost.log")));
  });

  test("collect asks its jobs' ends of the readers when given them, never the store on the station's thread", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jobs-logs-"));
    dirs.push(dir);
    const store = Store.open(":memory:");
    stores.push(store);
    const asked: string[][] = [];
    // (the readers' answer: the store's own rows, read here as a reader would read them, and given later)
    const jobsEnds = store.jobsEnds.bind(store);
    const jobs = new Jobs({
      store, data: dir, notify: () => undefined, link: () => null,
      jobsEnds: async (ids) => {
        asked.push([...ids]);
        await new Promise<void>((resolve) => setImmediate(resolve));
        return jobsEnds(ids);
      },
    });
    all.push(jobs);
    let onThread = 0;
    store.jobsEnds = (ids: readonly string[]) => (onThread++, jobsEnds(ids));
    const logs = join(dir, "jobs", "logs");
    const T = 1_000_000_000_000;
    const old = (T - JOB_FILES_ORPHAN_MS - JOB_LOGS_KEPT_MS) / 1000;
    const row = (id: string, state: string, endedAt: number | null) => ({
      id, sessionKey: "s1", name: id, command: "true", cwd: dir, port: null, token: `t-${id}`, state, pgid: null,
      exitCode: state === "running" ? null : 0, startedAt: T - JOB_LOGS_KEPT_MS - 2000, endedAt, restarts: 0, log: join(logs, `${id}.log`), watch: false,
    });
    store.insertJob(row("over", "exited", T - JOB_LOGS_KEPT_MS - 1000));
    store.insertJob(row("recent", "exited", T - 1000));
    store.insertJob(row("unended", "exited", null));
    for (const id of ["over", "recent", "unended", "ghost"]) {
      writeFileSync(join(logs, `${id}.log`), "x");
      utimesSync(join(logs, `${id}.log`), old, old);
    }
    assert.deepEqual((await jobs.collect(T)).sort(), ["ghost", "over"], "past its time, and one the store has not");
    assert.equal(onThread, 0, "the store not read on the station's thread");
    assert.deepEqual(asked.flat().sort(), ["ghost", "over", "recent", "unended"]);
    assert.ok(existsSync(join(logs, "recent.log")) && existsSync(join(logs, "unended.log")), "the others kept");
    assert.ok(!existsSync(join(logs, "over.log")) && !existsSync(join(logs, "ghost.log")));
  });

  test("collect keeps the files of jobs the readers could not say", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jobs-logs-"));
    dirs.push(dir);
    const store = Store.open(":memory:");
    stores.push(store);
    const jobs = new Jobs({ store, data: dir, notify: () => undefined, link: () => null, jobsEnds: async () => { throw new Error("readers closed"); } });
    all.push(jobs);
    const logs = join(dir, "jobs", "logs");
    const T = 1_000_000_000_000;
    const old = (T - JOB_FILES_ORPHAN_MS - JOB_LOGS_KEPT_MS) / 1000;
    writeFileSync(join(logs, "ghost.log"), "x");
    utimesSync(join(logs, "ghost.log"), old, old);
    assert.deepEqual(await jobs.collect(T), []);
    assert.ok(existsSync(join(logs, "ghost.log")));
  });

  test("a job's exit code is there whole or not at all: written aside, then moved into place", { skip: WINDOWS && "the wrapper's sh and mv" }, () => {
    // A watch on jobs/exit hears the file as it is made: on Linux one made empty by `>` and written after was read as
    // no code (a job an earlier station started, CI 2026-11-17). Here mv says what it found as it moved it.
    const dir = mkdtempSync(join(tmpdir(), "jobs-exit-"));
    dirs.push(dir);
    const bin = join(dir, "bin"), exit = join(dir, "exit"), seen = join(dir, "seen");
    mkdirSync(bin);
    writeFileSync(join(bin, "mv"), `#!/bin/sh
[ -e "$3" ] && echo "there before" >> '${seen}'
echo "aside: $(cat "$2")" >> '${seen}'
exec /bin/mv "$@"
`, { mode: 0o755 });
    const run = spawnSync("/bin/sh", ["-c", WRAPPER, "job", "exit 7", exit], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    assert.equal(run.status, 7);
    assert.equal(readFileSync(seen, "utf8"), "aside: 7\n", "not there until moved, and whole as it was");
    assert.equal(readFileSync(exit, "utf8"), "7");
    assert.ok(!existsSync(`${exit}.tmp`));
  });

  test("what a job left running in its group when its shell ended is made to end, a TERM ignored too", { skip: WINDOWS && "process groups as Unix has them" }, async (t) => {
    const r = rig();
    // Its shell ends at once; what it started ignores SIGTERM (its sleeps too: an ignored signal stays so across exec).
    const job = await r.jobs.start("s1", "leaves", `sh -c "trap '' TERM; echo up; while :; do sleep 1; done" & sleep 0.2; echo left`, r.work, null, false);
    const pgid = job.pgid!;
    // Whatever becomes of it, nothing of it outlives the test.
    t.after(() => killGroups([pgid]));
    await until(() => r.store.getJob(job.id)!.state === "exited");
    // Asked to end, then killed once its stop's grace is over (5 s): given that and as long again, or the test fails.
    const by = Date.now() + 10_000;
    await until(() => !groupAlive(pgid) || Date.now() > by);
    assert.equal(groupAlive(pgid), false, "nothing of its group is left");
  });
});
