import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { idOf } from "../src/drive/thumbs.ts";
import { hash } from "../src/jobs/remote.ts";
import { deleteSession } from "../src/sessions/lifecycle.ts";
import { Store } from "../src/store/store.ts";
import { Rig } from "./hub-fakes.ts";

function chat(store: Store, key: string, workspace: string, entries: string[], letters: string[] = []) {
  store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc", workspace, token: key, createdAt: 1, lastActiveAt: 1 });
  const thread = store.openThread("ember", "CHAT", key, null, null).id;
  store.joinThread(thread, key, "ember");
  store.db.prepare("UPDATE sessions SET archived_at = 2 WHERE key = ?").run(key);
  const paths = (files: string[]) => JSON.stringify(files.map((path) => ({ path, name: "private", size: 1 })));
  store.db.prepare(`INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at,attachments)
    VALUES (?,1,'message','1','person','p','private',1,?), (?,2,'message','2','person','p','last',2,NULL)`)
    .run(thread, paths(entries), thread);
  store.db.prepare(`INSERT INTO letters(thread,n,ts,author_kind,author,text,at,letter,attachments)
    VALUES (?,1,'3','agent','a','private',3,'{}',?), (?,2,'4','agent','a','last',4,'{}',NULL)`)
    .run(thread, paths(letters), thread);
  return thread;
}

function plan(store: Store, key: string) {
  const conv = store.cloudConversation(key);
  assert.equal(conv.blocked, null);
  return { ...conv, members: conv.members.map((m) => m.key), targets: [] };
}

test("offline deletion after eviction removes early attachments and caches and checks current repository ownership", async () => {
  const r = new Rig();
  const root = mkdtempSync(join(tmpdir(), "evicted-"));
  try {
    const repo = join(root, "repo");
    const alias = join(root, "alias");
    const uploads = join(repo, "uploads");
    mkdirSync(uploads, { recursive: true });
    symlinkSync(repo, alias, "dir");
    const name = (base: string) => "2026-12-10T10-00-00-abcdef-" + base + ".png";
    const file = (base: string) => join(uploads, name(base));
    const entry = file("entry"), letter = file("letter"), tracked = file("tracked"), shared = file("shared");
    const other = file("other"), user = join(uploads, "logo.png"), outside = join(root, name("outside")), link = file("link");
    const keep = [tracked, shared, other, user, outside, link];
    for (const p of [entry, letter, tracked, shared, other, user, outside]) writeFileSync(p, "data");
    symlinkSync(outside, link);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const thumb = join(r.dir, "thumbs");
    const served = join(r.dir, "remote", "served");
    for (const dir of [thumb, served]) mkdirSync(dir, { recursive: true });
    const caches = [join(thumb, idOf(entry) + ".p.jpg"), join(served, hash([letter]))];
    for (const p of caches) writeFileSync(p, "cache");
    chat(r.store, "a", repo, [entry, tracked, shared, user, outside, link], [letter, entry]);
    assert.ok(r.store.cloudEvict(plan(r.store, "a")));
    const remove = [entry, letter, ...caches];
    assert.ok([...remove, ...keep].every(existsSync));
    // Both protections appear after eviction.
    execFileSync("git", ["add", "--", tracked], { cwd: repo });
    chat(r.store, "b", alias, [], [join(alias, "uploads", name("shared"))]);
    await deleteSession(r.hub, "a");
    assert.ok(keep.every(existsSync));
    assert.deepEqual(remove.filter(existsSync), []);
  } finally {
    await r.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("offline cleanup protects parent and nested Git indexes and keeps files on Git errors", async () => {
  const r = new Rig();
  const root = mkdtempSync(join(tmpdir(), "evicted-git-"));
  try {
    const parent = join(root, "parent");
    const workspace = join(parent, "workspace");
    const uploads = join(workspace, "uploads");
    const nested = join(uploads, "nested");
    const plain = join(root, "plain");
    const broken = join(root, "broken");
    for (const dir of [nested, join(plain, "uploads"), join(broken, "uploads")]) mkdirSync(dir, { recursive: true });
    const upload = (dir: string, tag: string) => join(dir, `2026-12-10T10-00-00-abcdef-${tag}.png`);
    const parentTracked = upload(uploads, "parent");
    const nestedTracked = upload(nested, "nested");
    const untracked = upload(uploads, "untracked");
    const plainUpload = upload(join(plain, "uploads"), "plain");
    const brokenUpload = upload(join(broken, "uploads"), "broken");
    for (const file of [parentTracked, nestedTracked, untracked, plainUpload, brokenUpload]) writeFileSync(file, "data");
    for (const dir of [parent, nested, broken]) execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["add", "--", parentTracked], { cwd: parent });
    execFileSync("git", ["add", "--", nestedTracked], { cwd: nested });
    writeFileSync(join(broken, ".git", "index"), "corrupt index");
    chat(r.store, "parent", workspace, [parentTracked, nestedTracked, untracked]);
    chat(r.store, "plain", plain, [plainUpload]);
    chat(r.store, "broken", broken, [brokenUpload]);
    for (const key of ["parent", "plain", "broken"]) assert.ok(r.store.cloudEvict(plan(r.store, key)));
    // The station may have started in a Git command with a different index or a discovery ceiling.
    const overrides = { GIT_INDEX_FILE: join(root, "empty-index"), GIT_CEILING_DIRECTORIES: parent };
    const original = Object.fromEntries(Object.keys(overrides).map((name) => [name, process.env[name]]));
    try {
      Object.assign(process.env, overrides);
      for (const key of ["parent", "plain", "broken"]) await deleteSession(r.hub, key);
    } finally {
      for (const [name, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    assert.ok(existsSync(parentTracked), "keep the upload tracked in the parent repository");
    assert.ok(existsSync(nestedTracked), "keep the upload tracked in a nested repository");
    assert.ok(existsSync(brokenUpload), "keep the upload when Git cannot read its index");
    assert.ok(!existsSync(untracked), "remove the untracked upload in the parent repository");
    assert.ok(!existsSync(plainUpload), "remove the upload from a confirmed non-repository");
  } finally {
    await r.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("eviction retains only distinct paths across pages until chat restore or thread deletion", () => {
  const store = Store.open(":memory:");
  const db = store.db;
  try {
    const thread = chat(store, "a", "/repo", ["/one", "/one"], ["/one", "/two"]);
    db.prepare(`WITH RECURSIVE nums(n) AS (VALUES(3) UNION ALL SELECT n+1 FROM nums WHERE n < 505)
      INSERT INTO entries(thread,n,kind,author_kind,author,text,at,attachments)
      SELECT ?,n,'message','person','p','private',1,json_array(json_object('path','/p'||n)) FROM nums`).run(thread);
    const paths = () => db.prepare("SELECT * FROM evicted_attachments WHERE thread = ? ORDER BY path").all(thread);
    const evict = plan(store, "a");
    assert.equal(store.cloudEvict({ ...evict, maxArchivedAt: 0 }), false);
    assert.equal(paths().length, 0);
    db.exec("CREATE TRIGGER abort_evict BEFORE DELETE ON letters BEGIN SELECT RAISE(ABORT, 'rollback'); END");
    assert.throws(() => store.cloudEvict(evict), /rollback/);
    assert.equal(paths().length, 0);
    db.exec("DROP TRIGGER abort_evict");
    assert.ok(store.cloudEvict(evict));
    assert.deepEqual(paths().map((row) => row.path).sort(), ["/one", "/two", ...Array.from({ length: 502 }, (_, i) => "/p" + (i + 3))].sort());
    assert.deepEqual(Object.keys(paths()[0]!), ["thread", "path"]);
    store.cloudRestoreRows([thread], []);
    assert.equal(paths().length, 504);
    store.cloudChatBack([thread]);
    assert.equal(paths().length, 0);
    db.prepare("INSERT INTO evicted_attachments VALUES (?, '/old')").run(thread);
    db.prepare("INSERT OR REPLACE INTO threads(id,surface,channel,thread_ts,created_at) VALUES (?, 's','C','reused',1)").run(thread);
    assert.equal(paths().length, 0);
    db.prepare("INSERT INTO evicted_attachments VALUES (?, '/another')").run(thread);
    db.prepare("DELETE FROM threads WHERE id = ?").run(thread);
    assert.equal(paths().length, 0);
  } finally {
    store.close();
  }
});

test("only the last member can remove attachments, even if a member joins during cancellation", async () => {
  const r = new Rig();
  try {
    const thread = chat(r.store, "a", r.dir, ["/early"]);
    assert.ok(r.store.cloudEvict(plan(r.store, "a")));
    r.store.db.prepare("UPDATE entries SET attachments = ? WHERE thread = ?").run('[{"path":"/tail"}]', thread);
    chat(r.store, "b", r.dir, []);
    const thumbs = join(r.dir, "thumbs");
    mkdirSync(thumbs, { recursive: true });
    const files = ["/early", "/tail"].map((p) => join(thumbs, idOf(p) + ".jpg"));
    for (const p of files) writeFileSync(p, "cache");
    const offline = (): never => assert.fail("deletion must not fetch the archive");
    r.hub.cloudArchive = {
      chats: offline, transcripts: offline, attachment: offline, restoreForDeletion: offline, bringBack: offline, evicted: () => true,
      async cancelConversation() { r.store.joinThread(thread, "b", "ember"); },
      releaseConversation() {},
      kick() {},
    };
    await deleteSession(r.hub, "a");
    r.hub.cloudArchive = null;
    assert.ok(files.every(existsSync));
    await deleteSession(r.hub, "b");
    assert.deepEqual(files.filter(existsSync), []);
  } finally {
    await r.close();
  }
});

test("a failed deletion rolls back the paths, and a legacy eviction gives no authority to scan the repo", async () => {
  const r = new Rig();
  const repo = mkdtempSync(join(tmpdir(), "evicted-legacy-"));
  try {
    mkdirSync(join(repo, "uploads"));
    const file = join(repo, "uploads", "2026-12-10T10-00-00-abcdef-old.png");
    writeFileSync(file, "legacy");
    const thread = chat(r.store, "a", repo, [file]);
    assert.ok(r.store.cloudEvict(plan(r.store, "a")));
    const db = r.store.db;
    db.exec("CREATE TRIGGER abort_delete AFTER DELETE ON threads BEGIN SELECT RAISE(ABORT, 'rollback'); END");
    await assert.rejects(deleteSession(r.hub, "a"), /rollback/);
    assert.ok(existsSync(file));
    assert.equal(db.prepare("SELECT path FROM evicted_attachments WHERE thread = ?").get(thread)?.path, file);
    db.exec("DROP TRIGGER abort_delete; DELETE FROM evicted_attachments");
    await deleteSession(r.hub, "a");
    assert.ok(existsSync(file));
  } finally {
    await r.close();
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a sibling with a partially restored conversation or unreadable references protects external files", async () => {
  for (const cold of [true, false]) {
    const r = new Rig();
    const repo = mkdtempSync(join(tmpdir(), "evicted-shared-"));
    try {
      mkdirSync(join(repo, "uploads"));
      const file = join(repo, "uploads", "2026-12-10T10-00-00-abcdef-kept.png");
      writeFileSync(file, "kept");
      chat(r.store, "a", repo, [file]);
      assert.ok(r.store.cloudEvict(plan(r.store, "a")));
      const sibling = chat(r.store, "b", repo, []);
      if (cold) {
        assert.ok(r.store.cloudEvict(plan(r.store, "b")));
        r.store.cloudTranscriptsBack(["b"]);
      } else {
        r.store.db.prepare("UPDATE entries SET attachments = 'broken' WHERE thread = ?").run(sibling);
      }
      await deleteSession(r.hub, "a");
      assert.ok(existsSync(file));
    } finally {
      await r.close();
      rmSync(repo, { recursive: true, force: true });
    }
  }
});
