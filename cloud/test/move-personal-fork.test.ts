import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { signer } from "./lock-signer.ts";
import { entryHash, type Entry } from "../../shared/lock.ts";
import type { PersonalEntry } from "../src/personal-lock.ts";

const ph = (e: PersonalEntry) => entryHash(e as unknown as Entry);

test("an account export keeps personal-lock CAS state across cloud move import", async () => {
  const h = await harness();
  const into = await harness({ moving: true, signingKey: h.signingKey });
  try {
    const tokens = await h.login("alice");
    const owner = signer(tokens.subject), b = signer(tokens.subject), c = signer(tokens.subject);
    const ws = `person:${tokens.subject}`;
    const g1 = await owner.entry(ws, null, "genesis", { sub: tokens.subject, device: { key: owner.key, id: "ab".repeat(32), label: "owner" } }) as unknown as PersonalEntry;
    const e1 = await owner.entry(ws, g1 as any, "device", { key: b.key, id: "bc".repeat(32), label: "b" }) as unknown as PersonalEntry;
    const g2 = await c.entry(ws, null, "genesis", { sub: tokens.subject, device: { key: c.key, id: "cd".repeat(32), label: "c" } }) as unknown as PersonalEntry;

    const account = await h.object("ACCOUNTS", tokens.subject);
    assert.ok("entries" in await account.appendPersonalLock(tokens.subject, [g1, e1], { cas: true }));

    const read = async (cloud: typeof h) => {
      const response = await cloud.fetch("/v1/admin/move/export", { method: "POST", headers: { authorization: `Bearer ${cloud.adminToken}` } });
      assert.equal(response.status, 200);
      return await response.json() as { directory: Record<string, unknown>; accounts: Record<string, Record<string, unknown>> };
    };
    await h.setMoving(true);
    const snapshot = await read(h);
    const exported = snapshot.accounts[tokens.subject]!;
    assert.deepEqual(exported["personal-lock"], [g1, e1], "active chain is exported");
    assert.equal(exported["personal-lock-strict"], true, "strict CAS latch survives cloud move");

    const write = async (value: typeof snapshot) => {
      const response = await into.fetch("/v1/admin/move/import", {
        method: "POST", headers: { authorization: `Bearer ${into.adminToken}`, "content-type": "application/json" }, body: JSON.stringify(value),
      });
      assert.equal(response.status, 200);
    };
    await write(snapshot);
    assert.deepEqual(await read(into), snapshot, "destination keeps the full personal-lock CAS state");

    // Verify imported Account DO serves the active chain and still enforces strict CAS (rejects silent second genesis).
    const accountInto = await into.object("ACCOUNTS", tokens.subject);
    assert.deepEqual(await accountInto.personalLock(), [g1, e1]);
    const conflict = await accountInto.appendPersonalLock(tokens.subject, [g2]) as { refused?: string; status?: number };
    assert.equal(conflict.status, 409);
    assert.equal(conflict.refused, "lock_exists");
    // Explicit replace matching current genesis still works after import.
    const replaced = await accountInto.appendPersonalLock(tokens.subject, [g2], { cas: true, replace: ph(g1) }) as { head: { genesis: string } };
    assert.equal(replaced.head.genesis, ph(g2));

    const older = { ...exported };
    delete older["personal-lock-strict"];
    const olderSnapshot = { ...snapshot, accounts: { ...snapshot.accounts, [tokens.subject]: older } };
    await write(olderSnapshot);
    assert.deepEqual(await read(into), olderSnapshot, "importing an older snapshot clears destination's extra personal-lock keys");
  } finally {
    await h.close();
    await into.close();
  }
});
