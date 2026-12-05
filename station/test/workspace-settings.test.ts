// Workspace-wide shared settings (api/routes/workspace-settings.ts): kept per workspace, edited by owner/admin,
// readable by every workspace member, LWW by rev/at, and announced to the workspace once changed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { routes } from "../src/api/routes/workspace-settings.ts";
import { Rig } from "./hub-fakes.ts";

const owner = { sub: "u1", email: "owner@example.com", name: "Owner", role: "owner", workspace: "w1", device: "d1" };
const admin = { sub: "u2", email: "admin@example.com", name: "Admin", role: "admin", workspace: "w1", device: "d2" };
const member = { sub: "u3", email: "member@example.com", name: "Member", role: "member", workspace: "w1", device: "d3" };
const viewer = { sub: "u4", email: "viewer@example.com", name: "Viewer", role: "viewer", workspace: "w1", device: "d4" };
const rec = (agyFileInput: boolean, rev = 1, at = 10 * rev) => ({ agyFileInput, rev, at });

test("workspace settings keep newer record per workspace, gate writes to managers, and announce changes", async () => {
  const r = new Rig();
  const told: string[] = [];
  const at = routes({ kept: r.store, told: (ws) => void told.push(ws) });
  const ask = async (method: string, body?: unknown, who = owner) => {
    const raw = typeof body === "string" ? body : body === undefined ? "" : JSON.stringify(body);
    const a = await at.find((x) => x.method === method)!.handle(
      { method, path: "/workspace-settings", query: [], headers: {}, body: Buffer.from(raw), viewer: who } as never,
      [] as never,
    );
    return { status: a.status, body: JSON.parse(String(a.body)) };
  };

  // Default null for any member; empty workspace or sub rejected.
  assert.deepEqual((await ask("GET", undefined, member)).body, { workspaceSettings: null });
  assert.deepEqual((await ask("GET", undefined, viewer)).body, { workspaceSettings: null });
  assert.equal((await ask("GET", undefined, { ...owner, workspace: "" })).status, 403);
  assert.equal((await ask("GET", undefined, { ...owner, sub: "" })).status, 403);

  // Non-managers cannot write.
  assert.equal((await ask("PUT", { workspaceSettings: rec(true, 1) }, member)).status, 403);
  assert.equal((await ask("PUT", { workspaceSettings: rec(true, 1) }, viewer)).status, 403);
  assert.deepEqual(told, []);

  // Owner writes -> stored and announced; member reads it; other workspace stays isolated.
  const rev1 = 1796223000000;
  assert.deepEqual((await ask("PUT", { workspaceSettings: rec(true, rev1, rev1) }, owner)).body, {
    workspaceSettings: rec(true, rev1, rev1),
  });
  assert.deepEqual(told, ["w1"]);
  assert.deepEqual((await ask("GET", undefined, member)).body, { workspaceSettings: rec(true, rev1, rev1) });
  assert.deepEqual((await ask("GET", undefined, { ...owner, workspace: "w2" })).body, { workspaceSettings: null });

  // Stale rev from admin does not overwrite or emit.
  assert.deepEqual((await ask("PUT", { workspaceSettings: rec(false, rev1 - 1, rev1 - 1) }, admin)).body, {
    workspaceSettings: rec(true, rev1, rev1),
  });
  assert.deepEqual(told, ["w1"]);

  // Newer rev from admin wins and emits.
  assert.deepEqual((await ask("PUT", { workspaceSettings: rec(false, rev1 + 1, rev1 + 1) }, admin)).body, {
    workspaceSettings: rec(false, rev1 + 1, rev1 + 1),
  });
  assert.deepEqual(told, ["w1", "w1"]);

  // Bad bodies and 413 cap.
  for (const bad of [null, {}, { agyFileInput: "yes", rev: 1, at: 1 }, { agyFileInput: true, rev: 0, at: 1 }, { agyFileInput: true, rev: 1, at: -1 }]) {
    assert.equal((await ask("PUT", { workspaceSettings: bad }, owner)).status, 400);
  }
  assert.equal((await ask("PUT", "x".repeat(5000), owner)).status, 413);
  await r.close();
});
