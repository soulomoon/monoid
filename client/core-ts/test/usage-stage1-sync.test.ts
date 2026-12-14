// The usage page's first open and reconnects across a workspace of stations: a held read brought up to date by its
// last days alone (`usage-part.ts` `usageDelta`, its own ETag kept for its path), at most `MAX_CONCURRENT_USAGE`
// `/usage` and `MAX_CONCURRENT_WORKLOAD` `/usage/workload` reads out at once (`read-slots.ts`), a station's workload
// windows only after its `/usage` read, a window just moved on shown as the one kept nearest it, and the 30-day page
// read of its own rollup (`usage-rollup.ts`), the same to the cent as the 60-day documents say.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Effect } from "effect";
import { DatabaseSync } from "node:sqlite";
import { frozen } from "../src/db/collection.ts";
import { CoreError } from "../src/error.ts";
import { KEPT, keptTriggers, openKept } from "../src/db/kept.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { holdLanguage } from "../src/i18n.ts";
import { MAX_CONCURRENT_USAGE, MAX_CONCURRENT_WORKLOAD, MAX_INFLIGHT, ReadSlots, USAGE_BUDGET } from "../src/station/read-slots.ts";
import { dayOf, USAGE_DELTA_MOST_MS, withPart, usageDelta, usageSameHistoryPrefix, usageSamePricesPrefix, usageTagTz, priceModelKey, type UsageHeldMeta } from "../src/station/usage-part.ts";
import { HostWire } from "../src/station/wire.ts";
import type { FakeHost } from "../src/testing.ts";
import { buildUsageRollup, isUsageRollup, usageRollupKey } from "../src/views/usage-rollup.ts";
import { usageViewCore, type Source } from "../src/views/usage.ts";
import { workloadWindow } from "../src/views/usage-workload.ts";
import { apply, signIn, subscribe } from "./helpers.ts";
import { Core } from "../src/core.ts";
import { base, Raw, started, stationReplies } from "./station-fixture.ts";

holdLanguage();

// deno-lint-ignore no-explicit-any
type J = any;
const DAY = 86_400_000;
const enc = new TextEncoder();

/// A station's 60 days: chats titled, deleted, Comma-managed and automated (owned) ones, every day a little different.
/// A history's days as the station counts them of its rows (each day's tokens and calls).
function historyOf(rows: J[]): J[] {
  const by = new Map<string, { tokens: number; calls: number }>();
  for (const r of rows) {
    const at = by.get(r.day) ?? { tokens: 0, calls: 0 };
    at.tokens += r.input + r.cacheRead + r.cacheWrite + r.output;
    at.calls += r.calls;
    by.set(r.day, at);
  }
  return [...by].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([day, v]) => ({ day, runtime: "", model: null, ...v }));
}

function sixtyDays(now: number, offset: number, idx: number, chats: number, bump = 0, cards = 1, decimals = false): J {
  const today = dayOf(now, offset);
  const from = today.from - 59 * DAY;
  const rows: J[] = [];
  const threads: J = {};
  const owners: J = {};
  const models = ["claude-sonnet-4-6", "claude-opus-5-5", "gpt-5.4", "unpriced-local-x"];
  for (let d = 0; d < 60; d++) {
    const day = dayOf(today.from - d * DAY, offset).day;
    for (let c = 0; c < chats; c++) {
      if ((c + d) % 5 === 4) continue;
      const tid = 1000 + idx * 1000 + c;
      const session = c === chats - 1 ? `channel:cmft-${idx}` : `s-${idx}-${c}`;
      if (c % 7 !== 3) threads[String(tid)] = { title: c % 9 === 0 ? "" : `Chat ${idx}-${c % 11}`, surface: c % 4 ? "chat" : "slack", home: session, archived: c % 6 === 0 };
      const auto = c % 5 === 0;
      if (auto && c !== chats - 1) owners[session] = c % 10 === 0 ? "lin@example.com" : "ana@example.com";
      const model = models[(c + d) % models.length]!;
      rows.push({ day, session, thread: c === chats - 1 ? null : tid, person: auto ? "system:auto" : c % 2 ? "lin@example.com" : "ana@example.com",
        profile: c % 2 ? "p-api" : "p-sub", runtime: "claude", model, calls: 1 + ((c * 7 + d) % 9) + (d === 0 ? bump : 0),
        input: 1000 * (c + 1) + d, cacheRead: 300 * c, cacheWrite: 50 * d, output: 120 + c + (d === 0 ? bump : 0),
        // (eighths of a dollar, or thousandths that sum to half cents, which added in another order in doubles could round
        // either way: both cores add them up in billionths, whole numbers)
        cost: model === "unpriced-local-x" ? null : decimals ? ((c * 7 + d * 13 + idx) % 81) / 1000 + 0.005 * ((c + d) % 2) : Math.round(((chats - c) * 0.37 + d * 0.11) * 8) / 8 });
    }
  }
  return { from, to: now, since: from - 10 * DAY, reading: false, rows, threads, owners,
    people: { "lin@example.com": { id: "lin@example.com", name: "Lin", email: "lin@example.com" }, "ana@example.com": { id: "ana@example.com", name: "Ana", email: "ana@example.com" } },
    profiles: { "p-api": { name: "API", access: { kind: "anthropic-api" } }, "p-sub": { name: "Max", access: { kind: "subscription" } } },
    prices: { note: "x", rows: [{ model: "claude-sonnet-4-6", input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 }] },
    history: { days: historyOf(rows), cards, picked: 1, places: { chat: 1 }, archived: 0, remoteRuns: 0 } };
}

test("the 30-day rollup says what the 60-day documents say, every split, owners or not, days later, the period before too", () => {
  const now = Date.UTC(2026, 11, 11, 15, 0, 0);
  const offset = 480;
  for (const decimals of [false, true]) {
  const docs = [frozen(sixtyDays(now, offset, 0, 26, 0, 1, decimals)), frozen(sixtyDays(now, offset, 1, 31, 0, 1, decimals))];
  const r30 = docs.map((d) => frozen(buildUsageRollup(d, offset, 30)!));
  const r7 = docs.map((d) => frozen(buildUsageRollup(d, offset, 7)!));
  for (const r of r30) assert.equal(isUsageRollup(r), true);
  // The 7-day rollup and its key are as they were: the same object whichever way it is asked.
  assert.equal(usageRollupKey(offset), "7:480");
  assert.equal(usageRollupKey(offset, 30), "30:480");
  assert.deepEqual(buildUsageRollup(docs[0], offset), r7[0]);
  // Every day of the 60 counted in both (what the period before is said against), the details of 30 in the 30-day one.
  assert.deepEqual(Object.keys(r30[0].dayTotals), Object.keys(r7[0].dayTotals));
  assert.ok(new Set(r30[0].rows.map((r) => r[0])).size === 30 && new Set(r7[0].rows.map((r) => r[0])).size === 7);
  const source = (vs: J[]): Source[] => vs.map((v, i) => ({ address: `ws/s${i}`, name: `Station ${i}`, online: true, value: { ok: v } }));
  const me = { id: "u-lin", email: "lin@example.com" };
  const members = [{ id: "u-lin", name: "Lin", email: "lin@example.com" }, { id: "u-ana", name: "Ana", email: "ana@example.com" }];
  for (const plusDays of [0, 1, 5, 29]) {
    const t = now + plusDays * DAY;
    for (const split of [undefined, "people", "chats", "profiles", "models"] as const) {
      for (const autoToOwner of [false, true]) {
        const whole = usageViewCore(source(docs), 30, t, offset, me, members, { split, autoToOwner });
        const rolled = usageViewCore(source(r30), 30, t, offset, me, members, { split, autoToOwner });
        assert.deepEqual(rolled.view, whole.view, `30d +${plusDays} split=${String(split)} owners=${autoToOwner} decimals=${decimals}`);
        const week = usageViewCore(source(r7), 7, t, offset, me, members, { split, autoToOwner });
        assert.deepEqual(week.view, usageViewCore(source(docs), 7, t, offset, me, members, { split, autoToOwner }).view, `7d +${plusDays} split=${String(split)}`);
      }
    }
  }
  }
});

test("read slots: at most `most` out, the rest in the order they asked; a key woken keeps its place till its task takes it or ends", () => {
  assert.equal(MAX_CONCURRENT_USAGE, 3);
  assert.equal(MAX_CONCURRENT_WORKLOAD, 3);
  const s = new ReadSlots(3);
  assert.deepEqual(["a", "b", "c", "d", "e", "d"].map((k) => s.take(k)), [true, true, true, false, false, false]);
  assert.equal(s.take("a"), true, "a key out takes its own place again");
  assert.equal(s.out, 3);
  s.release("b");
  assert.deepEqual(s.turns(), ["d"], "first come, first served: d woken for b's place");
  assert.equal(s.take("z"), false, "a newcomer never takes the place kept for the woken");
  assert.equal(s.holds("d"), false, "a woken key holds nothing till its task takes it");
  assert.equal(s.take("d"), true);
  s.release("zz");
  assert.deepEqual(s.turns(), [], "a key holding nothing frees nothing");
  s.release("c");
  assert.deepEqual(s.turns(), ["e"]);
  s.settle("e");
  assert.equal(s.waits("e"), false, "a woken task dropped before it ran holds nothing");
  assert.deepEqual(s.turns(), ["z"], "its place goes on to the next");
  s.forget("z");
  s.take("f");
  s.take("g");
  s.forgetWhere((k) => k === "a" || k === "f");
  assert.deepEqual(s.turns(), ["g"], "a dropped workspace's places go to those still waiting");
  assert.equal(s.out, 1);
  assert.equal(s.peak, 3);
});

test("usageDelta: the days since the day before what is held was confirmed, with the history, across a day rolled over, else none", () => {
  const offset = 0;
  const now = Date.UTC(2026, 11, 11, 10, 0, 0);
  const today = dayOf(now, offset);
  const yesterday = dayOf(now - DAY, offset);
  const from = today.from - 59 * DAY;
  const meta = (m: Partial<UsageHeldMeta>): UsageHeldMeta => ({ from, detailsPreparing: false, historyPending: false, hasHistory: true, historyUnavailable: false, hasRemoteRuns: false, confirmed: now - 3_600_000, reading: false, wholeAt: now - 3_600_000, tz: offset, ...m });
  const at = { from, now, offset, changed: null, wantRemoteRuns: false };
  assert.deepEqual(usageDelta(meta({}), at), { part: yesterday, rolled: false, history: true }, "confirmed an hour ago: from yesterday (a call recorded late over midnight), with the history");
  assert.deepEqual(usageDelta(meta({ confirmed: today.from + 30_000 }), at), { part: dayOf(now - 2 * DAY, offset), rolled: false, history: true }, "a minute's slack back over midnight, and the day before");
  assert.deepEqual(usageDelta(meta({ from: from - DAY, confirmed: now - DAY }), at), { part: dayOf(now - 2 * DAY, offset), rolled: true, history: true }, "a day rolled over: from the day before yesterday");
  assert.equal(usageDelta(meta({ from: from - 3_600_000 }), at), null, "a time zone moved an hour: whole");
  assert.equal(usageDelta(meta({ from: from - DAY - 3_600_000, confirmed: now - DAY }), at), null, "a day rolled over across a time zone's change: whole");
  // (summer time ended over the night, a day of 25 hours; a half-hour one, as Lord Howe Island's: whole either way)
  const dst = (was: number, is: number) => usageDelta(meta({ from: dayOf(now, was).from - 59 * DAY, tz: was }), { ...at, offset: is, from: dayOf(now, is).from - 59 * DAY });
  assert.equal(dst(60, 0), null, "summer time ended: whole");
  assert.equal(dst(0, 60), null, "summer time began, a day of 23 hours: whole");
  assert.equal(dst(630, 660), null, "half an hour moved: whole");
  assert.notEqual(dst(60, 60), null, "the same zone: the part");
  // (+12:00 to -12:00: a whole day apart, which `from` alone takes for a day rolled over; the tag's zone says otherwise)
  assert.equal(Math.abs(dayOf(now, 720).from - dayOf(now, -720).from) % DAY, 0, "a whole number of days apart: the 60 days' from alone cannot tell");
  const tag = (tz: number, f = 1) => `/usage?from=${f}&tz=${tz}&history=1&historyFrom=0&historyTo=1&remoteRuns=0&remoteFrom=1`;
  assert.equal(usageTagTz(tag(720)), 720);
  assert.equal(usageTagTz(tag(-720)), -720);
  assert.equal(usageTagTz(`/usage?from=1&tz=480`), 480, "its last parameter");
  assert.equal(usageTagTz(null), null, "no tag");
  assert.equal(dst(720, -720), null, "+12:00 read whole, -12:00 now: whole");
  // (what is held says no zone (read by a core from before): its tag's, else none known, whole; a live event too)
  assert.notEqual(usageDelta(meta({ tz: null }), { ...at, tag: tag(offset) }), null, "the tag's zone, this one: the part");
  assert.equal(usageDelta(meta({ tz: null }), { ...at, tag: tag(720) }), null, "the tag's zone another: whole");
  assert.equal(usageDelta(meta({ tz: null }), { ...at, changed: now - 1000 }), null, "no zone known, no tag (a station saying no ETag): whole, a live event's day too");
  // (read whole at least once a week: parts and their 304s never put it off; a 304 of the 60 days' own path counts)
  assert.equal(usageDelta(meta({ wholeAt: now - USAGE_DELTA_MOST_MS - 1 }), at), null, "read whole over a week ago: whole");
  assert.equal(usageDelta(meta({ wholeAt: now - USAGE_DELTA_MOST_MS - 1 }), { ...at, changed: now - 1000 }), null, "a live event's too");
  assert.equal(usageDelta(meta({ wholeAt: null }), at), null, "never read whole as far as is known: whole");
  assert.notEqual(usageDelta(meta({ wholeAt: null }), { ...at, tag: tag(offset, from) }), null, "the 60 days' own tag confirmed an hour ago: as read whole then");
  assert.equal(usageDelta(meta({ wholeAt: null }), { ...at, tag: tag(offset, from + DAY) }), null, "a part's tag says nothing of a whole read");
  assert.equal(usageDelta(meta({ confirmed: now - USAGE_DELTA_MOST_MS - 1 }), at), null, "away over a week: whole");
  assert.equal(usageDelta(meta({ from: from - 8 * DAY, confirmed: now - DAY }), at), null, "the 60 days moved over a week: whole");
  assert.equal(usageDelta(meta({ historyPending: true }), at), null, "what is held was not whole");
  assert.equal(usageDelta(meta({ hasHistory: false, historyUnavailable: true }), at), null, "no history to check what is held against: whole");
  assert.equal(usageDelta(meta({ confirmed: null }), at), null, "never confirmed");
  assert.equal(usageDelta(meta({ reading: true }), at), null, "the station was still reading what was spent: whole");
  assert.equal(usageDelta(meta({ reading: true }), { ...at, pending: now - 1000 }), null, "an event pending never skips the reading guard on a reconnect");
  assert.deepEqual(usageDelta(meta({ confirmed: now - DAY }), { ...at, pending: now - 1000 }), { part: dayOf(now - 2 * DAY, offset), rolled: false, history: true }, "confirmed yesterday, an event pending today: a reconnect reads from the day before yesterday");
  assert.deepEqual(usageDelta(meta({}), { ...at, pending: now - 3 * DAY }), { part: dayOf(now - 3 * DAY, offset), rolled: false, history: true }, "an event's day pending before what was confirmed: read from it");
  assert.deepEqual(usageDelta(meta({ reading: true }), { ...at, changed: now - 1000 }), { part: today, rolled: false, history: false }, "an event's day is read whatever, without the history");
  assert.equal(usageDelta(meta({}), { ...at, wantRemoteRuns: true }), null, "the fleet card wants remote runs held does not have");
  assert.deepEqual(usageDelta(meta({ confirmed: null }), { ...at, changed: now - 2 * DAY }), { part: dayOf(now - 2 * DAY, offset), rolled: false, history: false }, "a live event's day");
});

test("usageSameHistoryPrefix: a day before the part the station says otherwise of (a call recorded late) is not stitched", () => {
  const h = (days: [string, number, number][]) => ({ history: { days: days.map(([day, tokens, calls]) => ({ day, runtime: "", model: null, tokens, calls })) } });
  const held = h([["2026-12-09", 100, 9], ["2026-12-10", 50, 5], ["2026-12-11", 10, 1]]);
  assert.equal(usageSameHistoryPrefix(held, h([["2026-12-09", 100, 9], ["2026-12-10", 50, 5], ["2026-12-11", 99, 7]]), "2026-10-13", "2026-12-10"), true, "only the part's days moved");
  assert.equal(usageSameHistoryPrefix(held, h([["2026-12-09", 600, 59], ["2026-12-10", 50, 5]]), "2026-10-13", "2026-12-10"), false, "a day before the part moved");
  assert.equal(usageSameHistoryPrefix(held, h([["2026-12-08", 1, 1], ["2026-12-09", 100, 9]]), "2026-10-13", "2026-12-10"), false, "a day before the part came");
  assert.equal(usageSameHistoryPrefix(held, { historyUnavailable: true }, "2026-10-13", "2026-12-10"), false, "no history: not stitched");
});

/// A wire telling which station a request is for (`x-test-station`).
class TaggedWire extends HostWire {
  // deno-lint-ignore no-explicit-any
  override request(station: any, head: any, body: Uint8Array, wrote?: (n: number) => void, guard?: () => boolean) {
    return super.request(station, { ...head, headers: [...head.headers, ["x-test-station", String(station.address ?? station)]] }, body, wrote, guard);
  }
}

type Rec = { station: string; path: string; status: number; bytes: number; inm: string | undefined };

/// `n` stations answering `/usage` (each its part, its ETag of its data and path) and `/usage/workload`, every
/// answer 300 ms on the wire: what is out at once counted, and a window read while its station's `/usage` is out.
async function stations(n: number, opts: { noEtag?: boolean; partPrices?: string[] } = {}) {
  const ids = Array.from({ length: n }, (_, i) => (i === 0 ? "st" : `st${i}`));
  const s = await started(base(), 0, (h) => new TaggedWire(h), (st) => {
    st.cloud.also = { stations: ids.map((id, i) => ({ id, name: `studio${i}`, online: true, last_seen: null })) };
  });
  const host = s.host as FakeHost;
  const offset = host.utcOffsetMin(host.nowMs());
  const docs = new Map<string, { v: number; doc: J }>();
  ids.forEach((id, i) => docs.set(`ws/${id}`, { v: 1, doc: sixtyDays(host.nowMs(), offset, i, 6) }));
  const recs: Rec[] = [];
  const live = { usage: 0, usagePeak: 0, workload: 0, workloadPeak: 0, beside: 0 };
  const usageOut = new Set<string>();
  stationReplies(host, (req) => {
    const st = req.headers.find(([k]) => k === "x-test-station")?.[1] ?? "?";
    const path = req.url.replace(/^https:\/\/stillfail\.test\/admin\/api/, "");
    const inm = req.headers.find(([k]) => k.toLowerCase() === "if-none-match")?.[1];
    const d = docs.get(st);
    if (d === undefined) return undefined;
    if (path.startsWith("/usage?")) {
      const tag = `"${d.v}-${createHash("sha1").update(path).digest("hex").slice(0, 8)}"`;
      if (!opts.noEtag && inm === tag) return new Raw({ status: 304, headers: [["etag", tag]], body: new Uint8Array(0) });
      const q = new URL(path, "http://x").searchParams;
      const asked = Number(q.get("from"));
      const { history, ...rest } = d.doc;
      let part = asked > d.doc.from ? { ...rest, from: asked, rows: (d.doc.rows as J[]).filter((r) => r.day >= dayOf(asked, offset).day) } : rest;
      // (as the station says prices: its own table's, and those of the models its rows use)
      if (opts.partPrices !== undefined && asked > d.doc.from && typeof part.prices === "object" && part.prices !== null) {
        const used = new Set((part.rows as J[]).map((r) => priceModelKey(String(r.model))));
        part = { ...part, prices: { ...part.prices, rows: (part.prices.rows as J[]).filter((p) => opts.partPrices!.includes(p.model) || used.has(p.model)) } };
      }
      return new Raw({ status: 200, headers: [["content-type", "application/json"], ...(opts.noEtag ? [] : [["etag", tag] as [string, string]])], body: enc.encode(JSON.stringify(q.get("history") === "1" ? { ...part, history } : part)) });
    }
    if (path.startsWith("/usage/workload?")) {
      const q = new URL(path, "http://x").searchParams;
      const from = Number(q.get("from")), to = Number(q.get("to")), stepMs = Number(q.get("stepMs"));
      const tag = `"w${d.v}-${from}-${to}-${stepMs}"`;
      if (inm === tag) return new Raw({ status: 304, headers: [["etag", tag], ["x-stillfail-as-of", String(Math.min(to, host.nowMs()))]], body: new Uint8Array(0) });
      const buckets = [];
      for (let at = from; at < to && buckets.length < 160; at += stepMs) buckets.push({ at, end: Math.min(at + stepMs, to), agentAvgMilli: 1000 * d.v, agentPeak: d.v, jobAvgMilli: 0, jobPeak: 0, taskAvgMilli: 0, taskPeak: 0, totalPeak: d.v });
      return new Raw({ status: 200, headers: [["content-type", "application/json"], ["etag", tag]], body: enc.encode(JSON.stringify({ from, to, stepMs, asOf: Number(q.get("asOf")), cpus: 8, standingCount: 0, buckets })) });
    }
    return undefined;
  });
  const orig = host.fetch.bind(host);
  // deno-lint-ignore no-explicit-any
  (host as any).fetch = (req: any) => {
    const path = String(req.url).replace(/^https:\/\/stillfail\.test\/admin\/api/, "");
    const st = req.headers.find(([k]: [string]) => k === "x-test-station")?.[1] ?? "?";
    const inm = req.headers.find(([k]: [string]) => k.toLowerCase() === "if-none-match")?.[1];
    const isUsage = path.startsWith("/usage?");
    const isWl = path.startsWith("/usage/workload?");
    if (!isUsage && !isWl) return orig(req);
    return Effect.gen(function* () {
      if (isUsage) { live.usage++; live.usagePeak = Math.max(live.usagePeak, live.usage); usageOut.add(st); }
      if (isWl) { live.workload++; live.workloadPeak = Math.max(live.workloadPeak, live.workload); if (usageOut.has(st)) live.beside++; }
      yield* Effect.sleep(300);
      const r = yield* orig(req);
      if (isUsage) { live.usage--; usageOut.delete(st); }
      if (isWl) live.workload--;
      recs.push({ station: st, path, status: r.status, bytes: r.body.length, inm });
      return r;
    });
  };
  return { ...s, host, ids, docs, recs, live };
}

test("usageSamePricesPrefix: a price changed of a model the days before the part were spent on is not stitched", () => {
  const price = (model: string, input: number) => ({ model, input, cacheRead: 0.3, cacheWrite: 3.75, output: 15 });
  const held = { rows: [{ day: "2026-12-09", model: "m-a" }, { day: "2026-12-10", model: "m-b" }, { day: "2026-12-11", model: "m-c" }], prices: { note: "x", rows: [price("m-a", 3), price("m-b", 3), price("m-c", 3)] } };
  const answer = (rows: J[]) => ({ rows: [], prices: { note: "x", rows } });
  assert.equal(usageSamePricesPrefix(held, answer([price("m-a", 3), price("m-b", 3), price("m-c", 9)]), "2026-12-11"), true, "a model of the part's days alone repriced");
  assert.equal(usageSamePricesPrefix(held, answer([price("m-a", 6), price("m-b", 3), price("m-c", 3)]), "2026-12-11"), false, "one of the days before repriced (3 -> 6)");
  assert.equal(usageSamePricesPrefix(held, answer([price("m-b", 3), price("m-c", 3)]), "2026-12-11"), true, "one of the older days' alone left out of the part's prices (the station says those its rows use)");
  assert.equal(usageSamePricesPrefix(held, { rows: [{ day: "2026-12-11", model: "m-a" }], prices: { rows: [price("m-b", 3), price("m-c", 3)] } }, "2026-12-11"), false, "one the part's rows use, left unpriced: lost");
  // (as the station keys its prices: the model key, less its `[…]`)
  const named = { rows: [{ day: "2026-12-09", model: "anthropic/claude-sonnet-4-6[1m]" }], prices: { rows: [price("claude-sonnet-4-6", 3)] } };
  assert.equal(priceModelKey("anthropic/claude-sonnet-4-6[1m]"), "claude-sonnet-4-6");
  assert.equal(usageSamePricesPrefix(named, answer([price("claude-sonnet-4-6", 3)]), "2026-12-11"), true, "its key's price as it was");
  assert.equal(usageSamePricesPrefix(named, answer([price("claude-sonnet-4-6", 6)]), "2026-12-11"), false, "its key repriced (3 -> 6)");
  assert.equal(usageSamePricesPrefix({ ...held, prices: { rows: [price("m-b", 3)] } }, answer([price("m-a", 3), price("m-b", 3)]), "2026-12-11"), false, "one priced now that was not");
  assert.equal(usageSamePricesPrefix(held, { rows: [] }, "2026-12-11"), true, "no prices said: nothing against it");
});

test("withPart: a part's rows' model it no longer prices is no longer priced; a model of older days alone keeps its price", () => {
  const price = (model: string) => ({ model, input: 3 });
  const held = { rows: [{ day: "2026-12-01", model: "old-model", calls: 1 }, { day: "2026-12-11", model: "told-model", calls: 1 }], prices: { rows: [price("old-model"), price("told-model")] } };
  const part = { rows: [{ day: "2026-12-11", model: "told-model", calls: 1 }], prices: { rows: [] } };
  const merged = withPart(held, part, "2026-12-11", 0) as J;
  assert.deepEqual((merged.prices.rows as J[]).map((p) => p.model), ["old-model"]);
});

test("12 stations: 3 cold `/usage` and workload reads out at once, small parts as many as fit, windows after their station's `/usage`; reconnects read the last days, idle ones 304", async () => {
  const r = await stations(12);
  try {
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    subscribe(r.core, ui, 2, { topic: "usageWorkload", scope: "ws", days: 7 });
    for (let i = 0; i < 80; i++) await r.host.time.pass(100);
    const cold = r.recs.filter((x) => x.path.startsWith("/usage?"));
    assert.equal(cold.length, 12, "each station's 60 days read once");
    assert.equal(r.live.usagePeak, 3, "never more than 3 `/usage` reads out");
    assert.ok(r.live.workloadPeak <= 3, `never more than 3 workload reads out, got ${r.live.workloadPeak}`);
    assert.equal(r.live.beside, 0, "no window read while its station's `/usage` is out");
    assert.equal(r.recs.filter((x) => x.path.startsWith("/usage/workload?")).length, 12, "every station's window read once its `/usage` answered");
    assert.equal(r.core.inner.stations.usageSlots.out, 0, "every place given back");
    // 8 busy stations record more today; 4 idle ones nothing. A reconnect asks each for today alone.
    const busy = new Set(r.ids.slice(0, 8).map((id) => `ws/${id}`));
    for (let round = 0; round < 2; round++) {
      await r.host.time.pass(60_000);
      for (const st of busy) {
        const d = r.docs.get(st)!;
        d.v++;
        d.doc = sixtyDays(r.host.nowMs(), r.host.utcOffsetMin(r.host.nowMs()), r.ids.indexOf(st.slice(3)), 6, d.v);
      }
      r.recs.length = 0;
      r.live.usagePeak = 0;
      for (const id of r.ids) r.core.inner.stations.snapshot(`ws/${id}`);
      for (let i = 0; i < 30; i++) await r.host.time.pass(100);
      const parts = r.recs.filter((x) => x.path.startsWith("/usage?"));
      // (each part weighs what its station's last answer brought, a few KB: as many as MAX_INFLIGHT go, not 3)
      assert.equal(r.live.usagePeak, MAX_INFLIGHT, `round ${round}: small parts MAX_INFLIGHT at once`);
      assert.ok(r.core.inner.stations.usageSlots.peakBytes <= USAGE_BUDGET, `round ${round}: never more than the budget out`);
      const today = dayOf(r.host.nowMs(), r.host.utcOffsetMin(r.host.nowMs()));
      const yesterday = dayOf(r.host.nowMs() - DAY, r.host.utcOffsetMin(r.host.nowMs()));
      for (const x of parts) assert.ok(x.path.startsWith(`/usage?from=${yesterday.from}&`) && x.path.includes("history=1"), `round ${round}: yesterday and today, with the history: ${x.path}`);
      for (const st of r.ids.map((id) => `ws/${id}`)) {
        const mine = parts.filter((x) => x.station === st);
        assert.ok(mine.length >= 1, `round ${round}: ${st} asked`);
        if (round === 1 && !busy.has(st)) assert.equal(mine[0]!.status, 304, `round 1: idle ${st} answered 304 on its part's own ETag`);
        if (busy.has(st)) assert.equal(mine[0]!.status, 200, `round ${round}: busy ${st} answered its last day`);
      }
      // What is held is the station's 60 days as they are now: each day once, today's calls the newest.
      for (const st of busy) {
        const held = r.core.inner.data.shared({ topic: "stationUsage", station: st }) as J;
        assert.equal(held.rows.length, r.docs.get(st)!.doc.rows.length, `${st}: no day twice`);
        assert.deepEqual(held.rows.filter((x: J) => x.day === today.day), r.docs.get(st)!.doc.rows.filter((x: J) => x.day === today.day), `${st}: today as the station has it`);
        assert.equal(r.core.inner.data.syncTag(st, "usage")?.scope.startsWith(`/usage?from=${yesterday.from}&`), true, `${st}: the part's ETag kept for its path`);
      }
    }
  } finally {
    await r.core.close();
  }
});

test("offline, a station recorded a call late on a day before the part and its history's cards moved: the reconnect reads whole", async () => {
  const r = await stations(1);
  try {
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    const offset = r.host.utcOffsetMin(r.host.nowMs());
    const day3 = dayOf(r.host.nowMs() - 3 * DAY, offset).day;
    // (while away: three days ago's first row 9 calls -> 59; the history's cards 1 -> 11)
    const d = r.docs.get("ws/st")!;
    d.v++;
    const doc = sixtyDays(r.host.nowMs(), offset, 0, 6, 0, 11);
    const late = (doc.rows as J[]).find((x) => x.day === day3)!;
    late.calls = 59;
    doc.history = { ...doc.history, days: historyOf(doc.rows) };
    d.doc = doc;
    r.recs.length = 0;
    await r.host.time.pass(60_000);
    r.core.inner.stations.snapshot("ws/st");
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    const asked = r.recs.filter((x) => x.path.startsWith("/usage?")).map((x) => x.path);
    const whole = asked.findIndex((p) => p.startsWith(`/usage?from=${d.doc.from}&`));
    assert.ok(whole >= 1 && !asked[0]!.startsWith(`/usage?from=${d.doc.from}&`), `a part, then the 60 days whole: ${JSON.stringify(asked)}`);
    const held = r.core.inner.data.shared({ topic: "stationUsage", station: "ws/st" }) as J;
    assert.equal((held.rows as J[]).find((x) => x.day === day3 && x.session === late.session)?.calls, 59, "the call recorded late is held");
    assert.equal(held.history.cards, 11, "the history's cards as the station says them");
    assert.equal((held.rows as J[]).length, (d.doc.rows as J[]).length, "no day twice");
  } finally {
    await r.core.close();
  }
});

test("a reconnect where only today moved stitches the part: no whole read", async () => {
  const r = await stations(1);
  try {
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    const d = r.docs.get("ws/st")!;
    d.v++;
    d.doc = sixtyDays(r.host.nowMs(), r.host.utcOffsetMin(r.host.nowMs()), 0, 6, 4);
    r.recs.length = 0;
    await r.host.time.pass(60_000);
    r.core.inner.stations.snapshot("ws/st");
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    const asked = r.recs.filter((x) => x.path.startsWith("/usage?"));
    assert.equal(asked.filter((x) => x.path.startsWith(`/usage?from=${d.doc.from}&`)).length, 0, `never whole: ${JSON.stringify(asked.map((x) => x.path))}`);
    const held = r.core.inner.data.shared({ topic: "stationUsage", station: "ws/st" }) as J;
    const key = (x: J) => `${x.day}\u0001${x.session}`;
    const sorted = (rows: J[]) => [...rows].sort((a, b) => (key(a) < key(b) ? -1 : 1));
    assert.deepEqual(sorted(held.rows), sorted(d.doc.rows), "what is held is the station's 60 days");
  } finally {
    await r.core.close();
  }
});

test("a live `usage` event reads its day and keeps the part's ETag", async () => {
  const r = await stations(1);
  try {
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    const d = r.docs.get("ws/st")!;
    d.v++;
    d.doc = sixtyDays(r.host.nowMs(), r.host.utcOffsetMin(r.host.nowMs()), 0, 6, 3);
    r.recs.length = 0;
    const today = dayOf(r.host.nowMs(), r.host.utcOffsetMin(r.host.nowMs()));
    r.push("usage", { from: r.host.nowMs() - 1000 });
    for (let i = 0; i < 10; i++) await r.host.time.pass(100);
    assert.equal(r.recs.length, 1);
    assert.ok(r.recs[0]!.path.startsWith(`/usage?from=${today.from}&`), r.recs[0]!.path);
    const tag = r.core.inner.data.syncTag("ws/st", "usage");
    assert.ok(tag !== null && tag.scope === r.recs[0]!.path, "the part's ETag kept, never let go of");
  } finally {
    await r.core.close();
  }
});

test("a `usage` event with no day, or of a day before the 60, reads whole; one told while its read is out is read after it", async () => {
  const r = await stations(1);
  try {
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    const d = r.docs.get("ws/st")!;
    const offset = r.host.utcOffsetMin(r.host.nowMs());
    const today = dayOf(r.host.nowMs(), offset);
    for (const told of [{ from: r.host.nowMs() - 70 * DAY }, {}]) {
      d.v++;
      r.recs.length = 0;
      r.push("usage", told);
      for (let i = 0; i < 10; i++) await r.host.time.pass(100);
      assert.deepEqual(r.recs.map((x) => x.path.startsWith(`/usage?from=${d.doc.from}&`)), [true], `${JSON.stringify(told)}: the 60 days whole`);
    }
    // (today's read out; another call recorded meanwhile, told while it is: read again after it, never taken as covered)
    d.v++;
    r.recs.length = 0;
    r.push("usage", { from: r.host.nowMs() - 1000 });
    await r.host.time.pass(100);
    d.v++;
    d.doc = sixtyDays(r.host.nowMs(), offset, 0, 6, 7);
    r.push("usage", { from: r.host.nowMs() - 500 });
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    const asked = r.recs.filter((x) => x.path.startsWith("/usage?"));
    assert.equal(asked.length, 2, `read once more after the read out: ${JSON.stringify(asked.map((x) => x.path))}`);
    for (const x of asked) assert.ok(x.path.startsWith(`/usage?from=${today.from}&`), x.path);
    const held = r.core.inner.data.shared({ topic: "stationUsage", station: "ws/st" }) as J;
    assert.deepEqual(held.rows.filter((x: J) => x.day === today.day), d.doc.rows.filter((x: J) => x.day === today.day), "today as the station has it now");
  } finally {
    await r.core.close();
  }
});

test("7 stations: the 4th to 6th busy with what a person asked take no place while they are; the 7th reads, then they do", async () => {
  const r = await stations(7);
  try {
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    await r.host.time.pass(100);
    const sched = r.core.inner.scheduler;
    assert.equal(r.core.inner.stations.usageSlots.out, 3, "3 out, the rest waiting their turn");
    // (st3 to st5's lanes busy with what a person asked: their reads would not run, so they take no place meanwhile)
    const ends = ["ws/st3", "ws/st4", "ws/st5"].map((st) => sched.foregroundBegin(st));
    for (let i = 0; i < 10; i++) await r.host.time.pass(100);
    assert.ok(r.recs.some((x) => x.station === "ws/st6" && x.path.startsWith("/usage?") && x.status === 200), "the 7th read before the others' lanes were let go");
    for (const st of ["ws/st3", "ws/st4", "ws/st5"]) assert.equal(r.recs.some((x) => x.station === st), false, `${st} not read while its lane is held`);
    for (const end of ends) end();
    for (let i = 0; i < 15; i++) await r.host.time.pass(100);
    for (const st of ["ws/st3", "ws/st4", "ws/st5"]) assert.ok(r.recs.some((x) => x.station === st && x.path.startsWith("/usage?")), `${st} read once its lane was let go`);
    assert.ok(r.live.usagePeak <= 3, `never more than 3 out: ${r.live.usagePeak}`);
    assert.equal(r.core.inner.stations.usageSlots.out, 0, "no place held");
    assert.equal(r.core.inner.stations.usageSlots.waiting, 0, "none waiting");
  } finally {
    await r.core.close();
  }
});

test("6 stations: a window asked while its station's `/usage` is asked again, out or waiting never goes beside it", async () => {
  const r = await stations(6);
  try {
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    subscribe(r.core, ui, 2, { topic: "usageWorkload", scope: "ws", days: 7 });
    for (let i = 0; i < 40; i++) await r.host.time.pass(100);
    assert.equal(r.live.beside, 0);
    // (every station records a call; the page turns to 30 days as the reads go: windows asked at every step of them)
    for (const id of r.ids) {
      const d = r.docs.get(`ws/${id}`)!;
      d.v++;
      r.pushOn(["x-test-station", `ws/${id}`], "usage", { from: r.host.nowMs() - 1000 });
    }
    for (let step = 0; step < 8; step++) {
      await r.host.time.pass(50);
      subscribe(r.core, ui, 10 + step, { topic: "usageWorkload", scope: "ws", days: step % 2 ? 30 : 7 });
    }
    for (let i = 0; i < 60; i++) await r.host.time.pass(100);
    assert.equal(r.live.beside, 0, "no window read while its station's `/usage` was out");
    assert.ok(r.live.usagePeak <= MAX_INFLIGHT && r.live.workloadPeak <= MAX_INFLIGHT, `at most MAX_INFLIGHT of each out: ${r.live.usagePeak}, ${r.live.workloadPeak}`);
    assert.ok(r.core.inner.stations.usageSlots.peakBytes <= USAGE_BUDGET, "never more than the budget out");
    assert.equal(r.core.inner.stations.usageSlots.out + r.core.inner.stations.workloadSlots.out, 0, "every place given back");
    for (const id of r.ids) {
      assert.ok(r.recs.filter((x) => x.station === `ws/${id}` && x.path.startsWith("/usage?")).length >= 2, `ws/${id}'s usage read again as told`);
      assert.ok(r.recs.some((x) => x.station === `ws/${id}` && x.path.startsWith("/usage/workload?")), `ws/${id}'s windows read`);
    }
  } finally {
    await r.core.close();
  }
});

test("a cold open at 30 days reads the 30 days' rollup alone: what is held is judged by it, never the 7 days' read too", async () => {
  const r = await stations(4);
  await (async () => {
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 30 });
    for (let i = 0; i < 40; i++) await r.host.time.pass(100);
  })();
  await r.core.close();
  signIn(r.host);
  const offset = r.host.utcOffsetMin(r.host.nowMs());
  const sevens: string[] = [];
  for (const sql of r.host.sqls.values()) {
    const all = sql.all.bind(sql);
    sql.all = (text: string, params?: (string | number | null)[]) => {
      // (a rollup's value read: the backfill's look for stations missing one reads no value)
      if (text.startsWith("SELECT k.") && text.includes("usage_rollup") && (params ?? []).some((p) => p === `7:${offset}` || (typeof p === "string" && p.includes(`"7:${offset}"`)))) sevens.push(String(params?.[0]));
      return all(text, params);
    };
  }
  const core2 = await Core.create(r.host, { clock: r.host.time.clock, wire: () => new TaggedWire(r.host) });
  try {
    const ui2 = core2.connect();
    subscribe(core2, ui2, 1, { topic: "usage", scope: "ws", days: 30 });
    for (let i = 0; i < 40; i++) await r.host.time.pass(100);
    assert.ok(r.recs.some((x) => x.path.startsWith("/usage?")), "the stations read again");
    assert.deepEqual(sevens, [], "no 7-day rollup read of the database");
  } finally {
    await core2.close();
  }
});

/// A station's 60 days with `model`'s input priced at `input` a million: the days' costs as the station says them then.
function repriced(doc: J, model: string, input: number): J {
  const was = (doc.prices.rows as J[]).find((p) => p.model === model)!.input as number;
  return { ...doc, prices: { ...doc.prices, rows: (doc.prices.rows as J[]).map((p) => (p.model === model ? { ...p, input } : p)) },
    rows: (doc.rows as J[]).map((r) => (priceModelKey(String(r.model)) === model && typeof r.cost === "number" ? { ...r, cost: (r.cost * input) / was } : r)) };
}

test("a model repriced (input 3 -> 6), its calls named as a provider says it (`anthropic/…[1m]`): the days before the part are read again whole, every day's cost as the station says it", async () => {
  const r = await stations(1);
  try {
    {
      const d = r.docs.get("ws/st")!;
      d.doc = { ...d.doc, rows: (d.doc.rows as J[]).map((x) => (x.model === "claude-sonnet-4-6" ? { ...x, model: "anthropic/claude-sonnet-4-6[1m]" } : x)) };
    }
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    const d = r.docs.get("ws/st")!;
    d.v++;
    d.doc = repriced(d.doc, "claude-sonnet-4-6", 6);
    r.recs.length = 0;
    await r.host.time.pass(60_000);
    r.core.inner.stations.snapshot("ws/st");
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    const asked = r.recs.filter((x) => x.path.startsWith("/usage?")).map((x) => x.path);
    assert.ok(asked.some((p) => p.startsWith(`/usage?from=${d.doc.from}&`)), `read again whole: ${JSON.stringify(asked)}`);
    const held = r.core.inner.data.shared({ topic: "stationUsage", station: "ws/st" }) as J;
    const cost = (rows: J[]) => rows.reduce((a, x) => a + (typeof x.cost === "number" ? x.cost : 0), 0);
    assert.equal(cost(held.rows), cost(d.doc.rows), "every day's cost as the station says it now");
    // (and asked again, with nothing changed: the part, a 304)
    r.recs.length = 0;
    await r.host.time.pass(60_000);
    r.core.inner.stations.snapshot("ws/st");
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    const again = r.recs.filter((x) => x.path.startsWith("/usage?"));
    assert.ok(again.length >= 1 && again.every((x) => !x.path.startsWith(`/usage?from=${d.doc.from}&`)), `the part again: ${JSON.stringify(again.map((x) => x.path))}`);
  } finally {
    await r.core.close();
  }
});

test("parts answered 304 day after day never put off the weekly whole read: past 7 days what is held is read whole once", async () => {
  const r = await stations(1);
  try {
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    const offset = r.host.utcOffsetMin(r.host.nowMs());
    const wholeOn: number[] = [];
    for (let day = 1; day <= 9; day++) {
      // (the wall clock a day on, the test clock's timers not run through it)
      r.host.advance(DAY);
      await r.host.time.pass(100);
      // (nothing spent since: the station's days as they were, each part a 304 or its last days, no call in them)
      r.recs.length = 0;
      r.core.inner.stations.snapshot("ws/st");
      for (let i = 0; i < 20; i++) await r.host.time.pass(100);
      if (r.recs.some((x) => x.path.startsWith(`/usage?from=${dayOf(r.host.nowMs(), offset).from - 59 * DAY}&`))) wholeOn.push(day);
    }
    assert.ok(wholeOn.length >= 1 && wholeOn[0]! >= 7 && wholeOn[0]! <= 8, `read whole once a week had passed, never before: days ${JSON.stringify(wholeOn)}`);
  } finally {
    await r.core.close();
  }
});

test("an event's day pending slid out of the 60 days while its read waited: one whole read takes it, today's events read today", async () => {
  const r = await stations(1);
  try {
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    const offset = r.host.utcOffsetMin(r.host.nowMs());
    const oldFrom = dayOf(r.host.nowMs(), offset).from - 59 * DAY;
    // (the lane busy with what a person asked: the read of the event waits, and the day rolls over meanwhile)
    const end = r.core.inner.scheduler.foregroundBegin("ws/st");
    r.push("usage", { from: oldFrom + 1000 });
    await r.host.time.pass(100);
    r.core.inner.stations.snapshot("ws/st");
    r.host.advance(DAY);
    await r.host.time.pass(100);
    r.docs.get("ws/st")!.doc = sixtyDays(r.host.nowMs(), offset, 0, 6);
    r.recs.length = 0;
    end();
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    const today = dayOf(r.host.nowMs(), offset);
    const from = today.from - 59 * DAY;
    const first = r.recs.filter((x) => x.path.startsWith("/usage?"));
    assert.deepEqual(first.map((x) => x.path.startsWith(`/usage?from=${from}&`)), [true], `one whole read: ${JSON.stringify(first.map((x) => x.path))}`);
    for (const k of [1, 2]) {
      r.recs.length = 0;
      r.push("usage", { from: r.host.nowMs() - 1000 * k });
      for (let i = 0; i < 10; i++) await r.host.time.pass(100);
      const asked = r.recs.filter((x) => x.path.startsWith("/usage?"));
      assert.deepEqual(asked.map((x) => x.path.startsWith(`/usage?from=${today.from}&`)), [true], `today's event ${k}: today alone: ${JSON.stringify(asked.map((x) => x.path))}`);
    }
  } finally {
    await r.core.close();
  }
});

test("a station saying no ETag, read whole at +12:00: a live event at -12:00 reads whole, never stitched a day off", async () => {
  const r = await stations(1, { noEtag: true });
  try {
    // deno-lint-ignore no-explicit-any
    const host = r.host as any;
    host.utcOffsetMin = () => 720;
    r.docs.get("ws/st")!.doc = sixtyDays(r.host.nowMs(), 720, 0, 6);
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    assert.equal(r.core.inner.data.syncTag("ws/st", "usage"), null, "no tag kept");
    host.utcOffsetMin = () => -720;
    r.docs.get("ws/st")!.doc = sixtyDays(r.host.nowMs(), -720, 0, 6);
    r.recs.length = 0;
    r.push("usage", { from: r.host.nowMs() - 1000 });
    for (let i = 0; i < 10; i++) await r.host.time.pass(100);
    const from = dayOf(r.host.nowMs(), -720).from - 59 * DAY;
    const asked = r.recs.filter((x) => x.path.startsWith("/usage?")).map((x) => x.path);
    assert.ok(asked.length >= 1 && asked.every((p) => p.startsWith(`/usage?from=${from}&`)), `whole: ${JSON.stringify(asked)}`);
    // (read whole at -12:00 now: the next event of the same zone reads its day)
    r.recs.length = 0;
    r.push("usage", { from: r.host.nowMs() - 500 });
    for (let i = 0; i < 10; i++) await r.host.time.pass(100);
    const today = dayOf(r.host.nowMs(), -720);
    assert.deepEqual(r.recs.filter((x) => x.path.startsWith("/usage?")).map((x) => x.path.startsWith(`/usage?from=${today.from}&`)), [true], "the same zone: its day alone");
  } finally {
    await r.core.close();
  }
});

test("the windows found nearest are read once each station: another step's window written leaves them; one of the same grid reads that station's again; cleared, none", async () => {
  for (const n of [3, 9]) {
    const r = await stations(n);
    try {
      const ui = r.core.connect();
      subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
      subscribe(r.core, ui, 2, { topic: "usageWorkload", scope: "ws", days: 7 });
      for (let i = 0; i < 20 + n * 3; i++) await r.host.time.pass(100);
      const data = r.core.inner.data;
      const db = data.of("ws")!;
      let read = 0;
      const near = db.nearestWindowDocs.bind(db);
      db.nearestWindowDocs = (addresses, prefix, from, to, stepMs) => {
        read += addresses.length;
        return near(addresses, prefix, from, to, stepMs);
      };
      const win = workloadWindow(7, undefined, r.host.nowMs(), (ms) => r.host.utcOffsetMin(ms));
      const next = { from: win.from + win.stepMs, to: win.to + win.stepMs, stepMs: win.stepMs };
      const addrs = r.ids.map((id) => `ws/${id}`);
      const ask = () => data.nearestStationWindows("ws", addrs, next.from, next.to, next.stepMs);
      assert.equal(ask().size, n, "each station's kept window found");
      // (a window of another step written for each station in turn, the page asking after each: nothing read again)
      for (const a of addrs) {
        data.keepStationMemory(a, `workload\n${win.from}\n${win.to}\n${win.stepMs * 3}`, { buckets: [] });
        ask();
      }
      assert.equal(read, n, `read once a station: ${read}`);
      // (one of the same step and grid, of one station: that station's read again, alone)
      data.keepStationMemory(addrs[0]!, `workload\n${win.from + win.stepMs * 2}\n${win.to + win.stepMs * 2}\n${win.stepMs}`, { buckets: [] });
      ask();
      assert.equal(read, n + 1, "that station's alone");
      data.clearStationMemory("ws", ["workload\n"]);
      assert.equal(ask().size, 0, "cleared: none found");
    } finally {
      await r.core.close();
    }
  }
});

test("4 stations: the 4th waiting behind its archive read takes its place as the archive is let go of, nothing else told", async () => {
  const r = await stations(4);
  try {
    // (the archive's read never answered: what holds the 4th station's lane)
    // deno-lint-ignore no-explicit-any
    const fetch = (r.host as any).fetch;
    // deno-lint-ignore no-explicit-any
    (r.host as any).fetch = (req: any) => (String(req.url).includes("archived=1") || String(req.url).includes("/archived") ? Effect.never : fetch(req));
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    await r.host.time.pass(100);
    r.core.inner.store.subscribe(ui, 99, { topic: "archivedRows", station: "ws/st3" }, true);
    for (let i = 0; i < 6; i++) await r.host.time.pass(100);
    assert.equal(r.recs.some((x) => x.station === "ws/st3"), false, "the 4th waits behind its archive");
    r.core.inner.store.unsubscribe(ui, 99);
    for (let i = 0; i < 200 && !r.recs.some((x) => x.station === "ws/st3"); i++) await r.host.time.pass(100);
    assert.ok(r.recs.some((x) => x.station === "ws/st3" && x.path.startsWith("/usage?")), "the 4th read once its archive went");
    for (let i = 0; i < 5; i++) await r.host.time.pass(100);
    assert.equal(r.core.inner.stations.usageSlots.out, 0, "no place held");
    assert.equal(r.core.inner.stations.usageSlots.waits("ws/st3"), false, "none waiting");
  } finally {
    await r.core.close();
  }
});

test("the 30 days' table that could not be made: the page at 30 days reads the 60 days as before, at 7 its rollup", async () => {
  const r = await stations(2);
  const ui = r.core.connect();
  subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
  for (let i = 0; i < 30; i++) await r.host.time.pass(100);
  await r.core.close();
  // (as a core from before left it; making the 30 days' table refused as the database opens)
  const db = [...r.host.sqls.values()].find((q) => q.all("SELECT 1 FROM sqlite_master WHERE name = 'usage_rollup_30'", []).length > 0)!;
  db.exec("DROP TABLE usage_rollup_30");
  for (const t of ["put", "set", "drop"]) db.exec(`DROP TRIGGER IF EXISTS usage_rollup_30_${t}`);
  db.run("DELETE FROM meta WHERE key = 'kept usage_rollup_30'", []);
  const exec = db.exec.bind(db);
  db.exec = (text: string) => {
    if (/CREATE TABLE usage_rollup_30\b/.test(text)) throw new Error("disk I/O error");
    return exec(text);
  };
  signIn(r.host);
  const core2 = await Core.create(r.host, { clock: r.host.time.clock, wire: () => new TaggedWire(r.host) });
  try {
    const ui2 = core2.connect();
    const values = new Map<number, unknown>();
    subscribe(core2, ui2, 1, { topic: "usage", scope: "ws", days: 7 });
    subscribe(core2, ui2, 2, { topic: "usage", scope: "ws", days: 30 });
    for (let i = 0; i < 30; i++) await r.host.time.pass(100);
    apply(r.host, values);
    for (const id of [1, 2]) {
      const v = values.get(id) as J;
      assert.ok(v !== undefined && v.empty === false && v.wait?.reading !== true, `${id === 1 ? 7 : 30} days shown: ${JSON.stringify(v?.wait)} empty=${v?.empty}`);
    }
  } finally {
    await core2.close();
  }
});

test("an upgrade fills the 30 days' rollups in steps that grow with the stations alone: one look a station, no 7 days' rollup written again", async () => {
  const seen: { looks: number; wrote7: number; wrote30: number; filled: number }[] = [];
  for (const n of [10, 30]) {
    const r = await stations(n);
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    for (let i = 0; i < 20 + n * 3; i++) await r.host.time.pass(100);
    await r.core.close();
    const db = [...r.host.sqls.values()].find((q) => q.all("SELECT 1 FROM sqlite_master WHERE name = 'usage_rollup_30'", []).length > 0)!;
    db.exec("DROP TABLE usage_rollup_30");
    for (const t of ["put", "set", "drop"]) db.exec(`DROP TRIGGER IF EXISTS usage_rollup_30_${t}`);
    db.run("DELETE FROM meta WHERE key = 'kept usage_rollup_30'", []);
    const counts = { looks: 0, wrote7: 0, wrote30: 0, filled: 0 };
    for (const m of ["all", "run"] as const) {
      // deno-lint-ignore no-explicit-any
      const orig = (db as any)[m].bind(db);
      // deno-lint-ignore no-explicit-any
      (db as any)[m] = (text: string, params?: unknown[]) => {
        if (/LEFT JOIN usage_rollup r0 .* LEFT JOIN usage_rollup_30 r1/.test(text)) {
          counts.looks++;
          const plan = JSON.stringify(orig(`EXPLAIN QUERY PLAN ${text}`, params));
          assert.ok(/SEARCH s USING [^"]*\(address>\?\)/.test(plan) || /SEARCH s USING [^"]*\(kind=\? AND address>\?\)/.test(plan), `a look walks the stations from where it is: ${plan}`);
        }
        if (/INSERT OR REPLACE INTO usage_rollup \(/.test(text)) counts.wrote7++;
        if (/INSERT OR REPLACE INTO usage_rollup_30 \(/.test(text)) counts.wrote30++;
        return orig(text, params);
      };
    }
    signIn(r.host);
    // (the stations not answering: what is written is the backfill's alone)
    // deno-lint-ignore no-explicit-any
    const fetch = (r.host as any).fetch;
    // deno-lint-ignore no-explicit-any
    (r.host as any).fetch = (req: any) => (String(req.url).includes("/admin/api/usage") ? Effect.never : fetch(req));
    const core2 = await Core.create(r.host, { clock: r.host.time.clock, wire: () => new TaggedWire(r.host) });
    try {
      subscribe(core2, core2.connect(), 1, { topic: "usage", scope: "ws", days: 30 });
      for (let i = 0; i < 40 + n * 2; i++) await r.host.time.pass(100);
      counts.filled = Number(db.all("SELECT count(*) FROM usage_rollup_30", [])[0]![0]);
      seen.push(counts);
    } finally {
      await core2.close();
    }
  }
  assert.deepEqual(seen.map((c) => c.filled), [10, 30], "every station's 30 days filled");
  assert.deepEqual(seen.map((c) => c.wrote7), [0, 0], "no 7 days' rollup written again");
  assert.deepEqual(seen.map((c) => c.wrote30), [10, 30], "one 30 days' write a station");
  assert.deepEqual(seen.map((c) => c.looks), [11, 31], "one look a station, and the one finding none");
});

test("a model priced only on older days, left out of the parts' prices: reconnects and live events read their days alone", async () => {
  const r = await stations(1, { partPrices: ["claude-sonnet-4-6"] });
  try {
    const d = r.docs.get("ws/st")!;
    const offset = r.host.utcOffsetMin(r.host.nowMs());
    const old = dayOf(r.host.nowMs() - 10 * DAY, offset).day;
    d.doc = { ...d.doc, prices: { ...d.doc.prices, rows: [...d.doc.prices.rows, { model: "told-model", input: 2, cacheRead: 0.2, cacheWrite: 2.5, output: 10 }] },
      rows: [...d.doc.rows, { day: old, session: "s-0-0", thread: 1000, person: "lin@example.com", profile: "p-api", runtime: "claude", model: "told-model", calls: 2, input: 10, cacheRead: 0, cacheWrite: 0, output: 5, cost: 0.25 }] };
    d.doc.history = { ...d.doc.history, days: historyOf(d.doc.rows) };
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    r.recs.length = 0;
    for (let k = 0; k < 2; k++) {
      await r.host.time.pass(60_000);
      r.core.inner.stations.snapshot("ws/st");
      for (let i = 0; i < 20; i++) await r.host.time.pass(100);
      r.push("usage", { from: r.host.nowMs() - 1000 });
      for (let i = 0; i < 10; i++) await r.host.time.pass(100);
    }
    const asked = r.recs.filter((x) => x.path.startsWith("/usage?")).map((x) => x.path);
    assert.ok(asked.length >= 2 && asked.every((p) => !p.startsWith(`/usage?from=${d.doc.from}&`)), `never whole: ${JSON.stringify(asked)}`);
  } finally {
    await r.core.close();
  }
});

test("a model of today alone the station no longer prices: what is held no longer prices it after the part", async () => {
  const r = await stations(1, { partPrices: ["claude-sonnet-4-6"] });
  try {
    const d = r.docs.get("ws/st")!;
    const offset = r.host.utcOffsetMin(r.host.nowMs());
    const today = dayOf(r.host.nowMs(), offset).day;
    const told = { day: today, session: "s-0-0", thread: 1000, person: "lin@example.com", profile: "p-api", runtime: "claude", model: "told-model", calls: 2, input: 10, cacheRead: 0, cacheWrite: 0, output: 5, cost: 0.25 };
    d.doc = { ...d.doc, prices: { ...d.doc.prices, rows: [...d.doc.prices.rows, { model: "told-model", input: 2, cacheRead: 0.2, cacheWrite: 2.5, output: 10 }] }, rows: [...d.doc.rows, told] };
    d.doc.history = { ...d.doc.history, days: historyOf(d.doc.rows) };
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    // (its price taken off: its calls said unpriced)
    d.v++;
    d.doc = { ...d.doc, prices: { ...d.doc.prices, rows: (d.doc.prices.rows as J[]).filter((p) => p.model !== "told-model") }, rows: (d.doc.rows as J[]).map((x) => (x.model === "told-model" ? { ...x, cost: null } : x)) };
    r.recs.length = 0;
    await r.host.time.pass(60_000);
    r.core.inner.stations.snapshot("ws/st");
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    assert.ok(r.recs.some((x) => x.path.startsWith("/usage?") && !x.path.startsWith(`/usage?from=${d.doc.from}&`)), "a part read");
    const held = r.core.inner.data.shared({ topic: "stationUsage", station: "ws/st" }) as J;
    assert.equal((held.prices.rows as J[]).some((p) => p.model === "told-model"), false, "no longer priced");
  } finally {
    await r.core.close();
  }
});

test("a window just moved on shows the one kept nearest it, still reading; asked again, a window unchanged is 304", async () => {
  const r = await stations(1);
  try {
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    subscribe(r.core, ui, 2, { topic: "usageWorkload", scope: "ws", days: 7 });
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    const values = new Map<number, unknown>();
    apply(r.host, values);
    const first = values.get(2) as J;
    assert.equal(first.reading, false);
    const win = workloadWindow(7, undefined, r.host.nowMs(), (ms) => r.host.utcOffsetMin(ms));
    // Hold the next window's read out; cross the 2 h step.
    // deno-lint-ignore no-explicit-any
    const fetch = (r.host as any).fetch;
    // deno-lint-ignore no-explicit-any
    (r.host as any).fetch = (req: any) => (String(req.url).includes("/usage/workload?") ? Effect.never : fetch(req));
    await r.host.time.pass(win.to - r.host.nowMs() + 1000);
    // (the page made again past the step, as any input it reads changing makes it: its window is the next one, not read)
    r.core.inner.store.invalidateAll((t) => t.topic === "usageWorkload");
    for (let i = 0; i < 5; i++) await r.host.time.pass(100);
    apply(r.host, values);
    const moved = values.get(2) as J;
    assert.equal(moved.reading, true, "still reading the new window");
    assert.ok(Array.isArray(moved.stations) && moved.stations.length === 1 && moved.stations[0].reported === true, `the kept window shown meanwhile: ${JSON.stringify(moved.stations)}`);
    assert.notEqual(moved.concurrent.avgValue, "0", `its curve drawn, not empty: ${JSON.stringify(moved.concurrent)}`);
    // (its window's ETag held: asked again with nothing changed, 304)
    // deno-lint-ignore no-explicit-any
    (r.host as any).fetch = fetch;
  } finally {
    await r.core.close();
  }
});

test("a window's 304 moves what is held on to the asOf it stands for; a refusal or a station from before lets its ETag go", async () => {
  const r = await stations(1);
  try {
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    subscribe(r.core, ui, 2, { topic: "usageWorkload", scope: "ws", days: 7 });
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    const win = workloadWindow(7, undefined, r.host.nowMs(), (ms) => r.host.utcOffsetMin(ms));
    const memKey = `workload\n${win.from}\n${win.to}\n${win.stepMs}`;
    const asOfHeld = () => Number((r.core.inner.data.stationMemory("ws/st", memKey) as J)?.asOf ?? (r.core.inner.stations as J).links?.get?.("ws/st")?.memory?.get?.(memKey)?.asOf);
    const before = asOfHeld();
    await r.host.time.pass(20 * 60_000);
    r.recs.length = 0;
    r.push("workload", {});
    for (let i = 0; i < 10; i++) await r.host.time.pass(100);
    const w = r.recs.filter((x) => x.path.startsWith("/usage/workload?"));
    assert.ok(w.length >= 1 && w[w.length - 1]!.status === 304, JSON.stringify(w));
    const values = new Map<number, unknown>();
    apply(r.host, values);
    assert.ok(asOfHeld() > before + 19 * 60_000 || Number.isNaN(before), `asOf moved on 20 minutes: ${before} -> ${asOfHeld()}`);
    // A refusal (the station from before: 404): its ETag let go, never asked with it again.
    let refuse = true;
    stationReplies(r.host, (req) => (refuse && req.url.includes("/usage/workload?") ? new Raw({ status: 404, headers: [["content-type", "application/json"]], body: enc.encode('{"error":"no route"}') }) : undefined));
    r.push("workload", {});
    for (let i = 0; i < 10; i++) await r.host.time.pass(100);
    refuse = false;
    r.recs.length = 0;
    r.push("workload", {});
    for (let i = 0; i < 10; i++) await r.host.time.pass(100);
    const after = r.recs.filter((x) => x.path.startsWith("/usage/workload?"));
    assert.ok(after.every((x) => x.inm === undefined), `no ETag sent after a refusal: ${JSON.stringify(after)}`);
  } finally {
    await r.core.close();
  }
});

test("a station's window asked again with its ETag: 304 (0 B), what is shown stays", async () => {
  const r = await stations(1);
  try {
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    subscribe(r.core, ui, 2, { topic: "usageWorkload", scope: "ws", days: 7 });
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    r.recs.length = 0;
    r.push("workload", {});
    for (let i = 0; i < 10; i++) await r.host.time.pass(100);
    const w = r.recs.filter((x) => x.path.startsWith("/usage/workload?"));
    assert.ok(w.length >= 1 && w.every((x) => x.status === 304 && x.bytes === 0 && x.inm !== undefined), JSON.stringify(w));
    const values = new Map<number, unknown>();
    apply(r.host, values);
    assert.equal((values.get(2) as J).stations[0].reported, true);
  } finally {
    await r.core.close();
  }
});

test("an upgrade opens its rollups alike at 30 stations and at 10: no 7 days' rollup moved, the 30 days' table made empty", async () => {
  const opened: { statements: number; rollupWrites: string[]; kept: number }[] = [];
  for (const n of [10, 30]) {
    const r = await stations(n);
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    for (let i = 0; i < 20 + n * 3; i++) await r.host.time.pass(100);
    await r.core.close();
    // (as a core from before left it: no 30 days' table, nor its triggers or making)
    const db = [...r.host.sqls.values()].find((q) => q.all("SELECT 1 FROM sqlite_master WHERE name = 'usage_rollup_30'", []).length > 0)!;
    db.exec("DROP TABLE usage_rollup_30");
    for (const t of ["put", "set", "drop"]) db.exec(`DROP TRIGGER IF EXISTS usage_rollup_30_${t}`);
    db.run("DELETE FROM meta WHERE key = 'kept usage_rollup_30'", []);
    const kept = Number(db.all("SELECT count(*) FROM usage_rollup", [])[0]![0]);
    assert.ok(kept >= n, `the stations' 7-day rollups kept (${kept})`);
    signIn(r.host);
    let statements = 0;
    const rollupWrites: string[] = [];
    for (const q of r.host.sqls.values()) {
      for (const m of ["all", "run", "exec"] as const) {
        // deno-lint-ignore no-explicit-any
        const orig = (q as any)[m].bind(q);
        // deno-lint-ignore no-explicit-any
        (q as any)[m] = (text: string, ...rest: unknown[]) => {
          if (/usage_rollup/.test(text)) statements++;
          if (/\b(INSERT|DELETE|DROP|ALTER)\b[^;]*\busage_rollup\b(?!_30)/i.test(text)) rollupWrites.push(text.slice(0, 80));
          return orig(text, ...rest);
        };
      }
    }
    const core2 = await Core.create(r.host, { clock: r.host.time.clock, wire: () => new TaggedWire(r.host) });
    try {
      opened.push({ statements, rollupWrites, kept: Number(db.all("SELECT count(*) FROM usage_rollup", [])[0]![0]) });
      assert.equal(db.all("SELECT count(*) FROM usage_rollup_30", [])[0]![0], 0, "the 30 days' table made empty, filled after");
    } finally {
      await core2.close();
    }
  }
  assert.deepEqual(opened.map((o) => o.rollupWrites), [[], []], "no 7 days' rollup written as it opens");
  assert.equal(opened[1]!.statements, opened[0]!.statements, `as many statements of the rollups at 30 stations as at 10: ${opened.map((o) => o.statements)}`);
  assert.ok(opened[0]!.kept >= 10 && opened[1]!.kept >= 30, "every 7 days' rollup still there");
});

test("an upgrade keeps the 7-day rollups as they are and makes the 30 days' table beside them empty; triggers missing, values go", () => {
  const made = (triggers: boolean) => {
    const sql = new NodeSql(new DatabaseSync(":memory:"));
    sql.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
    sql.exec("CREATE TABLE station (address TEXT NOT NULL, kind TEXT NOT NULL, json TEXT, confirmed INTEGER, PRIMARY KEY (address, kind))");
    sql.exec("CREATE TABLE usage_rollup (address TEXT NOT NULL, key TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (address))");
    sql.run("INSERT INTO meta (key, value) VALUES ('kept usage_rollup', ?)", [String(KEPT.usageRollup.making)]);
    if (triggers) for (const [, statement] of keptTriggers(KEPT.usageRollup)) sql.exec(statement);
    sql.run("INSERT INTO usage_rollup (address, key, json) VALUES ('ws/st', '7:0', '{\"_rollup\":6}')", []);
    return sql;
  };
  const sql = made(true);
  const before = String(sql.all("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'usage_rollup'", [])[0]![0]);
  openKept(sql, KEPT.usageRollup);
  openKept(sql, KEPT.usageRollup30);
  assert.equal(String(sql.all("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'usage_rollup'", [])[0]![0]), before, "the 7 days' table as it was");
  assert.deepEqual(sql.all("SELECT address, key, json FROM usage_rollup", []), [["ws/st", "7:0", '{"_rollup":6}']], "its rows as they were");
  assert.equal(sql.all("SELECT count(*) FROM usage_rollup_30", [])[0]![0], 0, "the 30 days' table made, empty");
  // (a core that knew no triggers wrote the table: what is kept could be older than its record, so it goes)
  const bare = made(false);
  openKept(bare, KEPT.usageRollup);
  assert.equal(bare.all("SELECT count(*) FROM usage_rollup", [])[0]![0], 0, "triggers missing: the values go");
});

test("a whole read whose 60 days cannot be written leaves its `usage_meta`, its 60 days and its ETag as they were (real SQLite)", async () => {
  const r = await stations(1);
  try {
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    for (let i = 0; i < 30; i++) await r.host.time.pass(100);
    const data = r.core.inner.data;
    const db = data.of("ws/st")!;
    const rows = () => ({
      station: db.sql.all("SELECT kind, json, confirmed FROM station WHERE kind IN ('usage', 'usage_meta') ORDER BY kind", []),
      tag: db.sql.all("SELECT etag, scope FROM sync_tag WHERE kind = 'usage'", []),
    });
    const before = rows();
    assert.equal(before.station.length, 2, "the 60 days and their `usage_meta` held");
    assert.equal(before.tag.length, 1, "its ETag held");
    const metaBefore = data.usageConfirmedWhole("ws/st", (JSON.parse(String(before.station[0]![1])) as J).from);
    assert.ok(metaBefore.wholeAt !== null);
    // (SQLite itself refusing the 60 days' row, as a full disk would: the `usage_meta` beside it is run first)
    db.sql.exec("CREATE TEMP TRIGGER usage_refused_i BEFORE INSERT ON main.station WHEN NEW.kind = 'usage' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
    db.sql.exec("CREATE TEMP TRIGGER usage_refused_u BEFORE UPDATE ON main.station WHEN NEW.kind = 'usage' BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END");
    const doc = JSON.parse(String(before.station[0]![1])) as J;
    const later = r.host.nowMs() + 3_600_000;
    assert.equal(data.putUsageWithTag("ws/st", { ...doc, rows: [] }, true, { etag: '"new"', scope: "/usage?new" }, false, { at: later, tz: -600 }), false, "refused: never said written");
    for (let i = 0; i < 5; i++) await r.host.time.pass(100);
    db.sql.exec("DROP TRIGGER temp.usage_refused_i");
    db.sql.exec("DROP TRIGGER temp.usage_refused_u");
    for (let i = 0; i < 5; i++) await r.host.time.pass(100);
    assert.deepEqual(rows(), before, "the three records as they were: `usage_meta` rolled back with the 60 days");
    assert.deepEqual(data.usageConfirmedWhole("ws/st", doc.from), metaBefore, "what is read of `usage_meta` after it alike");
  } finally {
    await r.core.close();
  }
});

test("a database from before (its 60 days and rollups, no `usage_meta`), a station saying no ETag: one whole read of the same text, then today's events read today", async () => {
  const r = await stations(1, { noEtag: true });
  try {
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    const data = r.core.inner.data;
    const db = data.of("ws/st")!;
    // (as a core from before left it: the 60 days and their rollups as it wrote them, nothing said of a whole read)
    const held = JSON.parse(String(db.sql.all("SELECT json FROM station WHERE address = 'ws/st' AND kind = 'usage'", [])[0]![0])) as J;
    db.sql.run("DELETE FROM station WHERE kind = 'usage_meta'", []);
    assert.equal(data.putUsageWithTag("ws/st", held, true, null), true, "written");
    for (let i = 0; i < 5; i++) await r.host.time.pass(100);
    assert.equal(db.sql.all("SELECT count(*) FROM station WHERE kind = 'usage_meta'", [])[0]![0], 0, "no `usage_meta`");
    const offset = r.host.utcOffsetMin(r.host.nowMs());
    const d = r.docs.get("ws/st")!;
    const today = dayOf(r.host.nowMs(), offset);
    r.recs.length = 0;
    // (read whole: the station's text the same as what is held, its rollups made of it already)
    r.push("usage", {});
    for (let i = 0; i < 10; i++) await r.host.time.pass(100);
    for (const ms of [1000, 500]) {
      r.push("usage", { from: r.host.nowMs() - ms });
      for (let i = 0; i < 10; i++) await r.host.time.pass(100);
    }
    const day = (p: string) => Math.round((Number(new URL(p, "http://x").searchParams.get("from")) - d.doc.from) / DAY);
    const asked = r.recs.filter((x) => x.path.startsWith("/usage?")).map((x) => x.path);
    assert.deepEqual(asked.map(day), [0, 59, 59], `one whole read, then today alone: ${JSON.stringify(asked)}`);
    assert.ok(asked.slice(1).every((p) => p.startsWith(`/usage?from=${today.from}&`)));
  } finally {
    await r.core.close();
  }
});

test("fleet's look at whether the remote runs are held reads no sync times where a rollup says it; lacking them, read", async () => {
  const r = await stations(1);
  try {
    const d = r.docs.get("ws/st")!;
    d.doc = { ...d.doc, remoteRuns: [] };
    const ui = r.core.connect();
    subscribe(r.core, ui, 1, { topic: "usage", scope: "ws", days: 7 });
    for (let i = 0; i < 20; i++) await r.host.time.pass(100);
    const db = r.core.inner.data.of("ws/st")!;
    let joins = 0;
    const all = db.sql.all.bind(db.sql);
    db.sql.all = (text, params) => {
      if (/SELECT s\.confirmed, m\.json FROM station s LEFT JOIN station m/.test(text)) joins++;
      return all(text, params);
    };
    r.recs.length = 0;
    for (let i = 0; i < 3; i++) {
      r.core.inner.stations.usageShown("ws/st", true);
      await r.host.time.pass(100);
    }
    assert.equal(joins, 0, "the remote runs held: the rollup says it, no sync times read");
    assert.equal(r.recs.filter((x) => x.path.startsWith("/usage?")).length, 0, "nothing read again");
    // (what is held says no remote runs: read, with them)
    const held = JSON.parse(String(db.sql.all("SELECT json FROM station WHERE address = 'ws/st' AND kind = 'usage'", [])[0]![0])) as J;
    delete held.remoteRuns;
    r.core.inner.data.putUsageWithTag("ws/st", held, true, null);
    for (let i = 0; i < 3; i++) await r.host.time.pass(100);
    r.core.inner.stations.usageShown("ws/st", true);
    for (let i = 0; i < 10; i++) await r.host.time.pass(100);
    assert.ok(r.recs.some((x) => x.path.startsWith("/usage?")), `lacking the remote runs: read (${JSON.stringify(r.recs.map((x) => x.path))})`);
  } finally {
    await r.core.close();
  }
});
