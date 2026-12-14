// The reads the station's own parts ask in the background, by the reader (stillfail-pion;
// read/pool.ts MOVED) as the worker reads them, on the same database: the sessions at work (a turn, a process, a job of
// each kind, a wait; archived; before the running jobs' lookup is prepared), a week's archive-policy checks (failed,
// recommended, past twenty chats an option, another workspace's, the home one's, before their lookups), and the people
// of a connect's recent threads (still.fail's own, a platform's, another connect's).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { Readers } from "../src/read/pool.ts";
import { newMessage } from "../src/store/rows.ts";
import { Store } from "../src/store/store.ts";
import { REFERENCE, readersOf } from "./reference.ts";

const binary = pionBinary();

test("the reader reads what the station asks in the background as the worker does", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-background-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const db = store.db;
  const session = (key: string, at: number, ws: string | null = "mine") =>
    store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc", workspace: `/w/${key}`, token: key, createdAt: 1, lastActiveAt: at, ws } as Parameters<Store["insertSession"]>[0]);
  const job = (id: string, sessionKey: string, extra: { port?: number; watch?: boolean; state?: string } = {}) =>
    store.insertJob({ id, sessionKey, name: id, command: "true", cwd: "/", port: extra.port ?? null, token: id, state: extra.state ?? "running", pgid: null,
      exitCode: null, startedAt: 1, endedAt: null, restarts: 0, log: "/dev/null", watch: extra.watch ?? false } as Parameters<Store["insertJob"]>[0]);
  for (const [i, key] of ["idle", "turn", "process", "service", "watcher", "ended", "waiting", "archived", "home-1"].entries()) session(key, 10 + i, key === "home-1" ? null : "mine");
  store.setRunning("turn", true);
  job("service-job", "service", { port: 9000 });
  job("watch-job", "watcher", { watch: true });
  job("ended-job", "ended", { state: "exited" });
  db.prepare("INSERT INTO turns(id,session_key,kind,started_at,ended_at,outcome,declared) VALUES ('t','waiting','user',0,1,'completed','waiting')").run();
  db.prepare("UPDATE sessions SET archived_at=1 WHERE key='archived'").run();
  const now = store.now();
  const check = db.prepare("INSERT INTO decision_checks(session, created_at, result) VALUES (?, ?, ?)");
  for (let i = 0; i < 70; i++) {
    const key = `c${i}`;
    session(key, 100 + i, i % 7 === 0 ? "elsewhere" : i % 11 === 0 ? null : "mine");
    check.run(key, now - 3 * 86_400_000, JSON.stringify({ result: { selected: "agent_work" } }));
    check.run(key, now - 86_400_000 + i, i % 5 === 0 ? "not json" : JSON.stringify(i % 6 === 0 ? { error: "x" } : { result: { selected: i % 2 === 0 ? "complete" : i % 3 === 0 ? 7 : "human_needed" }, accepted: i % 4 === 0 }));
  }
  check.run("gone", now - 1000, JSON.stringify({ result: { selected: "complete" } }));
  const message = db.prepare("INSERT INTO entries(thread,n,kind,author_kind,author,text,at) VALUES (?,?,'message','person',?,'hi',?)");
  for (let n = 0; n < 12; n++) {
    const id = n % 4 === 0 ? store.openThread("ember", "chat", String(n), null, null).id : store.openThread("slack:T", "C", String(n), null, null).id;
    store.joinThread(id, "agent", n % 3 === 0 ? "other" : "team");
    if (n % 4 === 0) {
      message.run(id, 1, "slack:team:U1", n + 1);
      message.run(id, 2, "someone@x", n + 2);
    } else if (n !== 5) {
      message.run(id, 1, `U${n}`, n + 1);
      message.run(id, 2, "U0", n + 2);
    }
  }
  const worker = new Readers(data, 1, REFERENCE);
  const program = readersOf(data, binary);
  const read = (readers: Readers, op: string, args: unknown) => readers.read(op, args, "en").then((t) => JSON.parse(t), (e: Error & { status?: number }) => ({ error: e.message, status: e.status }));
  const since = now - 7 * 86_400_000;
  const all = async (readers: Readers) => {
    const out: unknown[] = [];
    for (const processes of [[], ["process", "nobody"], ["idle\"quoted"]]) out.push(await read(readers, "sessionsAtWork", { processes }));
    for (const viewer of [{ workspace: "mine", home: false }, { workspace: "mine", home: true }, { workspace: "elsewhere", home: false }, { workspace: "none", home: false }])
      out.push(await read(readers, "policyChecks", { since, viewer }));
    for (const [connect, limit] of [["team", 200], ["team", 5], ["other", 200], ["nobody", 10]] as const) out.push(await read(readers, "recentConnectPeople", { connect, limit }));
    return out;
  };
  try {
    const first = await all(program);
    assert.deepEqual(first, await all(worker));
    const said = JSON.stringify(first);
    for (const sign of ["\"key\":\"process\"", "\"key\":\"watcher\"", "\"key\":\"waiting\"", "\"human_needed\"", "\"recommended\":true", "\"people\":[\"U1\"", "\"U0\""])
      assert.ok(said.includes(sign), sign);
    // Before their lookups are prepared: the jobs' by the old way, the checks' none.
    db.exec("DROP TABLE active_watch_jobs; DROP TABLE active_other_jobs; DROP INDEX decision_checks_lately");
    const before = await all(program);
    assert.deepEqual(before, await all(worker));
    assert.ok(JSON.stringify(before).includes("\"key\":\"watcher\""));
  } finally {
    worker.close(); program.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

// A connect's recent threads' people (`recentConnectPeople`, readops_core background.pion), read as the reference reads
// them, byte for byte, on every way the reader reads them: off the station-wide chat order where it is ready
// (`recent_chat_rows`) and enough chats were said in, and by reading every chat where the order is not made, changed
// since (`recent_chat_dirty`), too few chats were said in, or the limit is no whole number. Chats of still.fail and of a
// platform, joined by one connect or several, said in or not, at one time or another, at 0 and before it.
type Taken = { entries: { text: string; calls: number }[] };

test("the reader reads a connect's recent people as the reference does, off the chat order and without it", { skip: binary === null ? "the reader is not built here" : false }, async (t) => {
  const data = mkdtempSync(join(tmpdir(), "recent-connect-people-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const worker = new Readers(data, 1, REFERENCE);
  const program = readersOf(data, binary);
  t.after(() => {
    worker.close();
    program.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  });
  const db = store.db;
  const at = db.prepare("UPDATE entries SET at = ? WHERE thread = ? AND n = ?");
  // 30 chats: every fourth still.fail's own, the rest a platform's; most said in, some at one time; a few never.
  for (let i = 0; i < 30; i++) {
    const own = i % 4 === 0;
    const id = (own ? store.openThread("ember", "chat", `own-${i}`, null, null) : store.openThread("slack:T", "C", `t-${i}`, null, null)).id;
    store.joinThread(id, `s-${i}`, i % 3 === 0 ? "other" : "team");
    if (i % 5 === 0) store.joinThread(id, `s-${i}-b`, i % 2 === 0 ? "team" : "zeta");
    if (i % 7 === 6) continue;
    const people = own ? ["slack:team:U1", "pat@example.com", "slack:other:U2"] : [`U${i % 4}`, "U9", `U${i % 3}`];
    for (const [n, who] of people.entries()) {
      const [m] = store.insertMessage(newMessage(id, `${i}.${n}`, "person", who, `said ${n}`));
      // (times apart, and some the same: ties go by when the chat was made, then its id)
      // (one said at 0 and one before it: ordered after every chat said in since, by the reference as by the order)
      at.run(i === 1 ? 0 : i === 2 ? -5000 + n : i % 6 === 0 ? 1_000_000 : 1_000_000 + i * 1000 + n, id, m);
    }
  }
  const read = (readers: Readers, args: unknown) => readers.read("recentConnectPeople", args, "en").then((x) => x, (e: Error & { status?: number }) => JSON.stringify({ error: e.message, status: e.status }));
  const asks: unknown[] = [];
  for (const connect of ["team", "other", "zeta", "nobody"]) for (const limit of [1, 5, 10, 20, 24, 25, 26, 200]) asks.push({ connect, limit });
  for (const limit of [0, -1, 2.5, "3", null]) asks.push({ connect: "team", limit });
  const ways = { order: 0, whole: 0 };
  const all = async () => {
    const out: string[] = [];
    await program.meterAll({ take: true });
    for (const args of asks) {
      const [a, b] = [await read(program, args), await read(worker, args)];
      assert.equal(a, b, JSON.stringify(args));
      out.push(a);
    }
    for (const m of (await program.meterAll({ take: true })) as Taken[]) {
      for (const e of m.entries) {
        if (e.text.includes("FROM recent_chat_rows INDEXED BY recent_chat_order")) ways.order += e.calls;
        if (e.text.includes("WITH recent AS MATERIALIZED")) ways.whole += e.calls;
      }
    }
    return out;
  };
  const taken = () => { const w = { ...ways }; ways.order = 0; ways.whole = 0; return w; };
  // Before the chat order is made: every chat read.
  const before = await all();
  assert.deepEqual(taken(), { order: 0, whole: asks.length });
  const said = before.join("");
  for (const sign of ["\"people\":[\"U1\"", "\"U9\"", "\"people\":[]"]) assert.ok(said.includes(sign), sign);
  // Made and filled (as the station-wide chat list makes it): off the order for each whole limit up to the 24 chats
  // said in after 0; past them the order is asked, comes up short and every chat is read; a limit no whole number, never.
  await program.read("recentChatList", { ws: null, home: null, limit: 1 }, "en");
  const ordered = await all();
  assert.deepEqual(ordered, before);
  assert.deepEqual(taken(), { order: 4 * 8, whole: 4 * 3 + 5 });
  // A chat said in since the order was made: every chat read until the order takes it in.
  const late = store.openThread("slack:T", "C", "late", null, null).id;
  store.joinThread(late, "s-late", "team");
  store.insertMessage(newMessage(late, "late.0", "person", "U5", "late"));
  const changed = await all();
  assert.deepEqual(taken(), { order: 0, whole: asks.length });
  assert.ok(changed.join("").includes("\"people\":[\"U5\"]"));
  await program.read("recentChatList", { ws: null, home: null, limit: 1 }, "en");
  assert.deepEqual(await all(), changed);
  // (25 said in now: the limit of 25 off the order too)
  assert.deepEqual(taken(), { order: 4 * 8, whole: 4 * 2 + 5 });
});
