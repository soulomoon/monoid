// The read slots (`src/station/read-slots.ts`) across a workspace of 12 stations, as a deterministic model: one link
// shared by everything out on it (processor sharing: what is transferring shares its bandwidth equally), each request
// answered after a fixed round trip and its body then transferred, at 60 KB/s and 2 MB/s. The real `ReadSlots` is
// driven as `src/station/sync.ts` drives it (a read's place given back, the waiting woken, then its next page asks
// again; a station whose chat is shown reads in front), beside the count-capped class before it
// (`bench/read-slots-count.ts`) as it stood before the archive was capped (`825a1968cc`) and on `36a6e1763b`.
// Sizes are those the pull requests that made the slots measured on the wire (zstd): #12163 (W1, `/profiles/pace`),
// #12212 (W2, reconnects), #12236 (W3, archived chats). The model reproduces their published baselines (`--check`).
//
// Run: node bench/read-slots.ts            the table (markdown)
//      node bench/read-slots.ts --sweep    each kind's budget swept against main
//      node bench/read-slots.ts --check    the baselines reproduced and the front never slower than main
import { pathToFileURL } from "node:url";
import { CountSlots } from "./read-slots-count.ts";
import * as Slots from "../src/station/read-slots.ts";

const KB = 1024;
const RTT = 60;
const N = 12;
const SPEEDS: [string, number][] = [["60 KB/s", 60 * KB], ["2 MB/s", 2 * 1024 * KB]];

type Pool = { take(k: string, front?: boolean): boolean; release(k: string): void; turns(): string[]; heard?(k: string, b: number): void; peak: number };
type Made = (() => Pool) | null; // null: none (every read at once)
/// One key's work: steps one after another (pages), each a batch of requests' bytes at once.
type Job = { key: string; steps: number[][]; front?: boolean; later?: boolean };
type Req = { left: number; at: number; done: (t: number) => void };

class Link {
  t = 0;
  readonly #bw: number;
  readonly #reqs: Req[] = [];
  constructor(bw: number) {
    this.#bw = bw / 1000;
  }
  send(bytes: number, done: (t: number) => void): void {
    this.#reqs.push({ left: bytes, at: this.t + RTT, done });
  }
  run(): void {
    while (this.#reqs.length > 0) {
      const active = this.#reqs.filter((r) => r.at <= this.t + 1e-9);
      const rate = active.length > 0 ? this.#bw / active.length : 0;
      let next = Infinity;
      for (const r of this.#reqs) if (r.at > this.t + 1e-9) next = Math.min(next, r.at);
      for (const r of active) next = Math.min(next, this.t + r.left / rate);
      for (const r of active) r.left -= rate * (next - this.t);
      this.t = next;
      const ended = this.#reqs.filter((r) => r.at <= this.t + 1e-9 && r.left <= 1e-6);
      for (const r of ended) this.#reqs.splice(this.#reqs.indexOf(r), 1);
      for (const r of ended) r.done(this.t);
    }
  }
}

function drive(link: Link, made: Made, jobs: Job[], prev: number | null): { done: Map<string, number>; first: Map<string, number>; peak: number; start: (key: string) => void } {
  const pool = made?.() ?? null;
  if (pool && prev !== null) for (const j of jobs) pool.heard?.(j.key, prev);
  const done = new Map<string, number>();
  const first = new Map<string, number>();
  const step = new Map<string, number>();
  const byKey = new Map(jobs.map((j) => [j.key, j]));
  const pump = () => {
    if (pool) for (let turn = pool.turns(); turn.length > 0; turn = pool.turns()) for (const k of turn) go(byKey.get(k)!);
  };
  const held = new Set<string>();
  const go = (j: Job) => {
    const i = step.get(j.key) ?? 0;
    if (pool && !(i === 0 && held.delete(j.key)) && !pool.take(j.key, j.front === true && i === 0)) return;
    let left = j.steps[i]!.length;
    for (const b of j.steps[i]!) {
      link.send(b, (t) => {
        pool?.heard?.(j.key, b);
        if (--left > 0) return;
        if (i === 0) first.set(j.key, t);
        pool?.release(j.key);
        pump();
        if (i + 1 < j.steps.length) {
          step.set(j.key, i + 1);
          go(j);
        } else done.set(j.key, t);
      });
    }
  };
  // (a read held back in its lane takes its slot as it is asked, `#startReconnectBg`: in front, it holds its kind back
  // from then, not from when it goes)
  for (const j of jobs) if (j.later && j.front && pool) {
    pool.take(j.key, true);
    held.add(j.key);
  }
  for (const j of jobs) if (!j.later) go(j);
  return { done, first, get peak() { return pool?.peak ?? jobs.length; }, start: (key) => go(byKey.get(key)!) };
}

export type Version = { name: string; pace: Made; reconnect: Made; archive: Made; usage: Made; front: boolean };
const count = () => new CountSlots(3);
const B = { pace: Slots.PACE_BUDGET, reconnect: Slots.RECONNECT_BG_BUDGET, archive: Slots.ARCHIVE_BUDGET, usage: Slots.USAGE_BUDGET };

export function versions(b = B): Version[] {
  return [
    { name: "pre-W3 825a1968cc", pace: count, reconnect: count, archive: null, usage: count, front: false },
    { name: "main 36a6e1763b", pace: count, reconnect: count, archive: count, usage: count, front: false },
    // the byte budget with the spec's six and a third of the budget cold everywhere (the decision's option B)
    {
      name: "B",
      pace: () => new Slots.ReadSlots(b.pace),
      reconnect: () => new Slots.ReadSlots(b.reconnect),
      archive: () => new Slots.ReadSlots(b.archive),
      usage: () => new Slots.ReadSlots(b.usage),
      front: true,
    },
    // as built (option C): reconnects and archive pages twelve at most, an archive page never read weighing ARCHIVE_COLD
    {
      name: "C (as built)",
      pace: () => new Slots.ReadSlots(b.pace),
      reconnect: () => new Slots.ReadSlots(b.reconnect, Slots.RECONNECT_BG_MOST),
      archive: () => new Slots.ReadSlots(b.archive, Slots.ARCHIVE_MOST, Slots.ARCHIVE_COLD),
      usage: () => new Slots.ReadSlots(b.usage),
      front: true,
    },
  ];
}

export type Row = { scenario: string; metric: string; speed: string; values: number[] };
const keys = Array.from({ length: N }, (_, i) => `ws/a${i}`);
const split = (total: number, parts: number) => Array.from({ length: parts }, () => total / parts);

export function scenarios(vs: Version[]): Row[] {
  const rows: Row[] = [];
  for (const [speed, bw] of SPEEDS) {
    const push = (scenario: string, metric: string, values: number[]) => rows.push({ scenario, metric, speed, values });
    // W1: each station's /profiles/pace (295.8 KB zstd in all), a 1 KB read the person waits on beside them
    const w1 = (each: number, prev: number | null, label: string) => {
      const out = vs.map((v) => {
        const link = new Link(bw);
        let probe = 0;
        link.send(KB, (t) => (probe = t));
        const r = drive(link, v.pace, keys.map((key) => ({ key, steps: [[each]] })), prev);
        link.run();
        return [Math.max(...r.done.values()), probe, r.peak];
      });
      push(label, "all 12 ready (ms)", out.map((o) => o[0]!));
      push(label, "foreground 1 KB read (ms)", out.map((o) => o[1]!));
      push(label, "peak in flight", out.map((o) => o[2]!));
    };
    const pace = 295.8 * KB / N;
    w1(pace, null, "W1 pace cold open");
    w1(pace, pace, "W1 pace re-read in session, all changed");
    w1(0, pace, "W1 pace unchanged (304) in session");
    // W2: 12 stations reconnecting (32.5 KB zstd in all), station 0 shown: its own reads (never slotted) and its
    // background batch (in front where the version knows it), which its lane holds till its own reads are answered
    // (scheduler.ts `foregroundBegin`) though it took its slot as asked; each batch 12 reads at once
    const w2 = (bg: number[], fg: number, prev: number | null, label: string) => {
      const out = vs.map((v) => {
        const link = new Link(bw);
        let own = 0;
        let ownLeft = 12;
        const jobs = [{ key: keys[0]!, steps: [split(fg, 12)], front: v.front, later: true }, ...keys.slice(1).map((key, i) => ({ key, steps: [split(bg[i]!, 12)] }))];
        const r = drive(link, v.reconnect, jobs, prev);
        for (const b of split(fg, 12)) link.send(b, (t) => { if (--ownLeft === 0) { own = t; r.start(keys[0]!); } });
        link.run();
        return [Math.max(own, r.done.get(keys[0]!)!), Math.max(own, ...r.done.values()), r.peak];
      });
      push(label, "foreground station ready (ms)", out.map((o) => o[0]!));
      push(label, "full batch (ms)", out.map((o) => o[1]!));
      push(label, "peak bg stations", out.map((o) => o[2]!));
    };
    const each = 32.5 * KB / N;
    const nothing = 0.28 * KB / N;
    w2(Array(N - 1).fill(each), each, null, "W2 reconnect cold connect");
    w2(Array(N - 1).fill(nothing), nothing, each, "W2 reconnect unchanged (304 storm)");
    w2([2.92 * KB, ...Array(N - 2).fill(nothing)], nothing, each, "W2 reconnect 1 station mutated");
    w2(Array(N - 1).fill(each), each, each, "W2 reconnect all changed in session");
    // W3: 12 stations × 3 pages (33.0 KB zstd in all), station 0 shown (its first page in front)
    const w3 = (prev: number | null, label: string) => {
      const page = 33.0 * KB / (N * 3);
      const out = vs.map((v) => {
        const link = new Link(bw);
        const r = drive(link, v.archive, keys.map((key, i) => ({ key, steps: [[page], [page], [page]], front: i === 0 && v.front })), prev);
        link.run();
        return [r.first.get(keys[0]!)!, Math.max(...r.done.values()), r.peak];
      });
      push(label, "foreground first page (ms)", out.map((o) => o[0]!));
      push(label, "all 36 pages (ms)", out.map((o) => o[1]!));
      push(label, "peak in flight", out.map((o) => o[2]!));
    };
    w3(null, "W3 archive first sweep (cold)");
    w3(33.0 * KB / (N * 3), "W3 archive sweep again in session");
    // What made the slots: 12 stations' /usage of 200 KB each
    const usage = (prev: number | null, label: string) => {
      const out = vs.map((v) => {
        const link = new Link(bw);
        let probe = 0;
        link.send(KB, (t) => (probe = t));
        const r = drive(link, v.usage, keys.map((key) => ({ key, steps: [[200 * KB]] })), prev);
        link.run();
        return [Math.max(...r.done.values()), probe, r.peak];
      });
      push(label, "all 12 ready (ms)", out.map((o) => o[0]!));
      push(label, "foreground 1 KB read (ms)", out.map((o) => o[1]!));
      push(label, "peak in flight", out.map((o) => o[2]!));
    };
    usage(null, "usage 12 × 200 KB cold");
    usage(200 * KB, "usage 12 × 200 KB in session");
  }
  return rows;
}

const pct = (a: number, b: number) => (a === 0 ? (b === 0 ? "0.0%" : "n/a") : `${b >= a ? "+" : ""}${(((b - a) / a) * 100).toFixed(1)}%`);

export function table(rows: Row[], vs: Version[]): string {
  const last = vs.length - 1;
  const out = [
    `| Scenario | Metric | Link | ${vs.map((v) => v.name).join(" | ")} | ${vs[last]!.name} vs pre-W3 | vs main | vs B |`,
    `|---|---|---|${vs.map(() => "---:").join("|")}|---:|---:|---:|`,
  ];
  for (const r of rows) {
    const f = (x: number) => x.toFixed(0);
    const c = r.values[last]!;
    const d = (a: number) => `${c - a >= 0 ? "+" : ""}${f(c - a)} (${pct(a, c)})`;
    out.push(`| ${r.scenario} | ${r.metric} | ${r.speed} | ${r.values.map(f).join(" | ")} | ${d(r.values[0]!)} | ${d(r.values[1]!)} | ${d(r.values[2]!)} |`);
  }
  return out.join("\n");
}

function sweep(): void {
  const kinds: [keyof typeof B, string, number[]][] = [
    ["pace", "W1", [48, 72, 96, 128, 192, 384]],
    ["reconnect", "W2", [8, 16, 32, 48, 64, 96, 128]],
    ["archive", "W3", [8, 16, 24, 32, 48, 64]],
    ["usage", "usage", [200, 400, 600, 800, 1200]],
  ];
  for (const [kind, prefix, kbs] of kinds) {
    console.log(`\n### ${kind} budget (${prefix} scenarios, C against main)\n\n| budget | worst | best | foreground worst | slower than main |\n|---:|---:|---:|---:|---|`);
    for (const kb of kbs) {
      const vs = versions({ ...B, [kind]: kb * KB });
      let worst = -Infinity, best = Infinity, fg = -Infinity;
      const slower: string[] = [];
      for (const r of scenarios(vs)) {
        if (!r.scenario.startsWith(prefix) || r.metric.startsWith("peak")) continue;
        const [m, c] = [r.values[1]!, r.values[3]!];
        const d = (c - m) / Math.max(1, m);
        worst = Math.max(worst, d);
        best = Math.min(best, d);
        if (r.metric.startsWith("foreground")) fg = Math.max(fg, d);
        if (c > m + 0.5) slower.push(`${r.scenario}, ${r.metric}, ${r.speed}: ${m.toFixed(0)} → ${c.toFixed(0)}`);
      }
      const f = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}%`;
      console.log(`| ${kb} KB | ${f(worst)} | ${f(best)} | ${f(fg)} | ${slower.join("; ") || "none"} |`);
    }
  }
}

function check(): void {
  const vs = versions();
  const rows = scenarios(vs);
  const at = (scenario: string, metric: string, speed: string) => rows.find((r) => r.scenario === scenario && r.metric === metric && r.speed === speed)!.values;
  const near = (got: number, want: number, what: string) => {
    if (Math.abs(got - want) / want > 0.05) throw new Error(`${what}: model ${got.toFixed(0)} ms, published ${want} ms`);
  };
  // the published baselines (#12236 W3 table, #12212 W2 table), within 5%
  near(at("W3 archive first sweep (cold)", "all 36 pages (ms)", "60 KB/s")[0]!, 742, "W3 pre-W3 60 KB/s");
  near(at("W3 archive first sweep (cold)", "all 36 pages (ms)", "2 MB/s")[0]!, 197, "W3 pre-W3 2 MB/s");
  near(at("W3 archive first sweep (cold)", "all 36 pages (ms)", "60 KB/s")[1]!, 1283, "W3 main 60 KB/s");
  near(at("W3 archive first sweep (cold)", "all 36 pages (ms)", "2 MB/s")[1]!, 737, "W3 main 2 MB/s");
  near(at("W3 archive first sweep (cold)", "foreground first page (ms)", "60 KB/s")[1]!, 108, "W3 main first page 60 KB/s");
  near(at("W2 reconnect unchanged (304 storm)", "full batch (ms)", "60 KB/s")[1]!, 245, "W2 main 304 storm 60 KB/s");
  near(at("W2 reconnect unchanged (304 storm)", "full batch (ms)", "2 MB/s")[1]!, 240, "W2 main 304 storm 2 MB/s");
  // what is built: what the person waits on never slower than main, nor than B
  for (const r of rows) {
    if (!r.metric.startsWith("foreground")) continue;
    const [, main, b, c] = r.values as [number, number, number, number];
    if (c > main + 0.5) throw new Error(`${r.scenario}, ${r.metric}, ${r.speed}: ${c.toFixed(0)} ms, main ${main.toFixed(0)} ms`);
    if (c > b + 0.5) throw new Error(`${r.scenario}, ${r.metric}, ${r.speed}: ${c.toFixed(0)} ms, B ${b.toFixed(0)} ms`);
  }
  console.log("read-slots model: published baselines reproduced; the front never slower than main or B");
}

const main = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (!main) {
  // (imported: `bench/read-slots-real.ts` reads the model's rows)
} else if (process.argv.includes("--check")) check();
else if (process.argv.includes("--sweep")) sweep();
else {
  console.log(`budgets: pace ${Slots.PACE_BUDGET / KB} KB, reconnect ${Slots.RECONNECT_BG_BUDGET / KB} KB (at most ${Slots.RECONNECT_BG_MOST}), archive ${Slots.ARCHIVE_BUDGET / KB} KB (at most ${Slots.ARCHIVE_MOST}, ${Slots.ARCHIVE_COLD / KB} KB cold), usage ${Slots.USAGE_BUDGET / KB} KB; otherwise at most ${Slots.MAX_INFLIGHT}; RTT ${RTT} ms\n`);
  const vs = versions();
  console.log(table(scenarios(vs), vs));
}
