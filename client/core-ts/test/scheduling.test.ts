// The workspace's scheduling policy read, and what it would decide asked (src/scheduling.ts): the first station up that
// serves `/scheduling/*` answers, one from before is passed over, none serving them says so. Made-up stations.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Exit } from "effect";
import { CoreError } from "../src/error.ts";
import { holdLanguage } from "../src/i18n.ts";
import { Runner } from "../src/runtime.ts";
import { parseScheduling, run } from "../src/scheduling.ts";
import { callAuthTarget } from "../src/core.ts";
import { Store } from "../src/store.ts";
import { FakeHost } from "../src/testing.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;

const POLICY = {
  version: 1,
  mode: "shadow",
  pools: [{ name: "edge", members: ["edge-east-1"] }],
  rules: [{ id: "general-chat", match: { kind: "chat_placement" }, tiers: [{ name: "main", pool: "edge" }] }],
};
const STATS = { evaluated: 12, diverged: 3, lastDivergences: [{ kind: "chat", atMs: 1, actualStation: "mm1", shadowStation: "mm2", reason: "admit_now" }] };

/// A core whose stations answer as `answers` says, by station and path, in turn; what each was asked.
function rig(answers: Record<string, () => Effect.Effect<unknown, CoreError>>) {
  const host = new FakeHost();
  const store = new Store(host, new Runner(host.time.clock));
  const asked: { station: string; path: string; body: J }[] = [];
  const options: J[] = [];
  let during: () => void = () => {};
  const inner: J = {
    store,
    stations: {
      link: () => undefined,
      requests: {
        call: (addr: J, method: string, path: string, body: J, opts: J) => Effect.suspend(() => {
          const station = addr.toString();
          asked.push({ station, path: `${method} ${path}`, body });
          options.push(opts);
          during();
          const a = answers[station];
          return a ? a() : Effect.fail(new CoreError("mesh", "not reached"));
        }),
      },
    },
  };
  return {
    asked,
    options,
    meanwhile: (f: () => void) => { during = f; },
    store,
    run: (name: string, params: J) => Effect.runSyncExit(run(inner, parseScheduling(name, params)!, null)),
  };
}

const ok = (v: unknown) => () => Effect.succeed(v);
const refused = (status: number, words = "no route GET /scheduling/policy") => () => Effect.fail(new CoreError("station", words, status));
const value = (exit: Exit.Exit<unknown, CoreError>): J => {
  assert.ok(Exit.isSuccess(exit), String((exit as J).cause?.reasons?.[0]?.error?.message));
  return exit.value;
};
const failure = (exit: Exit.Exit<unknown, CoreError>): CoreError => {
  assert.ok(Exit.isFailure(exit), "failed");
  return (exit.cause as J).reasons[0].error;
};

test("scheduling.policy: the first station serving it answers, one from before passed over", () => {
  const r = rig({ "ws1/mm1": refused(404), "ws1/mm2": ok({ ok: true, epoch: 3, policyHash: "a1b2c3d4e5f6", policy: POLICY, shadowStats: STATS }) });
  const got = value(r.run("scheduling.policy", { stations: ["ws1/mm1", "ws1/mm2", "ws1/mm3"] }));
  assert.deepEqual(got, { supported: true, station: "ws1/mm2", epoch: 3, policyHash: "a1b2c3d4e5f6", policy: POLICY, defaultPolicy: null, shadowStats: STATS });
  assert.deepEqual(r.asked.map((a) => [a.station, a.path, a.body]), [["ws1/mm1", "GET /scheduling/policy", null], ["ws1/mm2", "GET /scheduling/policy", null]]);
});

test("scheduling.policy: none configured reads epoch 0 and no policy, with the default it stands by; fields not of their shape are none", () => {
  const r = rig({ "ws1/mm1": ok({ ok: true, epoch: 0, policyHash: "", policy: null, shadowStats: { evaluated: 0, diverged: 0, lastDivergences: [] } }) });
  assert.deepEqual(value(r.run("scheduling.policy", { stations: ["ws1/mm1"] })), { supported: true, station: "ws1/mm1", epoch: 0, policyHash: "", policy: null, defaultPolicy: null, shadowStats: { evaluated: 0, diverged: 0, lastDivergences: [] } });
  const def = rig({ "ws1/mm1": ok({ ok: true, epoch: 0, policyHash: "", policy: null, defaultPolicy: POLICY, shadowStats: STATS }) });
  assert.deepEqual(value(def.run("scheduling.policy", { stations: ["ws1/mm1"] })), { supported: true, station: "ws1/mm1", epoch: 0, policyHash: "", policy: null, defaultPolicy: POLICY, shadowStats: STATS });
  const odd = rig({ "ws1/mm1": ok({ ok: true, epoch: "3", policyHash: 7, policy: [], defaultPolicy: "x", shadowStats: "x" }) });
  assert.deepEqual(value(odd.run("scheduling.policy", { stations: ["ws1/mm1"] })), { supported: true, station: "ws1/mm1", epoch: 0, policyHash: "", policy: null, defaultPolicy: null, shadowStats: null });
});

test("scheduling.policy: stations all from before say it is not supported, never an error", () => {
  const r = rig({ "ws1/mm1": refused(404), "ws1/mm2": refused(405), "ws1/mm3": refused(501) });
  assert.deepEqual(value(r.run("scheduling.policy", { stations: ["ws1/mm1", "ws1/mm2", "ws1/mm3"] })), { supported: false });
  assert.equal(r.asked.length, 3);
});

test("scheduling.policy: a station failing is passed over for one serving it; failing all, the first failure", () => {
  const r = rig({ "ws1/mm2": ok({ ok: true, epoch: 1, policyHash: "h", policy: POLICY, shadowStats: STATS }) });
  assert.equal(value(r.run("scheduling.policy", { stations: ["ws1/mm1", "ws1/mm2"] })).station, "ws1/mm2", "mm1 not reached");
  const bad = rig({ "ws1/mm1": refused(500, "boom"), "ws1/mm2": refused(404) });
  const e = failure(bad.run("scheduling.policy", { stations: ["ws1/mm1", "ws1/mm2"] }));
  assert.equal(e.message, "boom");
  assert.equal(e.status, 500);
});

test("scheduling.explain: asks with the request, its decision, trace and lines; a refusal is its answer", () => {
  const decision = { action: "admit_now", selected: { targetId: "mm2", accountId: "p1", tier: "main" }, why: null };
  const trace = { matchedRuleId: "general-chat", mode: "shadow", evaluatedTiers: [{ name: "main", outcome: "matched" }] };
  const lines = ["rule general-chat (mode shadow)", "tier main: matched"];
  const r = rig({ "ws1/mm1": refused(404, "no route POST /scheduling/explain"), "ws1/mm2": ok({ ok: true, lines, decision, trace }) });
  const request = { kind: "chat_placement", runtime: "claude" };
  assert.deepEqual(value(r.run("scheduling.explain", { stations: ["ws1/mm1", "ws1/mm2"], request })), { supported: true, station: "ws1/mm2", ok: true, decision, trace, lines });
  assert.deepEqual(r.asked[1], { station: "ws1/mm2", path: "POST /scheduling/explain", body: { request } });
  // (said as a read, never waking a sleeping station; asked only while what it was asked under stands)
  assert.deepEqual(r.options[1].headers, [["stillfail-reads", "1"]]);
  assert.equal(r.options[1].wake, undefined);
  assert.equal(r.options[1].guard(), true);
  const no = rig({ "ws1/mm1": refused(400, "request.kind is chat_placement, turn_account_route or compute_task") });
  assert.deepEqual(value(no.run("scheduling.explain", { stations: ["ws1/mm1"], request: { kind: "x" } })), {
    supported: true, station: "ws1/mm1", ok: false, decision: null, trace: null, lines: [], error: "request.kind is chat_placement, turn_account_route or compute_task",
  });
  const old = rig({ "ws1/mm1": refused(404) });
  assert.deepEqual(value(old.run("scheduling.explain", { stations: ["ws1/mm1"], request })), { supported: false });
});

test("scheduling.*: an answer after the workspace's permissions moved on is dropped", () => {
  const r = rig({ "ws1/mm1": ok({ ok: true, epoch: 1, policyHash: "h", policy: POLICY, shadowStats: STATS }) });
  r.meanwhile(() => r.store.authGen.bumpWorkspace("ws1"));
  assert.equal(failure(r.run("scheduling.policy", { stations: ["ws1/mm1"] })).code, "auth_stale");
});

test("scheduling.*: what they are asked with is checked first", () => {
  for (const params of [{}, { stations: [] }, { stations: [""] }, { stations: ["ws1/mm1", "ws2/mm2"] }, { stations: "ws1/mm1" }]) {
    assert.throws(() => parseScheduling("scheduling.policy", params), (e: CoreError) => e.code === "invalid_params", JSON.stringify(params));
  }
  assert.throws(() => parseScheduling("scheduling.explain", { stations: ["ws1/mm1"] }), (e: CoreError) => e.code === "invalid_params");
  assert.equal(parseScheduling("scheduling.other", {}), null);
});

test("scheduling.*: an answer said done that is no JSON is passed over as a bad one", () => {
  const r = rig({ "ws1/mm1": () => Effect.fail(new CoreError("bad_response", "invalid reply")), "ws1/mm2": refused(404, "no route POST /scheduling/explain") });
  assert.equal(failure(r.run("scheduling.explain", { stations: ["ws1/mm1", "ws1/mm2"], request: { kind: "chat_placement" } })).code, "bad_response");
});

test("scheduling.*: asked under the workspace of its first station", () => {
  const call = { kind: "scheduling", call: parseScheduling("scheduling.explain", { stations: ["ws1/mm2", "ws1/mm1"], request: { kind: "chat_placement" } })! };
  assert.deepEqual(callAuthTarget({} as J, "c1" as J, call as J, "scheduling.explain"), { protectedWrite: false, workspace: "ws1" });
});
