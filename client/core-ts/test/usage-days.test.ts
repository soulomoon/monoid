import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { apply, subscribe } from "./helpers.ts";
import { base, Raw, started, stationLater, stationReplies } from "./station-fixture.ts";
import { dayOf } from "../src/station/usage-part.ts";
import { holdLanguage } from "../src/i18n.ts";
import { buildUsageRollup } from "../src/views/usage-rollup.ts";
import { usageView } from "../src/views/usage.ts";
import { usageIndex } from "../src/db/usage-days.ts";
import { Core } from "../src/core.ts";
import { HostWire } from "../src/station/wire.ts";
import type { J } from "../src/db/collection.ts";

holdLanguage();
const DAY = 86_400_000;
const station = "ws/st";
const scope = "a".repeat(64);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
function fixture(now: number, tz: number, cost: number, owners?: Record<string, string>) {
  const from = dayOf(now, tz).from - 59 * DAY;
  const row = (ago: number, session: string, thread: number, cost: number) => ({
    day: dayOf(now - ago * DAY, tz).day, session, thread, cost, calls: 1, input: 10, output: 15, cacheRead: 0, cacheWrite: 0,
    person: "robot", profile: "a", runtime: "b", model: "c",
  });
  const rows = [row(12, "channel:first", 1, 1), row(4, "", 1, 2), row(0, "chat:other", 2, cost)];
  const threads = { 1: { title: "A", surface: "chat", home: "chat:1" }, 2: { title: "B", surface: "chat", home: "chat:2" } };
  const doc = { from, to: 9223372036854775807, since: from, reading: false, rows, threads, ...(owners ? { owners } : {}), people: {}, profiles: {}, history: { days: [] } };
  const bodies = rows.map((r) => ({ day: r.day, part: 0, body: JSON.stringify({ scope, day: r.day, part: 0, rows: [r], threads }) }));
  const blocks = bodies.map(({ day, part, body }) => ({ day, part, bytes: Buffer.byteLength(body), sha256: sha(body) }));
  return { doc, index: { daily: 1, scope, rollup: buildUsageRollup(doc, tz, 30), to: doc.to, ...(owners ? { owners } : {}), blocks } as J, bodies };
}

// The station's answer as s2-request.md says it: the rows before the last day and the owners left out where asked by their digests.
function kept(index: J, q: URLSearchParams, lie = false): J {
  const rows = index.rollup.rows as J[];
  const before = rows[rows.length - 1][0] as string;
  const older = rows.filter((r) => r[0] < before);
  const prefixSha = sha(scope + "\0" + before + "\0" + JSON.stringify(older));
  const ownersSha = sha(scope + "\0" + JSON.stringify(index.owners));
  const out: J = { ...index, prefixBefore: before, prefixSha: lie ? "b".repeat(64) : prefixSha, prefixKept: false, ownersSha, ownersKept: false };
  if (q.get("prefix") === prefixSha || lie) {
    out.prefixKept = true;
    out.rollup = { ...index.rollup, rows: rows.filter((r) => r[0] >= before) };
  }
  if (q.get("owners") === ownersSha) {
    out.ownersKept = true;
    delete out.owners;
  }
  return out;
}

test("daily usage: an empty first session in the week overrides a managed session earlier in the month", () => {
  const now = Date.UTC(2026, 11, 12, 15);
  const { doc, index } = fixture(now, 0, 1);
  const show = (ok: unknown) => usageView([{ address: station, name: "S", online: true, value: { ok } }], 7, now, 0, null, [], { split: "chats", autoToOwner: true });
  assert.deepEqual(show(index.rollup), show(doc));
});

test("daily usage: the events header selects the index, one changed day, then a 304 without another block", async (t) => {
  const r = await started(base(), 0, undefined, (s) => { s.gate.usageDays = true; });
  try {
    const { core, host } = r;
    const now = host.nowMs(), tz = host.utcOffsetMin(now);
    let f = fixture(now, tz, 1);
    const paths: string[] = [];
    stationReplies(host, (req) => {
      const url = new URL(req.url);
      if (!url.pathname.endsWith("/usage")) return;
      paths.push(url.search);
      const q = url.searchParams;
      const tag = '"' + sha(JSON.stringify(f.index)) + '"';
      if (q.get("daily") === "index") {
        if (req.headers.some(([k, v]) => k.toLowerCase() === "if-none-match" && v === tag)) return new Raw({ status: 304, body: new Uint8Array(0), headers: [["etag", tag]] });
        return new Raw({ status: 200, headers: [["etag", tag], ["content-type", "application/json"]], body: new TextEncoder().encode(JSON.stringify(f.index)) });
      }
      return { daily: 1, scope, blocks: f.bodies.filter((b) => q.get("parts")?.includes(b.day)) };
    });
    const ui = core.connect();
    const values = new Map<number, unknown>();
    const db = core.inner.data.of(station)!;
    subscribe(core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    await host.time.pass(500);
    apply(host, values);
    t.diagnostic(JSON.stringify(paths));
    assert.equal(paths.length, 2);
    assert.match(paths[0]!, /daily=index/);
    assert.match(paths[1]!, /daily=blocks/);
    assert.equal(usageIndex(db, station)?.complete, true);
    assert.equal((values.get(1) as { empty: boolean }).empty, false);
    const held = () => core.inner.data.shared({ topic: "stationUsage", station });
    assert.deepEqual(held(), f.doc);
    assert.equal(db.stationDoc(station, "usage"), undefined);
    f = fixture(now, tz, 8);
    r.push("usage", { from: now });
    await host.time.pass(500);
    t.diagnostic(JSON.stringify(paths.slice(2)));
    assert.deepEqual(held(), f.doc);
    assert.equal(paths[3], "?tz=" + tz + "&daily=blocks&parts=" + f.doc.rows[2]!.day + ".0");
    assert.equal(db.sql.all("SELECT digest FROM usage_block").length, 3);
    core.inner.stations.snapshot(station);
    await host.time.pass(500);
    assert.equal(paths.length, 5);
    assert.match(paths[4]!, /daily=index/);
    assert.equal(core.inner.stations.usageSlots.out, 0);
    core.inner.data.forgetTopic({ topic: "stationUsage", station });
    assert.equal(usageIndex(db, station), undefined);
    assert.equal(db.sql.all("SELECT digest FROM usage_block").length, 0);
  } finally { await r.core.close(); }
});

test("daily usage: a later chart preempts blocked details while totals are visible and CSV waits", async (t) => {
  const { core, host } = await started(base(), 0, undefined, (s) => { s.gate.usageDays = true; });
  try {
    const now = host.nowMs();
    const f = fixture(now, host.utcOffsetMin(now), 1);
    const requests: string[] = [];
    stationLater(host, (req) => {
      if (!req.url.includes("daily=blocks")) return;
      requests.push("blocks");
      return new Promise(() => {});
    });
    stationReplies(host, (req) => {
      const url = new URL(req.url), q = url.searchParams;
      if (q.get("daily") === "index") {
        requests.push("index");
        return f.index;
      }
      if (url.pathname.endsWith("/usage/workload")) {
        requests.push("chart");
        const from = Number(q.get("from")), to = Number(q.get("to")), stepMs = Number(q.get("stepMs"));
        const buckets = [];
        for (let at = from; at < to; at += stepMs) {
          buckets.push({ at, end: Math.min(at + stepMs, to), agentAvgMilli: 1000, agentPeak: 1, jobAvgMilli: 0, jobPeak: 0, taskAvgMilli: 0, taskPeak: 0, totalPeak: 1 });
        }
        return { from, to, stepMs, asOf: Number(q.get("asOf")), cpus: 8, standingCount: 0, buckets };
      }
    });
    const ui = core.connect(), values = new Map<number, unknown>();
    subscribe(core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    await host.time.pass(500);
    apply(host, values);
    assert.deepEqual(requests, ["index", "blocks"]);
    assert.equal((values.get(1) as { empty: boolean }).empty, false);
    assert.throws(() => core.inner.views.usageCsv("ws", 7, undefined, null, true), { code: "unavailable" });
    subscribe(core, ui, 2, { topic: "usageWorkload", scope: "ws", days: 7 });
    subscribe(core, ui, 3, { topic: "usage", scope: "ws", days: 30 });
    await host.time.pass(500);
    apply(host, values);
    t.diagnostic(JSON.stringify(requests));
    assert.deepEqual(requests, ["index", "blocks", "chart", "blocks"]);
    assert.equal((values.get(2) as { empty: boolean }).empty, false);
    assert.equal((values.get(3) as { empty: boolean }).empty, false);
    assert.equal(usageIndex(core.inner.data.of(station)!, station)?.complete, false);
  } finally { await core.close(); }
});

test("daily usage: the rows before today and the owners held are asked by digest, put back, and read whole again where they do not match", async (t) => {
  const r = await started(base(), 0, undefined, (s) => { s.gate.usageDays = true; });
  try {
    const { core, host } = r;
    const now = host.nowMs(), tz = host.utcOffsetMin(now);
    const owners = { "chat:other": "a@example.com" };
    let f = fixture(now, tz, 1, owners);
    let lie = false;
    const asked: string[] = [], sent: J[] = [];
    stationReplies(host, (req) => {
      const url = new URL(req.url), q = url.searchParams;
      if (!url.pathname.endsWith("/usage")) return;
      asked.push(url.search);
      const tag = '"' + sha(JSON.stringify(f.index)) + '"';
      if (q.get("daily") === "index") {
        if (req.headers.some(([k, v]) => k.toLowerCase() === "if-none-match" && v === tag)) return new Raw({ status: 304, body: new Uint8Array(0), headers: [["etag", tag]] });
        const answer = kept(f.index, q, lie);
        sent.push(answer);
        return new Raw({ status: 200, headers: [["etag", tag], ["content-type", "application/json"]], body: new TextEncoder().encode(JSON.stringify(answer)) });
      }
      return { daily: 1, scope, blocks: f.bodies.filter((b) => q.get("parts")?.includes(b.day)) };
    });
    const ui = core.connect();
    const db = core.inner.data.of(station)!;
    const held = () => core.inner.data.shared({ topic: "stationUsage", station });
    subscribe(core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    await host.time.pass(500);
    assert.doesNotMatch(asked[0]!, /prefix=|owners=/);
    assert.deepEqual(held(), f.doc);
    const index = usageIndex(db, station)!;
    assert.equal(index.prefix?.sha, sent[0]!.prefixSha);
    assert.equal(index.owners, sent[0]!.ownersSha);
    // Today moved: the days before and the owners are asked by digest, left out, and put back.
    f = fixture(now, tz, 8, owners);
    r.push("usage", { from: now });
    await host.time.pass(500);
    const second = asked.slice(2);
    t.diagnostic(JSON.stringify(second));
    assert.match(second[0]!, new RegExp("&daily=index&prefix=" + index.prefix!.sha + "&owners=" + index.owners + "$"));
    assert.equal(sent[1]!.prefixKept, true);
    assert.equal(sent[1]!.ownersKept, true);
    assert.equal("owners" in sent[1]!, false);
    assert.equal(sent[1]!.rollup.rows.length, 1);
    assert.deepEqual(held(), f.doc);
    assert.deepEqual(core.inner.data.of(station)!.stationDoc(station, "usage_summary")?.rollup, f.index.rollup);
    // Nothing moved: asked with the digests and the tag, answered 304 (0 B).
    const before = asked.length;
    core.inner.stations.snapshot(station);
    await host.time.pass(500);
    assert.equal(asked.length, before + 1);
    assert.match(asked[before]!, /&prefix=[0-9a-f]{64}&owners=[0-9a-f]{64}$/);
    assert.equal(sent.length, 2);
    // A station that says it kept what this core does not hold is read whole again, once, with nothing asked by digest.
    f = fixture(now, tz, 9, owners);
    lie = true;
    r.push("usage", { from: now });
    await host.time.pass(500);
    const third = asked.slice(before + 1);
    t.diagnostic(JSON.stringify(third));
    assert.match(third[0]!, /&prefix=/);
    assert.doesNotMatch(third[1]!, /prefix=|owners=/);
    assert.equal(third.filter((p) => p.includes("daily=index")).length, 2);
    assert.equal(core.inner.stations.usageSlots.out, 0);
  } finally { await r.core.close(); }
});

test("daily usage: a station gone back to a build without the daily index is read whole as before, and what it said of days is let go of", async (t) => {
  const r = await started(base(), 0, undefined, (s) => { s.gate.usageDays = true; });
  try {
    const { core, host } = r;
    const now = host.nowMs(), tz = host.utcOffsetMin(now);
    const f = fixture(now, tz, 1);
    const asked: string[] = [];
    stationReplies(host, (req) => {
      const url = new URL(req.url), q = url.searchParams;
      if (!url.pathname.endsWith("/usage")) return;
      asked.push(url.search);
      if (q.get("daily") === "index") return f.index;
      if (q.get("daily") === "blocks") return { daily: 1, scope, blocks: f.bodies.filter((b) => q.get("parts")?.includes(b.day)) };
      return f.doc;
    });
    const ui = core.connect();
    const db = core.inner.data.of(station)!;
    subscribe(core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    await host.time.pass(500);
    assert.equal(usageIndex(db, station)?.complete, true);
    r.gate.usageDays = false;
    r.end();
    await host.time.pass(10_000);
    t.diagnostic(JSON.stringify(asked));
    const later = asked.slice(2);
    assert.ok(later.length >= 1, JSON.stringify(asked));
    assert.ok(later.every((p) => !p.includes("daily=")), JSON.stringify(later));
    assert.equal(usageIndex(db, station), undefined);
    assert.equal(db.sql.all("SELECT digest FROM usage_block").length, 0);
    assert.deepEqual(core.inner.data.shared({ topic: "stationUsage", station }), f.doc);
    assert.equal(core.inner.stations.usageSlots.out, 0);
  } finally { await r.core.close(); }
});

test("daily usage: restarted before its stream opens, nothing is read whole and the days kept stay; then by day 304, and an older build whole", async (t) => {
  const r = await started(base(), 0, undefined, (s) => { s.gate.usageDays = true; });
  const { host } = r;
  let core = r.core;
  try {
    const now = host.nowMs(), tz = host.utcOffsetMin(now);
    const f = fixture(now, tz, 1, { "chat:other": "a@example.com" });
    const asked: string[] = [];
    let sent = 0;
    stationReplies(host, (req) => {
      const url = new URL(req.url), q = url.searchParams;
      if (!url.pathname.endsWith("/usage")) return;
      asked.push(url.search);
      const tag = '"' + sha(JSON.stringify(f.index)) + '"';
      if (q.get("daily") === "index") {
        if (req.headers.some(([k, v]) => k.toLowerCase() === "if-none-match" && v === tag)) return new Raw({ status: 304, body: new Uint8Array(0), headers: [["etag", tag]] });
        sent++;
        return new Raw({ status: 200, headers: [["etag", tag], ["content-type", "application/json"]], body: new TextEncoder().encode(JSON.stringify(kept(f.index, q))) });
      }
      if (q.get("daily") === "blocks") return { daily: 1, scope, blocks: f.bodies.filter((b) => q.get("parts")?.includes(b.day)) };
      return f.doc;
    });
    const blocks = () => core.inner.data.of(station)!.sql.all("SELECT digest FROM usage_block").length;
    const open = async () => {
      subscribe(core, core.connect(), 1, { topic: "usage", scope: "ws", days: 7 });
      await host.time.pass(500);
    };
    await open();
    assert.equal(usageIndex(core.inner.data.of(station)!, station)?.complete, true);
    assert.equal(blocks(), 3);
    const restart = async () => {
      await core.close();
      r.gate.stream = "held";
      core = await Core.create(host, { clock: host.time.clock, sample: 0, wire: () => new HostWire(host) });
      await host.time.pass(500);
    };
    // Restarted: its stream not yet open, the page shown reads nothing, and what is kept stays.
    await restart();
    const before = asked.length;
    await open();
    assert.deepEqual(asked.slice(before), []);
    assert.equal(blocks(), 3);
    r.gate.stream = "open";
    await host.time.pass(500);
    const opened = asked.slice(before);
    t.diagnostic(JSON.stringify(opened));
    assert.equal(opened.length, 1);
    assert.match(opened[0]!, /&daily=index&prefix=[0-9a-f]{64}&owners=[0-9a-f]{64}$/);
    assert.equal(sent, 1);
    assert.equal(blocks(), 3);
    assert.equal(core.inner.stations.usageSlots.out, 0);
    // An older build: as its stream opens without the header, it is read whole as before.
    await restart();
    r.gate.usageDays = false;
    const older = asked.length;
    await open();
    assert.deepEqual(asked.slice(older), []);
    r.gate.stream = "open";
    await host.time.pass(500);
    const whole = asked.slice(older);
    t.diagnostic(JSON.stringify(whole));
    assert.ok(whole.length >= 1 && whole.every((p) => !p.includes("daily=")), JSON.stringify(whole));
    assert.deepEqual(core.inner.data.shared({ topic: "stationUsage", station }), f.doc);
  } finally { await core.close(); }
});
