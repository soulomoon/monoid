import assert from "node:assert/strict";
import test from "node:test";
import { HUB_METRICS, type HubLoad } from "../src/hub-load.ts";
import { HUB_DAY, hubMidnight, hubSlot, type HubLoadView } from "../src/hub-load-view.ts";
import type { AdminHubConfig } from "../src/types.ts";
import { harness } from "./harness.ts";
import { hubIdentityPayload, makeHubIdentityKey, signHubServiceJwt } from "./hub-identity-fixture.ts";

function loadOf(hub_id: string, time: number, data: Partial<HubLoad> = {}): HubLoad {
  const zeros = Object.fromEntries(HUB_METRICS.map((key) => [key, 0])) as Record<(typeof HUB_METRICS)[number], number>;
  return { ...zeros, hub_id, time, nats_connected: true, ...data };
}

type Harness = Awaited<ReturnType<typeof harness>>;
type LoadObject = {
  recordHubLoad(load: HubLoad): Promise<void>;
  hubView(): Promise<HubLoadView>;
  hubRows(): Promise<{ pods: number; slots: number }>;
  hubAlarmAt(): Promise<number | null>;
  runHubAlarm(): Promise<void>;
};
const object = async (h: Harness): Promise<LoadObject> => h.object("RELAY_LOAD", "primary");
const at = (series: HubLoadView["day"], time: number) => Math.floor((time - series.start) / series.step);

async function later(h: Harness, seconds: number) {
  const answer = await h.fetch("/__test/later", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds }),
  });
  assert.equal(answer.status, 200);
  return (await answer.json() as { now: number }).now;
}

test("Five-second reports share one row per pod and minute and duplicates or late samples leave totals intact", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const db = await object(h);
  const start = hubSlot(h.now()) - 180;
  const step = 5;
  for (const id of ["hub-c", "hub-b", "hub-a"]) {
    for (let elapsed = 0; elapsed < 180; elapsed += step) {
      await db.recordHubLoad(loadOf(id, start + elapsed, {
        active_stations: 1, active_clients: 2, active_streams: 3, active_wakers: 1,
        active_workspaces: 2, bytes_out: elapsed * 100, streams_opened: elapsed,
        nats_connected: id !== "hub-b",
      }));
    }
  }
  const last = start + 175;
  await db.recordHubLoad(loadOf("hub-a", last, { active_stations: 50 }));
  await db.recordHubLoad(loadOf("hub-a", last - 1, { active_stations: 40 }));
  const view = await db.hubView();
  const rows = await db.hubRows();
  assert.deepEqual([rows.pods, rows.slots], [3, 9]);
  assert.equal(view.at, last);
  assert.deepEqual(view.pods.map((p) => [p.id, p.online, p.active_stations]), [
    ["hub-a", true, 1], ["hub-c", true, 1], ["hub-b", false, 1],
  ]);
  assert.deepEqual({ ...view.now }, {
    pods_online: 2, pods_total: 3, active_stations: 3, active_clients: 6, active_streams: 9, active_workspaces: 6,
    active_wakers: 3, bytes_in: 0, bytes_out: 300, streams_opened: 180, streams_mdata_fanned: 0, streams_rst: 0, outbox_overflows: 0,
  });
  assert.equal(view.today.bytes_out, 52_500);
  assert.equal(view.day.step, 600);
  assert.equal(view.day.bytes_out.length, 144);
  assert.equal(view.week.step, 3600);
  assert.equal(view.week.bytes_out.length, 168);
  assert.equal(view.day.bytes_out[at(view.day, last)], 300);
  assert.equal(view.week.active_clients[at(view.week, last)], 6);
  assert.equal(view.week.bytes_out[0], null);

  await later(h, 8 * HUB_DAY + 60);
  await db.runHubAlarm();
  const pruned = await db.hubRows();
  assert.deepEqual([pruned.pods, pruned.slots], [0, 0]);
  assert.equal((await db.hubView()).at, null);
});

test("Hub history holds all three pod gauges between staggered three-minute reports", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const db = await object(h);
  const start = Math.floor(h.now() / 3600) * 3600 - 2 * 3600;
  for (let pod = 0; pod < 3; pod++) {
    for (let time = start - 180 + pod * 60; time < start + 3600 + 180; time += 180) {
      await db.recordHubLoad(loadOf("staggered-" + pod, time, {
        active_stations: 1, active_clients: pod + 1, active_streams: (pod + 1) * 2,
      }));
    }
  }
  const { day, week } = await db.hubView();
  for (let time = start; time < start + 3600; time += day.step) {
    const i = at(day, time);
    assert.deepEqual([day.active_stations[i], day.active_clients[i], day.active_streams[i]], [3, 6, 12]);
  }
  const i = at(week, start);
  assert.deepEqual([week.active_stations[i], week.active_clients[i], week.active_streams[i]], [3, 6, 12]);
});

test("Hub history combines pod rates and gauges on shared minutes through rolling replacement", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const db = await object(h);
  const start = Math.floor(h.now() / 3600) * 3600 - 4 * 3600;
  const report = async (id: string, begin: number, end: number, step: number, inactiveAtEnd = false) => {
    for (let time = begin; time <= end; time += step) {
      await db.recordHubLoad(loadOf(id, time, {
        active_stations: inactiveAtEnd && time === end ? 0 : 1, bytes_out: 100 * (time - begin),
      }));
    }
  };
  // One pod stops halfway through the hour and the other takes over.
  await report("roll-a", start, start + 1800, 300, true);
  await report("roll-b", start + 1800, start + 3600, 300, true);
  const abrupt = start - 3600;
  await report("abrupt-a", abrupt, abrupt + 1680, 240);
  await db.recordHubLoad(loadOf("abrupt-a", abrupt + 1740, { active_stations: 1, bytes_out: 174_000 }));
  await report("abrupt-b", abrupt + 1800, abrupt + 3600, 300, true);
  const concurrent = start + 3600;
  await report("both-a", concurrent, concurrent + 3600, 300, true);
  await report("both-b", concurrent, concurrent + 3600, 300, true);
  const sameMinute = start + 7200;
  await report("half-a", sameMinute, sameMinute + 30, 30, true);
  await report("half-b", sameMinute + 30, sameMinute + 60, 30, true);
  const sharedHalf = start + 10800;
  await report("overlap-a", sharedHalf, sharedHalf + 30, 30);
  await report("overlap-b", sharedHalf, sharedHalf + 30, 30);

  const { day, week } = await db.hubView();
  assert.equal(week.active_stations[at(week, start)], 1);
  assert.equal(week.bytes_out[at(week, start)], 100);
  assert.equal(week.active_stations[at(week, abrupt)], 1);
  assert.equal(week.bytes_out[at(week, abrupt)], 100);
  for (let i = 0; i < 6; i++) {
    assert.equal(day.active_stations[at(day, abrupt + i * day.step)], 1);
    assert.equal(day.active_stations[at(day, start + i * day.step)], 1);
  }
  assert.equal(week.active_stations[at(week, concurrent)], 2);
  assert.equal(week.bytes_out[at(week, concurrent)], 200);
  assert.equal(week.bytes_out[at(week, sameMinute)], 100);
  // Two half-minute intervals that coincide cover 30 seconds in total.
  assert.equal(week.bytes_out[at(week, sharedHalf)], 200);
});

test("Any counter reset restarts the whole sample and a 600 second interval still gives a rate", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const db = await object(h);
  const now = h.now();
  await db.recordHubLoad(loadOf("restarted", now - 60, { streams_opened: 20, bytes_out: 100, messages_routed: 9 }));
  await db.recordHubLoad(loadOf("restarted", now, { streams_opened: 1, bytes_out: 150, messages_routed: 12 }));
  await db.recordHubLoad(loadOf("edge", now - 600));
  await db.recordHubLoad(loadOf("edge", now, { bytes_in: 600 }));
  // A counter used only to detect restarts also resets the displayed counters.
  await db.recordHubLoad(loadOf("wake", now - 60, { wake_failed: 4, bytes_out: 10 }));
  await db.recordHubLoad(loadOf("wake", now, { wake_failed: 1, bytes_out: 100 }));
  const view = await db.hubView();
  assert.equal(view.today.bytes_out, 250);
  assert.equal(view.today.streams_opened, 1);
  assert.equal(view.today.messages_routed, 12);
  assert.equal(view.today.bytes_in, 600);
  assert.equal(view.pods.find((p) => p.id === "restarted")?.now?.bytes_out, 2.5);
  assert.equal(view.pods.find((p) => p.id === "edge")?.now?.bytes_in, 1);
  assert.equal(view.day.bytes_in[at(view.day, now)], 1);
  assert.equal(view.week.bytes_in.at(-2), 1);
  assert.ok(view.week.bytes_in.slice(0, -2).every((value) => value === null));
});

test("A long same-day gap counts toward daily totals without changing either pod's chart rates", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const db = await object(h);
  const end = hubSlot(h.now()) - 1;
  await db.recordHubLoad(loadOf("quiet", end - 601, { bytes_in: 100, active_stations: 1 }));
  await db.recordHubLoad(loadOf("quiet", end, { bytes_in: 1000, active_stations: 1 }));
  const quiet = await db.hubView();
  assert.equal(quiet.today.bytes_in, 900);
  assert.equal(quiet.pods[0]?.now, null);
  assert.ok(quiet.day.bytes_in.every((rate) => rate === null));
  assert.ok(quiet.week.bytes_in.every((rate) => rate === null));

  await db.recordHubLoad(loadOf("active", end - 60));
  await db.recordHubLoad(loadOf("active", end, { bytes_in: 600 }));
  const mixed = await db.hubView();
  assert.equal(mixed.today.bytes_in, 1500);
  assert.equal(mixed.now.bytes_in, 10);
  assert.equal(mixed.pods.find((p) => p.id === "quiet")?.now, null);
  assert.equal(mixed.pods.find((p) => p.id === "active")?.now?.bytes_in, 10);
  assert.equal(mixed.day.bytes_in[at(mixed.day, end)], 10);
  assert.equal(mixed.week.bytes_in[at(mixed.week, end)], 10);
});

test("A long gap across UTC midnight leaves the current day's totals alone", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const db = await object(h);
  const midnight = hubMidnight(h.now());
  await db.recordHubLoad(loadOf("quiet", midnight - 301, { bytes_in: 100 }));
  await db.recordHubLoad(loadOf("quiet", midnight + 300, { bytes_in: 1000 }));
  const view = await db.hubView();
  assert.equal(view.today.bytes_in, 0);
  assert.ok(view.day.bytes_in.every((rate) => rate === null));
  assert.ok(view.week.bytes_in.every((rate) => rate === null));
  // The next continuous interval starts from the recovered counter.
  await db.recordHubLoad(loadOf("quiet", midnight + 360, { bytes_in: 1060 }));
  assert.equal((await db.hubView()).today.bytes_in, 60);
});

test("Hub totals split a report at UTC midnight and stale pods keep their last health for 24 hours", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const db = await object(h);
  const midnight = hubMidnight(h.now());
  await db.recordHubLoad(loadOf("hub-midnight", midnight - 30, { bytes_in: 200 }));
  await db.recordHubLoad(loadOf("hub-midnight", midnight + 30, { bytes_in: 6200, streams_opened: 2, active_stations: 3 }));
  await db.recordHubLoad(loadOf("hub-gone", h.now() - HUB_DAY - 1, { active_stations: 80 }));
  const view = await db.hubView();
  assert.equal(view.today.bytes_in, 3000);
  assert.equal(view.today.streams_opened, 1);
  assert.equal(view.now.active_stations, 0);
  assert.deepEqual(view.pods.map(({ id, online, active_stations }) => ({ id, online, active_stations })), [
    { id: "hub-midnight", online: false, active_stations: 3 },
  ]);
  assert.equal(view.day.bytes_in[at(view.day, midnight - 1)], 100);
  assert.equal(view.day.bytes_in[at(view.day, midnight)], 100);
});

test("Hub wakes an open admin page at UTC midnight when every pod has stopped reporting", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const login = await h.login("alice");
  const admin = h.as(login, "admin");
  const connection = await h.fetchAdmin("/v1/events", {
    headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${login.access_token}` },
  });
  assert.equal(connection.status, 101);
  const ws = connection.webSocket!;
  ws.accept();
  let refreshes = 0;
  ws.addEventListener("message", ({ data }) => {
    if (data === "pong") return;
    const event = JSON.parse(String(data));
    if (event.type === "admin" && event.lists?.includes("hub/load")) refreshes++;
  });
  assert.equal((await admin("GET", "/v1/admin/me")).status, 200);
  const db = await object(h);
  const midnight = hubMidnight(h.now()) + HUB_DAY;
  const sent = midnight - 2 * 3600;
  const minute = sent + 60;
  const stale = sent + 301;
  assert.equal(await later(h, sent - h.now()), sent);
  await db.recordHubLoad(loadOf("hub-a", sent - 601, { bytes_out: 100 }));
  await db.recordHubLoad(loadOf("hub-a", sent, { bytes_out: 6100 }));
  assert.equal((await db.hubView()).today.bytes_out, 6000);
  assert.equal(await db.hubAlarmAt(), minute * 1000);

  await later(h, minute - sent);
  await db.runHubAlarm();
  assert.equal(await db.hubAlarmAt(), stale * 1000);
  await later(h, stale - minute);
  await db.runHubAlarm();
  assert.equal(await db.hubAlarmAt(), midnight * 1000);
  await h.heard(ws);
  assert.equal(refreshes, 2);
  assert.equal((await db.hubView()).today.bytes_out, 6000);

  await later(h, midnight - stale);
  await db.runHubAlarm();
  await h.heard(ws);
  assert.equal(refreshes, 3);
  const refreshed = await db.hubView();
  assert.equal(refreshed.today.bytes_out, 0);
  assert.equal(refreshed.pods[0]?.online, false);
});

test("Hub report ingress verifies ML-DSA-87 Hub identity, binds aud/htu/bsh, and invalidates cache on Hub URL change", async (t) => {
  const keyA1 = makeHubIdentityKey();
  const keyA2 = makeHubIdentityKey();
  const keyB = makeHubIdentityKey();
  let hubAKeys = [keyA1];
  let hubAFailing = false;
  const discoveryHits: string[] = [];
  const h = await harness({
    hubIdentity: (request) => {
      discoveryHits.push(request.url);
      if (request.url === "https://hub-a.example.test/.well-known/monoid-hub-identity") {
        if (hubAFailing) return { status: 503, body: '{"error":"unavailable"}' };
        return { status: 200, body: hubIdentityPayload(hubAKeys) };
      }
      if (request.url === "https://hub-b.example.test/.well-known/monoid-hub-identity") {
        return { status: 200, body: hubIdentityPayload([keyB]) };
      }
      return { status: 404, body: '{"error":"not_found"}' };
    },
  });
  t.after(() => h.close());
  const admin = h.as(await h.login("alice"), "admin");
  const other = h.as(await h.login("bob"), "admin");
  const path = "/v1/admin/hub";
  const load = loadOf("hub-a", h.now());
  const signLoad = (key: ReturnType<typeof makeHubIdentityKey>, body: string, overrides: Partial<Parameters<typeof signHubServiceJwt>[1]> = {}) =>
    signHubServiceJwt(key, { aud: h.origin, htm: "POST", htu: "/v1/hub/load", body, now: h.now(), ...overrides });
  const post = (token: string | null, body: string) => h.fetch("/v1/hub/load", {
    method: "POST", body,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  const read = async () => await (await admin("GET", path)).json() as AdminHubConfig;

  // Legacy static token rotation endpoints are gone.
  assert.equal((await admin("POST", path + "/rotate-report-token")).status, 404);
  assert.equal((await admin("POST", path + "/rotate-wake-token")).status, 404);
  assert.equal((await other("GET", path + "/load")).status, 404);

  // Unconfigured Hub URL rejects even well-formed ML-DSA-87 Hub JWTs.
  assert.equal((await post(null, "{}")).status, 403);
  assert.equal((await post("mhrep_invalid", JSON.stringify(load))).status, 403);
  assert.equal((await post(signLoad(keyA1, JSON.stringify(load)), JSON.stringify(load))).status, 403);
  assert.deepEqual(discoveryHits, []);

  const unconfigured = await read();
  assert.equal(unconfigured.cloud_url, h.origin);
  assert.equal("report_token" in unconfigured, false);
  assert.equal("wake_token" in unconfigured, false);
  assert.equal("keys_url" in unconfigured, false);
  const empty = await (await admin("GET", path + "/load")).json() as HubLoadView;
  assert.equal(empty.at, null);

  // Admin refuses Hub URLs whose identity endpoint cannot be discovered (e.g., raw public IP literal).
  assert.equal((await admin("POST", path, { url: "wss://1.2.3.4/v1/hub/ws", mode: "off" })).status, 400);

  // Configure Hub URL (even in mode "off", metrics reporting from the configured Hub is accepted).
  assert.equal((await admin("POST", path, { url: "wss://hub-a.example.test/v1/hub/ws", mode: "off" })).status, 200);

  // Transient discovery outage on cold cache returns 503 (retryable), not 403.
  hubAFailing = true;
  const firstBody = JSON.stringify(load);
  assert.equal((await post(signLoad(keyA1, firstBody), firstBody)).status, 503);
  hubAFailing = false;
  await later(h, 11);
  const nowStart = h.now() + 11;
  const loadStart = loadOf("hub-a", nowStart);
  const startBody = JSON.stringify(loadStart);
  assert.equal((await post(signLoad(keyA1, startBody, { now: nowStart }), startBody)).status, 200);
  assert.deepEqual(discoveryHits, [
    "https://hub-a.example.test/.well-known/monoid-hub-identity",
    "https://hub-a.example.test/.well-known/monoid-hub-identity",
  ]);

  // Wrong aud, tampered body (bsh mismatch), wrong htu, expired token, or unknown key are rejected.
  assert.equal((await post(signLoad(keyA1, startBody, { now: nowStart, aud: "https://other.example.test" }), startBody)).status, 403);
  assert.equal((await post(signLoad(keyA1, startBody, { now: nowStart }), JSON.stringify({ ...loadStart, active_clients: 99 }))).status, 403);
  assert.equal((await post(signLoad(keyA1, startBody, { now: nowStart, htu: "/v1/hub/wake" }), startBody)).status, 403);
  assert.equal((await post(signLoad(keyA1, startBody, { now: nowStart, iat: nowStart - 120, exp: nowStart - 60 }), startBody)).status, 403);
  assert.equal((await post(signLoad(keyB, startBody, { now: nowStart }), startBody)).status, 403);
  // Cooldown prevents repeated outbound fetches within 10s on unknown kid.
  assert.equal(discoveryHits.length, 2);

  for (const input of [
    [], null, { ...loadStart, hub_id: "bad/pod" }, { ...loadStart, hub_id: "a".repeat(129) },
    { ...loadStart, time: 0.5 }, { ...loadStart, time: "1" }, { ...loadStart, nats_connected: 1 }, { ...loadStart, nats_connected: undefined },
    { ...loadStart, bytes_in: -1 }, { ...loadStart, bytes_in: null }, { ...loadStart, bytes_in: 1.25 }, { ...loadStart, streams_opened: "1" },
  ]) {
    const body = JSON.stringify(input);
    assert.equal((await post(signLoad(keyA1, body, { now: nowStart }), body)).status, 400, body);
  }
  for (const field of HUB_METRICS) {
    const body = JSON.stringify({ ...loadStart, [field]: undefined });
    assert.equal((await post(signLoad(keyA1, body, { now: nowStart }), body)).status, 400, `required ${field}`);
  }
  assert.equal((await post(signLoad(keyA1, "{", { now: nowStart }), "{")).status, 400);
  const bigBody = JSON.stringify({ ...loadStart, padding: "é".repeat(32 * 1024) });
  assert.equal((await post(signLoad(keyA1, bigBody, { now: nowStart }), bigBody)).status, 413);
  const maxSized = JSON.stringify(loadStart).padEnd(64 * 1024);
  assert.equal((await post(signLoad(keyA1, maxSized, { now: nowStart }), maxSized)).status, 200);
  assert.equal((await post(signLoad(keyA1, maxSized + " ", { now: nowStart }), maxSized + " ")).status, 413);

  // Rotate Hub ML-DSA-87 identity key on Hub A; after 10s cooldown Cloud refreshes and switches cleanly.
  hubAKeys = [keyA2];
  const now2 = await later(h, 11);
  const load2 = loadOf("hub-b", now2, { active_clients: 4 });
  const body2 = JSON.stringify(load2);
  assert.equal((await post(signLoad(keyA2, body2, { now: now2 }), body2)).status, 200);
  assert.equal((await post(signLoad(keyA1, body2, { now: now2 }), body2)).status, 403);
  assert.equal(discoveryHits.length, 3);

  // Switching Hub URL in Admin immediately invalidates cached Hub A keys (no cooldown wait).
  assert.equal((await admin("POST", path, { url: "wss://hub-b.example.test/v1/hub/ws" })).status, 200);
  assert.equal((await post(signLoad(keyA2, body2, { now: now2 }), body2)).status, 403);
  const now3 = await later(h, 5);
  const load3 = loadOf("hub-b", now3, { active_clients: 7 });
  const body3 = JSON.stringify(load3);
  assert.equal((await post(signLoad(keyB, body3, { now: now3 }), body3)).status, 200);
  assert.equal(discoveryHits.at(-1), "https://hub-b.example.test/.well-known/monoid-hub-identity");

  const view = await (await admin("GET", path + "/load")).json() as HubLoadView;
  assert.equal(view.at, load3.time);
  assert.deepEqual(view.pods.map((p) => [p.id, p.active_clients]), [["hub-a", 0], ["hub-b", 7]]);
  assert.equal(view.now.pods_online, 2);
  assert.equal(view.day.active_clients.at(-1), 7);
  assert.equal(view.week.active_clients.at(-1), 7);

  // Past 5-minute TTL, stale cached keys are NEVER accepted when discovery fails (returns 503).
  assert.equal((await admin("POST", path, { url: "wss://hub-a.example.test/v1/hub/ws" })).status, 200);
  const nowBack = await later(h, 5);
  const loadBack = loadOf("hub-a", nowBack, { active_clients: 1 });
  const bodyBack = JSON.stringify(loadBack);
  assert.equal((await post(signLoad(keyA2, bodyBack, { now: nowBack }), bodyBack)).status, 200);
  hubAFailing = true;
  const nowExpired = await later(h, 5 * 60 + 5);
  const loadExpired = loadOf("hub-a", nowExpired, { active_clients: 2 });
  const bodyExpired = JSON.stringify(loadExpired);
  assert.equal((await post(signLoad(keyA2, bodyExpired, { now: nowExpired }), bodyExpired)).status, 503);
  hubAFailing = false;
});

test("A report writes its own minute's row once, its gauges and its share of the interval together", async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const db = await h.object("RELAY_LOAD", "primary") as LoadObject & { hubSlotWrites(load: HubLoad): Promise<number> };
  const start = hubSlot(h.now()) - 600;
  // The first report of a pod: its minute's gauges alone.
  assert.equal(await db.hubSlotWrites(loadOf("once", start + 10, { active_stations: 4, active_clients: 2, active_streams: 1 })), 1);
  // Within the same minute: one write of that minute, its share and its gauges.
  assert.equal(await db.hubSlotWrites(loadOf("once", start + 40, { bytes_out: 300, active_stations: 5, active_clients: 3, active_streams: 2 })), 1);
  // Across into the next minute: the minute before (its share) and its own (share and gauges), once each.
  assert.equal(await db.hubSlotWrites(loadOf("once", start + 70, { bytes_out: 600, active_stations: 6, active_clients: 4, active_streams: 3 })), 2);
  // Ending exactly on a minute: the loop stops short of it, so its gauges are written alone.
  assert.equal(await db.hubSlotWrites(loadOf("once", start + 120, { bytes_out: 900, active_stations: 7, active_clients: 5, active_streams: 4 })), 2);
  const rows = await (db as unknown as { sqlRows(q: string, ...a: unknown[]): Promise<Record<string, number>[]> })
    .sqlRows("SELECT slot - ? AS slot, dt, bytes_out, active_stations, active_clients, active_streams FROM hub_slots WHERE pod = 'once' ORDER BY slot", start);
  assert.deepEqual(rows.map((r) => ({ ...r })), [
    { slot: 0, dt: 50, bytes_out: 500, active_stations: 5, active_clients: 3, active_streams: 2 },
    { slot: 60, dt: 60, bytes_out: 400, active_stations: 6, active_clients: 4, active_streams: 3 },
    { slot: 120, dt: 0, bytes_out: 0, active_stations: 7, active_clients: 5, active_streams: 4 },
  ]);
});
