// The hub (src/sessions/hub.ts): routing, sessions, turns, nudges, waits, stops, sign-in retries, hold and release,
// recover and handover, eviction, single-session connects, the station's own chat. Ported from
// the Rust station's hub/tests.rs, on a real Store, a fake chat platform and fake runtimes.
import { runnerId } from "../src/agents/process.ts";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { GO_ON_AFTER_AUTH, GO_ON_AFTER_CONTINUE, GO_ON_AFTER_FAILED, GO_ON_AFTER_NETWORK, GO_ON_AFTER_OVERLOADED, GO_ON_AFTER_REFILL, GO_ON_AFTER_SPENT, GO_ON_AFTER_SWITCH, GO_ON_AFTER_UNANSWERED, NUDGE, TOOLS_LOST } from "../src/agents/instructions.ts";
import { retryable } from "../src/sessions/actor.ts";
import { latest } from "../src/agents/migrations.ts";
import { claudeProject, homesFirst, transcriptPaths } from "./reference/transcript-paths.ts";
import { marksDir, stateOf } from "./reference/transcripts.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { sessionKey } from "../src/sessions/hub.ts";
import { addToThread, autoArchive, archive, archiveBy, archiveChat, bindSingle, configure, deleteSession, newSession, openChat, say as sayIn } from "../src/sessions/lifecycle.ts";
import { AUTO, MANUAL, Store, archiveLookOf, safeUploadName } from "../src/store/store.ts";
import { Admin } from "../src/api/admin.ts";
import type { Request } from "../src/api/request.ts";
import { Readers } from "../src/read/pool.ts";
import { messageFiles as slackMessageFiles } from "../src/slack/surface.ts";
import { messageOf as feishuMessageOf } from "../src/feishu/parse.ts";
import { FakeDriver, Rig, given, matches, message, reply, say, settle, testClock } from "./hub-fakes.ts";
import { codeProblems } from "./notice-code-check.ts";

const chat = (runtime: "claude" | "codex" = "claude") => ({ runtime, createdBy: "local" });
const untimed = (text: string) => text.replace(/^\[Delivered at [^\n]+\]\n/, "");

/// The process `driver` opened for session `key`: sessions accepted together open in whatever order their looks at the
/// disk come back (off the station's thread), not in the order they came.
const opened = (driver: FakeDriver, key: string) => driver.sessions.find((s) => s.options.route === key);

test("a new session first says where it can be followed, multi-session connects only", async () => {
  const r = new Rig({ link: true });
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  assert.equal(r.chat.posts.length, 1);
  assert.equal(r.chat.posts[0]![1], `<https://ember.test/o/ws/st/cl%3AC1%3A${m.threadTs}|在 still.fail 中查看此会话>`);
  assert.deepEqual(r.chat.posts[0]![0], { channel: "C1", threadTs: m.threadTs });
  // Its next message is the same session: nothing more.
  await r.accept({ ...say("<@UBOT> and the tests"), threadTs: m.threadTs });
  await settle();
  assert.equal(r.chat.texts().length, 1);
  // A single-session connect has one session for everything: no link per thread.
  await r.accept(say("<@UBOT> hi"), "team");
  await settle();
  assert.deepEqual(r.teamChat.texts(), []);
  await r.close();
});

test("a mention starts a session and prompts the runtime with the message", async () => {
  const r = new Rig();
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  const session = r.claude.last();
  assert.equal(session.prompts.length, 1);
  // What the agent is called there comes with the message (the connect's bot and its mention).
  assert.ok(matches(session.prompts[0]!, [`<message via="slack" connect="cl" you="ember (<@UBOT>)" thread="C1/${m.ts}"`, `from="U1" ts="${m.ts}">\n<@UBOT> fix the build\n</message>`]), session.prompts[0]);
  assert.equal(r.session(sessionKey("cl", "C1", m.threadTs)).runtimeSessionId, session.sessionId);
  assert.ok(session.options.cwd.endsWith("workspace"));
  await r.close();
});

test("thread chatter without a session is ignored", async () => {
  const r = new Rig();
  await r.accept(say("just talking", { addressed: false }));
  await settle();
  assert.equal(r.claude.count(), 0);
  await r.close();
});

test("a mention inside an existing thread records what was said before and tells the agent about it", async () => {
  const r = new Rig();
  const earlier = (ts: string, user: string, text: string) => ({ ts, user, text, fromBot: false });
  r.chat.earlier.set("1.000001", [earlier("1.000001", "U2", "the build is red"), earlier("3.000001", "U3", "since this morning")]);
  await r.accept(message({ threadTs: "1.000001", ts: "5.000001" }));
  await settle();
  const prompt = r.claude.last().prompts[0]!;
  assert.ok(prompt.includes("Thread C1/1.000001 had messages before you were brought in"), prompt);
  assert.ok(!prompt.includes("the build is red"), "earlier messages are recorded, not delivered");
  const thread = r.thread("C1", "1.000001");
  assert.deepEqual(
    r.said(thread.id).map((m) => m.ts),
    ["1.000001", "3.000001", "5.000001"],
  );
  const history = await r.call(sessionKey("cl", "C1", "1.000001"), "chat_history", { to: "C1/1.000001", before: "5.000001" });
  assert.ok(history.includes('from="U2" ts="1.000001">\nthe build is red'), history);
  assert.ok(!history.includes("hello"));
  await r.close();
});

test("files shared in Slack are deferred until the agent fetches them via chat_history, and deduplicated by station", async () => {
  const r = new Rig();
  r.chat.shared.set("F1", "error overlay");
  const file = (id: string, name: string) => ({ id, name, size: 13, url: `https://files.slack.com/${id}` });
  const m = say("<@UBOT> 看看", { files: [file("F1", "shot.png"), file("F2", "log.txt")] });
  await r.accept(m);
  await r.accept(m);
  await settle();
  // Station never eagerly downloads platform files on ingest.
  assert.deepEqual(r.chat.downloads, [], "no eager download on message ingest");
  const key = sessionKey("cl", "C1", m.threadTs);
  const to = `C1/${m.threadTs}`;
  const prompt = r.claude.last().prompts[0]!;
  assert.ok(prompt.includes(`Unfetched files (call chat_history with to="${to}" and fetch=["<id>"] to download what you need):`), prompt);
  assert.ok(prompt.includes("- id=F1 (shot.png, 13 bytes)"), prompt);
  assert.ok(prompt.includes("- id=F2 (log.txt, 13 bytes)"), prompt);

  // Agent triggers download via chat_history { to, fetch }.
  const fetched = await r.call(key, "chat_history", { to, fetch: ["F1", "F2"] });
  assert.deepEqual(r.chat.downloads, ["F1", "F2"]);
  const [said] = r.said(r.thread("C1", m.threadTs).id);
  assert.equal(said!.attachments.length, 1);
  const [shot] = said!.attachments;
  assert.equal(shot!.name, "shot.png");
  assert.equal(dirname(shot!.path), join(r.session(key).workspace, "uploads"));
  assert.equal(readFileSync(shot!.path, "utf8"), "error overlay");
  assert.ok(fetched.includes(`- F1: ${shot!.path} (shot.png, 13 bytes)`), fetched);
  assert.ok(fetched.includes("- F2: missing_scope"), fetched);

  // Calling fetch again for F1 reuses the local file with zero additional platform downloads.
  const again = await r.call(key, "chat_history", { to, fetch: ["F1"] });
  assert.deepEqual(r.chat.downloads, ["F1", "F2"], "station guarantees no duplicate download");
  assert.ok(again.includes(`- F1: ${shot!.path} (shot.png, 13 bytes)`), again);

  // History now shows F1 under Attached files and F2 still under Unfetched files (retryable).
  const history = await r.call(key, "chat_history", { to });
  assert.ok(history.includes(`Attached files:\n- ${shot!.path} (shot.png, 13 bytes)`), history);
  assert.ok(history.includes("- id=F2 (log.txt, 13 bytes)"), history);
  assert.ok(!history.includes("- id=F1 "), history);
  await r.close();
});

test("files shared before the station joined a thread are deferred during openSlackThread and fetched on demand", async () => {
  const r = new Rig();
  r.chat.shared.set("F3", "trace");
  r.chat.earlier.set("1.000002", [{ ts: "1.000002", user: "U2", text: "", fromBot: false, files: [{ id: "F3", name: "trace.txt", size: 5, url: "https://files.slack.com/F3" }] }]);
  await r.accept(message({ threadTs: "1.000002", ts: "5.000002" }));
  await settle();
  assert.deepEqual(r.chat.downloads, [], "openSlackThread must not eagerly download historical attachments");
  const key = sessionKey("cl", "C1", "1.000002");
  const to = "C1/1.000002";
  const before = await r.call(key, "chat_history", { to, before: "5.000002" });
  assert.ok(before.includes("- id=F3 (trace.txt, 5 bytes)"), before);

  const got = await r.call(key, "chat_history", { to, fetch: ["F3"] });
  assert.deepEqual(r.chat.downloads, ["F3"]);
  const [first] = r.said(r.thread("C1", "1.000002").id);
  assert.equal(first!.attachments[0]!.name, "trace.txt");
  assert.equal(readFileSync(first!.attachments[0]!.path, "utf8"), "trace");
  assert.ok(got.includes(first!.attachments[0]!.path), got);
  await r.close();
});

test("concurrent and cross-session fetches of the same platform file coalesce into one download on the station", async () => {
  const r = new Rig();
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  r.chat.shared.set("FSF", "shared-bytes");
  r.gptChat.shared.set("FSF", "shared-bytes");
  const origDownload = r.chat.download.bind(r.chat);
  r.chat.download = async (file) => {
    started.resolve();
    await gate.promise;
    return origDownload(file);
  };
  const m = say("<@UBOT> check file", { files: [{ id: "FSF", name: "big.png", size: 12, url: "https://files.slack.com/FSF" }] });
  await r.accept(m, "cl");
  await r.accept({ ...m, text: "<@UGPT> check file", ts: "1001.000200", addressed: true }, "gpt");
  await settle();
  const clKey = sessionKey("cl", "C1", m.threadTs);
  const gptKey = sessionKey("gpt", "C1", m.threadTs);
  const to = `C1/${m.threadTs}`;

  // Two concurrent fetches from two sessions in the same thread coalesce into ONE download.
  const p1 = r.call(clKey, "chat_history", { to, fetch: ["FSF"] });
  await started.promise;
  const p2 = r.call(gptKey, "chat_history", { to, fetch: ["FSF"] });
  gate.resolve();
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.deepEqual(r.chat.downloads, ["FSF"], "single-flight downloaded once");
  assert.deepEqual(r.gptChat.downloads, [], "second session reused first session's download");
  assert.ok(res1.includes(join(r.session(clKey).workspace, "uploads")), res1);
  assert.ok(res2.includes(join(r.session(gptKey).workspace, "uploads")), res2);
  const clPath = res1.match(/FSF: ([^\s(]+)/)![1]!;
  const gptPath = res2.match(/FSF: ([^\s(]+)/)![1]!;
  assert.equal(readFileSync(gptPath, "utf8"), "shared-bytes");
  // Cross-session copies must not share an inode (editing one session's upload must not mutate another's).
  writeFileSync(gptPath, "mutated-by-gpt");
  assert.equal(readFileSync(clPath, "utf8"), "shared-bytes", "cross-session upload copies are isolated");

  // Another thread in the same workspace/surface cannot fetch FSF by ID because FSF never belonged to it.
  const other = say("<@UBOT> unrelated thread", { channel: "C2", threadTs: "9999.000100", ts: "9999.000100" });
  await r.accept(other, "cl");
  await settle();
  const otherKey = sessionKey("cl", "C2", "9999.000100");
  const denied = await r.call(otherKey, "chat_history", { to: "C2/9999.000100", fetch: ["FSF"] });
  assert.ok(denied.includes("no unfetched file FSF in C2/9999.000100"), denied);

  // Platform edit and late completeMessage after fetching must preserve resolved attachments.
  const tid = r.thread("C1", m.threadTs).id;
  assert.equal(r.store.editMessage("slack:T1", "C1", m.threadTs, m.ts, "<@UBOT> edited text"), tid);
  const afterEdit = r.said(tid).find((x) => x.ts === m.ts)!;
  assert.equal(afterEdit.text, "<@UBOT> edited text");
  assert.equal(afterEdit.attachments.length, 1, "platform edit preserves resolved attachment");
  assert.equal(afterEdit.attachments[0]!.path, clPath);
  r.store.completeMessage(tid, afterEdit.n, "<@UBOT> edited text with quote", []);
  const afterComplete = r.said(tid).find((x) => x.ts === m.ts)!;
  assert.equal(afterComplete.attachments.length, 1, "completeMessage preserves resolved attachment");
  assert.equal(afterComplete.attachments[0]!.path, clPath);

  // Handover consistency: a second Store opened BEFORE deferred files are written immediately sees hasDeferred + files.
  const second = Store.open(join(r.dir, "stillfail.db"));
  try {
    const m2 = say("<@UBOT> after handover open", { channel: "C3", threadTs: "8888.000100", ts: "8888.000100", files: [{ id: "FHO", name: "handover.txt", size: 4, url: "https://files.slack.com/FHO" }] });
    await r.accept(m2, "cl");
    await settle();
    const t2 = second.threadAt("slack:T1", "C3", "8888.000100")!;
    assert.equal(t2.hasDeferred, true, "second process sees hasDeferred via deferred_files without stale cache");
    const defs = second.deferredFiles(t2.id, [1]);
    assert.equal(defs.get(1)?.[0]?.id, "FHO", "second process reads deferred_files written after open");
  } finally {
    second.close();
  }
  await r.close();
});

test("deferred platform files expose metadata to clients, serve cached thumbs/posters without fetching originals, and fetch originals on demand", async () => {
  // 1. Platform connector metadata extraction (Slack thumbs/dimensions & Feishu media cover).
  const slackFiles = slackMessageFiles({
    files: [
      { id: "FIMG", name: "shot.png", size: 4000000, url_private_download: "https://files.slack.com/orig.png", thumb_720: "https://files.slack.com/t720.png", original_w: 1920, original_h: 1080 },
      { id: "FVID", name: "clip.mp4", size: 20000000, url_private_download: "https://files.slack.com/clip.mp4", thumb_video: "https://files.slack.com/poster.jpg", thumb_video_w: 1280, thumb_video_h: 720 },
      { id: "FPDF", name: "spec.pdf", size: 90000, url_private_download: "https://files.slack.com/spec.pdf" },
    ],
  });
  assert.deepEqual(slackFiles[0], { id: "FIMG", name: "shot.png", size: 4000000, url: "https://files.slack.com/orig.png", thumbUrl: "https://files.slack.com/t720.png", width: 1920, height: 1080 });
  assert.deepEqual(slackFiles[1], { id: "FVID", name: "clip.mp4", size: 20000000, url: "https://files.slack.com/clip.mp4", thumbUrl: "https://files.slack.com/poster.jpg", width: 1280, height: 720 });
  assert.deepEqual(slackFiles[2], { id: "FPDF", name: "spec.pdf", size: 90000, url: "https://files.slack.com/spec.pdf" });
  const feishuVideo = feishuMessageOf({
    sender: { sender_type: "user", sender_id: { open_id: "ou_1" } },
    message: { message_id: "om_1", chat_id: "oc_1", chat_type: "p2p", message_type: "media", content: JSON.stringify({ file_key: "fk_1", image_key: "img_cover_1", file_name: "demo.mp4" }) },
  }, "ou_bot");
  assert.equal(feishuVideo?.files[0]?.thumbUrl, "feishu:image:om_1:img_cover_1");

  // 2. End-to-end Hub + Readers + Admin file/thumb/poster/parts routes.
  const r = new Rig();
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x01]);
  const jpgHeader = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const fullImg = Buffer.from("ORIGINAL-4K-PNG-BYTES");
  const fullVideo = Buffer.from("ORIGINAL-VIDEO-BYTES-0123456789");
  const fullPdf = Buffer.from("%PDF-1.7-SPEC-BYTES");
  const downloadCalls: string[] = [];
  r.chat.download = async (f) => {
    downloadCalls.push(`${f.id}|${f.url ?? ""}`);
    if (f.url === "https://files.slack.com/t720.png") return new Uint8Array(pngHeader);
    if (f.url === "https://files.slack.com/poster.jpg") return new Uint8Array(jpgHeader);
    if (f.id === "FIMG") return new Uint8Array(fullImg);
    if (f.id === "FVID") return new Uint8Array(fullVideo);
    if (f.id === "FPDF") return new Uint8Array(fullPdf);
    throw new Error(`unexpected download: ${f.id}`);
  };
  const m = say("<@UBOT> see attachments", {
    files: [
      { id: "FIMG", name: "shot.png", size: fullImg.length, url: "https://files.slack.com/orig.png", thumbUrl: "https://files.slack.com/t720.png", width: 1920, height: 1080 },
      { id: "FVID", name: "clip.mp4", size: fullVideo.length, url: "https://files.slack.com/clip.mp4", thumbUrl: "https://files.slack.com/poster.jpg", width: 1280, height: 720 },
      { id: "FVID2", name: "nocover.mp4", size: 999999, url: "https://files.slack.com/nocover.mp4" },
      { id: "FPDF", name: "spec.pdf", size: fullPdf.length, url: "https://files.slack.com/spec.pdf" },
    ],
  });
  await r.accept(m);
  await settle();
  assert.deepEqual(downloadCalls, [], "message ingest downloads zero bytes (not even thumbs)");

  const key = sessionKey("cl", "C1", m.threadTs);
  const tid = r.thread("C1", m.threadTs).id;
  const readers = new Readers(r.dir, 1);
  readers.processes = () => r.hub.processes();
  const admin = new Admin(readers, { store: r.store, agents: { hub: r.hub } as any });
  const viewer = { sub: "u", email: "a@x", name: "A", role: "member", workspace: "ws", device: "d" };
  const ask = (method: string, path: string, query: [string, string][] = []) =>
    admin.handle({ method, path, query, headers: {}, body: Buffer.alloc(0), viewer, lang: "en" } satisfies Request);

  try {
    // 2a. GET /threads/:id/entries exposes unresolved deferred files as client attachments (with dimensions & deterministic upload_name).
    const entriesRes = await ask("GET", `/threads/${tid}/entries`);
    assert.equal(entriesRes.status, 200);
    const { entries } = JSON.parse(String(entriesRes.body));
    const atts = entries[0].attachments;
    assert.equal(atts.length, 4);
    assert.deepEqual(atts[0], { name: "shot.png", path: safeUploadName("FIMG", "shot.png"), size: fullImg.length, width: 1920, height: 1080 });
    assert.deepEqual(atts[1], { name: "clip.mp4", path: safeUploadName("FVID", "clip.mp4"), size: fullVideo.length, width: 1280, height: 720 });
    assert.deepEqual(atts[2], { name: "nocover.mp4", path: safeUploadName("FVID2", "nocover.mp4"), size: 999999 });
    assert.deepEqual(atts[3], { name: "spec.pdf", path: safeUploadName("FPDF", "spec.pdf"), size: fullPdf.length });

    // 2b. Image bubble thumb=1 fetches ONLY thumbUrl, caches it on disk, and never downloads original image.
    const imgName = safeUploadName("FIMG", "shot.png");
    const t1 = await ask("GET", `/sessions/${encodeURIComponent(key)}/files`, [["name", imgName], ["thumb", "1"]]);
    assert.equal(t1.status, 200);
    assert.equal(t1.headers["content-type"], "image/png");
    assert.deepEqual(t1.body, pngHeader);
    assert.deepEqual(downloadCalls, ["FIMG:thumb|https://files.slack.com/t720.png"], "thumb=1 fetches only platform thumb");
    assert.equal(r.store.deferredFiles(tid, [1]).get(1)?.some((d) => d.id === "FIMG"), true, "original image remains deferred");

    // Second thumb=1 hits disk cache with 0 platform downloads.
    const t2 = await ask("GET", `/sessions/${encodeURIComponent(key)}/files`, [["name", imgName], ["thumb", "1"]]);
    assert.equal(t2.status, 200);
    assert.deepEqual(t2.body, pngHeader);
    assert.equal(downloadCalls.length, 1, "cached thumb serves without re-downloading");

    // Clicking image to view/download original fetches full image once, then serves from uploads cache.
    const orig1 = await ask("GET", `/sessions/${encodeURIComponent(key)}/files`, [["name", imgName]]);
    assert.equal(orig1.status, 200);
    assert.deepEqual(orig1.body, fullImg);
    assert.equal(downloadCalls.length, 2);
    assert.equal(downloadCalls[1], "FIMG|https://files.slack.com/orig.png");
    const orig2 = await ask("GET", `/sessions/${encodeURIComponent(key)}/files`, [["name", imgName]]);
    assert.equal(orig2.status, 200);
    assert.deepEqual(orig2.body, fullImg);
    assert.equal(downloadCalls.length, 2, "cached original serves without re-downloading");

    // 2c. Video poster with thumbUrl fetches ONLY poster cover (cached), never downloads the video.
    const vidName = safeUploadName("FVID", "clip.mp4");
    const p1 = await ask("GET", `/sessions/${encodeURIComponent(key)}/poster`, [["name", vidName]]);
    assert.equal(p1.status, 200);
    assert.equal(p1.headers["content-type"], "image/jpeg");
    assert.deepEqual(p1.body, jpgHeader);
    assert.equal(downloadCalls.length, 3);
    assert.equal(downloadCalls[2], "FVID:thumb|https://files.slack.com/poster.jpg");
    const p2 = await ask("GET", `/sessions/${encodeURIComponent(key)}/poster`, [["name", vidName]]);
    assert.equal(p2.status, 200);
    assert.equal(downloadCalls.length, 3, "cached video poster serves without re-downloading");

    // Video without thumbUrl returns 404 for poster and NEVER downloads the video.
    const noCoverName = safeUploadName("FVID2", "nocover.mp4");
    const pNone = await ask("GET", `/sessions/${encodeURIComponent(key)}/poster`, [["name", noCoverName]]);
    assert.equal(pNone.status, 404);
    assert.equal(downloadCalls.length, 3, "video without cover is never downloaded for poster");

    // Clicking play (/parts) downloads the video on demand once, then serves from disk.
    const part1 = await ask("GET", `/sessions/${encodeURIComponent(key)}/parts`, [["name", vidName], ["offset", "0"], ["length", "8"]]);
    assert.equal(part1.status, 200);
    assert.deepEqual(part1.body, fullVideo.subarray(0, 8));
    assert.equal(downloadCalls.length, 4);
    assert.equal(downloadCalls[3], "FVID|https://files.slack.com/clip.mp4");
    const part2 = await ask("GET", `/sessions/${encodeURIComponent(key)}/parts`, [["name", vidName], ["offset", "8"], ["length", "8"]]);
    assert.equal(part2.status, 200);
    assert.deepEqual(part2.body, fullVideo.subarray(8, 16));
    assert.equal(downloadCalls.length, 4, "subsequent video parts serve from disk cache");

    // 2d. Plain file (PDF) was never downloaded until clicked; cross-thread session is refused (404).
    const other = say("<@UBOT> other thread", { channel: "C9", threadTs: "7777.000100", ts: "7777.000100" });
    await r.accept(other);
    await settle();
    const otherKey = sessionKey("cl", "C9", "7777.000100");
    const pdfName = safeUploadName("FPDF", "spec.pdf");
    const denied = await ask("GET", `/sessions/${encodeURIComponent(otherKey)}/files`, [["name", pdfName]]);
    assert.equal(denied.status, 404, "unrelated session cannot fetch another thread's deferred file");
    assert.equal(downloadCalls.length, 4, "refused request triggers zero platform downloads");
    const pdfRes = await ask("GET", `/sessions/${encodeURIComponent(key)}/files`, [["name", pdfName]]);
    assert.equal(pdfRes.status, 200);
    assert.deepEqual(pdfRes.body, fullPdf);
    assert.equal(downloadCalls.length, 5);
  } finally {
    await readers.close();
    await r.close();
  }
});

test("a message during a running turn is steered into it", async () => {
  const r = new Rig();
  const first = message();
  await r.accept(first);
  await settle();
  await r.accept(reply(first, "9999.1", "also check tests"));
  await settle();
  assert.equal(r.claude.last().prompts.length, 1);
  assert.ok(r.claude.last().steers[0]!.includes("also check tests"));
  await r.close();
});

test("an agent hears the current time again when a message or job wakes it after a wait", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  const m = message();
  await r.accept(m);
  await settle();
  const session = r.claude.last();
  const first = Date.parse(session.prompts[0]!.match(/Delivered at ([^ ]+) \(UTC\)/)![1]!);
  await time.adjust(60_000);
  await r.accept(reply(m, "9999.1", "also check tests"));
  await settle();
  assert.ok(session.steers[0]!.includes(`[Delivered at ${new Date(first + 60_000).toISOString()} (UTC)]`), session.steers[0]);
  await r.close();
  const waiting = new Rig({ clock: time.clock });
  const next = message();
  await waiting.accept(next);
  await settle();
  const agent = waiting.claude.last();
  const key = sessionKey("cl", "C1", next.threadTs);
  await waiting.call(key, "chat_state", { kind: "waiting", for: "a job", seconds: 7200 });
  agent.complete();
  await settle();
  await time.adjust(30 * 60_000);
  waiting.hub.notify(key, "a job ended");
  await settle();
  const resumed = waiting.claude.last();
  assert.ok(resumed.prompts.at(-1)!.includes(`[Delivered at ${new Date(first + 31 * 60_000).toISOString()} (UTC)]`), resumed.prompts.at(-1));
  assert.ok(resumed.prompts.at(-1)!.includes("a job ended"));
  await waiting.close();
});

test("a message steered in as the turn ends is worked on in its thread, and the ended turn's state no longer stands", async () => {
  const r = new Rig();
  const first = message();
  await r.accept(first);
  await settle();
  const key = sessionKey("cl", "C1", first.threadTs);
  const session = r.claude.last();
  await r.call(key, "chat_state", { kind: "all_done", done: "回复了测试消息，没有待办" });
  await r.accept(reply(first, "9999.1", "review #4557"));
  await settle();
  assert.ok(session.steers[0]!.includes("review #4557"));
  // Claude had already answered: the message written as it ended becomes a turn of its own.
  session.complete();
  session.busyNow = true;
  session.events({ type: "turnStarted" });
  await settle();
  const thread = `C1/${first.threadTs}`;
  assert.deepEqual(r.chat.stands.filter(([t]) => t === thread).map(([, s]) => s?.kind ?? null), ["done"]);
  const last = r.chat.statuses.filter(([t]) => t === thread).at(-1)!;
  assert.equal(last[1], "9999.1", "the status line is on the message it works on");
  assert.notEqual(last[2], "", "it shows working again, which takes the done line away");
  session.complete();
  await settle();
  assert.equal(r.chat.statuses.filter(([t]) => t === thread).at(-1)![2], "", "its own end clears the line");
  await r.close();
});

test("a state said before the turn read a message no longer stands: the turn that leaves it unanswered is asked again", async () => {
  const r = new Rig();
  const first = message();
  await r.accept(first);
  await settle();
  const key = sessionKey("cl", "C1", first.threadTs);
  const session = r.claude.last();
  // Given while it writes its answer to the first message: the post that ends the turn was written without seeing it.
  await r.accept(reply(first, "9999.1", "你有哪些 chat"));
  await settle();
  assert.ok(session.steers[0]!.includes("你有哪些 chat"));
  await r.call(key, "chat_post", { to: `C1/${first.threadTs}`, text: "第一个问题的回答", kind: "all_done", done: "回答了第一个问题" });
  // The tool answered: its model is asked again, with the message; it answers in words nobody reads, and its turn ends.
  session.events({ type: "live", event: { kind: "phase", phase: "requesting" } });
  await settle();
  session.says("我有这些 chat");
  session.complete();
  await settle();
  assert.equal(session.prompts.length, 2, "asked where it stands, as any turn ending in no state");
  assert.equal(r.store.listTurns(key).at(-1)?.summary.declared ?? null, null);
  await r.close();
});

test("all_done said and then a post that goes on no longer stands: the turn that ends so is asked again", async () => {
  const r = new Rig();
  const first = message();
  await r.accept(first);
  await settle();
  const key = sessionKey("cl", "C1", first.threadTs);
  const session = r.claude.last();
  await r.call(key, "chat_post", { to: `C1/${first.threadTs}`, text: "查完了，清单如下", kind: "all_done", done: "排查清单已发在本 chat，6 处问题和改法都列了" });
  await r.call(key, "chat_post", { to: `C1/${first.threadTs}`, text: "好，我接着按清单改" });
  session.complete();
  await settle();
  assert.equal(session.prompts.length, 2, "asked where it stands, as any turn ending in no state");
  assert.equal(r.store.listTurns(key).at(-1)?.summary.declared ?? null, null);
  await r.close();
});

test("a progress post before all_done leaves it standing", async () => {
  const r = new Rig();
  const first = message();
  await r.accept(first);
  await settle();
  const key = sessionKey("cl", "C1", first.threadTs);
  const session = r.claude.last();
  await r.call(key, "chat_post", { to: `C1/${first.threadTs}`, text: "在查" });
  await r.call(key, "chat_post", { to: `C1/${first.threadTs}`, text: "查完了", kind: "all_done", done: "答案已发在本 chat：原因是索引缺失，已给出查询" });
  session.complete();
  await settle();
  assert.equal(session.prompts.length, 1, "nothing asked again");
  assert.equal(r.store.listTurns(key).at(-1)?.summary.declared, "final");
  await r.close();
});

test("a state said after the turn read a message stands", async () => {
  const r = new Rig();
  const first = message();
  await r.accept(first);
  await settle();
  const key = sessionKey("cl", "C1", first.threadTs);
  const session = r.claude.last();
  await r.accept(reply(first, "9999.1", "你有哪些 chat"));
  await settle();
  session.events({ type: "live", event: { kind: "phase", phase: "requesting" } });
  await settle();
  await r.call(key, "chat_post", { to: `C1/${first.threadTs}`, text: "两个都答了", kind: "all_done", done: "两个问题都答了" });
  session.events({ type: "live", event: { kind: "phase", phase: "requesting" } });
  await settle();
  session.complete();
  await settle();
  assert.equal(session.prompts.length, 1, "nothing asked again");
  assert.equal(r.store.listTurns(key).at(-1)?.summary.declared, "final");
  await r.close();
});

test("a message during a running turn moves what it waits on to the background, unless its profile says not", async () => {
  const r = new Rig();
  const first = message();
  await r.accept(first);
  await settle();
  await r.accept(reply(first, "9999.1", "also check tests"));
  await settle();
  const session = r.claude.last();
  assert.equal(session.backgrounds, 1);
  r.edit((c) => c.profiles.forEach((p: any) => (p.backgroundOnMessage = false)));
  await r.accept(reply(first, "9999.2", "and lint"));
  await settle();
  assert.equal(session.steers.length, 2);
  assert.equal(session.backgrounds, 1, "off: the message waits for what the turn waits on");
  await r.close();
});

test("the same message delivered twice is handled once", async () => {
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await r.accept(m);
  await settle();
  assert.equal(r.claude.last().prompts.length, 1);
  await r.close();
});

test("a turn ending without a state is nudged, then reported after max nudges", async () => {
  const r = new Rig({ maxNudges: 1 });
  const m = message();
  await r.accept(m);
  await settle();
  r.claude.last().complete();
  await settle();
  const prompts = r.claude.last().prompts;
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1]!.includes("ended without a state"));
  r.claude.last().complete();
  await settle();
  assert.equal(r.claude.last().prompts.length, 2);
  assert.ok(r.chat.lastText().includes("未产出结果"));
  const thread = r.thread("C1", m.threadTs);
  const notice = r.store.entriesBefore(thread.id, null, 1).at(-1)!;
  assert.deepEqual(r.store.lastTurn(sessionKey("cl", "C1", m.threadTs))!.about, { thread: thread.id, seq: notice.n, ts: notice.ts });
  await r.close();
});

test("a turn ending done in a chat nobody named asks its agent once to name it", async () => {
  const r = new Rig({ askToName: true });
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const session = r.claude.last();
  await r.call(key, "chat_state", { kind: "all_done", done: "答完了它问的事" });
  session.complete();
  await settle();
  assert.equal(session.prompts.length, 2);
  assert.ok(session.prompts[1]!.includes(`chat_post with only to "C1/${m.threadTs}" and title`), session.prompts[1]);
  // It ends again without naming it: not asked again.
  await r.call(key, "chat_state", { kind: "all_done", done: "答完了它问的事" });
  session.complete();
  await settle();
  assert.equal(session.prompts.length, 2);
  await r.close();
});

test("a turn ending done in a chat its agent named is not asked to name it", async () => {
  const r = new Rig({ askToName: true });
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, title: "构建失败" });
  await r.call(key, "chat_state", { kind: "all_done", done: "答完了它问的事" });
  r.claude.last().complete();
  await settle();
  assert.equal(r.claude.last().prompts.length, 1);
  await r.close();
});

test("a turn ending waiting is not nudged, its process let go with nothing of its own going, and is asked again in a new one when the wait is over", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const r = new Rig({ maxWarmClaude: 0, warmMinutes: 0 });
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const said = await r.call(key, "chat_state", { kind: "waiting", seconds: 1, for: "CI 跑完" });
  assert.ok(said.includes("in 10 seconds"), `at least 10: ${said}`);
  r.claude.last().complete();
  await settle();
  const last = r.store.sessionStats(null).get(key)!.lastTurn!;
  assert.deepEqual([last.declared, last.waitFor], ["waiting", "CI 跑完"], "what it waits for is kept with the turn");
  assert.equal(r.claude.last().prompts.length, 1, "not nudged");
  assert.ok(r.claude.last().disposed, "nothing of its own going in its process: let go, the wait the station's");
  assert.deepEqual(r.chat.texts(), []);
  t.mock.timers.tick(11_000);
  await settle();
  const prompts = r.claude.last().prompts;
  assert.equal(prompts.length, 1, "a new process");
  assert.ok(prompts[0]!.includes("waiting on work you started (10 seconds)"), prompts[0]);
  assert.deepEqual(
    r.store.listTurns(key).flatMap((t) => t.summary.declared ?? []),
    ["waiting"],
  );
  await r.close();
});

test("a turn ending waiting with work going in its own process keeps it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const r = new Rig({ maxWarmClaude: 0, warmMinutes: 0 });
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_state", { kind: "waiting", seconds: 60, for: "CI 跑完" });
  r.claude.last().tasks = [{ id: "b1", kind: "shell", description: "ci-wait", startedAt: Date.now() } as any];
  r.claude.last().complete();
  await settle();
  assert.ok(!r.claude.last().disposed, "its background work runs in its process");
  await r.close();
});

const watchJob = (session: string) => ({
  id: "job_w", sessionKey: session, name: "盯 CI", command: "sleep 600", cwd: "/", port: null, token: "tw", state: "running",
  pgid: null, exitCode: null, startedAt: Date.now(), endedAt: null, restarts: 0, log: "/dev/null", watch: true,
});

test("a watched wait checks its active watch without reading the session's job history", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const r = new Rig();
  const list = r.store.listJobs;
  try {
    const m = message();
    await r.accept(m);
    await settle();
    const key = sessionKey("cl", "C1", m.threadTs);
    r.store.insertJob(watchJob(key));
    r.store.listJobs = function (session) {
      if (session === key) throw new Error("the session's job history was read");
      return list.call(this, session);
    };
    await r.call(key, "chat_state", { kind: "waiting", seconds: 10, for: "盯 CI", watch: true });
    r.claude.last().complete();
    await settle();
    t.mock.timers.tick(10_000);
    await settle();
    assert.equal(r.claude.last().prompts.length, 1, "a running watch keeps the wait");
    r.store.jobEnded("job_w", "stopped", null);
    t.mock.timers.tick(11_000);
    await settle();
    assert.equal(r.claude.last().prompts.length, 2, "the wait ends after its watch ends");
  } finally {
    r.store.listJobs = list;
    await r.close();
  }
});

test("a wait does not run out while a watch of its session runs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  r.store.insertJob(watchJob(key));
  await r.call(key, "chat_state", { kind: "waiting", seconds: 10, for: "盯 CI", watch: true });
  r.claude.last().complete();
  await settle();
  assert.equal(r.store.sessionStats(null).get(key)!.lastTurn!.waitWatch, true, "the wait is its watch, as it said");
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(10_000);
    await settle();
  }
  assert.equal(r.claude.last().prompts.length, 1, "the watch brings it back, not the clock");
  // The watch over, the wait runs out as any other.
  r.store.jobEnded("job_w", "stopped", null);
  t.mock.timers.tick(11_000);
  await settle();
  assert.equal(r.claude.last().prompts.length, 2);
  await r.close();
});

test("a wait for something else runs out while a watch of its session runs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  r.store.insertJob(watchJob(key));
  await r.call(key, "chat_state", { kind: "waiting", seconds: 10, for: "读中继的日志" });
  r.claude.last().complete();
  await settle();
  assert.equal(r.store.sessionStats(null).get(key)!.lastTurn!.waitWatch, false);
  t.mock.timers.tick(11_000);
  await settle();
  assert.equal(r.claude.last().prompts.length, 2, "its watch does not stand in for what it waits on");
  await r.close();
});

test("a wait said to be a watch needs one running", async () => {
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await assert.rejects(r.call(key, "chat_state", { kind: "waiting", seconds: 10, for: "盯 CI", watch: true }), /watch/);
  await r.close();
});

test("a turn that starts before the wait is over ends it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_state", { kind: "waiting", seconds: 60, for: "CI 跑完" });
  r.claude.last().complete();
  await settle();
  await r.accept(reply(m, "9999.1", "any news?"));
  await settle();
  await r.call(key, "chat_state", { kind: "final" });
  r.claude.last().complete();
  t.mock.timers.tick(120_000);
  await settle();
  assert.equal(r.claude.last().prompts.length, 2, "no word when the old wait's time comes");
  assert.ok((await r.refused(key, "chat_state", { kind: "waiting" })).includes("seconds is required"));
  assert.ok((await r.refused(key, "chat_state", { kind: "waiting", seconds: 60 })).includes("for is required"));
  await r.close();
});

test("a turn that fails after it said it would wait ends failed, not waiting: nothing would ask it again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_state", { kind: "waiting", seconds: 60, for: "CI 跑完" });
  // It went on working after saying so, and its model could not be reached.
  r.claude.last().end({ kind: "failed", reason: "model", message: "API Error: Connection dropped (ECONNRESET)" });
  await settle();
  const last = () => r.store.lastTurn(key)!;
  assert.deepEqual([last().outcome, last().declared, last().waitSeconds], ["failed", null, null], "shown failed, not waiting");
  // What it means on the first line, with the runtime's first words where the station has none of its own; all it
  // said under it, as it said it (opened, the notice shows it).
  assert.equal(r.chat.lastText(), "⚠️ 模型服务出错：API Error: Connection dropped (ECONNRESET)\n\n```\nAPI Error: Connection dropped (ECONNRESET)\n```");
  const thread = r.thread("C1", m.threadTs);
  const notice = r.store.entriesBefore(thread.id, null, 1).at(-1)!;
  assert.deepEqual(last().about, { thread: thread.id, seq: notice.n, ts: notice.ts }, "the failure points to its own notice");
  // As a station from before recorded it: waiting. The next station, started without a handover, puts it right.
  r.store.endTurn(r.store.listTurns(key).at(-1)!.id, "failed", "model: API Error: Connection dropped (ECONNRESET)", "waiting", 60);
  await r.hub.shutdown();
  const claude = new FakeDriver("claude");
  r.hub = r.newHub({ chats: (id) => (id === "cl" ? r.chat : undefined), drivers: [claude, new FakeDriver("codex")], internal: false });
  await r.hub.takeUp();
  r.hub.recover();
  await settle();
  assert.deepEqual([last().outcome, last().declared, last().waitSeconds], ["failed", null, null]);
  t.mock.timers.tick(120_000);
  await settle();
  assert.equal(claude.count(), 0, "not asked again");
  await r.close();
});

test("after a restart without a handover, a wait on record still asks again when it would have", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_state", { kind: "waiting", seconds: 60, for: "CI 跑完" });
  r.claude.last().complete();
  await settle();
  // Stopped with nothing handed over (a crash), then the next station on the same store.
  await r.hub.shutdown();
  t.mock.timers.tick(20_000);
  const claude = new FakeDriver("claude");
  r.hub = r.newHub({ chats: (id) => (id === "cl" ? r.chat : undefined), drivers: [claude, new FakeDriver("codex")], internal: false });
  await r.hub.takeUp();
  r.hub.recover();
  await settle();
  t.mock.timers.tick(30_000);
  await settle();
  assert.equal(claude.count(), 0, "not before its time");
  t.mock.timers.tick(11_000);
  await settle();
  assert.ok(claude.last().prompts[0]?.includes("waiting on work you started (60 seconds)"), JSON.stringify(claude.last().prompts));
  await r.close();
});

test("slack edits are appended to the thread as entries of their own", async () => {
  const r = new Rig();
  const m = say("<@UBOT> typo");
  await r.accept(m);
  const thread = r.thread("C1", m.threadTs);
  const before = r.store.lastEntry(thread.id);
  const edit = { type: "changed" as const, channel: "C1", threadTs: m.threadTs, ts: m.ts, text: "<@UBOT> fixed" };
  await r.hub.receive("cl", edit);
  await r.hub.receive("cl", edit); // Slack repeats roots when replies come
  const entries = r.store.entriesAfter(thread.id, before);
  assert.deepEqual([entries[0]!.kind, entries[0]!.target, entries[0]!.text], ["edit", before, "<@UBOT> fixed"]);
  assert.equal(r.store.lastEntry(thread.id), before + 1);
  await settle();
  await r.close();
});

test("stop aborts the running turn and confirms once it ends", async () => {
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  await r.accept(reply(m, "9999.2", "<@UBOT> -stop", { addressed: true }));
  await settle();
  const session = r.claude.last();
  assert.equal(session.aborts, 1);
  assert.deepEqual(session.steers, [], "-stop is not forwarded to the agent");
  session.end({ kind: "aborted" });
  await settle();
  assert.equal(r.chat.lastText(), "已停止当前任务");
  assert.equal(session.prompts.length, 1, "no nudge after a stop");
  await r.close();
});

test("stopped while it runs, what it has going in the background does not bring it back", async () => {
  const r = new Rig();
  const stopped: string[] = [];
  r.hub.setJobs({
    stop: async (id) => {
      stopped.push(id);
      r.store.jobEnded(id, "stopped", null);
      return r.store.getJob(id)!;
    },
  });
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  r.store.insertJob({ ...watchJob(key), id: "watch", token: "twatch", port: null, watch: true });
  const session = r.claude.last();
  session.tasks = [{ id: "b1", kind: "command", description: "watch CI" }];
  await r.hub.stop(key);
  await settle();
  // A job's notice its turn cannot take (as Codex's, between steps) waits for the turn's end.
  session.unsteerable = true;
  r.hub.notify(key, "Job watch ended");
  // Its background command ended during the turn: Claude runs what it said as a turn of its own the moment the stopped
  // one ends.
  session.end({ kind: "aborted" });
  session.busyNow = true;
  session.events({ type: "turnStarted" });
  await settle();
  assert.equal(r.chat.lastText(), "已停止当前任务");
  assert.ok(session.disposed, "its process ends, with its background work");
  assert.equal(r.store.lastTurn(key)!.outcome, "aborted", "no turn after the stop");
  assert.equal(r.store.getJob("watch")!.state, "stopped");
  assert.equal(r.claude.count(), 1, "nothing it was told meanwhile starts a turn");
  // Someone's message brings it back, told what was stopped.
  await r.accept(reply(m, "9999.3", "<@UBOT> go on", { addressed: true }));
  await settle();
  const next = r.claude.last();
  assert.notEqual(next, session);
  assert.ok(matches(next.prompts[0]!, ["people stopped you", "- background command b1 (watch CI)\n", "go on"]), next.prompts[0]);
  assert.ok(!next.prompts[0]!.includes("Job watch ended"), next.prompts[0]);
  await r.close();
});

test("stop while waiting ends the wait and its process", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_state", { kind: "waiting", seconds: 10, for: "任务跑完" });
  r.claude.last().complete();
  await settle();
  await r.accept(reply(m, "9999.2", "<@UBOT> -stop", { addressed: true }));
  await settle();
  assert.ok(r.claude.last().disposed, "the background work in its process ends with it");
  assert.equal(r.chat.lastText(), "已停止当前任务");
  const last = r.store.lastTurn(key)!;
  assert.deepEqual([last.outcome, last.declared, last.waitSeconds], ["aborted", null, null], "no longer shown running");
  t.mock.timers.tick(30_000);
  await settle();
  assert.equal(r.claude.last().prompts.length, 1, "not asked again when the wait would have been over");
  await r.close();
});

test("stop while waiting ends the jobs that would bring it back, but not its services", async () => {
  const r = new Rig();
  const stopped: string[] = [];
  r.hub.setJobs({
    stop: async (id) => {
      stopped.push(id);
      r.store.jobEnded(id, "stopped", null);
      return r.store.getJob(id)!;
    },
  });
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const job = (id: string, port: number | null, watch: boolean) => r.store.insertJob({ ...watchJob(key), id, token: `t${id}`, port, watch });
  job("build", null, false);
  job("watch", null, true);
  job("page", 47123, false);
  await r.call(key, "chat_state", { kind: "waiting", seconds: 600, for: "任务跑完" });
  r.claude.last().complete();
  await settle();
  const list = r.store.listJobs;
  r.store.listJobs = function (session) {
    if (session === key) throw new Error("the session's job history was read");
    return list.call(this, session);
  };
  try {
    await r.hub.stop(key);
    await settle();
  } finally {
    r.store.listJobs = list;
  }
  const state = (id: string) => r.store.getJob(id)!.state;
  assert.deepEqual([state("build"), state("watch"), state("page")], ["stopped", "stopped", "running"]);
  assert.equal(r.chat.lastText(), "已停止当前任务");
  await r.close();
});

test("archiving stops its active jobs without reading its job history", async () => {
  const r = new Rig();
  const list = r.store.listJobs;
  try {
    const key = "archive-jobs";
    r.store.insertSession({ key, connect: "cl", runtime: "claude", profile: "cc", workspace: r.dir, token: key, createdAt: 1, lastActiveAt: 1 });
    const add = (id: string, state: string, port: number | null, watch: boolean, startedAt: number, sessionKey = key) =>
      r.store.insertJob({ ...watchJob(sessionKey), id, token: `t-${id}`, state, port, watch, startedAt });
    for (let i = 0; i < 200; i++) add(`old-${i}`, "exited", null, false, i);
    add("watch", "running", null, true, 201);
    add("command", "running", null, false, 202);
    add("service", "running", 47123, false, 203);
    add("restarting", "exited", 47124, false, 204);
    add("stopped", "stopped", 47125, false, 205);
    add("other", "running", null, false, 206, "another-session");
    const stopped: string[] = [];
    r.hub.setJobs({ stop: async (id) => { stopped.push(id); r.store.jobEnded(id, "stopped", null); return r.store.getJob(id)!; } });
    r.store.listJobs = () => { throw new Error("the session's job history was read"); };
    await r.hub.actor(r.store.getSession(key)!).putAway();
    assert.deepEqual(stopped, ["restarting", "service", "command", "watch"]);
    assert.equal(r.store.getJob("other")!.state, "running");
    assert.equal(r.store.getJob("stopped")!.state, "stopped");
  } finally {
    r.store.listJobs = list;
    await r.close();
  }
});

test("a turn that cannot start is not left starting, and stop clears what is still said to be under way", async () => {
  const r = new Rig();
  r.claude.refuses = "the station this subscription is signed in on did not lend it: station mesh is not ready";
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  // (what a stream opening is told of it now: its steps and what is said to be under way)
  const phase = async () => {
    await r.hub.live.idle();
    return (((await r.hub.live.nowOf([key]))[key] ?? []).find((l: any) => l.type === "steps") as any)?.phase;
  };
  assert.equal(await phase(), null, "the failed start ended what was said to be starting");
  assert.equal(r.hub.processState(key), "cold");
  assert.equal(r.hub.readProcesses().get(key), "coldFailed");
  assert.equal(r.store.pendingMessages(key).length, 1, "the message remains available for a later attempt");
  // What the station said of it is its own, in English: not said; that it could not start is.
  assert.equal(r.chat.lastText(), "⚠️ 无法启动 agent\n\n```\nthe station this subscription is signed in on did not lend it: station mesh is not ready\n```");
  // Said to be under way some other way: stop, with nothing running, clears it.
  r.hub.live.event(key, { kind: "phase", phase: "starting" });
  assert.notEqual(await phase(), null);
  await r.hub.stop(key);
  await settle();
  assert.equal(await phase(), null);
  await r.close();
});

test("a session on a Kimi sign-in whose token cannot be made current opens no process, and the person is told to sign in again", async () => {
  const r = new Rig();
  r.edit((raw) => raw.profiles.push({ id: "kc", name: "Kimi Code", runtime: "claude", home: "homes/kc", env: {}, access: { kind: "api-provider", provider: "kimi-code", login: true } }));
  try {
    // The accounts module is not part of a test rig's hub: its answer for a sign-in whose token cannot be made
    // current stands in (accounts/index.ts `keyReady`).
    r.hub.accounts.setKeyReady(async () => ({ key: "station.profile.kimiSignInAgain" }));
    const [, thread] = await newSession(r.hub, { runtime: "claude", createdBy: "local", profile: "kc" });
    sayIn(r.hub, thread.id, "local", "hello");
    await settle();
    // A runtime handed that token would fail every request with it: none starts, and the chat says what to do.
    assert.equal(r.claude.count(), 0);
    assert.match(r.store.entriesBefore(thread.id, null, 1).at(-1)!.text ?? "", /Kimi 登录已失效或无法续期/);
  } finally {
    await r.close();
  }
});

test("a failed start keeps its message for the next successful attempt", async () => {
  const r = new Rig();
  r.claude.refuses = "no profile can run here";
  const m = message({ text: "first message" });
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  assert.equal(r.hub.readProcesses().get(key), "coldFailed");
  assert.equal(r.store.pendingMessages(key).length, 1);
  r.claude.refuses = null;
  await r.accept(reply(m, "1700000099.000000", "try again"));
  await settle();
  assert.equal(r.hub.readProcesses().get(key), "running");
  assert.equal(r.store.pendingMessages(key).length, 0);
  assert.ok(r.claude.last().prompts.some((p) => p.includes("first message")));
  assert.ok(r.claude.last().prompts.some((p) => p.includes("try again")));
  await r.close();
});

test("a failed start takes its pending message when a profile is made available to its workspace", async () => {
  const r = new Rig({ workspaces: ["home", "joined"] });
  r.hub.profilesChanged();
  r.edit((raw) => { raw.connects[0].workspace = "joined"; });
  const m = message({ text: "first turn" });
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_state", { kind: "all_done", done: "first turn finished" });
  r.claude.last().complete();
  await settle();
  await r.hub.evict(key);
  r.edit((raw) => { raw.profiles = raw.profiles.filter((p: any) => p.id !== "cc"); });
  r.hub.profilesChanged();
  await r.accept(reply(m, "1700000099.000000", "waiting for the account"));
  await settle();
  assert.equal(r.hub.readProcesses().get(key), "coldFailed");
  assert.equal(r.store.pendingMessages(key).length, 1);

  // A copy lent only to the home workspace cannot wake a chat in the joined workspace.
  r.edit((raw) => raw.profiles.push({ id: "lent", runtime: "claude", home: "homes/lent", share: { borrowed: true, workspaces: ["home"] } }));
  r.hub.profilesChanged();
  await settle();
  assert.equal(r.hub.readProcesses().get(key), "coldFailed");
  assert.equal(r.store.pendingMessages(key).length, 1);

  // The owner's grant is an in-place config edit. It wakes the waiting message without another user reply.
  r.edit((raw) => raw.profiles.find((p: any) => p.id === "lent").share.workspaces.push("joined"));
  r.hub.profilesChanged();
  await settle();
  assert.equal(r.hub.readProcesses().get(key), "running");
  assert.equal(r.store.pendingMessages(key).length, 0);
  assert.equal(r.claude.last().options.profile.id, "lent");
  assert.ok(r.claude.last().prompts.some((p) => p.includes("waiting for the account")));
  await r.close();
});

function assertUnavailableAccountNotice(r: Rig, m: ReturnType<typeof message>, key: string, reason: string) {
  const thread = r.thread(m.channel, m.threadTs);
  const [last] = r.store.entriesBefore(thread.id, null, 1);
  const words = `⚠️ 无法启动 agent：${reason}`;
  assert.equal(r.chat.lastText(), words);
  assert.equal(last?.text, words);
  assert.deepEqual(last?.noticeCode, {
    key: "station.notice.cannotStartWhy",
    args: { why: { key, args: { runtime: "Claude Code" } } },
    failed: true,
  });
}

test("borrowed profile withdrawal disposes an idle process and regrant delivers its pending input", async () => {
  const r = new Rig({ workspaces: ["home"] });
  try {
    r.edit((raw) => { raw.profiles[0].share = { borrowed: true, workspaces: ["home"] }; });
    r.hub.profilesChanged();
    const m = message();
    await r.accept(m);
    await settle();
    const key = sessionKey("cl", "C1", m.threadTs);
    const old = r.claude.last();
    const promptsBeforeWithdrawal = old.prompts.length;
    await r.call(key, "chat_state", { kind: "all_done", done: "answered" });
    old.complete();
    await settle();
    assert.equal(r.hub.processState(key), "warm");

    const copy = r.raw.profiles[0];
    r.edit((raw) => { raw.profiles = raw.profiles.filter((p: { id: string }) => p.id !== "cc"); });
    r.hub.profilesChanged();
    await settle();
    assert.ok(old.disposed, "deleting the last copy retires the idle runtime without another message");
    assert.equal(r.claude.count(), 1);

    await r.accept(reply(m, "9999.1", "please continue"));
    await settle();
    assert.equal(r.hub.readProcesses().get(key), "coldFailed");
    assert.equal(r.store.pendingMessages(key).length, 1);
    assert.equal(r.claude.count(), 1);
    assert.equal(old.prompts.length, promptsBeforeWithdrawal);
    assert.equal(old.steers.length, 0);
    assertUnavailableAccountNotice(r, m, "station.refused.profile.noneForRuntime", "这台 station 还没有可运行 Claude Code 的 Profile，请先在 Profile 中添加一个，再试一次");
    r.edit((raw) => { raw.profiles.push(copy); });
    r.hub.profilesChanged();
    await settle();
    const next = r.claude.last();
    assert.notEqual(next, old);
    assert.equal(next.options.profile.id, "cc");
    assert.equal(next.prompts.length, 1);
    assert.match(next.prompts[0]!, /please continue/);
    assert.equal(r.store.pendingMessages(key).length, 0);
  } finally { await r.close(); }
});

for (const { name, availability, reason, notice } of [
  {
    name: "disabled",
    availability: { enabled: false },
    reason: "能运行 Claude Code 的账号都已停用，请先启用一个账号再试。",
    notice: "station.session.allProfilesDisabled",
  },
  {
    name: "withheld from the workspace",
    availability: { withheld: ["home"] },
    reason: "此 workspace 的对话没有可运行 Claude Code 的 Profile：请 station 所属 workspace 的管理员为某个 Profile 勾选此 workspace",
    notice: "station.session.noProfileHere",
  },
]) {
  test(`borrowed profile withdrawal explains why the existing local account is ${name}`, async () => {
    const r = new Rig({ workspaces: ["home"] });
    try {
      r.edit((raw) => {
        raw.profiles[0].share = { borrowed: true, workspaces: ["home"] };
        raw.profiles.push({ id: "local-claude", runtime: "claude", home: "homes/local-claude", models: ["opus"], ...availability });
      });
      r.hub.profilesChanged();
      const m = message();
      await r.accept(m);
      await settle();
      const key = sessionKey("cl", m.channel, m.threadTs);
      const old = r.claude.last();
      assert.equal(old.options.profile.id, "cc");
      await r.call(key, "chat_state", { kind: "all_done", done: "answered" });
      old.complete();
      await settle();
      const promptsBeforeWithdrawal = old.prompts.length;

      r.edit((raw) => { raw.profiles = raw.profiles.filter((p: { id: string }) => p.id !== "cc"); });
      r.hub.profilesChanged();
      await settle();
      assert.ok(old.disposed);
      await r.accept(reply(m, "9999.1", "please continue"));
      await settle();

      assert.equal(r.claude.count(), 1);
      assert.equal(old.prompts.length, promptsBeforeWithdrawal);
      assert.equal(old.steers.length, 0);
      assert.equal(r.store.pendingMessages(key).length, 1);
      assertUnavailableAccountNotice(r, m, notice, reason);
    } finally { await r.close(); }
  });
}

test("borrowed profile withdrawal moves the next message to an existing local account for the same model", async () => {
  const r = new Rig({ workspaces: ["home"] });
  try {
    r.edit((raw) => {
      raw.profiles[0].share = { borrowed: true, workspaces: ["home"] };
      raw.profiles[0].models = ["opus"];
      raw.profiles.push({ id: "local-claude", runtime: "claude", home: "homes/local-claude", models: ["opus"] });
    });
    r.hub.profilesChanged();
    const [key, thread] = await newSession(r.hub, { ...chat(), ws: "home", model: "opus", profile: "cc" });
    r.store.setSessionProfile(key, "cc", false, null);
    sayIn(r.hub, thread.id, "local", "first input");
    await settle();
    const old = r.claude.last();
    assert.equal(old.options.profile.id, "cc");
    assert.ok(r.hub.profilesIn("home").some((p) => p.id === "local-claude"));
    await r.call(key, "chat_state", { kind: "all_done", done: "answered" });
    old.complete();
    await settle();
    const promptsBeforeWithdrawal = old.prompts.length;

    r.edit((raw) => { raw.profiles = raw.profiles.filter((p: { id: string }) => p.id !== "cc"); });
    r.hub.profilesChanged();
    await settle();
    assert.ok(old.disposed);
    assert.equal(r.claude.count(), 1);

    sayIn(r.hub, thread.id, "local", "please continue");
    await settle();
    assert.equal(r.claude.count(), 2);
    assert.equal(old.prompts.length, promptsBeforeWithdrawal);
    assert.equal(old.steers.length, 0);
    const next = r.claude.last();
    assert.equal(next.options.profile.id, "local-claude");
    assert.equal(next.prompts.length, 1);
    assert.match(next.prompts[0]!, /please continue/);
    assert.equal(r.store.pendingMessages(key).length, 0);
  } finally { await r.close(); }
});

test("borrowed profile withdrawal narrows a copy only in the workspace removed from its scope", async () => {
  const r = new Rig({ workspaces: ["home", "joined"] });
  try {
    r.edit((raw) => { raw.profiles[0].share = { borrowed: true, workspaces: ["home", "joined"] }; });
    r.hub.profilesChanged();
    const [home, homeThread] = await newSession(r.hub, chat());
    const [joined, joinedThread] = await newSession(r.hub, { ...chat(), ws: "joined" });
    sayIn(r.hub, homeThread.id, "local", "home turn");
    sayIn(r.hub, joinedThread.id, "local", "joined turn");
    await settle();
    const homeAgent = opened(r.claude, home)!;
    const joinedAgent = opened(r.claude, joined)!;
    for (const [key, agent] of [[home, homeAgent], [joined, joinedAgent]] as const) {
      assert.equal(agent.options.profile.id, "cc");
      await r.call(key, "chat_state", { kind: "all_done", done: "answered" });
      agent.complete();
    }
    await settle();

    r.edit((raw) => { raw.profiles[0].share.workspaces.splice(1, 1); });
    r.hub.profilesChanged();
    await settle();
    assert.ok(joinedAgent.disposed);
    assert.ok(!homeAgent.disposed);
    sayIn(r.hub, homeThread.id, "local", "another home turn");
    await settle();
    assert.equal(r.claude.count(), 2);
    assert.match(homeAgent.prompts[1]!, /another home turn/);
  } finally { await r.close(); }
});

test("borrowed profile withdrawal stops the active turn and delivers queued input on an eligible account", async () => {
  const r = new Rig({ workspaces: ["home"] });
  try {
    r.edit((raw) => { raw.profiles[0].share = { borrowed: true, workspaces: ["home"] }; });
    r.hub.profilesChanged();
    const m = message({ text: "original request" });
    await r.accept(m);
    await settle();
    const key = sessionKey("cl", "C1", m.threadTs);
    const old = r.claude.last();
    assert.ok(old.busyNow);
    old.unsteerable = true;
    await r.accept(reply(m, "9999.1", "one more thing"));
    await settle();
    assert.equal(r.store.pendingMessages(key).length, 1);

    r.edit((raw) => {
      raw.profiles[0].share.workspaces = [];
      raw.profiles.push({ id: "local-claude", runtime: "claude", home: "homes/local-claude" });
    });
    r.hub.profilesChanged();
    await settle();
    assert.equal(old.aborts, 1);
    assert.equal(r.store.pendingMessages(key).length, 1);
    old.end({ kind: "aborted" });
    await settle();
    assert.ok(old.disposed);
    const next = r.claude.last();
    assert.equal(next.options.profile.id, "local-claude");
    assert.deepEqual(next.prompts.map((prompt) => prompt.includes("one more thing")), [true]);
    assert.equal(r.store.pendingMessages(key).length, 0);
    await r.hub.actors.get(key)!.profileWithdrawn("cc");
    assert.equal(next.aborts, 0, "a delayed withdrawal for the former account leaves the replacement running");
    assert.ok(!next.disposed);
  } finally { await r.close(); }
});

test("borrowed profile withdrawal with no replacement stops the turn and delivers only queued input after regrant", async () => {
  const r = new Rig({ workspaces: ["home"] });
  try {
    r.edit((raw) => { raw.profiles[0].share = { borrowed: true, workspaces: ["home"] }; });
    r.hub.profilesChanged();
    const m = message({ text: "original request" });
    await r.accept(m);
    await settle();
    const key = sessionKey("cl", "C1", m.threadTs);
    const old = r.claude.last();
    assert.match(old.prompts[0]!, /original request/);
    old.unsteerable = true;
    await r.accept(reply(m, "9999.1", "queued follow-up"));
    await settle();

    const copy = r.raw.profiles[0];
    r.edit((raw) => { raw.profiles = raw.profiles.filter((p: { id: string }) => p.id !== "cc"); });
    r.hub.profilesChanged();
    await settle();
    assert.equal(old.aborts, 1);
    old.end({ kind: "aborted" });
    await settle();
    assert.ok(old.disposed);
    assert.equal(r.claude.count(), 1);
    assert.equal(r.hub.readProcesses().get(key), "coldFailed");
    assert.equal(r.store.pendingMessages(key).length, 1);
    assert.match(r.chat.lastText() ?? "", /无法启动 agent/);

    r.edit((raw) => { raw.profiles.push(copy); });
    r.hub.profilesChanged();
    await settle();
    const next = r.claude.last();
    assert.equal(r.claude.count(), 2);
    assert.equal(next.options.profile.id, "cc");
    assert.equal(next.prompts.length, 1);
    assert.match(next.prompts[0]!, /queued follow-up/);
    assert.doesNotMatch(next.prompts[0]!, /original request|Check where you were/);
    assert.equal(r.store.pendingMessages(key).length, 0);
  } finally { await r.close(); }
});

test("borrowed profile withdrawal retires a waiting process but preserves its wait and background work context", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock, workspaces: ["home"] });
  try {
    r.edit((raw) => { raw.profiles[0].share = { borrowed: true, workspaces: ["home"] }; });
    r.hub.profilesChanged();
    const m = message();
    await r.accept(m);
    await settle();
    const key = sessionKey("cl", "C1", m.threadTs);
    const old = r.claude.last();
    await r.call(key, "chat_state", { kind: "waiting", seconds: 60, for: "background checks" });
    old.tasks = [{ id: "b1", kind: "command", description: "run checks" }];
    old.complete();
    await settle();
    assert.ok(!old.disposed);

    r.edit((raw) => {
      raw.profiles[0].share.workspaces = [];
      raw.profiles.push({ id: "local-claude", runtime: "claude", home: "homes/local-claude" });
    });
    r.hub.profilesChanged();
    await settle();
    assert.ok(old.disposed, "the waiting process no longer has access to its old account");
    assert.deepEqual([r.store.lastTurn(key)?.declared, r.claude.count()], ["waiting", 1]);

    await time.adjust(61_000);
    await settle();
    const next = r.claude.last();
    assert.equal(next.options.profile.id, "local-claude");
    assert.match(next.prompts[0]!, /waiting on work you started/);
    assert.match(next.prompts[0]!, /run checks/);
  } finally { await r.close(); }
});

test("borrowed profile withdrawal rejects an opening process before it gets its first prompt", async () => {
  const r = new Rig({ workspaces: ["home"] });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    r.edit((raw) => { raw.profiles[0].share = { borrowed: true, workspaces: ["home"] }; });
    r.hub.profilesChanged();
    const open = r.claude.open.bind(r.claude);
    r.claude.open = async (options, listener) => {
      if (options.profile.id === "cc") {
        entered.resolve();
        await release.promise;
      }
      return open(options, listener);
    };
    const m = message({ text: "deliver this once" });
    await r.accept(m);
    await given(entered.promise, "the original account is opening");
    const key = sessionKey("cl", "C1", m.threadTs);
    assert.equal(r.store.pendingMessages(key).length, 1);

    r.edit((raw) => {
      raw.profiles[0].share.workspaces = [];
      raw.profiles.push({ id: "local-claude", runtime: "claude", home: "homes/local-claude" });
    });
    r.hub.profilesChanged();
    release.resolve();
    await settle();
    const old = r.claude.sessions[0]!;
    const next = r.claude.last();
    assert.ok(old.disposed);
    assert.deepEqual(old.prompts, []);
    assert.equal(next.options.profile.id, "local-claude");
    assert.equal(next.prompts.length, 1);
    assert.match(next.prompts[0]!, /deliver this once/);
    assert.equal(r.store.pendingMessages(key).length, 0);
  } finally {
    release.resolve();
    await r.close();
  }
});

test("a profile made available while a start is failing retries after that failure", async () => {
  const r = new Rig();
  r.hub.profilesChanged();
  const open = r.claude.open.bind(r.claude);
  let rejectStart: (error: Error) => void = () => {};
  let opened: () => void = () => {};
  const opening = new Promise<void>((resolve) => { opened = resolve; });
  r.claude.open = () => { opened(); return new Promise((_, reject) => { rejectStart = reject; }); };
  const m = message({ text: "still waiting" });
  await r.accept(m);
  await opening;
  const key = sessionKey("cl", "C1", m.threadTs);
  r.edit((raw) => { raw.profiles = raw.profiles.filter((p: any) => p.id !== "cc"); });
  r.hub.profilesChanged();
  r.edit((raw) => raw.profiles.push({ id: "new", runtime: "claude", home: "homes/new" }));
  r.hub.profilesChanged();
  r.claude.open = open;
  rejectStart(new Error("the old profile disappeared"));
  await settle();
  assert.equal(r.hub.readProcesses().get(key), "running");
  assert.equal(r.store.pendingMessages(key).length, 0);
  assert.equal(r.claude.last().options.profile.id, "new");
  assert.ok(r.claude.last().prompts.some((p) => p.includes("still waiting")));
  await r.close();
});

test("a new available profile wakes a failure even if another profile was already eligible", async () => {
  const r = new Rig();
  r.hub.profilesChanged();
  const open = r.claude.open.bind(r.claude);
  let opens = 0;
  r.claude.open = (o, e) => { opens++; return open(o, e); };
  r.claude.refuses = "the original account cannot start";
  const m = message({ text: "try once an account is available" });
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  assert.equal(r.hub.readProcesses().get(key), "coldFailed");
  r.edit((raw) => { raw.profiles[0].name = "renamed"; });
  r.hub.profilesChanged();
  await settle();
  assert.equal(opens, 1, "an unrelated edit does not retry a failure");
  // Revoked before the actor's queue is flushed: the old eligible profile does not make this grant count.
  r.edit((raw) => raw.profiles.push({ id: "cc2", runtime: "claude", home: "homes/cc2" }));
  r.hub.profilesChanged();
  r.edit((raw) => { raw.profiles = raw.profiles.filter((p: any) => p.id !== "cc2"); });
  r.hub.profilesChanged();
  await settle();
  assert.equal(opens, 1, "a revoked grant does not wake the pending start");
  r.claude.refuses = null;
  r.edit((raw) => raw.profiles.push({ id: "cc2", runtime: "claude", home: "homes/cc2" }));
  r.hub.profilesChanged();
  await settle();
  assert.equal(opens, 2);
  assert.equal(r.hub.readProcesses().get(key), "running");
  assert.equal(r.store.pendingMessages(key).length, 0);
  await r.close();
});

test("flipping a profile's claudeArtifacts recycles only live Claude sessions on that profile", async () => {
  const r = new Rig();
  r.hub.profilesChanged();
  const m = message({ text: "first turn" });
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_state", { kind: "all_done", done: "first turn finished" });
  r.claude.last().complete();
  await settle();
  const first = r.claude.last();
  assert.equal(first.options.profile.claudeArtifacts, true);

  // Flip claudeArtifacts to false on cc: actor recycles the idle process.
  r.edit((raw) => { raw.profiles.find((p: any) => p.id === "cc").claudeArtifacts = false; });
  r.hub.profilesChanged();
  await settle();
  assert.equal(first.disposed, true, "old Claude process recycled after claudeArtifacts flip");

  // Next turn opens a fresh Claude process with claudeArtifacts: false.
  await r.accept(reply(m, "1700000099.000000", "second turn"));
  await settle();
  const second = r.claude.last();
  assert.notEqual(second, first);
  assert.equal(second.options.profile.claudeArtifacts, false);
  await r.close();
});

test("a turn that cannot start is said once until a person speaks, whatever the reason each time", async () => {
  const r = new Rig();
  r.claude.refuses = "the runner did not start: one";
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const said = () => r.chat.posts.filter((p: any) => String(p[1]).startsWith("⚠️")).length;
  assert.equal(said(), 1);
  r.claude.refuses = "the runner did not start: another";
  r.hub.notify(key, "a job ended");
  await settle();
  r.claude.refuses = "the runner did not start: one";
  r.hub.notify(key, "a job ended");
  await settle();
  assert.equal(said(), 1);
  await r.accept(message({ ts: "1700000099.000000", threadTs: m.threadTs }));
  await settle();
  assert.equal(said(), 2);
  await r.close();
});

test("claude auth retries once, then reports the profile and does not loop", async () => {
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const first = r.claude.last();
  first.end({ kind: "failed", reason: "auth", message: "401 Missing API key" });
  await settle();
  const retry = r.claude.last();
  assert.ok(first.disposed);
  assert.equal(r.claude.count(), 2);
  assert.equal(retry.options.resume, first.sessionId);
  assert.deepEqual(retry.prompts.map(untimed), [GO_ON_AFTER_AUTH]);
  assert.ok(!r.chat.texts().some((t) => t.includes("认证失败")));
  retry.end({ kind: "failed", reason: "auth", message: "401 Missing API key" });
  await settle();
  assert.equal(r.claude.count(), 2, "a persistent auth failure must stop, not loop");
  // Said as what it means and what to do, not in the runtime's words (those go with the turn, for a report).
  assert.equal(r.chat.lastText(), "⚠️ 账号认证失败：重新登录\n\n```\n401 Missing API key\n```");
  assert.equal(r.claude.last().prompts.length, 1);
  // The notice says whose sign-in failed, for the clients to link that profile's page; another failure is no profile's.
  const thread = r.thread("C1", m.threadTs);
  const last = () => r.store.entriesBefore(thread.id, null, 1).pop()!;
  assert.deepEqual([last().authorKind, last().profile], ["station", "cc"]);
  await r.accept(reply(m, "9999.2", "<@UBOT> again", { addressed: true }));
  await settle();
  r.claude.last().end({ kind: "failed", reason: "exited", message: "exit 1" });
  await settle();
  assert.ok(matches(r.chat.lastText(), ["意外退出"]));
  assert.equal(last().profile, null);
  await r.close();
});

test("a sign-in that failed has its account checked again first: one whose login is over is left, and the turn goes on on another", async () => {
  const r = new Rig();
  r.edit((raw) => {
    raw.profiles[0].models = ["opus"];
    raw.profiles.push({ ...raw.profiles[0], id: "cc2", name: "second" });
  });
  let over = false;
  const checked: string[] = [];
  r.hub.accounts.setHealth((id) => (id === "cc" && over ? { check: { state: "login", detail: "", models: null, checkedAt: 0 } } : {}));
  r.hub.accounts.setRecheck(async (id) => {
    checked.push(id);
    over = true;
  });
  await r.accept(message());
  await settle();
  const first = r.claude.last();
  assert.equal(first.options.profile.id, "cc");
  first.end({ kind: "failed", reason: "auth", message: "401 OAuth token has expired" });
  await settle();
  assert.deepEqual(checked, ["cc"]);
  assert.ok(first.disposed);
  const next = r.claude.last();
  assert.equal(next.options.profile.id, "cc2");
  assert.ok(matches(next.prompts[0]!, [GO_ON_AFTER_AUTH]), next.prompts[0]);
  assert.ok(!r.chat.texts().some((t) => t.includes("认证失败")), "it just goes on");
  await r.close();
});

test("an outdated Codex is updated before the failed conversation continues, only once", async () => {
  const r = new Rig();
  let finish!: () => void;
  let calls = 0;
  const updating = new Promise<void>((resolve) => { finish = resolve; });
  Object.assign(r.hub.deps, { updateOldCodex: async () => { calls++; await updating; } });
  const m = message();
  await r.accept(m, "gpt");
  await settle();
  const first = r.codex.last();
  const error = `{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The 'gpt-6-astra' model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again."}}`;
  first.end({ kind: "failed", reason: "model", message: error });
  await settle();
  assert.equal(calls, 1);
  assert.equal(r.gptChat.lastText(), "Codex 版本过旧，正在更新，更新后将重试");
  assert.equal(r.codex.count(), 1, "the conversation waits for the update");
  await r.accept(reply(m, "9999.2", "also check the tests", { addressed: true }), "gpt");
  await settle();
  assert.equal(r.codex.count(), 1, "a message during the update waits for the new executable");
  finish();
  await settle();
  const retry = r.codex.last();
  assert.equal(r.codex.count(), 2);
  assert.equal(retry.options.resume, first.sessionId);
  assert.ok(retry.prompts[0]!.includes("Continue the unfinished work"));
  assert.ok(retry.steers.some((text) => text.includes("also check the tests")), "the new message reaches the resumed turn");
  retry.end({ kind: "failed", reason: "model", message: error });
  await settle();
  assert.equal(calls, 1, "a persistent version refusal must not loop");
  assert.equal(r.codex.count(), 2);
  await r.close();
});

test("an update failure explains the cause; unrelated model errors never install software", async () => {
  const r = new Rig();
  let calls = 0;
  Object.assign(r.hub.deps, { updateOldCodex: async () => { calls++; throw new Error("npm: permission denied"); } });
  const m = message();
  await r.accept(m, "gpt");
  await settle();
  const error = "The 'gpt-6-astra' model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again.";
  r.codex.last().end({ kind: "failed", reason: "model", message: error });
  await settle();
  assert.equal(calls, 1);
  assert.equal(r.gptChat.lastText(), "⚠️ Codex 更新失败：npm: permission denied");
  assert.equal(r.codex.count(), 1);
  await r.accept(reply(m, "9999.2", "try another model", { addressed: true }), "gpt");
  await settle();
  r.codex.last().end({ kind: "failed", reason: "model", message: "model not supported" });
  await settle();
  assert.equal(calls, 1);
  await r.close();
});

test("stopping while Codex updates prevents the failed conversation from restarting", async () => {
  const r = new Rig();
  let finish!: () => void;
  const updating = new Promise<void>((resolve) => { finish = resolve; });
  Object.assign(r.hub.deps, { updateOldCodex: async () => updating });
  const m = message();
  await r.accept(m, "gpt");
  await settle();
  r.codex.last().end({ kind: "failed", reason: "model", message: "The 'gpt-6-astra' model requires a newer version of Codex. Please upgrade to the latest app or CLI and try again." });
  await settle();
  await r.hub.stop(sessionKey("gpt", m.channel, m.threadTs));
  finish();
  await settle();
  assert.equal(r.codex.count(), 1);
  await r.close();
});

test("Codex authentication failure moves an automatic session and continues once", async () => {
  const r = new Rig();
  r.edit((raw) => {
    const first = raw.profiles.find((p: any) => p.id === "cx");
    first.models = ["gpt-x"];
    raw.profiles.push({ ...first, id: "cx2", name: "second" });
    raw.connects.find((c: any) => c.id === "gpt").bind = { runtime: "codex", model: "gpt-x", profile: "cx" };
  });
  let refused = false;
  const checked: string[] = [];
  r.hub.accounts.setHealth((id) => id === "cx" && refused ? { check: { state: "login" } } : {});
  r.hub.accounts.setRecheck(async (id) => { checked.push(id); refused = true; });
  const m = message();
  await r.accept(m, "gpt");
  await settle();
  const first = r.codex.last();
  assert.equal(first.options.profile.id, "cx");
  r.store.setSessionProfile(sessionKey("gpt", m.channel, m.threadTs), "cx", false);
  first.end({ kind: "failed", reason: "auth", message: "401 token_revoked" });
  await settle();
  const retry = r.codex.last();
  assert.equal(retry.options.profile.id, "cx2");
  assert.ok(retry.prompts[0]!.includes(GO_ON_AFTER_AUTH));
  retry.end({ kind: "failed", reason: "auth", message: "401 token_revoked" });
  await settle();
  // (cx2's recheck here says nothing against it: tried once more on it, FB-44's chain; refused again there, it is
  // rechecked as over, `force`, and with no profile left untried the failure is reported)
  assert.equal(r.codex.count(), 3, "tried once more on a profile its recheck did not find over");
  r.codex.last().end({ kind: "failed", reason: "auth", message: "401 token_revoked" });
  await settle();
  assert.equal(r.codex.count(), 3, "a failure on every profile is reported, not retried indefinitely");
  assert.deepEqual(checked, ["cx", "cx2", "cx2"]);
  await r.close();
});

test("a runtime not installed is said about it, and what waited goes on once it is installed", async () => {
  const r = new Rig();
  r.claude.missing = true;
  const m = message();
  await r.accept(m);
  await settle();
  assert.equal(r.chat.lastText(), "⚠️ 无法启动 agent：此 station 尚未安装 Claude Code");
  // The notice says which runtime, for the clients to offer installing it; the message waits.
  const thread = r.thread("C1", m.threadTs);
  const last = r.store.entriesBefore(thread.id, null, 1).pop()!;
  assert.deepEqual([last.authorKind, last.runtime, last.profile], ["station", "claude", null]);
  assert.equal(r.claude.count(), 0);
  // Tried again with nothing said since (a restart gives it what waits): not said again.
  r.hub.installed("claude");
  await settle();
  assert.equal(r.store.entriesAfter(thread.id, last.n).length, 0, "the same notice is not said twice in a row");
  // Another runtime installed: nothing of this session's goes on.
  r.claude.missing = false;
  r.hub.installed("codex");
  await settle();
  assert.equal(r.claude.count(), 0);
  r.hub.installed("claude");
  await settle();
  assert.equal(r.claude.count(), 1);
  assert.ok(r.claude.last().prompts[0]!.includes(m.text), r.claude.last().prompts[0]);
  await r.close();
});

test("a runtime installed that still fails to start is said, though its missing was said before in the same words first", async () => {
  const r = new Rig();
  r.claude.missing = true;
  const open = r.claude.open.bind(r.claude);
  let opens = 0;
  r.claude.open = (o, e) => (opens++, open(o, e));
  const m = message();
  await r.accept(m);
  await settle();
  const warned = () => r.chat.texts().filter((t: string) => t.startsWith("⚠️"));
  assert.deepEqual(warned(), ["⚠️ 无法启动 agent：此 station 尚未安装 Claude Code"]);
  // Installed, and it ends as it starts: said, not taken for the missing notice it begins like.
  r.claude.missing = false;
  r.claude.refuses = "claude session is closed";
  r.hub.installed("claude");
  await settle();
  assert.equal(opens, 2);
  const failed = "⚠️ 无法启动 agent\n\n```\nclaude session is closed\n```";
  assert.deepEqual(warned(), ["⚠️ 无法启动 agent：此 station 尚未安装 Claude Code", failed]);
  // Failing so again with nothing said since: not said twice.
  r.hub.installed("claude");
  await settle();
  assert.equal(opens, 3);
  assert.deepEqual(warned(), ["⚠️ 无法启动 agent：此 station 尚未安装 Claude Code", failed]);
  await r.close();
});

test("a turn that could not start is started once on what waits, however many wakes came meanwhile; what comes after starts it again", async () => {
  const r = new Rig();
  const open = r.claude.open.bind(r.claude);
  let opens = 0;
  let stuck: (e: Error) => void = () => {};
  let asked: () => void = () => {};
  // (as `agy acp` that never answers initialize: the start waits, then fails; `settle` would wait on it, so its being
  // asked is waited for instead)
  const opening = () => new Promise<void>((resolve) => (asked = resolve));
  r.claude.open = () => {
    opens++;
    asked();
    return new Promise((_, reject) => (stuck = reject));
  };
  let next = opening();
  const m = message();
  await r.accept(m);
  await next;
  assert.equal(opens, 1);
  // Woken again and again while that start waits (turns let go, a runtime installed): each queued behind it.
  r.hub.installed("claude");
  r.hub.hold("drain");
  r.hub.release("drain");
  r.hub.installed("claude");
  stuck(new Error("no answer to init in 120 s"));
  await settle();
  assert.equal(opens, 1, "the wakes queued behind the start that failed start nothing on the same messages");
  // A wake of its own after the failure tries again.
  next = opening();
  r.hub.installed("claude");
  await next;
  assert.equal(opens, 2);
  stuck(new Error("no answer to init in 120 s"));
  await settle();
  // So does a message after it, with the runtime there now.
  r.claude.open = (o, e) => (opens++, open(o, e));
  await r.accept(message({ ts: "1700000000.000200", threadTs: m.threadTs, text: "again" }));
  await settle();
  assert.equal(opens, 3);
  assert.equal(r.claude.count(), 1);
  await r.close();
});

test("a station starting with a message waiting starts one turn on it, cut-off turns found while turns are held", async () => {
  const r = new Rig();
  let opens = 0;
  r.claude.open = async () => {
    opens++;
    throw new Error("no answer to init in 120 s");
  };
  r.hub.hold("starting");
  const m = message();
  await r.accept(m);
  await settle();
  assert.equal(opens, 0);
  // As agents.ts `start` does now: recovered while held, then let go.
  r.hub.recover();
  r.hub.release("starting");
  await settle();
  assert.equal(opens, 1);
  // And as it did before (let go, then recovered): still once.
  r.hub.hold("starting");
  await r.accept(message({ ts: "1700000000.000300", threadTs: m.threadTs, text: "more" }));
  await settle();
  const before = opens;
  r.hub.release("starting");
  r.hub.recover();
  await settle();
  assert.equal(opens, before + 1);
  await r.close();
});

test("claude auth recovers without replaying input, and a later turn can recover again", async () => {
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const key = r.claude.last().options.route;
  for (const expected of [2, 3]) {
    r.claude.last().end({ kind: "failed", reason: "auth", message: "401 expired token" });
    await settle();
    assert.equal(r.claude.count(), expected);
    assert.deepEqual(r.claude.last().prompts.map(untimed), [GO_ON_AFTER_AUTH]);
    await r.call(key, "chat_state", { kind: "all_done", done: "测试任务已完成，没有剩余工作" });
    r.claude.last().complete();
    await settle();
    assert.ok(!r.chat.texts().some((t) => t.includes("认证失败")));
    if (expected === 2) {
      await r.accept(reply(m, "9999.2", "<@UBOT> next task", { addressed: true }));
      await settle();
    }
  }
  await r.close();
});

test("claude auth does not restart stopped, held or declared work", async () => {
  for (const mode of ["stop", "hold", "declared"]) {
    const r = new Rig();
    const m = message();
    await r.accept(m);
    await settle();
    if (mode === "stop") await r.accept(reply(m, "9999.2", "<@UBOT> -stop", { addressed: true }));
    else if (mode === "hold") r.hub.hold("drain");
    else await r.call(r.claude.last().options.route, "chat_state", { kind: "all_done", done: "测试任务已完成，没有剩余工作" });
    await settle();
    r.claude.last().end({ kind: "failed", reason: "auth", message: "401" });
    await settle();
    assert.equal(r.claude.count(), 1, mode);
    await r.close();
  }
});

/// A rig whose `cl` connect runs `runtime`: Claude Code as it is, or the Antigravity CLI on a fake driver of its own.
const authRig = async (runtime: "claude" | "agy") => {
  const r = new Rig();
  if (runtime === "claude") return { r, driver: r.claude };
  const driver = new FakeDriver("agy");
  await r.hub.shutdown();
  r.edit((raw) => {
    raw.profiles.push({ id: "ag", runtime: "agy", home: "homes/ag", access: { kind: "api-provider", provider: "google", key: "gemini-key" } });
    raw.connects.find((c: any) => c.id === "cl").bind = { runtime: "agy" };
  });
  r.hub = r.newHub({ chats: (id) => (id === "cl" ? r.chat : undefined), drivers: [r.claude, r.codex, driver] });
  return { r, driver };
};
const UNAUTHENTICATED = "⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials.";

test("a 401 on the trailing request after the turn said it waits keeps the wait, ends the process and says nothing; the next process's own 401 is still retried, then said", async (t) => {
  for (const runtime of ["claude", "agy"] as const) {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const { r, driver } = await authRig(runtime);
    const m = message();
    await r.accept(m);
    await settle();
    const first = driver.last();
    const key = first.options.route;
    await r.call(key, "chat_state", { kind: "waiting", seconds: 600, for: "CI" });
    // Its hourly borrowed token ran out just after chat_state answered: the runtime's last request is refused.
    first.end({ kind: "failed", reason: "auth", message: UNAUTHENTICATED });
    await settle();
    assert.ok(first.disposed, `${runtime}: the process with the stale sign-in ends`);
    assert.equal(driver.count(), 1, `${runtime}: not retried, the turn's work was done`);
    assert.ok(!r.chat.texts().some((s) => s.includes("认证失败")), `${runtime}: no auth failure said: ${r.chat.texts()}`);
    const last = r.store.lastTurn(key)!;
    assert.deepEqual([last.outcome, last.declared, last.waitSeconds], ["completed", "waiting", 600], runtime);
    t.mock.timers.tick(599_000);
    await settle();
    assert.equal(driver.count(), 1, `${runtime}: not before its time`);
    t.mock.timers.tick(11_000);
    await settle();
    const second = driver.last();
    assert.equal(driver.count(), 2, `${runtime}: its wait brings it back in a new process`);
    assert.equal(second.options.resume, first.sessionId);
    assert.ok(second.prompts[0]!.includes("waiting on work you started (600 seconds)"), second.prompts[0]);
    // A passive waitOver turn's 401 stops and says the auth failure without auto-retrying (FB-39);
    // an active turn's own 401 is still retried once, then said.
    second.end({ kind: "failed", reason: "auth", message: UNAUTHENTICATED });
    await settle();
    assert.equal(driver.count(), 2, `${runtime}: passive waitOver 401 stops without auto-retrying`);
    assert.ok(r.chat.lastText()!.startsWith("⚠️ 账号认证失败"), r.chat.lastText());
    await r.accept(reply(m, "9999.2", "<@UBOT> check again", { addressed: true }));
    await settle();
    const beforeRetry = driver.count();
    driver.last().end({ kind: "failed", reason: "auth", message: UNAUTHENTICATED });
    await settle();
    assert.equal(driver.count(), beforeRetry + 1, runtime);
    assert.deepEqual(driver.last().prompts.map(untimed), [GO_ON_AFTER_AUTH]);
    driver.last().end({ kind: "failed", reason: "auth", message: UNAUTHENTICATED });
    await settle();
    assert.equal(driver.count(), beforeRetry + 1, `${runtime}: a persistent auth failure stops`);
    assert.ok(r.chat.lastText()!.startsWith("⚠️ 账号认证失败"), r.chat.lastText());
    await r.close();
    t.mock.timers.reset();
  }
});

test("a 401 on the trailing request after all_done ends the turn done, its process ended, nothing said", async () => {
  for (const runtime of ["claude", "agy"] as const) {
    const { r, driver } = await authRig(runtime);
    await r.accept(message());
    await settle();
    const first = driver.last();
    const key = first.options.route;
    await r.call(key, "chat_state", { kind: "all_done", done: "测试任务已完成，没有剩余工作" });
    first.end({ kind: "failed", reason: "auth", message: UNAUTHENTICATED });
    await settle();
    assert.ok(first.disposed, runtime);
    assert.equal(driver.count(), 1, runtime);
    assert.ok(!r.chat.texts().some((s) => s.includes("认证失败")), `${runtime}: ${r.chat.texts()}`);
    const last = r.store.lastTurn(key)!;
    assert.deepEqual([last.outcome, last.ending], ["completed", "all_done"], runtime);
    await r.close();
  }
});

test("a stopped turn that had said it waits stays stopped on a 401: no wait is kept", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const r = new Rig();
  await r.accept(message());
  await settle();
  const first = r.claude.last();
  const key = first.options.route;
  await r.call(key, "chat_state", { kind: "waiting", seconds: 600, for: "CI" });
  await r.hub.stop(key);
  first.end({ kind: "failed", reason: "auth", message: UNAUTHENTICATED });
  await settle();
  assert.notEqual(r.store.lastTurn(key)!.outcome, "completed");
  assert.equal(r.store.lastTurn(key)!.waitSeconds, null);
  t.mock.timers.tick(700_000);
  await settle();
  assert.equal(r.claude.count(), 1, "nothing brings it back");
  await r.close();
});

test("a trailing 401 after need_human, all_done, or waiting requeues an unread steered message or card reply onto a fresh process", async () => {
  for (const runtime of ["claude", "agy"] as const) {
    // Case A: web chat card confirmation steered while trailing 401 is retrying after need_human.
    const { r: rw, driver: dw } = await authRig(runtime);
    try {
      const [wkey, wthread] = await newSession(rw.hub, { runtime, createdBy: "ada@x.com" });
      const wto = `CHAT/${wthread.threadTs}`;
      sayIn(rw.hub, wthread.id, "ada@x.com", "更新客服手册");
      await settle();
      const first = dw.last();
      await rw.call(wkey, "chat_post", {
        to: wto,
        text: "确认按这版更新吗？",
        kind: "need_human",
        need: "确认更新方案",
        card: { type: "options", options: [{ label: "确认更新" }] },
      });
      // User clicks the card while the runtime retries its trailing 401 (no `requesting` emitted).
      sayIn(rw.hub, wthread.id, "ada@x.com", "确认更新");
      await settle();
      assert.ok(first.steers.some((s) => s.includes("确认更新")), `${runtime}: card reply steered into dying turn`);
      first.end({ kind: "failed", reason: "auth", message: UNAUTHENTICATED });
      await settle();
      assert.ok(first.disposed, `${runtime}: stale process ended`);
      assert.ok(!rw.said(wthread.id).some((e) => e.text.includes("认证失败")), `${runtime}: no false auth notice`);
      assert.equal(dw.count(), 2, `${runtime}: fresh process opened immediately for unread card reply`);
      assert.ok(dw.last().prompts[0]!.includes("确认更新"), `${runtime}: card reply delivered to fresh process: ${dw.last().prompts[0]}`);
      assert.deepEqual(rw.store.pendingMessages(wkey), [], `${runtime}: card reply now delivered`);
      const turns = rw.store.listTurns(wkey);
      assert.equal(turns[0]!.summary.outcome, "completed", runtime);
      assert.equal(turns[0]!.summary.declared, "block", runtime);
    } finally {
      await rw.close();
    }

    // Case B: Slack reply steered while trailing 401 is retrying after all_done or waiting.
    for (const decl of [
      { kind: "all_done", done: "第一轮已完成" },
      { kind: "waiting", seconds: 600, for: "CI" },
    ] as const) {
      const { r, driver } = await authRig(runtime);
      try {
        const m = message();
        await r.accept(m);
        await settle();
        const first = driver.last();
        const key = first.options.route;
        await r.call(key, "chat_state", decl);
        await r.accept(reply(m, "9999.2", `follow-up after ${decl.kind}`));
        await settle();
        assert.ok(first.steers.some((s) => s.includes(`follow-up after ${decl.kind}`)), `${runtime}/${decl.kind}: steered`);
        first.end({ kind: "failed", reason: "auth", message: UNAUTHENTICATED });
        await settle();
        assert.ok(first.disposed, `${runtime}/${decl.kind}: stale process ended`);
        assert.ok(!r.chat.texts().some((s) => s.includes("认证失败")), `${runtime}/${decl.kind}: no false auth notice`);
        assert.equal(driver.count(), 2, `${runtime}/${decl.kind}: fresh process opened for unread steered reply`);
        assert.ok(driver.last().prompts[0]!.includes(`follow-up after ${decl.kind}`), `${runtime}/${decl.kind}: ${driver.last().prompts[0]}`);
      } finally {
        await r.close();
      }
    }
  }
});

test("a trailing 401 does not replay a steered message that the model already read before declaring its state", async () => {
  for (const runtime of ["claude", "agy"] as const) {
    const { r, driver } = await authRig(runtime);
    try {
      const m = message();
      await r.accept(m);
      await settle();
      const first = driver.last();
      const key = first.options.route;
      await r.accept(reply(m, "9999.2", "already handled before declare"));
      await settle();
      assert.equal(first.steers.length, 1, runtime);
      first.events({ type: "live", event: { kind: "phase", phase: "requesting" } });
      await settle();
      await r.call(key, "chat_state", { kind: "all_done", done: "两条消息都已处理完" });
      first.end({ kind: "failed", reason: "auth", message: UNAUTHENTICATED });
      await settle();
      assert.ok(first.disposed, runtime);
      assert.equal(driver.count(), 1, `${runtime}: already-read steered message must not be replayed`);
      assert.deepEqual(r.store.pendingMessages(key), [], runtime);
      assert.ok(!r.chat.texts().some((s) => s.includes("认证失败")), runtime);
      const last = r.store.lastTurn(key)!;
      assert.deepEqual([last.outcome, last.ending], ["completed", "all_done"], runtime);
    } finally {
      await r.close();
    }
  }
});

test("a letter (apart: true) steered after waiting clears the stale declaration once read, and is requeued if a trailing 401 kills the process before it is read", async () => {
  for (const runtime of ["claude", "agy"] as const) {
    // Subcase A: letter steered after `waiting`, model reads it (`phase: requesting`), then hits 401 mid-work.
    const { r: rRead, driver: dRead } = await authRig(runtime);
    try {
      const [a, b] = [say("<@UBOT> sender"), say("<@UBOT> worker")];
      await rRead.accept(a);
      await rRead.accept(b);
      await settle();
      const [keyA, keyB] = [sessionKey("cl", "C1", a.threadTs), sessionKey("cl", "C1", b.threadTs)];
      const firstB = opened(dRead, keyB)!;
      await rRead.call(keyB, "chat_state", { kind: "waiting", seconds: 600, for: "subtasks" });
      await rRead.call(keyA, "session_send", { to: keyB, text: "证书已拿到，请继续处理" });
      await settle();
      assert.ok(firstB.steers.some((s) => s.includes("证书已拿到")), `${runtime}: letter steered into B`);
      // Model reads the letter and finishes a tool call -> emits `phase: requesting`.
      firstB.events({ type: "live", event: { kind: "phase", phase: "requesting" } });
      await settle();
      // Mid-work LLM call hits 401: must NOT be swallowed as trailing auth failure!
      firstB.end({ kind: "failed", reason: "auth", message: UNAUTHENTICATED });
      await settle();
      assert.ok(firstB.disposed, `${runtime}: stale process ended`);
      const bSessions = dRead.sessions.filter((s) => s.options.route === keyB);
      assert.equal(bSessions.length, 2, `${runtime}: mid-work 401 after reading letter must enter auth_retry`);
      assert.deepEqual(bSessions[1]!.prompts.map(untimed), [GO_ON_AFTER_AUTH], runtime);
      const turnsB = rRead.store.listTurns(keyB);
      assert.equal(turnsB[0]!.summary.outcome, "failed", `${runtime}: first turn failed, not completed(waiting)`);
      assert.equal(turnsB[0]!.summary.declared, null, `${runtime}: stale waiting declaration was cleared`);
    } finally {
      await rRead.close();
    }

    // Subcase B: letter steered during trailing 401 (never read before 401 ends the turn) -> requeued to fresh process.
    const { r: rUnread, driver: dUnread } = await authRig(runtime);
    try {
      const [a, b] = [say("<@UBOT> sender unread"), say("<@UBOT> worker unread")];
      await rUnread.accept(a);
      await rUnread.accept(b);
      await settle();
      const [keyA, keyB] = [sessionKey("cl", "C1", a.threadTs), sessionKey("cl", "C1", b.threadTs)];
      const firstB = opened(dUnread, keyB)!;
      await rUnread.call(keyB, "chat_state", { kind: "waiting", seconds: 600, for: "subtasks" });
      await rUnread.call(keyA, "session_send", { to: keyB, text: "未读来信内容" });
      await settle();
      assert.ok(firstB.steers.some((s) => s.includes("未读来信内容")), `${runtime}: unread letter steered into B`);
      firstB.end({ kind: "failed", reason: "auth", message: UNAUTHENTICATED });
      await settle();
      assert.ok(firstB.disposed, `${runtime}: stale process ended`);
      assert.ok(!rUnread.chat.texts().some((s) => s.includes("认证失败")), `${runtime}: no false auth notice`);
      const bSessions = dUnread.sessions.filter((s) => s.options.route === keyB);
      assert.equal(bSessions.length, 2, `${runtime}: fresh process opened immediately for unread letter`);
      assert.ok(bSessions[1]!.prompts[0]!.includes("未读来信内容"), `${runtime}: ${bSessions[1]!.prompts[0]}`);
      assert.deepEqual(rUnread.store.pendingMessages(keyB), [], `${runtime}: letter now delivered`);
      const turnsB = rUnread.store.listTurns(keyB);
      assert.equal(turnsB[0]!.summary.outcome, "completed", runtime);
      assert.equal(turnsB[0]!.summary.declared, "waiting", runtime);
    } finally {
      await rUnread.close();
    }
  }
});

test("a station notice steered after a declared state is restored on trailing 401 and clears the state once read", async () => {
  for (const runtime of ["claude", "agy"] as const) {
    // Subcase A: unread station notice during trailing 401 -> restored and delivered in a fresh process.
    const { r: rUnread, driver: dUnread } = await authRig(runtime);
    try {
      await rUnread.accept(message());
      await settle();
      const first = dUnread.last();
      const key = first.options.route;
      await rUnread.call(key, "chat_state", { kind: "waiting", seconds: 600, for: "job" });
      rUnread.hub.notify(key, "job finished while 401 retrying");
      await settle();
      assert.ok(first.steers.some((s) => s.includes("job finished while 401 retrying")), runtime);
      first.end({ kind: "failed", reason: "auth", message: UNAUTHENTICATED });
      await settle();
      assert.ok(first.disposed, runtime);
      assert.ok(!rUnread.chat.texts().some((s) => s.includes("认证失败")), runtime);
      assert.equal(dUnread.count(), 2, `${runtime}: fresh process opened for restored station notice`);
      assert.ok(dUnread.last().prompts[0]!.includes("job finished while 401 retrying"), `${runtime}: ${dUnread.last().prompts[0]}`);
    } finally {
      await rUnread.close();
    }

    // Subcase B: station notice steered after waiting, read (`phase: requesting`), then 401 -> enters auth_retry.
    const { r: rRead, driver: dRead } = await authRig(runtime);
    try {
      await rRead.accept(message());
      await settle();
      const first = dRead.last();
      const key = first.options.route;
      await rRead.call(key, "chat_state", { kind: "waiting", seconds: 600, for: "job" });
      rRead.hub.notify(key, "job finished and read before 401");
      await settle();
      assert.ok(first.steers.some((s) => s.includes("job finished and read before 401")), runtime);
      first.events({ type: "live", event: { kind: "phase", phase: "requesting" } });
      await settle();
      first.end({ kind: "failed", reason: "auth", message: UNAUTHENTICATED });
      await settle();
      assert.ok(first.disposed, runtime);
      assert.equal(dRead.count(), 2, `${runtime}: mid-work 401 after reading notice enters auth_retry`);
      assert.deepEqual(dRead.last().prompts.map(untimed), [GO_ON_AFTER_AUTH], runtime);
      assert.equal(rRead.store.listTurns(key)[0]!.summary.outcome, "failed", runtime);
    } finally {
      await rRead.close();
    }
  }
});

test("an unread message steered into a mid-turn 401 retry is delivered to the fresh process without looping on a broken account", async () => {
  for (const runtime of ["claude", "agy"] as const) {
    const { r, driver } = await authRig(runtime);
    try {
      const m = message();
      await r.accept(m);
      await settle();
      const first = driver.last();
      await r.accept(reply(m, "9999.2", "do not drop during mid-turn 401"));
      await settle();
      assert.ok(first.steers.some((s) => s.includes("do not drop during mid-turn 401")), runtime);
      first.end({ kind: "failed", reason: "auth", message: UNAUTHENTICATED });
      await settle();
      assert.ok(first.disposed, runtime);
      assert.equal(driver.count(), 2, `${runtime}: auth_retry opens fresh process`);
      const second = driver.last();
      assert.deepEqual(second.prompts.map(untimed), [GO_ON_AFTER_AUTH], runtime);
      assert.ok(second.steers.some((s) => s.includes("do not drop during mid-turn 401")), `${runtime}: unread steered reply forwarded to retry process`);
      // A persistent broken account still stops after the retry without looping.
      second.end({ kind: "failed", reason: "auth", message: UNAUTHENTICATED });
      await settle();
      assert.equal(driver.count(), 2, `${runtime}: persistent auth failure stops without infinite loop`);
      assert.ok(r.chat.lastText()!.startsWith("⚠️ 账号认证失败"), `${runtime}: ${r.chat.lastText()}`);
    } finally {
      await r.close();
    }
  }
});

test("claude auth's retry budget and whom the turn is for survive a handover", async () => {
  const r = new Rig();
  await r.accept(message());
  await settle();
  r.claude.last().end({ kind: "failed", reason: "auth", message: "401" });
  await settle();
  const handed = await r.hub.handOver();
  const turn = handed.sessions[0]!.turn!;
  assert.ok(turn.authRetried);
  assert.ok(turn.by.person !== null);
  assert.ok(turn.by.thread !== null);
  await r.close();
});

test("messages that arrive while a turn cannot take them go in the next turn", async () => {
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const session = r.claude.last();
  session.unsteerable = true;
  await r.accept(reply(m, "9999.3", "one more thing"));
  await settle();
  session.complete();
  await settle();
  assert.equal(session.prompts.length, 2);
  assert.ok(session.prompts[1]!.includes("one more thing"));
  await r.close();
});

test("a post over a message the agent has not read is held back, then sent as written by its id", async () => {
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const to = `C1/${m.threadTs}`;
  const session = r.claude.last();
  session.unsteerable = true;
  await r.accept(reply(m, "9999.3", "wait, not that"));
  await settle();
  const said = () => r.said(r.thread("C1", m.threadTs).id).filter((x) => x.text === "Done.");
  const held = await r.call(key, "chat_post", { to, text: "Done.", kind: "all_done", done: "构建修好了，CI 已通过" });
  assert.match(held, /^Not posted: a message you had not read came in .*\(ts 9999\.3\).*Held as (held-\d+)/, held);
  assert.match(held, /it comes to you next/);
  const id = held.match(/Held as (held-\d+)/)![1]!;
  assert.equal(said().length, 0, "nothing went up");
  assert.equal(r.store.listTurns(key).at(-1)?.summary.declared ?? null, null, "no state was recorded");
  await assert.rejects(r.call(key, "chat_post", { to, send: id, text: "Other." }), /send takes only/);
  session.complete();
  await settle();
  assert.ok(session.prompts[1]!.includes("wait, not that"), "the message comes in the next round");
  const sent = await r.call(key, "chat_post", { to, send: id, kind: "all_done", done: "构建修好了，CI 已通过" });
  assert.match(sent, /^Posted to .*recorded state all_done\./, sent);
  assert.ok(!sent.includes("had not read"), sent);
  assert.equal(said().length, 1, "posted once, as held");
  await assert.rejects(r.call(key, "chat_post", { to, send: id }), /no held post/);
  await r.close();
});

test("a held post's files and title go with it when it is sent", async () => {
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const to = `C1/${m.threadTs}`;
  const file = join(r.dir, "report.txt");
  writeFileSync(file, "all green");
  await r.accept(reply(m, "9999.5", "and the logs"));
  await settle();
  const held = await r.call(key, "chat_post", { to, text: "Report attached.", files: [file], title: "构建报告" });
  assert.ok(held.startsWith("Not posted"), held);
  assert.deepEqual(r.chat.texts(), []);
  r.claude.last().reads();
  const sent = await r.call(key, "chat_post", { to, send: held.match(/Held as (held-\d+)/)![1]! });
  assert.ok(sent.startsWith("Posted"), sent);
  assert.deepEqual([r.chat.texts(), r.chat.files.at(-1)], [["Report attached."], ["report.txt"]]);
  assert.equal(r.thread("C1", m.threadTs).autoTitle, "构建报告");
  await r.close();
});

test("a message that comes while the post goes up is said to come before that post", async () => {
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const session = r.claude.last();
  session.unsteerable = true;
  r.chat.whilePosting = () => r.accept(reply(m, "9999.3", "wait, not that"));
  const result = await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "Done." });
  assert.ok(result.startsWith("Posted") && result.includes("you had not read yet came in this thread (ts 9999.3)"), result);
  const post = r.said(r.thread("C1", m.threadTs).id).find((x) => x.text === "Done.")!;
  session.complete();
  await settle();
  assert.ok(matches(session.prompts[1]!, [`ts="9999.3" before="${post.ts}">`, "wait, not that"]), session.prompts[1]);
  await r.close();
});

test("a message steered into the turn holds the post its model was already writing, not one after it asked again", async () => {
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const to = `C1/${m.threadTs}`;
  const session = r.claude.last();
  await r.accept(reply(m, "9999.4", "also the docs"));
  await settle();
  assert.ok(session.steers[0]!.includes("also the docs"));
  const result = await r.call(key, "chat_post", { to, text: "Fixed the build." });
  assert.ok(result.startsWith("Not posted") && result.includes("(ts 9999.4)"), result);
  const id = result.match(/Held as (held-\d+)/)![1]!;
  session.events({ type: "live", event: { kind: "phase", phase: "requesting" } });
  const sent = await r.call(key, "chat_post", { to, send: id });
  assert.ok(sent.startsWith("Posted") && !sent.includes("had not read"), sent);
  assert.equal(r.said(r.thread("C1", m.threadTs).id).filter((x) => x.text === "Fixed the build.").length, 1);
  const later = await r.call(key, "chat_post", { to, text: "Docs too." });
  assert.ok(later.startsWith("Posted") && !later.includes("had not read"), later);
  await r.close();
});

test("a connect's runtime, profile and model decide the session", async () => {
  const r = new Rig();
  const m = say("<@UGPT> refactor this");
  await r.accept(m, "gpt");
  await settle();
  assert.deepEqual([r.claude.count(), r.codex.count()], [0, 1]);
  const row = r.session(sessionKey("gpt", "C1", m.threadTs));
  assert.deepEqual([row.profile, row.model], ["cx", null]);
  const n = message();
  await r.accept(n);
  await settle();
  assert.equal(r.session(sessionKey("cl", "C1", n.threadTs)).model, "opus");
  assert.equal(r.claude.last().options.effort, "high", "the connect's effort reaches the runtime");
  // Guidance only: no identity, no name (what it is called comes with each message, per connect).
  const instructions = r.claude.last().options.instructions;
  assert.ok(!instructions.includes("You are ") && !instructions.includes("Claude bot"));
  await r.close();
});

test("a message sent to a model (Slack's /sf) starts a session on that model, on any profile of the workspace that runs it", async () => {
  const r = new Rig();
  // The connect's own model first, then each the workspace's profiles run.
  assert.deepEqual(r.hub.modelsFor("cl"), [
    { runtime: "claude", model: "opus" },
    { runtime: "claude", model: null },
    { runtime: "codex", model: null },
  ]);
  const m = say("refactor this", { model: { runtime: "codex", model: null } });
  await r.accept(m);
  await settle();
  assert.deepEqual([r.claude.count(), r.codex.count()], [0, 1]);
  const row = r.session(sessionKey("cl", "C1", m.threadTs));
  assert.deepEqual([row.connect, row.runtime, row.profile, row.model, row.effort], ["cl", "codex", "cx", null, null], "the connect's model and effort are not carried over");
  // A model no profile runs starts nothing, and the thread is told why.
  r.edit((raw) => (raw.profiles[0] = { ...raw.profiles[0], models: ["opus"] }));
  const n = say("hi", { model: { runtime: "claude", model: "sonnet" } });
  await r.accept(n);
  await settle();
  assert.equal(r.store.getSession(sessionKey("cl", "C1", n.threadTs)), null);
  assert.match(r.chat.texts().at(-1) ?? "", /sonnet/);
  await r.close();
});

test("the few models /sf offers before anything is typed: the connect's own, the person's most used with any connect, those config.json names", async () => {
  const r = new Rig();
  // One account that runs the two models config.json names and twenty its check found.
  r.edit((raw) => (raw.profiles[0] = { ...raw.profiles[0], models: ["opus", "sonnet"] }));
  r.config = hubConfig(r.raw, r.dir, (id) => (id === "cc" ? Array.from({ length: 20 }, (_, i) => `m${i}`) : null));
  assert.equal(r.hub.modelsFor("cl").length, 23);
  const first = (connect: string, user: string) => r.hub.modelsFirst(connect, user).map((m) => `${m.runtime} ${m.model}`);
  assert.deepEqual(first("cl", "U1"), ["claude opus", "claude sonnet", "codex null"]);
  await r.accept(say("refactor this", { model: { runtime: "claude", model: "m5" } }));
  await settle();
  assert.deepEqual(first("cl", "U1"), ["claude opus", "claude m5", "claude sonnet", "codex null"]);
  assert.deepEqual(first("gpt", "U1"), ["codex null", "claude m5", "claude opus", "claude sonnet"], "what they ran with another connect counts");
  assert.deepEqual(first("cl", "U2"), ["claude opus", "claude sonnet", "codex null"], "another person's chats do not");
  await r.close();
});

test("two connects in one thread keep separate sessions, share its messages and reply through their own connection", async () => {
  const r = new Rig();
  const root = say("<@UBOT> <@UGPT> compare notes");
  await r.accept(root);
  await r.accept(root, "gpt");
  await settle();
  const both = reply(root, "9999.7", "both of you: go");
  await r.accept(both);
  await r.accept(both, "gpt");
  await settle();
  assert.ok(r.claude.last().steers[0]!.includes("both of you"));
  assert.ok(r.codex.last().steers[0]!.includes("both of you"));
  r.codex.last().reads();
  await r.call(sessionKey("gpt", "C1", root.threadTs), "chat_post", { to: `C1/${root.threadTs}`, text: "from gpt" });
  assert.deepEqual(r.gptChat.texts(), ["from gpt"]);
  assert.deepEqual(r.chat.texts(), []);
  const thread = r.thread("C1", root.threadTs);
  assert.deepEqual(
    r.store.threadSessions(thread.id).map((m) => [m.session, m.connect]),
    [
      [sessionKey("cl", "C1", root.threadTs), "cl"],
      [sessionKey("gpt", "C1", root.threadTs), "gpt"],
    ],
  );
  assert.deepEqual(
    r.said(thread.id).map((m) => m.authorKind),
    ["person", "person", "agent"],
    "each message once, however many connects saw it",
  );
  await r.close();
});

test("a mention of one connect does not start a session for another connect that sees the message", async () => {
  const r = new Rig();
  await r.accept(say("<@UBOT> only claude", { addressed: false }), "gpt");
  await settle();
  assert.equal(r.codex.count(), 0);
  await r.close();
});

test("after a restart, a cut-off turn is resumed", async () => {
  const first = new Rig();
  await first.accept(message());
  await settle();
  const runtimeId = first.claude.last().sessionId;
  // Same store, new hub and drivers: what a restart looks like.
  const claude = new FakeDriver("claude");
  const hub = first.newHub({ chats: (id) => (id === "cl" ? first.chat : undefined), drivers: [claude, new FakeDriver("codex")], internal: false });
  hub.recover();
  await settle();
  assert.equal(claude.last().options.resume, runtimeId);
  assert.ok(claude.last().prompts[0]!.includes("restarted while you were in the middle of a turn"));
  await hub.shutdown();
  await first.close();
});

test("handed over to the next station, a running turn goes on and what came meanwhile reaches it", async () => {
  const first = new Rig();
  const m = message();
  await first.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const old = first.claude.last();
  const handed = await first.hub.handOver();
  assert.equal(handed.sessions.length, 1);
  assert.ok(handed.sessions[0]!.turn !== null, "its turn goes along");
  assert.ok(existsSync(join(first.dir, "run", "handover.json")), "written for the next station");
  // Said while handing over: it waits, pending, and the old station does nothing more with it.
  await first.accept(reply(m, "9999.7", "one more thing"));
  await settle();
  assert.ok(old.steers.length === 0 && old.prompts.length === 1);
  // The next station: same store, new hub and drivers, what was handed over read back from its file.
  const claude = new FakeDriver("claude");
  const hub = first.newHub({ chats: (id) => (id === "cl" ? first.chat : undefined), drivers: [claude, new FakeDriver("codex")], internal: false });
  await hub.takeUp();
  assert.ok(!existsSync(join(first.dir, "run", "handover.json")), "taken");
  hub.recover();
  await settle();
  const taken = claude.last();
  assert.equal(taken.sessionId, old.sessionId);
  assert.deepEqual(taken.prompts, [], "not resumed: its turn runs on");
  assert.ok(taken.steers[0]?.includes("one more thing"), JSON.stringify(taken.steers));
  assert.ok(first.store.getSession(key)!.running);
  // Its end is the next station's: it ended without a state, so it nudges.
  taken.complete();
  await settle();
  assert.equal(taken.prompts.length, 1, JSON.stringify(taken.prompts));
  assert.ok((taken.prompts as string[])[0]!.includes(NUDGE));
  await hub.shutdown();
  await first.close();
});

test("a job's notice given to a session while the next station starts, before it takes the session up, reaches its agent", async () => {
  const first = new Rig();
  const m = message();
  await first.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const old = first.claude.last();
  old.complete();
  await settle();
  await first.call(key, "chat_state", { kind: "waiting", for: "a task on another station", seconds: 900 });
  old.complete();
  await settle();
  await first.hub.handOver();
  // The next station, held while it starts (agents.ts): a task followed from here is told ended (Remote.resume, once
  // the peers' bus is there) before the hub takes the sessions up (2026-10-30 a station, a another station task's end lost so).
  const claude = new FakeDriver("claude");
  const hub = first.newHub({ chats: (id) => (id === "cl" ? first.chat : undefined), drivers: [claude, new FakeDriver("codex")], internal: false });
  hub.hold("starting");
  hub.notify(key, "Remote task k1 on B: ended");
  await hub.takeUp();
  hub.release("starting");
  hub.recover();
  await settle();
  const taken = claude.last();
  assert.equal(taken.sessionId, old.sessionId);
  assert.ok(taken.prompts.some((p) => typeof p === "string" && p.includes("Remote task k1 on B: ended")), JSON.stringify(taken.prompts));
  await hub.shutdown();
  await first.close();
});

test("a state said while a turn runs outlives a station killed before it handed over: the turn ends in it", async () => {
  const first = new Rig();
  const m = message();
  await first.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const old = first.claude.last();
  await first.call(key, "chat_state", { kind: "all_done", done: "answered" });
  // Killed there (no handover file); its runner keeps the process, still in its turn, and the next station finds it.
  const claude = new FakeDriver("claude");
  claude.left = { id: old.sessionId, busy: true };
  const hub = first.newHub({ chats: (id) => (id === "cl" ? first.chat : undefined), drivers: [claude, new FakeDriver("codex")], internal: false, runners: [runnerId("claude", key)] });
  await hub.takeUp();
  hub.recover();
  await settle();
  const taken = claude.last();
  assert.equal(taken.sessionId, old.sessionId);
  taken.complete();
  await settle();
  const last = first.store.lastTurn(key)!;
  assert.deepEqual([last.outcome, last.declared], ["completed", "final"], "ended done, not without a state");
  assert.deepEqual(taken.prompts, [], "not nudged");
  await hub.shutdown();
  await first.close();
});

test("a handover naming a session with no agent whose runner runs on (the Pion station host's) takes the runner up", async () => {
  const first = new Rig();
  const m = message();
  await first.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const old = first.claude.last();
  old.complete();
  await settle();
  await first.call(key, "chat_state", { kind: "all_done", done: "answered" });
  old.complete();
  await settle();
  // The host stops: its runner keeps the process, idle, and it names the session with no driver state to hand on.
  mkdirSync(join(first.dir, "run"), { recursive: true });
  const snapshot = { key, runtime: "claude", agent: null, turn: null, workingFor: [], notices: [], waitingMs: null, waitingSeconds: 0, nudges: 0, stopRequested: false, idleMs: 0 };
  writeFileSync(join(first.dir, "run", "handover.json"), JSON.stringify({ sessions: [snapshot] }));
  const claude = new FakeDriver("claude");
  claude.left = { id: old.sessionId, busy: false };
  const hub = first.newHub({ chats: (id) => (id === "cl" ? first.chat : undefined), drivers: [claude, new FakeDriver("codex")], internal: false, runners: [runnerId("claude", key)] });
  await hub.takeUp();
  hub.recover();
  await settle();
  const taken = claude.last();
  assert.equal(taken?.sessionId, old.sessionId, "its process taken up, not ended as nobody's");
  assert.equal(taken!.disposed, false);
  assert.equal(existsSync(join(first.dir, "run", "handover.json")), false, "the handover taken");
  await hub.shutdown();
  await first.close();
});

test("taken up by a station whose tools are elsewhere, a process told the old address starts again: idle at once, running once its turn ends", async () => {
  const first = new Rig();
  const busy = message();
  const idle = message();
  await first.accept(busy);
  await first.accept(idle);
  await settle();
  const [runningOld, idleOld] = [busy, idle].map((m) => opened(first.claude, sessionKey("cl", "C1", m.threadTs)));
  idleOld!.complete();
  await settle();
  await first.call(sessionKey("cl", "C1", idle.threadTs), "chat_state", { kind: "all_done", done: "answered" });
  idleOld!.complete();
  await settle();
  assert.ok(!idleOld!.busy() && runningOld!.busy());
  await first.hub.handOver();
  // The next station could not have the port again: its tools are at another address.
  const claude = new FakeDriver("claude");
  const moved = "http://127.0.0.1:2/mcp";
  const hub = first.newHub({ chats: (id) => (id === "cl" ? first.chat : undefined), drivers: [claude, new FakeDriver("codex")], internal: false, mcpUrl: moved });
  await hub.takeUp();
  const [running, idleTaken] = [runningOld, idleOld].map((old) => claude.sessions.find((s) => s.sessionId === old!.sessionId));
  assert.equal(running!.toolsUrl, "http://127.0.0.1:1/mcp", "as it was told");
  hub.toolsAt(moved);
  hub.recover();
  await settle();
  assert.ok(idleTaken!.disposed, "idle: ended at once");
  assert.ok(!running!.disposed, "running: its turn goes on");
  // Its turn ends (it could not post): not nudged in the old process, but resumed in a new one, told why.
  running!.complete();
  await settle();
  assert.ok(running!.disposed);
  const again = claude.last();
  assert.notEqual(again, running);
  assert.equal(again.options.resume, running!.sessionId);
  assert.equal(again.options.mcpUrl, moved);
  assert.ok(again.prompts[0]!.includes(TOOLS_LOST), JSON.stringify(again.prompts));
  // The idle one's next message starts a new process at the new address, resuming.
  await hub.accept("cl", reply(idle, "9999.8", "and another thing"));
  await settle();
  assert.equal(claude.last().options.resume, idleTaken!.sessionId);
  assert.equal(claude.last().options.mcpUrl, moved);
  await hub.shutdown();
  await first.close();
});

test("an agent that loses the station's tools is started again rather than nudged, then its last words are shown", async () => {
  const r = new Rig({ maxNudges: 2 });
  const m = message();
  await r.accept(m);
  await settle();
  const first = r.claude.last();
  first.says("Here is the answer: 42.");
  first.events({ type: "toolsLost", why: "ECONNREFUSED: Unable to connect" });
  first.complete();
  await settle();
  assert.ok(first.disposed, "the process that lost them ends");
  const second = r.claude.last();
  assert.notEqual(second, first);
  assert.equal(second.options.resume, first.sessionId);
  assert.deepEqual(second.prompts.map(untimed), [TOOLS_LOST]);
  assert.ok(!r.chat.texts().some((t) => t.includes("42")));
  // Lost again: given up on (no nudge, no third process); its last words are shown, marked as the station's.
  second.events({ type: "toolsLost", why: 'MCP server "stillfail" is not connected' });
  second.complete();
  await settle();
  assert.equal(r.claude.count(), 2);
  assert.ok(matches(r.chat.lastText(), ["未在对话中回复", "代为转发", "> Here is the answer: 42."]), r.chat.lastText());
  // A new message: a new process, the tools' again.
  await r.accept(reply(m, "9999.9", "still there?"));
  await settle();
  assert.equal(r.claude.count(), 3);
  await r.close();
});

test("an agent whose process never reached the station's tools is started again rather than nudged; one that reached them is nudged", async () => {
  // (2026-11-19: the station out of file handles, Antigravity CLI's MCP connection failed as it opened and it said so
  // only in words; no call of a tool failed, so nothing told the tools lost and it was nudged twice in vain)
  const heard = new Map<string, number>();
  const r = new Rig({ maxNudges: 2, toolsHeard: heard });
  const m = message();
  await r.accept(m);
  await settle();
  const first = r.claude.last();
  const key = first.options.route;
  first.says("I have no chat_post tool.");
  first.complete();
  await settle();
  assert.ok(first.disposed, "the process that never reached them ends");
  const second = r.claude.last();
  assert.notEqual(second, first);
  assert.equal(second.options.resume, first.sessionId);
  assert.deepEqual(second.prompts.map(untimed), [TOOLS_LOST]);
  // This one lists them, then ends saying no state: nudged, in the same process.
  heard.set(key, (heard.get(key) ?? 0) + 1);
  second.complete();
  await settle();
  assert.ok(!second.disposed);
  assert.equal(r.claude.count(), 2);
  assert.deepEqual(second.prompts.map(untimed), [TOOLS_LOST, NUDGE]);
  await r.close();
});

test("a chat kept to its profile whose processes keep missing the station's tools is told so once, in a notice of its code", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock, maxNudges: 2, toolsHeard: new Map<string, number>() });
  const m = message();
  await r.accept(m);
  await settle();
  const key = r.claude.last().options.route;
  r.store.setSessionProfile(key, r.session(key).profile, true);
  // Three processes in a row never reach them, the last after the backoff: nowhere to go on, so it is told.
  for (let miss = 0; miss < 3; miss++) {
    r.claude.last().complete();
    await settle();
    if (miss < 2) await time.adjust(5_000);
    await settle();
  }
  const told = r.store.entriesBefore(r.thread(m.channel, m.threadTs ?? m.ts).id, null, 5).filter((e) => e.noticeCode?.key === "station.notice.toolsOutOfReach");
  assert.equal(told.length, 1, "once");
  assert.deepEqual(told[0]!.noticeCode, { key: "station.notice.toolsOutOfReach", args: { runtime: "Claude Code", profile: r.session(key).profile }, failed: true });
  assert.deepEqual(codeProblems(told[0]!.noticeCode, told[0]!.text!), []);
  await r.close();
});

test("toolsUnheard survives handover for a process that never reached tools, and is not triggered if it already reached them", async () => {
  // Case 1: process never reached tools before handover -> snapshot carries toolsUnheard -> adopted process is restarted with TOOLS_LOST.
  const heard1 = new Map<string, number>();
  const first = new Rig({ maxNudges: 2, toolsHeard: heard1 });
  const m1 = message();
  await first.accept(m1);
  await settle();
  const old1 = first.claude.last();
  const handed1 = await first.hub.handOver();
  assert.equal(handed1.sessions.length, 1);
  assert.equal(handed1.sessions[0]!.toolsUnheard, true);
  const claude1 = new FakeDriver("claude");
  const hub1 = first.newHub({
    chats: (id) => (id === "cl" ? first.chat : undefined),
    drivers: [claude1, new FakeDriver("codex")],
    internal: false,
    toolsHeard: new Map<string, number>(),
  });
  await hub1.takeUp();
  hub1.recover();
  await settle();
  const taken1 = claude1.last();
  assert.equal(taken1.sessionId, old1.sessionId);
  taken1.says("I still have no chat_post tool.");
  taken1.complete();
  await settle();
  assert.ok(taken1.disposed, "adopted process that never reached tools is disposed");
  const restarted = claude1.last();
  assert.notEqual(restarted, taken1);
  assert.equal(restarted.options.resume, taken1.sessionId);
  assert.deepEqual(restarted.prompts.map(untimed), [TOOLS_LOST]);
  await hub1.shutdown();
  await first.close();

  // Case 2: process already reached tools before handover -> snapshot omits toolsUnheard -> adopted process is nudged, not restarted.
  const heard2 = new Map<string, number>();
  const second = new Rig({ maxNudges: 2, toolsHeard: heard2 });
  const m2 = message();
  await second.accept(m2);
  await settle();
  const old2 = second.claude.last();
  const key2 = old2.options.route;
  heard2.set(key2, (heard2.get(key2) ?? 0) + 1);
  const handed2 = await second.hub.handOver();
  assert.equal(handed2.sessions.length, 1);
  assert.equal(handed2.sessions[0]!.toolsUnheard, undefined);
  const claude2 = new FakeDriver("claude");
  const hub2 = second.newHub({
    chats: (id) => (id === "cl" ? second.chat : undefined),
    drivers: [claude2, new FakeDriver("codex")],
    internal: false,
    toolsHeard: new Map<string, number>(),
  });
  await hub2.takeUp();
  hub2.recover();
  await settle();
  const taken2 = claude2.last();
  assert.equal(taken2.sessionId, old2.sessionId);
  taken2.complete();
  await settle();
  assert.ok(!taken2.disposed, "adopted process that already reached tools is kept");
  assert.equal(claude2.count(), 1);
  assert.deepEqual(taken2.prompts.map(untimed), [NUDGE]);
  await hub2.shutdown();
  await second.close();
});

test("nudge-level toolsUnheard restarts a process that loses MCP mid-session or across handover", async () => {
  // Case 1: process reaches tools on turn 1, then loses MCP on turn 2 -> nudged once, still 0 MCP requests -> restarted with TOOLS_LOST.
  {
    const heard = new Map<string, number>();
    const r = new Rig({ maxNudges: 2, toolsHeard: heard });
    const m = message();
    await r.accept(m);
    await settle();
    const first = r.claude.last();
    const key = first.options.route;
    heard.set(key, 1);
    await r.call(key, "chat_state", { kind: "all_done", done: "turn 1 done" });
    first.complete();
    await settle();

    await r.accept(reply(m, "9999.1", "second turn"));
    await settle();
    first.says("I lost MCP on turn 2.");
    first.complete();
    await settle();
    assert.ok(!first.disposed, "first undeclared end after reaching tools before is nudged");
    assert.equal(r.claude.count(), 1);
    assert.equal(untimed(first.prompts.at(-1)!), NUDGE);

    first.says("Still no MCP after nudge.");
    first.complete();
    await settle();
    assert.ok(first.disposed, "process with zero MCP requests during nudge is disposed");
    assert.equal(r.claude.count(), 2);
    const second = r.claude.last();
    assert.notEqual(second, first);
    assert.equal(second.options.resume, first.sessionId);
    assert.deepEqual(second.prompts.map(untimed), [TOOLS_LOST]);
    await r.close();
  }

  // Case 2: process reached tools before handover (snapshot omits toolsUnheard) -> loses MCP after handover -> 1 nudge then restarted with TOOLS_LOST.
  {
    const heard1 = new Map<string, number>();
    const r1 = new Rig({ maxNudges: 2, toolsHeard: heard1 });
    const m1 = message();
    await r1.accept(m1);
    await settle();
    const old1 = r1.claude.last();
    const key1 = old1.options.route;
    heard1.set(key1, 1);
    const handed1 = await r1.hub.handOver();
    assert.equal(handed1.sessions[0]!.toolsUnheard, undefined);

    const claude1 = new FakeDriver("claude");
    const hub1 = r1.newHub({
      chats: (id) => (id === "cl" ? r1.chat : undefined),
      drivers: [claude1, new FakeDriver("codex")],
      internal: false,
      toolsHeard: new Map<string, number>(),
    });
    await hub1.takeUp();
    hub1.recover();
    await settle();
    const taken1 = claude1.last();
    taken1.complete();
    await settle();
    assert.ok(!taken1.disposed);
    assert.equal(claude1.count(), 1);
    assert.deepEqual(taken1.prompts.map(untimed), [NUDGE]);

    taken1.complete();
    await settle();
    assert.ok(taken1.disposed, "post-handover process with zero MCP requests during nudge is disposed");
    assert.equal(claude1.count(), 2);
    assert.deepEqual(claude1.last().prompts.map(untimed), [TOOLS_LOST]);
    await hub1.shutdown();
    await r1.close();
  }

  // Case 3: handover happens mid-nudge -> snapshot carries nudgeUnheard -> adopting station catches 0 MCP requests and restarts with TOOLS_LOST.
  {
    const heard3 = new Map<string, number>();
    const r3 = new Rig({ maxNudges: 2, toolsHeard: heard3 });
    const m3 = message();
    await r3.accept(m3);
    await settle();
    const old3 = r3.claude.last();
    const key3 = old3.options.route;
    heard3.set(key3, 1);
    old3.complete();
    await settle();
    assert.equal(old3.prompts.length, 2);
    assert.equal(untimed(old3.prompts[1]!), NUDGE);

    const handed3 = await r3.hub.handOver();
    assert.equal(handed3.sessions.length, 1);
    assert.equal(handed3.sessions[0]!.nudgeUnheard, true);

    const claude3 = new FakeDriver("claude");
    const hub3 = r3.newHub({
      chats: (id) => (id === "cl" ? r3.chat : undefined),
      drivers: [claude3, new FakeDriver("codex")],
      internal: false,
      toolsHeard: new Map<string, number>(),
    });
    await hub3.takeUp();
    hub3.recover();
    await settle();
    const taken3 = claude3.last();
    taken3.complete();
    await settle();
    assert.ok(taken3.disposed, "mid-nudge handed-over process with zero MCP requests is disposed");
    assert.equal(claude3.count(), 2);
    assert.deepEqual(claude3.last().prompts.map(untimed), [TOOLS_LOST]);
    await hub3.shutdown();
    await r3.close();
  }
});

test("codex session recovers from nudge-level toolsUnheard by restarting with TOOLS_LOST", async () => {
  const heard = new Map<string, number>();
  const r = new Rig({ maxNudges: 2, toolsHeard: heard });
  const m = message();
  await r.accept(m, "gpt");
  await settle();
  const first = r.codex.last();
  first.says("I cannot reach tools.");
  first.complete();
  await settle();
  assert.ok(!first.disposed, "codex first undeclared end is nudged");
  assert.equal(r.codex.count(), 1);
  assert.equal(untimed(first.prompts.at(-1)!), NUDGE);

  first.says("Still cannot reach tools.");
  first.complete();
  await settle();
  assert.ok(first.disposed, "codex session with zero MCP requests during nudge is disposed");
  assert.equal(r.codex.count(), 2);
  const second = r.codex.last();
  assert.notEqual(second, first);
  assert.deepEqual(second.prompts.map(untimed), [TOOLS_LOST]);
  await r.close();
});

test("toolsUnheard retries a second time after a 5s backoff, cancels on stop or new message, and survives handover", async () => {
  // Case 1: 1st unheard -> 0ms restart (#2); 2nd unheard -> 5s backoff -> restart (#3); 3rd unheard -> give_up with #3 disposed; new message starts #4.
  {
    const time = testClock();
    const heard = new Map<string, number>();
    const r = new Rig({ clock: time.clock, maxNudges: 2, toolsHeard: heard });
    const m = message();
    await r.accept(m);
    await settle();
    const p1 = r.claude.last();
    p1.says("no tools 1");
    p1.complete();
    await settle();
    assert.ok(p1.disposed);
    assert.equal(r.claude.count(), 2);
    const p2 = r.claude.last();
    assert.deepEqual(p2.prompts.map(untimed), [TOOLS_LOST]);

    p2.says("no tools 2");
    p2.complete();
    await settle();
    assert.ok(p2.disposed);
    assert.equal(r.claude.count(), 2, "second unheard restart waits 5s before starting process #3");

    await time.adjust(4_999);
    await settle();
    assert.equal(r.claude.count(), 2, "does not start before 5s elapses");

    await time.adjust(1);
    await settle();
    assert.equal(r.claude.count(), 3, "starts process #3 after 5s backoff");
    const p3 = r.claude.last();
    assert.deepEqual(p3.prompts.map(untimed), [TOOLS_LOST]);

    p3.says("no tools 3");
    p3.complete();
    await settle();
    assert.ok(p3.disposed, "process #3 is disposed even when giving up");
    assert.equal(r.claude.count(), 3);
    assert.ok(matches(r.chat.lastText(), ["未在对话中回复", "代为转发", "> no tools 3"]), r.chat.lastText());

    await r.accept(reply(m, "9999.1", "try again"));
    await settle();
    assert.equal(r.claude.count(), 4, "a new message starts a fresh process #4");
    await r.close();
  }

  // Case 2: a new user message during the 5s backoff cancels the timer.
  {
    const time = testClock();
    const heard = new Map<string, number>();
    const r = new Rig({ clock: time.clock, maxNudges: 2, toolsHeard: heard });
    const m = message();
    await r.accept(m);
    await settle();
    const key = r.claude.last().options.route;
    r.claude.last().complete();
    await settle();
    r.claude.last().complete();
    await settle();
    assert.equal(r.claude.count(), 2);

    await r.accept(reply(m, "9999.2", "new input during backoff"));
    await settle();
    assert.equal(r.claude.count(), 3);
    const p3 = r.claude.last();
    heard.set(key, 1);
    await r.call(key, "chat_state", { kind: "all_done", done: "handled new input" });
    p3.complete();
    await settle();

    await time.adjust(10_000);
    await settle();
    assert.equal(r.claude.count(), 3, "backoff timer was cancelled by new message");
    assert.equal(p3.prompts.length, 1);
    await r.close();
  }

  // Case 3: stop() during the 5s backoff cancels the timer.
  {
    const time = testClock();
    const heard = new Map<string, number>();
    const r = new Rig({ clock: time.clock, maxNudges: 2, toolsHeard: heard });
    const m = message();
    await r.accept(m);
    await settle();
    const key = r.claude.last().options.route;
    r.claude.last().complete();
    await settle();
    r.claude.last().complete();
    await settle();
    assert.equal(r.claude.count(), 2);

    await r.hub.stop(key);
    await settle();
    await time.adjust(10_000);
    await settle();
    assert.equal(r.claude.count(), 2, "backoff timer was cancelled by stop");
    await r.close();
  }

  // Case 4: handover during the 5s backoff carries toolsRetryMs and toolsRestarts and resumes on schedule.
  {
    const time = testClock();
    const heard = new Map<string, number>();
    const r = new Rig({ clock: time.clock, maxNudges: 2, toolsHeard: heard });
    const m = message();
    await r.accept(m);
    await settle();
    r.claude.last().complete();
    await settle();
    r.claude.last().complete();
    await settle();
    assert.equal(r.claude.count(), 2);

    await time.adjust(2_000);
    await settle();
    const handed = await r.hub.handOver();
    assert.equal(handed.sessions.length, 1, "session in toolsRetry backoff is handed over");
    assert.equal(handed.sessions[0]!.toolsRestarts, 2);
    assert.equal(handed.sessions[0]!.toolsRetryMs, 3_000);

    const claude2 = new FakeDriver("claude");
    const hub2 = r.newHub({
      chats: (id) => (id === "cl" ? r.chat : undefined),
      drivers: [claude2, new FakeDriver("codex")],
      internal: false,
      toolsHeard: new Map<string, number>(),
    });
    await hub2.takeUp();
    hub2.recover();
    await settle();
    assert.equal(claude2.count(), 0);

    await time.adjust(2_999);
    await settle();
    assert.equal(claude2.count(), 0);

    await time.adjust(1);
    await settle();
    assert.equal(claude2.count(), 1, "adopted session resumes after remaining backoff");
    assert.deepEqual(claude2.last().prompts.map(untimed), [TOOLS_LOST]);
    await hub2.shutdown();
    await r.close();
  }
});

test("waitOver resets posted so an unheard new process triggers toolsUnheard instead of all_done", async () => {
  const time = testClock();
  const heard = new Map<string, number>();
  const r = new Rig({ clock: time.clock, maxNudges: 2, toolsHeard: heard });
  const m = message();
  await r.accept(m);
  await settle();
  const first = r.claude.last();
  const key = first.options.route;
  heard.set(key, 1);
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "started work" });
  await r.call(key, "chat_state", { kind: "waiting", seconds: 60, for: "job" });
  first.complete();
  await settle();

  await r.hub.actors.get(key)!.evict(true);
  await settle();
  assert.ok(first.disposed);

  await time.adjust(60_000);
  await settle();
  assert.equal(r.claude.count(), 2);
  const second = r.claude.last();
  second.says("no tools on waitOver");
  second.complete();
  await settle();
  assert.ok(second.disposed, "unheard process on waitOver is disposed and restarted");
  assert.equal(r.claude.count(), 3);
  assert.deepEqual(r.claude.last().prompts.map(untimed), [TOOLS_LOST]);
  await r.close();
});

test("a turn given up on for want of a state (回复即可继续) is tried again by its notice's 重试", async () => {
  const r = new Rig({ maxNudges: 0 });
  const m = message();
  await r.accept(m);
  await settle();
  const agent = r.claude.last();
  const key = agent.options.route;
  const thread = r.thread("C1", m.threadTs);
  agent.complete();
  await settle();
  const notice = r.said(thread.id).find((entry) => entry.text.includes("回复即可继续"))!;
  assert.ok(notice);
  assert.deepEqual(r.store.lastTurn(key)!.about, { thread: thread.id, seq: notice.n, ts: notice.ts });
  await r.hub.retryFailed(key, thread.id, notice.n + 1);
  await settle();
  assert.equal(agent.prompts.length, 1);
  await r.hub.retryFailed(key, thread.id, notice.n);
  await settle();
  assert.equal(agent.prompts.length, 2);
  assert.equal(untimed(agent.prompts[1]!), GO_ON_AFTER_UNANSWERED);
  // Ended in a state since: the old notice starts nothing more.
  await r.hub.retryFailed(key, thread.id, notice.n);
  await settle();
  assert.equal(agent.prompts.length, 2);
  await r.close();
});

test("a process ended while its turn waits on its background work: it goes on at once, told what stopped", async () => {
  // 2026-11-05: the station updated while an agent waited on CI with a background command; its process lost the tools
  // and was ended at the turn's end, the command with it, and nothing brought it back until its wait ran out.
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const first = r.claude.last();
  const key = first.options.route;
  first.tasks = [{ id: "b1", kind: "command", description: "watch CI" }];
  await r.call(key, "chat_state", { kind: "waiting", seconds: 600, for: "CI" });
  first.events({ type: "toolsLost", why: "ECONNRESET: The socket connection was closed unexpectedly" });
  first.complete();
  await settle();
  assert.ok(first.disposed, "the process that lost them ends, with its background work");
  const second = r.claude.last();
  assert.notEqual(second, first, "not left until its wait is over");
  assert.equal(second.options.resume, first.sessionId);
  assert.ok(matches(second.prompts[0]!, ["background was stopped", "- background command b1 (watch CI)\n"]), second.prompts[0]);
  await r.close();
});

test("a process whose call failed as unreachable but reached the station's tools after it is kept, with its background work", async () => {
  // (mm2 2026-11-23: one call met a kept connection closed under it, ECONNRESET, and the next reached the tools 2 s
  // later; ended at the turn's end as one that lost them, it took 5 background tasks with it)
  const heard = new Map<string, number>();
  const r = new Rig({ toolsHeard: heard });
  await r.accept(message());
  await settle();
  const first = r.claude.last();
  const key = first.options.route;
  heard.set(key, 3);
  first.tasks = [{ id: "b1", kind: "command", description: "watch CI" }];
  first.events({ type: "toolsLost", why: "ECONNRESET: The socket connection was closed unexpectedly" });
  await settle();
  heard.set(key, 4);
  await r.call(key, "chat_state", { kind: "waiting", seconds: 600, for: "CI" });
  first.complete();
  await settle();
  assert.ok(!first.disposed, "reached again: its process and background work are kept");
  assert.equal(r.claude.last(), first);
  await r.close();
});

test("a process that reached the station's tools after one failed call, then lost them for good, is ended", async () => {
  const heard = new Map<string, number>();
  const r = new Rig({ toolsHeard: heard });
  await r.accept(message());
  await settle();
  const first = r.claude.last();
  const key = first.options.route;
  heard.set(key, 3);
  first.events({ type: "toolsLost", why: "ECONNRESET: The socket connection was closed unexpectedly" });
  await settle();
  heard.set(key, 4);
  first.events({ type: "toolsLost", why: "ECONNREFUSED: Unable to connect" });
  await settle();
  first.complete();
  await settle();
  assert.ok(first.disposed, "the last loss, with nothing reached after it, ends the process");
  assert.notEqual(r.claude.last(), first);
  await r.close();
});

test("a process whose call failed as unreachable and reached nothing after it is ended, the count read", async () => {
  const heard = new Map<string, number>();
  const r = new Rig({ toolsHeard: heard });
  await r.accept(message());
  await settle();
  const first = r.claude.last();
  heard.set(first.options.route, 3);
  first.events({ type: "toolsLost", why: "ECONNREFUSED: Unable to connect" });
  await settle();
  first.complete();
  await settle();
  assert.ok(first.disposed, "the process that lost them ends");
  assert.notEqual(r.claude.last(), first);
  await r.close();
});

test("a process that exits while its turn waits on its background work: it goes on at once, told what stopped", async () => {
  const r = new Rig();
  await r.accept(message());
  await settle();
  const first = r.claude.last();
  first.tasks = [{ id: "b1", kind: "command", description: "watch CI" }];
  await r.call(first.options.route, "chat_state", { kind: "waiting", seconds: 600, for: "CI" });
  first.complete();
  await settle();
  assert.equal(r.claude.last(), first, "its process holds its background work while it waits");
  first.events({ type: "closed", why: "claude exited (0)" });
  await settle();
  const second = r.claude.last();
  assert.notEqual(second, first);
  assert.ok(matches(second.prompts[0]!, ["background was stopped", "- background command b1 (watch CI)\n"]), second.prompts[0]);
  await r.close();
});

test("a turn given up on after its nudges shows the agent's last words; one that posted ends done after one reminder", async () => {
  const r = new Rig({ maxNudges: 1 });
  const m = message();
  await r.accept(m);
  await settle();
  const s = r.claude.last();
  s.says("The build passes.");
  s.complete();
  await settle();
  s.complete();
  await settle();
  assert.ok(matches(r.chat.lastText(), ["代为转发", "> The build passes."]), r.chat.lastText());
  // It posted this time: what it said was seen, the notice is the plain one.
  await r.accept(reply(m, "9999.10", "and now?"));
  await settle();
  s.says("Now it fails.");
  await r.call(sessionKey("cl", "C1", m.threadTs), "chat_post", { to: `C1/${m.threadTs}`, text: "Now it fails." });
  s.complete();
  await settle();
  s.complete();
  await settle();
  // (it answered: no ⚠️ under its answer, the turn ends done)
  assert.equal(r.chat.lastText(), "Now it fails.");
  assert.equal(r.store.lastTurn(sessionKey("cl", "C1", m.threadTs))!.ending, "all_done");
  await r.close();
});

test("a turn that posted and said no state is asked once, whatever the most nudges, then ends done", async () => {
  const r = new Rig({ maxNudges: 3 });
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const s = r.claude.last();
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "答好了。" });
  s.complete();
  await settle();
  assert.equal(s.prompts.length, 2, "asked once");
  s.complete();
  await settle();
  assert.equal(s.prompts.length, 2, "not asked again");
  assert.equal(r.store.lastTurn(key)!.ending, "all_done");
  assert.ok(!r.chat.texts().some((t) => t.startsWith("⚠️")), r.chat.texts().join("\n"));
  await r.close();
});

test("a turn with no state is never told stopped before it is asked again", async () => {
  const r = new Rig({ maxNudges: 1 });
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  // (what a device would read as each change is told: cold, its last turn ended with no state, is 意外停止)
  const cold: unknown[] = [];
  const stop = r.store.subscribe((c) => {
    if (c.type !== "session" || c.key !== key) return;
    const t = r.store.lastTurn(key);
    if (r.store.getSession(key)?.running !== true && t !== null && t.endedAt !== null && t.declared === null) cold.push(t);
  });
  r.claude.last().complete();
  await settle();
  assert.equal(r.claude.last().prompts.length, 2, "asked again");
  assert.deepEqual(cold, []);
  stop();
  await r.close();
});

test("a turn its background work woke that only waits on keeps asking what the turn before it asked", async () => {
  const r = new Rig({ maxNudges: 0 });
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const to = `C1/${m.threadTs}`;
  await r.call(key, "chat_post", { to, text: "要不要清理旧的缓存？", kind: "need_human", need: "清理缓存" });
  r.claude.last().complete();
  await settle();
  assert.equal(r.store.lastTurn(key)!.ending, "need_help");
  r.hub.notify(key, "a job ended: build 3 passed");
  await settle();
  await r.call(key, "chat_state", { kind: "waiting", seconds: 600, for: "构建" });
  r.claude.last().complete();
  await settle();
  const kept = r.store.lastTurn(key)!;
  assert.equal(kept.ending, "need_help");
  assert.equal(kept.need, "清理缓存");
  assert.notEqual(kept.about, null);
  await r.close();
});

test("held turns start once released, with what waited meanwhile", async () => {
  const r = new Rig({ maxNudges: 0 });
  const m = message();
  await r.accept(m);
  await settle();
  const session = r.claude.last();
  session.complete();
  await settle();
  r.hub.hold("drain");
  await r.accept(reply(m, "9999.8", "next"));
  await settle();
  assert.equal(session.prompts.length, 1, "held: nothing starts");
  assert.ok(!r.hub.anyRunning());
  r.hub.release("drain");
  await settle();
  assert.equal(session.prompts.length, 2);
  assert.ok(session.prompts[1]!.includes("next"));
  await r.close();
});

test("a station in no workspace starts no turn until it joins one, whatever a drain does", async () => {
  const r = new Rig({ maxNudges: 0 });
  r.hub.hold("unbound");
  const m = message();
  await r.accept(m);
  await settle();
  assert.equal(r.claude.count(), 0, "unbound: no runtime session starts");
  const key = sessionKey("cl", m.channel, m.threadTs);
  assert.equal(r.store.pendingMessages(key).length, 1, "the message waits");
  // A drain that comes and goes meanwhile does not let it through.
  r.hub.hold("drain");
  r.hub.release("drain");
  await settle();
  assert.equal(r.claude.count(), 0);
  assert.ok(r.hub.holds("unbound"));
  r.hub.release("unbound");
  await settle();
  const session = r.claude.last();
  assert.equal(session.prompts.length, 1, "joined: what waited starts");
  assert.ok(session.prompts[0]!.includes("hello"));
  await r.close();
});

test("leaving the workspace ends the runtimes, and coming back resumes the cut-off turn with what it was given", async () => {
  const r = new Rig({ maxNudges: 0 });
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const session = r.claude.last();
  await r.accept(reply(m, "9999.5", "and the docs too"));
  await settle();
  assert.ok(session.steers[0]!.includes("and the docs too"), "given to the running turn");
  assert.deepEqual(r.store.pendingMessages(key), []);
  // An idle process of another session ends as well.
  await r.accept(say("<@UBOT> other"));
  await settle();
  const idle = r.claude.last();
  idle.complete();
  await settle();
  assert.ok(idle !== session && !idle.busyNow && !idle.disposed);

  const said = r.chat.texts().length;
  r.hub.hold("unbound");
  await r.hub.suspendAll();
  assert.ok(session.disposed && idle.disposed, "every runtime process ended");
  assert.equal(session.aborts, 0, "ended, not just interrupted");
  assert.deepEqual([r.claude.shutdowns, r.codex.shutdowns], [1, 1], "and the drivers' own");
  assert.ok(!r.hub.anyRunning());
  assert.equal(r.hub.processState(key), "cold");
  assert.ok(r.session(key).running, "kept for recover");
  assert.deepEqual(
    r.store.pendingMessages(key).map((p) => p.message.text),
    ["and the docs too"],
    "what it may not have read waits again",
  );
  // What the ended runtime still says is not taken: no nudge, no notice, nothing started.
  session.complete();
  await settle();
  assert.equal(r.claude.count(), 2, "no runtime starts while out of the workspace");
  assert.equal(r.chat.texts().length, said, "nothing said in the threads");
  assert.ok(r.session(key).running);

  // Back in the workspace: recover, then release.
  r.hub.recover();
  r.hub.release("unbound");
  await settle();
  const resumed = r.claude.last();
  assert.equal(r.claude.count(), 3, "only the cut-off turn resumes; the idle session waits for its next message");
  assert.equal(resumed.options.resume, session.sessionId, "on the same runtime session");
  assert.ok(matches(resumed.prompts[0]!, ["restarted while you were in the middle of a turn", "and the docs too"]), JSON.stringify(resumed.prompts));
  assert.deepEqual(r.store.pendingMessages(key), []);
  await r.close();
});

test("a turn that had already said final is not resumed after leaving the workspace", async () => {
  const r = new Rig({ maxNudges: 0 });
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  r.hub.hold("unbound");
  await r.hub.suspendAll();
  assert.ok(r.claude.last().disposed);
  assert.ok(!r.session(key).running);
  r.hub.recover();
  r.hub.release("unbound");
  await settle();
  assert.equal(r.claude.count(), 1, "nothing to resume");
  await r.close();
});

test("when the runtime session cannot be resumed, a new one starts and is told to catch up", async () => {
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const old = r.claude.last();
  old.end({ kind: "failed", reason: "exited", message: "gone" });
  old.events({ type: "closed", why: "gone" });
  await settle();
  r.claude.unresumable.add(old.sessionId);
  await r.accept(reply(m, "9999.4", "still there?"));
  await settle();
  const now = r.claude.last();
  assert.notEqual(now, old);
  assert.equal(now.options.resume, undefined);
  assert.ok(matches(now.prompts[0]!, ["could not be restored", "still there?"]));
  // Told where its earlier conversation is, to read it itself: its execution history and its threads.
  const key = sessionKey("cl", "C1", m.threadTs);
  assert.ok(now.prompts[0]!.includes(`session_history with chat ${key}`) && now.prompts[0]!.includes(`chat_history for C1/${m.threadTs}`), now.prompts[0]);
  await r.close();
});

test("idle claude processes beyond the warm limit are evicted, oldest first, as soon as another goes idle", async () => {
  const time = testClock();
  const r = new Rig({ maxWarmClaude: 1, warmMinutes: 0, clock: time.clock });
  await r.accept(message({ ts: "1.1", threadTs: "1.1" }));
  await settle();
  r.claude.last().end({ kind: "aborted" });
  await settle();
  assert.ok(!r.claude.last().disposed, "within the limit");
  // Idle for a moment longer than the next one will be.
  await time.adjust(5);
  await r.accept(message({ ts: "2.1", threadTs: "2.1" }));
  await settle();
  r.claude.last().end({ kind: "aborted" });
  await settle();
  assert.deepEqual(
    r.claude.sessions.map((s) => s.disposed),
    [true, false],
  );
  await r.close();
});

test("an idle process within the limit is evicted at its own deadline", async () => {
  const time = testClock();
  const r = new Rig({ maxWarmClaude: 1, warmMinutes: 0.002, clock: time.clock }); // 120 ms
  await r.accept(message());
  await settle();
  r.claude.last().end({ kind: "aborted" });
  await settle();
  await time.adjust(119);
  await settle();
  assert.ok(!r.claude.last().disposed, "not idle long enough yet");
  await time.adjust(1);
  await settle();
  assert.ok(r.claude.last().disposed);
  await r.close();
});

test("a running turn is never evicted", async () => {
  const time = testClock();
  const r = new Rig({ maxWarmClaude: 0, warmMinutes: 0, clock: time.clock });
  await r.accept(message());
  await time.adjust(60_000);
  await settle();
  assert.ok(!r.claude.last().disposed);
  await r.close();
});

test("a single-session connect gathers every thread into one session and replies where asked", async () => {
  const r = new Rig();
  const a = say("<@UTEAM> build A");
  await r.accept(a, "team");
  await settle();
  await r.accept(say("unrelated chatter", { addressed: false, channel: "C2" }), "team");
  const b = say("<@UTEAM> build B", { channel: "C2" });
  await r.accept(b, "team");
  await settle();
  assert.equal(r.claude.count(), 1);
  assert.equal(r.store.listSessions().length, 1);
  const bound = r.store.binding("team")!;
  assert.equal(r.session(bound).scope, "all");
  const session = r.claude.last();
  assert.ok(matches(session.steers[0]!, ['thread="C2/', "build B"]));
  assert.ok(![...session.steers, ...session.prompts].join("\n").includes("unrelated chatter"));
  // A reply in a thread the session already follows needs no mention.
  await r.accept(reply(a, "9999.8", "and tests too"), "team");
  await settle();
  assert.ok(session.steers.at(-1)!.includes("and tests too"));
  session.reads();
  await r.call(bound, "chat_post", { to: `C2/${b.threadTs}`, text: "B done" });
  assert.deepEqual(r.teamChat.posts, [[{ channel: "C2", threadTs: b.threadTs }, "B done"]]);
  await r.close();
});

test("a single-session connect without require mention hears every message", async () => {
  const r = new Rig({ teamRequireMention: false });
  await r.accept(say("anyone around?", { addressed: false }), "team");
  await settle();
  assert.equal(r.claude.count(), 1);
  assert.ok(r.claude.last().prompts[0]!.includes("anyone around?"));
  await r.close();
});

test("a single-session connect can be pointed at a new or an existing session", async () => {
  const r = new Rig();
  await r.accept(say("<@UTEAM> one"), "team");
  await settle();
  const old = r.store.binding("team")!;
  const fresh = await bindSingle(r.hub, "team", null, "值班", null);
  assert.notEqual(fresh, old);
  assert.equal(r.session(fresh).title, "值班");
  await r.accept(say("<@UTEAM> two"), "team");
  await settle();
  assert.equal(r.claude.count(), 2, "the new binding got its own runtime session");
  assert.ok(r.claude.last().prompts[0]!.includes("two"));

  // Binding a session that another connect started: replies still go out where each thread came in.
  const m = say("<@UBOT> from cl");
  await r.accept(m);
  await settle();
  const clKey = sessionKey("cl", "C1", m.threadTs);
  await bindSingle(r.hub, "team", clKey, null, null);
  const t = say("<@UTEAM> via team", { channel: "C7" });
  await r.accept(t, "team");
  await settle();
  assert.deepEqual(
    r.store.sessionThreads(clKey).map((x) => [x.thread.channel, x.connect]),
    [
      ["C7", "team"],
      ["C1", "cl"],
    ],
  );
  r.claude.last().reads();
  await r.call(clKey, "chat_post", { to: `C7/${t.threadTs}`, text: "to team thread" });
  await r.call(clKey, "chat_post", { to: `C1/${m.threadTs}`, text: "to cl thread" });
  assert.deepEqual(r.teamChat.texts(), ["to team thread"]);
  assert.deepEqual(r.chat.texts(), ["to cl thread"]);
  await assert.rejects(async () => await bindSingle(r.hub, "team", sessionKey("gpt", "C1", "1.1"), null, null), /unknown session/);
  await assert.rejects(async () => await bindSingle(r.hub, "cl", null, null, null), /not single-session/);
  await r.close();
});

test("a chat opened on the admin page reaches the session like Slack, and the agent answers there", async () => {
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  r.claude.last().complete();
  await settle();
  r.store.setTitle(key, "排查");
  const thread = openChat(r.hub, key, "local", null);
  assert.equal(thread.title, "排查", "its own chat keeps the name the session was given");
  sayIn(r.hub, thread.id, "local", "现在进展如何？");
  await settle();
  const prompt = r.claude.last().prompts.at(-1)!;
  assert.ok(matches(prompt, [`<message via="web" connect="chat" thread="CHAT/${thread.threadTs}"`, `from="管理员 (local)"`]), prompt);
  assert.ok(prompt.includes("现在进展如何"));
  const to = `CHAT/${thread.threadTs}`;
  assert.equal(await r.call(key, "chat_post", { to, text: "快好了", kind: "all_done", done: "答了进展：快好了，没有别的要做" }), `Posted to ${to}, and recorded state all_done.`);
  assert.deepEqual(
    r.said(thread.id).map((x) => [x.authorKind, x.text]),
    [
      ["person", "现在进展如何？"],
      ["agent", "快好了"],
    ],
  );
  assert.equal(r.chat.texts().length, 1, "only the Slack thread's own answer went to Slack");
  assert.ok((await r.call(key, "chat_history", { to })).includes("现在进展如何"));
  assert.throws(() => openChat(r.hub, "nope", "local", null), /unknown session/);
  await r.close();
});

test("a person's message in a chat with several agents reaches each of them once", async () => {
  const r = new Rig();
  const one = await newSession(r.hub, chat("claude"));
  const two = await newSession(r.hub, chat("codex"));
  addToThread(r.hub, one[1].id, two[0]);
  const quote = { author: "Claude", role: "agent", ts: "1.000001", text: "上一条", comment: "这里" };
  sayIn(r.hub, one[1].id, "a@example.com", "你们俩分一下工", [], [quote]);
  await settle();
  for (const driver of [r.claude, r.codex]) {
    assert.equal(driver.count(), 1);
    const prompt = driver.last().prompts[0]!;
    assert.ok(prompt.includes("[Quote] From your own earlier message 1.000001 in this conversation:\n> 上一条\nTheir comment on it: 这里\n\n你们俩分一下工"), prompt);
  }
  assert.equal(r.store.pendingMessages(one[0]).length + r.store.pendingMessages(two[0]).length, 0);
  const said = r.said(one[1].id);
  assert.equal(said[0]!.text, "你们俩分一下工", "the words are stored as typed; the quote is a column");
  assert.equal(said[0]!.quotes[0]!.comment, "这里");
  await r.close();
});

test("a pending message edited before delivery reaches the agent as edited", async () => {
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const session = r.claude.last();
  session.unsteerable = true;
  const edited = reply(m, "9999.5", "first draft");
  await r.accept(edited);
  await settle(); // it waits: the running turn takes no steer
  await r.hub.receive("cl", { type: "changed", channel: "C1", threadTs: m.threadTs, ts: edited.ts, text: "final words" });
  session.complete();
  await settle();
  const prompt = session.prompts[1]!;
  assert.ok(prompt.includes("final words") && !prompt.includes("first draft"), prompt);
  assert.equal(r.store.pendingMessages(sessionKey("cl", "C1", m.threadTs)).length, 0);
  await r.close();
});

test("deleting a session ends its process and removes its workspace, exclusive transcripts under <data>, the threads only it was in and what the readers kept of its transcript's reading", async () => {
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const row = r.session(key);
  // The runtime's transcript lives in the station-managed profile home under <data> and is deleted when exclusive.
  const transcript = join(r.config.profiles[0]!.home, "projects", "x", `${row.runtimeSessionId}.jsonl`);
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, "{}\n");
  // Read as a reader reads it (read/sessions.ts `transcriptState`).
  const marks = marksDir(r.config.dataDir);
  stateOf("claude", transcriptPaths("claude", r.config.dataDir, homesFirst(r.config.profiles, row.profile), r.store.runtimeSessions(key)).paths, marks);
  assert.equal(readdirSync(marks).length, 1);
  assert.ok(existsSync(row.workspace));
  await deleteSession(r.hub, key);
  assert.ok(r.claude.last().disposed);
  assert.equal(r.store.getSession(key), null);
  assert.equal(r.store.threadAt("slack:T1", "C1", m.threadTs), null);
  assert.ok(!existsSync(row.workspace));
  assert.ok(!existsSync(dirname(row.workspace)));
  assert.ok(!existsSync(transcript));
  assert.deepEqual(readdirSync(marks), []);
  await r.close();
});

test("archiving hands an idle session to cold storage, never on a timer for what was archived before", async () => {
  const packed: string[] = [];
  const restored: string[] = [];
  const r = new Rig({ cold: { isCold: async () => false, restore: (key) => void restored.push(key), pack: (key) => void packed.push(key) } });
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_state", { kind: "final" });
  r.claude.last().complete();
  await settle();
  r.store.setArchived(key, true, MANUAL);
  autoArchive(r.hub, Date.now() + 3 * 86_400_000);
  await settle();
  assert.deepEqual(packed, [], "a timer must not pack old archives");
  archive(r.hub, key, true);
  await settle();
  assert.ok(r.claude.last().disposed, "its idle process ends");
  assert.deepEqual(packed, [key], "an explicit archive does");
  archive(r.hub, key, false);
  assert.deepEqual(restored, [key]);
  await r.close();
});

test("archiving ends the wait and every job and service; only a new message wakes it, and only a mention one archived by hand", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  for (const by of [AUTO, MANUAL]) {
    const r = new Rig();
    const stopped: string[] = [];
    r.hub.setJobs({
      stop: async (id) => {
        stopped.push(id);
        r.store.jobEnded(id, "stopped", null);
        return r.store.getJob(id)!;
      },
    });
    const m = message();
    await r.accept(m);
    await settle();
    const key = sessionKey("cl", "C1", m.threadTs);
    r.store.insertJob({ ...watchJob(key), id: "build", token: "tb", watch: false });
    r.store.insertJob({ ...watchJob(key), id: "page", token: "tp", port: 47123, watch: false });
    await r.call(key, "chat_state", { kind: "waiting", seconds: 10, for: "任务跑完" });
    r.claude.last().complete();
    await settle();
    archiveBy(r.hub, key, true, by);
    await settle();
    assert.deepEqual(stopped.sort(), ["build", "page"], by);
    t.mock.timers.tick(30_000);
    r.hub.notify(key, "a job ended");
    await settle();
    assert.equal(r.claude.last().prompts.length, 1, `${by}: neither the clock nor a notice wakes it`);
    assert.ok(r.store.getSession(key)!.archivedAt !== null);
    const posts = r.chat.posts.length;
    await r.accept(reply(m, "9999.2", "还在吗"));
    await settle();
    if (by === AUTO) {
      assert.equal(r.store.getSession(key)!.archivedAt, null, "a new message brings it back");
      assert.ok(r.claude.last().prompts.at(-1)!.includes("还在吗"));
    } else {
      assert.ok(r.store.getSession(key)!.archivedAt !== null, "archived by hand, it stays so");
      assert.equal(r.claude.last().prompts.length, 1);
      await r.accept(reply(m, "9999.3", "<@UBOT> 回来了", { addressed: true }));
      await settle();
      assert.equal(r.store.getSession(key)!.archivedAt, null, "mentioned, it is back");
      assert.ok(r.claude.last().prompts.at(-1)!.includes("回来了"));
    }
    assert.equal(r.chat.posts.length, posts, "nothing is said of the archive");
    await r.close();
  }
});

test("idle chats that are done are archived by the station; busy, blocked, unread and bound ones stay", async () => {
  const r = new Rig();
  const day = 86_400_000;
  const m = message();
  await r.accept(m);
  await settle();
  const idle = sessionKey("cl", "C1", m.threadTs);
  await r.call(idle, "chat_state", { kind: "final" });
  r.claude.last().complete();
  await settle();
  const b = say("<@UBOT> look", { channel: "C2" });
  await r.accept(b);
  await settle();
  const blocked = sessionKey("cl", "C2", b.threadTs);
  await r.call(blocked, "chat_state", { kind: "block" });
  r.claude.last().complete();
  await settle();
  const [web, thread] = await newSession(r.hub, chat());
  sayIn(r.hub, thread.id, "local", "hi");
  await settle();
  // The agent's answer is unread: the chat stays.
  await r.call(web, "chat_post", { to: `CHAT/${thread.threadTs}`, text: "hello", kind: "final" });
  r.claude.last().complete();
  await settle();
  await r.accept(say("<@UBOT> hi"), "team");
  await settle();
  const bound = r.store.binding("team")!;
  await r.call(bound, "chat_state", { kind: "final" });
  r.claude.last().complete();
  await settle();

  const now = Date.now();
  const due = autoArchive(r.hub, now);
  assert.ok(r.store.listSessions().every((s) => s.archivedAt === null), "nothing has idled a day yet");
  // The next look is when the first of them will have idled a day, not on an hourly sweep.
  assert.ok(due !== null && due > now && due <= now + day, `next due ${due}`);
  const later = Date.now() + 2 * day;
  autoArchive(r.hub, later);
  assert.equal(r.session(idle).archivedBy, AUTO);
  assert.equal(r.session(blocked).archivedAt, null, "stopped at a block");
  assert.equal(r.session(web).archivedAt, null, "unread");
  assert.equal(r.session(bound).archivedAt, null, "a single-session connect's");
  r.store.setRead("local", thread.id, r.store.lastEntry(thread.id));
  // A job of its own still up (a watch above all): it stays until the job is over.
  r.store.insertJob(watchJob(web));
  autoArchive(r.hub, later);
  assert.equal(r.session(web).archivedAt, null, "its watch runs");
  r.store.jobEnded("job_w", "stopped", null);
  // Pinned by anyone, it stays in the lists.
  r.store.setPin("dev@example.com", web, true);
  autoArchive(r.hub, later);
  assert.equal(r.session(web).archivedAt, null, "pinned");
  r.store.setPin("dev@example.com", web, false);
  autoArchive(r.hub, later);
  assert.equal(r.session(web).archivedBy, AUTO);
  assert.ok(r.store.getThread(thread.id)!.hiddenAt !== null, "its own chat with it");
  // Someone writes in the Slack thread again: its session is back.
  await r.accept(reply(m, "9999.5", "<@UBOT> one more"));
  assert.equal(r.session(idle).archivedAt, null);
  // A chat opened with a session that has one is a chat of its own, archived alone.
  archive(r.hub, web, false);
  r.store.setTitle(web, "值班");
  const second = openChat(r.hub, web, "local", null);
  assert.equal(second.home, null);
  assert.equal(second.title, null, "a chat of its own does not take the session's name");
  archiveChat(r.hub, second.id, true);
  assert.equal(r.session(web).archivedAt, null);
  assert.ok(r.store.getThread(second.id)!.hiddenAt !== null);
  archiveChat(r.hub, thread.id, true);
  assert.equal(r.session(web).archivedBy, MANUAL);
  await settle();
  await r.close();
});

test("a session heard only in Slack is archived after three idle days even when stopped at a block", async () => {
  const r = new Rig();
  const day = 86_400_000;
  const m = message();
  await r.accept(m);
  await settle();
  const blocked = sessionKey("cl", "C1", m.threadTs);
  await r.call(blocked, "chat_state", { kind: "block" });
  r.claude.last().complete();
  await settle();
  const [web, thread] = await newSession(r.hub, chat());
  sayIn(r.hub, thread.id, "local", "hi");
  await settle();
  await r.call(web, "chat_state", { kind: "block" });
  r.claude.last().complete();
  await settle();
  r.store.setRead("local", thread.id, r.store.lastEntry(thread.id));

  const now = Date.now();
  const due = autoArchive(r.hub, now + 2 * day);
  assert.equal(r.session(blocked).archivedAt, null, "two days are not enough");
  assert.ok(due !== null && due <= now + 3 * day + 60_000, `next due ${due}`);
  autoArchive(r.hub, now + 4 * day);
  assert.equal(r.session(blocked).archivedBy, AUTO);
  assert.equal(r.session(web).archivedAt, null, "a still.fail chat's block waits for its starter");
  // Someone answers in the Slack thread: it is back.
  await r.accept(reply(m, "9999.5", "<@UBOT> here you go"));
  assert.equal(r.session(blocked).archivedAt, null);
  await settle();
  await r.close();
});

test("pinned chats survive idle archiving, their agent's other chats too, but can be archived by hand", async () => {
  const r = new Rig();
  const [key, thread] = await newSession(r.hub, chat());
  r.store.setPin("alice", key, true);
  autoArchive(r.hub, Date.now() + 3 * 86_400_000);
  assert.equal(r.session(key).archivedAt, null);
  assert.equal(r.store.getThread(thread.id)!.hiddenAt, null);
  const second = openChat(r.hub, key, "alice", null);
  autoArchive(r.hub, Date.now() + 3 * 86_400_000);
  assert.equal(r.store.getThread(second.id)!.hiddenAt, null);
  archiveChat(r.hub, second.id, true);
  assert.ok(r.store.getThread(second.id)!.hiddenAt !== null);
  archiveChat(r.hub, thread.id, true);
  assert.ok(r.session(key).archivedAt !== null);
  await settle();
  await r.close();
});

test("kept chats survive idle archiving but can be archived by hand", async () => {
  const r = new Rig();
  const [key, thread] = await newSession(r.hub, chat());
  r.store.keepChat("alice", thread.id);
  autoArchive(r.hub, Date.now() + 3 * 86_400_000);
  assert.equal(r.session(key).archivedAt, null);
  assert.equal(r.store.getThread(thread.id)!.hiddenAt, null);
  const second = openChat(r.hub, key, "alice", null);
  r.store.keepChat("alice", second.id);
  autoArchive(r.hub, Date.now() + 3 * 86_400_000);
  assert.equal(r.store.getThread(second.id)!.hiddenAt, null);
  archiveChat(r.hub, second.id, true);
  assert.ok(r.store.getThread(second.id)!.hiddenAt !== null);
  archiveChat(r.hub, thread.id, true);
  assert.ok(r.session(key).archivedAt !== null);
  await settle();
  await r.close();
});

test("a chat of its own restored after its agent was archived brings its agent back, and one with an agent shown leaves the rest", async () => {
  const r = new Rig();
  const [key, thread] = await newSession(r.hub, chat());
  const second = openChat(r.hub, key, "alice", null);
  archiveChat(r.hub, second.id, true);
  archiveChat(r.hub, thread.id, true);
  assert.ok(r.session(key).archivedAt !== null);
  await archiveChat(r.hub, second.id, false);
  assert.equal(r.store.getThread(second.id)!.hiddenAt, null);
  assert.equal(r.session(key).archivedAt, null, "a chat is listed by an agent that is shown");

  const [other] = await newSession(r.hub, chat());
  addToThread(r.hub, second.id, other);
  archive(r.hub, other, true);
  archiveChat(r.hub, second.id, true);
  await archiveChat(r.hub, second.id, false);
  assert.ok(r.session(other).archivedAt !== null, "another agent is shown: this one stays archived");
  await settle();
  await r.close();
});

test("where only what the archive review recommended is archived on its own, an idle chat waits for its recommendation", async () => {
  const r = new Rig();
  const later = Date.now() + 3 * 86_400_000;
  const [key, thread] = await newSession(r.hub, chat());
  r.edit((raw: any) => { raw.autoArchiveReviewed = true; });
  autoArchive(r.hub, later);
  assert.equal(r.session(key).archivedAt, null, "the review is off: nothing goes");
  r.edit((raw: any) => { raw.automaticDecisions = { completion: { enabled: true, model: "m" } }; });
  autoArchive(r.hub, later);
  assert.equal(r.session(key).archivedAt, null, "not recommended yet");
  r.store.suggestArchive(key, thread.id, r.store.lastEntry(thread.id));
  autoArchive(r.hub, later);
  assert.equal(r.session(key).archivedBy, AUTO);
  await settle();
  await r.close();
});

const withProfile = (id: string, name: string, models: string[]) => (raw: any) => raw.profiles.push({ ...raw.profiles[0], id, name, models });

test("another runtime, model, effort or speed is said in the chat with how it ran and how it runs; another account alone is not", async () => {
  const r = new Rig();
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  r.claude.last().complete();
  await settle();
  r.edit(withProfile("cc2", "another", ["opus", "sonnet"]));
  r.edit((raw) => raw.profiles.filter((p: any) => p.id === "cc").forEach((p: any) => (p.models = [...(p.models ?? []), "sonnet"])));
  const thread = r.store.latestThread(key)!.thread.id;
  const notices = () => r.store.entriesAfter(thread, 0).filter((e) => e.authorKind === "station");
  const before = r.session(key);
  await configure(r.hub, key, { model: "sonnet", effort: "low" });
  const [said] = notices();
  // Its words what changed alone (Slack, an app from before); kept with how it ran and runs, the account named.
  assert.equal(r.chat.lastText(), `已切换：Opus · ${before.effort} → Sonnet · low`);
  assert.equal(said?.text, r.chat.lastText());
  const run = { runtime: "claude", fast: before.fast, profile: "cc", account: said?.change?.was.account, pinned: false, context: null };
  assert.equal(typeof said?.change?.was.account, "string");
  assert.deepEqual(said?.change, { was: { ...run, model: "opus", effort: before.effort }, now: { ...run, model: "sonnet", effort: "low" } });
  // Kept to another account: nothing said.
  await configure(r.hub, key, { profile: "cc2" });
  assert.equal(notices().length, 1);
  await r.close();
});

test("a session changes profile, model and effort by hand, and is taken on by another profile when its own cannot run", async () => {
  const r = new Rig();
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const refused = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error("not refused");
  };
  r.edit(withProfile("cc2", "another", ["opus"]));
  // Changed while a turn runs: that turn goes on in its process, which ends before the next turn; the next starts on
  // the new profile.
  const running = r.claude.last();
  await configure(r.hub, key, { profile: "cc2" });
  assert.equal(r.session(key).profile, "cc2");
  assert.ok(!running.disposed, "the running turn is not cut off");
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  running.complete();
  await settle();
  await r.accept({ ...say("<@UBOT> once more"), threadTs: m.threadTs });
  await settle();
  assert.ok(running.disposed, "its process ended before the next turn");
  assert.equal(r.claude.last().options.profile.id, "cc2", "the next turn runs as changed");
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  r.claude.last().complete();
  await settle();
  assert.ok((await refused(configure(r.hub, key, { profile: "cx" }))).includes("无法运行 Claude Code"));
  r.edit(withProfile("cc3", "third", []));
  assert.ok((await refused(configure(r.hub, key, { profile: "cc3" }))).includes("「third」无法运行 opus"), "only one with its model enabled");
  // Its model and effort change too, to what a profile of its runtime runs.
  assert.ok((await refused(configure(r.hub, key, { model: "gpt-5" }))).includes("没有可运行 gpt-5 的 Claude Code Profile"));
  assert.ok((await refused(configure(r.hub, key, { effort: "ultra" }))).includes("思考深度只有"));
  r.edit((raw) => raw.profiles.filter((p: any) => p.id === "cc" || p.id === "cc2").forEach((p: any) => (p.models = [...(p.models ?? []), "sonnet"])));
  // Another model on the same profile while a turn runs: its process takes it in place before the next turn, nothing
  // it runs in the background lost to a new start.
  await r.accept({ ...say("<@UBOT> and again"), threadTs: m.threadTs });
  await settle();
  const same = r.claude.last();
  assert.ok(same.busyNow);
  await configure(r.hub, key, { model: "sonnet", effort: "low" });
  assert.deepEqual(same.retuned, [], "not while its turn runs");
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  same.complete();
  await settle();
  await r.accept({ ...say("<@UBOT> on sonnet"), threadTs: m.threadTs });
  await settle();
  assert.equal(r.claude.last(), same, "the same process");
  assert.deepEqual(same.retuned, [["sonnet", "low"]]);
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  same.complete();
  await settle();
  // Idle, one that cannot take it in place (Claude and another effort) ends at once; the next turn starts as changed.
  same.retunable = false;
  await configure(r.hub, key, { effort: "high" });
  assert.ok(same.disposed);
  await configure(r.hub, key, { profile: "cc2", model: "sonnet", effort: "low" });
  let row = r.session(key);
  assert.deepEqual([row.model, row.effort], ["sonnet", "low"]);
  assert.ok(row.profilePinned, "kept to it by hand");
  // Another model alone: what went with the old one starts over, the effort default and the profile the station's pick
  // among those with it enabled.
  r.edit((raw) => raw.profiles.filter((p: any) => p.id === "cc3").forEach((p: any) => (p.models = [...p.models, "haiku"])));
  await configure(r.hub, key, { model: "haiku" });
  row = r.session(key);
  assert.deepEqual([row.model, row.effort, row.profile, row.profilePinned], ["haiku", null, "cc3", false]);
  await configure(r.hub, key, { profile: "cc2", model: "sonnet", effort: "low" });
  // Given back to the station, and its own used up: the next start runs on the other one, which takes it on.
  await configure(r.hub, key, { profile: null });
  assert.ok(!r.session(key).profilePinned);
  await r.hub.evict(key);
  r.hub.accounts.setHealth((id) => (id === "cc2" ? { quota: { state: "ok", windows: [{ label: "每周", usedPercent: 100, resetsAt: null }], detail: null, checkedAt: 0 } } : {}));
  await r.accept({ ...say("<@UBOT> and the tests"), threadTs: m.threadTs });
  await settle();
  assert.equal(r.session(key).profile, "cc");
  await r.close();
});

test("a session given back to the station has its account picked again as a new one's would be, its own process not counted", async () => {
  const r = new Rig();
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  // Both run its model (opus, its connect's).
  r.edit((raw) => {
    raw.profiles[0].models = ["opus"];
    raw.profiles.push({ ...raw.profiles[0], id: "cc2", name: "another" });
  });
  const used = (cc: number, cc2: number) =>
    r.hub.accounts.setHealth((id) => ({ quota: { state: "ok", windows: [{ label: "5h", usedPercent: id === "cc" ? cc : cc2, resetsAt: null }], detail: null, checkedAt: 0 } }));
  const on = () => [r.session(key).profile, r.session(key).profilePinned];
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  r.claude.last().complete();
  await settle();
  assert.equal(r.session(key).profile, "cc");
  // Its process stays on cc: counted, cc would look the busier one, and it would move for nothing.
  used(30, 40);
  await configure(r.hub, key, { repick: true });
  assert.deepEqual(on(), ["cc", false]);
  // Kept to cc2 by hand, then given back: it stays there until picked again, when the pool's choice takes it.
  await configure(r.hub, key, { profile: "cc2" });
  await configure(r.hub, key, { profile: null });
  assert.deepEqual(on(), ["cc2", false]);
  await configure(r.hub, key, { profile: "cc2" });
  await configure(r.hub, key, { repick: true });
  assert.deepEqual(on(), ["cc", false]);
  // With a profile given, that one is kept to.
  await configure(r.hub, key, { profile: "cc2", repick: true });
  assert.deepEqual(on(), ["cc2", true]);
  await r.close();
});

test("a session stays on an account whose five hours are nearly full, though another has room and its context was just compacted", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  const now = time.clock.currentTimeMillisUnsafe();
  const HOUR = 60 * 60 * 1000;
  const used: Record<string, number> = { cc: 10, cc2: 10 };
  const quota = (five: number) => ({
    state: "ok",
    windows: [
      { label: "5 小时", usedPercent: five, resetsAt: now + 2 * HOUR, minutes: 300 },
      { label: "每周", usedPercent: 20, resetsAt: now + 100 * HOUR, minutes: 7 * 24 * 60 },
    ],
    detail: null,
    checkedAt: now,
  });
  r.hub.accounts.setHealth((id) => ({ quota: quota(used[id] ?? 0) }));
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const turn = async (text: string) => {
    await r.accept({ ...say(`<@UBOT> ${text}`), threadTs: m.threadTs });
    await settle();
  };
  const done = async () => {
    await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
    r.claude.last().complete();
    await settle();
  };
  // Its calls as the usage counter records them: [turn, context] each, on its profile.
  let call = 0;
  const calls = (session: string, profile: string, each: [string, number][]) =>
    r.store.recordUsage(`/t/${session}`, { session, offset: call, model: "m" }, "claude", each.map(([turn, context]) => [
      { id: `c${call++}`, at: now + call, model: "m", subagent: false, fast: false, input: 0, cacheRead: context, cacheWrite: 0, cacheWriteLong: 0, output: 1, calls: 1, context, window: null },
      { turn, person: null, thread: null, profile },
    ]));
  await done();
  // Both run its model.
  r.edit((raw) => (raw.profiles[0].models = ["opus"]));
  r.edit(withProfile("cc2", "another", ["opus"]));
  const own = r.session(key).profile;
  // Where its model is compacted here: another session's went from 200k to 15k.
  calls("ember:elsewhere", own, [["x", 200_000], ["x", 15_000]]);
  // Nearly full, another with room: it stays, in the same process, compacted or not. Moving on a crowded window
  // alone sent sessions back and forth between accounts, a notice in its chat each time.
  used[own] = 85;
  const first = r.claude.last();
  calls(key, own, [["t1", 60_000], ["t1", 90_000]]);
  await turn("once more");
  assert.equal(r.claude.last(), first);
  assert.equal(r.session(key).profile, own);
  await done();
  // Its runtime compacted it.
  calls(key, own, [["t2", 120_000], ["t2", 20_000]]);
  await turn("and again");
  assert.equal(r.claude.last(), first);
  assert.equal(r.session(key).profile, own);
  await done();
  // About to be compacted: three quarters of where its model is compacted here.
  calls(key, own, [["t4", 100_000], ["t5", 140_000], ["t6", 151_000]]);
  await turn("nearly full");
  assert.equal(r.session(key).profile, own);
  await done();
  assert.equal(r.hub.accounts.runOn(key).id, own);
  await r.close();
});

test("a session runs on the subscription; its allowance used up, on the API key, and back on the subscription as soon as one can run again", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  const now = time.clock.currentTimeMillisUnsafe();
  r.edit((raw) => {
    raw.profiles[0] = { ...raw.profiles[0], access: { kind: "subscription" }, models: ["opus"] };
    raw.profiles.push({ id: "key", runtime: "claude", home: "homes/key", access: { kind: "anthropic-api", key: "k" }, models: ["opus"] });
  });
  const used = { cc: 60 };
  r.hub.accounts.setHealth((id) =>
    id === "cc" ? { quota: { state: "ok", windows: [{ label: "每周", usedPercent: used.cc, resetsAt: null }], detail: null, checkedAt: now } } : { quota: { state: "unsupported", windows: [], detail: "", checkedAt: now } },
  );
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  assert.equal(r.session(key).profile, "cc", "an API key, counted as half used, does not come before it");
  const turn = async (text: string) => {
    await r.accept({ ...say(`<@UBOT> ${text}`), threadTs: m.threadTs });
    await settle();
  };
  const done = async () => {
    await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
    r.claude.last().complete();
    await settle();
  };
  let call = 0;
  const calls = (profile: string, each: [string, number][]) =>
    r.store.recordUsage(`/t/${key}`, { session: key, offset: call, model: "m" }, "claude", each.map(([turn, context]) => [
      { id: `c${call++}`, at: now + call, model: "m", subagent: false, fast: false, input: 0, cacheRead: context, cacheWrite: 0, cacheWriteLong: 0, output: 1, calls: 1, context, window: null },
      { turn, person: null, thread: null, profile },
    ]));
  await done();
  // Used up: the next turn goes on on the key.
  used.cc = 100;
  await turn("once more");
  assert.equal(r.session(key).profile, "key");
  await done();
  // Refilled, context uncompacted, but process has background work (`holding`): it stays on the key until that ends.
  used.cc = 0;
  calls("key", [["t1", 60_000], ["t1", 90_000]]);
  const onKey = r.claude.last();
  onKey.tasks = [{ id: "a1", kind: "agent", description: "build" }];
  await turn("meanwhile");
  assert.equal(r.claude.last(), onKey);
  assert.equal(r.session(key).profile, "key");
  await done();
  // Background work finished: the next turn moves back to the subscription at once without waiting for compaction.
  onKey.tasks = [];
  await turn("and again");
  assert.ok(onKey.disposed);
  assert.equal(r.session(key).profile, "cc");
  await done();
  // Kept on the billed-per-use profile by hand: it stays pinned even when a subscription is usable.
  await configure(r.hub, key, { profile: "key" });
  await turn("pinned on key");
  assert.equal(r.session(key).profile, "key");
  await done();
  await turn("still pinned on key");
  assert.equal(r.session(key).profile, "key");
  await done();
  await r.close();
});

test("a session on OpenRouter moves to a newly added subscription on the next turn without waiting for compaction", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  const now = time.clock.currentTimeMillisUnsafe();
  r.edit((raw) => {
    raw.connects[0].bind.model = "claude-opus-5-5";
    raw.profiles = [
      {
        id: "or",
        runtime: "claude",
        home: "homes/or",
        access: { kind: "api-provider", provider: "openrouter", key: "k" },
        models: ["anthropic/claude-opus-5.5"],
      },
    ];
  });
  r.hub.accounts.setHealth((id) =>
    id === "or"
      ? { quota: { state: "unsupported", windows: [], detail: "", checkedAt: now } }
      : { quota: { state: "ok", windows: [{ label: "每周", usedPercent: 0, resetsAt: null }], detail: null, checkedAt: now } },
  );
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  assert.equal(r.session(key).profile, "or");
  assert.equal(r.claude.last().options.model, "anthropic/claude-opus-5.5");
  const turn = async (text: string) => {
    await r.accept({ ...say(`<@UBOT> ${text}`), threadTs: m.threadTs });
    await settle();
  };
  const done = async () => {
    await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
    r.claude.last().complete();
    await settle();
  };
  let call = 0;
  r.store.recordUsage(`/t/${key}`, { session: key, offset: call, model: "anthropic/claude-opus-5.5" }, "claude", [
    [
      { id: `c${call++}`, at: now + call, model: "anthropic/claude-opus-5.5", subagent: false, fast: false, input: 0, cacheRead: 60_000, cacheWrite: 0, cacheWriteLong: 0, output: 1, calls: 1, context: 60_000, window: null },
      { turn: "t1", person: null, thread: null, profile: "or" },
    ],
    [
      { id: `c${call++}`, at: now + call, model: "anthropic/claude-opus-5.5", subagent: false, fast: false, input: 0, cacheRead: 90_000, cacheWrite: 0, cacheWriteLong: 0, output: 1, calls: 1, context: 90_000, window: null },
      { turn: "t1", person: null, thread: null, profile: "or" },
    ],
  ]);
  await done();
  const onOpenRouter = r.claude.last();
  // Add a new subscription profile serving the same model: next turn moves off OpenRouter immediately.
  r.edit((raw) => {
    raw.profiles.push({
      id: "cc-new",
      runtime: "claude",
      home: "homes/cc-new",
      access: { kind: "subscription" },
      models: ["claude-opus-5-5"],
    });
  });
  await turn("next turn");
  assert.ok(onOpenRouter.disposed);
  assert.equal(r.session(key).profile, "cc-new");
  assert.equal(r.claude.last().options.profile.id, "cc-new");
  assert.equal(r.claude.last().options.model, "claude-opus-5-5");
  await done();
  await r.close();
});

test("the station's variables for its agents changed: a process that could take a model in place still ends, the next starts with them", async () => {
  const r = new Rig();
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const running = r.claude.last();
  // Changed while a turn runs: that turn goes on; its process ends before the next.
  r.hub.everyChanged();
  await settle();
  assert.ok(!running.disposed, "the running turn is not cut off");
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  running.complete();
  await settle();
  await r.accept({ ...say("<@UBOT> once more"), threadTs: m.threadTs });
  await settle();
  assert.ok(running.disposed, "its process ended before the next turn");
  assert.deepEqual(running.retuned, [], "not retuned in place");
  const next = r.claude.last();
  assert.notEqual(next, running);
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  next.complete();
  await settle();
  // Idle: it ends at once.
  r.hub.everyChanged();
  await settle();
  assert.ok(next.disposed);
  assert.deepEqual(next.retuned, []);
  await r.close();
});

test("a runtime updated from the pages: its sessions' processes end now if idle, else before their next turn", async () => {
  const r = new Rig();
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const running = r.claude.last();
  // Another runtime updated: nothing of Claude Code's ends.
  r.hub.runtimeUpdated("codex");
  // Updated while a turn runs: that turn goes on; its process ends before the next, which starts on the new one.
  r.hub.runtimeUpdated("claude");
  await settle();
  assert.ok(!running.disposed && running.aborts === 0, "the running turn is not cut off");
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  running.complete();
  await settle();
  await r.accept({ ...say("<@UBOT> once more"), threadTs: m.threadTs });
  await settle();
  assert.ok(running.disposed, "its process ended before the next turn");
  assert.deepEqual(running.retuned, [], "not retuned in place");
  const next = r.claude.last();
  assert.notEqual(next, running);
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  next.complete();
  await settle();
  // Idle: it ends at once.
  r.hub.runtimeUpdated("claude");
  await settle();
  assert.ok(next.disposed);
  await r.close();
});

test("a profile signed in anew: its sessions' processes end now if idle, else before their next turn; another profile's are left", async () => {
  const r = new Rig();
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  assert.equal(r.session(key).profile, "cc");
  const running = r.claude.last();
  // Another profile signed in: nothing of this session's ends.
  r.hub.profileLoginChanged("cc2");
  // Signed in while a turn runs: that turn goes on; its process ends before the next, which starts on the new sign-in.
  r.hub.profileLoginChanged("cc");
  await settle();
  assert.ok(!running.disposed && running.aborts === 0, "the running turn is not cut off");
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  running.complete();
  await settle();
  await r.accept({ ...say("<@UBOT> once more"), threadTs: m.threadTs });
  await settle();
  assert.ok(running.disposed, "its process ended before the next turn");
  const next = r.claude.last();
  assert.notEqual(next, running);
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  next.complete();
  await settle();
  // Idle: it ends at once.
  r.hub.profileLoginChanged("cc");
  await settle();
  assert.ok(next.disposed);
  await r.close();
});

test("a deleted profile's sessions go on on another, and stop when no other can run them", async () => {
  const r = new Rig();
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  r.edit(withProfile("cc2", "another", ["opus"]));
  r.hub.store.setSessionProfile(key, "cc", true);
  // Deleted while a turn runs on it: that turn is aborted immediately and resumed on the replacement, unpinned.
  const running = r.claude.last();
  r.edit((raw) => (raw.profiles = raw.profiles.filter((p: any) => p.id !== "cc")));
  await r.hub.profileGone("cc");
  await settle();
  assert.equal(running.aborts, 1, "the running turn is aborted immediately");
  running.end({ kind: "aborted" });
  await settle();
  assert.ok(running.disposed, "its process ended after abort");
  assert.deepEqual([r.session(key).profile, r.session(key).profilePinned], ["cc2", false]);
  const moved = r.claude.last();
  assert.equal(moved.options.profile.id, "cc2");
  // The last one that runs it deleted too: its turn is stopped and its process does not start another.
  r.edit((raw) => (raw.profiles = raw.profiles.filter((p: any) => p.id !== "cc2")));
  await r.hub.profileGone("cc2");
  await settle();
  assert.equal(moved.aborts, 1);
  moved.end({ kind: "aborted" });
  await settle();
  await r.accept({ ...say("<@UBOT> and again"), threadTs: m.threadTs });
  await settle();
  assert.ok(moved.disposed, "not left running on the deleted profile");
  assert.equal(r.claude.last(), moved, "no process started without a profile");
  await r.close();
});

test("a held post during profile handover waits for the new run, even when resent", async () => {
  const r = new Rig();
  try {
    const m = message();
    await r.accept(m);
    await settle();
    const key = sessionKey("cl", "C1", m.threadTs);
    const to = `C1/${m.threadTs}`;
    const thread = r.thread("C1", m.threadTs).id;
    const old = r.claude.last();
    const turn = r.hub.actors.get(key)!.currentTurnId();
    assert.ok(turn);
    r.edit(withProfile("cc2", "another", ["opus"]));
    r.hub.store.setSessionProfile(key, "cc2", false);
    await r.hub.actors.get(key)!.changed();
    await settle();
    assert.equal(r.session(key).profile, "cc2");
    assert.equal(r.hub.actors.get(key)!.currentTurnId(), turn);
    assert.deepEqual([r.claude.count(), old.busy(), old.disposed, old.aborts], [1, true, false, 0]);
    assert.equal(r.store.hasPending(key), false);

    await r.accept(reply(m, "9999.6", "check the release notes"));
    await settle();
    const text = "Build report ready.";
    const ending = { kind: "all_done", done: "Finished the build report" };
    const before = r.store.pendingBefore.bind(r.store);
    let queries = 0;
    r.store.pendingBefore = (...args) => { queries++; return before(...args); };
    const held = await r.call(key, "chat_post", { to, text, ...ending });
    r.store.pendingBefore = before;
    assert.equal(queries, 1);
    assert.match(held, /^Not posted: no state was recorded\. Held as held-\d+\./);
    const send = held.match(/Held as (held-\d+)/)![1]!;
    assert.ok(matches(held, [`This turn cannot receive the pending messages in ${to} (ts 9999.6)`,
      "Do not wait or retry here", "Save your work safely and end this turn normally", "In the next turn",
      "after receiving and reading", "still fits as written", `send="${send}"`, "ID is gone", "write a new post"]), held);
    assert.doesNotMatch(held, /comes? to you next|check the release notes|all_done|waiting/);
    old.reads();
    await settle();
    assert.equal(await r.call(key, "chat_post", { to, send, ...ending }), held);
    assert.deepEqual(r.store.pendingBefore(key, thread, Number.MAX_SAFE_INTEGER), ["9999.6"]);
    assert.equal(r.store.lastTurn(key)!.declared, null);
    assert.equal(r.hub.actors.get(key)!.currentTurnId(), turn);
    assert.deepEqual([old.aborts, old.disposed, r.claude.count()], [0, false, 1]);
    assert.ok(!r.chat.texts().includes(text));

    old.complete();
    await settle();
    assert.equal(old.disposed, true);
    assert.equal(r.claude.count(), 2);
    const original = r.store.listTurns(key).find((t) => t.id === turn)!.summary;
    assert.deepEqual([original.outcome, original.declared], ["completed", null]);
    const next = r.claude.last();
    assert.equal(next.options.profile.id, "cc2");
    assert.ok(next.busy());
    assert.notEqual(r.hub.actors.get(key)!.currentTurnId(), turn);
    const copies = (s: typeof old) => [...s.prompts, ...s.steers].join("\n").split("check the release notes").length - 1;
    assert.deepEqual([copies(old), copies(next), r.store.hasPending(key)], [0, 1, false]);
    assert.ok(!r.chat.texts().includes(text));
    next.reads();
    await settle();
    assert.match(await r.call(key, "chat_post", { to, send }), /^Posted to /);
    assert.equal(r.store.lastTurn(key)!.declared, null, "the held state was discarded");
    assert.equal(r.chat.texts().filter((s) => s === text).length, 1);
    await assert.rejects(r.call(key, "chat_post", { to, send }), /no held post/);
  } finally { await r.close(); }
});

test("a held post during profile handover distinguishes delivered unread from pending in its own thread", async () => {
  const r = new Rig();
  try {
    const a = message(), b = message({ channel: "C2" });
    await r.accept(a, "team");
    await settle();
    const key = r.store.binding("team")!;
    const old = r.claude.last();
    const to = `C1/${a.threadTs}`;
    await r.accept(reply(a, "9999.4", "already steered"), "team");
    await settle();
    assert.ok(old.steers.some((s) => s.includes("already steered")));
    r.hub.profileLoginChanged("cc");
    await settle();
    await r.accept(b, "team");
    await settle();
    assert.equal(r.store.pendingCount(key), 1);
    const held = await r.call(key, "chat_post", { to, text: "Update for A" });
    assert.match(held, /\(ts 9999\.4\), and it comes to you next/);
    const send = held.match(/Held as (held-\d+)/)![1]!;
    await r.accept(reply(a, "9999.5", "still pending"), "team");
    await settle();
    const mixed = await r.call(key, "chat_post", { to, send });
    assert.ok(matches(mixed, [`Held as ${send}`, `pending messages in ${to} (ts 9999.5)`,
      "Read the messages already delivered (ts 9999.4) in this turn", "end this turn normally"]), mixed);
    assert.ok(!mixed.includes(b.ts));
    assert.ok(!old.steers.some((s) => s.includes("still pending")));
    old.reads();
    await settle();
    const pending = await r.call(key, "chat_post", { to, send });
    assert.match(pending, /cannot receive .*\(ts 9999\.5\)/);
    assert.doesNotMatch(pending, /9999\.4|already delivered/);
    assert.equal(r.store.pendingCount(key), 2);
    assert.equal(old.aborts, 0);
    await r.hub.stop(key);
    await settle();
    assert.equal(old.aborts, 1);
    old.end({ kind: "aborted" });
    await settle();
    assert.equal(r.store.listTurns(key)[0]!.summary.outcome, "aborted");
    assert.ok(!r.teamChat.texts().includes("Update for A"));
  } finally { await r.close(); }
});

test("a held post keeps the ordinary guidance with a legacy mirror or no current turn", async () => {
  const r = new Rig();
  try {
    const m = message();
    await r.accept(m);
    await settle();
    const key = sessionKey("cl", "C1", m.threadTs);
    const actor = r.hub.actors.get(key)!;
    const mirror = actor.mirrored.bind(actor);
    const states: Parameters<typeof mirror>[0][] = [];
    actor.mirrored = (state) => { states.push(state); mirror(state); };
    r.hub.profileLoginChanged("cc");
    await settle();
    await r.accept(reply(m, "9999.7", "next run"));
    await settle();
    actor.mirrored = mirror;
    const current = states.at(-1)!;
    assert.ok(current.turn && current.agent !== null);
    const legacy = { ...current };
    Reflect.deleteProperty(legacy, "stale");
    const to = `C1/${m.threadTs}`;
    for (const state of [legacy, { ...current, turn: null }, { ...current, agent: null }]) {
      mirror(state);
      const held = await r.call(key, "chat_post", { to, text: "Update" });
      assert.match(held, /^Not posted: .*\(ts 9999\.7\), and it comes to you next.*Held as held-\d+/);
    }
    mirror(current);
    assert.equal(r.store.pendingCount(key), 1);
    assert.ok(!r.chat.texts().includes("Update"));
  } finally { await r.close(); }
});

test("a deleted profile moves no session nobody is using: it picks another at its next turn, said then", async () => {
  const r = new Rig();
  try {
    const old = say("<@UBOT> long ago");
    await r.accept(old);
    await settle();
    const oldKey = sessionKey("cl", "C1", old.threadTs);
    await r.call(oldKey, "chat_state", { kind: "all_done", done: "answered" });
    r.claude.last().complete();
    await settle();
    await r.hub.evict(oldKey);
    await settle();
    r.edit(withProfile("cc2", "another", ["opus"]));
    r.edit((raw) => (raw.profiles = raw.profiles.filter((p: any) => p.id !== "cc")));
    await r.hub.profileGone("cc");
    await settle();
    assert.equal(r.session(oldKey).profile, "cc", "left where it was");
    assert.deepEqual(r.chat.texts().filter((t) => t.startsWith("已切换")), [], r.chat.texts().join("\n"));
    // Someone writes in it again: it goes on on the other one, and says so there.
    await r.accept({ ...say("<@UBOT> again"), threadTs: old.threadTs });
    await settle();
    assert.equal(r.session(oldKey).profile, "cc2");
    assert.equal(r.claude.last().options.profile.id, "cc2");
    assert.equal(r.chat.texts().filter((t) => t.startsWith("已切换账号：")).length, 1, r.chat.texts().join("\n"));
  } finally { await r.close(); }
});

test("a disabled profile cannot run a new or pinned session, and its existing session moves", async () => {
  const r = new Rig();
  try {
    const m = say("<@UBOT> work");
    await r.accept(m);
    await settle();
    const key = sessionKey("cl", "C1", m.threadTs);
    const old = r.claude.last();
    r.edit(withProfile("cc2", "another", ["opus"]));
    r.hub.store.setSessionProfile(key, "cc", true);
    r.edit((raw) => { raw.profiles.find((p: any) => p.id === "cc").enabled = false; });
    await r.hub.profileGone("cc");
    await settle();
    assert.equal(old.aborts, 1);
    old.end({ kind: "aborted" });
    await settle();
    assert.ok(old.disposed);
    assert.deepEqual([r.session(key).profile, r.session(key).profilePinned], ["cc2", false]);
    assert.ok(!r.hub.profilesIn(null).some((p) => p.id === "cc"));
    assert.throws(() => r.hub.accounts.change(key, { profile: "cc" }), /停用/);
    await assert.rejects(async () => await newSession(r.hub, { ...chat(), model: "opus", profile: "cc" }), /停用/);
    const [next] = await newSession(r.hub, { ...chat(), model: "opus" });
    assert.equal(r.session(next).profile, "cc2");
    r.edit((raw) => { delete raw.profiles.find((p: any) => p.id === "cc").enabled; });
    assert.ok(r.hub.profilesIn(null).some((p) => p.id === "cc"), "enabled again without deleting its settings");
  } finally { await r.close(); }
});

test("unified profilesChanged retires local disabled, paused, and withheld waiting sessions and calls driver retireProfile only when unavailable everywhere", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock, workspaces: ["home", "joined"] });
  try {
    const retiredHosts: string[] = [];
    (r.claude as any).retireProfile = async (id: string) => { retiredHosts.push(id); };
    r.hub.profilesChanged();
    const m = message();
    await r.accept(m);
    await settle();
    const key = sessionKey("cl", "C1", m.threadTs);
    const waitProc = r.claude.last();
    await r.call(key, "chat_state", { kind: "waiting", seconds: 60, for: "checks" });
    waitProc.complete();
    await settle();
    assert.ok(!waitProc.disposed);

    // Withhold cc from home only (still allowed in joined): retires home's waiting process, preserves waiting, does NOT kill shared host.
    r.edit((raw) => {
      raw.profiles[0].withheld = ["home"];
      raw.profiles.push({ id: "cc2", runtime: "claude", home: "homes/cc2" });
    });
    r.hub.profilesChanged();
    await settle();
    assert.ok(waitProc.disposed, "withheld waiting process retired immediately");
    assert.equal(r.store.lastTurn(key)?.declared, "waiting", "waiting state preserved");
    assert.deepEqual(retiredHosts, [], "shared driver host not retired while still allowed in joined workspace");

    // Disable cc everywhere: shared driver host IS retired.
    r.edit((raw) => { raw.profiles[0].enabled = false; });
    r.hub.profilesChanged();
    await settle();
    assert.deepEqual(retiredHosts, ["cc"], "driver retireProfile called when disabled everywhere");
  } finally { await r.close(); }
});

test("profileGone waits for an in-flight retirement started by profilesChanged even after processProfile clears", async () => {
  const r = new Rig({ workspaces: ["home"] });
  try {
    r.hub.profilesChanged();
    const m = message();
    await r.accept(m);
    await settle();
    const key = sessionKey("cl", "C1", m.threadTs);
    const proc = r.claude.last();
    await r.call(key, "chat_state", { kind: "all_done", done: "answered" });
    proc.complete();
    await settle();
    assert.ok(!proc.disposed);

    let releaseDispose!: () => void;
    let disposeStarted!: () => void;
    const disposeEntered = new Promise<void>((res) => { disposeStarted = res; });
    const disposeGate = new Promise<void>((res) => { releaseDispose = res; });
    const origDispose = proc.dispose.bind(proc);
    proc.dispose = async () => {
      disposeStarted();
      await disposeGate;
      await origDispose();
    };

    r.edit((raw) => { raw.profiles = []; });
    r.hub.profilesChanged();
    await disposeEntered;

    let goneResolved = false;
    const goneP = r.hub.profileGone("cc").then(() => { goneResolved = true; });
    await new Promise((res) => setTimeout(res, 30));
    assert.equal(goneResolved, false, "profileGone must not resolve while profilesChanged retirement dispose is still in flight");

    releaseDispose();
    await goneP;
    assert.equal(goneResolved, true);
    assert.ok(proc.disposed);
  } finally { await r.close(); }
});

test("a connect or a new chat can keep its sessions to one profile; otherwise the pool picks", async () => {
  const r = new Rig();
  r.edit((raw) => {
    raw.profiles.push({ ...raw.profiles[0], id: "cc2", name: "second", models: ["opus"] });
    raw.connects.find((c: any) => c.id === "cl").bind.profile = "cc2";
  });
  const m = say("<@UBOT> hi");
  await r.accept(m);
  await settle();
  const row = r.session(sessionKey("cl", "C1", m.threadTs));
  assert.deepEqual([row.profile, row.profilePinned], ["cc2", true]);
  // A new chat given a profile keeps to it; one that has not the model on is refused.
  const pinned = (model: string) => ({ ...chat(), model, profile: "cc2" });
  const [key] = await newSession(r.hub, pinned("opus"));
  assert.deepEqual([r.session(key).profile, r.session(key).profilePinned], ["cc2", true]);
  await assert.rejects(async () => await newSession(r.hub, pinned("sonnet")), /无法运行 sonnet/);
  const [auto] = await newSession(r.hub, chat());
  assert.ok(!r.session(auto).profilePinned);
  await r.close();
});

test("the Slack thread a turn works for says what the agent is doing until the turn ends", async () => {
  const r = new Rig();
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  const session = r.claude.last();
  session.events({ type: "live", event: { kind: "start", id: "t1", step: "tool", tool: "Bash" } });
  session.events({ type: "live", event: { kind: "end", id: "t1" } });
  session.complete();
  await settle();
  assert.deepEqual(
    r.chat.statuses.map((s) => s[2]),
    ["正在思考…", "正在运行命令…", "正在思考…", ""],
  );
  assert.equal(r.chat.statuses[0]![0], `C1/${m.threadTs}`);
  assert.equal(r.chat.statuses[0]![1], m.ts, "the message that started it, for the fallback reaction");
  await r.close();
});

test("agents in one thread hear each other: a post reaches the thread's other sessions, marked a bot, and not its author", async () => {
  const r = new Rig();
  const root = say("<@UBOT> <@UGPT> work this out together");
  await r.accept(root);
  await r.accept(root, "gpt");
  await settle();
  const [cl, gpt] = [sessionKey("cl", "C1", root.threadTs), sessionKey("gpt", "C1", root.threadTs)];
  await r.call(cl, "chat_state", { kind: "final" });
  await r.call(gpt, "chat_state", { kind: "final" });
  r.claude.last().complete();
  r.codex.last().complete();
  await settle();
  const before = r.claude.last().prompts.length;
  await r.call(gpt, "chat_post", { to: `C1/${root.threadTs}`, text: "I'll take the tests; can you do the build?" });
  await settle();
  const prompts = r.claude.last().prompts;
  assert.equal(prompts.length, before + 1);
  assert.ok(matches(prompts.at(-1)!, ['from="ember (<@UGPT>)" bot ts="', "\">\nI'll take the tests; can you do the build?"]), prompts.at(-1));
  assert.ok(!r.codex.last().prompts.some((p) => p.includes("I'll take the tests")), "not back to its author");
  // Slack's copy of that post, seen through the other connect, is not a message of its own.
  await r.accept(reply(root, "9999.9", "I'll take the tests; can you do the build?", { user: "UGPT" }));
  await settle();
  assert.equal(r.claude.last().prompts.length, before + 1);
  await r.close();
});

test("in a chat on the station's page with several agents, what one posts reaches the others", async () => {
  const r = new Rig();
  const one = await newSession(r.hub, chat("claude"));
  const two = await newSession(r.hub, chat("codex"));
  addToThread(r.hub, one[1].id, two[0]);
  sayIn(r.hub, one[1].id, "local", "分一下工");
  await settle();
  await r.call(one[0], "chat_state", { kind: "final" });
  await r.call(two[0], "chat_state", { kind: "final" });
  r.claude.last().complete();
  r.codex.last().complete();
  await settle();
  await r.call(one[0], "chat_post", { to: `CHAT/${one[1].threadTs}`, text: "我来写接口" });
  await settle();
  const heard = r.codex.last().prompts.at(-1)!;
  assert.ok(matches(heard, ['from="Claude Code" bot ts="', '">\n我来写接口']), heard);
  await r.close();
});

test("a mention Slack sends twice at once makes one session without an error", async () => {
  const r = new Rig();
  for (let i = 0; i < 20; i++) {
    const m = say("<@UBOT> fix the build", { ts: `${100 + i}.000001`, threadTs: `${100 + i}.000001` });
    // app_mention and message for the same post, handled side by side as the Slack socket does.
    await Promise.all([r.accept(m), r.accept(m)]);
  }
  await settle();
  assert.ok(!r.chat.texts().some((t) => t.includes("无法创建会话")), JSON.stringify(r.chat.texts()));
  assert.equal(r.hub.gates.size, 0);
  assert.equal(r.store.listSessions().length, 20);
  await r.close();
});

test("a turn that runs out of allowance goes on on another account, or once the session is changed", async () => {
  const r = new Rig();
  r.edit((raw) => {
    raw.profiles[0].models = ["opus"];
    raw.profiles.push({ ...raw.profiles[0], id: "cc2", name: "second" });
  });
  const spent = (text: string) => ({ kind: "failed" as const, reason: "rate_limit" as const, message: text });
  const m = message();
  await r.accept(m);
  await settle();
  const first = r.claude.last();
  const key = first.options.route;
  const on = r.session(key).profile;
  // Left to the station: another account takes it on, in a process of its own, and goes on.
  first.end(spent("You've hit your session limit · resets 3:40am (Asia/Tokyo)"));
  await settle();
  assert.ok(first.disposed, "its process ran on the account left");
  const second = r.claude.last();
  assert.equal(r.claude.count(), 2);
  assert.notEqual(second.options.profile.id, on);
  assert.equal(r.session(key).profile, second.options.profile.id);
  assert.ok(!r.session(key).profilePinned);
  assert.ok(r.chat.texts().every((t) => !t.includes("额度")), "it just goes on, saying no more than that it moved");
  // Said in its chat as a change of model is, the account alone (the user, 2026-11-10).
  const name = (id: string) => r.config.profiles.find((p: any) => p.id === id)!.name;
  assert.equal(r.chat.texts().filter((t) => t.startsWith("已切换账号：")).length, 1);
  assert.ok(r.chat.texts().includes(`已切换账号：${name(on)} → ${name(second.options.profile.id)}`), r.chat.texts().join("\n"));
  const moved = r.store.entriesAfter(r.store.latestThread(key)!.thread.id, 0).find((e) => e.change !== undefined);
  assert.deepEqual([moved?.change?.was.profile, moved?.change?.now.profile, moved?.change?.now.pinned], [on, second.options.profile.id, false]);
  // In a new runtime session of its own (sessions/afresh.ts).
  assert.equal(second.options.resume, undefined);
  assert.equal(second.prompts.length, 1);
  assert.ok(matches(second.prompts[0]!, ["This is a new conversation", GO_ON_AFTER_SPENT]), second.prompts[0]);
  // That one runs out too: none left, so it says so and waits.
  second.end(spent("usage limit reached"));
  await settle();
  assert.equal(r.claude.count(), 2, "no account left to go on with");
  assert.equal(r.chat.lastText(), "⚠️ 额度已用完，恢复后自动继续\n\n```\nusage limit reached\n```");
  // Changed by hand (here: kept to the first again): it goes on by itself.
  await configure(r.hub, key, { profile: on });
  await settle();
  const third = r.claude.last();
  assert.equal(r.claude.count(), 3);
  assert.equal(third.options.profile.id, on);
  assert.equal(third.prompts.length, 1);
  assert.ok(matches(third.prompts[0]!, ["This is a new conversation", GO_ON_AFTER_SPENT]), third.prompts[0]);
  // A change after a turn that ended well starts nothing.
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  third.complete();
  await settle();
  await configure(r.hub, key, { profile: null });
  await settle();
  assert.equal(r.claude.count(), 3);
  await r.close();
});

test("a model's own limit is said as the model's, not the account's: the quota left would make that look wrong", async () => {
  // #4365: Fable 5.1 at its own weekly cap while the account had 5H 96% / W 29% left; "额度已用完" read as a mistake.
  const r = new Rig();
  const said = "You've reached your Fable limit. Switch to another model, or manage usage credits at https://claude.ai/settings/usage?from=cc_cli_limit_message, to continue.";
  const m = message();
  await r.accept(m);
  await settle();
  const agent = r.claude.last();
  agent.end({ kind: "failed", reason: "rate_limit", message: said });
  await settle();
  assert.equal(r.chat.lastText(), `⚠️ Fable 自身限额已用完（非账号额度），恢复后自动继续\n\n\`\`\`\n${said}\n\`\`\``);
  // Woken meanwhile, it runs into it again: said once, as an account's is.
  r.hub.notify(r.claude.last().options.route, "a job ended");
  await settle();
  assert.equal(r.chat.texts().filter((t) => t.includes("限额已用完")).length, 1);
  await r.close();
});

test("a model's own limit passes over that model alone on its account: its other models still run there", async () => {
  // #4643: Fable at its own weekly cap left the whole account passed over for an hour, its quota showing room.
  const r = new Rig();
  r.edit((raw) => {
    raw.profiles[0].models = ["opus", "sonnet"];
    raw.profiles.push({ ...raw.profiles[0], id: "cc2", name: "second" });
  });
  const said = "You've reached your Opus limit. Switch to another model, or manage usage credits at https://claude.ai/settings/usage?from=cc_cli_limit_message, to continue.";
  const limited = { kind: "failed" as const, reason: "rate_limit" as const, message: said };
  const claude = () => r.config.profiles.filter((p) => p.runtime === "claude");
  await r.accept(message());
  await settle();
  const first = r.claude.last();
  const key = first.options.route;
  const on = r.session(key).profile;
  // Left to the station, its chat goes on with the same model on another account, as when an account is spent.
  first.end(limited);
  await settle();
  const second = r.claude.last();
  assert.equal(r.claude.count(), 2);
  assert.notEqual(second.options.profile.id, on);
  assert.equal(r.session(key).model, "opus");
  // The account left is not spent: its other models are picked there as before, only Opus is passed over.
  assert.equal(r.hub.accounts.healthOf(on).spent, undefined);
  assert.equal(r.hub.accounts.pick(claude(), "sonnet", true).id, on);
  assert.equal(r.hub.accounts.pick(claude(), "opus", true).id, second.options.profile.id);
  // Opus's limit on the second too: none left for Opus, so it says so and waits, as for an account.
  second.end(limited);
  await settle();
  assert.equal(r.claude.count(), 2);
  assert.equal(r.chat.lastText(), `⚠️ Opus 自身限额已用完（非账号额度），恢复后自动继续\n\n\`\`\`\n${said}\n\`\`\``);
  // Changed to another model by hand: it goes on at once on the account it is on, whose allowance has room.
  await configure(r.hub, key, { model: "sonnet" });
  await settle();
  const third = r.claude.last();
  assert.equal(r.session(key).profile, second.options.profile.id);
  assert.equal(third.options.profile.id, second.options.profile.id);
  assert.ok(matches(third.prompts.at(-1)!, [GO_ON_AFTER_SPENT]), third.prompts.at(-1));
  await r.close();
});

test("a failure whose words name no limit, where the allowance asked again shows one, is not moved: its notice offers 重新分配账号", async () => {
  // 2026-11-14: Claude Code said "You've hit your Fable limit · resets …", which no words here named; read as the model
  // failing, the chat stayed on its account and failed four times over. 左子健: 「查了额度不要自动切，提示的时候带个重新分配账号的按钮」.
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  r.edit((raw) => {
    raw.profiles[0].models = ["opus", "sonnet"];
    raw.profiles.push({ ...raw.profiles[0], id: "cc2", name: "second" });
  });
  const now = time.clock.currentTimeMillisUnsafe();
  const week = 7 * 24 * 60 * 60 * 1000;
  const asked: string[] = [];
  let read = false;
  r.hub.accounts.setQuotaAgain(async (id) => {
    asked.push(id);
    read = true;
  });
  const opus = { label: "每周 · Opus", usedPercent: 100, resetsAt: now + week, minutes: 10080, scope: "Opus" };
  r.hub.accounts.setHealth((id) => (read && id === "cc" ? { account: "a1", quota: { state: "ok", windows: [{ label: "5 小时", usedPercent: 10, resetsAt: now + 3_600_000, minutes: 300 }], scoped: [opus], detail: null, checkedAt: now } } : {}));
  const said = "Opus is out of its week: switch to another model to continue.";
  const m = message();
  await r.accept(m);
  await settle();
  const first = r.claude.last();
  const key = first.options.route;
  const thread = r.thread("C1", m.threadTs);
  assert.equal(first.options.profile.id, "cc");
  first.end({ kind: "failed", reason: "model", message: said });
  await settle();
  assert.deepEqual(asked, ["cc"]);
  // Not moved by itself: said what the allowance shows, the notice bound to the turn, which 重试 no longer takes.
  assert.equal(r.claude.count(), 1);
  assert.equal(r.session(key).profile, "cc");
  const notice = r.said(thread.id).find((entry) => entry.text.includes("这个账号的 Opus 额度已用完"))!;
  assert.ok(notice, r.chat.lastText());
  assert.ok(matches(notice.text, ["这个账号的 Opus 额度已用完", said]), notice.text);
  const last = r.store.lastTurn(key)!;
  assert.deepEqual(last.about, { thread: thread.id, seq: notice.n, ts: notice.ts });
  assert.ok(last.detail!.startsWith("limit:Opus: "), last.detail!);
  assert.equal(retryable(last), false);
  await r.hub.retryFailed(key, thread.id, notice.n);
  await settle();
  assert.equal(first.prompts.length, 1);
  // Another notice's press does nothing; this one's moves it, Opus alone passed over there.
  await r.hub.reassign(key, thread.id, notice.n + 1);
  await settle();
  assert.equal(r.claude.count(), 1);
  await r.hub.reassign(key, thread.id, notice.n);
  await settle();
  const second = r.claude.last();
  assert.equal(r.claude.count(), 2);
  assert.equal(second.options.profile.id, "cc2");
  assert.ok(matches(second.prompts.at(-1)!, [GO_ON_AFTER_SPENT]), second.prompts.at(-1));
  assert.equal(r.session(key).model, "opus");
  assert.equal(r.hub.accounts.healthOf("cc").spent, undefined);
  const claude = r.config.profiles.filter((p) => p.runtime === "claude");
  assert.equal(r.hub.accounts.pick(claude, "sonnet", true).id, "cc");
  assert.equal(r.hub.accounts.pick(claude, "opus", true).id, "cc2");
  // On the second, the allowance shows room: a model's failure stays one, said as before (重试), not moved.
  second.end({ kind: "failed", reason: "model", message: "something else broke" });
  await settle();
  assert.deepEqual(asked, ["cc", "cc2"]);
  assert.equal(r.claude.count(), 2);
  assert.equal(r.session(key).profile, "cc2");
  assert.ok(retryable(r.store.lastTurn(key)!));
  await r.close();
});

test("重新分配账号 with no other account to take it says so, and what to do", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  const now = time.clock.currentTimeMillisUnsafe();
  let read = false;
  r.hub.accounts.setQuotaAgain(async () => {
    read = true;
  });
  r.hub.accounts.setHealth((id) => (read && id === "cc" ? { account: "a1", quota: { state: "ok", windows: [{ label: "5 小时", usedPercent: 100, resetsAt: now + 3_600_000, minutes: 300 }], scoped: [], detail: null, checkedAt: now } } : {}));
  const m = message();
  await r.accept(m);
  await settle();
  const first = r.claude.last();
  const key = first.options.route;
  const thread = r.thread("C1", m.threadTs);
  first.end({ kind: "failed", reason: "model", message: "something unnamed" });
  await settle();
  const notice = r.said(thread.id).find((entry) => entry.text.includes("这个账号的额度已用完"))!;
  assert.ok(notice, r.chat.lastText());
  assert.ok(r.store.lastTurn(key)!.detail!.startsWith("limit:: "));
  await r.hub.reassign(key, thread.id, notice.n);
  await settle();
  assert.equal(r.claude.count(), 1);
  assert.ok(matches(r.chat.lastText(), ["没有别的账号能接手", "额度恢复后自动继续"]), r.chat.lastText());
  await r.close();
});

test("an account spent with none to move to is said once; what wakes it waits for the refill, a person is tried at once", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  const HOUR = 60 * 60 * 1000;
  const now = time.clock.currentTimeMillisUnsafe();
  r.hub.accounts.setHealth(() => ({ quota: { state: "ok", windows: [{ label: "5h", usedPercent: 100, resetsAt: now + 2 * HOUR, minutes: 300 }], detail: null, checkedAt: now } }));
  const spent = { kind: "failed" as const, reason: "rate_limit" as const, message: "You've hit your limit · resets 5pm" };
  const said = () => r.chat.texts().filter((t) => t.includes("额度已用完"));
  const m = message();
  await r.accept(m);
  await settle();
  const agent = r.claude.last();
  const key = agent.options.route;
  agent.end(spent);
  await settle();
  assert.equal(said().length, 1);
  assert.equal(said()[0]!.split("\n\n")[0], "⚠️ 额度已用完，恢复后自动继续");
  // Jobs' notices meanwhile: no turn for them (it would run into the allowance again), nothing said again.
  r.hub.notify(key, "a job ended");
  r.hub.notify(key, "another job ended");
  await settle();
  assert.equal(agent.prompts.length, 1, "no turn while its account is spent");
  assert.equal(said().length, 1);
  const allPrompts = () => r.claude.sessions.flatMap((s) => s.prompts);
  // At the refill: it goes on by itself (a fresh process if warmMs evicted the idle one); the notices follow that turn.
  await time.adjust(2 * HOUR);
  await settle();
  assert.equal(allPrompts().length, 2);
  assert.equal(untimed(allPrompts()[1]!), GO_ON_AFTER_REFILL);
  // Spent again (the refill read wrong): still said only once, and it waits again (2h exponential backoff, none known now).
  r.hub.accounts.setHealth(() => ({}));
  r.claude.last().end(spent);
  await settle();
  assert.equal(said().length, 1, "the thread ends with it already");
  const thread = r.thread("C1", m.threadTs);
  const notice = r.store.entriesBefore(thread.id, null, 1).at(-1)!;
  assert.deepEqual(r.store.lastTurn(key)!.about, { thread: thread.id, seq: notice.n, ts: notice.ts });
  assert.equal(allPrompts().length, 2);
  // A person's message is tried at once, and its failure told them.
  await r.accept(reply(m, "9999.3", "<@UBOT> 还在吗", { addressed: true }));
  await settle();
  assert.equal(allPrompts().length, 3);
  assert.ok(allPrompts()[2]!.includes("还在吗"));
  r.claude.last().end(spent);
  await settle();
  assert.equal(said().length, 2, "told the person who asked");
  await time.adjust(HOUR);
  await settle();
  assert.equal(allPrompts().length, 3, "does not wake before the 2h backoff elapses");
  await time.adjust(HOUR);
  await settle();
  assert.equal(untimed(allPrompts()[3]!), GO_ON_AFTER_REFILL);
  // A turn that ends well: what waited is given.
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  r.claude.last().complete();
  await settle();
  assert.ok(matches(allPrompts()[4]!, ["a job ended", "another job ended"]), allPrompts()[4]);
  await r.close();
});

test("every account spent, a session stays on its own, and goes on on the first that refills or is reset", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  r.edit((raw) => {
    raw.profiles[0].models = ["opus"];
    raw.profiles.push({ ...raw.profiles[0], id: "cc2", name: "second" }, { ...raw.profiles[0], id: "cc3", name: "third" });
  });
  const HOUR = 60 * 60 * 1000;
  const now = time.clock.currentTimeMillisUnsafe();
  const spent = { kind: "failed" as const, reason: "rate_limit" as const, message: "usage limit reached" };
  const moves = () => r.chat.texts().filter((t) => t.startsWith("已切换账号："));
  const name = (id: string) => r.config.profiles.find((p: any) => p.id === id)!.name;
  const m = message();
  await r.accept(m);
  await settle();
  const first = r.claude.last();
  const key = first.options.route;
  const on = r.session(key).profile;
  const [soon, late] = ["cc", "cc2", "cc3"].filter((id) => id !== on) as [string, string];
  // Its own week used up, as another's; a third's five hours, which refill first.
  const full = (label: string, minutes: number, resetsAt: number) => ({ quota: { state: "ok", windows: [{ label, usedPercent: 100, resetsAt, minutes }], detail: null, checkedAt: now } });
  r.hub.accounts.setHealth((id) => (id === soon ? full("5 小时", 300, now + 2 * HOUR) : full("每周", 10080, now + (id === on ? 72 : 120) * HOUR)));
  first.end(spent);
  await settle();
  assert.equal(r.chat.lastText().split("\n\n")[0], "⚠️ 额度已用完，恢复后自动继续");
  // A person's message is tried where it is: asked again and again which account it runs on (before each turn, three
  // times), it is not handed from one spent account to the next (2026-11-10).
  await r.accept(reply(m, "9999.3", "<@UBOT> 还在吗", { addressed: true }));
  await settle();
  assert.equal(r.claude.count(), 1, "no process on another account");
  assert.equal(first.prompts.length, 2);
  for (let i = 0; i < 3; i++) assert.equal(r.hub.accounts.runOn(key).id, on);
  first.end(spent);
  await settle();
  assert.equal(r.session(key).profile, on);
  assert.deepEqual(moves(), []);
  // Not its own week, days away: the first of the accounts to refill wakes it, and it goes on there.
  await time.adjust(2 * HOUR);
  await settle();
  const second = r.claude.last();
  assert.equal(r.claude.count(), 2);
  assert.equal(second.options.profile.id, soon);
  assert.ok(second.prompts[0]!.includes(GO_ON_AFTER_REFILL), second.prompts[0]);
  assert.deepEqual(moves(), [`已切换账号：${name(on)} → ${name(soon)}`]);
  // That one spent again, all are: it waits there. The third reset by hand (its allowance read again first): it goes on.
  r.hub.accounts.setHealth((id) => (id === soon ? full("5 小时", 300, now + 9 * HOUR) : full("每周", 10080, now + (id === on ? 72 : 120) * HOUR)));
  second.end(spent);
  await settle();
  assert.equal(r.session(key).profile, soon);
  r.hub.accounts.setHealth((id) => (id === late ? {} : id === soon ? full("5 小时", 300, now + 9 * HOUR) : full("每周", 10080, now + 72 * HOUR)));
  await r.hub.allowanceReset(late);
  await time.adjust(1);
  await settle();
  assert.equal(r.claude.count(), 3);
  assert.equal(r.claude.last().options.profile.id, late);
  assert.equal(moves().length, 2);
  await r.close();
});

test("a manual allowance reset wakes only waiting sessions on that account, including a second profile", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  r.edit((raw) => {
    raw.profiles[0].models = ["opus"];
    raw.profiles.push({ ...raw.profiles[0], id: "cc2" }, { ...raw.profiles[0], id: "other" });
  });
  const now = time.clock.currentTimeMillisUnsafe();
  r.hub.accounts.setHealth((id) => ({ account: id === "other" ? "other" : "same", quota: { state: "ok", checkedAt: now, windows: [{ usedPercent: 100, resetsAt: now + 7200_000 }] } }));
  const agents = [];
  for (const id of ["cc", "cc2", "other", "cc"]) {
    r.edit((raw) => { raw.connects[0].bind.profile = id; });
    await r.accept(message());
    await settle();
    const agent = r.claude.last();
    r.store.setSessionProfile(agent.options.route, id, true);
    agents.push(agent);
  }
  const spent = { kind: "failed" as const, reason: "rate_limit" as const, message: "usage limit reached" };
  for (const agent of agents) agent.end(spent);
  await settle();
  await r.hub.stop(agents[3]!.options.route);
  r.hub.hold("drain");
  await r.hub.allowanceReset("cc");
  assert.deepEqual(agents.map((a) => a.prompts.length), [1, 1, 1, 1], "a hold still prevents turns");
  r.hub.release("drain");
  await time.adjust(1);
  await settle();
  assert.deepEqual(agents.map((a) => a.prompts.length), [2, 2, 1, 1]);
  assert.equal(untimed(agents[0]!.prompts[1]!), GO_ON_AFTER_REFILL);
  assert.equal(untimed(agents[1]!.prompts[1]!), GO_ON_AFTER_REFILL);
  await r.hub.allowanceReset("cc");
  await time.adjust(7200_000);
  await settle();
  const promptCountFor = (route: string) => r.claude.sessions.filter((s) => s.options.route === route).reduce((n, s) => n + s.prompts.length, 0);
  assert.deepEqual(agents.map((a) => promptCountFor(a.options.route)), [2, 2, 2, 1], "old timers do not start the resumed or stopped sessions again");
  await r.close();
});

test("after a station restart, a reset resumes a recorded allowance wait but not one stopped by hand", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  const now = time.clock.currentTimeMillisUnsafe();
  const health = () => ({ quota: { state: "ok", checkedAt: now, windows: [{ usedPercent: 100, resetsAt: now + 7200_000 }] } });
  r.hub.accounts.setHealth(health);
  const first = message(), stopped = message();
  await r.accept(first);
  await r.accept(stopped);
  await settle();
  const [waitingAgent, stoppedAgent] = [first, stopped].map((m) => opened(r.claude, sessionKey("cl", "C1", m.threadTs)));
  const spent = { kind: "failed" as const, reason: "rate_limit" as const, message: "usage limit reached" };
  waitingAgent!.end(spent);
  stoppedAgent!.end(spent);
  await settle();
  await r.hub.stop(stoppedAgent!.options.route);
  assert.equal(r.store.lastTurn(stoppedAgent!.options.route)!.outcome, "aborted");
  await r.hub.shutdown();
  const claude = new FakeDriver("claude");
  const hub = r.newHub({ chats: (id) => (id === "cl" ? r.chat : undefined), drivers: [claude, new FakeDriver("codex")], internal: false });
  hub.accounts.setHealth(health);
  hub.recover();
  await settle();
  assert.equal(claude.count(), 0);
  await hub.allowanceReset("cc");
  await settle();
  assert.equal(claude.count(), 1);
  assert.equal(claude.last().options.route, waitingAgent!.options.route);
  assert.equal(untimed(claude.last().prompts[0]!), GO_ON_AFTER_REFILL);
  await hub.shutdown();
  await r.close();
});

test("an overload notice identifies the retry it can cancel, even after another attempt", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  const m = message();
  await r.accept(m);
  await settle();
  const agent = r.claude.last();
  const key = agent.options.route;
  const thread = r.thread("C1", m.threadTs);
  const full = { kind: "failed" as const, reason: "overloaded" as const, message: "at capacity" };
  agent.end(full);
  await settle();
  const notice = r.said(thread.id).find((entry) => entry.text.includes("模型满载"))!;
  assert.ok(notice);
  assert.deepEqual(r.store.lastTurn(key)!.about, { thread: thread.id, seq: notice.n, ts: notice.ts });
  assert.ok(!notice.text.includes("点停止"));
  await time.adjust(30_000);
  await settle();
  agent.end(full);
  await settle();
  assert.deepEqual(r.store.lastTurn(key)!.about, { thread: thread.id, seq: notice.n, ts: notice.ts });
  assert.equal(r.said(thread.id).filter((entry) => entry.text.includes("模型满载")).length, 1);
  r.store.insertJob({ ...watchJob(key), id: "build", token: "tbuild", port: null, watch: false });
  await r.hub.cancelRetry(key, thread.id, notice.n);
  assert.equal(r.store.lastTurn(key)!.outcome, "aborted");
  assert.equal(r.store.getJob("build")!.state, "running");
  await time.adjust(3_600_000);
  await settle();
  assert.equal(agent.prompts.length, 2);
  // An old button must not interrupt a later task.
  await r.accept(reply(m, "9999.3", "<@UBOT> 继续", { addressed: true }));
  await settle();
  const next = r.claude.last();
  await r.hub.cancelRetry(key, thread.id, notice.n);
  assert.equal(next.aborts, 0);
  assert.equal(next.busy(), true);
  next.end(full);
  await settle();
  const nextNotice = r.said(thread.id).filter((entry) => entry.text.includes("模型满载")).at(-1)!;
  assert.notEqual(nextNotice.n, notice.n);
  await r.hub.cancelRetry(key, thread.id, notice.n);
  assert.equal(r.store.lastTurn(key)!.declared, "waiting", "an old notice cannot cancel a later retry either");
  await r.hub.cancelRetry(key, thread.id, nextNotice.n);
  assert.equal(r.store.lastTurn(key)!.outcome, "aborted");
  await r.close();
});

test("cancelling a quota-spent auto-retry stops refill resumption, keeps jobs, and ignores stale notices", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  const m = message();
  await r.accept(m);
  await settle();
  const agent = r.claude.last();
  const key = agent.options.route;
  const thread = r.thread("C1", m.threadTs);
  agent.end({ kind: "failed", reason: "rate_limit", message: "usage limit reached" });
  await settle();
  const notice = r.said(thread.id).find((entry) => entry.text.includes("额度已用完"))!;
  assert.ok(notice);
  assert.deepEqual(r.store.lastTurn(key)!.about, { thread: thread.id, seq: notice.n, ts: notice.ts });
  r.store.insertJob({ ...watchJob(key), id: "build-quota", token: "tqbuild", port: null, watch: false });
  // Stale notice seq does nothing.
  await r.hub.cancelRetry(key, thread.id, notice.n + 1);
  assert.equal(r.store.lastTurn(key)!.outcome, "failed");
  // Matching notice cancels the refill wait, marks the turn aborted, keeps running jobs, and posts retryCanceled.
  await r.hub.cancelRetry(key, thread.id, notice.n);
  assert.equal(r.store.lastTurn(key)!.outcome, "aborted");
  assert.equal(r.store.getJob("build-quota")!.state, "running");
  assert.ok(r.chat.lastText().includes("已取消重试"), r.chat.lastText());
  // Neither the refill timer nor an allowance reset resumes the stopped session.
  await time.adjust(3_600_000);
  await settle();
  r.hub.allowanceReset(r.store.getSession(key)!.profile!);
  await settle();
  assert.equal(agent.prompts.length, 1);
  await r.close();
});

test("a failed turn's notice tries it again (重试) only while that turn is still where its session stands", async () => {
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const agent = r.claude.last();
  const key = agent.options.route;
  const thread = r.thread("C1", m.threadTs);
  // (a model service that failed, not one not reached: that one is tried again by itself)
  const lost = { kind: "failed" as const, reason: "model" as const, message: "Internal server error" };
  agent.end(lost);
  await settle();
  const notice = r.said(thread.id).find((entry) => entry.text.includes("模型服务出错"))!;
  assert.ok(notice);
  assert.deepEqual(r.store.lastTurn(key)!.about, { thread: thread.id, seq: notice.n, ts: notice.ts });
  // Another notice than the one it is about: nothing.
  await r.hub.retryFailed(key, thread.id, notice.n + 1);
  await settle();
  assert.equal(agent.prompts.length, 1);
  await r.hub.retryFailed(key, thread.id, notice.n);
  await settle();
  assert.equal(agent.prompts.length, 2);
  assert.equal(untimed(agent.prompts[1]!), GO_ON_AFTER_FAILED);
  assert.equal(r.store.lastTurn(key)!.kind, "resume");
  // Pressed twice (a second press arriving late): the turn it started is not run again, nor is the old notice taken up.
  await r.hub.retryFailed(key, thread.id, notice.n);
  await settle();
  assert.equal(agent.prompts.length, 2);
  agent.end({ kind: "completed" });
  await settle();
  // (a turn ended in no state is asked again: whatever that started, the old notice starts nothing more)
  const since = agent.prompts.length;
  await r.hub.retryFailed(key, thread.id, notice.n);
  await settle();
  assert.equal(agent.prompts.length, since, "a turn that completed since is not tried again by an old notice");
  assert.equal(agent.prompts.filter((p) => untimed(p) === GO_ON_AFTER_FAILED).length, 1);
  // External limit/refusal failures (rate_limit, blocked) are resumable by pressing 继续 (retryFailed), clearing any
  // pending refill timer for rate_limit; auth/refused still require signing in or setting proxy first.
  await r.accept(reply(m, "9999.4", "<@UBOT> 继续", { addressed: true }));
  await settle();
  const next = r.claude.last();
  next.end({ kind: "failed", reason: "blocked", message: "blocked by a firewall" });
  await settle();
  const blockedAbout = r.store.lastTurn(key)!.about!;
  const beforeBlocked = r.claude.sessions.reduce((n, a) => n + a.prompts.length, 0);
  await r.hub.retryFailed(key, blockedAbout.thread, blockedAbout.seq);
  await settle();
  assert.equal(r.claude.sessions.reduce((n, a) => n + a.prompts.length, 0), beforeBlocked + 1);
  assert.equal(untimed(r.claude.last().prompts.at(-1)!), GO_ON_AFTER_CONTINUE);
  // Rate limit: retryFailed resumes immediately with GO_ON_AFTER_CONTINUE and disarms the refill timer once started.
  r.claude.last().end({ kind: "failed", reason: "rate_limit", message: "usage limit reached" });
  await settle();
  const quotaAbout = r.store.lastTurn(key)!.about!;
  const beforeQuota = r.claude.sessions.reduce((n, a) => n + a.prompts.length, 0);
  await r.hub.retryFailed(key, quotaAbout.thread, quotaAbout.seq);
  await settle();
  assert.equal(r.claude.sessions.reduce((n, a) => n + a.prompts.length, 0), beforeQuota + 1);
  assert.equal(untimed(r.claude.last().prompts.at(-1)!), GO_ON_AFTER_CONTINUE);
  // Region/proxy refusal: still not retried by a press (the notice offers 设置代理 instead).
  r.claude.last().end({ kind: "failed", reason: "refused", message: "region not supported" });
  await settle();
  const refusedAbout = r.store.lastTurn(key)!.about!;
  const prompts = r.claude.sessions.reduce((n, a) => n + a.prompts.length, 0);
  await r.hub.retryFailed(key, refusedAbout.thread, refusedAbout.seq);
  await settle();
  assert.equal(r.claude.sessions.reduce((n, a) => n + a.prompts.length, 0), prompts);
  await r.close();
});

test("continuing a rate-limited turn (继续) keeps refill timer on open failure, then disarms it once started", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  const m = message();
  await r.accept(m);
  await settle();
  const agent = r.claude.last();
  const key = agent.options.route;
  agent.end({ kind: "failed", reason: "rate_limit", message: "usage limit reached" });
  await settle();
  const about = r.store.lastTurn(key)!.about!;
  // If starting the manual continue fails before a turn begins, the scheduled refill timer must survive.
  await r.hub.evict(key);
  await settle();
  r.claude.refuses = "temporary spawn failure";
  await r.hub.retryFailed(key, about.thread, about.seq);
  await settle();
  assert.equal(r.claude.sessions.reduce((n, a) => n + a.prompts.length, 0), 1);
  r.claude.refuses = null;
  await time.adjust(2 * 60 * 60_000);
  await settle();
  assert.equal(r.claude.sessions.reduce((n, a) => n + a.prompts.length, 0), 2, "preserved refill timer must still fire after failed open");
  assert.equal(untimed(r.claude.last().prompts.at(-1)!), GO_ON_AFTER_REFILL);
  // Once a manual continue actually starts a turn, the refill timer is disarmed even while that turn is still running.
  r.claude.last().end({ kind: "failed", reason: "rate_limit", message: "usage limit reached" });
  await settle();
  const about2 = r.store.lastTurn(key)!.about!;
  await r.hub.retryFailed(key, about2.thread, about2.seq);
  await settle();
  const live = r.claude.last();
  const afterContinue = r.claude.sessions.reduce((n, a) => n + a.prompts.length, 0);
  assert.equal(afterContinue, 3);
  assert.equal(untimed(live.prompts.at(-1)!), GO_ON_AFTER_CONTINUE);
  // Advance past refill time WHILE the resumed turn is still running; no refill must fire or queue.
  await time.adjust(2 * 60 * 60_000);
  await settle();
  await r.call(key, "chat_state", { kind: "all_done", done: "继续任务已完成" });
  live.end({ kind: "completed" });
  await settle();
  assert.equal(r.claude.sessions.reduce((n, a) => n + a.prompts.length, 0), afterContinue, "disarmed refill timer must not start a duplicate turn");
  await r.close();
});

test("a model at capacity is no account's limit: said once, tried again after longer each time, and stop cancels it", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  r.edit((raw) => raw.profiles.push({ ...raw.profiles[0], id: "cc2", name: "second" }));
  const text = "Selected model is at capacity. Please try a different model.";
  const full = { kind: "failed" as const, reason: "overloaded" as const, message: text };
  const said = () => r.chat.texts().filter((t) => t.includes("模型满载"));
  const m = message();
  await r.accept(m);
  await settle();
  const agent = r.claude.last();
  const key = agent.options.route;
  const on = r.session(key).profile;
  agent.end(full);
  await settle();
  // Not moved off its account, nor told it is spent; told once, without the provider's words.
  assert.equal(r.claude.count(), 1);
  assert.equal(r.session(key).profile, on);
  assert.ok(r.chat.texts().every((t) => !t.includes("额度已用完") && !t.includes("Selected model")), r.chat.texts().join("\n"));
  assert.equal(said().length, 1);
  const last = r.store.lastTurn(key)!;
  assert.deepEqual([last.declared, last.waitSeconds, last.waitFor], ["waiting", 30, "模型恢复可用"]);
  // Tried again after 30 s, then after 60 s, saying nothing more.
  await time.adjust(29_000);
  await settle();
  assert.equal(agent.prompts.length, 1);
  await time.adjust(1_000);
  await settle();
  assert.deepEqual(agent.prompts.slice(1).map(untimed), [GO_ON_AFTER_OVERLOADED]);
  agent.end(full);
  await settle();
  assert.equal(r.store.lastTurn(key)!.waitSeconds, 60);
  await time.adjust(60_000);
  await settle();
  assert.equal(agent.prompts.length, 3);
  assert.equal(said().length, 1, r.chat.texts().join("\n---\n"));
  // Stopped while it waits to try again: it tries no more, and its jobs go on.
  r.store.insertJob({ ...watchJob(key), id: "build", token: "tbuild", port: null, watch: false });
  agent.end(full);
  await settle();
  await r.hub.stop(key);
  await settle();
  assert.equal(r.chat.lastText(), "已停止当前任务");
  assert.equal(r.store.getJob("build")!.state, "running");
  await time.adjust(3_600_000);
  await settle();
  assert.equal(agent.prompts.length, 3);
  // Asked again by a person after it was stopped, it starts over at 30 s; so after a turn that gets through.
  await r.accept(reply(m, "9999.3", "<@UBOT> 继续", { addressed: true }));
  await settle();
  const again = r.claude.last();
  assert.notEqual(again, agent, "its process ended with the stop");
  again.end(full);
  await settle();
  assert.equal(r.store.lastTurn(key)!.waitSeconds, 30);
  await time.adjust(30_000);
  await settle();
  again.end(full);
  await settle();
  assert.equal(r.store.lastTurn(key)!.waitSeconds, 60);
  await time.adjust(60_000);
  await settle();
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  again.complete();
  await settle();
  await r.accept(reply(m, "9999.4", "<@UBOT> 再来", { addressed: true }));
  await settle();
  again.end(full);
  await settle();
  assert.equal(r.store.lastTurn(key)!.waitSeconds, 30);
  await r.close();
});

test("a model service not reached is tried again by itself, said once, its message never handed again; a session reaching it wakes the others", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  const lost = { kind: "failed" as const, reason: "network" as const, message: "API Error: Can't reach the API server (EAI_AGAIN)" };
  const said = () => r.chat.texts().filter((t) => t.includes("恢复后自动继续"));
  const m = message();
  await r.accept(m);
  await settle();
  const agent = r.claude.last();
  const key = agent.options.route;
  agent.end(lost);
  await settle();
  // Not left for a reply: told once that it goes on by itself, and it waits.
  assert.ok(r.chat.texts().every((t) => !t.includes("回复即可重试")), r.chat.texts().join("\n"));
  assert.equal(said().length, 1);
  const last = r.store.lastTurn(key)!;
  assert.deepEqual([last.declared, last.waitSeconds, last.waitFor], ["waiting", 30, "连接恢复"]);
  assert.ok(last.detail?.startsWith("network:"), last.detail ?? "");
  // Tried again after 30 s in the same process with GO_ON_AFTER_NETWORK, the message not handed again; then after 60 s.
  await time.adjust(29_000);
  await settle();
  assert.equal(agent.prompts.length, 1);
  await time.adjust(1_000);
  await settle();
  assert.deepEqual(agent.prompts.slice(1).map(untimed), [GO_ON_AFTER_NETWORK]);
  assert.equal(r.claude.count(), 1);
  agent.end(lost);
  await settle();
  assert.equal(r.store.lastTurn(key)!.waitSeconds, 60);
  assert.equal(said().length, 1, r.chat.texts().join("\n---\n"));
  // Another session of its runtime reaches its model: this one is woken at once rather than after its 60 s.
  const other = message({ threadTs: "8888.000100", ts: "8888.000100", text: "<@UBOT> 另一件事" });
  await r.accept(other);
  await settle();
  const second = r.claude.last();
  assert.notEqual(second, agent);
  await r.call(second.options.route, "chat_post", { to: `C1/${other.threadTs}`, text: "ok", kind: "final" });
  second.complete();
  await settle();
  await time.adjust(2_000);
  await settle();
  assert.deepEqual(agent.prompts.slice(1).map(untimed), [GO_ON_AFTER_NETWORK, GO_ON_AFTER_NETWORK]);
  // Through at last: it goes on as ever, and the count starts anew.
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  agent.complete();
  await settle();
  await r.accept(reply(m, "9999.4", "<@UBOT> 再来", { addressed: true }));
  await settle();
  agent.end(lost);
  await settle();
  assert.equal(r.store.lastTurn(key)!.waitSeconds, 30);
  await r.close();
});

test("taken up by the next station, a process runs on the account it was started on, whose allowance it spends; it moves before its next turn", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  r.edit((raw) => {
    raw.profiles[0].models = ["opus"];
    raw.profiles.push({ ...raw.profiles[0], id: "cc2", name: "second" });
  });
  const now = time.clock.currentTimeMillisUnsafe();
  const full = { quota: { state: "ok", windows: [{ label: "每周", usedPercent: 100, resetsAt: now + 24 * 60 * 60 * 1000, minutes: 10080 }], detail: null, checkedAt: now } };
  // Both start on the first account, the second full for now.
  r.hub.accounts.setHealth((id) => (id === "cc2" ? full : {}));
  const busy = message();
  const idle = message();
  await r.accept(busy);
  await r.accept(idle);
  await settle();
  const [busyOld, idleOld] = [busy, idle].map((m) => opened(r.claude, sessionKey("cl", "C1", m.threadTs)));
  const busyKey = busyOld!.options.route;
  const idleKey = idleOld!.options.route;
  assert.ok(busyOld!.options.profile.id === "cc" && idleOld!.options.profile.id === "cc");
  idleOld!.complete();
  await settle();
  await r.call(idleKey, "chat_state", { kind: "all_done", done: "answered" });
  idleOld!.complete();
  await settle();
  await r.hub.handOver();
  // The next station finds the first account full and the second refilled.
  const claude = new FakeDriver("claude");
  const hub = r.newHub({ chats: (id) => (id === "cl" ? r.chat : undefined), drivers: [claude, new FakeDriver("codex")], internal: false });
  hub.accounts.setHealth((id) => (id === "cc" ? full : {}));
  await hub.takeUp();
  hub.recover();
  await settle();
  const busyTaken = claude.sessions.find((s) => s.sessionId === busyOld!.sessionId)!;
  const idleTaken = claude.sessions.find((s) => s.sessionId === idleOld!.sessionId)!;
  assert.ok(busyTaken.options.profile.id === "cc" && idleTaken.options.profile.id === "cc", "taken up where their processes run");
  assert.ok(r.session(busyKey).profile === "cc" && r.session(idleKey).profile === "cc", "not moved by being taken up");
  // The running turn runs into the first account's allowance: the second takes it on.
  busyTaken.end({ kind: "failed", reason: "rate_limit" as const, message: "You've hit your weekly limit · resets Oct 26 at 9pm" });
  await settle();
  assert.ok(busyTaken.disposed);
  const busyNext = claude.last();
  assert.equal(busyNext.options.profile.id, "cc2");
  assert.equal(r.session(busyKey).profile, "cc2");
  assert.ok(matches(busyNext.prompts[0]!, [GO_ON_AFTER_SPENT]), busyNext.prompts[0]);
  assert.ok(r.chat.texts().every((t) => !t.includes("额度")), "it just goes on, saying no more than that it moved");
  assert.ok(r.chat.texts().some((t) => t.startsWith("已切换账号：") && t.endsWith(" → second")), r.chat.texts().join("\n"));
  // The idle one, given a message, leaves its process on the full account first.
  await hub.accept("cl", reply(idle, "9999.5", "<@UBOT> one more", { addressed: true }));
  await settle();
  assert.ok(idleTaken.disposed);
  assert.deepEqual(idleTaken.prompts, []);
  const idleNext = claude.last();
  assert.equal(idleNext.options.profile.id, "cc2");
  assert.ok(idleNext.prompts[0]!.includes("one more"), idleNext.prompts[0]);
  await hub.shutdown();
  await r.close();
});

test("changing runtime lets the running turn finish and the next reads back the same conversation", async () => {
  const r = new Rig();
  r.edit((raw) => { raw.profiles[1].models = ["gpt-5"]; });
  const m = message();
  await r.accept(m);
  await settle();
  const old = r.claude.last();
  const key = old.options.route;
  const path = join(r.config.profiles[0]!.home, "projects", claudeProject(r.session(key).workspace)!, `${old.id()}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ type: "user", message: { role: "user", content: "earlier work" } }) + "\n");
  await configure(r.hub, key, { runtime: "codex", model: "gpt-5" });
  assert.equal(r.session(key).runtime, "codex");
  assert.equal(old.disposed, false);
  assert.equal(r.store.sessionOfRuntime("claude", old.id())?.key, key);
  assert.equal(r.store.sessionOfRuntime("codex", old.id()), null);
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  const sent = r.said(r.thread("C1", m.threadTs).id).find((x) => x.text === "done");
  assert.deepEqual(sent?.agentIdentity, { runtime: "claude", model: "opus", effort: "high" });
  old.complete();
  await settle();
  await r.accept(reply(m, "9999.9", "continue", { addressed: true }));
  await settle();
  const next = r.codex.last();
  assert.equal(old.disposed, true);
  assert.equal(next.options.resume, undefined);
  assert.ok(matches(next.prompts[0]!, ["This is a new conversation", `session_history with chat ${key}`, "continue"]));
  assert.equal(r.store.runtimeSessionSources(key)[0]!.runtime, "claude");
  assert.ok((await r.hub.live.before(key, 100, 100))![1].some((e) => e.text === "earlier work"));
  const codexPath = join(r.config.profiles[1]!.home, "sessions", "2026", "11", "03", `rollout-${next.id()}.jsonl`);
  mkdirSync(dirname(codexPath), { recursive: true });
  writeFileSync(codexPath, JSON.stringify({ type: "response_item", timestamp: "2026-10-24T00:00:00Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "continued work" }] } }) + "\n");
  const history = await r.call(key, "session_history", { chat: key });
  assert.ok(matches(history, ["earlier work", "continued work"]), history);
  await r.close();
});

/// The identity its message `text` in `m`'s thread was posted as (the runtime, model and effort shown beside it).
const postedAs = (r: Rig, m: { threadTs: string }, text: string) => r.said(r.thread("C1", m.threadTs).id).find((x) => x.text === text)?.agentIdentity;
/// Changes `key` as `change` from within what the session's actor waits on (its process opening, its retune): `told`
/// once its actor is told (the station's answer to what it waits on goes after), `made` once the change is done, which
/// waits on that actor's queue. (A test's `settle` would wait on the actor waiting on the station for good.)
function changeMeanwhile(r: Rig, key: string, change: Parameters<typeof configure>[2]) {
  const told = Promise.withResolvers<void>();
  const changed = r.hub.changed;
  r.hub.changed = (k, restart) => {
    r.hub.changed = changed;
    const done = changed.call(r.hub, k, restart);
    told.resolve();
    return done;
  };
  const made = configure(r.hub, key, change);
  return { made, told: Promise.race([told.promise, made.then(() => {})]) };
}
const withModels = (...models: string[]) => (raw: any) => raw.profiles.filter((p: any) => p.id === "cc").forEach((p: any) => (p.models = [...(p.models ?? []), ...models]));

test("a person's change of model while a turn runs stops it at once and goes on on the new model, not said stopped", async () => {
  const r = new Rig();
  r.edit(withModels("sonnet"));
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const old = r.claude.last();
  assert.ok(old.busyNow);
  await configure(r.hub, key, { model: "sonnet", effort: "low" }, undefined, true);
  await settle();
  assert.equal(old.aborts, 1, "the turn is stopped at once");
  old.end({ kind: "aborted" });
  await settle();
  const thread = r.store.latestThread(key)!.thread.id;
  const said = r.store.entriesAfter(thread, 0).filter((e) => e.authorKind === "station").map((e) => e.text);
  assert.ok(!said.includes("已停止当前任务"), said.join(" | "));
  assert.ok(said.some((t) => t?.startsWith("已切换")), said.join(" | "));
  const next = r.claude.last();
  assert.ok(next.busyNow, "a turn runs again");
  assert.ok(untimed(next.prompts.at(-1)!).endsWith(GO_ON_AFTER_SWITCH), next.prompts.at(-1));
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "built", kind: "final" });
  assert.deepEqual(postedAs(r, m, "built"), { runtime: "claude", model: "sonnet", effort: "low" }, "on the new model");
  next.complete();
  await settle();
  // Changed again with no turn under way, or for its next turn alone (as an agent's chat_configure): nothing stopped.
  const turns = r.claude.count();
  await configure(r.hub, key, { effort: "high" }, undefined, true);
  await settle();
  assert.equal(r.claude.count(), turns, "an idle chat starts nothing");
  assert.ok(!r.claude.last().busyNow);
  await r.accept(reply(m, "9999.1", "<@UBOT> and the tests", { addressed: true }));
  await settle();
  const third = r.claude.last();
  assert.ok(third.busyNow);
  const aborts = third.aborts;
  await configure(r.hub, key, { effort: "low" });
  await settle();
  assert.equal(third.aborts, aborts, "a change for the next turn stops nothing");
  third.complete();
  await settle();
  await r.close();
});

test("a message given while a turn runs on the model from before a change is not steered into it: it starts the next turn, on the new model", async () => {
  const r = new Rig();
  r.edit(withModels("sonnet"));
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const old = r.claude.last();
  await configure(r.hub, key, { model: "sonnet", effort: "low" });
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "built", kind: "final" });
  await r.accept(reply(m, "9999.1", "<@UBOT> and the tests", { addressed: true }));
  await settle();
  assert.deepEqual(old.steers, [], "not steered into the turn on the model from before");
  assert.deepEqual(postedAs(r, m, "built"), { runtime: "claude", model: "opus", effort: "high" }, "the running turn's own post is the model it runs on");
  old.complete();
  await settle();
  assert.equal(r.claude.last(), old, "the same process, taken in place");
  assert.deepEqual(old.retuned, [["sonnet", "low"]]);
  assert.ok(old.prompts.at(-1)!.includes("and the tests"), old.prompts.at(-1));
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "tested", kind: "final" });
  assert.deepEqual(postedAs(r, m, "tested"), { runtime: "claude", model: "sonnet", effort: "low" });
  old.complete();
  await settle();
  await r.close();
});

test("a message given while a turn runs on the runtime from before a change is not steered into it: the next turn runs on the new runtime", async () => {
  const r = new Rig();
  r.edit((raw) => { raw.profiles[1].models = ["gpt-5"]; });
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const old = r.claude.last();
  await configure(r.hub, key, { runtime: "codex", model: "gpt-5" });
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "built", kind: "final" });
  await r.accept(reply(m, "9999.1", "<@UBOT> and the tests", { addressed: true }));
  await settle();
  assert.deepEqual(old.steers, [], "not steered into the Claude Code turn");
  assert.deepEqual(postedAs(r, m, "built"), { runtime: "claude", model: "opus", effort: "high" });
  old.complete();
  await settle();
  assert.ok(old.disposed);
  assert.equal(r.codex.count(), 1);
  const next = r.codex.last();
  assert.ok(next.prompts.at(-1)!.includes("and the tests"), next.prompts.at(-1));
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "tested", kind: "final" });
  assert.deepEqual(postedAs(r, m, "tested"), { runtime: "codex", model: "gpt-5", effort: r.session(key).effort ?? null });
  next.complete();
  await settle();
  await r.close();
});

for (const runtime of ["claude", "codex"] as const) {
  test(`a change while its process opens is taken before its turn runs (${runtime === "claude" ? "in place" : "another runtime"})`, async () => {
    const r = new Rig();
    r.edit(withModels("sonnet"));
    r.edit((raw) => { raw.profiles[1].models = ["gpt-5"]; });
    const m = say("<@UBOT> fix the build");
    const key = sessionKey("cl", "C1", m.threadTs);
    let made: Promise<unknown> | undefined;
    const open = r.claude.open.bind(r.claude);
    r.claude.open = async (options, events) => {
      r.claude.open = open;
      const meanwhile = changeMeanwhile(r, key, runtime === "claude" ? { model: "sonnet", effort: "low" } : { runtime: "codex", model: "gpt-5" });
      made = meanwhile.made;
      await meanwhile.told;
      return open(options, events);
    };
    await r.accept(m);
    await settle();
    await given(made!, "the change made once it opened");
    await settle();
    const opened = r.claude.last();
    if (runtime === "claude") {
      assert.deepEqual(opened.retuned, [["sonnet", "low"]]);
      assert.equal(opened.prompts.length, 1);
    } else {
      assert.ok(opened.disposed, "the Claude Code process opened on the runtime from before ends");
      assert.deepEqual(opened.prompts, []);
      assert.equal(r.codex.last().prompts.length, 1);
    }
    await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "built", kind: "final" });
    assert.deepEqual(postedAs(r, m, "built"), runtime === "claude" ? { runtime: "claude", model: "sonnet", effort: "low" } : { runtime: "codex", model: "gpt-5", effort: r.session(key).effort ?? null });
    (runtime === "claude" ? opened : r.codex.last()).complete();
    await settle();
    await r.close();
  });
}

test("a second change while its process takes the first in place is taken too", async () => {
  const r = new Rig();
  r.edit(withModels("sonnet", "haiku"));
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const same = r.claude.last();
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "built", kind: "final" });
  same.complete();
  await settle();
  // Its skills linked anew as it is taken in place (an await of its retune): changed again meanwhile.
  let second: Promise<unknown> | undefined;
  r.hub.skillsLinker = async () => {
    r.hub.skillsLinker = async () => "";
    const meanwhile = changeMeanwhile(r, key, { model: "haiku", effort: "low" });
    second = meanwhile.made;
    await meanwhile.told;
    return "";
  };
  await configure(r.hub, key, { model: "sonnet", effort: "low" });
  await settle();
  await given(second!, "the second change made");
  await settle();
  assert.deepEqual(same.retuned.at(-1), ["haiku", "low"], "taken in place as changed last");
  assert.ok(!same.disposed);
  await r.accept(reply(m, "9999.1", "<@UBOT> and the tests", { addressed: true }));
  await settle();
  assert.equal(r.claude.last(), same);
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "tested", kind: "final" });
  assert.deepEqual(postedAs(r, m, "tested"), { runtime: "claude", model: "haiku", effort: "low" });
  same.complete();
  await settle();
  await r.close();
});

for (const retunable of [true, false]) {
  test(`a change while a turn runs is taken as the turn ends, before a turn its process starts on its own (${retunable ? "in place" : "ended"})`, async () => {
    const r = new Rig();
    r.edit(withModels("sonnet"));
    const m = say("<@UBOT> fix the build");
    await r.accept(m);
    await settle();
    const key = sessionKey("cl", "C1", m.threadTs);
    const old = r.claude.last();
    old.retunable = retunable;
    await configure(r.hub, key, { model: "sonnet", effort: "low" });
    assert.deepEqual(old.retuned, [], "not while its turn runs");
    await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "built", kind: "final" });
    old.complete();
    await settle();
    if (!retunable) {
      assert.ok(old.disposed, "its process from before ends once its turn is over");
      await r.close();
      return;
    }
    assert.deepEqual(old.retuned, [["sonnet", "low"]], "taken in place once its turn is over");
    assert.ok(!old.disposed);
    // Its runtime begins a turn of its own (a background task of its ended): it posts as the model it runs on now.
    old.busyNow = true;
    old.events({ type: "turnStarted" });
    await settle();
    await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "the task ended", kind: "final" });
    assert.deepEqual(postedAs(r, m, "the task ended"), { runtime: "claude", model: "sonnet", effort: "low" });
    old.complete();
    await settle();
    await r.close();
  });
}

test("on another account a conversation goes on in a new runtime session, its history read on; on its own it is taken up", async () => {
  const r = new Rig();
  r.edit((raw) => {
    raw.profiles[0].models = ["opus"];
    raw.profiles.push({ ...raw.profiles[0], id: "cc2", name: "second" });
  });
  const spent = { kind: "failed" as const, reason: "rate_limit" as const, message: "usage limit reached" };
  // The profiles share a home here, so their transcripts, in the project of the session's workspace.
  const transcript = (id: string, said: string, context: number) => {
    const path = join(r.config.profiles[0]!.home, "projects", claudeProject(r.session(key).workspace)!, `${id}.jsonl`);
    mkdirSync(dirname(path), { recursive: true });
    const usage = { input_tokens: 3, cache_read_input_tokens: context - 1003, cache_creation_input_tokens: 1000 };
    writeFileSync(path, [{ type: "user", message: { role: "user", content: said } }, { type: "assistant", message: { id: `m-${id}`, role: "assistant", content: [{ type: "text", text: "ok" }], usage } }].map((l) => JSON.stringify(l)).join("\n") + "\n");
  };
  const m = message();
  await r.accept(m);
  await settle();
  const first = r.claude.last();
  const key = first.options.route;
  const on = r.session(key).profile;
  transcript(first.id(), "first", 200_000);
  first.end(spent);
  await settle();
  // Moved to the other account: not taken up there, but started afresh, told where its past is.
  const second = r.claude.last();
  assert.notEqual(second.options.profile.id, on);
  assert.equal(second.options.resume, undefined);
  assert.notEqual(second.id(), first.id());
  assert.equal(second.prompts.length, 1);
  assert.ok(matches(second.prompts[0]!, ["This is a new conversation", `session_history with chat ${key}`, `C1/${m.threadTs}`, GO_ON_AFTER_SPENT]), second.prompts[0]);
  assert.deepEqual(r.store.runtimeSessions(key), [first.id(), second.id()]);
  assert.equal(r.store.ranOn(key, second.id()), second.options.profile.id);
  // Its history goes on from the first's.
  transcript(second.id(), "second", 1_000);
  assert.deepEqual((await r.hub.live.before(key, 100, 100))![1].filter((e) => e.kind === "user").map((e) => e.text), ["first", "second"]);
  // Its process gone, on the same account: taken up as before.
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  second.complete();
  await settle();
  await r.hub.evict(key);
  await r.accept({ ...message(), threadTs: m.threadTs });
  await settle();
  const third = r.claude.last();
  assert.equal(third.options.resume, second.id());
  assert.ok(!third.prompts[0]!.includes("This is a new conversation"));
  // Back on the first account, however short the conversation: afresh again.
  third.end(spent);
  await settle();
  await configure(r.hub, key, { profile: on });
  await settle();
  const fourth = r.claude.last();
  assert.equal(fourth.options.resume, undefined);
  assert.ok(matches(fourth.prompts[0]!, ["This is a new conversation", GO_ON_AFTER_SPENT]), fourth.prompts[0]);
  assert.deepEqual(r.store.runtimeSessions(key), [first.id(), second.id(), fourth.id()]);
  await r.close();
});

test("a process ended with work going in the background: its next turn is told what stopped, its subagents taken to the new runtime session", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  const now = time.clock.currentTimeMillisUnsafe();
  r.edit((raw) => {
    raw.profiles[0].models = ["opus"];
    raw.profiles.push({ ...raw.profiles[0], id: "cc2", name: "second" });
  });
  const used: Record<string, number> = {};
  r.hub.accounts.setHealth((id) => ({ quota: { state: "ok", windows: [{ label: "每周", usedPercent: used[id] ?? 10, resetsAt: now + 100 * 3600_000, minutes: 7 * 24 * 60 }], detail: null, checkedAt: now } }));
  const m = message();
  await r.accept(m);
  await settle();
  const first = r.claude.last();
  const key = first.options.route;
  const on = r.session(key).profile;
  // Its transcript and its subagent's, where Claude Code keeps them (the profiles share a home here).
  const project = join(r.config.profiles[0]!.home, "projects", "-w");
  mkdirSync(join(project, first.id(), "subagents"), { recursive: true });
  writeFileSync(join(project, `${first.id()}.jsonl`), `${JSON.stringify({ type: "user", message: { role: "user", content: "hi" } })}\n`);
  writeFileSync(join(project, first.id(), "subagents", "agent-a1.jsonl"), "{}\n");
  writeFileSync(join(project, first.id(), "subagents", "agent-a1.meta.json"), "{}");
  first.tasks = [{ id: "a1", kind: "agent", description: "profile the build" }, { id: "b1", kind: "command", description: "watch CI" }];
  await r.call(key, "chat_state", { kind: "waiting", seconds: 600, for: "the build" });
  first.complete();
  await settle();
  // Its account used up: the next turn is on the other, in a new runtime session.
  used[on] = 100;
  await r.accept({ ...message(), threadTs: m.threadTs });
  await settle();
  assert.ok(first.disposed);
  const second = r.claude.last();
  assert.notEqual(second.options.profile.id, on);
  assert.notEqual(second.id(), first.id());
  assert.ok(matches(second.prompts[0]!, ["This is a new conversation", "background was stopped", "- subagent a1 (profile the build): SendMessage to it goes on from where it stopped", "- background command b1 (watch CI)\n"]), second.prompts[0]);
  assert.ok(existsSync(join(project, second.id(), "subagents", "agent-a1.jsonl")));
  assert.ok(existsSync(join(project, second.id(), "subagents", "agent-a1.meta.json")));
  // Told once.
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "done", kind: "final" });
  second.complete();
  await settle();
  await r.accept({ ...message(), threadTs: m.threadTs });
  await settle();
  assert.equal(r.claude.last(), second);
  assert.ok(!second.prompts[1]!.includes("background was stopped"), second.prompts[1]);
  await r.close();
});

test("an account that has reported no levels does not hold back the ones that have", async () => {
  const r = new Rig();
  r.edit((raw) => {
    const p = raw.profiles.find((p: any) => p.id === "cx");
    p.models = ["gpt-6-astra"];
    raw.profiles.push({ ...p, id: "unknown" });
  });
  const levels = ["low", "medium", "high", "xhigh", "max", "ultra"];
  r.hub.accounts.setHealth((id) => ({ check: { state: "ok", detail: "", models: ["gpt-6-astra"], checkedAt: 0, ...(id === "cx" ? { modelEfforts: { codex: { "gpt-6-astra": levels } } } : {}) } }));
  assert.deepEqual(r.hub.accounts.modelEfforts("codex", "gpt-6-astra", null), levels);
  assert.deepEqual(r.hub.accounts.modelEfforts("codex", "gpt-6-astra", "unknown"), ["minimal", "low", "medium", "high", "xhigh"], "kept to it, the runtime's usual ones");
  r.hub.accounts.setHealth(() => ({ check: { state: "ok", detail: "", models: ["gpt-6-astra"], checkedAt: 0 } }));
  assert.deepEqual(r.hub.accounts.modelEfforts("codex", "gpt-6-astra", null), ["minimal", "low", "medium", "high", "xhigh"], "none has said");
  await r.close();
});

test("codex model efforts validate new chats, changes and pinned accounts", async () => {
  const r = new Rig();
  r.edit((raw) => {
    const p = raw.profiles.find((p: any) => p.id === "cx");
    p.models = ["gpt-6-astra"];
    raw.profiles.push({ ...p, id: "limited" });
  });
  r.hub.accounts.setHealth((id) => ({
    check: {
      state: "ok", detail: "", models: ["gpt-6-astra"], checkedAt: 0,
      modelEfforts: { codex: { "gpt-6-astra": id === "limited" ? ["low", "medium", "high", "xhigh", "max"] : ["low", "medium", "high", "xhigh", "max", "ultra"] } },
    },
  }));
  const fresh = (profile: string | null, effort: string) => ({ runtime: "codex" as const, profile, model: "openai/gpt-6-astra", effort, createdBy: "local" });
  const [key] = await newSession(r.hub, fresh(null, "max"));
  assert.equal(r.session(key).effort, "max");
  await assert.rejects(async () => await newSession(r.hub, fresh(null, "minimal")));
  await assert.rejects(async () => await newSession(r.hub, fresh(null, "ultra")));
  const [pinned] = await newSession(r.hub, fresh("cx", "ultra"));
  assert.equal(r.session(pinned).effort, "ultra");
  // A profile change must not carry an unsupported depth to the destination.
  await assert.rejects(configure(r.hub, pinned, { profile: "limited" }));
  await assert.rejects(configure(r.hub, pinned, { profile: null }));
  await configure(r.hub, key, { profile: "cx", effort: "ultra" });
  assert.equal(r.session(key).effort, "ultra");
  await configure(r.hub, key, { profile: null, effort: null });
  assert.equal(r.session(key).effort, null);
  await r.close();
});

test("a session from before a change is told it once, and a new one never", async () => {
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  assert.ok(!r.claude.last().prompts[0]!.includes("still.fail changed how you work"), "a new session has today's instructions");
  await r.call(key, "chat_state", { kind: "all_done", done: "答完了它问的事" });
  r.claude.last().complete();
  await r.quiet();
  // As a session from before the notes: told them with its next turn, once.
  r.store.setToldNotes(key, 0);
  await r.accept(reply(m, "9999.1", "还有一件"));
  // Today's instructions are written down off the main thread before the turn is given them.
  await r.quiet();
  const prompts = r.claude.last().prompts;
  assert.ok(untimed(prompts.at(-1)!).startsWith("[still.fail changed how you work"), prompts.at(-1));
  const full = join(r.session(key).workspace, ".stillfail-instructions.md");
  assert.ok(prompts.at(-1)!.includes(full), "it says where today's instructions are");
  assert.equal(readFileSync(full, "utf8"), r.claude.last().options.instructions, "the file contains the full current instructions");
  assert.equal(r.store.toldNotes(key), latest());
  await r.call(key, "chat_state", { kind: "all_done", done: "答完了它问的事" });
  r.claude.last().complete();
  await r.quiet();
  await r.accept(reply(m, "9999.2", "再一件"));
  await r.quiet();
  assert.ok(!r.claude.last().prompts.at(-1)!.includes("still.fail changed how you work"));
  await r.close();
});

test("fast is per session, on Codex and Claude Code, and null restores the account's default", async () => {
  const r = new Rig();
  const [a] = await newSession(r.hub, { ...chat("codex"), fast: true });
  const [b] = await newSession(r.hub, chat("codex"));
  assert.equal(r.session(a).fast, true);
  assert.equal(r.session(b).fast, null);
  r.store.setRuntimeSessionId(a, "thread-a");
  r.store.setRuntimeSessionId(b, "thread-b");
  await configure(r.hub, a, { fast: false });
  assert.equal(r.store.codexSessionFast("thread-a"), false);
  assert.equal(r.store.codexSessionFast("thread-b"), null);
  await configure(r.hub, a, {});
  assert.equal(r.session(a).fast, false, "unrelated changes preserve an explicit standard speed");
  await configure(r.hub, a, { fast: null });
  assert.equal(r.session(a).fast, null);
  // Claude Code takes it too (on an Anthropic key: its driver says fastMode as it starts).
  const [claude] = await newSession(r.hub, { ...chat("claude"), fast: true });
  assert.equal(r.session(claude).fast, true);
  await configure(r.hub, claude, { fast: false });
  assert.equal(r.session(claude).fast, false);
  await r.close();
});

test("Claude TUI is per chat, survives other settings and can be switched back to print", async () => {
  const r = new Rig();
  const [a] = await newSession(r.hub, { ...chat("claude"), tui: true, fast: false });
  const [b] = await newSession(r.hub, chat("claude"));
  assert.equal(r.session(a).tui, true);
  assert.equal(r.session(b).tui, undefined);
  await configure(r.hub, a, { fast: true });
  assert.equal(r.session(a).tui, true);
  await configure(r.hub, a, { tui: false });
  assert.equal(r.session(a).tui, undefined);
  assert.equal(r.session(a).fast, true);
  await r.close();
});

test("Ultrafast is per chat, persists through other changes and legacy Fast clears it", async () => {
  const r = new Rig();
  Object.assign(r.raw.profiles[1], { access: { kind: "subscription" }, models: ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-5.5"] });
  const eligible = r.raw.profiles[1].id;
  r.raw.profiles.push({ ...r.raw.profiles[1], id: "cx-standard", name: "Standard Codex" });
  r.config = hubConfig(r.raw, r.dir);
  r.hub.accounts.setHealth((id) => ({ check: { codexUltrafastModels: id === eligible ? ["gpt-6.2-sol"] : [] } }));
  const [a] = await newSession(r.hub, { ...chat("codex"), model: "gpt-6.2-sol", speed: "ultrafast" });
  const [b] = await newSession(r.hub, { ...chat("codex"), model: "gpt-6.2-sol" });
  r.store.setRuntimeSessionId(a, "thread-ultra");
  r.store.setRuntimeSessionId(b, "thread-default");
  assert.equal(r.session(a).speed, "ultrafast");
  assert.equal(r.session(a).profile, eligible);
  await assert.rejects(newSession(r.hub, { ...chat("codex"), model: "gpt-6.2-sol", profile: "cx-standard", speed: "ultrafast" }), /Ultrafast/);
  assert.equal(r.session(a).fast, true, "old clients still see accelerated speed");
  await configure(r.hub, a, {});
  assert.equal(r.store.codexSessionSpeed("thread-ultra"), "ultrafast");
  assert.equal(r.store.codexSessionSpeed("thread-default"), null);
  r.store.setSessionProfile(b, "cx-standard", false);
  await configure(r.hub, b, { speed: "ultrafast" });
  assert.equal(r.session(b).profile, eligible);
  assert.equal(r.session(b).speed, "ultrafast");
  await configure(r.hub, a, { fast: false });
  assert.equal(r.store.codexSessionSpeed("thread-ultra"), null);
  assert.equal(r.store.codexSessionFast("thread-ultra"), false);
  await configure(r.hub, a, { speed: "ultrafast" });
  await configure(r.hub, a, { speed: "standard" });
  assert.equal(r.session(a).fast, false);
  await configure(r.hub, a, { speed: null });
  assert.equal(r.session(a).fast, null, "null restores the account default");
  await assert.rejects(configure(r.hub, a, { model: "gpt-5.5", speed: "ultrafast" }), /Ultrafast/);
  assert.equal(r.session(a).model, "gpt-6.2-sol", "invalid settings leave the chat intact");
  await assert.rejects(newSession(r.hub, { ...chat("claude"), speed: "ultrafast" }), /Ultrafast/);
  await r.close();
});

/// A machine with one Claude Code session and one Codex session (machine_sessions/tests.rs `machine`).
function machine(root: string, project: string) {
  const roots = { claude: join(root, ".claude/projects"), codex: join(root, ".codex/sessions") };
  const lines = (records: unknown[]) => records.map((r) => `${JSON.stringify(r)}\n`).join("");
  const cwd = project;
  // As Claude Code names a project's directory: every character but a letter or a digit as `-` (C:\a\b is C--a-b).
  const claudeDir = join(roots.claude, cwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(
    join(claudeDir, "11111111-aaaa-bbbb-cccc-000000000001.jsonl"),
    lines([
      { type: "ai-title", aiTitle: "Old name" },
      { type: "user", cwd, isMeta: true, timestamp: "2026-09-01T00:00:00.000Z", message: { content: "meta" } },
      { type: "user", cwd, timestamp: "2026-09-01T00:00:01.000Z", message: { content: "<command-name>/model</command-name>" } },
      { type: "user", cwd, timestamp: "2026-09-01T00:00:02.000Z", message: { content: "fix   the\nbuild" } },
      { type: "assistant", cwd, timestamp: "2026-09-01T00:00:03.000Z", message: { content: [{ type: "thinking", thinking: "hm" }, { type: "text", text: "Looking." }] } },
      { type: "assistant", cwd, timestamp: "2026-09-01T00:00:04.000Z", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } },
      { type: "user", cwd, timestamp: "2026-09-01T00:00:05.000Z", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
      { type: "assistant", cwd, isSidechain: true, timestamp: "2026-09-01T00:00:05.500Z", message: { content: [{ type: "text", text: "a subagent" }] } },
      { type: "assistant", cwd, timestamp: "2026-09-01T00:00:06.000Z", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Fixed." }] } },
      { type: "assistant", cwd, isApiErrorMessage: true, timestamp: "2026-09-01T00:00:06.500Z", message: { content: [{ type: "text", text: "Not logged in · Please run /login" }] } },
      { type: "user", cwd, isCompactSummary: true, timestamp: "2026-09-01T00:00:07.000Z", message: { content: "This session is being continued…" } },
      { type: "user", cwd, timestamp: "2026-09-01T00:00:08.000Z", message: { content: [{ type: "text", text: "thanks" }] } },
      { type: "ai-title", aiTitle: "Fix the build" },
    ]),
  );
  const codexDir = join(roots.codex, "2026/09/02");
  mkdirSync(codexDir, { recursive: true });
  writeFileSync(
    join(codexDir, "rollout-2026-09-02T00-00-00-22222222-aaaa-bbbb-cccc-000000000001.jsonl"),
    lines([
      { type: "session_meta", payload: { id: "22222222-aaaa-bbbb-cccc-000000000001", cwd } },
      { type: "response_item", timestamp: "2026-09-02T00:00:01.000Z", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "add a test" }] } },
      { type: "turn_context", payload: { model: "gpt-5.5" } },
      { type: "response_item", timestamp: "2026-09-02T00:00:03.000Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Added." }] } },
    ]),
  );
  return roots;
}

test("a session the machine kept goes on in a chat, run in its own directory, with what was said in it", async () => {
  const { find } = await import("./reference/machine.ts");
  const { continueMachineSession } = await import("../src/sessions/lifecycle.ts");
  const { readTimeline } = await import("./reference/transcript.ts");
  const r = new Rig();
  const root = join(r.dir, "machine");
  const project = join(root, "app");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "main.rs"), "fn main() {}");
  const roots = machine(root, project);
  const found = find(roots, "claude", "11111111-aaaa-bbbb-cccc-000000000001")!;
  const [key, thread] = await continueMachineSession(r.hub, roots, found, "local");
  const row = r.session(key);
  assert.equal(row.cwd, project);
  assert.equal(row.runtimeSessionId, found.id);
  assert.ok(row.workspace.endsWith("workspace") && !row.workspace.startsWith(project));
  assert.equal(r.store.getThread(thread.id)!.title, "Fix the build");
  const copy = join(r.dir, "transcripts/claude", found.path.slice(roots.claude.length + 1));
  assert.deepEqual(readFileSync(copy), readFileSync(found.path));
  const said = r.said(thread.id);
  // Only a note of where it came from, linking to what was said before: nothing of it is copied into the chat.
  assert.equal(said.length, 1);
  assert.equal(said[0]!.authorKind, "station");
  assert.ok(said[0]!.text.startsWith("继续本机 Claude Code 在"), said[0]!.text);
  const last = readTimeline("claude", found.path).length - 1;
  assert.ok(said[0]!.text.endsWith(`[查看之前的对话](?history=${key}&entry=${last})`), said[0]!.text);
  const kept = r.store.entriesBefore(thread.id, null, 1)[0]!;
  assert.deepEqual(kept.noticeCode, { key: "station.session.continued", args: { runtime: "Claude Code", link: `?history=${key}&entry=${last}`, cwd: project } });
  assert.deepEqual(codeProblems(kept.noticeCode, kept.text!), []);
  await settle();
  assert.equal(r.claude.count(), 0, "what was said before is not handed to the agent again");

  sayIn(r.hub, thread.id, "local", "and the tests");
  await settle();
  const opened = r.claude.last();
  assert.equal(opened.options.resume, found.id);
  assert.equal(opened.options.cwd, project);
  assert.equal(opened.options.instructions, "", "its system prompt is left as it began");
  assert.equal(opened.prompts.length, 1);
  const first = opened.prompts[0]!;
  assert.ok(untimed(first).startsWith("This session began in a terminal and now goes on in still.fail"), first);
  assert.ok(first.includes("<stillfail-instructions>") && first.includes("and the tests"));
  assert.ok(first.includes(`- Project directory: ${project}.`));
  opened.complete();
  await settle();
  sayIn(r.hub, thread.id, "local", "one more");
  await settle();
  assert.ok(!r.claude.last().prompts.at(-1)!.includes("<stillfail-instructions>"), "said once");

  // Going on with it again is the same chat.
  const again = find(roots, "claude", found.id)!;
  assert.equal((await continueMachineSession(r.hub, roots, again, "local"))[0], key);

  // Deleting the chat leaves the project and the machine's transcript alone.
  r.claude.last().complete();
  await settle();
  await deleteSession(r.hub, key);
  assert.ok(existsSync(join(project, "main.rs")));
  assert.ok(existsSync(found.path));
  await r.close();
});

test("a continued session that cannot be resumed is told to read the terminal's own transcript", async () => {
  const { find } = await import("./reference/machine.ts");
  const { continueMachineSession } = await import("../src/sessions/lifecycle.ts");
  const r = new Rig();
  const root = join(r.dir, "machine");
  const project = join(root, "app");
  mkdirSync(project, { recursive: true });
  const roots = machine(root, project);
  r.roots = roots;
  const found = find(roots, "claude", "11111111-aaaa-bbbb-cccc-000000000001")!;
  const [key, thread] = await continueMachineSession(r.hub, roots, found, "local");
  r.claude.unresumable.add(found.id);
  sayIn(r.hub, thread.id, "local", "具体什么问题");
  await settle();
  const opened = r.claude.last();
  assert.equal(opened.options.resume, undefined);
  const first = opened.prompts[0]!;
  // The machine's own transcript, not the station's copy of it.
  assert.ok(first.includes(`what was said there is in ${found.path}`) && !first.includes(join(r.dir, "transcripts")), first);
  assert.ok(first.includes(`session_history with chat ${key}`), first);
  await r.close();
});

// root reads a directory whatever its mode says.
// Windows has no chmod that keeps the owner out.
test("a directory the station may not read is told as that, not left to the agent to fail in", { skip: process.getuid?.() === 0 || process.platform === "win32" }, async () => {
  const { find } = await import("./reference/machine.ts");
  const { continueMachineSession } = await import("../src/sessions/lifecycle.ts");
  const r = new Rig();
  const root = join(r.dir, "machine");
  const project = join(root, "Documents/proj");
  mkdirSync(project, { recursive: true });
  const roots = machine(root, project);
  const found = find(roots, "claude", "11111111-aaaa-bbbb-cccc-000000000001")!;
  // As macOS privacy protection answers a station nobody gave access to: it may stat the directory, not list it.
  chmodSync(project, 0o000);
  try {
    await assert.rejects(continueMachineSession(r.hub, roots, found, "local"), /无权读取目录/);
    assert.equal(r.store.listSessions().length, 0);
    // One continued while it could be read, and read no more later: its turn says why, and no agent is started.
    chmodSync(project, 0o755);
    const [, thread] = await continueMachineSession(r.hub, roots, found, "local");
    chmodSync(project, 0o000);
    sayIn(r.hub, thread.id, "local", "go on");
    await settle();
    assert.equal(r.claude.count(), 0);
    const notice = r.said(thread.id).at(-1)!;
    assert.equal(notice.authorKind, "station");
    assert.ok(notice.text.includes("无权读取目录") && notice.text.includes(project), notice.text);
  } finally {
    chmodSync(project, 0o755);
  }
  await r.close();
});

test("a session whose directory is gone is not continued", async () => {
  const { find } = await import("./reference/machine.ts");
  const { continueMachineSession } = await import("../src/sessions/lifecycle.ts");
  const r = new Rig();
  const root = join(r.dir, "machine");
  const roots = machine(root, join(root, "gone"));
  const found = find(roots, "codex", "22222222-aaaa-bbbb-cccc-000000000001")!;
  await assert.rejects(continueMachineSession(r.hub, roots, found, "local"), /已不存在/);
  assert.equal(r.store.listSessions().length, 0);
  await r.close();
});

test("onBilledFallback fires only on automatic fallback to pay-as-you-go when subscriptions exist", async () => {
  const { newSession } = await import("../src/sessions/lifecycle.ts");
  const r = new Rig();
  const fallbacks: { session: string; runtime: string; profile: string }[] = [];
  r.hub.onBilledFallback = (info) => fallbacks.push({ session: info.session, runtime: info.runtime, profile: info.profile.id });
  const base = r.config.profiles.find((p) => p.runtimes.includes("claude"))!;
  const sub = { ...base, id: "sub", name: "Claude Sub", access: { kind: "subscription" as const }, env: {} };
  const payg = { ...base, id: "payg", name: "OpenRouter", access: { kind: "api-provider" as const, provider: "openrouter" }, env: {} };

  // 1. Pure pay-as-you-go pool (no subscriptions) -> never fires.
  r.config = { ...r.config, profiles: [payg] };
  await newSession(r.hub, { runtime: "claude", createdBy: "ada@x.com" });
  assert.deepEqual(fallbacks, []);

  // 2. Mixed pool where subscription is exhausted -> new session auto-picks payg -> fires.
  r.config = { ...r.config, profiles: [sub, payg] };
  r.hub.accounts.setHealth((id) => (id === "sub" ? { quota: { state: "ok", windows: [{ usedPercent: 100, resetsAt: r.hub.now() + 3_600_000 }] } } : {}));
  const [s1] = await newSession(r.hub, { runtime: "claude", createdBy: "ada@x.com" });
  assert.equal(fallbacks.length, 1);
  assert.deepEqual(fallbacks[0], { session: s1, runtime: "claude", profile: "payg" });

  // 3. Pinned to payg -> never fires.
  await newSession(r.hub, { runtime: "claude", profile: "payg", createdBy: "ada@x.com" });
  assert.equal(fallbacks.length, 1);

  // 4. Session on sub runs out of allowance (spend) -> falls back to payg -> fires.
  r.hub.accounts.setHealth(() => ({}));
  const [s2] = await newSession(r.hub, { runtime: "claude", createdBy: "ada@x.com" });
  assert.equal(r.store.getSession(s2)?.profile, "sub");
  assert.equal(fallbacks.length, 1);
  r.hub.accounts.spend(s2, "sub");
  assert.equal(r.store.getSession(s2)?.profile, "payg");
  assert.equal(fallbacks.length, 2);
  assert.deepEqual(fallbacks[1], { session: s2, runtime: "claude", profile: "payg" });

  // 5. Upgrading back from payg to sub -> does NOT fire.
  r.hub.accounts.resetAllowance("sub");
  r.hub.accounts.runOn(s2);
  assert.equal(r.store.getSession(s2)?.profile, "sub");
  assert.equal(fallbacks.length, 2);
  await r.close();
});

test("the auto-archive leaves the latest conversations of each workspace in the lists, however long they idle", async () => {
  const r = new Rig();
  const day = 86_400_000;
  const session = (key: string, at: number, ws?: string) =>
    r.store.insertSession({ key, connect: "cl", runtime: "claude", profile: "cc", workspace: `/w/${key}`, token: key, createdAt: at, lastActiveAt: at, ...(ws ? { ws } : {}) });
  // In the home workspace: a conversation of two, as lately active as its latest member, then three alone.
  session("conv", 100);
  session("conv-member", 5000);
  r.store.db.prepare("UPDATE sessions SET conv = 'conv' WHERE key = 'conv-member'").run();
  session("third", 3000);
  session("second", 2000);
  session("first", 1000);
  // Shown again by hand, it counts as active from then.
  r.store.db.prepare("UPDATE sessions SET shown_at = 4000 WHERE key = 'first'").run();
  // Alone in another workspace, oldest of all.
  session("elsewhere", 500, "ws-other");
  const now = 10 * day;
  const archived = () => r.store.listSessions().filter((s) => s.archivedAt !== null).map((s) => s.key).sort();
  // Off (0): every one idle long enough goes.
  assert.deepEqual(archiveLookOf(r.store.db, now, day, 0, null, 0).sessions.map((s) => s.row.key).sort(), ["conv", "conv-member", "elsewhere", "first", "second", "third"]);
  // Two kept: the conversation and the one shown again stay, as does the only one of the other workspace.
  assert.deepEqual(archiveLookOf(r.store.db, now, day, 0, null, 2).sessions.map((s) => s.row.key).sort(), ["second", "third"]);
  r.edit((raw) => { raw.autoArchiveKeep = 2; });
  assert.equal(r.hub.config().autoArchiveKeep, 2);
  autoArchive(r.hub, now);
  assert.deepEqual(archived(), ["second", "third"]);
  // The default keeps twenty: nothing more goes.
  r.edit((raw) => { delete raw.autoArchiveKeep; });
  assert.equal(r.hub.config().autoArchiveKeep, 20);
  autoArchive(r.hub, now + day);
  assert.deepEqual(archived(), ["second", "third"]);
  await r.close();
});

test("an Antigravity session falls back to Google Vertex AI only once its subscription is spent, and goes back to a subscription refilled or added", async () => {
  const r = new Rig();
  try {
    r.edit((raw) => {
      raw.profiles = [
        { id: "ag", name: "Antigravity", runtime: "agy", home: "homes/ag", access: { kind: "subscription" }, models: ["gemini-4-neon"] },
        { id: "vx", name: "Google Vertex AI", runtime: "agy", home: "homes/vx", access: { kind: "api-provider", provider: "google-vertex", key: "{}" }, models: ["gemini-4-neon"] },
      ];
    });
    const [key] = await newSession(r.hub, { runtime: "agy", model: "gemini-4-neon", createdBy: "local" });
    assert.equal(r.session(key).profile, "ag", "the subscription first");

    // Its allowance spent: Vertex, billed per use.
    assert.ok(r.hub.accounts.spend(key, "ag") !== null);
    assert.equal(r.session(key).profile, "vx");
    assert.equal(r.hub.accounts.runOn(key).id, "vx", "stays while no subscription can");

    // Refilled: back on the next turn, without waiting for `cheapToLeave`.
    r.hub.accounts.resetAllowance("ag");
    assert.equal(
      r.hub.accounts.canAuthRetry(key, "vx", ["vx"]),
      true,
      "billed-per-use second auth failure still allows reopen back to refilled subscription",
    );
    assert.equal(r.hub.accounts.runOn(key).id, "ag");
    assert.equal(r.session(key).profile, "ag");

    // Spent again, then another subscription added while the first is still spent: it goes there.
    assert.ok(r.hub.accounts.spend(key, "ag") !== null);
    assert.equal(r.session(key).profile, "vx");
    r.edit((raw) => {
      raw.profiles.push({ id: "ag2", name: "Antigravity 2", runtime: "agy", home: "homes/ag2", access: { kind: "subscription" }, models: ["gemini-4-neon"] });
    });
    assert.equal(r.hub.accounts.runOn(key).id, "ag2");
    assert.equal(r.session(key).profile, "ag2");
  } finally {
    await r.close();
  }
});

test("a session another runtime's API provider took on when its subscriptions ran out goes back to a subscription refilled or added, not to a crowded capped one", async () => {
  const r = new Rig();
  try {
    r.edit((raw) => {
      raw.profiles = [
        { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "subscription" }, models: ["gemini-4-argon"] },
        { id: "vx", name: "Google Vertex AI", runtime: "agy", home: "homes/vx", access: { kind: "api-provider", provider: "google-vertex", key: "{}" }, models: ["gemini-4-argon"] },
      ];
    });
    // Health set once: its account keys stay those a spent mark is kept under (accounts.ts `healthOf`).
    const now = r.hub.now();
    let fiveHours = 95;
    r.hub.accounts.setHealth((id) => ({
      account: id,
      check: { state: "ok" },
      quota: id === "cc2"
        ? { state: "ok", checkedAt: now, windows: [{ label: "5 小时", usedPercent: fiveHours, resetsAt: now + 3_600_000, minutes: 300 }, { label: "每周", usedPercent: 10, resetsAt: now + 3 * 86_400_000, minutes: 10_080 }] }
        : null,
    }));
    const [key] = await newSession(r.hub, { runtime: "claude", model: "gemini-4-argon", createdBy: "local" });
    assert.equal(r.session(key).profile, "cc");

    // Claude Code's only subscription spent: Vertex on Antigravity takes it on.
    assert.ok(r.hub.accounts.spend(key, "cc") !== null);
    assert.deepEqual([r.session(key).runtime, r.session(key).profile], ["agy", "vx"]);
    assert.equal(r.hub.accounts.runOn(key, false, false, true).id, "vx", "stays while no subscription can");

    // Refilled: back to Claude Code before the next turn.
    r.hub.accounts.resetAllowance("cc");
    assert.equal(r.hub.accounts.runOn(key, false, false, true).id, "cc");
    assert.deepEqual([r.session(key).runtime, r.session(key).profile, r.session(key).model], ["claude", "cc", "gemini-4-argon"]);

    // Spent again, then a capped subscription added whose five hours are crowded: it stays on Vertex.
    assert.ok(r.hub.accounts.spend(key, "cc") !== null);
    assert.deepEqual([r.session(key).runtime, r.session(key).profile], ["agy", "vx"]);
    r.edit((raw) => {
      raw.profiles.push({ id: "cc2", name: "Claude 2", runtime: "claude", home: "homes/cc2", access: { kind: "subscription" }, models: ["gemini-4-argon"], maxConcurrentSessions: 2 });
    });
    assert.equal(r.hub.accounts.runOn(key, false, false, true).id, "vx", "a crowded capped subscription does not take it");
    assert.equal(r.session(key).runtime, "agy");

    // Its five hours no longer crowded: back to Claude Code on it.
    fiveHours = 10;
    assert.equal(r.hub.accounts.runOn(key, false, false, true).id, "cc2");
    assert.deepEqual([r.session(key).runtime, r.session(key).profile], ["claude", "cc2"]);
  } finally {
    await r.close();
  }
});

test("cross-runtime return off a billed-per-use fallback skips near-exhausted subscriptions, and spent stays held on a 99% poll", async () => {
  const time = testClock();
  const r = new Rig({ clock: time.clock });
  try {
    r.edit((raw) => {
      raw.profiles = [
        { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "subscription" }, models: ["gemini-4-argon"] },
        { id: "cc2", name: "Claude 2", runtime: "claude", home: "homes/cc2", access: { kind: "subscription" }, models: ["gemini-4-argon"] },
        { id: "vx", name: "Google Vertex AI", runtime: "agy", home: "homes/vx", access: { kind: "api-provider", provider: "google-vertex", key: "{}" }, models: ["gemini-4-argon"] },
      ];
    });
    const now = () => time.clock.currentTimeMillisUnsafe();
    const weekReset = now() + 3 * 86_400_000;
    let ccChecked = now() - 1000;
    let ccWeek = 99;
    let cc2Week = 100;
    r.hub.accounts.setHealth((id) => ({
      account: id,
      check: { state: "ok" },
      quota:
        id === "cc"
          ? { state: "ok", checkedAt: ccChecked, windows: [{ label: "每周", usedPercent: ccWeek, resetsAt: weekReset, minutes: 10_080 }] }
          : id === "cc2"
            ? { state: "ok", checkedAt: ccChecked, windows: [{ label: "每周", usedPercent: cc2Week, resetsAt: weekReset, minutes: 10_080 }] }
            : { state: "unsupported", windows: [], checkedAt: ccChecked },
    }));
    const [key] = await newSession(r.hub, { runtime: "claude", model: "gemini-4-argon", createdBy: "local" });
    assert.equal(r.session(key).profile, "cc");

    // cc at 99% hits its limit -> cross-runtime fallback to Vertex.
    assert.ok(r.hub.accounts.spend(key, "cc") !== null);
    assert.deepEqual([r.session(key).runtime, r.session(key).profile], ["agy", "vx"]);

    // Newer poll still shows cc at 99% (spent stays held) and cc2 drips to 98% (too full to pull off Vertex).
    await time.adjust(5 * 60_000);
    ccChecked = now();
    ccWeek = 99;
    cc2Week = 98;
    assert.equal(r.hub.accounts.healthOf("cc").spent, true, "99% poll does not clear spent");
    assert.equal(r.hub.accounts.runOn(key, false, false, true).id, "vx", "98% cross-runtime subscription does not pull off Vertex");

    // Once cc2 has >= 5% headroom (95%), cross-runtime return moves back to Claude Code.
    cc2Week = 95;
    assert.equal(r.hub.accounts.runOn(key, false, false, true).id, "cc2");
    assert.deepEqual([r.session(key).runtime, r.session(key).profile], ["claude", "cc2"]);
  } finally {
    await r.close();
  }
});

test("a session's process opens with its person's memory: a still.fail starter's email, a platform starter's as the platform says it, none when it fails", async () => {
  const r = new Rig();
  const linked: [string, string][] = [];
  r.hub.skillsLinker = async (row, person) => (linked.push([row.key, person]), "");
  // A still.fail chat: its starter's email, no platform asked.
  let asked = 0;
  (r.chat as any).userEmail = async (user: string) => (asked++, user === "U1" ? "Lead@X.com" : null);
  const [web, thread] = await newSession(r.hub, { runtime: "claude", createdBy: "Ada@X.com" });
  sayIn(r.hub, thread.id, "Ada@X.com", "hi");
  await settle();
  assert.deepEqual(linked.filter(([k]) => k === web).map(([, p]) => p), ["ada@x.com"]);
  assert.ok(r.claude.last().options.instructions!.includes("skills/people/ada@x.com.md"));
  assert.equal(asked, 0);
  // A Slack thread's: what Slack says its starter's email is, asked once for the opening.
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  const slack = sessionKey("cl", "C1", m.threadTs);
  assert.match(r.store.getSession(slack)!.createdBy!, /^slack:cl:U1$/);
  assert.deepEqual(linked.filter(([k]) => k === slack).map(([, p]) => p), ["lead@x.com"]);
  assert.ok(r.claude.last().options.instructions!.includes("skills/people/lead@x.com.md"));
  assert.equal(asked, 1);
  // The platform failing: nobody's, and the session opens all the same.
  (r.chat as any).userEmail = async () => {
    throw new Error("users.info failed");
  };
  const n = say("<@UBOT> and the docs", { user: "U2", threadTs: "1700.000900", ts: "1700.000900" });
  await r.accept(n);
  await settle();
  const failed = sessionKey("cl", "C1", n.threadTs);
  assert.deepEqual(linked.filter(([k]) => k === failed).map(([, p]) => p), [""]);
  assert.ok(r.claude.last().options.instructions!.includes("skills/people/<person-tag>.md"));
  assert.equal(r.claude.last().prompts.length, 1, "opened and prompted");
  await r.close();
});

test("a platform that says no email of a starter is not asked again for minutes, and one ask serves every caller meanwhile", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const { STARTER_EMAIL_MISS_TTL_MS } = await import("../src/sessions/hub.ts");
  const r = new Rig();
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const starter = r.hub.deps.starterEmail!;
  let asked = 0;
  let answer: () => Promise<string | null> = async () => null;
  (r.chat as any).userEmail = () => (asked++, answer());
  // None said: kept as none, not asked again until it is past.
  assert.equal(await starter(key), null);
  assert.equal(await starter(key), null);
  assert.equal(asked, 1, "a miss is kept");
  t.mock.timers.tick(STARTER_EMAIL_MISS_TTL_MS + 1);
  // An error: none, kept the same way.
  answer = async () => {
    throw new Error("missing_scope");
  };
  assert.equal(await starter(key), null);
  assert.equal(await starter(key), null);
  assert.equal(asked, 2);
  t.mock.timers.tick(STARTER_EMAIL_MISS_TTL_MS + 1);
  // No answer: none after STARTER_EMAIL_MS, every caller meanwhile sharing the one ask, then kept as a miss.
  let looked = () => {};
  const asking = new Promise<void>((go) => (looked = go));
  answer = () => (looked(), new Promise(() => {}));
  const waits = [starter(key), starter(key), starter(key)];
  await asking;
  await new Promise((go) => setImmediate(go));
  t.mock.timers.tick(3_001);
  assert.deepEqual(await Promise.all(waits), [null, null, null]);
  assert.equal(asked, 3, "asked once for the three");
  assert.equal(await starter(key), null);
  assert.equal(asked, 3);
  t.mock.timers.tick(STARTER_EMAIL_MISS_TTL_MS + 1);
  // Said at last: kept for good.
  answer = async () => "Lead@X.com";
  const both = await Promise.all([starter(key), starter(key)]);
  assert.deepEqual(both, ["Lead@X.com", "Lead@X.com"]);
  assert.equal(asked, 4);
  t.mock.timers.tick(STARTER_EMAIL_MISS_TTL_MS * 10);
  assert.equal(await starter(key), "Lead@X.com");
  assert.equal(asked, 4);
  await r.close();
});

test("a session whose platform said none of its starter opens again without waiting on it", async () => {
  const r = new Rig();
  const linked: string[] = [];
  r.hub.skillsLinker = async (_row, person) => (linked.push(person), "");
  let asked = 0;
  (r.chat as any).userEmail = async () => (asked++, null);
  const m = message();
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  assert.equal(asked, 1);
  // Its process gone (evicted) and opened anew by its next message: the miss is kept.
  await r.call(key, "chat_state", { kind: "all_done", done: "测试任务已完成，没有剩余工作" });
  r.claude.last().complete();
  await settle();
  await r.hub.evictAllIdle();
  await settle();
  await r.accept(reply(m, "9999.1", "<@UBOT> again", { addressed: true }));
  await settle();
  assert.equal(r.claude.count(), 2, "opened anew");
  assert.equal(asked, 1, "not asked again");
  assert.deepEqual(linked, ["", ""]);
  await r.close();
});

test("sessions taken up from a handover read only emails known here: none asked of a platform", async () => {
  const first = new Rig();
  const a = message({ user: "U1", threadTs: "1700.000100", ts: "1700.000100" });
  const b = message({ user: "U2", threadTs: "1700.000200", ts: "1700.000200" });
  await first.accept(a);
  await first.accept(b);
  const [web, thread] = await newSession(first.hub, { runtime: "claude", createdBy: "Ada@X.com" });
  sayIn(first.hub, thread.id, "Ada@X.com", "hi");
  await settle();
  const [ka, kb] = [sessionKey("cl", "C1", a.threadTs), sessionKey("cl", "C1", b.threadTs)];
  const handed = await first.hub.handOver();
  assert.equal(handed.sessions.length, 3);
  const claude = new FakeDriver("claude");
  const hub = first.newHub({ chats: (id) => (id === "cl" ? first.chat : undefined), drivers: [claude, new FakeDriver("codex")], internal: false });
  const linked = new Map<string, string>();
  hub.skillsLinker = async (row, person) => (linked.set(row.key, person), "");
  let asked = 0;
  (first.chat as any).userEmail = async (user: string) => (asked++, user === "U1" ? "Lead@X.com" : "other@x.com");
  // What this station already heard of U1 (a wake asked for it): known; U2's never asked yet.
  assert.equal(await hub.deps.starterEmail!(ka), "Lead@X.com");
  assert.equal(asked, 1);
  await hub.takeUp();
  await settle();
  assert.equal(asked, 1, "taking up asks no platform");
  assert.deepEqual(Object.fromEntries(linked), { [ka]: "lead@x.com", [kb]: "", [web]: "ada@x.com" });
  const opened = new Map(claude.sessions.map((s) => [s.options.key, s.options.instructions ?? ""]));
  assert.ok(opened.get(ka)!.includes("skills/people/lead@x.com.md"));
  assert.ok(opened.get(kb)!.includes("skills/people/<person-tag>.md"));
  assert.ok(opened.get(web)!.includes("skills/people/ada@x.com.md"));
  await hub.shutdown();
  await first.close();
});

test("taken in place, written out for the notes, continued from a terminal and cleared: each with its person", async () => {
  const { find } = await import("./reference/machine.ts");
  const { continueMachineSession } = await import("../src/sessions/lifecycle.ts");
  const r = new Rig();
  r.edit(withModels("sonnet", "haiku"));
  const linked: string[] = [];
  r.hub.skillsLinker = async (_row, person) => (linked.push(person), "");
  (r.chat as any).userEmail = async () => "Lead@X.com";
  const m = say("<@UBOT> fix the build");
  await r.accept(m);
  await settle();
  const key = sessionKey("cl", "C1", m.threadTs);
  const same = r.claude.last();
  await r.call(key, "chat_post", { to: `C1/${m.threadTs}`, text: "built", kind: "final" });
  same.complete();
  await settle();
  // Retuned in place.
  linked.length = 0;
  await configure(r.hub, key, { model: "haiku", effort: "low" });
  await settle();
  assert.deepEqual(same.retuned.at(-1), ["haiku", "low"]);
  assert.deepEqual(linked, ["lead@x.com"]);
  // Today's instructions written out for a session told of changes since.
  linked.length = 0;
  r.store.setToldNotes(key, 0);
  await r.accept(reply(m, "9999.1", "<@UBOT> 还有一件", { addressed: true }));
  await r.quiet();
  const full = join(r.session(key).workspace, ".stillfail-instructions.md");
  assert.ok(readFileSync(full, "utf8").includes("skills/people/lead@x.com.md"));
  assert.deepEqual(linked, ["lead@x.com"]);

  // Continued from a terminal by a person of still.fail: told today's instructions with its first turn, then cleared.
  const root = join(r.dir, "machine");
  const project = join(root, "app");
  mkdirSync(project, { recursive: true });
  const roots = machine(root, project);
  const found = find(roots, "claude", "11111111-aaaa-bbbb-cccc-000000000001")!;
  const [kept, thread] = await continueMachineSession(r.hub, roots, found, "Ada@X.com");
  sayIn(r.hub, thread.id, "Ada@X.com", "and the tests");
  await settle();
  const opened = r.claude.last();
  assert.ok(opened.prompts[0]!.includes("<stillfail-instructions>"));
  assert.ok(opened.prompts[0]!.includes("skills/people/ada@x.com.md"), opened.prompts[0]);
  await r.call(kept, "chat_state", { kind: "all_done", done: "测试任务已完成，没有剩余工作" });
  opened.complete();
  await settle();
  assert.equal(await r.hub.clear(kept), null);
  await settle();
  sayIn(r.hub, thread.id, "Ada@X.com", "afresh");
  await settle();
  const fresh = r.claude.last();
  assert.notEqual(fresh, opened);
  assert.ok(fresh.options.instructions!.includes(`- Project directory: ${project}.`), "a cleared one is given still.fail's instructions");
  assert.ok(fresh.options.instructions!.includes("skills/people/ada@x.com.md"));
  await r.close();
});

test("a session taken across to another runtime while opening keeps that runtime across mirrors and station handover", async () => {
  const model = "gemini-4-argon";
  const first = new Rig();
  const agy = new FakeDriver("agy");
  await first.hub.shutdown();
  first.edit((raw) => {
    raw.profiles = [
      { id: "cc", runtime: "claude", home: "homes/cc", models: [model], access: { kind: "api-provider", provider: "openrouter", key: "or-key" } },
      { id: "ag", runtime: "agy", home: "homes/ag", models: [model], access: { kind: "subscription" } },
    ];
    raw.connects.find((c: any) => c.id === "cl").bind = { runtime: "claude", model };
  });
  let enteredOpen: () => void = () => {};
  let releaseOpen: () => void = () => {};
  const waitEntered = new Promise<void>((r) => { enteredOpen = r; });
  agy.openGate = () => {
    enteredOpen();
    return new Promise<void>((r) => { releaseOpen = r; });
  };
  first.hub = first.newHub({ chats: (id) => (id === "cl" ? first.chat : undefined), drivers: [first.claude, first.codex, agy] });

  // Creating the chat with `warm(key)` (as `POST /chats` does when `clientKey` is sent) runs `acquireRunOn`, moving it
  // from billed-per-use `claude` (`cc`) to paid `agy` (`ag`) and firing `runChanged` while `agy.open` is starting.
  const [key, thread] = await newSession(first.hub, { runtime: "claude", model, createdBy: "Ada@X.com" });
  void first.hub.warm(key);
  await waitEntered;
  assert.equal(first.session(key).runtime, "agy");
  assert.equal(first.hub.actors.get(key)!.runtime, "agy");

  // A message arrives while `agy.open` is still in flight, queueing actor work and mirror updates before `open` returns.
  sayIn(first.hub, thread.id, "Ada@X.com", "check dual-track progress");
  await new Promise((r) => setImmediate(r));
  assert.equal(first.hub.actors.get(key)!.runtime, "agy", "in-flight open runtime is not overwritten by stale mirrors");

  agy.openGate = undefined;
  releaseOpen();
  await settle();

  assert.equal(first.claude.count(), 0);
  assert.equal(agy.count(), 1);
  const old = agy.last();
  assert.equal(old.prompts.length, 1);
  assert.equal(first.hub.actors.get(key)!.runtime, "agy");

  // Station hot-update handover while the switched `agy` turn is running: must snapshot and adopt under `agy`, not `claude`.
  const handed = await first.hub.handOver();
  const snap = handed.sessions.find((s) => s.key === key)!;
  assert.equal(snap.runtime, "agy");
  assert.ok(snap.turn !== null);

  const nextClaude = new FakeDriver("claude");
  const nextAgy = new FakeDriver("agy");
  const hub = first.newHub({
    chats: (id) => (id === "cl" ? first.chat : undefined),
    drivers: [nextClaude, new FakeDriver("codex"), nextAgy],
  });
  await hub.takeUp();
  hub.recover();
  await settle();

  assert.equal(nextClaude.count(), 0, "must not adopt agy runner with ClaudeDriver");
  assert.equal(nextAgy.count(), 1, "adopted with AgyDriver");
  const taken = nextAgy.last();
  assert.equal(taken.sessionId, old.sessionId);

  // Completing the turn on AgyDriver ends the turn cleanly and accepts subsequent messages.
  const tools = await import("../src/tools/chat.ts");
  const chatState = tools.chatTools(hub).find((t) => t.name === "chat_state")!;
  await chatState.run(key, { kind: "all_done", done: "dual-track report delivered" });
  taken.complete();
  await settle();
  assert.equal(first.store.lastTurn(key)!.outcome, "completed");
  assert.equal(first.store.getSession(key)!.running, false);

  await hub.shutdown();
  await first.close();
});

test("initial account fallback before any runtime process opens stays silent; mid-conversation switch still posts 已切换账号", async () => {
  const r = new Rig();
  try {
    r.edit((raw) => {
      raw.profiles[0].name = "first@example.com";
      raw.profiles[0].models = ["opus"];
      raw.profiles.push(
        { ...raw.profiles[0], id: "cc2", name: "second@example.com", home: "homes/cc2" },
        { ...raw.profiles[0], id: "cc3", name: "third@example.com", home: "homes/cc3" },
      );
    });
    const [key, thread] = await newSession(r.hub, { runtime: "claude", model: "opus", createdBy: "alice@example.com" });
    const picked = r.session(key).profile;
    const others = ["cc", "cc2", "cc3"].filter((id) => id !== picked);
    const [fallback, third] = others as [string, string];

    // Before the first turn ever opens a runtime process, the pre-picked account becomes unavailable (e.g. warm lend failed).
    r.hub.accounts.setHealth((id) => (id === picked ? { check: { state: "failed", detail: "host offline" } } : id === third ? { check: { state: "ok" }, quota: { state: "ok", windows: [{ name: "5h", usedPercent: 90, resetsAt: Date.now() + 3600_000 }] } } : { check: { state: "ok" }, quota: { state: "ok", windows: [{ name: "5h", usedPercent: 10, resetsAt: Date.now() + 3600_000 }] } }));

    sayIn(r.hub, thread.id, "alice@example.com", "hello on first turn");
    await settle();

    assert.equal(r.session(key).profile, fallback);
    assert.equal(r.claude.count(), 1);
    const firstOpen = r.claude.last();
    assert.equal(firstOpen.options.profile.id, fallback);
    const entriesAfterOpen = r.store.entriesAfter(thread.id, 0);
    assert.deepEqual(
      entriesAfterOpen.filter((e) => e.authorKind === "station" && (e.text ?? "").startsWith("已切换账号：")),
      [],
      "initial account fallback before first process open must not post 已切换账号",
    );

    // Once a runtime process has opened, a mid-conversation switch still posts 已切换账号.
    firstOpen.end({ kind: "failed", reason: "rate_limit", message: "usage limit reached" });
    await settle();
    assert.equal(r.session(key).profile, third);
    const notices = r.store.entriesAfter(thread.id, 0).filter((e) => e.authorKind === "station" && (e.text ?? "").startsWith("已切换账号："));
    assert.equal(notices.length, 1);
    const noticeText = notices[0]!.text ?? "";
    assert.ok(noticeText.includes("→"), noticeText);
  } finally {
    await r.close();
  }
});
