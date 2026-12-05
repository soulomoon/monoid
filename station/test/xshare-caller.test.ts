// Requests of another workspace's station are for one workspace of that station's (`as`, xshare/index.ts): what is
// shared with that workspace, and the answers that workspace's sessions are owed, never those of another workspace
// the same station is in. And a removal owed for a workspace a chat is in again never erases the row it has now.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Clock } from "effect";
import { Cloud } from "../src/cloud/state.ts";
import { Refused } from "../src/jobs/remote.ts";
import { XSHARE_IDLE_MS } from "../src/store/rows.ts";
import { ChatShares } from "../src/xshare/index.ts";

const A = "a".repeat(64);
const H = "h".repeat(64);
const P = "p".repeat(64);
const X = "x".repeat(64);
const W1 = "01W1";
const W2 = "01W2";
const W3 = "01W3";

type Roster = { workspace: string; name: string; stations: { id: string; name: string }[] };
const roster = (workspace: string, name: string, ...ids: string[]): Roster => ({ workspace, name, stations: ids.map((id) => ({ id, name: id.slice(0, 4) })) });

/// The control plane of a station in `rosters` (the first its home).
function cloudOf(id: string, rosters: Roster[]) {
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
}

/// The store's chat_shares (and handed-over chats), as the module uses it.
class Shares {
  rows = new Map<string, any>();
  handed = new Map<string, { session: string; station: string; ws: string | null; thread: null; there: null; at: number }>();
  chatShare(k: string) {
    return this.rows.get(k) ?? null;
  }
  chatShares() {
    return new Map(this.rows);
  }
  setChatShare(k: string, to: any[], write: boolean, by: string, thread: number | null = 1) {
    if (to.length === 0) this.rows.delete(k);
    else this.rows.set(k, { to, write, by, at: 1, thread });
  }
  // Each chat here goes by its own key alone: the one chat its share gives.
  shareCandidates(k: string) {
    return [{ id: k.length, home: k }];
  }
  handedTo(k: string) {
    return this.handed.get(k) ?? null;
  }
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

type Node = { id: string; dir: string; rosters: Roster[]; store: Shares; chatWs: Map<string, string>; inbox: any[]; refusing: string | null; holding: Promise<unknown> | null; xshare: ChatShares };

/// Stations on one simulated transport, as peer.ts routes: a station of a workspace of the caller's is asked inside it,
/// another only when the caller reaches it (shares chats with it or from it), and then as an outsider.
function network(stateOf: Record<string, unknown> = {}) {
  const nodes = new Map<string, Node>();
  /// Requests the transport fails (a station not answering), until cleared.
  let failing: ((to: string, request: any) => boolean) | null = null;
  /// What got through, in order.
  const sent: { from: string; to: string; request: any }[] = [];
  /// A station; given `dir`, the same station started again on what it kept there.
  const make = (id: string, rosters: Roster[], o: { dir?: string; clock?: Clock.Clock; previousGone?: Promise<unknown>; previousExited?: Promise<unknown> } = {}): Node => {
    const dir = o.dir ?? mkdtempSync(join(tmpdir(), "xshare-caller-"));
    if (stateOf[id] !== undefined) {
      mkdirSync(join(dir, "xshare"), { recursive: true });
      writeFileSync(join(dir, "xshare", "state.json"), JSON.stringify(stateOf[id]));
    }
    const node: Node = { id, dir, rosters, store: new Shares(), chatWs: new Map(), inbox: [], refusing: null, holding: null, xshare: null as any };
    node.xshare = new ChatShares({
      data: dir,
      store: node.store as any,
      cloud: cloudOf(id, rosters),
      clock: o.clock,
      previousGone: o.previousGone,
      previousExited: o.previousExited,
      chatWs: (chat) => node.chatWs.get(chat) ?? rosters[0]!.workspace,
      ask: async (to, request) => {
        const other = nodes.get(to);
        if (!other || failing?.(to, request)) throw new Error("peer unavailable");
        sent.push({ from: id, to, request });
        const ws = typeof request?.workspace === "string" ? request.workspace : rosters[0]!.workspace;
        const own = rosters.find((r) => r.workspace === ws);
        if (own) {
          if (!own.stations.some((s) => s.id === to)) throw new Error("peer is not another station in this workspace");
          return other.xshare.inside(id, request, ws);
        }
        if (!node.xshare.reaches(to, ws)) throw new Error("that station is of another workspace that shares no chat with this one");
        try {
          return await other.xshare.outside(id, request, ws);
        } catch (e) {
          throw new Refused((e as Error).message);
        }
      },
      link: (chat) => `https://app.still.fail/o/${node.chatWs.get(chat) ?? rosters[0]!.workspace}/${id}/${chat}`,
      linkAt: (station, ws, chat) => `https://app.still.fail/o/${ws}/${station}/${chat}`,
      title: (chat) => `title of ${chat}`,
      touches: (request) => [(request.args as { chat?: unknown } | undefined)?.chat ?? request.chat ?? request.to].filter((c): c is string => typeof c === "string"),
      inbox: async (peer, request, targetWs) => {
        if (node.holding !== null) await node.holding;
        if (node.refusing !== null) throw new Error(node.refusing);
        node.inbox.push({ peer, request, targetWs });
        return { ok: true };
      },
    });
    nodes.set(id, node);
    return node;
  };
  const settle = async (...xs: Node[]) => {
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setImmediate(r));
      await Promise.all(xs.map((n) => n.xshare.reconcile()));
    }
  };
  const fail = (f: ((to: string, request: any) => boolean) | null) => {
    failing = f;
  };
  return { make, settle, fail, nodes, sent };
}

test("a write for one workspace of a multi-workspace station never borrows another of its workspaces' share", async () => {
  const net = network();
  // A is in W1 (its home) and W3; H is W2's. H shares c-ro with W1 to read, c-rw with W3 to write.
  const w1 = roster(W1, "One", A);
  const w3 = roster(W3, "Three", A);
  const w2 = roster(W2, "Two", H);
  const a = net.make(A, [w1, w3]);
  const h = net.make(H, [w2]);
  await h.xshare.share("c-ro", [{ workspace: W1, name: "One", stations: w1.stations }], false, "h@x");
  await h.xshare.share("c-rw", [{ workspace: W3, name: "Three", stations: w3.stations }], true, "h@x");
  await a.xshare.trust(W2, "Two", H, "host", W1);
  await a.xshare.trust(W2, "Two", H, "host", W3);
  await net.settle(a, h);
  assert.deepEqual(a.xshare.borrowed(W1).map((b) => b.chat), ["c-ro"]);
  assert.deepEqual(a.xshare.borrowed(W3).map((b) => b.chat), ["c-rw"]);

  const send = (ws: string, request: Record<string, unknown>) =>
    a.xshare.send(H, { workspace: ws, ...request } as any, (r) => h.xshare.outside(A, r, r.workspace).catch((e: Error) => Promise.reject(new Refused(e.message))));

  // A session of W1 (A's home) holding c-rw's link: it says it writes for W1, and W1 may not write there.
  await assert.rejects(
    send(W1, { method: "session.message", session: "s-w1", to: "c-rw", toWorkspace: W2, text: "from W1" }),
    /not shared with your workspace/,
  );
  await assert.rejects(send(W1, { method: "session.read", session: "s-w1", tool: "chat_read", args: { chat: "c-rw" } }), /not shared with your workspace/);
  assert.equal(h.inbox.length, 0, "nothing of W1's reaches c-rw");
  // W3's session writes there: its own share.
  await send(W3, { method: "session.message", session: "s-w3", to: "c-rw", toWorkspace: W2, text: "from W3" });
  assert.equal(h.inbox.length, 1);
  assert.equal(h.inbox[0].request.as, W3);
  // And W1 reads what is shared with W1.
  await send(W1, { method: "session.read", session: "s-w1", tool: "chat_read", args: { chat: "c-ro" } });
  assert.equal(h.inbox.length, 2);

  // A request without the caller's workspace (an older station's) is refused with the update hint, for every kind.
  for (const request of [
    { method: "session.message", session: "s-old", to: "c-rw", toWorkspace: W2, text: "old" },
    { method: "session.put", session: "s-old", to: "c-rw", toWorkspace: W2, id: "f", offset: 0, data: "", final: true },
    { method: "session.read", session: "s-old", tool: "chat_read", args: { chat: "c-ro" } },
    { method: "session.file", chat: "c-ro", path: "x" },
    { method: "describe" },
    { method: "xshare.list" },
    { method: "xshare.roster", stations: [{ id: A, name: "a" }] },
  ]) {
    await assert.rejects(h.xshare.outside(A, request, W2), /caller's workspace: update this station/, String(request.method));
  }
  assert.equal(h.inbox.length, 2);
  await Promise.all([a.xshare.close(), h.xshare.close()]);
});

test("an answer is bound to the workspace a session wrote to: another workspace of the same station neither answers nor learns where the chat moved", async () => {
  const net = network();
  // X is in W1 (its home) and W3; P is W2's. P's session s1 writes to X's W1 chat c1.
  const w1 = roster(W1, "One", X);
  const w3 = roster(W3, "Three", X);
  const w2 = roster(W2, "Two", P);
  const x = net.make(X, [w1, w3]);
  const p = net.make(P, [w2]);
  await x.xshare.share("c1", [{ workspace: W2, name: "Two", stations: w2.stations }], true, "x@x");
  await p.xshare.trust(W1, "One", X, "studio");
  await net.settle(x, p);
  await p.xshare.send(X, { method: "session.message", session: "s1", to: "c1", toWorkspace: W1, workspace: W2 }, async (r) => r);

  const answer = (as: string, text: string) =>
    p.xshare.outside(X, { method: "session.message", session: "c1", to: "s1", toWorkspace: W2, as, text }, W2);
  // As W3 (not the workspace s1 wrote to on X): no answer.
  await assert.rejects(answer(W3, "as W3"), /shares no chat with your workspace/);
  assert.equal(p.inbox.length, 0);
  // As W1: answered.
  await answer(W1, "as W1");
  assert.equal(p.inbox.length, 1);
  assert.equal(p.inbox[0].targetWs, W2);

  // s1's chat handed to another station: W1 is told where it went, W3 is not.
  p.store.handed.set("s1", { session: "s1", station: "s".repeat(64), ws: W2, thread: null, there: null, at: 1 });
  await assert.rejects(answer(W3, "as W3, moved"), (e: Error) => !/moved to/.test(e.message) && /shares no chat/.test(e.message));
  await assert.rejects(answer(W1, "as W1, moved"), new RegExp(`moved to ${"s".repeat(64)}; send again to https://app.still.fail/o/${W2}/${"s".repeat(64)}/s1\\.`));
  assert.equal(p.inbox.length, 1);
  await Promise.all([x.xshare.close(), p.xshare.close()]);
});

test("a removal owed for a workspace the chat is in again is dropped, never sent late over the row the guests have now", async () => {
  // X in W1 (home) and W3, its chat c shared with W2 (P) and kept from before workspaces were told apart (no `from`).
  const net = network({
    [X]: {
      guests: { [W2]: { name: "Two", stations: { [P]: "laptop" } } },
      hosted: { c: { version: 1, hash: "pre-pr", told: { [`${W2}/${P}`]: 1 } } },
    },
  });
  const w1 = roster(W1, "One", X);
  const w3 = roster(W3, "Three", X);
  const w2 = roster(W2, "Two", P);
  const x = net.make(X, [w1, w3]);
  const p = net.make(P, [w2]);
  x.store.setChatShare("c", [{ workspace: W2, name: "Two" }], true, "x@x");
  const goneFrom = (ws: string) => (_to: string, r: any) => r?.method === "xshare.changed" && r.gone === true && r.from === ws;
  // In W1 now: the removal owed for W3 (from before) does not get through.
  x.chatWs.set("c", W1);
  net.fail(goneFrom(W3));
  await p.xshare.trust(W1, "One", X, "studio");
  await p.xshare.trust(W3, "Three", X, "studio");
  await net.settle(x, p);
  assert.ok(net.sent.every((s) => !(s.request.gone === true && s.request.from === W3)), "the W3 removal has not got through");
  assert.deepEqual(p.xshare.borrowed().map((b) => [b.chat, b.workspace]), [["c", W1]]);
  // Back in W3 while that removal is still owed: P is told of c in W3 (and that it is no longer W1's).
  x.chatWs.set("c", W3);
  await x.xshare.reconcile();
  assert.deepEqual(p.xshare.borrowed().map((b) => [b.chat, b.workspace]), [["c", W3]]);
  // The station answers again: the W3 removal owed from before is not sent (it would erase the row P has now).
  const mark = net.sent.length;
  net.fail(null);
  await x.xshare.reconcile();
  await net.settle(x, p);
  const late = net.sent.slice(mark).filter((s) => s.from === X && s.to === P && s.request.method === "xshare.changed" && s.request.gone === true);
  assert.deepEqual(late.map((s) => s.request.from), [], "no removal is sent late over the current share");
  assert.deepEqual(p.xshare.borrowed().map((b) => [b.chat, b.workspace]), [["c", W3]]);
  await Promise.all([x.xshare.close(), p.xshare.close()]);
});

/// A send whose answer the test gives: `reached` once it reached the transport.
const held = () => {
  let settle!: { resolve: (v: unknown) => void; reject: (e: Error) => void };
  let went!: () => void;
  const reached = new Promise<void>((r) => (went = r));
  const answer = new Promise((resolve, reject) => (settle = { resolve, reject }));
  return { reached, settle, transport: () => (went(), answer) };
};

test("overlapping sends of one session each keep or undo their own reply grant, never another's", async () => {
  const Y = "y".repeat(64);
  const net = network();
  // P's session s1 (W2) writes to X's W1 chat and Y's W3 chat at once.
  const w1 = roster(W1, "One", X);
  const w3 = roster(W3, "Three", Y);
  const w2 = roster(W2, "Two", P);
  const x = net.make(X, [w1]);
  const y = net.make(Y, [w3]);
  const p = net.make(P, [w2]);
  await p.xshare.trust(W1, "One", X, "x");
  await p.xshare.trust(W3, "Three", Y, "y");
  await net.settle(x, y, p);

  const message = (to: string, toWorkspace: string) => ({ method: "session.message" as const, session: "s1", to, toWorkspace, workspace: W2, text: "hi" });
  const answer = (from: Node, as: string) => p.xshare.outside(from.id, { method: "session.message", session: "c", to: "s1", toWorkspace: W2, as, text: `from ${as}` }, W2);
  const grants = () => JSON.parse(readFileSync(join(p.dir, "xshare", "state.json"), "utf8")).replies.s1 ?? [];

  // 1. Both in flight; the one to Y goes, then the one to X fails: Y's grant stays, X's does not.
  const toX = held();
  const toY = held();
  const sentX = p.xshare.send(X, message("cx", W1), toX.transport);
  const sentY = p.xshare.send(Y, message("cy", W3), toY.transport);
  await Promise.all([toX.reached, toY.reached]);
  toY.settle.resolve({ ok: true });
  await sentY;
  toX.settle.reject(new Error("X did not answer"));
  await assert.rejects(sentX, /X did not answer/);
  await answer(y, W3);
  assert.equal(p.inbox.length, 1, "Y answers s1");
  await assert.rejects(answer(x, W1), /shares no chat/, "X does not");
  // On disk once each send settled (not later): what a restart reads.
  assert.deepEqual(grants(), [`${W3}/${Y}`], "only the failed send's grant is undone");

  // 2. Both in flight again (X's anew); the one to X fails first, then a second one to Y fails: X's grant does not
  // come back, and Y's (taken by the send that went) stays.
  const againX = held();
  const againY = held();
  const sentX2 = p.xshare.send(X, message("cx", W1), againX.transport);
  const sentY2 = p.xshare.send(Y, message("cy", W3), againY.transport);
  await Promise.all([againX.reached, againY.reached]);
  againX.settle.reject(new Error("X did not answer again"));
  await assert.rejects(sentX2, /again/);
  againY.settle.reject(new Error("Y did not answer this time"));
  await assert.rejects(sentY2, /this time/);
  await assert.rejects(answer(x, W1), /shares no chat/);
  await answer(y, W3);
  assert.equal(p.inbox.length, 2);
  assert.deepEqual(grants(), [`${W3}/${Y}`]);

  // 3. Two to X in flight at once: one fails, the other goes; the grant stays.
  const first = held();
  const second = held();
  const one = p.xshare.send(X, message("cx", W1), first.transport);
  const two = p.xshare.send(X, message("cx", W1), second.transport);
  await Promise.all([first.reached, second.reached]);
  first.settle.reject(new Error("lost"));
  await assert.rejects(one, /lost/);
  second.settle.resolve({ ok: true });
  await two;
  await answer(x, W1);
  assert.equal(p.inbox.length, 3);
  assert.deepEqual(grants(), [`${W3}/${Y}`, `${W1}/${X}`]);
  await Promise.all([x.xshare.close(), y.xshare.close(), p.xshare.close()]);
});

/// P (W2) whose session s1 writes to X's W1 chat; X answers it as W1.
async function writer(o: { clock?: Clock.Clock } = {}) {
  const net = network();
  const w1 = roster(W1, "One", X);
  const w2 = roster(W2, "Two", P);
  const x = net.make(X, [w1]);
  const p = net.make(P, [w2], { clock: o.clock });
  await p.xshare.trust(W1, "One", X, "x");
  await net.settle(x, p);
  // What it wrote so far is on disk (a test starting it again, or breaking its file, does so after).
  await (p.xshare as unknown as { file?: { written(): Promise<void> } }).file?.written();
  const send = (on: Node, transport: () => Promise<unknown>) =>
    on.xshare.send(X, { method: "session.message", session: "s1", to: "cx", toWorkspace: W1, workspace: W2, text: "hi" }, transport);
  const answer = (on: Node) => on.xshare.outside(X, { method: "session.message", session: "c", to: "s1", toWorkspace: W2, as: W1, text: "back" }, W2);
  const onDisk = () => {
    try {
      return JSON.parse(readFileSync(join(p.dir, "xshare", "state.json"), "utf8")).replies?.s1 ?? [];
    } catch {
      return [];
    }
  };
  return { net, x, p, w2, send, answer, onDisk };
}

test("a send's reply grant is kept on disk only once its station took it: started again before that, the station refuses the answer", async () => {
  const { net, x, p, w2, send, answer, onDisk } = await writer();
  const inFlight = held();
  const sent = send(p, inFlight.transport);
  await inFlight.reached;
  // While it goes, X's answer is taken (from memory)…
  await answer(p);
  assert.equal(p.inbox.length, 1);
  // …but the station stops before X took it (what it had written is on disk), and starts again: nothing lets X answer.
  await p.xshare.close();
  assert.deepEqual(onDisk(), [], "nothing is written before X took the message");
  const again = net.make(P, [w2], { dir: p.dir });
  await assert.rejects(answer(again), /shares no chat with your workspace/);
  assert.equal(again.inbox.length, 0);
  // (the send never got through: the first process is gone)
  inFlight.settle.reject(new Error("station stopped"));
  await assert.rejects(sent, /station stopped/);
  assert.deepEqual(onDisk(), []);
  // Sent again and taken: kept, and a station started again takes X's answer.
  await send(again, async () => ({ ok: true }));
  await again.xshare.close();
  assert.deepEqual(onDisk(), [`${W1}/${X}`]);
  const third = net.make(P, [w2], { dir: p.dir });
  await answer(third);
  assert.equal(third.inbox.length, 1);
  await Promise.all([x.xshare.close(), third.xshare.close()]);
});

test("a grant that cannot be written is kept while the station runs and lost (refused) once it starts again", async () => {
  const { net, x, p, w2, send, answer } = await writer();
  // state.json cannot be written (a directory where the file goes).
  const file = join(p.dir, "xshare", "state.json");
  rmSync(file, { force: true });
  mkdirSync(file, { recursive: true });
  // The send still goes (the message was taken), and the answer is taken while this process runs.
  await send(p, async () => ({ ok: true }));
  await answer(p);
  assert.equal(p.inbox.length, 1);
  await p.xshare.close();
  // Started again: nothing on disk lets X answer, the safe way.
  const again = net.make(P, [w2], { dir: p.dir });
  await assert.rejects(answer(again), /shares no chat with your workspace/);
  await Promise.all([x.xshare.close(), again.xshare.close()]);
});

test("a grant past its six hours is live again as soon as a new send goes, so a quick answer is taken", async () => {
  const { testClock } = await import("./hub-fakes.ts");
  const time = testClock();
  const { x, p, send, answer } = await writer({ clock: time.clock });
  await send(p, async () => ({ ok: true }));
  await answer(p);
  assert.equal(p.inbox.length, 1);
  // Six hours and more without a word: lapsed.
  await time.adjust(XSHARE_IDLE_MS + 60_000);
  await assert.rejects(answer(p), /shares no chat with your workspace/);
  // Written to again: X's answer before the send returns is taken.
  const inFlight = held();
  const sent = send(p, inFlight.transport);
  await inFlight.reached;
  await answer(p);
  assert.equal(p.inbox.length, 2);
  inFlight.settle.resolve({ ok: true });
  await sent;
  await answer(p);
  assert.equal(p.inbox.length, 3);
  await Promise.all([x.xshare.close(), p.xshare.close()]);
});

test("a station started while the one before it still runs reads state.json once that one is gone: a grant it wrote meanwhile is kept", async () => {
  const net = network();
  const w2 = roster(W2, "Two", P);
  const w1 = roster(W1, "One", X);
  const x = net.make(X, [w1]);
  let gone!: () => void;
  const previousGone = new Promise<void>((r) => (gone = r));
  const dir = mkdtempSync(join(tmpdir(), "xshare-caller-"));
  // The next process is made (and started) while the one before it still runs…
  const p = net.make(P, [w2], { dir, previousGone });
  p.xshare.start();
  // …which commits a reply grant (s1 wrote to W1 on X) before it is gone.
  mkdirSync(join(dir, "xshare"), { recursive: true });
  writeFileSync(join(dir, "xshare", "state.json"), JSON.stringify({ replies: { s1: [`${W1}/${X}`] }, answered: { s1: { [`${W1}/${X}`]: Date.now() } } }));
  gone();
  await previousGone;
  await new Promise((r) => setImmediate(r));
  // X's answer is taken: the grant was read.
  await p.xshare.outside(X, { method: "session.message", session: "c", to: "s1", toWorkspace: W2, as: W1, text: "back" }, W2);
  assert.equal(p.inbox.length, 1);
  await Promise.all([x.xshare.close(), p.xshare.close()]);
});

test("an answer the session refuses (an archived chat) does not keep its reply grant going", async () => {
  const { testClock } = await import("./hub-fakes.ts");
  const time = testClock();
  const { x, p, send, answer } = await writer({ clock: time.clock });
  await send(p, async () => ({ ok: true }));
  // Five hours on, X answers but s1's chat refuses it: nothing taken, and the grant's six hours do not start again.
  await time.adjust(5 * 60 * 60_000);
  p.refusing = "that chat is archived";
  await assert.rejects(answer(p), /archived/);
  p.refusing = null;
  // Two hours more: six hours since s1 last wrote to X, and X's next answer is refused.
  await time.adjust(2 * 60 * 60_000);
  await assert.rejects(answer(p), /shares no chat with your workspace/);
  assert.equal(p.inbox.length, 0);
  // Written to again, X's answer is taken; a taken answer keeps the grant going.
  await send(p, async () => ({ ok: true }));
  await time.adjust(5 * 60 * 60_000);
  await answer(p);
  await time.adjust(2 * 60 * 60_000);
  await answer(p);
  assert.equal(p.inbox.length, 2);
  await Promise.all([x.xshare.close(), p.xshare.close()]);
});

test("a file staged for an answer (session.put) does not keep its reply grant going: the message naming it may be refused", async () => {
  const { testClock } = await import("./hub-fakes.ts");
  const time = testClock();
  const { x, p, send, answer } = await writer({ clock: time.clock });
  await send(p, async () => ({ ok: true }));
  // Five hours on, X stages a file for its answer; the message is never taken.
  await time.adjust(5 * 60 * 60_000);
  await p.xshare.outside(X, { method: "session.put", session: "c", to: "s1", toWorkspace: W2, as: W1, id: "f1", name: "a.txt", size: 1 }, W2);
  assert.equal(p.inbox.length, 1);
  // Two hours more: six since s1 last wrote to X, and the staged file did not count.
  await time.adjust(2 * 60 * 60_000);
  await assert.rejects(answer(p), /shares no chat with your workspace/);
  await Promise.all([x.xshare.close(), p.xshare.close()]);
});

test("an answer let in by a live grant keeps it going though the grant lapsed while the answer was taken", async () => {
  const { testClock } = await import("./hub-fakes.ts");
  const time = testClock();
  const { x, p, send, answer } = await writer({ clock: time.clock });
  await send(p, async () => ({ ok: true }));
  await time.adjust(XSHARE_IDLE_MS - 60_000);
  // Let in a minute before the grant lapses, taken two minutes later.
  let release!: () => void;
  p.holding = new Promise<void>((r) => (release = r));
  const taking = answer(p);
  await new Promise((r) => setImmediate(r));
  await time.adjust(2 * 60_000);
  release();
  p.holding = null;
  await taking;
  // The grant goes on from when it was taken: the next answer is taken too.
  await time.adjust(60_000);
  await answer(p);
  assert.equal(p.inbox.length, 2);
  await Promise.all([x.xshare.close(), p.xshare.close()]);
});

test("a grant the station before wrote after it was waited for long enough, while it still ran, is taken in once it exited", async () => {
  const net = network();
  const w2 = roster(W2, "Two", P);
  const w1 = roster(W1, "One", X);
  const x = net.make(X, [w1]);
  const dir = mkdtempSync(join(tmpdir(), "xshare-caller-"));
  let exited!: () => void;
  const previousExited = new Promise<void>((r) => (exited = r));
  // Waited for long enough (gone), the new process serves and reads state.json; the one before still runs…
  const p = net.make(P, [w2], { dir, previousGone: Promise.resolve(), previousExited });
  p.xshare.start();
  await new Promise((r) => setImmediate(r));
  await assert.rejects(p.xshare.outside(X, { method: "session.message", session: "c", to: "s1", toWorkspace: W2, as: W1, text: "early" }, W2), /shares no chat with your workspace/);
  // …and commits a reply grant (s1 wrote to W1 on X) before it exits.
  mkdirSync(join(dir, "xshare"), { recursive: true });
  writeFileSync(join(dir, "xshare", "state.json"), JSON.stringify({ replies: { s1: [`${W1}/${X}`] }, answered: { s1: { [`${W1}/${X}`]: Date.now() } } }));
  exited();
  await previousExited;
  await new Promise((r) => setImmediate(r));
  await p.xshare.outside(X, { method: "session.message", session: "c", to: "s1", toWorkspace: W2, as: W1, text: "back" }, W2);
  assert.equal(p.inbox.length, 1);
  await Promise.all([x.xshare.close(), p.xshare.close()]);
});
