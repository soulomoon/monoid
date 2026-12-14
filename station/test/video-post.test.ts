// Real chat writes, reader projection and poster GET, with deterministic replacements for the media tools.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { film } from "./media-bytes.ts";
import { Admin } from "../src/api/admin.ts";
import { keepPosters, poster, posterPath } from "../src/drive/posters.ts";
import { Readers } from "../src/read/pool.ts";
import { wall } from "../src/ops/fibers.ts";
import { newSession, say } from "../src/sessions/lifecycle.ts";
import type { Attachment } from "../src/store/rows.ts";
import { given, Rig, settle } from "./hub-fakes.ts";
import { fixture, machine } from "./poster-machine.ts";

const skip = process.platform === "win32" && "fake media tools are shell scripts";
const hash = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/thumbs/golden.json"), "utf8"))["photo-small.jpg"].thumbhash;
const viewer = { sub: "u", email: "lin@example.com", name: "Lin", role: "member", workspace: "ws", device: "d" };

function media() {
  const m = machine();
  writeFileSync(join(m.bin, "ffprobe"), `#!/bin/sh
echo '{"streams":[{"width":854,"height":480,"nb_frames":"300"}],"format":{"duration":"10.250"}}'
`, { mode: 0o755 });
  return m;
}

test("a held chat_post makes the linked and attached videos' previews once, only on send", { skip }, async () => {
  const r = new Rig();
  const m = media();
  const readers = new Readers(r.dir, 1);
  try {
    const [key, thread] = await newSession(r.hub, { runtime: "claude", createdBy: viewer.email });
    const to = `CHAT/${thread.threadTs}`;
    say(r.hub, thread.id, viewer.email, "show me");
    await settle();
    const agent = r.claude.last();
    agent.unsteerable = true;
    const root = r.session(key).workspace;
    const clip = film(1920, 1080, { ms: 12_500, frames: 375 });
    writeFileSync(join(root, "wide.mp4"), clip);
    writeFileSync(join(root, "other.webm"), "webm");
    writeFileSync(join(root, "notes.txt"), "notes");
    say(r.hub, thread.id, viewer.email, "both");
    const held = await r.call(key, "chat_post", { to, text: "[other](other.webm)", files: ["wide.mp4", "notes.txt"] });
    assert.match(held, /Held as/);
    assert.equal(m.runs(), 0);
    agent.complete();
    await settle();
    await r.call(key, "chat_post", { to, send: held.match(/Held as (held-\d+)/)![1] });
    const message = r.said(thread.id).at(-1)!;
    const page = JSON.parse(await readers.read("entries", { thread: thread.id, params: [] }, "en"));
    const files: Attachment[] = page.entries.find((e: { n: number }) => e.n === message.n).attachments;
    assert.deepEqual(files, message.attachments);
    assert.deepEqual(files.map((f) => [f.name, f.width, f.height, f.duration, f.frames, f.thumbhash]), [
      ["wide.mp4", 1920, 1080, 12_500, 375, hash],
      ["notes.txt", undefined, undefined, undefined, undefined, undefined],
      ["other.webm", 854, 480, 10_250, 300, hash],
    ]);
    assert.deepEqual(readFileSync(files[0].path), Buffer.from(clip));
    assert.equal(m.runs(), 2);
    const admin = new Admin(readers, { store: r.store, agents: { hub: r.hub } as any });
    for (const f of [files[0], files[2]]) {
      assert.deepEqual(readFileSync(posterPath(f.path, join(r.dir, "thumbs"))), readFileSync(fixture));
      const a = await admin.handle({ method: "GET", path: `/sessions/${encodeURIComponent(key)}/poster`, query: [["name", basename(f.path)]], headers: {}, body: Buffer.alloc(0), viewer, lang: "en" });
      assert.equal(a.status, 200);
      assert.deepEqual(a.body, readFileSync(fixture));
    }
    assert.equal(m.runs(), 2);
  } finally {
    readers.close();
    m.close();
    await r.close();
  }
});

test("a member's uploaded video keeps its dimensions and gains duration and a preview", { skip }, async () => {
  const r = new Rig();
  const m = media();
  const readers = new Readers(r.dir, 1);
  try {
    const [key, thread] = await newSession(r.hub, { runtime: "claude", createdBy: viewer.email });
    const dir = join(r.session(key).workspace, "uploads");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "tall.mkv");
    writeFileSync(path, "mkv");
    const admin = new Admin(readers, { store: r.store, agents: { hub: r.hub } as any });
    const body = Buffer.from(JSON.stringify({ attachments: [{ path, name: basename(path), width: 720, height: 1280 }] }));
    const a = await admin.handle({ method: "POST", path: `/threads/${thread.id}/messages`, query: [], headers: {}, body, viewer, lang: "en" });
    assert.equal(a.status, 200, String(a.body));
    const [f] = r.said(thread.id).at(-1)!.attachments;
    assert.deepEqual([f.width, f.height, f.duration, f.frames, f.thumbhash], [720, 1280, 10_250, 300, hash]);
    assert.equal(m.runs(), 1);
  } finally {
    await settle();
    readers.close();
    m.close();
    await r.close();
  }
});

test("a message's expired preview budget leaves every attachment available for later", { skip }, async (t) => {
  const m = media();
  try {
    const files = Array.from({ length: 6 }, () => ({ name: "film.mp4", path: m.video, size: 1 }));
    let now = 0;
    t.mock.method(wall, "mono", () => now);
    const pending = keepPosters(files, m.thumbs);
    // Move past the one deadline during the first async file reads.
    now = 2001;
    assert.deepEqual(await pending, files);
    assert.equal(m.runs(), 0);
    const [retried] = await keepPosters(files.slice(0, 1), m.thumbs);
    assert.equal(retried.thumbhash, hash);
    assert.equal(m.runs(), 1);
  } finally {
    m.close();
  }
});

test("an unreadable poster and absent tools do not drop the video or change its facts", { skip }, async () => {
  const m = machine();
  try {
    const clip = { name: "film.mp4", path: m.video, size: 1, width: 640, height: 360, duration: 1000 };
    writeFileSync(join(m.bin, "ffmpeg"), '#!/bin/sh\nfor last; do :; done\nprintf broken > "$last"\n');
    assert.deepEqual(await keepPosters([clip], m.thumbs), [clip]);
    assert.equal(existsSync(posterPath(m.video, m.thumbs)), false);
    process.env.PATH = join(m.dir, "none");
    assert.deepEqual(await keepPosters([clip], join(m.dir, "empty")), [clip]);
  } finally {
    m.close();
  }
});

test("the uploaded path decides whether to make a poster, even when the display name differs", { skip }, async () => {
  const m = media();
  try {
    const path = join(m.dir, "text.txt");
    writeFileSync(path, "notes");
    const other = { path, name: "film.mp4", size: 5 };
    const [video, text] = await keepPosters([{ name: "film", path: m.video, size: 1 }, other], m.thumbs);
    assert.equal(video.thumbhash, hash);
    assert.deepEqual(text, other);
    assert.equal(m.runs(), 1);
  } finally {
    m.close();
  }
});

test("a long GET cannot hold up a post of the same file", { skip }, async (t) => {
  const m = media();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const mkdtemp = fs.mkdtemp;
  const hold = t.mock.method(fs, "mkdtemp", async (prefix: string) => {
    entered.resolve();
    await resume.promise;
    return mkdtemp(prefix);
  });
  syncBuiltinESMExports();
  const get = poster(m.video, m.thumbs);
  try {
    await given(entered.promise, "GET started");
    const clip = { name: "film.mp4", path: m.video, size: 1 };
    assert.deepEqual(await given(keepPosters([clip], m.thumbs), "post before GET"), [clip]);
  } finally {
    hold.mock.restore();
    syncBuiltinESMExports();
    resume.resolve();
    await get;
    m.close();
  }
});

test("two one-video posts can hash together, a third skips, and a late hash cannot change a sent message", { skip }, async (t) => {
  const m = machine();
  const late = Promise.withResolvers<{ hash: string; width: number; height: number }>();
  const deadlines: (() => void)[] = [];
  t.mock.method(wall, "after", (ms: number, fire: () => void) => {
    assert.equal(ms, 2000);
    deadlines.push(fire);
    return () => {};
  });
  try {
    const files = ["a", "b", "c"].map((n) => ({ name: n, path: join(m.dir, n + ".mp4"), size: 1, width: 720, height: 1280, duration: 1000 }));
    mkdirSync(m.thumbs);
    for (const f of files) {
      copyFileSync(m.video, f.path);
      copyFileSync(fixture, posterPath(f.path, m.thumbs));
    }
    let calls = 0;
    const codecs = { thumbnail: async () => null, thumbhash: () => { calls++; return late.promise; } };
    const a = keepPosters([files[0]], m.thumbs, codecs);
    const b = keepPosters([files[1]], m.thumbs, codecs);
    await settle();
    assert.equal(calls, 2);
    assert.deepEqual(await given(keepPosters([files[2]], m.thumbs, codecs), "post at capacity"), [files[2]]);
    assert.equal(calls, 2);
    deadlines[0]();
    const sent = await a;
    late.resolve({ hash, width: 60, height: 40 });
    const [done] = await b;
    assert.deepEqual(done, { ...files[1], thumbhash: hash });
    assert.deepEqual(sent, [files[0]]);
    assert.deepEqual(await keepPosters([files[2]], m.thumbs, null), [files[2]]);
    assert.equal(await poster(files[2].path, m.thumbs), posterPath(files[2].path, m.thumbs));
    assert.equal(m.runs(), 0);
  } finally {
    late.resolve({ hash, width: 60, height: 40 });
    m.close();
  }
});

test("a slow WebM decoder uses only the time left after probing and keeps the video's facts", { skip }, async (t) => {
  const media = machine();
  const clip = { name: "slow.webm", path: join(media.dir, "slow.webm"), size: 1 };
  copyFileSync(media.video, clip.path);
  let now = 0;
  const calls: [string, number][] = [];
  t.mock.method(wall, "mono", () => now);
  const run = t.mock.method(childProcess, "execFile", (tool: string, _args: string[], opts: { timeout: number }, done: (err: Error | null, stdout: string) => void) => {
    calls.push([tool, opts.timeout]);
    if (tool === "ffprobe") {
      now += 125;
      return done(null, '{"streams":[{"width":854,"height":480}],"format":{"duration":"10.250"}}');
    }
    now += opts.timeout;
    done(new Error("timeout"), "");
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(await keepPosters([clip], media.thumbs), [{ ...clip, width: 854, height: 480, duration: 10_250 }]);
    assert.deepEqual(calls, [["ffprobe", 500], ["ffmpeg", 1875]]);
  } finally {
    run.mock.restore();
    syncBuiltinESMExports();
    media.close();
  }
});

test("a slow first clip leaves time to preview the rest of the batch", { skip }, async (t) => {
  const m = machine();
  const clips = ["slow", "fast", "last"].map((name) => ({ name, path: join(m.dir, name + ".mp4"), size: 1, width: 720, height: 1280, duration: 1000 }));
  for (const f of clips) copyFileSync(m.video, f.path);
  const limits = new Map<string, number>();
  t.mock.method(wall, "mono", () => 0);
  const tools: string[] = [];
  const run = t.mock.method(childProcess, "execFile", (tool: string, args: string[], opts: { timeout: number }, done: (err: Error | null, stdout: string) => void) => {
    tools.push(tool);
    const input = args[args.indexOf("-i") + 1];
    limits.set(input, opts.timeout);
    if (input === clips[0].path) return done(new Error("timeout"), "");
    copyFileSync(fixture, args.at(-1)!);
    done(null, "");
  });
  syncBuiltinESMExports();
  try {
    const kept = await keepPosters(clips, m.thumbs);
    assert.deepEqual(tools, ["ffmpeg", "ffmpeg", "ffmpeg"]);
    assert.equal(limits.get(clips[0].path), 1000);
    assert.deepEqual(kept.map((f) => f.thumbhash), [undefined, hash, hash]);
  } finally {
    run.mock.restore();
    syncBuiltinESMExports();
    m.close();
  }
});
