// The choose calls and the profiles checked once a run as their station's overview
// comes in (here the sync does it, whatever is shown: rule 6).
import { Effect } from "effect";
import { Choose } from "./choose.ts";
import { placeHere, placeNew } from "./choose-place.ts";
import type { Inner } from "./core.ts";
import { handlers } from "./core/execute.ts";
import type { Call } from "./core/calls.ts";
import * as ops from "./ops.ts";
import { Priority } from "./sync/scheduler.ts";
import { asCoreError } from "./error.ts";
import { carryAll } from "./views/presets.ts";
import { stationsGuard } from "./views/lock.ts";
import { arr as arrU, get as getU } from "./util.ts";
import { ofAddress } from "./workspace.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);

export function installChoose(inner: Inner): Choose {
  const choose = new Choose({
    store: inner.store,
    data: inner.data,
    now: () => inner.host.nowMs(),
    agent: (station, key) => inner.views.agent(station, key),
    overviewUnreadable: (station) => inner.views.overviewUnreadable(station),
    othersFound: (scope, id) => inner.presets?.othersFound(scope, id),
    starsChanged: (scope) => carryAll(inner, scope, "stars"),
    guard: (scope) => stationsGuard(inner, scope),
  });
  inner.router.owners.push(choose);
  // A profile its station has not checked since it started is checked, once a run.
  const checked = new Set<string>();
  // A model borrowed from a control's panel, saved as its copy comes to the station (choose.ts `lentNow`).
  // (run as the scheduler's turn comes, not inside the write that told it)
  const lentNow = (station: string) => {
    if (!choose.lentOn(station)) return;
    const work = Effect.suspend(() =>
      Effect.forEach(
        choose.lentNow(station),
        ({ of, op }) =>
          Effect.ensuring(
            Effect.tapError(Effect.asVoid(inner.stations.perform(op, null)), () => Effect.sync(() => choose.unsaved(station, of))),
            Effect.sync(() => choose.settled(station, of)),
          ),
        { discard: true },
      ),
    );
    inner.scheduler.enqueue(station, `${station} pick.lent`, Priority.asked, work);
  };
  inner.data.onChange((topic) => {
    if (topic.topic !== "overview") return;
    const station = topic.station as string;
    lentNow(station);
    for (const p of arr(get(inner.data.get(topic), "profiles"))) {
      const id = typeof get(p, "id") === "string" ? p.id : "";
      if (id === "" || get(p, "enabled") === false || (get(p, "check") !== undefined && p.check !== null)) continue;
      const key = `${station}\u0001${id}`;
      if (checked.has(key)) continue;
      checked.add(key);
      const op = ops.request("profile.check", { station, id });
      if (op === null) continue;
      // (nobody pressed it: sent without `byPerson`, so it starts no model server)
      inner.scheduler.enqueue(station, `${station} profile.check/${id}`, Priority.background, Effect.asVoid(inner.stations.perform({ ...op, body: null }, null)));
    }
  });
  handlers.choose = (_inner, call, progress, at, ctx) => {
    const c = call as Extract<Call, { kind: "choose" }>;
    const params = c.params;
    const field = (f: string) => (typeof params[f] === "string" ? (params[f] as string) : "");
    return Effect.suspend((): Effect.Effect<unknown, import("./error.ts").CoreError> => {
      const attempt = <A>(f: () => A) => Effect.try({ try: f, catch: asCoreError });
      switch (c.name) {
        case "newChat.pick":
          return Effect.as(attempt(() => choose.pickNew(field("scope"), params)), null);
        case "newChat.place":
          // (where a new chat's first words go before anything of them does: choose-place.ts)
          // (`ahead`: as the page's first words or files are put in, before they are sent: answered null)
          return Effect.map(placeNew(inner, choose, field("scope"), field("station"), field("key"), field("of") || "new", params.ahead === true), (p) => (p === null ? null : { station: p.station, name: p.name }));
        case "newChat.migrate":
          return Effect.as(attempt(() => choose.migrate(params)), null);
        case "newChat.create":
          return Effect.gen(function* () {
            // (as picked in the new chat's control, or in a board draft's: `of`, `board:<id>`)
            const of = field("of") || "new";
            const station = field("station");
            // (by the key the page named it by as its first words were sent: the topic's `next`)
            const key = field("key");
            // (automatic assignment: made where `newChat.place` put it, else asked now and made only here: choose-place.ts)
            let placed = of === "new" && key !== "" ? choose.placedTaken(key, station, inner.store.authGen.workspaceAuthGen(ofAddress(station))) : undefined;
            yield* attempt(() => choose.assertCreateStation(station, of, placed));
            if (placed === undefined) placed = yield* placeHere(inner, choose, station, key, of);
            const ask = yield* attempt(() => choose.create(station, of, placed?.carry));
            const made = yield* handlers.chatCreate!(inner, { kind: "chatCreate", station, ask, ...(key !== "" ? { key } : {}) }, progress, at, ctx);
            choose.used(station, ask, of === "new" ? key : undefined);
            // (a draft's chat made: what was picked for it let go of with it)
            if (of !== "new") choose.set(station, of, { clear: true });
            return { station, key: get(made, "key") ?? null, runtime: ask.runtime ?? null, model: ask.model ?? null, effort: ask.effort ?? null };
          });
        case "pick.set":
          return Effect.as(attempt(() => choose.set(field("station"), field("of"), params)), null);
        case "pick.defaultTui":
          return Effect.as(attempt(() => choose.setDefaultTui(params.tui === true)), null);
        case "pick.like":
          return Effect.as(attempt(() => choose.like(field("station"), field("model"), params.liked === true)), null);
        case "pick.forget":
          return Effect.as(attempt(() => choose.forget(field("station"), params)), null);
        case "pick.repick":
          return Effect.gen(function* () {
            const [op, said] = yield* attempt(() => choose.repick(field("station"), field("of")));
            return said(yield* handlers.op!(inner, { kind: "op", op }, progress, at, ctx));
          });
        case "pick.borrow":
          return Effect.gen(function* () {
            const { op, picks } = yield* attempt(() => choose.borrow(field("station"), field("of")));
            yield* handlers.op!(inner, { kind: "op", op }, progress, at, ctx);
            choose.lent(field("station"), field("of"), picks);
            lentNow(field("station"));
            return { borrowed: true };
          });
        default:
          return Effect.gen(function* () {
            const saved = yield* attempt(() => choose.save(field("station"), field("of"), params));
            if ("done" in saved) return saved.done;
            yield* Effect.ensuring(
              Effect.tapError(handlers.op!(inner, { kind: "op", op: saved.op }, progress, at, ctx), () => Effect.sync(() => choose.unsaved(field("station"), field("of")))),
              Effect.sync(() => choose.settled(field("station"), field("of"))),
            );
            return { saved: true, ...(saved.notice !== undefined ? { notice: saved.notice } : {}) };
          });
      }
    });
  };
  return choose;
}
