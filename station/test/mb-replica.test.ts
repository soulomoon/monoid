// The reader in the copies' export and restore threads' place (stillfail-pion; replica/runner.ts
// `exportThread`, restore.ts `takeBackSoon`) does as the TypeScript of before (reference/replica-export.ts,
// reference/replica-restore.ts) does: read the same station step by step, told the same, its answers, its state
// (export.db), its batches line for line and its heads are the TypeScript exporter's (what is random, the time a batch
// is compressed by and the zstd frame's bytes aside); a copy taken back by it makes the same database, files and
// outcome as one taken back by reference/replica-restore.ts, from either's copy.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { MbProcess, pionBinary } from "../src/read/mb-reader.ts";
import { claudeProject } from "../src/read/transcript.ts";
import { PeerPlace, serve } from "../src/replica/peers.ts";
import { FolderPlace, type Known, level } from "../src/replica/places.ts";
import { cloudRows } from "../src/store/cloud-archive.ts";
import { tell } from "../src/replica/copies.ts";
import { Exporter, type Told, genDir, nothingTold, ownDir } from "./reference/replica-export.ts";
import { type Head, decodeBatch } from "./reference/replica-format.ts";
import { readCopy, takeBack, takeBackSoon } from "./reference/replica-restore.ts";
import { ProgramRunner, exportThread } from "../src/replica/runner.ts";
import { sessionUploadsDir } from "../src/sessions/uploads-dir.ts";
import { Store } from "../src/store/store.ts";
import { HOME, ORIGIN, OTHER, attach, chat, dataDir, station } from "./replica-fakes.ts";
import { testClock } from "./hub-fakes.ts";

type Json = any;
const binary = pionBinary();
const skip = binary === null ? "stillfail-pion is not built here (pion/station/scripts/build.sh)" : false;
const places = { home: HOME, workspaces: [{ workspace: HOME, name: "laptop" }, { workspace: OTHER, name: "laptop there" }] };
const NOW = 1_700_000_000_000;
/// The programs started, ended after the tests whatever came of them (one a failed assertion left running would keep
/// the test's process waiting).
const started = new Set<MbProcess>();
after(() => Promise.all([...started].map((p) => p.terminate())));

/// The program's export, asked as the runner asks it, the time said with each ask (the test's).
class MbExport {
  readonly #p: MbProcess;
  readonly #waiting = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  #next = 0;
  now = NOW;

  constructor(db: string, replica: string, data: string, options: { batchBytes?: number; fold?: boolean }) {
    const args = ["--builder", "replica-export", "--db", db, "--replica", replica, "--data-dir", data, "--origin", ORIGIN, "--sep", sep];
    if (options.batchBytes !== undefined) args.push("--batch-bytes", String(options.batchBytes));
    if (options.fold === false) args.push("--no-fold");
    this.#p = new MbProcess(binary!, args);
    started.add(this.#p);
    this.#p.on("message", (m: Json) => {
      const w = this.#waiting.get(m.id);
      this.#waiting.delete(m.id);
      if (m.error !== undefined) w?.reject(new Error(m.error));
      else w?.resolve(m.answer);
    });
    this.#p.on("exit", () => {
      for (const w of this.#waiting.values()) w.reject(new Error("the program ended"));
      this.#waiting.clear();
    });
  }

  ask(m: Json): Promise<Json> {
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      this.#p.postMessage({ ...m, id, now: this.now });
    });
  }
}

/// Both exporters on one station's database, each its own replica directory, asked the same in turn.
class Both {
  ts: Exporter;
  mb: MbExport;
  readonly made: ReturnType<typeof station>;
  readonly options: { batchBytes?: number; fold?: boolean };
  now = NOW;
  told: Told = nothingTold();
  passes = 0;

  constructor(made: ReturnType<typeof station>, options: { batchBytes?: number; fold?: boolean } = {}) {
    this.made = made;
    this.options = options;
    made.store.subscribe((c) => void tell(this.told, c));
    this.ts = this.#ts();
    this.mb = new MbExport(made.db, this.replica("mb"), made.data, options);
  }

  replica(which: "ts" | "mb") {
    return join(this.made.data, `replica-${which}`);
  }

  #ts() {
    const e = new Exporter({ db: this.made.db, replica: this.replica("ts"), dataDir: this.made.data, origin: ORIGIN, now: () => this.now, ...this.options });
    e.setPlaces(places);
    return e;
  }

  async start() {
    this.mb.now = this.now;
    await this.mb.ask({ type: "places", places });
  }

  /// Both started again after they were closed (as a station does): their first pass reads the small tables whole.
  async reopen() {
    this.ts = this.#ts();
    this.mb = new MbExport(this.made.db, this.replica("mb"), this.made.data, this.options);
    await this.start();
  }

  /// A pass of each, told what the store said since the last; the answers compared, then what each wrote.
  async pass(told = this.take()): Promise<Json> {
    this.mb.now = this.now;
    const ts = { ...this.ts.pass(told), empty: this.ts.empty() };
    const mb = await this.mb.ask({ type: "pass", told });
    this.passes++;
    assert.deepEqual(normal(mb), normal(ts), `pass ${this.passes}: the answers`);
    this.same(`pass ${this.passes}`);
    return ts;
  }

  /// Passes until neither has more.
  async drain(told = this.take()) {
    let p = await this.pass(told);
    while (p.more) p = await this.pass(nothingTold());
    return p;
  }

  take(): Told {
    const t = this.told;
    this.told = nothingTold();
    return t;
  }

  /// What each wrote: its state, its generations' heads and batches, line for line.
  same(when: string) {
    assert.deepEqual(state(this.replica("mb")), state(this.replica("ts")), `${when}: export.db`);
    assert.deepEqual(written(this.replica("mb")), written(this.replica("ts")), `${when}: the generations`);
  }

  async close() {
    this.ts.close();
    await this.mb.ask({ type: "close" });
  }
}

/// A generation's name with its random part left out (its time kept).
const genOf = (g: string) => g.replace(/-[0-9a-f]{8}$/, "-*");
/// A batch's name with its bytes' hash left out: zstd's frame of the same lines differs between Node's and the shell's.
const batchOf = (b: string) => b.replace(/-[0-9a-f]{8}\.ndjson\.zst$/, "-*.ndjson.zst");

/// What a head says, its random parts (the generation's, each run's) left out.
function headOf(h: Head | Json): Json {
  return { ...h, gen: genOf(h.gen), batches: h.batches.map(batchOf), runs: h.runs.map((r: Json) => ({ ...r, run: "*" })), bytes: "(compressed)" };
}

function normal(passed: Json): Json {
  return { ...passed, heads: Object.fromEntries(Object.entries(passed.heads).map(([ws, h]) => [ws, headOf(h)])) };
}

/// The exporter's state: every row of export.db, generations' names and batch hashes without their random/zstd parts.
function headStateOf(v: string): string {
  const s = JSON.parse(v) as { gen: string; to: number; batches: string[] };
  return JSON.stringify({ gen: genOf(s.gen), to: s.to, batches: s.batches.map(batchOf) });
}

function state(replica: string): Json {
  const d = new DatabaseSync(join(replica, "export.db"), { readOnly: true });
  const out: Json = {};
  for (const t of ["meta", "digests", "threads", "files", "sent", "entering", "replaying"]) {
    out[t] = d.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all().map((r: Json) => {
      if (t === "meta" && String(r.k).startsWith("gen:")) return { ...r, v: genOf(r.v) };
      if (t === "meta" && String(r.k).startsWith("head_state:")) return { ...r, v: headStateOf(r.v) };
      return { ...r };
    });
  }
  d.close();
  return out;
}

/// Each workspace's generations under own/: the head (its text, as it is written, and what it says) and each batch's
/// header and lines; nothing else there.
function written(replica: string): Json {
  const own = ownDir(replica);
  const out: Json = {};
  if (!existsSync(own)) return out;
  for (const ws of readdirSync(own).sort()) {
    for (const gen of readdirSync(join(own, ws)).sort()) {
      const dir = join(own, ws, gen);
      const text = readFileSync(join(dir, "head.json"), "utf8");
      const head = JSON.parse(text) as Head;
      const log = existsSync(join(dir, "log")) ? readdirSync(join(dir, "log")).sort() : [];
      // (two generations of one time would be one key here: each test names them apart)
      assert.equal(out[`${ws}/${genOf(gen)}`], undefined, `two generations of ${ws} at one time`);
      out[`${ws}/${genOf(gen)}`] = {
        head: headOf(head),
        // (written by JSON.stringify(head, null, 1): the same text, its random parts and size aside)
        text: text.replaceAll(head.gen, genOf(head.gen)).replace(/"run": "[0-9a-f]{8}"/g, '"run": "*"').replace(/"bytes": \d+/, '"bytes": 0').replace(/-[0-9a-f]{8}\.ndjson\.zst/g, "-*.ndjson.zst"),
        log: log.map(batchOf),
        batches: head.batches.map((b) => {
          const { header, lines } = decodeBatch(readFileSync(join(dir, "log", b)));
          return { header: { ...header, gen: genOf(header.gen) }, lines: [...lines] };
        }),
      };
    }
  }
  return out;
}

/// What a station did after its copies were first made: messages, edits, turns, marks, a chat archived and back, a file
/// attached and another changed, then a chat deleted.
function work(made: ReturnType<typeof station>, round: number) {
  const s = made.store;
  const a = s.sessionThreads("chat:a")[0]!.thread.id;
  const b = s.sessionThreads("chat:b")[0]!.thread.id;
  s.startTurnFor(`turn-${round}`, "chat:a", "message", { profile: "cc", person: "p@x", thread: a });
  for (let i = 0; i < 3; i++) s.insertMessage({ thread: a, ts: `r${round}.${i}`, authorKind: "person", author: "p@x", text: `round ${round} 中文 ${i} "quoted"   😀` });
  // (long lines of characters outside the BMP and of CJK: a batch is cut by their bytes in UTF-8)
  for (let i = 0; i < 4; i++) s.insertMessage({ thread: a, ts: `r${round}.long${i}`, authorKind: "agent", author: "chat:a", text: "\ud83d\ude00".repeat(300 + i * 7) + "长".repeat(200) });
  s.endTurn(`turn-${round}`, "completed", null, "all_done", null);
  s.setRead("p@x", a, 30 + round);
  s.setRead("q@x", b, round);
  s.setPin("p@x", "chat:a", round % 2 === 0);
  s.setThreadHidden(b, round % 2 === 1, "p@x");
  if (round === 1) s.editMessage("ember", "C", "ts-chat:a", "r1.1", "round 1, edited");
  if (round === 2) s.setArchived("chat:b", false, "p@x");
  if (round === 2) s.setThreadTitle(a, "Renamed 改名");
  if (round === 3) {
    const doc = attach(made.data, "chat:a", "doc.txt", "a document");
    s.insertMessage({ thread: a, ts: "r3.doc", authorKind: "person", author: "p@x", text: "a doc", attachments: [doc] });
    s.insertLetter({ thread: a, ts: "r3.letter", authorKind: "agent", author: "chat:a", text: "dear o", letter: { way: "out", title: "Chat o", link: null } });
  }
  if (round === 4) {
    // (the picture written again: the same size, another time and other bytes, hashed again)
    const pic = Object.keys(made.files)[0]!;
    writeFileSync(pic, "a pictur2");
    utimesSync(pic, new Date(1_600_000_000_000), new Date(1_600_000_000_000));
  }
  if (round === 8) s.deleteSession(made.deleted);
}

test("the reader's export writes what export.ts writes, pass by pass: answers, state, heads and batches", { skip }, async () => {
  for (const options of [{}, { fold: false }, { batchBytes: 2048 }]) {
    const made = station();
    const both = new Both(made, options);
    await both.start();
    // the first passes: every chat entered, the small tables read whole
    both.take();
    const first = await both.drain();
    assert.equal(first.heads[HOME].chats, 3);
    // nothing changed: nothing written
    assert.equal((await both.pass(nothingTold())).wrote, 0);
    for (let round = 1; round <= 8; round++) {
      both.now += 60_000;
      work(made, round);
      await both.drain();
    }
    // a long chat: pages of entries past what a pass reads, a batch's worth past what one holds
    const big = chat(made.store, made.data, "chat:big", OTHER, 1_200);
    void big;
    both.now += 60_000;
    await both.drain();
    // stopped while a chat went and marks changed, nothing told: found as they start again
    await both.close();
    made.store.deleteSession("chat:o");
    made.store.setRead("z@x", made.store.sessionThreads("chat:a")[0]!.thread.id, 3);
    both.told = nothingTold();
    await both.reopen();
    await both.drain(nothingTold());
    // where the files are, for a place that lacks them
    const hashes = [...Object.keys(both.ts.heads()[HOME]!.files), "f".repeat(64)];
    const ts = Object.fromEntries(hashes.flatMap((h) => { const s = both.ts.sourceOf(h); return s === null ? [] : [[h, s]]; }));
    assert.deepEqual(await both.mb.ask({ type: "sources", hashes }), ts);
    // a new generation of each workspace, after one held elsewhere: everything written again
    both.ts.newGenerations(NOW + 10_000_000);
    await both.mb.ask({ type: "newGenerations", after: NOW + 10_000_000 });
    await both.drain(nothingTold());
    await both.close();
    made.store.close();
  }
});

test("the reader's export fails a pass as export.ts does, and takes up from the same place", { skip }, async () => {
  const made = station();
  const both = new Both(made);
  await both.start();
  both.take();
  await both.drain();
  made.store.insertMessage({ thread: made.store.sessionThreads("chat:a")[0]!.thread.id, ts: "lost?", authorKind: "person", author: "p@x", text: "said as the pass failed" });
  // each one's head cannot be written (a directory where it goes): the batch is written, the pass fails
  const heads = (which: "ts" | "mb") => {
    const own = ownDir(both.replica(which));
    const gen = readdirSync(join(own, HOME))[0]!;
    return join(own, HOME, gen);
  };
  for (const w of ["ts", "mb"] as const) {
    renameSync(join(heads(w), "head.json"), join(heads(w), "head.kept"));
    mkdirSync(join(heads(w), "head.json"));
  }
  const told = both.take();
  assert.throws(() => both.ts.pass(told));
  await assert.rejects(both.mb.ask({ type: "pass", told }));
  for (const w of ["ts", "mb"] as const) {
    rmSync(join(heads(w), "head.json"), { recursive: true });
    renameSync(join(heads(w), "head.kept"), join(heads(w), "head.json"));
  }
  await both.drain(nothingTold());
  await both.close();
  made.store.close();
});

test("the reader's export finds a database rolled back under it as export.ts does: written again", { skip }, async () => {
  const made = station();
  const backup = join(made.data, "backup.db");
  made.store.close();
  copyFileSync(made.db, backup);
  made.store = Store.open(made.db, join(made.data, "archive"));
  const both = new Both(made);
  await both.start();
  for (let i = 0; i < 40; i++) made.store.insertMessage({ thread: made.store.sessionThreads("chat:a")[0]!.thread.id, ts: `later.${i}`, authorKind: "person", author: "p@x", text: `later ${i}` });
  both.take();
  await both.drain();
  await both.close();
  made.store.close();
  for (const end of ["-wal", "-shm"]) rmSync(made.db + end, { force: true });
  copyFileSync(backup, made.db);
  made.store = Store.open(made.db, join(made.data, "archive"));
  // (a minute on: the generations written again are named after another time than those before)
  both.now += 60_000;
  await both.reopen();
  both.take();
  await both.drain(nothingTold());
  await both.close();
  made.store.close();
});

test("the export's runner runs the reader where it is built, its time the station's", { skip }, async () => {
  const made = station();
  const replica = join(made.data, "replica");
  const runner = new ProgramRunner({ db: made.db, replica, dataDir: made.data, origin: ORIGIN }, exportThread);
  await runner.places(places);
  let p = await runner.pass(nothingTold());
  while (p.more) p = await runner.pass(nothingTold());
  assert.equal(p.heads[HOME]!.chats, 3);
  assert.equal(p.empty, false);
  assert.ok(existsSync(join(genDir(ownDir(replica), HOME, p.heads[HOME]!.gen), "head.json")));
  await runner.close();
  made.store.close();
});

/// Everything of a database a restore made (the tables a copy holds, those the store's triggers derive from them, what
/// the restore keeps of itself), its rows in order; what each database draws as it is made left out.
function everything(db: string): Record<string, unknown[]> {
  const d = new DatabaseSync(db, { readOnly: true });
  const out: Record<string, unknown[]> = {};
  for (const { name } of d.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_stat%' ORDER BY name").all() as { name: string }[]) {
    if (name === "archive_last_meta") continue;
    const n = (d.prepare(`SELECT COUNT(*) AS n FROM pragma_table_info('${name}')`).get() as { n: number }).n;
    out[name] = d.prepare(`SELECT * FROM "${name}" ORDER BY ${Array.from({ length: n }, (_, i) => i + 1).join(", ")}`).all();
  }
  d.close();
  return out;
}

/// Every file under `dir`, by its path from there, with what it holds.
function filesUnder(dir: string, at = ""): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(join(dir, at))) return out;
  for (const name of readdirSync(join(dir, at)).sort()) {
    const p = join(at, name);
    if (statSync(join(dir, p)).isDirectory()) Object.assign(out, filesUnder(dir, p));
    else out[p] = readFileSync(join(dir, p), "utf8");
  }
  return out;
}

/// A new station with the copy of `ws` in `replica` brought to it as a restore brings it, ready to be put in.
function brought(made: { db: string; data: string }, replica: string, ws: string, clock: ReturnType<typeof testClock>, ready: Json = {}) {
  const head = JSON.parse(readFileSync(join(genDir(ownDir(replica), ws, readdirSync(join(ownDir(replica), ws))[0]!), "head.json"), "utf8")) as Head;
  const dir = genDir(ownDir(replica), ws, head.gen);
  const to = dataDir("new");
  Store.open(join(to, "stillfail.db"), join(to, "archive"), clock.clock).close();
  const copy = join(to, "restore", "copy");
  mkdirSync(join(copy, "files"), { recursive: true });
  cpSync(dir, join(copy, head.gen), { recursive: true });
  const src = new Exporter({ db: made.db, replica, dataDir: made.data, origin: ORIGIN, now: () => 1 });
  for (const hash of Object.keys(head.files)) copyFileSync(src.sourceOf(hash)!, join(copy, "files", hash));
  src.close();
  writeFileSync(join(to, "restore", "ready.json"), JSON.stringify({ origin: ORIGIN, workspace: ws, gen: head.gen, name: "laptop", from: "x", ...ready }));
  return { to, head };
}

test("an external workspace's managed uploads survive export and restore to an empty station", { skip }, async () => {
  const data = dataDir("upload-source");
  const db = join(data, "stillfail.db");
  const store = Store.open(db);
  const workspace = dataDir("external-repo");
  const key = "chat:external";
  const thread = store.openThread("ember", "C", "upload-thread", "Uploads", "lin@example.com").id;
  store.insertSession({ key, connect: "chat", runtime: "claude", profile: "cc", workspace, token: "upload-token", createdAt: 1, lastActiveAt: 1, ws: null });
  store.joinThread(thread, key, "chat");
  const uploads = sessionUploadsDir(data, key, workspace);
  const names = ["direct.txt", join("0123456789ab", "forwarded.txt")];
  const attachments = names.map((name) => {
    const path = join(uploads, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, name);
    return { name, size: Buffer.byteLength(name), path };
  });
  store.insertMessage({ thread, ts: "upload-entry", authorKind: "person", author: "lin@example.com", text: "Direct upload", attachments: [attachments[0]!] });
  store.insertLetter({ thread, ts: "upload-letter", authorKind: "agent", author: key, text: "Forwarded upload", attachments: [attachments[1]!], letter: { way: "out", title: "Letter", link: null } });
  store.close();

  const replica = join(data, "replica-test");
  const exporter = new MbExport(db, replica, data, {});
  await exporter.ask({ type: "places", places });
  for (let pass = await exporter.ask({ type: "pass", told: nothingTold() }); pass.more; ) {
    pass = await exporter.ask({ type: "pass", told: nothingTold() });
  }
  await exporter.ask({ type: "close" });

  for (const restore of [takeBackSoon, takeBack]) {
    const { to, head } = brought({ db, data }, replica, HOME, testClock());
    assert.equal(Object.keys(head.files).length, 2, "the export names both attachment blobs");
    await restore(to, join(to, "stillfail.db"), 5, binary!);
    const result = leftBy(to);
    assert.deepEqual({ error: result.restored.error, files: result.restored.files, missing: result.restored.missing }, { error: null, files: 2, missing: 0 });
    const dest = sessionUploadsDir(to, key, workspace);
    for (const name of names) assert.equal(readFileSync(join(dest, name), "utf8"), name);
    const relativeDest = relative(to, dest);
    assert.equal(JSON.parse(result.db.entries[0].attachments)[0].path, join("<to>", relativeDest, names[0]!));
    assert.equal(JSON.parse(result.db.letters[0].attachments)[0].path, join("<to>", relativeDest, names[1]!));
  }
  assert.deepEqual(readdirSync(workspace), []);
});

/// What a restore left: its database, the files it placed, what it said of itself, and whether what it brought stayed.
function leftBy(to: string): Json {
  // (each station's own directory said as one, what its rows' paths were moved to)
  return JSON.parse(JSON.stringify({
    db: everything(join(to, "stillfail.db")),
    sessions: filesUnder(join(to, "sessions")),
    restored: existsSync(join(to, "replica", "restored.json")) ? JSON.parse(readFileSync(join(to, "replica", "restored.json"), "utf8")) : null,
    formerly: existsSync(join(to, "replica", "formerly.json")) ? readFileSync(join(to, "replica", "formerly.json"), "utf8") : null,
    kept: filesUnder(join(to, "restore")),
  }).replaceAll(to, "<to>"));
}

/// Send successive heads to the same keeper. It drops batches and files that the new head no longer needs.
function keeper(both: Both) {
  const folder = new FolderPlace(join(both.made.data, "keeper"));
  const serveCopy = serve({ place: folder, inWorkspace: () => true, hello: () => [] });
  const peer = new PeerPlace("b".repeat(64), async (_, req) => serveCopy(ORIGIN, req, HOME));
  const replica = both.replica("mb");
  let known: Known | null = null;
  return async () => {
    const dir = genDir(ownDir(replica), HOME, readdirSync(join(ownDir(replica), HOME))[0]!);
    const head = JSON.parse(readFileSync(join(dir, "head.json"), "utf8")) as Head;
    const result = await level(peer, HOME, {
      head,
      batch: async (name) => readFileSync(join(dir, "log", name)),
      sources: async (hashes) => new Map(Object.entries(await both.mb.ask({ type: "sources", hashes }))),
    }, known, { includeTranscripts: false });
    assert.equal(result.behind, false);
    assert.equal(result.missing, 0);
    known = result.known;
    const held = await folder.held(HOME, ORIGIN);
    const gen = held.gens.find((g) => g.gen === head.gen)!;
    assert.deepEqual(gen.batches, [...head.batches].sort());
    return { dir: join(folder.dir(HOME, ORIGIN), head.gen), head: gen.head!, files: held.files };
  };
}

test("a cloud archive returns its files to the next copy and counts each message once", { skip }, async () => {
  for (const separate of [true, false]) {
    const made = station();
    const s = made.store;
    const key = "chat:a";
    const thread = s.sessionThreads(key)[0]!.thread.id;
    const pic = Object.keys(made.files)[0]!;
    const last = attach(made.data, key, "last.png", "last picture");
    s.insertMessage({ thread, ts: "last", authorKind: "person", author: "p@x", text: "last", attachments: [last] });
    s.setArchived(key, true, "p@x");
    const conv = s.cloudConversation(key);
    assert.equal(conv.blocked, null);
    const archive = [...cloudRows(s.db, conv)].flat();
    const both = new Both(made);
    await both.start();
    const sync = keeper(both);
    const first = await both.drain();
    const before = await sync();
    assert.equal(before.files.length, 2);
    // The changed session line crosses the spool boundary.
    s.db.prepare("UPDATE sessions SET title = ? WHERE key = ?").run("x".repeat(270000), key);
    assert.ok(s.cloudEvict({ ...conv, members: [key], targets: [] }));
    rmSync(pic);
    rmSync(last.path);
    const cold = await both.pass();
    assert.deepEqual(cold.heads[HOME].files, {});
    assert.deepEqual((await sync()).files, []);
    s.cloudRestoreRows(conv.threads, archive);
    s.cloudChatBack(conv.threads);
    if (separate) {
      const chatOnly = await both.pass();
      assert.equal(chatOnly.heads[HOME].messages, before.head.messages);
      assert.deepEqual(chatOnly.heads[HOME].files, {});
    }
    writeFileSync(pic, made.files[pic]!);
    writeFileSync(last.path, "last picture");
    s.cloudTranscriptsBack([key]);
    const live = await both.pass();
    assert.equal(live.more, false);
    assert.deepEqual(live.heads[OTHER], first.heads[OTHER]);
    assert.equal(live.heads[HOME].messages, before.head.messages);
    assert.deepEqual(live.heads[HOME].files, before.head.files);
    const back = await sync();
    assert.equal(back.head.gen, before.head.gen);
    assert.deepEqual(back.files.sort(), before.files.sort());
    const to = dataDir("revived");
    const db = join(to, "stillfail.db");
    Store.open(db, join(to, "archive"), testClock().clock).close();
    cpSync(back.dir, join(to, "restore", "copy", back.head.gen), { recursive: true });
    cpSync(join(back.dir, "..", "files"), join(to, "restore", "copy", "files"), { recursive: true });
    writeFileSync(join(to, "restore", "ready.json"), JSON.stringify({ origin: ORIGIN, workspace: HOME, gen: back.head.gen, name: "laptop", from: "x" }));
    assert.equal((await takeBackSoon(to, db, 5, binary!))?.gen, back.head.gen);
    const restored = new DatabaseSync(db, { readOnly: true });
    for (const [ts, path] of [["a.pic", pic], ["last", last.path]] as const) {
      const entry = restored.prepare("SELECT attachments FROM entries WHERE ts = ?").get(ts);
      const target = JSON.parse(String(entry?.attachments))[0].path;
      assert.equal(target, path.replace(made.data, to));
      const bytes = readFileSync(target);
      assert.deepEqual(bytes, readFileSync(path));
      assert.equal(back.head.files[createHash("sha256").update(bytes).digest("hex")], bytes.length);
    }
    restored.close();
    assert.equal((await both.pass()).wrote, 0);
    await both.close();
    s.close();
  }
});

test("an old export resumes below its cursor after a restart and checks the current session", { skip }, async () => {
  const made = station();
  const s = made.store;
  const key = "chat:a";
  const thread = s.sessionThreads(key)[0]!.thread.id;
  const pic = Object.keys(made.files)[0]!;
  const alien = attach(made.data, "chat:b", "other.png", "another chat");
  s.insertMessage({ thread, ts: "foreign", authorKind: "person", author: "p@x", text: "foreign", attachments: [alien] });
  s.insertMessage({ thread, ts: "end", authorKind: "person", author: "p@x", text: "end" });
  s.setArchived(key, true, "p@x");
  const conv = s.cloudConversation(key);
  const saved = [...cloudRows(s.db, conv)].flat();
  const rows = s.db.prepare("SELECT rowid, n FROM entries WHERE thread = ?").all(thread) as { rowid: number; n: number }[];
  assert.ok(s.cloudEvict({ ...conv, members: [key], targets: [] }));
  const both = new Both(made, { batchBytes: 2048 });
  await both.start();
  const cold = await both.drain();
  await both.close();
  // Simulate an exporter that knew the path, without the state tags or replay table.
  for (const which of ["ts", "mb"] as const) {
    const db = new DatabaseSync(join(both.replica(which), "export.db"));
    db.exec("DROP TABLE replaying; UPDATE digests SET d = substr(d, 6) WHERE d LIKE 'cold:%' OR d LIKE 'live:%'");
    db.prepare("INSERT INTO sent (ws, path) VALUES (?, ?)").run(HOME, pic);
    db.close();
  }
  s.cloudRestoreRows(conv.threads, saved);
  const move = s.db.prepare("UPDATE entries SET rowid = ? WHERE thread = ? AND n = ?");
  for (const row of rows) move.run(row.rowid, thread, row.n);
  s.cloudChatBack(conv.threads);
  s.cloudTranscriptsBack([key]);
  both.take();
  await both.reopen();
  assert.ok((await both.pass()).more);
  await both.close();
  await both.reopen();
  const live = await both.drain();
  assert.equal(live.heads[HOME].gen, cold.heads[HOME].gen);
  const messages = saved.filter(({ t, r }) => t === "entries" && r.kind === "message").length;
  assert.equal(live.heads[HOME].messages, cold.heads[HOME].messages + messages - 1);
  const bytes = readFileSync(pic);
  assert.deepEqual(live.heads[HOME].files, { [createHash("sha256").update(bytes).digest("hex")]: bytes.length });
  await both.close();
  s.close();
});

test("a transcript sweep removes the old path and chunk from the keeper's batches", { skip }, async () => {
  const made = station();
  const key = "chat:a";
  const id = "gone-transcript";
  made.store.setRuntimeSessionId(key, id);
  const project = claudeProject(made.store.getSession(key)!.workspace)!;
  const dir = join(made.data, "transcripts", "claude", project);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, id + ".jsonl");
  writeFileSync(path, '{"text":"first"}\n');
  const both = new Both(made);
  await both.start();
  const sync = keeper(both);
  const first = await both.drain();
  const [chunk] = Object.keys(first.heads[HOME].transcriptFiles);
  assert.ok(chunk);
  await sync();
  const sweep = () => both.pass({ ...nothingTold(), transcripts: true });
  assert.equal((await sweep()).wrote, 0);
  rmSync(path);
  const end = await sweep();
  assert.equal(end.heads[HOME].transcriptFiles, undefined);
  const kept = await sync();
  for (const name of kept.head.batches) {
    const lines = [...decodeBatch(readFileSync(join(kept.dir, "log", name))).lines].join("\n");
    assert.ok(!lines.includes(path), "no old path or tombstone");
    assert.ok(!lines.includes(chunk), "no old chunk hash");
  }
  await both.close();
  made.store.close();
});

test("a copy taken back by the reader makes what restore.ts makes, from either's copy; refused and half placed alike", { skip }, async () => {
  const made = station();
  // (a session copied while it ran: taken back at rest)
  made.store.setRunning("chat:a", true);
  made.store.setRunning("chat:o", true);
  const both = new Both(made);
  await both.start();
  both.take();
  await both.drain();
  for (let round = 1; round <= 8; round++) {
    work(made, round);
    await both.drain();
  }
  await both.close();
  const clock = testClock();
  for (const ws of [HOME, OTHER]) {
    // restore.ts and the program, each from the TypeScript export's copy, and the program from its own
    const byTs = brought(made, both.replica("ts"), ws, clock);
    const byMb = brought(made, both.replica("ts"), ws, clock);
    const ofMb = brought(made, both.replica("mb"), ws, clock);
    const ready = takeBack(byTs.to, join(byTs.to, "stillfail.db"), 5);
    assert.deepEqual(await takeBackSoon(byMb.to, join(byMb.to, "stillfail.db"), 5, binary!), ready);
    assert.deepEqual(await takeBackSoon(ofMb.to, join(ofMb.to, "stillfail.db"), 5, binary!), { ...ready!, gen: ofMb.head.gen });
    const want = leftBy(byTs.to);
    assert.equal(want.restored.error, null);
    assert.ok(Object.keys(want.sessions).length > 0 || ws === OTHER, "its files placed");
    assert.deepEqual(leftBy(byMb.to), want, `${ws}: the same, from the same copy`);
    const theirs = leftBy(ofMb.to);
    // (the program's copy is another generation: its name in what the restore keeps of itself)
    theirs.db.replica_restored = theirs.db.replica_restored.map((r: Json) => ({ ...r, gen: byTs.head.gen }));
    assert.deepEqual(theirs, want, `${ws}: the same, from the program's copy`);
    // into the station that now has chats: refused, said, let go
    for (const to of [byTs.to, byMb.to]) {
      const again = join(to, "restore", "copy");
      mkdirSync(again, { recursive: true });
      cpSync(join(genDir(ownDir(both.replica("ts")), ws, byTs.head.gen)), join(again, "1-00000000"), { recursive: true });
      writeFileSync(join(again, "1-00000000", "head.json"), JSON.stringify({ ...byTs.head, gen: "1-00000000" }));
      writeFileSync(join(to, "restore", "ready.json"), JSON.stringify({ origin: "b".repeat(64), workspace: ws, gen: "1-00000000", name: "other", from: "x" }));
    }
    takeBack(byTs.to, join(byTs.to, "stillfail.db"), 6);
    await takeBackSoon(byMb.to, join(byMb.to, "stillfail.db"), 6, binary!);
    assert.equal(leftBy(byTs.to).restored.reason, "notEmpty");
    assert.deepEqual(leftBy(byMb.to), leftBy(byTs.to), `${ws}: refused alike`);
  }
  // where the picture goes cannot be made: the rows in, the files pending, what was brought kept; then placed
  const pending = [brought(made, both.replica("ts"), HOME, clock), brought(made, both.replica("ts"), HOME, clock)];
  for (const { to } of pending) {
    const uploads = join(to, "sessions", "chat", "chat:a", "workspace", "uploads");
    mkdirSync(join(uploads, ".."), { recursive: true });
    writeFileSync(uploads, "in the way");
  }
  takeBack(pending[0]!.to, join(pending[0]!.to, "stillfail.db"), 7);
  await takeBackSoon(pending[1]!.to, join(pending[1]!.to, "stillfail.db"), 7, binary!);
  const [x, y] = pending.map(({ to }) => leftBy(to));
  assert.equal(x.restored.pending, true);
  // (what failed is said in each one's words: Node's and Rust's)
  assert.match(y.restored.error, /^the chats are in; 2 of their files not placed yet: /);
  for (const r of [x, y]) r.restored.error = r.restored.error.replace(/yet: .*/, "yet: (said)");
  assert.deepEqual(y, x, "pending alike");
  for (const { to } of pending) rmSync(join(to, "sessions", "chat", "chat:a", "workspace", "uploads"));
  takeBack(pending[0]!.to, join(pending[0]!.to, "stillfail.db"), 8);
  await takeBackSoon(pending[1]!.to, join(pending[1]!.to, "stillfail.db"), 8, binary!);
  assert.deepEqual(leftBy(pending[1]!.to), leftBy(pending[0]!.to), "placed alike");
  // nothing waiting: nothing said
  assert.equal(await takeBackSoon(pending[1]!.to, join(pending[1]!.to, "stillfail.db"), 9, binary!), null);
  made.store.close();
});

// A chat made after the small tables were read whole, whose entries a pass reads before the store's note of its
// session reaches the export (made between one pass's told notes being taken and the next pass's snapshot): its thread
// is entered by its entries, and its session goes with it, or a copy taken back has the chat without its session.
test("a chat whose entries a pass reads before its session is told of is copied with its session, by both, and taken back whole", { skip }, async () => {
  const made = station();
  const both = new Both(made);
  await both.start();
  both.take();
  await both.drain();
  chat(made.store, made.data, "chat:c3", null, 3);
  made.store.startTurnFor("turn-c3", "chat:c3", "message", { profile: "cc", person: "p@x", thread: made.store.sessionThreads("chat:c3")[0]!.thread.id });
  made.store.endTurn("turn-c3", "completed", null, "all_done", null);
  made.store.setPin("p@x", "chat:c3", true);
  // (nothing told: the note of its session not yet come)
  both.take();
  const p = await both.drain(nothingTold());
  assert.equal(p.heads[HOME].chats, 4);
  await both.close();
  const clock = testClock();
  const keys = (to: string, sql: string) => {
    const d = new DatabaseSync(join(to, "stillfail.db"), { readOnly: true });
    const out = (d.prepare(sql).all() as { key: string }[]).map((r) => r.key);
    d.close();
    return out;
  };
  for (const which of ["ts", "mb"] as const) {
    const { to } = brought(made, both.replica(which), HOME, clock);
    if (which === "ts") takeBack(to, join(to, "stillfail.db"), 5);
    else await takeBackSoon(to, join(to, "stillfail.db"), 5, binary!);
    assert.deepEqual(keys(to, "SELECT key FROM sessions ORDER BY key"), ["chat:a", "chat:b", "chat:c3", "chat:gone"], `${which}: its sessions`);
    assert.deepEqual(keys(to, "SELECT DISTINCT ts.session AS key FROM thread_sessions ts LEFT JOIN sessions s ON s.key = ts.session WHERE s.key IS NULL"), [], `${which}: no chat without its session`);
    assert.deepEqual(keys(to, "SELECT session AS key FROM pins WHERE session = 'chat:c3'"), ["chat:c3"], `${which}: its pin`);
  }
  made.store.close();
});

// A level of a first copy asks where every file a place lacks is (246k transcript chunks on a real station): each hash
// looked at once, the files table read once, each candidate stat'ed in the program (it took 25 minutes of a core, the
// answer's keys searched one by one and each candidate asked of the shell). How long it takes is held by how it grows,
// not by a machine's milliseconds, which a CI runner running four test files at once more than quadruples: four times
// the hashes take at most twice four times as long (on pvg-office-1 before, 12,500 took 0.73 s and 50,000 17 s, 23
// times; now 0.16 s and 0.52 s).
test("the reader's export says where 50,000 files are, as the TypeScript did, in time that grows with them", { skip }, async (t) => {
  const data = dataDir("sources");
  const db = join(data, "stillfail.db");
  const store = Store.open(db, join(data, "archive"));
  const replica = join(data, "replica-mb");
  const mb = new MbExport(db, replica, data, {});
  await mb.ask({ type: "places", places });
  const chunks = join(replica, "chunks");
  const uploads = join(data, "uploads");
  mkdirSync(chunks, { recursive: true });
  mkdirSync(uploads, { recursive: true });
  mkdirSync(join(data, "a-dir"));
  const hash = (i: number) => i.toString(16).padStart(64, "0");
  const rows: [string, string][] = [];
  const expected: Record<string, string> = {};
  const hashes: string[] = [];
  for (let i = 0; i < 50_000; i++) {
    const h = hash(i);
    hashes.push(h);
    const kind = i % 10;
    const file = join(uploads, h);
    const chunk = join(chunks, h);
    if (kind <= 2) {
      // an attachment
      writeFileSync(file, "a");
      rows.push([file, h]);
      expected[h] = file;
    } else if (kind <= 5) {
      // a transcript's chunk
      writeFileSync(chunk, "c");
      expected[h] = chunk;
    } else if (kind === 6) {
      // both: the attachment first; its first path gone, a link to a file next
      writeFileSync(file, "a");
      writeFileSync(chunk, "c");
      const link = join(uploads, `${h}.link`);
      symlinkSync(file, link);
      rows.push([join(uploads, `${h}.gone`), h], [link, h]);
      expected[h] = link;
    } else if (kind === 7) {
      // a link to a folder and one to nothing: not files, the chunk is
      const toDir = join(uploads, `${h}.dir`);
      const dangling = join(uploads, `${h}.dangling`);
      symlinkSync(join(data, "a-dir"), toDir);
      symlinkSync(join(data, "nowhere", h), dangling);
      writeFileSync(chunk, "c");
      rows.push([toDir, h], [dangling, h]);
      expected[h] = chunk;
    } else if (kind === 8) {
      // in the table, its file gone and no chunk
      rows.push([join(uploads, `${h}.gone`), h]);
    }
    // (9: nowhere)
  }
  const st = new DatabaseSync(join(replica, "export.db"));
  st.exec("BEGIN");
  const put = st.prepare("INSERT INTO files (path, size, mtime, hash) VALUES (?, 1, 0, ?)");
  for (const [path, h] of rows) put.run(path, h);
  st.exec("COMMIT");
  st.close();
  // what the TypeScript said (reference/replica-export.ts sourceOf): statSync, links followed, the table's order
  const pathsOf = new Map<string, string[]>();
  for (const [path, h] of rows) pathsOf.set(h, [...(pathsOf.get(h) ?? []), path]);
  for (const h of hashes) {
    const of = (pathsOf.get(h) ?? []).sort();
    const found = [...of, join(chunks, h)].find((p) => { try { return statSync(p).isFile(); } catch { return false; } });
    assert.equal(found, expected[h], `${h}: the fixture`);
  }
  // each asked twice: said once
  const asked = [...hashes, ...hashes.filter((_, i) => i % 7 === 0)];
  const answer = await mb.ask({ type: "sources", hashes: asked });
  assert.deepEqual(Object.keys(answer), hashes.filter((h) => expected[h] !== undefined), "each found once, in the order asked");
  assert.deepEqual(answer, expected);
  // (the least of two asks of each: a moment the machine was busy elsewhere is not the program's)
  const took = async (n: number) => {
    let least = Infinity;
    for (let i = 0; i < 2; i++) {
      const start = performance.now();
      await mb.ask({ type: "sources", hashes: hashes.slice(0, n) });
      least = Math.min(least, performance.now() - start);
    }
    return least;
  };
  const quarter = await took(12_500);
  const whole = await took(50_000);
  t.diagnostic(`sources of 12,500 hashes: ${Math.round(quarter)} ms, of 50,000: ${Math.round(whole)} ms`);
  assert.ok(whole < 8 * quarter, `50,000 hashes took ${Math.round(whole)} ms, 12,500 ${Math.round(quarter)} ms: more than linear`);
  // a few, asked one by one of the table
  const few = [hash(0), hash(3), hash(6), hash(7), hash(8), hash(9), hash(6), "f".repeat(64)];
  assert.deepEqual(await mb.ask({ type: "sources", hashes: few }), Object.fromEntries(few.flatMap((h) => (expected[h] === undefined ? [] : [[h, expected[h]]]))));
  await mb.ask({ type: "close" });
  store.close();
});

test("reader export, Live and Archive share the full transcript chunk and restore the short tail", { skip }, async (t) => {
  const { zstdDecompressSync } = await import("node:zlib");
  const { CloudArchive } = await import("../src/replica/cloud-archive.ts");
  const { Catalog } = await import("../src/replica/catalog.ts");
  const { catalogAccess, deleteRoutes } = await import("../src/replica/catalog-access.ts");
  const { levelLive } = await import("../src/replica/live-publish.ts");
  const { readBackupConfig } = await import("../src/replica/backup-config.ts");
  const { archiveCatalog, archivedObject, published } = await import("./cloud-archive-catalog.ts");
  const { Bucket, targetConfig } = await import("./cloud-archive-fakes.ts");
  const data = dataDir("shared-transcript");
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const db = join(data, "stillfail.db");
  const store = Store.open(db, join(data, "archive"));
  const replica = join(data, "replica-live");
  let mb: MbExport | null = null;
  try {
    const key = "chat:a";
    const id = "shared-transcript";
    chat(store, data, key, null, 2);
    store.setRuntimeSessionId(key, id);
    const workspace = store.getSession(key)!.workspace;
    mkdirSync(workspace, { recursive: true });
    const dir = join(data, "transcripts", "claude", claudeProject(workspace)!);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, id + ".jsonl");
    const fullSize = 4 << 20;
    const size = fullSize + 572;
    const original = Buffer.from('{"text":"' + "0123456789abcdef".repeat(Math.ceil(size / 16)).slice(0, size - 12) + '"}\n');
    assert.equal(original.length, size);
    writeFileSync(path, original);
    store.setArchived(key, true, "p@x");

    const bucket = new Bucket();
    const backup = () => readBackupConfig(targetConfig());
    const target = backup().s3[0]!;
    const client = bucket.s3Client(target);
    const domain = { ws: HOME, origin: ORIGIN };
    const open = () => Catalog.open(client, HOME, ORIGIN, catalogAccess(store, target, HOME, ORIGIN, ORIGIN, [], backup));
    store.cloudDeleteRoutes = () => deleteRoutes(backup(), ORIGIN, [], HOME);
    const cloud = new CloudArchive({
      store, config: () => ({ dataDir: data, profiles: [] }), home: () => HOME, origin: () => ORIGIN, now: () => NOW,
      backup, client: () => client, transcriptCopy: () => path,
    });

    const exporter = new MbExport(db, replica, data, {});
    mb = exporter;
    await exporter.ask({ type: "places", places });
    let result = await exporter.ask({ type: "pass", told: { ...nothingTold(), transcripts: true } });
    while (result.more) result = await exporter.ask({ type: "pass", told: nothingTold() });
    const gen = genDir(ownDir(replica), HOME, readdirSync(join(ownDir(replica), HOME))[0]!);
    const head = JSON.parse(readFileSync(join(gen, "head.json"), "utf8")) as Head;
    const hashes = Object.keys(head.transcriptFiles ?? {});
    assert.equal(hashes.length, 2);
    const sources = async (wanted: string[]) => new Map<string, string>(Object.entries(await exporter.ask({ type: "sources", hashes: wanted })));
    const files = await sources(hashes);
    assert.equal((await levelLive(client, {
      head, batch: async (name) => readFileSync(join(gen, "log", name)), sources,
      loadTranscriptFiles: async () => head.transcriptFiles!,
    }, open, false, () => {})).behind, false);

    const live = await archiveCatalog(bucket, domain, target);
    const exported = await Promise.all(hashes.map(async (hash) => {
      const item = "b:s:" + hash;
      assert.equal(await live.get("c:" + hash), item);
      const physical = await archivedObject(live, item);
      const stored = await live.readSmall(item);
      assert.deepEqual(stored, readFileSync(files.get(hash)!), "the Live object matches the reader's stored chunk");
      assert.equal(bucket.writes.get(physical), 1);
      return { hash, physical, stored, raw: zstdDecompressSync(stored) };
    }));
    const full = exported.find((part) => part.raw.length === fullSize);
    const tail = exported.find((part) => part.raw.length === 572);
    assert.ok(full && tail, "the reader exports a full chunk and the short tail");
    assert.equal(full.physical, tail.physical, "Live packs both compressed chunks together");
    assert.deepEqual(full.raw, original.subarray(0, fullSize));
    assert.deepEqual(tail.raw, original.subarray(fullSize));

    const receipt = await cloud.seal(key, "r2");
    const { catalog, manifest } = await published(bucket, receipt, target);
    const transcript = manifest.transcripts.find((tr) => tr.path.endsWith(id + ".jsonl"));
    assert.ok(transcript);
    assert.equal(transcript.size, original.length);
    assert.equal(transcript.sha256, createHash("sha256").update(original).digest("hex"));
    assert.deepEqual(transcript.chunks.map((c) => c.rawSize), [fullSize, 572]);
    const [archivedFull, archivedTail] = transcript.chunks;
    assert.equal(archivedFull!.key, "c:" + full.hash);
    assert.equal(archivedFull!.storedSha256, full.hash);
    assert.equal(await archivedObject(catalog, archivedFull!.key), full.physical, "Archive reuses the Live full chunk");
    const tailHash = createHash("sha256").update(tail.raw).digest("hex");
    assert.equal(archivedTail!.key, "b:r:" + tailHash);
    assert.equal(archivedTail!.storedSha256, tailHash);
    assert.equal(archivedTail!.raw, true);
    assert.deepEqual(await catalog.readSmall(archivedTail!.key), tail.raw, "Archive's solid tail matches Live's decoded tail");
    const bundle = await archivedObject(catalog, archivedTail!.key);
    assert.equal(await archivedObject(catalog, manifest.chatBlob.key), bundle, "the short tail and chat share one bundle");
    const keys = (kind: string) => [...bucket.objects.keys()].filter((k) => k.startsWith(catalog.base + "/objects/" + kind + "/"));
    assert.notEqual(bundle, full.physical);
    assert.deepEqual(keys("cas"), []);
    assert.deepEqual(keys("bundle").sort(), [full.physical, bundle].sort());
    assert.deepEqual(keys("chat"), []);
    assert.equal(keys("head").length, 1);
    assert.equal(keys("log").length, head.batches.length);
    for (const path of [full.physical, bundle]) assert.equal(bucket.writes.get(path), 1);
    t.diagnostic(`Live stores ${full.stored.length} and ${tail.stored.length} bytes in one PUT`);
    t.diagnostic(`Archive reuses the full chunk and stores the ${tail.raw.length}-byte tail with the chat in one PUT`);

    assert.equal(await cloud.evictNow(key), true);
    assert.equal(existsSync(path), false);
    await cloud.bringBack(key);
    assert.deepEqual(readFileSync(path), original, "Archive restores the whole transcript");
  } finally {
    try {
      await mb?.ask({ type: "close" });
    } finally {
      store.close();
    }
  }
});

test("shared uploads follow the surviving session to a peer, including a missed deletion notice", { skip }, async () => {
  const made = station();
  const s = made.store;
  const thread = s.sessionThreads("chat:a")[0]!.thread.id;
  chat(s, made.data, "chat:c", null, 0);
  for (const k of ["chat:b", "chat:c"]) s.joinThread(thread, k, "chat");
  const path = Object.keys(made.files)[0]!;
  s.insertLetter({ thread, ts: "shared", authorKind: "agent", author: "chat:a", text: "shared",
    attachments: [{ path, name: "pic.png", size: 9 }], letter: { way: "out", title: "Picture", link: null } });
  const both = new Both(made);
  const sync = keeper(both);
  await both.start();
  try {
    await both.drain();
    const before = await sync();
    let old = path;
    for (const [key, next] of [["chat:a", "chat:b"], ["chat:b", "chat:c"]] as const) {
      const restart = key === "chat:b";
      if (restart) await both.close();
      const { withPreparedUploads } = await import("../src/sessions/shared-uploads.ts");
      const transfer = await withPreparedUploads(s, made.data, key, HOME, (transfers, apply) => {
        assert.equal(transfers.length, 1);
        const transfer = transfers[0]!;
        assert.equal(transfer.owner, next);
        assert.equal(transfer.from, old);
        s.deleteSession(key, true, undefined, undefined, transfers, apply);
        return transfer;
      });
      rmSync(old);
      old = transfer.to;
      if (restart) {
        await both.reopen();
        both.take();
      }
      await both.drain();
      const back = await sync();
      assert.equal(back.head.gen, before.head.gen);
      assert.deepEqual(back.files, before.files);
      const to = dataDir("shared");
      const db = join(to, "stillfail.db");
      Store.open(db, join(to, "archive"), testClock().clock).close();
      cpSync(back.dir, join(to, "restore", "copy", back.head.gen), { recursive: true });
      cpSync(join(back.dir, "..", "files"), join(to, "restore", "copy", "files"), { recursive: true });
      writeFileSync(join(to, "restore", "ready.json"), JSON.stringify({ origin: ORIGIN, workspace: HOME, gen: back.head.gen, name: "laptop", from: "x" }));
      assert.equal((await takeBackSoon(to, db, 5, binary!))?.gen, back.head.gen);
      const restored = new DatabaseSync(db, { readOnly: true });
      try {
        for (const [table, ts] of [["entries", "a.pic"], ["letters", "shared"]] as const) {
          const row = restored.prepare("SELECT author, attachments FROM " + table + " WHERE ts = ?").get(ts);
          if (table === "letters") assert.equal(row?.author, "chat:a");
          const target = JSON.parse(String(row?.attachments))[0].path;
          assert.equal(target, old.replace(made.data, to));
          assert.equal(readFileSync(target, "utf8"), "a picture");
        }
      } finally { restored.close(); }
      assert.equal((await both.pass()).wrote, 0);
    }
  } finally {
    await both.close();
    s.close();
  }
});

test("a deletion keeps its generation when a surviving thread reuses log rowids before export", { skip }, async () => {
  const made = station();
  const s = made.store;
  const kept = s.sessionThreads("chat:a")[0]!.thread.id;
  const gone = chat(s, made.data, "chat:tail", null, 3);
  const letter = (thread: number, author: string, ts: string) =>
    s.insertLetter({ thread, ts, authorKind: "agent", author, text: ts, letter: { way: "out", title: "Mail", link: null } });
  letter(gone, "chat:tail", "gone.letter");
  const both = new Both(made);
  const sync = keeper(both);
  await both.start();
  try {
    await both.drain();
    const before = await sync();
    const max = () => s.db.prepare("SELECT (SELECT MAX(rowid) FROM entries) AS e, (SELECT MAX(rowid) FROM letters) AS l").get()!;
    const old = max();
    s.deleteSession("chat:tail");
    s.insertMessage({ thread: kept, ts: "new.message", authorKind: "person", author: "lin@example.com", text: "new message" });
    letter(kept, "chat:a", "new.letter");
    // A later deletion reports higher tails. The first deletion still bounds the scan.
    s.deleteSession("chat:b");
    assert.ok(Number(max().e) < Number(old.e));
    assert.equal(max().l, old.l);
    await both.drain();
    await both.close();
    both.now += 60_000;
    await both.reopen();
    await both.drain();
    assert.deepEqual(readdirSync(join(ownDir(both.replica("mb")), HOME)), [before.head.gen]);
    const after = await keeper(both)();
    const { folded } = readCopy(after.dir);
    assert.equal(folded.table("entries").filter((r) => r.ts === "new.message").length, 1);
    assert.equal(folded.table("letters").filter((r) => r.ts === "new.letter").length, 1);
    assert.ok(!folded.table("entries").some((r) => r.thread === gone));
    assert.ok(!folded.table("letters").some((r) => r.thread === gone));
  } finally {
    await both.close();
    s.close();
  }
});
