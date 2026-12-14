// Run the station's maintenance pass on completed Cue workers. Keep the backup
// worker offline so the committed deletion intents remain available for inspection.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import { CmftConnectRuntime } from "../src/comma/cmft.ts";
import { readBackupConfig } from "../src/replica/backup-config.ts";
import { deleteRoutes } from "../src/replica/catalog-access.ts";
import { DAY_MS } from "../src/replica/cloud-archive.ts";
import { archive, expireArchived, transcriptCopy } from "../src/sessions/lifecycle.ts";
import { ORIGIN, targetConfig } from "./cloud-archive-fakes.ts";
import { Rig, settle, testClock } from "./hub-fakes.ts";

async function workers() {
  const timer = testClock();
  await timer.adjust(1000);
  const r = new Rig({ clock: timer.clock });
  const { hub, store } = r;
  r.edit(raw => {
    raw.archivedWorkspaceDays = 0;
    raw.autoArchiveKeep = 100;
    raw.connects = ["visible", "hidden"].map(id => ({
      id, kind: "comma", enabled: true, ...(id === "hidden" ? { defaultVisibility: "hide" } : {}),
      bind: { runtime: "claude", model: "opus", profiles: ["cc"] },
    }));
  });
  assert.equal(hub.config().archivedWorkspaceMs, 0);
  store.cloudDeleteRoutes = () => deleteRoutes(readBackupConfig(targetConfig()), ORIGIN, [], "ws");
  const server = "https://example.com";
  const cmft = new CmftConnectRuntime({ hub, store, dataDir: r.dir, sendNotification: () => true, connectServerUrl: () => server });
  cmft.start();
  hub.setHostIsolated(key => cmft.hostIsolated(key));
  async function complete(id: string, visibility = "hidden") {
    const { chat_key: key } = await cmft.dispatch(visibility, server, "ws", {
      id, thread_key: "cmft:worker:" + id, outbound_mode: "mcp_only", text: "work", project_id: "remote",
      attachments: [], metadata: { role: "worker", event_kind: "message", trusted_attachment_refs: [] },
    });
    await settle();
    await r.call(key, "chat_state", { kind: "final" });
    r.claude.last().complete();
    await settle();
    const row = store.db.prepare("SELECT default_hidden FROM threads WHERE home=?").get(key);
    assert.equal(row?.default_hidden, visibility === "hidden" ? 1 : 0);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM turns WHERE session_key=? AND outcome='completed' AND declared='all_done'").get(key)?.n, 1);
    return key;
  }
  return { r, timer, complete, close: async () => { await cmft.close(); await r.close(); } };
}

test("CMFT maintenance expires only untouched hidden Cue workers seven days after archive with workspace cleanup off", async t => {
  const { r, timer, complete, close } = await workers();
  t.after(close);
  const { store, hub } = r;
  const shown = await complete("shown", "visible");
  const touched = await complete("touched");
  const hidden = await complete("untouched");
  store.setPin("lin@example.com", touched, true);
  store.setPin("lin@example.com", touched, false);
  await timer.adjust(DAY_MS);
  for (const key of [shown, touched, hidden]) await archive(hub, key, true);
  await settle();
  const { createdAt, archivedAt } = r.session(hidden);
  assert.ok(archivedAt !== null && archivedAt > createdAt);
  const due = archivedAt + 7 * DAY_MS;
  for (const key of [shown, touched, hidden]) {
    const file = transcriptCopy(hub, key);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, key);
  }
  await expireArchived(hub, due - 1);
  assert.ok(store.getSession(hidden));
  assert.deepEqual(store.cloudDeleteQueueList(), []);
  await expireArchived(hub, due);
  assert.equal(store.getSession(hidden), null);
  assert.equal(existsSync(transcriptCopy(hub, hidden)), false);
  await expireArchived(hub, due + 365 * DAY_MS);
  for (const key of [shown, touched]) {
    assert.ok(store.getSession(key));
    assert.equal(readFileSync(transcriptCopy(hub, key), "utf8"), key);
  }
  assert.deepEqual(store.cloudDeleteQueueList().map(d => [d.sessionKey, d.sessionCreatedAt, d.targetId]), [[hidden, createdAt, "r2"]]);
});

test("CMFT maintenance passes a full page of busy workers and revisits them after release", async t => {
  const { r, complete, close } = await workers();
  t.after(close);
  const { store, hub } = r;
  const keys: string[] = [];
  for (let i = 0; i < 65; i++) {
    const key = await complete("batch-" + i);
    await archive(hub, key, true);
    keys.push(key);
  }
  await settle();
  const rows = store.db.prepare("SELECT session,due FROM cmft_short_lived ORDER BY due,session").all();
  assert.equal(rows.length, keys.length);
  const due = Number(rows[64]!.due);
  const last = String(rows[64]!.session);
  const first = String(rows[0]!.session);
  store.db.prepare("UPDATE sessions SET running=1 WHERE key<>?").run(last);
  await expireArchived(hub, due);
  assert.ok(store.getSession(last));
  assert.deepEqual(store.cloudDeleteQueueList(), []);
  await expireArchived(hub, due);
  assert.equal(store.getSession(last), null);
  for (const key of keys) if (key !== last) assert.ok(store.getSession(key));
  store.db.prepare("UPDATE sessions SET running=0 WHERE key=?").run(first);
  await expireArchived(hub, due);
  assert.equal(store.getSession(first), null);
  assert.deepEqual(store.cloudDeleteQueueList().map(d => d.sessionKey).sort(), [first, last].sort());
});
