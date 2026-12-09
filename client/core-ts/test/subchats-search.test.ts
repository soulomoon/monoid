// Tests for the `chatSubchats` view topic: filtering a parent chat's opened/led sub-chats by title, state, local
// SQLite `said` messages (indexed per sub-chat thread), and remote `stationSearch` hits.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CoreError } from "../src/error.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { holdLanguage } from "../src/i18n.ts";
import { parseTopic, type Topic } from "../src/protocol.ts";
import { sharedPlace } from "../src/station/rows-made.ts";
import { setup } from "./views-rig.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;

const WS = "ws";
const ST = "ws/maple";
const ST2 = "ws/willow";

function makeRow(id: string, thread: number, title: string, extra: Record<string, unknown> = {}): J {
  return {
    id,
    session: id,
    thread,
    title,
    lastActiveAt: 1_700_000_000_000,
    agents: [{ key: id, status: "idle", runtime: "claude" }],
    unread: false,
    ...extra,
  };
}

function seedWorkspace(t: ReturnType<typeof setup>, rows1: J[], rows2: J[] = [], archived1: J[] = []) {
  t.set({ topic: "workspace", workspace: WS }, {
    id: WS,
    name: "Workspace",
    role: "owner",
    stations: [
      { id: "maple", name: "Maple", online: true },
      { id: "willow", name: "Willow", online: true },
    ],
    members: [{ sub: "s1", email: "me@x.com", name: "Tester", role: "owner" }],
  });
  t.set({ topic: "link", station: ST }, { state: "online" });
  t.set({ topic: "link", station: ST2 }, { state: "online" });
  t.data.setChatsAt(ST, rows1, rows1.map(sharedPlace));
  t.data.setChatsAt(ST2, rows2, rows2.map(sharedPlace));
  if (archived1.length > 0) t.set({ topic: "archivedRows", station: ST }, archived1);
  else t.set({ topic: "archivedRows", station: ST }, []);
  t.set({ topic: "archivedRows", station: ST2 }, []);
}

async function subValue(t: ReturnType<typeof setup>, id: number, raw: Record<string, unknown>): Promise<J> {
  const topic = parseTopic(raw);
  assert.ok(topic, `invalid topic: ${JSON.stringify(raw)}`);
  t.host.takeEmitted();
  t.store.subscribe(1, id, topic, false);
  await t.host.time.pass(100);
  const msgs = t.host.takeEmitted().filter(([, m]) => (m as J).id === id);
  const last = msgs.at(-1)?.[1] as J;
  assert.ok(last && "value" in last, `expected value for ${JSON.stringify(raw)}, got ${JSON.stringify(msgs)}`);
  return last.value;
}

test("chatSubchats_empty_query_returns_all_opened_in_priority_order", async () => {
  const t = setup({ all: true });
  try {
    const parent = makeRow("parent", 10, "Parent Chat", {
      opened: [
        { session: "sub-done", title: "Done Sub", led: true },
        { session: "sub-run", title: "Running Sub", led: true },
        { session: "sub-fail", title: "Failed Sub", led: true },
      ],
    });
    const subDone = makeRow("sub-done", 11, "Done Sub");
    const subRun = makeRow("sub-run", 12, "Running Sub", { agents: [{ key: "sub-run", status: "running", runtime: "claude" }] });
    const subFail = makeRow("sub-fail", 13, "Failed Sub", { agents: [{ key: "sub-fail", status: "failed", runtime: "claude" }] });
    seedWorkspace(t, [parent, subDone, subRun, subFail]);

    const v = await subValue(t, 1, { topic: "chatSubchats", station: ST, thread: 10, q: "" });
    assert.equal(v.reading, false);
    assert.deepEqual(v.words, []);
    assert.deepEqual(v.items.map((i: J) => i.session), ["sub-fail", "sub-run", "sub-done"]);
  } finally {
    t.store.runner.shutdown();
  }
});

test("chatSubchats_matches_title_state_and_local_said_including_archived", async () => {
  const t = setup({ all: true });
  try {
    const parent = makeRow("parent", 10, "Parent Chat", {
      opened: [
        { session: "sub-body", title: "Alpha Worker", led: true },
        { session: "sub-title", title: "Vulkan Shader Fix", led: true },
        { session: "sub-state", title: "CI Watcher", led: true },
        { session: "sub-arch", title: "Old Experiment", led: true },
      ],
    });
    const subBody = makeRow("sub-body", 11, "Alpha Worker");
    const subTitle = makeRow("sub-title", 12, "Vulkan Shader Fix");
    const subState = makeRow("sub-state", 13, "CI Watcher", {
      agents: [{ key: "sub-state", status: "idle", runtime: "claude", need: "Vulkan pipeline check" }],
      last: { seq: 1, text: "Vulkan pipeline verified" },
    });
    const subArch = makeRow("sub-arch", 14, "Old Experiment");
    const unrelated = makeRow("other-chat", 99, "Unrelated Vulkan Chat");
    seedWorkspace(t, [parent, subBody, subTitle, subState, unrelated], [], [subArch]);

    // Seed local SQLite `said` via `putItems` on entry logs
    t.data.putItems("entry", ST, "11", [
      [1, { seq: 1, kind: "message", authorKind: "agent", author: "sub-body", text: "Investigated the vulkan driver crash on Linux", createdAt: 1000 }],
    ]);
    t.data.putItems("entry", ST, "14", [
      [1, { seq: 1, kind: "message", authorKind: "agent", author: "sub-arch", text: "Archived note mentioning VULKAN fallback path", createdAt: 2000 }],
    ]);
    t.data.putItems("entry", ST, "99", [
      [1, { seq: 1, kind: "message", authorKind: "agent", author: "other-chat", text: "Unrelated vulkan message", createdAt: 3000 }],
    ]);

    // Provide empty stationSearch so reading becomes false
    const searchTopic: Topic = { topic: "stationSearch", station: ST, q: "vulkan", kind: "chat,message", limit: 200 };
    const v1 = await subValue(t, 2, { topic: "chatSubchats", station: ST, thread: 10, q: "vulkan" });
    assert.equal(v1.reading, true);
    assert.deepEqual(v1.words, ["vulkan"]);

    // Title hit must come first; unrelated chat must not appear
    const sessions = v1.items.map((i: J) => i.session);
    assert.equal(sessions[0], "sub-title");
    assert.ok(sessions.includes("sub-body"));
    assert.ok(sessions.includes("sub-state"));
    assert.ok(sessions.includes("sub-arch"));
    assert.ok(!sessions.includes("other-chat"));

    const bodyHit = v1.items.find((i: J) => i.session === "sub-body");
    assert.ok(bodyHit.foundText && bodyHit.foundText.toLowerCase().includes("vulkan"));
    assert.ok(Array.isArray(bodyHit.foundMarks) && bodyHit.foundMarks.length > 0);

    const archHit = v1.items.find((i: J) => i.session === "sub-arch");
    assert.equal(archHit.archived, true);
    assert.ok(archHit.foundText && archHit.foundText.toLowerCase().includes("vulkan"));

    // Once stationSearch returns, reading becomes false
    t.set(searchTopic, { groups: [] });
    await t.host.time.pass(100);
    const updates = t.host.takeEmitted();
    assert.ok(updates.length > 0);
  } finally {
    t.store.runner.shutdown();
  }
});

test("chatSubchats_remote_stationSearch_hits_and_error_graceful", async () => {
  const t = setup({ all: true });
  try {
    const parent = makeRow("parent", 10, "Parent Chat", {
      opened: [
        { session: "sub-local", title: "Local Worker", led: true },
        { session: "sub-remote", station: "willow", title: "Remote Worker", led: true },
      ],
    });
    const subLocal = makeRow("sub-local", 11, "Local Worker");
    const subRemote = makeRow("sub-remote", 21, "Remote Worker");
    seedWorkspace(t, [parent, subLocal], [subRemote]);

    t.data.putItems("entry", ST, "11", [
      [1, { seq: 1, kind: "message", authorKind: "agent", author: "sub-local", text: "Found zebra in local db", createdAt: 1000 }],
    ]);

    const topic = parseTopic({ topic: "chatSubchats", station: ST, session: "parent", q: "zebra" })!;
    t.store.subscribe(1, 3, topic, false);
    await t.host.time.pass(100);

    // Confirm searchShownNow recognizes stationSearch watched by chatSubchats
    const st1Search: Topic = { topic: "stationSearch", station: ST, q: "zebra", kind: "chat,message", limit: 200 };
    const st2Search: Topic = { topic: "stationSearch", station: ST2, q: "zebra", kind: "chat,message", limit: 200 };
    assert.equal(t.views.searchShownNow(st1Search), true);
    assert.equal(t.views.searchShownNow(st2Search), true);

    // ST returns 404 (older station), ST2 returns a remote message hit for sub-remote
    t.store.set(st1Search, { err: new CoreError("station", "not found", 404) });
    t.set(st2Search, {
      groups: [
        {
          kind: "message",
          hits: [
            { chat: "sub-remote", thread: 21, seq: 5, text: "Remote station found zebra artifact", at: 2000 },
            { chat: "not-a-subchat", thread: 88, seq: 1, text: "Ignored zebra hit", at: 3000 },
          ],
        },
      ],
    });
    await t.host.time.pass(100);

    const val = (t.store.value(topic) as { ok: J }).ok;
    assert.equal(val.reading, false);
    assert.deepEqual(val.items.map((i: J) => i.session).sort(), ["sub-local", "sub-remote"]);
    const remoteHit = val.items.find((i: J) => i.session === "sub-remote");
    assert.ok(remoteHit.foundText.includes("zebra"));
    assert.ok(remoteHit.foundMarks.length > 0);
  } finally {
    t.store.runner.shutdown();
  }
});

test("chatSubchats_archived_stateText_only_hit_emits_foundText", async () => {
  const t = setup({ all: true });
  try {
    const parent = makeRow("parent", 10, "Parent Chat", {
      opened: [{ session: "sub-arch", title: "Legacy Cleanup", led: true }],
    });
    const subArch = makeRow("sub-arch", 11, "Legacy Cleanup", {
      agents: [{ key: "sub-arch", status: "idle", runtime: "claude", lastTurn: { endedAt: 1000, ending: "need_help", need: "确认旧缓存目录清理方案" } }],
    });
    seedWorkspace(t, [parent], [], [subArch]);

    const topic = parseTopic({ topic: "chatSubchats", station: ST, session: "parent", q: "旧缓存目录" })!;
    t.store.subscribe(1, 4, topic, false);
    await t.host.time.pass(100);

    const val = (t.store.value(topic) as { ok: J }).ok;
    assert.equal(val.items.length, 1);
    assert.equal(val.items[0].session, "sub-arch");
    assert.equal(val.items[0].archived, true);
    assert.ok(val.items[0].foundText && val.items[0].foundText.includes("旧缓存目录"), `expected foundText for archived stateText-only hit, got ${JSON.stringify(val.items[0])}`);
    assert.ok(Array.isArray(val.items[0].foundMarks) && val.items[0].foundMarks.length > 0);
  } finally {
    t.store.runner.shutdown();
  }
});

test("chatSubchats_findSaidInThreads_constant_work_at_3x_unrelated_chats", async () => {
  const measure = (unrelatedCount: number) => {
    const t = setup({ all: true });
    try {
      const parent = makeRow("parent", 10, "Parent", {
        opened: [{ session: "sub-1", title: "Sub 1", led: true }],
      });
      const sub1 = makeRow("sub-1", 11, "Sub 1");
      const others: J[] = [];
      for (let i = 0; i < unrelatedCount; i++) {
        others.push(makeRow(`u-${i}`, 100 + i, `Unrelated ${i}`));
      }
      seedWorkspace(t, [parent, sub1, ...others]);
      t.data.putItems("entry", ST, "11", [
        [1, { seq: 1, kind: "message", authorKind: "agent", author: "sub-1", text: "target needle token here", createdAt: 1000 }],
      ]);
      for (let i = 0; i < unrelatedCount; i++) {
        t.data.putItems("entry", ST, String(100 + i), [
          [1, { seq: 1, kind: "message", authorKind: "agent", author: `u-${i}`, text: `noise needle payload ${"x".repeat(200)} ${i}`, createdAt: 1000 + i }],
        ]);
      }
      let readBytes = 0;
      const proto = NodeSql.prototype;
      const origAll = proto.all;
      proto.all = function (sql: string, params: readonly unknown[] = []) {
        const rows = origAll.call(this, sql, params as never);
        for (const r of rows) for (const v of r) if (typeof v === "string") readBytes += Buffer.byteLength(v);
        return rows;
      };
      try {
        const hits = t.data.findSaidInThreads([{ station: ST, thread: 11 }], ["needle"]);
        assert.equal(hits.size, 1);
        assert.equal(hits.get(`${ST}\u000111`)?.seq, 1);
      } finally {
        proto.all = origAll;
      }
      return readBytes;
    } finally {
      t.store.runner.shutdown();
    }
  };
  const r1 = measure(20);
  const r3 = measure(60);
  assert.equal(r3, r1, `expected constant read bytes across 3x unrelated chats, got ${r1} vs ${r3}`);
});

test("findInThread and findSaidInThreads fold non-ASCII Unicode case", async () => {
  const t = setup({ all: true });
  try {
    const parent = makeRow("parent", 10, "Parent", {
      opened: [{ session: "sub-1", title: "Sub 1", led: true }],
    });
    const sub1 = makeRow("sub-1", 11, "Sub 1");
    seedWorkspace(t, [parent, sub1]);
    t.data.putItems("entry", ST, "11", [
      [1, { seq: 1, kind: "message", authorKind: "agent", author: "sub-1", text: "Visit CAFÉ and ÜBER menu", createdAt: 1000 }],
      [2, { seq: 2, kind: "message", authorKind: "agent", author: "sub-1", text: "just ascii cafe without accent", createdAt: 2000 }],
    ]);
    const inThread = t.data.findInThread(ST, 11, ["café"]);
    assert.equal(inThread.length, 1);
    assert.equal(inThread[0]!.seq, 1);
    const inThreadUpper = t.data.findInThread(ST, 11, ["Über"]);
    assert.equal(inThreadUpper.length, 1);
    assert.equal(inThreadUpper[0]!.seq, 1);
    const across = t.data.findSaidInThreads([{ station: ST, thread: 11 }], ["café"]);
    assert.equal(across.size, 1);
    assert.equal(across.get(`${ST}\u000111`)?.seq, 1);
    const acrossUpper = t.data.findSaidInThreads([{ station: ST, thread: 11 }], ["über"]);
    assert.equal(acrossUpper.size, 1);
    assert.equal(acrossUpper.get(`${ST}\u000111`)?.seq, 1);
    const globalHit = t.data.findSaid([ST], ["café"], 10);
    assert.equal(globalHit.length, 1);
    assert.equal(globalHit[0]!.seq, 1);
    const globalMixed = t.data.findSaid([ST], ["über", "menu"], 10);
    assert.equal(globalMixed.length, 1);
    assert.equal(globalMixed[0]!.seq, 1);
    // Non-ASCII code points folding to ASCII (U+212A Kelvin sign -> 'k', U+0130 -> 'i\u0307')
    t.data.putItems("entry", ST, "11", [
      [3, { seq: 3, kind: "message", authorKind: "agent", author: "sub-1", text: "CAFÉ \u212aelvin \u0130STANBUL", createdAt: 3000 }],
      [4, { seq: 4, kind: "message", authorKind: "agent", author: "sub-1", text: "MOCHA \u0130Z", createdAt: 4000 }],
    ]);
    for (const q of ["\u212aelvin", "café kelvin", "\u0130stanbul"]) {
      const words = q.toLowerCase().split(/\s+/).filter(Boolean);
      const hitGlobal = t.data.findSaid([ST], words, 5);
      assert.equal(hitGlobal.length, 1, `findSaid(${q})`);
      assert.equal(hitGlobal[0]!.seq, 3);
      const hitThread = t.data.findInThread(ST, 11, words);
      assert.equal(hitThread.length, 1, `findInThread(${q})`);
      assert.equal(hitThread[0]!.seq, 3);
      const hitSub = t.data.findSaidInThreads([{ station: ST, thread: 11 }], words);
      assert.equal(hitSub.get(`${ST}\u000111`)?.seq, 3, `findSaidInThreads(${q})`);
    }
    assert.deepEqual(t.data.findSaid([ST], ["mocha", "i"], 5).map((r) => r.seq), [4]);
    assert.deepEqual(t.data.findInThread(ST, 11, ["mocha", "i"]).map((r) => r.seq), [4]);
    assert.equal(t.data.findSaidInThreads([{ station: ST, thread: 11 }], ["mocha", "i"]).get(`${ST}\u000111`)?.seq, 4);
  } finally {
    t.store.runner.shutdown();
  }
});

test("findSaid keeps read rows and bytes constant across 1x/3x history for non-ASCII, CJK, and Kelvin queries", async () => {
  const measure = (count: number, filler: string, query: string) => {
    const t = setup({ all: true });
    try {
      seedWorkspace(t, [makeRow("sub-1", 11, "Sub 1")]);
      const entries: [number, J][] = Array.from({ length: count }, (_, i) => [
        i + 1,
        {
          seq: i + 1,
          kind: "message",
          authorKind: "agent",
          author: "sub-1",
          text: i === count - 1 ? "CAFÉ \u212aelvin 中文测试" : filler,
          createdAt: i + 1,
        },
      ]);
      t.data.putItems("entry", ST, "11", entries);
      const proto = NodeSql.prototype;
      const origAll = proto.all;
      let rows = 0;
      let bytes = 0;
      proto.all = function (sql: string, params: readonly unknown[] = []) {
        const res = origAll.call(this, sql, params as never);
        if (sql.includes("FROM said s")) {
          rows += res.length;
          for (const r of res) for (const v of r) if (typeof v === "string") bytes += Buffer.byteLength(v);
        }
        return res;
      };
      try {
        const words = query.toLowerCase().split(/\s+/).filter(Boolean);
        const got = t.data.findSaid([ST], words, 1);
        assert.deepEqual(got.map((r) => r.seq), [count], `query=${query} count=${count}`);
      } finally {
        proto.all = origAll;
      }
      return { rows, bytes };
    } finally {
      t.store.runner.shutdown();
    }
  };
  for (const [filler, query] of [
    ["x".repeat(1024), "café"],
    ["é".repeat(512), "café"],
    ["x".repeat(1024), "\u212aelvin"],
    ["x".repeat(1024), "café kelvin"],
    ["无".repeat(340), "中文测试"],
  ] as const) {
    const m1 = measure(200, filler, query);
    const m3 = measure(600, filler, query);
    assert.equal(m3.rows, m1.rows, `rows must not grow 1x->3x for ${query} (${m1.rows} vs ${m3.rows})`);
    assert.equal(m3.bytes, m1.bytes, `bytes must not grow 1x->3x for ${query} (${m1.bytes} vs ${m3.bytes})`);
    assert.ok(m1.rows <= 16, `bounded first page expected for ${query}, got ${m1.rows}`);
  }
});

test("findSaid and findInThread reject non-matching Chinese history inside SQLite and handle oldest-row, ties, NULL at, and multi-station", async () => {
  // 1. Zero-hit Chinese history (2000 vs 6000): 0 rows / 0 bytes returned to JS for both findSaid and findInThread
  for (const count of [2000, 6000]) {
    const t = setup({ all: true });
    try {
      seedWorkspace(t, [makeRow("sub-1", 11, "Sub 1")]);
      const entries: [number, J][] = Array.from({ length: count }, (_, i) => [
        i + 1,
        { seq: i + 1, kind: "message", authorKind: "agent", author: "sub-1", text: "项目日常更新 ".repeat(12), createdAt: i + 1 },
      ]);
      t.data.putItems("entry", ST, "11", entries);
      const proto = NodeSql.prototype;
      const origAll = proto.all;
      let calls = 0;
      let rows = 0;
      let bytes = 0;
      proto.all = function (sql: string, params: readonly unknown[] = []) {
        const res = origAll.call(this, sql, params as never);
        if (sql.includes("FROM said s")) {
          calls++;
          rows += res.length;
          for (const r of res) for (const v of r) if (typeof v === "string") bytes += Buffer.byteLength(v);
        }
        return res;
      };
      try {
        assert.deepEqual(t.data.findSaid([ST], ["café"], 1), []);
        assert.ok(calls <= 2 && rows === 0 && bytes === 0, `findSaid zero-hit (${count}): calls=${calls} rows=${rows} bytes=${bytes}`);
        calls = 0; rows = 0; bytes = 0;
        assert.deepEqual(t.data.findInThread(ST, 11, ["café"]), []);
        assert.equal(calls, 1);
        assert.equal(rows, 0);
        assert.equal(bytes, 0);
      } finally {
        proto.all = origAll;
      }
    } finally {
      t.store.runner.shutdown();
    }
  }
  // 2. Oldest-row hit on adversarial rows passing SQL prefilter ("cafe résumé"), plus multi-station, ties, and NULL at
  const t2 = setup({ all: true });
  try {
    const st2 = `${WS}/elm`;
    t2.set(
      { topic: "workspace", workspace: WS },
      { id: WS, role: "owner", name: "WS", stations: [{ id: "maple", name: "Maple", online: true }, { id: "elm", name: "Elm", online: true }], members: [] },
    );
    const entries: [number, J][] = Array.from({ length: 200 }, (_, i) => [
      i + 1,
      { seq: i + 1, kind: "message", authorKind: "agent", author: "sub-1", text: i === 0 ? "oldest CAFÉ hit" : "cafe résumé noise", at: i + 1 },
    ]);
    t2.data.putItems("entry", ST, "11", entries);
    t2.data.putItems("entry", ST, "12", [
      [1, { seq: 1, kind: "message", authorKind: "agent", author: "sub-2", text: "tie CAFÉ thread 12", at: 1 }],
      [2, { seq: 2, kind: "message", authorKind: "agent", author: "sub-2", text: "null-at CAFÉ" }],
    ]);
    t2.data.putItems("entry", st2, "21", [
      [5, { seq: 5, kind: "message", authorKind: "agent", author: "sub-3", text: "elm CAFÉ mid", at: 100 }],
    ]);
    const hits = t2.data.findSaid([ST, st2], ["café"], 10);
    assert.deepEqual(
      hits.map((h) => [h.station, h.thread, h.seq, h.at]),
      [
        [st2, 21, 5, 100],
        [ST, 11, 1, 1],
        [ST, 12, 1, 1],
        [ST, 12, 2, null],
      ],
    );
  } finally {
    t2.store.runner.shutdown();
  }
});

test("ensureSaid upgrades legacy database missing both entry_person and said_station_at on first open", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { ensureSaid } = await import("../src/db/schema.ts");
  const { LogsStore } = await import("../src/db/logs.ts");
  const sql = new NodeSql(new DatabaseSync(":memory:"));
  sql.exec("CREATE TABLE entry (station TEXT, thread INTEGER, n INTEGER, json TEXT NOT NULL, PRIMARY KEY(station,thread,n))");
  // Simulate pre-entry_person legacy database (has said, entry_edit, said_put, said_drop, but neither entry_person nor said_station_at)
  sql.exec(`
    CREATE TABLE said (id INTEGER PRIMARY KEY, station TEXT NOT NULL, thread INTEGER NOT NULL, seq INTEGER NOT NULL, n INTEGER NOT NULL, at INTEGER, text TEXT NOT NULL, UNIQUE (station, thread, seq));
    CREATE INDEX entry_edit ON entry (station, thread, json_extract(json, '$.target')) WHERE json_extract(json, '$.kind') = 'edit';
    CREATE TRIGGER said_put AFTER INSERT ON entry WHEN 0 BEGIN SELECT 1; END;
    CREATE TRIGGER said_drop AFTER DELETE ON entry WHEN 0 BEGIN SELECT 1; END;
  `);
  sql.run("INSERT INTO entry VALUES (?,?,?,?)", ["s", 1, 1, JSON.stringify({ at: 100, kind: "message", authorKind: "person", author: "x", text: "hello" })]);
  ensureSaid(sql);
  const idxNames = sql.all("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('entry_person','said_station_at') ORDER BY name").map((r) => String(r[0]));
  assert.deepEqual(idxNames, ["entry_person", "said_station_at"]);
  const logs = new LogsStore({ sql } as never, {} as never);
  const outline = logs.peopleOutline("s", 1, 1);
  assert.equal(outline.length, 1);
  assert.equal(outline[0]!.seq, 1);
});

test("findSaid and findInThread cap per-batch candidate reads at <=256 for near-miss and equal-key tie histories", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { LogsStore } = await import("../src/db/logs.ts");
  const db = new DatabaseSync(":memory:");
  const sql = new NodeSql(db);
  db.exec("CREATE TABLE said(id INTEGER PRIMARY KEY,station TEXT NOT NULL,thread INTEGER NOT NULL,seq INTEGER NOT NULL,n INTEGER NOT NULL,at INTEGER,text TEXT NOT NULL, UNIQUE(station,thread,seq)); CREATE INDEX said_station_at ON said(station,at DESC,seq DESC);");
  const put = db.prepare("INSERT INTO said VALUES(NULL,?,?,?,?,?,?)");
  const orig = sql.all.bind(sql);
  let pages: number[] = [];
  sql.all = (stmt: string, p: readonly unknown[] = []) => {
    const rows = orig(stmt, p as never);
    if (stmt.includes("FROM said s")) pages.push(rows.length);
    return rows;
  };
  // 1. 200 vs 600 equal-key ties (at=NULL, seq=1): requesting limit=1 reads constant 16 rows
  for (const n of [200, 600]) {
    db.exec("BEGIN;DELETE FROM said");
    for (let i = 1; i <= n; i++) put.run("s", i, 1, 1, null, "CAFÉ");
    db.exec("COMMIT");
    const logs = new LogsStore({ sql } as never, {} as never);
    logs.openSaid(true);
    pages = [];
    const found = logs.findSaid(["s"], ["café"], 1);
    assert.equal(found.length, 1);
    const total = pages.reduce((a, b) => a + b, 0);
    assert.equal(total, 16, `ties(${n}) must read bounded first page (16), got ${total}`);
  }
  // 2. Near-miss ("Cafeteria — menu du déjeuner.") at 2000 rows: every batch <= 256 rows for both findSaid and findInThread
  db.exec("BEGIN;DELETE FROM said");
  for (let i = 1; i <= 2000; i++) put.run("s", 1, i, 1, i, "Cafeteria — menu du déjeuner. ".repeat(8));
  db.exec("COMMIT");
  const logs = new LogsStore({ sql } as never, {} as never);
  logs.openSaid(true);
  pages = [];
  assert.deepEqual(logs.findSaid(["s"], ["café"], 1), []);
  assert.ok(Math.max(...pages) <= 256, `findSaid max batch must be <= 256, got ${Math.max(...pages)}`);
  pages = [];
  assert.deepEqual(logs.findInThread("s", 1, ["café"]), []);
  assert.ok(Math.max(...pages) <= 256, `findInThread max batch must be <= 256, got ${Math.max(...pages)}`);
});

test("findSaid breaks equal-(at, seq) ties identically across ASCII fast path and Unicode path for reverse-inserted and cross-station rows", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { LogsStore } = await import("../src/db/logs.ts");
  for (const at of [null, 100]) {
    const db = new DatabaseSync(":memory:");
    const sql = new NodeSql(db);
    db.exec("CREATE TABLE said(id INTEGER PRIMARY KEY,station TEXT NOT NULL,thread INTEGER NOT NULL,seq INTEGER NOT NULL,n INTEGER NOT NULL,at INTEGER,text TEXT NOT NULL, UNIQUE(station,thread,seq)); CREATE INDEX said_station_at ON said(station,at DESC,seq DESC);");
    const put = db.prepare("INSERT INTO said VALUES(NULL,?,?,?,?,?,?)");
    put.run("ws/maple", 9, 1, 1, at, "CAFÉ");
    put.run("ws/maple", 2, 1, 1, at, "CAFÉ");
    put.run("ws/ash", 5, 1, 1, at, "CAFÉ");
    const logs = new LogsStore({ sql } as never, {} as never);
    logs.openSaid(true);
    for (const q of ["caf", "café"]) {
      assert.deepEqual(logs.findSaid(["ws/maple"], [q], 2).map((h) => h.thread), [9, 2], `single (${at}, ${q})`);
      assert.deepEqual(logs.findSaid(["ws/maple", "ws/ash"], [q], 3).map((h) => `${h.station}:${h.thread}`), ["ws/ash:5", "ws/maple:9", "ws/maple:2"], `multi (${at}, ${q})`);
    }
  }
});
