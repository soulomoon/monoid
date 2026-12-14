import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolve } from "node:path";
import { checkRepository } from "../scripts/pq-identity-guard.ts";

describe("pq-identity-guard", () => {
  it("passes cleanly on the current repository", () => {
    const res = checkRepository(resolve(process.cwd()));
    assert.deepEqual(res.errors, []);
    assert.ok(res.checkedFiles >= 14);
  });
});
