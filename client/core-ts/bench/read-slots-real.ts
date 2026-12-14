// The read slots in the real core against the model (`bench/read-slots.ts`): this core started on the test host
// with 12 stations, every read the model counts sent through the core's own sync (`#archivedFrom`, `#startReconnectBg`
// and its `also` part, `requests.call`, `onReplied` weighing what came), its answers held back by the same shared link
// on the test clock (processor sharing, 60 ms to the first byte), at 60 KB/s and 2 MB/s. The station whose chat is
// shown (station 0) says so through `client.focus`. Each row: the core, the model's same row, and how far apart.
//
// Run: node --import ./test/setup-env.mjs bench/read-slots-real.ts
import { Effect } from "effect";
import type { HttpRequest, HttpResponse } from "../src/host-of.ts";
import { StationAddr } from "../src/station/addr.ts";
import { HostWire } from "../src/station/wire.ts";
import { RECONNECT_BG_BUDGET, RECONNECT_BG_MOST, ReadSlots } from "../src/station/read-slots.ts";
import { call, subscribe } from "../test/helpers.ts";
import { base, started } from "../test/station-fixture.ts";
import { scenarios, versions } from "./read-slots.ts";

type J = any;
const KB = 1024;
const RTT = 60;
const N = 12;
const SPEEDS: [string, number][] = [["60 KB/s", 60 * KB], ["2 MB/s", 2 * 1024 * KB]];

/// One link shared by what is out on it, as the model's, stepped by the test clock.
class Link {
  readonly #bw: number;
  readonly #reqs: { left: number; at: number; done: () => void }[] = [];
  constructor(bw: number) {
    this.#bw = bw / 1000;
  }
  add(bytes: number, now: number, done: () => void): void {
    this.#reqs.push({ left: Math.max(bytes, 1e-6), at: now + RTT, done });
  }
  get busy(): boolean {
    return this.#reqs.length > 0;
  }
  /// What moved over `dt` ms ending at `now`, answers that came told.
  step(now: number, dt: number): void {
    const active = this.#reqs.filter((r) => r.at <= now - dt + 1e-9 || r.at < now);
    if (active.length > 0) {
      for (const r of active) {
        const from = Math.max(now - dt, r.at);
        r.left -= (this.#bw / active.length) * (now - from);
      }
    }
    const ended = this.#reqs.filter((r) => r.at <= now && r.left <= 1e-6);
    for (const r of ended) this.#reqs.splice(this.#reqs.indexOf(r), 1);
    for (const r of ended) r.done();
  }
}

const pathOf = (req: HttpRequest) => req.url.replace(/^https:\/\/[^/]+\/admin\/api/, "").replace(/^https:\/\/[^/]+/, "");
const stationOf = (req: HttpRequest) => {
  const m = /^https:\/\/([^/]+)/.exec(req.url);
  return m?.[1] ?? "?";
};

/// A JSON body of `bytes` bytes (padded), saying `value`.
function sized(value: J, bytes: number): Uint8Array {
  const text = JSON.stringify({ ...value, pad: "" });
  const pad = Math.max(0, Math.round(bytes) - text.length);
  return new TextEncoder().encode(JSON.stringify({ ...value, pad: " ".repeat(pad) }));
}

/// A wire telling which station a request is for (`x-test-station`), as `test/usage-stage1-sync.test.ts`'s.
class TaggedWire extends HostWire {
  // deno-lint-ignore no-explicit-any
  override request(station: any, head: any, body: Uint8Array, wrote?: (n: number) => void, guard?: () => boolean) {
    return super.request(station, { ...head, headers: [...head.headers, ["x-test-station", String(station.address ?? station)]] }, body, wrote, guard);
  }
}

async function core12(bw: number, ids: string[], answer: (station: string, path: string) => Uint8Array | undefined) {
  // deno-lint-ignore no-explicit-any
  const s = await started(base(), 0, (h) => new TaggedWire(h as any));
  const { host, core } = s;
  await host.settle();
  const link = new Link(bw);
  const orig = host.fetch.bind(host);
  const answered = new Map<string, number>();
  // deno-lint-ignore no-explicit-any
  (host as any).fetch = (req: HttpRequest) => {
    const path = pathOf(req);
    const st = req.headers.find(([k]) => k === "x-test-station")?.[1] ?? stationOf(req);
    const body = answer(st, path);
    if (body === undefined) return orig(req);
    return Effect.callback<HttpResponse>((resume) => {
      link.add(body.length, host.nowMs(), () => {
        answered.set(`${st} ${path}`, host.nowMs());
        resume(Effect.succeed({ status: 200, headers: [["content-type", "application/json"]], body }));
      });
    });
  };
  core.inner.data.set({ topic: "workspace", workspace: "ws" }, { id: "ws", stations: ids.map((id, i) => ({ id, name: `S${i}`, online: true, last_seen: 1 })) });
  core.inner.stations.reconcile();
  await host.settle();
  const ui = core.connect();
  call(core, ui, 900, "client.focus", { visible: true, focused: true, workspace: "ws", chat: { station: `ws/${ids[0]}`, thread: 1 } });
  await host.settle();
  /// Steps the clock 1 ms at a time till `done` (and the link idle), at most `most` ms; the ms it took.
  const drive = async (done: () => boolean, most = 120_000) => {
    const t0 = host.nowMs();
    while (host.nowMs() - t0 < most) {
      await host.time.pass(1, 1);
      link.step(host.nowMs(), 1);
      if (!link.busy && done()) break;
    }
    return host.nowMs() - t0;
  };
  return { host, core, ui, link, answered, drive };
}

type Row = { scenario: string; metric: string; speed: string; real: number };

async function archive(speed: string, bw: number, again: boolean): Promise<Row[]> {
  const ids = Array.from({ length: N }, (_, i) => `a${i}`);
  const page = 33.0 * KB / (N * 3);
  const next: Record<string, string | null> = { "": "1000:c1", "1000:c1": "900:c2", "900:c2": null };
  const c = await core12(bw, ids, (st, path) => {
    const m = /^\/chats\?archived=1&page=(.*)$/.exec(path);
    if (m === null) return undefined;
    const cur = decodeURIComponent(m[1]!);
    return sized({ rows: [{ id: `${st}-${cur}`, title: "t", updatedAt: 2000 - cur.length, archived: true }], next: next[cur] ?? null }, page);
  });
  const slots = c.core.inner.stations.archiveSlots;
  const label = again ? "W3 archive sweep again in session" : "W3 archive first sweep (cold)";
  if (again) for (const id of ids) slots.heard(`ws/${id}`, page);
  const t0 = c.host.nowMs();
  subscribe(c.core, c.ui, 1, { topic: "archive", scope: "ws" });
  const took = await c.drive(() => slots.out === 0 && slots.waiting === 0 && c.answered.size >= N * 3);
  if (c.answered.size < N * 3) console.error(`${label} ${speed}: ${c.answered.size} pages answered: ${[...c.answered.keys()].slice(0, 3).join(", ")}`);
  const first = (c.answered.get(`ws/${ids[0]} /chats?archived=1&page=`) ?? NaN) - t0;
  await c.core.close();
  return [
    { scenario: label, metric: "foreground first page (ms)", speed, real: first },
    { scenario: label, metric: "all 36 pages (ms)", speed, real: took },
  ];
}

async function reconnect(speed: string, bw: number, label: string, bg: number[], fg: number, prev: number | null): Promise<Row[]> {
  const ids = Array.from({ length: N }, (_, i) => `s${i}`);
  const sizes = new Map<string, number>([[`ws/${ids[0]}`, fg], ...ids.slice(1).map((id, i) => [`ws/${id}`, bg[i]!] as [string, number])]);
  const c = await core12(bw, ids, (st, path) => {
    if (!path.startsWith("/w4-bg/") && !path.startsWith("/w4-fg/")) return undefined;
    return sized({ ok: true }, (sizes.get(st) ?? 0) / 12);
  });
  const sync = c.core.inner.stations;
  let done = 0;
  // (each station's background reads: 12 at once, as the model's batch)
  sync.also.length = 0;
  sync.also.push({
    read: (address: string) => Effect.asVoid(Effect.all(Array.from({ length: 12 }, (_, i) => Effect.ignore(sync.requests.call(StationAddr.parse(address), "GET", `/w4-bg/${i}`, null, { quiet: true }))), { concurrency: "unbounded" })).pipe(Effect.ensuring(Effect.sync(() => { done++; }))),
    event: () => {},
  });
  // (what the setup's own reconnects weighed let go of: a cold run starts cold, a run in session from `prev`)
  // deno-lint-ignore no-explicit-any
  (sync as any).reconnectBgSlots = new ReadSlots(RECONNECT_BG_BUDGET, RECONNECT_BG_MOST);
  if (prev !== null) for (const id of ids) sync.reconnectBgSlots.heard(`ws/${id}`, prev);
  const t0 = c.host.nowMs();
  // (station 0's own reads, a person waiting on them: never slotted)
  let own = 0;
  for (let i = 0; i < 12; i++) Effect.runFork(Effect.ensuring(Effect.ignore(sync.requests.call(StationAddr.parse(`ws/${ids[0]}`), "GET", `/w4-fg/${i}`, null)), Effect.sync(() => { own++; })));
  for (const id of ids) sync.snapshot(`ws/${id}`);
  const took = await c.drive(() => done >= N && own >= 12 && sync.reconnectBgSlots.out === 0 && sync.reconnectBgSlots.waiting === 0);
  let fgAt = 0;
  for (const [k, t] of c.answered) if (k.startsWith(`ws/${ids[0]} `)) fgAt = Math.max(fgAt, t);
  await c.core.close();
  return [
    { scenario: label, metric: "foreground station ready (ms)", speed, real: fgAt - t0 },
    { scenario: label, metric: "full batch (ms)", speed, real: took },
  ];
}

const model = scenarios(versions());
const each = 32.5 * KB / N;
const nothing = 0.28 * KB / N;
const rows: Row[] = [];
for (const [speed, bw] of SPEEDS) {
  rows.push(...(await reconnect(speed, bw, "W2 reconnect cold connect", Array(N - 1).fill(each), each, null)));
  rows.push(...(await reconnect(speed, bw, "W2 reconnect unchanged (304 storm)", Array(N - 1).fill(nothing), nothing, each)));
  rows.push(...(await reconnect(speed, bw, "W2 reconnect all changed in session", Array(N - 1).fill(each), each, each)));
  rows.push(...(await archive(speed, bw, false)));
  rows.push(...(await archive(speed, bw, true)));
}
console.log("| Scenario | Metric | Link | real core (C) | model (C) | apart |\n|---|---|---|---:|---:|---:|");
for (const r of rows) {
  const m = model.find((x) => x.scenario === r.scenario && x.metric === r.metric && x.speed === r.speed)!.values[3]!;
  const apart = ((r.real - m) / m) * 100;
  console.log(`| ${r.scenario} | ${r.metric} | ${r.speed} | ${r.real.toFixed(0)} | ${m.toFixed(0)} | ${apart >= 0 ? "+" : ""}${apart.toFixed(1)}%${Math.abs(apart) > 15 ? " ⚠" : ""} |`);
}
process.exit(0);
