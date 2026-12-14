// The station transport (mesh/bus.ts `PeerCall`) through the hub (mesh/hub-client.ts), beneath PeerBus so that no part
// that asks or answers another station changes: a request to a station of the workspace goes as one `ask` to the hub
// (one connection for all, not one to each station); one told (`TELL_METHODS`) to a station that cannot be asked now
// (asleep) goes to its mailbox, kept by the hub until it is woken and reads it. What the hub does not carry goes by
// iroh as before (mesh/peer.ts): bytes after a request or its answer, a file asked whole, the roster (`peers`), a
// station of another workspace, one asked while the hub is not connected (unless the station says not to: `fallback`).
//
// Requests the hub brings here (`ask.in`, `inbox.msg`) are answered as those of a stream are (peer.ts
// `answerPeerRequest`), checked as the station that sent them is in that workspace now.
import { randomUUID } from "node:crypto";
import { log } from "../ops/log.ts";
import { BYTES, NoLink, Refused, bytesOf, type PeerCall, type Rtt } from "./bus.ts";
import { AskRefused, HubError, type HubClient } from "./hub-client.ts";
import { HUB_PEER, STREAM_ONLY_METHODS, TELL_METHODS, askWakes, isReplyTooLarge } from "./hub-protocol.ts";

type Json = any;
type Extras = { rtts?: () => Rtt[]; connected?: (key: string) => boolean; close?: () => void; arrived?: (conn: any) => void };

export type HubRouting = {
  /// The home workspace (a request that names none is asked in it).
  home: () => string | null;
  /// Whether `station` is one of the stations of `workspace` (not one of another workspace a chat is shared with, nor a
  /// rig: those go by iroh).
  inWorkspace: (station: string, workspace: string) => boolean;
  /// Whether a request the hub cannot carry now goes by iroh (true) or fails (false).
  fallback: boolean;
  /// What answers requests to HUB_PEER (mesh/hub-sync.ts HubMirror): the hub's state as a peer.
  mirror?: PeerCall;
};

/// Whether `request` goes by iroh whatever the hub: bytes with it, a file asked whole, `replica.*`, a method of streams.
export function irohOnly(station: string, request: Json): boolean {
  if (station === "" || request === null || typeof request !== "object") return true;
  const method = typeof request.method === "string" ? request.method : "";
  return method === "peers" || method.startsWith("replica.") || bytesOf(request) !== null || request.whole === true || STREAM_ONLY_METHODS.has(method) || (request as any)[BYTES] !== undefined;
}

/// `iroh` with every request to the workspace's stations it can carry going through `hub` instead.
export function wrapPeerCallWithHub<C extends PeerCall & Extras>(hub: HubClient, iroh: C, routing: HubRouting): PeerCall & Extras & { viaHub: { asked: number; told: number; iroh: number } } {
  const viaHub = { asked: 0, told: 0, iroh: 0 };
  const byIroh = (station: string, workspace: string | null, request: Json) => {
    viaHub.iroh++;
    // (`wake` is for the hub alone: a station reached directly is awake, and never sees it)
    if (request?.wake === undefined) return iroh(station, workspace, request);
    const { wake: _wake, ...unmarked } = request;
    return iroh(station, workspace, unmarked);
  };
  const call: PeerCall = async (station, workspace, request) => {
    if (station === HUB_PEER && routing.mirror !== undefined) return routing.mirror(station, workspace, request);
    if (irohOnly(station, request)) return byIroh(station, workspace, request);
    const ws = workspace ?? (typeof request?.workspace === "string" ? request.workspace : null) ?? routing.home();
    if (ws === null || !routing.inWorkspace(station, ws)) return byIroh(station, workspace, request);
    if (!hub.connected()) {
      if (routing.fallback) return byIroh(station, workspace, request);
      throw new NoLink("the hub is not connected");
    }
    const method = typeof request?.method === "string" ? request.method : "";
    // (`wake` is the hub frame's own, never a parameter of the method: the station asked never sees it)
    const { wake: _wake, ...unmarked } = request ?? {};
    const body = { ...unmarked, ...(typeof request?.workspace === "string" || workspace === null ? {} : { workspace }) };
    try {
      viaHub.asked++;
      return await hub.ask(ws, station, body, { wake: askWakes(request) });
    } catch (e) {
      if (!(e instanceof HubError)) throw e;
      switch (e.code) {
        case "refused":
          throw new Refused(e.message);
        case "no_link":
          // (not on the hub: a station from before it, or one whose hub connection is down; iroh may reach it, and
          // where it does not, one told goes to its mailbox as for one asleep)
          if (routing.fallback) {
            try {
              return await byIroh(station, workspace, request);
            } catch (iroh) {
              if (!(iroh instanceof NoLink) || !TELL_METHODS.has(method)) throw iroh;
            }
          }
        // falls through
        case "sleeping":
          // (one told: kept in its mailbox till it wakes, never lost; one asked: not there now)
          if (TELL_METHODS.has(method)) {
            viaHub.told++;
            const told = await hub.tell(ws, station, body, randomUUID());
            return { queued: true, seq: told.seq, waking: told.waking };
          }
          throw new NoLink(e.message);
        case "too_large":
        case "hub_down":
          if (routing.fallback) return byIroh(station, workspace, request);
          throw new NoLink(e.message);
        case "error":
          if (isReplyTooLarge(e.message)) {
            if (routing.fallback) return byIroh(station, workspace, request);
            throw new NoLink(e.message);
          }
          break;
      }
      throw new Error(e.message);
    }
  };
  return Object.assign(call, {
    viaHub,
    ...(iroh.rtts ? { rtts: () => iroh.rtts!() } : {}),
    connected: (key: string) => iroh.connected?.(key) === true || (hub.connected() && key !== ""),
    ...(iroh.close ? { close: () => iroh.close!() } : {}),
    ...(iroh.arrived ? { arrived: (conn: any) => iroh.arrived!(conn) } : {}),
  });
}

/// What answers a request of station `peer` in `workspace` as a stream's would be (peer.ts `answerPeerRequest`).
export type PeerAnswer = (peer: string, workspace: string, request: Json) => Promise<unknown>;

/// The hub's requests and mailbox messages answered here: each by `answer`, a failure said as the peer's refusal (as a
/// stream's `{"error": …}` is), an answer with bytes refused (it is asked by iroh: `irohOnly`).
export function attachHubInbound(hub: HubClient, answer: PeerAnswer): void {
  hub.onAskIn(async (a) => {
    try {
      const result = await answer(a.from, a.workspace, a.request);
      if (bytesOf(result as Json) !== null) throw new Error("this answer has bytes the caller's transport cannot take");
      return result;
    } catch (e) {
      throw new AskRefused((e as Error).message);
    }
  });
  hub.onInboxMsg(async (m) => {
    if (m.from === HUB_PEER && m.request?.type === "connect.event") {
      await answer(m.from, m.workspace, { ...m.request, method: "connect.event" });
      return;
    }
    try {
      await answer(m.from, m.workspace, m.request);
    } catch (e) {
      log.info("hub", "a message of the mailbox was refused", { from: m.from.slice(0, 12), method: String(m.request?.method ?? ""), error: (e as Error).message });
    }
  });
}
