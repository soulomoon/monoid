// Where the workspace's scheduler puts a new chat made by automatic assignment: `POST /scheduling/place` on a station
// of the workspace that is up, never decided by the core itself (pion/sched is the station's alone:
// pion/station-host scheduling_place.pion). The page asks `newChat.place` as its first words are sent, before anything
// of them goes anywhere, and sends its files, the chat and its first words to the one station it answers; the chat
// is made there with what was picked on the station shown. A station from before it (404, 405, 501) and a policy
// `off` or `shadow` leave the chat where it was to be made. Anything else but a policy's station that is up (a
// refusal, a station not up or task-only, an answer that is not one, a station failing, the workspace's permissions
// changed meanwhile) places nothing: nothing is made, never the policy got round. `newChat.create` of a key never
// placed asks once itself and makes the chat only where it was to be made (choose-calls.ts).
// What a station's link says of the route alone is kept (`Choose.placeRoutes`, a station's own, let go of as its link
// comes up again: `placeStationBack`): one that answered 404, 405 or 501 on its link now is a station from before, so
// a new chat sent there is made where it was to be made at once, nothing asked (the answer never read what was
// picked). The page asks ahead (`ahead`) as its first words or files are put in, of a station whose route is not
// known on its link and which does not say the policy is in force, only to learn it: its answer is dropped (a
// `shadow` station keeps one observation more a link). Every other send asks as before, a station with the route
// included. (to go with the new chat's remaking: its chat addressed by its key, its station settled after it is sent)
// pion/client-core cc_choose_place.pion is 1:1 with it.
import { Effect } from "effect";
import type { Choose, Placement, PlaceRoute } from "./choose.ts";
import type { Inner } from "./core.ts";
import { CoreError } from "./error.ts";
import { t } from "./i18n.ts";
import { StationAddr } from "./station/addr.ts";
import { get as getU, isObject } from "./util.ts";
import { ofAddress } from "./workspace.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const get = (v: unknown, k: string): J => getU(v, k);
const text = (v: J): string | null => (typeof v === "string" && v !== "" ? v : null);

/// What a station from before `/scheduling/place` answers it.
const BEFORE = [404, 405, 501];
/// What was picked on the station shown that the chat takes where the scheduler puts it.
const CARRIED = ["runtime", "model", "effort", "fast", "speed", "tui", "context"];

/// Where a new chat of scope `scope` by key `key` goes, shown on `station` ("": no station up was shown): the station it
/// is to be made on and its name. Not automatic assignment: `station` as it is, nothing asked. `ahead`: asked as the
/// page's first words or files are put in, before they are sent, to learn the route alone (null answered).
export function placeNew(inner: Inner, choose: Choose, scope: string, station: string, key: string, oName: string, ahead = false): Effect.Effect<{ station: string; name: string | null } | null, CoreError> {
  return Effect.suspend(() => {
    if (oName !== "new" || !choose.autoMode(scope)) {
      if (ahead) return Effect.succeed(null);
      if (station === "") return Effect.fail(CoreError.invalid(t("core-logic.choose.error.auto_empty")));
      return Effect.succeed({ station, name: null });
    }
    if (ahead) return Effect.as(Effect.ignore(decide(inner, choose, scope, station, key, oName, true)), null);
    return Effect.map(decide(inner, choose, scope, station, key, oName), (p) => {
      choose.place(key, p);
      return { station: p.station, name: nameOf(choose, scope, p.station) };
    });
  });
}

/// `newChat.create` of a key `newChat.place` did not place (an older page, a direct call): asked once, made only where
/// it was to be made, as placed there (undefined: not automatic assignment, nothing asked).
export function placeHere(inner: Inner, choose: Choose, station: string, key: string, oName: string): Effect.Effect<Placement | undefined, CoreError> {
  return Effect.suspend(() => {
    const scope = ofAddress(station);
    if (oName !== "new" || !choose.autoMode(scope)) return Effect.succeed(undefined);
    return Effect.flatMap(decide(inner, choose, scope, station, key, oName), (p): Effect.Effect<Placement | undefined, CoreError> =>
      p.station === station
        ? Effect.succeed(p)
        : Effect.fail(CoreError.invalid(t("core-logic.choose.error.place_elsewhere", { name: nameOf(choose, scope, p.station) ?? p.station }))));
  });
}

function nameOf(choose: Choose, scope: string, station: string): string | null {
  const s = choose.upIn(scope, station.slice(station.lastIndexOf("/") + 1));
  return typeof s?.name === "string" && s.name !== "" ? s.name : null;
}

/// Station `station`'s link come up again: what it said of the route on the one before known no more.
export function placeStationBack(choose: Choose, station: string): void {
  choose.placeRoutes.set(station, { link: (choose.placeRoutes.get(station)?.link ?? 0) + 1 });
}

function routeOf(choose: Choose, at: string): PlaceRoute {
  return choose.placeRoutes.get(at) ?? { link: 0 };
}

function decide(inner: Inner, choose: Choose, scope: string, station: string, key: string, oName: string, ahead = false): Effect.Effect<Placement, CoreError> {
  return Effect.suspend(() => {
    // (asked of the station shown where it says the policy is in force, else of one up that says so, else of the one
    // shown, else of any up; what is picked read as on the station shown)
    const shownId = station === "" ? null : station.slice(station.lastIndexOf("/") + 1);
    const shown = shownId !== null ? choose.upIn(scope, shownId) : undefined;
    const asked = (shown !== undefined && choose.enforcing(shown) ? shown : undefined) ?? choose.upIn(scope, null, true) ?? shown ?? choose.upIn(scope, null);
    if (asked === undefined) return Effect.fail(CoreError.invalid(t("core-logic.choose.error.auto_empty")));
    const at: string = asked.station;
    const route = routeOf(choose, at);
    // (asked ahead only to learn the route: of a station whose route is not known on its link nor asked ahead on it,
    // never of one saying the policy is in force, whose placement holds room for a chat not sent)
    if (ahead && (route.route !== undefined || route.ahead === true || choose.enforcing(asked))) return Effect.fail(CoreError.invalid(t("core-logic.choose.error.auto_empty")));
    if (ahead) choose.placeRoutes.set(at, { ...route, ahead: true });
    const preview = choose.preview(typeof shown?.station === "string" ? shown.station : at, oName);
    const picked = choose.pickedNow(scope);
    const sticky = choose.autoRecent(scope);
    const preset = text(get(preview, "preset")) ?? text(get(get(preview, "presetCopy"), "id"));
    const request: J = { kind: "chat", workspace: scope, ...(key !== "" ? { key } : {}) };
    for (const f of ["runtime", "model", "effort"]) if (text(get(preview, f)) !== null) request[f] = preview[f];
    if (preset !== null) request.presetId = preset;
    if (sticky !== undefined) request.stickyStation = sticky;
    const gen = inner.store.authGen.workspaceAuthGen(scope);
    const failed = (error: string) => CoreError.invalid(t("core-logic.choose.error.place_failed", { error }));
    // (a station from before on its link now: where it was to be made, nothing asked, as its 404 would say below;
    // never one saying the policy is in force, whatever it said before)
    if (!ahead && route.route === false && station !== "" && !choose.enforcing(asked)) return Effect.succeed({ station, policy: false, gen });
    const call = Effect.flatMap(
      Effect.try({ try: () => inner.stations.link(at)?.addr ?? StationAddr.parse(at), catch: (e) => (e instanceof CoreError ? e : failed(String(e))) }),
      (addr) => inner.stations.requests.call(addr, "POST", "/scheduling/place", { request }, { quiet: true }),
    );
    return Effect.flatMap(
      Effect.map(Effect.match(call, { onFailure: (e): { e: CoreError } => ({ e }), onSuccess: (answer): { answer: J } => ({ answer }) }), (got) => {
        // (what its link now says of the route, where it answered at all on the link it was asked on)
        const now = routeOf(choose, at);
        const status = "e" in got ? got.e.status : 200;
        if (now.link === route.link && status !== undefined) choose.placeRoutes.set(at, { ...now, route: !BEFORE.includes(status) });
        return got;
      }),
      (got): Effect.Effect<Placement, CoreError> => {
        // (what it was asked under gone meanwhile: its answer dropped, nothing made)
        if (inner.store.authGen.workspaceAuthGen(scope) !== gen) return Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")));
        // (where it was to be made, the allowlist checked there as before: choose.ts `assertCreateStation`)
        const before: Effect.Effect<Placement, CoreError> = station !== ""
          ? Effect.succeed({ station, policy: false, gen })
          : Effect.fail(CoreError.invalid(t("core-logic.choose.error.auto_empty")));
        if ("e" in got) return got.e.status !== undefined && BEFORE.includes(got.e.status) ? before : Effect.fail(failed(got.e.message));
        const answer = got.answer;
        const mode = get(answer, "mode");
        if (!isObject(answer) || get(answer, "ok") !== true || (mode !== "off" && mode !== "shadow" && mode !== "enforce")) {
          return Effect.fail(failed(t("core-logic.choose.error.place_unread")));
        }
        if (mode !== "enforce") return before;
        const decision = get(answer, "decision");
        const selected = get(decision, "selected");
        const target = text(get(selected, "targetId"));
        if (get(decision, "action") !== "admit_now" || target === null) {
          const why = text(get(decision, "why")) ?? text(get(decision, "action")) ?? "";
          return Effect.fail(CoreError.invalid(t("core-logic.choose.error.place_refused", { why })));
        }
        const up = choose.upIn(scope, target);
        if (up === undefined) return Effect.fail(CoreError.invalid(t("core-logic.choose.error.place_unavailable", { name: target })));
        const there: string = up.station;
        // (as picked when it was asked, wherever it goes: what is picked meanwhile changes nothing of this chat)
        const carry: J = { picked };
        for (const f of CARRIED) if (get(preview, f) !== undefined && get(preview, f) !== null) carry[f] = preview[f];
        // (the account the policy chose, where it is the station's own; else the station picks by the same policy)
        const account = text(get(selected, "accountId"));
        if (account !== null && choose.hasProfile(there, account)) carry.profile = account;
        // (the tier it went on to, which that station, seeing no other's accounts, cannot judge itself)
        const tier = text(get(selected, "tier"));
        if (tier !== null) carry.placedTier = tier;
        return Effect.succeed({ station: there, policy: true, gen, carry });
      },
    );
  });
}
