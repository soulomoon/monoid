import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { KeptSend } from "../src/api/admin.ts";
import { Hub } from "../src/sessions/hub.ts";
import { Store } from "../src/store/store.ts";

function makeHub(store: Store, dataDir: string): Hub {
  return new Hub({
    store,
    drivers: [],
    chats: {} as any,
    mcpUrl: "http://127.0.0.1:0/mcp",
    config: () => ({ dataDir, profiles: [] }) as any,
    runners: () => [],
  });
}

// A kept send as a station hands it over (api/admin.ts `KeptSend`), within its ten minutes so the snapshot's is taken.
function keptSend(key: string, at: number): KeptSend {
  return { viewer: "lin@example.com", thread: 7, key, at, status: 200, headers: { "content-type": "application/json" }, body: Buffer.from("{}").toString("base64") };
}

// The keys the hub gives the admin API, as it attaches (`Hub.attachKeptSends`).
function takenKeys(hub: Hub): string[] {
  const taken: string[] = [];
  hub.attachKeptSends(() => [], (sends) => { for (const s of sends) taken.push(s.key); });
  return taken;
}

describe("wave_a4_p1_1_handover_claim_and_recovery", () => {
  it("adopts dead-PID claimed handover file left by crashed predecessor", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-wa4-p1-1-dead-"));
    const runDir = join(dir, "run");
    await mkdir(runDir, { recursive: true });
    // Dead PID (99999999) so process.kill(pid, 0) throws ESRCH.
    const deadClaim = join(runDir, "handover.claimed-99999999-1700000000000.json");
    const snap = {
      sessions: [],
      keptSends: [keptSend("k1", Date.now())],
    };
    await writeFile(deadClaim, JSON.stringify(snap), "utf8");

    const store = Store.open(":memory:");
    const hub = makeHub(store, dir);
    const taken = takenKeys(hub);
    try {
      await hub.takeUp();
      assert.deepEqual(taken, ["k1"], "expected Hub.takeUp to adopt dead-PID claimed handover");
      const remaining = (await readdir(runDir)).filter((n) => n.startsWith("handover"));
      assert.equal(remaining.length, 0, "expected claimed file cleaned after successful adopt");
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves claimed handover file when adopt throws (never deletes before adopt)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-wa4-p1-1-throw-"));
    const runDir = join(dir, "run");
    await mkdir(runDir, { recursive: true });
    const hoFile = join(runDir, "handover.json");
    await writeFile(hoFile, JSON.stringify({ sessions: [] }), "utf8");

    const store = Store.open(":memory:");
    const hub = makeHub(store, dir);
    (hub as any).adopt = async () => {
      throw new Error("simulated adopt crash");
    };
    try {
      await assert.rejects(() => hub.takeUp(), /simulated adopt crash/);
      const remaining = (await readdir(runDir)).filter((n) => n.startsWith("handover"));
      assert.ok(remaining.length >= 1, "handover snapshot must survive on disk when adopt fails");
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("preserves handover file on non-ENOENT I/O read error", async () => {
    if (process.getuid?.() === 0) return;
    const dir = await mkdtemp(join(tmpdir(), "sf-wa4-p1-1-ioerr-"));
    const runDir = join(dir, "run");
    await mkdir(runDir, { recursive: true });
    const hoFile = join(runDir, "handover.json");
    await writeFile(hoFile, JSON.stringify({ sessions: [] }), "utf8");
    await chmod(hoFile, 0o000);

    const store = Store.open(":memory:");
    const hub = makeHub(store, dir);
    try {
      await hub.takeUp();
      const remaining = (await readdir(runDir)).filter((n) => n.startsWith("handover"));
      assert.ok(remaining.length >= 1, "handover file must NOT be deleted on non-ENOENT read error");
    } finally {
      await chmod(hoFile, 0o600).catch(() => {});
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reconciles canonical handover.json and older dead-PID claim by mtime", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-wa4-p1-1-reconcile-"));
    const runDir = join(dir, "run");
    await mkdir(runDir, { recursive: true });
    const deadClaim = join(runDir, "handover.claimed-99999998-1700000000000.json");
    const hoFile = join(runDir, "handover.json");
    const at = Date.now();
    await writeFile(deadClaim, JSON.stringify({ sessions: [], keptSends: [keptSend("old", at)] }), "utf8");
    await utimes(deadClaim, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    await writeFile(hoFile, JSON.stringify({ sessions: [], keptSends: [keptSend("new", at)] }), "utf8");
    await utimes(hoFile, new Date(1_700_000_100_000), new Date(1_700_000_100_000));

    const store = Store.open(":memory:");
    const hub = makeHub(store, dir);
    const taken = takenKeys(hub);
    try {
      await hub.takeUp();
      assert.deepEqual(taken, ["new"], "newer canonical handover.json should win over older dead claim");
      const remaining = (await readdir(runDir)).filter((n) => n.startsWith("handover"));
      assert.equal(remaining.length, 0, "both winner claim and superseded dead claim cleaned after adopt");
    } finally {
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
