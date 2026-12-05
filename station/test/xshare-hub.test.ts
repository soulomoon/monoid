// A chat shared with another workspace, as the agents there use it: two stations of different
// workspaces, their hubs and chat shares wired as agents.ts wires them, the transport between them a direct call.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Refused } from "../src/jobs/remote.ts";
import { newSession } from "../src/sessions/lifecycle.ts";
import { fromPeer, sender } from "../src/sessions/messages.ts";
import { chatsTouched, type DeliverySender, forPeer, type PeerSender, READ, sendDelivery, validateWirePeerRequest } from "../src/sessions/others.ts";
import { FILE, fileForPeer, PUT, putForPeer } from "../src/sessions/peer-files.ts";
import { withBytes } from "../src/mesh/bus.ts";
import { fileBytes } from "../src/mesh/files.ts";
import { ChatShares } from "../src/xshare/index.ts";
import { Cloud } from "../src/cloud/state.ts";
import { sessionKey } from "../src/sessions/hub.ts";
import type { Clock } from "effect";
import { XSHARE_IDLE_MS } from "../src/store/rows.ts";
import { Rig, say, settle, testClock } from "./hub-fakes.ts";

type Side = { rig: Rig; xshare: ChatShares };

function side(workspace: string, station: string, name: string, other: () => Side, clock?: Clock.Clock): Side {
  const rig = new Rig({ link: true, place: { workspace, station }, workspaces: [workspace], clock });
  const hub = rig.hub;
  const inbox = async (peer: string, request: any, targetWs?: string | null) => {
    switch (request?.method) {
      case READ:
        return forPeer(hub, peer, request);
      case FILE:
        return fileForPeer(hub, request);
      case PUT:
        return putForPeer(hub, peer, request, null, targetWs ?? null, true);
      default:
        return fromPeer(hub, peer, request, null, targetWs ?? null, true);
    }
  };
  const cloud: any = Object.assign(Object.create(Cloud.prototype), {
    peersCurrent: true,
    lock: null,
    state: { station, workspace, workspace_name: name, peers: [{ id: station, name }], revocations: [] },
    listen: () => () => {},
  });
  const me: Side = { rig, xshare: null as any };
  // The transport: only the other station, of another workspace, and only when this one reaches it (peer.ts).
  const ask = async (to: string, request: any) => {
    const there = other();
    if (to !== there.rig.place.station || !me.xshare.reaches(to, request?.workspace)) throw new Error("that station is of another workspace that shares no chat with this one");
    try {
      return await there.xshare.outside(station, request, request?.workspace);
    } catch (e) {
      throw new Refused((e as Error).message);
    }
  };
  me.xshare = new ChatShares({
    data: mkdtempSync(join(tmpdir(), "xshare-hub-")),
    store: rig.store,
    cloud,
    ask,
    link: (chat) => hub.link(chat) ?? null,
    title: (chat) => sender(hub, chat)[0],
    touches: (request) => chatsTouched(hub, request),
    inbox,
    clock,
  });
  hub.onPeer((to, request) => me.xshare.send(to, request, (r) => ask(to, r)));
  hub.onOutsideChats(() => me.xshare.borrowed());
  return me;
}

test("an agent of another workspace finds, reads and (when allowed) writes to a chat shared with it, and is answered", async () => {
  let near: Side;
  const far: Side = side("W1", "far", "Team", () => near);
  near = side("W2", "near", "Home", () => far);
  const a = say("<@UBOT> the release plan");
  await far.rig.accept(a);
  const b = say("<@UBOT> something private");
  await far.rig.accept(b);
  const n = say("<@UBOT> what is the plan over there?");
  await near.rig.accept(n);
  await settle();
  const keyA = sessionKey("cl", "C1", a.threadTs);
  const keyB = sessionKey("cl", "C1", b.threadTs);
  const keyN = sessionKey("cl", "C1", n.threadTs);
  const linkA = far.rig.hub.link(keyA)!;
  const linkB = far.rig.hub.link(keyB)!;

  // Nothing shared: a chat of the other workspace cannot be read.
  assert.match(await near.rig.refused(keyN, "chat_read", { chat: linkA }), /shares no chat/);

  // Shared read-only with W2, whose member said to take chats from "far".
  await far.xshare.share(keyA, [{ workspace: "W2", name: "Home", stations: [{ id: "near", name: "laptop" }] }], false, "a@example.com");
  await near.xshare.trust("W1", "Team", "far", "studio");
  await Promise.all([far.xshare.reconcile(), near.xshare.reconcile()]);
  await Promise.all([far.xshare.reconcile(), near.xshare.reconcile()]);
  const list = await near.rig.call(keyN, "chat_list", {});
  assert.ok(list.includes(`${linkA} (shared from workspace "Team", read only)`), list);
  const read = await near.rig.call(keyN, "chat_read", { chat: linkA });
  assert.ok(read.includes("the release plan"), read);
  // Its execution history is not: it spans every chat of the session, where a share gives one.
  assert.match(await near.rig.refused(keyN, "session_history", { chat: linkA }), /not shared with your workspace/);
  // Another chat of that station is not shared.
  assert.match(await near.rig.refused(keyN, "chat_read", { chat: linkB }), /not shared with your workspace/);
  assert.match(await near.rig.refused(keyN, "session_send", { to: linkA, text: "hello" }), /read only/);
  assert.match(await near.rig.refused(keyN, "chat_create", { for: "me", key: "x", station: "far", text: "x" }), /./);

  // Writable: the message is posted there, and its agent can answer the session that wrote.
  await far.xshare.share(keyA, [{ workspace: "W2", name: "Home", stations: [{ id: "near", name: "laptop" }] }], true, "a@example.com");
  await Promise.all([far.xshare.reconcile(), near.xshare.reconcile()]);
  assert.ok((await near.rig.call(keyN, "chat_list", {})).includes("you may send to it"));
  await near.rig.call(keyN, "session_send", { to: linkA, text: "send me the plan" });
  const thread = far.rig.thread("C1", a.threadTs);
  const got = far.rig.letters(thread.id).at(-1)!;
  assert.ok(got.author === `near/${keyN}` && got.text.endsWith("send me the plan"), got.text);
  // Its agent is told who wrote by that chat's name, as the letter was marked: no session of this station's is the writer.
  await far.rig.quiet();
  const told = far.rig.claude.sessions.flatMap((s) => [...s.prompts, ...s.steers]).find((p) => p.includes("send me the plan"))!;
  assert.ok(got.letter?.title && told.includes(`from="${got.letter.title}" bot`), told);
  await far.rig.call(keyA, "session_send", { to: near.rig.hub.link(keyN)!, text: "here it is" });
  const answered = near.rig.letters(near.rig.thread("C1", n.threadTs).id).at(-1)!;
  assert.ok(answered.author === `far/${keyA}` && answered.text.endsWith("here it is"), answered.text);
  // It cannot write to another session there.
  const other = say("<@UBOT> unrelated");
  await near.rig.accept(other);
  await settle();
  assert.match(await far.rig.refused(keyA, "session_send", { to: near.rig.hub.link(sessionKey("cl", "C1", other.threadTs))!, text: "hi" }), /shares no chat/);

  // No longer shared: gone from the list, and refused.
  await far.xshare.share(keyA, [], false, "a@example.com");
  await Promise.all([far.xshare.reconcile(), near.xshare.reconcile()]);
  assert.ok(!(await near.rig.call(keyN, "chat_list", {})).includes("Shared with this workspace"));
  assert.match(await near.rig.refused(keyN, "chat_read", { chat: linkA }), /not shared|shares no chat/);
  await Promise.all([far.xshare.close(), near.xshare.close()]);
  await far.rig.close();
  await near.rig.close();
});

test("a share lapses once its agents have not read or written for six hours, until a person shares it again", async () => {
  const time = testClock();
  const HOUR = 60 * 60_000;
  let near: Side;
  const far: Side = side("W1", "far", "Team", () => near, time.clock);
  near = side("W2", "near", "Home", () => far, time.clock);
  far.xshare.start();
  near.xshare.start();
  const a = say("<@UBOT> the release plan");
  await far.rig.accept(a);
  const n = say("<@UBOT> what is the plan over there?");
  await near.rig.accept(n);
  await settle();
  const keyA = sessionKey("cl", "C1", a.threadTs);
  const keyN = sessionKey("cl", "C1", n.threadTs);
  const linkA = far.rig.hub.link(keyA)!;
  const linkN = near.rig.hub.link(keyN)!;
  const both = async () => {
    await settle();
    await Promise.all([far.xshare.reconcile(), near.xshare.reconcile()]);
    await Promise.all([far.xshare.reconcile(), near.xshare.reconcile()]);
  };
  const to = [{ workspace: "W2", name: "Home", stations: [{ id: "near", name: "laptop" }] }];
  await far.xshare.share(keyA, to, true, "a@example.com");
  await near.xshare.trust("W1", "Team", "far", "studio");
  await both();

  // Each use goes on from then: read at 5 hours, written to at 10 (answered at 14), read at 15, each inside six hours of
  // the one before.
  await time.adjust(5 * HOUR);
  assert.ok((await near.rig.call(keyN, "chat_read", { chat: linkA })).includes("the release plan"));
  await time.adjust(5 * HOUR);
  await near.rig.call(keyN, "session_send", { to: linkA, text: "send me the plan" });
  await time.adjust(4 * HOUR);
  await far.rig.call(keyA, "session_send", { to: linkN, text: "here it is" });
  await time.adjust(HOUR);
  // Its execution history is not: it spans every chat of the session, where a share gives one.
  assert.match(await near.rig.refused(keyN, "session_history", { chat: linkA }), /not shared with your workspace/);
  assert.ok((await near.rig.call(keyN, "chat_list", {})).includes(`${linkA} (shared from`));

  // Six hours without: the chat is no longer shared with W2 (its row says so, its list no longer has it), its agents
  // are told why, and its agent no longer answers the session that wrote.
  await time.adjust(XSHARE_IDLE_MS);
  await both();
  assert.equal(far.rig.store.chatShare(keyA), null);
  assert.ok(!(await near.rig.call(keyN, "chat_list", {})).includes(`${linkA} (shared from`));
  assert.match(await near.rig.refused(keyN, "chat_read", { chat: linkA }), /lapsed, unused for 6 hours/);
  assert.match(await near.rig.refused(keyN, "session_send", { to: linkA, text: "still there?" }), /lapsed/);
  assert.match(await far.rig.refused(keyA, "session_send", { to: linkN, text: "one more thing" }), /./);

  // Shared again by a person: on for another six hours.
  await far.xshare.share(keyA, to, true, "a@example.com");
  await both();
  assert.ok((await near.rig.call(keyN, "chat_read", { chat: linkA })).includes("the release plan"));
  assert.ok((await near.rig.call(keyN, "chat_list", {})).includes(`${linkA} (shared from`));
  await Promise.all([far.xshare.close(), near.xshare.close()]);
  await far.rig.close();
  await near.rig.close();
});

function listDirSafe(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}

test("real receiving host enforces target workspace on session.message and session.put (outside and same-workspace shortcut)", async () => {
  const scenarios = [
    { name: "outside trust order [W1, W3]", hostInW2: false, order: ["W1", "W3"] as const },
    { name: "outside trust order [W3, W1]", hostInW2: false, order: ["W3", "W1"] as const },
    { name: "same-workspace-peer shortcut (host also in W2)", hostInW2: true, order: ["W1", "W3"] as const },
  ];

  for (const sc of scenarios) {
    const farWorkspaces = sc.hostInW2 ? ["W1", "W3", "W2"] : ["W1", "W3"];
    const farRig = new Rig({ link: true, place: { workspace: "W1", station: "far" }, workspaces: farWorkspaces });
    const nearRig = new Rig({ link: true, place: { workspace: "W2", station: "near" }, workspaces: ["W2"] });
    const w2Peers = sc.hostInW2
      ? [{ id: "near", name: "laptop" }, { id: "far", name: "studio" }]
      : [{ id: "near", name: "laptop" }];

    const makeCloud = (station: string, homeWs: string, homeName: string, homePeers: { id: string; name: string }[], joined: { workspace: string; workspace_name: string; peers: { id: string; name: string }[] }[]) =>
      Object.assign(Object.create(Cloud.prototype), {
        peersCurrent: true,
        lock: null,
        state: {
          station,
          workspace: homeWs,
          workspace_name: homeName,
          peers: homePeers,
          revocations: [],
          joined: joined.map((j) => ({ ...j, revocations: [] })),
        },
        listen: () => () => {},
      });

    const farCloud: any = makeCloud(
      "far",
      "W1",
      "One",
      [{ id: "far", name: "studio" }],
      [
        { workspace: "W3", workspace_name: "Three", peers: [{ id: "far", name: "studio" }] },
        ...(sc.hostInW2 ? [{ workspace: "W2", workspace_name: "Home", peers: w2Peers }] : []),
      ],
    );
    const nearCloud: any = makeCloud("near", "W2", "Home", w2Peers, []);

    const makeLocal = (rig: Rig) => async (peer: string, request: any, ws: string | null = null, targetWs: string | null = null, outside = false) => {
      switch (request?.method) {
        case READ:
          return forPeer(rig.hub, peer, request, ws);
        case FILE:
          return fileForPeer(rig.hub, request, ws);
        case PUT:
          return putForPeer(rig.hub, peer, request, ws, targetWs, outside);
        default:
          return fromPeer(rig.hub, peer, request, ws, targetWs, outside);
      }
    };
    const farLocal = makeLocal(farRig);
    const nearLocal = makeLocal(nearRig);

    let farXshare!: ChatShares;
    let nearXshare!: ChatShares;

    // Mirror real mesh/peer.ts + agents.ts:586-587 routing between near and far.
    const dispatch = (fromId: string, fromCloud: any, fromXshare: () => ChatShares, toId: string, toCloud: any, toXshare: () => ChatShares, toLocal: ReturnType<typeof makeLocal>) =>
      async (target: string, request: any) => {
        if (target !== toId) throw new Error(`unexpected station ${target}`);
        const ws: string = typeof request?.workspace === "string" ? request.workspace : fromCloud.home();
        const own = fromCloud.membership(ws);
        const sameWsPeer = own !== null && own.peers.some((p: any) => p.id === toId);
        if (!sameWsPeer) {
          if (!fromXshare().reaches(toId, ws)) throw new Error("that station is of another workspace that shares no chat with this one");
          if (toCloud.membership(ws) === null) throw new Error("station is outside this workspace");
          try {
            return await toXshare().outside(fromId, request, ws);
          } catch (e) {
            throw new Refused((e as Error).message);
          }
        }
        try {
          if (String(request?.method ?? "").startsWith("xshare.")) return await toXshare().inside(fromId, request, ws);
          if (typeof request?.as === "string" && request.as !== ws) return await toXshare().outside(fromId, request, ws);
          return await toLocal(fromId, request, ws);
        } catch (e) {
          throw new Refused((e as Error).message);
        }
      };

    const farAsk = dispatch("far", farCloud, () => farXshare, "near", nearCloud, () => nearXshare, nearLocal);
    const nearAsk = dispatch("near", nearCloud, () => nearXshare, "far", farCloud, () => farXshare, farLocal);

    farXshare = new ChatShares({
      data: farRig.dir,
      store: farRig.store,
      cloud: farCloud,
      ask: farAsk,
      link: (chat) => farRig.hub.link(chat) ?? null,
      title: (chat) => sender(farRig.hub, chat)[0],
      touches: (request) => chatsTouched(farRig.hub, request),
      inbox: (peer, request, targetWs) => farLocal(peer, request, null, targetWs ?? null, true),
      chatWs: (chat) => {
        const ws = farRig.store.sessionWs(chat);
        return ws === undefined ? null : (ws ?? farRig.hub.wsOf(null));
      },
    });
    nearXshare = new ChatShares({
      data: nearRig.dir,
      store: nearRig.store,
      cloud: nearCloud,
      ask: nearAsk,
      link: (chat) => nearRig.hub.link(chat) ?? null,
      title: (chat) => sender(nearRig.hub, chat)[0],
      touches: (request) => chatsTouched(nearRig.hub, request),
      inbox: (peer, request, targetWs) => nearLocal(peer, request, null, targetWs ?? null, true),
      chatWs: (chat) => {
        const ws = nearRig.store.sessionWs(chat);
        return ws === undefined ? null : (ws ?? nearRig.hub.wsOf(null));
      },
    });

    farRig.hub.onPeer((to, request) => farXshare.send(to, request, (r) => farAsk(to, r)));
    nearRig.hub.onPeer((to, request) => nearXshare.send(to, request, (r) => nearAsk(to, r)));
    farRig.hub.onOutsideChats((ws) => farXshare.borrowed(ws));
    nearRig.hub.onOutsideChats((ws) => nearXshare.borrowed(ws));

    // Create real W3 chat on far (shared writable with W2) and real W2 sender chat on near.
    const [chatKey] = await newSession(farRig.hub, { runtime: "claude", createdBy: "a@x", ws: "W3", title: "W3 Chat" });
    const [senderKey] = await newSession(nearRig.hub, { runtime: "claude", createdBy: "b@x", ws: "W2", title: "W2 Sender" });
    await farXshare.share(chatKey, [{ workspace: "W2", name: "Home", stations: w2Peers }], true, "a@x");
    for (const ws of sc.order) await nearXshare.trust(ws, ws, "far", "studio", "W2");
    await Promise.all([farXshare.reconcile(), nearXshare.reconcile()]);
    await Promise.all([farXshare.reconcile(), nearXshare.reconcile()]);

    const senderRow = nearRig.store.getSession(senderKey)!;
    const chatRow = farRig.store.getSession(chatKey)!;
    const chatThread = farRig.store.homeChat(chatKey)!;
    const uploadsDir = join(chatRow.workspace, "uploads");
    const stagedDir = join(farRig.dir, "remote", "staged");

    writeFileSync(join(senderRow.workspace, "for-w3.txt"), "payload-for-w3");
    writeFileSync(join(senderRow.workspace, "for-w1.txt"), "payload-for-w1");
    writeFileSync(join(senderRow.workspace, "stale-w3.txt"), "must-not-deliver");

    const linkW3 = `https://app.still.fail/o/W3/far/${encodeURIComponent(chatKey)}`;
    const linkW1 = `https://app.still.fail/o/W1/far/${encodeURIComponent(chatKey)}`;
    const linkW2 = `https://app.still.fail/o/W2/far/${encodeURIComponent(chatKey)}`;
    const linkW9 = `https://app.still.fail/o/W9/far/${encodeURIComponent(chatKey)}`;

    // 1. Matching W3-addressed message + attachment delivers to the actual W3 conversation and file destination.
    await nearRig.call(senderKey, "session_send", { to: linkW3, text: "hello w3", files: ["for-w3.txt"] });
    const lettersAfterW3 = farRig.letters(chatThread.id);
    assert.equal(lettersAfterW3.length, 1, `${sc.name}: W3 letter must arrive`);
    assert.ok(lettersAfterW3[0]!.text.endsWith("hello w3"), lettersAfterW3[0]!.text);
    const uploadsAfterW3 = listDirSafe(uploadsDir);
    assert.equal(uploadsAfterW3.length, 1, `${sc.name}: W3 attachment must land in uploads`);
    assert.equal(readFileSync(join(uploadsDir, uploadsAfterW3[0]!), "utf8"), "payload-for-w3");
    assert.deepEqual(listDirSafe(stagedDir), [], `${sc.name}: staged dir must be drained after claim`);

    // 2. Chat moves from W3 to W1 keeping its session key, and W1 shares it writable with W2.
    //    Sending a W3-addressed message OR attachment MUST be rejected, with NOTHING reaching W1's conversation or file store!
    farRig.store.setSessionsWs("W3", "W1");
    assert.equal(farRig.hub.wsOf(chatKey), "W1");
    assert.equal(farRig.store.sessionWs(chatKey), "W1");
    assert.equal(farRig.store.chatShare(chatKey)?.write, true);

    await assert.rejects(
      nearRig.call(senderKey, "session_send", { to: linkW3, text: "stale w3 with file", files: ["stale-w3.txt"] }),
      /not shared|not in the workspace|no session/,
      `${sc.name}: W3-addressed attachment+message after move to W1 must be rejected`,
    );
    assert.equal(farRig.letters(chatThread.id).length, 1, `${sc.name}: no letter may reach moved W1 conversation`);
    assert.deepEqual(listDirSafe(uploadsDir), uploadsAfterW3, `${sc.name}: no file may reach moved W1 uploads`);
    assert.deepEqual(listDirSafe(stagedDir), [], `${sc.name}: rejected session.put must not stage any file`);

    await assert.rejects(
      nearRig.call(senderKey, "session_send", { to: linkW3, text: "stale w3 text only" }),
      /not shared|not in the workspace|no session/,
      `${sc.name}: W3-addressed text-only message after move to W1 must be rejected`,
    );
    assert.equal(farRig.letters(chatThread.id).length, 1, `${sc.name}: no text-only letter may reach moved W1 conversation`);

    // 3. Untrusted W9 link is also rejected without delivering or staging anything.
    await assert.rejects(
      nearRig.call(senderKey, "session_send", { to: linkW9, text: "evil w9", files: ["stale-w3.txt"] }),
      /./,
      `${sc.name}: untrusted W9 link must be rejected`,
    );
    assert.equal(farRig.letters(chatThread.id).length, 1);
    assert.deepEqual(listDirSafe(stagedDir), []);

    // 4. Addressing the actual new workspace W1 delivers to W1 conversation and uploads.
    await nearRig.call(senderKey, "session_send", { to: linkW1, text: "hello w1", files: ["for-w1.txt"] });
    const lettersAfterW1 = farRig.letters(chatThread.id);
    assert.equal(lettersAfterW1.length, 2, `${sc.name}: matching W1 letter must arrive`);
    assert.ok(lettersAfterW1[1]!.text.endsWith("hello w1"));
    const uploadsAfterW1 = listDirSafe(uploadsDir);
    assert.equal(uploadsAfterW1.length, 2, `${sc.name}: matching W1 attachment must land in uploads`);
    assert.ok(uploadsAfterW1.some((f) => readFileSync(join(uploadsDir, f), "utf8") === "payload-for-w1"));

    // 5. On the same-workspace-peer shortcut, if the chat moves into W2 itself, an old W3 link is STILL rejected,
    //    while the W2 link succeeds.
    if (sc.hostInW2) {
      farRig.store.setSessionsWs("W1", "W2");
      await assert.rejects(
        nearRig.call(senderKey, "session_send", { to: linkW3, text: "stale w3 into w2", files: ["stale-w3.txt"] }),
        /not shared|not in the workspace|no session/,
        `${sc.name}: W3 link must not deliver into W2 chat via same-workspace shortcut`,
      );
      assert.equal(farRig.letters(chatThread.id).length, 2);
      assert.deepEqual(listDirSafe(stagedDir), []);

      await nearRig.call(senderKey, "session_send", { to: linkW2, text: "hello w2" });
      assert.equal(farRig.letters(chatThread.id).length, 3);
      assert.ok(farRig.letters(chatThread.id)[2]!.text.endsWith("hello w2"));
    }

    await Promise.all([farXshare.close(), nearXshare.close()]);
    await Promise.all([farRig.close(), nearRig.close()]);
  }
});

test("handover preserves link target workspace for both session.put and session.message (rejecting stale W3 after move to W1, delivering when still in W3)", async () => {
  const scenarios = [
    { name: "handover outside trust order [W1, W3]", stationBInW2: false, order: ["W1", "W3"] as const },
    { name: "handover outside trust order [W3, W1]", stationBInW2: false, order: ["W3", "W1"] as const },
    { name: "handover same-workspace-peer shortcut (station B also in W2)", stationBInW2: true, order: ["W1", "W3"] as const },
  ];

  for (const sc of scenarios) {
    // Station A (in W2 + W3) handed a W3 chat over to Station B (in W1 + W3, and W2 in the shortcut scenario).
    const aRig = new Rig({ link: true, place: { workspace: "W2", station: "stationA" }, workspaces: ["W2", "W3"] });
    const bWorkspaces = sc.stationBInW2 ? ["W1", "W3", "W2"] : ["W1", "W3"];
    const bRig = new Rig({ link: true, place: { workspace: "W1", station: "stationB" }, workspaces: bWorkspaces });
    const w2Peers = sc.stationBInW2
      ? [{ id: "stationA", name: "alpha" }, { id: "stationB", name: "beta" }]
      : [{ id: "stationA", name: "alpha" }];
    const w3Peers = [{ id: "stationA", name: "alpha" }, { id: "stationB", name: "beta" }];

    const makeCloud = (station: string, homeWs: string, homeName: string, homePeers: { id: string; name: string }[], joined: { workspace: string; workspace_name: string; peers: { id: string; name: string }[] }[]) =>
      Object.assign(Object.create(Cloud.prototype), {
        peersCurrent: true,
        lock: null,
        state: {
          station,
          workspace: homeWs,
          workspace_name: homeName,
          peers: homePeers,
          revocations: [],
          joined: joined.map((j) => ({ ...j, revocations: [] })),
        },
        listen: () => () => {},
      });

    const aCloud: any = makeCloud(
      "stationA",
      "W2",
      "Home",
      w2Peers,
      [{ workspace: "W3", workspace_name: "Three", peers: w3Peers }],
    );
    const bCloud: any = makeCloud(
      "stationB",
      "W1",
      "One",
      [{ id: "stationB", name: "beta" }],
      [
        { workspace: "W3", workspace_name: "Three", peers: w3Peers },
        ...(sc.stationBInW2 ? [{ workspace: "W2", workspace_name: "Home", peers: w2Peers }] : []),
      ],
    );

    const makeLocal = (rig: Rig) => async (peer: string, request: any, ws: string | null = null, targetWs: string | null = null, outside = false) => {
      switch (request?.method) {
        case READ:
          return forPeer(rig.hub, peer, request, ws);
        case FILE:
          return fileForPeer(rig.hub, request, ws);
        case PUT:
          return putForPeer(rig.hub, peer, request, ws, targetWs, outside);
        default:
          return fromPeer(rig.hub, peer, request, ws, targetWs, outside);
      }
    };
    const aLocal = makeLocal(aRig);
    const bLocal = makeLocal(bRig);

    let aXshare!: ChatShares;
    let bXshare!: ChatShares;
    const observedToWs: { method: string; toWorkspace: unknown }[] = [];

    const dispatch = (fromId: string, fromCloud: any, fromXshare: () => ChatShares, toId: string, toCloud: any, toXshare: () => ChatShares, toLocal: ReturnType<typeof makeLocal>, record: boolean) =>
      async (target: string, request: any) => {
        if (target !== toId) throw new Error(`unexpected station ${target}`);
        if (record && (request?.method === "session.put" || request?.method === "session.message")) {
          observedToWs.push({ method: request.method, toWorkspace: request.toWorkspace });
        }
        const ws: string = typeof request?.workspace === "string" ? request.workspace : fromCloud.home();
        const own = fromCloud.membership(ws);
        const sameWsPeer = own !== null && own.peers.some((p: any) => p.id === toId);
        if (!sameWsPeer) {
          if (!fromXshare().reaches(toId, ws)) throw new Error("that station is of another workspace that shares no chat with this one");
          if (toCloud.membership(ws) === null) throw new Error("station is outside this workspace");
          try {
            return await toXshare().outside(fromId, request, ws);
          } catch (e) {
            throw new Refused((e as Error).message);
          }
        }
        try {
          if (String(request?.method ?? "").startsWith("xshare.")) return await toXshare().inside(fromId, request, ws);
          if (typeof request?.as === "string" && request.as !== ws) return await toXshare().outside(fromId, request, ws);
          return await toLocal(fromId, request, ws);
        } catch (e) {
          throw new Refused((e as Error).message);
        }
      };

    const aAsk = dispatch("stationA", aCloud, () => aXshare, "stationB", bCloud, () => bXshare, bLocal, true);
    const bAsk = dispatch("stationB", bCloud, () => bXshare, "stationA", aCloud, () => aXshare, aLocal, false);

    aXshare = new ChatShares({
      data: aRig.dir,
      store: aRig.store,
      cloud: aCloud,
      ask: aAsk,
      link: (chat) => aRig.hub.link(chat) ?? null,
      title: (chat) => sender(aRig.hub, chat)[0],
      touches: (request) => chatsTouched(aRig.hub, request),
      inbox: (peer, request, targetWs) => aLocal(peer, request, null, targetWs ?? null, true),
      chatWs: (chat) => {
        const ws = aRig.store.sessionWs(chat);
        return ws === undefined ? null : (ws ?? aRig.hub.wsOf(null));
      },
    });
    bXshare = new ChatShares({
      data: bRig.dir,
      store: bRig.store,
      cloud: bCloud,
      ask: bAsk,
      link: (chat) => bRig.hub.link(chat) ?? null,
      title: (chat) => sender(bRig.hub, chat)[0],
      touches: (request) => chatsTouched(bRig.hub, request),
      inbox: (peer, request, targetWs) => bLocal(peer, request, null, targetWs ?? null, true),
      chatWs: (chat) => {
        const ws = bRig.store.sessionWs(chat);
        return ws === undefined ? null : (ws ?? bRig.hub.wsOf(null));
      },
    });

    aRig.hub.onPeer((to, request) => aXshare.send(to, request, (r) => aAsk(to, r)));
    bRig.hub.onPeer((to, request) => bXshare.send(to, request, (r) => bAsk(to, r)));
    aRig.hub.onOutsideChats((ws) => aXshare.borrowed(ws));
    bRig.hub.onOutsideChats((ws) => bXshare.borrowed(ws));

    // Create chat on stationB (initially in W3, shared writable with W2) and record its handover from stationA -> stationB.
    const [chatKey] = await newSession(bRig.hub, { runtime: "claude", createdBy: "a@x", ws: "W3", title: "Handed W3 Chat" });
    const [senderKey] = await newSession(aRig.hub, { runtime: "claude", createdBy: "b@x", ws: "W2", title: "W2 Sender On A" });
    aRig.store.insertSession({
      key: chatKey,
      connect: "stillfail",
      runtime: "claude",
      profile: "cc",
      workspace: join(aRig.dir, "handed-placeholder"),
      token: "tok-handed",
      ws: "W3",
      createdAt: 1,
      lastActiveAt: 1,
    });
    aRig.store.goneTo([chatKey], "stationB", {});
    aRig.store.shownThere([chatKey], "W2");
    assert.equal(aRig.store.handedTo(chatKey)?.station, "stationB");

    await bXshare.share(chatKey, [{ workspace: "W2", name: "Home", stations: w2Peers }], true, "a@x");
    for (const ws of sc.order) await aXshare.trust(ws, ws, "stationB", "beta", "W2");
    await Promise.all([aXshare.reconcile(), bXshare.reconcile()]);
    await Promise.all([aXshare.reconcile(), bXshare.reconcile()]);

    const senderRow = aRig.store.getSession(senderKey)!;
    const chatRow = bRig.store.getSession(chatKey)!;
    const chatThread = bRig.store.homeChat(chatKey)!;
    const uploadsDir = join(chatRow.workspace, "uploads");
    const stagedDir = join(bRig.dir, "remote", "staged");

    writeFileSync(join(senderRow.workspace, "ok-w3.txt"), "handed-w3-ok");
    writeFileSync(join(senderRow.workspace, "blocked-w3.txt"), "must-not-land-in-w1");

    // Old W3 link pointing at stationA (the station that handed the chat away to stationB).
    const oldW3LinkOnA = `https://app.still.fail/o/W3/stationA/${encodeURIComponent(chatKey)}`;
    const newW1LinkOnB = `https://app.still.fail/o/W1/stationB/${encodeURIComponent(chatKey)}`;

    // 1. Matching handover: chat is still in W3 on stationB -> old W3 link on stationA follows handover,
    //    preserves toWorkspace="W3" for BOTH session.put and session.message, and delivers cleanly.
    observedToWs.length = 0;
    await aRig.call(senderKey, "session_send", { to: oldW3LinkOnA, text: "handed w3 ok", files: ["ok-w3.txt"] });
    assert.deepEqual(
      observedToWs,
      [
        { method: "session.put", toWorkspace: "W3" },
        { method: "session.message", toWorkspace: "W3" },
      ],
      `${sc.name}: handover must preserve toWorkspace="W3" on both session.put and session.message`,
    );
    assert.equal(bRig.letters(chatThread.id).length, 1);
    assert.ok(bRig.letters(chatThread.id)[0]!.text.endsWith("handed w3 ok"));
    const uploadsAfterW3 = listDirSafe(uploadsDir);
    assert.equal(uploadsAfterW3.length, 1);
    assert.equal(readFileSync(join(uploadsDir, uploadsAfterW3[0]!), "utf8"), "handed-w3-ok");
    assert.deepEqual(listDirSafe(stagedDir), []);

    // 2. Chat on stationB now belongs to W1 (still shared writable with W2).
    //    W2 sender on stationA uses the old W3 link on stationA -> handover preserves toWorkspace="W3" and
    //    stationB rejects BOTH attachment and message; W1 conversation, uploads, and staged dir stay untouched!
    bRig.store.setSessionsWs("W3", "W1");
    assert.equal(bRig.store.sessionWs(chatKey), "W1");
    assert.equal(bRig.store.chatShare(chatKey)?.write, true);

    observedToWs.length = 0;
    await assert.rejects(
      aRig.call(senderKey, "session_send", { to: oldW3LinkOnA, text: "stale w3 with file", files: ["blocked-w3.txt"] }),
      /not shared|not in the workspace|no session/,
      `${sc.name}: old W3 link via handover must reject attachment+message once chat moved to W1`,
    );
    assert.deepEqual(
      observedToWs,
      [{ method: "session.put", toWorkspace: "W3" }],
      `${sc.name}: rejected handover upload must carry toWorkspace="W3" and stop before session.message`,
    );
    assert.equal(bRig.letters(chatThread.id).length, 1, `${sc.name}: W1 conversation must remain untouched`);
    assert.deepEqual(listDirSafe(uploadsDir), uploadsAfterW3, `${sc.name}: W1 uploads must remain untouched`);
    assert.deepEqual(listDirSafe(stagedDir), [], `${sc.name}: stationB staged dir must remain empty`);

    observedToWs.length = 0;
    await assert.rejects(
      aRig.call(senderKey, "session_send", { to: oldW3LinkOnA, text: "stale w3 text only" }),
      /not shared|not in the workspace|no session/,
      `${sc.name}: old W3 link via handover must reject text-only message once chat moved to W1`,
    );
    assert.deepEqual(
      observedToWs,
      [{ method: "session.message", toWorkspace: "W3" }],
      `${sc.name}: rejected handover message must carry toWorkspace="W3"`,
    );
    assert.equal(bRig.letters(chatThread.id).length, 1, `${sc.name}: W1 conversation must remain untouched after text-only attempt`);

    // 3. Addressing W1 explicitly on stationB succeeds.
    await aRig.call(senderKey, "session_send", { to: newW1LinkOnB, text: "hello w1 on B" });
    assert.equal(bRig.letters(chatThread.id).length, 2);
    assert.ok(bRig.letters(chatThread.id)[1]!.text.endsWith("hello w1 on B"));

    await Promise.all([aXshare.close(), bXshare.close()]);
    await Promise.all([aRig.close(), bRig.close()]);
  }
});

test("round-5 P1-1: missing or empty toWorkspace is refused on both outside and same-workspace shortcut paths for session.message and session.put", async () => {
  const scenarios = [
    { name: "outside ingress", hostInW2: false },
    { name: "same-workspace shortcut", hostInW2: true },
  ];

  for (const sc of scenarios) {
    const farWorkspaces = sc.hostInW2 ? ["W1", "W3", "W2"] : ["W1", "W3"];
    const farRig = new Rig({ link: true, place: { workspace: "W1", station: "far" }, workspaces: farWorkspaces });
    const w2Peers = sc.hostInW2
      ? [{ id: "near", name: "laptop" }, { id: "far", name: "studio" }]
      : [{ id: "near", name: "laptop" }];
    const farCloud: any = Object.assign(Object.create(Cloud.prototype), {
      peersCurrent: true,
      lock: null,
      state: {
        station: "far",
        workspace: "W1",
        workspace_name: "One",
        peers: [{ id: "far", name: "studio" }],
        revocations: [],
        joined: [
          { workspace: "W3", workspace_name: "Three", peers: [{ id: "far", name: "studio" }], revocations: [] },
          ...(sc.hostInW2 ? [{ workspace: "W2", workspace_name: "Home", peers: w2Peers, revocations: [] }] : []),
        ],
      },
      listen: () => () => {},
    });

    const farLocal = async (peer: string, rawRequest: unknown, ws: string | null = null, targetWs: string | null = null, outside = false) => {
      const request = validateWirePeerRequest(rawRequest);
      if (request.method === PUT) return putForPeer(farRig.hub, peer, request, ws, targetWs, outside);
      return fromPeer(farRig.hub, peer, request, ws, targetWs, outside);
    };

    const farXshare = new ChatShares({
      data: farRig.dir,
      store: farRig.store,
      cloud: farCloud,
      ask: async () => ({ ok: true }),
      link: (chat) => farRig.hub.link(chat) ?? null,
      title: (chat) => sender(farRig.hub, chat)[0],
      touches: (request) => chatsTouched(farRig.hub, request),
      inbox: (peer, request, targetWs) => farLocal(peer, request, null, targetWs ?? null, true),
      chatWs: (chat) => {
        const ws = farRig.store.sessionWs(chat);
        return ws === undefined ? null : (ws ?? farRig.hub.wsOf(null));
      },
    });

    const [chatKey] = await newSession(farRig.hub, { runtime: "claude", createdBy: "a@x", ws: "W3", title: "W3 Chat" });
    await farXshare.share(chatKey, [{ workspace: "W2", name: "Home", stations: w2Peers }], true, "a@x");
    // Move chat from W3 -> W1 while keeping writable W2 share (simulating the older-sender misdelivery hazard).
    farRig.store.setSessionsWs("W3", "W1");

    const chatRow = farRig.store.getSession(chatKey)!;
    const chatThread = farRig.store.homeChat(chatKey)!;
    const uploadsDir = join(chatRow.workspace, "uploads");
    const stagedDir = join(farRig.dir, "remote", "staged");
    const sampleFile = join(farRig.dir, "sample.txt");
    writeFileSync(sampleFile, "must-not-stage");

    const sendRaw = async (req: Record<string, unknown>) => {
      if (!sc.hostInW2) return farXshare.outside("near", { as: "W2", ...req }, "W1");
      // Same-workspace shortcut over W2 (no `as`, as an older station in W2 sends to a W2+W1+W3 host).
      if (typeof req.as === "string" && req.as !== "" && req.as !== "W2") return farXshare.outside("near", req, "W2");
      return farLocal("near", req, "W2");
    };

    const badPayloads: Record<string, unknown>[] = [
      { method: "session.message", session: "s-old", to: chatKey, text: "missing toWorkspace", from: { title: "old", link: null } },
      { method: "session.message", session: "s-old", to: chatKey, toWorkspace: "", text: "empty toWorkspace", from: { title: "old", link: null } },
      { method: "session.put", session: "s-old", to: chatKey, id: "f-chunk-1", name: "a.txt", offset: 0, data: Buffer.from("x").toString("base64"), final: true },
      { method: "session.put", session: "s-old", to: chatKey, toWorkspace: "", id: "f-chunk-2", name: "a.txt", offset: 0, data: Buffer.from("x").toString("base64"), final: true },
      withBytes({ method: "session.put", session: "s-old", to: chatKey, id: "f-stream-1", name: "a.txt", size: 14 }, fileBytes(sampleFile, 0, 14)),
      withBytes({ method: "session.put", session: "s-old", to: chatKey, toWorkspace: "", id: "f-stream-2", name: "a.txt", size: 14 }, fileBytes(sampleFile, 0, 14)),
    ];

    // Outside, a delivery that names its destination but not the caller's workspace is refused the same way.
    if (!sc.hostInW2) {
      await assert.rejects(
        farXshare.outside("near", { method: "session.message", session: "s-old", to: chatKey, toWorkspace: "W1", text: "no as", from: { title: "old", link: null } }, "W1"),
        /caller's workspace: update this station/,
        `${sc.name}: outside delivery without the caller's workspace must refuse with update-this-station error`,
      );
    }
    for (const payload of badPayloads) {
      await assert.rejects(
        sendRaw(payload),
        /update this station/,
        `${sc.name}: ${String(payload.method)} without non-empty toWorkspace must refuse with update-this-station error`,
      );
    }
    assert.equal(farRig.letters(chatThread.id).length, 0, `${sc.name}: zero letters written`);
    assert.deepEqual(listDirSafe(uploadsDir), [], `${sc.name}: zero files in uploads`);
    assert.deepEqual(listDirSafe(stagedDir), [], `${sc.name}: zero files in remote/staged`);

    // Explicit non-empty matching toWorkspace="W1" succeeds on both paths.
    await sendRaw({ method: "session.put", session: "s-new", to: chatKey, toWorkspace: "W1", id: "f-ok", name: "ok.txt", offset: 0, data: Buffer.from("ok").toString("base64"), final: true });
    await sendRaw({ method: "session.message", session: "s-new", to: chatKey, toWorkspace: "W1", text: "explicit w1 ok", from: { title: "new", link: null }, files: [{ id: "f-ok", name: "ok.txt" }] });
    assert.equal(farRig.letters(chatThread.id).length, 1);
    assert.equal(listDirSafe(uploadsDir).length, 1);
    assert.deepEqual(listDirSafe(stagedDir), []);

    await farXshare.close();
    await farRig.close();
  }
});

test("round-5 P2-1: PeerSender/DeliverySender enforce compile-time delivery types and runtime wire validation", async () => {
  const seen: { station: string; request: unknown }[] = [];
  const senderFn: PeerSender = async (station, request) => {
    seen.push({ station, request });
    return { ok: true };
  };
  const deliverFn: DeliverySender = (station, request) => sendDelivery(senderFn, station, request);

  // Compile-time checks: widened `string` method and missing `toWorkspace` MUST fail typechecking.
  const compileOnly = (call: PeerSender, deliver: DeliverySender) => {
    const widened: string = "session.message";
    // @ts-expect-error widened string method must not bypass toWorkspace enforcement on PeerSender
    void call("st", { method: widened, session: "s1", to: "c1", text: "hi" });
    // @ts-expect-error session.message without toWorkspace must fail on PeerSender
    void call("st", { method: "session.message", session: "s1", to: "c1", text: "hi" });
    // @ts-expect-error session.put without toWorkspace must fail on PeerSender
    void call("st", { method: "session.put", session: "s1", to: "c1", id: "f1", name: "a.txt", offset: 0, data: "", final: true });
    // @ts-expect-error non-delivery method must fail on DeliverySender
    void deliver("st", { method: "session.read", session: "s1", tool: "chat_read", args: { chat: "c1" } });
    // @ts-expect-error session.message without toWorkspace must fail on DeliverySender
    void deliver("st", { method: "session.message", session: "s1", to: "c1", text: "hi", from: { title: "t", link: null } });
  };
  assert.equal(typeof compileOnly, "function");

  // Runtime guard on sendDelivery rejects empty toWorkspace.
  assert.throws(
    () => deliverFn("st", { method: "session.message", session: "s1", to: "c1", toWorkspace: "", text: "hi", from: { title: "t", link: null } }),
    /target workspace is required/,
  );
  await deliverFn("st", { method: "session.message", session: "s1", to: "c1", toWorkspace: "W1", text: "hi", from: { title: "t", link: null } });
  assert.equal(seen.length, 1);

  // Runtime wire validation rejects non-object and malformed workspace fields.
  assert.throws(() => validateWirePeerRequest(null), /invalid peer request/);
  assert.throws(() => validateWirePeerRequest([]), /invalid peer request/);
  assert.throws(() => validateWirePeerRequest({ method: 42 }), /invalid peer request method/);
  assert.throws(() => validateWirePeerRequest({ method: "session.message", as: 42 }), /invalid caller workspace/);
  assert.throws(() => validateWirePeerRequest({ method: "session.message", toWorkspace: {} }), /invalid target workspace/);
  assert.throws(() => validateWirePeerRequest({ method: "session.message", workspace: true }), /invalid workspace/);
});

test("round-5 P2-3: third station uploading to handed-over old owner forwards both streamed and chunked session.put with session.message without local staging", async () => {
  // Station C (third station in W3) follows an old link to Station A (which handed the W3 chat over to Station B).
  const aRig = new Rig({ link: true, place: { workspace: "W3", station: "stationA" }, workspaces: ["W3", "W1"] });
  const bRig = new Rig({ link: true, place: { workspace: "W3", station: "stationB" }, workspaces: ["W3", "W1"] });
  const cRig = new Rig({ link: true, place: { workspace: "W3", station: "stationC" }, workspaces: ["W3"] });

  const dispatchLocal = (rig: Rig) => async (peer: string, request: any, ws: string | null = null) => {
    if (request.method === PUT) return putForPeer(rig.hub, peer, request, ws);
    return fromPeer(rig.hub, peer, request, ws);
  };
  const aLocal = dispatchLocal(aRig);
  const bLocal = dispatchLocal(bRig);

  aRig.hub.onPeer(async (station, request) => {
    if (station !== "stationB") throw new Error(`unexpected target from A: ${station}`);
    return bLocal("stationA", request, request.workspace ?? "W3");
  });
  cRig.hub.onPeer(async (station, request) => {
    if (station !== "stationA") throw new Error(`unexpected target from C: ${station}`);
    return aLocal("stationC", request, request.workspace ?? "W3");
  });

  const [chatKey] = await newSession(bRig.hub, { runtime: "claude", createdBy: "a@x", ws: "W3", title: "Handed Chat" });
  const [senderKey] = await newSession(cRig.hub, { runtime: "claude", createdBy: "c@x", ws: "W3", title: "Third Station Sender" });

  // Record handover on stationA BEFORE shownThere (local row still has ws="W3") to verify A never stages locally.
  aRig.store.insertSession({
    key: chatKey,
    connect: "stillfail",
    runtime: "claude",
    profile: "cc",
    workspace: join(aRig.dir, "handed-placeholder"),
    token: "tok-handed",
    ws: "W3",
    createdAt: 1,
    lastActiveAt: 1,
  });
  aRig.store.goneTo([chatKey], "stationB", {});

  const senderRow = cRig.store.getSession(senderKey)!;
  const chatRow = bRig.store.getSession(chatKey)!;
  const chatThread = bRig.store.homeChat(chatKey)!;
  const bUploads = join(chatRow.workspace, "uploads");
  const aStaged = join(aRig.dir, "remote", "staged");
  const bStaged = join(bRig.dir, "remote", "staged");

  const oldLinkOnA = `https://app.still.fail/o/W3/stationA/${encodeURIComponent(chatKey)}`;
  writeFileSync(join(senderRow.workspace, "streamed.txt"), "streamed-via-handover");

  // 1. Streamed session.put + session.message from third station C -> A -> B delivers cleanly, nothing staged on A.
  await cRig.call(senderKey, "session_send", { to: oldLinkOnA, text: "hello streamed", files: ["streamed.txt"] });
  assert.equal(bRig.letters(chatThread.id).length, 1);
  assert.ok(bRig.letters(chatThread.id)[0]!.text.endsWith("hello streamed"));
  const bFiles1 = listDirSafe(bUploads);
  assert.equal(bFiles1.length, 1);
  assert.equal(readFileSync(join(bUploads, bFiles1[0]!), "utf8"), "streamed-via-handover");
  assert.deepEqual(listDirSafe(aStaged), [], "old owner A must never stage files locally for handed-over chat");
  assert.deepEqual(listDirSafe(bStaged), [], "new owner B staged dir drained after claim");

  // 2. Chunked session.put + session.message from C -> A -> B also forwards cleanly.
  await aLocal("stationC", {
    method: PUT,
    session: senderKey,
    to: chatKey,
    toWorkspace: "W3",
    id: "chunk-id-1",
    name: "chunked.txt",
    offset: 0,
    data: Buffer.from("chunked-via-handover").toString("base64"),
    final: true,
  }, "W3");
  assert.deepEqual(listDirSafe(aStaged), [], "old owner A must not stage chunked upload locally");
  await aLocal("stationC", {
    method: "session.message",
    session: senderKey,
    to: chatKey,
    toWorkspace: "W3",
    text: "hello chunked",
    from: { title: "Third Station Sender", link: null },
    files: [{ id: "chunk-id-1", name: "chunked.txt" }],
  }, "W3");
  assert.equal(bRig.letters(chatThread.id).length, 2);
  const bFiles2 = listDirSafe(bUploads);
  assert.equal(bFiles2.length, 2);
  assert.ok(bFiles2.some((f) => readFileSync(join(bUploads, f), "utf8") === "chunked-via-handover"));
  assert.deepEqual(listDirSafe(bStaged), []);

  // 3. Once the chat on B moves to W1, old W3 link from C -> A -> B is rejected with zero staging on A or B.
  bRig.store.setSessionsWs("W3", "W1");
  await assert.rejects(
    cRig.call(senderKey, "session_send", { to: oldLinkOnA, text: "stale w3 after move", files: ["streamed.txt"] }),
    /no session/,
  );
  assert.equal(bRig.letters(chatThread.id).length, 2);
  assert.deepEqual(listDirSafe(aStaged), []);
  assert.deepEqual(listDirSafe(bStaged), []);

  // 4. Loop guard: if stationB itself sends to A for the chat A handed to B, A rejects without staging locally.
  await assert.rejects(
    aLocal("stationB", {
      method: PUT,
      session: "s-loop",
      to: chatKey,
      toWorkspace: "W3",
      id: "loop-id",
      name: "loop.txt",
      offset: 0,
      data: Buffer.from("x").toString("base64"),
      final: true,
    }, "W3"),
    /no session/,
  );
  assert.deepEqual(listDirSafe(aStaged), []);

  await Promise.all([aRig.close(), bRig.close(), cRig.close()]);
});

test("round-6 P1 + P2-1: old owner never forwards cross-workspace writes across a handover, points authorized guests to new owner before and after shownThere, leaks nothing to unauthorized callers, and preserves same-workspace forwarding", async () => {
  const scenarios = [
    { name: "outside ingress (oldOwner in W3+W1, guest in W2)", oldInW2: false, guestInW3: false },
    { name: "dual-workspace guest with as=W2 (oldOwner in W3+W1, guest in W2+W3)", oldInW2: false, guestInW3: true },
    { name: "same-workspace-peer shortcut (oldOwner in W3+W2+W1, guest in W2)", oldInW2: true, guestInW3: false },
  ];

  const makeCloud = (
    station: string,
    homeWs: string,
    homeName: string,
    homePeers: { id: string; name: string }[],
    joined: { workspace: string; workspace_name: string; peers: { id: string; name: string }[] }[],
  ) =>
    Object.assign(Object.create(Cloud.prototype), {
      peersCurrent: true,
      lock: null,
      state: {
        station,
        workspace: homeWs,
        workspace_name: homeName,
        peers: homePeers,
        revocations: [],
        joined: joined.map((j) => ({ ...j, revocations: [] })),
      },
      listen: () => () => {},
    });

  for (const sc of scenarios) {
    const oldWorkspaces = sc.oldInW2 ? ["W3", "W1", "W2"] : ["W3", "W1"];
    const guestWorkspaces = sc.guestInW3 ? ["W2", "W3"] : ["W2"];
    const oldRig = new Rig({ link: true, place: { workspace: "W3", station: "oldOwner" }, workspaces: oldWorkspaces });
    const newRig = new Rig({ link: true, place: { workspace: "W3", station: "newOwner" }, workspaces: ["W3", "W1"] });
    const guestRig = new Rig({ link: true, place: { workspace: "W2", station: "guest" }, workspaces: guestWorkspaces });
    const w3PeerRig = new Rig({ link: true, place: { workspace: "W3", station: "w3Peer" }, workspaces: ["W3"] });
    const unauthRig = new Rig({ link: true, place: { workspace: "W4", station: "unauth" }, workspaces: ["W4"] });
    const roRig = new Rig({ link: true, place: { workspace: "W5", station: "roGuest" }, workspaces: ["W5"] });

    const w3Peers = [
      { id: "oldOwner", name: "old" },
      { id: "newOwner", name: "new" },
      { id: "w3Peer", name: "peer3" },
      ...(sc.guestInW3 ? [{ id: "guest", name: "guest" }] : []),
    ];
    const w2Peers = sc.oldInW2
      ? [{ id: "guest", name: "guest" }, { id: "oldOwner", name: "old" }]
      : [{ id: "guest", name: "guest" }];
    const w4Peers = [{ id: "unauth", name: "unauth" }];
    const w5Peers = [{ id: "roGuest", name: "ro" }];

    const oldCloud: any = makeCloud("oldOwner", "W3", "Three", w3Peers, [
      { workspace: "W1", workspace_name: "One", peers: [{ id: "oldOwner", name: "old" }] },
      ...(sc.oldInW2 ? [{ workspace: "W2", workspace_name: "Two", peers: w2Peers }] : []),
    ]);
    const newCloud: any = makeCloud("newOwner", "W3", "Three", w3Peers, [
      { workspace: "W1", workspace_name: "One", peers: [{ id: "newOwner", name: "new" }] },
    ]);
    const guestCloud: any = makeCloud("guest", "W2", "Two", w2Peers, [
      ...(sc.guestInW3 ? [{ workspace: "W3", workspace_name: "Three", peers: w3Peers }] : []),
    ]);
    const w3PeerCloud: any = makeCloud("w3Peer", "W3", "Three", w3Peers, []);
    const unauthCloud: any = makeCloud("unauth", "W4", "Four", w4Peers, []);
    const roCloud: any = makeCloud("roGuest", "W5", "Five", w5Peers, []);

    type Node = { id: string; rig: Rig; cloud: any; xshare: ChatShares; local: (peer: string, req: any, ws?: string | null, targetWs?: string | null, outside?: boolean) => Promise<any> };
    const nodes = new Map<string, Node>();
    let forwardedOldToNew = 0;

    const makeLocal = (rig: Rig) => async (peer: string, rawRequest: unknown, ws: string | null = null, targetWs: string | null = null, outside = false) => {
      const request = validateWirePeerRequest(rawRequest);
      switch (request.method) {
        case READ:
          return forPeer(rig.hub, peer, request, ws);
        case FILE:
          return fileForPeer(rig.hub, request, ws);
        case PUT:
          return putForPeer(rig.hub, peer, request, ws, targetWs, outside);
        default:
          return fromPeer(rig.hub, peer, request, ws, targetWs, outside);
      }
    };

    const askFrom = (fromId: string) => async (targetId: string, request: any) => {
      const src = nodes.get(fromId)!;
      const dst = nodes.get(targetId);
      if (!dst) throw new Error(`unknown station ${targetId}`);
      if (fromId === "oldOwner" && targetId === "newOwner" && (request?.method === "session.message" || request?.method === "session.put")) {
        forwardedOldToNew += 1;
      }
      const ws: string = typeof request?.workspace === "string" ? request.workspace : src.cloud.home();
      const own = src.cloud.membership(ws);
      const sameWsPeer = own !== null && own.peers.some((p: any) => p.id === targetId);
      if (!sameWsPeer) {
        if (!src.xshare.reaches(targetId, ws)) throw new Error("that station is of another workspace that shares no chat with this one");
        if (dst.cloud.membership(ws) === null) throw new Error("station is outside this workspace");
        try {
          return await dst.xshare.outside(fromId, request, ws);
        } catch (e) {
          throw new Refused((e as Error).message);
        }
      }
      try {
        if (String(request?.method ?? "").startsWith("xshare.")) return await dst.xshare.inside(fromId, request, ws);
        if (typeof request?.as === "string" && request.as !== "" && request.as !== ws) return await dst.xshare.outside(fromId, request, ws);
        return await dst.local(fromId, request, ws);
      } catch (e) {
        throw new Refused((e as Error).message);
      }
    };

    const register = (id: string, rig: Rig, cloud: any) => {
      const local = makeLocal(rig);
      const ask = askFrom(id);
      const xshare = new ChatShares({
        data: rig.dir,
        store: rig.store,
        cloud,
        ask,
        link: (chat) => rig.hub.link(chat) ?? null,
        linkAt: (station, ws, chat) => rig.hub.linkAt(station, ws, chat) ?? null,
        title: (chat) => sender(rig.hub, chat)[0],
        touches: (request) => chatsTouched(rig.hub, request),
        inbox: (peer, request, targetWs) => local(peer, request, null, targetWs ?? null, true),
        chatWs: (chat) => {
          const ws = rig.store.sessionWs(chat);
          return ws === undefined ? null : (ws ?? rig.hub.wsOf(null));
        },
      });
      rig.hub.onPeer((to, request) => xshare.send(to, request, (r) => ask(to, r)));
      rig.hub.onOutsideChats((ws) => xshare.borrowed(ws));
      nodes.set(id, { id, rig, cloud, xshare, local });
    };

    register("oldOwner", oldRig, oldCloud);
    register("newOwner", newRig, newCloud);
    register("guest", guestRig, guestCloud);
    register("w3Peer", w3PeerRig, w3PeerCloud);
    register("unauth", unauthRig, unauthCloud);
    register("roGuest", roRig, roCloud);

    const oldX = nodes.get("oldOwner")!.xshare;
    const newX = nodes.get("newOwner")!.xshare;
    const guestX = nodes.get("guest")!.xshare;
    const unauthX = nodes.get("unauth")!.xshare;
    const roX = nodes.get("roGuest")!.xshare;

    // Create the shared W3 chat on oldOwner and its moved copy on newOwner (same session key via deterministic clientKey).
    const [chatKey] = await newSession(oldRig.hub, { runtime: "claude", createdBy: "a@x", ws: "W3", title: "Handed W3 Chat", clientKey: "handed-w3-chat" });
    const [decoyKey] = await newSession(oldRig.hub, { runtime: "claude", createdBy: "a@x", ws: "W3", title: "Decoy For W4" });
    const [roChatKey] = await newSession(oldRig.hub, { runtime: "claude", createdBy: "a@x", ws: "W3", title: "RO Handed W3 Chat" });
    const [newChatKey, newChatThread] = await newSession(newRig.hub, { runtime: "claude", createdBy: "a@x", ws: "W3", title: "Handed W3 Chat", clientKey: "handed-w3-chat" });
    assert.equal(newChatKey, chatKey);
    const newChatWsDir = newRig.store.getSession(chatKey)!.workspace;

    const [guestKey] = await newSession(guestRig.hub, { runtime: "claude", createdBy: "g@x", ws: "W2", title: "W2 Guest" });
    const [w3PeerKey] = await newSession(w3PeerRig.hub, { runtime: "claude", createdBy: "p@x", ws: "W3", title: "W3 Peer" });
    const [unauthKey] = await newSession(unauthRig.hub, { runtime: "claude", createdBy: "u@x", ws: "W4", title: "W4 Unauth" });
    const [roKey] = await newSession(roRig.hub, { runtime: "claude", createdBy: "r@x", ws: "W5", title: "W5 RO" });

    // On oldOwner: chatKey is shared WRITABLE with W2; decoyKey is shared with W4 (so W4 is a known guest of oldOwner
    // for a different chat, testing per-chat authorization); roChatKey is shared READ-ONLY with W5.
    await oldX.share(chatKey, [{ workspace: "W2", name: "Two", stations: w2Peers }], true, "a@x");
    await oldX.share(decoyKey, [{ workspace: "W4", name: "Four", stations: w4Peers }], true, "a@x");
    await oldX.share(roChatKey, [{ workspace: "W5", name: "Five", stations: w5Peers }], false, "a@x");
    // On newOwner: chatKey is shared READ-ONLY with W2 (downgraded on new owner!).
    await newX.share(chatKey, [{ workspace: "W2", name: "Two", stations: w2Peers }], false, "a@x");

    await guestX.trust("W3", "Three", "oldOwner", "old", "W2");
    await guestX.trust("W1", "One", "oldOwner", "old", "W2");
    await guestX.trust("W3", "Three", "newOwner", "new", "W2");
    await unauthX.trust("W3", "Three", "oldOwner", "old", "W4");
    await roX.trust("W3", "Three", "oldOwner", "old", "W5");
    await Promise.all([oldX.reconcile(), newX.reconcile(), guestX.reconcile(), unauthX.reconcile(), roX.reconcile()]);
    await Promise.all([oldX.reconcile(), newX.reconcile(), guestX.reconcile(), unauthX.reconcile(), roX.reconcile()]);

    // Mark chatKey and roChatKey as handed over to newOwner (Phase 1: BEFORE shownThere, oldOwner still has ws="W3").
    oldRig.store.goneTo([chatKey, roChatKey], "newOwner", {});
    assert.equal(oldRig.store.sessionWs(chatKey), "W3");

    const oldLink = `https://app.still.fail/o/W3/oldOwner/${encodeURIComponent(chatKey)}`;
    const oldWrongWsLink = `https://app.still.fail/o/W1/oldOwner/${encodeURIComponent(chatKey)}`;
    const oldRoLink = `https://app.still.fail/o/W3/oldOwner/${encodeURIComponent(roChatKey)}`;

    const guestRow = guestRig.store.getSession(guestKey)!;
    const w3PeerRow = w3PeerRig.store.getSession(w3PeerKey)!;
    const oldChatThread = oldRig.store.homeChat(chatKey)!;
    const oldStaged = join(oldRig.dir, "remote", "staged");
    const newStaged = join(newRig.dir, "remote", "staged");
    const newUploads = join(newChatWsDir, "uploads");
    writeFileSync(join(guestRow.workspace, "guest.txt"), "guest-payload");
    writeFileSync(join(w3PeerRow.workspace, "w3peer.txt"), "w3peer-payload");

    // 1. BEFORE shownThere: W2 guest writing (file + message AND text-only) to oldOwner MUST NOT be forwarded;
    //    oldOwner refuses with "this chat moved to newOwner; send again" and leaves zero files/letters.
    forwardedOldToNew = 0;
    let movedHint = "";
    await assert.rejects(
      guestRig.call(guestKey, "session_send", { to: oldLink, text: "via old owner with file", files: ["guest.txt"] }),
      (e: Error) => ((movedHint = e.message), /this chat moved to newOwner; send again to /.test(e.message)),
      `${sc.name}: pre-shownThere cross-workspace upload+message must refuse with moved hint`,
    );
    // The hint names the chat's link on the new owner (as that station's pages name it) and that its shares stayed
    // behind; the guest goes on with that link alone (every retry below uses it).
    const hintedLink = /send again to (\S+)\./.exec(movedHint)?.[1] ?? "";
    assert.equal(hintedLink, `https://ember.test/o/W3/newOwner/${chatKey.replaceAll(":", "%3A")}`, `${sc.name}: moved hint must name the new owner's link`);
    assert.match(movedHint, /shares did not move with it.*share it with yours again/, `${sc.name}: moved hint must say a re-share may be needed`);
    await assert.rejects(
      guestRig.call(guestKey, "session_send", { to: oldLink, text: "via old owner text only" }),
      /this chat moved to newOwner; send again/,
      `${sc.name}: pre-shownThere cross-workspace message must refuse with moved hint`,
    );
    assert.equal(forwardedOldToNew, 0, `${sc.name}: oldOwner must NEVER forward cross-workspace write across handover`);
    assert.equal(oldRig.letters(oldChatThread.id).length, 0);
    assert.equal(newRig.letters(newChatThread.id).length, 0);
    assert.deepEqual(listDirSafe(oldStaged), []);
    assert.deepEqual(listDirSafe(newStaged), []);
    assert.deepEqual(listDirSafe(newUploads), []);

    // 2. Retrying directly against newOwner: newOwner enforces its own current W2 policy (read-only -> refused,
    //    then revoked -> refused)!
    await assert.rejects(
      guestRig.call(guestKey, "session_send", { to: hintedLink, text: "retry read-only", files: ["guest.txt"] }),
      /read only/,
      `${sc.name}: newOwner must refuse W2 guest when share was downgraded to read-only`,
    );
    await newX.share(chatKey, [], false, "a@x");
    await Promise.all([newX.reconcile(), guestX.reconcile()]);
    await assert.rejects(
      guestRig.call(guestKey, "session_send", { to: hintedLink, text: "retry revoked" }),
      /not shared|shares no chat/,
      `${sc.name}: newOwner must refuse W2 guest when share was revoked`,
    );
    assert.equal(newRig.letters(newChatThread.id).length, 0);
    assert.deepEqual(listDirSafe(newUploads), []);

    // 3. Unauthorized (W4, no share on chatKey), read-only (W5 on roChatKey), and wrong-workspace (W2 -> W1)
    //    callers MUST NOT receive "this chat moved to newOwner" before shownThere.
    const checkNoLeak = async (phase: string) => {
      await assert.rejects(
        unauthRig.call(unauthKey, "session_send", { to: oldLink, text: "probe w4" }),
        (err: Error) => !err.message.includes("newOwner") && /not shared|no session/.test(err.message),
        `${sc.name} (${phase}): unshared W4 guest must not learn newOwner`,
      );
      await assert.rejects(
        roRig.call(roKey, "session_send", { to: oldRoLink, text: "probe w5 ro" }),
        (err: Error) => !err.message.includes("newOwner") && /read only|no session/.test(err.message),
        `${sc.name} (${phase}): read-only W5 guest must not learn newOwner on write`,
      );
      await assert.rejects(
        guestRig.call(guestKey, "session_send", { to: oldWrongWsLink, text: "probe wrong ws" }),
        (err: Error) => !err.message.includes("newOwner") && /not shared|no session/.test(err.message),
        `${sc.name} (${phase}): wrong-workspace W1 link must not learn newOwner`,
      );
      // Missing toWorkspace on raw wire delivery must refuse with update-station error, never leaking newOwner.
      const rawNoTw = { method: "session.message", session: guestKey, to: chatKey, text: "no tw", from: { title: "g", link: null } };
      const rawCall = sc.oldInW2
        ? nodes.get("oldOwner")!.local("guest", rawNoTw, "W2")
        : oldX.outside("guest", rawNoTw, "W3");
      await assert.rejects(
        rawCall,
        (err: Error) => !err.message.includes("newOwner") && /update this station/.test(err.message),
        `${sc.name} (${phase}): missing toWorkspace must refuse with update hint without leaking newOwner`,
      );
    };
    await checkNoLeak("pre-shownThere");

    // 4. Same-workspace W3 peer forwarding BEFORE shownThere still delivers message + attachment to newOwner.
    forwardedOldToNew = 0;
    await w3PeerRig.call(w3PeerKey, "session_send", { to: oldLink, text: "same-ws pre-shown", files: ["w3peer.txt"] });
    assert.equal(forwardedOldToNew, 2, `${sc.name}: same-workspace W3 put+message must forward`);
    assert.equal(newRig.letters(newChatThread.id).length, 1);
    assert.ok(newRig.letters(newChatThread.id)[0]!.text.endsWith("same-ws pre-shown"));
    assert.equal(listDirSafe(newUploads).length, 1);
    assert.deepEqual(listDirSafe(oldStaged), []);
    assert.deepEqual(listDirSafe(newStaged), []);

    // 5. Phase 2: AFTER shownThere hides oldOwner's row (sessions.ws = "handed:W3").
    oldRig.store.shownThere([chatKey, roChatKey], "W3");
    assert.equal(oldRig.store.sessionWs(chatKey), "handed:W3");

    // Legitimate writable W2 guest STILL gets "this chat moved to newOwner; send again" for both put and message (P2-1).
    forwardedOldToNew = 0;
    await assert.rejects(
      guestRig.call(guestKey, "session_send", { to: oldLink, text: "post-shown with file", files: ["guest.txt"] }),
      /this chat moved to newOwner; send again/,
      `${sc.name}: post-shownThere writable guest upload+message must get moved hint`,
    );
    await assert.rejects(
      guestRig.call(guestKey, "session_send", { to: oldLink, text: "post-shown text only" }),
      /this chat moved to newOwner; send again/,
      `${sc.name}: post-shownThere writable guest text-only message must get moved hint`,
    );
    assert.equal(forwardedOldToNew, 0, `${sc.name}: post-shownThere cross-workspace write must never forward`);
    assert.deepEqual(listDirSafe(oldStaged), []);

    // Unauthorized / read-only / wrong-workspace / missing-toWorkspace callers STILL get zero leak after shownThere.
    await checkNoLeak("post-shownThere");

    // Same-workspace W3 peer forwarding AFTER shownThere STILL delivers message + attachment cleanly.
    forwardedOldToNew = 0;
    await w3PeerRig.call(w3PeerKey, "session_send", { to: oldLink, text: "same-ws post-shown", files: ["w3peer.txt"] });
    assert.equal(forwardedOldToNew, 2, `${sc.name}: same-workspace W3 put+message after shownThere must forward`);
    assert.equal(newRig.letters(newChatThread.id).length, 2);
    assert.ok(newRig.letters(newChatThread.id)[1]!.text.endsWith("same-ws post-shown"));
    assert.equal(listDirSafe(newUploads).length, 2);

    // 6. Full recovery: once newOwner shares chatKey WRITABLE with W2, guest retrying directly against newOwner
    //    delivers both message and attachment cleanly (third-station full path).
    await newX.share(chatKey, [{ workspace: "W2", name: "Two", stations: w2Peers }], true, "a@x");
    await Promise.all([newX.reconcile(), guestX.reconcile()]);
    await guestRig.call(guestKey, "session_send", { to: hintedLink, text: "direct to new owner", files: ["guest.txt"] });
    assert.equal(newRig.letters(newChatThread.id).length, 3);
    assert.ok(newRig.letters(newChatThread.id)[2]!.text.endsWith("direct to new owner"));
    const finalUploads = listDirSafe(newUploads);
    assert.equal(finalUploads.length, 3);
    assert.ok(finalUploads.some((f) => readFileSync(join(newUploads, f), "utf8") === "guest-payload"));
    assert.deepEqual(listDirSafe(newStaged), []);

    // 6b. A conversation the guest starts goes both ways where the two stations also share a workspace (oldOwner also
    //     in W2, or the guest also in W3): the guest's W2 session writes to a writable W3 chat, and that chat's answer
    //     to the guest's own (unshared) W2 chat is taken by the reply grant the guest's message left.
    if (sc.oldInW2 || sc.guestInW3) {
      const [convKey] = await newSession(oldRig.hub, { runtime: "claude", createdBy: "a@x", ws: "W3", title: "Two-way W3 Chat" });
      await oldX.share(convKey, [{ workspace: "W2", name: "Two", stations: w2Peers }], true, "a@x");
      const convThread = oldRig.store.homeChat(convKey)!;
      const guestThread = guestRig.store.homeChat(guestKey)!;
      await guestRig.call(guestKey, "session_send", { to: `https://app.still.fail/o/W3/oldOwner/${encodeURIComponent(convKey)}`, text: "hello W3 chat" });
      assert.equal(oldRig.letters(convThread.id).length, 1, `${sc.name}: the guest's message reaches the W3 chat over the shortcut`);
      const guestLetters = guestRig.letters(guestThread.id).length;
      await oldRig.call(convKey, "session_send", { to: `https://app.still.fail/o/W2/guest/${encodeURIComponent(guestKey)}`, text: "hello back" });
      assert.equal(guestRig.letters(guestThread.id).length, guestLetters + 1, `${sc.name}: the W3 chat's answer reaches the guest`);
      assert.ok(guestRig.letters(guestThread.id).at(-1)!.text.endsWith("hello back"));
    }

    // 6c. The mirror of 6b: a W3 chat (not shared with W2) writes first to the guest's W2 chat (the shared way: the
    //     guest is no W3 station), and the guest's answer goes the shared way too, though the two share W2: taken by
    //     the reply grant the W3 chat's message left. Over the W2 peer shortcut nothing is let through by that grant:
    //     another station, or the guest asking in another workspace, is refused.
    if (sc.oldInW2 && !sc.guestInW3) {
      const [askerKey] = await newSession(oldRig.hub, { runtime: "claude", createdBy: "a@x", ws: "W3", title: "Asking W3 Chat" });
      const askerThread = oldRig.store.homeChat(askerKey)!;
      const guestThread = guestRig.store.homeChat(guestKey)!;
      await guestX.share(guestKey, [{ workspace: "W3", name: "Three", stations: w3Peers }], true, "g@x");
      await oldX.trust("W2", "Two", "guest", "guest", "W3");
      await Promise.all([oldX.reconcile(), guestX.reconcile()]);
      const guestBefore = guestRig.letters(guestThread.id).length;
      await oldRig.call(askerKey, "session_send", { to: `https://app.still.fail/o/W2/guest/${encodeURIComponent(guestKey)}`, text: "question from W3" });
      assert.equal(guestRig.letters(guestThread.id).length, guestBefore + 1, `${sc.name}: the W3 chat's message reaches the guest`);
      const askerLink = `https://app.still.fail/o/W3/oldOwner/${encodeURIComponent(askerKey)}`;
      const askerBefore = oldRig.letters(askerThread.id).length;
      await guestRig.call(guestKey, "session_send", { to: askerLink, text: "answer back" });
      assert.equal(oldRig.letters(askerThread.id).length, askerBefore + 1, `${sc.name}: the guest's answer reaches the W3 chat`);
      assert.ok(oldRig.letters(askerThread.id).at(-1)!.text.endsWith("answer back"));
      const oldLocal = nodes.get("oldOwner")!.local;
      const reply = (text: string) => ({ method: "session.message", session: "s-x", to: askerKey, toWorkspace: "W3", text, from: { title: "x", link: null } });
      await assert.rejects(oldLocal("unauth", reply("from a station the chat never wrote to"), "W2"), /no session/, `${sc.name}: a station without the grant is refused`);
      await assert.rejects(oldLocal("guest", reply("from the guest asking in W1"), "W1"), /no session/, `${sc.name}: the guest asking in another workspace is refused`);
      assert.equal(oldRig.letters(askerThread.id).length, askerBefore + 1);
    }

    // 7. Reply-back (`answers`) path across handover: even when oldOwner's chat previously wrote to an outside
    //    station (populating `replies`, which applies when oldOwner and guest share no workspace), an outside reply
    //    hitting the handed-over chat on oldOwner is NEVER forwarded and refuses with "this chat moved to newOwner; send again".
    {
      const [replyChatKey] = await newSession(oldRig.hub, { runtime: "claude", createdBy: "a@x", ws: "W3", title: "Reply Handed Chat" });
      await nodes.get("guest")!.xshare.share(guestKey, [{ workspace: "W3", name: "Three", stations: w3Peers }], true, "g@x");
      await oldX.trust("W2", "Two", "guest", "guest", "W3");
      await Promise.all([oldX.reconcile(), guestX.reconcile()]);
      await oldRig.call(replyChatKey, "session_send", { to: `https://app.still.fail/o/W2/guest/${encodeURIComponent(guestKey)}`, text: "ping guest" });
      oldRig.store.goneTo([replyChatKey], "newOwner", {});
      forwardedOldToNew = 0;
      await assert.rejects(
        oldX.outside("guest", { method: "session.message", session: guestKey, to: replyChatKey, toWorkspace: "W3", as: "W2", text: "reply pre-shown", from: { title: "g", link: null } }, "W3"),
        /this chat moved to newOwner; send again/,
        `${sc.name}: reply-back before shownThere must refuse with moved hint and never forward`,
      );
      oldRig.store.shownThere([replyChatKey], "W3");
      await assert.rejects(
        oldX.outside("guest", { method: "session.message", session: guestKey, to: replyChatKey, toWorkspace: "W3", as: "W2", text: "reply post-shown", from: { title: "g", link: null } }, "W3"),
        /this chat moved to newOwner; send again/,
        `${sc.name}: reply-back after shownThere must refuse with moved hint and never forward`,
      );
      // The reply grant is W2's (the workspace the chat wrote to on guest): another workspace on guest gets no moved hint.
      for (const other of ["W4", "W9"]) {
        await assert.rejects(
          oldX.outside("guest", { method: "session.message", session: guestKey, to: replyChatKey, toWorkspace: "W3", as: other, text: "reply as other", from: { title: "g", link: null } }, "W3"),
          (e: Error) => !/moved to/.test(e.message),
          `${sc.name}: a reply grant for W2 must not give workspace ${other} on the same station the moved hint`,
        );
      }
      assert.equal(forwardedOldToNew, 0, `${sc.name}: reply-back across handover must never forward`);
    }

    await Promise.all([...nodes.values()].map((n) => n.xshare.close()));
    await Promise.all([oldRig.close(), newRig.close(), guestRig.close(), w3PeerRig.close(), unauthRig.close(), roRig.close()]);
  }
});
