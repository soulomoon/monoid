// A team skill's life from a page (src/share/memory.ts `create`, `remove`, `edit`'s `resolveConflict`; POST, DELETE and
// PUT /memory): made, deleted whole or a copy kept beside it dropped, a copy taken in its place, each refused where it
// is not a person's to do, and brought to the other stations of the workspace, a deletion never coming back.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Admin } from "../src/api/admin.ts";
import { Refused, type Request } from "../src/api/request.ts";
import { Cloud } from "../src/cloud/state.ts";
import { conflictPath, FILE_MOST, MemorySync, sharesSkill, skillName } from "../src/share/memory.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const NAMES: Record<string, string> = { [A]: "work-station", [B]: "laptop-studio" };
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

function world(shared: Set<string> = new Set()) {
  const peers = [A, B].map((id) => ({ id, name: NAMES[id]! }));
  const stations = new Map<string, { data: string; home: string; sync: MemorySync }>();
  for (const id of [A, B]) {
    const cloud = Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() {
        return { station: id, name: NAMES[id], workspace: "w", workspace_name: "w", peers, revocations: [], joined: [] } as any;
      },
      listen() {
        return () => {};
      },
    })) as Cloud;
    const data = mkdtempSync(join(tmpdir(), "memory-life-"));
    const home = join(data, "agent");
    mkdirSync(join(home, "skills"), { recursive: true });
    const sync = new MemorySync({
      data, cloud, agentHome: () => home, still: true, watch: () => ({ close() {}, on() {} }),
      sharedSkill: (name) => id === A && shared.has(name),
      ask: async (to, ws, request) => JSON.parse(JSON.stringify(await stations.get(to)!.sync.handle(id, request, ws))),
    });
    stations.set(id, { data, home, sync });
  }
  const done = async () => {
    for (const s of stations.values()) await s.sync.stop();
    for (const s of stations.values()) rmSync(s.data, { recursive: true, force: true });
  };
  return { a: stations.get(A)!, b: stations.get(B)!, done };
}

const refused = async (p: Promise<unknown>, status: number, key?: string) => {
  await assert.rejects(p, (e: unknown) => e instanceof Refused && e.status === status && (key === undefined || e.errorCode?.key === key));
};
const SKILL = "---\nname: deploy-checklist\ndescription: 项目记忆：how we ship\n---\n\n- tag the release\n";

test("a skill made from a page is written 0644 and reaches the other station; its name is never taken twice", async () => {
  const w = world();
  try {
    const done = await w.a.sync.create(null, "deploy-checklist", SKILL);
    assert.deepEqual(done, { path: "skills/deploy-checklist/SKILL.md", hash: sha(SKILL), size: Buffer.byteLength(SKILL) });
    const file = join(w.a.home, "skills", "deploy-checklist", "SKILL.md");
    assert.equal(readFileSync(file, "utf8"), SKILL);
    assert.equal(statSync(file).mode & 0o777, 0o644);
    await w.a.sync.levelNow();
    assert.equal(readFileSync(join(w.b.home, "skills", "deploy-checklist", "SKILL.md"), "utf8"), SKILL);
    // There already: as it is, in another case, as a file, as a link.
    await refused(w.a.sync.create(null, "deploy-checklist", "x"), 409, "station.refused.memory.exists");
    await refused(w.a.sync.create(null, "Deploy-Checklist", "x"), 409, "station.refused.memory.exists");
    writeFileSync(join(w.a.home, "skills", "notes"), "a file\n");
    await refused(w.a.sync.create(null, "notes", "x"), 409, "station.refused.memory.exists");
    const elsewhere = mkdtempSync(join(tmpdir(), "memory-life-link-"));
    symlinkSync(elsewhere, join(w.a.home, "skills", "borrowed"));
    await refused(w.a.sync.create(null, "borrowed", "x"), 409, "station.refused.memory.exists");
    assert.equal(existsSync(join(elsewhere, "SKILL.md")), false);
    rmSync(elsewhere, { recursive: true, force: true });
    assert.equal(readFileSync(file, "utf8"), SKILL);
  } finally {
    await w.done();
  }
});

test("a name that is no team skill's, or text past FILE_MOST, is refused and nothing is made", async () => {
  const w = world();
  try {
    for (const n of ["", ".hidden", "a/b", "a\\b", "..", "con", "node_modules", "Node_Modules", "stillfail-chats", "STILLFAIL-BROWSER", "trailing.", 7, null]) {
      assert.equal(skillName(n), false, String(n));
      await refused(w.a.sync.create(null, n, "x"), 400);
    }
    await refused(w.a.sync.create(null, "release-notes", 12), 400);
    await refused(w.a.sync.create(null, "release-notes", "汉".repeat(Math.floor(FILE_MOST / 3) + 1)), 413, "station.refused.memory.tooLarge");
    assert.equal(existsSync(join(w.a.home, "skills", "release-notes")), false);
  } finally {
    await w.done();
  }
});

test("a skill deleted from a page goes from every station and does not come back", async () => {
  const w = world();
  try {
    await w.a.sync.create(null, "release-notes", "---\nname: release-notes\n---\n\nbody\n");
    mkdirSync(join(w.a.home, "skills", "release-notes", "refs"));
    writeFileSync(join(w.a.home, "skills", "release-notes", "refs", "style.md"), "- short\n");
    await w.a.sync.levelNow();
    assert.equal(readFileSync(join(w.b.home, "skills", "release-notes", "refs", "style.md"), "utf8"), "- short\n");
    await w.b.sync.remove(null, "skills/release-notes", null);
    assert.equal(existsSync(join(w.b.home, "skills", "release-notes")), false);
    await w.b.sync.levelNow();
    assert.equal(existsSync(join(w.a.home, "skills", "release-notes")), false);
    // (each station brought level again, either way first: what was deleted stays deleted)
    await w.a.sync.levelNow();
    await w.b.sync.levelNow();
    assert.equal(existsSync(join(w.a.home, "skills", "release-notes")), false);
    assert.equal(existsSync(join(w.b.home, "skills", "release-notes")), false);
    // (each file of it a deletion on both: a record of nothing made after the version deleted, which an older copy
    // brought later does not come after)
    for (const s of [w.a, w.b]) {
      const { files } = await s.sync.handle(B, { method: "memory.get" }, "w");
      for (const path of ["skills/release-notes/SKILL.md", "skills/release-notes/refs/style.md"]) {
        assert.equal(files[path].hash, "", path);
        assert.equal(files[path].prev.length > 0, true, path);
      }
    }
    await refused(w.a.sync.remove(null, "skills/release-notes", null), 404);
  } finally {
    await w.done();
  }
});

test("what is not a person's to delete is refused and left as it is", async () => {
  const shared = new Set(["shared-skill"]);
  const w = world(shared);
  try {
    for (const p of ["MEMORY.md", "PROJECTS.jsonl", "skills", "skills/", "skills/stillfail-chats", "skills/.hidden", "skills/a/b/c", "skills/x/SKILL.md", "skills/x/notes.md", "../x", 7, null]) {
      await refused(w.a.sync.remove(null, p, null), 400);
    }
    const make = async (name: string) => {
      await w.a.sync.create(null, name, `---\nname: ${name}\n---\n`);
      return join(w.a.home, "skills", name);
    };
    // A key kept beside a skill: this machine's alone.
    const keyed = await make("keyed");
    writeFileSync(join(keyed, "host.key"), "secret\n");
    chmodSync(join(keyed, "host.key"), 0o600);
    await refused(w.a.sync.remove(null, "skills/keyed", null), 403, "station.refused.memory.privateFile");
    assert.equal(readFileSync(join(keyed, "host.key"), "utf8"), "secret\n");
    // A link in it, and the skill a link itself (borrowed): deleted where it is kept.
    const linked = await make("linked");
    const elsewhere = mkdtempSync(join(tmpdir(), "memory-life-link-"));
    writeFileSync(join(elsewhere, "SKILL.md"), "theirs\n");
    symlinkSync(join(elsewhere, "SKILL.md"), join(linked, "theirs.md"));
    await refused(w.a.sync.remove(null, "skills/linked", null), 403, "station.refused.memory.linkedSkill");
    symlinkSync(elsewhere, join(w.a.home, "skills", "borrowed"));
    await refused(w.a.sync.remove(null, "skills/borrowed", null), 403, "station.refused.memory.linkedSkill");
    assert.equal(readFileSync(join(elsewhere, "SKILL.md"), "utf8"), "theirs\n");
    rmSync(elsewhere, { recursive: true, force: true });
    // Shared from this station: its sharing stopped first.
    await make("shared-skill");
    await refused(w.a.sync.remove(null, "skills/shared-skill", null), 409, "station.refused.memory.sharedSkill");
    assert.equal(existsSync(join(w.a.home, "skills", "shared-skill", "SKILL.md")), true);
    shared.delete("shared-skill");
    await w.a.sync.remove(null, "skills/shared-skill", null);
    assert.equal(existsSync(join(w.a.home, "skills", "shared-skill")), false);
    // A baseHash names a file: not a whole skill.
    await refused(w.a.sync.remove(null, "skills/keyed", A), 400);
  } finally {
    await w.done();
  }
});

test("a copy kept beside a skill is dropped (保留当前) or taken in its place (采用冲突) at once; a stale read drops nothing", async () => {
  const w = world();
  try {
    await w.a.sync.create(null, "deploy-checklist", SKILL);
    const dir = join(w.a.home, "skills", "deploy-checklist");
    const theirs = "---\nname: deploy-checklist\ndescription: 项目记忆：how we ship\n---\n\n- tag the release\n- write notes\n";
    writeFileSync(join(dir, "SKILL.conflict-laptop-studio.md"), theirs);
    writeFileSync(join(dir, "SKILL.conflict-work-station.md"), "older\n");
    await w.a.sync.levelNow();
    assert.equal(readFileSync(join(w.b.home, "skills", "deploy-checklist", "SKILL.conflict-laptop-studio.md"), "utf8"), theirs);
    assert.equal(conflictPath("skills/deploy-checklist/SKILL.conflict-laptop-studio.md"), true);
    assert.equal(conflictPath("skills/deploy-checklist/skill.CONFLICT-x.md"), true);
    for (const p of ["skills/deploy-checklist/SKILL.conflict-.md", "skills/deploy-checklist/SKILL.md", "skills/stillfail-chats/SKILL.conflict-x.md"]) assert.equal(conflictPath(p), false, p);

    // 保留当前: the copy dropped, with the version read; a stale one refused, the copy kept.
    await refused(w.a.sync.remove(null, "skills/deploy-checklist/SKILL.conflict-work-station.md", sha("what I read\n")), 409, "station.refused.memory.changed");
    assert.equal(existsSync(join(dir, "SKILL.conflict-work-station.md")), true);
    await w.a.sync.remove(null, "skills/deploy-checklist/SKILL.conflict-work-station.md", sha("older\n"));
    assert.equal(existsSync(join(dir, "SKILL.conflict-work-station.md")), false);
    await refused(w.a.sync.remove(null, "skills/deploy-checklist/SKILL.conflict-work-station.md", null), 404);

    // 采用冲突: written with the hash read, a stale one refused and the copy kept.
    const copy = "skills/deploy-checklist/SKILL.conflict-laptop-studio.md";
    await refused(w.a.sync.edit(null, "skills/deploy-checklist/SKILL.md", theirs, sha("what I read\n"), copy), 409, "station.refused.memory.changed");
    assert.equal(existsSync(join(dir, "SKILL.conflict-laptop-studio.md")), true);
    assert.equal(readFileSync(join(dir, "SKILL.md"), "utf8"), SKILL);
    // (a copy of another skill, or not a copy at all: refused before anything is written)
    await w.a.sync.create(null, "release-notes", "x\n");
    await refused(w.a.sync.edit(null, "skills/release-notes/SKILL.md", "y\n", undefined, copy), 400);
    await refused(w.a.sync.edit(null, "skills/deploy-checklist/SKILL.md", "y\n", undefined, "skills/deploy-checklist/notes.md"), 400);
    assert.equal(readFileSync(join(dir, "SKILL.md"), "utf8"), SKILL);
    await w.a.sync.edit(null, "skills/deploy-checklist/SKILL.md", theirs, sha(SKILL), copy);
    assert.equal(readFileSync(join(dir, "SKILL.md"), "utf8"), theirs);
    assert.equal(existsSync(join(dir, "SKILL.conflict-laptop-studio.md")), false);
    await w.a.sync.levelNow();
    assert.equal(readFileSync(join(w.b.home, "skills", "deploy-checklist", "SKILL.md"), "utf8"), theirs);
    assert.equal(existsSync(join(w.b.home, "skills", "deploy-checklist", "SKILL.conflict-laptop-studio.md")), false);
    assert.equal(existsSync(join(w.b.home, "skills", "deploy-checklist", "SKILL.conflict-work-station.md")), false);
    await w.b.sync.levelNow();
    assert.equal(existsSync(join(dir, "SKILL.conflict-laptop-studio.md")), false);

    // A copy gone meanwhile leaves the save as it is (手动合并 saved after another device settled it).
    await w.a.sync.edit(null, "skills/deploy-checklist/SKILL.md", "merged\n", sha(theirs), copy);
    assert.equal(readFileSync(join(dir, "SKILL.md"), "utf8"), "merged\n");
    // A private copy is this machine's: neither taken in nor dropped.
    writeFileSync(join(dir, "SKILL.conflict-x.md"), "mine\n");
    chmodSync(join(dir, "SKILL.conflict-x.md"), 0o600);
    await refused(w.a.sync.edit(null, "skills/deploy-checklist/SKILL.md", "y\n", undefined, "skills/deploy-checklist/SKILL.conflict-x.md"), 403, "station.refused.memory.privateFile");
    await refused(w.a.sync.remove(null, "skills/deploy-checklist/SKILL.conflict-x.md", null), 403, "station.refused.memory.privateFile");
    assert.equal(readFileSync(join(dir, "SKILL.md"), "utf8"), "merged\n");
  } finally {
    await w.done();
  }
});

/// A request of the memory's routes as a member's device asks it of the admin API (`role` theirs), its status and body.
async function ask(memory: MemorySync, method: string, query: [string, string][], body: unknown, role = "owner"): Promise<{ status: number; body: any }> {
  const admin = new Admin({ names: new Map(), read: async () => "{}", data: tmpdir() } as any, { agents: { memory } as any });
  const r: Request = {
    method, path: "/memory", query, headers: {}, body: Buffer.from(body === null ? "" : JSON.stringify(body)), lang: "en",
    viewer: { sub: "u", email: "lin@example.com", name: "Lin", role, workspace: "w", device: "d", home: true },
  };
  const answer = await admin.handle(r);
  const parts: Buffer[] = [];
  if (Buffer.isBuffer(answer.body)) parts.push(answer.body);
  else for await (const chunk of answer.body as AsyncIterable<Uint8Array>) parts.push(Buffer.from(chunk));
  return { status: answer.status, body: JSON.parse(Buffer.concat(parts).toString("utf8")) };
}

test("POST and DELETE /memory through the admin API: their own refusals coded, a read-only member refused first", async () => {
  const w = world(new Set(["shared-skill"]));
  try {
    const m = w.a.sync;
    assert.equal((await ask(m, "POST", [], { name: "release-notes", text: "x\n" }, "viewer")).status, 403);
    assert.equal(existsSync(join(w.a.home, "skills", "release-notes")), false);
    const made = await ask(m, "POST", [], { name: "release-notes", text: "x\n" });
    assert.equal(made.status, 200);
    assert.deepEqual(made.body, { ok: true, path: "skills/release-notes/SKILL.md", hash: sha("x\n"), size: 2 });
    const again = await ask(m, "POST", [], { name: "release-notes", text: "y\n" });
    assert.equal(again.status, 409);
    assert.deepEqual(again.body, { error: "a skill of that name is there already", errorCode: { key: "station.refused.memory.exists" } });
    assert.deepEqual(await ask(m, "POST", [], { name: "../x", text: "y\n" }), { status: 400, body: { error: "not a name of a skill a person makes" } });
    await m.create(null, "shared-skill", "x\n");
    const sharedNow = await ask(m, "DELETE", [["path", "skills/shared-skill"]], null);
    assert.equal(sharedNow.status, 409);
    assert.deepEqual(sharedNow.body.errorCode, { key: "station.refused.memory.sharedSkill" });
    assert.equal((await ask(m, "DELETE", [["path", "skills/release-notes"]], null, "viewer")).status, 403);
    assert.equal((await ask(m, "DELETE", [["path", "MEMORY.md"]], null)).status, 400);
    assert.equal((await ask(m, "DELETE", [], null)).status, 400);
    assert.deepEqual(await ask(m, "DELETE", [["path", "skills/release-notes"]], null), { status: 200, body: { ok: true } });
    assert.deepEqual(await ask(m, "DELETE", [["path", "skills/release-notes"]], null), { status: 404, body: { error: "no such skill" } });
    // PUT's `resolveConflict`, through the route.
    writeFileSync(join(w.a.home, "skills", "shared-skill", "SKILL.conflict-laptop-studio.md"), "theirs\n");
    const taken = await ask(m, "PUT", [], { path: "skills/shared-skill/SKILL.md", text: "theirs\n", baseHash: sha("x\n"), resolveConflict: "skills/shared-skill/SKILL.conflict-laptop-studio.md" });
    assert.equal(taken.status, 200);
    assert.equal(existsSync(join(w.a.home, "skills", "shared-skill", "SKILL.conflict-laptop-studio.md")), false);
  } finally {
    await w.done();
  }
});

test("a skill shared from the station is told in any case, as macOS's and Windows' file systems name it", () => {
  const shared = { "Deploy-Checklist": { id: "sh-1" }, "release-notes": "sh-2" };
  assert.equal(sharesSkill(shared, "deploy-checklist"), true);
  assert.equal(sharesSkill(shared, "RELEASE-NOTES"), true);
  assert.equal(sharesSkill(shared, "weekly"), false);
  for (const none of [null, undefined, "x", ["deploy-checklist"]]) assert.equal(sharesSkill(none, "deploy-checklist"), false);
});
