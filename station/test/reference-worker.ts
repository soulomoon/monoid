// The reads as a reader thread answered them before the reader took them (read/pool.ts MOVED, HISTORY), the
// checkpoint, a card's queued pages, the jobs' ends, and the profiles' pace hours (`internalCardEditPage`,
// `internalCardMessagePage`, `internalJobsEnds`, `internalProfileHours`, outside `ops` as a device may not ask them):
// what the program's answers are compared with
// (`REFERENCE`, given to a test's Readers). A read-only
// connection of its own (WAL lets readers and the one writer go on together), each read by the table it is given; what
// it answers is text, ready to send.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { learn } from "../src/accounts/catalog.ts";
import type { Answer, Ask, Ready } from "../src/read/mb-reader.ts";
import { ops, type ReadOp } from "./reference/ops.ts";
import { openStore } from "./reference/store.ts";
import { runtimeList } from "./reference/runtime-view.ts";
import { HttpError, spokenIn } from "./reference/views.ts";
import { s1aTag, sortedRuntimesCsv } from "../src/api/s1a-tag.ts";
import { cardEditPage, cardMessagePage } from "../src/store/card-outbox.ts";
import { readJobsEnds } from "../src/store/job-ends.ts";
import { readProfileHours } from "../src/store/profile-hours.ts";

/// How long a checkpoint of a log past its bound waits for the readers and the writer.
const HARD_WAIT_MS = 1000;

/// A read of the station's own, never a device's: answered by its name, outside `ops`.
type InternalRead = (db: DatabaseSync, args: any) => unknown;

/// Serves the reads of `ops` on this thread, and the station's own: a checkpoint, and those of `internal`.
function serveReads(ops: Record<string, ReadOp>, internal: Record<string, InternalRead> = {}) {
  const loaded = performance.now();
  const store = openStore(workerData.data as string);
  parentPort!.postMessage({ ready: { loadedMs: Math.round(loaded), openedMs: Math.round(performance.now() - loaded) } } satisfies Ready);

  /// The connection a checkpoint is made on: one that may write (a read-only one may not), made at the first, and used
  /// for nothing else.
  let writer: DatabaseSync | null = null;

  /// What of the log (the WAL) is not in the database yet, written into it, as far as no reader still reads it (a passive
  /// checkpoint: it waits for no one, and holds up no read or write): the main thread leaves it to the readers (store.ts).
  /// `hard`: the log grew past its bound (a long read held the passive ones back: ops/storage.ts `walCheckpoint`), so
  /// this one waits up to HARD_WAIT_MS for the readers and the writer, and cuts the log's file to nothing once it is all
  /// in (TRUNCATE). The main thread's writes wait on it that long at most, once.
  function checkpoint(hard = false): unknown {
    if (writer === null) {
      writer = new DatabaseSync(join(workerData.data as string, "stillfail.db"), { timeout: 0 });
      writer.exec("PRAGMA synchronous = NORMAL");
    }
    if (!hard) return writer.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
    writer.exec(`PRAGMA busy_timeout = ${HARD_WAIT_MS}`);
    try {
      return writer.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    } finally {
      writer.exec("PRAGMA busy_timeout = 0");
    }
}

parentPort!.on("message", async (ask: Ask) => {
  let answer: Answer;
  try {
    if (ask.op === "checkpoint") {
      parentPort!.postMessage({ id: ask.id, text: JSON.stringify(checkpoint(ask.args?.hard === true)) } satisfies Answer);
      return;
    }
    if (ask.catalog !== undefined) learn(ask.catalog);
    store.names = new Map(ask.names);
    store.processes = new Map(ask.processes);
    store.clientKeys = new Map(ask.clientKeys);
    store.prepareUpJobs = null;
    store.prepareWorkspaceUpJobs = false;
    // Internal queue work is deliberately not in `ops`: the changed-list API must not expose an unscoped card read.
    const own = Object.hasOwn(internal, ask.op) ? internal[ask.op]! : null;
    if (own !== null) {
      store.db.exec("BEGIN");
      let page;
      try { page = own(store.db, ask.args); } finally { store.db.exec("COMMIT"); }
      parentPort!.postMessage({ id: ask.id, text: JSON.stringify(page) } satisfies Answer);
      return;
    }
    const op = ops[ask.op];
    if (!op) throw new HttpError(500, `no read ${ask.op}`);
    // One snapshot for the whole read: its statements see the same database, and what the first of them read in serves
    // the rest. Each statement began on its own before, and as the station writes all the while (each model call, each
    // message), SQLite let go of all this reader held at nearly every one (a connection's pages are dropped whenever the
    // database changed since it last read): each was read again, from the disk while memory was short.
    store.db.exec("BEGIN");
    try {
      answer = { id: ask.id, text: spokenIn(ask.lang, () => JSON.stringify(op(store, ask.args))) };
      if (ask.op === "changed" && ask.args?.op === "sharedChats") {
        const listText = spokenIn(ask.lang, () => JSON.stringify(runtimeList("sharedChats", ops.sharedChats!(store, ask.args.args), ask.args.runtimes)));
        const rtCsv = Array.isArray(ask.args.runtimes) ? sortedRuntimesCsv(ask.args.runtimes) : "";
        answer.etag = s1aTag("shared", ask.args.args?.viewer ?? {}, `${ask.lang}\0${rtCsv}`, listText);
      }
      if (store.prepareUpJobs !== null) answer.prepareUpJobs = store.prepareUpJobs;
      if (store.prepareWorkspaceUpJobs) answer.prepareWorkspaceUpJobs = true;
    } finally {
      store.db.exec("COMMIT");
    }
  } catch (error) {
    answer = { id: ask.id, status: error instanceof HttpError ? error.status : 500, error: (error as Error).message };
  }
  parentPort!.postMessage(answer);
});
}

serveReads(ops, {
  internalCardEditPage: (db, a) => cardEditPage(db, a.thread, a.target, a.before),
  internalCardMessagePage: (db, a) => cardMessagePage(db, a.thread, a.target, a.before),
  internalJobsEnds: (db, a) => readJobsEnds(db, Array.isArray(a.ids) ? a.ids : [], undefined, a.withNotices === true),
  internalProfileHours: (db, a) => readProfileHours(db, a ?? {}),
});
