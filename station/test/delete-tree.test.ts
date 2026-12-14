import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Admin } from "../src/api/admin.ts";
import { cleanRetiring } from "../src/ops/storage.ts";
import { WAITS_ON_LED } from "../src/store/card-kinds.ts";
import { handedWs } from "../src/store/rows.ts";
import { deleteCascade, listSubchats } from "../src/sessions/delete-tree.ts";
import { configureForPeer } from "../src/sessions/chat-configure.ts";
import { deleteSession } from "../src/sessions/lifecycle.ts";
import { openedChats } from "./reference/store.ts";
import { Rig } from "./hub-fakes.ts";

function makeSession(r: Rig, key: string, opts?: { ws?: string | null; running?: boolean; archivedAt?: number | null }) {
  const dir = join(r.dir, "sessions", "ember", key.replace(/[^a-zA-Z0-9_-]/g, "_"), "workspace");
  mkdirSync(dir, { recursive: true });
  r.store.insertSession({
    key,
    connect: "ember",
    workspace: dir,
    runtime: "claude",
    profile: "cc",
    token: `tok-${key}`,
    createdAt: 1000,
    lastActiveAt: 1000,
    ws: opts?.ws ?? null,
  });
  if (opts?.running) {
    r.store.db.prepare("UPDATE sessions SET running = 1 WHERE key = ?").run(key);
  }
  if (opts?.archivedAt !== undefined && opts.archivedAt !== null) {
    r.store.db.prepare("UPDATE sessions SET archived_at = ? WHERE key = ?").run(opts.archivedAt, key);
  }
  return dir;
}

function linkOpened(
  r: Rig,
  parent: string,
  child: string,
  opts?: { childStation?: string; parentStation?: string; led?: number | null; state?: string | null },
) {
  r.store.db
    .prepare(
      "INSERT INTO opened_chats(child_station, child, parent_station, parent, key, title, link, state, created_at, led) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)",
    )
    .run(
      opts?.childStation ?? "",
      child,
      opts?.parentStation ?? "",
      parent,
      `k:${child}`,
      child,
      opts?.state ?? null,
      1000,
      opts?.led === undefined ? 1 : opts.led,
    );
}

const HOME_VIEWER = { email: "lin@example.com", sub: "u1", name: "Lin", device: "d1", workspace: "ws-home", home: true, role: "member" as const };
const OTHER_VIEWER = { email: "bob@example.com", sub: "u2", name: "Bob", device: "d2", workspace: "ws-other", home: false, role: "member" as const };
const READONLY_VIEWER = { email: "ro@example.com", sub: "u3", name: "Ro", device: "d3", workspace: "ws-home", home: true, role: "viewer" as const };

test("single delete unbinds surviving children (led=0, no DELETE FROM opened_chats) and read views drop tombstones", async (t) => {
  const r = new Rig();
  t.after(() => r.close());
  makeSession(r, "parent");
  makeSession(r, "child-live");
  makeSession(r, "child-gone");
  linkOpened(r, "parent", "child-live", { led: 1 });
  linkOpened(r, "parent", "child-gone", { led: 1 });

  await deleteSession(r.hub, "child-gone");
  const tombstone = r.store.db.prepare("SELECT child, led FROM opened_chats WHERE child = ?").get("child-gone") as { child: string; led: number } | undefined;
  assert.ok(tombstone, "opened_chats row must not be physically deleted");
  const chips = openedChats(r.store as never, ["parent"]).get("parent") ?? [];
  assert.deepEqual(chips.map((c) => c.session), ["child-live"], "tombstone child filtered from openedChats");
  assert.ok(r.store.db.prepare(WAITS_ON_LED).get("parent"), "parent still waits on child-live");

  await deleteSession(r.hub, "child-live");
  assert.equal(r.store.db.prepare(WAITS_ON_LED).get("parent"), undefined, "tombstones do not keep WAITS_ON_LED true");
  assert.deepEqual(openedChats(r.store as never, ["parent"]).get("parent") ?? [], [], "no ghost chips remain");

  makeSession(r, "child-survive");
  linkOpened(r, "parent", "child-survive", { led: 1 });
  const events: unknown[] = [];
  const unsub = r.store.subscribe((change) => events.push(change));
  await deleteSession(r.hub, "parent");
  unsub();

  const row = r.store.db.prepare("SELECT led FROM opened_chats WHERE child_station = '' AND child = ?").get("child-survive") as { led: number } | undefined;
  assert.equal(row?.led, 0, "parent deletion sets surviving child led = 0");
  assert.ok(events.some((e: any) => e.type === "chatMark" && e.session === "child-survive"), "emits chatMark for surviving child");
  assert.ok(events.some((e: any) => e.type === "session" && e.key === "child-survive"), "emits session event for surviving child");
});

test("listSubchats: 3-level post-order with parent metadata, cycle guard, led=0/NULL truncation, subchats hop>0 mode, protected counts", async (t) => {
  const r = new Rig();
  t.after(() => r.close());
  makeSession(r, "root");
  makeSession(r, "mid1", { running: true });
  makeSession(r, "leaf1", { archivedAt: 2000 });
  makeSession(r, "mid2");
  makeSession(r, "leaf2");
  makeSession(r, "ind-zero");
  makeSession(r, "ind-zero-child");
  makeSession(r, "ind-null");
  makeSession(r, "held-child");
  makeSession(r, "moving-child");
  makeSession(r, "handed-child", { ws: handedWs("st-remote") });
  makeSession(r, "other-ws-child", { ws: "ws-other" });

  r.store.db
    .prepare("INSERT INTO handed_over(session, station, ws, thread, there, at) VALUES (?, ?, ?, 1, 2, 1000)")
    .run("handed-child", "st-remote", "ws-home");

  linkOpened(r, "root", "mid1", { led: 1 });
  linkOpened(r, "mid1", "leaf1", { led: 1 });
  linkOpened(r, "root", "mid2", { led: 1 });
  linkOpened(r, "mid2", "leaf2", { led: 1 });
  linkOpened(r, "leaf2", "root", { led: 1 });
  linkOpened(r, "root", "ind-zero", { led: 0 });
  linkOpened(r, "ind-zero", "ind-zero-child", { led: 1 });
  linkOpened(r, "root", "ind-null", { led: null });
  linkOpened(r, "root", "held-child", { led: 1 });
  linkOpened(r, "root", "moving-child", { led: 1 });
  linkOpened(r, "root", "remote-child", { childStation: "st-far", led: 1 });
  linkOpened(r, "root", "handed-child", { led: 1 });
  linkOpened(r, "root", "tombstone-child", { led: 1 });
  linkOpened(r, "root", "other-ws-child", { led: 1 });

  await r.hub.holdChat("held-child", "restore");
  const releaseMoving = r.store.chatWrites.movingOut(["moving-child"], () => {});
  t.after(() => releaseMoving());

  const { items } = listSubchats(r.hub, HOME_VIEWER, ["root"]);
  assert.equal(items.length, 1);
  const item = items[0]!;
  assert.equal(item.root, "root");
  assert.deepEqual(item.deletable, [
    { key: "leaf1", expectedParentStation: "", expectedParent: "mid1", createdAt: 1000 },
    { key: "mid1", expectedParentStation: "", expectedParent: "root", createdAt: 1000 },
    { key: "leaf2", expectedParentStation: "", expectedParent: "mid2", createdAt: 1000 },
    { key: "mid2", expectedParentStation: "", expectedParent: "root", createdAt: 1000 },
  ]);
  assert.equal(item.runningCount, 1);
  assert.equal(item.unarchivedCount, 3);
  assert.deepEqual(item.protected, { held: 1, moving: 1 });
  assert.equal(item.independentCount, 2);
  assert.equal(item.truncated, 0);
  assert.deepEqual(item.remote, [
    { station: "st-far", session: "remote-child", depth: 1 },
    { station: "st-remote", session: "handed-child", depth: 1 },
  ]);

  // hop > 0 (`subchats: true`): no batch 404 on missing key; evaluates handedTo, tombstone, unled, and self+subtree.
  const hop = listSubchats(r.hub, HOME_VIEWER, ["missing-key", "handed-child", "ind-zero", "mid1"], { subchats: true });
  assert.equal(hop.items.length, 4);
  assert.deepEqual(hop.items[0]!.deletable, []);
  assert.deepEqual(hop.items[1]!.remote, [{ station: "st-remote", session: "handed-child", depth: 1 }]);
  assert.equal(hop.items[2]!.independentCount, 1);
  assert.deepEqual(hop.items[2]!.deletable, []);
  assert.deepEqual(hop.items[3]!.deletable.map((d) => d.key), ["leaf1", "mid1"]);
  assert.equal(hop.items[3]!.runningCount, 1);

  assert.throws(() => listSubchats(r.hub, OTHER_VIEWER, ["root"]), /unknown session root/);
});

test("deleteCascade: 4 subchats + root chunking, re-parenting guard, held/moving keeps root, cloud_delete_queue, retiring startup cleanup", async (t) => {
  const r = new Rig();
  t.after(() => r.close());
  let kicks = 0;
  r.hub.cloudArchive = {
    kick: () => { kicks++; },
    cancelConversation: async () => {},
    releaseConversation: () => {},
  } as never;
  r.store.cloudDeleteRoutes = () => ({ home: "ws-home", owner: "st-1", origins: ["st-1"], targets: [["t1", "physical"]] });

  makeSession(r, "root");
  makeSession(r, "other-parent");
  const fourSubs: string[] = [];
  for (let i = 1; i <= 4; i++) {
    const k = `sub-${i}`;
    makeSession(r, k, { running: i === 1 });
    linkOpened(r, "root", k, { led: 1 });
    fourSubs.push(k);
  }
  // Re-parented branch: mid-moved was adopted by other-parent; leaf-moved must NOT be deleted!
  makeSession(r, "mid-moved");
  makeSession(r, "leaf-moved");
  linkOpened(r, "other-parent", "mid-moved", { led: 1 });
  linkOpened(r, "mid-moved", "leaf-moved", { led: 1 });

  makeSession(r, "sub-held");
  linkOpened(r, "root", "sub-held", { led: 1 });
  await r.hub.holdChat("sub-held", "restore");

  let yields = 0;
  const res1 = await deleteCascade(
    r.hub,
    HOME_VIEWER,
    {
      root: "root",
      subchats: [
        ...fourSubs.map((k) => ({ key: k, expectedParentStation: "", expectedParent: "root", createdAt: 1000 })),
        { key: "leaf-moved", expectedParentStation: "", expectedParent: "mid-moved", createdAt: 1000 },
        { key: "mid-moved", expectedParentStation: "", expectedParent: "root", createdAt: 1000 },
        { key: "sub-held", expectedParentStation: "", expectedParent: "root", createdAt: 1000 },
      ],
    },
    { budgetMs: 0, onChunkYield: () => { yields++; } },
  );
  assert.equal(res1.ok, true);
  assert.deepEqual(res1.deleted, fourSubs);
  assert.deepEqual(res1.skipped, [
    { key: "leaf-moved", reason: "changed" },
    { key: "mid-moved", reason: "changed" },
    { key: "sub-held", reason: "held" },
  ]);
  assert.equal(res1.rootKept, true);
  assert.ok(yields >= 1, "chunked yielding occurred after 4 sessions");
  assert.equal(kicks, 1);
  assert.ok(r.store.getSession("leaf-moved"), "re-parented branch leaf preserved");
  assert.ok(r.store.getSession("mid-moved"), "re-parented branch mid preserved");
  assert.ok(r.store.getSession("root"), "root preserved when any subchat skipped");
  const qCount = (r.store.db.prepare("SELECT COUNT(*) AS n FROM cloud_delete_queue").get() as { n: number }).n;
  assert.equal(qCount, 4);

  await r.hub.waitRetiringCleanups();
  for (const k of fourSubs) {
    assert.equal(existsSync(join(r.dir, "sessions", "ember", k)), false, `${k} room removed`);
  }

  // Test cleanRetiring startup sweep on leftover <data>/.retiring entries.
  const leftover = join(r.dir, ".retiring", "stale-room");
  mkdirSync(leftover, { recursive: true });
  writeFileSync(join(leftover, "a.txt"), "hi");
  const cleaned = await cleanRetiring(join(r.dir, ".retiring"));
  assert.deepEqual(cleaned, ["stale-room"]);
  assert.equal(existsSync(leftover), false);

  // Release hold and verify 4 subchats + root yields before root (root occupies 1 chunk slot).
  r.hub.releaseChat("sub-held");
  const extraSubs: string[] = [];
  for (let i = 5; i <= 7; i++) {
    const k = `sub-${i}`;
    makeSession(r, k);
    linkOpened(r, "root", k, { led: 1 });
    extraSubs.push(k);
  }
  let yields2 = 0;
  const res2 = await deleteCascade(
    r.hub,
    HOME_VIEWER,
    { root: "root", subchats: ["sub-held", ...extraSubs] },
    { onChunkYield: () => { yields2++; } },
  );
  assert.deepEqual(res2.deleted, ["sub-held", ...extraSubs, "root"]);
  assert.equal(res2.rootKept, false);
  assert.equal(yields2, 1, "4 subchats + root yields once before root");
  assert.equal(r.store.getSession("root"), null);
  assert.equal(kicks, 2);
});

test("HTTP RBAC & workspace isolation for POST /sessions/subchats and POST /sessions/delete", async (t) => {
  const r = new Rig();
  t.after(() => r.close());
  makeSession(r, "root");
  makeSession(r, "child");
  makeSession(r, "other-root", { ws: "ws-other" });
  linkOpened(r, "root", "child", { led: 1 });

  const admin = new Admin({ names: new Map(), read: async () => "{}", data: r.dir } as any, { store: r.store, agents: { hub: r.hub } as any, data: r.dir });
  const req = (method: string, path: string, body: unknown, viewer: typeof HOME_VIEWER | typeof OTHER_VIEWER | typeof READONLY_VIEWER) =>
    admin.handle({
      method,
      path,
      query: [],
      headers: { "content-type": "application/json", "stillfail-reads": "1" },
      body: Buffer.from(JSON.stringify(body)),
      viewer,
      lang: "en",
    });

  const roPreview = await req("POST", "/sessions/subchats", { keys: ["root"] }, READONLY_VIEWER);
  assert.equal(roPreview.status, 200);
  const previewJson = JSON.parse(roPreview.body.toString());
  assert.deepEqual(previewJson.items[0].deletable, [{ key: "child", expectedParentStation: "", expectedParent: "root", createdAt: 1000 }]);

  const roDelete = await req("POST", "/sessions/delete", { root: "root", subchats: ["child"] }, READONLY_VIEWER);
  assert.equal(roDelete.status, 403);

  const otherPreview = await req("POST", "/sessions/subchats", { keys: ["root"] }, OTHER_VIEWER);
  assert.equal(otherPreview.status, 404);
  const otherDelete = await req("POST", "/sessions/delete", { root: "root", subchats: ["child"] }, OTHER_VIEWER);
  assert.equal(otherDelete.status, 404);

  const crossSub = await req("POST", "/sessions/delete", { root: "root", subchats: ["other-root"] }, HOME_VIEWER);
  assert.equal(crossSub.status, 200);
  const crossJson = JSON.parse(crossSub.body.toString());
  assert.deepEqual(crossJson.skipped, [{ key: "other-root", reason: "notFound" }]);
  assert.equal(crossJson.rootKept, true);
  assert.ok(r.store.getSession("other-root"));
  assert.ok(r.store.getSession("root"));

  const okDel = await req("POST", "/sessions/delete", { root: "root", subchats: [{ key: "child", expectedParentStation: "", expectedParent: "root", createdAt: 1000 }] }, HOME_VIEWER);
  assert.equal(okDel.status, 200);
  const okJson = JSON.parse(okDel.body.toString());
  assert.deepEqual(okJson.deleted, ["child", "root"]);
  assert.equal(okJson.rootKept, false);
});

test("deleteCascade: keepRoot, sub-station without root, handed-over parent stub, boomerang child, maxDepth/maxNodes, and silent parentUnbind", async (t) => {
  const r = new Rig();
  t.after(() => r.close());
  // 1. keepRoot: true deletes local subchats anchored to root while keeping root (not in skipped).
  makeSession(r, "root");
  makeSession(r, "local-sub");
  linkOpened(r, "root", "local-sub", { led: 1 });
  const keepRes = await deleteCascade(r.hub, HOME_VIEWER, {
    root: "root",
    keepRoot: true,
    subchats: [{ key: "local-sub", expectedParentStation: "", expectedParent: "root", createdAt: 1000 }],
  });
  assert.deepEqual(keepRes.deleted, ["local-sub"]);
  assert.deepEqual(keepRes.skipped, []);
  assert.equal(keepRes.rootKept, true);
  assert.equal(r.store.getSession("local-sub"), null);
  assert.ok(r.store.getSession("root"));

  // 2. Sub-station without root: child with parentStation !== "" deletes cleanly.
  makeSession(r, "remote-child");
  linkOpened(r, "remote-parent", "remote-child", { parentStation: "st-other", led: 1 });
  const subRes = await deleteCascade(r.hub, HOME_VIEWER, {
    subchats: [{ key: "remote-child", expectedParentStation: "st-other", expectedParent: "remote-parent", createdAt: 1000 }],
  });
  assert.deepEqual(subRes.deleted, ["remote-child"]);
  assert.equal(subRes.rootKept, false);

  // 3. Handed-over parent stub (parent moved, child stayed locally): allowed even when root is provided.
  makeSession(r, "moved-parent", { ws: handedWs("st-far") });
  r.store.db.prepare("INSERT INTO handed_over(session, station, ws, thread, there, at) VALUES (?, ?, ?, 1, 2, 1000)").run("moved-parent", "st-far", "ws-home");
  makeSession(r, "stayed-child");
  linkOpened(r, "moved-parent", "stayed-child", { led: 1 });
  const handedRes = await deleteCascade(r.hub, HOME_VIEWER, {
    root: "root",
    keepRoot: true,
    subchats: [{ key: "stayed-child", expectedParentStation: "", expectedParent: "moved-parent", createdAt: 1000 }],
  });
  assert.deepEqual(handedRes.deleted, ["stayed-child"]);
  assert.equal(handedRes.rootKept, true);

  // 4. Boomerang child (st1 -> st2 -> st1): parentStation !== "" allowed even when root is present.
  makeSession(r, "boom-child");
  linkOpened(r, "st2-mid", "boom-child", { parentStation: "st2", led: 1 });
  const boomRes = await deleteCascade(r.hub, HOME_VIEWER, {
    root: "root",
    keepRoot: true,
    subchats: [{ key: "boom-child", expectedParentStation: "st2", expectedParent: "st2-mid", createdAt: 1000 }],
  });
  assert.deepEqual(boomRes.deleted, ["boom-child"]);

  // 5. listSubchats honors maxDepth/maxNodes and emits depth on remote entries.
  makeSession(r, "d1");
  linkOpened(r, "root", "d1", { led: 1 });
  linkOpened(r, "d1", "r2", { childStation: "st2", led: 1 });
  const pFull = listSubchats(r.hub, HOME_VIEWER, ["root"], { maxDepth: 4, maxNodes: 10 });
  assert.deepEqual(pFull.items[0]!.remote, [{ station: "st2", session: "r2", depth: 2 }]);
  const pShallow = listSubchats(r.hub, HOME_VIEWER, ["root"], { maxDepth: 1, maxNodes: 10 });
  assert.equal(pShallow.items[0]!.remote.length, 0);
  assert.equal(pShallow.items[0]!.truncated, 1);

  // 6. parentUnbind in configureForPeer: silent unbind with parent check, emits chatMark + session, no sayLeadNotice.
  makeSession(r, "child-u");
  linkOpened(r, "parent-u", "child-u", { parentStation: "st-peer", led: 1 });
  const events: unknown[] = [];
  const unsub = r.store.subscribe((c) => events.push(c));
  t.after(unsub);
  // Wrong parent -> no-op
  const wrong = await configureForPeer(r.hub, { parentUnbind: { parent: "other-p", child: "child-u" } }, null, "st-peer");
  assert.equal(JSON.parse(wrong.text as string).updated, false);
  assert.equal(events.length, 0);
  // Matching parent + peer -> unbinds silently
  const good = await configureForPeer(r.hub, { parentUnbind: { parent: "parent-u", child: "child-u" } }, null, "st-peer");
  assert.equal(JSON.parse(good.text as string).updated, true);
  assert.equal(r.store.openerOf("child-u")?.led, false);
  assert.ok(events.some((e: any) => e.type === "chatMark" && e.session === "child-u"));
  assert.ok(events.some((e: any) => e.type === "session" && e.key === "child-u"));
});
