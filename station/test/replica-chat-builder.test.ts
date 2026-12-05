// One chat read from a copy (`--builder replica-chat`, replica/chat.ts) by `stillfail-pion`: the program's line held to
// fixed expectations (multi-byte texts cut at a character's end, older entries left out past CHAT_BYTES, `earlier`
// counted, sessions that left ordered last, a chat the copy does not hold, a copy that is none, a `--thread` that is no
// number), the station's reading of it the same as the line, each removing its scratch fold; `readChatSoon` spawning
// the station's program with its exact arguments; and each reading counted (ops, errors, time). Skips when no Pion
// binary was given here.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { pionBinary, readerBinary, resetReaderSelectionStateForTest } from "../src/read/mb-reader.ts";
import { readerTelemetry } from "../src/read/reader-telemetry.ts";
import { CHAT_BYTES, CHAT_ENTRIES, CHAT_READ_TIMEOUT, CHAT_SESSIONS, CHAT_TEXT, readChatSoon } from "../src/replica/chat.ts";
import { nothingTold } from "../src/replica/export.ts";
import { Store } from "../src/store/store.ts";
import { InlineRunner } from "./reference/replica-work.ts";
import { HOME, ORIGIN, attach, chat, dataDir } from "./replica-fakes.ts";
import { pinnedPion } from "./pion-pinned.ts";

type Json = any;
const cleanup: string[] = [];
after(() => {
  for (const d of cleanup) rmSync(d, { recursive: true, force: true });
});

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

function binary(t: { skip: (msg: string) => void }): string | null {
  const pion = pionBinary();
  if (pion === null) {
    if (process.env.CI || pinnedPion()) assert.fail(`STILLFAIL_PION_READER is required (${pinnedPion() ?? "unset"}) but resolved to null`);
    t.skip("STILLFAIL_PION_READER / built stillfail-pion binary not present in this environment");
    return null;
  }
  const ver = execFileSync(pion, ["--version"], { encoding: "utf8" });
  const modes = new Set(ver.match(/modes:(\S+)/)?.[1]?.split(",") ?? []);
  assert.ok(modes.has("replica-chat"), `Pion --version must advertise exact mode replica-chat: ${ver}`);
  return pion;
}

/// A copy of HOME as the export writes it: a big chat (texts of three and four bytes a character far longer than
/// CHAT_TEXT, station notices among them, an edit, attached files, more sessions than CHAT_SESSIONS, one left), chats whose
/// numbers begin as another's does, and an archived one. Its generation's directory, and the chats.
async function copied(): Promise<{ data: string; dir: string; big: number; small: number[]; archived: number; odd: number }> {
  const data = dataDir("chatsw");
  cleanup.push(data);
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const big = chat(store, data, "chat:big", null, 0);
  const total = 260;
  for (let i = 0; i < total; i++) {
    const text = i % 3 === 2 ? `said ${i} 😀` : i % 3 === 1 ? `long ${i} ${"😀".repeat(CHAT_TEXT / 2)}` : `long ${i} ${"字".repeat(CHAT_TEXT)}`;
    store.insertMessage({ thread: big, ts: `big.${i}`, authorKind: i % 2 === 0 ? "person" : "agent", author: i % 2 === 0 ? "p@x" : "chat:big", text });
    if (i % 40 === 0) store.insertMessage({ thread: big, ts: `note.${i}`, authorKind: "station", author: "station", text: `notice ${i}` });
  }
  const files = Array.from({ length: 12 }, (_, i) => attach(data, "chat:big", `文件-${i}.txt`, `file ${i}`));
  store.insertMessage({ thread: big, ts: "big.files", authorKind: "person", author: "p@x", text: "看附件", attachments: files });
  store.editMessage("ember", "C", "ts-chat:big", `big.${total - 1}`, `edited ${"字".repeat(10)}`);
  for (let s = 0; s < CHAT_SESSIONS + 3; s++) {
    const key = `chat:extra${s}`;
    store.insertSession({ key, connect: "chat", runtime: "codex", profile: "cx", workspace: join(data, "sessions", "chat", key, "workspace"), token: `t-${key}`, createdAt: 1, lastActiveAt: 1, ws: null });
    store.joinThread(big, key, "chat");
  }
  store.leaveThread(big, `chat:extra${CHAT_SESSIONS + 2}`);
  store.leaveThread(big, "chat:big");
  const small: number[] = [];
  for (let i = 1; i <= 11; i++) small.push(chat(store, data, `chat:n${i}`, null, 3));
  const archived = chat(store, data, "chat:arch", null, 4);
  store.setArchived("chat:arch", true, "p@x");
  // (a chat whose entry's attachments are no JSON, and that names a session the copy has no row of)
  const odd = chat(store, data, "chat:odd", null, 2);
  const raw = new DatabaseSync(join(data, "stillfail.db"));
  try {
    raw.prepare("UPDATE entries SET attachments = ? WHERE thread = ?").run('[{"name":"half', odd);
    raw.prepare("INSERT INTO thread_sessions (thread, session, connect, joined_at, left_at) VALUES (?, ?, 'chat', 5, NULL)").run(odd, "chat:ghost");
  } finally {
    raw.close();
  }
  const runner = new InlineRunner({ db: join(data, "stillfail.db"), replica: join(data, "replica"), dataDir: data, origin: ORIGIN, now: () => 1_700_000_000_000 });
  await runner.places({ home: HOME, workspaces: [{ workspace: HOME, name: "大站 😀" }] });
  for (let i = 0; i < 20; i++) {
    const passed = await runner.pass(nothingTold());
    if (!passed.more) break;
  }
  await runner.close();
  store.close();
  const own = join(data, "replica", "own", HOME);
  const gens = readdirSync(own).filter((g) => existsSync(join(own, g, "head.json")));
  assert.equal(gens.length, 1, "one generation of the copy");
  return { data, dir: join(own, gens[0]!), big, small, archived, odd };
}

type Bounds = { entries: number; text: number; bytes: number };
const ASKED: Bounds = { entries: CHAT_ENTRIES, text: CHAT_TEXT, bytes: CHAT_BYTES };

/// What the program writes for chat `thread` of the copy, as it writes it (readChatSoon's arguments, or `bounds`),
/// removing its fold.
function raw(bin: string, c: { data: string; dir: string }, thread: string, bounds: Bounds = ASKED): string {
  const work = join(c.data, "replica", "chat-raw.db");
  const args = ["--builder", "replica-chat", "--dir", c.dir, "--work", work, "--thread", thread, "--entries", String(bounds.entries), "--text", String(bounds.text), "--bytes", String(bounds.bytes), "--sep", sep, "--shell-dir", join(c.data, "shell")];
  const out = execFileSync(bin, args, { encoding: "utf8", maxBuffer: 64 << 20 });
  assert.equal(existsSync(work), false, "the fold is gone after");
  return out;
}

/// What a chat line comes to, by its counts: the chat, its entries (how many, the first's and last's numbers, how many
/// cut), those left out, and its sessions.
type Shape = { thread: number | null; n: number; earlier: number; sessions: number; first: number | null; last: number | null; cut: number };
const shapeOf = (chat: Json): Shape => ({
  thread: chat.thread?.id ?? null,
  n: chat.entries.length,
  earlier: chat.earlier,
  sessions: chat.sessions.length,
  first: chat.entries[0]?.n ?? null,
  last: chat.entries.at(-1)?.n ?? null,
  cut: chat.entries.filter((e: Json) => e.cut).length,
});
const NO_CHAT: Shape = { thread: null, n: 0, earlier: 0, sessions: 0, first: null, last: null, cut: 0 };

/// The program's one line for a chat of the copy at `dir`: its head the copy's (`name`, its generation `dir`'s), and
/// what it reads `shape`; or, where it refuses, the contract's words exactly. The chat, parsed.
function chatLine(line: string, dir: string, what: string, expect: { shape: Shape; name?: string } | { error: string }): Json {
  if ("error" in expect) {
    assert.equal(line, `${JSON.stringify({ error: expect.error })}\n`, `${what}: the exact single error line`);
    return null;
  }
  assert.ok(line.endsWith("\n") && line.indexOf("\n") === line.length - 1, `${what}: one line`);
  assert.ok(line.startsWith('{"chat":'), `${what}: ${line.slice(0, 200)}`);
  const chat = JSON.parse(line).chat;
  assert.deepEqual(
    { origin: chat.origin, workspace: chat.workspace, gen: chat.gen, to: chat.to },
    { origin: ORIGIN, workspace: HOME, gen: basename(dir), to: 1 },
    `${what}: the copy's head`,
  );
  if (expect.name !== undefined) assert.equal(chat.name, expect.name, `${what}: its name`);
  assert.deepEqual(shapeOf(chat), expect.shape, `${what}: what it reads`);
  return chat;
}

/// The station's reading of chat `thread` (readChatSoon), removing its fold: the chat, or what it was refused with.
async function readOne(bin: string, o: { data: string; dir: string; thread: number }): Promise<Json> {
  const work = join(o.data, "replica", "chat-read.db");
  const out = await readChatSoon({ dir: o.dir, work, thread: o.thread, shellDir: join(o.data, "shell"), binary: bin }).then(
    (chat) => ({ chat }),
    (e) => ({ error: messageOf(e) }),
  );
  assert.equal(existsSync(work), false, "the fold is gone after");
  return out;
}

test("replica-chat: every chat of a copy read to fixed counts, the station's reading the program's line", async (t) => {
  const bin = binary(t);
  if (bin === null) return;
  const c = await copied();
  const NAME = "大站 😀";
  const BIG: Shape = { thread: c.big, n: 47, earlier: 215, sessions: CHAT_SESSIONS, first: 222, last: 269, cut: 30 };
  const small = (id: number, n: number, sessions = 1): Shape => ({ thread: id, n, earlier: 0, sessions, first: 1, last: n, cut: 0 });

  // (what the program writes, byte for byte, before the station reads it)
  const lines = new Map<number, string>();
  for (const [thread, shape] of [
    [c.big, BIG],
    [c.small[0]!, small(c.small[0]!, 3)],
    [c.small[9]!, small(c.small[9]!, 3)],
    [c.odd, small(c.odd, 2, 2)],
    [987_654, NO_CHAT],
  ] as const) {
    const line = raw(bin, c, String(thread));
    chatLine(line, c.dir, `chat ${thread}`, { shape, name: NAME });
    lines.set(thread, line);
  }
  // (bounds asked below the least and past the most: each held to its least and its most; the same entries counted)
  chatLine(raw(bin, c, String(c.big), { entries: 0, text: 5, bytes: 10 }), c.dir, "the big chat, bounds below the least", {
    shape: { thread: c.big, n: 1, earlier: 261, sessions: CHAT_SESSIONS, first: 269, last: 269, cut: 1 },
  });
  chatLine(raw(bin, c, String(c.big), { entries: 100_000, text: 10_000_000, bytes: 100_000_000 }), c.dir, "the big chat, bounds past the most", {
    shape: { thread: c.big, n: 155, earlier: 107, sessions: CHAT_SESSIONS, first: 111, last: 269, cut: 0 },
  });
  // (`--thread` read as a number: a negative one and not-a-number read (no such chat); one past a double's range, a word
  // and nothing are refused)
  for (const thread of ["-1", "nan"]) chatLine(raw(bin, c, thread), c.dir, `--thread ${thread}`, { shape: NO_CHAT });
  for (const thread of ["1e309", "seven", ""]) chatLine(raw(bin, c, thread), c.dir, `--thread ${JSON.stringify(thread)}`, { error: "--thread is a chat's id" });

  const big = await readOne(bin, { ...c, thread: c.big });
  const read = big.chat;
  assert.ok(read !== undefined, `the big chat read: ${JSON.stringify(big)}`);
  assert.equal(JSON.stringify(read), JSON.stringify(JSON.parse(lines.get(c.big)!).chat), "the big chat: the station's reading is the program's line");
  assert.equal(read.thread?.id, c.big);
  assert.ok(read.entries.length > 0 && read.entries.length < CHAT_ENTRIES, `${read.entries.length} entries: the bytes' bound reached first`);
  assert.ok(Buffer.byteLength(JSON.stringify(read)) <= CHAT_BYTES);
  assert.ok(read.earlier > 200, `earlier ${read.earlier}: the entries left out counted`);
  assert.ok(read.entries.some((e: Json) => e.cut), "a long text cut");
  for (const e of read.entries) {
    assert.ok(Buffer.byteLength(e.text) <= CHAT_TEXT, `entry ${e.n}: ${Buffer.byteLength(e.text)} bytes`);
    assert.ok(!e.text.includes("�"), `entry ${e.n}: never half a character`);
  }
  assert.ok(read.entries.some((e: Json) => e.kind === "edit"), "the edit read");
  const withFiles = read.entries.find((e: Json) => e.text === "看附件");
  assert.ok(withFiles !== undefined && withFiles.files.length === 10, `files bounded: ${JSON.stringify(withFiles)}`);
  assert.equal(read.sessions.length, CHAT_SESSIONS);
  // (those that left come last; the newest to join first)
  assert.equal(read.sessions[0].key, `chat:extra${CHAT_SESSIONS + 1}`);

  for (const id of [...c.small, c.archived]) {
    const one = await readOne(bin, { ...c, thread: id });
    const n = id === c.archived ? 4 : 3;
    assert.deepEqual(shapeOf(one.chat), small(id, n), `chat ${id}`);
    assert.equal(one.chat?.thread?.id, id);
    assert.equal(one.chat?.entries.length, n);
    if (lines.has(id)) assert.equal(JSON.stringify(one.chat), JSON.stringify(JSON.parse(lines.get(id)!).chat), `chat ${id}: the station's reading is the program's line`);
  }

  // (attachments that are no JSON: no files; a session the copy has no row of: its key alone)
  const odd = await readOne(bin, { ...c, thread: c.odd });
  assert.equal(JSON.stringify(odd.chat), JSON.stringify(JSON.parse(lines.get(c.odd)!).chat), "the odd chat: the station's reading is the program's line");
  assert.ok(odd.chat.entries.length === 2 && odd.chat.entries.every((e: Json) => e.files.length === 0), JSON.stringify(odd.chat.entries));
  const ghost = odd.chat.sessions.find((x: Json) => x.key === "chat:ghost");
  assert.deepEqual(ghost, { key: "chat:ghost", runtime: null, model: null, effort: null, title: null, cwd: null, workspace: null, archived_at: null, left_at: null });

  // (a chat the copy does not hold: the copy, no thread)
  const none = await readOne(bin, { ...c, thread: 987_654 });
  assert.equal(JSON.stringify(none.chat), JSON.stringify(JSON.parse(lines.get(987_654)!).chat), "a missing chat: the station's reading is the program's line");
  assert.equal(none.chat?.thread, null);
  assert.deepEqual(none.chat?.entries, []);

  // (no copy there, a head that is none: refused in the contract's words)
  const empty = join(c.data, "no-copy");
  mkdirSync(empty, { recursive: true });
  writeFileSync(join(empty, "head.json"), JSON.stringify({ v: 1, origin: ORIGIN }));
  assert.deepEqual(await readOne(bin, { data: c.data, dir: empty, thread: c.big }), { error: "no copy here, or one of a newer station's" }, "a head that is none");
  const nowhere = await readOne(bin, { data: c.data, dir: join(c.data, "nowhere"), thread: c.big });
  assert.match(nowhere.error, /^ENOENT: no such file or directory, open '.*head\.json'$/, "no head there");
});

test("replica-chat: 20 large sessions exceeding --bytes (65536) stay within budget, the sessions trimmed to fixed counts", async (t) => {
  const bin = binary(t);
  if (bin === null) return;
  const data = dataDir("chatsw-big-sessions");
  cleanup.push(data);
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const tid = chat(store, data, "chat:s0", null, 5);
  const longPath = "/" + "路径".repeat(320);
  const longTitle = "标".repeat(320);
  for (let s = 0; s < CHAT_SESSIONS; s++) {
    const key = `chat:huge-${String(s).padStart(2, "0")}`;
    store.insertSession({
      key,
      connect: "chat",
      runtime: "codex",
      profile: "cx",
      model: "m".repeat(180),
      title: `${key}-${longTitle}`,
      cwd: longPath,
      workspace: longPath,
      token: `t-${key}`,
      createdAt: 1,
      lastActiveAt: 1,
      ws: null,
    });
    store.joinThread(tid, key, "chat");
  }
  const runner = new InlineRunner({ db: join(data, "stillfail.db"), replica: join(data, "replica"), dataDir: data, origin: ORIGIN, now: () => 1_700_000_000_000 });
  await runner.places({ home: HOME, workspaces: [{ workspace: HOME, name: "big" }] });
  for (let i = 0; i < 20; i++) {
    const passed = await runner.pass(nothingTold());
    if (!passed.more) break;
  }
  await runner.close();
  store.close();
  const own = join(data, "replica", "own", HOME);
  const gens = readdirSync(own).filter((g) => existsSync(join(own, g, "head.json")));
  assert.equal(gens.length, 1);
  const dir = join(own, gens[0]!);
  const budget = 65536;
  const lines = raw(bin, { data, dir }, String(tid), { entries: CHAT_ENTRIES, text: CHAT_TEXT, bytes: budget });
  chatLine(lines, dir, "20 large sessions at --bytes 65536", { shape: { thread: tid, n: 5, earlier: 0, sessions: 12, first: 1, last: 5, cut: 0 }, name: "big" });
  assert.ok(Buffer.byteLength(lines, "utf8") <= budget, `stdout ${Buffer.byteLength(lines, "utf8")} > ${budget}`);
  const parsed = JSON.parse(lines).chat;
  assert.ok(parsed.sessions.length > 0 && parsed.sessions.length < CHAT_SESSIONS, `expected trimmed sessions, got ${parsed.sessions.length}`);
});

test("replica-chat: oversized head.name (65536 ASCII) and U+2028/U+2029 escaped sessions stay <= 65536 raw stdout bytes, to fixed counts", async (t) => {
  const bin = binary(t);
  if (bin === null) return;
  const data = dataDir("chatsw-head-u2028");
  cleanup.push(data);
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const tid = chat(store, data, "chat:u0", null, 3);
  const sepChunk = "\u2028\u2029".repeat(160);
  for (let s = 0; s < CHAT_SESSIONS; s++) {
    const key = `chat:sep-${String(s).padStart(2, "0")}`;
    store.insertSession({
      key,
      connect: "chat",
      runtime: "codex",
      profile: "cx",
      model: "m".repeat(180),
      title: `${key}-${sepChunk}`,
      cwd: "/" + sepChunk + "x".repeat(400),
      workspace: "/" + sepChunk + "y".repeat(400),
      token: `t-${key}`,
      createdAt: 1,
      lastActiveAt: 1,
      ws: null,
    });
    store.joinThread(tid, key, "chat");
  }
  const runner = new InlineRunner({ db: join(data, "stillfail.db"), replica: join(data, "replica"), dataDir: data, origin: ORIGIN, now: () => 1_700_000_000_000 });
  await runner.places({ home: HOME, workspaces: [{ workspace: HOME, name: "big" }] });
  for (let i = 0; i < 20; i++) {
    const passed = await runner.pass(nothingTold());
    if (!passed.more) break;
  }
  await runner.close();
  store.close();
  const own = join(data, "replica", "own", HOME);
  const gens = readdirSync(own).filter((g) => existsSync(join(own, g, "head.json")));
  assert.equal(gens.length, 1);
  const dir = join(own, gens[0]!);
  const headPath = join(dir, "head.json");
  const head = JSON.parse(readFileSync(headPath, "utf8"));
  head.name = "N".repeat(65536);
  head.made = "M".repeat(65536);
  writeFileSync(headPath, JSON.stringify(head));

  const budget = 65536;
  const present = raw(bin, { data, dir }, String(tid), { entries: CHAT_ENTRIES, text: CHAT_TEXT, bytes: budget });
  chatLine(present, dir, "oversized head.name + non-numeric head.made + U+2028/U+2029 sessions (present thread)", {
    shape: { thread: tid, n: 3, earlier: 0, sessions: 9, first: 1, last: 3, cut: 0 },
    name: "N".repeat(400),
  });
  assert.ok(Buffer.byteLength(present, "utf8") <= budget, `present stdout ${Buffer.byteLength(present, "utf8")} > ${budget}`);
  assert.ok(present.includes("\\u2028") && present.includes("\\u2029"));
  const parsedPresent = JSON.parse(present).chat;
  assert.equal(parsedPresent.name.length, 400);
  assert.equal(parsedPresent.made, 0);
  assert.ok(parsedPresent.sessions.length > 0 && parsedPresent.sessions.length < CHAT_SESSIONS);

  const missing = raw(bin, { data, dir }, "987654", { entries: CHAT_ENTRIES, text: CHAT_TEXT, bytes: budget });
  chatLine(missing, dir, "oversized head.name + non-numeric head.made (missing thread)", { shape: NO_CHAT, name: "N".repeat(400) });
  assert.ok(Buffer.byteLength(missing, "utf8") <= budget, `missing stdout ${Buffer.byteLength(missing, "utf8")} > ${budget}`);
  const parsedMissing = JSON.parse(missing).chat;
  assert.equal(parsedMissing.thread, null);
  assert.equal(parsedMissing.name.length, 400);
  assert.equal(parsedMissing.made, 0);
});

test("replica-chat: readChatSoon spawns the station's stillfail-pion once with its exact arguments, each reading and refusal counted", async (t) => {
  const bin = binary(t);
  if (bin === null) return;
  const c = await copied();
  const saved = process.env.STILLFAIL_PION_READER;
  const use = (pion: string) => {
    process.env.STILLFAIL_PION_READER = pion;
    resetReaderSelectionStateForTest();
  };
  const work = join(c.data, "replica", "chat-selected.db");
  const read = () => readChatSoon({ dir: c.dir, work, thread: c.big, shellDir: join(c.data, "shell") });
  try {
    const line = JSON.parse(raw(bin, c, String(c.big))).chat;
    // (on every platform: the reading is one spawn of the station's program, by the readers' own counts)
    use(bin);
    const chosen = readerBinary();
    assert.equal(realpathSync(chosen), realpathSync(bin));
    readerTelemetry.flushWindow();
    const selected = await read();
    const counted = readerTelemetry.flushWindow().filter((b) => b.mode === "replica-chat");
    const count = (k: "spawns" | "ops" | "errors") => counted.reduce((n, b) => n + b[k], 0);
    assert.ok(counted.every((b) => b.engine === "pion"), JSON.stringify(counted));
    assert.equal(count("spawns"), 1, `one spawn: ${JSON.stringify(counted)}`);
    // (the reading counted, once, timed, and none an error)
    assert.equal(count("ops"), 1, `one reading counted: ${JSON.stringify(counted)}`);
    assert.equal(count("errors"), 0, "none an error");
    assert.ok(counted.some((b) => b.maxMs !== undefined), `its time counted: ${JSON.stringify(counted)}`);
    assert.equal(existsSync(work), false, "the fold is gone after");
    assert.equal(JSON.stringify(selected), JSON.stringify(line), "the station's reading is the program's line");

    // (a copy that is none: refused, and that reading counted as an error)
    const empty = join(c.data, "no-copy-counted");
    mkdirSync(empty, { recursive: true });
    writeFileSync(join(empty, "head.json"), JSON.stringify({ v: 1, origin: ORIGIN }));
    readerTelemetry.flushWindow();
    await assert.rejects(readChatSoon({ dir: empty, work, thread: c.big, shellDir: join(c.data, "shell") }), /no copy here/);
    const refused = readerTelemetry.flushWindow().filter((b) => b.mode === "replica-chat");
    assert.deepEqual(
      [refused.reduce((n, b) => n + b.spawns, 0), refused.reduce((n, b) => n + b.ops, 0), refused.reduce((n, b) => n + b.errors, 0)],
      [1, 1, 1],
      `the refusal: one spawn, one reading, an error: ${JSON.stringify(refused)}`,
    );
    assert.equal(existsSync(work), false, "the fold is gone after");

    // (where a shell script runs: the very arguments it was spawned with)
    if (process.platform !== "win32") {
      const log = join(c.data, "pion-spawns.log");
      const wrapper = join(c.data, "pion-wrap.sh");
      writeFileSync(wrapper, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(bin)} "$@"\n`);
      chmodSync(wrapper, 0o755);
      use(wrapper);
      assert.equal(JSON.stringify(await read()), JSON.stringify(line), "through the wrapper: the same reading");
      const spawns = readFileSync(log, "utf8").split("\n").filter((l) => l.includes("--builder replica-chat"));
      assert.deepEqual(spawns, [
        `--builder replica-chat --dir ${c.dir} --work ${work} --thread ${c.big} --entries ${CHAT_ENTRIES} --text ${CHAT_TEXT} --bytes ${CHAT_BYTES} --sep ${sep} --shell-dir ${join(c.data, "shell")}`,
      ]);
    }
  } finally {
    if (saved === undefined) delete process.env.STILLFAIL_PION_READER;
    else process.env.STILLFAIL_PION_READER = saved;
    resetReaderSelectionStateForTest();
  }
});

test("replica-chat: a reading called off is not counted; one called off as taking too long is a failed reading, timed", { skip: process.platform === "win32" && "a shell script stands in for the program" }, async () => {
  // (a program that never answers, by the reader's name: the reading is settled only by its calling off)
  const dir = dataDir("chat-stops");
  cleanup.push(dir);
  const hangs = join(dir, "stillfail-pion");
  writeFileSync(hangs, "#!/bin/sh\nexec sleep 600\n");
  chmodSync(hangs, 0o755);
  const calledOff = async (reason?: unknown) => {
    const stop = new AbortController();
    const reading = readChatSoon({ dir, work: join(dir, "chat.db"), thread: 1, shellDir: join(dir, "shell"), binary: hangs, signal: stop.signal });
    // (past the selection's microtasks: the program is spawned, its reading under way)
    await new Promise<void>((r) => setImmediate(r));
    stop.abort(reason);
    await assert.rejects(reading, /called off/);
    return readerTelemetry.flushWindow().filter((b) => b.mode === "replica-chat" && b.engine === "pion");
  };
  readerTelemetry.flushWindow();
  const plain = await calledOff();
  assert.equal(plain.reduce((n, b) => n + b.spawns, 0), 1, `spawned once: ${JSON.stringify(plain)}`);
  assert.equal(plain.reduce((n, b) => n + b.ops + b.errors, 0), 0, `called off: no reading counted: ${JSON.stringify(plain)}`);
  const late = await calledOff(CHAT_READ_TIMEOUT);
  assert.equal(late.reduce((n, b) => n + b.ops, 0), 1, `took too long: one reading counted: ${JSON.stringify(late)}`);
  assert.equal(late.reduce((n, b) => n + b.errors, 0), 1, "a failed one");
  assert.ok(late.some((b) => b.maxMs !== undefined), `its time counted: ${JSON.stringify(late)}`);
});

test("replica-chat: a program that answered and does not end, called off as taking too long, is a failed reading; called off otherwise, its answer", { skip: process.platform === "win32" && "a shell script stands in for the program" }, async () => {
  // (a program by the reader's name that answers a chat, then says so on its own FIFO, then stays: each call gets its
  // own FIFO and waits for its ReadStream to close so an async close(fd) from the prior call can never accept the next
  // child's O_WRONLY open and strand the next reader forever in open())
  const dir = dataDir("chat-answered");
  cleanup.push(dir);
  const answer = JSON.stringify({ chat: { origin: ORIGIN, workspace: HOME, gen: "g1", name: "n", made: 1, to: 2, thread: null, entries: [], earlier: 0, sessions: [] } });
  let seq = 0;
  const calledOff = async (reason?: unknown) => {
    const runDir = join(dir, `run-${++seq}`);
    mkdirSync(runDir, { recursive: true });
    const said = join(runDir, "said");
    execFileSync("mkfifo", [said]);
    const stays = join(runDir, "stillfail-pion");
    writeFileSync(stays, `#!/bin/sh\nprintf '%s\\n' '${answer}'\nprintf x > ${JSON.stringify(said)}\nexec sleep 600\n`);
    chmodSync(stays, 0o755);
    const heard = new Promise<void>((resolve, reject) => {
      const s = createReadStream(said);
      let gotData = false;
      s.once("data", () => {
        gotData = true;
        s.destroy();
      });
      s.once("close", () => {
        if (gotData) resolve();
        else reject(new Error("said FIFO closed before data"));
      });
      s.once("error", reject);
    });
    const stop = new AbortController();
    const reading = readChatSoon({ dir: runDir, work: join(runDir, "chat.db"), thread: 1, shellDir: join(runDir, "shell"), binary: stays, signal: stop.signal });
    await heard;
    await new Promise<void>((r) => setImmediate(r));
    stop.abort(reason);
    const got = await reading.then((chat) => ({ chat }), (e: unknown) => ({ error: messageOf(e) }));
    return { got, counted: readerTelemetry.flushWindow().filter((b) => b.mode === "replica-chat" && b.engine === "pion") };
  };
  readerTelemetry.flushWindow();
  const plain = await calledOff();
  assert.equal("chat" in plain.got && plain.got.chat.gen, "g1", `called off after its answer: the answer: ${JSON.stringify(plain.got)}`);
  assert.equal(plain.counted.reduce((n, b) => n + b.ops, 0), 1, `one reading counted: ${JSON.stringify(plain.counted)}`);
  assert.equal(plain.counted.reduce((n, b) => n + b.errors, 0), 0, "not a failed one");
  const late = await calledOff(CHAT_READ_TIMEOUT);
  assert.match("error" in late.got ? late.got.error : "", /called off/, `took too long: refused: ${JSON.stringify(late.got)}`);
  assert.equal(late.counted.reduce((n, b) => n + b.ops, 0), 1, `took too long: one reading counted: ${JSON.stringify(late.counted)}`);
  assert.equal(late.counted.reduce((n, b) => n + b.errors, 0), 1, "a failed one, though it had answered");
  assert.ok(late.counted.some((b) => b.maxMs !== undefined), `its time counted: ${JSON.stringify(late.counted)}`);
});
