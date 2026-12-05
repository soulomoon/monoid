// One station in two workspaces, as its agents see it: a session of workspace W reaches W's
// chats and stations only (chat_list, chat_read, session_send, station_list, station_task), what other stations ask
// reaches that workspace's chats only, sessions run on the profiles allowed there, and each workspace has its own
// memory and skills. The transport is a direct call that checks what mesh/peer.ts checks (`member`).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Cloud } from "../src/cloud/state.ts";
import { Jobs } from "../src/jobs/jobs.ts";
import { type PeerCall, Remote } from "../src/jobs/remote.ts";
import { member, roster } from "../src/mesh/peer.ts";
import { memory } from "./reference/memory.ts";
import { workspaceAgentHome } from "../src/sessions/agent-home.ts";
import { profilesFor } from "../src/sessions/config.ts";
import { sessionKey } from "../src/sessions/hub.ts";
import { ensureConversationChat, newSession } from "../src/sessions/lifecycle.ts";
import { linkSkills, openOptions } from "../src/sessions/actor.ts";
import { fromPeer } from "../src/sessions/messages.ts";
import { fileForPeer } from "../src/sessions/peer-files.ts";
import { createForPeer } from "../src/sessions/opened.ts";
import { stationLang, tr } from "../src/ops/i18n.ts";
import { remoteTools } from "../src/tools/remote.ts";
import { ChatShares } from "../src/xshare/index.ts";
import { Rig, say, settle } from "./hub-fakes.ts";

const W1 = "W1";
const W2 = "W2";

/// The station "st" in W1 (its home, with station A) and W2 (with station B), as cloud.json says.
function cloudOf(dir: string): Cloud {
  const state = {
    station: "st", workspace: W1, workspace_name: "One", name: "st", relay_urls: [], revocations: [],
    peers: [{ id: "st", name: "st" }, { id: "A", name: "alpha" }],
    joined: [{ workspace: W2, workspace_name: "Two", name: "st", peers: [{ id: "st", name: "st" }, { id: "B", name: "beta" }], revocations: [] }],
  };
  mkdirSync(join(dir, "mesh"), { recursive: true });
  writeFileSync(join(dir, "mesh", "cloud.json"), JSON.stringify(state));
  return Object.assign(Object.create(Cloud.prototype), { peersCurrent: true, lock: null, state, listen: () => () => {} });
}

/// A rig of the station in both workspaces: its tools, its transport (what it asked of whom, in which workspace), a
/// session of each workspace.
async function twoWorkspaces() {
  const rig = new Rig({ link: true, place: { workspace: W1, station: "st" }, workspaces: [W1, W2] });
  const cloud = cloudOf(rig.dir);
  const asked: [string, string, any][] = [];
  const transport: PeerCall = async (target, workspace, request) => {
    if (target === "" && request?.method === "peers") return roster(cloud, workspace);
    const ws = member(cloud, target, workspace);
    asked.push([target, ws, request]);
    if (request?.method === "describe") return { protocol: 1, tasks: true };
    if (request?.method === "projects.names") return { projects: [] };
    if (request?.method === "session.message") return { thread: "CHAT/1.1" };
    if (request?.method === "task.list") return { tasks: [] };
    throw new Error(`unexpected ${request?.method}`);
  };
  const jobs = new Jobs({ store: rig.store, data: rig.dir, notify: () => {}, link: () => null });
  const remote = new Remote({ data: rig.dir, store: rig.store, jobs, notify: () => {} });
  remote.attach(transport);
  const xshare = new ChatShares({
    data: rig.dir, store: rig.store, cloud,
    ask: (station, request) => remote.ask(station, request),
    link: (chat) => rig.hub.link(chat) ?? null,
    title: (chat) => rig.store.getSession(chat)?.title ?? chat,
    touches: () => [],
    inbox: async () => ({}),
    chatWs: (chat) => rig.hub.wsOf(chat),
  });
  rig.hub.onPeer((station, request) => xshare.send(station, request, (r) => remote.ask(station, r)));
  rig.hub.onOutsideChats((ws) => xshare.borrowed(ws));
  const stationTool = remoteTools(remote);
  const station = async (key: string, name: string, args: any) => JSON.parse(await stationTool.find((t) => t.name === name)!.run(key, args));
  // A Slack thread of W1 (its connect's: the home workspace), and a still.fail chat of W2.
  const m = say("<@UBOT> release plan of one");
  await rig.accept(m);
  await settle();
  const one = sessionKey("cl", "C1", m.threadTs);
  const [two] = await newSession(rig.hub, { runtime: "claude", createdBy: "b@x", ws: W2, title: "plan of two" });
  await settle();
  asked.length = 0;
  const close = async () => {
    await remote.close();
    await jobs.shutdown();
    await xshare.close();
    await rig.close();
  };
  return { rig, cloud, asked, remote, xshare, station, one, two, close };
}

/// Runs `body` on the two workspaces' rig, closed after whatever happened.
async function withTwo(body: (t: Awaited<ReturnType<typeof twoWorkspaces>>) => Promise<void>) {
  const t = await twoWorkspaces();
  try {
    await body(t);
  } finally {
    await t.close();
  }
}

test("chat_list and chat_read show a session its own workspace's chats; another's only when shared with it", () => withTwo(async (t) => {
  const { rig, one, two } = t;
  const listOne = await rig.call(one, "chat_list", {});
  const listTwo = await rig.call(two, "chat_list", {});
  assert.ok(listOne.includes(one) && !listOne.includes(two) && !listOne.includes("plan of two"), listOne);
  assert.ok(listTwo.includes(two) && !listTwo.includes(one) && !listTwo.includes("release plan"), listTwo);
  // Its link names its own workspace.
  const linkTwo = rig.hub.link(two)!;
  assert.ok(linkTwo.includes(`/o/${W2}/st/`), linkTwo);
  assert.ok(rig.hub.link(one)!.includes(`/o/${W1}/st/`));
  // Not by its key, its link nor its address, though it is this very station.
  assert.match(await rig.refused(one, "chat_read", { chat: linkTwo }), /not shared with your workspace/);
  assert.match(await rig.refused(one, "chat_read", { chat: two }), /not a chat of this station/);
  assert.match(await rig.refused(one, "session_history", { chat: linkTwo }), /not shared with your workspace/);
  assert.match(await rig.refused(one, "session_send", { to: linkTwo, text: "hi" }), /not shared with your workspace/);
  assert.match(await rig.refused(two, "chat_read", { chat: "C1/" + one.split(":")[2] }), /no conversation/);
  // Shared with W1 to read: listed there as shared, read by its link, not written to.
  rig.store.setChatShare(two, [{ workspace: W1, name: "One" }], false, "b@x", rig.store.shareCandidates(two)[0]?.id ?? null);
  const shared = await rig.call(one, "chat_list", {});
  assert.ok(shared.includes(`${linkTwo} (shared from workspace "Two", read only)`), shared);
  assert.ok(!(await rig.call(two, "chat_list", {})).includes("Shared with this workspace"));
  assert.ok((await rig.call(one, "chat_read", { chat: linkTwo })).startsWith("Conversation"));
  assert.match(await rig.refused(one, "session_send", { to: linkTwo, text: "hi" }), /read only/);
  // To write: sent.
  rig.store.setChatShare(two, [{ workspace: W1, name: "One" }], true, "b@x", rig.store.shareCandidates(two)[0]?.id ?? null);
  assert.match(await rig.call(one, "session_send", { to: linkTwo, text: "hi from one" }), /^Sent to/);
  // (a letter: in that chat's own log of them, store/schema.ts LETTERS)
  assert.ok(rig.letters(rig.store.homeChat(two)!.id).at(-1)!.text.endsWith("hi from one"));
  // A station of another workspace W2's members said to take chats from: asked for W2's sessions only, saying so.
  await t.xshare.trust("W9", "Nine", "H", "host", W2);
  assert.deepEqual(t.xshare.address("H", { method: "session.read", workspace: W2 }), { method: "session.read", workspace: "W9", as: W2 });
  assert.deepEqual(t.xshare.address("H", { method: "session.read", workspace: W1 }), { method: "session.read", workspace: W1 });
  assert.deepEqual(t.xshare.address("A", { method: "session.read", workspace: W1 }), { method: "session.read", workspace: W1 });
}));

test("a share gives one chat: another workspace reads, writes and fetches the files of that chat alone", () => withTwo(async (t) => {
  const { rig, one, two } = t;
  const address = (key: string) => {
    const h = rig.store.homeChat(key)!;
    return `${h.channel}/${h.threadTs}`;
  };
  // W2's `two` has a chat of its own, not shared, with a file in it, and takes part in `three`'s chat, shared with W1.
  const [three] = await newSession(rig.hub, { runtime: "claude", createdBy: "b@x", ws: W2, title: "shared plan of three" });
  const sharedChat = rig.store.homeChat(three)!;
  assert.ok(rig.store.joinThread(sharedChat.id, two, rig.store.threadSessions(sharedChat.id)[0]!.connect));
  writeFileSync(join(rig.session(two).workspace, "private.txt"), "private");
  writeFileSync(join(rig.session(two).workspace, "public.txt"), "public");
  await rig.call(two, "chat_post", { to: address(two), text: "only for W2", files: ["private.txt"] });
  await rig.call(two, "chat_post", { to: address(three), text: "for W1 too", files: ["public.txt"] });
  const privateFile = rig.said(rig.store.homeChat(two)!.id).at(-1)!.attachments[0]!;
  const publicFile = rig.said(sharedChat.id).at(-1)!.attachments[0]!;
  rig.store.setChatShare(three, [{ workspace: W1, name: "One" }], false, "b@x", rig.store.shareCandidates(three)[0]?.id ?? null);
  // By `two`'s link (its own chat, not shared), W1 is refused, though `two` takes part in the shared chat.
  assert.match(await rig.refused(one, "chat_read", { chat: rig.hub.link(two)! }), /not shared with your workspace/);
  // The shared chat reads, and tells nothing of the other chats its agents take part in.
  const read = await rig.call(one, "chat_read", { chat: rig.hub.link(three)! });
  assert.ok(read.startsWith("Conversation") && read.includes("for W1 too") && !read.includes("only for W2") && !read.includes("also takes part in"), read);
  // No execution history: it spans every chat of the session.
  assert.match(await rig.refused(one, "session_history", { chat: rig.hub.link(three)! }), /execution history is not shared/);
  // Files: the shared chat's, not those of the other chats of its agents.
  const asked = (path: string) => fileForPeer(rig.hub, { chat: rig.hub.link(three)!, path }, W1);
  assert.equal((await asked(publicFile.path)).size, "public".length);
  await assert.rejects(asked(privateFile.path), /not a file of that chat/);
  // W2's own session still reads `two`'s chat and its history.
  assert.ok((await rig.call(three, "chat_read", { chat: rig.hub.link(two)! })).includes("only for W2"));
}));

test("a conversation whose first agent has a chat of its own is not shared by itself: the share would give that chat", () => withTwo(async (t) => {
  const { rig, one, two } = t;
  // `two` (W2) has its own chat and is the first agent of a conversation of no session's own.
  const other = rig.store.homeChat(two)!;
  assert.equal(rig.store.shareThread(two), null, "no share: no chat");
  rig.store.setChatShare(two, [{ workspace: W1, name: "One" }], false, "b@x", other.id);
  const thread = rig.store.openThread("slack", "C9", "1700.000100", null, "b@x");
  assert.ok(rig.store.joinThread(thread.id, two, "cl"));
  // The share gives the chat it was given for, never the conversation, though that goes by `two` too.
  assert.equal(rig.store.shareThread(two)?.id, other.id);
  const read = await rig.call(one, "chat_read", { chat: rig.hub.link(two)! });
  assert.ok(read.startsWith(`Conversation ${other.channel}/${other.threadTs}`) && !read.includes("C9"), read);
  // A thread address of it is refused: W1 is given the link of the chat shared, nothing else.
  assert.match(await rig.refused(one, "chat_read", { chat: "C9/1700.000100" }), /no conversation/);
}));

test("a share keeps the chat it was given: a later chat of its agent, or where it was last, takes nothing of it", () => withTwo(async (t) => {
  const { rig, one, two } = t;
  // W1's Slack thread, by its agent `one`, shared with W2 to write in.
  const first = rig.store.homeChat(one) ?? rig.store.sessionThreads(one)[0]!.thread;
  assert.deepEqual(rig.store.shareCandidates(one).map((c) => c.id), [first.id]);
  rig.store.setChatShare(one, [{ workspace: W2, name: "Two" }], true, "a@x", first.id);
  // Later `one` takes part in another conversation (its latest) and gets a page of its own: neither is the share's.
  const later = rig.store.openThread("slack", "C1", "1900.000100", null, "a@x");
  assert.ok(rig.store.joinThread(later.id, one, "cl"));
  const page = ensureConversationChat(rig.hub, one, "a@x", null);
  assert.ok(page.id > first.id && later.id > first.id);
  assert.equal(rig.store.shareThread(one)?.id, first.id);
  assert.deepEqual(rig.store.shareCandidates(one).map((c) => c.id).sort(), [first.id, later.id, page.id].sort());
  // A W2 session writing by the share writes in the chat shared, not where `one` was last.
  const sent = await rig.call(two, "session_send", { to: rig.hub.link(one)!, text: "for the shared chat" });
  assert.ok(sent.startsWith("Sent to") && sent.includes(`${first.channel}/${first.threadTs}`) && !sent.includes("1900.000100"), sent);
  assert.ok(rig.letters(first.id).at(-1)!.text.endsWith("for the shared chat"));
  assert.equal(rig.letters(later.id).length, 0);
  // A share kept with no chat (from before the chat was kept with it) gives none.
  rig.store.setChatShare(one, [], false, "");
  rig.store.setChatShare(one, [{ workspace: W2, name: "Two" }], true, "a@x");
  assert.equal(rig.store.shareThread(one), null);
  assert.match(await rig.refused(two, "chat_read", { chat: rig.hub.link(one)! }), /not shared with your workspace|not on this station/);
}));

test("station_list lists a station safe mode leaves out, saying why it cannot be called; naming it is refused the same", () => withTwo(async (t) => {
  const { one, station, asked } = t;
  // W1's lock names st and A; the control plane lists win too (offline or too old when safe mode was turned on).
  const cloud: any = t.cloud;
  cloud.lock = { entries: [], state: { stations: new Set(["st", "A"]), gateways: new Set() } };
  cloud.planePeers = [{ id: "st", name: "st" }, { id: "A", name: "alpha" }, { id: "W", name: "win" }];
  const listed = (await station(one, "station_list", {})).stations;
  assert.deepEqual(listed.map((s: any) => [s.id, typeof s.unprotected]), [["st", "undefined"], ["A", "undefined"], ["W", "string"]]);
  assert.match(listed[2].unprotected, /not protected by its safe mode[\s\S]*cannot be called from here[\s\S]*设置 → 安全/);
  assert.equal(listed[2].load, undefined);
  await assert.rejects(station(one, "station_list", { station: "win" }), /not protected by its safe mode/);
  await assert.rejects(station(one, "station_task", { station: "WIN", action: "list" }), /not protected by its safe mode/);
  await assert.rejects(station(one, "station_task", { station: "W", action: "list" }), /not protected by its safe mode/);
  // One of no workspace of this station's: as before.
  await assert.rejects(station(one, "station_task", { station: "nobody", action: "list" }), (e: Error) => e.message === "peer is not another station in this workspace");
  // Only the protected one was asked.
  assert.deepEqual(asked.map(([to, ws, r]) => [to, ws, r.method]), [["A", W1, "describe"]]);
}));

test("station_list, station_task and session_send reach the stations of the session's workspace only", () => withTwo(async (t) => {
  const { one, two, station, asked, rig } = t;
  assert.deepEqual((await station(one, "station_list", {})).stations.map((s: any) => s.id), ["st", "A"]);
  assert.deepEqual((await station(two, "station_list", {})).stations.map((s: any) => s.id), ["st", "B"]);
  assert.equal((await station(two, "station_list", { station: "B" })).tasks, true);
  await assert.rejects(station(one, "station_list", { station: "B" }), /not another station in this workspace/);
  await assert.rejects(station(one, "station_task", { station: "B", action: "list" }), /not another station in this workspace/);
  assert.deepEqual(await station(two, "station_task", { station: "B", action: "list" }), { tasks: [] });
  // A chat on B, a station of W2 only: W1's session is refused, W2's sends.
  const onB = `https://ember.test/o/${W2}/B/chat%3Ac-0123456789`;
  assert.match(await rig.refused(one, "session_send", { to: onB, text: "hi" }), /not another station in this workspace/);
  assert.match(await rig.call(two, "session_send", { to: onB, text: "hi" }), /^Sent to chat:c-0123456789 on station B/);
  // Each asked in its session's workspace (station_list asks each listed station how busy it is).
  assert.deepEqual(asked.map(([to, ws, r]) => [to, ws, r.method]), [["A", W1, "describe"], ["B", W2, "describe"], ["B", W2, "describe"], ["B", W2, "task.list"], ["B", W2, "session.message"]]);
}));

test("what another station asks reaches the chats of the workspace it asked in; a chat it opens is of that workspace", () => withTwo(async (t) => {
  const { rig, one, two } = t;
  const message = { method: "session.message", session: "s9", to: two, text: "hello" };
  await assert.rejects(fromPeer(rig.hub, "A", message, W1), /no session/);
  await assert.rejects(fromPeer(rig.hub, "A", { ...message, to: one }, W2), /no session/);
  assert.equal((await fromPeer(rig.hub, "B", message, W2)).thread.startsWith("CHAT/"), true);
  const made = await createForPeer(rig.hub, "B", { session: "s9", key: "k", runtime: "claude", title: "from B" }, W2);
  assert.equal(rig.store.getSession(made.session)?.ws, W2);
  assert.ok(made.link.includes(`/o/${W2}/st/`), made.link);
  // The same key asked in the other workspace is not that chat.
  await assert.rejects(createForPeer(rig.hub, "B", { session: "s9", key: "k", runtime: "claude" }, W1), /gone|another workspace/);
}));

test("a session runs on the profiles allowed in its workspace (all but those withheld from it); picking, pinning and changing respect it", () => withTwo(async (t) => {
  const { rig, one, two } = t;
  rig.edit((raw) => raw.profiles.push({ id: "cc2", runtime: "claude", home: "homes/cc2", withheld: [W2] }));
  assert.equal(rig.session(two).profile, "cc");
  assert.equal(rig.hub.accounts.runOn(two).id, "cc");
  // Pinned or changed to one not for W2: refused.
  await assert.rejects(async () => await newSession(rig.hub, { runtime: "claude", createdBy: "b@x", ws: W2, profile: "cc2" }, "en"), /isn't available to this workspace/);
  assert.throws(() => rig.hub.accounts.change(two, { profile: "cc2" }, "en"), /isn't available to this workspace/);
  // The home workspace's sessions run on any.
  const [ofOne] = await newSession(rig.hub, { runtime: "claude", createdBy: "a@x", ws: W1, profile: "cc2" }, "en");
  assert.equal(rig.session(ofOne).profile, "cc2");
  assert.equal(rig.hub.accounts.change(ofOne, { profile: "cc" }, "en").profile, "cc");
  // None left for W2: said so, for new chats and for its sessions.
  rig.edit((raw) => (raw.profiles[0].withheld = [W2]));
  await assert.rejects(async () => await newSession(rig.hub, { runtime: "claude", createdBy: "b@x", ws: W2 }, "en"), /No Profile can run Claude Code for this workspace's chats/);
  assert.throws(() => rig.hub.accounts.runOn(two), (e: Error) => e.message === tr(stationLang(), "station.session.noProfileHere", { runtime: "Claude Code" }));
  assert.notEqual(rig.hub.accounts.runOn(one).id, undefined);
  // A connect of W2 runs on those allowed there.
  rig.edit((raw) => delete raw.profiles[1 + 1].withheld);
  const connect = { ...rig.config.connects[0]!, workspace: W2 };
  assert.deepEqual(profilesFor(rig.config, connect, W1).map((p) => p.id), ["cc2"]);
  assert.deepEqual(profilesFor(rig.config, rig.config.connects[0]!, W1).map((p) => p.id), ["cc", "cc2"]);
  // Withholding the home workspace W1 blocks W1 sessions and connects while keeping W2 working.
  rig.edit((raw) => {
    raw.profiles[0].withheld = [W1];
    raw.profiles[1 + 1].withheld = [];
  });
  await assert.rejects(async () => await newSession(rig.hub, { runtime: "claude", createdBy: "a@x", ws: W1, profile: "cc" }, "en"), /isn't available to this workspace/);
  assert.deepEqual(profilesFor(rig.config, rig.config.connects[0]!, W1).map((p) => p.id), ["cc2"]);
  assert.deepEqual(profilesFor(rig.config, connect, W1).map((p) => p.id), ["cc", "cc2"]);
}));

test("each workspace has its own memory and skills: a session gets its workspace's, the pages the viewer's", () => withTwo(async (t) => {
  const { rig, one, two } = t;
  const home = rig.config.agentHome;
  assert.equal(rig.hub.deps.memoryPath(one), join(home, "MEMORY.md"));
  const memoryTwo = rig.hub.deps.memoryPath(two);
  assert.equal(memoryTwo, join(home, "workspaces", W2, "MEMORY.md"));
  // (made as its session's process opens, off the station's thread)
  await rig.hub.deps.linkSkills(rig.store.getSession(two)!);
  assert.ok(existsSync(memoryTwo) && existsSync(join(home, "workspaces", W2, "skills", "stillfail-jobs", "SKILL.md")));
  assert.equal(await workspaceAgentHome(home, W1, W1), home);
  assert.equal(await workspaceAgentHome(home, null, W1), home);
  await assert.rejects(async () => await workspaceAgentHome(home, "../x", W1), /not a workspace id/);
  // The pages: the home workspace's, or the joined one's, each with its own skills.
  mkdirSync(join(home, "skills", "one-project"), { recursive: true });
  writeFileSync(join(home, "skills", "one-project", "SKILL.md"), "---\ndescription: 项目记忆：one\n---\n");
  mkdirSync(join(home, "workspaces", W2, "skills", "two-project"), { recursive: true });
  writeFileSync(join(home, "workspaces", W2, "skills", "two-project", "SKILL.md"), "---\ndescription: 项目记忆：two\n---\n");
  writeFileSync(memoryTwo, "# two's lessons\n");
  const ofTwo = memory(rig.dir, W2);
  assert.deepEqual([ofTwo.global.path, ofTwo.global.text, ofTwo.skills.filter((s: any) => !s.builtin).map((s: any) => [s.name, s.share])], [memoryTwo, "# two's lessons\n", [["two-project", null]]]);
  assert.deepEqual(memory(rig.dir).skills.map((s: any) => s.name), ["one-project"]);
  // A workspace with none yet: empty.
  assert.deepEqual(memory(mkdtempSync(join(tmpdir(), "mws-memory-")), "W3").skills, []);
}));

test("a session's runtime is given its workspace's memory and skills, never another workspace's", () => withTwo(async (t) => {
  const { rig, one, two } = t;
  const home = rig.config.agentHome;
  mkdirSync(join(home, "skills", "one-project"), { recursive: true });
  writeFileSync(join(home, "MEMORY.md"), "# one's lessons\n");
  writeFileSync(join(home, "skills", "one-project", "SKILL.md"), "---\ndescription: 项目记忆：one\n---\n");
  assert.equal(await workspaceAgentHome(home, W2, W1), dirname(rig.hub.deps.memoryPath(two)));
  writeFileSync(rig.hub.deps.memoryPath(two), "# two's lessons\n");
  mkdirSync(join(home, "workspaces", W2, "skills", "two-project"), { recursive: true });
  writeFileSync(join(home, "workspaces", W2, "skills", "two-project", "SKILL.md"), "---\ndescription: 项目记忆：two\n---\n");
  // The same profile runs both: what its home holds reaches both, so a workspace's are given with the session.
  const opened = async (key: string) => {
    const row = rig.store.getSession(key)!;
    const memory = await linkSkills(row, rig.hub.deps);
    return { row, options: await openOptions(row, rig.hub.accounts.runOn(key), rig.hub.deps, memory) };
  };
  const ofTwo = await opened(two);
  assert.ok(ofTwo.options.instructions.includes("# two's lessons") && !ofTwo.options.instructions.includes("# one's lessons"));
  assert.equal(ofTwo.options.skills, join(home, "workspaces", W2, "skills"));
  for (const at of [join(".claude", "skills"), join(".agents", "skills")]) {
    // (with the station's own, written into a joined workspace's as it is made)
    assert.deepEqual(readdirSync(join(ofTwo.row.workspace, at)).filter((n) => !n.startsWith("stillfail-")), ["two-project"], at);
    assert.ok(existsSync(join(ofTwo.row.workspace, at, "stillfail-jobs", "SKILL.md")), at);
  }
  const ofOne = await opened(one);
  assert.ok(ofOne.options.instructions.includes("# one's lessons") && !ofOne.options.instructions.includes("# two's lessons"));
  assert.deepEqual(readdirSync(join(ofOne.row.workspace, ".claude", "skills")), ["one-project"]);
}));

test("with only a copy another station lends, and that station not in the workspace, the refusal says so, not to allow one here", () => withTwo(async (t) => {
  const { rig, one, two } = t;
  rig.edit((raw) => {
    for (const p of raw.profiles) {
      p.name = "lent@x";
      p.share = { id: `sh-${p.id}`, borrowed: true, host: "H", workspaces: [W1] };
    }
  });
  const said = tr("en", "station.session.noProfileLent", { runtime: "Claude Code", profiles: "lent@x" });
  await assert.rejects(async () => await newSession(rig.hub, { runtime: "claude", createdBy: "b@x", ws: W2 }, "en"), (e: Error) => e.message === said);
  assert.throws(() => rig.hub.accounts.runOn(two), (e: Error) => e.message === tr(stationLang(), "station.session.noProfileLent", { runtime: "Claude Code", profiles: "lent@x" }));
  assert.throws(() => rig.hub.accounts.repick(two), /lent by another station|借来的/);
  // Where it is lent, it serves.
  assert.equal(rig.hub.accounts.runOn(one).id, rig.session(one).profile);
}));
