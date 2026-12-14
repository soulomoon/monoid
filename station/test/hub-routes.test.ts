// What the pages ask of the hub, the jobs and the files, as admin/mod.rs and admin/files.rs answer it (routes/hub.ts):
// new chats, uploads, messages, archiving, deleting, stopping, a session's settings, jobs. A real store in a temporary
// data directory, the real readers over it, a hub with runtimes scripted in-process (test/hub-fakes.ts).
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import fsModule from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, basename } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Admin } from "../src/api/admin.ts";
import type { Request } from "../src/api/request.ts";
import { Jobs } from "../src/jobs/jobs.ts";
import { tr } from "../src/ops/i18n.ts";
import { Readers } from "../src/read/pool.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { Hub } from "../src/sessions/hub.ts";
import { InternalChat } from "../src/sessions/internal.ts";
import { Store, newMessage } from "../src/store/store.ts";
import { digest } from "./reference/digest.ts";
import { answersSince, openStore } from "./reference/store.ts";
import { chatMarks, chatRows, chats } from "./reference/views.ts";
import { OwnHeld, marksOf, rowsShared } from "../../client/core-ts/src/station/rows-made.ts";
import { worded } from "../../shared/chat-row.ts";
import { isDeepStrictEqual } from "node:util";
import { FakeDriver, settle } from "./hub-fakes.ts";
import { referenceAnswersSince } from "./card-answer-reference.ts";
import { UsageCounter } from "../src/usage/counter.ts";
import { claudeProject } from "./usage-counter-reference.ts";
import { keepCounted } from "../src/usage/module.ts";

const viewer = { sub: "u", email: "a@x", name: "A", role: "member", workspace: "w", device: "d" };
const en = (key: string, args: Record<string, unknown> = {}) => tr("en", key, args);

/// Looks every 25 ms until `f` holds (no deadline: it comes, however slow the machine, or the test hangs).
async function until(_what: string, f: () => boolean) {
  while (!f()) await new Promise((r) => setTimeout(r, 25));
}

function rig(withAgents = true) {
  const data = mkdtempSync(join(tmpdir(), "hr-"));
  const raw = { profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", models: ["opus"] }, { id: "cx", runtime: "codex", home: "homes/cx" }] };
  const config = hubConfig(raw, data);
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const claude = new FakeDriver("claude");
  const codex = new FakeDriver("codex");
  const hub = new Hub({
    config: () => config,
    store,
    chats: () => undefined,
    drivers: [claude, codex],
    mcpUrl: "http://127.0.0.1:1/mcp",
    internal: new InternalChat(),
    runners: () => [],
  });
  const jobs = new Jobs({ store, data, notify: () => {}, link: () => null });
  hub.setJobs(jobs);
  const readers = new Readers(data, 1);
  readers.processes = () => hub.readProcesses();
  const admin = new Admin(readers, { store, agents: withAgents ? ({ hub, jobs } as any) : undefined });
  const ask = async (method: string, path: string, body?: unknown, query: [string, string][] = []) => {
    const raw = Buffer.isBuffer(body) ? body : Buffer.from(body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body));
    const r: Request = { method, path, query, headers: {}, body: raw, viewer, lang: "en" };
    const a = await admin.handle(r);
    return [a.status, JSON.parse(String(a.body))] as const;
  };
  // (an answer as it is: its headers and its bytes)
  const answer = async (method: string, path: string, query: [string, string][] = []) => admin.handle({ method, path, query, headers: {}, body: Buffer.alloc(0), viewer, lang: "en" });
  const close = async () => {
    await hub.shutdown();
    await jobs.shutdown();
    readers.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  };
  return { data, store, hub, jobs, readers, claude, codex, ask, answer, close };
}

test("a refused start is told to the session and chat list without losing the message", async () => {
  const r = rig();
  try {
    r.claude.refuses = "no profile can run here";
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude" });
    assert.equal((await r.ask("POST", `/threads/${made.thread.id}/messages`, { text: "please check this" }))[0], 200);
    await settle();
    const summary = (await r.ask("GET", `/sessions/${made.key}`))[1].session;
    assert.equal(summary.process, "cold");
    assert.equal(summary.pending, 1);
    assert.equal(summary.startFailed, true);
    const shared = (await r.ask("GET", "/chats", undefined, [["shared", "1"]]))[1];
    const row = shared.find((item: any) => item.thread === made.thread.id);
    const agent = row.agents.find((item: any) => item.key === made.key);
    assert.equal(agent.process, "cold");
    assert.equal(agent.pending, 1);
    assert.equal(agent.startFailed, true);
    r.claude.refuses = null;
    assert.equal((await r.ask("POST", `/threads/${made.thread.id}/messages`, { text: "try again" }))[0], 200);
    await settle();
    const running = (await r.ask("GET", `/sessions/${made.key}`))[1].session;
    assert.equal(running.process, "running");
    assert.notEqual(running.startFailed, true);
    assert.equal(running.pending, 0);
    assert.match(r.claude.last().prompts[0]!, /please check this/);
    assert.match(r.claude.last().prompts[0]!, /try again/);
  } finally { await r.close(); }
});

test("a new chat: its session and its thread, refused without a runtime or with an unknown profile", async () => {
  const r = rig();
  try {
    assert.deepEqual(await r.ask("POST", "/sessions", { runtime: "gemini" }), [400, { error: en("station.admin.badRuntime"), errorCode: { key: "station.admin.badRuntime" } }]);
    assert.deepEqual(await r.ask("POST", "/sessions", "{"), [400, { error: "invalid JSON", errorCode: { key: "station.refused.badRequest", args: { status: 400 } } }]);
    assert.deepEqual(await r.ask("POST", "/sessions", { runtime: "claude", profile: "nope" }), [400, { error: "no claude profile nope" }]);
    const [status, made] = await r.ask("POST", "/sessions", { runtime: "codex", title: "plans", fast: true, clientKey: "k1", profile: "" });
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(made), ["key", "thread"]);
    const row = r.store.getSession(made.key)!;
    assert.deepEqual([row.runtime, row.profile, row.title, row.createdBy, row.fast], ["codex", "cx", "plans", "a@x", true]);
    assert.equal(made.thread.home, made.key);
    assert.equal(made.thread.title, "plans");
    assert.deepEqual(made.thread.sessions.map((m: any) => m.session), [made.key]);
    assert.equal(r.hub.clientKey(made.key), "k1");
  } finally {
    await r.close();
  }
});

test("a chat's regenerate title action names it after its text-only request finishes", async () => {
  const r = rig();
  try {
    const [, made] = await r.ask("POST", "/sessions", { runtime: "codex", title: "manual" });
    const id = made.thread.id;
    r.store.insertMessage(newMessage(id, "1.1", "person", viewer.email, "fix login"));
    const answer = r.ask("POST", `/threads/${id}/regenerate-title`);
    await until("the title helper has started", () => r.codex.sessions.some((s) => s.options.textOnly === true && s.prompts.length > 0));
    const helper = r.codex.sessions.find((s) => s.options.textOnly === true)!;
    helper.says("Login fix");
    helper.complete();
    const [status, named] = await answer;
    assert.equal(status, 200);
    assert.equal(named.autoTitle, "Login fix");
    assert.equal(named.title, null);
    assert.equal(r.store.getSession(made.key)?.running, false);
  } finally { await r.close(); }
});

test("retrying a new chat after the station restarts returns the same chat", async () => {
  const r = rig();
  try {
    const ask = { runtime: "codex", clientKey: "new:restart-test" };
    const [, first] = await r.ask("POST", "/sessions", ask);
    // The process-local keys are lost when the station restarts.
    r.hub.clientKeysMade.clear();
    const [, retry] = await r.ask("POST", "/sessions", ask);
    assert.equal(retry.key, first.key);
    assert.equal(retry.thread.id, first.thread.id);
    // A stop between the thread and its membership must also be repaired.
    r.store.db.prepare("DELETE FROM thread_sessions WHERE thread = ?").run(first.thread.id);
    const [, repaired] = await r.ask("POST", "/sessions", ask);
    assert.equal(repaired.thread.id, first.thread.id);
    assert.deepEqual(repaired.thread.sessions.map((m: any) => m.session), [first.key]);
    // A stop after the session but before the thread leaves the same session to finish.
    r.store.db.prepare("DELETE FROM thread_sessions WHERE thread = ?").run(first.thread.id);
    r.store.db.prepare("DELETE FROM threads WHERE id = ?").run(first.thread.id);
    const [, finished] = await r.ask("POST", "/sessions", ask);
    assert.equal(finished.key, first.key);
    assert.deepEqual(finished.thread.sessions.map((m: any) => m.session), [first.key]);
  } finally {
    await r.close();
  }
});

test("a chat's relaying through the routes: where to, read past the thread's other actions; to where, checked", async () => {
  const r = rig();
  try {
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude" });
    const id = made.thread.id;
    // No connect can take it here: none listed, none relayed through.
    assert.deepEqual(await r.ask("GET", `/threads/${id}/relay`), [200, { connects: [] }]);
    assert.deepEqual(await r.ask("POST", `/threads/${id}/relay`, {}), [400, { error: en("station.relay.pick"), errorCode: { key: "station.relay.pick" } }]);
    assert.deepEqual(await r.ask("POST", `/threads/${id}/relay`, { connect: "cl", channel: "C1" }), [400, { error: "connect cl cannot take this chat" }]);
    // Who its note can mention there: asked where, checked as relaying is.
    assert.deepEqual(await r.ask("GET", `/threads/${id}/relay/people`), [400, { error: en("station.relay.pick"), errorCode: { key: "station.relay.pick" } }]);
    assert.deepEqual(await r.ask("GET", `/threads/${id}/relay/people`, undefined, [["connect", "cl"], ["channel", "C1"]]), [400, { error: "connect cl cannot take this chat" }]);
    // Another action of a thread is still none.
    assert.deepEqual(await r.ask("GET", `/threads/${id}/nope`), [404, { error: `no route GET /threads/${id}/nope`, errorCode: { key: "station.refused.noRoute", args: { method: "GET", path: `/threads/${id}/nope` } } }]);
  } finally {
    await r.close();
  }
});

test("another chat with a session, and a session brought into a chat", async () => {
  const r = rig();
  try {
    const [, a] = await r.ask("POST", "/sessions", { runtime: "claude" });
    const [, b] = await r.ask("POST", "/sessions", { runtime: "claude" });
    assert.deepEqual(await r.ask("POST", "/threads", { session: "nope" }), [404, { error: "unknown session nope", errorCode: { key: "station.refused.chat.gone" } }]);
    const [status, chat] = await r.ask("POST", "/threads", { session: a.key, title: "  side  " });
    assert.equal(status, 200);
    assert.equal(chat.id, a.thread.id, "POST /threads is idempotent and returns existing home chat");
    const extra = r.store.openThreadOf("chat", "CHAT", "side-1", "side", "ada@example.com", null);
    r.store.joinThread(extra.id, a.key, "chat");
    assert.deepEqual(await r.ask("POST", `/threads/${extra.id}/sessions`, { session: "nope" }), [404, { error: "unknown session nope", errorCode: { key: "station.refused.chat.gone" } }]);
    assert.deepEqual(await r.ask("POST", "/threads/999/sessions", { session: b.key }), [404, { error: "unknown thread 999", errorCode: { key: "station.refused.chat.gone" } }]);
    const [joined, view] = await r.ask("POST", `/threads/${extra.id}/sessions`, { session: b.key });
    assert.equal(joined, 200);
    assert.deepEqual(view.sessions.map((m: any) => m.session), [a.key, b.key]);
    const slack = r.store.openThread("slack:T1", "C1", "1.1", null, null);
    assert.deepEqual(await r.ask("POST", `/threads/${slack.id}/sessions`, { session: b.key }), [400, { error: `no still.fail chat ${slack.id}` }]);
    // chat_list's threads, as the readers read them: what the store lists.
    assert.deepEqual(JSON.parse(await r.readers.read("threadList", {}, "en")), JSON.parse(JSON.stringify(r.store.listThreads("", null, null, "none"))));
    assert.deepEqual(JSON.parse(await r.readers.read("recentChatList", { ws: null, home: null, limit: 2 }, "en")), JSON.parse(JSON.stringify(r.store.recentChatList(null, null, 2))));
    assert.deepEqual(JSON.parse(await r.readers.read("searchChatList", { ws: null, home: null, limit: 2, query: "side" }, "en")), JSON.parse(JSON.stringify(r.store.searchChatList(null, null, 2, "side"))));
    // The archive review's messages, as the readers read them: what the store has.
    assert.deepEqual(JSON.parse(await r.readers.read("latestMessages", { thread: extra.id, limit: 2 }, "en")), JSON.parse(JSON.stringify(r.store.messagesBefore(extra.id, null, 2))));
  } finally {
    await r.close();
  }
});

test("a message takes its upload into a chat whose uploads are on another disk (EXDEV), and a retry finds it there", async () => {
  const r = rig();
  // A chat's `workspace/uploads` linked to another disk: no rename from the station's uploads reaches it (FB-67).
  const real = fsModule.promises.rename;
  const staged = join(r.data, "uploads");
  const across: string[] = [];
  fsModule.promises.rename = (async (from: any, to: any) => {
    if (dirname(String(from)) === staged && dirname(String(to)) !== staged) {
      across.push(String(to));
      throw Object.assign(new Error(`EXDEV: cross-device link not permitted, rename '${from}' -> '${to}'`), { code: "EXDEV" });
    }
    return real(from, to);
  }) as typeof real;
  syncBuiltinESMExports();
  try {
    const [, up] = await r.ask("POST", "/uploads", Buffer.from("png bytes"), [["name", "shot.png"]]);
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude" });
    const id = made.thread.id;
    const workspace = r.store.getSession(made.key)!.workspace;
    const send = { text: "look", attachments: [{ path: up.path, name: "shot.png", size: 9 }] };
    const [sent, said] = await r.ask("POST", `/threads/${id}/messages`, send);
    assert.equal(sent, 200, JSON.stringify(said));
    assert.equal(across.length, 1, "the move was asked across disks");
    const moved = join(workspace, "uploads", basename(up.path));
    assert.equal(readFileSync(moved, "utf8"), "png bytes");
    assert.ok(!existsSync(up.path), "nothing left in the station's uploads");
    assert.deepEqual(readdirSync(join(workspace, "uploads")), [basename(up.path)], "no copy left beside it");
    const message = r.store.messagesBefore(id, null, 10).find((m) => m.n === said.n)!;
    assert.equal(message.text, "look");
    assert.deepEqual(message.attachments, [{ name: "shot.png", path: moved, size: 9 }]);
    // Sent again (its answer lost): the file is where the first one put it.
    const [again] = await r.ask("POST", `/threads/${id}/messages`, send);
    assert.equal(again, 200);
  } finally {
    fsModule.promises.rename = real;
    syncBuiltinESMExports();
    await r.close();
  }
});

test("uploads wait in the station's uploads, a message takes them into its chat and its agent hears it", async () => {
  const r = rig();
  try {
    const staged = join(r.data, "uploads");
    mkdirSync(staged, { recursive: true });
    writeFileSync(join(staged, "old"), "x");
    utimesSync(join(staged, "old"), new Date(Date.now() - 25 * 3600_000), new Date(Date.now() - 25 * 3600_000));
    const [status, up] = await r.ask("POST", "/uploads", Buffer.from("png"), [["name", "dir/..\\.a\u0001.png"]]);
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(up), ["name", "path", "size"]);
    assert.equal(up.name, "a_.png");
    assert.equal(up.size, 3);
    assert.match(up.path, /[\\/]uploads[\\/]\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-[0-9a-f]{6}-a_\.png$/);
    assert.ok(!existsSync(join(staged, "old")), "a day-old upload is swept");
    const [, unnamed] = await r.ask("POST", "/uploads", Buffer.from(""));
    assert.match(unnamed.name, /^file$/);

    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude" });
    const id = made.thread.id;
    const workspace = r.store.getSession(made.key)!.workspace;
    assert.deepEqual(await r.ask("POST", `/threads/${id}/messages`, { text: "  " }), [400, { error: en("station.admin.emptyMessage"), errorCode: { key: "station.admin.emptyMessage" } }]);
    assert.deepEqual(await r.ask("POST", `/threads/${id}/messages`, { attachments: [{ path: "/etc/passwd" }] }), [400, { error: en("station.files.notUploaded"), errorCode: { key: "station.files.notUploaded" } }]);
    const send = {
      text: " look ",
      attachments: [{ path: up.path, name: "a_.png", width: 10, height: 20, size: 3 }],
      quotes: [{ text: "earlier", ts: "1.2", role: "agent", file: "a_.png" }, { text: "  " }],
      client: " web\u0007 1.0 ",
    };
    const [sent, said] = await r.ask("POST", `/threads/${id}/messages`, send);
    assert.equal(sent, 200);
    const moved = join(workspace, "uploads", basename(up.path));
    assert.ok(existsSync(moved) && !existsSync(up.path), "moved into the session's uploads");
    assert.equal(readFileSync(moved, "utf8"), "png");
    const message = r.store.messagesBefore(id, null, 10).find((m) => m.n === said.n)!;
    assert.equal(message.text, "look");
    assert.deepEqual(message.attachments, [{ name: "a_.png", path: moved, size: 3, width: 10, height: 20 }]);
    assert.deepEqual(message.quotes, [{ author: "消息", text: "earlier", comment: "", ts: "1.2", role: "agent", file: "a_.png" }]);
    assert.equal(message.client, "web 1.0");
    await settle();
    await until("its turn starts", () => r.claude.count() === 1 && r.claude.last().prompts.length === 1);
    assert.match(r.claude.last().prompts[0]!, /look/);
    // Sent again (a retry): the file has moved already, and is found where it went.
    const [again] = await r.ask("POST", `/threads/${id}/messages`, send);
    assert.equal(again, 200);
    // Named by its place in the uploads when the page gives no name.
    const [, named] = await r.ask("POST", `/threads/${id}/messages`, { attachments: [{ path: moved, width: 5 }] });
    assert.deepEqual(r.store.messagesBefore(id, null, 10).find((m) => m.n === named.n)!.attachments, [{ name: basename(moved), path: moved, size: 0 }]);

    // A PNG sent without its size (the desktop's page could not read it): its header says it.
    const head = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0x05, 0xb4, 0, 0, 0, 0x66]);
    const [, strip] = await r.ask("POST", "/uploads", head, [["name", "strip.png"]]);
    const [, unsized] = await r.ask("POST", `/threads/${id}/messages`, { attachments: [{ path: strip.path, name: "strip.png", size: head.length }] });
    const [kept] = r.store.messagesBefore(id, null, 10).find((m) => m.n === unsized.n)!.attachments;
    assert.deepEqual([kept!.width, kept!.height], [1460, 102]);

    const slack = r.store.openThread("slack:T1", "C1", "1.1", null, null);
    assert.deepEqual(await r.ask("POST", `/threads/${slack.id}/messages`, { text: "hi" }), [400, { error: en("station.admin.postOnlyStillfail"), errorCode: { key: "station.admin.postOnlyStillfail" } }]);
    assert.deepEqual(await r.ask("POST", "/threads/x/messages", { text: "hi" }), [404, { error: "unknown thread x", errorCode: { key: "station.refused.chat.gone" } }]);
    assert.equal((await r.ask("POST", "/uploads", Buffer.alloc(50 * 1024 * 1024 + 1)))[0], 413);
  } finally {
    await r.close();
  }
});

test("a file in parts: each added where the file ends, asked again or out of place it adds nothing, whole it is an upload", async () => {
  const r = rig();
  try {
    const part = (offset: number, body: string, size = 10, id = "abcdefgh12") =>
      r.ask("POST", "/uploads/parts", Buffer.from(body), [["id", id], ["name", "big.bin"], ["size", String(size)], ["offset", String(offset)]]);
    assert.deepEqual(await part(0, "0123"), [200, { have: 4 }]);
    // Its answer lost, asked again: nothing added.
    assert.deepEqual(await part(0, "0123"), [200, { have: 4 }]);
    // Ahead of the file's end: nothing added, the caller goes on from where it is.
    assert.deepEqual(await part(8, "89"), [200, { have: 4 }]);
    // Overlapping the end: only the rest of it added.
    assert.deepEqual(await part(2, "234567"), [200, { have: 8 }]);
    const staged = join(r.data, "uploads");
    assert.equal(readFileSync(join(staged, ".part-abcdefgh12"), "utf8"), "01234567");
    const [status, done] = await part(8, "89");
    assert.equal(status, 200);
    assert.equal(done.have, 10);
    assert.deepEqual([done.file.name, done.file.size], ["big.bin", 10]);
    assert.match(done.file.path, /[\\/]uploads[\\/]\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-[0-9a-f]{6}-big\.bin$/);
    assert.equal(readFileSync(done.file.path, "utf8"), "0123456789");
    assert.ok(!existsSync(join(staged, ".part-abcdefgh12")));
    // The last part asked again after it was put together: the same file.
    assert.deepEqual(await part(8, "89"), [200, done]);
    // A part file is never sent with a message.
    await part(0, "01", 10, "otherid123");
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude" });
    assert.deepEqual(await r.ask("POST", `/threads/${made.thread.id}/messages`, { attachments: [{ path: join(staged, ".part-otherid123") }] }), [400, { error: en("station.files.notUploaded"), errorCode: { key: "station.files.notUploaded" } }]);
    // Bounds: the whole file, a part, the id.
    assert.deepEqual(await part(0, "x", 1024 * 1024 * 1024 + 1, "toolarge12"), [413, { error: en("station.files.tooLargeParts"), errorCode: { key: "station.files.tooLargeParts" } }]);
    assert.equal((await part(0, "x", 10, "../../etc"))[0], 400);
    assert.equal((await part(0, "x".repeat(11), 10, "pastsize12"))[0], 413);
    assert.equal((await r.ask("POST", "/uploads/parts", Buffer.from("x"), [["id", "noquery123"]]))[0], 400);
  } finally {
    await r.close();
  }
});

test("a file sent again is copied from where the station keeps it, and none of it comes again", async () => {
  const r = rig();
  try {
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    const ask = (id: string, offset: number, body: string, extra: [string, string][] = []) =>
      r.ask("POST", "/uploads/parts", Buffer.from(body), [["id", id], ["name", "shot.png"], ["size", "10"], ["offset", String(offset)], ...extra]);
    // Not here yet: nothing, and it comes in parts as before.
    assert.deepEqual(await ask("firstone12", 0, "", [["sha256", sha("0123456789")]]), [200, { have: 0 }]);
    await ask("firstone12", 0, "01234");
    const [, first] = await ask("firstone12", 5, "56789");
    // Sent with a message: it moves into the chat's uploads, and is known there.
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude" });
    assert.equal((await r.ask("POST", `/threads/${made.thread.id}/messages`, { text: "a", attachments: [first.file] }))[0], 200);
    assert.ok(!existsSync(first.file.path));
    // Sent again: a copy of its own, at once.
    const [status, again] = await ask("secondone1", 0, "", [["sha256", sha("0123456789")]]);
    assert.equal(status, 200);
    assert.equal(again.have, 10);
    assert.notEqual(again.file.path, first.file.path);
    assert.equal(readFileSync(again.file.path, "utf8"), "0123456789");
    // Another content, or a size that is not its: not taken for it.
    assert.deepEqual(await ask("thirdone12", 0, "", [["sha256", sha("x")]]), [200, { have: 0 }]);
    assert.deepEqual(await r.ask("POST", "/uploads/parts", Buffer.alloc(0), [["id", "fourthone1"], ["name", "a"], ["size", "9"], ["offset", "0"], ["sha256", sha("0123456789")]]), [200, { have: 0 }]);
    assert.equal((await ask("fifthone12", 0, "", [["sha256", "nothex"]]))[0], 400);
  } finally {
    await r.close();
  }
});

test("a pending card: an option chosen by an old client is refused; an answer quoting it marks it read", async () => {
  const r = rig();
  try {
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude" });
    const id = made.thread.id;
    const [n] = r.store.insertMessage({
      ...newMessage(id, "1700000000.000100", "agent", made.key, "deploy?"),
      card: { type: "options", options: [{ label: "no", action: "close" }, { label: "yes", action: "reply" }] },
    });
    r.store.insertMessage(newMessage(id, "1700000000.000200", "agent", made.key, "later"));
    const quote = [{ text: "deploy?", ts: "1700000000.000100" }];
    assert.deepEqual(await r.ask("POST", `/threads/${id}/messages`, { text: "no", quotes: quote }), [409, { error: en("station.admin.updateClientForOption"), errorCode: { key: "station.admin.updateClientForOption" } }]);
    // The old-client check uses raw quotes, even those omitted from the message by quotesOf.
    assert.deepEqual(await r.ask("POST", `/threads/${id}/messages`, { text: "no", quotes: [{ ts: quote[0]!.ts }] }), [409, { error: en("station.admin.updateClientForOption"), errorCode: { key: "station.admin.updateClientForOption" } }]);
    const twentyQuotes = [...Array.from({ length: 19 }, () => ({ text: "other" })), ...quote];
    assert.deepEqual(await r.ask("POST", `/threads/${id}/messages`, { text: "no", quotes: twentyQuotes }), [409, { error: en("station.admin.updateClientForOption"), errorCode: { key: "station.admin.updateClientForOption" } }]);
    const tooManyQuotes = [...Array.from({ length: 20 }, () => ({ text: "other" })), ...quote];
    assert.deepEqual(await r.ask("POST", `/threads/${id}/messages`, { text: "no", quotes: tooManyQuotes }), [400, { error: en("station.admin.tooManyQuotes"), errorCode: { key: "station.admin.tooManyQuotes" } }]);
    const [status] = await r.ask("POST", `/threads/${id}/messages`, { text: "yes", quotes: quote });
    assert.equal(status, 200);
    assert.equal(r.store.readPosition("a@x", id), n, "read up to the card, not past it");
  } finally {
    await r.close();
  }
});

test("POST /threads/:id/messages accepts more than 20 attachments, accepts 20 quotes and rejects >20 quotes with 400", async () => {
  const r = rig();
  try {
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude" });
    const id = made.thread.id;
    const sess = r.store.getSession(made.key)!;
    const uploadsDir = join(sess.workspace, "uploads");
    mkdirSync(uploadsDir, { recursive: true });
    const files = Array.from({ length: 21 }, (_, idx) => {
      const p = join(uploadsDir, `f-${idx}.txt`);
      writeFileSync(p, `file-${idx}`);
      return { name: `f-${idx}.txt`, path: p, size: 6 };
    });
    // Attachments have no count cap (only the request body's size bounds them): 21 go through, each kept.
    const [status21a] = await r.ask("POST", `/threads/${id}/messages`, { text: "ok21a", attachments: files });
    assert.equal(status21a, 200);
    const kept = r.store.db.prepare("SELECT attachments FROM entries WHERE thread=? AND text='ok21a'").get(id) as { attachments: string } | undefined;
    assert.equal((JSON.parse(kept?.attachments ?? "[]") as unknown[]).length, 21);
    // 20 quotes succeed; 21 quotes are explicitly refused with 400.
    const quotes21 = Array.from({ length: 21 }, (_, idx) => ({ text: `q-${idx}` }));
    assert.equal((await r.ask("POST", `/threads/${id}/messages`, { text: "ok20q", quotes: quotes21.slice(0, 20) }))[0], 200);
    assert.deepEqual(await r.ask("POST", `/threads/${id}/messages`, { text: "bad21q", quotes: quotes21 }), [
      400,
      { error: en("station.admin.tooManyQuotes"), errorCode: { key: "station.admin.tooManyQuotes" } },
    ]);
  } finally {
    await r.close();
  }
});

test("an old card without a timestamp still matches an empty raw quote timestamp", async () => {
  const r = rig();
  try {
    const id = r.store.openThread("ember", "CHAT", "old-card-without-ts", null, null).id;
    const [n] = r.store.insertMessage({ ...newMessage(id, "1.1", "agent", "worker", "choose"),
      card: { type: "options", options: [{ label: "no", action: "close" }] } });
    r.store.db.prepare("UPDATE entries SET ts=NULL WHERE thread=? AND n=?").run(id, n);
    assert.deepEqual(await r.ask("POST", `/threads/${id}/messages`, { text: "no", quotes: [{ ts: "" }] }),
      [409, { error: en("station.admin.updateClientForOption"), errorCode: { key: "station.admin.updateClientForOption" } }]);
  } finally { await r.close(); }
});

test("checking a quoted card for an old client does not merge its message", async () => {
  const r = rig(), db = r.store.db;
  try {
    const id = r.store.openThread("ember", "CHAT", "quoted-card-identity", null, null).id;
    db.prepare("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,card,at) VALUES(?,1,'message','1.1','agent','worker','choose',?,1)")
      .run(id, JSON.stringify({ type: "options", options: [{ label: "no", action: "close" }] }));
    Object.defineProperty(r.store, "db", { configurable: true, value: new Proxy(db, { get(target, key) {
      if (key === "prepare") return (sql: string) => {
        if (/\bFROM\s+merged\b/i.test(sql)) throw new Error("quoted card lookup merged its message");
        return target.prepare(sql);
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } }) });
    try {
      assert.deepEqual(await r.ask("POST", `/threads/${id}/messages`, { text: "no", quotes: [{ ts: "1.1", text: "choose" }] }),
        [409, { error: en("station.admin.updateClientForOption"), errorCode: { key: "station.admin.updateClientForOption" } }]);
    } finally { Object.defineProperty(r.store, "db", { configurable: true, value: db }); }
  } finally { await r.close(); }
});

test("a quoted old card is checked after its card-post index is prepared", async () => {
  const r = rig(), db = r.store.db;
  try {
    const id = r.store.openThread("ember", "CHAT", "quoted-old-card", null, null).id;
    db.prepare("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,card,at) VALUES(?,1,'message','1.1','agent','worker','choose',?,1)")
      .run(id, JSON.stringify({ type: "options", options: [{ label: "no", action: "close" }] }));
    db.prepare("DELETE FROM card_post_scopes WHERE thread=?").run(id);
    db.prepare("DELETE FROM card_posts WHERE thread=?").run(id);
    (r.hub as any).prepareCardPosts = (threads: number[]) => r.readers.prepareCardPosts(threads);
    Object.defineProperty(r.store, "db", { configurable: true, value: new Proxy(db, { get(target, key) {
      if (key === "prepare") return (sql: string) => {
        if (/SELECT n FROM entries WHERE thread = \? AND kind = 'message' AND (card|options) IS NOT NULL/i.test(sql))
          throw new Error("the station scanned an unprepared card index");
        return target.prepare(sql);
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } }) });
    try {
      assert.deepEqual(await r.ask("POST", `/threads/${id}/messages`, { text: "no", quotes: [{ ts: "1.1", text: "choose" }] }),
        [409, { error: en("station.admin.updateClientForOption"), errorCode: { key: "station.admin.updateClientForOption" } }]);
    } finally { Object.defineProperty(r.store, "db", { configurable: true, value: db }); }
  } finally { await r.close(); }
});

test("a quoted card answered during old index preparation no longer blocks the person's message", async () => {
  const r = rig(), release = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  try {
    const id = r.store.openThread("ember", "CHAT", "quoted-old-card-answered", null, null).id;
    r.store.db.prepare("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,card,at) VALUES(?,1,'message','1.1','agent','worker','choose',?,1)")
      .run(id, JSON.stringify({ type: "options", options: [{ label: "no", action: "close" }] }));
    r.store.db.prepare("DELETE FROM card_post_scopes WHERE thread=?").run(id);
    r.store.db.prepare("DELETE FROM card_posts WHERE thread=?").run(id);
    (r.hub as any).prepareCardPosts = async (threads: number[]) => {
      started.resolve();
      await release.promise;
      await r.readers.prepareCardPosts(threads);
    };
    const send = r.ask("POST", `/threads/${id}/messages`, { text: "no", quotes: [{ ts: "1.1", text: "choose" }] });
    const waiting = await Promise.race([started.promise.then(() => true), send.then(() => false)]);
    assert.equal(waiting, true, "the request waits for old card preparation");
    r.store.db.prepare("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at) VALUES(?,2,'message','2.2','person','p','answer',2)").run(id);
    release.resolve();
    const [status] = await send;
    assert.equal(status, 200);
  } finally { release.resolve(); await r.close(); }
});

for (const index of ["entries_cards", "entries_options"]) {
  test(`a quoted old card is prepared when ${index} was removed`, async () => {
    const r = rig(), db = r.store.db;
    try {
      const id = r.store.openThread("ember", "CHAT", `quoted-card-${index}`, null, null).id;
      db.prepare("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,options,at) VALUES(?,1,'message','1.1','agent','worker','choose',?,1)")
        .run(id, JSON.stringify([{ label: "no", action: "close" }]));
      db.prepare("DELETE FROM card_post_scopes WHERE thread=?").run(id);
      db.prepare("DELETE FROM card_posts WHERE thread=?").run(id);
      db.exec(`DROP INDEX ${index}`);
      (r.hub as any).prepareCardPosts = (threads: number[]) => r.readers.prepareCardPosts(threads);
      assert.deepEqual(await r.ask("POST", `/threads/${id}/messages`, { text: "no", quotes: [{ ts: "1.1", text: "choose" }] }),
        [409, { error: en("station.admin.updateClientForOption"), errorCode: { key: "station.admin.updateClientForOption" } }]);
    } finally { await r.close(); }
  });
}

test("an old thread with no cards does not wait for card-post preparation", async () => {
  const r = rig();
  try {
    const id = r.store.openThread("ember", "CHAT", "old-without-cards", null, null).id;
    r.store.db.prepare("DELETE FROM card_post_scopes WHERE thread=?").run(id);
    (r.hub as any).prepareCardPosts = async () => { throw new Error("unneeded card preparation"); };
    const [status] = await r.ask("POST", `/threads/${id}/messages`, { text: "hello", quotes: [{ ts: "1.1", text: "earlier" }] });
    assert.equal(status, 200);
  } finally { await r.close(); }
});

test("a person can send without looking up a card when no quote names a message", async () => {
  const r = rig();
  try {
    for (const [i, quotes] of [undefined, [], [{ text: "earlier" }], "not an array"].entries()) {
      const id = r.store.openThread("ember", "CHAT", `without-card-quote-${i}`, null, null).id;
      r.store.insertMessage({ ...newMessage(id, "1.1", "agent", "worker", "choose"), card: { type: "text" } });
      const pending = r.store.pendingCardHeaderIfReady;
      try {
        r.store.pendingCardHeaderIfReady = () => { throw new Error("unneeded pending card lookup"); };
        const [status, sent] = await r.ask("POST", `/threads/${id}/messages`, { text: "hello", quotes });
        assert.equal(status, 200, JSON.stringify(sent));
        assert.equal(r.store.messagesBefore(id, null, 1)[0]?.n, sent.n);
      } finally { r.store.pendingCardHeaderIfReady = pending; }
      assert.equal(r.store.pendingCard(id), null, "the person's message still ends the card's wait");
    }
  } finally { await r.close(); }
});

test("archiving a session and a chat, and deleting a session", async () => {
  const r = rig();
  try {
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude" });
    const [status, summary] = await r.ask("POST", `/sessions/${made.key}/archive`);
    assert.equal(status, 200);
    assert.equal(summary.key, made.key);
    assert.equal(typeof summary.archivedAt, "number");
    assert.equal((await r.ask("DELETE", `/sessions/${made.key}/archive`))[1].archivedAt, null);
    assert.deepEqual(await r.ask("POST", "/sessions/nope/archive"), [404, { error: "unknown session nope", errorCode: { key: "station.refused.chat.gone" } }]);

    const own = r.store.openThreadOf("chat", "CHAT", "own-1", null, "ada@example.com", null);
    r.store.joinThread(own.id, made.key, "chat");
    const [hidden, view] = await r.ask("POST", `/threads/${own.id}/archive`);
    assert.equal(hidden, 200);
    assert.equal(typeof view.hiddenAt, "number");
    assert.equal(r.store.getSession(made.key)!.archivedAt, null, "a chat of its own goes alone");
    assert.equal((await r.ask("DELETE", `/threads/${own.id}/archive`))[1].hiddenAt, undefined);
    const [, home] = await r.ask("POST", `/threads/${made.thread.id}/archive`);
    assert.equal(home.id, made.thread.id);
    assert.notEqual(r.store.getSession(made.key)!.archivedAt, null, "a session's own chat goes with it");
    const slack = r.store.openThread("slack:T1", "C1", "1.1", null, null);
    assert.deepEqual(await r.ask("POST", `/threads/${slack.id}/archive`), [400, { error: `no still.fail chat ${slack.id}` }]);

    const workspace = r.store.getSession(made.key)!.workspace;
    assert.deepEqual(await r.ask("DELETE", `/sessions/${encodeURIComponent(made.key)}`), [200, { ok: true }]);
    assert.equal(r.store.getSession(made.key), null);
    assert.ok(!existsSync(workspace));
    assert.deepEqual(await r.ask("DELETE", "/sessions/nope"), [404, { error: "unknown session nope", errorCode: { key: "station.refused.chat.gone" } }]);
  } finally {
    await r.close();
  }
});

test("cancel retry addresses the notice and leaves a different retry alone", async () => {
  const r = rig();
  try {
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude" });
    const thread = made.thread.id;
    const [seq] = r.store.insertMessage(newMessage(thread, "2.0", "station", "station", "⚠️ capacity"));
    r.store.startTurn("retry", made.key, "input");
    r.store.setAbout("retry", [thread, seq, "2.0"]);
    r.store.endTurn("retry", "failed", "overloaded: at capacity", "waiting", 30);
    const path = `/sessions/${made.key}/cancel-retry`;
    assert.equal((await r.ask("POST", path, { thread, seq: 0 }))[0], 400);
    assert.deepEqual(await r.ask("POST", path, { thread, seq: seq + 1 }), [200, { ok: true }]);
    assert.equal(r.store.lastTurn(made.key)!.declared, "waiting");
    assert.deepEqual(await r.ask("POST", path, { thread, seq }), [200, { ok: true }]);
    assert.equal(r.store.lastTurn(made.key)!.outcome, "aborted");
  } finally {
    await r.close();
  }
});

test("retry takes up again the failed turn its notice is about, and only that notice's", async () => {
  const r = rig();
  try {
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude" });
    const thread = made.thread.id;
    const [seq] = r.store.insertMessage(newMessage(thread, "2.0", "station", "station", "⚠️ 与模型服务的连接中断，回复即可重试"));
    r.store.startTurn("lost", made.key, "input");
    r.store.setAbout("lost", [thread, seq, "2.0"]);
    r.store.endTurn("lost", "failed", "network: fetch failed", null, null);
    const path = `/sessions/${made.key}/retry`;
    assert.equal((await r.ask("POST", path, { thread, seq: 0 }))[0], 400);
    assert.deepEqual(await r.ask("POST", path, { thread, seq: seq + 1 }), [200, { ok: true }]);
    assert.equal(r.claude.count(), 0);
    assert.deepEqual(await r.ask("POST", path, { thread, seq }), [200, { ok: true }]);
    await until("it goes on", () => r.claude.count() === 1);
    assert.equal(r.store.lastTurn(made.key)!.kind, "resume");
  } finally {
    await r.close();
  }
});

test("a chat an app makes for its first message starts its runtime at once, one made otherwise does not", async () => {
  const r = rig();
  try {
    await r.ask("POST", "/sessions", { runtime: "claude" });
    await settle();
    assert.equal(r.claude.count(), 0);
    await r.ask("POST", "/sessions", { runtime: "claude", clientKey: "new:first-message" });
    await until("it starts", () => r.claude.count() === 1);
  } finally {
    await r.close();
  }
});

test("stopping, evicting, warming and changing a session", async () => {
  const r = rig();
  try {
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude" });
    assert.deepEqual(await r.ask("POST", "/sessions/nope/stop"), [500, { error: "unknown session nope" }]);
    assert.deepEqual(await r.ask("POST", "/sessions/nope/evict"), [200, { ok: true }]);
    assert.deepEqual(await r.ask("POST", "/sessions/nope/warm"), [404, { error: "unknown session nope", errorCode: { key: "station.refused.chat.gone" } }]);
    assert.deepEqual(await r.ask("POST", `/sessions/${made.key}/warm`), [202, { ok: true }]);
    await until("it warms", () => r.claude.count() === 1);
    assert.deepEqual(await r.ask("POST", `/sessions/${made.key}/evict`), [200, { ok: true }]);
    await until("it is evicted", () => r.claude.last().disposed);
    assert.deepEqual(await r.ask("POST", `/sessions/${made.key}/stop`), [200, { ok: true }]);
    // Its context by hand: refused, saying why, before there is one; what its runtime can do is in its summary.
    assert.deepEqual(await r.ask("POST", "/sessions/nope/compact"), [404, { error: "unknown session nope", errorCode: { key: "station.refused.chat.gone" } }]);
    r.store.setRuntimeSessionId(made.key, null);
    assert.deepEqual(await r.ask("POST", `/sessions/${made.key}/clear`), [409, { error: "暂无上下文" }]);
    assert.deepEqual((await r.ask("GET", `/sessions/${made.key}`))[1].session.contextActions, ["compact", "clear"]);

    assert.deepEqual(await r.ask("POST", `/sessions/${made.key}/settings`, { fast: "yes" }), [400, { error: en("station.admin.badFast"), errorCode: { key: "station.admin.badFast" } }]);
    // Kept to less context than its model's window, and back to all of it; none too small for its runtime.
    assert.deepEqual(await r.ask("POST", `/sessions/${made.key}/settings`, { context: 5000 }), [400, { error: en("station.session.badContext", { least: 100_000 }) }]);
    // (its process started without it: only a new one takes it)
    await r.ask("POST", `/sessions/${made.key}/warm`);
    await until("it warms again", () => r.claude.count() === 2 && !r.claude.last().disposed);
    assert.deepEqual((await r.ask("POST", `/sessions/${made.key}/settings`, { context: 300_000 }))[0], 200);
    await until("its process ends for it", () => r.claude.last().disposed);
    assert.equal(r.store.getSession(made.key)!.context, 300_000);
    assert.equal((await r.ask("GET", `/sessions/${made.key}`))[1].session.context, 300_000);
    await r.ask("POST", `/sessions/${made.key}/settings`, { context: null });
    assert.equal(r.store.getSession(made.key)!.context, null);
    assert.equal((await r.ask("GET", `/sessions/${made.key}`))[1].session.context, undefined);
    assert.equal((await r.ask("POST", "/sessions/nope/settings", { model: "opus" }))[0], 400);
    assert.deepEqual(await r.ask("POST", `/sessions/${made.key}/settings`, { model: "opus", profile: "cc" }), [200, { ok: true, profile: "cc" }]);
    const row = r.store.getSession(made.key)!;
    assert.deepEqual([row.model, row.profile, row.profilePinned], ["opus", "cc", true]);
    assert.deepEqual(await r.ask("POST", `/sessions/${made.key}/settings`, { profile: null }), [200, { ok: true, profile: "cc" }]);
    assert.equal(r.store.getSession(made.key)!.profilePinned, false);
    // Kept to it again, then given back to the station to pick again.
    await r.ask("POST", `/sessions/${made.key}/settings`, { profile: "cc" });
    assert.deepEqual(await r.ask("POST", `/sessions/${made.key}/settings`, { repick: true }), [200, { ok: true, profile: "cc" }]);
    assert.deepEqual([r.store.getSession(made.key)!.profile, r.store.getSession(made.key)!.profilePinned], ["cc", false]);
  } finally {
    await r.close();
  }
});

test("a chat's ended jobs cleared, a job stopped from the pages", async () => {
  const r = rig();
  try {
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude" });
    const work = r.store.getSession(made.key)!.workspace;
    const done = await r.jobs.start(made.key, "done", "true", work, null, false);
    // Never ends by itself: still running when it is stopped, however slow the machine.
    const live = await r.jobs.start(made.key, "watch", "tail -f /dev/null", work, null, false);
    await until("it ends", () => r.store.getJob(done.id)!.state === "exited");
    assert.deepEqual(await r.ask("DELETE", "/sessions/nope/jobs"), [404, { error: "unknown session nope", errorCode: { key: "station.refused.chat.gone" } }]);
    assert.deepEqual(await r.ask("DELETE", `/sessions/${made.key}/jobs`), [200, { removed: [done.id] }]);
    const [status, stopped] = await r.ask("POST", `/jobs/${live.id}/stop`);
    assert.equal(status, 200);
    assert.deepEqual([stopped.id, stopped.state, stopped.session], [live.id, "stopped", made.key]);
    assert.ok(Array.isArray(stopped.notices) && "outputAt" in stopped);
    assert.deepEqual(await r.ask("POST", "/jobs/nope/stop"), [500, { error: "no job nope" }]);
  } finally {
    await r.close();
  }
});

test("open jobs name their chats: the session's own, listed or archived", async () => {
  const r = rig();
  try {
    const [, listed] = await r.ask("POST", "/sessions", { runtime: "claude" });
    const [, gone] = await r.ask("POST", "/sessions", { runtime: "claude" });
    await r.ask("POST", `/sessions/${gone.key}/archive`);
    // (what archiving set going is done: its jobs from before ended, not those started after)
    await settle();
    // Never end by themselves: still running as they are listed, however slow the machine.
    const a = await r.jobs.start(listed.key, "watch", "tail -f /dev/null", r.store.getSession(listed.key)!.workspace, null, false);
    const b = await r.jobs.start(gone.key, "watch", "tail -f /dev/null", r.store.getSession(gone.key)!.workspace, null, false);
    const [status, open] = await r.ask("GET", "/jobs");
    assert.equal(status, 200);
    const chatOf = (id: string) => open.find((j: any) => j.id === id)?.chat;
    assert.deepEqual([chatOf(a.id)?.id, chatOf(a.id)?.archived], [listed.key, false]);
    assert.deepEqual([chatOf(b.id)?.id, chatOf(b.id)?.archived], [gone.key, true]);
    // For a device that names them from the sidebar it holds: the jobs alone, no chat made for them.
    const [, alone] = await r.ask("GET", "/jobs", undefined, [["chats", "0"]]);
    assert.deepEqual(alone.map((j: any) => [j.id, "chat" in j]).sort(), [[a.id, false], [b.id, false]].sort());
    await r.ask("POST", `/jobs/${a.id}/stop`);
    await r.ask("POST", `/jobs/${b.id}/stop`);
  } finally {
    await r.close();
  }
});

test("where a session's transcript is: none before its runtime writes it, then the file in its profile's home", async () => {
  const r = rig();
  try {
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude", title: "a" });
    const url = `/sessions/${encodeURIComponent(made.key)}/transcript`;
    assert.deepEqual(await r.ask("GET", url), [200, { path: null }]);
    const id = "11111111-aaaa-bbbb-cccc-000000000002";
    r.store.setRuntimeSessionId(made.key, id);
    assert.deepEqual(await r.ask("GET", url), [200, { path: null }], "begun, but nothing written yet");
    // Its profile's home as the reads find it: in the station's config.json.
    writeFileSync(join(r.data, "config.json"), JSON.stringify({ profiles: [{ id: "cc", runtime: "claude", home: "homes/cc" }] }));
    const dir = join(r.data, "homes", "cc", "projects", "-project");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.jsonl`), "");
    assert.deepEqual(await r.ask("GET", url), [200, { path: join(dir, `${id}.jsonl`) }]);
  } finally {
    await r.close();
  }
});

test("going on with one of the machine's own sessions", async () => {
  const r = rig();
  const home = process.env.HOME;
  try {
    process.env.HOME = join(r.data, "home");
    const project = join(r.data, "project");
    const dir = join(r.data, "home", ".claude", "projects", "-project");
    mkdirSync(project, { recursive: true });
    mkdirSync(dir, { recursive: true });
    const id = "11111111-aaaa-bbbb-cccc-000000000001";
    const records = [
      { type: "user", cwd: project, timestamp: "2026-09-01T00:00:02.000Z", message: { content: "fix the build" } },
      { type: "assistant", cwd: project, timestamp: "2026-09-01T00:00:06.000Z", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Fixed." }] } },
    ];
    writeFileSync(join(dir, `${id}.jsonl`), records.map((x) => JSON.stringify(x)).join("\n") + "\n");
    assert.deepEqual(await r.ask("POST", "/machine-sessions", { runtime: "x", id }), [400, { error: en("station.admin.badRuntime"), errorCode: { key: "station.admin.badRuntime" } }]);
    assert.deepEqual(await r.ask("POST", "/machine-sessions", { runtime: "claude", id: "nope" }), [404, { error: en("station.admin.noLocalSession", { id: "nope" }), errorCode: { key: "station.admin.noLocalSession", args: { id: "nope" } } }]);
    const [status, made] = await r.ask("POST", "/machine-sessions", { runtime: "claude", id });
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(made), ["key", "thread"]);
    const row = r.store.getSession(made.key)!;
    assert.deepEqual([row.runtimeSessionId, row.cwd, row.title], [id, project, "fix the build"]);
    // Asked again: the session already going on with it.
    assert.equal((await r.ask("POST", "/machine-sessions", { runtime: "claude", id }))[1].key, made.key);
    // Listed with it, by the index of runtime sessions alone.
    const [, listed] = await r.ask("GET", "/machine-sessions");
    assert.equal(listed.sessions.find((x: any) => x.id === id)?.session, made.key);
  } finally {
    process.env.HOME = home;
    await r.close();
  }
});

test("without the agents' side: the hub's routes answer that the station is starting", async () => {
  const r = rig(false);
  try {
    assert.deepEqual(await r.ask("POST", "/sessions", { runtime: "claude" }), [503, { error: "station starting", errorCode: { key: "station.refused.station.starting" } }]);
    assert.deepEqual(await r.ask("POST", "/jobs/x/stop"), [503, { error: "station starting", errorCode: { key: "station.refused.station.starting" } }]);
  } finally {
    await r.close();
  }
});

test("a file a message names by its path: its peek and the file whole, only within the session's own directories", async () => {
  const r = rig();
  try {
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude" });
    const key = encodeURIComponent(made.key);
    const workspace = r.store.getSession(made.key)!.workspace;
    mkdirSync(join(workspace, "src"), { recursive: true });
    writeFileSync(join(workspace, "src", "a.ts"), Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n"));
    writeFileSync(join(workspace, "bin.dat"), Buffer.from([1, 0, 2]));
    const peek = (path: string, line?: string) => r.ask("GET", `/sessions/${key}/peek`, undefined, [["path", path], ...(line ? [["line", line] as [string, string]] : [])]);
    // Relative to its working directory, and absolute; lines around the one named.
    const [status, a] = await peek("src/a.ts", "20");
    assert.equal(status, 200);
    assert.deepEqual([a.kind, a.name, a.lines.start, a.lines.at, a.lines.text[0], a.lines.text.length], ["text", "a.ts", 17, 20, "line 17", 12]);
    assert.equal((await peek(join(workspace, "src", "a.ts")))[1].lines.start, 1);
    assert.deepEqual((await peek("src"))[1].entries, ["a.ts"]);
    assert.equal((await peek("bin.dat"))[1].kind, "binary");
    // The agents' home too: their skills and memory.
    const skill = join(r.data, "agent", "skills", "x", "SKILL.md");
    mkdirSync(dirname(skill), { recursive: true });
    writeFileSync(skill, "---\nname: x\n---\n");
    assert.deepEqual((await peek(skill))[1].lines.text[1], "name: x");
    // A path from inside a repository of its workspace, as agents write one: the file whose path ends with it.
    const repo = join(workspace, "cue");
    mkdirSync(join(repo, "apps", "x", "lib", "ifc"), { recursive: true });
    writeFileSync(join(repo, "apps", "x", "lib", "ifc", "destination.ex"), "defmodule D do\nend\n");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "add", "."]);
    const [found, d] = await peek("x/lib/ifc/destination.ex");
    assert.deepEqual([found, d.lines?.text[0]], [200, "defmodule D do"]);
    assert.equal((await peek("y/ifc/destination.ex"))[0], 404);
    // A directory of it, as the file's is named; a path shortened in the middle (`...`, `…`), any directories there.
    for (const dir of ["x/lib/ifc", "apps/x/lib/ifc/", "lib"]) assert.deepEqual((await peek(dir))[1].entries, dir === "lib" ? ["ifc/"] : ["destination.ex"], dir);
    for (const short of ["apps/.../ifc/destination.ex", "apps/…/destination.ex", ".../lib/ifc"]) assert.equal((await peek(short))[0], 200, short);
    assert.equal((await peek("apps/.../y/destination.ex"))[0], 404);
    // Untracked new files added inside the repository after its git listing is cached are still found immediately.
    writeFileSync(join(repo, "apps", "x", "lib", "ifc", "new_untracked.ex"), "defmodule NewUntracked do\nend\n");
    const [foundNew, dNew] = await peek("x/lib/ifc/new_untracked.ex");
    assert.deepEqual([foundNew, dNew.lines?.text[0]], [200, "defmodule NewUntracked do"]);
    const [foundNewDirect, dNewDirect] = await peek("apps/x/lib/ifc/new_untracked.ex");
    assert.deepEqual([foundNewDirect, dNewDirect.lines?.text[0]], [200, "defmodule NewUntracked do"]);
    // Else one of the station's clones (<data>/repos), as agents read them without a worktree: the one fetched last.
    for (const [name, age] of [["old", 3600], ["new", 0]] as const) {
      const clone = join(r.data, "repos", name);
      mkdirSync(join(clone, "web", "src"), { recursive: true });
      writeFileSync(join(clone, "web", "src", "Peeks.tsx"), `// ${name}\n`);
      execFileSync("git", ["init", "-q", clone]);
      execFileSync("git", ["-C", clone, "add", "."]);
      writeFileSync(join(clone, ".git", "FETCH_HEAD"), "");
      for (const f of ["FETCH_HEAD", "HEAD", "index"]) utimesSync(join(clone, ".git", f), new Date(Date.now() - age * 1000), new Date(Date.now() - age * 1000));
    }
    const [cloned, c] = await peek("web/src/Peeks.tsx");
    assert.deepEqual([cloned, c.path, c.lines?.text[0]], [200, realpathSync(join(r.data, "repos", "new", "web", "src", "Peeks.tsx")), "// new"]);
    // Nothing outside, however named; nothing that is not there.
    assert.deepEqual(await peek("../../../../stillfail.db"), [403, { error: "station.files.outside", errorCode: { key: "station.files.outside" } }]);
    // A file there is, outside: Windows has its own.
    const outside = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "win.ini") : "/etc/hosts";
    assert.deepEqual(await peek(outside), [403, { error: "station.files.outside", errorCode: { key: "station.files.outside" } }]);
    assert.deepEqual(await peek("src/nope.ts"), [404, { error: "station.files.notFound", errorCode: { key: "station.files.notFound" } }]);
    const [, whole] = await r.ask("GET", `/sessions/${key}/open`, undefined, [["path", "src/a.ts"]]);
    assert.equal(Buffer.from(whole.bytes, "base64").toString("utf8").split("\n").length, 40);
    assert.equal(whole.name, "a.ts");
    // Its version said beside its bytes; asked again with that version, nothing but that it is the same (whole or a
    // part); changed since, read as before.
    const raw = await r.answer("GET", `/sessions/${key}/open`, [["path", "src/a.ts"], ["raw", "1"]]);
    const mtime = raw.headers["stillfail-mtime"]!;
    const size = Buffer.from(whole.bytes, "base64").length;
    assert.equal(raw.status, 200);
    assert.ok(Number(mtime) > 0, mtime);
    for (const more of [[], [["offset", "0"], ["length", "4"]]] as [string, string][][]) {
      const same = await r.answer("GET", `/sessions/${key}/open`, [["path", "src/a.ts"], ["raw", "1"], ["have", `${mtime}:${size}`], ...more]);
      assert.deepEqual([same.status, (same.body as Buffer).length, same.headers["stillfail-total"], same.headers["stillfail-mtime"]], [304, 0, String(size), mtime]);
    }
    const changed = await r.answer("GET", `/sessions/${key}/open`, [["path", "src/a.ts"], ["raw", "1"], ["have", `${mtime}:${size - 1}`]]);
    assert.deepEqual([changed.status, (changed.body as Buffer).length], [200, size]);
  } finally {
    await r.close();
  }
});

test("a row's digest is the core's, whatever the order of its fields", () => {
  // The values client/core-ts/test/station-flows.test.ts takes: the core makes the same digests.
  const v = { b: [1, "x", null, true, { z: 2, y: [] }], a: { d: 1.5, c: '中文 \u2028 "q"' }, e: -0 };
  const w = { e: 0, a: { c: '中文 \u2028 "q"', d: 1.5 }, b: [1, "x", null, true, { y: [], z: 2 }] };
  assert.deepEqual([digest(v), digest(w), digest({ k: 1 }), digest({ k: 2 })], ["txw0i07ix8", "txw0i07ix8", "1x451bsuzqf", "1jui8glvs7p"]);
});

test("a list read as what changed of it: its order, and the rows the client does not hold as they are", async () => {
  const r = rig();
  try {
    const made: any[] = [];
    for (const title of ["a", "b", "c"]) made.push((await r.ask("POST", "/sessions", { runtime: "claude", title }))[1]);
    const lists: [string, string, [string, string][]][] = [["chats", "id", []], ["chats", "id", [["archived", "1"]]], ["threads", "id", []], ["sessions", "key", []]];
    const read = async () => Promise.all(lists.map(async ([list, , query]) => (await r.ask("GET", `/${list}`, undefined, query))[1] as any[]));
    // Held as read, each row's fields in another order.
    const heldOf = (rows: any[], id: string) => Object.fromEntries(rows.map((x) => [String(x[id]), digest(Object.fromEntries(Object.entries(x).reverse()))]));
    const before = await read();
    for (const [i, [list, id, query]] of lists.entries()) {
      assert.deepEqual(await r.ask("POST", `/changed/${list}`, { held: heldOf(before[i]!, id) }, query), [200, { order: before[i]!.map((x) => x[id]), rows: [] }], list);
      assert.deepEqual(await r.ask("POST", `/changed/${list}`, { held: {} }, query), [200, { order: before[i]!.map((x) => x[id]), rows: before[i] }], list);
    }
    // a renamed, b archived, c as it was.
    assert.equal((await r.ask("PUT", `/threads/${made[0].thread.id}/title`, { title: "renamed" }))[0], 200);
    assert.equal((await r.ask("POST", `/sessions/${made[1].key}/archive`))[0], 200);
    const now = await read();
    for (const [i, [list, id, query]] of lists.entries()) {
      const was = new Map(before[i]!.map((x) => [String(x[id]), x]));
      const [status, changed] = await r.ask("POST", `/changed/${list}`, { held: heldOf(before[i]!, id) }, query);
      assert.equal(status, 200);
      assert.deepEqual(changed.order, now[i]!.map((x) => x[id]), list);
      assert.deepEqual(changed.rows, now[i]!.filter((x) => !isDeepStrictEqual(was.get(String(x[id])), x)), list);
    }
    const [, chats] = await r.ask("POST", "/changed/chats", { held: heldOf(before[0]!, "id") });
    assert.deepEqual([[...chats.order].sort(), chats.rows.map((x: any) => x.id)], [[made[0].key, made[2].key].sort(), [made[0].key]], "c held as it is: not sent");
    assert.deepEqual(await r.ask("POST", "/changed/chats", { held: [] }), [400, { error: "held: each held row's digest by its id", errorCode: { key: "station.refused.badRequest", args: { status: 400 } } }]);
    assert.deepEqual(await r.ask("POST", "/changed/chats", "{"), [400, { error: "held: each held row's digest by its id", errorCode: { key: "station.refused.badRequest", args: { status: 400 } } }]);
  } finally {
    await r.close();
  }
});

test("several reads in one: each answered as its GET is, in their order, only the reads of a history", async () => {
  const r = rig();
  try {
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude", title: "a" });
    const id = made.thread.id;
    r.store.insertMessage(newMessage(id, "1.2", "person", "a@x", "hi"));
    const key = encodeURIComponent(made.key);
    const gets = [`/threads/${id}/entries?limit=50`, `/threads/${id}`, `/sessions/${key}`, `/sessions/${key}/timeline?before=1000000000000000&limit=200&brief=1`, "/threads/999/entries?after=0", "/usage?from=0", "/events", `/sessions/${key}/files?name=x`];
    const [status, batch] = await r.ask("POST", "/batch", { gets });
    assert.equal(status, 200);
    assert.equal(batch.answers.length, gets.length);
    for (const [i, get] of gets.slice(0, 5).entries()) {
      const [path, query] = get.split("?");
      const [s, body] = await r.ask("GET", path!, undefined, [...new URLSearchParams(query ?? "")]);
      assert.deepEqual(batch.answers[i], { status: s, body }, get);
    }
    assert.equal(batch.answers[4].status, 404);
    for (const [i, get] of gets.slice(5).entries()) assert.deepEqual(batch.answers[5 + i], { status: 400, body: { error: `not read in a batch: ${get.split("?")[0]}`, errorCode: { key: "station.refused.badRequest", args: { status: 400 } } } });
    assert.deepEqual(await r.ask("POST", "/batch", { gets: Array.from({ length: 65 }, () => `/threads/${id}`) }), [400, { error: "gets: at most 64 paths to read", errorCode: { key: "station.refused.badRequest", args: { status: 400 } } }]);
    assert.deepEqual(await r.ask("POST", "/batch", "{"), [400, { error: "gets: at most 64 paths to read", errorCode: { key: "station.refused.badRequest", args: { status: 400 } } }]);
  } finally {
    await r.close();
  }
});

test("a session at work: the station follows it, its summary says how long its transcript is, and what comes after a point is read in brief", async () => {
  const r = rig();
  try {
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude", title: "a" });
    const key = made.key;
    // Where Claude Code writes a session it runs: the project of its working directory (the live view looks there alone).
    const dir = join(r.data, "homes", "cc", "projects", claudeProject(r.store.getSession(key)!.workspace));
    mkdirSync(dir, { recursive: true });
    const said = (text: string, id: string) => `${JSON.stringify({ type: "assistant", timestamp: "2026-10-24T00:00:00Z", message: { id, content: [{ type: "text", text }] } })}\n`;
    writeFileSync(join(dir, "rs1.jsonl"), ["one", "two", "three", "four", "five"].map((t, i) => said(t, `m${i}`)).join(""));
    r.store.ranIn(key, "rs1", "cc");
    r.store.setRuntimeSessionId(key, "rs1");
    // Where the reads find its profile's home.
    writeFileSync(join(r.data, "config.json"), JSON.stringify({ profiles: [{ id: "cc", runtime: "claude", home: join(r.data, "homes", "cc") }] }));
    const summary = async () => (await r.ask("GET", `/sessions/${encodeURIComponent(key)}`))[1].session;
    assert.equal((await summary()).transcriptLength, undefined, "not read at work yet: not said");
    // At work: followed, read, its length kept where its summary reads it.
    r.store.setRunning(key, true);
    // Read off the main thread, the live view's program saying it follows it: once it is.
    await r.hub.live.idle();
    assert.deepEqual(r.hub.live.held(), [key]);
    assert.equal((await summary()).transcriptLength, 5);
    const timeline = async (query: [string, string][]) => (await r.ask("GET", `/sessions/${encodeURIComponent(key)}/timeline`, undefined, query))[1];
    const texts = (t: any) => [t.start, t.entries.map((e: any) => e.text), t.end];
    assert.deepEqual(texts(await timeline([["after", "1"], ["limit", "2"], ["brief", "1"]])), [2, ["three", "four"], 5]);
    assert.deepEqual(texts(await timeline([["after", "4"], ["brief", "1"]])), [5, [], 5]);
    assert.deepEqual(texts(await timeline([["before", "1000000000000000"], ["limit", "2"], ["brief", "1"]])), [3, ["four", "five"], 5]);
    assert.deepEqual(texts(await timeline([["from", "0"], ["to", "1"], ["brief", "1"]])), [0, ["one", "two"], 5]);
  } finally {
    await r.close();
  }
});

test("a session's summary says what its calls used as the usage counter recorded them, so a device knows it of one at rest", async () => {
  const r = rig();
  const counter = new UsageCounter({ store: r.store, config: () => ({ dataDir: r.data, profiles: [{ home: join(r.data, "homes", "cc") }] }) });
  const stop = keepCounted(r.store, r.hub.live, counter);
  try {
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude", title: "a" });
    const key = made.key;
    const dir = join(r.data, "homes", "cc", "projects", claudeProject(r.store.getSession(key)!.workspace));
    mkdirSync(dir, { recursive: true });
    const said = (id: string, input: number) =>
      `${JSON.stringify({ type: "assistant", timestamp: new Date(r.store.now() + 1000).toISOString(), message: { id, model: "claude-opus-5-5", content: [{ type: "text", text: id }], usage: { input_tokens: input, cache_read_input_tokens: 100, output_tokens: 7 } } })}\n`;
    writeFileSync(join(dir, "rs1.jsonl"), said("m1", 1) + said("m2", 2));
    r.store.ranIn(key, "rs1", "cc");
    r.store.setRuntimeSessionId(key, "rs1");
    const summary = async () => (await r.ask("GET", `/sessions/${encodeURIComponent(key)}`))[1].session;
    assert.equal((await summary()).usage, undefined, "no call read yet: not said");
    r.store.startTurn("usage-summary-turn", key, "input");
    r.store.endTurn("usage-summary-turn", "completed", null, null, null);
    await counter.read();
    const usage = (await summary()).usage;
    assert.deepEqual([usage.modelCalls, usage.inputTokens, usage.cachedTokens, usage.outputTokens, usage.contextTokens, usage.model], [2, 203, 200, 14, 102, "claude-opus-5-5"]);
    assert.ok(usage.cost > 0, "and what it would cost, as the usage page has it");
    // At work: what it writes is read for it alone, and its summary says it.
    r.store.setRunning(key, true);
    appendFileSync(join(dir, "rs1.jsonl"), said("m3", 3));
    await counter.read(new Set([key]));
    const working = (await summary()).usage;
    assert.deepEqual([working.modelCalls, working.contextTokens], [3, 103]);
    r.store.setRunning(key, false);
    const listed = (await r.ask("GET", "/sessions"))[1].find((s: any) => s.key === key);
    assert.deepEqual(listed.usage, working, "the list says it as the session does");
  } finally {
    stop();
    await counter.stop();
    await r.close();
  }
});

test("a saved summary is left alone on startup and updated when its usage changes", async () => {
  const r = rig();
  const counter = new UsageCounter({ store: r.store, config: () => ({ dataDir: r.data, profiles: [{ home: join(r.data, "homes", "cc") }] }) });
  let stop = keepCounted(r.store, r.hub.live, counter);
  try {
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude", title: "a" });
    const key = made.key;
    const dir = join(r.data, "homes", "cc", "projects", claudeProject(r.store.getSession(key)!.workspace));
    mkdirSync(dir, { recursive: true });
    const usage = { input_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 80_000, cache_creation: { ephemeral_1h_input_tokens: 80_000 }, output_tokens: 7 };
    writeFileSync(join(dir, "rs1.jsonl"), `${JSON.stringify({ type: "assistant", timestamp: new Date(r.store.now() + 1000).toISOString(), message: { id: "m1", model: "claude-opus-5-5", content: [], usage } })}\n`);
    r.store.ranIn(key, "rs1", "cc");
    r.store.setRuntimeSessionId(key, "rs1");
    r.store.startTurn("saved-usage-turn", key, "input");
    r.store.endTurn("saved-usage-turn", "completed", null, null, null);
    await counter.read();
    const now = r.store.sessionUsage(key);
    assert.equal(now.cacheMs, 3_600_000);
    // As a station from before kept it: without when its cache is over.
    const { cacheMs: _, lastCallAt: __, rereadCost: ___, ...before } = now;
    r.store.setSessionUsage(key, before, true);
    stop();
    const told: string[] = [];
    const unsubscribe = r.store.subscribe((c) => {
      if (c.type === "session") told.push(c.key);
    });
    stop = keepCounted(r.store, r.hub.live, counter);
    assert.deepEqual(r.store.sessionUsage(key), before, "starting does not rewrite old summaries");
    assert.equal(told.length, 0, "starting does not tell an unchanged summary");
    r.store.usageChanged([key]);
    unsubscribe();
    assert.deepEqual(r.store.sessionUsage(key), now, "a later usage change updates the summary");
    assert.deepEqual(told, [key], "the updated summary is told");
    told.length = 0;
    stop();
    const again = r.store.subscribe((c) => {
      if (c.type === "session") told.push(c.key);
    });
    stop = keepCounted(r.store, r.hub.live, counter);
    again();
    assert.deepEqual(told, [], "the same again: nothing told");
  } finally {
    stop();
    await counter.stop();
    await r.close();
  }
});

test("the sidebar items a change can touch are read as the whole sidebar has them, and only they", async () => {
  const r = rig();
  try {
    const made: any[] = [];
    for (const title of ["a", "b", "c"]) made.push((await r.ask("POST", "/sessions", { runtime: "claude", title }))[1]);
    // b brought into a's chat: a's item has both; c alone.
    assert.equal((await r.ask("POST", `/threads/${made[0].thread.id}/sessions`, { session: made[1].key }))[0], 200);
    r.store.insertMessage(newMessage(made[0].thread.id, "1.2", "person", "a@x", "hi"));
    r.store.setPin(viewer.email, made[0].key, true);
    r.store.setPin(viewer.email, made[2].key, true);
    const store = openStore(r.data);
    const whole = chats(store, viewer, false);
    const byId = new Map(whole.map((row: any) => [String(row.id), row]));
    // Unrelated histories must not be read every time one row changes. Count actual rows returned to the reader,
    // rather than timing it: the result must stay bounded even when these pages are cold on disk.
    const mark = r.store.db.prepare("INSERT INTO dismissed VALUES (?, ?, 1, ?)");
    const keep = r.store.db.prepare("INSERT INTO kept_chats VALUES (?, ?)");
    const closeCard = r.store.db.prepare("INSERT INTO closed_cards VALUES (?, 1, ?, ?)");
    const pin = r.store.db.prepare("INSERT INTO pins VALUES (?, ?, ?)");
    for (let i = 0; i < 500; i++) {
      const thread = 100_000 + i;
      mark.run(viewer.email, thread, Date.now());
      keep.run(viewer.email, thread);
      closeCard.run(thread, viewer.email, Date.now());
      pin.run(viewer.email, `unrelated-${i}`, i);
    }
    let unrelated = 0;
    const db = store.db;
    store.db = new Proxy(db, {
      get(target, property) {
        if (property === "prepare") return (sql: string) => {
          const statement = target.prepare(sql);
          return new Proxy(statement, {
            get(query, method) {
              if (method === "all") return (...args: any[]) => {
                const result = query.all(...args);
                if (/\bFROM (dismissed|kept_chats|closed_cards)\b/i.test(sql)) unrelated += result.filter((row) => Number(row.thread) >= 100_000).length;
                if (/\bFROM pins\b/i.test(sql)) unrelated += result.filter((row) => String(row.session).startsWith("unrelated-")).length;
                return result;
              };
              const value = Reflect.get(query, method, query);
              return typeof value === "function" ? value.bind(query) : value;
            },
          });
        };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    for (const [sessions, threads] of [[[made[1].key], []], [[], [made[0].thread.id]], [[made[2].key], []]] as [string[], number[]][]) {
      const some = chatRows(store, viewer, sessions, threads);
      assert.ok(some.rows.length > 0 && some.rows.length < whole.length, JSON.stringify(some.scope));
      for (const row of some.rows) assert.deepEqual(row, byId.get(String(row.id)));
      for (const row of some.rows) assert.ok(some.scope.includes(String(row.id)));
    }
    const marks = chatMarks(store, viewer, { sessions: [made[0].key], threads: [made[0].thread.id] });
    assert.deepEqual(Object.keys(marks.pins), [made[0].key]);
    assert.equal(unrelated, 0, "a scoped update did not read marks, pins or answers of unrelated chats");
    store.db.close();
  } finally {
    await r.close();
  }
});

test("sidebar answers read only chats that can have a card answer", async () => {
  const r = rig();
  try {
    const quiet = (await r.ask("POST", "/sessions", { runtime: "claude", title: "No cards" }))[1] as any;
    const asked = (await r.ask("POST", "/sessions", { runtime: "claude", title: "A card" }))[1] as any;
    for (let i = 0; i < 40; i++) r.store.insertMessage(newMessage(quiet.thread.id, `quiet-${i}`, "person", viewer.email, `message ${i}`));
    r.store.insertMessage({ ...newMessage(asked.thread.id, "card", "agent", asked.key, "Choose"), card: { type: "options", options: [{ label: "Yes" }] } });
    r.store.insertMessage(newMessage(asked.thread.id, "answer", "person", viewer.email, "Yes"));
    const store = openStore(r.data);
    let quietMessages = 0;
    const db = store.db;
    store.db = new Proxy(db, {
      get(target, property) {
        if (property === "prepare") return (sql: string) => {
          const statement = target.prepare(sql);
          return new Proxy(statement, {
            get(query, method) {
              if (method === "all") return (...args: any[]) => {
                const rows = query.all(...args);
                if (/SELECT thread, n FROM entries WHERE (?:thread = \? AND )?author_kind = 'person' AND kind = 'message' AND at >= \?/i.test(sql))
                  quietMessages += rows.filter((row) => Number(row.thread) === quiet.thread.id).length;
                return rows;
              };
              const value = Reflect.get(query, method, query);
              return typeof value === "function" ? value.bind(query) : value;
            },
          });
        };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const whole = chats(store, viewer, false);
    const scoped = chatRows(store, viewer, [quiet.key], []);
    assert.deepEqual(scoped.rows, whole.filter((row: any) => row.id === quiet.key));
    assert.equal(whole.find((row: any) => row.id === asked.key).answered.length, 1);
    assert.equal(quietMessages, 0, "neither a full nor a scoped sidebar reads people’s messages from a chat with no cards");
    store.db.close();
  } finally { await r.close(); }
});

test("GET /chats?archived=1&session=<key> reads a single archived row without changing default GET /chats?session=<key>", async () => {
  const r = rig();
  try {
    const made = (await r.ask("POST", "/sessions", { runtime: "claude", title: "Archived Peek Target" }))[1] as any;
    r.store.insertMessage(newMessage(made.thread.id, "m1", "person", viewer.email, "Final archived note"));
    await r.ask("POST", `/sessions/${encodeURIComponent(made.key)}/archive`, {});
    const [activeStatus, activeBody] = await r.ask("GET", "/chats", undefined, [["session", made.key]]);
    assert.equal(activeStatus, 200);
    assert.deepEqual((activeBody as any).rows, []);
    const [archivedStatus, archivedBody] = await r.ask("GET", "/chats", undefined, [["archived", "1"], ["session", made.key]]);
    assert.equal(archivedStatus, 200);
    const rows = (archivedBody as any).rows as any[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, made.key);
    assert.equal(rows[0].thread, made.thread.id);
    assert.ok(rows[0].archived);
    assert.equal(rows[0].last?.text, "Final archived note");
    assert.ok(typeof rows[0].lastActiveAt === "number");
    const [byThreadStatus, byThreadBody] = await r.ask("GET", "/chats", undefined, [["archived", "1"], ["thread", String(made.thread.id)]]);
    assert.equal(byThreadStatus, 200);
    assert.equal((byThreadBody as any).rows.length, 1);
    assert.equal((byThreadBody as any).rows[0].id, made.key);
  } finally { await r.close(); }
});

test("the cards answered in some chats are those the whole station's say, read by their cards", async () => {
  const r = rig();
  try {
    const made = (await r.ask("POST", "/sessions", { runtime: "claude", title: "Cards" }))[1] as any;
    const id = made.thread.id;
    const card = (ts: string, text: string) => ({ ...newMessage(id, ts, "agent", made.key, text), card: { type: "options", options: [{ label: "Yes" }] } });
    // Said before any card; a card answered, then said more; a card followed by another before anyone answered; that
    // one answered; a card no one answered yet.
    r.store.insertMessage(newMessage(id, "p0", "person", viewer.email, "hi"));
    r.store.insertMessage(card("c1", "One?"));
    r.store.insertMessage(newMessage(id, "p1", "person", viewer.email, "Yes"));
    r.store.insertMessage(newMessage(id, "p2", "person", viewer.email, "and more"));
    r.store.insertMessage(card("c2", "Two?"));
    r.store.insertMessage(card("c3", "Three?"));
    r.store.insertMessage(newMessage(id, "p3", "person", viewer.email, "Three it is"));
    r.store.insertMessage(card("c4", "Four?"));
    const store = openStore(r.data);
    const said = (a: any[]) => a.filter((x) => x.answer !== null && x.question.thread === id).map((x) => [x.question.text, x.answer.text]);
    const whole = referenceAnswersSince(r.store, 0);
    const scoped = answersSince(store, 0, [id]);
    assert.deepEqual(said(scoped), [["One?", "Yes"], ["Three?", "Three it is"]]);
    assert.deepEqual(said(scoped), said(whole));
    store.db.close();
  } finally { await r.close(); }
});

test("a job's chat named from the sidebar's items as they are, none of their messages, cards or marks read for it", async () => {
  const r = rig();
  try {
    const a = (await r.ask("POST", "/sessions", { runtime: "claude", title: "Deploy" }))[1] as any;
    const b = (await r.ask("POST", "/sessions", { runtime: "claude" }))[1] as any;
    r.store.insertMessage(newMessage(b.thread.id, "1.1", "person", viewer.email, "what do we do first"));
    r.store.insertMessage({ ...newMessage(a.thread.id, "card", "agent", a.key, "Choose"), card: { type: "options", options: [{ label: "Yes" }] } });
    const store = openStore(r.data);
    const look = (rows: any[]) => rows.map((row) => [row.id, row.title, row.agents.map((x: any) => x.key)]);
    const full = chats(store, viewer, false);
    const named = chats(store, viewer, false, null, true);
    assert.deepEqual(look(named), look(full));
    assert.ok(full.some((row: any) => row.card !== undefined) && named.every((row: any) => row.card === undefined && row.last === null), "nothing else read for them");
    store.db.close();
  } finally { await r.close(); }
});

test("a device makes the sidebar from the shared list and marks as the station makes it", async () => {
  // The station made every row again for every viewer at every change, 3 to 10 s each on a station (2026-11-03): a device
  // makes it from the shared list and viewer marks (client/core-ts/src/station/rows-made.ts), by the same rules.
  const r = rig();
  try {
    const made: any[] = [];
    for (const title of ["a", "b", "c", "d"]) made.push((await r.ask("POST", "/sessions", { runtime: "claude", title }))[1]);
    // b brought into a's chat; said in it, a card waiting there; c's chat pinned and kept; d's from a Slack thread.
    assert.equal((await r.ask("POST", `/threads/${made[0].thread.id}/sessions`, { session: made[1].key }))[0], 200);
    r.store.insertMessage(newMessage(made[0].thread.id, "1.2", "person", "a@x", "  看一下 "));
    r.store.insertMessage({ ...newMessage(made[0].thread.id, "1.3", "agent", made[0].key, "选一个"), card: { type: "options", options: [{ label: "好" }] } } as any);
    r.store.insertMessage(newMessage(made[2].thread.id, "2.1", "agent", made[2].key, "做完了"));
    r.store.setPin("a@x", made[2].key, true);
    r.store.keepChat("a@x", made[2].thread.id);
    const slack = r.store.openThread("slack:T1", "C1", "9.1", null, "slack:cs:U1");
    r.store.joinThread(slack.id, made[3].key, "cs");
    r.store.insertMessage(newMessage(slack.id, "9.1", "person", "U1", "从 Slack 来的"));
    r.store.suggestArchive(made[2].key, made[2].thread.id, r.store.lastEntry(made[2].thread.id));
    const station = (await r.ask("GET", "/chats"))[1];
    const shared = (await r.ask("GET", "/chats", undefined, [["shared", "1"]]))[1];
    const [status, answer] = await r.ask("GET", "/chats", undefined, [["marks", "1"]]);
    assert.equal(status, 200);
    const marks = marksOf(answer);
    assert.ok(marks !== null, JSON.stringify(answer));
    const words = { untitled: tr("en", "station.chat.untitled"), directMessage: tr("en", "station.chat.directMessage"), quotedOnly: tr("en", "station.chat.quotedOnly") };
    const device = rowsShared(shared, new OwnHeld(marks!, viewer.email), viewer.email, words);
    const byId = (rows: any[]) => Object.fromEntries(rows.map((row) => [String(row.id), row]));
    // (the station's rows leave their words to the client, which says them as it takes them: core-ts data.ts `inWords`)
    assert.deepEqual(byId(device), byId(station.map((row: any) => worded(row, words))));
    assert.ok(station.some((row: any) => row.card) && station.some((row: any) => row.pinned !== null) && station.length >= 3, "the cases looked at");
    // Of some chats alone: what they are now, the rest as held.
    const [, some] = await r.ask("GET", "/chats", undefined, [["marks", "1"], ["thread", String(made[0].thread.id)], ["session", made[0].key]]);
    assert.deepEqual(Object.keys(some.card), [String(made[0].thread.id)]);
    const [, pinnedSome] = await r.ask("GET", "/chats", undefined, [["marks", "1"], ["thread", String(made[2].thread.id)], ["session", made[2].key]]);
    assert.deepEqual(Object.keys(marksOf(pinnedSome)!.pins), [made[2].key]);
    assert.deepEqual(marksOf(pinnedSome)!.kept, [made[2].thread.id]);
  } finally {
    await r.close();
  }
});

test("a catch-up may ask for a bounded page of messages and letters", async () => {
  const r = rig();
  try {
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude" });
    const id = made.thread.id;
    for (let n = 1; n <= 5; n++) {
      r.store.insertMessage(newMessage(id, `1.${n}`, "person", "a@x", `message ${n}`));
      r.store.insertLetter({ thread: id, ts: `2.${n}`, authorKind: "agent", author: "another", text: `letter ${n}`, letter: { way: "in", title: "another", link: null } });
    }
    for (const kind of ["entries", "letters"] as const) {
      const path = `/threads/${id}/${kind}`;
      const [status, first] = await r.ask("GET", path, undefined, [["after", "0"], ["limit", "2"]]);
      assert.equal(status, 200);
      assert.deepEqual(first[kind].map((e: any) => e.n), [1, 2]);
      assert.equal(first.last, 5);
      const [, second] = await r.ask("GET", path, undefined, [["after", "2"], ["limit", "2"]]);
      assert.deepEqual(second[kind].map((e: any) => e.n), [3, 4]);
      const [, old] = await r.ask("GET", path, undefined, [["after", "0"]]);
      assert.equal(old[kind].length, 5, "older clients retain the unlimited form");
    }
  } finally { await r.close(); }
});

test("writing in an agent's Slack thread makes its item the viewer's (我参与的), chat or no chat", async () => {
  const r = rig();
  try {
    // Someone else's agents, each with a Slack thread: one with no chat, one in a chat of its own.
    r.store.insertSession({ key: "alone", connect: "slack:T1", runtime: "claude", profile: "cc", workspace: join(r.data, "alone"), token: "t1", createdAt: 1, lastActiveAt: 1, createdBy: "z@x" });
    const [, chatted] = await r.ask("POST", "/sessions", { runtime: "claude" });
    const thread = (ts: string, session: string) => {
      const t = r.store.openThread("slack:T1", "C1", ts, null, null);
      r.store.joinThread(t.id, session, "slack:T1");
      return t.id;
    };
    const quiet = thread("1.1", "alone");
    const busy = thread("2.1", chatted.key);
    r.store.insertMessage(newMessage(quiet, "1.1", "person", "UZ", "explain rdp"));
    r.store.insertMessage(newMessage(busy, "2.1", "person", "UZ", "and this"));
    const other = { ...viewer, sub: "b", email: "b@x", name: "B" };
    r.store.setSlackIdentity("b@x", "UB", true);
    const mine = () => {
      const store = openStore(r.data);
      const rows = chats(store, other, false);
      store.db.close();
      return Object.fromEntries(rows.map((row: any) => [row.session, row.mine]));
    };
    assert.deepEqual(mine(), { alone: false, [chatted.key]: false }, "not written in yet");
    r.store.insertMessage(newMessage(quiet, "1.2", "person", "UB", "can our windows join?"));
    r.store.insertMessage(newMessage(busy, "2.2", "person", "UB", "me too"));
    assert.deepEqual(mine(), { alone: true, [chatted.key]: true });
  } finally {
    await r.close();
  }
});

test("an archived chat is listed as it was, from the database", async () => {
  const r = rig();
  try {
    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude", title: "a" });
    const id = made.thread.id;
    r.store.insertMessage(newMessage(id, "1.2", "person", "a@x", "first"));
    const listed = async () => ((await r.ask("GET", "/threads"))[1] as any[]).find((t) => t.id === id);
    const before = await listed();
    // Archived: its entries stay in the database, and the lists read it as before.
    const file = join(r.data, "archive", "threads", `${id}.jsonl.zst`);
    assert.equal((await r.ask("POST", `/sessions/${made.key}/archive`))[0], 200);
    assert.ok(!existsSync(file));
    const archived = await listed();
    assert.deepEqual([archived.last, archived.lastMessage.text, archived.unread, archived.people], [before.last, "first", before.unread, before.people]);
    // Said in again and archived again: listed as it is now.
    r.store.insertMessage(newMessage(id, "1.3", "person", "b@x", "second"));
    assert.equal((await r.ask("POST", `/sessions/${made.key}/archive`))[0], 200);
    const again = await listed();
    assert.deepEqual([again.last, again.lastMessage.text, again.people.map((p: any) => p.email)], [archived.last + 1, "second", ["a@x", "b@x"]]);
  } finally {
    await r.close();
  }
});

test("an agent's message comes with its session's model and runtime, for its mark before the session is read", async () => {
  const r = rig();
  try {
    const [, made] = await r.ask("POST", "/sessions", { runtime: "codex", title: "a" });
    r.store.setSessionModel(made.key, "gpt-5.5", null);
    const id = made.thread.id;
    r.store.insertMessage(newMessage(id, "1.2", "person", "a@x", "hi"));
    r.store.insertMessage(newMessage(id, "1.3", "agent", made.key, "done"));
    const [, page] = await r.ask("GET", `/threads/${id}/entries`);
    const by = (kind: string) => page.entries.find((e: any) => e.authorKind === kind);
    assert.deepEqual([by("agent").authorModel, by("agent").authorRuntime], ["gpt-5.5", "codex"]);
    assert.deepEqual([by("person").authorModel, by("person").authorRuntime], [undefined, undefined]);
  } finally {
    await r.close();
  }
});

test("session peek and open read fresh origin/main git objects from stale or bare shared repository caches", async () => {
  const r = rig();
  const away = mkdtempSync(join(tmpdir(), "hr-shared-repo-"));
  try {
    const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
    const git = (dir: string, ...args: string[]) =>
      execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "pipe" });
    const commitAt = (dir: string, msg: string, epochSec: number) =>
      execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", msg], {
        stdio: "pipe",
        env: { ...process.env, GIT_AUTHOR_DATE: `${epochSec} +0000`, GIT_COMMITTER_DATE: `${epochSec} +0000` },
      });

    const upstream = join(away, "upstream.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", upstream]);
    const work = join(away, "work");
    execFileSync("git", ["clone", "-q", upstream, work]);
    put(join(work, "src", "file.ts"), "line1 old\nline2 old\n");
    git(work, "add", "-A");
    commitAt(work, "v1", 1700001000);
    git(work, "push", "-q", "origin", "HEAD:main");

    // Non-bare clone left at v1, plus a bare clone with origin/* refs.
    const stale = join(r.data, "repos", "stale");
    execFileSync("git", ["clone", "-q", upstream, stale]);
    const bare = join(r.data, "repos", "bare");
    execFileSync("git", ["clone", "-q", "--bare", upstream, bare]);
    git(bare, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    git(bare, "fetch", "-q", "origin");

    // Push v2 to upstream and only run `git fetch` in both shared repos (working tree in `stale` stays at v1).
    put(join(work, "src", "file.ts"), "line1 fresh\nline2 fresh\n");
    put(join(work, "src", "brand_new.ts"), "0123456789abcdef\n");
    put(join(work, "src", "sub", "nested.md"), "# nested\n");
    git(work, "add", "-A");
    commitAt(work, "v2", 1700002000);
    git(work, "push", "-q", "origin", "HEAD:main");
    git(stale, "fetch", "-q", "origin");
    git(bare, "fetch", "-q", "origin");

    const [, made] = await r.ask("POST", "/sessions", { runtime: "claude" });
    const key = made.key as string;

    // 1. Peek updated existing file via stale non-bare repo -> must show v2 content, not v1 working tree.
    const [peekSt, peekBody] = await r.ask("GET", `/sessions/${key}/peek`, undefined, [["path", "stale/src/file.ts"], ["line", "2"]]);
    assert.equal(peekSt, 200);
    assert.equal(peekBody.kind, "text");
    assert.deepEqual(peekBody.lines.text, ["line1 fresh", "line2 fresh", ""]);
    assert.equal(peekBody.lines.at, 2);

    // 2. Peek brand-new file via bare repo -> must succeed (not 404).
    const [newPeekSt, newPeek] = await r.ask("GET", `/sessions/${key}/peek`, undefined, [["path", "bare/src/brand_new.ts"]]);
    assert.equal(newPeekSt, 200);
    assert.equal(newPeek.kind, "text");
    assert.deepEqual(newPeek.lines.text, ["0123456789abcdef", ""]);

    // 3. Peek directory via bare repo -> lists tree entries sorted dirs-first.
    const [dirSt, dirPeek] = await r.ask("GET", `/sessions/${key}/peek`, undefined, [["path", "bare/src"]]);
    assert.equal(dirSt, 200);
    assert.equal(dirPeek.kind, "dir");
    assert.deepEqual(dirPeek.entries, ["sub/", "brand_new.ts", "file.ts"]);
    assert.equal(dirPeek.count, 3);

    // 4. Open full JSON, raw, ranged slice, and `have=` 304 cache validation.
    const [openJsonSt, openJson] = await r.ask("GET", `/sessions/${key}/open`, undefined, [["path", "stale/src/file.ts"]]);
    assert.equal(openJsonSt, 200);
    assert.equal(Buffer.from(openJson.bytes, "base64").toString("utf8"), "line1 fresh\nline2 fresh\n");

    const rawAns = await r.answer("GET", `/sessions/${key}/open`, [["path", "bare/src/brand_new.ts"], ["raw", "1"]]);
    assert.equal(rawAns.status, 200);
    assert.equal(Buffer.from(rawAns.body as Buffer).toString("utf8"), "0123456789abcdef\n");
    const mtimeV2 = rawAns.headers["stillfail-mtime"];
    assert.equal(mtimeV2, String(1700002000 * 1000));

    const rangeAns = await r.answer("GET", `/sessions/${key}/open`, [["path", "bare/src/brand_new.ts"], ["raw", "1"], ["offset", "4"], ["length", "6"]]);
    assert.equal(rangeAns.status, 200);
    assert.equal(Buffer.from(rangeAns.body as Buffer).toString("utf8"), "456789");
    assert.equal(rangeAns.headers["stillfail-total"], String(Buffer.byteLength("0123456789abcdef\n")));

    const notMod = await r.answer("GET", `/sessions/${key}/open`, [
      ["path", "bare/src/brand_new.ts"],
      ["raw", "1"],
      ["have", `${mtimeV2}:${Buffer.byteLength("0123456789abcdef\n")}`],
    ]);
    assert.equal(notMod.status, 304);

    // 5. Push v3 and fetch: `have=` with v2 stamp must return 200 with v3 bytes.
    put(join(work, "src", "brand_new.ts"), "v3 updated bytes!\n");
    git(work, "add", "-A");
    commitAt(work, "v3", 1700003000);
    git(work, "push", "-q", "origin", "HEAD:main");
    git(bare, "fetch", "-q", "origin");

    const afterV3 = await r.answer("GET", `/sessions/${key}/open`, [
      ["path", "bare/src/brand_new.ts"],
      ["raw", "1"],
      ["have", `${mtimeV2}:${Buffer.byteLength("0123456789abcdef\n")}`],
    ]);
    assert.equal(afterV3.status, 200);
    assert.equal(Buffer.from(afterV3.body as Buffer).toString("utf8"), "v3 updated bytes!\n");
    assert.equal(afterV3.headers["stillfail-mtime"], String(1700003000 * 1000));
  } finally {
    await r.close();
    rmSync(away, { recursive: true, force: true });
  }
});
