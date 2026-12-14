import assert from "node:assert/strict";
import { test } from "node:test";
import { Admin } from "../src/api/admin.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { Rig } from "./hub-fakes.ts";

function makeReq(
  method: string,
  path: string,
  body: unknown,
  viewer: { email: string; sub: string; workspace: string; role?: string },
  headers: Record<string, string> = {},
): any {
  const raw = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), "utf8");
  return {
    method,
    path,
    query: [],
    headers,
    body: raw,
    viewer: { email: viewer.email, sub: viewer.sub, workspace: viewer.workspace, role: viewer.role ?? "member" },
    lang: "en",
  };
}

const fakeReaders = (data: string): any => ({
  data,
  names: new Map<string, string>(),
  read: async () => "{}",
  readBytes: async () => Buffer.from("{}"),
});

function seedTaggedThread(
  r: Rig,
  opts: { key: string; ws: string | null; tags: string[]; archived?: boolean; locked?: boolean },
): number {
  const now = r.store.now();
  r.store.insertSession({
    key: opts.key,
    connect: "chat",
    runtime: "claude",
    profile: "cc",
    workspace: r.dir,
    token: `tok-${opts.key}`,
    createdAt: now,
    lastActiveAt: now,
    ws: opts.ws,
  });
  if (opts.archived) {
    r.store.db.prepare("UPDATE sessions SET archived_at = ?, archived_by = 'manual' WHERE key = ?").run(now, opts.key);
  }
  const thread = r.store.openThread("chat", "CHAT", opts.key, null, null);
  r.store.db.prepare("INSERT INTO thread_sessions(thread, session, connect, joined_at) VALUES(?, ?, 'chat', ?)").run(thread.id, opts.key, now);
  r.store.db
    .prepare("UPDATE threads SET tags = ?, project_locked = ? WHERE id = ?")
    .run(JSON.stringify(opts.tags), opts.locked ? 1 : 0, thread.id);
  return thread.id;
}

test("POST /tags/rename and /tags/delete update >500 threads, archived & locked threads, deduplicate, and emit change events", async () => {
  const r = new Rig({ link: true, workspaces: ["ws-1"], projectsOn: () => true });
  r.raw.profiles = [{ id: "cc", runtime: "claude", home: "homes/cc", models: ["claude-opus-4-6"] }];
  r.config = hubConfig(r.raw, r.dir);
  try {
    const admin = new Admin(fakeReaders(r.dir), { store: r.store, data: r.dir, agents: { hub: r.hub, cloud: { home: () => "ws-1" } } as any });
    const member = { email: "lin@example.com", sub: "u1", workspace: "ws-1", role: "member" };
    const viewer = { email: "bob@example.com", sub: "u2", workspace: "ws-1", role: "viewer" };

    // Seed 520 threads in ws-1 with tag "ui":
    // - 518 active threads (some with ["ui", "bug"])
    // - 1 archived thread with ["ui", "design"] (tests archived + deduplication!)
    // - 1 locked thread with ["bug", "ui", "design"] (tests project_locked + order + deduplication!)
    // - 2 threads in ws-2 with ["ui"] (tests workspace isolation!)
    const activeIds: number[] = [];
    for (let i = 0; i < 518; i++) {
      activeIds.push(seedTaggedThread(r, { key: `s-act-${i}`, ws: "ws-1", tags: i % 2 === 0 ? ["ui", "bug"] : ["ui"] }));
    }
    const archivedId = seedTaggedThread(r, { key: "s-arch", ws: "ws-1", tags: ["ui", "design"], archived: true });
    const lockedId = seedTaggedThread(r, { key: "s-lock", ws: "ws-1", tags: ["bug", "ui", "design"], locked: true });
    const otherWsId = seedTaggedThread(r, { key: "s-other", ws: "ws-2", tags: ["ui"] });

    // Read-only viewer is rejected with 403.
    const deniedViewer = await admin.handle(makeReq("POST", "/tags/rename", { from: "ui", to: "design" }, viewer));
    assert.equal(deniedViewer.status, 403);
    const deniedDel = await admin.handle(makeReq("POST", "/tags/delete", { from: "ui" }, viewer));
    assert.equal(deniedDel.status, 403);

    // Workspace mismatch is rejected with 403.
    const mismatch = await admin.handle(makeReq("POST", "/tags/rename", { workspace: "ws-2", from: "ui", to: "design" }, member));
    assert.equal(mismatch.status, 403);

    // Track incremental store change notifications.
    const notifiedThreads = new Set<number>();
    const unsub = r.store.subscribe((c) => {
      if (c.type === "thread") notifiedThreads.add(c.id);
    });

    // Rename "ui" -> "design" across all 520 threads in ws-1.
    const ren = await admin.handle(makeReq("POST", "/tags/rename", { workspace: "ws-1", from: "ui", to: "design" }, member));
    assert.equal(ren.status, 200, ren.body.toString("utf8"));
    assert.deepEqual(JSON.parse(ren.body.toString("utf8")), { changed: 520, failed: 0 });
    assert.equal(notifiedThreads.size, 520, "all 520 threads emitted incremental change events");
    assert.ok(notifiedThreads.has(archivedId));
    assert.ok(notifiedThreads.has(lockedId));
    assert.ok(!notifiedThreads.has(otherWsId));

    // Verify deduplication, order preservation, archived & locked threads, and workspace isolation.
    assert.deepEqual(r.store.getThread(activeIds[0]!)?.tags, ["design", "bug"]);
    assert.deepEqual(r.store.getThread(activeIds[517]!)?.tags, ["design"]);
    assert.deepEqual(r.store.getThread(archivedId)?.tags, ["design"]);
    assert.deepEqual(r.store.getThread(lockedId)?.tags, ["bug", "design"]);
    assert.equal(r.store.getThread(lockedId)?.projectLocked, true, "project_locked preserved");
    assert.deepEqual(r.store.getThread(otherWsId)?.tags, ["ui"], "other workspace untouched");

    // Idempotent second call changes 0 threads.
    notifiedThreads.clear();
    const renAgain = await admin.handle(makeReq("POST", "/tags/rename", { from: "ui", to: "design" }, member));
    assert.equal(renAgain.status, 200);
    assert.deepEqual(JSON.parse(renAgain.body.toString("utf8")), { changed: 0, failed: 0 });
    assert.equal(notifiedThreads.size, 0);

    // Delete "design" across all 520 threads in ws-1.
    const del = await admin.handle(makeReq("POST", "/tags/delete", { from: "design" }, member));
    assert.equal(del.status, 200, del.body.toString("utf8"));
    assert.deepEqual(JSON.parse(del.body.toString("utf8")), { changed: 520, failed: 0 });
    assert.equal(notifiedThreads.size, 520);
    assert.deepEqual(r.store.getThread(activeIds[0]!)?.tags, ["bug"]);
    assert.equal(r.store.getThread(activeIds[517]!)?.tags, undefined, "empty tags stored as NULL");
    assert.equal(r.store.getThread(archivedId)?.tags, undefined);
    assert.deepEqual(r.store.getThread(lockedId)?.tags, ["bug"]);
    assert.deepEqual(r.store.getThread(otherWsId)?.tags, ["ui"]);

    // Idempotent second delete changes 0 threads.
    const delAgain = await admin.handle(makeReq("POST", "/tags/delete", { from: "design" }, member));
    assert.equal(delAgain.status, 200);
    assert.deepEqual(JSON.parse(delAgain.body.toString("utf8")), { changed: 0, failed: 0 });

    unsub();
  } finally {
    r.close();
  }
});

test("POST /tags/rename and /tags/delete reject invalid tags and malformed payloads with 400", async () => {
  const r = new Rig({ link: true, workspaces: ["ws-1"], projectsOn: () => true });
  try {
    const admin = new Admin(fakeReaders(r.dir), { store: r.store, data: r.dir, agents: { hub: r.hub, cloud: { home: () => "ws-1" } } as any });
    const member = { email: "lin@example.com", sub: "u1", workspace: "ws-1", role: "member" };

    const badCases: [string, unknown][] = [
      ["/tags/rename", { from: "", to: "b" }],
      ["/tags/rename", { from: "   ", to: "b" }],
      ["/tags/rename", { from: "a", to: "   " }],
      ["/tags/rename", { from: "a", to: "a" }],
      ["/tags/rename", { from: "a", to: "bad,comma" }],
      ["/tags/rename", { from: "a", to: "bad\nctrl" }],
      ["/tags/rename", { from: "a", to: "x".repeat(49) }],
      ["/tags/rename", { from: 123, to: "b" }],
      ["/tags/rename", { from: "a" }],
      ["/tags/rename", { workspace: 42, from: "a", to: "b" }],
      ["/tags/delete", { from: "" }],
      ["/tags/delete", { from: "bad,comma" }],
      ["/tags/delete", { from: "bad\x00ctrl" }],
      ["/tags/delete", { from: "x".repeat(49) }],
      ["/tags/delete", { from: null }],
    ];
    for (const [path, body] of badCases) {
      const res = await admin.handle(makeReq("POST", path, body, member));
      assert.equal(res.status, 400, `${path} ${JSON.stringify(body)} -> ${res.status} ${res.body.toString("utf8")}`);
    }
  } finally {
    r.close();
  }
});

test("POST /tags/rename isolates home=null joined workspace (viewer.home=false), handles explicit s.ws on home=null, and enforces isRigIn/quietIn", async () => {
  const r = new Rig({ link: true, workspaces: ["ws-1"], projectsOn: () => true });
  try {
    // Cloud home is null (unbound/unknown home):
    const admin = new Admin(fakeReaders(r.dir), { store: r.store, data: r.dir, agents: { hub: r.hub, cloud: { home: () => null } } as any });
    const homeNullId = seedTaggedThread(r, { key: "s-home-null", ws: null, tags: ["ui"] });
    const homeExplicitId = seedTaggedThread(r, { key: "s-home-exp", ws: "ws-1", tags: ["ui"] });
    const joinedId = seedTaggedThread(r, { key: "s-joined", ws: "ws-2", tags: ["ui"] });

    // Joined workspace member (viewer.home = false) MUST only touch s.ws = 'ws-2', NEVER s.ws IS NULL!
    const joinedReq = makeReq("POST", "/tags/rename", { from: "ui", to: "joined-tag" }, { email: "j@example.com", sub: "u2", workspace: "ws-2", role: "member" });
    joinedReq.viewer.home = false;
    const resJoined = await admin.handle(joinedReq);
    assert.equal(resJoined.status, 200, resJoined.body.toString("utf8"));
    assert.deepEqual(JSON.parse(resJoined.body.toString("utf8")), { changed: 1, failed: 0 });
    assert.deepEqual(r.store.getThread(joinedId)?.tags, ["joined-tag"]);
    assert.deepEqual(r.store.getThread(homeNullId)?.tags, ["ui"], "home s.ws IS NULL must stay untouched");
    assert.deepEqual(r.store.getThread(homeExplicitId)?.tags, ["ui"], "home explicit s.ws must stay untouched");

    // Home member (viewer.home = true) with home=null MUST update BOTH s.ws IS NULL and explicit s.ws = 'ws-1'!
    const homeReq = makeReq("POST", "/tags/rename", { from: "ui", to: "home-tag" }, { email: "h@example.com", sub: "u1", workspace: "ws-1", role: "member" });
    homeReq.viewer.home = true;
    const resHome = await admin.handle(homeReq);
    assert.equal(resHome.status, 200, resHome.body.toString("utf8"));
    assert.deepEqual(JSON.parse(resHome.body.toString("utf8")), { changed: 2, failed: 0 });
    assert.deepEqual(r.store.getThread(homeNullId)?.tags, ["home-tag"]);
    assert.deepEqual(r.store.getThread(homeExplicitId)?.tags, ["home-tag"]);
    assert.deepEqual(r.store.getThread(joinedId)?.tags, ["joined-tag"]);

    // Rig (403) and retiring/quiet (409) guards
    const fakeRigHub = { isRigIn: () => true, quietIn: () => false };
    const rigAdmin = new Admin(fakeReaders(r.dir), { store: r.store, data: r.dir, agents: { hub: fakeRigHub, cloud: { home: () => "ws-1" } } as any });
    assert.equal((await rigAdmin.handle(makeReq("POST", "/tags/rename", { from: "home-tag", to: "x" }, { email: "h@example.com", sub: "u1", workspace: "ws-1" }))).status, 403);

    const fakeQuietHub = { isRigIn: () => false, quietIn: () => true };
    const quietAdmin = new Admin(fakeReaders(r.dir), { store: r.store, data: r.dir, agents: { hub: fakeQuietHub, cloud: { home: () => "ws-1" } } as any });
    assert.equal((await quietAdmin.handle(makeReq("POST", "/tags/delete", { from: "home-tag" }, { email: "h@example.com", sub: "u1", workspace: "ws-1" }))).status, 409);
  } finally {
    r.close();
  }
});
