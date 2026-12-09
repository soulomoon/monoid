// Chats shared with other workspaces (src/xshare/index.ts): two workspaces' stations, each told only
// its own workspace's roster, and the station transport as a direct call that checks what peer.ts checks (a station of
// another workspace is asked only when this one shares chats with it or from it).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Refused } from "../src/jobs/remote.ts";
import { ChatShares } from "../src/xshare/index.ts";
import { Cloud } from "../src/cloud/state.ts";
import { liveShare, toChatShare, XSHARE_IDLE_MS } from "../src/store/rows.ts";

const X = "x".repeat(64);
const X2 = "2".repeat(64);
const P = "p".repeat(64);
const Q = "q".repeat(64);
const R = "r".repeat(64);
const S = "s".repeat(64);
const W1 = "01W1";
const W2 = "01W2";

/// What the control plane says of one workspace: its stations.
class Roster {
  listeners = new Set<() => void>();
  workspace: string;
  name: string;
  stations: { id: string; name: string }[];
  constructor(workspace: string, name: string, stations: { id: string; name: string }[]) {
    this.workspace = workspace;
    this.name = name;
    this.stations = stations;
  }
  cloudFor(station: string) {
    const roster = this;
    // On Cloud's own methods (memberships, home…), its state this roster.
    return Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() {
        return { station, workspace: roster.workspace, workspace_name: roster.name, peers: roster.stations, revocations: [] } as any;
      },
      listen(f: () => void) {
        roster.listeners.add(f);
        return () => roster.listeners.delete(f);
      },
    })) as any;
  }
  tell() {
    for (const f of this.listeners) f();
  }
}

/// The store's chat_shares, as the module uses it.
class Shares {
  rows = new Map<string, any>();
  chatShare(k: string) {
    return this.rows.get(k) ?? null;
  }
  chatShares() {
    return new Map(this.rows);
  }
  setChatShare(k: string, to: any[], write: boolean, by: string, thread: number | null = null) {
    if (to.length === 0) this.rows.delete(k);
    else this.rows.set(k, { to, write, by, at: 1, thread });
  }
  // Each chat here goes by its own key alone: the one chat its share gives.
  shareCandidates(k: string) {
    return [{ id: k.length, home: k }];
  }
  // Shares lapse in the real store (xshare-hub.test.ts): here none does.
  chatShareLapsed() {
    return false;
  }
  lapsedShareWorkspaces() {
    return new Set<string>();
  }
  usedChatShare() {}
  lapseChatShares() {
    return null;
  }
  subscribe() {
    return () => {};
  }
  getThread() {
    return null;
  }
}

type Station = { id: string; roster: Roster; xshare: ChatShares; inbox: any[] };
const all = new Map<string, Station>();
const down = new Set<string>();

function station(id: string, roster: Roster): Station {
  const inbox: any[] = [];
  const store = new Shares();
  const me: Station = { id, roster, inbox, xshare: null as any };
  me.xshare = new ChatShares({
    data: mkdtempSync(join(tmpdir(), "xshare-")),
    store: store as any,
    cloud: roster.cloudFor(id),
    ask: async (to, request) => {
      const other = all.get(to);
      if (!other || down.has(to)) throw new Error("peer unavailable");
      const workspace = typeof request?.workspace === "string" ? request.workspace : roster.workspace;
      // peer.ts: this workspace's stations, or another's this station shares chats with.
      if (workspace === roster.workspace) {
        if (!roster.stations.some((s) => s.id === to) || other.roster !== roster) throw new Error("peer is not another station in this workspace");
        return other.xshare.inside(id, request);
      }
      if (!me.xshare.reaches(to, workspace)) throw new Error("that station is of another workspace that shares no chat with this one");
      if (other.roster.workspace !== workspace) throw new Error("station is outside this workspace");
      try {
        return await other.xshare.outside(id, request);
      } catch (e) {
        throw new Refused((e as Error).message);
      }
    },
    link: (chat) => `https://app.still.fail/o/${roster.workspace}/${id}/${chat}`,
    title: (chat) => `title of ${chat}`,
    touches: (request) => [(request.args as { chat?: unknown } | undefined)?.chat ?? request.chat ?? request.to].filter((c): c is string => typeof c === "string"),
    inbox: async (peer, request) => (inbox.push({ peer, request }), { ok: true }),
  });
  all.set(id, me);
  return me;
}

const settle = async (...stations: Station[]) => {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setImmediate(r));
    await Promise.all(stations.map((s) => s.xshare.reconcile()));
  }
};

/// Asks `to` as `from` would over the transport (as another workspace's station), for `from`'s workspace (`as`)
/// unless the request names one.
const outside = (from: Station, to: Station, request: any) => to.xshare.outside(from.id, "as" in request ? request : { ...request, as: from.roster.workspace });

test("one workspace more is added to the share kept with that very chat, never to what a page took from another chat", async () => {
  all.clear();
  down.clear();
  const w1 = new Roster(W1, "Team", [{ id: X, name: "studio" }]);
  const w2 = new Roster(W2, "Home", [{ id: P, name: "laptop" }]);
  const w3 = new Roster("01W3", "Third", [{ id: Q, name: "desk" }]);
  const x = station(X, w1);
  // Chat A (thread 2) of key c1 is shared with W2 to write in.
  await x.xshare.share("c1", [{ workspace: W2, name: "Home", stations: w2.stations }], true, "a@x", 2);
  // W3 added for another chat of the same key (thread 9): it gets W3 alone, to read; W2 and its writing stay A's.
  const other = await x.xshare.add("c1", { workspace: "01W3", name: "Third", stations: w3.stations }, "a@x", 9);
  assert.deepEqual([other?.to.map((t) => t.workspace), other?.write], [["01W3"], false]);
  // Added for A itself: W2 and its writing kept, W3 with them.
  await x.xshare.share("c1", [{ workspace: W2, name: "Home", stations: w2.stations }], true, "a@x", 2);
  const same = await x.xshare.add("c1", { workspace: "01W3", name: "Third", stations: w3.stations }, "a@x", 2);
  assert.deepEqual([same?.to.map((t) => t.workspace), same?.write], [[W2, "01W3"], true]);
});

test("a chat shared with another workspace reaches its stations once a member said to take it, and is read-only unless written to", async () => {
  all.clear();
  down.clear();
  const w1 = new Roster(W1, "Team", [{ id: X, name: "studio" }, { id: X2, name: "mini" }]);
  const w2 = new Roster(W2, "Home", [{ id: P, name: "laptop" }, { id: Q, name: "desk" }]);
  const x = station(X, w1);
  station(X2, w1);
  const p = station(P, w2);
  const q = station(Q, w2);

  await x.xshare.share("c1", [{ workspace: W2, name: "Home", stations: w2.stations }], false, "a@x");
  await settle(x, p, q);
  // Nobody in W2 said to take chats from X yet: refused.
  assert.deepEqual(p.xshare.borrowed(), []);
  await p.xshare.trust(W1, "Team", X, "studio");
  await settle(p);
  assert.deepEqual(p.xshare.borrowed().map((b) => [b.chat, b.workspaceName, b.write, b.link]), [["c1", "Team", false, `https://app.still.fail/o/${W1}/${X}/c1`]]);
  // Q hears X when X tells it again, and takes P's word that W2 takes chats from it.
  await settle(x, q);
  assert.deepEqual(q.xshare.borrowed().map((b) => b.chat), ["c1"]);

  // Reading the shared chat is let through; another chat, writing, a task, a station of no workspace it is shared with: not.
  await outside(p, x, { method: "session.read", tool: "chat_read", args: { chat: "c1" } });
  assert.equal(x.inbox.length, 1);
  await assert.rejects(outside(p, x, { method: "session.read", tool: "chat_read", args: { chat: "c2" } }), /not shared with your workspace/);
  await assert.rejects(outside(p, x, { method: "session.message", to: "c1", toWorkspace: W1, text: "hi" }), /read only/);
  await assert.rejects(outside(p, x, { method: "task.prepare" }), /not open to other workspaces/);
  await assert.rejects(outside(p, x, { method: "session.create" }), /not open to other workspaces/);
  await assert.rejects(outside(p, x, { method: "session.archive", chat: "c1" }), /not open to other workspaces/);
  const s = station(S, new Roster("01W3", "Else", [{ id: S, name: "stranger" }]));
  await assert.rejects(outside(s, x, { method: "session.read", tool: "chat_read", args: { chat: "c1" } }), /shares no chat with your workspace/);
  // A station nobody vouched for cannot list chats at P.
  await assert.rejects(outside(s, p, { method: "xshare.changed", chat: "evil", from: "01W3", link: `https://app.still.fail/o/01W3/${S}/evil`, version: 1 }), /no member/);
  assert.deepEqual(p.xshare.borrowed().map((b) => b.chat), ["c1"]);

  // Written to once allowed.
  await x.xshare.share("c1", [{ workspace: W2, name: "Home", stations: w2.stations }], true, "a@x");
  await settle(x, p, q);
  await outside(p, x, { method: "session.message", to: "c1", toWorkspace: W1, text: "hi" });
  assert.equal(x.inbox.length, 2);
  assert.equal(p.xshare.borrowed()[0]!.write, true);

  // No longer shared: each station hears it, and is refused.
  await x.xshare.share("c1", [], false, "a@x");
  await settle(x, p, q);
  assert.deepEqual(p.xshare.borrowed(), []);
  assert.deepEqual(q.xshare.borrowed(), []);
  await assert.rejects(outside(p, x, { method: "session.read", tool: "chat_read", args: { chat: "c1" } }));
});

test("the stations of the workspace a chat is shared with are kept current by them, not by the control plane", async () => {
  all.clear();
  down.clear();
  const w1 = new Roster(W1, "Team", [{ id: X, name: "studio" }]);
  const w2 = new Roster(W2, "Home", [{ id: P, name: "laptop" }, { id: Q, name: "desk" }]);
  const x = station(X, w1);
  const p = station(P, w2);
  const q = station(Q, w2);
  await p.xshare.trust(W1, "Team", X, "studio");
  await x.xshare.share("c1", [{ workspace: W2, name: "Home", stations: w2.stations }], false, "a@x");
  await settle(x, p, q);
  assert.equal(q.xshare.borrowed().length, 1);

  // R joins W2, Q leaves it: W2's stations tell X, which tells R and refuses Q.
  w2.stations = [{ id: P, name: "laptop" }, { id: R, name: "new" }];
  const r = station(R, w2);
  w2.tell();
  await settle(p, r, x);
  await settle(x, r);
  assert.deepEqual(r.xshare.borrowed().map((b) => b.chat), ["c1"]);
  await assert.rejects(outside(q, x, { method: "session.read", tool: "chat_read", args: { chat: "c1" } }), /shares no chat/);
  await outside(r, x, { method: "session.read", tool: "chat_read", args: { chat: "c1" } });

  // Away when it was shared: told once it is back.
  down.add(R);
  await x.xshare.share("c2", [{ workspace: W2, name: "Home", stations: w2.stations }], false, "a@x");
  await settle(x, p);
  assert.deepEqual(r.xshare.borrowed().map((b) => b.chat), ["c1"]);
  down.delete(R);
  await settle(x, r);
  assert.deepEqual(r.xshare.borrowed().map((b) => b.chat).sort(), ["c1", "c2"]);
});

test("a session that wrote to another workspace may be answered by it, no other", async () => {
  all.clear();
  down.clear();
  const w1 = new Roster(W1, "Team", [{ id: X, name: "studio" }]);
  const w2 = new Roster(W2, "Home", [{ id: P, name: "laptop" }]);
  const x = station(X, w1);
  const p = station(P, w2);
  await p.xshare.trust(W1, "Team", X, "studio");
  await x.xshare.share("c1", [{ workspace: W2, name: "Home", stations: w2.stations }], true, "a@x");
  await settle(x, p);
  // P's session s1 writes to c1: addressed to W1, and X may answer s1 from now on.
  const sent = await p.xshare.send(X, { method: "session.message", session: "s1", to: "c1", toWorkspace: W1 }, async (r) => r);
  assert.deepEqual(sent, { method: "session.message", session: "s1", to: "c1", toWorkspace: W1, workspace: W1, as: W2 });
  // One not taken lets it answer no other.
  await assert.rejects(p.xshare.send(X, { method: "session.message", session: "s2", to: "c1", toWorkspace: W1 }, async () => Promise.reject(new Error("refused"))), /refused/);
  assert.equal(x.xshare.address(P, { method: "session.message", session: "c1", to: "s1", toWorkspace: W2 }).workspace, W2);
  // Missing or empty toWorkspace is refused with an "update this station" error on outside ingress (never defaults to envelope workspace).
  await assert.rejects(outside(x, p, { method: "session.message", session: "c1", to: "s1", text: "missing tw" }), /update this station/);
  await assert.rejects(outside(x, p, { method: "session.message", session: "c1", to: "s1", toWorkspace: "", text: "empty tw" }), /update this station/);
  await assert.rejects(outside(x, p, { method: "session.put", session: "c1", to: "s1", id: "f1", offset: 0, data: "", final: true }), /update this station/);
  await assert.rejects(outside(x, p, { method: "session.put", session: "c1", to: "s1", toWorkspace: "", id: "f1", offset: 0, data: "", final: true }), /update this station/);
  await assert.rejects(outside(x, p, { method: "session.message", session: "c1", to: "s1", toWorkspace: 123, text: "bad tw" }), /invalid target workspace/);
  await assert.rejects(outside(x, p, { method: "session.message", session: "c1", to: "s1", toWorkspace: W2, as: 123, text: "bad as" }), /invalid caller workspace/);
  assert.equal(p.inbox.length, 0);
  // Without saying which of its workspaces it answers for: refused, the way an older station is told to update.
  await assert.rejects(outside(x, p, { method: "session.message", session: "c1", to: "s1", toWorkspace: W2, text: "no as", as: undefined }), /caller's workspace: update this station/);
  // For another workspace of X's than the one s1 wrote to: not an answer.
  await assert.rejects(outside(x, p, { method: "session.message", session: "c1", to: "s1", toWorkspace: W2, text: "other ws", as: "01W9" }), /shares no chat/);
  assert.equal(p.inbox.length, 0);
  await outside(x, p, { method: "session.message", session: "c1", to: "s1", toWorkspace: W2, text: "answer" });
  assert.equal(p.inbox.length, 1);
  await assert.rejects(outside(x, p, { method: "session.message", session: "c1", to: "s2", toWorkspace: W2, text: "unasked" }), /shares no chat/);
  // A station of this workspace is asked as before: nothing added.
  assert.deepEqual(p.xshare.address(P, { method: "session.read" }), { method: "session.read" });
  // One asking for a workspace of its own it says (`as`) reaches what is shared with that one.
  await outside(p, x, { method: "session.read", args: { chat: "c1" }, as: W2 });
  await assert.rejects(outside(p, x, { method: "session.read", args: { chat: "c1" }, as: "01W9" }), /shares no chat/);
});

test("the pages share a chat (its starter or a manager) and say which station to take chats from; its view says with whom", async () => {
  const { Admin } = await import("../src/api/admin.ts");
  const { Store } = await import("../src/store/store.ts");
  const { openStore } = await import("./reference/store.ts");
  const { thread: threadView } = await import("./reference/sessions.ts");
  const dir = mkdtempSync(join(tmpdir(), "xshare-routes-"));
  const store = Store.open(join(dir, "stillfail.db"), join(dir, "archive"));
  store.insertSession({ key: "s1", connect: "ds", runtime: "claude", profile: "cc", workspace: "/w/s1", token: "t", createdAt: 1, lastActiveAt: 1 });
  const chat = store.openThreadOf("ember", "CHAT", "1.1", null, "a@x", "s1");
  const roster = new Roster(W1, "Team", [{ id: X, name: "studio" }]);
  const xshare = new ChatShares({
    data: dir, store, cloud: roster.cloudFor(X),
    ask: async () => {
      throw new Error("peer unavailable");
    },
    link: (c) => `https://app.still.fail/o/${W1}/${X}/${c}`, title: (c) => c, touches: () => [], inbox: async () => ({}),
  });
  const admin = new Admin({ names: new Map(), read: async () => "{}" } as any, { store, agents: { xshare } as any });
  const ask = async (email: string, role: string, method: string, path: string, body: unknown) => {
    const viewer = { sub: email, email, name: email, role, workspace: W1, device: "d" };
    const a = await admin.handle({ method, path, query: [], headers: {}, body: Buffer.from(JSON.stringify(body)), viewer, lang: "en" } as any);
    return [a.status, JSON.parse(String(a.body))] as const;
  };
  const to = [{ workspace: W2, name: "Home", stations: [{ id: P, name: "laptop" }] }];
  const notStarter = await ask("b@x", "member", "PUT", "/sessions/s1/xshare", { to, write: false });
  assert.equal(notStarter[0], 403);
  assert.deepEqual(notStarter[1].errorCode, { key: "station.refused.share.starterOnly" });
  const noChat = await ask("a@x", "member", "PUT", "/sessions/nope/xshare", { to, write: false });
  assert.equal(noChat[0], 404);
  assert.deepEqual(noChat[1].errorCode, { key: "station.refused.xshare.noChat" });
  assert.equal(noChat[1].error, "no chat goes by nope on this station: share the chat from its own page");
  assert.equal((await ask("a@x", "member", "PUT", "/sessions/s1/xshare", { to: [{ workspace: W1, name: "self", stations: [{ id: P, name: "x" }] }], write: false }))[0], 400);
  const [status, body] = await ask("a@x", "member", "PUT", "/sessions/s1/xshare", { to, write: true });
  assert.equal(status, 200);
  assert.deepEqual([body.xshare.to, body.xshare.write, body.xshare.by], [[{ workspace: W2, name: "Home" }], true, "a@x"]);
  const reader = openStore(dir);
  const view = threadView(reader, { sub: "a", email: "a@x", name: "A", role: "member", workspace: W1, device: "d" }, String(chat.id), "en");
  assert.deepEqual([view.xshare.to, view.xshare.write], [[{ workspace: W2, name: "Home" }], true]);
  // The chats' rows say it too, by the workspaces' ids.
  const { chats } = await import("./reference/views.ts");
  const viewer = { sub: "a", email: "a@x", name: "A", role: "member", workspace: W1, device: "d" };
  assert.deepEqual(chats(reader, viewer, false).find((r: any) => r.id === "s1")?.xshare, { to: [W2], write: true });
  // A manager may stop it.
  assert.deepEqual(await ask("c@x", "admin", "PUT", "/sessions/s1/xshare", { to: [], write: false }), [200, { xshare: null }]);
  assert.equal(threadView(reader, { sub: "a", email: "a@x", name: "A", role: "member", workspace: W1, device: "d" }, String(chat.id), "en").xshare, null);
  assert.equal(chats(reader, viewer, false).find((r: any) => r.id === "s1")?.xshare, undefined);
  // Each other refusal of the route says its code between the error and the end of the body.
  const raw = async (email: string, role: string, body: unknown, key = "s1") => {
    const viewer = { sub: email, email, name: email, role, workspace: W1, device: "d" };
    const a = await admin.handle({ method: "PUT", path: `/sessions/${key}/xshare`, query: [], headers: {}, body: Buffer.from(JSON.stringify(body)), viewer, lang: "en" } as any);
    return [a.status, String(a.body)] as const;
  };
  const refusal = (status: number, error: string, key: string) => [status, JSON.stringify({ error, errorCode: { key: `station.refused.${key}` } })];
  // A share kept for a key no chat goes by any more is stopped by a manager alone.
  store.setChatShare("gone", [{ workspace: W2, name: "Home" }], false, "a@x");
  assert.deepEqual(await raw("b@x", "member", { to: [] }, "gone"), refusal(403, "only a workspace owner or admin may stop this share", "xshare.stopManagersOnly"));
  // A conversation the key does not give is not shared by itself.
  assert.deepEqual(await raw("a@x", "member", { to, write: false, thread: 9999 }), refusal(409, "this conversation cannot be shared by itself: it goes by an agent of another chat; start a chat for this work and share it", "xshare.notItself"));
  // A key whose agent goes by two conversations, none named: a core from before is told to update.
  const second = store.openThread("ember", "CHAT", "2.2", null, "a@x");
  store.joinThread(second.id, "s1", "ds");
  assert.deepEqual(await raw("a@x", "member", { to, write: false }), refusal(409, "this chat's agent goes by more than one conversation: update the app to share it", "xshare.updateApp"));
  // One chat shared, the other asked for: the first is stopped first.
  assert.equal((await raw("a@x", "member", { to, write: false, thread: chat.id }))[0], 200);
  assert.deepEqual(await raw("a@x", "member", { to, write: false, thread: second.id }), refusal(409, "another chat of this agent is shared: stop sharing that one first", "xshare.otherShared"));
  // Any member says this workspace takes chats from a station of another.
  assert.deepEqual(await ask("b@x", "member", "PUT", "/xshare/hosts", { workspace: W2, name: "Home", station: P, stationName: "laptop" }), [200, { ok: true }]);
  assert.equal((await ask("b@x", "member", "PUT", "/xshare/hosts", { workspace: W1, name: "self", station: P }))[0], 400);
  assert.equal(xshare.workspaceOf(P), W2);
  await xshare.close();
  store.close();
});

test("a share kept from before its uses were noted counts from when it was last changed", () => {
  const row = { shared: JSON.stringify([{ workspace: W2, name: "Two" }]), write: 0, by: "a@example.com", at: 1000 };
  assert.equal(liveShare(toChatShare(row), 1000 + XSHARE_IDLE_MS - 1)?.to.length, 1);
  assert.equal(liveShare(toChatShare(row), 1000 + XSHARE_IDLE_MS), null);
  const used = { ...row, shared: JSON.stringify([{ workspace: W2, name: "Two", used: 5000 }]) };
  assert.equal(liveShare(toChatShare(used), 1000 + XSHARE_IDLE_MS)?.to[0]?.used, 5000);
});

test("a multi-workspace host station shares chats from multiple source workspaces to the same target workspace", async () => {
  const W3 = "01W3";
  const W9 = "01W9";
  type MultiStation = { id: string; workspaces: Map<string, Roster>; chatWs: Map<string, string>; xshare: ChatShares; dir: string };
  const net = new Map<string, MultiStation>();
  const makeCloud = (id: string, rosters: Roster[]) => {
    const [home, ...joined] = rosters;
    const listeners = new Set<() => void>();
    return Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() {
        return {
          station: id,
          workspace: home!.workspace,
          workspace_name: home!.name,
          peers: home!.stations,
          revocations: [],
          joined: joined.map((r) => ({ workspace: r.workspace, workspace_name: r.name, peers: r.stations, revocations: [] })),
        } as any;
      },
      listen(f: () => void) {
        listeners.add(f);
        return () => listeners.delete(f);
      },
    })) as any;
  };
  const makeStation = (id: string, rosters: Roster[], preState?: Record<string, unknown>): MultiStation => {
    const dir = mkdtempSync(join(tmpdir(), "xshare-mws-"));
    if (preState) {
      mkdirSync(join(dir, "xshare"), { recursive: true });
      writeFileSync(join(dir, "xshare", "state.json"), JSON.stringify(preState));
    }
    const store = new Shares();
    const chatWs = new Map<string, string>();
    const workspaces = new Map(rosters.map((r) => [r.workspace, r]));
    const me: MultiStation = { id, workspaces, chatWs, xshare: null as any, dir };
    me.xshare = new ChatShares({
      data: dir,
      store: store as any,
      cloud: makeCloud(id, rosters),
      chatWs: (chat) => chatWs.get(chat) ?? rosters[0]!.workspace,
      ask: async (to, request) => {
        if (to === id) throw new Error("peer is not another station in this workspace");
        const other = net.get(to);
        if (!other) throw new Error("peer unavailable");
        const ws = typeof request?.workspace === "string" ? request.workspace : rosters[0]!.workspace;
        const own = workspaces.get(ws);
        if (own) {
          if (!own.stations.some((s) => s.id === to) || !other.workspaces.has(ws)) throw new Error("peer is not another station in this workspace");
          return other.xshare.inside(id, request, ws);
        }
        if (!me.xshare.reaches(to, ws)) throw new Error("that station is of another workspace that shares no chat with this one");
        if (!other.workspaces.has(ws)) throw new Error("station is outside this workspace");
        try {
          return await other.xshare.outside(id, request, ws);
        } catch (e) {
          throw new Refused((e as Error).message);
        }
      },
      link: (chat) => `https://app.still.fail/o/${chatWs.get(chat) ?? rosters[0]!.workspace}/${id}/${chat}`,
      title: (chat) => `title of ${chat}`,
      touches: (request) => [(request.args as { chat?: unknown } | undefined)?.chat ?? request.chat ?? request.to].filter((c): c is string => typeof c === "string"),
      inbox: async () => ({ ok: true }),
    });
    net.set(id, me);
    return me;
  };
  const sync = async (...xs: MultiStation[]) => {
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setImmediate(r));
      await Promise.all(xs.map((s) => s.xshare.reconcile()));
    }
  };

  // X belongs to W1, W3, AND W2 (same station also in the target workspace); P and Q belong to W2.
  const w1 = new Roster(W1, "Alpha", [{ id: X, name: "studio" }]);
  const w3 = new Roster(W3, "Beta", [{ id: X, name: "studio" }]);
  const w2 = new Roster(W2, "Target", [{ id: X, name: "studio" }, { id: P, name: "laptop" }, { id: Q, name: "desk" }]);
  const x = makeStation(X, [w1, w3, w2]);
  // Q starts with a legacy `<as>/<station>` host entry trusting X for W1 (pre-upgrade disk state).
  const p = makeStation(P, [w2]);
  const q = makeStation(Q, [w2], {
    hosts: { [`${W2}/${X}`]: { workspace: W1, name: "Alpha", stationName: "studio", as: W2 } },
  });

  x.chatWs.set("c1", W1);
  x.chatWs.set("c3", W3);

  // 1. Share W1 chat c1 with W2; P trusts (X, W1). Both P and Q receive c1.
  await x.xshare.share("c1", [{ workspace: W2, name: "Target", stations: w2.stations }], false, "a@x");
  await p.xshare.trust(W1, "Alpha", X, "studio", W2);
  await sync(x, p, q);
  assert.deepEqual(p.xshare.borrowed(W2).map((b) => [b.chat, b.workspace]), [["c1", W1]]);
  assert.deepEqual(q.xshare.borrowed(W2).map((b) => [b.chat, b.workspace]), [["c1", W1]]);

  // 2. Share W3 chat c3 from the SAME host station X with W2; client only tells X (the first reachable station of W2)
  //    via PUT /xshare/hosts. P and Q ask peers via xshare.trusts(from=W3) and accept c3 without clobbering c1.
  await x.xshare.share("c3", [{ workspace: W2, name: "Target", stations: w2.stations }], true, "b@x");
  await x.xshare.trust(W3, "Beta", X, "studio", W2);
  await sync(x, p, q);
  assert.deepEqual(p.xshare.borrowed(W2).map((b) => [b.chat, b.workspace]).sort(), [["c1", W1], ["c3", W3]]);
  assert.deepEqual(q.xshare.borrowed(W2).map((b) => [b.chat, b.workspace]).sort(), [["c1", W1], ["c3", W3]]);
  assert.deepEqual(x.xshare.borrowed(W2).map((b) => [b.chat, b.workspace]).sort(), [["c1", W1], ["c3", W3]]);

  // 3. Re-trusting (X, W1) on P triggers xshare.list for W1 only and does not wipe W3's borrowed chat c3.
  await p.xshare.trust(W1, "Alpha", X, "studio", W2);
  await sync(x, p, q);
  assert.deepEqual(p.xshare.borrowed(W2).map((b) => [b.chat, b.workspace]).sort(), [["c1", W1], ["c3", W3]]);

  // 4. An untrusted third workspace W9 from X is still rejected with the workspace-mismatch error.
  await assert.rejects(
    q.xshare.outside(X, { method: "xshare.changed", chat: "c9", from: W9, link: `https://app.still.fail/o/${W9}/${X}/c9`, version: 1 }, W2),
    /your station is not of the workspace it was said to be/,
  );

  // 5. Unsharing c1 removes only c1 while keeping c3.
  await x.xshare.share("c1", [], false, "a@x");
  await sync(x, p, q);
  assert.deepEqual(p.xshare.borrowed(W2).map((b) => b.chat), ["c3"]);
  assert.deepEqual(q.xshare.borrowed(W2).map((b) => b.chat), ["c3"]);

  // 6. An outsider station (not in W1/W3) addresses each request to the matching workspace on multi-workspace host X.
  const w4 = new Roster("01W4", "Outsider", [{ id: R, name: "remote" }]);
  const r = makeStation(R, [w4]);
  await r.xshare.trust(W1, "Alpha", X, "studio", "01W4");
  await r.xshare.trust(W3, "Beta", X, "studio", "01W4");
  await x.xshare.share("c1", [{ workspace: "01W4", name: "Outsider", stations: w4.stations }], true, "a@x");
  await x.xshare.share("c3", [{ workspace: "01W4", name: "Outsider", stations: w4.stations }], true, "b@x");
  await sync(x, r);
  assert.deepEqual(r.xshare.borrowed("01W4").map((b) => [b.chat, b.workspace]).sort(), [["c1", W1], ["c3", W3]]);
  assert.equal(r.xshare.address(X, { method: "session.read", args: { chat: `https://app.still.fail/o/${W1}/${X}/c1` } }).workspace, W1);
  assert.equal(r.xshare.address(X, { method: "session.read", args: { chat: `https://app.still.fail/o/${W3}/${X}/c3` } }).workspace, W3);
  assert.equal(r.xshare.address(X, { method: "session.message", session: "s1", to: "c1", toWorkspace: W1 }).workspace, W1);
  assert.equal(r.xshare.address(X, { method: "session.message", session: "s1", to: "c3", toWorkspace: W3 }).workspace, W3);
  assert.notEqual(r.xshare.address(X, { method: "session.read", args: { chat: `https://app.still.fail/o/${W9}/${X}/evil` } }).workspace, W9);

  // 7. Sharing one chat with two workspaces that share a station delivers and revokes per target workspace.
  const w5 = new Roster("01W5", "SharedA", [{ id: S, name: "dual" }]);
  const w6 = new Roster("01W6", "SharedB", [{ id: S, name: "dual" }]);
  const s = makeStation(S, [w5, w6]);
  await s.xshare.trust(W1, "Alpha", X, "studio", "01W5");
  await s.xshare.trust(W1, "Alpha", X, "studio", "01W6");
  await x.xshare.share("c1", [
    { workspace: "01W5", name: "SharedA", stations: w5.stations },
    { workspace: "01W6", name: "SharedB", stations: w6.stations },
  ], false, "a@x");
  await sync(x, s);
  assert.deepEqual(s.xshare.borrowed("01W5").map((b) => b.chat), ["c1"]);
  assert.deepEqual(s.xshare.borrowed("01W6").map((b) => b.chat), ["c1"]);
  await x.xshare.share("c1", [{ workspace: "01W6", name: "SharedB", stations: w6.stations }], false, "a@x");
  await sync(x, s);
  assert.deepEqual(s.xshare.borrowed("01W5"), []);
  assert.deepEqual(s.xshare.borrowed("01W6").map((b) => b.chat), ["c1"]);

  await Promise.all([x, p, q, r, s].map((st) => st.xshare.close()));
});

test("real xshare.changed delivery and real cross-workspace read on multi-workspace host", async () => {
  const W3 = "01W3";
  const W4 = "01W4";
  const W9 = "01W9";
  type MultiStation = {
    id: string;
    workspaces: Map<string, Roster>;
    chatWs: Map<string, string>;
    xshare: ChatShares;
    ask: (to: string, request: any) => Promise<any>;
    inbox: { peer: string; request: any }[];
  };
  const net = new Map<string, MultiStation>();
  const makeCloud = (id: string, rosters: Roster[]) => {
    const [home, ...joined] = rosters;
    return Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() {
        return {
          station: id,
          workspace: home!.workspace,
          workspace_name: home!.name,
          peers: home!.stations,
          revocations: [],
          joined: joined.map((r) => ({ workspace: r.workspace, workspace_name: r.name, peers: r.stations, revocations: [] })),
        } as any;
      },
      listen: () => () => {},
    })) as any;
  };
  const makeStation = (id: string, rosters: Roster[]): MultiStation => {
    const dir = mkdtempSync(join(tmpdir(), "xshare-real-"));
    const store = new Shares();
    const chatWs = new Map<string, string>();
    const workspaces = new Map(rosters.map((r) => [r.workspace, r]));
    const inbox: { peer: string; request: any }[] = [];
    const me: MultiStation = { id, workspaces, chatWs, xshare: null as any, ask: null as any, inbox };
    me.ask = async (to, request) => {
      if (to === id) throw new Error("peer is not another station in this workspace");
      const other = net.get(to);
      if (!other) throw new Error("peer unavailable");
      const ws = typeof request?.workspace === "string" ? request.workspace : rosters[0]!.workspace;
      const own = workspaces.get(ws);
      if (own) {
        if (!own.stations.some((s) => s.id === to) || !other.workspaces.has(ws)) throw new Error("peer is not another station in this workspace");
        return other.xshare.inside(id, request, ws);
      }
      if (!me.xshare.reaches(to, ws)) throw new Error("that station is of another workspace that shares no chat with this one");
      if (!other.workspaces.has(ws)) throw new Error("station is outside this workspace");
      try {
        return await other.xshare.outside(id, request, ws);
      } catch (e) {
        throw new Refused((e as Error).message);
      }
    };
    me.xshare = new ChatShares({
      data: dir,
      store: store as any,
      cloud: makeCloud(id, rosters),
      chatWs: (chat) => chatWs.get(chat) ?? rosters[0]!.workspace,
      ask: me.ask,
      link: (chat) => `https://app.still.fail/o/${chatWs.get(chat) ?? rosters[0]!.workspace}/${id}/${chat}`,
      title: (chat) => `title of ${chat}`,
      touches: (request) => {
        const raw = (request.args as { chat?: unknown } | undefined)?.chat ?? request.chat ?? request.to;
        if (typeof raw !== "string") return [];
        const m = /\/o\/[^/]+\/[^/]+\/([^/?#\s]+)/.exec(raw);
        return [m ? m[1]! : raw];
      },
      inbox: async (peer, request) => {
        inbox.push({ peer, request });
        const raw = (request.args as { chat?: unknown } | undefined)?.chat ?? request.chat ?? "";
        const m = /\/o\/([^/]+)\/[^/]+\/([^/?#\s]+)/.exec(String(raw));
        return { ok: true, workspace: m?.[1] ?? "", chat: m?.[2] ?? raw, body: `content:${m?.[1]}:${m?.[2]}` };
      },
    });
    net.set(id, me);
    return me;
  };

  const w1 = new Roster(W1, "Alpha", [{ id: X, name: "studio" }]);
  const w3 = new Roster(W3, "Beta", [{ id: X, name: "studio" }]);
  const w2 = new Roster(W2, "Target", [{ id: X, name: "studio" }, { id: Q, name: "desk" }]);
  const w4 = new Roster(W4, "Reader", [{ id: R, name: "remote" }]);
  const x = makeStation(X, [w1, w3, w2]);
  const q = makeStation(Q, [w2]);
  const r = makeStation(R, [w4]);
  x.chatWs.set("c1", W1);
  x.chatWs.set("c3", W3);
  x.chatWs.set("c_priv", W3);

  // 1. Real xshare.changed push delivery: Q never calls trust() or reconcile(); X trusts W3 in W2, shares c3,
  //    and X's own xshare.changed notification delivers to Q (which verifies via xshare.trusts on X).
  await x.xshare.trust(W3, "Beta", X, "studio", W2);
  await x.xshare.share("c3", [{ workspace: W2, name: "Target", stations: w2.stations }], false, "b@x");
  await x.xshare.reconcile();
  assert.deepEqual(q.xshare.borrowed(W2).map((b) => [b.chat, b.workspace]), [["c3", W3]]);

  // 2. Real xshare.changed delivery to outsider R, followed by real cross-workspace session.read calls through send().
  await r.xshare.trust(W1, "Alpha", X, "studio", W4);
  await r.xshare.trust(W3, "Beta", X, "studio", W4);
  await x.xshare.share("c1", [{ workspace: W4, name: "Reader", stations: w4.stations }], false, "a@x");
  await x.xshare.share("c3", [
    { workspace: W2, name: "Target", stations: w2.stations },
    { workspace: W4, name: "Reader", stations: w4.stations },
  ], false, "b@x");
  await x.xshare.reconcile();
  assert.deepEqual(r.xshare.borrowed(W4).map((b) => [b.chat, b.workspace]).sort(), [["c1", W1], ["c3", W3]]);

  const link1 = `https://app.still.fail/o/${W1}/${X}/c1`;
  const link3 = `https://app.still.fail/o/${W3}/${X}/c3`;
  const linkPriv = `https://app.still.fail/o/${W3}/${X}/c_priv`;
  const linkBad = `https://app.still.fail/o/${W9}/${X}/evil`;

  const res1 = await r.xshare.send(X, { method: "session.read", tool: "chat_read", args: { chat: link1 } }, (req) => r.ask(X, req));
  assert.equal(res1.body, `content:${W1}:c1`);
  const res3 = await r.xshare.send(X, { method: "session.read", tool: "chat_read", args: { chat: link3 } }, (req) => r.ask(X, req));
  assert.equal(res3.body, `content:${W3}:c3`);
  assert.equal(x.inbox.length, 2);
  assert.equal(x.inbox[0]!.request.workspace, W1);
  assert.equal(x.inbox[1]!.request.workspace, W3);

  await assert.rejects(
    r.xshare.send(X, { method: "session.read", tool: "chat_read", args: { chat: linkPriv } }, (req) => r.ask(X, req)),
    /not shared with your workspace/,
  );
  await assert.rejects(
    r.xshare.send(X, { method: "session.read", tool: "chat_read", args: { chat: linkBad } }, (req) => r.ask(X, req)),
    /not shared with your workspace|shares no chat/,
  );

  await Promise.all([x, q, r].map((st) => st.xshare.close()));
});

test("borrowed writes and revocations are bound to source workspace, legacy revocation applies only when unambiguous", async () => {
  const W3 = "01W3";
  const w2 = new Roster(W2, "Target", [{ id: P, name: "laptop" }]);
  const dir = mkdtempSync(join(tmpdir(), "xshare-p12-"));
  let listReplies: Record<string, any> = {
    [W1]: { from: W1, fromName: "Alpha", chats: [] },
    [W3]: { from: W3, fromName: "Beta", chats: [] },
  };
  const p = new ChatShares({
    data: dir,
    store: new Shares() as any,
    cloud: w2.cloudFor(P),
    ask: async (_to, req) => {
      if (req.method === "xshare.list") return listReplies[req.workspace] ?? { from: req.workspace, fromName: req.workspace, chats: [] };
      if (req.method === "xshare.roster") return { ok: true };
      throw new Error("unexpected ask");
    },
    link: (c) => `https://app.still.fail/o/${W2}/${P}/${c}`,
    title: (c) => c,
    touches: () => [],
    inbox: async () => ({ ok: true }),
  });

  await p.trust(W1, "Alpha", X, "studio", W2);
  await p.trust(W3, "Beta", X, "studio", W2);
  await p.reconcile();

  // 1. Both W1 and W3 share a chat with the SAME chat id `same-chat`: neither overwrites the other.
  await p.outside(X, { method: "xshare.changed", chat: "same-chat", from: W3, fromName: "Beta", title: "W3 Chat", link: `https://app.still.fail/o/${W3}/${X}/same-chat`, write: true, version: 2 }, W2);
  await p.outside(X, { method: "xshare.changed", chat: "same-chat", from: W1, fromName: "Alpha", title: "W1 Chat", link: `https://app.still.fail/o/${W1}/${X}/same-chat`, write: false, version: 1 }, W2);
  assert.deepEqual(
    p.borrowed(W2).map((b) => [b.workspace, b.chat, b.title]).sort(),
    [[W1, "same-chat", "W1 Chat"], [W3, "same-chat", "W3 Chat"]],
  );

  // 2. Re-listing W1 with `same-chat` does NOT overwrite W3's `same-chat`.
  listReplies[W1] = {
    from: W1,
    fromName: "Alpha",
    chats: [
      { chat: "same-chat", title: "W1 Listed", link: `https://app.still.fail/o/${W1}/${X}/same-chat`, write: false, version: 3 },
      // Spoofed query/fragment links must be rejected by path parsing too.
      { chat: "spoof-q", title: "Bad", link: `https://app.still.fail/o/01W9/${S}/spoof?next=/o/${W1}/${X}/spoof-q`, write: false, version: 1 },
      { chat: "spoof-f", title: "Bad", link: `https://app.still.fail/o/01W9/${S}/spoof#/o/${W1}/${X}/spoof-f`, write: false, version: 1 },
    ],
  };
  await p.trust(W1, "Alpha", X, "studio", W2);
  await p.reconcile();
  assert.deepEqual(
    p.borrowed(W2).map((b) => [b.workspace, b.chat, b.title]).sort(),
    [[W1, "same-chat", "W1 Listed"], [W3, "same-chat", "W3 Chat"]],
  );

  // 3. Ambiguous legacy revocation (no `from`) when BOTH W1 and W3 have `same-chat` removes NEITHER.
  await p.outside(X, { method: "xshare.changed", chat: "same-chat", gone: true }, W2);
  assert.deepEqual(
    p.borrowed(W2).map((b) => [b.workspace, b.chat]).sort(),
    [[W1, "same-chat"], [W3, "same-chat"]],
  );

  // 4. Explicit revocation for W1 removes ONLY W1's row, preserving W3's row.
  await p.outside(X, { method: "xshare.changed", chat: "same-chat", gone: true, from: W1 }, W2);
  assert.deepEqual(p.borrowed(W2).map((b) => [b.workspace, b.chat]), [[W3, "same-chat"]]);

  // 5. Conflicting explicit revocation (from: W1) when ONLY W3's row exists does NOT remove W3's row.
  await p.outside(X, { method: "xshare.changed", chat: "same-chat", gone: true, from: W1 }, W2);
  assert.deepEqual(p.borrowed(W2).map((b) => [b.workspace, b.chat]), [[W3, "same-chat"]]);

  // 6. Legacy revocation without `from` when ONLY W3's row exists (unambiguous) removes it.
  await p.outside(X, { method: "xshare.changed", chat: "same-chat", gone: true }, W2);
  assert.deepEqual(p.borrowed(W2), []);

  await p.close();
});

test("legacy hosted.told[station] upgrade delivers removal to W2 even after delivering to W4", async () => {
  const W4 = "01W4";
  const w1 = new Roster(W1, "Team", [{ id: X, name: "studio" }]);
  const dir = mkdtempSync(join(tmpdir(), "xshare-legacy-told-"));
  mkdirSync(join(dir, "xshare"), { recursive: true });
  writeFileSync(
    join(dir, "xshare", "state.json"),
    JSON.stringify({
      guests: {
        [W2]: { name: "Two", stations: { [S]: "dual" } },
        [W4]: { name: "Four", stations: { [S]: "dual" } },
      },
      hosted: {
        c1: { version: 1, hash: "old-hash", told: { [S]: 1 } },
      },
    }),
  );
  const store = new Shares();
  store.setChatShare("c1", [{ workspace: W4, name: "Four" }], false, "a@x", 2);
  const sent: { to: string; workspace: string; gone: boolean; from?: string }[] = [];
  let failW2 = true;
  const x = new ChatShares({
    data: dir,
    store: store as any,
    cloud: w1.cloudFor(X),
    ask: async (to, req) => {
      if (req.workspace === W2 && failW2) throw new Error("peer unavailable");
      sent.push({ to, workspace: req.workspace, gone: req.gone === true, from: req.from });
      return { heard: true };
    },
    link: (c) => `https://app.still.fail/o/${W1}/${X}/${c}`,
    title: (c) => c,
    touches: () => [],
    inbox: async () => ({ ok: true }),
  });

  // First reconcile delivers to W4 while W2 is unreachable; W2's removal must stay pending.
  await x.reconcile();
  assert.deepEqual(sent, [{ to: S, workspace: W4, gone: false, from: W1 }]);

  // Once W2 is reachable, the removal is delivered to W2 with `from: W1`.
  failW2 = false;
  await x.reconcile();
  assert.deepEqual(sent, [
    { to: S, workspace: W4, gone: false, from: W1 },
    { to: S, workspace: W2, gone: true, from: W1 },
  ]);

  await x.close();
});

test("stale xshare.list arriving after a revocation is discarded and re-requested in Node", async () => {
  const w2 = new Roster(W2, "Target", [{ id: P, name: "laptop" }]);
  const dir = mkdtempSync(join(tmpdir(), "xshare-stale-list-"));
  let listCalls = 0;
  let releaseFirstList!: () => void;
  let firstListStarted!: () => void;
  const firstStarted = new Promise<void>((r) => (firstListStarted = r));
  const firstGate = new Promise<void>((r) => (releaseFirstList = r));
  const p = new ChatShares({
    data: dir,
    store: new Shares() as any,
    cloud: w2.cloudFor(P),
    ask: async (_to, req) => {
      if (req.method === "xshare.list") {
        listCalls += 1;
        if (listCalls === 1) {
          firstListStarted();
          await firstGate;
          return {
            from: W1,
            fromName: "Alpha",
            chats: [{ chat: "c1", title: "Stale", link: `https://app.still.fail/o/${W1}/${X}/c1`, write: false, version: 1 }],
          };
        }
        return { from: W1, fromName: "Alpha", chats: [] };
      }
      if (req.method === "xshare.roster") return { ok: true };
      throw new Error("unexpected ask");
    },
    link: (c) => `https://app.still.fail/o/${W2}/${P}/${c}`,
    title: (c) => c,
    touches: () => [],
    inbox: async () => ({ ok: true }),
  });

  // Pre-populate borrowed c1 via trust + initial changed, then trigger a list and revoke while list is in flight.
  await p.trust(W1, "Alpha", X, "studio", W2);
  await firstStarted;
  // While list #1 is in flight, c1 is added and then revoked via xshare.changed.
  await p.outside(X, { method: "xshare.changed", chat: "c1", from: W1, link: `https://app.still.fail/o/${W1}/${X}/c1`, version: 1 }, W2);
  await p.outside(X, { method: "xshare.changed", chat: "c1", gone: true, from: W1 }, W2);
  assert.deepEqual(p.borrowed(W2), []);

  // Release stale list #1 (which still has c1): it must be discarded and list #2 requested, leaving c1 absent.
  releaseFirstList();
  await p.reconcile();
  assert.equal(listCalls, 2);
  assert.deepEqual(p.borrowed(W2), []);

  await p.close();
});

test("upgrade: legacy borrowed-only row requires hosts approval or W2 peer vouch before list/roster", async () => {
  const W3 = "01W3";
  const W4 = "01W4";
  const w2 = new Roster(W2, "Target", [{ id: P, name: "laptop" }, { id: Q, name: "desk" }]);
  const w4 = new Roster(W4, "Other", [{ id: P, name: "laptop" }]);
  const makeMultiCloud = (id: string, rosters: Roster[]) => {
    const [home, ...joined] = rosters;
    return Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() {
        return {
          station: id,
          workspace: home!.workspace,
          workspace_name: home!.name,
          peers: home!.stations,
          revocations: [],
          joined: joined.map((r) => ({ workspace: r.workspace, workspace_name: r.name, peers: r.stations, revocations: [] })),
        } as any;
      },
      listen: () => () => {},
    })) as any;
  };

  // Pre-seed legacy state from old Pion receiver: W2 has a borrowed row for (X, W3) without any W2 hosts entry,
  // even though W4 on the same receiver trusts (X, W3).
  const legacyBorrowed = {
    [`${W2}/${X}/c3`]: {
      workspace: W3,
      workspaceName: "Beta",
      station: X,
      chat: "c3",
      title: "Legacy W3",
      link: `https://app.still.fail/o/${W3}/${X}/c3`,
      write: false,
      version: 1,
      as: W2,
    },
  };

  // Case 1: W2 peer refuses to vouch -> startup reconcile must NOT dial X for list or roster,
  // reaches stays false when no other workspace approves it, and borrowed(W2) does not expose it.
  const dir1 = mkdtempSync(join(tmpdir(), "xshare-upgrade-unvouched-"));
  mkdirSync(join(dir1, "xshare"), { recursive: true });
  writeFileSync(
    join(dir1, "xshare", "state.json"),
    JSON.stringify({
      hosts: { [`${W4}/${X}/${W3}`]: { workspace: W3, name: "Beta", stationName: "studio", as: W4 } },
      borrowed: legacyBorrowed,
    }),
  );
  const asked1: { to: string; method: string; workspace?: string; from?: string }[] = [];
  const p1 = new ChatShares({
    data: dir1,
    store: new Shares() as any,
    cloud: makeMultiCloud(P, [w2, w4]),
    ask: async (to, req) => {
      asked1.push({ to, method: req.method, workspace: req.workspace, from: req.from });
      if (req.method === "xshare.trusts") return { trusted: false };
      if (req.method === "xshare.list" && req.as === W4) return { from: W3, fromName: "Beta", chats: [] };
      throw new Error(`unexpected ask ${req.method} as=${req.as}`);
    },
    link: (c) => `https://app.still.fail/o/${W2}/${P}/${c}`,
    title: (c) => c,
    touches: () => [],
    inbox: async () => ({ ok: true }),
  });
  await p1.reconcile();
  // W2 asked Q via xshare.trusts(from=W3) and sent ZERO list/roster requests as W2.
  assert.ok(asked1.some((a) => a.to === Q && a.method === "xshare.trusts" && a.workspace === W2 && a.from === W3));
  assert.equal(asked1.filter((a) => a.to === X && (a.method === "xshare.list" || a.method === "xshare.roster") && a.workspace === W3).length, 1); // only W4's approved list
  assert.deepEqual(p1.borrowed(W2), []);
  assert.equal(p1.workspaceOf(X, W2), null);
  await p1.close();

  // Case 2: W2-only station with borrowed-only row and NO hosts entries: reaches(X, W3) is false before vouch;
  // once W2 peer Q vouches via xshare.trusts, hosts is persisted BEFORE list/roster and list/roster succeed.
  const dir2 = mkdtempSync(join(tmpdir(), "xshare-upgrade-vouched-"));
  mkdirSync(join(dir2, "xshare"), { recursive: true });
  writeFileSync(join(dir2, "xshare", "state.json"), JSON.stringify({ borrowed: legacyBorrowed }));
  const events2: string[] = [];
  let reachesAtList = false;
  const p2 = new ChatShares({
    data: dir2,
    store: new Shares() as any,
    cloud: w2.cloudFor(P),
    ask: async (to, req) => {
      if (to === Q && req.method === "xshare.trusts" && req.station === X && req.from === W3) {
        events2.push("trusts");
        return { trusted: true, workspace: W3, name: "Beta", stationName: "studio" };
      }
      if (to === X && req.method === "xshare.list" && req.workspace === W3 && req.as === W2) {
        reachesAtList = p2.reaches(X, W3);
        events2.push("list");
        return {
          from: W3,
          fromName: "Beta",
          chats: [{ chat: "c3", title: "Refreshed W3", link: `https://app.still.fail/o/${W3}/${X}/c3`, write: true, version: 2 }],
        };
      }
      if (to === X && req.method === "xshare.roster" && req.workspace === W3 && req.as === W2) {
        events2.push("roster");
        return { ok: true };
      }
      throw new Error(`unexpected ask ${to} ${req.method}`);
    },
    link: (c) => `https://app.still.fail/o/${W2}/${P}/${c}`,
    title: (c) => c,
    touches: () => [],
    inbox: async () => ({ ok: true }),
  });
  assert.equal(p2.reaches(X, W3), false);
  assert.deepEqual(p2.borrowed(W2), []);
  await p2.reconcile();
  assert.equal(reachesAtList, true);
  assert.deepEqual(events2, ["trusts", "list", "roster"]);
  assert.deepEqual(p2.borrowed(W2).map((b) => [b.workspace, b.chat, b.title]), [[W3, "c3", "Refreshed W3"]]);
  await p2.close();
});

test("pre-upgrade hosted entry for deleted W3 session revokes without bogus home workspace from", async () => {
  const { Store } = await import("../src/store/store.ts");
  const W3 = "01W3";
  const dir = mkdtempSync(join(tmpdir(), "xshare-deleted-hosted-"));
  mkdirSync(join(dir, "xshare"), { recursive: true });
  writeFileSync(
    join(dir, "xshare", "state.json"),
    JSON.stringify({
      guests: { [W2]: { name: "Target", stations: { [P]: "laptop" } } },
      hosted: {
        // Pre-upgrade entries lacking `from`: c_deleted was a W3 session now deleted from SQLite; c_home still exists in W1.
        c_deleted: { version: 1, hash: "old-w3", told: { [`${W2}/${P}`]: 1 } },
        c_home: { version: 1, hash: "old-w1", told: { [`${W2}/${P}`]: 1 } },
      },
    }),
  );
  const store = Store.open(join(dir, "stillfail.db"), join(dir, "archive"));
  store.insertSession({ key: "c_home", connect: "ds", runtime: "claude", profile: "cc", workspace: "/w/c_home", token: "t1", createdAt: 1, lastActiveAt: 1 });
  // Note: c_deleted is NOT in `sessions` (deleted).
  const w1 = new Roster(W1, "Alpha", [{ id: X, name: "studio" }]);
  const sent: { to: string; chat: string; gone: boolean; hasFrom: boolean; from?: string }[] = [];
  const x = new ChatShares({
    data: dir,
    store,
    cloud: w1.cloudFor(X),
    // Deliberately pass a fallback-to-home link & chatWs (like agents.ts pageOf/hub.wsOf) to prove store.sessionWs prevents home fallback.
    link: (chat) => `https://app.still.fail/o/${W1}/${X}/${chat}`,
    chatWs: () => W1,
    title: (chat) => chat,
    touches: () => [],
    inbox: async () => ({ ok: true }),
    ask: async (to, req) => {
      sent.push({ to, chat: req.chat, gone: req.gone === true, hasFrom: "from" in req, from: req.from });
      return { heard: true };
    },
  });

  await x.reconcile();
  const delRev = sent.find((s) => s.chat === "c_deleted");
  const homeRev = sent.find((s) => s.chat === "c_home");
  assert.deepEqual(delRev, { to: P, chat: "c_deleted", gone: true, hasFrom: false, from: undefined });
  assert.deepEqual(homeRev, { to: P, chat: "c_home", gone: true, hasFrom: true, from: W1 });

  // End-to-end: a W2 receiver holding c_deleted under W3 accepts the legacy revocation without `from` and deletes c_deleted.
  const dirP = mkdtempSync(join(tmpdir(), "xshare-deleted-recv-"));
  const w2 = new Roster(W2, "Target", [{ id: P, name: "laptop" }]);
  const recv = new ChatShares({
    data: dirP,
    store: new Shares() as any,
    cloud: w2.cloudFor(P),
    ask: async () => ({ from: W3, fromName: "Beta", chats: [] }),
    link: (c) => `https://app.still.fail/o/${W2}/${P}/${c}`,
    title: (c) => c,
    touches: () => [],
    inbox: async () => ({ ok: true }),
  });
  await recv.trust(W3, "Beta", X, "studio", W2);
  await recv.outside(X, { method: "xshare.changed", chat: "c_deleted", from: W3, link: `https://app.still.fail/o/${W3}/${X}/c_deleted`, version: 1 }, W2);
  assert.deepEqual(recv.borrowed(W2).map((b) => [b.workspace, b.chat]), [[W3, "c_deleted"]]);
  await recv.outside(X, { method: "xshare.changed", chat: "c_deleted", gone: true }, W2);
  assert.deepEqual(recv.borrowed(W2), []);

  await recv.close();
  await x.close();
  store.close();
});

test("askTrust retries automatically on transport and mesh-layer errors, and never retries explicit trusted=false", async () => {
  const { settle: settleTicks, testClock } = await import("./hub-fakes.ts");
  const W3 = "01W3";
  const w2 = new Roster(W2, "Target", [{ id: P, name: "laptop" }, { id: Q, name: "desk" }]);
  const legacyBorrowed = {
    [`${W2}/${X}/c3`]: {
      workspace: W3,
      workspaceName: "Beta",
      station: X,
      chat: "c3",
      title: "Legacy W3",
      link: `https://app.still.fail/o/${W3}/${X}/c3`,
      write: false,
      version: 1,
      as: W2,
    },
  };

  // Case 1: Only W2 approver Q is transiently unreachable at startup -> automatic retry timer fires without manual reconcile().
  const time1 = testClock();
  const dir1 = mkdtempSync(join(tmpdir(), "xshare-asktrust-retry-"));
  mkdirSync(join(dir1, "xshare"), { recursive: true });
  writeFileSync(join(dir1, "xshare", "state.json"), JSON.stringify({ borrowed: legacyBorrowed }));
  let qOnline = false;
  let trustCalls = 0;
  let listCalls = 0;
  let rosterCalls = 0;
  let doneRetry1!: () => void;
  const retryDone1 = new Promise<void>((resolve) => {
    doneRetry1 = resolve;
  });
  const p1 = new ChatShares({
    data: dir1,
    store: new Shares() as any,
    cloud: w2.cloudFor(P),
    clock: time1.clock,
    ask: async (to, req) => {
      if (to === Q && req.method === "xshare.trusts") {
        trustCalls += 1;
        if (!qOnline) throw new Error("peer unavailable");
        return { trusted: true, workspace: W3, name: "Beta", stationName: "studio" };
      }
      if (to === X && req.method === "xshare.list") {
        listCalls += 1;
        return {
          from: W3,
          fromName: "Beta",
          chats: [{ chat: "c3", title: "Recovered W3", link: `https://app.still.fail/o/${W3}/${X}/c3`, write: true, version: 2 }],
        };
      }
      if (to === X && req.method === "xshare.roster") {
        rosterCalls += 1;
        doneRetry1();
        return { ok: true };
      }
      throw new Error(`unexpected ask ${to} ${req.method}`);
    },
    link: (c) => `https://app.still.fail/o/${W2}/${P}/${c}`,
    title: (c) => c,
    touches: () => [],
    inbox: async () => ({ ok: true }),
  });

  await p1.reconcile();
  assert.equal(trustCalls, 1);
  assert.equal(listCalls, 0);
  assert.equal(rosterCalls, 0);
  assert.equal(p1.reaches(X, W3), false);
  assert.deepEqual(p1.borrowed(W2), []);

  // Verify the automatic retry timer was armed, bring Q online, advance clock past RETRY_MS (60s) with NO manual reconcile().
  await settleTicks(5);
  assert.equal(time1.asked(), 1, "transient peer failure must arm automatic retry timer");
  qOnline = true;
  await time1.adjust(60_000);
  await retryDone1;
  await settleTicks(10);
  assert.equal(trustCalls, 2);
  assert.equal(listCalls, 1);
  assert.equal(rosterCalls, 1);
  assert.equal(p1.reaches(X, W3), true);
  assert.deepEqual(p1.borrowed(W2).map((b) => [b.workspace, b.chat, b.title]), [[W3, "c3", "Recovered W3"]]);
  await p1.close();

  // Case 2: Approver Q is online but answers with a mesh-layer Refused error before xshare.trusts runs
  // (e.g. stale roster on Q) -> MUST schedule automatic retry and recover once Q's roster catches up.
  const timeMesh = testClock();
  const dirMesh = mkdtempSync(join(tmpdir(), "xshare-asktrust-mesh-refused-"));
  mkdirSync(join(dirMesh, "xshare"), { recursive: true });
  writeFileSync(join(dirMesh, "xshare", "state.json"), JSON.stringify({ borrowed: legacyBorrowed }));
  let qRosterCurrent = false;
  let meshTrustCalls = 0;
  let meshListCalls = 0;
  let meshRosterCalls = 0;
  let doneMeshRetry!: () => void;
  const meshRetryDone = new Promise<void>((resolve) => {
    doneMeshRetry = resolve;
  });
  const pMesh = new ChatShares({
    data: dirMesh,
    store: new Shares() as any,
    cloud: w2.cloudFor(P),
    clock: timeMesh.clock,
    ask: async (to, req) => {
      if (to === Q && req.method === "xshare.trusts") {
        meshTrustCalls += 1;
        if (!qRosterCurrent) throw new Refused("workspace peer roster is not current; waiting for the control plane");
        return { trusted: true, workspace: W3, name: "Beta", stationName: "studio" };
      }
      if (to === X && req.method === "xshare.list") {
        meshListCalls += 1;
        return {
          from: W3,
          fromName: "Beta",
          chats: [{ chat: "c3", title: "Recovered After Stale Roster", link: `https://app.still.fail/o/${W3}/${X}/c3`, write: true, version: 2 }],
        };
      }
      if (to === X && req.method === "xshare.roster") {
        meshRosterCalls += 1;
        doneMeshRetry();
        return { ok: true };
      }
      throw new Error(`unexpected ask ${to} ${req.method}`);
    },
    link: (c) => `https://app.still.fail/o/${W2}/${P}/${c}`,
    title: (c) => c,
    touches: () => [],
    inbox: async () => ({ ok: true }),
  });

  await pMesh.reconcile();
  assert.equal(meshTrustCalls, 1);
  assert.equal(meshListCalls, 0);
  assert.equal(pMesh.reaches(X, W3), false);

  await settleTicks(5);
  assert.equal(timeMesh.asked(), 1, "mesh-layer Refused error must arm automatic retry timer");
  qRosterCurrent = true;
  await timeMesh.adjust(60_000);
  await meshRetryDone;
  await settleTicks(10);
  assert.equal(meshTrustCalls, 2);
  assert.equal(meshListCalls, 1);
  assert.equal(meshRosterCalls, 1);
  assert.equal(pMesh.reaches(X, W3), true);
  assert.deepEqual(pMesh.borrowed(W2).map((b) => [b.workspace, b.chat, b.title]), [[W3, "c3", "Recovered After Stale Roster"]]);
  await pMesh.close();

  // Case 3: Explicit refusal ({ trusted: false }) from xshare.trusts does NOT schedule an automatic retry.
  const time2 = testClock();
  const dir2 = mkdtempSync(join(tmpdir(), "xshare-asktrust-refused-"));
  mkdirSync(join(dir2, "xshare"), { recursive: true });
  writeFileSync(join(dir2, "xshare", "state.json"), JSON.stringify({ borrowed: legacyBorrowed }));
  let refusedTrustCalls = 0;
  const p2 = new ChatShares({
    data: dir2,
    store: new Shares() as any,
    cloud: w2.cloudFor(P),
    clock: time2.clock,
    ask: async (to, req) => {
      if (to === Q && req.method === "xshare.trusts") {
        refusedTrustCalls += 1;
        return { trusted: false };
      }
      throw new Error(`unexpected ask ${to} ${req.method}`);
    },
    link: (c) => `https://app.still.fail/o/${W2}/${P}/${c}`,
    title: (c) => c,
    touches: () => [],
    inbox: async () => ({ ok: true }),
  });

  await p2.reconcile();
  assert.equal(refusedTrustCalls, 1);
  assert.equal(time2.asked(), 0, "explicit trusted=false must not arm a retry timer");
  await time2.adjust(120_000);
  await settleTicks(5);
  assert.equal(refusedTrustCalls, 1, "explicit refusal must not trigger retry timer");
  await p2.close();
});

test("moving a shared chat from W3 to W1 while staying shared with W2 sends W3 removal and leaves W2 with only W1", async () => {
  const W3 = "01W3";
  const w1 = new Roster(W1, "Alpha", [{ id: X, name: "studio" }]);
  const w3 = new Roster(W3, "Beta", [{ id: X, name: "studio" }]);
  const w2 = new Roster(W2, "Target", [{ id: P, name: "laptop" }, { id: Q, name: "desk" }]);

  let chatWsNow = W3;
  const xShares = new Shares();
  const pShares = new Shares();
  const qShares = new Shares();
  const offline = new Set<string>();
  const nodes = new Map<string, ChatShares>();

  const ask = async (from: string, to: string, req: any) => {
    if (offline.has(to)) throw new Error("station offline");
    const dest = nodes.get(to)!;
    try {
      return await dest.outside(from, req, req.workspace);
    } catch (e) {
      throw new Refused((e as Error).message);
    }
  };

  const multiCloud = (id: string, rosters: Roster[]) => {
    const [home, ...joined] = rosters;
    return Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() {
        return {
          station: id,
          workspace: home!.workspace,
          workspace_name: home!.name,
          peers: home!.stations,
          revocations: [],
          joined: joined.map((r) => ({ workspace: r.workspace, workspace_name: r.name, peers: r.stations, revocations: [] })),
        } as any;
      },
      listen: () => () => {},
    })) as any;
  };
  const x = new ChatShares({
    data: mkdtempSync(join(tmpdir(), "xshare-move-ws-x-")),
    store: xShares as any,
    cloud: multiCloud(X, [w1, w3]),
    chatWs: (c) => (c === "c_move" ? chatWsNow : W1),
    ask: (to, req) => ask(X, to, req),
    link: (c) => `https://app.still.fail/o/${c === "c_move" ? chatWsNow : W1}/${X}/${c}`,
    title: (c) => `title:${c}`,
    touches: () => [],
    inbox: async () => ({ ok: true }),
  });
  const p = new ChatShares({
    data: mkdtempSync(join(tmpdir(), "xshare-move-ws-p-")),
    store: pShares as any,
    cloud: w2.cloudFor(P),
    ask: (to, req) => ask(P, to, req),
    link: (c) => `https://app.still.fail/o/${W2}/${P}/${c}`,
    title: (c) => c,
    touches: () => [],
    inbox: async () => ({ ok: true }),
  });
  const q = new ChatShares({
    data: mkdtempSync(join(tmpdir(), "xshare-move-ws-q-")),
    store: qShares as any,
    cloud: w2.cloudFor(Q),
    ask: (to, req) => ask(Q, to, req),
    link: (c) => `https://app.still.fail/o/${W2}/${Q}/${c}`,
    title: (c) => c,
    touches: () => [],
    inbox: async () => ({ ok: true }),
  });
  nodes.set(X, x);
  nodes.set(P, p);
  nodes.set(Q, q);

  // W2 trusts X for both W3 and W1; c_move starts in W3 shared with W2.
  for (const st of [p, q]) {
    await st.trust(W3, "Beta", X, "studio", W2);
    await st.trust(W1, "Alpha", X, "studio", W2);
  }
  await x.share("c_move", [{ workspace: W2, name: "Target", stations: w2.stations }], true, "a@x");
  await Promise.all([x.reconcile(), p.reconcile(), q.reconcile()]);
  await Promise.all([x.reconcile(), p.reconcile(), q.reconcile()]);
  assert.deepEqual(p.borrowed(W2).map((b) => [b.workspace, b.chat]), [[W3, "c_move"]]);
  assert.deepEqual(q.borrowed(W2).map((b) => [b.workspace, b.chat]), [[W3, "c_move"]]);

  // Move c_move from W3 to W1 while staying shared with W2; Q is temporarily offline during the first reconcile.
  chatWsNow = W1;
  offline.add(Q);
  await x.reconcile();
  // Online recipient P must remove stale W3 row and keep ONLY W1.
  assert.deepEqual(p.borrowed(W2).map((b) => [b.workspace, b.chat]), [[W1, "c_move"]]);
  // Offline recipient Q still has W3 until it comes back online.
  assert.deepEqual(q.borrowed(W2).map((b) => [b.workspace, b.chat]), [[W3, "c_move"]]);

  // Q comes back online: host flushes persisted staleFrom[W3] removal and announces W1.
  offline.delete(Q);
  await x.reconcile();
  assert.deepEqual(q.borrowed(W2).map((b) => [b.workspace, b.chat]), [[W1, "c_move"]]);

  await Promise.all([x.close(), p.close(), q.close()]);
});

test("round-6 P2-2: pre-PR hosted record without `from` still sends W3 removal when chat moves W3 -> W1 on a multi-workspace host", async () => {
  const W3 = "01W3";
  const w1 = new Roster(W1, "Alpha", [{ id: X, name: "studio" }]);
  const w3 = new Roster(W3, "Beta", [{ id: X, name: "studio" }]);
  const w2 = new Roster(W2, "Target", [{ id: P, name: "laptop" }, { id: Q, name: "desk" }]);

  const multiCloud = (id: string, rosters: Roster[]) => {
    const [home, ...joined] = rosters;
    return Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() {
        return {
          station: id,
          workspace: home!.workspace,
          workspace_name: home!.name,
          peers: home!.stations,
          revocations: [],
          joined: joined.map((r) => ({ workspace: r.workspace, workspace_name: r.name, peers: r.stations, revocations: [] })),
        } as any;
      },
      listen: () => () => {},
    })) as any;
  };

  const xDir = mkdtempSync(join(tmpdir(), "xshare-prepr-move-x-"));
  mkdirSync(join(xDir, "xshare"), { recursive: true });
  // Pre-PR hosted records (NO `from` field): `c_move` stays shared after moving W3 -> W1; `c_unshared` moved W3 -> W1 and was unshared.
  writeFileSync(
    join(xDir, "xshare", "state.json"),
    JSON.stringify({
      guests: {
        [W2]: { name: "Target", stations: { [P]: "laptop", [Q]: "desk" } },
      },
      hosted: {
        c_move: { version: 1, hash: "pre-pr-hash-move", told: { [`${W2}/${P}`]: 1, [`${W2}/${Q}`]: 1 } },
        c_unshared: { version: 1, hash: "pre-pr-hash-unshared", told: { [`${W2}/${P}`]: 1 } },
      },
    }),
  );

  const xShares = new Shares();
  xShares.setChatShare("c_move", [{ workspace: W2, name: "Target" }], true, "a@x", 6);
  const offline = new Set<string>([Q]);
  const nodes = new Map<string, ChatShares>();

  const ask = async (from: string, to: string, req: any) => {
    if (offline.has(to)) throw new Error("station offline");
    const dest = nodes.get(to)!;
    try {
      return await dest.outside(from, req, req.workspace);
    } catch (e) {
      throw new Refused((e as Error).message);
    }
  };

  const x = new ChatShares({
    data: xDir,
    store: xShares as any,
    cloud: multiCloud(X, [w1, w3]),
    chatWs: () => W1,
    ask: (to, req) => ask(X, to, req),
    link: (c) => `https://app.still.fail/o/${W1}/${X}/${c}`,
    title: (c) => `title:${c}`,
    touches: () => [],
    inbox: async () => ({ ok: true }),
  });
  const p = new ChatShares({
    data: mkdtempSync(join(tmpdir(), "xshare-prepr-move-p-")),
    store: new Shares() as any,
    cloud: w2.cloudFor(P),
    ask: (to, req) => ask(P, to, req),
    link: (c) => `https://app.still.fail/o/${W2}/${P}/${c}`,
    title: (c) => c,
    touches: () => [],
    inbox: async () => ({ ok: true }),
  });
  const q = new ChatShares({
    data: mkdtempSync(join(tmpdir(), "xshare-prepr-move-q-")),
    store: new Shares() as any,
    cloud: w2.cloudFor(Q),
    ask: (to, req) => ask(Q, to, req),
    link: (c) => `https://app.still.fail/o/${W2}/${Q}/${c}`,
    title: (c) => c,
    touches: () => [],
    inbox: async () => ({ ok: true }),
  });
  nodes.set(X, x);
  nodes.set(P, p);
  nodes.set(Q, q);

  // Seed both P and Q with the pre-upgrade W3 borrowed entries while X is temporarily unreachable
  // (so trust()'s background reconcile does not fetch X's post-move W1 list before we test host-driven removal).
  offline.add(X);
  for (const st of [p, q]) {
    await st.trust(W3, "Beta", X, "studio", W2);
    await st.trust(W1, "Alpha", X, "studio", W2);
    await st.reconcile();
    await st.outside(X, { method: "xshare.changed", chat: "c_move", from: W3, link: `https://app.still.fail/o/${W3}/${X}/c_move`, version: 1, write: true }, W2);
  }
  await p.outside(X, { method: "xshare.changed", chat: "c_unshared", from: W3, link: `https://app.still.fail/o/${W3}/${X}/c_unshared`, version: 1, write: false }, W2);
  await Promise.all([p.reconcile(), q.reconcile()]);
  assert.deepEqual(p.borrowed(W2).map((b) => [b.workspace, b.chat]).sort(), [[W3, "c_move"], [W3, "c_unshared"]]);
  assert.deepEqual(q.borrowed(W2).map((b) => [b.workspace, b.chat]), [[W3, "c_move"]]);

  // First reconcile on X while Q is offline: P removes both stale W3 rows and keeps ONLY W1/c_move.
  offline.delete(X);
  await x.reconcile();
  assert.deepEqual(p.borrowed(W2).map((b) => [b.workspace, b.chat]), [[W1, "c_move"]]);
  assert.deepEqual(q.borrowed(W2).map((b) => [b.workspace, b.chat]), [[W3, "c_move"]]);

  // Q comes back online: persisted staleFrom[W3] removal flushes and Q ends up with ONLY W1/c_move.
  offline.delete(Q);
  await x.reconcile();
  assert.deepEqual(q.borrowed(W2).map((b) => [b.workspace, b.chat]), [[W1, "c_move"]]);

  await Promise.all([x.close(), p.close(), q.close()]);
});

test("per-chat hosted[chat].guests isolation matches Pion state.json and never lets one share widen another chat", async () => {
  const EVIL = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const EVIL2 = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
  const w1 = new Roster(W1, "Alpha", [{ id: X, name: "studio" }]);
  const dir = mkdtempSync(join(tmpdir(), "xshare-per-chat-"));
  const shares = new Shares();
  const inboxCalls: { peer: string; chat: string }[] = [];
  const x = new ChatShares({
    data: dir,
    store: shares as any,
    cloud: w1.cloudFor(X),
    ask: async () => ({ ok: true }),
    link: (c) => `https://app.still.fail/o/${W1}/${X}/${c}`,
    title: (c) => c,
    touches: (r) => {
      const m = String(r.method ?? "");
      if (m === "session.read") return [String((r.args as any)?.chat ?? "")];
      return [String(r.to ?? "")];
    },
    inbox: async (peer, req) => {
      inboxCalls.push({ peer, chat: String((req.args as any)?.chat ?? req.to ?? "") });
      return { ok: true };
    },
  });

  // Bob shares chatB with W2 for legitimate station P; Alice shares chatA with W2 supplying attacker EVIL.
  await x.share("chatB", [{ workspace: W2, name: "Target", stations: [{ id: P, name: "laptop" }] }], true, "bob@example.com");
  await x.share("chatA", [{ workspace: W2, name: "Target", stations: [{ id: EVIL, name: "evil" }] }], true, "alice@example.com");

  // EVIL sees only chatA in xshare.list and is refused on chatB; P sees and accesses chatB.
  const evilList = await x.outside(EVIL, { method: "xshare.list", as: W2 }, W1);
  assert.deepEqual(evilList.chats.map((c: any) => c.chat), ["chatA"]);
  const goodList = await x.outside(P, { method: "xshare.list", as: W2 }, W1);
  assert.deepEqual(goodList.chats.map((c: any) => c.chat), ["chatB"]);

  await assert.rejects(
    x.outside(EVIL, { method: "session.read", as: W2, tool: "chat_read", args: { chat: "chatB" } }, W1),
    /not shared with your workspace/,
  );
  await assert.rejects(
    x.outside(EVIL, { method: "session.message", as: W2, to: "chatB", toWorkspace: W1, text: "hi" }, W1),
    /not shared with your workspace/,
  );
  await x.outside(P, { method: "session.read", as: W2, tool: "chat_read", args: { chat: "chatB" } }, W1);
  assert.deepEqual(inboxCalls, [{ peer: P, chat: "chatB" }]);

  // EVIL calling xshare.roster updates ONLY chatA, never chatB or top-level guests.
  await x.outside(EVIL, { method: "xshare.roster", as: W2, stations: [{ id: EVIL, name: "evil" }, { id: EVIL2, name: "evil2" }] }, W1);
  await assert.rejects(
    x.outside(EVIL2, { method: "session.read", as: W2, tool: "chat_read", args: { chat: "chatB" } }, W1),
    /not shared with your workspace/,
  );
  await x.outside(EVIL2, { method: "session.read", as: W2, tool: "chat_read", args: { chat: "chatA" } }, W1);

  await x.close();
  // Verify on-disk state.json matches Pion's per-chat `hosted[chat].guests` layout with empty top-level `guests`.
  const persisted = JSON.parse(readFileSync(join(dir, "xshare", "state.json"), "utf8"));
  assert.deepEqual(persisted.guests, {});
  assert.deepEqual(Object.keys(persisted.hosted.chatB.guests[W2].stations), [P]);
  assert.deepEqual(Object.keys(persisted.hosted.chatA.guests[W2].stations).sort(), [EVIL, EVIL2]);
});

test("mutating share/rosterOf propagate state.json write errors, rollback memory, and tighten SQLite before state write", async () => {
  const w1 = new Roster(W1, "Alpha", [{ id: X, name: "studio" }]);
  const dir = mkdtempSync(join(tmpdir(), "stillfail-xshare-persist-"));
  const shares = new Shares();
  const x = new ChatShares({
    data: dir,
    store: shares as any,
    cloud: w1.cloudFor(X),
    ask: async () => ({ ok: true }),
    link: (c) => `https://app.still.fail/o/${W1}/${X}/${c}`,
    title: (c) => c,
    touches: (r) => {
      const m = String(r.method ?? "");
      if (m === "session.read") return [String((r.args as any)?.chat ?? "")];
      return [String(r.to ?? "")];
    },
    inbox: async () => ({ ok: true }),
  });

  await x.share("chatA", [{ workspace: W2, name: "Target", stations: [{ id: P, name: "laptop" }] }], true, "lin@example.com");

  // Block state.json with a directory so PrivateFile.write rejects with EISDIR.
  const statePath = join(dir, "xshare", "state.json");
  rmSync(statePath, { force: true });
  mkdirSync(statePath);

  await assert.rejects(
    x.outside(P, { method: "xshare.roster", as: W2, stations: [{ id: P, name: "laptop" }, { id: Q, name: "injected" }] }, W1),
  );
  // In-memory roster rolled back: Q is not authorized.
  await assert.rejects(
    x.outside(Q, { method: "session.read", as: W2, tool: "chat_read", args: { chat: "chatA" } }, W1),
    /shares no chat with your workspace/,
  );

  // Tightening write: true -> false updates SQLite fail-closed BEFORE state.json write and rolls back roster on failure.
  await assert.rejects(
    x.share("chatA", [{ workspace: W2, name: "Target", stations: [{ id: Q, name: "new" }] }], false, "lin@example.com"),
  );
  assert.equal(shares.chatShare("chatA")?.write, false);
  await assert.rejects(
    x.outside(Q, { method: "session.read", as: W2, tool: "chat_read", args: { chat: "chatA" } }, W1),
    /shares no chat with your workspace/,
  );
  await x.close();
});

test("overlapping share update and stop on the same chat serialize cleanly without reviving SQLite", async () => {
  const w1 = new Roster(W1, "Alpha", [{ id: X, name: "studio" }]);
  const dir = mkdtempSync(join(tmpdir(), "stillfail-xshare-serial-"));
  const shares = new Shares();
  const x = new ChatShares({
    data: dir,
    store: shares as any,
    cloud: w1.cloudFor(X),
    ask: async () => ({ ok: true }),
    link: (c) => `https://app.still.fail/o/${W1}/${X}/${c}`,
    title: (c) => c,
    touches: (r) => {
      const m = String(r.method ?? "");
      if (m === "session.read") return [String((r.args as any)?.chat ?? "")];
      return [String(r.to ?? "")];
    },
    inbox: async () => ({ ok: true }),
  });

  await x.share("chatA", [{ workspace: W2, name: "Target", stations: [{ id: P, name: "laptop" }] }], false, "lin@example.com");

  // Gate the first writeState() inside the update so a stop arrives while the update is mid-write.
  const origWrite = (x as any).writeState.bind(x);
  let releaseFirstWrite!: () => void;
  let firstWriteStarted!: () => void;
  const started = new Promise<void>((r) => { firstWriteStarted = r; });
  const gate = new Promise<void>((r) => { releaseFirstWrite = r; });
  let gated = false;
  (x as any).writeState = () => {
    const p = origWrite();
    if (!gated) {
      gated = true;
      firstWriteStarted();
      return gate.then(() => p);
    }
    return p;
  };

  const updateP = x.share("chatA", [{ workspace: W2, name: "Target", stations: [{ id: Q, name: "other" }] }], true, "lin@example.com");
  await started;
  const stopP = x.share("chatA", [], false, "lin@example.com");
  releaseFirstWrite();

  await Promise.all([updateP, stopP]);
  // Stop ran strictly after update: SQLite has no share and per-chat guests are cleared.
  assert.equal(shares.chatShare("chatA"), null);
  await assert.rejects(
    x.outside(Q, { method: "session.read", as: W2, tool: "chat_read", args: { chat: "chatA" } }, W1),
    /shares no chat with your workspace/,
  );
  await assert.rejects(
    x.outside(P, { method: "session.read", as: W2, tool: "chat_read", args: { chat: "chatA" } }, W1),
    /shares no chat with your workspace/,
  );
  await x.close();
});

test("updating share recipients preserves existing roster when untouched recipient omits stations, still rejects new empty recipient", async () => {
  const w1 = new Roster(W1, "Alpha", [{ id: X, name: "studio" }]);
  const dir = mkdtempSync(join(tmpdir(), "stillfail-xshare-preserve-"));
  const shares = new Shares();
  const x = new ChatShares({
    data: dir,
    store: shares as any,
    cloud: w1.cloudFor(X),
    ask: async () => ({ ok: true }),
    link: (c) => `https://app.still.fail/o/${W1}/${X}/${c}`,
    title: (c) => c,
    touches: (r) => {
      const m = String(r.method ?? "");
      if (m === "session.read") return [String((r.args as any)?.chat ?? "")];
      return [String(r.to ?? "")];
    },
    inbox: async () => ({ ok: true }),
  });

  // Initial share with W2 using station P.
  await x.share("chatA", [{ workspace: W2, name: "Target", stations: [{ id: P, name: "laptop" }] }], false, "lin@example.com");

  // Update share to add W3 (with station Q) while passing empty stations for existing recipient W2.
  const W3 = "w3";
  const updated = await x.share(
    "chatA",
    [
      { workspace: W2, name: "", stations: [] },
      { workspace: W3, name: "Third", stations: [{ id: Q, name: "desk" }] },
    ],
    true,
    "lin@example.com",
  );
  assert.ok(updated);
  assert.deepEqual(updated.to, [{ workspace: W2, name: "Target" }, { workspace: W3, name: "Third" }]);
  // W2 kept its existing station P and can still read; W3 gained station Q.
  const rW2 = await x.outside(P, { method: "session.read", as: W2, tool: "chat_read", args: { chat: "chatA" } }, W1);
  assert.deepEqual(rW2, { ok: true });
  const rW3 = await x.outside(Q, { method: "session.read", as: W3, tool: "chat_read", args: { chat: "chatA" } }, W1);
  assert.deepEqual(rW3, { ok: true });

  // Adding a brand-new workspace with empty stations must still fail validation.
  await assert.rejects(
    x.share("chatA", [{ workspace: "w-brand-new", name: "New", stations: [] }], false, "lin@example.com"),
    /stations: 1 to 64/,
  );
  await x.close();
});
