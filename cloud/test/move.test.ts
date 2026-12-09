import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";

// Moving one cloud's accounts into another (src/move.ts).

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
async function key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}

test("a cloud's accounts, workspaces, stations and sessions go whole into another that is moving, and only into one", async () => {
  const from = await harness();
  const into = await harness({ moving: true, signingKey: from.signingKey });
  try {
    // Alice's workspace, Bob in it, a station enrolled: what there is to move.
    const aliceTokens = await from.login("alice");
    await from.login("bob");
    const alice = from.as(aliceTokens);
    const id = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as { id: string }).id;
    assert.equal((await alice("POST", `/v1/workspaces/${id}/members`, { role: "member", emails: ["bob@example.test"] })).status, 200);
    const enrollment = (await (await alice("POST", `/v1/workspaces/${id}/enrollments`, { name: "willow" })).json()) as { token: string };
    const station = await key();
    const enrolled = await from.fetch("/v1/stations/enroll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: enrollment.token, station: station.id, signature: await station.sign(`stillfail-station-enroll-v1:${from.origin}:${enrollment.token}:${station.id}`) }),
    });
    assert.equal(enrolled.status, 200);

    const admin = (h: typeof from, token = h.adminToken) => ({ authorization: `Bearer ${token}` });
    assert.equal((await from.fetch("/v1/admin/move/export", { method: "POST" })).status, 401, "the admin's token only");
    // A cloud in use is neither exported nor written over until MOVING is enabled.
    const notMovingExport = await from.fetch("/v1/admin/move/export", { method: "POST", headers: admin(from) });
    assert.equal(notMovingExport.status, 409);
    assert.deepEqual(await notMovingExport.json(), { error: "not_moving" });
    await from.setMoving(true);
    const exported = await (await from.fetch("/v1/admin/move/export", { method: "POST", headers: admin(from) })).json() as { directory: Record<string, Record<string, unknown>[]>; accounts: Record<string, Record<string, unknown>> };
    assert.equal(exported.directory.users!.length, 2);
    assert.equal(exported.directory.workspaces!.length, 1);
    assert.equal(exported.directory.station_members!.length, 1);
    assert.ok(!("outbox" in exported.directory) && !("live" in exported.directory) && !("hits" in exported.directory), "what is the object's own stays");
    assert.equal(Object.keys(exported.accounts).length, 2);
    assert.ok(Object.values(exported.accounts).every((a) => (a.account as { sessions: unknown[] }).sessions.length === 1), "each account's session goes with it");

    // A cloud in use is never written over.
    await from.setMoving(false);
    assert.equal((await from.fetch("/v1/admin/move/import", { method: "POST", headers: { ...admin(from), "content-type": "application/json" }, body: JSON.stringify(exported) })).status, 409);

    // The one moving takes it whole, and gives back the same.
    const written = await into.fetch("/v1/admin/move/import", { method: "POST", headers: { ...admin(into), "content-type": "application/json" }, body: JSON.stringify(exported) });
    assert.equal(written.status, 200);
    assert.equal(((await written.json()) as { accounts: number }).accounts, 2);
    const again = await (await into.fetch("/v1/admin/move/export", { method: "POST", headers: admin(into) })).json();
    assert.deepEqual(again, exported);

    // While moving, everything else waits (503, never a 401 that signs anyone out); installing a station does not.
    const me = await into.fetch("/v1/me", { headers: { authorization: `Bearer ${aliceTokens.access_token}` } });
    assert.equal(me.status, 503);
    assert.equal(((await me.json()) as { error: string }).error, "moving");
    assert.equal((await into.fetch("/install.sh")).status, 200);
  } finally {
    await from.close();
    await into.close();
  }
});

test("an icon moved or listed while the bucket fails once is tried again; failing twice, it is unavailable", async () => {
  const h = await harness({ moving: true });
  try {
    const name = `${"a".repeat(32)}.png`;
    const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const headers = { authorization: `Bearer ${h.adminToken}` };
    const put = () => h.fetch(`/v1/admin/move/icons/${name}`, { method: "PUT", headers: { ...headers, "content-type": "image/png" }, body: bytes });
    const list = () => h.fetch("/v1/admin/move/icons", { headers });
    const unavailable = async (answer: Awaited<ReturnType<typeof put>>) => {
      assert.deepEqual([answer.status, answer.headers.get("retry-after"), answer.headers.get("cache-control")], [503, "5", "no-store"]);
      assert.deepEqual(await answer.json(), { error: "release_unavailable" });
    };
    await h.failBucket({ put: 2, list: 2 });
    await unavailable(await put());
    await unavailable(await list());
    assert.deepEqual(await h.failBucket({ put: 1, list: 1 }), [`put icons/${name}`, `put icons/${name}`, "list", "list"]);
    assert.equal((await put()).status, 200);
    assert.deepEqual(await (await list()).json(), { icons: [name] });
    assert.equal((await h.failBucket()).length, 4);
    const kept = await h.fetch(`/v1/icons/${name}`);
    assert.deepEqual(new Uint8Array(await kept.arrayBuffer()), bytes, "the second put had the same bytes");
  } finally {
    await h.close();
  }
});
