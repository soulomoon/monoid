// The accounts' part of the admin API (admin/mod.rs): profiles made, edited,
// checked, signed in and deleted; allowances read and reset; sign-ins for new profiles; the automatic decisions'
// settings. Edits answer with the overview, as the Rust station's do.
import { type Request, type Answer, error, segment, ok, input, param, refusedAnswer, thrownRefusal } from "../request.ts";
import type { Route } from "../admin.ts";
import { type Accounts, Refusal } from "../../accounts/index.ts";
import { LOGIN_COMMITTING } from "../../accounts/login.ts";
import { PoolHostManaged, type Sharing } from "../../share/index.ts";
import { PoolConfigError, PoolNotKept } from "../../share/pool.ts";
import { type Viewer, managesStation } from "../../mesh/credential.ts";
import { tr, type Lang } from "../../ops/i18n.ts";
import { portableName } from "../../ops/paths.ts";
import { savePolicy } from "../../sessions/archive-policy.ts";
import { CodedRefusal } from "../../ops/notice-code.ts";

/// Who may share: a workspace manager.
function manager(viewer: Viewer, lang: Lang) {
  if (!managesStation(viewer)) throw new Refusal(403, tr(lang, "station.share.managersOnly"));
}

/// Which stations may use a share: null (every one), or station ids.
function stations(v: unknown): string[] | null {
  if (v === null || v === undefined || v === "all") return null;
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && /^[0-9a-f]{64}$/.test(x))) throw new Refusal(400, "allow must be null or station ids");
  return v as string[];
}

export type AccountsRouteDeps = {
  /// The station's accounts; none while the station starts (503).
  accounts?: Accounts;
  /// What the station shares with the workspace's other stations (share/index.ts).
  sharing?: Sharing;
  /// GET /overview's answer for the request's viewer, in its language: what edits answer with.
  overview(r: Request): Promise<unknown> | unknown;
  /// Where a joined workspace's archive policy is kept (one each), and the review of the done
  /// chats asked again once it changed. The home workspace's is the accounts'.
  policies?: { store: Parameters<typeof savePolicy>[0]; review(): void };
};


/// The key a write is asked under, when it has a usable one.
const idempotencyKey = (r: Request): string | undefined => {
  const found = Object.entries(r.headers).find(([k]) => k.toLowerCase() === "idempotency-key")?.[1];
  return found !== undefined && found !== "" && found.length <= 200 ? found : undefined;
};


export const routes = ({ accounts, sharing, overview, policies }: AccountsRouteDeps): Route[] => {
  /// Answered by the accounts, their refusals as `{error}` with their status; 503 while there are none.
  const answer = async (f: (a: Accounts) => Promise<Answer> | Answer): Promise<Answer> => {
    if (accounts === undefined) return error(503, "station starting");
    try {
      return await f(accounts);
    } catch (e) {
      if (e instanceof Refusal) return refusedAnswer(e);
      return error(500, (e as Error)?.message ?? String(e));
    }
  };
  const view = async (r: Request) => overview(r);
  /// The archive policy of the joined workspace the viewer is in, changed by one of its owners or admins.
  const joinedPolicy = (r: Request) => {
    if (r.viewer.role !== "owner" && r.viewer.role !== "admin") throw new Refusal(403, tr(r.lang, "station.decisions.managersOnlyPolicy"));
    if (policies === undefined) throw new Refusal(503, "station starting");
    let changed: string | null;
    try {
      changed = savePolicy(policies.store, input(r), { kind: "person", email: r.viewer.email, name: r.viewer.name || null }, r.viewer.workspace, r.lang);
    } catch (e) {
      if (e instanceof Refusal) throw e;
      throw new Refusal(400, (e as Error).message);
    }
    if (changed !== null) policies.review();
  };
  // The station's accounts are every workspace's it is in alike; the archive policy is each
  // workspace's own.
  const route = (method: string, pattern: RegExp, handle: (r: Request, args: string[]) => Promise<Answer>): Route => ({ method, pattern, handle });

  return [
    // A profile on the machine's own login.
    route("POST", /^\/profiles\/machine$/, (r) =>
      answer(async (a) => {
        const id = await a.newMachineProfile(input(r), r.viewer, r.lang);
        return ok({ id, overview: await view(r) });
      }),
    ),
    // A Claude subscription made of a token `claude setup-token` made, once Anthropic takes it (accounts/claude-token.ts).
    route("POST", /^\/profiles\/claude-token$/, (r) =>
      answer(async (a) => {
        const id = await a.newClaudeTokenProfile(input(r), r.viewer, r.lang);
        return ok({ id, overview: await view(r) });
      }),
    ),
    // A keyed profile, made once its key works.
    route("POST", /^\/profiles$/, (r) =>
      answer(async (a) => {
        const id = await a.newKeyedProfile(input(r), r.viewer, r.lang);
        return ok({ id, overview: await view(r) });
      }),
    ),
    // A sign-in that makes a profile once it succeeds.
    route("POST", /^\/logins$/, (r) => answer(async (a) => ok(await a.newLogin(input(r), r.viewer, r.lang)))),
    route("PUT", /^\/*automatic-decisions\/*$/, (r) =>
      answer(async (a) => {
        await a.putAutomaticDecisions(input(r), r.viewer, r.lang);
        return ok(await view(r));
      }),
    ),
    route("PUT", /^\/*archiving\/*$/, (r) =>
      answer(async (a) => {
        await a.putArchiving(input(r), r.viewer, r.lang);
        return ok(await view(r));
      }),
    ),
    route("PUT", /^\/*auto-chats\/*$/, (r) =>
      answer(async (a) => {
        await a.putAutoChats(input(r), r.viewer, r.lang);
        return ok(await view(r));
      }),
    ),
    route("PUT", /^\/*runtimes\/*$/, (r) =>
      answer(async (a) => {
        await a.putDisabledRuntimes(input(r), r.viewer, r.lang);
        return ok(await view(r));
      }),
    ),
    route("PUT", /^\/*automatic-decisions\/+policy\/*$/, (r) =>
      answer(async (a) => {
        if (r.viewer.home === false) joinedPolicy(r);
        else a.putArchivePolicy(input(r), r.viewer, r.lang);
        return ok(await view(r));
      }),
    ),
    route("POST", /^\/*automatic-decisions\/+review\/*$/, (r) =>
      answer(async (a) => {
        const queued = await a.reviewUndecided(r.viewer, r.lang);
        return ok({ queued, overview: await view(r) });
      }),
    ),
    route("POST", /^\/*automatic-decisions\/+refresh\/*$/, (r) =>
      answer(async (a) => {
        await a.refreshDecisionModels(r.viewer, r.lang);
        return ok(await view(r));
      }),
    ),
    route("PUT", /^\/*profiles\/+priorities\/*$/, (r) =>
      answer(async (a) => {
        await a.putPriorities(input(r).priorities, r.viewer, r.lang);
        return ok(await view(r));
      }),
    ),
    route("PUT", /^\/*profiles\/+([^/]+)\/*$/, (r, [id]) =>
      answer(async (a) => {
        const profile = segment(id!);
        const body = input(r);
        await a.putProfile(profile, body, r.viewer, r.lang);
        const answered = ok(await view(r));
        // Its new state is reported once known (skip external check when only priority changed, or when only
        // only model enablement changed on a profile with no decision capability to re-probe).
        const keys = Object.keys(body);
        const onlyScopeOrPriority =
          keys.length > 0 &&
          keys.every((k) => k === "priority" || k === "withheld" || k === "workspaces" || k === "contextDefault" || ((["disabledModels", "enableModels", "disableModels", "modelPolicy", "allowedModels", "expectedPolicy"].includes(k)) && !a.hasDecisionCapability(profile)));
        const skipCheck = onlyScopeOrPriority || a.profiles().find((p) => p.id === profile)?.enabled === false;
        if (!skipCheck) void a.check(profile).catch(() => {});
        return answered;
      }),
    ),
    route("DELETE", /^\/*profiles\/+([^/]+)\/*$/, (r, [id]) =>
      answer(async (a) => {
        await a.deleteProfile(segment(id!), r.viewer, r.lang);
        return ok(await view(r));
      }),
    ),
    // Each account's last hours, as the Profile overview draws them (accounts/pace.ts): read off the main thread when
    // the station's readers are wired, else synchronously from the store.
    route("GET", /^\/*profiles\/+pace\/*$/, (r) =>
      answer(async (a) => {
        const res = await a.paceHttpResponseAsync(r.viewer, r.headers, {
          v: param(r, "v"),
          sinceRev: param(r, "sinceRev"),
          compact: param(r, "compact"),
          fromHour: param(r, "fromHour"),
          sinceHour: param(r, "sinceHour"),
          sinceQuarter: param(r, "sinceQuarter"),
          prefix: param(r, "prefix"),
        });
        if (res.status === 304) return { status: 304, headers: { "cache-control": "no-store", ...res.headers }, body: Buffer.alloc(0) };
        const out = ok(res.body, res.status);
        return { ...out, headers: { ...out.headers, ...res.headers } };
      }),
    ),
    route("POST", /^\/*profiles\/+([^/]+)\/+check(?:\/.*)?$/, (r, [id]) => answer(async (a) => ok(await a.askedCheck(segment(id!), r.lang, input(r).byPerson === true, undefined, r.viewer)))),
    route("GET", /^\/*profiles\/+([^/]+)\/+fusion(?:\/.*)?$/, (_r, [id]) => answer((a) => ok({ fusion: a.fusionView(segment(id!)) }))),
    route("POST", /^\/*profiles\/+([^/]+)\/+reset-quota(?:\/.*)?$/, (r, [id]) =>
      answer(async (a) => {
        const key = idempotencyKey(r);
        if (key === undefined) throw new Refusal(400, "reset requires an idempotency key");
        // Which kind of the allowance's resets (`{reset}`), when it lists kinds.
        let kind: string | null = null;
        try {
          const said = JSON.parse(r.body.toString("utf8") || "null")?.reset;
          kind = typeof said === "string" && /^[a-z]{1,20}$/.test(said) ? said : null;
        } catch {}
        return ok(await a.resetQuota(segment(id!), key, r.lang, kind));
      }),
    ),
    route("POST", /^\/*profiles\/+([^/]+)\/+quota(?:\/.*)?$/, (r, [id]) => answer(async (a) => ok(await a.askedQuota(segment(id!))))),
    route("GET", /^\/*profiles\/+([^/]+)\/+login(?:\/.*)?$/, (r, [id]) =>
      answer((a) => {
        const profile = known(a, segment(id!));
        return ok({ job: a.memberJob(profile) });
      }),
    ),
    route("DELETE", /^\/*profiles\/+([^/]+)\/+login(?:\/.*)?$/, (r, [id]) =>
      answer((a) => {
        const profile = known(a, segment(id!));
        // (the pool's console's sign-in is none of a member's: never cancelled from here)
        if (a.memberJob(profile) !== null) a.logins.cancel(profile);
        return ok({ job: a.memberJob(profile) });
      }),
    ),
    route("POST", /^\/*profiles\/+([^/]+)\/+login(?:\/.*)?$/, (r, [id]) => answer(async (a) => ok({ job: await a.startLogin(segment(id!), r.viewer, r.lang) }))),
    // Signed in anew by a token `claude setup-token` made, once Anthropic takes it (accounts/claude-token.ts).
    route("POST", /^\/*profiles\/+([^/]+)\/+login-token\/*$/, (r, [id]) =>
      answer(async (a) => {
        const profile = segment(id!);
        await a.giveClaudeTokenTo(profile, input(r), r.viewer, r.lang);
        return ok({ id: profile, overview: await view(r) });
      }),
    ),
    route("POST", /^\/*profiles\/+([^/]+)\/+login-code(?:\/.*)?$/, (r, [id]) =>
      answer(async (a) => {
        const i = input(r);
        const code = i.code === undefined || i.code === null ? "" : typeof i.code === "string" ? i.code : JSON.stringify(i.code);
        if (a.memberJob(segment(id!)) === null) throw new Refusal(400, tr(r.lang, "station.login.notWaitingForCode"));
        try {
          return ok({ job: await a.logins.submitCode(segment(id!), code, r.lang) });
        } catch (e) {
          throw new Refusal(400, (e as Error).message);
        }
      }),
    ),
    // Shared with the workspace's other stations (on, and which may use it, of those it chose from), or no longer; moved
    // to another station (any profile of this station's own, shared or not: share/index.ts moveProfile).
    route("POST", /^\/*profiles\/+([^/]+)\/+share\/*$/, (r, [id]) =>
      answer(async () => {
        if (!sharing) return error(503, "station starting");
        manager(r.viewer, r.lang);
        const body = input(r);
        // `among`: the stations the page chose from (a workspace's): only theirs change (share/index.ts shareProfile).
        // `allowAuto`: who may use it follows the workspace's whitelist (neither `allow` nor `among` read then).
        const auto = body.on !== false && body.allowAuto === true;
        const among = auto || body.among === undefined || body.among === null ? null : stations(body.among);
        try {
          await sharing.shareProfile(segment(id!), body.on !== false, auto ? null : stations(body.allow), among, r.viewer.email, auto);
        } catch (e) {
          throw thrownRefusal(e, 409);
        }
        return ok(await view(r));
      }),
    ),
    route("POST", /^\/*profiles\/+([^/]+)\/+move\/*$/, (r, [id]) =>
      answer(async () => {
        if (!sharing) return error(503, "station starting");
        manager(r.viewer, r.lang);
        const to = input(r).station;
        if (typeof to !== "string" || !/^[0-9a-f]{64}$/.test(to)) throw new Refusal(400, "station must be a station id");
        let moved: { id: string };
        try {
          moved = await sharing.moveProfile(segment(id!), to, r.lang);
        } catch (e) {
          throw new Refusal(409, (e as Error).message);
        }
        // (the overview as every profile write answers it, and the id the account has where it went: it keeps its own
        // there where that is free; the app's page of it follows it there by this, an older app reads the rest)
        return ok({ ...((await view(r)) as Record<string, unknown>), movedId: moved.id });
      }),
    ),
    route("POST", /^\/*skills\/+([^/]+)\/+share\/*$/, (r, [name]) =>
      answer(async () => {
        if (!sharing) return error(503, "station starting");
        manager(r.viewer, r.lang);
        const body = input(r);
        const skill = segment(name!);
        if (!portableName(skill)) throw new Refusal(400, tr(r.lang, "station.share.skillName"));
        try {
          await sharing.shareSkill(skill, body.on !== false, stations(body.allow));
        } catch (e) {
          // (preserve the code of a categorized refusal while returning this route's 409 status)
          return error(409, (e as Error).message, e instanceof CodedRefusal ? e.errorCode : undefined);
        }
        return ok({});
      }),
    ),
    // The account pools of other workspaces the viewer's workspace takes leases from (share/pool.ts), by its managers:
    // listed, added (`source: "member"`), and no longer taken, what one lent taken away at once. One the machine's own
    // agent keeps (`source: "local"`) is changed only on the local status socket (409 here).
    route("GET", /^\/*pool\/+hosts\/*$/, (r) =>
      answer(async () => {
        if (!sharing) return error(503, "station starting");
        manager(r.viewer, r.lang);
        return ok({ hosts: sharing.poolHosts(r.viewer.workspace) });
      }),
    ),
    route("PUT", /^\/*pool\/+hosts\/*$/, (r) =>
      answer(async () => {
        if (!sharing) return error(503, "station starting");
        manager(r.viewer, r.lang);
        const i = input(r);
        try {
          return ok({ hosts: await sharing.putPoolHost(r.viewer.workspace, { station: i.station, workspace: i.workspace, name: i.name }) });
        } catch (e) {
          if (e instanceof PoolHostManaged) return error(409, e.message);
          if (e instanceof PoolNotKept) return error(500, e.message);
          if (e instanceof PoolConfigError) return error(400, e.message);
          throw e;
        }
      }),
    ),
    route("DELETE", /^\/*pool\/+hosts\/+([0-9a-f]{64})\/*$/, (r, [station]) =>
      answer(async () => {
        if (!sharing) return error(503, "station starting");
        manager(r.viewer, r.lang);
        try {
          return ok({ hosts: await sharing.deletePoolHost(r.viewer.workspace, station!) });
        } catch (e) {
          if (e instanceof PoolHostManaged) return error(409, e.message);
          if (e instanceof PoolNotKept) return error(500, e.message);
          throw e;
        }
      }),
    ),
    // A sign-in for a new profile: dropped, or given its code. Any other id is no route.
    route("DELETE", /^\/*logins\/+([^/]+)\/*$/, (r, [id]) =>
      answer(async (a) => {
        const login = segment(id!);
        if (!a.hasPending(login) || a.memberJob(login) === null) return noRoute(r);
        // (one making its profile now ends as that does)
        if (!(await a.dropLogin(login))) throw new Refusal(409, LOGIN_COMMITTING);
        return ok({ ok: true });
      }),
    ),
    route("POST", /^\/*logins\/+([^/]+)\/+code(?:\/.*)?$/, (r, [id]) =>
      answer(async (a) => {
        const login = segment(id!);
        if (!a.hasPending(login) || a.memberJob(login) === null) return noRoute(r);
        const i = input(r);
        const code = i.code === undefined || i.code === null ? "" : typeof i.code === "string" ? i.code : JSON.stringify(i.code);
        try {
          return ok({ job: await a.logins.submitCode(login, code, r.lang) });
        } catch (e) {
          throw new Refusal(400, (e as Error).message);
        }
      }),
    ),
  ];
};

/// The profile's id, when there is such a profile (404 when not).
function known(a: Accounts, id: string): string {
  if (!a.profiles().some((p) => p.id === id)) throw new Refusal(404, `unknown profile ${id}`);
  return id;
}

const noRoute = (r: Request) => error(404, `no route ${r.method} ${r.path}`);
