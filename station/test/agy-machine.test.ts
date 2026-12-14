// External Antigravity libraries are read-only, including when a writer still has a WAL open.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { agyConversations } from "../src/agents/agy.ts";
import { tr } from "../src/ops/i18n.ts";
import { agyMachineRoot } from "../src/read/machine.ts";
import { MbReader, pionBinary, type Answer } from "../src/read/mb-reader.ts";
import { withAgyMachineFiles } from "../src/sessions/agy-machine.ts";
import { continueMachineSession, deleteSession } from "../src/sessions/lifecycle.ts";
import { Store } from "../src/store/store.ts";
import { codeProblems } from "./notice-code-check.ts";

const id = "aaaaaaaa-0000-4000-8000-000000000001";
const input = [
  { type: "USER_INPUT", content: "<USER_REQUEST>old question</USER_REQUEST>\nprivate metadata", created_at: "2026-10-01T00:00:00Z" },
  { type: "TOOL_RESULT", content: "private tool output" },
  { type: "PLANNER_RESPONSE", content: "old answer", thinking: "private reasoning" },
];

function library(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-machine-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gemini = join(root, "gemini");
  const product = join(gemini, "antigravity");
  const source = join(product, "conversations", id + ".db");
  const log = join(product, "brain", id, ".system_generated", "logs", "transcript.jsonl");
  mkdirSync(dirname(log), { recursive: true });
  mkdirSync(dirname(source), { recursive: true });
  writeFileSync(log, input.map(m => JSON.stringify(m)).join("\n") + "\n");
  const db = new DatabaseSync(source);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE trajectory_meta(cascade_id TEXT, trajectory_id TEXT)");
  db.prepare("INSERT INTO trajectory_meta VALUES (?, ?)").run(id, id);
  return { root, gemini, source, log, db };
}

test("only an owner in the home workspace can request the external Antigravity library", () => {
  const savedHome = process.env.HOME;
  const savedGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  try {
    delete process.env.ANTIGRAVITY_GEMINI_DIR;
    assert.ok(agyMachineRoot({ role: "owner", home: true }).agyRoot);
    delete process.env.HOME;
    assert.equal(agyMachineRoot({ role: "owner", home: true }).agyRoot, join(homedir(), ".gemini"));
    for (const viewer of [{ role: "owner", home: false }, { role: "owner" }, { role: "admin", home: true }, { role: "member", home: true }])
      assert.deepEqual(agyMachineRoot(viewer), {});
  } finally {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR; else process.env.ANTIGRAVITY_GEMINI_DIR = savedGemini;
  }
});

test("import includes live WAL state, filters chat history and preserves occupied files", async t => {
  const { root, source, log, db } = library(t);
  const home = join(root, "profile");
  const native = join(agyConversations(home), id + ".db");
  const words = join(home, "agy", "sessions", id + ".jsonl");
  const sources = [source, source + "-wal", log];
  const before = sources.map(path => readFileSync(path));
  try {
    await assert.rejects(withAgyMachineFiles(id, source, home, "en", async () => { throw Error("store failed"); }, () => false), /store failed/);
    assert.equal(existsSync(native), false);
    assert.equal(existsSync(words), false);
    let registered = false;
    await withAgyMachineFiles(id, source, home, "en", async path => {
      const copied = new DatabaseSync(native, { readOnly: true });
      try { assert.equal(copied.prepare("SELECT cascade_id FROM trajectory_meta").get()?.cascade_id, id); }
      finally { copied.close(); }
      assert.equal(path, words);
      assert.deepEqual(readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)),
        [{ type: "user", text: "old question", time: Date.parse(input[0]!.created_at!) }, { type: "assistant", text: "old answer" }]);
      registered = true;
    }, () => registered);
    writeFileSync(words, "continued in this profile");
    const keep = readFileSync(native);
    await assert.rejects(
      withAgyMachineFiles(id, source, home, "en", async () => assert.fail("already using this ID"), () => false),
      { message: tr("en", "station.session.agyAlreadyInProfile") },
    );
    await assert.rejects(
      withAgyMachineFiles(id, source, home, "zh", async () => assert.fail("already using this ID"), () => false),
      { message: tr("zh", "station.session.agyAlreadyInProfile") },
    );
    assert.deepEqual(readFileSync(native), keep);
    assert.equal(readFileSync(words, "utf8"), "continued in this profile");
    assert.deepEqual(sources.map(path => readFileSync(path)), before);
  } finally { db.close(); }
});

test("station build bundles the snapshot helper", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(pkg.scripts.build, /assets\/agents\/agy-machine-snapshot\.mjs/);
});

test("import errors are localized and never leak local paths or SQLite internals", async t => {
  const { root, source, db } = library(t);
  db.close();
  const home = join(root, "profile");
  writeFileSync(source + "-journal", "active");
  await assert.rejects(
    withAgyMachineFiles(id, source, home, "en", async () => assert.fail("should not commit"), () => false),
    { message: tr("en", "station.session.agyUpdating") },
  );
  await assert.rejects(
    withAgyMachineFiles(id, source, home, "zh", async () => assert.fail("should not commit"), () => false),
    { message: tr("zh", "station.session.agyUpdating") },
  );
  assert.equal(existsSync(join(agyConversations(home), ".machine-import-" + id)), false);
  // Corrupt database produces the localized unreadable message without leaking paths or SQLite text.
  rmSync(source + "-journal", { force: true });
  writeFileSync(source, "not a sqlite file");
  await assert.rejects(
    withAgyMachineFiles(id, source, home, "en", async () => assert.fail("should not commit"), () => false),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message, tr("en", "station.session.agyUnreadable"));
      assert.doesNotMatch(err.message, /SQLITE|agy-machine-snapshot|source\.db|ENOENT/);
      return true;
    },
  );
});

test("deleting an imported Antigravity session removes its profile database so re-import succeeds", async t => {
  const { root, source, db } = library(t);
  db.close();
  const dataDir = join(root, "data");
  const profileHome = join(dataDir, "homes", "agy-own");
  mkdirSync(profileHome, { recursive: true });
  const store = Store.open(join(dataDir, "stillfail.db"), join(dataDir, "archive"));
  const profile = { id: "agy-own", name: "AGY", runtimes: ["agy"], home: profileHome, models: ["gemini-4-neon"], model: "gemini-4-neon" };
  let ts = 1000;
  const hub: any = {
    store,
    homeWorkspace: () => "",
    internal: true,
    config: () => ({ dataDir, profiles: [profile] }),
    profilesIn: () => [profile],
    accounts: { pick: () => profile },
    live: { counted: async () => 2, flushUsage: async () => {}, forget: () => {} },
    cold: {},
    dropActor: () => undefined,
    waitRestore: async () => {},
    forgetIdleMeasured: () => {},
    clearProjectsTold: () => {},
    closed: () => {},
    opened: () => {},
    now: () => 1_700_000_000_000,
    nextTs: () => String(++ts),
    deps: { projectsOn: () => false },
    places: { directory: async () => {} },
  };
  const found = { runtime: "agy" as const, id, cwd: "", title: null, first: "old question", model: null, updatedAt: 1, size: 1, session: null, path: source };
  const roots = { claude: join(root, "claude"), codex: join(root, "codex") };
  try {
    const [key1, thread1] = await continueMachineSession(hub, roots, found, "lin@example.com", "en", null);
    const imported = store.entriesBefore(thread1.id, null, 1)[0]!;
    assert.deepEqual(imported.noticeCode, { key: "station.session.imported", args: { runtime: "Antigravity CLI", link: `?history=${key1}&entry=1` } });
    assert.deepEqual(codeProblems(imported.noticeCode, imported.text!), []);
    const nativeDb = join(agyConversations(profileHome), id + ".db");
    const words = join(profileHome, "agy", "sessions", id + ".jsonl");
    assert.equal(existsSync(nativeDb), true);
    assert.equal(existsSync(words), true);
    await deleteSession(hub, key1);
    assert.equal(existsSync(nativeDb), false);
    assert.equal(existsSync(words), false);
    const [key2] = await continueMachineSession(hub, roots, found, "lin@example.com", "en", null);
    assert.notEqual(key2, key1);
    assert.equal(existsSync(nativeDb), true);
  } finally {
    store.close();
  }
});

const binary = pionBinary();
test("the native picker lists Claude Code, Codex and paired Antigravity conversations and ranks WAL writes", { skip: !binary }, async t => {
  const { root, gemini, source, log, db } = library(t);
  // Give the main .db file an old mtime while keeping its -wal fresh so recency must follow WAL/transcript writes.
  const oldSec = 1_700_000_000;
  const midSec = 1_700_050_000;
  const newSec = 1_700_100_000;
  utimesSync(source, oldSec, oldSec);
  utimesSync(log, oldSec, oldSec);
  utimesSync(source + "-wal", newSec, newSec);
  const store = Store.open(join(root, "stillfail.db"), join(root, "archive"));
  const reader = new MbReader(binary!, root);
  const roots = { claude: join(root, "claude"), codex: join(root, "codex") };
  const claudeId = "11111111-0000-4000-8000-000000000010";
  const codexId = "22222222-0000-4000-8000-000000000020";
  mkdirSync(join(roots.claude, "proj"), { recursive: true });
  const claudeFile = join(roots.claude, "proj", claudeId + ".jsonl");
  writeFileSync(claudeFile, JSON.stringify({ type: "user", cwd: root, message: { content: "claude task" } }) + "\n");
  utimesSync(claudeFile, midSec, midSec);
  mkdirSync(join(roots.codex, "2026", "10", "01"), { recursive: true });
  const codexFile = join(roots.codex, "2026", "10", "01", `rollout-2026-10-01T00-00-00-${codexId}.jsonl`);
  writeFileSync(codexFile, [
    { type: "session_meta", payload: { id: codexId, cwd: root } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "codex task" }] } },
  ].map(r => JSON.stringify(r)).join("\n") + "\n");
  utimesSync(codexFile, midSec - 10, midSec - 10);
  let next = 0;
  const read = async (op: string, args: object) => {
    const result = once(reader, "message");
    reader.postMessage({ id: ++next, op, args: { ...args, roots }, lang: "en", names: [], processes: [], clientKeys: [] });
    const [answer] = await result as [Answer];
    if (answer.error) throw Object.assign(new Error(answer.error), { status: answer.status });
    return JSON.parse(answer.body?.toString() ?? answer.text!);
  };
  const all = async (args: object) => (await read("machineSessions", args)).sessions as { runtime: string; id: string; updatedAt: number; path?: string }[];
  try {
    await once(reader, "message"); // ready
    const missing = "bbbbbbbb-0000-4000-8000-000000000002";
    writeFileSync(join(dirname(source), missing + ".db"), "no transcript");
    if (process.platform !== "win32") symlinkSync(source, join(dirname(source), "cccccccc-0000-4000-8000-000000000003.db"));
    // Without agyRoot, Claude Code and Codex still appear while external Antigravity sessions stay hidden.
    const withoutAgy = await all({});
    assert.deepEqual(withoutAgy.map(s => s.runtime).sort(), ["claude", "codex"]);
    // With agyRoot, all three runtimes appear together and the WAL-updated Antigravity row sorts first.
    const withAgy = await all({ agyRoot: gemini });
    assert.deepEqual(withAgy.map(s => s.runtime), ["agy", "claude", "codex"]);
    assert.equal(withAgy[0]!.id, id);
    assert.ok(withAgy[0]!.updatedAt >= newSec * 1000, `expected WAL mtime >= ${newSec * 1000}, got ${withAgy[0]!.updatedAt}`);
    assert.equal(withAgy[0]!.path, undefined);
    const args = { runtime: "agy", id, lang: "en" };
    await assert.rejects(read("machineSession", args), { status: 404 });
    const preview = await read("machineSession", { ...args, agyRoot: gemini });
    assert.deepEqual(preview.said.map((m: { text: string }) => m.text), ["old question", "old answer"]);
    assert.equal(preview.total, 2);
    await assert.rejects(read("machineSession", { ...args, id: "../" + id, agyRoot: gemini }), { status: 404 });
  } finally { await reader.terminate(); store.close(); db.close(); }
});
