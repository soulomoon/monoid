// Wave B6c-1 R3 contract parity test against the REAL Station `station/src/api/routes/changed.ts` handler:
// verifies that `{ digests }` is rejected with 400 by the real Station route, while `{ held }` is accepted
// and produces `{ order, rows }`, and bodies > 1_000_000 bytes are rejected with 413.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { changed } from "../../../station/src/api/routes/changed.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const syncSchedulerPath = resolve(__dirname, "../packages/sync/src/sync_scheduler.pion");

const makeReq = (body) => ({
  method: "POST",
  path: "/changed/shared",
  headers: new Headers({ "content-type": "application/json" }),
  body: Buffer.from(body, "utf8"),
});

test("real station POST /changed/shared rejects {digests} with 400 and accepts {held} returning {order,rows}", async () => {
  const calls = [];
  const read = async (_r, op, args) => {
    calls.push({ op, args });
    return { status: 200, headers: {}, body: JSON.stringify({ order: ["c1", "c2"], rows: [{ id: "c2", title: "Updated" }] }) };
  };

  // 1) Legacy/wrong `{ digests }` payload MUST be rejected with HTTP 400
  const bad = await changed(read, makeReq(JSON.stringify({ digests: { c1: "d1" } })), "chats", { shared: 1 }, "id");
  assert.equal(bad.status, 400, "real station route rejects { digests } with 400");
  assert.equal(calls.length, 0, "read handler not invoked on 400");

  // 2) Real `{ held }` payload MUST be accepted and forwarded with held map
  const ok = await changed(read, makeReq(JSON.stringify({ held: { c1: "d1", c2: "old" } })), "chats", { shared: 1 }, "id");
  assert.equal(ok.status, 200, "real station route accepts { held }");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, "changed");
  assert.deepEqual(calls[0].args.held, { c1: "d1", c2: "old" });
  const parsed = JSON.parse(ok.body);
  assert.deepEqual(parsed.order, ["c1", "c2"]);
  assert.equal(parsed.rows.length, 1);

  // 3) Oversized body (> 1_000_000 bytes) MUST return HTTP 413
  const big = await changed(read, makeReq("x".repeat(1_000_001)), "chats", { shared: 1 }, "id");
  assert.equal(big.status, 413, "real station route rejects oversized body with 413");

  // 4) Static contract check: sync_scheduler.pion sends `"held"` and reads `"order"` & `"rows"`
  const src = readFileSync(syncSchedulerPath, "utf8");
  assert.ok(src.includes('("held", base_codec::json_obj(digests))'), "sync_scheduler.pion sends { held }");
  assert.ok(src.includes('json_get(j, "order")') && src.includes('json_get(j, "rows")'), "sync_scheduler.pion parses { order, rows }");
});
