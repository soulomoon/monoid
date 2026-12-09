import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { constants, createZstdCompress, zstdCompressSync } from "node:zlib";

const BATCH_LINES = "application/vnd.stillfail.batch-lines+json";
const NDJSON = "application/x-ndjson";

export function registerBatchTest({ Loopback, Core, signedIn, onAbort, readAccountDb, STATION_ID, WS, BUILD }) {
  test("live contract: a station's history catches up across consecutive zstd batches and both compatibility formats", { timeout: 20_000 }, async t => {
    const station = await new Loopback().listen();
    station.cloudDown = true;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-batch-"));
    signedIn(dir, station);
    let core = new Core(dir, "");
    t.after(async () => {
      await core.stop();
      await station.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    await core.waitFor(m => m.id === 0 && m.auth);
    core.proc.stdin.end();
    await core.exited;
    const db = new DatabaseSync(path.join(dir, "databases", "account-u-live.db"));
    try {
      db.prepare("INSERT INTO workspace(id,json) VALUES (?,?)").run(WS, JSON.stringify({ id: WS, stations: [{ id: STATION_ID }] }));
    } finally {
      db.close();
    }
    core = new Core(dir, station.origin);
    const threads = Array.from({ length: 250 }, (_, i) => ({ id: i + 1, last: 3, createdAt: 1700000000000 + i, sortAt: 1700000000000 + i }));
    const batches = [];
    const failedReplies = new Set();
    let retryGets;
    const state = { step: "history batches", dump: () => JSON.stringify(batches.map(b => ({ type: b.type, count: b.gets.length }))) };
    onAbort(t, core, station, state);
    const lastBatchSent = Promise.withResolvers();
    const firstLineSent = Promise.withResolvers();
    const releaseBatch = Promise.withResolvers();
    let callId = 100;
    const waitForThread = async (station, thread) => {
      for (;;) {
        const found = await core.call(callId++, "chat.find", { station, thread, query: "" });
        assert.ok(found.ok, JSON.stringify(found));
        if (found.ok.held === 3) return;
      }
    };
    station.history = {
      threads,
      answer(gets, headers) {
        assert.equal(headers.accept, BATCH_LINES + ", application/json");
        assert.equal(headers["accept-encoding"], "zstd");
        assert.equal(headers["idempotency-key"], undefined);
        if (retryGets) {
          assert.deepEqual(gets.slice(0, retryGets.length), retryGets, "unanswered reads come first in the next batch");
          retryGets = undefined;
        }
        if (batches.length === 1 && !failedReplies.has("corrupt")) {
          failedReplies.add("corrupt");
          retryGets = gets;
          return { headers: { "content-type": BATCH_LINES, "content-encoding": "zstd" }, body: Buffer.from("not-zstd") };
        }
        if (batches.length === 2 && !failedReplies.has("cut-error")) {
          failedReplies.add("cut-error");
          retryGets = gets;
          const error = zstdCompressSync(Buffer.from('{"error":"broken"}'));
          return { status: 500, headers: { "content-type": "application/json", "content-encoding": "zstd" }, body: error.subarray(0, -2) };
        }
        const answers = gets.map(get => {
          const thread = Number(/^\/threads\/(\d+)\/entries/.exec(get)?.[1]);
          assert.ok(thread > 0, get);
          return { status: 200, body: { last: 3, entries: [1, 2, 3].map(n => ({ thread, n, kind: "message", text: "记录 " + n })) } };
        });
        if (batches.length === 3 && !failedReplies.has("unfinished-ndjson")) {
          failedReplies.add("unfinished-ndjson");
          retryGets = gets.slice(1);
          batches.push({ gets: gets.slice(0, 1), type: NDJSON, unfinished: true });
          return {
            headers: { "content-type": NDJSON, "content-encoding": "zstd" },
            stream(res) {
              const encoder = createZstdCompress();
              encoder.on("data", data => res.write(data));
              encoder.write(JSON.stringify(answers[0]) + "\n");
              encoder.flush(constants.ZSTD_e_flush, () => {
                res.end();
                encoder.destroy();
              });
            },
          };
        }
        const type = [BATCH_LINES + "; charset=utf-8", "application/json", NDJSON][batches.length % 3];
        batches.push({ gets, type });
        if (batches.flatMap(b => b.gets).length >= threads.length) {
          lastBatchSent.resolve(answers.at(-1).body.entries[0].thread);
        }
        const headersOut = { "content-type": type, "content-encoding": "zstd" };
        const lines = answers.map(item => JSON.stringify(item) + "\n");
        if (batches.length === 1) {
          return {
            headers: headersOut,
            stream(res) {
              const encoder = createZstdCompress();
              res.once("close", () => encoder.destroy());
              encoder.on("data", data => {
                for (const byte of data) res.write(Buffer.from([byte]));
              });
              encoder.once("end", () => res.end());
              encoder.write(lines[0]);
              encoder.flush(constants.ZSTD_e_flush, () => firstLineSent.resolve(answers[0].body.entries[0].thread));
              void releaseBatch.promise.then(() => encoder.end(lines.slice(1).join("")));
            },
          };
        }
        const data = type === "application/json" ? JSON.stringify({ answers }) : lines.join("");
        return { headers: headersOut, body: zstdCompressSync(Buffer.from(data)) };
      },
    };
    try {
      await core.waitFor(m => m.id === 0 && m.auth);
      await core.call(1, "client.device", { build: BUILD, app: "desktop" });
      const { ok } = await core.call(2, "station.connect", { station: STATION_ID });
      assert.equal(ok?.connecting, true);
      assert.equal(ok.station, WS + "/" + STATION_ID);
      await station.heard(e => e.method === "POST" && e.path === "/batch");
      state.step = "first compressed line before the response ends";
      await waitForThread(ok.station, await firstLineSent.promise);
      releaseBatch.resolve();
      state.step = "last batch after all three media types were used";
      await waitForThread(ok.station, await lastBatchSent.promise);
      core.proc.stdin.end();
      await core.exited;
      assert.ok(batches.length - 1 - batches.findLastIndex(b => b.unfinished) > 6, "more than six consecutive finished batches");
      assert.deepEqual([...failedReplies], ["corrupt", "cut-error", "unfinished-ndjson"]);
      assert.equal(retryGets, undefined);
      assert.deepEqual(readAccountDb(dir, db => db.prepare("SELECT thread, n FROM entry ORDER BY thread, n").all().map(r => [r.thread, r.n])),
        threads.flatMap(({ id }) => [1, 2, 3].map(n => [id, n])));
      assert.deepEqual(station.broken, []);
    } finally {
      releaseBatch.resolve();
      state.ended = true;
    }
  });
}
