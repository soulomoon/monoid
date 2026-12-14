// A chat deleted with the sub-chats it leads (src/session-delete.ts): the preview walks the stations from the chat's own
// (`POST /sessions/subchats`, a read), separating `asked` and `emitted`, sharing depth/hop/node budgets, splitting
// remote batch 404s, and flagging an outdated root station; deleting reconciles every requested target and keeps root
// whenever preview had blockers or any target was not acknowledged. Made-up stations.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect, Exit } from "effect";
import { CoreError } from "../src/error.ts";
import { holdLanguage } from "../src/i18n.ts";
import { Runner } from "../src/runtime.ts";
import { cascade, DEPTH_MOST, HOPS_MOST, parseSessionDelete, preview } from "../src/session-delete.ts";
import { callAuthTarget } from "../src/core.ts";
import { parseCall } from "../src/core/calls.ts";
import { Store } from "../src/store.ts";
import { FakeHost } from "../src/testing.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;

type Answer = (body: J) => Effect.Effect<unknown, CoreError>;

/// A core whose stations answer as `reads` (`/sessions/subchats`) and `writes` (`/sessions/delete`, the plain delete)
/// say, by station; what each was asked.
function rig(reads: Record<string, Answer>, writes: Record<string, Answer> = {}) {
  const host = new FakeHost();
  const store = new Store(host, new Runner(host.time.clock));
  const asked: { station: string; path: string; body: J; opts?: J }[] = [];
  let during: () => void = () => {};
  const inner: J = {
    store,
    stations: {
      link: () => undefined,
      requests: {
        call: (addr: J, method: string, path: string, body: J, opts: J) => Effect.suspend(() => {
          const station = addr.toString();
          asked.push({ station, path: `${method} ${path}`, body, opts });
          during();
          const a = reads[station];
          return a ? a(body) : Effect.fail(new CoreError("mesh", "not reached"));
        }),
      },
      perform: (op: J) => Effect.suspend(() => {
        const station = op.target.station;
        asked.push({ station, path: `${op.method} ${op.path}`, body: op.body });
        assert.deepEqual(op.effect, op.method === "DELETE" ? { kind: "session", key: decodeURIComponent(op.path.split("/").pop()) } : { kind: "session", key: null });
        const a = writes[station];
        return a ? a(op.body) : Effect.fail(new CoreError("mesh", "not reached"));
      }),
    },
  };
  return {
    asked,
    store,
    meanwhile: (f: () => void) => { during = f; },
    preview: (station: string, key: string) => Effect.runSyncExit(preview(inner, station, key, null)),
    cascade: (params: J) => Effect.runSyncExit(cascade(inner, parseSessionDelete("session.delete", { cascade: true, ...params }) as J, null)),
  };
}

const items = (...xs: J[]) => () => Effect.succeed({ items: xs });
const ok = (v: unknown): Answer => () => Effect.succeed(v);
const refused = (status: number, words = "no route POST /sessions/subchats"): Answer => () => Effect.fail(new CoreError("station", words, status));
const value = (exit: Exit.Exit<unknown, CoreError>): J => {
  assert.ok(Exit.isSuccess(exit), String((exit as J).cause?.reasons?.[0]?.error?.message));
  return exit.value;
};
const failure = (exit: Exit.Exit<unknown, CoreError>): CoreError => {
  assert.ok(Exit.isFailure(exit), "failed");
  return (exit.cause as J).reasons[0].error;
};
const NONE = {
  remoteCount: 0, runningCount: 0, unarchivedCount: 0, protectedCount: 0,
  independentCount: 0, unreachableCount: 0, outdatedCount: 0, truncatedCount: 0, rootOutdated: false,
};

test("session.deletePreview: one station's sub-chats, leaves first, with metadata preserved", () => {
  const t1 = { key: "k2", expectedParentStation: "", expectedParent: "k1", createdAt: 100 };
  const r = rig({ "ws1/a": items({ root: "k", deletable: [t1, "k1"], runningCount: 1, unarchivedCount: 2, protected: { held: 1, moving: 0 }, independentCount: 1, remote: [] }) });
  assert.deepEqual(value(r.preview("ws1/a", "k")), {
    station: "ws1/a", key: "k", targets: [{ station: "ws1/a", keys: [t1, "k1"], hop: 0 }], deletableCount: 2,
    ...NONE, runningCount: 1, unarchivedCount: 2, protectedCount: 1, independentCount: 1,
  });
  assert.deepEqual(r.asked.map((a) => [a.station, a.path, a.body]), [["ws1/a", "POST /sessions/subchats", { keys: ["k"], maxDepth: 16, maxNodes: 512 }]]);
  assert.deepEqual(r.asked[0]!.opts.headers, [["stillfail-reads", "1"]]);
  assert.equal(r.asked[0]!.opts.guard(), true);
});

test("session.deletePreview: hop > 0 sends subchats: true and consumes item.deletable directly without unconditional root push", () => {
  const r = rig({
    "ws1/a": items({ root: "k", deletable: ["k1"], remote: [{ station: "b", session: "s1" }, { station: "c", session: "s2" }, { station: "b", session: "s1" }] }),
    // b returns s1c and s1 in deletable (and points back to a/k1 which is already emitted, and a/k9 which is new)
    "ws1/b": items({ root: "s1", deletable: ["s1c", { key: "s1", expectedParentStation: "a", expectedParent: "k", createdAt: 42 }], runningCount: 1, remote: [{ station: "a", session: "k1" }, { station: "a", session: "k9" }] }),
    // c says s2 is protected (not in deletable!) — client must NOT unconditionally push s2
    "ws1/c": items({ root: "s2", deletable: [], protected: { held: 1, moving: 0 } }),
  });
  r.asked.length = 0;
  const got = value(r.preview("ws1/a", "k"));
  assert.equal(r.asked[1]!.body.subchats, true);
  assert.equal(r.asked[2]!.body.subchats, true);
  assert.deepEqual(got.targets, [
    { station: "ws1/b", keys: ["s1c", { key: "s1", expectedParentStation: "a", expectedParent: "k", createdAt: 42 }], hop: 1 },
    { station: "ws1/a", keys: ["k1"], hop: 0 },
  ]);
  assert.equal(got.deletableCount, 3);
  assert.equal(got.remoteCount, 2);
  assert.equal(got.runningCount, 1);
  assert.equal(got.protectedCount, 1);
});

test("session.deletePreview: batch 404 on remote station splits per key so surviving sibling is not lost", () => {
  const r = rig({
    "ws1/a": items({ root: "k", deletable: [], remote: [{ station: "b", session: "gone" }, { station: "b", session: "alive" }] }),
    "ws1/b": (body: J) => {
      if (body.keys.length > 1) return refused(404, "unknown session gone")(body);
      if (body.keys[0] === "gone") return refused(404, "unknown session gone")(body);
      return Effect.succeed({ items: [{ root: "alive", deletable: ["alive"] }] });
    },
  });
  const got = value(r.preview("ws1/a", "k"));
  assert.deepEqual(got.targets, [{ station: "ws1/b", keys: ["alive"], hop: 1 }, { station: "ws1/a", keys: [], hop: 0 }]);
  assert.equal(got.deletableCount, 1);
  assert.equal(got.unreachableCount, 0);
});

test("session.deletePreview: old root station sets rootOutdated: true with outdatedCount: 0; offline root fails", () => {
  const old = rig({ "ws1/a": refused(404) });
  assert.deepEqual(value(old.preview("ws1/a", "k")), {
    station: "ws1/a", key: "k", targets: [{ station: "ws1/a", keys: [], hop: 0 }], deletableCount: 0,
    ...NONE, rootOutdated: true,
  });
  const away = rig({});
  assert.equal(failure(away.preview("ws1/a", "k")).code, "mesh");
});

test("session.deletePreview: hop and depth limits count truncatedCount", () => {
  const chain: Record<string, Answer> = {};
  for (let i = 0; i <= HOPS_MOST + 2; i++) {
    chain[`ws1/s${i}`] = items({ root: `k${i}`, deletable: i === 0 ? [] : [`k${i}`], remote: [{ station: `s${i + 1}`, session: `k${i + 1}` }] });
  }
  const r = rig(chain);
  const got = value(r.preview("ws1/s0", "k0"));
  assert.equal(r.asked.length, HOPS_MOST + 1);
  assert.equal(got.deletableCount, HOPS_MOST);
  assert.equal(got.truncatedCount, 1);
  // depth limit
  const deep = rig({
    "ws1/a": items({ root: "k", deletable: [], remote: [{ station: "b", session: "s1", depth: DEPTH_MOST }] }),
  });
  const dg = value(deep.preview("ws1/a", "k"));
  assert.equal(dg.truncatedCount, 1);
  assert.equal(deep.asked.length, 1);
});

test("session.deletePreview: an answer after the workspace's permissions moved on is dropped", () => {
  const r = rig({ "ws1/a": items({ root: "k", deletable: ["k1"] }) });
  r.meanwhile(() => r.store.authGen.bumpWorkspace("ws1"));
  assert.equal(failure(r.preview("ws1/a", "k")).code, "auth_stale");
});

test("session.delete cascade: the other stations first, the chat's own last with the chat", () => {
  const r = rig({}, {
    "ws1/b": ok({ ok: true, deleted: ["s1c", "s1"], skipped: [], rootKept: false }),
    "ws1/a": ok({ ok: true, deleted: ["k1", "k"], skipped: [], rootKept: false }),
  });
  const got = value(r.cascade({ station: "ws1/a", key: "k", targets: [{ station: "ws1/b", keys: ["s1c", "s1"] }, { station: "ws1/a", keys: ["k1"] }] }));
  assert.deepEqual(got, { deleted: 3, rootKept: false });
  assert.deepEqual(r.asked.map((a) => [a.station, a.path, a.body]), [
    ["ws1/b", "POST /sessions/delete", { subchats: ["s1c", "s1"] }],
    ["ws1/a", "POST /sessions/delete", { root: "k", subchats: ["k1"] }],
  ]);
});

test("session.delete cascade: keptByPreview sends root with keepRoot: true even when all targets succeed", () => {
  const r = rig({}, {
    "ws1/b": ok({ ok: true, deleted: ["s1"], skipped: [], rootKept: false }),
    "ws1/a": ok({ ok: true, deleted: ["k1"], skipped: [], rootKept: true }),
  });
  const e = failure(r.cascade({
    station: "ws1/a", key: "k", keptByPreview: true,
    targets: [{ station: "ws1/b", keys: ["s1"], hop: 1 }, { station: "ws1/a", keys: ["k1"], hop: 0 }],
  }));
  assert.equal(e.code, "cascade_kept");
  assert.deepEqual(r.asked.at(-1)!.body, { root: "k", keepRoot: true, subchats: ["k1"] });
});

test("session.delete cascade: missing target in response deleted list counts as left and keeps root with keepRoot: true", () => {
  const r = rig({}, {
    // s1 silently omitted from deleted despite empty skipped
    "ws1/b": ok({ ok: true, deleted: ["s1c"], skipped: [], rootKept: false }),
    "ws1/a": ok({ ok: true, deleted: ["k1"], skipped: [], rootKept: true }),
  });
  const e = failure(r.cascade({
    station: "ws1/a", key: "k",
    targets: [{ station: "ws1/b", keys: ["s1c", "s1"], hop: 1 }, { station: "ws1/a", keys: ["k1"], hop: 0 }],
  }));
  assert.equal(e.code, "cascade_kept");
  assert.deepEqual(r.asked.at(-1)!.body, { root: "k", keepRoot: true, subchats: ["k1"] });
});

test("session.deletePreview + cascade: multi-hop boomerang st1 -> st2 -> st1 runs reverse hop waves", () => {
  const r = rig(
    {
      "ws1/a": (body: J) => {
        if (body.subchats === true) {
          return Effect.succeed({ items: [{ root: "c", deletable: [{ key: "c", expectedParentStation: "b", expectedParent: "b1", createdAt: 30 }], remote: [] }] });
        }
        return Effect.succeed({ items: [{ root: "k", deletable: ["a1"], remote: [{ station: "b", session: "b1", depth: 1 }] }] });
      },
      "ws1/b": items({ root: "b1", deletable: [{ key: "b1", expectedParentStation: "a", expectedParent: "k", createdAt: 20 }], remote: [{ station: "a", session: "c", depth: 1 }] }),
    },
    {
      "ws1/a": (body: J) => Effect.succeed({ ok: true, deleted: [...body.subchats.map((x: J) => (typeof x === "string" ? x : x.key)), ...(body.root && !body.keepRoot ? [body.root] : [])], skipped: [], rootKept: body.keepRoot === true }),
      "ws1/b": (body: J) => Effect.succeed({ ok: true, deleted: body.subchats.map((x: J) => (typeof x === "string" ? x : x.key)), skipped: [], rootKept: false }),
    },
  );
  const plan = value(r.preview("ws1/a", "k"));
  assert.deepEqual(plan.targets, [
    { station: "ws1/a", hop: 2, keys: [{ key: "c", expectedParentStation: "b", expectedParent: "b1", createdAt: 30 }] },
    { station: "ws1/b", hop: 1, keys: [{ key: "b1", expectedParentStation: "a", expectedParent: "k", createdAt: 20 }] },
    { station: "ws1/a", hop: 0, keys: ["a1"] },
  ]);
  r.asked.length = 0;
  const done = value(r.cascade({ station: "ws1/a", key: "k", targets: plan.targets }));
  assert.deepEqual(done, { deleted: 3, rootKept: false });
  assert.deepEqual(r.asked.map((a) => [a.station, a.body]), [
    ["ws1/a", { subchats: [{ key: "c", expectedParentStation: "b", expectedParent: "b1", createdAt: 30 }] }],
    ["ws1/b", { subchats: [{ key: "b1", expectedParentStation: "a", expectedParent: "k", createdAt: 20 }] }],
    ["ws1/a", { root: "k", subchats: ["a1"] }],
  ]);
});

test("session.delete cascade: the chat's own station from before the route, nothing of its own: deleted alone as ever", () => {
  const r = rig({}, { "ws1/a": (body: J) => (body === null ? Effect.succeed({ ok: true }) : refused(404, "no route POST /sessions/delete")(body)) });
  assert.deepEqual(value(r.cascade({ station: "ws1/a", key: "k/1", targets: [{ station: "ws1/a", keys: [] }] })), { deleted: 0, rootKept: false });
  assert.deepEqual(r.asked.map((a) => a.path), ["POST /sessions/delete", "DELETE /sessions/k%2F1"]);
});

test("session.delete cascade: with no targets, the preview read first and keptByPreview inferred from blockers", () => {
  const r = rig(
    { "ws1/a": items({ root: "k", deletable: ["k1"], protected: { held: 1, moving: 0 } }) },
    { "ws1/a": ok({ ok: true, deleted: ["k1"], skipped: [], rootKept: true }) },
  );
  const e = failure(r.cascade({ station: "ws1/a", key: "k" }));
  assert.equal(e.code, "cascade_kept");
  assert.deepEqual(r.asked.at(-1)!.body, { root: "k", keepRoot: true, subchats: ["k1"] });
});

test("session.delete: without cascade it is the one DELETE as ever; with it, a call of its own, a write of the chat's workspace", () => {
  assert.equal(parseSessionDelete("session.delete", { station: "ws1/a", key: "k" }), null);
  assert.deepEqual((parseCall("session.delete", { station: "ws1/a", key: "k" }) as J).op, {
    target: { station: "ws1/a" }, method: "DELETE", path: "/sessions/k", body: null, fallback: null, effect: { kind: "session", key: "k" },
  });
  const c = parseCall("session.delete", { station: "ws1/a", key: "k", cascade: true }) as J;
  assert.equal(c.kind, "sessionDelete");
  assert.deepEqual(callAuthTarget({} as J, "c1" as J, c, "session.delete"), { protectedWrite: true, workspace: "ws1" });
  const p = parseCall("session.deletePreview", { station: "ws1/a", key: "k" }) as J;
  assert.deepEqual(callAuthTarget({} as J, "c1" as J, p, "session.deletePreview"), { protectedWrite: false, workspace: "ws1" });
  for (const params of [{}, { station: "ws1/a" }, { key: "k" }, { station: "ws1/a", key: "k", cascade: true, targets: "x" }, { station: "ws1/a", key: "k", cascade: true, targets: [{ station: "ws2/b", keys: ["x"] }] }, { station: "ws1/a", key: "k", cascade: true, targets: [{ station: "ws1/b", keys: [1] }] }]) {
    assert.throws(() => parseSessionDelete(Object.keys(params).includes("cascade") ? "session.delete" : "session.deletePreview", params), (e: CoreError) => e.code === "invalid_params", JSON.stringify(params));
  }
});
