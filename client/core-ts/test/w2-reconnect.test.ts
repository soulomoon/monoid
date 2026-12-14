// Wave 2 Client Core tests:
// 1. Shown-only `slackApp` (0 requests on reconnect when unsubscribed; immediate read on subscribe; 304 on re-show).
// 2. Bounded in-memory conditional GET ETag/304 LRU cache (304 hit, 200 update, no-ETag clear, 4xx clear, entry/byte caps, authGen isolation).
// 3. Cross-station background reconnect concurrency cap (`MAX_CONCURRENT_RECONNECT_BG = 3`), disconnect/cancel leak safety, foreground non-blocking.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Deferred, Effect } from "effect";
import { StationAddr } from "../src/station/addr.ts";
import {
  ETAG_CACHE_MAX_BYTES,
  ETAG_CACHE_MAX_ENTRIES,
  ETAG_CACHE_MAX_ENTRY_BYTES,
  GetEtagCache,
  etagCacheKey,
} from "../src/station/etag-cache.ts";
import { MAX_CONCURRENT_RECONNECT_BG } from "../src/station/read-slots.ts";
import { jsonResponse } from "../src/testing.ts";
import { headerOf } from "../src/station/requests.ts";
import { run } from "./run.ts";
import { Raw, base, overview, started, stationReplies, status } from "./station-fixture.ts";
import { subscribe } from "./helpers.ts";

// deno-lint-ignore no-explicit-any
type J = any;

const ST = "ws/st";

test("w2_etag_cache_lru_caps_and_invalidation", () => {
  assert.equal(ETAG_CACHE_MAX_ENTRIES, 512);
  assert.equal(ETAG_CACHE_MAX_BYTES, 8 * 1024 * 1024);
  assert.equal(ETAG_CACHE_MAX_ENTRY_BYTES, 1024 * 1024);

  // Entry cap + LRU touch promotion
  const small = new GetEtagCache(2, 1024, 512);
  assert.equal(small.set("k1", '"e1"', { v: 1 }, 10), true);
  assert.equal(small.set("k2", '"e2"', { v: 2 }, 10), true);
  assert.equal(small.touch("k1"), true); // k2 is now oldest
  assert.equal(small.set("k3", '"e3"', { v: 3 }, 10), true);
  assert.equal(small.size, 2);
  assert.equal(small.peek("k2"), undefined, "LRU entry evicted");
  assert.equal(small.peek("k1")?.etag, '"e1"');
  assert.equal(small.peek("k3")?.etag, '"e3"');

  // Byte cap eviction
  const byBytes = new GetEtagCache(10, 100, 60);
  assert.equal(byBytes.set("a", '"ea"', { a: 1 }, 45), true);
  assert.equal(byBytes.set("b", '"eb"', { b: 2 }, 45), true);
  assert.equal(byBytes.totalBytes, 90);
  assert.equal(byBytes.set("c", '"ec"', { c: 3 }, 45), true);
  assert.equal(byBytes.peek("a"), undefined, "evicted to stay under maxBytes");
  assert.equal(byBytes.totalBytes, 90);

  // Oversized single entry not cached and clears previous entry
  assert.equal(byBytes.set("b", '"eb-big"', { big: true }, 61), false);
  assert.equal(byBytes.peek("b"), undefined, "oversized entry clears stale entry");
  assert.equal(byBytes.totalBytes, 45);

  // deleteWhere / clear
  const scoped = new GetEtagCache();
  scoped.set(etagCacheKey("ws1/s1", "1:1", "/presets"), '"t1"', { a: 1 }, 20);
  scoped.set(etagCacheKey("ws1/s2", "1:1", "/presets"), '"t2"', { a: 2 }, 20);
  scoped.set(etagCacheKey("ws2/s1", "1:1", "/presets"), '"t3"', { a: 3 }, 20);
  scoped.deleteWhere((k) => k.startsWith("ws1/s1\n"));
  assert.equal(scoped.size, 2);
  scoped.deleteWhere((k) => k.startsWith("ws1/"));
  assert.equal(scoped.size, 1);
  scoped.clear();
  assert.equal(scoped.size, 0);
  assert.equal(scoped.totalBytes, 0);
});

test("w2_requests_call_etag_304_200_no_etag_4xx_and_authgen_isolation", async () => {
  let version = 1;
  let sendEtag = true;
  let forceStatus = 200;
  const seenIfNoneMatch: (string | null)[] = [];
  const { host, core } = await started(base());
  await host.settle();
  stationReplies(host, (req) => {
    if (!req.url.endsWith("/admin/api/w2-probe")) return undefined;
    const inm = headerOf(req.headers, "if-none-match") ?? null;
    seenIfNoneMatch.push(inm);
    if (forceStatus >= 400) {
      return status(forceStatus, { error: "gone" });
    }
    const tag = `"v${version}"`;
    if (sendEtag && inm === tag) {
      return new Raw({ status: 304, headers: [["etag", tag]], body: new Uint8Array() });
    }
    const baseRes = jsonResponse(200, { version });
    if (sendEtag) {
      return new Raw({ ...baseRes, headers: [...baseRes.headers, ["etag", tag]] });
    }
    return new Raw(baseRes);
  });

  const addr = StationAddr.parse(ST);
  const reqs = core.inner.stations.requests;

  // 1. First GET: 200 + ETag -> cached
  let gotTag: string | null = null;
  const r1 = await run(reqs.call(addr, "GET", "/w2-probe", null, { quiet: true, tagged: (t) => { gotTag = t; } })) as J;
  assert.equal(r1.version, 1);
  assert.equal(gotTag, '"v1"');
  assert.equal(seenIfNoneMatch[0], null);

  // 2. Second GET: sends If-None-Match, gets 304 -> returns cached answer and calls tagged
  gotTag = null;
  const r2 = await run(reqs.call(addr, "GET", "/w2-probe", null, { quiet: true, tagged: (t) => { gotTag = t; } })) as J;
  assert.equal(r2.version, 1);
  assert.equal(gotTag, '"v1"');
  assert.equal(seenIfNoneMatch[1], '"v1"');

  // 3. Server changes -> 200 with new ETag -> cache updated
  version = 2;
  const r3 = await run(reqs.call(addr, "GET", "/w2-probe", null, { quiet: true })) as J;
  assert.equal(r3.version, 2);
  assert.equal(seenIfNoneMatch[2], '"v1"');

  // 4. Fourth GET uses new ETag -> 304
  const r4 = await run(reqs.call(addr, "GET", "/w2-probe", null, { quiet: true })) as J;
  assert.equal(r4.version, 2);
  assert.equal(seenIfNoneMatch[3], '"v2"');

  // 5. AuthGen bump isolates cache -> no If-None-Match sent
  core.inner.store.authGen.bumpWorkspace("ws");
  const r5 = await run(reqs.call(addr, "GET", "/w2-probe", null, { quiet: true })) as J;
  assert.equal(r5.version, 2);
  assert.equal(seenIfNoneMatch[4], null, "authGen bump must not reuse prior ETag");

  // 6. Older station (200 without ETag) clears cache
  sendEtag = false;
  const r6 = await run(reqs.call(addr, "GET", "/w2-probe", null, { quiet: true })) as J;
  assert.equal(r6.version, 2);
  assert.equal(seenIfNoneMatch[5], '"v2"');
  sendEtag = true;
  const r7 = await run(reqs.call(addr, "GET", "/w2-probe", null, { quiet: true })) as J;
  assert.equal(r7.version, 2);
  assert.equal(seenIfNoneMatch[6], null, "200 without ETag must clear cache");

  // 7. 4xx clears cache
  forceStatus = 404;
  await assert.rejects(() => run(reqs.call(addr, "GET", "/w2-probe", null, { quiet: true })));
  assert.equal(seenIfNoneMatch[7], '"v2"');
  forceStatus = 200;
  const r8 = await run(reqs.call(addr, "GET", "/w2-probe", null, { quiet: true })) as J;
  assert.equal(r8.version, 2);
  assert.equal(seenIfNoneMatch[8], null, "4xx must clear cache");

  core.close();
});

test("w2_slack_app_shown_only_and_304_on_reshow", async () => {
  const slackReqs: { inm: string | null }[] = [];
  const { host, core } = await started({
    ...base(),
    "GET /overview": { ...overview, connects: [{ id: "c-slack", kind: "slack" }] },
  });
  stationReplies(host, (req) => {
    if (!req.url.endsWith("/admin/api/connects/c-slack/slack-app")) return undefined;
    const inm = headerOf(req.headers, "if-none-match") ?? null;
    slackReqs.push({ inm });
    if (inm === '"sa-1"') return new Raw({ status: 304, headers: [["etag", '"sa-1"']], body: new Uint8Array() });
    const res = jsonResponse(200, { appId: "A1", groups: ["base"] });
    return new Raw({ ...res, headers: [...res.headers, ["etag", '"sa-1"']] });
  });
  await host.settle();

  // Reconnect snapshot without subscribing to `slackApp` -> 0 calls
  core.inner.stations.snapshot(ST);
  await host.settle();
  assert.equal(slackReqs.length, 0, "unsubscribed slackApp must make 0 requests on reconnect");

  const ui = core.connect();
  // Subscribing to `slackApp` triggers immediate read
  subscribe(core, ui, 1, { topic: "slackApp", station: ST, connect: "c-slack" });
  await host.settle();
  assert.equal(slackReqs.length, 1);
  assert.equal(slackReqs[0]!.inm, null);
  core.receive(ui, { kind: "unsubscribe", id: 1, unsubscribe: true });
  await host.settle();

  // Re-subscribing sends conditional If-None-Match and hits 304
  subscribe(core, ui, 2, { topic: "slackApp", station: ST, connect: "c-slack" });
  await host.settle();
  assert.equal(slackReqs.length, 2);
  assert.equal(slackReqs[1]!.inm, '"sa-1"');
  core.receive(ui, { kind: "unsubscribe", id: 2, unsubscribe: true });

  core.close();
});

test("w2_reconnect_bg_concurrency_capped_at_3_and_foreground_unblocked", async () => {
  assert.equal(MAX_CONCURRENT_RECONNECT_BG, 3);
  const { host, core } = await started(base());
  await host.settle();

  let inFlight = 0;
  let peak = 0;
  let completed = 0;
  const gates = new Map<string, Deferred.Deferred<void>>();

  // Replace `also` with a deterministic gate to measure exact concurrent background stations.
  core.inner.stations.also.length = 0;
  core.inner.stations.also.push({
    read: (address: string) =>
      Effect.gen(function* () {
        inFlight++;
        if (inFlight > peak) peak = inFlight;
        const gate = Deferred.makeUnsafe<void>();
        gates.set(address, gate);
        yield* Effect.ensuring(
          Deferred.await(gate),
          Effect.sync(() => {
            inFlight--;
            completed++;
            gates.delete(address);
          }),
        );
      }),
    event: () => {},
  });

  // Register 12 real stations in workspace `ws` and reconcile their links so all 12 open streams and call `snapshot`.
  const stations = Array.from({ length: 12 }, (_, i) => `ws/s${i + 1}`);
  core.inner.data.set(
    { topic: "workspace", workspace: "ws" },
    {
      id: "ws",
      stations: Array.from({ length: 12 }, (_, i) => ({ id: `s${i + 1}`, name: `S${i + 1}`, online: true, last_seen: 1 })),
    },
  );
  core.inner.stations.reconcile();
  await host.settle();

  assert.equal(core.inner.stations.reconnectBgSlots.peak, 3, "ReadSlots peak capped at 3");
  assert.equal(peak, 3, "actual concurrent background reconnects capped at 3");
  assert.equal(inFlight, 3);
  assert.equal(core.inner.stations.reconnectBgSlots.waiting, 9);

  // Foreground request on one of the queued stations must NOT be blocked while all 3 background slots are occupied.
  const queuedSt = stations.find((s) => !gates.has(s))!;
  stationReplies(host, (req) => (req.url.endsWith("/admin/api/w2-fg") ? { ok: true } : undefined));
  const fg = await run(core.inner.stations.requests.call(StationAddr.parse(queuedSt), "GET", "/w2-fg", null)) as J;
  assert.equal(fg.ok, true, "foreground GET must not block on reconnectBgSlots");

  // Simulate disconnect/forget of one active station -> slot must not leak and waiting station advances.
  const activeFirst = [...gates.keys()][0]!;
  core.inner.stations.reconnectBgSlots.forget(activeFirst);
  Deferred.doneUnsafe(gates.get(activeFirst)!, Effect.void);
  await host.settle();

  // Release remaining gates in waves until all 12 complete.
  for (let guard = 0; guard < 20 && gates.size > 0; guard++) {
    for (const gate of [...gates.values()]) {
      Deferred.doneUnsafe(gate, Effect.void);
    }
    await host.settle();
  }

  assert.equal(completed, 12, "all 12 stations completed background reconnect");
  assert.equal(core.inner.stations.reconnectBgSlots.out, 0, "no leaked slots");
  assert.equal(core.inner.stations.reconnectBgSlots.waiting, 0, "no stuck waiters");
  assert.ok(peak <= 3 && core.inner.stations.reconnectBgSlots.peak <= 3, "peak never exceeded 3");

  core.close();
});
