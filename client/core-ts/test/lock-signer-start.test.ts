// A device with no signing key yet turns safe mode on while the core's first read of that key (views/lock.ts install)
// is still out, as on a slow start: the key `lock.open` makes is the one it signs with afterwards. The late read,
// begun before the key was made, found none, and used to put that over it, leaving the device locked and signing
// nothing (`signs: false`, `me.unsigned`), its lock work stalled.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { rig } from "./lock-rig.ts";

for (const late of [false, true]) test(`lock.open signs with the key it made, the first read of the signing key ${late ? "still out" : "done"}`, async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let held = late;
  const r = await rig(() => ({}), (host) => {
    host.secure.delete("lock-signer");
    host.storage.delete("lock-signer");
    const get = host.storageGet.bind(host);
    host.storageGet = (k: string) => (k === "lock-signer" && held ? ((held = false), Effect.flatMap(Effect.promise(() => gate), () => get(k))) : get(k));
  }, undefined, [], undefined, [], { members: [{ sub: "s1", email: "a@x.com", role: "owner" }] });
  const page = await r.watch({ topic: "lock", workspace: "ws" });
  const answer = await r.ask("lock.open", { workspace: "ws" });
  assert.equal(answer.error, undefined, answer.error?.message);
  assert.equal(held, false, "the first read of the signing key was asked");
  release();
  await r.host.time.pass(1000);
  const v = await page();
  assert.equal(v.locked, true);
  assert.equal(v.signs, true, JSON.stringify(v.me));
  assert.equal(v.me?.unsigned, undefined, JSON.stringify(v.me));
});
