// Exercise the client and station together, including the station's real streaming compression and reader worker.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Effect } from "effect";
import { HostError, CoreError } from "../../client/core-ts/src/error.ts";
import { HostWire } from "../../client/core-ts/src/station/wire.ts";
import { buildUsageRollup } from "../../client/core-ts/src/views/usage-rollup.ts";
import { subscribe } from "../../client/core-ts/test/helpers.ts";
import { base, started } from "../../client/core-ts/test/station-fixture.ts";
import { learn } from "../src/accounts/catalog.ts";
import type { Tools } from "../src/api/admin.ts";
import { error, json, queryPairs, type Request } from "../src/api/request.ts";
import { usageRoutes } from "../src/api/routes/usage.ts";
import { compressed } from "../src/mesh/compress.ts";
import { readerBinary } from "../src/read/mb-reader.ts";
import { Readers } from "../src/read/pool.ts";
import { readersOf } from "../test/reference.ts";
import { Store } from "../src/store/store.ts";

test("a client receives compressed usage from the station at once, its rows and its year from the quarters", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "usage-client-stream-"));
  const store = Store.open(join(dir, "stillfail.db"));
  // (the station's readers where the program is built here, else the reads as the reader thread answered them before)
  const readers = readersOf(dir, readerBinary());
  let opened = 0;
  const tools = { read: async (request: Request, op: string, args: unknown) => {
    try { return json(200, await readers.read(op, args, request.lang, { signal: request.signal })); }
    catch (cause) {
      const e = cause as Error & { status?: number };
      return error(e.status ?? 500, e.message);
    }
  } };
  const route = usageRoutes(tools as never, () => false).find((r) => r.pattern.test("/usage"))!;
  class StationUsageWire extends HostWire {
    override request(...args: Parameters<HostWire["request"]>) {
      const head = args[1];
      if (!head.path.startsWith("/admin/api/usage?")) return super.request(...args);
      opened++;
      return Effect.gen(function* () {
        const url = new URL(head.path, "https://station.test");
        const headers = Object.fromEntries(head.headers.map(([key, value]) => [key.toLowerCase(), value]));
        const request = { method: head.method, path: "/usage", query: [...url.searchParams], headers, body: Buffer.alloc(0),
          viewer: { workspace: "ws", home: false }, lang: "en" } as unknown as Request;
        const answer = yield* Effect.tryPromise({
          try: async () => compressed(await route.handle(request, []), headers, "/usage"),
          catch: (cause) => CoreError.host(String(cause)),
        });
        assert.equal(answer.headers["content-encoding"], "zstd");
        if (Buffer.isBuffer(answer.body)) {
          assert.equal(typeof answer.headers["etag"], "string");
          let sent = false;
          const buf = answer.body;
          return {
            status: answer.status,
            headers: Object.entries(answer.headers),
            via: null,
            body: {
              take: Effect.sync(() => {
                if (sent) return null;
                sent = true;
                return buf;
              }),
            },
          };
        }
        const body = (answer.body as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
        yield* Effect.addFinalizer(() => Effect.promise(async () => { await body.return?.(); }));
        return { status: answer.status, headers: Object.entries(answer.headers), via: null,
          body: { take: Effect.tryPromise({ try: async () => {
            const part = await body.next();
            return part.done ? null : part.value;
          }, catch: (cause) => new HostError(String(cause)) }) } };
      });
    }
  }
  const { host, core } = await started(base(), 0, (h) => new StationUsageWire(h));
  const stop = new Promise<never>((_, reject) => t.signal.addEventListener("abort", () => reject(t.signal.reason), { once: true }));
  let complete!: (value: any) => void;
  const sawComplete = new Promise<any>((resolve) => { complete = resolve; });
  const data = core.inner.data;
  const set = data.set.bind(data);
  const putUsageWithTag = data.putUsageWithTag.bind(data);
  data.set = (topic, value, confirmed) => {
    set(topic, value, confirmed);
    if (topic.topic === "stationUsage" && value != null) complete(value);
  };
  data.putUsageWithTag = (station, doc, confirmed, tag, reuseFrozen, whole) => {
    const written = putUsageWithTag(station, doc, confirmed, tag, reuseFrozen, whole);
    if (doc != null) complete(doc);
    return written;
  };
  try {
    const now = host.nowMs();
    store.insertSession({ key: "a", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: "a",
      ws: "ws", createdAt: 0, lastActiveAt: 0 });
    store.recordUsage("/a", { session: "a", offset: 1, model: "m" }, "claude", [[{ id: "c", at: now - 60_000, model: "m", subagent: false,
      fast: false, input: 2, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 3, calls: 1, context: null, window: null },
    { turn: null, person: "p", thread: null, profile: "cc" }]]);
    const ui = core.connect();
    subscribe(core, ui, 1, { topic: "stationUsage", station: "ws/st" });
    await host.settle();
    const ready = await Promise.race([sawComplete, stop]);
    assert.equal(opened, 1);
    assert.notEqual(ready.detailsPreparing, true);
    assert.equal(ready.rows.reduce((n: number, row: { calls: number }) => n + row.calls, 0), 1);
    assert.deepEqual(ready.history.days.map((day: { calls: number; tokens: number }) => [day.calls, day.tokens]), [[1, 5]]);
    // Also exercise legacy SSE streaming compression path (`accept: text/event-stream`).
    const sseHeaders = { accept: "text/event-stream", "accept-encoding": "zstd" };
    const sseReq = {
      method: "GET",
      path: "/usage",
      query: [["from", String(now - 86_400_000)], ["tz", "0"]],
      headers: sseHeaders,
      body: Buffer.alloc(0),
      viewer: { workspace: "ws", home: false },
      lang: "en",
    } as unknown as Request;
    const sseAnswer = await compressed(await route.handle(sseReq, []), sseHeaders, "/usage");
    assert.equal(sseAnswer.headers["content-encoding"], "zstd");
    assert.ok(!Buffer.isBuffer(sseAnswer.body), "SSE /usage path must remain a streaming AsyncIterable");
    for await (const _chunk of sseAnswer.body as AsyncIterable<Buffer>) { /* drain */ }
  } finally {
    data.set = set;
    data.putUsageWithTag = putUsageWithTag;
    await core.close();
    readers.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /usage daily=index rollup matches client-core buildUsageRollup across timezones, ahead clock, and remoteRuns", async (t) => {
  const DAY = 86_400_000;
  const today = Date.parse("2024-03-01");
  const data = mkdtempSync(join(tmpdir(), "usage-daily-parity-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const readers = new Readers(data, 1);
  t.after(() => { readers.close(); store.close(); rmSync(data, { recursive: true, force: true }); });
  const names = readers.names;
  names.set("a@example.com", "A");
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: [{ id: "cc", name: "🌕\ud800", runtime: "claude" }] }));
  learn({ "daily-model": { cost: { input: 1, output: 2 } } });
  for (const key of ["a", "b"]) {
    store.insertSession({ key, ws: key, connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: key,
      createdAt: 1, lastActiveAt: 1, createdBy: key + "@example.com" } as Parameters<Store["insertSession"]>[0]);
  }
  const thread = store.openThread("ember", "CHAT", "one", "一 🌕", null).id;
  store.joinThread(thread, "a", "ember");
  let id = 0;
  function record(at: number, session = "a") {
    const model = "daily-model";
    store.recordUsage("/t/" + session, { session, offset: ++id, model }, "claude", [[{
      id: "call" + id, at, model, subagent: false, fast: false, input: 1000, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0,
      output: 100, calls: 1, context: null, window: null,
    }, { turn: null, thread: session === "a" ? thread : null, person: "system:auto", profile: "cc" }]] as never);
  }
  record(today - DAY);
  record(today);
  record(today, "b");
  const route = usageRoutes({
    store, data, names,
    read: async (r: Request, op: string, args: unknown) => json(200, await readers.readBytes(op, args, r.lang)),
  } as unknown as Tools, () => false).find((r) => r.pattern.test("/usage"))!;
  const window = (tz = 0, end = today + DAY) => {
    const to = end - tz * 60_000;
    return `from=${to - 60 * DAY}&tz=${tz}&history=1&historyFrom=${to - 365 * DAY}&historyTo=${to}&remoteRuns=0`;
  };
  const request = async (query: string) => {
    const reply = await route.handle({
      method: "GET", path: "/usage", query: queryPairs(query), headers: {}, body: Buffer.alloc(0), lang: "en",
      viewer: { sub: "x", email: "a@example.com", role: "owner", workspace: "a", home: false, name: "A", device: "dev" },
    }, []);
    assert.equal(reply.status, 200);
    assert.ok(Buffer.isBuffer(reply.body));
    return JSON.parse(reply.body.toString());
  };
  for (const tz of [0, -210, 7, 330]) {
    const classic = await request(window(tz));
    const index = await request(window(tz) + "&daily=index");
    assert.deepEqual(index.rollup, buildUsageRollup(classic, tz, 30));
  }
  record(today + DAY);
  const aheadClassic = await request(window(0));
  const aheadIndex = await request(window(0) + "&daily=index");
  assert.deepEqual(aheadIndex.rollup, buildUsageRollup(aheadClassic, 0, 30));
  const remote = window(0).replace("remoteRuns=0", "remoteRuns=1&remoteFrom=" + today);
  const remoteClassic = await request(remote);
  const remoteIndex = await request(remote + "&daily=index");
  assert.deepEqual(remoteIndex.rollup, buildUsageRollup(remoteClassic, 0, 30));
});
