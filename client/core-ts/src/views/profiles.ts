// The workspace's profiles in one list (the `profiles` view), grouped by the kind of account
// (Claude's subscriptions, ChatGPT's, SuperGrok's, Cursor's, Devin's, keys), one row an account: the same
// subscription (by its runtime and the address signed in) or the same key (by its provider and key), whether shared
// between stations or signed in on several of them each, is one row; its stations are its members, each with what it
// is there (the one that has it and lends it, one borrowing it, one signed in on its own). Made from what the stations'
// overviews say as they come in: a station not read yet adds its own later.
import { t } from "../i18n.ts";
import { waitNote } from "../looks.ts";
import * as model from "../shapes/model.ts";
import { find as provider } from "../shapes/providers.ts";
import { profileServes } from "./profile-scope.ts";

type J = any;

const isObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
const KEYED = new Set(["opencode-go", "anthropic-api", "api-provider"]);

/// A station of the workspace as the entries name it: `acceptAutoChats`, `tasksOnly` whether it is on the workspace's
/// whitelist (a share following it reaches it); `unprotected` / `tooOld` when safe mode blocks sharing with it.
export type ShareStation = {
  id: string;
  station: string;
  name: string;
  online: boolean;
  allowed: boolean;
  acceptAutoChats: boolean;
  tasksOnly: boolean;
  unprotected?: true;
  tooOld?: true;
  canProtect?: true;
};

/// Whether a station is on the workspace's whitelist as its overview says it (`autoChats`, not one only running
/// tasks), as the station hosting a share following it goes by (station share/index.ts `autoAllow`).
const onWhitelist = (s: J) => s?.overview?.autoChats?.enabled === true && s?.mode !== "tasks";

/// Which account a profile is: the same one on several stations has the same identity (null: none to tell by).
function account(p: J): string | null {
  const a = isObject(p.access) ? p.access : {};
  const email = typeof p.email === "string" && p.email !== "" ? p.email.toLowerCase() : null;
  if (a.kind === "service") return email === null || typeof a.service !== "string" || a.service === "" ? null : `service:${a.service}:${email}`;
  if (a.kind === "subscription") return email === null ? null : `sub:${p.runtime}:${email}`;
  // Signed in to an account (OpenCode Go's, Kimi Code's): its key is that sign-in's token, each station's its own, so
  // the account is told by the address signed in, as a subscription is.
  if (a.login === true && email !== null) return `login:${a.provider ?? a.kind}:${email}`;
  // The key as the station shows it (its first five and last four characters): enough to tell two apart.
  if ((KEYED.has(a.kind) || (a.kind === "env" && a.provider)) && typeof a.key === "string" && a.key !== "") return `key:${a.provider ?? a.kind}:${a.endpoint ?? ""}:${a.key}`;
  return null;
}

/// The kinds of account the list is grouped by, in their order: a vendor's subscription (Claude's, ChatGPT's, SuperGrok's,
/// Kimi Code's, OpenCode Go's, Cursor's, Devin's, a Google account's), Google Colab's compute accounts (signed in under
/// Google's tile but a kind of their own, not Gemini's), then keys, model servers a station starts
/// itself (Portato: no key) and service accounts. A profile signed in to an account rather than
/// given a key (`access.login`: Kimi Code's, OpenCode Go's) is its vendor's subscription.
export const GROUPS = ["claude", "chatgpt", "grok", "kimi", "opencode", "cursor", "devin", "copilot", "kiro", "agy", "colab", "key", "local", "service"] as const;
const GROUP_ORDER = new Map<string, number>(GROUPS.map((g, i) => [g, i]));

/// The runtimes whose subscription is the Google AI Ultra plan's separate allowance for third-party coding agents: a Google
/// account signed in through one is Google's (`agy`'s group), Google's tile offers a way of each the station runs
/// (`ultra-<runtime>`), and a Google account's page a quick way to each. Every one of those decisions is of this list.
export const ULTRA_RUNTIMES: readonly string[] = ["pi", "fx"];
/// The plan a profile signed in to Google AI Ultra carries (`access.plan`, `login.new` plan): a runtime of
/// `ULTRA_RUNTIMES` may sign in to other subscriptions too.
export const ULTRA_PLAN = "google-ai-ultra";
/// A profile signed in to the Google AI Ultra plan: its `access.plan` says so, or (a station's before it said the plan) a
/// subscription that says none, of a runtime of `ULTRA_RUNTIMES`.
export function isUltra(p: J): boolean {
  const plan = p?.access?.plan;
  if (typeof plan === "string" && plan !== "") return plan === ULTRA_PLAN;
  return p?.access?.kind === "subscription" && ULTRA_RUNTIMES.includes(p?.runtime);
}

export function group(p: J): (typeof GROUPS)[number] {
  if (p.access?.kind === "service") return (p.access?.service ?? p.service) === "colab" ? "colab" : "service";
  if (p.access?.login === true) return p.access?.provider === "kimi-code" || p.access?.provider === "kimi-code-global" ? "kimi" : "opencode";
  if (p.access?.kind === "api-provider" && provider(String(p.access?.provider ?? ""))?.served === true) return "local";
  if (p.access?.kind !== "subscription") return "key";
  return p.runtime === "codex" ? "chatgpt" : p.runtime === "grok" ? "grok" : p.runtime === "cursor" ? "cursor" : p.runtime === "devin" ? "devin" : p.runtime === "copilot" ? "copilot" : p.runtime === "kiro" ? "kiro" : p.runtime === "agy" || isUltra(p) ? "agy" : "claude";
}

/// A kind of account in words: Claude 订阅.
export const groupTitle = (kind: (typeof GROUPS)[number]) => t(`core-views.profiles.group.${kind}`);

/// A station's profiles as its overview lists them, less a copy of another station's that the viewer's workspace may
/// not run on: that account is lent to another workspace's people. A newer station leaves those out itself.
/// `station`: the `stations` view's item (`station`) or the station page's (`address`).
function listedProfiles(overview: J, station: J): J[] {
  const profiles = Array.isArray(overview?.profiles) ? overview.profiles : [];
  const ws = String(station?.station ?? station?.address ?? "").split("/")[0] ?? "";
  const joined = station?.joined === true;
  return profiles.filter((p: J) => !(isObject(p?.share) && p.share.role === "user" && !profileServes(p, ws, joined)));
}

/// `stations`: the `stations` view's items (each with its decorated overview, its `autoChats` whether it is on the
/// workspace's whitelist). When `options.overviewOnly` is true, skips list/page-only fields (`stations`, `places`,
/// `where`, `about`, `groupTitle`) while preserving exact item ordering and every field `profilesOverview` reads.
export function workspaceProfiles(stations: J[], options?: { overviewOnly?: boolean }): J {
  const overviewOnly = options?.overviewOnly === true;
  const byId = new Map<string, J>();
  const stationOrder = new Map<string, number>();
  const listedByStation: J[][] = new Array(stations.length);
  for (let i = 0; i < stations.length; i++) {
    const s = stations[i]!;
    const sid = String(s.id);
    byId.set(sid, s);
    stationOrder.set(sid, i);
    listedByStation[i] = isObject(s.overview) ? listedProfiles(s.overview, s) : [];
  }
  const name = (id: string) => String(byId.get(id)?.name ?? id.slice(0, 8));
  // A host and its copies are one share even when an older station did not tell a copy the account's email. The
  // host's account is authoritative: a copy can still carry the email from before the host signed in again.
  const identities = new Map<string, { host: boolean; account: string | null; copies: Set<string> }>();
  for (let si = 0; si < stations.length; si++) {
    const ps = listedByStation[si]!;
    for (let pi = 0; pi < ps.length; pi++) {
      const p = ps[pi]!;
      const share = isObject(p.share) ? p.share : null;
      if (typeof share?.id !== "string") continue;
      let identity = identities.get(share.id);
      if (identity === undefined) {
        identity = { host: false, account: null, copies: new Set<string>() };
        identities.set(share.id, identity);
      }
      const key = account(p);
      if (share.role === "host") {
        identity.host = true;
        identity.account = key;
      } else if (key !== null) identity.copies.add(key);
    }
  }
  const groups = new Map<string, [J, J][]>();
  const waiting: string[] = [];
  for (let si = 0; si < stations.length; si++) {
    const s = stations[si]!;
    const overview = s.overview;
    if (!isObject(overview)) {
      if (s.online) {
        waiting.push(name(String(s.id)));
      }
      continue;
    }
    const ps = listedByStation[si]!;
    for (let pi = 0; pi < ps.length; pi++) {
      const p = ps[pi]!;
      const share = isObject(p.share) ? p.share : null;
      const identity = typeof share?.id === "string" ? identities.get(share.id) : undefined;
      // A copy of a share whose host is up and read yet hosts it no more (deleted or no longer shared there): its
      // station, away, has not heard. Nothing is left to use of it, so it is no member of any row (not one calling its
      // up host away, nor beside a login of the same account, whose places and stations it would claim).
      const host = share?.role === "user" ? byId.get(String(share.host)) : undefined;
      // A copy an account pool of another workspace lends (`origin: "pool"`): its host is no station of this
      // workspace, and it is a row of its own, never one with an account of the workspace's own of the same email.
      const pooled = isPooled(share);
      if (!pooled && identity !== undefined && !identity.host && host?.online === true && isObject(host.overview)) continue;
      const sharedAccount = identity?.host ? identity.account : identity?.copies.size === 1 ? [...identity.copies][0] : null;
      const key = pooled ? `pool:${share!.id}` : identity ? (sharedAccount ?? `share:${share.id}`) : (account(p) ?? `${s.station}/${p.id}`);
      let list = groups.get(key);
      if (list === undefined) {
        list = [];
        groups.set(key, list);
      }
      list.push([s, p]);
    }
  }
  const allowSetCache = new WeakMap<object, Set<string>>();
  const hasAllow = (allowArr: unknown[], stationId: string): boolean => {
    if (allowArr.length <= 4) return allowArr.includes(stationId);
    let set = allowSetCache.get(allowArr);
    if (set === undefined) {
      set = new Set<string>(allowArr as string[]);
      allowSetCache.set(allowArr, set);
    }
    return set.has(stationId);
  };
  const allowed = (share: J, stationId: string) => String(share.host) === stationId ||
    (share.allowAuto === true
      ? (Array.isArray(share.allow) && hasAllow(share.allow, stationId)) || onWhitelist(byId.get(stationId))
      : share.allow == null || (Array.isArray(share.allow) && hasAllow(share.allow, stationId)));
  const items: J[] = [];
  for (const [key, list] of groups) {
    // (a pool's copy is lent to the stations that have it alone: no other station of the workspace waits for one)
    const allowedHere = (share: J, stationId: string) => (isPooled(share) ? list.some(([x]) => String(x.id) === stationId) : allowed(share, stationId));
    const members = list.map(([s, p]) => member(s, p, name, byId, overviewOnly));
    // A station with two of its profiles signed in to the account: each row named by its profile too, or they read alike.
    if (!overviewOnly && members.length > 1) {
      const counts = new Map<string, number>();
      for (let i = 0; i < members.length; i++) {
        const sid = members[i]!.stationId;
        counts.set(sid, (counts.get(sid) ?? 0) + 1);
      }
      for (let i = 0; i < members.length; i++) {
        const m = members[i]!;
        if ((counts.get(m.stationId) ?? 0) > 1 && m.profileName !== "") m.title = `${m.stationName} · ${m.profileName}`;
      }
    }
    // What the row shows of it: the copy that has the login (a host, one signed in on its own) on a station that is up,
    // one that works before one in trouble (which the row then names by its station).
    const owns = (m: J) => m.role !== "user";
    const troubled = (i: number) => isObject(list[i]![1].trouble);
    const first = (ok: (m: J, i: number) => boolean) => members.findIndex(ok);
    const at = [first((m, i) => owns(m) && m.usable && !troubled(i)), first((m) => owns(m) && m.usable), first((m) => owns(m) && m.online), first(owns), 0].find((i) => i >= 0)!;
    const [s, p] = list[at]!;
    const subscription = p.access?.kind === "subscription" || p.access?.login === true;
    const editable = owns(members[at]);
    const several = members.filter(owns).length > 1;
    const servesHere = list.map(([station, profile]) => profileServes(profile, String(station.station).split("/")[0] ?? "", station.joined === true));
    // The host's sharing permission and workspace scope are authoritative over an old copy's; different shares of
    // this account can each allow different stations. A copy whose host has not been read carries what it knows.
    const shares = new Map<string, { share: J; serves: boolean }>();
    for (let i = 0; i < list.length; i++) {
      const profile = list[i]![1];
      const share = profile.share;
      if (!isObject(share) || typeof share.id !== "string") continue;
      const before = shares.get(share.id);
      if (!before || share.role === "host" || (before.share.role !== "host" && servesHere[i] && !before.serves)) {
        shares.set(share.id, { share, serves: servesHere[i]! });
      }
    }
    // A station is a place once even when it has several profiles for this account. Use a working copy for its state
    // and link, preferring a local copy where equally well; one broken copy must not make the whole station look broken.
    const byStation = new Map<string, { i: number; rank: number }>();
    for (let i = 0; i < members.length; i++) {
      const m = members[i]!;
      if (!servesHere[i]) continue;
      const share = list[i]![1].share;
      const authoritative = m.role === "user" ? shares.get(String(share.id)) : undefined;
      if (m.role === "user" && ((authoritative && !authoritative.serves) || !allowedHere(authoritative?.share ?? share, m.stationId))) continue;
      const trouble = troubled(i) || m.checkTone === "red" || m.checkTone === "amber";
      const rank = m.usable ? (trouble ? 2 : 3) : (m.online ? 1 : 0);
      const before = byStation.get(m.stationId);
      if (!before || rank > before.rank || (rank === before.rank && owns(m) && !owns(members[before.i]))) byStation.set(m.stationId, { i, rank });
    }
    // When `editable` is true, `at` already selected an owning copy (`p`), so its share state must come from `p.share`
    // alone (never a stale borrowed copy's share). When `!editable`, every member is a borrowed copy so take its share.
    const share = editable ? (isObject(p.share) ? p.share : null) : (list.map(([, x]) => x.share).find((x) => isObject(x)) ?? null);
    // Each station once: two of its profiles signed in to the same account are one place it is signed in.
    const stationsOf = (ms: J[]): string[] => [...new Map(ms.map((m) => [m.stationId, m.stationName])).values()];
    const signedIn = stationsOf(members.filter(owns));
    const host = share ? String(share.host) : String(s.id);
    const poolName = isPooled(share) ? poolNameOf(share) : null;
    const hostLabel = (id: string) => (poolName !== null && id === host ? poolName : name(id));
    const kind = group(p);
    const usable = members.some((m) => m.usable);
    const anyServesHere = servesHere.some(Boolean);
    const hostOnline = byId.get(host)?.online === true;
    // When all eligible receiving stations are offline, report those stations. An external pool has no roster entry here.
    const awayMs = (poolName !== null || hostOnline) && !members.some((m, i) => m.online && m.enabled && servesHere[i]) ? members.filter((m, i) => !m.online && m.enabled && servesHere[i]) : [];
    // The row names its station (`s`) before its state: where that is the one away, 离线 alone, not its name again.
    const rowId = String(s.id);
    const awayAt = stationsOf(awayMs);
    const awayOnly = awayMs.length > 0 ? awayMs.every((m) => m.stationId === rowId) : host === rowId;
    const awayName = awayOnly ? "" : awayAt.length > 0 ? awayAt.join(t("core-views.list_separator")) : hostLabel(host);
    const state = stateOf(usable, awayName, p, signedIn.length > 1 ? troubleOn(list, members, rowId) : null, anyServesHere);
    // A station's warning stays on the account row. A working copy still supplies the pool.
    let workingIdx = -1;
    if (state.look) {
      for (const { i } of byStation.values()) {
        if (members[i]!.usable && !troubled(i) && members[i]!.checkTone !== "red" && list[i]![1].quota?.state !== "blocked") {
          workingIdx = i;
          break;
        }
      }
    }
    const title = (subscription || p.access?.kind === "service") && typeof p.email === "string" && p.email !== "" ? p.email : String(p.name ?? "");
    if (overviewOnly) {
      items.push({
        key,
        group: kind,
        profile: p,
        title,
        usable,
        ...state,
        ...(workingIdx < 0 ? {} : { poolProfile: list[workingIdx]![1] }),
        members,
      });
      continue;
    }
    const places = [...byStation.values()].map(({ i }) => {
      const m = members[i]!;
      const profile = list[i]![1];
      const sourceName = m.role === "user" ? (isPooled(profile.share) ? poolNameOf(profile.share) : name(String(profile.share.host))) : "";
      return {
        station: m.station, stationId: m.stationId, stationName: m.stationName, profileId: m.profileId,
        online: m.online, usable: m.usable, sourceName,
        state: stateOf(servesHere[i]! && profile.enabled !== false, sourceName, profile, null, servesHere[i]).state,
      };
    });
    // Permission can arrive before a station's profile does (or while the station is away). Keep that place, but do
    // not claim the copy is ready or link to a profile whose id is not known yet.
    const servingShares = shares.size > 0 ? [...shares.values()].filter((x) => x.serves) : [];
    if (servingShares.length > 0) {
      for (let si = 0; si < stations.length; si++) {
        const station = stations[si]!;
        const id = String(station.id);
        if (byStation.has(id)) continue;
        const source = servingShares.find((x) => allowedHere(x.share, id));
        if (!source) continue;
        const srcShare = source.share;
        const online = station.online === true;
        // A copy goes from its host to it only while both know the workspace's stations from still.fail cloud and both
        // are on the same side of safe mode: if one is unprotected and the other protected, sharing between them stops.
        const targetUnprotected = station.unprotected === true;
        const hostStation = byId.get(String(srcShare.host));
        const hostUnprotected = hostStation?.unprotected === true;
        const safeModeMismatch = id !== String(srcShare.host) && targetUnprotected !== hostUnprotected;
        const cutOff = [id, String(srcShare.host)].find((atId) => byId.get(atId)?.overview?.mesh?.reached === false);
        places.push({
          station: String(station.station), stationId: id, stationName: String(station.name), profileId: "",
          online, usable: false, sourceName: id === String(srcShare.host) ? "" : name(String(srcShare.host)),
          state: safeModeMismatch
            ? {
                text: targetUnprotected
                  ? t(station.tooOld === true ? "core-views.profiles.unprotectedTooOld" : "core-views.profiles.unprotected")
                  : t("core-views.profiles.hostUnprotected", { station: name(String(srcShare.host)) }),
                tone: "amber",
              }
            : !online ? null
            : cutOff === id ? { text: t("core-views.profiles.cutOff"), tone: "amber" }
            : cutOff !== undefined ? { text: t("core-views.profiles.hostCutOff", { station: name(cutOff) }), tone: "amber" }
            : { text: t(isObject(station.overview) ? "core-views.profiles.waitSync" : "core-views.profiles.reading"), tone: "neutral" },
        });
      }
    }
    // Keep the workspace's order as a pending copy arrives, so its row does not jump to a different position.
    if (places.length > 1) places.sort((a, b) => (stationOrder.get(a.stationId) ?? 0) - (stationOrder.get(b.stationId) ?? 0));
    const allow: string[] | null = share && Array.isArray(share.allow) ? share.allow : null;
    const shareStationCount =
      editable && !several && share !== null && share.allowAuto !== true && Array.isArray(share.allow)
        ? stations.filter((x) => String(x.id) === host || hasAllow(share.allow, String(x.id))).length
        : undefined;
    // Where it can be used: every station that has it enabled and serving this workspace.
    const availableAt = stationsOf(members.filter((m, i) => m.enabled && servesHere[i]));
    const where = availableAt.length > 0 ? t("core-views.profiles.usableOn", { stations: availableAt.join(t("core-views.list_separator")) }) : "";
    const canShare = s.overview?.sharing === true;
    // Whether the list's 多选 can share it or set its stations (`profile.share` on the row's station's profile), else why
    // not: a copy of another station's, one signed in on several (each set on its own page), its station sharing
    // nothing (one from before), down, or its kind of login that cannot be lent yet.
    const batchWhy = !editable ? "borrowed" : several ? "several" : !hostOnline ? "offline" : !canShare ? "unsupported" : share === null && p.shareable === false ? "unshareable" : null;
    items.push({
      key,
      group: kind,
      groupTitle: groupTitle(kind),
      station: String(s.station),
      stationId: String(s.id),
      stationName: String(s.name),
      profile: p,
      // What it is called: a subscription, sign-in, or service account by the account signed in (what makes it one row: each station's
      // copy may be named otherwise), a key by its profile's name.
      title,
      ...(share !== null ? { shared: true } : {}),
      ...(share?.allowAuto === true ? { shareAuto: true } : {}),
      ...(shareStationCount === undefined ? {} : { shareStationCount }),
      canBatchShare: batchWhy === null,
      ...(batchWhy === null ? {} : { batchShareWhy: batchWhy }),
      ...(s.overview?.shareAllowAuto === true ? { batchShareAllowAuto: true } : {}),
      host,
      hostName: hostLabel(host),
      hostOnline,
      // Usable where any of its copies is.
      usable,
      ...state,
      ...(workingIdx < 0 ? {} : { poolProfile: list[workingIdx]![1] }),
      where,
      allow,
      stations: stations.map(
        (x): ShareStation => ({
          id: String(x.id), station: String(x.station), name: String(x.name), online: x.online === true,
          allowed: share !== null ? allowedHere(share, String(x.id)) : allow === null || hasAllow(allow, String(x.id)) || String(x.id) === host,
          acceptAutoChats: x.overview?.autoChats?.enabled === true, tasksOnly: x.mode === "tasks",
          ...(x.unprotected === true ? { unprotected: true } : {}),
          ...(x.tooOld === true ? { tooOld: true } : {}),
          ...(x.canProtect === true ? { canProtect: true } : {}),
        }),
      ),
      editable,
      canShare,
      members,
      places,
      // What its row says of its members and its profile's users, the row not carrying them (schema.ts ProfileRow):
      // whether it is signed in on more than one of its members (its row opens the account's page, else the profile's),
      // how many connects use it.
      several,
      ...(p.machine === true ? { machine: true } : {}),
      usedCount: Array.isArray(p.usedBy) ? p.usedBy.length : 0,
    });
  }
  // By kind of account; for API keys, follow explicit priority (unset last) then name so user-defined priority order is
  // never jumped by transient warnings; in other kinds, what needs a look first, then by name.
  // Not localeCompare: Hermes on Android asks Java for it, which the app does not carry (it aborts the app).
  const byName = (a: J, b: J) => (a.title < b.title ? -1 : a.title > b.title ? 1 : 0);
  const keyPrio = (item: J) => {
    const n = item?.profile?.priority;
    return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : Number.POSITIVE_INFINITY;
  };
  items.sort((a, b) => {
    const byGroup = (GROUP_ORDER.get(a.group) ?? -1) - (GROUP_ORDER.get(b.group) ?? -1);
    if (byGroup !== 0) return byGroup;
    if (a.group === "key") {
      const pa = keyPrio(a);
      const pb = keyPrio(b);
      if (pa !== pb) return pa < pb ? -1 : 1;
      return byName(a, b);
    }
    return Number(b.look) - Number(a.look) || byName(a, b);
  });
  return { items, attention: items.filter((e) => e.look).length, wait: waitNote(waiting, [], items.length === 0) };
}

/// A station's profiles by account kind; API keys stay in explicit priority order, while other kinds put those needing a look first.
export function stationProfileSummary(overview: J, station: J, byId: Map<string, J>): { profileGroups: J[]; profileStates: Record<string, J> } {
  const profiles = listedProfiles(overview, station);
  const profileStates: Record<string, J> = {};
  const groups = new Map<string, { group: string; title: string; troubled: string[]; fine: string[]; ordered: string[]; attention: number }>();
  const ws = String(station?.station ?? station?.address ?? "").split("/")[0] ?? "";
  const joined = station?.joined === true;
  for (const p of profiles) {
    if (!isObject(p) || typeof p.id !== "string") continue;
    const kind = group(p);
    let g = groups.get(kind);
    if (!g) {
      g = { group: kind, title: groupTitle(kind), troubled: [], fine: [], ordered: [], attention: 0 };
      groups.set(kind, g);
    }
    const serves = profileServes(p, ws, joined);
    const { usable: reachable, awayName } = profileAvailability(station, p, byId);
    const { state, look } = stateOf(reachable && p.enabled !== false && serves, awayName, p, null, serves);
    if (state !== null) profileStates[p.id] = state;
    if (look) g.attention++;
    if (kind === "key") g.ordered.push(p.id);
    else (look ? g.troubled : g.fine).push(p.id);
  }
  const profileGroups = GROUPS.flatMap((kind) => {
    const g = groups.get(kind);
    return g ? [{ group: g.group, title: g.title, profiles: kind === "key" ? g.ordered : [...g.troubled, ...g.fine], attention: g.attention }] : [];
  });
  return { profileGroups, profileStates };
}

/// Whether a share is a copy an account pool of another workspace lends (`origin: "pool"`).
const isPooled = (share: J): boolean => isObject(share) && share.role === "user" && share.origin === "pool";
/// What a pool is called: its name as the station keeps it, else AFK Pool.
const poolNameOf = (share: J): string => (typeof share?.poolName === "string" && share.poolName !== "" ? share.poolName : "AFK Pool");

/// Whether a station can use its copy, and which station to name if it cannot. A pool's copy goes by its station's
/// word on its host (`reachable`), which is of another workspace and in no station list here.
function profileAvailability(s: J, p: J, byId: Map<string, J>): { usable: boolean; awayName: string } {
  const share = isObject(p.share) ? p.share : null;
  const borrowedSubscription = share?.role === "user" && p.access?.kind === "subscription";
  if (borrowedSubscription && isPooled(share)) {
    const online = s.online === true;
    return { usable: online && share.reachable !== false, awayName: online ? poolNameOf(share) : String(s.name ?? String(s.id).slice(0, 8)) };
  }
  const hostUp = !borrowedSubscription || (byId.get(String(share.host))?.online === true && share.reachable !== false);
  const online = s.online === true;
  const awayId = String(online && borrowedSubscription ? share.host : s.id);
  return { usable: online && hostUp, awayName: String(byId.get(awayId)?.name ?? awayId.slice(0, 8)) };
}

/// How an account is, where that is not simply fine, as its row says it (`state`: its words and their tone), and whether
/// it needs a look (`look`: counted where its list is entered, first in its kind, in colour): nobody can use it now (its
/// host away, red); else its trouble (present.ts profileTrouble: stopped by its provider, its check failed or wants a
/// sign-in, its allowance not read), in its check's words where the check did not pass, else the trouble's; else a check
/// not made (未检查, neutral), which needs none.
/// `on`: of an account signed in on several stations, the trouble of those of its copies that have one, said with
/// where (the row's own copy may be one that works). `hostName` "": the one away is the station its row names already.
function stateOf(usable: boolean, hostName: string, p: J, on: { stations: string[]; p: J } | null, servesHere = true): { state: J; look: boolean } {
  if (p.enabled === false && !usable) return { state: { text: t("core-views.present.profile.disabled"), tone: "neutral" }, look: false };
  if (!servesHere && !usable) return { state: { text: t("core-views.present.profile.disabledHere"), tone: "neutral" }, look: false };
  if (!usable) return { state: { text: hostName === "" ? t("core-views.profiles.awayHere") : t("core-views.profiles.away", { station: hostName }), tone: "red" }, look: true };
  if (on !== null) {
    const { state, look } = stateOf(true, hostName, on.p, null);
    if (state === null || on.stations.length === 0) return { state, look };
    return { state: { ...state, text: t("core-views.profiles.troubleOn", { station: on.stations.join(t("core-views.list_separator")), trouble: state.text }) }, look };
  }
  const green = p.checkTone === "green";
  if (isObject(p.trouble)) return { state: green ? { text: String(p.trouble.title ?? ""), tone: "amber" } : { text: String(p.checkText ?? ""), tone: String(p.checkTone) }, look: true };
  return { state: green || !p.checkText ? null : { text: String(p.checkText), tone: String(p.checkTone ?? "neutral") }, look: false };
}

/// Of an account's copies, those signed in on a station that is up and in trouble: their stations (none where that is
/// the row's own station `rowId` alone, which the row names before its state already), and the first's profile (null:
/// none).
function troubleOn(list: [J, J][], members: J[], rowId: string): { stations: string[]; p: J } | null {
  const found = members.flatMap((m, i) => (m.role !== "user" && m.online && m.serves !== false && isObject(list[i]![1].trouble) ? [i] : []));
  if (found.length === 0) return null;
  const stations = found.every((i) => members[i]!.stationId === rowId) ? [] : [...new Set(found.map((i) => String(members[i]!.stationName)))];
  return { stations, p: list[found[0]!]![1] };
}

/// One station's copy of an account: what it is there and how it is doing.
function member(s: J, p: J, name: (id: string) => string, byId: Map<string, J>, overviewOnly = false): J {
  const share = isObject(p.share) ? p.share : null;
  const role = share?.role === "user" ? "user" : share ? "host" : "own";
  const subscription = p.access?.kind === "subscription";
  const online = s.online === true;
  const serves = profileServes(p, String(s.station).split("/")[0] ?? "", s.joined === true);
  // A borrowed subscription: as good as its host is reachable (the cloud's word, and the borrower's).
  const { usable: reachable } = profileAvailability(s, p, byId);
  const usable = reachable && p.enabled !== false && serves;
  let about = "";
  if (!overviewOnly) {
    // Only the stations of this workspace: a station from before names those of its other workspaces too, by their ids.
    const users: string[] = role === "host" && Array.isArray(share.users) ? share.users.filter((u: string) => byId.has(u)).map((u: string) => name(u)) : [];
    if (role === "user" && isPooled(share)) about = t("core-views.profiles.poolProvided", { pool: poolNameOf(share) });
    else if (role === "user") about = t(subscription ? "core-views.profiles.borrows" : "core-views.profiles.copyOf", { station: name(String(share.host)) });
    else if (role === "host") about = users.length > 0 ? t(subscription ? "core-views.profiles.lends" : "core-views.profiles.sharedWith", { stations: users.join(t("core-views.list_separator")) }) : t("core-views.profiles.sharedNone");
    else about = t(subscription || p.access?.login === true || p.access?.kind === "service" ? "core-views.profiles.ownLogin" : "core-views.profiles.ownKey");
  }
  return {
    station: String(s.station),
    stationId: String(s.id),
    stationName: String(s.name),
    title: String(s.name),
    online,
    enabled: p.enabled !== false,
    serves,
    profileId: String(p.id),
    profileName: String(p.name ?? ""),
    role,
    about,
    usable,
    checkText: String(p.checkText ?? ""),
    checkTone: String(p.checkTone ?? "neutral"),
    usedBy: Array.isArray(p.usedBy) ? p.usedBy.length : 0,
  };
}
