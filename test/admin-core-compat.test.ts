// Cross-checks against the old client while it still shares persisted accounts and times with the console.
import "./admin-words.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { FakeIndexedDB, MemoryStorage } from "./admin-storage.ts";

const root = new URL("..", import.meta.url);
/** A module of the core, untyped here: the core is checked by its own tsconfig (client/core-ts), not this one's. */
// deno-lint-ignore no-explicit-any
const core = (path: string): Promise<any> => import(new URL(path, root).href);
// channel.ts chooses the product on first import. Give both clients the same origin before loading either.
const origin = "https://admin.monoid.build";
Object.assign(globalThis, { location: new URL("/overview", origin) });
const NOW_S = () => Math.floor(Date.now() / 1000);
const account = (over: Record<string, unknown> = {}) => ({ sub: "op", email: "op@example.test", name: "Op", picture: "", access: "a1", refresh: "r1", access_expires: NOW_S() + 3600, session: "01SESSION", ...over });
const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
test("the console and WebHost read each other's persisted accounts", async (t) => {
  const idb = new FakeIndexedDB();
  const local = new MemoryStorage();
  Object.assign(globalThis, { indexedDB: idb, localStorage: local });
  const { WebHost } = await core("client/core-ts/src/hosts/web.ts");
  const { Accounts } = await core("client/core-ts/src/accounts.ts");
  const { Effect } = await core("client/core-ts/node_modules/effect/dist/index.js");
  const host = new WebHost(() => {}, false, () => Promise.reject(new Error("no sqlite")));
  // What a console that ran on the core left: its accounts, as its web host wrote them.
  await Effect.runPromise(host.storageSet("accounts", bytes([account()])));
  // And the sign-in page handed on a new account and a newer session of the one kept.
  local.setItem("stillfail.signedIn", JSON.stringify([
    { sub: "new", email: "new@example.test", name: "New", picture: "", access: "na", refresh: "nr", accessExpires: NOW_S() + 100 },
    { sub: "op", email: "op@example.test", name: "Op", picture: "p", access: "a2", refresh: "r2", accessExpires: NOW_S() + 7200 },
  ]));
  const auth = await import("../web/src/admin/auth.ts");
  t.after(() => auth.resetForTests());
  const list = await auth.loadAccounts();
  assert.deepEqual(list.map((a) => a.sub), ["op", "new"]);
  // The core reads what the console wrote.
  const accounts = await Effect.runPromise(Accounts.load(host));
  assert.equal(accounts.isUnloaded(), false);
  assert.deepEqual(accounts.list().map((a: { sub: string }) => a.sub), ["op", "new"]);
  assert.equal(accounts.stored("op")?.refresh, "r2");
});

test("the cloud's codes are said as the core says them", async () => {
  const brand = await core("client/core-ts/src/brand.ts");
  brand.setCloud(origin);
  const { setSaid } = await import("../web/ui/src/words.ts");
  const { sayProduct } = await import("../web/src/channel.ts");
  setSaid(sayProduct);
  const { CLOUD_WORDS, cloudError } = await import("../web/src/admin/api.ts");
  const { cloudError: theirs } = await core("client/core-ts/src/cloud.ts");
  const source = readFileSync(new URL("client/core-ts/src/cloud.ts", root), "utf8");
  const codes = [...source.slice(source.indexOf("function message(")).matchAll(/^\s+([a-z_0-9]+|\[NOT_BETA\]): "core-misc\.cloud\./gm)].map((m) => (m[1] === "[NOT_BETA]" ? "not_beta" : m[1]!));
  assert.ok(codes.length > 30);
  for (const code of [...codes, "invalid_email", "no_such_code"]) {
    assert.equal(cloudError(code, 400).message, theirs(code, 400).message, code);
    if (code !== "no_such_code") assert.ok(code in CLOUD_WORDS, code);
  }
});

test("the console decorates every old seconds and milliseconds field as the core did", async () => {
  const { decorateTimes } = await import("../web/src/admin/time.ts");
  const { times } = await core("client/core-ts/src/present.ts");
  const now = 1_790_000_123_000;
  const seconds = ["created_at", "expires_at", "used_at", "last_used_at", "revoked_at", "last_seen", "lastSeen", "updated_at", "delivered_at", "added_at"];
  const millis = ["createdAt", "lastActiveAt", "lastUsedAt", "checkedAt", "resetsAt", "seenAt"];
  const value = { rows: [
    Object.fromEntries(seconds.map((k, i) => [k, now / 1000 + (i - 7) * 86400])),
    Object.fromEntries(millis.map((k, i) => [k, now + (i - 3) * 60000])),
  ] };
  for (const offsetMin of [-420, 0, 330, 480]) assert.deepEqual(decorateTimes(value, now, offsetMin), times(value, { now, offsetMin }));
});
