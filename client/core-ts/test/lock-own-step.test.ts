// Safe mode off, an app its person's own lock (begun on another device, or begun anew elsewhere since) does not name:
// the `lock` topic says so (`me.ownStep`), and 安全 offers what joins it there, reading the `adbShare` topic only then.
// Before (FB-99) a member adding a station that only runs tasks there was told to send an approval request on this
// device, and 安全, with safe mode off, offered none: a dead end.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { type Entry, Signer, entryHash, signedBytes } from "../src/lock.ts";
import { lockView } from "../src/views/lock.ts";
import { base, started } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;

/// The workspace's lock begun by `signer`, naming its device: safe mode on.
function lockOf(signer: Signer, deviceId: string) {
  const e = {
    v: 1, ws: "ws", seq: 0, prev: null, at: 1000, kind: "genesis",
    body: {
      owner: "s1", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
      members: [{ sub: "s1", email: "lin@example.com", role: "owner" }],
      devices: [{ id: deviceId, sub: "s1", kind: "app", label: "Mac", sign_key: signer.id }],
      passkeys: [], stations: [], gateways: [],
    },
  } as Omit<Entry, "sig">;
  const h = entryHash(e as Entry);
  return { head: { seq: 0, hash: h, genesis: h }, entries: [{ ...e, sig: { key: signer.id, alg: "Ed25519", sig: signer.signBytes(signedBytes(h)) } } as Entry], requests: [] };
}

test("safe mode off: `ownStep` on an app off its person's own lock (outside, replaced), never on it, with none, or on a web page (FB-99)", async () => {
  for (const app of [true, false]) {
    const s = await started(base(), 0, undefined, (x) => {
      x.host.appKeys = app;
    });
    const personal = s.core.inner.adb.personal() as J;
    for (const standing of ["outside", "replaced", "member", "none"]) {
      personal.standing = () => standing;
      personal.keyId = () => "mine";
      personal.chain = () => ({ devices: new Map([
        ["other", { id: "d2", key: "other", label: "iOS 27" }],
        ["mine", { id: "d1", key: "mine", label: "Mac" }],
      ]) });
      const v = lockView(s.core.inner, "ws") as J;
      const at = `app ${app}, ${standing}: ${JSON.stringify(v.me)}`;
      assert.equal(v.locked, false, at);
      assert.deepEqual(v.members, []);
      assert.equal(v.own.standing, standing);
      assert.deepEqual(v.own.devices.map((d: J) => [d.key, d.mine, d.removable, d.machine, d.signs]),
        standing === "member" ? [["mine", true, false, "computer", true], ["other", false, app, "phone", true]] : []);
      assert.equal(v.me.ownStep, app && (standing === "outside" || standing === "replaced") ? true : undefined, at);
    }
    delete personal.standing;
  }
});

test("safe mode on: no `ownStep`, its own lock's step the security page's own (`ownLock`, FB-45)", async () => {
  let signer: Signer | null = null;
  const s = await started(base(), 0, undefined, (x) => {
    x.host.appKeys = true;
    signer = Effect.runSync(Signer.make(x.host));
  });
  s.core.inner.data.put("lock", "ws", lockOf(signer!, "ab".repeat(32)));
  const personal = s.core.inner.adb.personal() as J;
  for (const standing of ["outside", "replaced", "member", "none"]) {
    personal.standing = () => standing;
    const v = lockView(s.core.inner, "ws") as J;
    assert.equal(v.locked, true, JSON.stringify(v.me));
    assert.equal(v.me.ownStep, undefined, `${standing}: ${JSON.stringify(v.me)}`);
  }
  delete personal.standing;
});
