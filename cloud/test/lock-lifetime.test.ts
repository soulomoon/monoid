// Workspace folds on a Worker must finish without waiting for a GC or finalizer turn.
import assert from "node:assert/strict";
import test from "node:test";
import { genesis, releaseLock, signer as readSigner, type Entry } from "../../shared/lock.ts";
import { wasmMemoryStats } from "../../shared/rules-runtime.ts";
import { DirectoryLocks } from "../src/directory/locks.ts";
import type { DirectoryDb, DirectoryHost } from "../src/directory/db.ts";
import { entryHash, extendLock, LockAppendRefused, type LockEntry } from "../src/lock.ts";
import { signer } from "./lock-signer.ts";

const ws = "workspace";
async function chain() {
  const alice = signer("alice");
  const first = await alice.genesis(ws);
  const next = await alice.entry(ws, first, "member", { sub: "bob", role: "member", email: "bob@example.test" });
  return { first, next };
}

test("synchronous extension, replay and refusal release temporary states and preserve another holder", async () => {
  const { first, next } = await chain();
  const active = genesis(first as Entry);
  const before = wasmMemoryStats();
  const bad = { ...next, body: { ...(next.body as object), role: "admin" } };
  for (let i = 0; i < 128; i++) {
    const { states } = extendLock([first], [next], 2000);
    assert.deepEqual(Object.keys(states!.after), ["stations"]);
    assert.deepEqual(Object.keys(states!.before!), ["stations"]);
    assert.equal(extendLock([first, next], [next], 2000).states, undefined);
    assert.throws(() => extendLock([], [first, bad], 2000), (error) =>
      error instanceof LockAppendRefused && error.code === "lock_refused");
    assert.equal(wasmMemoryStats().lockLive, before.lockLive);
  }
  assert.ok(wasmMemoryStats().lockTableLen <= before.lockTableLen + 2);
  assert.equal(readSigner(active, (first as Entry).sig, null)?.sub, "alice");
  releaseLock(active);
  releaseLock(active);
  assert.throws(() => readSigner(active, (first as Entry).sig, null), /not a lock state/);
  assert.equal(wasmMemoryStats().lockLive, before.lockLive - 1);
});

function directory(entries: string[]) {
  const seen = new Set<string>();
  const cuts: unknown[] = [];
  const db = {
    rows() { return entries.map((entry, seq) => ({ entry, seq })); },
    run(sql: string, workspace: string, seq: number) {
      assert.match(sql, /^DELETE FROM lock_entries/);
      assert.equal(workspace, ws);
      cuts.push(seq);
      entries.splice(seq);
    },
  } as unknown as DirectoryDb;
  const host = { changed() {} } as unknown as DirectoryHost;
  return { locks: new DirectoryLocks(db, host, seen), seen, cuts };
}

test("a failed rules call neither cuts the kept chain nor marks it checked, and can be retried", async () => {
  const { first, next } = await chain();
  const { locks, seen, cuts } = directory([JSON.stringify(first), JSON.stringify(next)]);
  const fault = new SyntaxError("interrupted encoder");
  const stringify = JSON.stringify;
  const before = wasmMemoryStats().lockLive;
  try {
    JSON.stringify = ((v: unknown) => {
      if ((v as LockEntry | null)?.kind === "member") throw fault;
      return stringify(v);
    }) as typeof JSON.stringify;
    assert.throws(() => locks.lockAfter(ws, -1), (error) => error === fault);
    assert.throws(() => extendLock([first], [next], 2000), (error) => error === fault);
  } finally {
    JSON.stringify = stringify;
  }
  assert.equal(seen.has(ws), false);
  assert.deepEqual(cuts, []);
  assert.equal(wasmMemoryStats().lockLive, before);
  assert.deepEqual(locks.lockAfter(ws, -1), [first, next]);
  assert.equal(seen.has(ws), true);
  assert.equal(extendLock([first], [next], 2000).adding[0]!.hash, entryHash(next));
  assert.equal(wasmMemoryStats().lockLive, before);
});

test("only malformed JSON and a rules rejection trim a stored suffix", async () => {
  const { first, next } = await chain();
  for (const invalid of ["{", JSON.stringify({ ...next, body: {} })]) {
    const { locks, seen, cuts } = directory([JSON.stringify(first), invalid, JSON.stringify(next)]);
    const before = wasmMemoryStats().lockLive;
    assert.deepEqual(locks.lockAfter(ws, -1), [first]);
    assert.deepEqual(cuts, [1]);
    assert.ok(seen.has(ws));
    assert.equal(wasmMemoryStats().lockLive, before);
  }
});
