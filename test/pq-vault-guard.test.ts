import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { checkRepository, checkSyncKemWiring } from "../scripts/pq-vault-guard.ts";

describe("pq-vault-guard", () => {
  it("passes cleanly on the current repository", () => {
    const res = checkRepository(resolve(process.cwd()));
    assert.deepEqual(res.errors, []);
    assert.ok(res.checkedFiles >= 20);
  });

  it("catches unwired vault_core / passwords_core calls in sync", () => {
    const bad = `
fn foo() {
  let s = vault_core::seal_with(box_key, plain, ctx, eph)
  let p = passwords_core::seal_password_secret(box_key, plain, ctx, eph)
}
`;
    const errs = checkSyncKemWiring("cc_fake.pion", bad);
    assert.equal(errs.length, 2);
  });

  it("allows calls that wire kem= and ignores comments", () => {
    const good = `
// vault_core::open_seal(priv, sealed, ctx)
fn foo() {
  let s = vault_core::seal_with(box_key, plain, ctx, eph, kem=self.vault_kem())
  let p = passwords_core::seal_password_secret(box_key, plain, ctx, eph, kem=self.vault_kem())
}
`;
    assert.deepEqual(checkSyncKemWiring("cc_fake.pion", good), []);
  });
});
