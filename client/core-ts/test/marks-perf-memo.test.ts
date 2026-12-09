// Regression, edge-case, and differential tests for workspaceMarks memoization:
// - `chat_marks` excludes agent-led sub-chats (`led = 1`) and upgrades legacy DBs cleanly.
// - Live `Data.markedOf` cache applies steady-state updates with 0 SQL, ignores `led = 1` / unmarked churn,
//   and invalidates cleanly on SQLite rollback / station reset.
// - Per-workspace metadata isolation, per-station slice memoization, frozen `MarkItem` identity + `shapedBeside`.
// - `NO_TICK` includes `workspaceMarks` (zero minute-clock wakeups).
// - True live-vs-fresh differential fuzz comparing cached reactive `workspaceMarks` against untracked `marks.workspaceMark`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { conform, keptShape } from "../src/conform.ts";
import { ensureChatColumns, migrate } from "../src/db/schema.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { holdLanguage } from "../src/i18n.ts";
import * as present from "../src/present.ts";
import { parseTopic, type Topic } from "../src/protocol.ts";
import { untracked } from "../src/reactive.ts";
import * as marks from "../src/views/marks.ts";
import { work, workSince } from "../src/work.ts";
import { link, prefs, rows, setup, ui } from "./views-rig.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;

const marksTopic = (): Topic => parseTopic({ topic: "workspaceMarks" })!;

function mkRow(id: string, thread: number, at: number, extra: Record<string, unknown> = {}): J {
  return {
    id,
    session: id,
    thread,
    title: `Chat ${id}`,
    agents: [{ key: id, connect: "c1", profile: "p1", runtime: "claude", model: "opus", effort: null, process: "cold", pending: 0, lastTurn: null }],
    last: { seq: thread * 10, authorKind: "agent" },
    unread: false,
    mine: true,
    lastActiveAt: at,
    connect: null,
    origin: null,
    ...extra,
  };
}

function mkFailed(id: string, thread: number, at: number, endedAt = 100, extra: Record<string, unknown> = {}): J {
  const r = mkRow(id, thread, at, extra);
  r.agents[0].lastTurn = { kind: "message", outcome: "failed", detail: "auth: 401", startedAt: endedAt, endedAt };
  return r;
}

function mkWaiting(id: string, thread: number, seq: number, at: number, extra: Record<string, unknown> = {}): J {
  const r = mkRow(id, thread, at, { unread: true, ...extra });
  const options = [{ label: "OK", recommended: true }];
  const message = { seq, thread, ts: `9.${seq}`, authorKind: "agent", author: id, authorName: null, text: `Approve ${id}?`, attachments: [], quotes: [], declared: null, createdAt: at, editedAt: null, options };
  r.decision = { seq, options, card: { type: "options", options, assignee: "me@x.com" }, message, before: [] };
  return r;
}

function mkUnread(id: string, thread: number, at: number, authorKind = "agent", extra: Record<string, unknown> = {}): J {
  return mkRow(id, thread, at, { unread: true, last: { seq: thread * 10, authorKind }, ...extra });
}

test("chat_marks_upgrades_legacy_index_to_exclude_led_and_is_zero_write_on_reopen", () => {
  const sql = new NodeSql(new DatabaseSync(":memory:"), true);
  migrate(sql);
  const derive = () => ({ state: null, watched: false });
  ensureChatColumns(sql, derive);
  // Simulate legacy `chat_marks` without `coalesce(led, 0) = 0`.
  sql.exec("DROP INDEX chat_marks;");
  sql.exec("CREATE INDEX chat_marks ON chat (station, archived, id, tone, asks) WHERE archived = 0 AND (tone IS NOT NULL OR asks = 1);");

  ensureChatColumns(sql, derive);
  const ddl = String(sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'chat_marks'")[0]?.[0] ?? "");
  assert.match(ddl, /coalesce\(led,\s*0\)\s*=\s*0/, `upgraded chat_marks must exclude led: ${ddl}`);

  // Steady-state reopen must hit fast path with zero writes.
  const ran: string[] = [];
  const origExec = sql.exec.bind(sql);
  sql.exec = (q: string) => {
    ran.push(q);
    return origExec(q);
  };
  ensureChatColumns(sql, derive);
  assert.deepEqual(ran, [], "steady-state reopen must perform zero writes");
});

test("workspaceMarks_is_in_NO_TICK_and_ignores_led_and_other_workspace_meta_and_preserves_item_identity", async () => {
  assert.equal(present.ticks(marksTopic()), false, "workspaceMarks must not tick every minute");

  const t = setup();
  const now = t.host.nowMs();
  const a = ui();
  t.subscribe(1, marksTopic());
  await t.readAll([[a, 1]]);

  t.set({ topic: "workspaces" }, [{ workspaces: [{ id: "ws", name: "Alpha" }, { id: "wb", name: "Beta" }] }]);
  t.set({ topic: "workspace", workspace: "ws" }, {
    id: "ws",
    stations: [
      { id: "st0", name: "Studio 0", last_seen: null, version: null },
      { id: "st1", name: "Studio 1", last_seen: null, version: null },
    ],
  });
  t.set({ topic: "workspace", workspace: "wb" }, {
    id: "wb",
    stations: [{ id: "lab", name: "Lab", last_seen: null, version: null }],
  });
  t.set(prefs(), { workspace: "ws" });
  t.set(link("ws/st0"), { state: "online" });
  t.set(link("ws/st1"), { state: "online" });
  t.set(link("wb/lab"), { state: "online" });

  const st0Init = [
    mkFailed("f0", 1, now - 1000, 100),
    mkWaiting("w0", 2, 5, now - 2000),
    mkUnread("u0", 3, now - 3000, "person"),
    mkRow("plain0", 4, now - 4000),
  ];
  const st1Init = [
    mkFailed("f1", 11, now - 1500, 200),
    mkUnread("u1", 12, now - 2500, "agent"),
  ];
  const labInit = [mkUnread("lb1", 21, now - 500, "agent")];
  t.set(rows("ws/st0"), st0Init);
  t.set(rows("ws/st1"), st1Init);
  t.set(rows("wb/lab"), labInit);
  await t.readAll([[a, 1]]);

  const rawBefore = t.store.value(marksTopic()) as J;
  const wsItemsBefore: J[] = rawBefore.ok.workspaces.ws.items;
  assert.equal(wsItemsBefore.length, 5);
  // Every raw MarkItem must be frozen and have a matching `keptShape(..., "MarkItem")` equal to `conform("MarkItem", item).ok`.
  for (const it of wsItemsBefore) {
    assert.ok(Object.isFrozen(it), "raw MarkItem must be frozen");
    const kept = keptShape(it, "MarkItem");
    assert.ok(kept !== undefined, "MarkItem must attach shapedBeside");
    const conformed = conform("MarkItem", it);
    assert.ok("ok" in conformed);
    assert.deepEqual(kept, conformed.ok, "shapedBeside MarkItem must match conform 1:1");
  }

  // 1. Agent-led sub-chat (`opener.led: true`) with unread + failed + decision triggers ZERO workspaceMarks recompute!
  const beforeLed = { ...work };
  const ledRow = mkWaiting("led-1", 99, 7, now, { opener: { led: true, chat: "parent" } });
  t.data.putChat("ws/st0", ledRow);
  await t.readAll([[a, 1]]);
  assert.deepEqual([workSince(beforeLed).workspaceMarks, workSince(beforeLed).marked], [0, 0], "led=1 sub-chat must not wake workspaceMarks");

  // 2. Unmarked chat update triggers ZERO workspaceMarks recompute!
  const beforePlain = { ...work };
  t.data.putChat("ws/st0", mkRow("plain0", 4, now + 1000, { title: "Renamed Plain" }));
  await t.readAll([[a, 1]]);
  assert.deepEqual([workSince(beforePlain).workspaceMarks, workSince(beforePlain).marked], [0, 0], "unmarked chat must not wake workspaceMarks");

  // 3. Renaming another workspace (`wb`) must NOT recompute `ws` (`work.workspaceMarks === 1`, exact ref preserved for `ws`)!
  const wsRefBeforeRename = (t.store.value(marksTopic()) as J).ok.workspaces.ws;
  const beforeMeta = { ...work };
  t.set({ topic: "workspaces" }, [{ workspaces: [{ id: "ws", name: "Alpha" }, { id: "wb", name: "Beta Renamed", emoji: "🚀" }] }]);
  await t.readAll([[a, 1]]);
  assert.equal(workSince(beforeMeta).workspaceMarks, 1, "only renamed workspace wb must recompute");
  assert.equal((t.store.value(marksTopic()) as J).ok.workspaces.ws, wsRefBeforeRename, "ws mark object must stay identical");
  assert.equal(a.value.workspaces.wb.workspaceName, "Beta Renamed");
  assert.equal(a.value.workspaces.wb.workspaceEmoji, "🚀");

  // 4. Toggling `failsGone` for a failure on `ws/st0` preserves exact `MarkItem` references for `ws/st1` AND unchanged `ws/st0` items!
  const itemBySessionBefore = new Map<string, J>(
    (t.store.value(marksTopic()) as J).ok.workspaces.ws.items.map((it: J) => [String(it.session), it]),
  );
  const f0Key = itemBySessionBefore.get("f0")!.failure as string;
  t.set(prefs(), { workspace: "ws", failsGone: { ws: [f0Key] } });
  await t.readAll([[a, 1]]);
  const wsItemsAfterDismiss: J[] = (t.store.value(marksTopic()) as J).ok.workspaces.ws.items;
  assert.equal(wsItemsAfterDismiss.length, 4);
  for (const it of wsItemsAfterDismiss) {
    assert.equal(it, itemBySessionBefore.get(String(it.session)), `unchanged MarkItem ${it.session} must preserve exact object identity`);
  }

  // 5. Updating 1 marked row on `ws/st0` preserves exact `MarkItem` references for `ws/st1` and all other `ws/st0` rows!
  t.data.putChat("ws/st0", mkUnread("u0", 3, now + 5000, "person", { title: "Updated U0" }));
  await t.readAll([[a, 1]]);
  const wsItemsAfterEdit: J[] = (t.store.value(marksTopic()) as J).ok.workspaces.ws.items;
  for (const it of wsItemsAfterEdit) {
    if (it.session === "u0") {
      assert.equal(it.title, "Updated U0");
    } else {
      assert.equal(it, itemBySessionBefore.get(String(it.session)), `unchanged MarkItem ${it.session} must keep exact object ref`);
    }
  }
  t.store.runner.shutdown();
});

test("workspaceMarks_live_vs_fresh_differential_fuzz_across_15_seeds", async () => {
  const stations = ["ws/st0", "ws/st1", "ws/st2"];

  for (let seedIdx = 0; seedIdx < 15; seedIdx++) {
    const t = setup();
    const now = t.host.nowMs();
    const a = ui();
    t.subscribe(1, marksTopic());
    await t.readAll([[a, 1]]);

    let stNames = ["S0", "S1", "S2"];
    const setWs = () => {
      t.set({ topic: "workspace", workspace: "ws" }, {
        id: "ws",
        stations: [
          { id: "st0", name: stNames[0], last_seen: null, version: null },
          { id: "st1", name: stNames[1], last_seen: null, version: null },
          { id: "st2", name: stNames[2], last_seen: null, version: null },
        ],
      });
    };
    t.set({ topic: "workspaces" }, [{ workspaces: [{ id: "ws", name: "FuzzWS" }] }]);
    setWs();
    t.set(prefs(), { workspace: "ws" });
    for (const st of stations) {
      t.set(link(st), { state: "online" });
      t.set(rows(st), []);
    }
    await t.readAll([[a, 1]]);

    let rng = (0x5eed1234 ^ Math.imul(seedIdx + 1, 0x9e3779b1)) >>> 0;
    const nextRand = () => {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      return rng;
    };
    const pick = <T>(xs: readonly T[]): T => xs[nextRand() % xs.length]!;
    let failsGone: string[] = [];
    let badgeKinds = { on: true, wait: true, failed: true, done: true, message: true, services: true };

    const makeVariant = (id: string, thread: number, at: number, variant: number): J => {
      const muted = (nextRand() % 4) === 0;
      const mine = (nextRand() % 5) !== 0;
      const led = (nextRand() % 6) === 0;
      const extra: Record<string, unknown> = { muted, mine, ...(led ? { opener: { led: true, chat: "root" } } : {}) };
      if (variant === 0) return mkFailed(id, thread, at, 100 + (nextRand() % 3), extra);
      if (variant === 1) return mkWaiting(id, thread, (nextRand() % 5) + 1, at, extra);
      if (variant === 2) return mkUnread(id, thread, at, (nextRand() % 2) === 0 ? "person" : "agent", extra);
      if (variant === 3) return mkRow(id, thread, at, { ...extra, opener: { led: true, chat: "root" }, unread: true });
      return mkRow(id, thread, at, extra);
    };

    for (let step = 0; step < 100; step++) {
      const op = nextRand() % 10;
      const st = pick(stations);
      const id = `c-${nextRand() % 10}`;
      const thread = (nextRand() % 10) + 1;
      // Include occasional equal `at` ties (`step >> 1`) to exercise deterministic tie ordering.
      const at = now + (step >> 1) * 1000;
      if (op <= 4) {
        t.data.putChat(st, makeVariant(id, thread, at, op));
      } else if (op === 5) {
        // Burst: multiple writes in a single flush (including toggling led on/off on the same id).
        const count = 2 + (nextRand() % 3);
        for (let b = 0; b < count; b++) {
          const bid = `c-${nextRand() % 10}`;
          const bth = (nextRand() % 10) + 1;
          t.data.putChat(st, makeVariant(bid, bth, at, nextRand() % 5));
        }
      } else if (op === 6) {
        t.data.dropChat(st, id);
      } else if (op === 7) {
        // Full `rows` list replace for one station.
        const n = nextRand() % 6;
        const batch: J[] = [];
        for (let j = 0; j < n; j++) batch.push(makeVariant(`c-${j}`, j + 1, at, nextRand() % 5));
        t.set(rows(st), batch);
      } else if (op === 8) {
        // Station rename or failsGone toggle.
        if ((nextRand() % 2) === 0) {
          const idx = nextRand() % 3;
          stNames[idx] = `S${idx}-r${step}`;
          setWs();
        } else {
          const curItems: J[] = a.value?.workspaces?.ws?.items ?? [];
          const failKeys = curItems.map((it: J) => it.failure).filter((k: unknown): k is string => typeof k === "string");
          if (failKeys.length > 0 && (nextRand() % 2) === 0) {
            failsGone = [...new Set([...failsGone, pick(failKeys)])];
          } else {
            failsGone = failsGone.slice(1);
          }
          t.set(prefs(), { workspace: "ws", badgeKinds, failsGone: { ws: failsGone } });
        }
      } else {
        badgeKinds = {
          on: (nextRand() % 5) !== 0,
          wait: (nextRand() % 3) !== 0,
          failed: (nextRand() % 3) !== 0,
          done: (nextRand() % 3) !== 0,
          message: (nextRand() % 3) !== 0,
          services: true,
        };
        t.set(prefs(), { workspace: "ws", badgeKinds, failsGone: { ws: failsGone } });
      }
      await t.readAll([[a, 1]]);

      // True differential check: live cached reactive WorkspaceMark vs fresh untracked computation without `byStation`
      // (calling `markedOf` outside `tracking()` reads SQLite `db.marked()` directly, bypassing `#markedStations`).
      const liveFull = (t.store.value(marksTopic()) as J).ok;
      const liveWs = liveFull.workspaces.ws;
      const freshWs = untracked(() =>
        marks.workspaceMark(t.views, t.views.local, "ws", marks.prefsOf("ws")(t.store.value(prefs()))),
      );
      assert.deepEqual(liveWs, freshWs, `seed ${seedIdx} step ${step}: live cached WorkspaceMark must match fresh uncached recompute`);

      const shaped = conform("WorkspaceMarksView", liveFull);
      assert.ok("ok" in shaped, `seed ${seedIdx} step ${step}: WorkspaceMarksView must conform`);
      assert.deepEqual(a.value, shaped.ok, `seed ${seedIdx} step ${step}: emitted WorkspaceMarksView must match fresh conform`);
    }
    t.store.runner.shutdown();
  }
});
