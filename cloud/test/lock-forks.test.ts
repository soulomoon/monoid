// A local fork choice cannot override the chain on the cloud.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { type Entry, lockChain, personChain, signedBytes, entryHash as stationHash } from "../../shared/lock.ts";
import { entryHash, type LockEntry } from "../src/lock.ts";
import type { PersonalEntry } from "../src/personal-lock.ts";

import { harness } from "./harness.ts";
import { signer } from "./lock-signer.ts";

const member = (sub: string) => ({ sub, email: `${sub}@example.test`, role: "member" });

/// A lock of `ws` with alice the owner and bob an admin, each with an app that signs; `win` and `lose` two entries after
/// its genesis, as the rules choose between them.
async function branches(ws: string) {
  const owner = signer("alice");
  const admin = signer("bob");
  const g = await owner.genesis(ws, {
    members: [{ sub: "alice", email: "alice@example.test", role: "owner" }, { sub: "bob", email: "bob@example.test", role: "admin" }],
    devices: [{ id: owner.key.slice(8), sub: "alice", kind: "app", label: "", sign_key: owner.key }, { id: admin.key.slice(8), sub: "bob", kind: "app", label: "", sign_key: admin.key }],
  });
  const x = await owner.entry(ws, g, "member", member("carol"));
  const y = await admin.entry(ws, g, "member", member("dave"));
  const won = lockChain([g, x, y] as unknown as Entry[], entryHash(g)).hashes[1];
  const [win, lose] = won === entryHash(x) ? [x, y] : [y, x];
  return { owner, g, win, lose };
}

/// A workspace of alice's with a station on its presence socket, and what it is told (as test/lock.test.ts).
async function world() {
  const h = await harness();
  const alice = h.as(await h.login("alice"));
  const ws = (await (await alice("POST", "/v1/workspaces", { name: "Home" })).json() as any).id as string;
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = Buffer.from((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer).toString("hex");
  const signs = async (m: string) => Buffer.from(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(m))).toString("hex");
  const enrollment = await (await alice("POST", `/v1/workspaces/${ws}/enrollments`, { name: "willow" })).json() as any;
  await h.fetch("/v1/stations/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: enrollment.token, station: id, signature: await signs(`stillfail-station-enroll-v1:${h.origin}:${enrollment.token}:${id}`), version: "0.1.0" }) });
  const ts = h.now();
  const socket = (await h.fetch("/v1/stations/connect", { headers: { upgrade: "websocket", "x-stillfail-station": id, "x-stillfail-ts": String(ts), "x-stillfail-signature": await signs(`stillfail-station-connect-v1:${h.origin}:${id}:${ts}`) } })).webSocket!;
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
    const had = frames.findIndex(is);
    if (had >= 0) return Promise.resolve(frames.splice(0, had + 1).at(-1));
    frames.length = 0;
    return new Promise<any>((resolve) => (waiting = { is, resolve }));
  };
  const state = (lock: (l: any) => boolean) => next((f) => f.type === "state" && lock(f.lock));
  await state((l) => l === null);
  const directories: any = await h.mf.getDurableObjectNamespace("DIRECTORY", "api");
  const directory = directories.get(directories.idFromName("primary"));
  const post = (entries: LockEntry[], keep?: boolean) => alice("POST", `/v1/workspaces/${ws}/lock`, { entries, ...(keep === undefined ? {} : { keep }) });
  const head = async () => ((await (await alice("GET", `/v1/workspaces/${ws}`)).json()) as any).lock;
  const chain = async () => ((await (await alice("GET", `/v1/workspaces/${ws}/lock`)).json()) as any).entries.map((e: LockEntry) => entryHash(e));
  return { h, alice, ws, socket, next, state, directory, post, head, chain };
}

test("keep cannot replace a chain or store a fork even when the local rules prefer it", async () => {
  const w = await world();
  try {
    const { g, win, lose, owner } = await branches(w.ws);
    assert.equal((await w.post([g, lose])).status, 200);
    for (const keep of [undefined, true]) {
      const response = await w.post([g, win], keep);
      assert.equal(response.status, 409);
      const body = await response.json() as any;
      assert.equal(body.error, "lock_fork");
      assert.equal(body.head.hash, entryHash(lose));
      assert.deepEqual(body.entries, [g, lose]);
    }
    const next = await owner.entry(w.ws, lose, "member", member("eve"));
    assert.equal((await w.post([next], true)).status, 200);
    assert.deepEqual(await w.chain(), [g, lose, next].map(entryHash));
  } finally {
    await w.h.close();
  }
});

test("a station receives the kept head after a fork with or without keep", async () => {
  const w = await world();
  try {
    const b = await branches(w.ws);
    assert.equal((await w.post([b.g, b.lose])).status, 200);
    await w.state((l) => l?.hash === entryHash(b.lose));
    // A station from before brings its chain: refused, the head said again.
    w.socket.send(JSON.stringify({ type: "lock.put", entries: [b.g, b.win] }));
    await w.state((l) => l?.hash === entryHash(b.lose));
    w.socket.send(JSON.stringify({ type: "lock.put", entries: [b.g, b.win], keep: true }));
    await w.state((l) => l?.hash === entryHash(b.lose));
    assert.equal((await w.head()).hash, entryHash(b.lose));
    assert.deepEqual(await w.chain(), [b.g, b.lose].map(entryHash));
  } finally {
    await w.h.close();
  }
});

test("a record from before (its chain alone) reads as before, and rejects a conflicting branch", async () => {
  const w = await world();
  try {
    const b = await branches(w.ws);
    await w.directory.keepLockUnchecked(w.ws, [b.g, b.lose].map((e) => ({ seq: e.seq, entry: e, hash: entryHash(e) })));
    assert.deepEqual(await w.chain(), [b.g, b.lose].map(entryHash));
    assert.equal((await w.head()).hash, entryHash(b.lose));
    assert.equal((await w.post([b.g, b.win], true)).status, 409);
    assert.deepEqual(await w.chain(), [b.g, b.lose].map(entryHash));
  } finally {
    await w.h.close();
  }
});

// ── a person's own lock ──

function key() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { id: `ed25519:${raw.toString("hex")}`, privateKey };
}
function personal(sub: string, by: ReturnType<typeof key>, seq: number, prev: string | null, kind: string, body: unknown): PersonalEntry {
  const e = { v: 1 as const, ws: `person:${sub}`, seq, prev, at: 1, kind, body };
  return { ...e, sig: { key: by.id, alg: "Ed25519", sig: sign(null, signedBytes(stationHash(e as unknown as Entry)), by.privateKey).toString("hex") } };
}
const ph = (e: PersonalEntry) => stationHash(e as unknown as Entry);

test("a person's own lock: linear CAS rejects forks with 409 lock_conflict and ignores legacy `keep`", async () => {
  const h = await harness();
  try {
    const alice = h.as(await h.login("alice"));
    const sub = ((await (await alice("GET", "/v1/me")).json()) as any).user.sub as string;
    const a = key(), b = key(), c = key(), d = key();
    const first = personal(sub, a, 0, null, "genesis", { sub, device: { key: a.id, id: "aa".repeat(32), label: "a" } });
    const added = personal(sub, a, 1, ph(first), "device", { key: b.id, id: "bb".repeat(32), label: "b" });
    const x = personal(sub, a, 2, ph(added), "device", { key: c.id, id: "cc".repeat(32), label: "c" });
    const y = personal(sub, b, 2, ph(added), "device", { key: d.id, id: "dd".repeat(32), label: "d" });
    const won = personChain([first, added, x, y], ph(first)).hashes[2];
    const [win, lose] = won === ph(x) ? [x, y] : [y, x];
    const chain = async () => ((await (await alice("GET", "/v1/me/personal-lock")).json()) as any).entries.map(ph);
    assert.equal((await alice("POST", "/v1/me/personal-lock", { entries: [first, added, lose] })).status, 200);
    const other = personal(sub, b, 0, null, "genesis", { sub, device: { key: b.id, id: "bb".repeat(32), label: "b" } });
    const replacement = await alice("POST", "/v1/me/personal-lock", { entries: [other] });
    assert.equal(replacement.status, 409);
    const body = await replacement.json() as any;
    assert.equal(body.error, "lock_exists");
    assert.equal(body.head.hash, ph(lose));
    assert.deepEqual(body.entries, [first, added, lose]);
    // Conflicting fork is refused by strict linear CAS (409 lock_conflict) with the current chain.
    const conflict = await alice("POST", "/v1/me/personal-lock", { entries: [first, added, win], cas: true });
    assert.equal(conflict.status, 409, "strict CAS refuses conflicting branch");
    const conflictBody = (await conflict.json()) as any;
    assert.equal(conflictBody.error, "lock_conflict");
    assert.deepEqual(conflictBody.entries.map(ph), [first, added, lose].map(ph));
    // Even if an old client sends `keep: true`, personal lock stays strictly linear.
    const keepRes = await alice("POST", "/v1/me/personal-lock", { entries: [first, added, win], keep: true });
    assert.equal(keepRes.status, 409);
    const kept = await keepRes.json() as any;
    assert.equal(kept.head.hash, ph(lose));
    assert.deepEqual(kept.entries, [first, added, lose]);
    assert.deepEqual(await chain(), [first, added, lose].map(ph));
  } finally {
    await h.close();
  }
});
