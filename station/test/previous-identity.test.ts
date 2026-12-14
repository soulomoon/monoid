// FB-139: run/hub.json names the station process before this one by its pid, and a pid is not a process. After a
// restart of the machine a Raspberry Pi's root tailscaled had a thread of the old station's pid (signal 0: EPERM), and
// the next station waited for it for good: its new chats' index never started (POST /sessions answered 503 until the
// client gave up). What waits for the process before waits only for that process (ops/previous.ts), and for a bounded
// time even then.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { heldBy } from "../src/ops/held.ts";
import { PREVIOUS_EXIT_LIMIT_MS, PREVIOUS_LIMIT_MS, judge, ownMark, previousExited, previousProcess, readMark, type Probe, type Seen } from "../src/ops/previous.ts";
import { platform, type ProcessIdentity } from "../src/platform/index.ts";
import { procIdentityOf } from "../src/platform/text.ts";

const BOOT = "6b1f0f8e-3c55-4c1e-9a77-1f0d2a3b4c5d";
const PID = 1069;
const HOUR = 3_600_000;
/// The machine's clock as the tests see it: hub.json written an hour before "now".
const NOW = 1_796_000_000_000;

function runDir(t: { after(f: () => unknown): void }, hub: object | null, writtenAt = NOW - HOUR) {
  const run = mkdtempSync(join(tmpdir(), "previous-identity-"));
  t.after(() => rmSync(run, { recursive: true, force: true }));
  if (hub !== null) {
    writeFileSync(join(run, "hub.json"), JSON.stringify(hub) + "\n");
    utimesSync(join(run, "hub.json"), writtenAt / 1000, writtenAt / 1000);
  }
  return run;
}

/// A machine whose pid `PID` is as given, and every wait a step of a clock the test holds.
function machine(seen: { signal: Seen["signal"]; identity?: ProcessIdentity | null; startTimeOf?: number | null }) {
  const state = { ...seen, now: NOW, slept: 0, startAsked: 0, soonAsked: 0 };
  const probe: Probe = {
    signal: (pid) => (pid === PID ? state.signal : "gone"),
    identity: (pid) => (pid === PID && state.signal === "ours" ? state.identity ?? null : null),
    identitySoon: async (pid) => {
      state.soonAsked++;
      return pid === PID && state.signal === "ours" ? state.identity ?? null : null;
    },
    startTimeOf: async (pid) => {
      state.startAsked++;
      return pid === PID ? state.startTimeOf ?? null : null;
    },
  };
  const sleep = async (ms: number) => {
    state.slept++;
    state.now += ms;
  };
  return { state, probe, sleep, now: () => state.now };
}

const id = (more: Partial<ProcessIdentity> = {}): ProcessIdentity => ({ bootId: BOOT, startTicks: 4242, startedAt: NOW - 2 * HOUR, tgid: PID, zombie: false, ...more });
const MARK = { pid: PID, startedAt: NOW - 2 * HOUR, bootId: BOOT, procStartTicks: 4242 };

/// Whether a promise has settled once everything already due has run.
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  void p.then(() => (done = true), () => (done = true));
  for (let i = 0; i < 20; i++) await Promise.resolve();
  return done;
}

test("a pid of another user's process (EPERM: the reported tailscaled thread) is no previous station: nothing waits", async (t) => {
  const m = machine({ signal: "foreign" });
  const previous = previousProcess(runDir(t, { pid: PID }), m.probe, m.sleep, m.now);
  assert.equal(previous.pid, null);
  assert.ok(await settled(previous.gone), "gone at once");
  assert.ok(await settled(previousExited(previous, undefined, m.sleep)), "exited at once");
  assert.equal(m.state.slept, 0);
  // Before: alive() took EPERM for alive, and previousExited polled it for ever.
  assert.ok(await settled(previousExited({ pid: PID, gone: Promise.resolve() }, (pid) => m.probe.signal(pid) === "ours", m.sleep)));
});

test("Linux: a pid of this user's process of another boot, another start, or a thread is no previous station", async (t) => {
  const cases: [string, ProcessIdentity][] = [
    ["another boot", id({ bootId: "0e9d5c4b-0000-4000-8000-000000000000" })],
    ["another process started since", id({ startTicks: 999_999 })],
    ["a thread of another process (Tgid 845)", id({ tgid: 845 })],
    ["a zombie", id({ zombie: true })],
  ];
  for (const [what, identity] of cases) {
    const m = machine({ signal: "ours", identity });
    const previous = previousProcess(runDir(t, MARK), m.probe, m.sleep, m.now);
    assert.equal(previous.pid, null, what);
    assert.ok(await settled(previous.gone), what);
    assert.ok(await settled(previousExited(previous, undefined, m.sleep)), what);
    assert.equal(m.state.slept, 0, what);
    assert.equal(m.state.startAsked, 0, `${what}: no ps asked where /proc says it`);
  }
});

test("a hub.json from before ({pid} alone) names no process that started after it was written", async (t) => {
  // Linux: its start from /proc, after hub.json's mtime (the machine restarted since).
  const linux = machine({ signal: "ours", identity: id({ bootId: BOOT, startTicks: 120, startedAt: NOW - 60_000 }) });
  const fromBefore = previousProcess(runDir(t, { pid: PID }), linux.probe, linux.sleep, linux.now);
  assert.equal(fromBefore.pid, null);
  assert.ok(await settled(fromBefore.gone));

  // A thread of another process, from before too.
  const thread = machine({ signal: "ours", identity: id({ tgid: 845, startedAt: NOW - 3 * HOUR }) });
  assert.equal(previousProcess(runDir(t, { pid: PID }), thread.probe, thread.sleep, thread.now).pid, null);

  // macOS, Windows: no identity at once; its start asked of the system before anything waits.
  const mac = machine({ signal: "ours", identity: null, startTimeOf: NOW - 60_000 });
  const asked = previousProcess(runDir(t, { pid: PID }), mac.probe, mac.sleep, mac.now);
  assert.equal(asked.pid, PID, "not told at once");
  assert.ok(await settled(asked.gone), "gone once its start was told");
  assert.ok(await settled(previousExited(asked, undefined, mac.sleep)), "exited: that pid is not the process before");
  assert.equal(mac.state.slept, 0);
  assert.equal(mac.state.startAsked, 1);
});

test("the process before itself, still there, is waited for: gone by PREVIOUS_LIMIT_MS, exited once it exits", async (t) => {
  for (const [what, seen, hub] of [
    ["Linux, a mark of now", { signal: "ours", identity: id() }, MARK],
    ["Linux, a hub.json from before, its process started before it was written", { signal: "ours", identity: id({ startedAt: NOW - 2 * HOUR }) }, { pid: PID }],
    ["macOS or Windows, its start before the mark's", { signal: "ours", identity: null, startTimeOf: NOW - 2 * HOUR + 1_000 }, { pid: PID, startedAt: NOW - 2 * HOUR }],
  ] as const) {
    const m = machine(seen);
    const previous = previousProcess(runDir(t, hub), m.probe, m.sleep, m.now);
    assert.equal(previous.pid, PID, what);
    await previous.gone;
    assert.equal(m.state.now - NOW, PREVIOUS_LIMIT_MS, `${what}: waited the whole limit`);
    const exited = previousExited(previous, undefined, m.sleep);
    assert.ok(!(await settled(exited)), `${what}: not exited while it is there`);
    m.state.signal = "gone";
    await exited;
  }
});

test("a handover: the process before exits within the limit, and nothing waits after", async (t) => {
  const m = machine({ signal: "ours", identity: id() });
  const previous = previousProcess(runDir(t, MARK), m.probe, async (ms) => {
    await m.sleep(ms);
    if (m.state.slept === 30) m.state.signal = "gone";
  }, m.now);
  await previous.gone;
  assert.equal(m.state.slept, 30);
  await previousExited(previous, undefined, m.sleep);
  assert.equal(m.state.slept, 30);
});

test("Linux: the process before that becomes a zombie, or whose pid another process takes, while it is waited for is gone at the next look", async (t) => {
  for (const [what, next] of [["a zombie", id({ zombie: true })], ["its pid taken by another process", id({ startTicks: 999_999 })]] as const) {
    const m = machine({ signal: "ours", identity: id() });
    const previous = previousProcess(runDir(t, MARK), m.probe, async (ms) => {
      await m.sleep(ms);
      if (m.state.slept === 5) m.state.identity = next;
    }, m.now);
    await previous.gone;
    assert.equal(m.state.slept, 5, `${what}: gone at the look after it changed, not at PREVIOUS_LIMIT_MS`);
    await previousExited(previous, undefined, m.sleep);
    assert.equal(m.state.slept, 5, `${what}: exited at once`);
    assert.ok(m.state.soonAsked > 0, `${what}: asked off the station's thread`);
  }
});

test("the process before that never exits (stuck in the kernel) holds what waits for it PREVIOUS_EXIT_LIMIT_MS at most", async () => {
  let slept = 0;
  await previousExited({ pid: PID, gone: Promise.resolve() }, () => true, async (ms) => void (slept += ms));
  assert.equal(slept, PREVIOUS_EXIT_LIMIT_MS - PREVIOUS_LIMIT_MS);
});

test("nothing told is no previous; this process's own pid is none either", async (t) => {
  const m = machine({ signal: "ours", identity: id() });
  assert.equal(previousProcess(runDir(t, null), m.probe, m.sleep, m.now).pid, null);
  assert.equal(previousProcess(runDir(t, { pid: process.pid }), m.probe, m.sleep, m.now).pid, null);
  assert.equal(previousProcess(runDir(t, { pid: "1069" }), m.probe, m.sleep, m.now).pid, null);
});

test("judge: what cannot be told is there, as before identities were written", () => {
  assert.equal(judge({ pid: PID }, null, { signal: "ours", identity: null, startedAt: null }), "there");
  assert.equal(judge({ pid: PID, startedAt: NOW }, null, { signal: "ours", identity: null, startedAt: NOW + 5_000 }), "there", "within the slack");
  assert.equal(judge({ pid: PID, startedAt: NOW }, null, { signal: "ours", identity: null, startedAt: NOW + 60_000 }), "other");
  assert.equal(judge({ pid: PID }, NOW, { signal: "gone", identity: null, startedAt: null }), "gone");
  // The same boot and start are that process whatever the clock says since (a Pi without a clock set at boot).
  assert.equal(judge(MARK, null, { signal: "ours", identity: id({ startedAt: NOW + 10 * HOUR }), startedAt: null }), "there");
});

test("ownMark says this process's identity, readMark reads it back; a mark from before reads as its pid alone", (t) => {
  const probe: Probe = { signal: () => "ours", identity: () => id(), identitySoon: async () => id(), startTimeOf: async () => null };
  const line = ownMark(probe, PID, NOW - 2 * HOUR);
  assert.equal(line, JSON.stringify(MARK) + "\n");
  const run = runDir(t, null);
  writeFileSync(join(run, "hub.json"), line);
  assert.deepEqual(readMark(join(run, "hub.json"))?.mark, MARK);
  const plain: Probe = { ...probe, identity: () => null };
  assert.equal(ownMark(plain, PID, NOW), JSON.stringify({ pid: PID, startedAt: NOW }) + "\n");
  writeFileSync(join(run, "hub.json"), `{"pid":${PID}}\n`);
  assert.deepEqual(readMark(join(run, "hub.json"))?.mark, { pid: PID });
  // This process's real mark names it.
  assert.equal((JSON.parse(ownMark()) as { pid: number }).pid, process.pid);
});

test("procIdentityOf reads Linux's /proc: start ticks past a comm with spaces and parens, Tgid, zombie, btime", () => {
  const stat = `${PID} (tailscaled (x) y) S 1 845 845 0 -1 4194624 1 0 0 0 1 2 0 0 20 0 12 0 5150 100 200 18446744073709551615`;
  const status = `Name:\ttailscaled\nUmask:\t0022\nState:\tS (sleeping)\nTgid:\t845\nNgid:\t0\nPid:\t${PID}\nPPid:\t1\n`;
  assert.deepEqual(procIdentityOf(`${BOOT}\n`, stat, status, "cpu  1 2 3 4\nbtime 1796000000\nprocesses 9\n"), {
    bootId: BOOT, startTicks: 5150, startedAt: 1_796_000_000_000 + 51_500, tgid: 845, zombie: false,
  });
  assert.equal(procIdentityOf(BOOT, stat, status.replace("S (sleeping)", "Z (zombie)"), null)?.zombie, true);
  assert.equal(procIdentityOf(BOOT, stat, status, null)?.startedAt, null);
  assert.equal(procIdentityOf(null, stat, status, null), null);
  assert.equal(procIdentityOf(BOOT, "garbage", status, null), null);
});

test("this machine: a live process of this user named with another start, or by a hub.json from before it, holds nothing", (t) => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  const pid = child.pid!;
  const data = mkdtempSync(join(tmpdir(), "previous-held-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const run = join(data, "run");
  mkdirSync(run);
  // Its own mark: it holds the data directory.
  const identity = platform.processIdentity(pid);
  writeFileSync(join(run, "hub.json"), JSON.stringify({ pid, ...(identity ? { bootId: identity.bootId, procStartTicks: identity.startTicks } : {}) }));
  assert.equal(heldBy(data), pid);
  if (identity === null) return t.skip("no /proc identity on this machine (macOS, Windows): its start is asked asynchronously");
  writeFileSync(join(run, "hub.json"), JSON.stringify({ pid, bootId: identity.bootId, procStartTicks: identity.startTicks + 1 }));
  assert.equal(heldBy(data), null, "another start");
  writeFileSync(join(run, "hub.json"), JSON.stringify({ pid }));
  const before = (identity.startedAt ?? 0) / 1000 - 3600;
  utimesSync(join(run, "hub.json"), before, before);
  assert.equal(heldBy(data), null, "written an hour before it started");
});
