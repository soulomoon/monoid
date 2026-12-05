// The backfill permit as `stillfail-pion`'s builders take and give it (`builders_core` `Permit`), frame by frame:
// all 10 interleaving boundary cases of `--builder turn-counts` and how `--builder said` classifies a permit reply,
// each against explicit ordered stdout frames.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { addSessionTurns } from "../src/store/schema.ts";
import { Store } from "../src/store/store.ts";

const LINE_TIMEOUT_MS = 15_000;

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function freshDir(prefix = "builders-permit-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function forgetCounts(db: DatabaseSync): void {
  db.exec(`
    DROP TRIGGER IF EXISTS session_turns_add;
    DROP TRIGGER IF EXISTS session_turns_drop;
    DROP TRIGGER IF EXISTS session_turns_before_insert;
    DROP TRIGGER IF EXISTS session_turns_move;
    DROP TABLE IF EXISTS session_turns_guard;
    DROP TABLE session_turns
  `);
}

function seedTurnCountsDb(dir: string, label: string): { path: string; store: Store } {
  const path = join(dir, `${label}.db`);
  const store = Store.open(path, join(dir, `${label}-archive`));
  for (const key of ["A", "B", "C", "empty"]) {
    store.insertSession({
      key,
      connect: "ember",
      runtime: "claude",
      profile: "cc",
      workspace: `/w/${key}`,
      token: key,
      createdAt: 1,
      lastActiveAt: 1,
    });
  }
  const put = store.db.prepare("INSERT INTO turns(rowid,id,session_key,kind,started_at) VALUES (?, ?, ?, 'input', ?)");
  store.db.exec("BEGIN");
  for (let n = 0; n < 300; n++) put.run(n + 1, `a-${n}`, "A", n + 1);
  for (let n = 0; n < 5; n++) put.run(n + 1000, `b-${n}`, "B", n + 1);
  for (let n = 0; n < 3; n++) put.run(n + 2000, `c-${n}`, "C", n + 1);
  store.db.exec("COMMIT");
  forgetCounts(store.db);
  addSessionTurns(store.db);
  store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return { path, store };
}

function guardCount(db: DatabaseSync, session: string): number {
  return (db.prepare("SELECT count(*) AS n FROM session_turns_guard WHERE session = ?").get(session) as { n: number }).n;
}

class RawLineProc {
  readonly #child: ChildProcess;
  readonly #lines: string[] = [];
  readonly #waiters: Array<{ resolve: (line: string | null) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }> = [];
  #carry: Buffer = Buffer.alloc(0);
  #stderr = "";
  #closed = false;
  readonly #exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(binary: string, args: string[]) {
    const child = spawn(binary, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.#child = child;
    child.stdin!.on("error", () => {});
    child.stderr!.on("data", (c: Buffer) => { this.#stderr += c.toString("utf8"); });
    child.stdout!.on("data", (c: Buffer) => {
      this.#carry = this.#carry.length === 0 ? c : Buffer.concat([this.#carry, c]);
      for (let nl = this.#carry.indexOf(0x0a); nl >= 0; nl = this.#carry.indexOf(0x0a)) {
        const line = this.#carry.subarray(0, nl).toString("utf8");
        this.#carry = this.#carry.subarray(nl + 1);
        const w = this.#waiters.shift();
        if (w) {
          clearTimeout(w.timer);
          w.resolve(line);
        } else {
          this.#lines.push(line);
        }
      }
    });
    this.#exitPromise = new Promise((done) => {
      child.on("close", (code, signal) => {
        this.#closed = true;
        for (const w of this.#waiters.splice(0)) {
          clearTimeout(w.timer);
          w.resolve(null);
        }
        done({ code, signal });
      });
    });
  }

  writeRaw(data: string | Buffer): void {
    this.#child.stdin!.write(data);
  }

  endStdin(): void {
    this.#child.stdin!.end();
  }

  nextLine(): Promise<string | null> {
    if (this.#lines.length > 0) return Promise.resolve(this.#lines.shift()!);
    if (this.#closed) return Promise.resolve(null);
    return new Promise((resolveLine, rejectLine) => {
      const timer = setTimeout(() => {
        rejectLine(new Error(`timed out waiting for stdout line; stderr=${this.#stderr}`));
      }, LINE_TIMEOUT_MS);
      this.#waiters.push({ resolve: resolveLine, reject: rejectLine, timer });
    });
  }

  async nextJson(): Promise<Record<string, unknown>> {
    const line = await this.nextLine();
    assert.notEqual(line, null, `expected JSON line, got EOF; stderr=${this.#stderr}`);
    return JSON.parse(line!) as Record<string, unknown>;
  }

  async finish(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    this.#child.stdin!.end();
    const res = await this.#exitPromise;
    assert.equal(this.#lines.length, 0, `unexpected trailing stdout lines: ${JSON.stringify(this.#lines)}`);
    assert.equal(this.#carry.length, 0, `unexpected trailing stdout bytes: ${this.#carry.toString("utf8")}`);
    return res;
  }

  async kill(): Promise<void> {
    if (this.#child.exitCode === null && this.#child.signalCode === null) this.#child.kill("SIGKILL");
    await this.#exitPromise;
  }
}

/// Helper: start an active scan on session A (creates a guard row in `session_turns_guard` and returns done=false).
async function startActiveScanA(proc: RawLineProc, db: DatabaseSync): Promise<void> {
  proc.writeRaw('{"session":"A"}\n');
  assert.deepStrictEqual(await proc.nextJson(), { take: true });
  proc.writeRaw('{"permit":true}\n');
  assert.deepStrictEqual(await proc.nextJson(), { done: false });
  assert.equal(guardCount(db, "A"), 1, "active scan on A must hold a guard row");
}

test("Permit interleaving boundaries (10 cases) on stillfail-pion --builder turn-counts", async (t) => {
  const reader = pionBinary();
  if (reader === null) {
    if (process.env.CI) assert.fail("stillfail-pion is required in CI");
    t.skip("stillfail-pion not given here (native.ts run pion-reader)");
    return;
  }
  const dir = freshDir("permit-turn-counts-");

  // Case 1: cancel(A) + ask(B) in same chunk + late grant -> A guard deleted, {"give":true}, then ONLY B answered.
  {
    const { path, store } = seedTurnCountsDb(dir, "case1");
    const proc = new RawLineProc(reader, ["--builder", "turn-counts", "--db", path]);
    try {
      await startActiveScanA(proc, store.db);
      // Send cancel(A) and ask(B) together in one chunk before permit reply arrives.
      proc.writeRaw('{"session":"A","cancel":true}\n{"session":"B"}\n');
      assert.deepStrictEqual(await proc.nextJson(), { take: true }, "case1: cancel(A) asks permit");
      // Late grant for cancel(A)
      proc.writeRaw('{"permit":true}\n');
      assert.deepStrictEqual(await proc.nextJson(), { give: true }, "case1: cancel(A) releases permit");
      assert.equal(guardCount(store.db, "A"), 0, "case1: A guard must be deleted");
      // Next frame is B asking for permit (no extra frame for cancel(A))
      assert.deepStrictEqual(await proc.nextJson(), { take: true }, "case1: deferred B asks permit");
      proc.writeRaw('{"permit":true}\n');
      assert.deepStrictEqual(await proc.nextJson(), { done: false }, "case1: B step 1");
      const exit = await proc.finish();
      assert.equal(exit.code, 0);
    } finally {
      await proc.kill();
      store.close();
    }
  }

  // Case 2: cancel(A) + ask(B) in same chunk + late deny -> A guard NOT deleted, NO {"give":true}, then B answered.
  {
    const { path, store } = seedTurnCountsDb(dir, "case2");
    const proc = new RawLineProc(reader, ["--builder", "turn-counts", "--db", path]);
    try {
      await startActiveScanA(proc, store.db);
      proc.writeRaw('{"session":"A","cancel":true}\n{"session":"empty"}\n');
      assert.deepStrictEqual(await proc.nextJson(), { take: true }, "case2: cancel(A) asks permit");
      proc.writeRaw('{"permit":false}\n');
      // No {"give":true}; empty session needs no write and answers immediately.
      assert.deepStrictEqual(await proc.nextJson(), { done: true }, "case2: deferred empty answered without give");
      assert.equal(guardCount(store.db, "A"), 1, "case2: A guard must remain when denied");
      const exit = await proc.finish();
      assert.equal(exit.code, 0);
    } finally {
      await proc.kill();
      store.close();
    }
  }

  // Case 3: empty line "", malformed JSON "{bad", foreign object {"foo":1}, {"permit":"bad"},
  //         and lone-surrogate permit {"permit":true,"note":"\uD800"} while stdin stays open ->
  //         each consumes once and immediately rejects without hanging, followed by a valid request answered cleanly.
  //         Also verify 3-way fresh-scan guard creation: plain {"permit":true} -> guard=1,
  //         lone surrogate {"permit":true,"note":"\uD800"} -> guard=0, valid pair {"permit":true,"note":"\uD83D\uDE80"} -> guard=1.
  for (const badReply of ["", "{bad", '{"foo":1}', '{"permit":"bad"}', '{"permit":true,"note":"\\uD800"}']) {
    const { path, store } = seedTurnCountsDb(dir, `case3-${badReply.replace(/[^a-z0-9]/gi, "_")}`);
    const proc = new RawLineProc(reader, ["--builder", "turn-counts", "--db", path]);
    try {
      await startActiveScanA(proc, store.db);
      proc.writeRaw('{"session":"A","cancel":true}\n');
      assert.deepStrictEqual(await proc.nextJson(), { take: true });
      proc.writeRaw(`${badReply}\n{"session":"empty"}\n`);
      // Immediately rejects permit without closing stdin, emits no give and no extra error frame, then answers empty.
      assert.deepStrictEqual(
        await proc.nextJson(),
        { done: true },
        `case3(${JSON.stringify(badReply)}): rejected immediately and next ask answered cleanly`,
      );
      assert.equal(guardCount(store.db, "A"), 1, `case3(${JSON.stringify(badReply)}): guard untouched`);
      const exit = await proc.finish();
      assert.equal(exit.code, 0);
    } finally {
      await proc.kill();
      store.close();
    }
  }
  for (const [label, reply, wantGuards] of [
    ["plain", '{"permit":true}', 1],
    ["lone-surrogate", '{"permit":true,"note":"\\uD800"}', 0],
    ["valid-surrogate-pair", '{"permit":true,"note":"\\uD83D\\uDE80"}', 1],
  ] as const) {
    const { path, store } = seedTurnCountsDb(dir, `case3-surrogate-${label}`);
    const proc = new RawLineProc(reader, ["--builder", "turn-counts", "--db", path]);
    try {
      proc.writeRaw('{"session":"A"}\n');
      assert.deepStrictEqual(await proc.nextJson(), { take: true });
      proc.writeRaw(`${reply}\n`);
      assert.deepStrictEqual(await proc.nextJson(), { done: false });
      assert.equal(guardCount(store.db, "A"), wantGuards, `case3(${label}): expected guard count ${wantGuards}`);
      const exit = await proc.finish();
      assert.equal(exit.code, 0);
    } finally {
      await proc.kill();
      store.close();
    }
  }

  // Case 4: mode-keyed invalid request ({"session":null}) interleaved after cancel(A) while waiting for permit ->
  //         deferred into FIFO, late {"permit":true} still grants & deletes A guard, then main loop replies invalid.
  {
    const { path, store } = seedTurnCountsDb(dir, "case4");
    const proc = new RawLineProc(reader, ["--builder", "turn-counts", "--db", path]);
    try {
      await startActiveScanA(proc, store.db);
      proc.writeRaw('{"session":"A","cancel":true}\n{"session":null}\n');
      assert.deepStrictEqual(await proc.nextJson(), { take: true });
      proc.writeRaw('{"permit":true}\n');
      assert.deepStrictEqual(await proc.nextJson(), { give: true }, "case4: cancel(A) gives permit");
      assert.equal(guardCount(store.db, "A"), 0, "case4: A guard deleted");
      const invalid = await proc.nextJson();
      assert.equal(invalid.done, false);
      assert.equal(invalid.error, "invalid old turn counts preparation request");
      const exit = await proc.finish();
      assert.equal(exit.code, 0);
    } finally {
      await proc.kill();
      store.close();
    }
  }

  // Case 5: cancel(A) + complete ask(B) + EOF without permit reply -> take denied, no give, B drained and answered
  //         (B needs write -> take() returns false due to eof without emitting {"take":true}, emits {"done":false}).
  {
    const { path, store } = seedTurnCountsDb(dir, "case5");
    const proc = new RawLineProc(reader, ["--builder", "turn-counts", "--db", path]);
    try {
      await startActiveScanA(proc, store.db);
      proc.writeRaw('{"session":"A","cancel":true}\n{"session":"B"}\n');
      assert.deepStrictEqual(await proc.nextJson(), { take: true }, "case5: cancel(A) asks permit");
      proc.endStdin();
      // EOF denies cancel(A) without emitting give; main loop drains deferred B; B's take() sees eof=true and returns false immediately.
      assert.deepStrictEqual(await proc.nextJson(), { done: false }, "case5: deferred B drained after EOF");
      assert.equal(await proc.nextLine(), null, "case5: clean EOF after draining B");
      const exit = await proc.finish();
      assert.equal(exit.code, 0);
    } finally {
      await proc.kill();
      store.close();
    }
  }

  // Cases 7, 8, 9, 10 (a repeat take while holding is verified in `builders_core_test.pion`: `turns.step` calls
  // `may_write` at most once per step):
  // - Case 7: cancel with no active scan -> emits nothing (no take, no response)
  // - Case 8: cancel with active scan -> emits no business answer (only take + give)
  // - Case 9: same chunk {"permit":true}\n<ask(empty)>\n -> permit consumed, empty processed
  // - Case 10: cross-chunk line assembly + EOF trailing half-line discarded
  {
    const { path, store } = seedTurnCountsDb(dir, "case7_10");
    const proc = new RawLineProc(reader, ["--builder", "turn-counts", "--db", path]);
    try {
      // Case 7: cancel with no active scan -> no take, no output; followed by empty ask -> only {"done":true}
      proc.writeRaw('{"session":"nonexistent","cancel":true}\n{"session":"empty"}\n');
      assert.deepStrictEqual(await proc.nextJson(), { done: true }, "case7: cancel without scan emits nothing");

      // Case 8 + 9: start A, cancel A, reply permit+ask(empty) in SAME chunk
      await startActiveScanA(proc, store.db);
      proc.writeRaw('{"session":"A","cancel":true}\n');
      assert.deepStrictEqual(await proc.nextJson(), { take: true });
      proc.writeRaw('{"permit":true}\n{"session":"empty"}\n');
      assert.deepStrictEqual(await proc.nextJson(), { give: true }, "case8/9: cancel gives permit, no business reply");
      assert.deepStrictEqual(await proc.nextJson(), { done: true }, "case9: ask in same chunk after permit answered");

      // Case 10: cross-chunk line assembly + trailing half-line at EOF discarded
      proc.writeRaw('{"ses');
      proc.writeRaw('sion":"empty"}\n{"session":"half-line-no-nl"');
      assert.deepStrictEqual(await proc.nextJson(), { done: true }, "case10: cross-chunk line assembled");
      proc.endStdin();
      assert.equal(await proc.nextLine(), null, "case10: trailing half-line discarded on EOF");
      const exit = await proc.finish();
      assert.equal(exit.code, 0);
    } finally {
      await proc.kill();
      store.close();
    }
  }
});

function seedSaidDb(dir: string, label: string): { path: string; store: Store; longThread: number; readyThread: number } {
  const path = join(dir, `${label}.db`);
  const store = Store.open(path, join(dir, `${label}-archive`));
  store.insertSession({
    key: "s0",
    connect: "ember",
    runtime: "claude",
    profile: "cc",
    workspace: "/w/s0",
    token: "s0",
    createdAt: 1,
    lastActiveAt: 1,
  });
  const longThread = store.openThread("ember", "CHAT", `${label}-long`, null, null).id;
  const readyThread = store.openThread("ember", "CHAT", `${label}-ready`, null, null).id;
  store.joinThread(longThread, "s0", "ember");
  store.joinThread(readyThread, "s0", "ember");
  const put = store.db.prepare("INSERT INTO entries(thread,n,kind,author_kind,author,ts,at) VALUES (?,?,'message',?,?,?,?)");
  store.db.exec("BEGIN");
  put.run(longThread, 1, "agent", "s0", "first-long", 1);
  for (let n = 2; n <= 300; n++) put.run(longThread, n, "person", "me", `l-${n}`, n);
  put.run(readyThread, 1, "agent", "s0", "first-ready", 1);
  store.db.exec("COMMIT");
  store.db.prepare("UPDATE thread_state SET said_other_known=0 WHERE thread=?").run(longThread);
  store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  return { path, store, longThread, readyThread };
}

test("Permit classification on stillfail-pion --builder said (empty/malformed/foreign immediate reject + mode-keyed null deferred)", async (t) => {
  const reader = pionBinary();
  if (reader === null) {
    if (process.env.CI) assert.fail("stillfail-pion is required in CI");
    t.skip("stillfail-pion not given here (native.ts run pion-reader)");
    return;
  }
  const dir = freshDir("permit-said-");

  // 1. Empty line, bad JSON, foreign object {"foo":1} while stdin stays open -> immediate reject, no extra frame, readyThread answered.
  for (const badReply of ["", "{bad", '{"foo":1}']) {
    const { path, store, longThread, readyThread } = seedSaidDb(dir, `said-bad-${badReply.replace(/[^a-z0-9]/gi, "_")}`);
    const proc = new RawLineProc(reader, ["--builder", "said", "--db", path]);
    try {
      proc.writeRaw(`${JSON.stringify({ thread: longThread })}\n`);
      assert.deepStrictEqual(await proc.nextJson(), { take: true });
      proc.writeRaw('{"permit":true}\n');
      assert.deepStrictEqual(await proc.nextJson(), { done: false });

      proc.writeRaw(`${JSON.stringify({ thread: longThread, cancel: true })}\n`);
      assert.deepStrictEqual(await proc.nextJson(), { take: true });
      proc.writeRaw(`${badReply}\n${JSON.stringify({ thread: readyThread })}\n`);
      assert.deepStrictEqual(
        await proc.nextJson(),
        { done: true },
        `said(${JSON.stringify(badReply)}): rejected immediately and readyThread answered cleanly`,
      );
      const exit = await proc.finish();
      assert.equal(exit.code, 0);
    } finally {
      await proc.kill();
      store.close();
    }
  }

  // 2. Mode-keyed invalid request {"thread":null} interleaved after cancel -> deferred, permit still grants, main loop replies invalid.
  {
    const { path, store, longThread } = seedSaidDb(dir, "said-deferred-null");
    const proc = new RawLineProc(reader, ["--builder", "said", "--db", path]);
    try {
      proc.writeRaw(`${JSON.stringify({ thread: longThread })}\n`);
      assert.deepStrictEqual(await proc.nextJson(), { take: true });
      proc.writeRaw('{"permit":true}\n');
      assert.deepStrictEqual(await proc.nextJson(), { done: false });

      proc.writeRaw(`${JSON.stringify({ thread: longThread, cancel: true })}\n{"thread":null}\n`);
      assert.deepStrictEqual(await proc.nextJson(), { take: true });
      proc.writeRaw('{"permit":true}\n');
      assert.deepStrictEqual(await proc.nextJson(), { give: true }, "said: cancel gives permit");
      const invalid = await proc.nextJson();
      assert.equal(invalid.done, false);
      assert.equal(invalid.error, "invalid sidebar said state preparation request");
      const exit = await proc.finish();
      assert.equal(exit.code, 0);
    } finally {
      await proc.kill();
      store.close();
    }
  }
});

