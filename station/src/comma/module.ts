// The Comma connects as a part of the agents' side (connects/part.ts says what every platform's connects are there): a
// Comma connect as the overview shows it and the pages edit it, and the route that makes one; the workspace's
// statistics and Task index its connections send Comma (stats.ts), the chats of that index as the Router reads and
// writes in them (`task.read`, `task.say`), and what this station answers another's read of them, or write (peer.ts).
import { hostname } from "node:os";
import { Effect, Layer } from "effect";
import { DatabaseSync } from "node:sqlite";
import { commaEntry, commaRoutes } from "../api/routes/comma.ts";
import { connectsPart } from "../connects/part.ts";
import { member } from "../mesh/peer.ts";
import { stationLang } from "../ops/i18n.ts";
import { Agents } from "../sessions/agents.ts";
import { ControlPlane, Parts, Paths, Peers, Previous, Readers, StationConfig, Store } from "../services.ts";
import { commaConnects, makeComma } from "./index.ts";
import { CmftConnectRuntime } from "./cmft.ts";
import { type CommaChats, CommaSurface, OwnerActivity, workspaceMetaOf } from "./surface.ts";
import { CHANGED, type ChangedKeys, READ, READ_FILE, SAY, TASK, TASK_BACK, type WorkspaceReads, answerText, peerChangeNotifier, peerRead, workspaceRead } from "./peer.ts";
import { RelayedTasks } from "./relayed.ts";
import { candidates as modelsRun } from "../sessions/model-choice.ts";
import { routerReadFile, routerReads, routerSaysAfter } from "./chats.ts";
import { type Changes, CommaStats, type MovedSaid, RevIndex, chatOf, connectScope, validRequesterEmail } from "./stats.ts";
import { workspaceIndex } from "./workspace-index.ts";
import type { StoreChange } from "../store/rows.ts";

type Json = any;

/// What a change of the store moved of this station's chats, as a Task index's chats-only build reads it by key
/// (stats.ts `MovedSaid`): a chat (its messages, title, archiving, cards, who read it), a session (its turns, its
/// model; every chat it is in), a chat gone or handed away; undefined: not known which (every chat), as for a session
/// gone, whose chats it was in are gone with it. Null: no chat moved.
export function movedOf(change: StoreChange): MovedSaid | undefined | null {
  switch (change.type) {
    case "session": return { sessions: [change.key] };
    case "thread": case "threadRemoved": return { threads: [change.id] };
    case "read": return { threads: [change.thread] };
    case "moved": return change.thread === null ? undefined : { threads: [change.thread], sessions: [change.key] };
    case "sessionRemoved": return undefined;
    default: return null;
  }
}

/// Where a station's chats and sessions are, as the store says it: a session's workspace (undefined: no such session),
/// the sessions of a chat.
export type WhereIs = { sessionWs: (key: string) => string | undefined; chatSessions: (thread: number) => string[] };

/// Of what moved, the chats and sessions of workspace `ws` alone (a chat by any of its sessions); one gone (no such
/// session, a chat with none) is of every workspace, as it was of one.
export function movedIn(ws: string, threads: readonly number[], sessions: readonly string[], where: WhereIs): { threads: number[]; sessions: string[] } {
  const ofWs = (key: string) => { const at = where.sessionWs(key); return at === undefined || at === ws; };
  return {
    threads: threads.filter((t) => { const members = where.chatSessions(t); return members.length === 0 || members.some(ofWs); }),
    sessions: sessions.filter(ofWs),
  };
}

/// The `comma.changed` told `ws`'s stations: what moved of that workspace (any chat when not known by key), this
/// station's reads (`active`) and whether its spending changed (`usage`); null when it says nothing for them: none of
/// what moved is theirs, nothing spent and there is no read to tell. Spending is said beside keys (empty when none of
/// its chats moved), so a station from before `usage` takes it as nothing moved and reads nothing.
export function changedFor(ws: string, keys: ChangedKeys, active: Json | null, where: WhereIs, usage = false): Json | null {
  const moved = keys === null ? null : movedIn(ws, keys.threads, keys.sessions, where);
  if (!usage && moved !== null && moved.threads.length + moved.sessions.length === 0 && active === null) return null;
  return { method: CHANGED, workspace: ws, ...(active === null ? {} : { active }), ...(moved === null ? {} : moved), ...(usage ? { usage: true } : {}) };
}

/// What another station's `comma.changed` says moved of it, as its Task index build reads it: those chats and
/// sessions alone when it says them (a station from before keys says none: all of its chats), and its spending when
/// it says `usage` (a station from before says nothing of it: read with the hourly build).
export function changedSaid(peer: string, request: Json): MovedSaid {
  const threads = Array.isArray(request?.threads) ? request.threads.filter((t: unknown) => typeof t === "number") : undefined;
  const sessions = Array.isArray(request?.sessions) ? request.sessions.filter((k: unknown) => typeof k === "string") : undefined;
  return { station: peer, ...(threads === undefined ? {} : { threads }), ...(sessions === undefined ? {} : { sessions }), ...(request?.usage === true ? { usage: true } : {}) };
}

/// The workspace an `outflowChats` read is of (outflow.ts `Of`, its `ws`): null for the home one.
const wsOfArgs = (args: Json): string | null => {
  const of = args?.ws;
  return of !== null && typeof of === "object" && typeof of.workspace === "string" && of.home !== true ? of.workspace : null;
};

export const CommaLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const { data } = yield* Paths;
    const config = yield* StationConfig;
    const parts = yield* Parts;
    const agents = yield* Agents;
    const readers = yield* Readers;
    const bus = yield* Peers;
    const store = yield* Store;
    const previous = yield* Previous;
    const cloud = (yield* ControlPlane).state;
    // The station's workspaces, its home one first: what each connect's index and Router are of. Any change of them
    // moves `scopeVersion`, so that what was read or written before it is not used after.
    const workspaces = () => JSON.stringify([cloud.home(), ...cloud.fullMemberships().map((m) => m.workspace).sort()]);
    const within = (workspace: string) => cloud.membership(workspace) !== null;
    let indexed = workspaces(), scopeVersion = 0;
    yield* Effect.acquireRelease(
      Effect.sync(() => cloud.listen(() => {
        const now = workspaces();
        if (now !== indexed) { indexed = now; scopeVersion++; }
      })),
      (stop) => Effect.sync(stop),
    );
    // A chat's link in the app is made by the reader, of where this station's pages are (sessions/page.ts): the
    // station's own, never what the asker says.
    // (on the origin of the workspace read, `ws`: outflow.ts `Of`)
    const linked = (op: string, args: Json) => (op === "outflowChats" ? { ...args, pages: agents.pages(wsOfArgs(args)) } : args);
    // Another station of the workspace reading this one's statistics, for the Comma connect there.
    bus.on(READ, peerRead((op, args, lang) => readers.read(op, linked(op, args), lang), () => cloud.home(), stationLang,
      () => scopeVersion, (peer, workspace) => { member(cloud, peer, workspace); }));
    const readsFor = (workspace: string): WorkspaceReads => ({
      of: () => ({ workspace, home: workspace === cloud.home() }),
      here: (op, args) => readers.read(op, linked(op, { ...args, lang: stationLang() }), stationLang(), { background: true }),
      others: async () => {
        const roster = await bus.ask("", { method: "peers", workspace });
        if (roster?.current !== true) throw new Error("the roster is not current");
        const here = cloud.state?.station ?? "";
        return (Array.isArray(roster?.stations) ? roster.stations : []).map((e: any) => e?.id).filter((id: unknown): id is string => typeof id === "string" && id !== "" && id !== here);
      },
      there: async (station, op, args) => answerText(await bus.ask(station, { method: READ, workspace, op, args, whole: true })),
    });
    // What moves the statistics or the Task index: the agents' spending (debounced 60s), a chat's messages (the
    // Router's too: its first in a chat makes the row `router`) and its turns, and where someone read a chat to (a done
    // chat its creator has not read is one the Task index says waits for them).
    const usage: Changes = (changed) =>
      store.subscribe((change) => {
        if (change.type === "usage") { changed(false); return; }
        const moved = movedOf(change);
        if (moved !== null) changed(true, moved);
      });
    const where: WhereIs = {
      sessionWs: (key) => { const row = store.getSession(key); return row === null ? undefined : agents.hub.wsOf(row) ?? ""; },
      chatSessions: (thread) => store.threadSessions(thread).map((m) => m.session),
    };
    // What moves workspace `ws`'s index: as `usage` says, a chat only when it is of `ws` (another workspace's moves
    // nothing of it, so its index reads nothing).
    const usageIn = (ws: string): Changes => (changed) =>
      store.subscribe((change) => {
        if (change.type === "usage") { changed(false); return; }
        const moved = movedOf(change);
        if (moved === null) return;
        if (moved === undefined) { changed(true); return; }
        const mine = movedIn(ws, moved.threads ?? [], moved.sessions ?? [], where);
        if (mine.threads.length + mine.sessions.length > 0) changed(true, mine);
      });
    yield* Effect.promise(() => CommaStats.makeDirs(data));
    // Keep the old database for Router deduplication across a downgrade. Its unscoped indexes are not sent.
    const legacy = yield* Effect.acquireRelease(
      Effect.sync(() => CommaStats.at(data, async () => ({ stations: [], unread: [] }), usage)),
      (s) => Effect.sync(() => s.close()),
    );
    // A connect of no workspace the station is in now must not receive another's index. Send an empty epoch so Comma
    // also removes rows that an older station already sent to this connect; the regular Task protocol remains there.
    const empty = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const db = new DatabaseSync(":memory:");
        db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
        return { db, stats: new RevIndex(db, "stats_index"), tasks: new RevIndex(db, "task_index"), start: () => {} };
      }),
      (index) => Effect.sync(() => index.db.close()),
    );
    // The general handover timeout can take sessions up before the older process really exits.
    const said = routerSaysAfter(agents.hub, legacy, previous.exited);
    // Another station of the workspace writing in one of this one's chats, for the Router of the Comma connect there.
    bus.on(SAY, async (peer: string, request: Json, workspace?: string) => {
      if (typeof workspace !== "string" || !within(workspace)) throw new Error("not this workspace");
      const w = request?.say;
      if (typeof w?.thread !== "number" || typeof w?.text !== "string" || w.text.trim() === "") throw new Error("no such write");
      let expectedCardSeq: number | undefined;
      if (w.expectedCardSeq !== undefined && w.expectedCardSeq !== null) {
        if (typeof w.expectedCardSeq !== "number" || !Number.isSafeInteger(w.expectedCardSeq) || w.expectedCardSeq <= 0) {
          throw new Error("no such write");
        }
        expectedCardSeq = w.expectedCardSeq;
      }
      const connect = String(w.connect ?? "comma");
      const requesterEmail = validRequesterEmail(w.requesterEmail);
      return {
        seq: said(workspace, {
          thread: w.thread,
          text: w.text,
          key: String(w.key ?? ""),
          requester: String(w.requester ?? "Router"),
          connect,
          connectScope: connectScope(peer, connect),
          ...(requesterEmail !== undefined ? { requesterEmail } : {}),
          ...(w.closeCard === true ? { closeCard: true } : {}),
          ...(expectedCardSeq !== undefined ? { expectedCardSeq } : {}),
        }),
      };
    });
    bus.on(READ_FILE, async (peer: string, request: Json, workspace?: string) => {
      if (typeof workspace !== "string" || !within(workspace)) throw new Error("not this workspace");
      member(cloud, peer, workspace);
      const r = request?.readFile;
      if (r === null || typeof r !== "object") throw new Error("no such file request");
      return await routerReadFile(agents.hub, data, workspace, {
        thread: Number(r.thread),
        seq: Number(r.seq),
        file: String(r.file ?? ""),
        offset: Number(r.offset ?? 0),
      });
    });
    const scopes = yield* Effect.acquireRelease(
      Effect.sync(() => new Map<string, { indexes: ReturnType<typeof workspaceIndex>["indexes"]; stats: CommaStats; chats: CommaChats }>()),
      (all) => Effect.sync(() => { for (const scope of all.values()) scope.stats.close(); }),
    );
    // Tracks quantized 30s buckets of when each viewer last read a chat on this station or a workspace peer so Comma
    // can suppress redundant ordinary notifications while the owner is actively using still.fail on any station.
    const activity = new OwnerActivity();
    const activeListeners = new Set<() => void>();
    const notifyActiveListeners = () => {
      for (const cb of [...activeListeners]) cb();
    };
    const workspaceViewers = (ws: string): Set<string> | null => {
      const state = cloud.rosterOf(ws)?.state;
      if (!state || state.members.size === 0) return null;
      const emails = new Set<string>();
      for (const m of state.members.values()) {
        if (typeof m?.email === "string" && m.email.trim() !== "") {
          emails.add(m.email.trim().toLowerCase());
        }
      }
      return emails.size > 0 ? emails : null;
    };
    // Another station telling that one of its chats moved or its spending changed, so any Comma connect here reads
    // those of it within a second, and refreshes cross-station owner activity.
    bus.on(CHANGED, async (peer: string, request: Json, workspace?: string) => {
      if (typeof workspace !== "string" || !within(workspace)) throw new Error("not this workspace");
      member(cloud, peer, workspace);
      scopes.get(workspace)?.stats.nudge(changedSaid(peer, request));
      if (activity.mergePeer(request?.active, store.now())) {
        notifyActiveListeners();
      }
      return { ok: true };
    });
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const notifier = peerChangeNotifier({
          workspaces: () =>
            [cloud.home(), ...cloud.fullMemberships().map((m) => m.workspace).sort()]
              .filter((ws): ws is string => typeof ws === "string" && ws !== "" && within(ws)),
          others: (ws) => readsFor(ws).others(),
          message: (ws, keys, spent) => changedFor(ws, keys, activity.localPayload(workspaceViewers(ws)), where, spent),
          send: (peer, message) => bus.ask(peer, message),
        });
        const stopStore = store.subscribe((change) => {
          if (change.type === "read" && activity.recordLocal(change.viewer, store.now())) {
            notifyActiveListeners();
          }
          // (this station's spending, told the workspace's other stations a minute after: they read it alone)
          if (change.type === "usage") notifier.usage();
          const moved = movedOf(change);
          if (moved !== null) notifier.nudge(moved);
        });
        return () => {
          stopStore();
          notifier.close();
        };
      }),
      (stop) => Effect.sync(stop),
    );
    const scope = (workspace: string) => {
      const had = scopes.get(workspace);
      if (had !== undefined) return had;
      const reads = readsFor(workspace);
      const index = workspaceIndex(data, workspace, () => within(workspace), () => scopeVersion, workspaceRead(reads), usageIn(workspace));
      const chats: CommaChats = {
        read: (ref, after, limit) => routerReads(index.stats, reads, ref, after, limit),
        readFile: async (ref, seq, file, offset) => {
          if (!within(workspace)) throw new Error("the workspace changed while reading");
          const chat = chatOf(ref);
          if (chat === null) throw new Error("no such chat");
          if (chat.station === null) {
            return await routerReadFile(agents.hub, data, workspace, { thread: chat.thread, seq, file, offset });
          }
          return await bus.ask(chat.station, { method: READ_FILE, workspace, readFile: { thread: chat.thread, seq, file, offset } });
        },
        say: async (ref, text, key, requester, connect, closeCard, expectedCardSeq, requesterEmail) => {
          if (!within(workspace)) throw new Error("the workspace changed while writing");
          const chat = chatOf(ref);
          if (chat === null) throw new Error("no such chat");
          const validEmail = validRequesterEmail(requesterEmail);
          const w = {
            thread: chat.thread,
            text,
            key: key === "" ? "" : `${connect}:${key}`,
            requester,
            connect,
            ...(validEmail !== undefined ? { requesterEmail: validEmail } : {}),
            ...(closeCard === true ? { closeCard: true } : {}),
            ...(expectedCardSeq !== undefined ? { expectedCardSeq } : {}),
          };
          if (chat.station === null) return { seq: said(workspace, { ...w, connectScope: connectScope(cloud.state?.station ?? "", connect) }) };
          const got = await bus.ask(chat.station, { method: SAY, workspace, say: w });
          return { seq: got?.seq };
        },
      };
      const created = { ...index, chats };
      scopes.set(workspace, created);
      return created;
    };
    const onOwnerActiveChange = (changed: () => void) => {
      activeListeners.add(changed);
      return () => { activeListeners.delete(changed); };
    };
    const onScopeChange = (changed: () => void) => {
      let seen = scopeVersion;
      return cloud.listen(() => { if (seen !== scopeVersion) { seen = scopeVersion; changed(); } });
    };
    let sendCommaNotification: (connectId: string, method: string, params: Record<string, unknown>) => boolean = () => false;
    const cmft = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const rt = new CmftConnectRuntime({
          hub: agents.hub,
          store,
          dataDir: data,
          sendNotification: (connectId, method, params) => sendCommaNotification(connectId, method, params),
          connectServerUrl: (connectId) => commaConnects(config.raw()).find((c) => c.id === connectId && c.enabled)?.server ?? null,
        });
        rt.start();
        agents.hub.setExtraInstructions((key) => rt.extraInstructions(key));
        agents.hub.setHostIsolated((key) => rt.hostIsolated(key));
        agents.mcp.setSessionTools((session) => rt.resolveSessionToolsFor(session), (session) => rt.withheldFor(session));
        return rt;
      }),
      (rt) =>
        Effect.promise(async () => {
          agents.hub.setExtraInstructions(null);
          agents.hub.setHostIsolated(null);
          agents.mcp.setSessionTools(undefined);
          await rt.close();
        }),
    );
    const comma = yield* connectsPart((options) => makeComma({ ...options, scope, empty, home: () => cloud.home(), within,
      scopeVersion: () => scopeVersion, onScopeChange, previousExited: previous.exited,
      name: (ws) => {
        const m = cloud.membership(ws ?? cloud.home() ?? "");
        return m === null ? hostname() : `${m.workspace_name} · ${m.name === "" ? hostname() : m.name}`;
      },
      ownerEmail: (ws) => {
        const state = cloud.rosterOf(ws ?? cloud.home() ?? null)?.state;
        if (!state || state.members.size !== 1) return null;
        const only = state.members.values().next().value;
        return typeof only?.email === "string" ? only.email : null;
      },
      workspaceMeta: (ws) => {
        const target = ws ?? cloud.home();
        if (target === null) return null;
        const m = cloud.membership(target);
        return m === null ? null : workspaceMetaOf(m, cloud.state?.station ?? "");
      },
      onWorkspaceMetaChange: (changed) => cloud.listen(() => changed()),
      ownerActiveAt: (_ws, owner) => activity.get(owner),
      onOwnerActiveChange,
      modelsVersion: () => agents.hub.config().profiles,
      stationId: () => cloud.state?.station ?? null,
      // A Task Comma asks to run on another station of the connect's workspace: asked there, as long as it is one.
      peers: (ws, connect) => ({
        self: () => cloud.state?.station ?? null,
        check: (station) => {
          if (!within(ws)) throw new Error("the workspace changed; retry");
          member(cloud, station, ws);
        },
        ask: (station, op, params) => bus.ask(station, { method: TASK, workspace: ws, connect, op, params }),
      }),
      cmft,
      onMcp: (connectId, spec) => {
        if (!agents.managedMcp) return;
        const key = `comma:${connectId}`;
        if (spec !== null) void agents.managedMcp.setDynamicServer(key, spec);
        else void agents.managedMcp.clearDynamicServer(key);
      } }), { kind: "comma", shown: (c, raw) => c.shown(raw), entry: commaEntry });
    // The Tasks other stations' connects hand this one (relayed.ts): their connects the hub's, their surfaces asking
    // Comma through those stations.
    const relayed = new RelayedTasks({
      tasks: comma.tasks, store,
      models: (ws) => modelsRun(agents.hub.profilesIn(ws), null),
      within,
      receive: (connect, event) => agents.receive(connect, event),
      ask: (station, request) => bus.ask(station, request),
    });
    agents.surfaces((id) => relayed.surface(id));
    agents.connects(() => relayed.connects());
    bus.on(TASK, async (peer: string, request: Json, workspace?: string) => {
      if (typeof workspace !== "string" || !within(workspace)) throw new Error("not this workspace");
      member(cloud, peer, workspace);
      return await relayed.serve(peer, workspace, String(request?.connect ?? ""), String(request?.op ?? ""), request?.params ?? {});
    });
    // The station a Task of a connect here runs on asking Comma of it: only that station, of that Task.
    bus.on(TASK_BACK, async (peer: string, request: Json, workspace?: string) => {
      if (typeof workspace !== "string" || !within(workspace)) throw new Error("not this workspace");
      member(cloud, peer, workspace);
      const surface = comma.chat(String(request?.connect ?? ""));
      if (!(surface instanceof CommaSurface)) throw new Error("that connect does not run on this station");
      return await surface.answerBack(peer, workspace, String(request?.op ?? ""), request?.params ?? {});
    });
    sendCommaNotification = (connectId, method, params) => comma.sendNotification(connectId, method, params);
    yield* Effect.acquireRelease(
      Effect.sync(() => agents.hub.setTaskMemory((key) => comma.tasks.memoryBySession(key))),
      () => Effect.sync(() => agents.hub.setTaskMemory(null)),
    );
    // (what offers Comma as a platform in the connect wizard: a station from before says nothing)
    parts.overview("comma", () => true);
    parts.routes(
      commaRoutes({
        config, data,
        hub: () => agents.hub,
        overview: (viewer, lang) => agents.overview(viewer, lang),
        place: () => agents.place(),
        heldBy: agents.heldBy,
      }),
    );
  }),
);
