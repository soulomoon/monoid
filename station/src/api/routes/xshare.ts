// Chats shared with other workspaces, from the pages: sharing a chat of this station (its starter
// or a workspace manager), and saying this workspace takes chats from a station of another (any member).
import { admit } from "../seen.ts";
import { type Request, type Answer, error, json, segment, Refused, codedRefusal, refusedAnswer, input } from "../request.ts";
import type { Route } from "../admin.ts";
import type { Store } from "../../store/store.ts";
import type { ChatShares, Target } from "../../xshare/index.ts";
import { parseXshareIdleMs } from "../../store/rows.ts";




// The codes this route's own refusals carry; a `Refused` from `input` or a part below says text alone.
const OWN_KEYS = new Set(["chat.moving", "xshare.noChat", "xshare.stopManagersOnly", "xshare.notItself", "xshare.updateApp", "xshare.otherShared", "share.starterOnly"].map((k) => `station.refused.${k}`));

const str = (v: unknown) => (typeof v === "string" ? v : "");

export const routes = ({ xshare, store }: { xshare?: ChatShares; store?: Store }): Route[] => {
  const answer = async (f: (x: ChatShares, s: Store) => Promise<unknown>): Promise<Answer> => {
    if (xshare === undefined || store === undefined) return error(503, "station starting");
    try {
      return json(200, JSON.stringify(await f(xshare, store)));
    } catch (e) {
      if (e instanceof Refused) return OWN_KEYS.has(e.errorCode?.key ?? "") ? refusedAnswer(e) : error(e.status, e.message);
      return error(400, (e as Error).message);
    }
  };
  return [
    {
      // Which other workspaces a chat is shared with (by its session key: what its link names); `to: []` stops.
      method: "PUT",
      pattern: /^\/*sessions\/+([^/]+)\/+xshare(?:\/.*)?$/,
      handle: (r, [k]) =>
        answer(async (x, s) => {
          const key = segment(k!);
          const writing = async (f: () => Promise<unknown>) => {
            const release = admit(s, [key]);
            try { return await f(); } finally { release(); }
          };
          // The chat shared: the one the page names (a core from before names none: the one chat that goes by the
          // key, where only one does). A share keeps it; one kept for another chat of the key must be stopped first,
          // so a page never carries another chat's workspaces into a share of its own.
          const chats = s.getSession(key) === null ? [] : s.shareCandidates(key);
          const kept = s.shareThread(key);
          const i = input(r);
          const stopping = Array.isArray(i.to) && i.to.length === 0;
          // (stopping goes even where no chat goes by the key any more: a workspace owner or admin may)
          if (chats.length === 0 && !(stopping && s.chatShare(key) !== null)) throw codedRefusal(404, `no chat goes by ${key} on this station: share the chat from its own page`, "station.refused.xshare.noChat");
          const named = typeof i.thread === "number" ? chats.find((c) => c.id === i.thread) ?? null : chats.length === 1 ? chats[0]! : null;
          const home = stopping ? (kept ?? named ?? chats[0] ?? null) : named;
          if (home === null && stopping) {
            if (r.viewer.role !== "owner" && r.viewer.role !== "admin") throw codedRefusal(403, "only a workspace owner or admin may stop this share", "station.refused.xshare.stopManagersOnly");
            return { xshare: await writing(() => x.share(key, [], false, r.viewer.email)) };
          }
          if (home === null) {
            throw typeof i.thread === "number"
              ? codedRefusal(409, "this conversation cannot be shared by itself: it goes by an agent of another chat; start a chat for this work and share it", "station.refused.xshare.notItself")
              : codedRefusal(409, "this chat's agent goes by more than one conversation: update the app to share it", "station.refused.xshare.updateApp");
          }
          // (a share lapsed for every workspace blocks nothing: it is shared no longer)
          if (!stopping && (kept === null || kept.id !== home.id) && s.chatShare(key) !== null) {
            throw codedRefusal(409, "another chat of this agent is shared: stop sharing that one first", "station.refused.xshare.otherShared");
          }
          const viewer = r.viewer;
          if (home.createdBy !== viewer.email && viewer.role !== "owner" && viewer.role !== "admin") {
            throw codedRefusal(403, "only the chat's starter or a workspace owner or admin may share it", "station.refused.share.starterOnly");
          }
          // One workspace more (`add`, as a referred chat is shared with the workspace written in): with whom else and
          // whether to write as the station keeps this chat's share, never as the page saw it.
          if (i.add !== null && typeof i.add === "object" && !Array.isArray(i.add)) {
            const t = i.add as any;
            return { xshare: await writing(() => x.add(key, { workspace: str(t.workspace), name: str(t.name), stations: t.stations }, viewer.email, home.id)) };
          }
          if (!Array.isArray(i.to)) throw new Refused(400, "to: [{workspace, name, stations: [{id, name}]}]");
          const idleMs = parseXshareIdleMs(i.idleMs);
          const to: Target[] = i.to.map((t: any) => ({ workspace: str(t?.workspace), name: str(t?.name), stations: t?.stations }));
          return { xshare: await writing(() => x.share(key, to, i.write === true, viewer.email, home.id, idleMs)) };
        }),
    },
    {
      // This workspace takes chats from that station of another workspace (said on one of its stations by a member).
      method: "PUT",
      pattern: /^\/*xshare\/+hosts(?:\/.*)?$/,
      handle: (r) =>
        answer(async (x) => {
          const i = input(r);
          await x.trust(str(i.workspace), str(i.name), str(i.station), str(i.stationName), r.viewer.home === false ? r.viewer.workspace : undefined);
          return { ok: true };
        }),
    },
  ];
};
