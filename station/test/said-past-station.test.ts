// The sidebar skips routine station notices for both the preview and the activity time.
// A long run of my messages or notices must not hide an earlier unread message.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { wall } from "../src/ops/fibers.ts";
import { validCode } from "../src/ops/notice-code.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import type { Readers } from "../src/read/pool.ts";
import { Store, newMessage } from "../src/store/store.ts";
import { readersOf } from "./reference.ts";
import { installLegacySaid, legacySaidStep } from "./reference/backfill/legacy-said-build.ts";
import { installSaidState } from "./reference/backfill/said-state.ts";

const binary = pionBinary();

test("the sidebar skips routine station notices and keeps the unread boundary", { skip: binary === null ? "the reader is not built here" : false }, async (t) => {
  const data = mkdtempSync(join(tmpdir(), "said-past-station-"));
  writeFileSync(join(data, "config.json"), "{}");
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const db = store.db;
  const now = wall.now();
  let ts = 0;
  const say = (t: number, kind: "person" | "agent" | "station", author: string, text: string, extra: Record<string, unknown> = {}) => {
    store.insertMessage({ ...newMessage(t, String(++ts), kind, author, text), at: now - 100_000 + ts * 10, ...extra } as ReturnType<typeof newMessage>);
    return Number(db.prepare("SELECT MAX(n) AS n FROM entries WHERE thread = ?").get(t)!.n);
  };
  const chat = (key: string) => {
    store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: key, createdAt: 1, lastActiveAt: 1000, ws: "w", createdBy: "p@x" } as Parameters<Store["insertSession"]>[0]);
    const id = store.openThread("ember", "CHAT", key, key, null).id;
    store.joinThread(id, key, "ember");
    db.prepare("UPDATE threads SET created_at = 1 WHERE id = ?").run(id);
    return id;
  };
  // The agent answered, then the station said its account changed.
  const switched = chat("switched");
  say(switched, "person", "p@x", "go on");
  const answer = say(switched, "agent", "switched", "done");
  const switchedTo = (was: string, now: string) => ({ notice: { key: "station.notice.runAccountChanged", args: { was, now } } });
  store.editMessage("ember", "CHAT", "switched", String(ts), "done, edited");
  say(switched, "station", "station", "已切换账号：home → work", switchedTo("home", "work"));
  // The person wrote last before the notice: the latest another wrote before it is the agent's.
  const mine = chat("mine");
  const before = say(mine, "agent", "mine", "ready");
  const asked = say(mine, "person", "p@x", "thanks");
  say(mine, "station", "station", "已切换账号：home → work", switchedTo("home", "work"));
  say(mine, "station", "station", "上下文已压缩", { notice: { key: "station.notice.compacted" } });
  // Nothing but the station's.
  const only = chat("only");
  say(only, "station", "station", "已切换账号：home → work", switchedTo("home", "work"));
  // What still counts: a failure's notice, a person's words the station relays, a notice with no code.
  const failing = chat("failing");
  say(failing, "agent", "failing", "on it");
  const failed = say(failing, "station", "station", "⚠️ 本轮失败，回复以重试", { notice: { key: "station.notice.failed", failed: true } });
  const relayed = chat("relayed");
  say(relayed, "agent", "relayed", "on it");
  const cc = say(relayed, "station", "station", "Ann：看一下这个", { notice: { key: "station.cc.said", args: { who: "Ann", text: "看一下这个" } } });
  const bare = chat("bare");
  say(bare, "agent", "bare", "on it");
  const uncoded = say(bare, "station", "station", "something the station said");
  // A failure under a switch: the switch passes, the failure counts.
  const under = chat("under");
  say(under, "agent", "under", "on it");
  const failedUnder = say(under, "station", "station", "⚠️ 本轮失败，回复以重试", { notice: { key: "station.notice.failed", failed: true } });
  say(under, "station", "station", "已切换账号：home → work", switchedTo("home", "work"));
  const burst = chat("burst");
  const earlier = say(burst, "agent", "burst", "ready");
  say(burst, "station", "station", "compacted", { notice: { key: "station.notice.compacted" } });
  const start = say(burst, "person", "p@x", "before the burst");
  const rival = chat("rival");
  say(rival, "agent", "rival", "later");
  const created = now - 100_000 + ts * 10 + 1;
  db.prepare("UPDATE threads SET created_at = ? WHERE id = ?").run(created, only);
  for (let i = 0; i < 70; i++) {
    for (const t of [burst, only]) say(t, "station", "station", "compacted", { notice: { key: "station.notice.compacted" } });
  }
  const routine = [
    { key: "station.notice.stopped" },
    { key: "station.notice.retryCanceled" },
    { key: "station.session.imported", args: { runtime: "Antigravity CLI", link: "?history=only&entry=1" } },
    { key: "station.session.continued", args: { runtime: "Claude Code", link: "?history=only&entry=1", cwd: "/w" } },
    { key: "station.notice.overageBudget", args: { profile: "home" } },
    { key: "station.notice.afreshRefused" },
    { key: "station.notice.codexUpdating" },
    { key: "station.session.adoptedByAgent", args: { from: "Assistant" } },
  ];
  const stored = db.prepare("SELECT notice FROM entries WHERE thread = ? AND n = ?");
  for (const notice of routine) {
    assert.ok(validCode(notice), notice.key);
    const n = say(only, "station", "station", notice.key, { notice });
    assert.deepEqual(JSON.parse(String(stored.get(only, n)!.notice)), notice);
  }
  const oldAuthors = ["ember", "stillfail"].map((kind) => {
    const id = chat("old-" + kind);
    say(id, "station", "station", "switched", switchedTo("a", "b"));
    db.prepare("UPDATE entries SET author_kind = ? WHERE thread = ?").run(kind, id);
    return id;
  });
  const plain = chat("plain");
  say(plain, "station", "station", "changed");
  db.prepare("UPDATE entries SET change = '{}' WHERE thread = ?").run(plain);
  const kept = ["station.session.handedToPerson", "station.notice.limitShownAccount", "station.notice.accountCapPaused", "station.notice.accountCapProtectionPaused", "station.cc.said", "station.notice.runChanged"].map((key) => {
    const id = chat(key);
    const n = say(id, "station", "station", key === "station.notice.runChanged" ? "⚠️ warning" : "needs attention");
    db.prepare("UPDATE entries SET change = '{}', notice = ? WHERE thread = ?").run(JSON.stringify({ key }), id);
    return [id, n] as const;
  });
  const change = chat("change");
  const changed = say(change, "station", "station", "failed");
  // A legacy notice can mark a failure without the warning prefix that the current writer adds.
  db.prepare("UPDATE entries SET change = '{}', notice = ? WHERE thread = ? AND n = ?")
    .run(JSON.stringify({ key: "station.notice.runChanged", failed: true }), change, changed);
  const unknown = chat("unknown");
  const future = say(unknown, "station", "station", "new notice");
  db.prepare("UPDATE entries SET change = '{}', notice = ? WHERE thread = ? AND n = ?")
    .run(JSON.stringify({ key: "station.notice.future" }), unknown, future);
  const malformed = chat("malformed");
  const bad = say(malformed, "station", "station", "unknown");
  db.prepare("UPDATE entries SET change = '{}', notice = '{' WHERE thread = ? AND n = ?").run(malformed, bad);
  const worker = readersOf(data, null);
  const program = readersOf(data, binary);
  const shared = (r: Readers, threads: number[] | null) =>
    r.read("sharedChats", { viewer: { email: "p@x", workspace: "w", home: true }, sessions: threads === null ? null : [], threads }, "en").then((t) => JSON.parse(t));
  const rowsOf = (v: any) => new Map<number, any>((Array.isArray(v) ? v : v.rows).map((row: any) => [row.thread, row]));
  try {
    const at = (t: number, n: number) => db.prepare("SELECT at FROM entries WHERE thread = ? AND n = ?").get(t, n)!.at;
    const viewer = { email: "p@x", workspace: "w", home: true };
    const own = chat("own");
    const other = say(own, "agent", "own", "ready");
    const compact = (id: number) => say(id, "station", "station", "compacted", { notice: { key: "station.notice.compacted" } });
    const notice = compact(own);
    const latest = say(own, "person", "p@x", "done");
    db.prepare("INSERT INTO reads (viewer,thread,n,at) VALUES ('p@x',?,?,1)").run(own, other);
    const checkOwn = async (reader: Readers, reference: Readers, id: number, n: number, expected: number, unread: boolean) => {
      for (const threads of [null, [id]]) {
        const result = await shared(reader, threads);
        assert.deepEqual(result, await shared(reference, threads));
        assert.deepEqual(rowsOf(result).get(id).said, { n, authorKind: "person", author: "p@x", other: expected });
        const op = threads === null ? "chats" : "chatRows";
        const args = { viewer, sessions: [], threads, archived: false };
        const visible = JSON.parse(await reader.read(op, args, "en"));
        assert.deepEqual(visible, JSON.parse(await reference.read(op, args, "en")));
        assert.equal(rowsOf(visible).get(id).unread, unread);
      }
    };
    await t.test("a routine notice before my message never turns the dot on", async () => {
      assert.equal(db.prepare("SELECT said_other_n FROM thread_state WHERE thread = ?").get(own)!.said_other_n, notice);
      await checkOwn(program, worker, own, latest, other, false);
      db.prepare("UPDATE thread_state SET said_other_known = 0 WHERE thread = ?").run(own);
      await checkOwn(program, worker, own, latest, other, false);
      compact(own);
      await checkOwn(program, worker, own, latest, other, false);
    });
    await t.test("opening a chat for the agent or the person leaves its parent unchanged", async () => {
      const parent = chat("opener");
      say(parent, "agent", "opener", "ready");
      const before = rowsOf(await shared(program, [parent])).get(parent);
      for (const key of ["station.session.opened", "station.session.openedForPerson"]) {
        const notice = { key, args: { chat: "[New chat](?history=new)" } };
        assert.ok(validCode(notice));
        const n = say(parent, "station", "station", "Opened New chat", { notice });
        assert.deepEqual(JSON.parse(String(stored.get(parent, n)!.notice)), notice);
        for (const reader of [program, worker]) {
          const after = rowsOf(await shared(reader, [parent])).get(parent);
          assert.deepEqual(after.last, before.last);
          assert.deepEqual(after.said, before.said);
          assert.equal(after.lastActiveAt, before.lastActiveAt);
        }
      }
    });
    const long = chat("long");
    const peer = say(long, "person", "q@x", "please read");
    for (let i = 0; i < 70; i++) compact(long);
    let last = 0;
    for (let i = 0; i < 70; i++) last = say(long, "person", "p@x", "mine");
    await t.test("a maintained boundary skips the whole notice tail before a long run of my messages", async () => {
      await checkOwn(program, worker, long, last, peer, true);
    });
    const alert = chat("alert");
    const warning = say(alert, "station", "station", "failed");
    db.prepare("UPDATE entries SET notice = ? WHERE thread = ? AND n = ?")
      .run(JSON.stringify({ key: "station.notice.stopped", failed: true }), alert, warning);
    compact(alert);
    const sent = say(alert, "person", "p@x", "again");
    await t.test("a failure before my message stays unread through an intervening notice", async () => {
      await checkOwn(program, worker, alert, sent, warning, true);
    });
    const groups = [[switched], [mine, plain, ...oldAuthors], [failing, relayed, bare, under],
      [burst, rival, only], [change, malformed, unknown, ...kept.map(([id]) => id)]];
    for (const threads of [null, ...groups]) {
      const read = await shared(program, threads);
      assert.deepEqual(read, await shared(worker, threads));
      const rows = rowsOf(read);
      for (const t of threads ?? groups.flat()) assert.ok(rows.has(t), `chat ${t} is read`);
      if (rows.has(switched)) {
        assert.deepEqual(rows.get(switched).said, { n: answer, authorKind: "agent", author: "switched", other: answer });
        assert.equal(rows.get(switched).last.seq, answer);
        assert.equal(rows.get(switched).last.text, "done, edited");
        assert.equal(rows.get(switched).lastActiveAt, at(switched, answer));
      }
      if (rows.has(mine)) assert.deepEqual(rows.get(mine).said, { n: asked, authorKind: "person", author: "p@x", other: before });
      for (const id of [only, plain, ...oldAuthors]) {
        if (!rows.has(id)) continue;
        assert.equal(rows.get(id).said ?? null, null);
        assert.equal(rows.get(id).last, null);
        assert.equal(rows.get(id).lastActiveAt, id === only ? created : 1);
      }
      if (rows.has(burst)) {
        assert.deepEqual(rows.get(burst).said, { n: start, authorKind: "person", author: "p@x", other: earlier });
        assert.equal(rows.get(burst).last.seq, start);
        assert.equal(rows.get(burst).lastActiveAt, at(burst, start));
        assert.deepEqual([...rows.keys()].filter((t) => t === only || t === burst || t === rival), [only, rival, burst]);
      }
      for (const [t, n] of [[under, failedUnder], [failing, failed], [relayed, cc], [bare, uncoded], [change, changed], [malformed, bad], [unknown, future], ...kept]) {
        if (!rows.has(t)) continue;
        assert.equal(rows.get(t).last.seq, n);
        assert.equal(rows.get(t).lastActiveAt, at(t, n));
        assert.deepEqual(rows.get(t).said, { n, authorKind: "station", author: "station", other: n }, `${n} counts`);
      }
      if (rows.has(mine)) {
        assert.equal(rows.get(mine).last.seq, asked);
        assert.equal(rows.get(mine).lastActiveAt, at(mine, asked));
      }
    }
    const reply = say(burst, "agent", "burst", "now first");
    for (const threads of [null, [burst, rival]]) {
      const result = await shared(program, threads);
      assert.deepEqual(result, await shared(worker, threads));
      const rows = rowsOf(result);
      assert.deepEqual(rows.get(burst).said, { n: reply, authorKind: "agent", author: "burst", other: reply });
      assert.equal(rows.get(burst).last.seq, reply);
      assert.equal(rows.get(burst).lastActiveAt, at(burst, reply));
      assert.deepEqual([...rows.keys()].filter((t) => t === burst || t === rival), [burst, rival]);
    }
    const tails = (prefix: string) => {
      const cases: { id: number; n: number | null; text: string | null; other: number | null; unread: boolean }[] = [];
      for (const [name, notices, messages, runs] of [
        ["one", 70, 1, 1], ["long", 70, 70, 1], ["mine", 0, 70, 1], ["mixed", 1, 1, 40], ["read", 70, 70, 1],
      ] as const) {
        const id = chat(prefix + name);
        const other = say(id, "person", "q@x", "please read");
        if (name === "read") db.prepare("INSERT INTO reads (viewer,thread,n,at) VALUES ('p@x',?,?,1)").run(id, other);
        let n = 0;
        for (let run = 0; run < runs; run++) {
          for (let i = 0; i < notices; i++) compact(id);
          for (let i = 0; i < messages; i++) n = say(id, "person", "p@x", "my reply");
        }
        cases.push({ id, n, text: "my reply", other, unread: name !== "read" });
      }
      const empty = chat(prefix + "empty");
      const failure = chat(prefix + "failure");
      const n = say(failure, "station", "station", "failed", { notice: { key: "station.notice.failed", failed: true } });
      for (let i = 0; i < 70; i++) { compact(empty); compact(failure); }
      cases.push({ id: empty, n: null, text: null, other: null, unread: false },
        { id: failure, n, text: "failed", other: n, unread: true });
      return cases;
    };
    const checkTails = async (reader: Readers, reference: Readers, cases: ReturnType<typeof tails>, mode: string) => {
      for (const phase of ["before", "after"]) {
        if (phase === "after") for (const { id } of cases) compact(id);
        for (const threads of [null, cases.map(({ id }) => id)]) {
          const op = threads === null ? "chats" : "chatRows";
          await t.test(`${mode} ${op} keeps the unread boundary ${phase} a final notice`, async () => {
            const result = await shared(reader, threads);
            assert.deepEqual(result, await shared(reference, threads));
            const args = { viewer, sessions: [], threads, archived: false };
            const visible = JSON.parse(await reader.read(op, args, "en"));
            assert.deepEqual(visible, JSON.parse(await reference.read(op, args, "en")));
            const rows = rowsOf(result), projected = rowsOf(visible);
            const actual = cases.map(({ id }) => {
              const row = rows.get(id), view = projected.get(id);
              assert.deepEqual(view.last, row.last);
              assert.equal(view.lastActiveAt, row.lastActiveAt);
              return { id, n: row.last?.seq ?? null, text: row.last?.text ?? null, time: row.lastActiveAt,
                said: row.said?.n ?? null, other: row.said?.other ?? null, unread: view.unread };
            });
            assert.deepEqual(actual, cases.map((c) => ({ ...c, time: c.n === null ? 1 : at(c.id, c.n), said: c.n })));
          });
        }
      }
    };
    const coldRows = async (reader: Readers, threads: number[], archived: boolean) => {
      for (const id of threads) db.prepare("DELETE FROM sidebar_said WHERE thread=?").run(id);
      const batches: number[][] = [];
      const prepare = reader.prepareSaid.bind(reader);
      reader.prepareSaid = (ids, signal) => {
        assert.equal(batches.length, 0, "a cold read must finish in one preparation");
        batches.push([...ids].sort((a, b) => a - b));
        return prepare(ids, signal);
      };
      try {
        const result = JSON.parse(await reader.read("chatRows", { viewer, sessions: [], threads, archived }, "en"));
        assert.deepEqual(batches, [[...threads].sort((a, b) => a - b)], "one preparation for all unseen boundaries");
        return result;
      } finally { reader.prepareSaid = prepare; }
    };
    const current = tails("current-");
    await t.test("one cold request collects station heads and people whose raw other is a station", async () => {
      const ids = [current[0], current[1], ...current.slice(-2)].map((c) => c.id);
      assert.deepEqual(await coldRows(program, ids, false), await coldRows(worker, ids, false));
    });
    await t.test("one preparation rebuilds the raw boundary and then the sidebar boundary", async () => {
      const { id, n, other } = current[1];
      assert.ok(n !== null && other !== null);
      const lastNotice = db.prepare("SELECT MAX(n) AS n FROM entries WHERE thread=? AND author_kind='station' AND text='compacted'").get(id)!.n;
      assert.equal(lastNotice, n - 70);
      const rebuild = async (reader: Readers) => {
        db.prepare("UPDATE thread_state SET said_other_n=NULL, said_other_known=0 WHERE thread=?").run(id);
        db.prepare("DELETE FROM said_state_guard WHERE thread=?").run(id);
        const result = await coldRows(reader, [id], false);
        const row = rowsOf(result).get(id);
        assert.equal(row.last.seq, n);
        assert.equal(row.last.authorKind, "person");
        assert.equal(row.last.author, viewer.email);
        assert.equal(row.last.text, "my reply");
        assert.equal(row.lastActiveAt, at(id, n));
        assert.equal(row.unread, true);
        assert.deepEqual({ ...db.prepare("SELECT said_n,said_other_n,said_other_known FROM thread_state WHERE thread=?").get(id) },
          { said_n: n, said_other_n: lastNotice, said_other_known: 1 });
        assert.deepEqual({ ...db.prepare("SELECT head_n,n,other_n,token FROM sidebar_said WHERE thread=?").get(id) },
          { head_n: n, n, other_n: other, token: null });
        assert.equal(db.prepare("SELECT 1 FROM said_state_guard WHERE thread=?").get(id), undefined);
        return result;
      };
      assert.deepEqual(await rebuild(program), await rebuild(worker));
    });
    await checkTails(program, worker, current, "current");
    const oldTails = tails("legacy-");
    // Reopen on a prepared old store without entries_said. Active rows still need the unread boundary.
    installLegacySaid(db);
    db.exec("DROP INDEX entries_said");
    installSaidState(db);
    while (!legacySaidStep(db, 64).ready) { /* prepare */ }
    const oldWorker = readersOf(data, null);
    const oldProgram = readersOf(data, binary);
    try {
      await checkTails(oldProgram, oldWorker, oldTails, "legacy");
      await checkOwn(oldProgram, oldWorker, long, last, peer, true);
      await checkOwn(oldProgram, oldWorker, alert, sent, warning, true);
      for (const threads of [null, [switched, mine, only]]) {
        const result = await shared(oldProgram, threads);
        assert.deepEqual(result, await shared(oldWorker, threads));
        const rows = rowsOf(result);
        assert.deepEqual(rows.get(mine).said, { n: asked, authorKind: "person", author: "p@x", other: before });
        assert.equal(rows.get(mine).last.seq, asked);
        assert.equal(rows.get(switched).last.text, "done, edited");
        assert.equal(rows.get(switched).said.n, answer);
        assert.equal(rows.get(only).last, null);
        assert.equal(rows.get(only).said ?? null, null);
      }
      await t.test("an archived delta prepares all cold previews even when it skips unread", async () => {
        const cases = oldTails.slice(-2);
        const ids = cases.map((c) => c.id);
        for (const id of ids) db.prepare("UPDATE threads SET hidden_at=100 WHERE id=?").run(id);
        const archive = await coldRows(oldProgram, ids, true);
        assert.deepEqual(archive, await coldRows(oldWorker, ids, true));
        const rows = rowsOf(archive);
        for (const c of cases) {
          const row = rows.get(c.id);
          assert.equal(row.last?.seq ?? null, c.n);
          assert.equal(row.lastActiveAt, c.n === null ? 1 : at(c.id, c.n));
        }
      });
    } finally { oldWorker.close(); oldProgram.close(); }
    // Archived deltas omit the unread lookup. Old stores may also lack both indexes.
    db.prepare("UPDATE threads SET hidden_at = 100 WHERE id = ?").run(switched);
    db.exec("DROP INDEX IF EXISTS entries_edits");
    const args = { viewer: { email: "p@x", workspace: "w", home: true }, sessions: [], threads: [switched], archived: true };
    const archive = JSON.parse(await program.read("chatRows", args, "en"));
    assert.deepEqual(archive, JSON.parse(await worker.read("chatRows", args, "en")));
    assert.equal(rowsOf(archive).get(switched).last.text, "done, edited");
    assert.equal(rowsOf(archive).get(switched).lastActiveAt, at(switched, answer));
  } finally {
    worker.close(); program.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});
