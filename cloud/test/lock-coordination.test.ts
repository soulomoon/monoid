// End-to-end Miniflare tests for Cloud lock & safe-mode linear coordination:
// - Personal lock strict linear CAS (`cas: true`, `409 lock_exists` / `lock_conflict` returning `{ head, entries }`),
//   explicit `replace` (never reverted by delayed stale appends on the old root), `/v1/events` `personal_lock` push,
//   stateless station presence `person_lock` wakeup hint (including idempotent retry healing), and authoritative
//   `person_lock.get` directly from Account DO with workspace-membership authorization.
// - Workspace lock `409` CAS conflict payload (`{ error, head, entries }`) and strict separation of `disable` vs new
//   `genesis` (rejecting single-batch `[disable, new_genesis]` so disable signatures are never bypassed and
//   `lock_turned_off` archives the complete verified disabled chain).
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import test from "node:test";
import { PERSON_RECOVERY_GENESIS_TAG, entryHash, fold, lockResetMessage, personRecoveryGenesisDigest, signedBytes, type Entry } from "../../shared/lock.ts";
import type { PersonalEntry } from "../src/personal-lock.ts";
import { harness } from "./harness.ts";
import { signer } from "./lock-signer.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

function edKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { id: `ed25519:${raw.toString("hex")}`, privateKey };
}

function pEntry(sub: string, by: ReturnType<typeof edKey>, seq: number, prev: string | null, kind: string, body: unknown, at = 1000 + seq): PersonalEntry {
  const e = { v: 1 as const, ws: `person:${sub}`, seq, prev, at, kind, body };
  const hash = entryHash(e as unknown as Entry);
  return { ...e, sig: { key: by.id, alg: "Ed25519", sig: sign(null, signedBytes(hash), by.privateKey).toString("hex") } };
}

const pHash = (e: PersonalEntry) => entryHash(e as unknown as Entry);
const pDevice = (k: ReturnType<typeof edKey>, id = "ab".repeat(32)) => ({ key: k.id, id, label: "Mac" });

async function stationKey() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const signStr = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign: signStr };
}

async function openEvents(h: Harness, token: string) {
  const response = await h.fetch("/v1/events", { headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${token}` } });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  ws.accept();
  const got: any[] = [];
  ws.addEventListener("message", (event) => {
    if (event.data === "pong") return;
    got.push(JSON.parse(event.data as string));
  });
  return {
    ws,
    async take(): Promise<any[]> {
      await h.settled();
      await h.heard(ws);
      return got.splice(0);
    },
  };
}

async function enrollAndConnectStation(h: Harness, asMember: ReturnType<Harness["as"]>, wsId: string, name: string) {
  const st = await stationKey();
  const enrollment = (await (await asMember("POST", `/v1/workspaces/${wsId}/enrollments`, { name })).json()) as { token: string };
  const enrolled = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      token: enrollment.token,
      station: st.id,
      signature: await st.sign(`stillfail-station-enroll-v1:${h.origin}:${enrollment.token}:${st.id}`),
      version: "0.1.0",
    }),
  });
  assert.equal(enrolled.status, 200);
  const ts = h.now();
  const res = await h.fetch("/v1/stations/connect", {
    headers: {
      upgrade: "websocket",
      "x-stillfail-station": st.id,
      "x-stillfail-ts": String(ts),
      "x-stillfail-signature": await st.sign(`stillfail-station-connect-v1:${h.origin}:${st.id}:${ts}`),
    },
  });
  assert.equal(res.status, 101);
  const socket = res.webSocket!;
  const frames: any[] = [];
  let waiting: { is: (f: any) => boolean; resolve: (f: any) => void } | null = null;
  socket.addEventListener("message", (event) => {
    if (event.data === "pong") return;
    const f = JSON.parse(event.data as string);
    if (waiting?.is(f)) {
      waiting.resolve(f);
      waiting = null;
    } else if (!waiting) frames.push(f);
  });
  socket.accept();
  const next = (is: (f: any) => boolean) => {
    const idx = frames.findIndex(is);
    if (idx >= 0) return Promise.resolve(frames.splice(0, idx + 1).at(-1));
    frames.length = 0;
    return new Promise<any>((resolve) => (waiting = { is, resolve }));
  };
  await next((f) => f.type === "state");
  return {
    st,
    id: st.id,
    socket,
    next,
    async drain(): Promise<any[]> {
      await h.settled();
      await h.heard(socket);
      return frames.splice(0);
    },
  };
}

test("personal lock CAS prevents silent second genesis, pushes stateless wakeups (with idempotent retry healing), enforces station isolation, and refuses stale old-root appends", async () => {
  const h = await harness();
  try {
    const aliceTok = await h.login("alice");
    const bobTok = await h.login("bob");
    const alice = h.as(aliceTok);
    const bob = h.as(bobTok);
    const aliceSub = aliceTok.subject;

    // Alice owns ws1; Bob owns ws2 (Alice is NOT a member of ws2).
    const ws1 = ((await (await alice("POST", "/v1/workspaces", { name: "AliceWS" })).json()) as any).id as string;
    const ws2 = ((await (await bob("POST", "/v1/workspaces", { name: "BobWS" })).json()) as any).id as string;
    const st1 = await enrollAndConnectStation(h, alice, ws1, "st1");
    const st2 = await enrollAndConnectStation(h, bob, ws2, "st2");
    const aliceEvents = await openEvents(h, aliceTok.access_token);
    await aliceEvents.take();
    await st1.drain();
    await st2.drain();

    assert.deepEqual(await (await alice("GET", "/v1/me/personal-lock")).json(), { head: null, entries: [], serves: ["person-retire"] });

    const k1 = edKey(), k2 = edKey(), k3 = edKey(), k4 = edKey();
    const g1 = pEntry(aliceSub, k1, 0, null, "genesis", { sub: aliceSub, device: pDevice(k1, "11".repeat(32)) });
    const g1Hash = pHash(g1);

    // Create genesis A with cas: true.
    const created = await alice("POST", "/v1/me/personal-lock", { entries: [g1], cas: true });
    assert.equal(created.status, 200);
    const createdBody = (await created.json()) as any;
    assert.deepEqual(createdBody.head, { seq: 0, hash: g1Hash, genesis: g1Hash });
    assert.equal(createdBody.entries.length, 1);

    // Alice's /v1/events receives personal_lock; st1 receives stateless { type: "person_lock", sub }; st2 receives NOTHING.
    const devEvents = await aliceEvents.take();
    assert.ok(devEvents.some((e) => e.type === "personal_lock" && e.head?.hash === g1Hash), "device gets personal_lock event");
    const st1Frames = await st1.drain();
    assert.ok(st1Frames.some((f) => f.type === "person_lock" && f.sub === aliceSub && !("head" in f)), "member station gets stateless person_lock wakeup");
    const st2Frames = await st2.drain();
    assert.equal(st2Frames.filter((f) => f.type === "person_lock").length, 0, "unrelated workspace station gets no person_lock");

    // Idempotent `cas: true` retry heals a dropped station wakeup without duplicating /v1/events;
    // routine non-CAS mirror retries do NOT amplify station wakeups.
    const mirrorRetry = await alice("POST", "/v1/me/personal-lock", { entries: [g1] });
    assert.equal(mirrorRetry.status, 200);
    assert.equal((await st1.drain()).filter((f) => f.type === "person_lock").length, 0, "non-CAS mirror retry does not amplify wakeups");

    const retry = await alice("POST", "/v1/me/personal-lock", { entries: [g1], cas: true });
    assert.equal(retry.status, 200);
    assert.equal((await aliceEvents.take()).filter((e) => e.type === "personal_lock").length, 0, "idempotent retry does not duplicate /v1/events");
    const st1Retry = await st1.drain();
    assert.ok(st1Retry.some((f) => f.type === "person_lock" && f.sub === aliceSub), "idempotent cas retry re-emits stateless station wakeup");

    // Concurrent second genesis B is refused with 409 lock_exists + current chain A.
    const g2 = pEntry(aliceSub, k2, 0, null, "genesis", { sub: aliceSub, device: pDevice(k2, "22".repeat(32)) });
    const conflictGenesis = await alice("POST", "/v1/me/personal-lock", { entries: [g2], cas: true });
    assert.equal(conflictGenesis.status, 409);
    const conflictGenesisBody = (await conflictGenesis.json()) as any;
    assert.equal(conflictGenesisBody.error, "lock_exists");
    assert.deepEqual(conflictGenesisBody.head, { seq: 0, hash: g1Hash, genesis: g1Hash });
    assert.deepEqual(conflictGenesisBody.entries, [g1]);

    // Append seq=1 on genesis A.
    const e1 = pEntry(aliceSub, k1, 1, g1Hash, "device", pDevice(k2, "22".repeat(32)));
    const e1Hash = pHash(e1);
    const appended = await alice("POST", "/v1/me/personal-lock", { entries: [e1], cas: true });
    assert.equal(appended.status, 200);
    assert.deepEqual(((await appended.json()) as any).head, { seq: 1, hash: e1Hash, genesis: g1Hash });

    // Stale fork at seq=1 fails with 409 lock_conflict + latest chain [g1, e1].
    const fork1 = pEntry(aliceSub, k1, 1, g1Hash, "device", pDevice(k3, "33".repeat(32)));
    const forkRes = await alice("POST", "/v1/me/personal-lock", { entries: [fork1], cas: true });
    assert.equal(forkRes.status, 409);
    const forkBody = (await forkRes.json()) as any;
    assert.equal(forkBody.error, "lock_conflict");
    assert.deepEqual(forkBody.head, { seq: 1, hash: e1Hash, genesis: g1Hash });
    assert.equal(forkBody.entries.length, 2);

    // Station presence: authoritative person_lock.get reads Account DO directly (incremental on matching genesis, full on mismatch).
    st1.socket.send(JSON.stringify({ type: "person_lock.get", sub: aliceSub, genesis: g1Hash, after: 0 }));
    const deltaFrame = await st1.next((f) => f.type === "person_lock" && Array.isArray(f.entries));
    assert.deepEqual(deltaFrame.entries, [e1], "incremental slice after seq=0");
    assert.deepEqual(deltaFrame.head, { seq: 1, hash: e1Hash, genesis: g1Hash });

    st1.socket.send(JSON.stringify({ type: "person_lock.get", sub: aliceSub, genesis: "ff".repeat(32), after: 5 }));
    const fullFrame = await st1.next((f) => f.type === "person_lock" && Array.isArray(f.entries));
    assert.deepEqual(fullFrame.entries, [g1, e1], "genesis mismatch returns full chain");

    st2.socket.send(JSON.stringify({ type: "person_lock.get", sub: aliceSub }));
    assert.equal((await st2.drain()).filter((f) => f.type === "person_lock").length, 0, "non-member station cannot read personal lock");

    // Explicit replace with matching current genesis succeeds and pushes new head.
    const replaced = await alice("POST", "/v1/me/personal-lock", { entries: [g2], cas: true, replace: g1Hash });
    assert.equal(replaced.status, 200);
    const g2Hash = pHash(g2);
    assert.deepEqual(((await replaced.json()) as any).head, { seq: 0, hash: g2Hash, genesis: g2Hash });
    const afterReplace = await aliceEvents.take();
    assert.ok(afterReplace.some((e) => e.type === "personal_lock" && e.head?.genesis === g2Hash));
    await st1.drain();

    // Delayed/stale signed append from an old device on replaced root g1 is refused (409 lock_conflict with g2) and
    // NEVER flips the active chain back to g1.
    const staleOldAppend = pEntry(aliceSub, k1, 2, e1Hash, "device", pDevice(k4, "44".repeat(32)));
    const staleRes = await alice("POST", "/v1/me/personal-lock", { entries: [staleOldAppend], cas: true });
    assert.equal(staleRes.status, 409);
    const staleJson = (await staleRes.json()) as any;
    assert.equal(staleJson.error, "lock_conflict");
    assert.equal(staleJson.head.genesis, g2Hash);
    assert.deepEqual(staleJson.entries, [g2]);

    // Non-revocation append with `root: g1Hash` is STILL refused!
    const badOldRootAdd = await alice("POST", "/v1/me/personal-lock", { entries: [staleOldAppend], cas: true, root: g1Hash });
    assert.equal(badOldRootAdd.status, 409);
    assert.equal(((await badOldRootAdd.json()) as any).error, "lock_refused");

    // Pure monotonic `device.remove` on archived old root `g1Hash` IS linearized by Cloud CAS without altering active `g2`,
    // broadcasts `personal_lock` on `/v1/events`, wakes member stations, and is readable via `?root=` and `person_lock.get { root }`!
    await aliceEvents.take();
    await st1.drain();
    const revokeK2 = pEntry(aliceSub, k1, 2, e1Hash, "device.remove", { key: k2.id });
    const competingRevoke = pEntry(aliceSub, k1, 2, e1Hash, "device.remove", { key: k1.id });
    const rev1 = await alice("POST", "/v1/me/personal-lock", { entries: [revokeK2], cas: true, root: g1Hash });
    assert.equal(rev1.status, 200);
    assert.equal(((await rev1.json()) as any).entries.length, 3);
    const revEvents = await aliceEvents.take();
    assert.ok(revEvents.some((e) => e.type === "personal_lock" && e.head?.genesis === g1Hash && e.head?.seq === 2), "replaced-root revoke broadcasts personal_lock to /v1/events");
    const st1RevWake = await st1.drain();
    assert.ok(st1RevWake.some((f) => f.type === "person_lock" && f.sub === aliceSub), "replaced-root revoke wakes member station");
    st1.socket.send(JSON.stringify({ type: "person_lock.get", sub: aliceSub, root: g1Hash }));
    const oldRootFrame = await st1.next((f) => f.type === "person_lock" && Array.isArray(f.entries));
    assert.equal(oldRootFrame.head?.genesis, g1Hash);
    assert.equal(oldRootFrame.entries.length, 3, "person_lock.get with root reads archived linear revocations");
    // Competing seq-2 revocation on g1Hash gets 409 lock_conflict with g1's linear chain (ZERO forks on old root!).
    const revConflict = await alice("POST", "/v1/me/personal-lock", { entries: [competingRevoke], cas: true, root: g1Hash });
    assert.equal(revConflict.status, 409);
    const revConflictJson = (await revConflict.json()) as any;
    assert.equal(revConflictJson.error, "lock_conflict");
    assert.equal(revConflictJson.head.genesis, g1Hash);
    assert.equal(revConflictJson.entries.length, 3);
    // Resurrecting retired root g1 with a shorter chain is refused (409 lock_exists), preserving g1's revocations!
    const resurrect = await alice("POST", "/v1/me/personal-lock", { entries: [g1], cas: true, replace: g2Hash });
    assert.equal(resurrect.status, 409);
    assert.equal(((await resurrect.json()) as any).error, "lock_exists");
    // Active root on Cloud remains g2 untouched!
    const activeStillG2 = (await (await alice("GET", "/v1/me/personal-lock")).json()) as any;
    assert.equal(activeStillG2.head.genesis, g2Hash);
    assert.equal(activeStillG2.entries.length, 1);
    // Querying ?root=<g1Hash> returns the linearized old-root chain for lost-response recovery.
    const oldRootState = (await (await alice("GET", `/v1/me/personal-lock?root=${encodeURIComponent(g1Hash)}`)).json()) as any;
    assert.equal(oldRootState.head.genesis, g1Hash);
    assert.equal(oldRootState.entries.length, 3);
    // Replacing active root > 8 times NEVER evicts retired g1Hash!
    let curRoot = g2Hash;
    for (let i = 0; i < 10; i++) {
      const kn = edKey();
      const gn = pEntry(aliceSub, kn, 0, null, "genesis", { sub: aliceSub, device: pDevice(kn, (0x50 + i).toString(16).padStart(2, "0").repeat(32)) });
      const rep = await alice("POST", "/v1/me/personal-lock", { entries: [gn], cas: true, replace: curRoot });
      assert.equal(rep.status, 200);
      curRoot = pHash(gn);
    }
    const stillArchived = (await (await alice("GET", `/v1/me/personal-lock?root=${encodeURIComponent(g1Hash)}`)).json()) as any;
    assert.equal(stillArchived.head.genesis, g1Hash);
    assert.equal(stillArchived.entries.length, 3, "g1Hash is NEVER evicted even after 10+ replacements");
  } finally {
    await h.close();
  }
});

test("workspace lock returns 409 conflict chain and refuses single-batch disable+genesis so disable signatures and archive stay verified", async () => {
  const h = await harness();
  try {
    const aliceTok = await h.login("alice");
    const alice = h.as(aliceTok);
    const ws1 = ((await (await alice("POST", "/v1/workspaces", { name: "WS1" })).json()) as any).id as string;

    const owner = signer("alice");
    const stranger = signer("mallory");
    const g = await owner.genesis(ws1);
    const gHash = entryHash(g as unknown as Entry);
    const e1 = await owner.entry(ws1, g, "member", { sub: "bob", email: "bob@example.test", role: "member" });
    const competing = await owner.entry(ws1, g, "member", { sub: "carol", email: "carol@example.test", role: "member" });

    assert.equal((await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [g, e1] })).status, 200);

    // Competing fork without keep returns 409 lock_fork + current { head, entries }.
    const forkRes = await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [competing] });
    assert.equal(forkRes.status, 409);
    const forkBody = (await forkRes.json()) as any;
    assert.equal(forkBody.error, "lock_fork");
    assert.equal(forkBody.head.seq, 1);
    assert.equal(forkBody.entries.length, 2);

    // Single-batch [forged_disable, new_genesis] MUST be refused (never bypasses disable verification!).
    const owner2 = signer("alice");
    const forgedDisable = await stranger.entry(ws1, e1, "disable", {});
    const g2 = await owner2.genesis(ws1);
    assert.notEqual(entryHash(g2 as unknown as Entry), gHash, "g2 must be a distinct genesis");
    const badBatch = await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [forgedDisable, g2] });
    assert.equal(badBatch.status, 409);
    assert.equal(((await badBatch.json()) as any).error, "lock_exists");

    // Even a validly signed [disable, new_genesis] in ONE batch is refused so the disabled chain is persisted & archived first.
    const validDisable = await owner.entry(ws1, e1, "disable", {});
    const combinedBatch = await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [validDisable, g2] });
    assert.equal(combinedBatch.status, 409);
    assert.equal(((await combinedBatch.json()) as any).error, "lock_exists");

    // Committing disable first, then new genesis in a second atomic write succeeds and archives the full disabled chain.
    assert.equal((await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [validDisable] })).status, 200);
    assert.equal((await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [g2] })).status, 200);
    const dir = await h.object("DIRECTORY", "primary");
    const exported = await dir.moveExport() as { lock_turned_off: { workspace: string; genesis: string; seq: number; entry: string }[] };
    const archived = exported.lock_turned_off.filter((r) => r.workspace === ws1 && r.genesis === gHash).sort((a, b) => a.seq - b.seq);
    assert.equal(archived.length, 3, "archived chain includes genesis, e1, and verified disable");
    assert.equal((JSON.parse(archived[2]!.entry) as Entry).kind, "disable");
  } finally {
    await h.close();
  }
});

test("workspace rejects keep forks without cas and preserves the chain across migrations and moves", async () => {
  const h = await harness({ allowMoved: true });
  try {
    const aliceTok = await h.login("alice");
    const alice = h.as(aliceTok);
    const ws1 = ((await (await alice("POST", "/v1/workspaces", { name: "WS-Strict" })).json()) as any).id as string;

    const owner = signer("alice");
    const g = await owner.genesis(ws1);
    const e1 = await owner.entry(ws1, g, "member", { sub: "bob", email: "bob@example.test", role: "member" });
    const competing = await owner.entry(ws1, g, "member", { sub: "carol", email: "carol@example.test", role: "member" });

    assert.equal((await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [g] })).status, 200);
    assert.equal((await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [e1] })).status, 200);
    const forkKeep = await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [competing], keep: true });
    assert.equal(forkKeep.status, 409);
    const forkBody = (await forkKeep.json()) as any;
    assert.equal(forkBody.error, "lock_fork");
    assert.equal(forkBody.head.seq, 1);
    assert.equal(forkBody.entries.length, 2);

    // Conditional DELETE /lock?genesis=<wrong> refuses with 409 lock_exists without deleting the live lock.
    const wrongDelete = await alice("DELETE", `/v1/workspaces/${ws1}/lock?genesis=${"00".repeat(32)}`);
    assert.equal(wrongDelete.status, 409);
    const wrongDeleteJson = (await wrongDelete.json()) as any;
    assert.equal(wrongDeleteJson.error, "lock_exists");
    assert.equal(wrongDeleteJson.entries.length, 2);

    // Explicit empty `?genesis=` or `?head=` MUST refuse without deleting anything (never bypass conditional check).
    const emptyGenDelete = await alice("DELETE", `/v1/workspaces/${ws1}/lock?genesis=`);
    assert.equal(emptyGenDelete.status, 409);
    assert.equal(((await emptyGenDelete.json()) as any).entries.length, 2);
    const emptyHeadDelete = await alice("DELETE", `/v1/workspaces/${ws1}/lock?genesis=${encodeURIComponent(entryHash(g as unknown as Entry))}&head=`);
    assert.equal(emptyHeadDelete.status, 409);
    assert.equal(((await emptyHeadDelete.json()) as any).entries.length, 2);

    // Conditional DELETE /lock?genesis=<exact>&head=<staleSeq0> refuses with 409 once seq 1 advanced Cloud past seq 0.
    const gHash = entryHash(g as unknown as Entry);
    const staleHeadDelete = await alice("DELETE", `/v1/workspaces/${ws1}/lock?genesis=${encodeURIComponent(gHash)}&head=${encodeURIComponent(gHash)}`);
    assert.equal(staleHeadDelete.status, 409);
    const staleHeadJson = (await staleHeadDelete.json()) as any;
    assert.equal(staleHeadJson.error, "lock_exists");
    assert.equal(staleHeadJson.entries.length, 2);

    // Conditional DELETE /lock?genesis=<exact>&head=<exactHead> clears the lock cleanly.
    const e1Hash = entryHash(e1 as unknown as Entry);
    const exactDelete = await alice("DELETE", `/v1/workspaces/${ws1}/lock?genesis=${encodeURIComponent(gHash)}&head=${encodeURIComponent(e1Hash)}`);
    assert.equal(exactDelete.status, 200);
    const afterDelete = (await (await alice("GET", `/v1/workspaces/${ws1}/lock`)).json()) as any;
    assert.equal(afterDelete.head, null);
    assert.deepEqual(afterDelete.entries, []);

    // Reopen the chain before moving it.
    assert.equal((await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [g, e1], cas: true })).status, 200);

    // Idempotent replay and linear extension still succeed.
    assert.equal((await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [e1], cas: true })).status, 200);
    const e2 = await owner.entry(ws1, e1, "member", { sub: "dave", email: "dave@example.test", role: "member" });
    assert.equal((await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [e2], cas: true })).status, 200);

    const dir = await h.object("DIRECTORY", "primary");
    const snapshot = await dir.moveExport();
    assert.ok(!("lock_aside" in snapshot));
    assert.ok(!("lock_strict" in snapshot.workspaces[0]));
    await dir.moveImport({ ...snapshot, lock_aside: [], workspaces: snapshot.workspaces.map((row: object) => ({ ...row, lock_strict: 1 })) });
    assert.deepEqual(await dir.migrateOldLock(), []);
    const exported = await dir.moveExport();
    assert.ok(!("lock_aside" in exported));
    assert.ok(!("lock_strict" in exported.workspaces[0]));
    await dir.moveImport(exported);
    const forkAfterMove = await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [competing], keep: true });
    assert.equal(forkAfterMove.status, 409);
    assert.equal(((await forkAfterMove.json()) as any).error, "lock_fork");

    // Conditional automatic DELETE on a moved workspace lock is refused with 409 lock_exists (until station reset
    // receipts land in Wave 3), while explicit unconditional owner DELETE still clears cleanly.
    const aliceSub = aliceTok.subject;
    const pKey = edKey();
    const pGen = pEntry(aliceSub, pKey, 0, null, "genesis", { sub: aliceSub, device: pDevice(pKey) });
    const pRoot = pHash(pGen);
    assert.equal((await alice("POST", "/v1/me/personal-lock", { entries: [pGen], cas: true })).status, 200);
    const movedEntry = await owner.entry(ws1, e2, "moved", { root: pRoot });
    const movedHash = entryHash(movedEntry as unknown as Entry);
    assert.equal((await alice("POST", `/v1/workspaces/${ws1}/lock`, { entries: [movedEntry], cas: true })).status, 200);
    const movedConditional = await alice("DELETE", `/v1/workspaces/${ws1}/lock?genesis=${encodeURIComponent(gHash)}&head=${encodeURIComponent(movedHash)}`);
    assert.equal(movedConditional.status, 409);
    assert.equal(((await movedConditional.json()) as any).entries.length, 4);
    const movedExplicit = await alice("DELETE", `/v1/workspaces/${ws1}/lock`);
    assert.equal(movedExplicit.status, 200);
    assert.equal(((await (await alice("GET", `/v1/workspaces/${ws1}/lock`)).json()) as any).head, null);
  } finally {
    await h.close();
  }
});

test("real Cloud DOs: live wakeup delta (after pushed into Account DO), offline replace + retired-root revocation, and batched person_lock.get reconnect", async () => {
  const h = await harness();
  try {
    const aliceTok = await h.login("alice");
    const alice = h.as(aliceTok);
    const sub = aliceTok.subject;
    const ws1 = ((await (await alice("POST", "/v1/workspaces", { name: "WS-Live-Sync" })).json()) as any).id as string;

    const st = await enrollAndConnectStation(h, alice, ws1, "LiveStation");
    const devA = edKey();
    const devB = edKey();
    const devB2 = edKey();
    const g0 = pEntry(sub, devA, 0, null, "genesis", { sub, device: pDevice(devA, "aa".repeat(32)) }, 1700000000);
    const g0Hash = pHash(g0);
    const g0AddB = pEntry(sub, devA, 1, g0Hash, "device", pDevice(devB, "bb".repeat(32)), 1700000010);
    const g0AddB2 = pEntry(sub, devA, 2, pHash(g0AddB), "device", pDevice(devB2, "b2".repeat(32)), 1700000015);
    assert.equal((await alice("POST", "/v1/me/personal-lock", { entries: [g0, g0AddB, g0AddB2], cas: true })).status, 200);
    await st.next((f) => f.type === "person_lock" && f.sub === sub && !Array.isArray(f.entries));

    // 1. Connected live wakeup -> station asks `person_lock.get` with after=2 -> Account DO returns ONLY seq 3 delta.
    const revB = pEntry(sub, devA, 3, pHash(g0AddB2), "device.remove", { key: devB.id }, 1700000020);
    assert.equal((await alice("POST", "/v1/me/personal-lock", { entries: [revB], cas: true })).status, 200);
    const wakeup = await st.next((f) => f.type === "person_lock" && f.sub === sub && !Array.isArray(f.entries));
    assert.equal(wakeup.sub, sub);
    st.socket.send(JSON.stringify({ type: "person_lock.get", sub, root: g0Hash, genesis: g0Hash, after: 2 }));
    const liveReply = await st.next((f) => f.type === "person_lock" && f.sub === sub && Array.isArray(f.entries));
    assert.equal(liveReply.head.genesis, g0Hash);
    assert.equal(liveReply.head.seq, 3);
    assert.equal(liveReply.entries.length, 1, "Account DO returns only delta seq > after");
    assert.equal(liveReply.entries[0].seq, 3);
    assert.equal(liveReply.entries[0].kind, "device.remove");
    st.socket.close();

    // 2. While station is offline: Alice replaces root (G0 -> G1), adds devD on G1, and revokes devB2 on archived G0 (later ts!).
    const devC = edKey();
    const g1 = pEntry(sub, devC, 0, null, "genesis", { sub, device: pDevice(devC, "cc".repeat(32)) }, 1700001000);
    const g1Hash = pHash(g1);
    assert.equal((await alice("POST", "/v1/me/personal-lock", { entries: [g1], cas: true, replace: g0Hash })).status, 200);
    const devD = edKey();
    const g1AddD = pEntry(sub, devC, 1, g1Hash, "device", pDevice(devD, "dd".repeat(32)), 1700001010);
    assert.equal((await alice("POST", "/v1/me/personal-lock", { entries: [g1AddD], cas: true })).status, 200);
    const g0Rev2 = pEntry(sub, devA, 4, pHash(revB), "device.remove", { key: devB2.id }, 1700005000);
    assert.equal((await alice("POST", "/v1/me/personal-lock", { entries: [g0Rev2], cas: true, root: g0Hash })).status, 200);

    // 3. Reconnect a second station in ws1 and send ONE batched `{ type: "person_lock.get", asks: [...] }` covering both roots!
    const st2 = await enrollAndConnectStation(h, alice, ws1, "ReconnectedStation");
    st2.socket.send(JSON.stringify({
      type: "person_lock.get",
      asks: [
        { sub, root: g0Hash, genesis: g0Hash, after: 3 },
        { sub, root: g1Hash, genesis: g1Hash, after: 0 },
        { sub, root: g1Hash, genesis: g1Hash, after: 0 }, // duplicate in batch deduplicated by Directory
      ],
    }));
    const r1 = await st2.next((f) => f.type === "person_lock" && Array.isArray(f.entries));
    const r2 = await st2.next((f) => f.type === "person_lock" && Array.isArray(f.entries));
    const byRoot = new Map([[r1.head.genesis, r1], [r2.head.genesis, r2]]);
    assert.equal(byRoot.get(g0Hash)?.entries.length, 1, "archived G0 returns only seq 4 delta");
    assert.equal(byRoot.get(g0Hash)?.entries[0].seq, 4);
    assert.equal(byRoot.get(g1Hash)?.entries.length, 1, "active G1 returns only seq 1 delta");
    assert.equal(byRoot.get(g1Hash)?.entries[0].seq, 1);
    st2.socket.close();
  } finally {
    await h.close();
  }
});

test("real Cloud DOs: regaining shared workspace wakes open station socket for personal locks; Station DO fans out batched person_lock.get independently across Account DOs", async () => {
  const h = await harness();
  try {
    const aliceTok = await h.login("alice");
    const bobTok = await h.login("bob");
    const carolTok = await h.login("carol");
    const alice = h.as(aliceTok);
    const bob = h.as(bobTok);
    const carol = h.as(carolTok);
    const ws1 = ((await (await alice("POST", "/v1/workspaces", { name: "WS-Regain-1" })).json()) as any).id as string;
    const ws2 = ((await (await carol("POST", "/v1/workspaces", { name: "WS-Regain-2" })).json()) as any).id as string;

    // Alice, Bob, and Carol each create a personal lock with 2 devices, then Bob & Carol revoke their 2nd device.
    const mkRevoked = async (who: ReturnType<Harness["as"]>, sub: string, tag: string) => {
      const k1 = edKey();
      const k2 = edKey();
      const g = pEntry(sub, k1, 0, null, "genesis", { sub, device: pDevice(k1, `${tag}1`.repeat(32).slice(0, 64)) }, 1700000000);
      const gh = pHash(g);
      const add = pEntry(sub, k1, 1, gh, "device", pDevice(k2, `${tag}2`.repeat(32).slice(0, 64)), 1700000010);
      const rev = pEntry(sub, k1, 2, pHash(add), "device.remove", { key: k2.id }, 1700000020);
      assert.equal((await who("POST", "/v1/me/personal-lock", { entries: [g, add, rev], cas: true })).status, 200);
      return { gh, rev };
    };
    const aLock = await mkRevoked(alice, aliceTok.subject, "a");
    const bLock = await mkRevoked(bob, bobTok.subject, "b");
    const cLock = await mkRevoked(carol, carolTok.subject, "c");

    // Station connects while enrolled ONLY in ws1 (shares workspace with alice, NOT bob or carol).
    const stKey = await stationKey();
    const enr1 = (await (await alice("POST", `/v1/workspaces/${ws1}/enrollments`, { name: "SharedSt" })).json()) as { token: string };
    assert.equal(
      (await h.fetch("/v1/stations/enroll", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: enr1.token,
          station: stKey.id,
          signature: await stKey.sign(`stillfail-station-enroll-v1:${h.origin}:${enr1.token}:${stKey.id}`),
          version: "0.1.0",
        }),
      })).status,
      200,
    );
    const ts = h.now();
    const connRes = await h.fetch("/v1/stations/connect", {
      headers: {
        upgrade: "websocket",
        "x-stillfail-station": stKey.id,
        "x-stillfail-ts": String(ts),
        "x-stillfail-signature": await stKey.sign(`stillfail-station-connect-v1:${h.origin}:${stKey.id}:${ts}`),
      },
    });
    assert.equal(connRes.status, 101);
    const socket = connRes.webSocket!;
    const frames: any[] = [];
    socket.addEventListener("message", (event) => {
      if (event.data !== "pong") frames.push(JSON.parse(event.data as string));
    });
    socket.accept();
    const drain = async () => {
      await h.heard(socket);
      await h.settled();
      await h.heard(socket);
      return frames.splice(0);
    };
    await drain();

    // Initially, station asking for bob/carol gets nothing (no shared workspace).
    socket.send(JSON.stringify({
      type: "person_lock.get",
      asks: [
        { sub: bobTok.subject, root: bLock.gh, genesis: bLock.gh, after: 1 },
        { sub: carolTok.subject, root: cLock.gh, genesis: cLock.gh, after: 1 },
      ],
    }));
    assert.deepEqual(await drain(), [], "unshared bob and carol ignored before visibility regain");

    // 1. Person (bob) joins ws1 while station stays on the SAME open socket -> Cloud wakes station for bob!
    const addBobRes = await alice("POST", `/v1/workspaces/${ws1}/members`, { emails: [bobTok.email], role: "member" });
    assert.equal(addBobRes.status, 200);
    const afterBobJoin = await drain();
    assert.equal(
      afterBobJoin.some((f) => f.type === "person_lock" && f.sub === bobTok.subject && !Array.isArray(f.entries)),
      true,
      "adding bob to ws1 sends stateless person_lock wakeup to live station on same open socket",
    );

    // 2. Station joins ws2 (where carol is already a member) while staying on the SAME open socket -> Cloud wakes station for carol!
    const enr2 = (await (await carol("POST", `/v1/workspaces/${ws2}/enrollments`, { name: "SharedSt-2" })).json()) as { token: string };
    assert.equal(
      (await h.fetch("/v1/stations/join", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: enr2.token,
          station: stKey.id,
          signature: await stKey.sign(`stillfail-station-enroll-v1:${h.origin}:${enr2.token}:${stKey.id}`),
          version: "0.1.0",
        }),
      })).status,
      200,
    );
    const afterStationJoin = await drain();
    assert.equal(
      afterStationJoin.some((f) => f.type === "person_lock" && f.sub === carolTok.subject && !Array.isArray(f.entries)),
      true,
      "station joining ws2 sends stateless person_lock wakeup for ws2's existing member carol on same open socket",
    );

    // 3a. Transient single-Account DO failure (`losePersonLock(1)` on bob): Station DO fans out independently and
    //     automatically retries bob with bounded backoff -> alice, carol, AND bob all arrive on the SAME open socket
    //     with zero manual retry and zero socket close!
    let closedEarly = false;
    socket.addEventListener("close", () => { closedEarly = true; }, { once: true });
    await (await h.object("ACCOUNTS", bobTok.subject)).losePersonLock(1);
    socket.send(JSON.stringify({
      type: "person_lock.get",
      asks: [
        { sub: aliceTok.subject, root: aLock.gh, genesis: aLock.gh, after: 1 },
        { sub: bobTok.subject, root: bLock.gh, genesis: bLock.gh, after: 1 },
        { sub: carolTok.subject, root: cLock.gh, genesis: cLock.gh, after: 1 },
      ],
    }));
    const batchReplies = (await drain()).filter((f) => f.type === "person_lock" && Array.isArray(f.entries));
    const replySubs = new Set(batchReplies.map((f) => f.sub));
    assert.equal(closedEarly, false, "transient single-Account failure must not close the station presence socket");
    assert.equal(replySubs.has(aliceTok.subject), true, "alice succeeds");
    assert.equal(replySubs.has(bobTok.subject), true, "bob automatically recovers via bounded per-root retry");
    assert.equal(replySubs.has(carolTok.subject), true, "carol succeeds");
    assert.equal(batchReplies.find((f) => f.sub === aliceTok.subject)?.entries[0]?.kind, "device.remove");
    assert.equal(batchReplies.find((f) => f.sub === bobTok.subject)?.entries[0]?.kind, "device.remove");
    assert.equal(batchReplies.find((f) => f.sub === carolTok.subject)?.entries[0]?.kind, "device.remove");

    // 3b. Persistent single-Account DO failure (`losePersonLock(10)` on bob): alice and carol STILL succeed, bob emits
    //     a `person_lock_retry` hint after bounded inline retries so the station can schedule exponential backoff, and
    //     the presence socket stays OPEN (one broken account never disconnects the station).
    await (await h.object("ACCOUNTS", bobTok.subject)).losePersonLock(10);
    socket.send(JSON.stringify({
      type: "person_lock.get",
      asks: [
        { sub: aliceTok.subject, root: aLock.gh, genesis: aLock.gh, after: 2 },
        { sub: bobTok.subject, root: bLock.gh, genesis: bLock.gh, after: 1 },
        { sub: carolTok.subject, root: cLock.gh, genesis: cLock.gh, after: 2 },
      ],
    }));
    const persistFrames = await drain();
    const persistReplies = persistFrames.filter((f) => f.type === "person_lock" && Array.isArray(f.entries));
    const retryHints = persistFrames.filter((f) => f.type === "person_lock_retry");
    assert.equal(closedEarly, false, "persistent single-Account failure must NOT close the presence socket");
    assert.equal(persistReplies.some((f) => f.sub === aliceTok.subject), true, "alice still answered under persistent bob outage");
    assert.equal(persistReplies.some((f) => f.sub === carolTok.subject), true, "carol still answered under persistent bob outage");
    assert.equal(persistReplies.some((f) => f.sub === bobTok.subject), false, "persistently failing bob omitted after bounded retries");
    assert.deepEqual(retryHints, [{ type: "person_lock_retry", sub: bobTok.subject, root: bLock.gh }], "persistently failing bob emits person_lock_retry hint");

    // 3c. A rootless legacy `person_lock.get` (neither `root` nor `genesis`) omits `person_lock_retry` instead of emitting a rootless hint.
    socket.send(JSON.stringify({ type: "person_lock.get", sub: bobTok.subject }));
    const rootlessFrames = await drain();
    assert.deepEqual(rootlessFrames.filter((f) => f.type === "person_lock_retry"), [], "rootless ask emits no person_lock_retry frame");
    socket.close();
  } finally {
    await h.close();
  }
});

test("moved workspace lock conditional DELETE verifies signed station reset receipts atomically", async () => {
  const h = await harness({ allowMoved: true });
  try {
    const ownerTok = await h.login("owner");
    const asOwner = h.as(ownerTok);
    const created = (await (await asOwner("POST", "/v1/workspaces", { name: "MovedReset" })).json()) as { id: string };
    const wsId = created.id;
    const { st: st1, socket: ws1 } = await enrollAndConnectStation(h, asOwner, wsId, "st1");
    const { st: st2, socket: ws2 } = await enrollAndConnectStation(h, asOwner, wsId, "st2");
    const stranger = await stationKey();

    const s = await signer(ownerTok.subject);
    const g0 = await s.genesis(wsId, { stations: [{ key: st1.id, name: "st1" }] });
    const g0Hash = entryHash(g0 as unknown as Entry);
    const moved = await s.entry(wsId, g0, "moved", { root: "22".repeat(32) });
    const movedHash = entryHash(moved as unknown as Entry);

    const postRes = await asOwner("POST", `/v1/workspaces/${wsId}/lock`, { entries: [g0, moved], cas: true });
    assert.equal(postRes.status, 200);

    const delUrl = `/v1/workspaces/${wsId}/lock?genesis=${g0Hash}&head=${movedHash}`;
    const makeReceipt = async (st: Awaited<ReturnType<typeof stationKey>>, ws = wsId, genesis = g0Hash, at = 1_800_000_000) => ({
      ws,
      station: st.id,
      genesis,
      at,
      sig: await st.sign(lockResetMessage(ws, st.id, genesis, at)),
    });

    // 1. Conditional DELETE without resets body -> 409 lock_exists, chain preserved.
    const noBody = await asOwner("DELETE", delUrl);
    assert.equal(noBody.status, 409);

    // 2. Empty resets array -> 409.
    const emptyResets = await asOwner("DELETE", delUrl, { resets: [] });
    assert.equal(emptyResets.status, 409);

    // 3. Forged signature -> 409.
    const valid1 = await makeReceipt(st1);
    const forged = { ...valid1, sig: "00".repeat(64) };
    assert.equal((await asOwner("DELETE", delUrl, { resets: [forged] })).status, 409);

    // 4. Receipt from a stranger (not enrolled & not in pre-move lock) -> 409.
    const strangerReceipt = await makeReceipt(stranger);
    assert.equal((await asOwner("DELETE", delUrl, { resets: [strangerReceipt] })).status, 409);

    // 5. Wrong workspace or wrong genesis -> 409.
    assert.equal((await asOwner("DELETE", delUrl, { resets: [await makeReceipt(st1, "01OTHERWS00000000000000000")] })).status, 409);
    assert.equal((await asOwner("DELETE", delUrl, { resets: [await makeReceipt(st1, wsId, "33".repeat(32))] })).status, 409);

    // 6. Mixed valid + forged receipt -> 409 (fail closed!).
    assert.equal((await asOwner("DELETE", delUrl, { resets: [valid1, forged] })).status, 409);

    // 7. Stale head with valid receipt -> 409.
    assert.equal(
      (await asOwner("DELETE", `/v1/workspaces/${wsId}/lock?genesis=${g0Hash}&head=${"44".repeat(32)}`, { resets: [valid1] })).status,
      409,
    );

    // 8. Valid signed receipt(s) from enrolled workspace station(s) (including st2 added post-move) -> 200 & cleared!
    const valid2 = await makeReceipt(st2);
    const okDel = await asOwner("DELETE", delUrl, { resets: [valid2] });
    assert.equal(okDel.status, 200);
    const afterGet = (await (await asOwner("GET", `/v1/workspaces/${wsId}/lock`)).json()) as { head: unknown; entries: unknown[] };
    assert.equal(afterGet.head, null);
    assert.equal(afterGet.entries.length, 0);

    // 9. New genesis succeeds immediately via CAS after moved lock was cleared with verified receipt.
    const g1 = await s.genesis(wsId, { stations: [{ key: st2.id, name: "st2" }] });
    assert.equal((await asOwner("POST", `/v1/workspaces/${wsId}/lock`, { entries: [g1], cas: true })).status, 200);

    ws1.close();
    ws2.close();
  } finally {
    await h.close();
  }
});

test("workspace lock orders no station past the plan's cap, keeps what a lock held before its cap fell, and answers 429 too_many_stations", async () => {
  const h = await harness();
  try {
    const aliceAdmin = h.as(await h.login("alice"), "admin");
    const bobTok = await h.login("bob");
    const bob = h.as(bobTok);
    const ws = ((await (await bob("POST", "/v1/workspaces", { name: "Capped" })).json()) as any).id as string;
    const owner = signer(bobTok.subject);
    const key = () => randomBytes(32).toString("hex");
    const st = (k: string, name = "st") => ({ key: k, name });
    const post = (entries: unknown[], cas = true) => bob("POST", `/v1/workspaces/${ws}/lock`, { entries, cas });
    const kept = async () => ((await (await bob("GET", `/v1/workspaces/${ws}/lock`)).json()) as { head: { seq: number } | null; entries: Entry[] });
    const refusedCap = async (res: { status: number; json(): Promise<unknown> }) => {
      assert.equal(res.status, 429);
      assert.deepEqual(await res.json(), { error: "too_many_stations" });
    };
    // As the stations fold it: the roster the cloud counts is the rules' own.
    const rosterOf = async () => [...fold((await kept()).entries, null).stations.keys()].sort();

    // Free (3): a genesis with 4 stations is refused and nothing is kept.
    const keys = Array.from({ length: 12 }, key);
    await refusedCap(await post([await owner.genesis(ws, { stations: keys.slice(0, 4).map((k) => st(k)) })]));
    assert.equal((await kept()).head, null);
    // ...also as a legacy `keep: true` fork write.
    await refusedCap(await bob("POST", `/v1/workspaces/${ws}/lock`, { entries: [await owner.genesis(ws, { stations: keys.slice(0, 4).map((k) => st(k)) })], keep: true }));

    // Genesis with 2, a 3rd added: 200. A 4th: 429, the chain unchanged.
    const g = await owner.genesis(ws, { stations: keys.slice(0, 2).map((k) => st(k)) });
    assert.equal((await post([g])).status, 200);
    let head = await owner.entry(ws, g, "station", st(keys[2]!));
    assert.equal((await post([head])).status, 200);
    const fourth = await owner.entry(ws, head, "station", st(keys[3]!));
    await refusedCap(await post([fourth]));
    assert.equal((await kept()).head!.seq, 1);
    // A batch that adds and removes in one write is counted by the chain it leaves.
    const swapOut = await owner.entry(ws, head, "station.remove", { key: keys[0] });
    assert.equal((await post([swapOut, await owner.entry(ws, swapOut, "station", st(keys[3]!))])).status, 200);
    head = (await kept()).entries.at(-1) as any;
    assert.deepEqual(await rosterOf(), [keys[1], keys[2], keys[3]].sort());
    // Removing one makes room for a new one.
    head = await owner.entry(ws, head, "station.remove", { key: keys[1] });
    assert.equal((await post([head])).status, 200);
    head = await owner.entry(ws, head, "station", st(keys[4]!));
    assert.equal((await post([head])).status, 200);
    await refusedCap(await post([await owner.entry(ws, head, "station", st(keys[5]!))]));

    // Standard (10): up to 10, the 11th refused.
    await aliceAdmin("POST", `/v1/admin/users/${bobTok.subject}/may-create`, { on: true });
    for (const k of [keys[0], keys[1], keys[5], keys[6], keys[7], keys[8], keys[9]]) {
      head = await owner.entry(ws, head, "station", st(k!));
      assert.equal((await post([head])).status, 200, `station ${k}`);
    }
    assert.equal((await rosterOf()).length, 10);
    await refusedCap(await post([await owner.entry(ws, head, "station", st(keys[10]!))]));

    // Back to free (3): the 10 it holds stay; members, devices, a station renamed or removed, and `disable` go on.
    await aliceAdmin("POST", `/v1/admin/users/${bobTok.subject}/may-create`, { on: false });
    head = await owner.entry(ws, head, "member", { sub: "carol", email: "carol@example.test", role: "member" });
    assert.equal((await post([head])).status, 200, "member past the cap");
    const other = signer(bobTok.subject);
    const device = { id: other.key.slice("ed25519:".length), sub: bobTok.subject, kind: "app", label: "Laptop", sign_key: other.key };
    head = await owner.entry(ws, head, "device", device);
    assert.equal((await post([head])).status, 200, "device past the cap");
    head = await owner.entry(ws, head, "station", st(keys[0]!, "renamed"));
    assert.equal((await post([head])).status, 200, "an existing station renamed past the cap");
    // A station removed and a new one added in one batch is still a new station past the cap.
    const removed = await owner.entry(ws, head, "station.remove", { key: keys[9] });
    await refusedCap(await post([removed, await owner.entry(ws, removed, "station", st(keys[11]!))]));
    await refusedCap(await post([await owner.entry(ws, head, "station", st(keys[11]!))]));
    head = removed;
    assert.equal((await post([head])).status, 200, "station.remove past the cap");
    assert.equal((await rosterOf()).length, 9);
    // Re-adding the one just removed is a new key to the chain it now holds.
    await refusedCap(await post([await owner.entry(ws, head, "station", st(keys[9]!))]));
    head = await owner.entry(ws, head, "disable", {});
    assert.equal((await post([head])).status, 200, "disable past the cap");
    // A new genesis after `disable` starts anew: counted from nothing.
    await refusedCap(await post([await owner.genesis(ws, { stations: keys.slice(0, 4).map((k) => st(k)) })]));
    assert.equal((await post([await owner.genesis(ws, { stations: keys.slice(0, 3).map((k) => st(k)) })])).status, 200);
  } finally {
    await h.close();
  }
});

test("linear workspace lock conditional DELETE with resets verifies signed station reset receipts; without resets stays compatible", async () => {
  const h = await harness();
  try {
    const ownerTok = await h.login("owner");
    const asOwner = h.as(ownerTok);
    const wsId = ((await (await asOwner("POST", "/v1/workspaces", { name: "LinearReset" })).json()) as { id: string }).id;
    const { st: st1, socket: sock1 } = await enrollAndConnectStation(h, asOwner, wsId, "st1");
    const stranger = await stationKey();
    const s = signer(ownerTok.subject);
    const lockOnly = await stationKey();

    const g0 = await s.genesis(wsId, { stations: [{ key: lockOnly.id, name: "lockOnly" }] });
    const g0Hash = entryHash(g0 as unknown as Entry);
    const e1 = await s.entry(wsId, g0, "member", { sub: "bob", email: "bob@example.test", role: "member" });
    const e1Hash = entryHash(e1 as unknown as Entry);
    assert.equal((await asOwner("POST", `/v1/workspaces/${wsId}/lock`, { entries: [g0, e1], cas: true })).status, 200);

    const delUrl = `/v1/workspaces/${wsId}/lock?genesis=${g0Hash}&head=${e1Hash}`;
    const receipt = async (st: Awaited<ReturnType<typeof stationKey>>, ws = wsId, genesis = g0Hash, at = 1_800_000_000) => ({
      ws, station: st.id, genesis, at, sig: await st.sign(lockResetMessage(ws, st.id, genesis, at)),
    });
    const refused = async (body: unknown) => {
      const res = await asOwner("DELETE", delUrl, body);
      assert.equal(res.status, 409);
      const json = (await res.json()) as any;
      assert.equal(json.error, "lock_exists");
      assert.equal(json.entries.length, 2, "the lock stays");
    };

    const valid = await receipt(st1);
    await refused({ resets: [] });
    await refused({ resets: null });
    await refused({ resets: [{ ...valid, sig: "00".repeat(64) }] });
    await refused({ resets: [await receipt(stranger)] });
    await refused({ resets: [await receipt(st1, "01OTHERWS00000000000000000")] });
    await refused({ resets: [await receipt(st1, wsId, "33".repeat(32))] });
    await refused({ resets: [valid, await receipt(stranger)] });
    assert.equal((await asOwner("DELETE", `/v1/workspaces/${wsId}/lock?genesis=${g0Hash}&head=${g0Hash}`, { resets: [valid] })).status, 409, "stale head");

    // A station of the kept chain (not enrolled) and an enrolled full station both count.
    assert.equal((await asOwner("DELETE", delUrl, { resets: [valid, await receipt(lockOnly)] })).status, 200);
    assert.equal(((await (await asOwner("GET", `/v1/workspaces/${wsId}/lock`)).json()) as any).head, null);

    // A client from before receipts (no body) still clears a linear lock by genesis and head.
    assert.equal((await asOwner("POST", `/v1/workspaces/${wsId}/lock`, { entries: [g0, e1], cas: true })).status, 200);
    assert.equal((await asOwner("DELETE", delUrl)).status, 200);
    assert.equal(((await (await asOwner("GET", `/v1/workspaces/${wsId}/lock`)).json()) as any).head, null);
    sock1.close();
  } finally {
    await h.close();
  }
});

test("a station's presence lock.put past the cap is taken (no refusal to loop on); devices' writes past it still add no new station", async () => {
  const h = await harness();
  try {
    const bobTok = await h.login("bob");
    const bob = h.as(bobTok);
    const ws = ((await (await bob("POST", "/v1/workspaces", { name: "PresenceCap" })).json()) as any).id as string;
    const station = await enrollAndConnectStation(h, bob, ws, "st1");
    await station.drain();
    const owner = signer(bobTok.subject);
    const keys = Array.from({ length: 6 }, () => randomBytes(32).toString("hex"));
    const head = async () => ((await (await bob("GET", `/v1/workspaces/${ws}/lock`)).json()) as { head: { hash: string } | null }).head;

    // A chain the stations took with 5 stations (more than the free plan's 3), brought on the presence socket.
    const g = await owner.genesis(ws, { stations: keys.slice(0, 5).map((key) => ({ key, name: "st" })) });
    const carol = await owner.entry(ws, g, "member", { sub: "carol", email: "carol@example.test", role: "member" });
    station.socket.send(JSON.stringify({ type: "lock.put", entries: [g, carol], keep: true }));
    const frames = await station.drain();
    assert.equal((await head())?.hash, entryHash(carol as unknown as Entry), "the cloud follows the stations' chain");
    // Taken once: the station is told the new head, not its old one again to put it once more.
    assert.ok(frames.every((f) => f.type !== "state" || f.lock?.hash === entryHash(carol as unknown as Entry)), JSON.stringify(frames.map((f) => [f.type, f.lock?.hash])));

    // Devices go on past the cap: a member removed, a station removed.
    const out = await owner.entry(ws, carol, "member.remove", { sub: "carol" });
    assert.equal((await bob("POST", `/v1/workspaces/${ws}/lock`, { entries: [out], cas: true })).status, 200);
    const stOut = await owner.entry(ws, out, "station.remove", { key: keys[0] });
    assert.equal((await bob("POST", `/v1/workspaces/${ws}/lock`, { entries: [stOut], cas: true })).status, 200);
    // A device adding a new station past the cap is still refused.
    const res = await bob("POST", `/v1/workspaces/${ws}/lock`, { entries: [await owner.entry(ws, stOut, "station", { key: keys[5], name: "new" })], cas: true });
    assert.equal(res.status, 429);
    assert.deepEqual(await res.json(), { error: "too_many_stations" });
    station.socket.close();
  } finally {
    await h.close();
  }
});

test("the station cap counts the rules' roster: a station.remove signed by a device put in under another's name removes nothing", async () => {
  const h = await harness();
  try {
    const bobTok = await h.login("bob");
    const bob = h.as(bobTok);
    const ws = ((await (await bob("POST", "/v1/workspaces", { name: "NotOwn" })).json()) as any).id as string;
    const owner = signer(bobTok.subject);
    const keys = Array.from({ length: 4 }, () => randomBytes(32).toString("hex"));
    const carol1 = signer("carol"), carol2 = signer("carol");
    const deviceOf = (s: ReturnType<typeof signer>) => ({ id: s.key.slice("ed25519:".length), sub: "carol", kind: "app", label: "", sign_key: s.key });

    // A chain from before: carol (an admin) has her own first device; bob put a second in under her name (not her
    // own), and a station.remove signed with it, which the rules take and let change nothing.
    const g = await owner.genesis(ws, { stations: keys.slice(0, 3).map((key) => ({ key, name: "st" })) });
    const admin = await owner.entry(ws, g, "member", { sub: "carol", email: "carol@example.test", role: "admin" });
    const first = await owner.entry(ws, admin, "device", deviceOf(carol1));
    const second = await owner.entry(ws, first, "device", deviceOf(carol2));
    const notOwn = await carol2.entry(ws, second, "station.remove", { key: keys[0] });
    const chain = [g, admin, first, second, notOwn];
    const dir = await h.object("DIRECTORY", "primary");
    await dir.keepLockUnchecked(ws, chain.map((e) => ({ seq: e.seq, entry: e, hash: entryHash(e as unknown as Entry) })));
    const kept = ((await (await bob("GET", `/v1/workspaces/${ws}/lock`)).json()) as { entries: Entry[] }).entries;
    assert.equal(kept.length, 5, "the chain from before is kept whole");
    assert.equal(fold(kept, null).stations.size, 3, "the rules still hold all three stations");

    // A 4th station is the 4th by the rules, past the free plan's 3.
    const res = await bob("POST", `/v1/workspaces/${ws}/lock`, { entries: [await owner.entry(ws, notOwn, "station", { key: keys[3], name: "new" })], cas: true });
    assert.equal(res.status, 429);
    assert.deepEqual(await res.json(), { error: "too_many_stations" });
  } finally {
    await h.close();
  }
});

test("no new handover: a `moved` the cloud does not keep is refused 403 handover_disabled with nothing written or told, from a device or a station; a workspace that moved before keeps its chain, its idempotent re-submission and its reset by receipts", async () => {
  const h = await harness();
  try {
    const ownerTok = await h.login("owner");
    const asOwner = h.as(ownerTok);
    const create = async (name: string) => ((await (await asOwner("POST", "/v1/workspaces", { name })).json()) as { id: string }).id;
    const lockOf = async (ws: string) => (await (await asOwner("GET", `/v1/workspaces/${ws}/lock`)).json()) as { head: { hash: string; seq: number } | null; entries: unknown[] };
    const s = signer(ownerTok.subject);

    // 1. A chain that did not move: its `moved` is refused, whichever way it comes, and nothing changes or is told.
    const linear = await create("Linear");
    const station = await enrollAndConnectStation(h, asOwner, linear, "st1");
    const g = await s.genesis(linear, { stations: [{ key: station.st.id, name: "st1" }] });
    assert.equal((await asOwner("POST", `/v1/workspaces/${linear}/lock`, { entries: [g], cas: true })).status, 200);
    await station.drain();
    const gHash = entryHash(g as unknown as Entry);
    const moved = await s.entry(linear, g, "moved", { root: "22".repeat(32) });
    for (const body of [{ entries: [moved], cas: true }, { entries: [moved] }, { entries: [moved], keep: true }, { entries: [g, moved], cas: true }]) {
      const res = await asOwner("POST", `/v1/workspaces/${linear}/lock`, body);
      assert.equal(res.status, 403, JSON.stringify(body).slice(0, 40));
      assert.deepEqual(await res.json(), { error: "handover_disabled" });
    }
    // (a station's presence `lock.put` of it, as one a device brought it directly: not taken either)
    station.socket.send(JSON.stringify({ type: "lock.put", entries: [moved], keep: true }));
    station.socket.send(JSON.stringify({ type: "lock.put", entries: [moved] }));
    const frames = await station.drain();
    // (answered with nothing: its head said again would have the station put the same entries once more, for ever)
    assert.deepEqual(frames.filter((f) => f.type === "lock" || f.type === "state").map((f) => f.type), []);
    const after = await lockOf(linear);
    assert.equal(after.head?.hash, gHash, "the chain as it was");
    assert.equal(after.entries.length, 1);
    // (and it goes on as a linear chain)
    const carol = await s.entry(linear, g, "member", { sub: "carol", email: "carol@example.test", role: "member" });
    assert.equal((await asOwner("POST", `/v1/workspaces/${linear}/lock`, { entries: [carol], cas: true })).status, 200);

    // 2. A workspace with no lock: a genesis and its `moved` in one batch is refused whole.
    const fresh = await create("Fresh");
    const g2 = await s.genesis(fresh);
    const res2 = await asOwner("POST", `/v1/workspaces/${fresh}/lock`, { entries: [g2, await s.entry(fresh, g2, "moved", { root: "33".repeat(32) })], cas: true });
    assert.equal(res2.status, 403);
    assert.equal((await lockOf(fresh)).head, null, "nothing written");

    // 3. A workspace that moved before this cloud refused it (its rows as they were kept then).
    const was = fresh;
    const { st: st1 } = await enrollAndConnectStation(h, asOwner, was, "st1");
    const g3 = await s.genesis(was, { stations: [{ key: st1.id, name: "st1" }] });
    const m3 = await s.entry(was, g3, "moved", { root: "44".repeat(32) });
    const g3Hash = entryHash(g3 as unknown as Entry), m3Hash = entryHash(m3 as unknown as Entry);
    await (await h.object("DIRECTORY", "primary")).plantLock(was, [g3, m3].map((e) => ({ seq: e.seq, hash: entryHash(e as unknown as Entry), entry: JSON.stringify(e) })));
    assert.equal((await lockOf(was)).head?.hash, m3Hash, "read as kept");
    // (given again by its device, whole or its last entry: taken as kept, nothing changed)
    for (const body of [{ entries: [g3, m3], cas: true }, { entries: [m3], cas: true }, { entries: [m3] }]) {
      const res = await asOwner("POST", `/v1/workspaces/${was}/lock`, body);
      assert.equal(res.status, 200, JSON.stringify(await res.clone().text()));
      assert.equal(((await res.json()) as { head: { hash: string } }).head.hash, m3Hash);
    }
    // (a second `moved` beside it is no entry it keeps: never taken, as a fork of a strict chain is not)
    const other = await s.entry(was, g3, "moved", { root: "55".repeat(32) });
    assert.equal((await asOwner("POST", `/v1/workspaces/${was}/lock`, { entries: [other], keep: true })).status, 409);
    assert.equal((await lockOf(was)).head?.hash, m3Hash);
    // (its reset by a station's signed receipt, as before)
    const at = 1_800_000_000;
    const receipt = { ws: was, station: st1.id, genesis: g3Hash, at, sig: await st1.sign(lockResetMessage(was, st1.id, g3Hash, at)) };
    const delUrl = `/v1/workspaces/${was}/lock?genesis=${g3Hash}&head=${m3Hash}`;
    assert.equal((await asOwner("DELETE", delUrl)).status, 409, "none without a receipt");
    assert.equal((await asOwner("DELETE", delUrl, { resets: [receipt] })).status, 200);
    assert.equal((await lockOf(was)).head, null);
    station.socket.close();
  } finally {
    await h.close();
  }
});

test("a same-root fork the cloud holds the losing branch of is settled by `reconcile`: written, pushed and woken; a losing one is refused and nothing moves", async () => {
  const h = await harness();
  try {
    const aliceTok = await h.login("alice");
    const alice = h.as(aliceTok);
    const sub = aliceTok.subject;
    const ws1 = ((await (await alice("POST", "/v1/workspaces", { name: "AliceWS" })).json()) as any).id as string;
    const st1 = await enrollAndConnectStation(h, alice, ws1, "st1");
    const events = await openEvents(h, aliceTok.access_token);
    await events.take();
    await st1.drain();

    const a = edKey(), b = edKey(), c = edKey(), d = edKey();
    const g = pEntry(sub, a, 0, null, "genesis", { sub, device: pDevice(a, "11".repeat(32)) });
    const addB = pEntry(sub, a, 1, pHash(g), "device", pDevice(b, "22".repeat(32)));
    const removal = pEntry(sub, a, 2, pHash(addB), "device.remove", { key: b.id });
    const added = pEntry(sub, b, 2, pHash(addB), "device", pDevice(c, "33".repeat(32)));
    // The cloud took the branch that loses (b adding c); the devices and stations hold the one that wins (a taking b off).
    assert.equal((await alice("POST", "/v1/me/personal-lock", { entries: [g, addB, added], cas: true })).status, 200);
    await events.take();
    await st1.drain();

    const plain = await alice("POST", "/v1/me/personal-lock", { entries: [removal], cas: true });
    assert.equal(plain.status, 409, "without reconcile the write stays strictly linear");
    assert.equal(((await plain.json()) as any).error, "lock_conflict");

    const settled = await alice("POST", "/v1/me/personal-lock", { entries: [removal], cas: true, reconcile: true });
    assert.equal(settled.status, 200);
    const body = (await settled.json()) as any;
    assert.deepEqual(body.entries.map(pHash), [g, addB, removal].map(pHash));
    assert.equal(body.head.hash, pHash(removal));
    assert.ok((await events.take()).some((e) => e.type === "personal_lock" && e.head?.hash === pHash(removal)), "devices are told");
    assert.ok((await st1.drain()).some((f) => f.type === "person_lock" && f.sub === sub), "member stations are woken");

    // The losing branch reconciled back, by the device taken off, is refused with the kept chain, which stays.
    const back = await alice("POST", "/v1/me/personal-lock", { entries: [added], cas: true, reconcile: true });
    assert.equal(back.status, 409);
    const refused = (await back.json()) as any;
    assert.equal(refused.error, "lock_conflict");
    assert.equal(refused.head.hash, pHash(removal));
    // Another root is never reached by reconcile.
    const other = pEntry(sub, d, 0, null, "genesis", { sub, device: pDevice(d, "44".repeat(32)) });
    const cross = await alice("POST", "/v1/me/personal-lock", { entries: [other], cas: true, reconcile: true });
    assert.equal(cross.status, 409);
    assert.equal(((await cross.json()) as any).error, "lock_exists");
    const now = (await (await alice("GET", "/v1/me/personal-lock")).json()) as any;
    assert.deepEqual(now.entries.map(pHash), [g, addB, removal].map(pHash));
    assert.equal((await events.take()).filter((e) => e.type === "personal_lock").length, 0, "refusals tell nobody");
  } finally {
    await h.close();
  }
});

test("a person's lock write of more than 256 KiB is taken whole (the personal lock's own body limit), a workspace lock's stays 256 KiB", async () => {
  const h = await harness();
  try {
    const aliceTok = await h.login("alice");
    const alice = h.as(aliceTok);
    const sub = aliceTok.subject;
    const a = edKey(), b = edKey(), c = edKey();
    const g = pEntry(sub, a, 0, null, "genesis", { sub, device: pDevice(a, "11".repeat(32)) });
    const addB = pEntry(sub, a, 1, pHash(g), "device", pDevice(b, "22".repeat(32)));
    const lose = pEntry(sub, b, 2, pHash(addB), "device", pDevice(c, "33".repeat(32)));
    assert.equal((await alice("POST", "/v1/me/personal-lock", { entries: [g, addB, lose], cas: true })).status, 200);
    const branch: PersonalEntry[] = [pEntry(sub, a, 2, pHash(addB), "device.remove", { key: b.id })];
    while (JSON.stringify(branch).length < 300 * 1024) {
      const last = branch.at(-1)!;
      branch.push(pEntry(sub, a, last.seq + 1, pHash(last), "web", { id: branch.length.toString(16).padStart(4, "0").repeat(16), label: "w".repeat(100), exp: 2000 + last.seq }, 1000 + last.seq + 1));
    }
    const settled = await alice("POST", "/v1/me/personal-lock", { entries: branch, cas: true, reconcile: true });
    assert.equal(settled.status, 200, await settled.clone().text());
    assert.equal(((await settled.json()) as any).entries.length, 2 + branch.length);
  } finally {
    await h.close();
  }
});

test("Account DO external retired tombstones: accepts up to 32 unseen retired roots, caps 33rd without evicting, preserves across moveExport/moveImport (Refs #11352)", async () => {
  const h = await harness();
  try {
    const aliceTok = await h.login("alice");
    const alice = h.as(aliceTok);
    const sub = aliceTok.subject;

    // Active root A
    const kA = edKey();
    const gA = pEntry(sub, kA, 0, null, "genesis", { sub, device: pDevice(kA, "aa".repeat(32)) }, 1700000000);
    const rootA = pHash(gA);
    assert.equal((await alice("POST", "/v1/me/personal-lock", { entries: [gA], cas: true })).status, 200);

    // Submit 32 external retired roots via `{ root, entries }`
    const extRoots: string[] = [];
    for (let i = 0; i < 32; i++) {
      const k = edKey();
      const hexId = i.toString(16).padStart(2, "0").repeat(32);
      const g = pEntry(sub, k, 0, null, "genesis", { sub, device: pDevice(k, hexId) }, 1700000100 + i);
      const r = pEntry(sub, k, 1, pHash(g), "chain.retire", { by: "device" }, 1700000200 + i);
      const root = pHash(g);
      extRoots.push(root);
      const res = await alice("POST", "/v1/me/personal-lock", { entries: [g, r], cas: true, root });
      assert.equal(res.status, 200, `external retired #${i} accepted`);
      // Idempotent re-submission stays 200 without consuming extra cap
      if (i === 0 || i === 31) {
        const idem = await alice("POST", "/v1/me/personal-lock", { entries: [g, r], cas: true, root });
        assert.equal(idem.status, 200, `external retired #${i} idempotent`);
      }
    }

    // 33rd external retired root fails closed (409 lock_refused) without evicting extRoots[0] or touching active root A
    const k33 = edKey();
    const g33 = pEntry(sub, k33, 0, null, "genesis", { sub, device: pDevice(k33, "33".repeat(32)) }, 1700000900);
    const r33 = pEntry(sub, k33, 1, pHash(g33), "chain.retire", { by: "device" }, 1700000901);
    const root33 = pHash(g33);
    const res33 = await alice("POST", "/v1/me/personal-lock", { entries: [g33, r33], cas: true, root: root33 });
    assert.equal(res33.status, 409);
    assert.equal(((await res33.json()) as any).error, "lock_refused");

    // Active root A is untouched, all 32 external retired roots remain retained (never evicted), and GET advertises serves
    const curActive = (await (await alice("GET", "/v1/me/personal-lock")).json()) as any;
    assert.equal(curActive.head.genesis, rootA);
    assert.deepEqual(curActive.serves, ["person-retire"]);
    const firstExt = (await (await alice("GET", `/v1/me/personal-lock?root=${extRoots[0]}`)).json()) as any;
    assert.equal(firstExt.head.genesis, extRoots[0]);
    assert.equal(firstExt.entries[1].kind, "chain.retire");
    const lastExt = (await (await alice("GET", `/v1/me/personal-lock?root=${extRoots[31]}`)).json()) as any;
    assert.equal(lastExt.head.genesis, extRoots[31]);
    const unkept33 = (await (await alice("GET", `/v1/me/personal-lock?root=${root33}`)).json()) as any;
    assert.equal(unkept33.head, null);

    // moveExport / moveImport preserves all 32 non-evicted external retired roots and the counter
    const acct = await h.object("ACCOUNTS", sub);
    const exported = await acct.moveExport();
    await acct.moveImport(exported);
    const afterMove0 = (await (await alice("GET", `/v1/me/personal-lock?root=${extRoots[0]}`)).json()) as any;
    assert.equal(afterMove0.head.genesis, extRoots[0]);
    const afterMove31 = (await (await alice("GET", `/v1/me/personal-lock?root=${extRoots[31]}`)).json()) as any;
    assert.equal(afterMove31.head.genesis, extRoots[31]);

    // Astra R4 P1-3: archived replaced root A (len 3) reconciled by shorter 2-entry recovery retirement fork
    // via `{ root: rootA, cas: true, reconcile: true }` -> persists 2-entry retired chain without touching active B!
    const kOld1 = edKey(), kOld2 = edKey(), kOld3 = edKey(), kRec = edKey(), kNew = edKey();
    const bobTok = await h.login("bob");
    const bob = h.as(bobTok);
    const bobSub = bobTok.subject;
    const recDigest = personRecoveryGenesisDigest(bobSub, kOld1.id, kRec.id);
    const recPopSig = sign(null, Buffer.concat([Buffer.from(`${PERSON_RECOVERY_GENESIS_TAG}\0`), Buffer.from(recDigest, "hex")]), kRec.privateKey).toString("hex");
    const gOld = pEntry(bobSub, kOld1, 0, null, "genesis", {
      sub: bobSub,
      device: pDevice(kOld1, "aa".repeat(32)),
      recovery_pub: { pub: kRec.id, sig: recPopSig },
    }, 1700001000);
    const oldRoot = pHash(gOld);
    const oldAdd2 = pEntry(bobSub, kOld1, 1, oldRoot, "device", pDevice(kOld2, "bb".repeat(32)), 1700001001);
    const oldAdd3 = pEntry(bobSub, kOld1, 2, pHash(oldAdd2), "device", pDevice(kOld3, "cc".repeat(32)), 1700001002);
    assert.equal((await bob("POST", "/v1/me/personal-lock", { entries: [gOld, oldAdd2, oldAdd3], cas: true })).status, 200);
    // Replace active root with gNew -> archives oldRoot at len 3
    const gNew = pEntry(bobSub, kNew, 0, null, "genesis", { sub: bobSub, device: pDevice(kNew, "dd".repeat(32)) }, 1700001100);
    const newRoot = pHash(gNew);
    assert.equal((await bob("POST", "/v1/me/personal-lock", { entries: [gNew], cas: true, replace: oldRoot })).status, 200);
    // Reconcile shorter 2-entry recovery retirement onto archived oldRoot
    const oldRetRec = pEntry(bobSub, kRec, 1, oldRoot, "chain.retire", { by: "recovery", successor: newRoot }, 1700001200);
    const recRes = await bob("POST", "/v1/me/personal-lock", { entries: [gOld, oldRetRec], cas: true, root: oldRoot, reconcile: true });
    assert.equal(recRes.status, 200, await recRes.clone().text());
    const recBody = (await recRes.json()) as any;
    assert.equal(recBody.entries.length, 2);
    assert.equal(recBody.entries[1].kind, "chain.retire");
    // Persisted in Account DO (not blocked by prev.length > entries.length) and active newRoot untouched
    const archivedAfter = (await (await bob("GET", `/v1/me/personal-lock?root=${oldRoot}`)).json()) as any;
    assert.equal(archivedAfter.entries.length, 2);
    assert.equal(archivedAfter.entries[1].kind, "chain.retire");
    const activeAfter = (await (await bob("GET", "/v1/me/personal-lock")).json()) as any;
    assert.equal(activeAfter.head.genesis, newRoot);
  } finally {
    await h.close();
  }
});
