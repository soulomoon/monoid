import assert from "node:assert/strict";
import test from "node:test";
import { AdminKeyScopeMismatchError, createScopedAdminKey, grantedScopesMatch } from "../web/src/admin/key-scopes.ts";

const MESSAGES = {
  revoked: "Scope mismatch: key automatically revoked",
  revokeFailed: (id: string) => `Scope mismatch: auto-revoke failed for ${id}`,
};

test("grantedScopesMatch requires an array matching the exact requested scope set regardless of order", () => {
  assert.equal(grantedScopesMatch(["read"], ["read"]), true);
  assert.equal(grantedScopesMatch(["workspaces:provision", "read"], ["read", "workspaces:provision"]), true);
  assert.equal(grantedScopesMatch(["read"], undefined), false);
  assert.equal(grantedScopesMatch(["read"], null), false);
  assert.equal(grantedScopesMatch(["read"], ["*"]), false);
  assert.equal(grantedScopesMatch(["read", "users"], ["read"]), false);
  assert.equal(grantedScopesMatch(["read"], ["read", "users"]), false);
});

test("createScopedAdminKey returns the created key without revoking when server honors requested scopes", async () => {
  const revoked: string[] = [];
  const created = await createScopedAdminKey(
    ["workspaces:provision", "read"],
    async () => ({
      id: "ak_ok_1",
      key: "sfa_ok",
      origin: "https://app.example.test",
      host: "app.example.test",
      scopes: ["read", "workspaces:provision"],
    }),
    async (id) => {
      revoked.push(id);
    },
    MESSAGES,
  );
  assert.equal(created.id, "ak_ok_1");
  assert.deepEqual(created.scopes, ["read", "workspaces:provision"]);
  assert.deepEqual(revoked, []);
});

test("createScopedAdminKey auto-revokes and fails closed when an older API omits scopes", async () => {
  const revoked: string[] = [];
  await assert.rejects(
    () =>
      createScopedAdminKey(
        ["read"],
        async () => ({
          id: "ak_legacy_1",
          key: "sfa_legacy",
          origin: "https://app.example.test",
          host: "app.example.test",
        }),
        async (id) => {
          revoked.push(id);
          return { ok: true };
        },
        MESSAGES,
      ),
    (err: unknown) => {
      assert.ok(err instanceof AdminKeyScopeMismatchError);
      assert.equal(err.code, "scope_mismatch_revoked");
      assert.equal(err.keyId, "ak_legacy_1");
      assert.equal(err.message, MESSAGES.revoked);
      return true;
    },
  );
  assert.deepEqual(revoked, ["ak_legacy_1"]);
});

test("createScopedAdminKey auto-revokes and fails closed when server grants wider scopes than requested", async () => {
  const revoked: string[] = [];
  await assert.rejects(
    () =>
      createScopedAdminKey(
        ["read"],
        async () => ({
          id: "ak_wide_1",
          key: "sfa_wide",
          origin: "https://app.example.test",
          host: "app.example.test",
          scopes: ["*"],
        }),
        async (id) => {
          revoked.push(id);
          return { ok: true };
        },
        MESSAGES,
      ),
    (err: unknown) => {
      assert.ok(err instanceof AdminKeyScopeMismatchError);
      assert.equal(err.code, "scope_mismatch_revoked");
      assert.equal(err.keyId, "ak_wide_1");
      return true;
    },
  );
  assert.deepEqual(revoked, ["ak_wide_1"]);
});

test("createScopedAdminKey reports manual-revocation error when auto-revoke fails", async () => {
  await assert.rejects(
    () =>
      createScopedAdminKey(
        ["read"],
        async () => ({
          id: "ak_stuck_1",
          key: "sfa_stuck",
          origin: "https://app.example.test",
          host: "app.example.test",
        }),
        async () => {
          throw new Error("network down");
        },
        MESSAGES,
      ),
    (err: unknown) => {
      assert.ok(err instanceof AdminKeyScopeMismatchError);
      assert.equal(err.code, "scope_mismatch_revoke_failed");
      assert.equal(err.keyId, "ak_stuck_1");
      assert.ok(err.message.includes("ak_stuck_1"));
      return true;
    },
  );
});
