// The real lock, rigs and vaults projections on both cores, including stale workspace metadata and station refusals.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { ed25519 } from "../../../client/core-ts/node_modules/@noble/curves/ed25519.js";
import { setCurrent } from "../../../client/core-ts/src/i18n.ts";
import { entryHash } from "../../../client/core-ts/src/lock.ts";
import { world } from "../../../station/test/lock-moved-world.ts";
import { inForceOf, leftIn, lockView } from "../../../client/core-ts/src/views/lock.ts";
import { vaultsView } from "../../../client/core-ts/src/views/vault.ts";
import { elsewhere, genesis } from "../../../client/core-ts/test/lock-rig.ts";
import { base, started } from "../../../client/core-ts/test/station-fixture.ts";

// lock_write_test.pion's lw_seed and lw_pub_hex.
function pub(n) {
  const seed = Uint8Array.from({ length: 32 }, (_, i) => (n + i * 7) & 255);
  return Buffer.from(ed25519.getPublicKey(seed)).toString("hex");
}

test("trusted devices: safe mode × personal standing, no-lock verification and topic counts", async () => {
  const output = execFileSync(process.env.PIONC ?? homedir() + "/.pion/bin/pionc",
    ["test", "--release", "--filter", "b6b2b own step follows", "pion/client-core/packages/sync"], {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)), encoding: "utf8",
      env: { ...process.env, LOCK_OWN_PARITY: "1" },
    });
  const actual = output.split("\n").filter((s) => s.startsWith("OWN ")).map((s) => JSON.parse(s.slice(4)));
  const expected = [];
  const id = pub(11);
  const key = "ed25519:" + pub(776);
  for (const locked of [false, true]) {
    const { core: { inner } } = await started(base(), 0, undefined, (s) => { s.host.appKeys = true; });
    setCurrent("zh");
    const e = genesis("ws", elsewhere(), true, [], { keys: [] }, id);
    const hash = entryHash(e);
    inner.data.put("lock", "ws", {
      head: locked ? { seq: 0, hash, genesis: hash } : null, entries: locked ? [e] : [], requests: [],
      seen: [{ sub: "s1", base: id, label: "New Mac", last_seen: 123 }],
    });
    const personal = inner.adb.personal();
    for (const phase of ["outside", "replaced", "member", "none", "clear", "hint"]) {
      const standing = ["clear", "hint"].includes(phase) ? "none" : phase;
      personal.standing = () => standing;
      personal.keyId = () => key;
      personal.chain = () => standing === "member" ? { devices: new Map([[key, { key, id, label: "Alice Mac" }]]) } : null;
      personal.lockKnown = () => phase === "hint" ? "unverified" : standing === "none" ? "none" : "known";
      personal.heardNone = () => phase === "clear" || phase === "hint";
      const view = lockView(inner, "ws");
      assert.equal(view.locked, locked);
      assert.equal(view.own.checking, ["none", "hint"].includes(phase) ? true : undefined);
      const counts = { rigs: inner.rigs.value("ws").ownDeviceCount ?? null, vaults: vaultsView(inner, "ws").ownDeviceCount ?? null };
      expected.push({ locked, phase, own: view.own, ...counts });
      if (standing !== "member") continue;
      assert.equal(view.own.devices[0].lastSeen, undefined);
      assert.equal(view.own.devices[0].label, "Alice Mac");
      if (!locked) continue;
      const workspace = inner.data.record("lock", "ws");
      // TS treats an unreadable workspace as absent. Pion also projects the account under lock_corrupt.
      inner.data.put("lock", "ws", { head: null, entries: [], seen: workspace.seen });
      expected.push({ locked, phase: "corrupt", own: lockView(inner, "ws").own, ...counts });
      const w = world("ws");
      w.alice.say("open", { ...w.settings, email: "alice@example.com" }, "ws");
      inner.data.put("lock", "ws", { ...workspace, entries: [w.first, w.moved],
        head: { seq: 1, hash: entryHash(w.moved), genesis: entryHash(w.first) } });
      const left = inner.workspaces.get("ws").own.get("lock").left;
      left.set("st", []);
      for (const edge of ["left", "reopened"]) {
        if (edge === "reopened") w.alice.say("off", {}, "ws");
        inner.data.put("lockLogs", "ws", { logs: [{ genesis: w.alice.genesis, entries: [...w.alice.entries] }] });
        inner.data.put("lockBodies", "ws", { bodies: [...w.alice.bodies.values()] });
        assert.deepEqual(leftIn(inner, "ws"), []);
        assert.equal(inForceOf(inner, "ws").said, edge === "left" ? "on" : "off");
        const projected = lockView(inner, "ws");
        assert.deepEqual(projected.own, view.own);
        expected.push({ locked, phase: edge, own: projected.own, ...counts });
      }
      left.clear();
      inner.data.put("lock", "ws", workspace);
    }
  }
  assert.equal(actual.length, 15);
  assert.deepEqual(actual, expected);
});
