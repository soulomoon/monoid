import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { LIMITS } from "../src/limits.ts";
import { hasRelayCounterSample, relayConns, relayCounters, relayLoad, type Load } from "../src/relay-metrics.ts";
import { relayLoadView, relayMinute, type Sample } from "../src/relay-load-view.ts";

// A cron at a minute that is only the every-minute one's (not the hourly models' at :07, not a probe's): the real
// clock's minute made the hourly catalog's fetch of models.dev run in the test at :07 (2026-11-08, run 42469996303).
const EVERY_MINUTE_ONLY = new Date(Date.UTC(2026, 0, 1, 0, 1));

const METRICS = [
  "# HELP relayserver_bytes_sent_total x",
  "relayserver_bytes_sent_total 1000",
  "relayserver_bytes_recv_total 2000",
  "relayserver_send_packets_sent_total 90",
  "relayserver_send_packets_recv_total 95",
  "relayserver_send_packets_dropped_total 10",
  "relayserver_accepts_total 7",
  "relayserver_disconnects_total 2",
].join("\n");

const load = (l: Partial<Load>): Load => ({ sent: 0, recv: 0, frames: 0, packets: 0, dropped: 0, accepts: 0, disconnects: 0, ...l });

test("a relay's load is read from iroh-relay's metrics and the lines relay-load.sh adds", () => {
  assert.deepEqual(relayLoad(METRICS), { sent: 1000, recv: 2000, frames: 185, packets: 90, dropped: 10, accepts: 7, disconnects: 2 });
  assert.deepEqual(relayLoad(`${METRICS}\nnode_rx 500\nnode_tx 600\nnode_load1 0.25\n`), { sent: 1000, recv: 2000, frames: 185, packets: 90, dropped: 10, accepts: 7, disconnects: 2, rx: 500, tx: 600, load1: 0.25 });
  assert.deepEqual(relayLoad(""), load({}));
});

test("a relay that checks relay tokens says how they went, each minute", () => {
  const tokens = (valid: number, missing: number, invalid: number, denied: number) =>
    [`relayserver_access_token_valid_total ${valid}`, `relayserver_access_token_missing_total ${missing}`, `relayserver_access_token_invalid_total ${invalid}`, `relayserver_access_token_denied_total ${denied}`].join("\n");
  assert.equal(relayLoad(METRICS).tokens, undefined, "a relay from before them says none");
  const before = relayLoad(`${METRICS}\n${tokens(10, 5, 1, 0)}`);
  const after = relayLoad(`${METRICS}\n${tokens(14, 6, 3, 2)}`);
  assert.deepEqual(after.tokens, { valid: 14, missing: 6, invalid: 3, denied: 2 });
  const minute = relayMinute({ at: 1_800_000_000, load: before }, { at: 1_800_000_060, load: after });
  assert.deepEqual([minute?.token_valid, minute?.token_missing, minute?.token_invalid, minute?.token_denied], [4, 1, 2, 2]);
  assert.equal(relayMinute({ at: 1_800_000_000, load: relayLoad(METRICS) }, { at: 1_800_000_060, load: after })?.token_valid, undefined, "not across a relay from before them");
});

test("rates come from what the counters grew by, a restart counting from zero and a gap counting nothing", () => {
  const day = 1_800_000_000 - (1_800_000_000 % 86_400);
  const now = day + 3600;
  const samples: Sample[] = [
    // Yesterday, then today: what grew across midnight is today's.
    { at: day - 60, load: load({ sent: 0, recv: 0, frames: 0 }) },
    { at: day + 60, load: load({ sent: 6_000, recv: 6_000, frames: 10 }) },
    // A gap of an hour: no rate, but its traffic is today's.
    { at: now - 240, load: load({ sent: 66_000, recv: 6_000, frames: 20, packets: 100, dropped: 0, accepts: 5, disconnects: 1 }) },
    { at: now - 180, load: load({ sent: 72_000, recv: 12_000, frames: 30, packets: 190, dropped: 10, accepts: 6, disconnects: 1 }) },
    // Restarted: from zero again.
    { at: now - 120, load: load({ sent: 6_000, recv: 6_000, frames: 5, packets: 90, dropped: 5, accepts: 1, disconnects: 0 }) },
    { at: now - 60, load: load({ sent: 12_000, recv: 12_000, frames: 10, packets: 180, dropped: 20, accepts: 3, disconnects: 1, rx: 100, tx: 100 }) },
  ];
  const view = relayLoadView("https://r.example", samples, now);
  assert.equal(view.at, now - 60);
  assert.equal(view.open, 2);
  // 6000 + 6000 + 6000 bytes sent over 180 s.
  assert.deepEqual(view.now, { sent: 100, recv: 100, dropped: 30 / 300, rx: null, tx: null });
  assert.deepEqual(view.today, { bytes: 6_000 + 60_000 + 6_000 + 6_000 + 6_000, frames: 10 + 10 + 10 + 5 + 5 });
  // The last three steps fall in the five minutes before the hour.
  const last = view.day.sent.length - 1;
  assert.equal(view.day.step, 300);
  assert.equal(view.day.sent.length, 288);
  assert.equal(view.day.start + last * 300, now);
  assert.equal(view.day.sent[last], null);
  assert.equal(view.day.sent[last - 1], Math.round(18_000 / 180));
  // The most it held in those five minutes.
  assert.equal(view.day.open[last - 1], 5);
  assert.equal(view.day.dropped[last - 1], 30 / 300);
  // The step across the gap made no rate.
  assert.equal(view.day.sent.filter((v) => v !== null).length, 2);
  assert.equal(view.week.sent.length, 168);
});

test("a chart shows each bucket's busiest minute, timed by when the relay read its counters", () => {
  const now = 1_800_000_000 - (1_800_000_000 % 3600);
  const samples: Sample[] = [
    { at: now - 590, load: load({ sent: 0 }) },
    // A burst of a minute, then quiet: the five minutes' average would be a fifth of it.
    { at: now - 530, load: load({ sent: 600_000 }) },
    { at: now - 470, load: load({ sent: 600_000 }) },
    { at: now - 410, load: load({ sent: 600_000 }) },
    { at: now - 350, load: load({ sent: 600_000 }) },
    { at: now - 290, load: load({ sent: 600_000 }) },
    // Read a minute later, but its post took 50 s to arrive: 60 000 bytes in a minute, not in 10 s.
    { at: now - 180, load: load({ sent: 600_000, time: now - 230 }) },
    { at: now - 170, load: load({ sent: 660_000, time: now - 170 }) },
  ];
  const view = relayLoadView("https://r.example", samples, now);
  const day = view.day.sent.length - 1, week = view.week.sent.length - 1;
  assert.equal(view.day.sent[day - 2], 10_000);
  assert.equal(view.day.sent[day - 1], 1_000);
  // The same peak over the week, whose buckets are an hour.
  assert.equal(view.week.sent[week - 1], 10_000);
  assert.equal(relayLoad(`${METRICS}\nnode_time 1800000000\n`).time, 1_800_000_000);
});

test("a relay sampled long ago has no rate now", () => {
  const now = 1_800_000_000;
  const view = relayLoadView("https://r.example", [{ at: now - 3600, load: load({ accepts: 3 }) }, { at: now - 3540, load: load({ accepts: 4, sent: 600 }) }], now);
  assert.equal(view.now, null);
  assert.equal(view.open, null);
  assert.equal(relayLoadView("https://r.example", [], now).at, null);
  // Two recent samples with the same timestamp must not divide by zero.
  const sameAt = relayLoadView("https://r.example", [
    { at: now - 60, load: load({ sent: 100, recv: 200, rx: 10, tx: 20 }) },
    { at: now - 60, load: load({ sent: 500, recv: 600, rx: 50, tx: 60 }) },
  ], now);
  assert.equal(sameAt.now, null);
});

test("relays send their load from their own address; the console shows each relay's", async () => {
  const relay = "https://203.0.113.7";
  const h = await harness({ relayUrls: relay, relayNames: { [relay]: "北京" } });
  try {
    const push = (from: string | null, named: string, body = METRICS) => h.fetch("/v1/relays/load", { method: "POST", headers: { "x-stillfail-relay": named, ...(from ? { "cf-connecting-ip": from } : {}) }, body });
    assert.equal((await push(null, relay)).status, 403);
    assert.equal((await push("198.51.100.1", relay)).status, 403);
    assert.equal((await push("203.0.113.7", "https://elsewhere.example")).status, 400);
    assert.equal((await push("203.0.113.7", relay, "x".repeat(300 * 1024))).status, 413);
    assert.equal((await push("203.0.113.7", `${relay}/`)).status, 200);
    const admin = h.as(await h.login("alice"), "admin");
    const answer = await (await admin("GET", "/v1/admin/relays")).json() as { relays: { url: string; name: string; at: number | null; open: number | null; limits?: unknown }[] };
    assert.deepEqual(answer.relays.map((r) => r.url), [h.origin, relay]);
    const [own, beijing] = answer.relays;
    // still.fail's own, held to its budget, not sampled (no cron ran).
    assert.deepEqual([own!.name, own!.at, own!.limits], [new URL(h.origin).host, null, { bytes: LIMITS.bytesPerDay, frames: LIMITS.framesPerDay }]);
    assert.deepEqual([beijing!.name, beijing!.at, beijing!.open, beijing!.limits], ["北京", h.now(), 5, undefined]);
    assert.equal((await h.as(await h.login("bob"), "admin")("GET", "/v1/admin/relays")).status, 404);
  } finally {
    await h.close();
  }
});

const drops = (n: number) => [
  `relayserver_send_packets_dropped_no_client_total ${n}`,
  `relayserver_send_packets_dropped_queue_full_total ${2 * n}`,
  `relayserver_send_packets_dropped_queue_expired_total ${3 * n}`,
  `relayserver_send_packets_dropped_write_failed_total ${4 * n}`,
  "relayserver_send_packets_dropped_udp_no_addr_total 0",
  `relayserver_send_packets_dropped_udp_too_large_total ${5 * n}`,
  `relayserver_send_packets_dropped_udp_send_failed_total ${6 * n}`,
  `relayserver_send_queue_closed_total ${7 * n}`,
  `relayserver_send_flush_failed_total ${8 * n}`,
].join("\n");

test("a relay minute needs both samples of each counter and the full set of drop reasons", () => {
  const sample = (extra: string) => relayLoad(`${METRICS}\n${extra}`);
  const minute = (a: string, b: string) => relayMinute({ at: 60, load: sample(a) }, { at: 120, load: sample(b) })!;
  const old = minute("", "");
  assert.deepEqual(minute("", drops(2)), old);
  assert.deepEqual(minute(drops(1), ""), old);
  const line = "relayserver_send_packets_dropped_queue_full_total 2";
  for (const replacement of ["", line + "\n" + line, ...["NaN", "+Inf", "-1", "1.5", "9007199254740992", "0x10"].map((v) => line.replace(" 2", " " + v))]) {
    const bad = drops(1).replace(line, replacement);
    const expected = { ...old, send_queue_closed: 7, send_flush_failed: 8 };
    assert.deepEqual(minute(bad, drops(2)), expected);
    assert.deepEqual(minute(drops(0), bad), expected);
  }
  const queue = "relayserver_send_queue_closed_total 7";
  const flush = "relayserver_send_flush_failed_total 8";
  assert.deepEqual(minute(queue, drops(2)), { ...old, send_queue_closed: 7 });
  assert.deepEqual(minute(drops(0), flush), { ...old, send_flush_failed: 8 });
  assert.deepEqual(minute(drops(0), [queue, queue, flush + ".5"].join("\n")), old);
  assert.deepEqual(minute(drops(1), [queue.replace(" 7", " 0"), flush.replace(" 8", " 9")].join("\n")), { ...old, send_queue_closed: 0, send_flush_failed: 1 });
  assert.equal(relayMinute({ at: 60, load: sample(drops(1)) }, { at: 661, load: sample(drops(2)) }), null);
  assert.equal(hasRelayCounterSample(drops(1)), false);
  assert.deepEqual(relayCounters(drops(1)), relayCounters(""));
  assert.deepEqual(relayCounters(`${METRICS}\n${drops(1)}`), relayCounters(METRICS));
});

test("a drop reason that falls resets all reasons and a relay restart resets each send counter", () => {
  const a = relayLoad(`${METRICS}\n${drops(1)}`);
  const b = relayLoad(`${METRICS}\n${drops(2)}`);
  const minute = (load: Load) => relayMinute({ at: 60, load: a }, { at: 120, load })!;
  const fell = minute(relayLoad(`${METRICS}\n${drops(2).replace("no_client_total 2", "no_client_total 0")}`));
  assert.deepEqual([fell.drop_no_client, fell.drop_queue_full, fell.dropped, fell.send_queue_closed], [0, 4, 0, 7]);
  for (const restarted of [minute({ ...b, disconnects: 1 }), minute({ ...b, dropped: 1 })]) {
    assert.deepEqual([restarted.drop_queue_full, restarted.send_queue_closed, restarted.send_flush_failed], [4, 14, 16]);
  }
  const view = (first: Load, last: Load) => relayLoadView("https://r.example", [{ at: 60, load: first }, { at: 120, load: last }], 120);
  assert.deepEqual(view(a, b), view(relayLoad(METRICS), relayLoad(METRICS)));
});

test("what a relay did between two of its samples goes to Cloud Logging as a log line", async () => {
  const relay = "https://203.0.113.7";
  const got: any[] = [];
  const h = await harness({ relayUrls: relay, telemetry: async (request) => (got.push({ url: request.url, body: JSON.parse(await request.text()) }), new Response("{}")) });
  try {
    const push = (body: string) => h.fetch("/v1/relays/load", { method: "POST", headers: { "x-stillfail-relay": relay, "cf-connecting-ip": "203.0.113.7" }, body });
    // The first sample has none before it: nothing said.
    const extra = "relayserver_send_packets_dropped_unknown_total 3";
    assert.equal((await push(`${METRICS}\n${drops(1)}\n${extra}\nnode_time ${h.now() - 60}\n`)).status, 200);
    assert.equal(got.length, 0);
    const later = METRICS.replace("bytes_sent_total 1000", "bytes_sent_total 61000").replace("dropped_total 10", "dropped_total 40").replace("accepts_total 7", "accepts_total 9");
    assert.equal((await push(`${later}\n${drops(2)}\n${extra}\nnode_load1 0.5\nnode_time ${h.now()}\n`)).status, 200);
    assert.equal(got.length, 1);
    assert.equal(got[0].url, "https://telemetry.googleapis.com/v1/logs");
    const [resource] = got[0].body.resourceLogs;
    const attrs = (list: any[]) => Object.fromEntries(list.map((a: any) => [a.key, a.value.intValue ?? a.value.doubleValue ?? a.value.stringValue]));
    assert.deepEqual(attrs(resource.resource.attributes), { "service.name": "stillfail-relay", "stillfail.relay": "203.0.113.7", "gcp.project_id": "stillfail-test" });
    const [line] = resource.scopeLogs[0].logRecords;
    assert.equal(line.body.stringValue, "relay minute");
    assert.deepEqual(attrs(line.attributes), {
      "log.target": "relay", "log.secs": "60", "log.open": "7", "log.accepts": "2", "log.disconnects": "0",
      "log.sent": "60000", "log.recv": "0", "log.packets": "0", "log.dropped": "30", "log.load1": 0.5,
      // The relay reads the total and its reasons at different times. Keep both even when they differ.
      "log.drop_no_client": "1", "log.drop_queue_full": "2", "log.drop_queue_expired": "3", "log.drop_write_failed": "4",
      "log.drop_udp_no_addr": "0", "log.drop_udp_too_large": "5", "log.drop_udp_send_failed": "6",
      "log.send_queue_closed": "7", "log.send_flush_failed": "8",
    });
  } finally {
    await h.close();
  }
});

// The last stretch to each client, which the relay's counters do not see (relay-load.sh `node_conn`): the connection
// counters show its round trips and retransmissions. Each connection that sent in the minute goes to Cloud Logging as a `relay
// conn` line beside the minute's, whatever the minute says; lines that do not read are left out.
test("each client connection a relay's kernel saw goes to Cloud Logging beside its minute", async () => {
  const conn = "node_conn 58.216.63.0 39879 25.878 25.228 3646482 126655 2816728 1322 1";
  assert.deepEqual(relayConns(`${METRICS}\n${conn}\nnode_conn 1.2.3.0 x\nnode_conn <b> 1 1 1 1 1 1 1 0\nnode_conn 2409:8a1e:6c20:: 5555 40 30 900 0 8000 10 0\n`), [
    { peer: "58.216.63.0", port: 39879, rtt: 25.878, minrtt: 25.228, sent: 3646482, again: 126655, rate: 2816728, limited: true },
    { peer: "2409:8a1e:6c20::", port: 5555, rtt: 40, minrtt: 30, sent: 900, again: 0, rate: 8000, limited: false },
  ]);
  const relay = "https://203.0.113.7";
  const got: any[] = [];
  const h = await harness({ relayUrls: relay, telemetry: async (request) => (got.push(JSON.parse(await request.text())), new Response("{}")) });
  try {
    // The first sample has no minute before it: its connections are said all the same.
    const r = await h.fetch("/v1/relays/load", { method: "POST", headers: { "x-stillfail-relay": relay, "cf-connecting-ip": "203.0.113.7" }, body: `${METRICS}\nnode_time ${h.now()}\n${conn}\n` });
    assert.equal(r.status, 200);
    assert.equal(got.length, 1);
    const lines = got[0].resourceLogs[0].scopeLogs[0].logRecords;
    assert.deepEqual(lines.map((l: any) => l.body.stringValue), ["relay conn"]);
    const attrs = Object.fromEntries(lines[0].attributes.map((a: any) => [a.key, a.value.intValue ?? a.value.doubleValue ?? a.value.stringValue ?? a.value.boolValue]));
    assert.deepEqual(attrs, {
      "log.target": "relay", "log.peer": "58.216.63.0", "log.port": "39879", "log.rtt": 25.878, "log.minrtt": 25.228,
      "log.sent": "3646482", "log.again": "126655", "log.rate": "2816728", "log.limited": true,
    });
  } finally {
    await h.close();
  }
});

test("the cron reads still.fail's own relay's counters, and says in Cloud Logging how near its budget's limits it is", async () => {
  const got: any[] = [];
  const h = await harness({ telemetry: async (request) => (got.push(JSON.parse(await request.text())), new Response("{}")) });
  try {
    const api = (await h.mf.getWorker("api")) as unknown as { scheduled(options: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }> };
    assert.equal((await api.scheduled({ cron: "* * * * *", scheduledTime: EVERY_MINUTE_ONLY })).outcome, "ok");
    const admin = h.as(await h.login("alice"), "admin");
    const answer = await (await admin("GET", "/v1/admin/relays")).json() as { relays: { at: number | null; open: number | null }[] };
    assert.equal(answer.relays[0]!.at, h.now());
    assert.equal(answer.relays[0]!.open, 0);
    // Its first sample: no minute yet, but the budget's standing.
    const lines = got.flatMap((b) => b.resourceLogs ?? []).flatMap((r: any) => r.scopeLogs[0].logRecords).filter((l: any) => l.body.stringValue === "relay minute");
    assert.equal(lines.length, 1);
    const at = Object.fromEntries(lines[0].attributes.map((a: any) => [a.key, a.value.intValue ?? a.value.boolValue ?? a.value.stringValue]));
    assert.deepEqual(
      [at["log.running"], at["log.open"], at["log.today_bytes"], at["log.limit_bytes"], at["log.limit_connections"], at["log.full"], at["log.secs"]],
      [true, "0", "0", String(LIMITS.bytesPerDay), String(LIMITS.connections), "none", undefined],
    );
  } finally {
    await h.close();
  }
});

// The budget reads the relay process between two of the cron's samples, and stops it once the day ran out: no sample
// comes after, and what the samples add up to stays just under the limit (2026-11-14 to 11-18). What it counted is the
// budget's to say, and still.fail/status shows the relay refusing for the day, not down, however long it has been stopped.
async function ranOut(exhaust: (budget: any) => Promise<void>) {
  const got: any[] = [];
  const h = await harness({ telemetry: async (request) => (got.push(JSON.parse(await request.text())), new Response("{}")) });
  const api = (await h.mf.getWorker("api")) as unknown as { scheduled(options: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }> };
  const cron = async () => assert.equal((await api.scheduled({ cron: "* * * * *", scheduledTime: EVERY_MINUTE_ONLY })).outcome, "ok");
  const own = new URL(h.origin).host;
  const state = async () => ((await (await h.fetch("/v1/status")).json()) as { services: { name?: string; state: string }[] }).services.find((s) => s.name === own)?.state;
  const minute = () => {
    const lines = got.flatMap((b) => b.resourceLogs ?? []).flatMap((r: any) => r.scopeLogs[0].logRecords).filter((l: any) => l.body.stringValue === "relay minute");
    return Object.fromEntries(lines.at(-1).attributes.map((a: any) => [a.key, a.value.intValue ?? a.value.boolValue ?? a.value.stringValue]));
  };
  try {
    await cron();
    assert.equal(minute()["log.full"], "none");
    assert.equal(await state(), "up");
    const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
    const budget = budgets.get(budgets.idFromName("primary"));
    await exhaust(budget);
    await budget.poll();
    const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
    assert.equal(await relays.get(relays.idFromName("primary")).destroyCount(), 1);
    const seen: Record<string, unknown>[] = [];
    await cron();
    seen.push({ ...minute(), state: await state() });
    // Longer stopped than a relay whose counters stop coming is up for (status.ts RELAY_SAMPLED).
    assert.equal((await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 360 }) })).status, 200);
    await cron();
    seen.push({ ...minute(), state: await state() });
    return seen;
  } finally {
    await h.close();
  }
}

test("the frames of the day run out between two samples: the minute says so from the budget's count, the status page degraded", async () => {
  const seen = await ranOut((budget) => budget.exhaustBudget("frames"));
  for (const at of seen) {
    assert.deepEqual(
      [at["log.running"], at["log.today_frames"], at["log.limit_frames"], at["log.full"], at.state],
      [false, String(LIMITS.framesPerDay), String(LIMITS.framesPerDay), "frames", "degraded"],
    );
  }
});

test("a relay's Worker from before, with no standing and its own frames a day, is said to have run out all the same", async () => {
  const seen = await ranOut((budget) => budget.exhaustedAsBefore());
  for (const at of seen) {
    assert.deepEqual([at["log.running"], at["log.today_frames"], at["log.limit_frames"], at["log.full"], at.state], [false, "60000000", "60000000", "frames", "degraded"]);
  }
});

test("a transient metrics scrape failure on still.fail's own relay reports scrape_error instead of running=false", async () => {
  const got: any[] = [];
  const h = await harness({ telemetry: async (request) => (got.push(JSON.parse(await request.text())), new Response("{}")) });
  const api = (await h.mf.getWorker("api")) as unknown as { scheduled(options: { cron: string; scheduledTime: Date }): Promise<{ outcome: string }> };
  const cron = async () => assert.equal((await api.scheduled({ cron: "* * * * *", scheduledTime: EVERY_MINUTE_ONLY })).outcome, "ok");
  const own = new URL(h.origin).host;
  const state = async () => ((await (await h.fetch("/v1/status")).json()) as { services: { name?: string; state: string }[] }).services.find((s) => s.name === own)?.state;
  const minute = () => {
    const lines = got.flatMap((b) => b.resourceLogs ?? []).flatMap((r: any) => r.scopeLogs[0].logRecords).filter((l: any) => l.body.stringValue === "relay minute");
    return Object.fromEntries(lines.at(-1).attributes.map((a: any) => [a.key, a.value.intValue ?? a.value.boolValue ?? a.value.stringValue]));
  };
  try {
    await cron();
    assert.equal(minute()["log.running"], true);
    assert.equal(minute()["log.scrape_error"], undefined);
    assert.equal(await state(), "up");

    const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
    await relays.get(relays.idFromName("primary")).failReads(1);
    await cron();
    const failed = minute();
    assert.equal(failed["log.running"], undefined);
    assert.equal(failed["log.open"], undefined);
    assert.equal(failed["log.scrape_error"], "the relay process did not answer");
    assert.equal(failed["log.full"], "none");
    assert.equal(await state(), "up");

    // Next minute recovers cleanly with running=true and no scrape_error.
    await cron();
    const recovered = minute();
    assert.equal(recovered["log.running"], true);
    assert.equal(recovered["log.scrape_error"], undefined);
  } finally {
    await h.close();
  }
});

test("a relay that buckets its connections and datagrams says them each minute; one from before says none", () => {
  const buckets = (scale: number) =>
    [
      ...["lt1s", "1s_10s", "10s_60s", "ge60s"].flatMap((life, i) => [`relayserver_conns_closed_${life}_fwd_total ${(i + 1) * scale}`, `relayserver_conns_closed_${life}_idle_total ${(i + 5) * scale}`]),
      ...["le128", "le512", "le1200", "gt1200"].flatMap((size, i) => [`relayserver_recv_frames_${size}_total ${(i + 1) * 10 * scale}`, `relayserver_recv_bytes_${size}_total ${(i + 1) * 1000 * scale}`]),
    ].join("\n");
  const old = relayLoad(METRICS);
  assert.equal(old.closed, undefined, "an iroh-relay from before them says none");
  assert.equal(old.sizes, undefined);
  const before = relayLoad(`${METRICS}\n${buckets(1)}`);
  const after = relayLoad(`${METRICS}\n${buckets(3)}`);
  assert.deepEqual(after.closed, { lt1s_fwd: 3, lt1s_idle: 15, "1s_10s_fwd": 6, "1s_10s_idle": 18, "10s_60s_fwd": 9, "10s_60s_idle": 21, ge60s_fwd: 12, ge60s_idle: 24 });
  assert.deepEqual(after.sizes, { frames_le128: 30, bytes_le128: 3000, frames_le512: 60, bytes_le512: 6000, frames_le1200: 90, bytes_le1200: 9000, frames_gt1200: 120, bytes_gt1200: 12000 });
  const minute = relayMinute({ at: 1_800_000_000, load: before }, { at: 1_800_000_060, load: after })!;
  assert.equal(minute.closed_lt1s_idle, 10);
  assert.equal(minute.closed_ge60s_fwd, 8);
  assert.equal(minute.recv_frames_le128, 20);
  assert.equal(minute.recv_bytes_gt1200, 8000);
  // Flat numbers only: Cloud Logging takes each as an attribute of its own.
  assert.ok(Object.values(minute).every((v) => typeof v === "number"));
  // A relay from before them on either side of the minute: none said, the rest as it was.
  for (const [a, b] of [[old, after], [before, old]] as const) {
    const m = relayMinute({ at: 1_800_000_000, load: a }, { at: 1_800_000_060, load: b })!;
    assert.deepEqual(Object.keys(m).filter((k) => k.startsWith("closed_") || k.startsWith("recv_")), []);
    assert.equal(m.accepts, 0);
  }
  // A restart counts from zero: what the counter says after it is what grew.
  const restarted = relayMinute({ at: 1_800_000_000, load: after }, { at: 1_800_000_060, load: before })!;
  assert.equal(restarted.closed_lt1s_fwd, 1);
  // A kind's counters start over together: one of them that rose past its old count anyway is what it says, not what
  // it rose by; and where the relay's connections closed fell (it started again), all of them are.
  const sparse = { ...after, closed: { ...after.closed!, ge60s_fwd: 2 } };
  const again = { ...before, closed: { ...before.closed!, ge60s_fwd: 5 } };
  const sparseAgain = relayMinute({ at: 1_800_000_000, load: sparse }, { at: 1_800_000_060, load: again })!;
  assert.equal(sparseAgain.closed_ge60s_fwd, 5);
  assert.equal(sparseAgain.closed_lt1s_idle, 5);
  const fell = relayMinute({ at: 1_800_000_000, load: { ...before, disconnects: before.disconnects + 100 } }, { at: 1_800_000_060, load: after })!;
  assert.equal(fell.closed_lt1s_idle, 15);
  assert.equal(fell.recv_bytes_gt1200, 12000);
  // Rates and the view never read them.
  const view = relayLoadView("https://r.example", [{ at: 1_800_000_000, load: before }, { at: 1_800_000_060, load: after }], 1_800_000_060);
  assert.deepEqual(view.now, { sent: 0, recv: 0, dropped: null, rx: null, tx: null });
});
