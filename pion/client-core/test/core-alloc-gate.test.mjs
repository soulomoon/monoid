// What the Pion core's hot steps allocate over the real-size workspace's pages, counted by the runtime itself, so a
// change that makes them allocate or count references more cannot pass unseen. No clock and no machine in it:
// `alloc_gate` (a test driver) built `--profile=alloc,rc` (release code, its references counted out of line so each is
// seen, linked with the profiling runtime) counts every managed object made and its bytes, every buffer grown
// (`backing`) and every reference counted up or down (`rc`), exactly, whatever its sampling of stacks (pion `SPEC.md`
// §4.3, §5.9), from once the pages are read in to its exit. Its pages are `real-size/corpus.json.br`'s, as the TypeScript
// core sent them: each page's first value, then what each of the run's causes made of it, in order. Each work is a
// process of its own (`packages/alloc_gate/src/main.pion` says what each does):
//
//   json    every value written out, read back and written out again
//   shape   every value of a page with a shape put through it (`TOPIC_SHAPE`, `client/core-ts/src/shapes`)
//   share   each page's values one after another, held as a subscription holds them, and what changed said
//   present every page's values put through `present::present_times` and structural `protocol::json_equal`
//
// `ALLOC_BUDGET` (`core-alloc-budget.txt`) holds each at most: a count over it fails, and so does one `SLACK` or more
// under it (take it down to what is counted). The counts are the same every run, on every machine of one target; a new
// toolchain (`pion/app/TOOLCHAIN`) or corpus may move them, and its PR sets them again.
//
//   PIONC=<pionc> node --test pion/client-core/test/core-alloc-gate.test.mjs
//   ALLOC_GATE_PRINT=1 ... (prints what was counted)
//   ALLOC_GATE_WRITE=<key,...|all> ... (writes what was counted over those budgets instead of judging them, and
//     judges the rest: `scripts/alloc-budget.mjs --write`)

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { BUDGET_FILE, COUNTS, KEYS, formatBudget, parseBudget, parseBudgetArgs, readBudget, writeBudget } from "./core-alloc-budget.mjs";
import { loadRealSize } from "./real-size-replay.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/// Each work's managed objects made (`count`) and their bytes, the bytes of buffers grown (`backing`), and references
/// counted up and down (`rc`), at most: `core-alloc-budget.txt`, one line a budget (`core-alloc-budget.mjs`).
const ALLOC_BUDGET = readBudget();
/// The shape a topic's value is sent through (`client/core-ts/src/shapes` `TOPIC_SHAPES`, its struct alone where it is
/// an option of one); a topic not here is not shaped.
const TOPIC_SHAPE = {
  station: "StationView", chats: "ChatsView", projects: "ProjectsView", project: "ProjectDetailView", tags: "TagsView",
  chatRow: "ChatItem", profiles: "ProfilesView", profile: "WorkspaceProfile", profileModels: "ProfileModels", profilesOverview: "ProfilesOverviewView",
  modelCache: "ModelCacheView", connects: "ConnectsView", connect: "ConnectView", connectCandidates: "ConnectCandidates",
  newChat: "NewChatView", pick: "PickView", settings: "SettingsView", chat: "ChatView", chatJobs: "ChatJobsView",
  history: "HistoryView", agentCard: "AgentCardView", usage: "UsageView", usageWorkload: "UsageWorkloadView",
  agentRates: "AgentRatesView", fleet: "FleetView", stationUpdates: "StationUpdates", workspaceMarks: "WorkspaceMarksView",
  longJobs: "LongJobsView", archive: "ArchiveView", search: "SearchView", chatSearch: "ChatSearchView",
  changelog: "ChangelogView", devices: "DevicesView", chatOutline: "ChatOutlineView", live: "Live", jobLog: "JobLogView",
  drive: "DriveFolder", driveBrowse: "DriveBrowseView", notices: "NoticesView", lock: "LockView", vaults: "VaultsView",
  vaultItems: "VaultItemsView", vaultUses: "VaultUsesView", joinable: "JoinableView", memberships: "MembershipsView",
  screens: "ScreensView", terminals: "TerminalsView", stationNet: "StationNet", workspaceWays: "WorkspaceWaysView",
  chatLetters: "ChatLettersView", chatThings: "ChatThingsView", presets: "StationPresets", otherPresets: "OtherPresetsView",
  stationMove: "MoveView", linkPreview: "LinkPreview", filePeek: "FilePeek", messagePeek: "MessagePeek", chatPeek: "ChatItem",
  job: "Job", boardDrafts: "BoardDraftsView", chatSubchats: "ChatSubchatsView",
};
/// How far under its budget a count may come before the budget must be taken down to it.
const SLACK = 0.01;

function pionc() {
  if (process.env.PIONC) return process.env.PIONC;
  const pin = fs.readFileSync(path.join(repoRoot, "pion/app/TOOLCHAIN"), "utf8").trim();
  const pinned = path.join(os.homedir(), ".cache/pion-ui-toolchain", pin, "bin/pionc");
  return fs.existsSync(pinned) ? pinned : path.join(os.homedir(), ".pion/bin/pionc");
}

/// A raw `PIONPROF 1` profile's exact totals: managed objects made and their bytes, references counted up and down
/// (atomically or not: its `TAG` lines), buffers grown.
export function totalsOf(raw) {
  let count = 0;
  let bytes = 0;
  let rc = 0;
  let backing = null;
  // (each TAG line whole, its 13 figures, and each figure read a whole count: never a cut line's NaN, which no
  // budget's comparison would see)
  const whole = (x, line) => {
    const n = Number(x);
    if (!/^\d+$/.test(x ?? "") || !Number.isSafeInteger(n)) throw new Error(`not a whole PIONPROF 1 profile: a TAG line cut or spoilt: ${line}`);
    return n;
  };
  for (const line of raw.split("\n")) {
    const f = line.split(" ");
    if (f[0] === "TAG") {
      if (f.length < 14) throw new Error(`not a whole PIONPROF 1 profile: a TAG line cut or spoilt: ${line}`);
      count += whole(f[2], line);
      bytes += whole(f[3], line);
      rc += whole(f[8], line) + whole(f[9], line) + whole(f[10], line) + whole(f[11], line);
    } else if (f[0] === "META") {
      const m = /\bbacking_alloc_bytes=(\d+)/.exec(line);
      if (m) backing = Number(m[1]);
    }
  }
  if (!raw.startsWith("PIONPROF 1\n") || backing === null) throw new Error(`not a whole PIONPROF 1 profile: ${raw.slice(0, 80)}`);
  return { count, bytes, backing, rc };
}

let dir;
let bin;
let pagesFile;

/// The corpus's pages: each asked page's first value, then what each of its run's causes made of it, in order.
export function pagesOf(corpus) {
  const pages = [];
  for (const [run, r] of Object.entries(corpus.runs)) {
    for (const { name, subscribe } of r.asked) {
      const first = r.first[name];
      const values = [first && typeof first === "object" && "value" in first ? first.value : first ?? null];
      for (const c of corpus.causes) if (c.run === run && c.after[name]) values.push(c.after[name].value ?? null);
      // (`usage` asked for its prices answers those alone: `cc_topics_usage.pion`, `UsagePricesView`)
      const shape = subscribe.topic === "usage" && subscribe.prices === true ? "UsagePricesView" : TOPIC_SHAPE[subscribe.topic] ?? "";
      pages.push({ topic: subscribe.topic, shape, values });
    }
  }
  return pages;
}

// (built on the first count, so the tests that count nothing need no pionc)
function built() {
  if (bin) return;
  dir ??= fs.mkdtempSync(path.join(os.tmpdir(), "core-alloc-gate-"));
  const out = path.join(dir, "alloc_gate");
  // (the profiling runtime in place of the plain one: `PION_RT_LIB` names the plain one, which `--profile` refuses)
  const env = { ...process.env };
  delete env.PION_RT_LIB;
  execFileSync(pionc(), ["build", "--profile=alloc,rc", "-o", out, "pion/client-core/packages/alloc_gate"], { cwd: repoRoot, stdio: "inherit", env });
  pagesFile = path.join(dir, "pages.json");
  fs.writeFileSync(pagesFile, JSON.stringify(pagesOf(loadRealSize())));
  bin = out;
}

after(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

/// `work` run on the pages by a profiled `alloc_gate` of its own: what it made, as the runtime counted it.
function counted(work) {
  built();
  const out = path.join(dir, `${work}.pionprof.raw`);
  // (totals are exact at any rate of sampling stacks: one in a million keeps stack walks out of the way)
  const env = { ...process.env, PION_PROF_OUT: out, PION_PROF_MODES: "6", PION_PROF_SAMPLE_RATE: "1000000" };
  delete env.PION_PROF_INHERIT;
  execFileSync(bin, [pagesFile, work], { env, stdio: ["ignore", "pipe", "inherit"] });
  return totalsOf(fs.readFileSync(out, "utf8"));
}

test("the core's hot steps over the real-size workspace's pages allocate no more than their budget, counted exactly", () => {
  const seen = {};
  for (const work of Object.keys(ALLOC_BUDGET)) seen[work] = counted(work);
  // (what reading the pages made is out of the count: nothing at all, but writing out what was done)
  const none = counted("none");
  assert.ok(none.count < 16, `the count begins once the pages are read: ${JSON.stringify(none)}`);
  if (process.env.ALLOC_GATE_PRINT) console.log(JSON.stringify(seen, null, 2));
  for (const [work, got] of Object.entries(seen)) {
    for (const k of COUNTS) assert.ok(Number.isSafeInteger(got[k]) && got[k] >= 0, `${work} ${k} is no count: ${got[k]}`);
  }
  // (`ALLOC_GATE_WRITE`: those budgets are written as counted and not judged; every other one is judged as ever)
  const write = process.env.ALLOC_GATE_WRITE;
  let written = [];
  if (write !== undefined) {
    written = write === "all" ? KEYS : write.split(",");
    const bad = written.filter((k) => !KEYS.includes(k));
    assert.ok(write !== "" && bad.length === 0, `ALLOC_GATE_WRITE names no budget: ${JSON.stringify(write)}`);
    writeBudget(seen, written);
    console.log(`core-alloc-gate: written, not judged: ${written.join(", ")}`);
  }
  const faults = [];
  for (const [work, got] of Object.entries(seen)) {
    for (const k of COUNTS) {
      if (written.includes(`${work}.${k}`)) continue;
      const most = ALLOC_BUDGET[work][k];
      if (got[k] > most) faults.push(`${work} ${k}: ${got[k]} over its budget ${most} (+${(((got[k] - most) / Math.max(most, 1)) * 100).toFixed(2)}%)`);
      else if (got[k] < most * (1 - SLACK)) faults.push(`${work} ${k}: ${got[k]}, its budget ${most} can fall to it`);
    }
  }
  assert.deepEqual(faults, []);
});

test("the budgets file is one sorted line a budget, as `scripts/alloc-budget.mjs --write` makes it", () => {
  const text = fs.readFileSync(BUDGET_FILE, "utf8");
  assert.equal(formatBudget(parseBudget(text)), text);
  assert.throws(() => parseBudget(text.replace("json.rc", "json.rcx")), /keys must be/);
  assert.throws(() => parseBudget(text.replace(/^(json\.rc) \d+$/m, "$1 -1")), /not a/);
});

test("`alloc-budget.mjs` takes `--check` or `--write [--keys <list>|--keys=<list>]` and refuses anything else", () => {
  assert.deepEqual(parseBudgetArgs(["--check"]), { mode: "check" });
  assert.deepEqual(parseBudgetArgs(["--write"]), { mode: "write", keys: undefined });
  assert.deepEqual(parseBudgetArgs(["--write", "--keys", "json.rc,share.rc"]), { mode: "write", keys: ["json.rc", "share.rc"] });
  assert.deepEqual(parseBudgetArgs(["--keys=json.rc", "--write"]), { mode: "write", keys: ["json.rc"] });
  for (const bad of [[], ["--check", "--write"], ["--write", "--write"], ["--write", "--keys"], ["--write", "--keys="], ["--write", "--keys", "--check"],
    ["--write", "--keys", "json.rcx"], ["--write", "--keys=json.rc,"], ["--write", "--keys=json.rc", "--keys=share.rc"], ["--check", "--keys=json.rc"],
    ["--write", "json.rc"], ["--write", "--key=json.rc"], ["--check", "--verbose"]]) {
    assert.throws(() => parseBudgetArgs(bad), Error, JSON.stringify(bad));
  }
});

test("every page is read, and every topic shaped is one the corpus asks", () => {
  const pages = pagesOf(loadRealSize());
  assert.equal(pages.length, 96);
  assert.ok(pages.reduce((n, p) => n + p.values.length, 0) > 250);
  const asked = new Set(pages.map((p) => p.topic));
  for (const topic of Object.keys(TOPIC_SHAPE)) assert.ok(asked.has(topic), `${topic} is never asked`);
});

test("a profile's totals are its TAG lines' and its backing bytes, and a cut profile is refused", () => {
  const raw = [
    "PIONPROF 1",
    "META target=amd64_sysv modes=2 build_modes=7",
    "META reserved_bytes=10 peak_reserved_bytes=10 backing_alloc_bytes=300 backing_alloc_count=4",
    "TAG 1 10 400 9 300 1 100 5 7 1 2 9 0",
    "TAG 5 2 64 2 64 0 0 3 0 0 0 2 0",
    "TYPE 5 0x0 2 64 2 64 0 0",
    "",
  ].join("\n");
  assert.deepEqual(totalsOf(raw), { count: 12, bytes: 464, backing: 300, rc: 18 });
  assert.throws(() => totalsOf("PIONPROF 1\nTAG 1 1 1 0 0 0 0 0 0 0 0 0 0\n"), /not a whole/);
  // (a TAG line cut short, or with a figure that is no count, is refused, never summed as NaN)
  const backed = "PIONPROF 1\nMETA backing_alloc_bytes=300\n";
  assert.throws(() => totalsOf(`${backed}TAG 1 10 400 9 300 1 100 5 7\n`), /TAG line cut/);
  assert.throws(() => totalsOf(`${backed}TAG 1 10 400 9 300 1 100 5 7 1 2\n`), /TAG line cut/);
  assert.throws(() => totalsOf(`${backed}TAG 1 10 400 9 300 1 100 5 7 1 x 9 0\n`), /TAG line cut/);
  assert.throws(() => totalsOf(`${backed}TAG 1 -1 400 9 300 1 100 5 7 1 2 9 0\n`), /TAG line cut/);
});
