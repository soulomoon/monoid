// What answering each way the app asks reads of the account's database follows what it sends, not how much the device
// holds (the owner, 2026-11-12: 「不应该这么无休止地扣细节」「这应该从架构设计和测试层面解决」, after two days of slow topics
// found one at a time by hand). topic-bytes.test.ts holds what a topic sends; this holds what answering it reads.
//
// Measured as the app asks (`ASKED`, real-size-asked.ts), each way on a core started anew over the real-size workspace
// already on the device (cold: from the subscribe to its first answer), and the same asked again once it was let go
// without `keep` (warm, `again`); and the interactions as the app sends them (topic-work-measure.ts `INTERACTIONS`: the
// first screen after a start, a switch of workspace on 小屏 and on 大屏, a chat opened from the list, each place of the
// bar), from a core at rest to the last answer the first screen waits for (`/waited`) and on to the core at rest again
// (`/idle`). Counted at the bottom, in the database's own calls: the bytes of text the rows it returns hold (`read`),
// against the bytes sent (topic-bytes' weight). Each at the workspace's size (`k = 1`) and with each of five things it
// holds three times (real-size.ts `Size`: its chats a station, the chat's messages, the profiles a station, its people,
// its stations), each size in a worker thread of its own (the fixture's exports are made of its size as it loads).
//
// Two bars:
// - READ: what answering reads is at most twice what it sends, or 8 KB (`READ_FREE_KB`). Those over now are in
//   `OVER_READ` (cold, `/waited`, `/idle`) and `OVER_READ_AGAIN` (warm), each with what it reads in KB rounded up to the
//   next 8: one there must still be over the bar (else it comes out of the table) and read no more than said.
// - GROWS: with each thing held three times, what it reads grows at most 1.2 times what it sends grows (read(3) ÷
//   read(1), where read(1) is taken as 8 KB at least, ≤ 1.2 × max(1, sent(3) ÷ sent(1))), or reads 8 KB at most. Those
//   over now are in `GROWS` by name and knob, each with what it reads at that knob in KB rounded up to the next 8: one
//   there must still be over the ratio (else it comes out of the table) and read no more than said there; a failure
//   says its ratio. (Its reading at the knob, not the ratio: a fixed part of what it reads taken away raises the ratio
//   of what is left, and the table only falls.)
// The tables only fall. A way of asking the rig cannot answer as a device does is in `NOT_HELD` with why; every name of
// `ASKED` is measured or there. On failure, and with TOPIC_WORK_PRINT=1, each name's numbers at each size and the five
// statements that read most at k = 1 and at the knob it fails at; with TOPIC_WORK_PRINT=1, the tables as they would be.
// The core's `work` counters (work.ts) are printed beside, under no bar.
//
// What a change the sync writes makes the core read follows what it writes and sends, the same way (the second test):
// each cause of real-size-asked.ts `CAUSES` (`<cause> six pages` again where it says `long`), from its run to the core
// at rest, `alone` (a core started anew on the device, nothing of the app's asked: the write's own cost) and `held`
// (every way the app asks held, at rest: the write and every reader's reaction), what it reads held to the same two bars
// against the bytes of text bound to the statements that write and the bytes sent. Those over now are in `OVER_WRITE`
// (by `<cause> alone` and `<cause> held`) and `GROWS_WRITE`, as `OVER_READ` and `GROWS` are kept. The causes run one
// after another in `CAUSES`' order, on one rig of each setting at each size (in the worker that measures answering
// there): a cause is measured on the rig as the causes before it left it (its core warmed by them, what they changed
// changed), so a cause inserted in the middle can move the numbers of those after it.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { availableParallelism, totalmem } from "node:os";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { byChatBuckets } from "./chat-counts-scale.ts";
import type { Found, Measured } from "./topic-work-measure.ts";
import { ASKED, CAUSES, UNTOLD } from "./real-size-asked.ts";
import type { Size } from "./real-size.ts";
import { type Run, type Sums, dropOneFails, held, judge, said as saidOf, wouldBe } from "../../../scripts/scale-gate.ts";
import { FULLSCAN, GROWS_RUN, KNOWN_RUN, KNOWN_TEN, WHY } from "./topic-work-known.ts";

const print = process.env.TOPIC_WORK_PRINT === "1";
/// The clock's step, in ms, as answers are waited for (TOPIC_WORK_STEP): what is counted is taken as each answer goes
/// out (topic-work-measure.ts `answered`), so it is the same at any step.
const step = Number(process.env.TOPIC_WORK_STEP ?? "10");

/// What answering may read without counting against it, in KB.
const READ_FREE_KB = 8;
/// What answering may read for each byte it sends.
const READ_PER_SENT = 2;
/// How much faster than what it sends what answering reads may grow.
const GROWS_SLACK = 1.2;

/// The sizes measured: the workspace, and each thing it holds three times.
/// How many times each thing is held at the larger size: three, or ten in the scale gate's daily run (`SCALE_FACTOR=10`:
/// the byte bars, calibrated at three, are left to the runs at three; the scale gate held to `KNOWN_TEN` alone, every
/// entry to its number and taken out once nothing fails it, the tables kept at three only to their whys).
const FACTOR = Number(process.env.SCALE_FACTOR ?? "3");
const DAILY = FACTOR !== 3;
const KNOBS = { chats: { chats: FACTOR }, messages: { messages: FACTOR }, profiles: { profiles: FACTOR }, people: { people: FACTOR }, stations: { stations: FACTOR } } as const satisfies Record<string, Partial<Size>>;
type Knob = keyof typeof KNOBS;

/// The ways of asking the rig cannot answer as a device does, and why.
const NOT_HELD: Record<string, string> = {
  notices: "what the device heard of its stations' notices (notices.ts) is kept in memory, not on the device: a core started anew has none till its stations tell them again",
};
/// The topics an interaction asks that the rig serves no owner of (core.ts plugs them in: the device's own, the account's),
/// and why: an interaction's first screen does not wait for them here.
const NOT_HELD_ASKS: Record<string, string> = {
  prefs: "the device's own (core.ts)", accounts: "the device's own (core.ts)", workspaces: "the device's own (core.ts)", downloads: "the device's own (downloads.ts)",
  doing: "the device's own (core.ts)", lockPrompts: "the device's own (personal-lock.ts)", notify: "the device's own (core.ts)", driveTransfers: "the device's own (drive-transfers.ts)",
  status: "the device's own (core.ts)", composer: "the device's own (composer.ts)", chatFeedback: "the device's own (feedback.ts)",
};

/// Those reading more than `READ_PER_SENT` × what they send and `READ_FREE_KB` now, cold and of the interactions: what each
/// reads, KB rounded up to a multiple of 8.
const OVER_READ: Record<string, number> = {
  "stationPart archiving": 16,
  // (profiles / machineLogins read overviewProfiled instead of whole overview, 40 -> 24 KB, 2026-12-07)
  "stationPart machineLogins": 24,
  "stationPart logins": 40,
  "stationPart updates": 40,
  chats: 80,
  "chats mine": 80,
  "chats grouped": 72,
  profile: 72,
  "profile key": 72,
  // (the Profile overview's pools, of every account's row as the list reads them, kept beside each station's part: a
  // few pools of hours whatever the accounts, so what it sends does not grow with them, what it reads does as the list's)
  profilesOverview: 32,
  connect: 216,
  connectCandidates: 112,
  newChat: 40,
  // (other stations read overviewProfiled instead of whole overview, 152 -> 96 KB, 2026-12-07)
  pick: 96,
  settings: 40,
  // (+the chat's agent in the Slack thread it posts to, a second thread in its session's detail, real-size.ts `detailOf`:
  // what makes its chat read what it said there from its history; crossed 40.0 KB, 2026-12-03)
  "chatJobs compact": 48,
  "chatJobs summary": 48,
  agentCard: 48,
  usage: 192,
  // (same per-station usage/profile reads as `usage`, with full lists when expanded or stationUsage-only for prices)
  "usage all": 304,
  "usage prices": 232,
  fleet: 320,
  workspaceMarks: 344,
  chatSearch: 128,
  // (covering index entry_person + #viewerOf: 672 -> 232 -> 16 KB, 2026-12-08)
  chatOutline: 16,
  "driveBrowse phone": 40,
  "driveBrowse columns": 40,
  // (the vault of the workspace with no safe mode its person's own, encrypted, its items' records read beside it; the
  // plain library of before 184, 2026-11-19; +WORKSPACE_VAULT & DISC_VAULT in real-size.ts crossed 220 KB to 222.5 KB,
  // 2026-11-27)
  vaults: 224,
  vaultItems: 224,
  // (each connect's autoModels and the first Slack connect's automatic run on station overviews crossed 48 KB to
  // 48.2 KB and 472 KB to 472.3 KB, 2026-12-05)
  chatThings: 56,
  "chatThings q": 56,
  "start 小屏/waited": 472,
  "start 小屏/idle": 472,
  "start 大屏/waited": 480,
  "start 大屏/idle": 480,
  "switch 大屏 to 新对话/waited": 128,
  "place vault/waited": 224,
  "place vault/idle": 224,
  "place usage/waited": 192,
  "place usage/idle": 192,
};
/// The same, asked again.
const OVER_READ_AGAIN: Record<string, number> = {};
/// Those whose reading grows faster than what they send with a knob, by name (`<name> again` warm) and knob: what each
/// reads with that thing held three times, KB rounded up to a multiple of 8. (Three of the station's parts went up a
/// step with profiles as the fixture's first station gained a group connect, 2026-11-16: more data held, read the same
/// way.)
const GROWS: Record<string, Partial<Record<Knob, number>>> = {
  connect: { chats: 624 },
  // (a row of a chat not ended keeps its stage and its chats led still at work beside its record (`chat_row`, KEPT
  // listRow), so a row kept is read with no record: with stations × 3 its reading went 1248.0 → 1248.4 KB, past the
  // step, 2026-11-16)
  "start 小屏/waited": { chats: 1136, stations: 1256 },
  "start 小屏/idle": { chats: 1136, stations: 1256 },
  // (copies.backup on station 0 crossed 1136.0 KB to 1136.3 KB, 2026-11-22)
  "start 大屏/waited": { chats: 1144, stations: 1192 },
  "start 大屏/idle": { chats: 1144, stations: 1192 },
  "stationPart archiving": { people: 16 },
  "stationPart automaticDecisions": { people: 16 },
  "stationPart machineLogins": { profiles: 48 },
  "stationPart logins": { profiles: 64 },
  "stationPart updates": { profiles: 64 },
  profiles: { profiles: 80, stations: 96 },
  profilesOverview: { profiles: 80, stations: 96 },
  profile: { profiles: 200, stations: 216 },
  "profile key": { profiles: 200, stations: 216 },
  newChat: { profiles: 64 },
  // (other stations read overviewProfiled instead of whole overview, 280/440 -> 216/240 KB, 2026-12-07)
  pick: { profiles: 216, stations: 240 },
  settings: { stations: 96 },
  history: { profiles: 72 },
  agentCard: { profiles: 72 },
  // (usage's stations joined as shared accounts, people and deleted chats came to be counted once across stations: what
  // it sends with stations × 3 fell from > × 2.5 to × 1.48 while its per-station reads stayed 902 KB, 2026-11-16)
  usage: { profiles: 312, stations: 552 },
  "usage all": { profiles: 432, stations: 904 },
  fleet: { profiles: 448, stations: 952 },
  // (a station's overview is read whole beside the part sent, so the Telegram connect the fixture gained on Willow,
  // real-size.ts, crossed 152.0 KB to 152.1 KB with profiles × 3 while what is sent stayed the same, 2026-12-13)
  "switch 大屏 to 新对话/waited": { profiles: 160 },
  "place profiles/waited": { profiles: 80, stations: 96 },
  "place profiles/idle": { profiles: 80, stations: 96 },
  "place usage/waited": { profiles: 312, stations: 552 },
  "place usage/idle": { profiles: 312, stations: 552 },
  chatRow: { people: 16 },
  archive: { people: 24 },
  // (+WORKSPACE_VAULT & DISC_VAULT in real-size.ts crossed 432 KB to 433.6 KB at stations × 3, 2026-11-27)
  vaults: { stations: 440 },
  vaultItems: { stations: 440 },
  "place vault/waited": { stations: 440 },
  "place vault/idle": { stations: 440 },
};

/// The changes reading more than `READ_PER_SENT` × what they write and send and `READ_FREE_KB` now, by `<cause> alone`
/// and `<cause> held`: what each reads, KB rounded up to a multiple of 8.
const OVER_WRITE: Record<string, number> = {
  "message held": 32,
  "edit held": 16,
  "said held": 16,
  "archived held": 104,
  "message six pages held": 24,
};
/// The changes whose reading grows faster than what they write and send with a knob, by the same names and knob: what
/// each reads with that thing held three times, KB rounded up to a multiple of 8. Those of a knob that came in as the
/// causes were told by key (real-size-asked.ts `listTold`) read less than they did at every size, past the ratio only as
/// the lists read whole went (KB read at k = 1 and with the knob, before and after): `message alone` with the people
/// 286.5, 292.5 → 10.4, 13.5; `message held` with the stations 321.3, 334.2 → 45.3, 58.2; `card held` with the stations
/// 203.7, 216.6 → 15.9, 28.8. Overview writes reuse their cached profile projection to rebuild kept rows.
const GROWS_WRITE: Record<string, Partial<Record<Knob, number>>> = {
  "message alone": { people: 16 },
  // (project-grouped display paging keeps ARCHIVED_ROW at the head of `invar` at chats × 3 instead of dropping it
  // behind 36 pinned rows, so `windowGroups` reads 0.5 KB and crosses 280 KB to 280.0 KB, 2026-12-13)
  "archived held": { chats: 288 },
};

// ── measuring ──

/// One size measured, in a worker thread of its own.
function measure(realSize: Partial<Size>): Promise<Found> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL("./topic-work-measure.ts", import.meta.url), { workerData: { topicWork: true, realSize, skip: Object.keys(NOT_HELD), step } });
    let settled = false;
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      // Wait for the worker isolate to tear down before the pool starts the next one so peak RSS stays bounded.
      void w.terminate().catch(() => {}).finally(cb);
    };
    w.once("message", (m) => {
      const e = (m as { error?: string }).error;
      finish(() => (e !== undefined ? reject(new Error(e)) : resolve(m as Found)));
    });
    w.once("error", (err) => finish(() => reject(err)));
    w.once("exit", (code) => {
      if (!settled) {
        settled = true;
        reject(new Error(`topic-work worker exited (${code}) without a result`));
      }
    });
  });
}

/// Concurrent worker cap for `everySize()`: cap by both RAM (~1.5 GiB per worker slot, ~2.1 GiB total peak RSS across
/// 3 concurrent workers after `Store` detaches observers on runner shutdown) and CPUs (`availableParallelism - 1`,
/// leaving 1 core for the OS and sibling files in `run-files.mjs`).
function workerLimit(count: number): number {
  const env = Number(process.env.TOPIC_WORK_WORKERS);
  if (Number.isInteger(env) && env >= 1) return Math.min(count, env);
  const byMem = Math.max(1, Math.floor(totalmem() / (1.5 * 1024 ** 3)));
  const byCpu = Math.max(1, availableParallelism() - 1);
  return Math.min(count, byMem, byCpu);
}

async function pool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (!failed && next < items.length) {
        const i = next++;
        try {
          out[i] = await fn(items[i]!);
        } catch (err) {
          failed = true;
          throw err;
        }
      }
    }),
  );
  return out;
}

/// Every size measured (k = 1, then each knob's), once for both tests. Scheduled heaviest-first (`stations`, `profiles`,
/// `people`, `chats`, `messages`, then any newer knob, then `k = 1`) so worker waves finish together, then restored to
/// `[k = 1, ...KNOBS]` order.
const SIZE_PRIORITY: readonly string[] = ["stations", "profiles", "people", "chats", "messages"];
let found: Promise<Found[]> | undefined;
const everySize = () => {
  const knobNames = Object.keys(KNOBS);
  const sizes: Partial<Size>[] = [{}, ...Object.values(KNOBS)];
  const rank = (idx: number): number => {
    if (idx === 0) return SIZE_PRIORITY.length + 1;
    const pos = SIZE_PRIORITY.indexOf(knobNames[idx - 1]!);
    return pos >= 0 ? pos : SIZE_PRIORITY.length;
  };
  const order = sizes.map((_, idx) => idx).sort((a, b) => rank(a) - rank(b));
  return (found ??= pool(order, workerLimit(sizes.length), (idx) => measure(sizes[idx]!)).then((res) => {
    const out = new Array<Found>(sizes.length);
    order.forEach((idx, pos) => {
      out[idx] = res[pos]!;
    });
    // (TOPIC_WORK_DUMP=<file>: every size's measures as found, for a run to be held to another's)
    if (process.env.TOPIC_WORK_DUMP) writeFileSync(process.env.TOPIC_WORK_DUMP, JSON.stringify(out));
    return out;
  }));
};
/// Each size's measures by name, `k = 1` first.
const bySize = (found: Found[], names: (f: Found) => Map<string, Measured>) =>
  new Map<string, Map<string, Measured>>([["k = 1", names(found[0]!)], ...Object.keys(KNOBS).map((k, i): [string, Map<string, Measured>] => [k, names(found[i + 1]!)])]);

// TS shares views.markedOf with full workspaceMarks and omits items on the wire. Compare its work to the
// full read at each size, cold and warm, including the daily run. Pion core bounds incremental summary work.
const marksSummary = (name: string) => name === "workspaceMarks summary" || name === "workspaceMarks summary again";
function checkMarksSummary(values: Map<string, Measured>, size: Partial<Size>): void {
  for (const suffix of ["", " again"]) {
    const full = values.get("workspaceMarks" + suffix);
    const summary = values.get("workspaceMarks summary" + suffix);
    const at = `workspaceMarks summary${suffix} at ${JSON.stringify(size)}`;
    assert.ok(full && summary, `${at}: both reads must be measured`);
    assert.equal(full.error, undefined, at);
    assert.equal(summary.error, undefined, at);
    assert.ok(summary.sent > 0 && summary.sent < full.sent, `${at}: sent ${summary.sent} B, full ${full.sent} B`);
    if (!suffix) assert.ok(summary.sent < KB, `${at}: sent ${summary.sent} B`);
    for (const key of ["read", "rows", "statements", "written"] as const) {
      assert.ok(summary[key] <= full[key], `${at}: ${key} ${summary[key]} > full ${full[key]}`);
    }
    if (process.env.TOPIC_WORK_SQL === "node") continue;
    assert.ok(full.kern && summary.kern, `${at}: missing SQL meters`);
    for (const [fp, sums] of Object.entries(summary.kern)) {
      const limit = full.kern[fp];
      assert.ok(limit, `${at}: ${fp} only ran for the summary`);
      const metrics = ["calls", "steps", "fullscan", "sorts", "autoindex", "stepsMax"];
      for (const [i, metric] of metrics.entries()) {
        assert.ok(sums[i]! <= limit[i]!, `${at}: ${fp} ${metric} ${sums[i]} > full ${limit[i]}`);
      }
    }
  }
}

/// Every measure of a size by its name: `<name>` cold, `<name> again` warm, `<interaction>/waited` and `/idle`.
function byName(f: Found): Map<string, Measured> {
  const out = new Map<string, Measured>();
  for (const a of f.asked) {
    out.set(a.name, a.cold);
    out.set(`${a.name} again`, a.warm);
  }
  checkMarksSummary(out, f.size);
  for (const i of f.interactions) {
    out.set(`${i.name}/waited`, i.waited);
    out.set(`${i.name}/idle`, i.idle);
  }
  return out;
}

/// Every measure of a size of the changes by its name: `<cause> alone`, `<cause> held`.
function changesByName(f: Found): Map<string, Measured> {
  const out = new Map<string, Measured>();
  for (const c of f.changes) {
    out.set(`${c.name} alone`, c.alone);
    out.set(`${c.name} held`, c.held);
  }
  return out;
}

// ── the bars ──

const KB = 1024;
const kb = (n: number) => n / KB;
const up8 = (n: number) => Math.max(8, Math.ceil(kb(n) / 8) * 8);
/// What a measure gives out, that what it reads is held to: what answering sends; what a change writes and sends.
type Out = { of: (m: Measured) => number; what: string };
const SENDS: Out = { of: (m) => m.sent, what: "it sends" };
const WRITES: Out = { of: (m) => m.written + m.sent, what: "it writes and sends" };
const overRead = (m: Measured, out: Out) => m.read > Math.max(READ_PER_SENT * out.of(m), READ_FREE_KB * KB);
const growth = (one: Measured, three: Measured) => three.read / Math.max(one.read, READ_FREE_KB * KB);
const outGrowth = (one: Measured, three: Measured, out: Out) => (out.of(one) > 0 ? out.of(three) / out.of(one) : 1);
const growsBar = (one: Measured, three: Measured, out: Out) => GROWS_SLACK * Math.max(1, outGrowth(one, three, out));
const growsOver = (one: Measured, three: Measured, out: Out) => three.read > READ_FREE_KB * KB && growth(one, three) > growsBar(one, three, out);

type Fail = (name: string, why: string, knob?: string) => void;
/// `name`'s measure `m` held to READ, `said` what `table` says of it; whether it is over.
function readHeld(name: string, m: Measured, said: number | undefined, table: string, out: Out, fail: Fail): boolean {
  const over = overRead(m, out);
  if (said === undefined) {
    if (over) fail(name, `reads ${kb(m.read).toFixed(1)} KB, over ${READ_PER_SENT} × the ${kb(out.of(m)).toFixed(1)} KB ${out.what} (and ${READ_FREE_KB} KB)`);
  } else if (!over) fail(name, `under the read bar now: take it out of ${table}`);
  else if (kb(m.read) > said) fail(name, `reads ${kb(m.read).toFixed(1)} KB, more than the ${said} said`);
  return over;
}
/// `name` held to GROWS with `knob` three times (`m1` at k = 1, `m3` there), `said` what `table` says of it; whether it is
/// over.
function growsHeld(name: string, knob: Knob, m1: Measured, m3: Measured, said: number | undefined, table: string, out: Out, fail: Fail): boolean {
  const over = growsOver(m1, m3, out);
  const grew = `× ${growth(m1, m3).toFixed(2)} (${kb(m1.read).toFixed(1)} → ${kb(m3.read).toFixed(1)} KB) while what ${out.what} grows × ${outGrowth(m1, m3, out).toFixed(2)}`;
  if (said === undefined) {
    if (over) fail(name, `with ${knob} × 3 reads ${grew}`, knob);
  } else if (!over) fail(name, `no longer grows past what ${out.what} with ${knob}: take it out of ${table}`, knob);
  else if (kb(m3.read) > said) fail(name, `with ${knob} × 3 reads ${kb(m3.read).toFixed(1)} KB, more than the ${said} said (${grew})`, knob);
  return over;
}
/// The faults found, and the names failing with the knobs they fail at.
function faulted() {
  const faults: string[] = [];
  const failing = new Map<string, Set<string>>();
  const fail: Fail = (name, why, knob) => {
    faults.push(`${name}: ${why}`);
    if (!failing.has(name)) failing.set(name, new Set());
    if (knob !== undefined) failing.get(name)!.add(knob);
  };
  return { faults, failing, fail };
}

/// One measure as the print says it.
const line = (m: Measured) =>
  `read ${kb(m.read).toFixed(1)} KB, ${m.rows} rows, ${m.statements} statements; ${m.written > 0 ? `written ${kb(m.written).toFixed(1)} KB; ` : ""}sent ${kb(m.sent).toFixed(1)} KB${m.error ? `; ${m.error}` : ""}${Object.keys(m.work).length ? `; work ${JSON.stringify(m.work)}` : ""}`;
const tops = (m: Measured) =>
  m.top.map((s) => `      ${(kb(s.bytes).toFixed(1) + " KB").padStart(10)} ${String(s.rows).padStart(5)} rows ${String(s.runs).padStart(4)}×${s.written > 0 ? ` written ${kb(s.written).toFixed(1)} KB` : ""} ${s.sql}`).join("\n");

/// A name's numbers at each size, and its statements that read most at k = 1 and at `knobs`.
function said(name: string, sizes: Map<string, Map<string, Measured>>, knobs: string[]): string {
  const out = [`  ${name}`];
  for (const [size, all] of sizes) {
    const m = all.get(name);
    if (m !== undefined) out.push(`    ${size.padEnd(9)} ${line(m)}`);
  }
  for (const size of ["k = 1", ...knobs]) {
    const m = sizes.get(size)?.get(name);
    if (m !== undefined && m.top.length > 0) out.push(`    read most at ${size}:\n${tops(m)}`);
  }
  return out.join("\n");
}
/// A table as it would be written, of `wouldRead` and `wouldGrow`.
const keyed = (name: string) => (/^[A-Za-z_]\w*$/.test(name) ? name : JSON.stringify(name));
const flat = (o: Record<string, number>) => Object.entries(o).map(([n, v]) => `  ${keyed(n)}: ${v},`).join("\n");
const nested = (o: Record<string, Partial<Record<Knob, number>>>) =>
  Object.entries(o).map(([n, v]) => `  ${keyed(n)}: { ${Object.entries(v).map(([kn, r]) => `${kn}: ${r}`).join(", ")} },`).join("\n");

test("what answering each way the app asks reads follows what it sends, not how much the device holds", { skip: DAILY }, async () => {
  const skip = Object.keys(NOT_HELD);
  // (every name of ASKED measured, or said why not)
  assert.deepEqual(skip.filter((n) => !(n in ASKED)), [], "NOT_HELD names a way the app asks");
  const found = await everySize();
  const sizes = bySize(found, byName);
  const one = sizes.get("k = 1")!;
  const { faults, failing, fail } = faulted();
  // Every name measured: each way of asking but those not held, each interaction's two.
  for (const name of Object.keys(ASKED)) if (!skip.includes(name) && !one.has(name)) fail(name, "not measured");
  for (const f of found) {
    for (const i of f.interactions) {
      for (const t of i.unanswered) if (NOT_HELD_ASKS[t] === undefined) fail(`${i.name}`, `${t} not answered and not in NOT_HELD_ASKS`);
    }
    for (const a of f.asked) for (const m of [a.cold, a.warm]) if (m.error !== undefined) fail(a.name, `answered ${m.error}`);
  }
  // READ.
  const wouldRead: Record<string, number> = {};
  const wouldReadAgain: Record<string, number> = {};
  for (const [name, m] of one) {
    if (marksSummary(name)) continue;
    const table = name.endsWith(" again") ? OVER_READ_AGAIN : OVER_READ;
    const key = name.endsWith(" again") ? name.slice(0, -" again".length) : name;
    if (readHeld(name, m, table[key], table === OVER_READ ? "OVER_READ" : "OVER_READ_AGAIN", SENDS, fail)) (name.endsWith(" again") ? wouldReadAgain : wouldRead)[key] = up8(m.read);
  }
  for (const [table, named] of [[OVER_READ, ""], [OVER_READ_AGAIN, " again"]] as const) {
    for (const key of Object.keys(table)) if (!one.has(key + named)) fail(key + named, "in a table, measured nowhere");
  }
  // GROWS.
  const wouldGrow: Record<string, Partial<Record<Knob, number>>> = {};
  for (const knob of Object.keys(KNOBS) as Knob[]) {
    const three = sizes.get(knob)!;
    for (const [name, m1] of one) {
      if (marksSummary(name)) continue;
      const m3 = three.get(name);
      if (m3 === undefined) continue;
      if (growsHeld(name, knob, m1, m3, GROWS[name]?.[knob], "GROWS", SENDS, fail)) (wouldGrow[name] ??= {})[knob] = up8(m3.read);
    }
  }
  for (const [name, knobs] of Object.entries(GROWS)) if (!one.has(name)) fail(name, `in GROWS (${Object.keys(knobs).join(", ")}), measured nowhere`);
  if (print || faults.length > 0) {
    const names = print ? [...one.keys()] : [...failing.keys()];
    console.log(`What answering reads, by name, at each size (and the statements that read most):\n${names.map((n) => said(n, sizes, [...(failing.get(n) ?? [])])).join("\n")}`);
  }
  if (print) {
    console.log(`The tables as they would be:\nconst OVER_READ: Record<string, number> = {\n${flat(wouldRead)}\n};\nconst OVER_READ_AGAIN: Record<string, number> = {\n${flat(wouldReadAgain)}\n};\nconst GROWS: Record<string, Partial<Record<Knob, number>>> = {\n${nested(wouldGrow)}\n};\nEND TABLES`);
  }
  assert.deepEqual(faults, []);
});

test("what each change the sync writes makes the core read follows what it writes and sends, not how much the device holds", { skip: DAILY }, async () => {
  const sizes = bySize(await everySize(), changesByName);
  const one = sizes.get("k = 1")!;
  const { faults, failing, fail } = faulted();
  // Every cause measured, both ways, and none failed as it ran.
  for (const [cause, c] of Object.entries(CAUSES)) {
    for (const name of c.long ? [cause, `${cause} six pages`] : [cause]) {
      for (const setting of ["alone", "held"]) if (!one.has(`${name} ${setting}`)) fail(`${name} ${setting}`, "not measured");
    }
  }
  for (const all of sizes.values()) for (const [name, m] of all) if (m.error !== undefined) fail(name, `failed: ${m.error}`);
  // A rate tick changes numbers, not session names: even with 20 rows shown it must not read the database again.
  for (const all of sizes.values()) {
    const rates = all.get("rates held");
    if (rates !== undefined && rates.statements !== 0) fail("rates held", `ran ${rates.statements} database statements`);
  }
  // (a cause told otherwise than the sync would is one: real-size-asked.ts UNTOLD)
  for (const name of Object.keys(UNTOLD)) if (CAUSES[name] === undefined) fail(name, "in UNTOLD, not a cause");
  // READ.
  const wouldRead: Record<string, number> = {};
  for (const [name, m] of one) if (readHeld(name, m, OVER_WRITE[name], "OVER_WRITE", WRITES, fail)) wouldRead[name] = up8(m.read);
  for (const name of Object.keys(OVER_WRITE)) if (!one.has(name)) fail(name, "in OVER_WRITE, measured nowhere");
  // GROWS.
  const wouldGrow: Record<string, Partial<Record<Knob, number>>> = {};
  for (const knob of Object.keys(KNOBS) as Knob[]) {
    const three = sizes.get(knob)!;
    for (const [name, m1] of one) {
      const m3 = three.get(name);
      if (m3 !== undefined && growsHeld(name, knob, m1, m3, GROWS_WRITE[name]?.[knob], "GROWS_WRITE", WRITES, fail)) (wouldGrow[name] ??= {})[knob] = up8(m3.read);
    }
  }
  for (const [name, knobs] of Object.entries(GROWS_WRITE)) if (!one.has(name)) fail(name, `in GROWS_WRITE (${Object.keys(knobs).join(", ")}), measured nowhere`);
  if (print) {
    const rows = [...one].sort(([a, x], [b, y]) => y.read - x.read || (a < b ? -1 : 1));
    const cell = (n: number) => kb(n).toFixed(1).padStart(8);
    console.log(`What each change makes the core read, at k = 1, by what it reads (KB):\n${"".padEnd(28)}${"statements".padStart(11)}${"read".padStart(8)}${"written".padStart(8)}${"sent".padStart(8)}\n${rows.map(([n, m]) => `${n.padEnd(28)}${String(m.statements).padStart(11)}${cell(m.read)}${cell(m.written)}${cell(m.sent)}`).join("\n")}`);
  }
  if (print || faults.length > 0) {
    const names = print ? [...one.keys()] : [...failing.keys()];
    console.log(`What each change reads, by name, at each size (and the statements that read most):\n${names.map((n) => said(n, sizes, [...(failing.get(n) ?? [])])).join("\n")}`);
  }
  if (print) console.log(`The tables as they would be:\nconst OVER_WRITE: Record<string, number> = {\n${flat(wouldRead)}\n};\nconst GROWS_WRITE: Record<string, Partial<Record<Knob, number>>> = {\n${nested(wouldGrow)}\n};\nEND TABLES`);
  assert.deepEqual(faults, []);
});

// ── what each runs, by the statement kernel's counts (scripts/scale-gate.ts) ──

/// A measure as the scale gate takes it: its statements by fingerprint and what it gave out (`out`).
const runOf = (m: Measured, out: Out): Run => ({ sql: (m.kern ?? {}) as Record<string, Sums>, out: out.of(m) });

test("what answering each way and each change runs follows what it gives out: statements and steps, not how much the device holds", async () => {
  const found = await everySize();
  // Every fixture station has a chat list and a part. Count the cold reads before any scaling.
  for (const f of found) for (const name of ["chats", "chats grouped"]) {
    const cold = f.asked.find((a) => a.name === name)!.cold;
    const { sql } = runOf(cold, SENDS);
    const point = sql["76e1f09bac7a53fb"];
    assert.ok(point, name);
    assert.equal(point[0], 5 * f.size.stations, name);
    assert.ok(point[1] <= 20 * point[0] && point[5] <= 20, name);
    assert.equal(sql["cbf769503e95152e"], undefined, name);
    assert.equal(sql["3d8d745863db09bf"], undefined, name);
  }
  const text = new Map<string, string>();
  for (const f of found) for (const [fp, t] of Object.entries(f.kernText ?? {})) text.set(fp, t);
  const violations = [];
  const measured = new Set<string>();
  for (const [names, out] of [[byName, SENDS], [changesByName, WRITES]] as const) {
    const sizes = bySize(found, names);
    const one = sizes.get("k = 1")!;
    for (const name of one.keys()) measured.add(name);
    for (const knob of Object.keys(KNOBS) as Knob[]) {
      const three = sizes.get(knob)!;
      for (const [name, m1] of one) {
        if (names === byName && marksSummary(name)) continue;
        const m3 = three.get(name);
        if (m3 === undefined || m1.kern === undefined || m3.kern === undefined) continue;
        const r1 = runOf(m1, out);
        const r3 = runOf(m3, out);
        // P2-6: For `1dbe13eb798f4011` (single batched `json_each` lookup of `usage_rollup` across returned stations),
        // when `knob === "stations"` (5 -> 5 × FACTOR stations) assert strict O(1) per-station VM steps (<= 16/station)
        // and normalize `steps`/`stepsMax` by the returned stations' ratio (FACTOR); fixed-station knobs remain strictly
        // unnormalized.
        const ROLLUP_BATCH_FP = "1dbe13eb798f4011";
        if (knob === "stations" && r1.sql[ROLLUP_BATCH_FP] && r3.sql[ROLLUP_BATCH_FP]) {
          const s1 = r1.sql[ROLLUP_BATCH_FP]!;
          const s3 = r3.sql[ROLLUP_BATCH_FP]!;
          assert.equal(s1[0], 1, `${name}: usage_rollup batch query runs once at k=1`);
          assert.equal(s3[0], 1, `${name}: usage_rollup batch query runs once at k=${FACTOR}`);
          const stations = 5 * FACTOR;
          assert.ok(s3[1] / stations <= 16, `${name}: usage_rollup batch query steps/station=${(s3[1] / stations).toFixed(2)} must be <= 16`);
          assert.ok(
            s3[1] / stations <= Math.ceil((s1[1] / 5) * 1.1) + 4,
            `${name}: usage_rollup batch query per-station steps grew (${s1[1] / 5} -> ${s3[1] / stations})`,
          );
          r3.sql = { ...r3.sql, [ROLLUP_BATCH_FP]: [s3[0], Math.ceil(s3[1] / FACTOR), s3[2], s3[3], s3[4], Math.ceil(s3[5] / FACTOR)] };
        }
        violations.push(...judge(name, knob, r1, byChatBuckets(name, r1, r3, m1.buckets!, m3.buckets!)));
      }
    }
  }
  const [tables, others] = DAILY ? [{ KNOWN_TEN }, { KNOWN_RUN, GROWS_RUN, FULLSCAN }] : [{ KNOWN_RUN, GROWS_RUN, FULLSCAN }, { KNOWN_TEN }];
  const faults = held(violations, tables, WHY, measured, (fp) => text.get(fp), others);
  if (print) console.log(`The scale gate's tables as they would be:\n${JSON.stringify(wouldBe(violations), null, 1)}\nEND TABLES\n${violations.map((v) => saidOf(v, (fp) => text.get(fp))).join("\n")}`);
  assert.deepEqual(faults, []);
  // (what each table lists would fail it: each less its first entry, judged again on these counts)
  assert.ok(dropOneFails(violations, tables, WHY, measured, others), "a table less one entry passes: the gate would let it in");
});

test("the scale gate fails a journey made to grow: a statement reading a table whole, on the measured host", async () => {
  // (a journey of this test's alone, run on SQLite's WASM build with the statement kernel's meter as the rig's are: one
  // count over a table three times as large, its answer the same)
  const { SqlMeter } = await import("../src/hosts/sql-meter.ts");
  const { WasmSql, wasmCapiOf } = await import("../src/hosts/wasm-sql.ts");
  const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
  const capi = wasmCapiOf(sqlite3);
  const runAt = (n: number): Run => {
    const meter = new SqlMeter();
    const sql = new WasmSql(new sqlite3.oo1.DB(":memory:") as never, capi, meter);
    sql.exec("CREATE TABLE said (id INTEGER PRIMARY KEY, text TEXT)");
    for (let i = 0; i < n; i++) sql.run("INSERT INTO said (text) VALUES (?)", [`said ${i}`]);
    meter.table(true);
    const answer = sql.all("SELECT count(*) FROM said WHERE text LIKE ?", ["%9%"]);
    const t = meter.table(true);
    const out: Record<string, Sums> = {};
    for (const e of t.entries) out[e.fp] = [e.calls, e.steps, e.fullscan, e.sorts, e.autoindex, e.stepsMax];
    return { sql: out, out: JSON.stringify(answer[0]).length };
  };
  const kinds = judge("injected: a count over every row", "chats", runAt(1000), runAt(3000)).map((v) => v.kind).sort();
  assert.deepEqual(kinds, ["fullscan", "steps", "stepsMax"]);
});
