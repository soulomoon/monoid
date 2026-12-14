// Wave 3 Client Core (TS) tests:
// 1. Cross-station Archive pagination concurrency cap (`MAX_CONCURRENT_ARCHIVE = 3`), multi-page fairness,
//    5xx retry releases slot before backoff sleep, hide/cancel/disconnect zero slot leak, foreground unblocked.
// 2. End-to-end ETag/304 reuse for `chat.skills` (`GET /skills?...`, `GET /sessions/:key/skills`) and `GET /memory`
//    (`memory.get` op & `memory` topic): first 200+ETag, second If-None-Match -> 304 returning full JSON,
//    update -> new 200+ETag, fourth -> 304 with new ETag.
import assert from "node:assert/strict";
import { test } from "node:test";
import { StationAddr } from "../src/station/addr.ts";
import { ARCHIVE_BUDGET, ARCHIVE_MOST, MAX_CONCURRENT_ARCHIVE } from "../src/station/read-slots.ts";
import { headerOf } from "../src/station/requests.ts";
import { jsonResponse } from "../src/testing.ts";
import { run } from "./run.ts";
import { Raw, base, started, stationLater, stationReplies } from "./station-fixture.ts";
import { subscribe } from "./helpers.ts";

// deno-lint-ignore no-explicit-any
type J = any;

const ST = "ws/st";

function callOp(host: { takeEmitted(): [number, unknown][] }, core: J, ui: number, id: number, call: string, params: Record<string, unknown>) {
  core.receive(ui, { kind: "call", id, call, params });
  return async (settle: () => Promise<void>) => {
    await settle();
    for (const [, msg] of host.takeEmitted()) {
      const m = msg as Record<string, unknown>;
      if (m.id === id) return m;
    }
    throw new Error(`no reply for call id=${id} (${call})`);
  };
}

test("w3_archive_12_stations_capped_at_3_multipage_retry_and_hide_zero_leak", async () => {
  assert.equal(MAX_CONCURRENT_ARCHIVE, 3);
  const { host, core } = await started(base());
  await host.settle();

  // Register 12 stations in workspace `ws`.
  const stations = Array.from({ length: 12 }, (_, i) => `ws/a${i + 1}`);
  core.inner.data.set(
    { topic: "workspace", workspace: "ws" },
    {
      id: "ws",
      stations: Array.from({ length: 12 }, (_, i) => ({ id: `a${i + 1}`, name: `A${i + 1}`, online: true, last_seen: 1 })),
    },
  );
  core.inner.stations.reconcile();
  await host.settle();

  let inFlight = 0;
  let peakInFlight = 0;
  let failFirstA1 = true;
  const pending: { url: string; resolve: () => void }[] = [];

  stationLater(host, (req) => {
    if (!req.url.includes("/admin/api/chats?archived=1&page=")) return undefined;
    const isPage2 = req.url.includes("page=1000%3A") || req.url.includes("page=1000:");
    // Inject a 500 failure on the first page of a1 to verify slot is released before retry sleep.
    if (failFirstA1 && req.url.includes("/a1/admin/api/chats?archived=1&page=") && !isPage2) {
      failFirstA1 = false;
      return Promise.resolve(jsonResponse(500, { error: "transient" }));
    }
    inFlight++;
    if (inFlight > peakInFlight) peakInFlight = inFlight;
    return new Promise((done) => {
      pending.push({
        url: req.url,
        resolve: () => {
          inFlight--;
          if (!isPage2) {
            done(jsonResponse(200, {
              rows: [{ id: `row-p1-${req.url.slice(-8)}`, title: "p1", updatedAt: 2000, archived: true }],
              next: "1000:c1",
            }));
          } else {
            done(jsonResponse(200, {
              rows: [{ id: `row-p2-${req.url.slice(-8)}`, title: "p2", updatedAt: 900, archived: true }],
              next: null,
            }));
          }
        },
      });
    });
  });

  // (each station's pages last weighed a third of the budget: three go at once, the rest wait their turn; small
  // pages never weighed go twelve at once, `read-slots-bytes.test.ts`)
  const heavy = () => { for (const s of stations) core.inner.stations.archiveSlots.heard(s, ARCHIVE_BUDGET / 3); };
  heavy();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "archive", scope: "ws" });
  await host.settle();

  const slots = () => core.inner.stations.archiveSlots;
  // a1 failed with 500 -> must release its slot immediately (NOT hold slot during retry backoff sleep),
  // so 3 other stations occupy the 3 slots concurrently.
  assert.equal(slots().peak, 3, "archiveSlots.peak must be 3");
  assert.equal(peakInFlight, 3, "actual HTTP in-flight peak must be 3");
  assert.equal(inFlight, 3, "3 archive page requests active while a1 is in retry sleep");
  assert.equal(slots().out, 3, "3 archive slots out");
  assert.ok(slots().waiting >= 8, "remaining stations queued");

  // Foreground request on a queued station must not be blocked by archiveSlots.
  const queuedSt = stations.find((s) => !slots().holds(s))!;
  stationReplies(host, (req) => (req.url.endsWith("/admin/api/w3-fg") ? { ok: true } : undefined));
  const fg = await run(core.inner.stations.requests.call(StationAddr.parse(queuedSt), "GET", "/w3-fg", null)) as J;
  assert.equal(fg.ok, true, "foreground GET must not block on archiveSlots");

  // Release wave 1 + advance retry clock and drain all 12 stations (2 pages each).
  for (let guard = 0; guard < 40; guard++) {
    const batch = pending.splice(0, pending.length);
    for (const p of batch) p.resolve();
    await host.advance(2500);
    await host.settle();
    if (pending.length === 0 && slots().out === 0 && slots().waiting === 0) {
      break;
    }
  }

  assert.equal(slots().out, 0, "no leaked archive slots after completion");
  assert.equal(slots().waiting, 0, "no stuck archive waiters after completion");
  // (the first pages answered small: the next weigh MIN_WEIGHT, more of them go, never past the budget)
  assert.ok(peakInFlight <= ARCHIVE_MOST && slots().peak <= ARCHIVE_MOST, "never more than ARCHIVE_MOST out across multi-page drain");
  assert.ok(slots().peakBytes <= ARCHIVE_BUDGET, "never more than the budget out across multi-page drain");

  // Now test hide/cancel mid-flight: force re-read by marking archive changed on all 12 stations.
  core.receive(ui, { kind: "unsubscribe", id: 1, unsubscribe: true });
  await host.settle();

  // Trigger a fresh archive sweep on all 12 stations by subscribing again after clearing archivedCurrent via hidden/shown.
  let requestsAfterHide = 0;
  let hiddenPhase = false;
  const pending2: { resolve: () => void }[] = [];
  stationLater(host, (req) => {
    if (!req.url.includes("/admin/api/chats?archived=1&page=")) return undefined;
    if (hiddenPhase) {
      requestsAfterHide++;
      return Promise.resolve(jsonResponse(200, { rows: [], next: null }));
    }
    return new Promise((done) => {
      pending2.push({
        resolve: () => done(jsonResponse(200, { rows: [], next: null })),
      });
    });
  });

  // Trigger snapshot (marks archivedCurrent = false) on all 12 stations, then subscribe to archive.
  for (const s of stations) {
    core.inner.stations.snapshot(s);
  }
  await host.settle();
  heavy();
  subscribe(core, ui, 2, { topic: "archive", scope: "ws" });
  await host.settle();

  assert.equal(slots().out, 3, "3 slots active before hide");
  assert.equal(slots().waiting, 9, "9 stations waiting before hide");

  // Unsubscribe (archivedHidden) -> must release all slots & clear waiters, and queued stations must NOT fire.
  hiddenPhase = true;
  core.receive(ui, { kind: "unsubscribe", id: 2, unsubscribe: true });
  await host.settle();
  for (const p of pending2.splice(0, pending2.length)) p.resolve();
  await host.settle();

  assert.equal(slots().out, 0, "0 slots out after archivedHidden");
  assert.equal(slots().waiting, 0, "0 waiters after archivedHidden");
  assert.equal(requestsAfterHide, 0, "cancelled queued archive stations must not issue HTTP requests");

  core.close();
});

test("w3_chat_skills_and_memory_etag_304_reuse_and_update", async () => {
  let skillsVer = 1;
  let sessSkillsVer = 1;
  let memVer = 1;
  const skillsInm: (string | null)[] = [];
  const sessSkillsInm: (string | null)[] = [];
  const memInm: (string | null)[] = [];

  const { host, core } = await started(base());
  await host.settle();

  stationReplies(host, (req) => {
    if (req.url.endsWith("/admin/api/skills?runtime=agy")) {
      const inm = headerOf(req.headers, "if-none-match") ?? null;
      skillsInm.push(inm);
      const tag = `"sk-v${skillsVer}"`;
      if (inm === tag) return new Raw({ status: 304, headers: [["etag", tag]], body: new Uint8Array() });
      const res = jsonResponse(200, { skills: [{ name: `skill-${skillsVer}`, description: `desc-${skillsVer}` }] });
      return new Raw({ ...res, headers: [...res.headers, ["etag", tag]] });
    }
    if (req.url.endsWith("/admin/api/sessions/s1/skills")) {
      const inm = headerOf(req.headers, "if-none-match") ?? null;
      sessSkillsInm.push(inm);
      const tag = `"ssk-v${sessSkillsVer}"`;
      if (inm === tag) return new Raw({ status: 304, headers: [["etag", tag]], body: new Uint8Array() });
      const res = jsonResponse(200, { skills: [{ name: `sess-skill-${sessSkillsVer}`, description: "s" }] });
      return new Raw({ ...res, headers: [...res.headers, ["etag", tag]] });
    }
    if (req.url.endsWith("/admin/api/memory")) {
      const inm = headerOf(req.headers, "if-none-match") ?? null;
      memInm.push(inm);
      const tag = `"mem-v${memVer}"`;
      if (inm === tag) return new Raw({ status: 304, headers: [["etag", tag]], body: new Uint8Array() });
      const res = jsonResponse(200, { global: { text: `# Mem v${memVer}\n`, hash: `h${memVer}` }, skills: [] });
      return new Raw({ ...res, headers: [...res.headers, ["etag", tag]] });
    }
    return undefined;
  });

  const ui = core.connect();

  // 1. chat.skills (runtime=agy): 200 -> 304 -> change -> 200 -> 304
  const s1 = await callOp(host, core, ui, 10, "chat.skills", { station: ST, runtime: "agy" })(() => host.settle());
  assert.equal((s1.ok as J).skills[0].name, "skill-1");
  assert.equal(skillsInm[0], null);

  const s2 = await callOp(host, core, ui, 11, "chat.skills", { station: ST, runtime: "agy" })(() => host.settle());
  assert.equal((s2.ok as J).skills[0].name, "skill-1", "304 returns full cached JSON");
  assert.equal(skillsInm[1], '"sk-v1"');

  skillsVer = 2;
  const s3 = await callOp(host, core, ui, 12, "chat.skills", { station: ST, runtime: "agy" })(() => host.settle());
  assert.equal((s3.ok as J).skills[0].name, "skill-2", "updated payload returned on 200");
  assert.equal(skillsInm[2], '"sk-v1"');

  const s4 = await callOp(host, core, ui, 13, "chat.skills", { station: ST, runtime: "agy" })(() => host.settle());
  assert.equal((s4.ok as J).skills[0].name, "skill-2", "304 with new ETag returns updated JSON");
  assert.equal(skillsInm[3], '"sk-v2"');

  // 2. chat.skills (session=s1): 200 -> 304 -> change -> 200
  const ss1 = await callOp(host, core, ui, 20, "chat.skills", { station: ST, session: "s1" })(() => host.settle());
  assert.equal((ss1.ok as J).skills[0].name, "sess-skill-1");
  assert.equal(sessSkillsInm[0], null);

  const ss2 = await callOp(host, core, ui, 21, "chat.skills", { station: ST, session: "s1" })(() => host.settle());
  assert.equal((ss2.ok as J).skills[0].name, "sess-skill-1");
  assert.equal(sessSkillsInm[1], '"ssk-v1"');

  sessSkillsVer = 2;
  const ss3 = await callOp(host, core, ui, 22, "chat.skills", { station: ST, session: "s1" })(() => host.settle());
  assert.equal((ss3.ok as J).skills[0].name, "sess-skill-2");
  assert.equal(sessSkillsInm[2], '"ssk-v1"');

  // 3. GET /memory (`memory.get` op): 200 -> 304 -> change -> 200 -> 304
  const m1 = await callOp(host, core, ui, 30, "memory.get", { station: ST })(() => host.settle());
  assert.equal((m1.ok as J).global.text, "# Mem v1\n");
  assert.equal(memInm[0], null);

  const m2 = await callOp(host, core, ui, 31, "memory.get", { station: ST })(() => host.settle());
  assert.equal((m2.ok as J).global.text, "# Mem v1\n", "GET /memory 304 returns full cached JSON");
  assert.equal(memInm[1], '"mem-v1"');

  memVer = 2;
  const m3 = await callOp(host, core, ui, 32, "memory.get", { station: ST })(() => host.settle());
  assert.equal((m3.ok as J).global.text, "# Mem v2\n");
  assert.equal(memInm[2], '"mem-v1"');

  const m4 = await callOp(host, core, ui, 33, "memory.get", { station: ST })(() => host.settle());
  assert.equal((m4.ok as J).global.text, "# Mem v2\n");
  assert.equal(memInm[3], '"mem-v2"');

  core.close();
});
