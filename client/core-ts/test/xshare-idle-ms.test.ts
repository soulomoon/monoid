// Unit tests for `chat.xshare` optional `idleMs` parameter parsing, `ChatShare` shape conformance,
// and `views/xshare.ts` `shown()` projection of `idleMs`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { conform } from "../src/conform.ts";
import { parseCall } from "../src/core/calls.ts";
import { shown } from "../src/views/xshare.ts";

test("parseCall(chat.xshare) accepts optional idleMs (0 or positive u64) and rejects negative/non-integer", () => {
  const base = { station: "W1/st1", session: "s1", to: ["W2"], write: true };
  const cDefault = parseCall("chat.xshare", base);
  assert.equal(cDefault.kind, "chatXshare");
  assert.equal("idleMs" in cDefault ? cDefault.idleMs : undefined, undefined);

  const cPerm = parseCall("chat.xshare", { ...base, idleMs: 0 });
  assert.equal(cPerm.kind, "chatXshare");
  assert.equal((cPerm as any).idleMs, 0);

  const cCustom = parseCall("chat.xshare", { ...base, idleMs: 86_400_000 });
  assert.equal(cCustom.kind, "chatXshare");
  assert.equal((cCustom as any).idleMs, 86_400_000);

  assert.throws(() => parseCall("chat.xshare", { ...base, idleMs: -1 }));
  assert.throws(() => parseCall("chat.xshare", { ...base, idleMs: 1.5 }));
});

test("views/xshare.shown projects idleMs from thread.xshare and optimistic asked, conforming to ChatShare shape", () => {
  const places = [
    { id: "W1", name: "One", role: "owner", emoji: null, icon: null },
    { id: "W2", name: "Two", role: "member", emoji: null, icon: null },
  ];
  const thread = {
    home: "s1",
    creator: { id: "alice@example.com" },
    xshare: { to: [{ workspace: "W2", name: "Two" }], write: true, idleMs: 86_400_000 },
  };
  const view = shown({ places, asked: () => undefined, me: "alice@example.com" }, "W1/st1", thread);
  assert.equal(view?.idleMs, 86_400_000);
  const shaped = conform("ChatShare", view);
  assert.ok("ok" in shaped, `ChatShare conform failed: ${"error" in shaped ? shaped.error : ""}`);
  assert.equal((shaped as any).ok.idleMs, 86_400_000);

  const optimistic = shown(
    { places, asked: () => ({ to: ["W2"], write: false, idleMs: 0 }), me: "alice@example.com" },
    "W1/st1",
    thread,
  );
  assert.equal(optimistic?.idleMs, 0);
  const shapedOpt = conform("ChatShare", optimistic);
  assert.ok("ok" in shapedOpt);
  assert.equal((shapedOpt as any).ok.idleMs, 0);

  // When to is empty (optimistic stop / unshared), idleMs must be omitted even if thread.xshare had one
  const revoked = shown(
    { places, asked: () => ({ to: [], write: false }), me: "alice@example.com" },
    "W1/st1",
    thread,
  );
  assert.equal("idleMs" in (revoked ?? {}), false);
  const shapedRevoked = conform("ChatShare", revoked);
  assert.ok("ok" in shapedRevoked);
  assert.equal("idleMs" in (shapedRevoked as any).ok, false);
});
