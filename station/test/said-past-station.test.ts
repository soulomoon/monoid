// The station's own notice that asks nothing (`已切换账号：…`, a context compacted) at a chat's end does not make it unread:
// its row's `said` (what a device counts unread by, core chat-row.ts `unread`) is the latest message before it that is
// no such notice, while its `last` (what the row shows and sorts by) is still the notice. A failure's notice (`⚠️`), a
// person's words the station relays (`station.cc.said`) and a notice with no code still count. By the reader
// (stillfail-pion readops_chats `said_past_station`) as by its reference, for the whole list and for one chat.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { wall } from "../src/ops/fibers.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import type { Readers } from "../src/read/pool.ts";
import { Store, newMessage } from "../src/store/store.ts";
import { readersOf } from "./reference.ts";

const binary = pionBinary();

test("a station notice at a chat's end is not unread, and still its last", { skip: binary === null ? "the reader is not built here" : false }, async () => {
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
    return id;
  };
  // The agent answered, then the station said its account changed.
  const switched = chat("switched");
  say(switched, "person", "p@x", "go on");
  const answer = say(switched, "agent", "switched", "done");
  const switchedTo = (was: string, now: string) => ({ notice: { key: "station.notice.runAccountChanged", args: { was, now } } });
  const notice = say(switched, "station", "station", "已切换账号：home → work", switchedTo("home", "work"));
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
  const worker = readersOf(data, null);
  const program = readersOf(data, binary);
  const shared = (r: Readers, threads: number[] | null) =>
    r.read("sharedChats", { viewer: { email: "p@x", workspace: "w", home: true }, sessions: threads === null ? null : [], threads }, "en").then((t) => JSON.parse(t));
  const rowsOf = (v: any) => new Map<number, any>((Array.isArray(v) ? v : v.rows).map((row: any) => [row.thread, row]));
  try {
    for (const threads of [null, [switched], [mine, only], [failing, relayed, bare, under]]) {
      const read = await shared(program, threads);
      assert.deepEqual(read, await shared(worker, threads));
      const rows = rowsOf(read);
      for (const t of threads ?? [switched, mine, only, failing, relayed, bare, under]) assert.ok(rows.has(t), `chat ${t} is read`);
      if (rows.has(switched)) {
        assert.deepEqual(rows.get(switched).said, { n: answer, authorKind: "agent", author: "switched", other: answer });
        assert.equal(rows.get(switched).last.seq, notice, "the row still shows the notice");
      }
      if (rows.has(mine)) assert.deepEqual(rows.get(mine).said, { n: asked, authorKind: "person", author: "p@x", other: before });
      if (rows.has(only)) assert.equal(rows.get(only).said ?? null, null);
      for (const [t, n] of [[failing, failed], [relayed, cc], [bare, uncoded]] as const) {
        if (rows.has(t)) assert.deepEqual(rows.get(t).said, { n, authorKind: "station", author: "station", other: n }, `${n} counts`);
      }
      if (rows.has(under)) assert.equal(rows.get(under).said.n, failedUnder, "the failure under a switch counts");
    }
  } finally {
    worker.close(); program.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});
