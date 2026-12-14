// Reconnect a live station stream and measure the queries its tally uses against real SQLite.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { Priority } from "../src/sync/scheduler.ts";
import { subscribe } from "./helpers.ts";
import { dbName } from "../src/data.ts";
import { SqlMeter } from "../src/hosts/sql-meter.ts";
import { WasmSql, wasmCapiOf, type WasmDb } from "../src/hosts/wasm-sql.ts";
import { base, started } from "./station-fixture.ts";

test("resumed history tallies only while busy, yielding between indexed unread pages", async ctx => {
  const sqlite = await (await import("@sqlite.org/sqlite-wasm")).default();
  const peaks: number[] = [];
  const st = "ws/st";
  for (const size of [200, 2000]) {
    const meter = new SqlMeter();
    const sql = new WasmSql(new sqlite.oo1.DB(":memory:") as unknown as WasmDb, wasmCapiOf(sqlite), meter);
    const f = await started(base(), 0, undefined, f => {
      f.gate.marks = true;
      f.gate.resumes = true;
      f.host.openDbHook = name => name === dbName("s1") ? sql : null;
    });
    const { core, host } = f;
    try {
      f.end();
      await host.time.pass(5000, 10);
      assert.ok(f.streams.at(-1)?.path.includes("since="));
      const data = core.inner.data;
      const link = core.inner.stations.link(st)!;
      sql.run("WITH RECURSIVE r(id) AS (VALUES(10001) UNION ALL SELECT id+1 FROM r WHERE id<?) INSERT INTO thread(station,id,listed,last,unread,json) SELECT ?,id,1,1,1,'{}' FROM r", [10000 + size, st]);
      // The pins overlap multiple unread pages.
      sql.run("WITH RECURSIVE r(id) AS (VALUES(10001) UNION ALL SELECT id+1 FROM r WHERE id<10140) INSERT INTO chat(station,archived,id,ord,pinned_at,last_active,thread,session,json) SELECT ?,0,'pin'||id,id,1,id,id,'s','{}' FROM r", [st]);
      const expected = new Set(data.threadsBehind(st, 20));
      const page = data.unreadPage.bind(data);
      const batch = data.threadsBehindBatch.bind(data);
      const steps = () => {
        const t = meter.table(true);
        return t.entries.reduce((n, e) => n + e.steps, t.other.steps);
      };
      const measurements: number[] = [];
      let pageSteps = 0;
      let foregroundAfter = 0;
      let replyAfter = 0;
      const ui = core.connect();
      const emit = host.emit.bind(host);
      host.emit = (client, msg) => {
        if ("id" in msg && msg.id === 77 && "value" in msg && !replyAfter) {
          replyAfter = measurements.length;
          trace("status reply after batch " + replyAfter);
        }
        emit(client, msg);
      };
      const scheduler = core.inner.scheduler;
      const owner = {};
      const hold = () => scheduler.enqueue(st, "test/tally-held", Priority.shown, Effect.never, owner);
      const state = () => ({
        busy: scheduler.busy(st), epoch: link.catching?.epoch, tallied: link.catching?.tallied,
        gen: core.inner.store.authGen.workspaceAuthGen("ws"), pending: core.inner.pendingAuthConfirm.has("ws"),
        reachable: core.inner.stations.reachable(st),
      });
      const trace = (event: string) => ctx.diagnostic(JSON.stringify({ size, event, ...state() }));
      const onIdle = scheduler.onIdle;
      scheduler.onIdle = address => {
        if (address === st) trace("lull");
        onIdle(address);
      };
      const batches: number[][] = [];
      const gone = 10000 + size;
      const caught = 10001;
      data.unreadPage = (...args) => {
        if (measurements.length < 2) trace("unread page " + args[1]);
        steps();
        const ids = page(...args);
        assert.ok(ids.length <= 64);
        pageSteps = steps();
        return ids;
      };
      data.threadsBehindBatch = (...args) => {
        if (measurements.length < 2) trace("batch " + (measurements.length + 1));
        const ids = batch(...args);
        batches.push([...args[1]]);
        measurements.push(pageSteps + steps());
        pageSteps = 0;
        if (measurements.length === 1) queueMicrotask(() => {
          foregroundAfter = measurements.length;
          subscribe(core, ui, 77, { topic: "status" });
          core.inner.stations.onEvent(st, "thread-removed", JSON.stringify({ id: gone }));
          data.putItems("entry", st, String(caught), [[1, { n: 1, thread: caught, kind: "message", text: "caught up" }]]);
        });
        return ids;
      };
      const begin = () => {
        link.catching = { epoch: ++link.catchingEpoch, behind: new Set(), boosted: new Set(), tallied: false };
        f.push("made", { rows: true, marks: true, shared: true });
      };
      trace("idle resume");
      assert.equal(scheduler.busy(st), false);
      begin();
      await host.time.pass(100, 5);
      assert.equal(link.catching, null);
      assert.equal(measurements.length, 0);
      hold();
      trace("held");
      assert.ok(scheduler.busy(st));
      begin();
      await host.time.pass(500, 5);
      const result = core.inner.stations.link(st)?.catching;
      trace("result");
      assert.ok(result?.tallied);
      expected.delete(gone);
      expected.delete(caught);
      assert.equal(foregroundAfter, 1);
      assert.equal(replyAfter, 1, "the status reply takes precedence over the second tally batch");
      assert.ok(batches.every(ids => ids.length <= 64));
      assert.equal(new Set(batches.flat()).size, batches.flat().length);
      assert.deepEqual(result.behind, expected);
      assert.ok(measurements.length >= Math.ceil(size / 64));
      peaks.push(Math.max(...measurements));
      ctx.diagnostic(JSON.stringify({ unread: size, batches: measurements.length, peakPageVmSteps: peaks.at(-1) }));
      if (size === 200) {
        for (const fault of ["first", "next", "lull", "access", "new catch"] as const) {
          let calls = 0;
          trace("fault " + fault);
          data.threadsBehindBatch = (station, ids) => {
            calls++;
            if (fault === "first" || (fault === "next" && calls === 2)) throw Error("SQLITE_BUSY");
            if (calls === 1) queueMicrotask(() => {
              if (fault === "lull") {
                scheduler.cancelOwned(st, owner);
                hold();
              } else if (fault === "access") {
                core.inner.store.authGen.bumpWorkspace("ws");
              } else if (fault === "new catch") {
                link.catching = { epoch: ++link.catchingEpoch, behind: new Set(), boosted: new Set(), tallied: false };
              }
            });
            return batch(station, ids);
          };
          begin();
          await host.time.pass(200, 5);
          assert.equal(calls, fault === "next" ? 2 : 1, fault);
          if (fault === "new catch") assert.equal(core.inner.stations.link(st)?.catching?.tallied, false);
          else assert.equal(link.catching, null, fault);
        }
      }
    } finally {
      core.close();
    }
  }
  assert.ok(peaks[0]! > 0 && peaks[1]! <= peaks[0]! * 1.15);
});
