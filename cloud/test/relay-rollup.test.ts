// A relay's view kept as its samples come (src/relay-load-rollup.ts) is what the console's view made of a week of
// them read whole (relay-load-view.ts `relayLoadView`), exactly: in order and out of it, restarted, with gaps, across
// midnight, one second sent twice, samples written without it (seedLoad's), at any time after; and its reads go by
// the samples' key, no week of them read.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { LOAD_SQL, PRUNE_SQL, ROLLUP_SQL } from "../src/relay-load-rollup";

// deno-lint-ignore no-explicit-any
type J = any;
type Load = Record<string, number>;
type Sample = { at: number; load: Load; relay?: string };

const DAY = 86_400;
const plain = (v: unknown): J => JSON.parse(JSON.stringify(v));

/** mulberry32. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A relay's samples from `from` to `to`, a minute apart give or take: `odd` makes them as a relay on a machine of its
 * own and a network in between do (its clock said, the post late by up to minutes so one is read before the one that
 * came before it, the same second twice, restarts counting from zero, gaps of up to hours).
 */
function stream(from: number, to: number, seed: number, odd: boolean, every = 60): Sample[] {
  const r = random(seed);
  const out: Sample[] = [];
  let c = { sent: 0, recv: 0, frames: 0, packets: 0, dropped: 0, accepts: 0, disconnects: 0 };
  for (let at = from; at <= to; at += every - 5 + Math.floor(r() * 10)) {
    if (odd && r() < 0.004) at += Math.floor(r() * 3 * 3600);
    if (at > to) break;
    if (odd && r() < 0.003) c = { sent: 0, recv: 0, frames: 0, packets: 0, dropped: 0, accepts: 0, disconnects: 0 };
    const rate = 1000 + Math.floor(r() * 100_000);
    c.sent += rate * 60;
    c.recv += Math.floor(rate * 21);
    const p = Math.floor(rate / 10);
    c.packets += p;
    c.dropped += Math.floor(p * r() * 0.01);
    c.frames += p;
    c.accepts += Math.floor(r() * 5);
    c.disconnects = Math.max(0, c.accepts - 30 - Math.floor(r() * 20));
    const load: Load = { ...c, rx: c.sent * 1.1, tx: c.recv * 1.1, load1: Math.round(r() * 100) / 100 };
    if (odd && r() < 0.9) load.time = at - (r() < 0.004 ? 100 + Math.floor(r() * 450) : Math.floor(r() * 20));
    out.push({ at, load });
    if (odd && r() < 0.002) out.push({ at, load: { ...load, sent: load.sent! + 5 } });
  }
  return out;
}

async function compared(loads: J, relays: string[], label: string): Promise<void> {
  const legacy = plain(await loads.legacyView(relays));
  const rolled = plain(await loads.view(relays));
  for (const [i, url] of relays.entries()) {
    const { probes: _, ...view } = rolled[i];
    assert.deepEqual(view, legacy[i].view, `${label}: ${url}`);
    assert.deepEqual(plain(await loads.today(url)), legacy[i].today, `${label}: ${url} today`);
  }
}

const later = (h: Awaited<ReturnType<typeof harness>>, seconds: number) =>
  h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds }) });

test("a relay's rolled-up view is its week of samples' view exactly, as samples come in and out of order, and as time goes on", async () => {
  const h = await harness();
  try {
    const loads = await h.object("RELAY_LOAD", "primary");
    const now = h.now();
    const relays = ["https://even.relay.example", "https://odd.relay.example", "https://late.relay.example"];
    // Eight days and a half of each, sent as they would have come (interleaved: the old ones of each go as others come).
    const all = [
      ...stream(now - 8.5 * DAY, now - 30, 1, false, 150).map((s) => ({ ...s, relay: relays[0] })),
      ...stream(now - 8.5 * DAY, now - 5, 2, true, 120).map((s) => ({ ...s, relay: relays[1] })),
      ...stream(now - 2 * DAY, now - 3 * 3600, 3, true).map((s) => ({ ...s, relay: relays[2] })),
    ].sort((a, b) => a.at - b.at);
    for (let i = 0; i < all.length; i += 2000) await loads.recordAt(relays[0], all.slice(i, i + 2000));
    await compared(loads, relays, "now");
    let at = now;
    for (const [step, seconds] of [["an hour on", 3600], ["across midnight", 13 * 3600], ["a day on", DAY], ["past a week", 7 * DAY]] as const) {
      const from = { now: at };
      await later(h, seconds);
      const to = (at += seconds);
      // More samples of two of them meanwhile (one stops: the late one's are only older).
      const more = [
        ...stream(from.now + 1, to - 40, 10 + seconds, false).map((s) => ({ ...s, relay: relays[0] })),
        ...stream(from.now + 1, to - 3, 20 + seconds, true).map((s) => ({ ...s, relay: relays[1] })),
      ].sort((a, b) => a.at - b.at);
      for (let i = 0; i < more.length; i += 2000) await loads.recordAt(relays[0], more.slice(i, i + 2000));
      await compared(loads, relays, step);
    }
  } finally {
    await h.close();
  }
});

test("samples written without the rollup (seedLoad's, a cloud from before) are rolled up as a view first reads them", async () => {
  const h = await harness();
  try {
    const loads = await h.object("RELAY_LOAD", "primary");
    const now = h.now();
    const url = "https://seeded.relay.example";
    await loads.writeSamples(url, stream(now - 7.2 * DAY, now - 60, 5, true));
    assert.equal(plain(await loads.rollupRows(url)).meta, null);
    await compared(loads, [url], "written");
    assert.ok(plain(await loads.rollupRows(url)).buckets > 0);
    // Written again beside what is rolled up, and recorded after.
    await loads.writeSamples(url, stream(now - 3 * DAY, now - 2 * DAY, 6, false));
    await loads.recordAt(url, stream(now - 50, now, 7, false));
    await compared(loads, [url], "written again");
    // A sample of the same second written over (its count changed), as a read then shows it.
    const lastAt = (stream(now - 50, now, 7, false).at(-1) as Sample).at;
    const [legacyBefore] = plain(await loads.legacyView([url]));
    await loads.writeSamples(url, [{ at: lastAt, load: { sent: 10 ** 12, recv: 1, frames: 1, packets: 1, dropped: 0, accepts: 1, disconnects: 0 } }]);
    await compared(loads, [url], "the same second written over");
    assert.notDeepEqual(plain(await loads.legacyView([url]))[0].today, legacyBefore.today);
    // The console's own seed.
    await loads.seedLoad("https://own.relay.example");
    await compared(loads, ["https://own.relay.example", "https://hk.relay.example"], "seedLoad");
  } finally {
    await h.close();
  }
});

test("a day's total counts the pair that comes into it as each read takes it: a long quiet across midnight", async () => {
  const h = await harness();
  try {
    const loads = await h.object("RELAY_LOAD", "primary");
    const now = h.now();
    const midnight = Math.floor(now / DAY) * DAY;
    const url = "https://quiet.relay.example";
    // Quiet from an hour before midnight to after it, then on: the day's view counts what it carried over the quiet,
    // the budget's day (today: samples from GAP before midnight) does not.
    const head = stream(midnight - 5 * 3600, midnight - 3600, 8, false);
    const tail = stream(midnight + 1200, now, 9, false).map((s) => ({ at: s.at, load: { ...s.load, sent: s.load.sent! + 10 ** 9 } }));
    await loads.recordAt(url, [...head, ...tail]);
    await compared(loads, [url], "quiet");
    const legacy = plain(await loads.legacyView([url]))[0];
    assert.ok(legacy.view.today.bytes > legacy.today.bytes);
    // A relay quiet for longer than the week: nothing of it shown, as before.
    const old = "https://old.relay.example";
    await loads.recordAt(old, stream(now - 7.9 * DAY, now - 7.2 * DAY, 4, false));
    await compared(loads, [old], "older than the week");
  } finally {
    await h.close();
  }
});

test("a view's reads go by the samples' key: no read of a week of samples, none of the table whole", async () => {
  const h = await harness();
  try {
    const loads = await h.object("RELAY_LOAD", "primary");
    const now = h.now();
    await loads.recordAt("https://a.relay.example", stream(now - DAY, now, 1, false));
    const args: Record<keyof typeof ROLLUP_SQL, unknown[]> = {
      meta: ["r"], dirty: ["r"], since: ["r", now - 900], after: ["r", now], before: ["r", now - DAY, now], buckets: ["r", 300, 1, 2], daily: ["r", 1],
    };
    for (const [name, query] of Object.entries(ROLLUP_SQL)) {
      const plan = plain(await loads.queryPlan(query, ...args[name as keyof typeof ROLLUP_SQL])) as string[];
      assert.ok(plan.every((line) => !/^SCAN /.test(line)), `${name}: ${plan.join(" | ")}`);
      assert.ok(plan.some((line) => /^SEARCH .* USING (COVERING )?INDEX (sqlite_autoindex_samples_1|sqlite_autoindex_relay_buckets_1|sqlite_autoindex_relay_daily_1|sqlite_autoindex_relay_rollup_meta_1|sqlite_autoindex_relay_rollup_dirty_1)/.test(line)), `${name}: ${plan.join(" | ")}`);
    }
  } finally {
    await h.close();
  }
});

test("pruning and the relays' latest samples go by their keys: no table scanned", async () => {
  const h = await harness();
  try {
    const loads = await h.object("RELAY_LOAD", "primary");
    const now = h.now();
    await loads.recordAt("https://a.relay.example", stream(now - DAY, now, 1, false));
    const plans: Record<string, [string, unknown[]]> = {
      "prune buckets": [PRUNE_SQL.buckets, ["r", 300, 1]],
      "prune daily": [PRUNE_SQL.daily, ["r", 1]],
      "latest sample": [LOAD_SQL.latest, ["r"]],
    };
    for (const [name, [query, args]] of Object.entries(plans)) {
      const plan = plain(await loads.queryPlan(query, ...args)) as string[];
      assert.ok(plan.every((line) => !/^SCAN /.test(line)), `${name}: ${plan.join(" | ")}`);
      assert.ok(plan.some((line) => /^SEARCH .* USING (COVERING )?INDEX (sqlite_autoindex_samples_1|sqlite_autoindex_relay_buckets_1|sqlite_autoindex_relay_daily_1)/.test(line)), `${name}: ${plan.join(" | ")}`);
    }
    // (the relays known: one search of each small table, none of samples)
    const known = plain(await loads.queryPlan(LOAD_SQL.known)) as string[];
    assert.ok(known.every((line) => !/\bsamples\b/.test(line)), known.join(" | "));
  } finally {
    await h.close();
  }
});

test("a prune takes off each relay's buckets and days that end before its oldest sample kept, and the latest samples say each relay's newest", async () => {
  const h = await harness();
  try {
    const loads = await h.object("RELAY_LOAD", "primary");
    const now = h.now();
    const KEEP = 8 * DAY;
    const [a, b] = ["https://a.relay.example", "https://b.relay.example"];
    // Two relays across more than KEEP, hours apart, so the hourly prune runs as they come.
    await loads.recordAt(a, stream(now - 10 * DAY, now - 9 * DAY, 2, false, 600));
    await loads.recordAt(b, stream(now - 10 * DAY, now - 9 * DAY, 3, false, 600));
    await loads.recordAt(a, stream(now - 2 * 3600, now - 600, 4, false));
    await loads.recordAt(b, stream(now - 2 * 3600, now - 60, 5, false));
    const oldest = now - 60 - KEEP;
    for (const relay of [a, b]) {
      const stale = plain(await loads.sqlRows("SELECT COUNT(*) AS n FROM relay_buckets WHERE relay = ? AND (bucket + 1) * step <= ?", relay, oldest - 3600))[0].n;
      assert.equal(stale, 0, `${relay}: buckets older than its oldest sample`);
      const days = plain(await loads.sqlRows("SELECT COUNT(*) AS n FROM relay_daily WHERE relay = ? AND (day + 1) * ? <= ?", relay, DAY, oldest - 3600))[0].n;
      assert.equal(days, 0, `${relay}: days older than its oldest sample`);
      assert.ok(plain(await loads.rollupRows(relay)).buckets > 0, `${relay}: its recent buckets kept`);
    }
    await compared(loads, [a, b], "pruned");
    const latest = plain(await loads.sqlRows("SELECT relay, MAX(at) AS at FROM samples GROUP BY relay ORDER BY relay")) as { relay: string; at: number }[];
    const snapshot = plain(await loads.healthSnapshot([a, b, "https://none.relay.example"]));
    assert.deepEqual(snapshot.lastSampled, { [a]: latest[0]!.at, [b]: latest[1]!.at, "https://none.relay.example": null });
  } finally {
    await h.close();
  }
});
