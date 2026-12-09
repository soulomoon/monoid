// Where a new chat made by automatic assignment goes (src/choose-place.ts, choose-calls.ts): `newChat.place` asks the
// workspace's scheduler (`POST /scheduling/place`) before anything of the chat goes anywhere, and `newChat.create`
// makes it where that answered. Made-up stations and people.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Exit } from "effect";
import { Choose } from "../src/choose.ts";
import { installChoose } from "../src/choose-calls.ts";
import { placeNew } from "../src/choose-place.ts";
import { handlers } from "../src/core/execute.ts";
import { Data } from "../src/data.ts";
import { CoreError } from "../src/error.ts";
import { holdLanguage } from "../src/i18n.ts";
import { Runner } from "../src/runtime.ts";
import { Store } from "../src/store.ts";
import { FakeHost } from "../src/testing.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;

const OPUS = "claude-opus-5-5";
const SONNET = "claude-sonnet-5-5";
const PROFILE = [{ id: "p1", runtimes: ["claude"], enabled: true, models: [OPUS] }];
// (the office's own account, running Sonnet alone: what it would pick by itself)
const OFFICE = [{ id: "o1", runtimes: ["claude"], enabled: true, models: [SONNET, OPUS] }];
const ALL: J[] = [
  { id: "office", station: "ws1/office", name: "Office", online: true, acceptAutoChats: false, overview: { counts: { running: 0 } } },
  { id: "rig1", station: "ws1/rig1", name: "Rig", online: true, mode: "tasks", acceptAutoChats: true, overview: { counts: { running: 0 } } },
  { id: "mm1", station: "ws1/mm1", name: "MM1", online: true, acceptAutoChats: true, overview: { counts: { running: 0 } } },
  { id: "mm2", station: "ws1/mm2", name: "MM2", online: true, acceptAutoChats: true, overview: { counts: { running: 2 } } },
];

type Asked = { station: string; path: string; body: J };

/// Workspace ws1 over `stations`, a station answering `POST /scheduling/place` as `answers` says, and a choose made by
/// `make` (the core's own, installed with its calls, where a test asks them).
type Extra = { profiles?: Record<string, J[]>; overview?: Record<string, J> };

function rig(stations: J[] = ALL, make?: (inner: J) => Choose, extra: Extra = {}) {
  const host = new FakeHost();
  const runner = new Runner(host.time.clock);
  const data = new Data(host, runner, { owner: () => "s1" });
  Effect.runSync(data.open(["s1"]));
  const store = new Store(host, runner);
  const asked: Asked[] = [];
  let answer: () => Effect.Effect<unknown, CoreError> = () => Effect.succeed({ ok: true, mode: "off", epoch: 0, policyHash: "" });
  let during: () => void = () => {};
  const inner: J = {
    store, data, host, router: { owners: [] }, scheduler: { enqueue: () => {} }, views: { agent: () => null }, presets: undefined,
    stations: {
      link: () => undefined,
      requests: { call: (addr: J, method: string, path: string, body: J) => Effect.suspend(() => { asked.push({ station: addr.toString(), path: `${method} ${path}`, body }); during(); return answer(); }) },
    },
  };
  const choose = make ? make(inner) : new Choose({ store, data, now: () => host.nowMs(), agent: () => null });
  store.watch({ topic: "stations", scope: "ws1" }, () => {});
  store.set({ topic: "stations", scope: "ws1" }, { ok: stations });
  for (const s of stations) {
    const profiles = extra.profiles?.[s.id] ?? (s.id === "office" ? OFFICE : PROFILE);
    const ov = { topic: "overview" as const, station: s.station };
    store.watch(ov, () => {});
    store.set(ov, { ok: { profiles, ...(extra.overview?.[s.id] ?? {}) } });
    const part = { topic: "stationPart" as const, scope: "ws1", station: s.station, part: "profiles" };
    store.watch(part, () => {});
    store.set(part, { ok: profiles });
  }
  const view = (): J => {
    const v = choose.compute({ topic: "newChat", scope: "ws1" });
    assert.ok(v !== undefined && "ok" in v);
    return v.ok;
  };
  return {
    choose, inner, asked, view, store,
    gen: () => store.authGen.workspaceAuthGen("ws1"),
    answers: (a: () => Effect.Effect<unknown, CoreError>) => { answer = a; },
    meanwhile: (f: () => void) => { during = f; },
    place: (station: string, key = "new:k1", of = "new") => Effect.runSyncExit(placeNew(inner, choose, "ws1", station, key, of)),
  };
}

const enforce = (decision: J) => () => Effect.succeed({ ok: true, mode: "enforce", epoch: 3, policyHash: "h", decision });
const placed = (exit: Exit.Exit<{ station: string; name: string | null }, CoreError>): string => {
  assert.ok(Exit.isSuccess(exit), String((exit as J).cause?.reasons?.[0]?.error?.message ?? (exit as J).cause?.reasons?.[0]?.defect?.stack));
  return exit.value.station;
};
const refused = (exit: Exit.Exit<unknown, CoreError>): CoreError => {
  assert.ok(Exit.isFailure(exit), "refused");
  const reason = (exit.cause as J).reasons?.[0];
  assert.equal(reason?._tag, "Fail", String(reason?.defect?.stack ?? reason?.defect));
  assert.ok(reason.error instanceof CoreError);
  return reason.error;
};

test("newChat.place asks the station shown once with the draft's key; a station from before, off and shadow keep it", () => {
  const r = rig();
  r.choose.pickNew("ws1", { autoStation: true });
  assert.equal(r.view().station.id, "mm1");
  assert.equal(placed(r.place("ws1/mm1")), "ws1/mm1", "off");
  assert.deepEqual(r.asked, [{ station: "ws1/mm1", path: "POST /scheduling/place", body: { request: { kind: "chat", workspace: "ws1", key: "new:k1", runtime: "claude", model: OPUS } } }]);
  for (const status of [404, 405, 501]) {
    r.answers(() => Effect.fail(new CoreError("station", "no route POST /scheduling/place", status)));
    assert.equal(placed(r.place("ws1/mm1")), "ws1/mm1", `a station from before (${status})`);
  }
  r.answers(() => Effect.succeed({ ok: true, mode: "shadow", epoch: 2, policyHash: "h", decision: { action: "admit_now", selected: { targetId: "mm2" } } }));
  assert.equal(placed(r.place("ws1/mm1")), "ws1/mm1", "shadow: decided, not followed");
  r.answers(enforce({ action: "admit_now", selected: { targetId: "mm1", accountId: "p1" } }));
  assert.equal(placed(r.place("ws1/mm1")), "ws1/mm1", "enforce on the station shown");
  // (a chat made by automatic assignment: the next asks to stay with it, `prefer.stickyStation`)
  r.choose.create("ws1/mm1");
  r.place("ws1/mm2", "new:k2");
  assert.equal((r.asked.at(-1)!.body as J).request.stickyStation, "mm1");
  assert.equal((r.asked.at(-1)!.body as J).request.key, "new:k2");
});

test("enforce elsewhere: placed on the policy's station in one go, made there as picked on the one shown, never its first account", () => {
  const r = rig();
  r.choose.pickNew("ws1", { autoStation: true });
  r.answers(enforce({ action: "admit_now", selected: { targetId: "office", accountId: "p1", tier: "any" } }));
  const exit = r.place("ws1/mm1");
  assert.equal(placed(exit), "ws1/office");
  assert.equal((exit as J).value.name, "Office");
  // (made there under the same key: not asked again, though off the allowlist; Opus as picked on MM1, never the
  // office's own Sonnet, nor MM1's account, which the office does not have; the tier it went on to, for the office to
  // judge its own accounts from)
  const ticket = r.choose.placedTaken("new:k1", "ws1/office", r.gen());
  assert.ok(ticket !== undefined && ticket.policy);
  r.choose.assertCreateStation("ws1/office", "new", ticket);
  const ask = r.choose.create("ws1/office", "new", ticket.carry);
  assert.deepEqual([ask.runtime, ask.model, ask.profile, ask.placedTier], ["claude", OPUS, undefined, "any"]);
  // (the policy's account, where the station has it)
  r.answers(enforce({ action: "admit_now", selected: { targetId: "office", accountId: "o1" } }));
  r.place("ws1/mm1", "new:k3");
  const k3 = r.choose.placedTaken("new:k3", "ws1/office", r.gen());
  assert.deepEqual([k3?.carry?.profile, k3?.carry?.placedTier], ["o1", undefined]);
  // (a placement is the key's alone, on that station alone)
  r.place("ws1/mm1", "new:k4");
  assert.equal(r.choose.placedTaken("new:k4", "ws1/mm2", r.gen()), undefined);
  assert.equal(r.choose.placedTaken("new:k4", "ws1/office", r.gen()), undefined, "taken once");
});

test("anything but a policy's station up places nothing", () => {
  const r = rig();
  r.choose.pickNew("ws1", { autoStation: true });
  const cases: [string, () => Effect.Effect<unknown, CoreError>, RegExp][] = [
    ["reject", enforce({ action: "reject", selected: null, candidates: [], why: "capacity" }), /capacity/],
    ["not up", enforce({ action: "admit_now", selected: { targetId: "gone-9" } }), /gone-9/],
    ["task-only", enforce({ action: "admit_now", selected: { targetId: "rig1" } }), /rig1/],
    ["queued", enforce({ action: "queue", selected: { targetId: "mm2" }, why: "cpu_slots" }), /cpu_slots/],
    ["500", () => Effect.fail(new CoreError("station", "cannot read the scheduling policy", 500)), /cannot read/],
    ["503", () => Effect.fail(new CoreError("station", "the station is busy; try again shortly", 503)), /busy/],
    ["403", () => Effect.fail(new CoreError("station", "the scheduler belongs to a workspace", 403)), /workspace/],
    ["offline", () => Effect.fail(new CoreError("mesh", "offline")), /offline/],
    ["not JSON", () => Effect.succeed("<html>"), /could not be read|无法读取/],
    ["no mode", () => Effect.succeed({ ok: true }), /could not be read|无法读取/],
    ["a mode unknown", () => Effect.succeed({ ok: true, mode: "maybe" }), /could not be read|无法读取/],
    ["not ok", () => Effect.succeed({ ok: false, mode: "enforce" }), /could not be read|无法读取/],
  ];
  for (const [name, answer, said] of cases) {
    r.answers(answer);
    assert.match(refused(r.place("ws1/mm1", `new:${name}`)).message, said, name);
    assert.equal(r.choose.placedTaken(`new:${name}`, "ws1/mm1", r.gen()), undefined, `${name}: nothing placed`);
  }
});

test("the workspace's permissions changed while it was asked: the answer dropped, nothing placed", () => {
  const r = rig();
  r.choose.pickNew("ws1", { autoStation: true });
  r.answers(enforce({ action: "admit_now", selected: { targetId: "office" } }));
  r.meanwhile(() => r.store.authGen.bumpWorkspace("ws1"));
  assert.equal(refused(r.place("ws1/mm1")).code, "auth_stale");
  assert.equal(r.choose.placedTaken("new:k1", "ws1/office", r.gen()), undefined);
});

test("no station on the allowlist: the policy is still asked, of a station up", () => {
  const r = rig([ALL[0], ALL[1]]);
  r.choose.pickNew("ws1", { autoStation: true });
  assert.equal(r.view().blocked, "auto_empty");
  r.answers(enforce({ action: "admit_now", selected: { targetId: "office" } }));
  assert.equal(placed(r.place("")), "ws1/office");
  assert.equal(r.asked[0].station, "ws1/office");
  // (no policy: as before, nowhere to make it)
  r.answers(() => Effect.succeed({ ok: true, mode: "off", epoch: 0, policyHash: "" }));
  assert.match(refused(r.place("", "new:k2")).message, /allowlist|白名单/);
});

test("a station picked by hand or a board draft's: placed where it is, nothing asked", () => {
  const r = rig();
  r.choose.pickNew("ws1", { station: "mm2" });
  assert.equal(placed(r.place("ws1/mm2")), "ws1/mm2");
  r.choose.pickNew("ws1", { autoStation: true });
  assert.equal(placed(r.place("ws1/mm1", "new:b", "board:b1")), "ws1/mm1");
  assert.equal(r.asked.length, 0);
});

test("newChat.place then newChat.create: one send made on the policy's station; create of a key never placed asks and makes it only where shown", async () => {
  const made: string[] = [];
  const two = [{ id: "p1", runtimes: ["claude"], enabled: true, models: [OPUS] }, { id: "p2", runtimes: ["claude"], enabled: true, models: [OPUS] }];
  const r = rig(ALL, (inner) => installChoose(inner), { profiles: { mm1: two } });
  const was = handlers.chatCreate;
  handlers.chatCreate = (_i, call) => Effect.sync(() => { const c = call as J; made.push(`${c.station} ${c.ask.model} ${c.ask.profile ?? "-"}`); return { key: c.key }; });
  try {
    const call = (name: string, params: J) => Effect.runPromiseExit(handlers.choose!(r.inner, { kind: "choose", name, params }, (() => {}) as J, ["c", "r"] as J, null as J));
    r.choose.pickNew("ws1", { autoStation: true });
    r.answers(enforce({ action: "admit_now", selected: { targetId: "office" } }));
    const where = await call("newChat.place", { scope: "ws1", station: "ws1/mm1", key: "new:k1" });
    assert.ok(Exit.isSuccess(where));
    assert.deepEqual(where.value, { station: "ws1/office", name: "Office" });
    assert.ok(Exit.isSuccess(await call("newChat.create", { station: "ws1/office", key: "new:k1" })));
    assert.deepEqual(made, [`ws1/office ${OPUS} -`], "made on the office, as picked on MM1");
    assert.equal(r.asked.length, 1, "asked once for the one send");
    // (a station off the allowlist, never placed there: refused at once, nothing asked)
    const before = r.asked.length;
    assert.match(refused(await call("newChat.create", { station: "ws1/office", key: "new:k0" })).message, /allowlist|白名单/);
    assert.equal(r.asked.length, before);
    // (a key never placed, the policy putting it elsewhere: nothing made, said where)
    assert.equal(refused(await call("newChat.create", { station: "ws1/mm1", key: "new:k2" })).message.includes("Office"), true);
    assert.equal(made.length, 1, "0 chatCreate");
    // (put where shown: made)
    r.answers(enforce({ action: "admit_now", selected: { targetId: "mm1" } }));
    assert.ok(Exit.isSuccess(await call("newChat.create", { station: "ws1/mm1", key: "new:k3" })));
    assert.equal(made.length, 2);
    // (a key never placed, the policy putting it here on its other account: made with that account)
    r.answers(enforce({ action: "admit_now", selected: { targetId: "mm1", accountId: "p2" } }));
    r.choose.pickNew("ws1", { profile: "p1" });
    assert.ok(Exit.isSuccess(await call("newChat.create", { station: "ws1/mm1", key: "new:k5" })));
    assert.equal(made.at(-1), `ws1/mm1 ${OPUS} p2`);
    // (picked by hand: nothing asked)
    const n = r.asked.length;
    r.choose.pickNew("ws1", { station: "mm2" });
    assert.ok(Exit.isSuccess(await call("newChat.create", { station: "ws1/mm2", key: "new:k4" })));
    assert.equal(r.asked.length, n);
  } finally {
    handlers.chatCreate = was;
  }
});

test("what is picked as it is asked is what the chat is made with, wherever it goes: the policy's account, its speed", () => {
  const two = [{ id: "p1", runtimes: ["claude"], enabled: true, models: [OPUS, SONNET] }, { id: "p2", runtimes: ["claude"], enabled: true, models: [OPUS, SONNET] }];
  const r = rig(ALL, undefined, { profiles: { mm1: two }, overview: { office: { modelSpeeds: true } } });
  r.choose.pickNew("ws1", { autoStation: true });
  r.choose.pickNew("ws1", { model: OPUS, profile: "p1" });
  // (on the station shown, the policy naming its other account: that one, never the one picked)
  r.answers(enforce({ action: "admit_now", selected: { targetId: "mm1", accountId: "p2" } }));
  assert.equal(placed(r.place("ws1/mm1")), "ws1/mm1");
  // (Sonnet picked while it was asked: the chat is made with Opus, as it was asked)
  r.choose.pickNew("ws1", { model: SONNET });
  const ticket = r.choose.placedTaken("new:k1", "ws1/mm1", r.gen());
  assert.ok(ticket !== undefined);
  const ask = r.choose.create("ws1/mm1", "new", ticket.carry);
  assert.deepEqual([ask.model, ask.profile], [OPUS, "p2"]);
  // (a speed carried is the chat's on the station it goes to, never that station's own beside it)
  const fast = r.choose.create("ws1/office", "new", { runtime: "claude", model: OPUS, speed: "fast", fast: true });
  assert.deepEqual([fast.speed, fast.fast], ["fast", true]);
});

test("a placement made under other permissions is never taken", () => {
  const r = rig();
  r.choose.pickNew("ws1", { autoStation: true });
  r.answers(enforce({ action: "admit_now", selected: { targetId: "office" } }));
  assert.equal(placed(r.place("ws1/mm1")), "ws1/office");
  r.store.authGen.bumpWorkspace("ws1");
  assert.equal(r.choose.placedTaken("new:k1", "ws1/office", r.gen()), undefined);
});

test("none on the allowlist, the workspace's policy in force: a station up that says so is shown and asked; with none in force, nothing to send as before", () => {
  const off = rig([ALL[0], ALL[1]]);
  off.choose.pickNew("ws1", { autoStation: true });
  assert.equal(off.view().blocked, "auto_empty");
  const on = rig([ALL[0], ALL[1]], undefined, { overview: { office: { schedulingEnforced: true } } });
  on.choose.pickNew("ws1", { autoStation: true });
  const v = on.view();
  assert.equal(v.station?.id, "office", JSON.stringify(v));
  assert.notEqual(v.blocked, "auto_empty");
  on.answers(enforce({ action: "admit_now", selected: { targetId: "office" } }));
  assert.equal(placed(on.place("ws1/office")), "ws1/office");
  assert.equal(on.asked[0].station, "ws1/office");
});

test("none on the allowlist, the policy in force: a station that runs the model is shown over one that runs none, and picks on the page are taken", () => {
  const empty = { id: "aa-empty", station: "ws1/aa-empty", name: "Empty", online: true, acceptAutoChats: false, overview: { counts: { running: 0 } } };
  const runs = { ...ALL[2], acceptAutoChats: false };
  const r = rig([empty, runs, ALL[1]], undefined, { profiles: { "aa-empty": [] }, overview: { "aa-empty": { schedulingEnforced: true } } });
  r.choose.pickNew("ws1", { autoStation: true });
  const v = r.view();
  assert.equal(v.station?.id, "mm1", JSON.stringify(v));
  assert.notEqual(v.blocked, "auto_empty");
  // (a pick on the page: taken, never the allowlist's refusal)
  r.choose.pickNew("ws1", { model: OPUS });
  // (asked of the station that says the policy is in force, what is picked read on the one shown)
  r.answers(enforce({ action: "admit_now", selected: { targetId: "mm1" } }));
  assert.equal(placed(r.place("ws1/mm1")), "ws1/mm1");
  assert.equal(r.asked[0].station, "ws1/aa-empty");
  assert.equal((r.asked[0].body as J).request.model, OPUS);
});

test("the preset picked as it is asked is the chat's, and a speed it did not carry is never the station's own", () => {
  const r = rig();
  const preset = (id: string) => ({ id, record: { id, home: "mm1", name: id === "alpha" ? "Alpha" : "Beta", dirs: [], instructions: "" } });
  r.choose.pickNew("ws1", { autoStation: true });
  (r.inner.data as Data).put("choice", "ws:ws1:preset", preset("alpha"), false);
  r.answers(enforce({ action: "admit_now", selected: { targetId: "office" } }));
  assert.equal(placed(r.place("ws1/mm1")), "ws1/office");
  (r.inner.data as Data).put("choice", "ws:ws1:preset", preset("beta"), false);
  const ticket = r.choose.placedTaken("new:k1", "ws1/office", r.gen());
  assert.ok(ticket !== undefined);
  const ask = r.choose.create("ws1/office", "new", ticket.carry);
  assert.equal(ask.presetCopy?.id ?? ask.preset, "alpha");
  const slow = r.choose.create("ws1/office", "new", { runtime: "claude", model: OPUS, fast: true });
  assert.equal(slow.speed, undefined);
});

test("none on the allowlist, the policy in force: a member who never picked is in automatic assignment and asks where; with none in force, not", () => {
  const office = ALL[0];
  const other = { ...ALL[2], acceptAutoChats: false };
  const on = rig([office, other], undefined, { overview: { office: { schedulingEnforced: true } } });
  const v = on.view();
  assert.deepEqual([v.autoStation, v.autoPoolCount], [true, 2], JSON.stringify(v));
  assert.equal(on.choose.autoMode("ws1"), true);
  on.answers(enforce({ action: "admit_now", selected: { targetId: "mm1" } }));
  assert.equal(placed(on.place(`ws1/${v.station.id}`)), "ws1/mm1");
  assert.equal(on.asked.length, 1);
  const off = rig([office, other]);
  const w = off.view();
  assert.deepEqual([w.autoStation, w.autoPoolCount], [false, 0], JSON.stringify(w));
});

test("cross-station placement carries Codex ultrafast without false ultrafast_unavailable and carries Claude tui without leaking target tui", () => {
  const CODEX = "gpt-5.4";
  const profiles = [
    { id: "cl", runtimes: ["claude"], enabled: true, models: [OPUS], access: { kind: "subscription" }, check: { state: "ok" } },
    { id: "cx", runtimes: ["codex"], enabled: true, models: [CODEX], fast: true, access: { kind: "subscription" }, check: { state: "ok", codexUltrafastModels: [CODEX] } },
  ];
  const ov = { modelSpeeds: true, claudeTui: true };
  const r = rig(undefined, undefined, { profiles: { mm1: profiles, office: profiles }, overview: { mm1: ov, office: ov } });
  // Target station `office` last remembered Claude + tui:true, while shown station `mm1` picks Codex + ultrafast.
  r.choose.pickNew("ws1", { station: "office", runtime: "claude", model: OPUS, tui: true });
  r.choose.pickNew("ws1", { autoStation: true });
  r.choose.pickNew("ws1", { runtime: "codex", model: CODEX, speed: "ultrafast" });
  const shown1 = r.view().station.station;
  r.answers(enforce({ action: "admit_now", selected: { targetId: "office", accountId: "cx" } }));
  assert.equal(placed(r.place(shown1)), "ws1/office");
  const ticket = r.choose.placedTaken("new:k1", "ws1/office", r.gen());
  assert.ok(ticket !== undefined);
  const ask = r.choose.create("ws1/office", "new", ticket.carry);
  assert.equal(ask.runtime, "codex");
  assert.equal(ask.model, CODEX);
  assert.equal(ask.speed, "ultrafast");
  assert.equal(ask.tui, undefined);

  // Now pick Claude + tui:true on mm1 and place onto office (which has tui:false): tui must carry.
  r.choose.pickNew("ws1", { station: "office", runtime: "claude", model: OPUS, tui: false });
  r.choose.pickNew("ws1", { autoStation: true });
  r.choose.pickNew("ws1", { runtime: "claude", model: OPUS, tui: true });
  const shown2 = r.view().station.station;
  r.answers(enforce({ action: "admit_now", selected: { targetId: "office", accountId: "cl" } }));
  assert.equal(placed(r.place(shown2, "new:k2")), "ws1/office");
  const t2 = r.choose.placedTaken("new:k2", "ws1/office", r.gen());
  assert.ok(t2 !== undefined);
  const ask2 = r.choose.create("ws1/office", "new", t2.carry);
  assert.equal(ask2.runtime, "claude");
  assert.equal(ask2.tui, true);
});
