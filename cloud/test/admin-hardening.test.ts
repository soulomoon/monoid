import assert from "node:assert/strict";
import test from "node:test";
import { adminRouteTemplate, consoleAdminResult, decodeAdminKeyScopes, redactInviteCode, scopeSatisfies } from "../src/admin.ts";
import { digest } from "../src/auth.ts";
import { HUB_KEY_ROTATION_GRACE_SEC } from "../src/directory/hub.ts";
import { API_KEY_RATE } from "../src/limits.ts";
import { harness } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;

function callWith(h: Harness, bearer: string, ip = "203.0.113.10") {
  return (method: string, path: string, body?: unknown) =>
    h.fetch(path, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        "cf-connecting-ip": ip,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
}

async function assertInsufficientScope(res: { status: number; json(): Promise<unknown> }, expectedRequired: string, label: string) {
  assert.equal(res.status, 403, `${label}: expected 403`);
  assert.deepEqual(await res.json(), { error: "insufficient_scope", required: expectedRequired }, label);
}

test("pillar 1: admin_keys orthogonal scopes, fail-least-privilege defaults, validation, legacy NULL migration, and fail-closed unmapped routes", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const bobTokens = await h.login("bob");
    const carolTokens = await h.login("carol");
    const aliceAdmin = h.as(aliceTokens, "admin");
    const bob = h.as(bobTokens);

    // Invalid scopes rejected with 400 invalid_scopes
    for (const badScopes of [[], [""], ["bogus"], ["read", "nope"], "read", 123, null, [42]]) {
      const res = await aliceAdmin("POST", "/v1/admin/keys", { name: "Bad", scopes: badScopes });
      assert.equal(res.status, 400, JSON.stringify(badScopes));
      assert.deepEqual(await res.json(), { error: "invalid_scopes" }, JSON.stringify(badScopes));
    }

    // Omitting scopes defaults to least-privilege ["read"] on /v1/admin/keys
    const defaultKey = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "Default Read" })).json()) as { id: string; key: string; prefix: string; scopes: string[] };
    assert.deepEqual(defaultKey.scopes, ["read"]);

    // POST /v1/admin/keys/scoped requires explicit valid scopes (400 when omitted/invalid), audits normally, and refuses API keys (403)
    const missingScoped = await aliceAdmin("POST", "/v1/admin/keys/scoped", { name: "No Scopes" });
    assert.equal(missingScoped.status, 400);
    assert.deepEqual(await missingScoped.json(), { error: "invalid_scopes" });
    const badScoped = await aliceAdmin("POST", "/v1/admin/keys/scoped", { name: "Bad Scopes", scopes: ["bogus"] });
    assert.equal(badScoped.status, 400);
    assert.deepEqual(await badScoped.json(), { error: "invalid_scopes" });
    const scopedRes = await aliceAdmin("POST", "/v1/admin/keys/scoped", { name: "Explicit Scoped", days: 14, scopes: ["workspaces:provision", "read"] });
    assert.equal(scopedRes.status, 201);
    const scopedKey = (await scopedRes.json()) as { id: string; key: string; prefix: string; scopes: string[] };
    assert.deepEqual(scopedKey.scopes, ["read", "workspaces:provision"]);
    assert.equal(adminRouteTemplate("/v1/admin/keys/scoped"), "/v1/admin/keys/scoped");
    // Unrecognized /v1/admin/keys/<subroute> (as an older server before #11120 treats /v1/admin/keys/scoped) returns 404 and writes zero rows
    const keyCountBeforeUnknown = ((await (await aliceAdmin("GET", "/v1/admin/keys")).json()) as { keys: unknown[] }).keys.length;
    assert.equal((await aliceAdmin("POST", "/v1/admin/keys/unrecognized", { name: "Should Not Mint", scopes: ["read"] })).status, 404);
    assert.equal(((await (await aliceAdmin("GET", "/v1/admin/keys")).json()) as { keys: unknown[] }).keys.length, keyCountBeforeUnknown);
    assert.equal((await callWith(h, scopedKey.key, "203.0.113.10")("POST", "/v1/admin/keys/scoped", { name: "No", scopes: ["read"] })).status, 403);

    // Explicit scopes are deduplicated and sorted, reflected in /keys, /me, and audit
    const multiKey = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "Normalized", scopes: ["users", "read", "users"] })).json()) as { id: string; key: string; prefix: string; scopes: string[] };
    assert.deepEqual(multiKey.scopes, ["read", "users"]);
    const meMulti = (await (await callWith(h, multiKey.key)("GET", "/v1/admin/me")).json()) as { key: { scopes: string[] } };
    assert.deepEqual(meMulti.key.scopes, ["read", "users"]);
    const listedKeys = ((await (await aliceAdmin("GET", "/v1/admin/keys")).json()) as { keys: { id: string; scopes: string[] }[] }).keys;
    assert.deepEqual(listedKeys.find((k) => k.id === multiKey.id)?.scopes, ["read", "users"]);
    const auditAfterCreate = ((await (await aliceAdmin("GET", "/v1/admin/audit")).json()) as { audit: { action: string; target: string; detail: string }[] }).audit;
    assert.ok(auditAfterCreate.some((e) => e.action === "key.create" && e.target === "Normalized" && e.detail.includes("scopes=read,users")));

    // Seed workspace and feedback for matrix testing
    const fbRes = await bob("POST", "/v1/feedback", { key: "fb-matrix", title: "Matrix bug", body: "details", area: "web" });
    assert.equal(fbRes.status, 201);
    const fb = (await fbRes.json()) as { id: string; number: number };
    const bobWs = ((await (await bob("POST", "/v1/workspaces", { name: "Customer WS" })).json()) as { id: string }).id;

    // Helper to mint a scoped key
    const makeKey = async (name: string, scopes: string[]) => {
      const res = await aliceAdmin("POST", "/v1/admin/keys", { name, scopes });
      assert.equal(res.status, 201, name);
      return (await res.json()) as { id: string; key: string; prefix: string; scopes: string[] };
    };

    // 1a. `read` key: all GETs succeed (except /keys), all writes 403 insufficient_scope
    const readCall = callWith(h, defaultKey.key, "203.0.113.11");
    for (const getPath of [
      "/v1/admin/me",
      "/v1/admin/users",
      "/v1/admin/audit",
      "/v1/admin/workspaces",
      "/v1/admin/hub",
      "/v1/admin/hub/load",
      "/v1/admin/client-metrics",
      "/v1/admin/invite-codes",
      "/v1/admin/feedback",
      `/v1/admin/feedback/FB-${fb.number}`,
      "/v1/admin/relays",
    ]) {
      assert.equal((await readCall("GET", getPath)).status, 200, `read GET ${getPath}`);
    }
    assert.equal((await readCall("GET", "/v1/admin/keys")).status, 403);
    await assertInsufficientScope(await readCall("POST", "/v1/admin/pending", { email: "x@example.com", beta: true }), "users", "read POST pending");
    await assertInsufficientScope(await readCall("POST", `/v1/admin/users/${bobTokens.subject}/block`, { on: true }), "users:block", "read POST block");
    await assertInsufficientScope(await readCall("POST", "/v1/admin/workspaces", { name: "No", owners: ["lin@example.com"], members: 5, stations: 5 }), "workspaces:provision", "read POST workspaces");
    await assertInsufficientScope(await readCall("POST", `/v1/admin/workspaces/${bobWs}/delete`), "workspaces:admin", "read POST delete");
    await assertInsufficientScope(await readCall("POST", "/v1/admin/hub", { mode: "off" }), "infra", "read POST hub");
    await assertInsufficientScope(await readCall("POST", `/v1/admin/feedback/${fb.id}/status`, { status: "triaged" }), "feedback", "read POST feedback status");

    // 1b. `feedback` key: feedback GET/status/reply allowed, non-feedback denied
    const fbKey = await makeKey("FB Bot", ["feedback"]);
    const fbCall = callWith(h, fbKey.key, "203.0.113.12");
    assert.equal((await fbCall("GET", "/v1/admin/feedback")).status, 200);
    assert.equal((await fbCall("GET", `/v1/admin/feedback/FB-${fb.number}`)).status, 200);
    assert.equal((await fbCall("POST", `/v1/admin/feedback/${fb.id}/status`, { status: "triaged" })).status, 200);
    // Reply returns 409 undeliverable (account report has no station), proving scope check passed!
    assert.equal((await fbCall("POST", `/v1/admin/feedback/${fb.id}/reply`, { text: "noted" })).status, 409);
    await assertInsufficientScope(await fbCall("GET", "/v1/admin/users"), "read", "feedback GET users");
    await assertInsufficientScope(await fbCall("POST", "/v1/admin/invite-codes", {}), "users", "feedback POST invite-codes");

    // 1c. `users` key: pending/beta/may-create/invite-codes allowed, users/:sub/block DENIED!
    const usersKey = await makeKey("Users Bot", ["users"]);
    const usersCall = callWith(h, usersKey.key, "203.0.113.13");
    assert.equal((await usersCall("POST", "/v1/admin/pending", { email: "pend@example.com", beta: true })).status, 200);
    assert.equal((await usersCall("POST", "/v1/admin/pending/remove", { email: "pend@example.com" })).status, 200);
    assert.equal((await usersCall("POST", `/v1/admin/users/${carolTokens.subject}/beta`, { on: true })).status, 200);
    assert.equal((await usersCall("POST", `/v1/admin/users/${carolTokens.subject}/may-create`, { on: true })).status, 200);
    const codeMade = (await (await usersCall("POST", "/v1/admin/invite-codes", { note: "u" })).json()) as { code: string };
    assert.equal((await usersCall("GET", "/v1/admin/invite-codes")).status, 200);
    assert.equal((await usersCall("POST", `/v1/admin/invite-codes/${codeMade.code}/revoke`)).status, 200);
    await assertInsufficientScope(await usersCall("POST", `/v1/admin/users/${carolTokens.subject}/block`, { on: true }), "users:block", "users POST block");
    await assertInsufficientScope(await usersCall("GET", "/v1/admin/workspaces"), "read", "users GET workspaces");

    // 1d. `users:block` key: only block allowed, beta/pending/workspaces denied
    const blockKey = await makeKey("Block Bot", ["users:block"]);
    const blockCall = callWith(h, blockKey.key, "203.0.113.14");
    assert.equal((await blockCall("POST", `/v1/admin/users/${carolTokens.subject}/block`, { on: true })).status, 200);
    assert.equal((await blockCall("POST", `/v1/admin/users/${carolTokens.subject}/block`, { on: false })).status, 200);
    assert.equal((await blockCall("POST", `/v1/admin/users/${aliceTokens.subject}/block`, { on: true })).status, 403);
    await assertInsufficientScope(await blockCall("POST", `/v1/admin/users/${carolTokens.subject}/beta`, { on: false }), "users", "block POST beta");
    await assertInsufficientScope(await blockCall("GET", "/v1/admin/users"), "read", "block GET users");

    // 1e. `workspaces:provision` key: provisioning endpoints allowed; /owners, /delete, /hub, /block ALL 403 insufficient_scope!
    // This eliminates the PR #11083 bypass where an sfa_ key could promote itself via /owners to access another workspace's provision keys.
    const provKey = await makeKey("Provision Only", ["workspaces:provision"]);
    const provCall = callWith(h, provKey.key, "203.0.113.15");
    const entRes = await provCall("POST", "/v1/admin/workspaces", { name: "Fleet Co", owners: ["alice@example.test", "lin@example.com"], members: 10, stations: 16 });
    assert.equal(entRes.status, 200);
    const entWs = ((await entRes.json()) as { id: string }).id;
    assert.equal((await provCall("POST", `/v1/admin/workspaces/${entWs}/limits`, { members: 15, stations: 20 })).status, 200);
    assert.equal((await provCall("POST", `/v1/admin/workspaces/${entWs}/added/remove`, { email: "lin@example.com" })).status, 200);
    assert.equal((await provCall("GET", `/v1/admin/workspaces/${entWs}/provision-keys`)).status, 200);
    const pkRes = await provCall("POST", `/v1/admin/workspaces/${entWs}/provision-keys`, { name: "fleet-1" });
    assert.equal(pkRes.status, 200);
    const pkId = ((await pkRes.json()) as { id: string }).id;
    assert.equal((await provCall("POST", `/v1/admin/workspaces/${entWs}/provision-keys/${pkId}/revoke`)).status, 200);
    // Still cannot touch bob's workspace provision keys (403 forbidden) AND cannot self-promote via /owners (403 insufficient_scope)!
    assert.equal((await provCall("GET", `/v1/admin/workspaces/${bobWs}/provision-keys`)).status, 403);
    await assertInsufficientScope(await provCall("POST", `/v1/admin/workspaces/${bobWs}/owners`, { emails: ["alice@example.test"] }), "workspaces:admin", "provision POST owners");
    await assertInsufficientScope(await provCall("POST", `/v1/admin/workspaces/${entWs}/delete`), "workspaces:admin", "provision POST delete");
    await assertInsufficientScope(await provCall("POST", `/v1/admin/workspaces/${entWs}/hub`, { enabled: true }), "workspaces:admin", "provision POST hub");
    await assertInsufficientScope(await provCall("POST", `/v1/admin/users/${bobTokens.subject}/block`, { on: true }), "users:block", "provision POST block");
    await assertInsufficientScope(await provCall("GET", "/v1/admin/workspaces"), "read", "provision GET workspaces");

    // 1f. `workspaces:admin` key: implies workspaces:provision AND allows /owners, /hub, /delete
    const wsAdminKey = await makeKey("WS Admin", ["workspaces:admin"]);
    const wsAdminCall = callWith(h, wsAdminKey.key, "203.0.113.16");
    assert.equal((await wsAdminCall("POST", `/v1/admin/workspaces/${entWs}/limits`, { members: 12, stations: 16 })).status, 200);
    assert.equal((await wsAdminCall("POST", `/v1/admin/workspaces/${entWs}/owners`, { emails: ["bob@example.test"] })).status, 200);
    assert.equal((await wsAdminCall("POST", `/v1/admin/workspaces/${entWs}/hub`, { enabled: true })).status, 200);
    assert.equal((await wsAdminCall("POST", `/v1/admin/workspaces/${entWs}/delete`)).status, 200);
    await assertInsufficientScope(await wsAdminCall("POST", "/v1/admin/hub", { mode: "off" }), "infra", "wsAdmin POST hub");
    await assertInsufficientScope(await wsAdminCall("POST", `/v1/admin/users/${bobTokens.subject}/block`, { on: true }), "users:block", "wsAdmin POST block");

    // 1g. `infra` key: relays/* and hub config/rotate allowed, workspaces/users denied
    const infraKey = await makeKey("Infra Bot", ["infra"]);
    const infraCall = callWith(h, infraKey.key, "203.0.113.17");
    assert.equal((await infraCall("GET", "/v1/admin/hub")).status, 200);
    assert.equal((await infraCall("POST", "/v1/admin/hub", { url: "https://hub.example.test", mode: "allowlist" })).status, 200);
    assert.equal((await infraCall("POST", "/v1/admin/hub/rotate-key", {})).status, 200);
    assert.equal((await infraCall("GET", "/v1/admin/relays")).status, 200);
    assert.equal((await infraCall("POST", "/v1/admin/relays/list", {})).status, 200);
    assert.equal((await infraCall("POST", "/v1/admin/relays/put", { url: "https://jp.relay.example", name: "Tokyo" })).status, 200);
    assert.equal((await infraCall("POST", "/v1/admin/relays/remove", { url: "https://jp.relay.example" })).status, 200);
    await assertInsufficientScope(await infraCall("GET", "/v1/admin/users"), "read", "infra GET users");
    await assertInsufficientScope(await infraCall("POST", `/v1/admin/workspaces/${bobWs}/delete`), "workspaces:admin", "infra POST ws delete");

    // 1h. Wildcard `*` key: fails closed on unmapped routes AND still 403 on /v1/admin/keys*
    const starKey = await makeKey("Wildcard", ["*"]);
    const starCall = callWith(h, starKey.key, "203.0.113.18");
    assert.equal((await starCall("GET", "/v1/admin/keys")).status, 403);
    assert.equal((await starCall("POST", "/v1/admin/keys", { name: "nope" })).status, 403);
    await assertInsufficientScope(await starCall("GET", "/v1/admin/unmapped-route"), "unknown", "wildcard unmapped GET");
    await assertInsufficientScope(await starCall("POST", "/v1/admin/unmapped-route", {}), "unknown", "wildcard unmapped POST");

    // 1i. Legacy `scopes IS NULL` row decodes to ["*"]; corrupted JSON fails closed to []
    const directory = await h.object("DIRECTORY", "primary");
    const legacyKey = await makeKey("Legacy", ["read"]);
    await directory.clearAdminKeyScopes(legacyKey.id);
    const legacyCall = callWith(h, legacyKey.key, "203.0.113.19");
    const legacyMe = (await (await legacyCall("GET", "/v1/admin/me")).json()) as { key: { scopes: string[] } };
    assert.deepEqual(legacyMe.key.scopes, ["*"]);
    assert.equal((await legacyCall("POST", "/v1/admin/pending", { email: "legacy@example.com", beta: true })).status, 200);
    assert.equal((await legacyCall("GET", "/v1/admin/keys")).status, 403);

    const corruptKey = await makeKey("Corrupt", ["read"]);
    await directory.corruptAdminKeyScopes(corruptKey.id, "{not-json");
    const corruptCall = callWith(h, corruptKey.key, "203.0.113.20");
    await assertInsufficientScope(await corruptCall("GET", "/v1/admin/me"), "read", "corrupted scopes fail closed");
    await assertInsufficientScope(await corruptCall("GET", "/v1/admin/users"), "read", "corrupted scopes deny users");

    // Partial corruption containing "*" + invalid element MUST fail closed to [] (never salvage "*")
    assert.deepEqual(decodeAdminKeyScopes(null), ["*"]);
    assert.deepEqual(decodeAdminKeyScopes('["*", "bogus"]'), []);
    assert.deepEqual(decodeAdminKeyScopes('["read", 123]'), []);
    assert.deepEqual(decodeAdminKeyScopes("[]"), []);
    assert.deepEqual(decodeAdminKeyScopes('["read", "users"]'), ["read", "users"]);
    const mixedCorruptKey = await makeKey("MixedCorrupt", ["read"]);
    await directory.corruptAdminKeyScopes(mixedCorruptKey.id, '["*", "bogus"]');
    const mixedCall = callWith(h, mixedCorruptKey.key, "203.0.113.21");
    await assertInsufficientScope(await mixedCall("GET", "/v1/admin/me"), "read", "mixed corrupt scopes fail closed");
    await assertInsufficientScope(await mixedCall("GET", "/v1/admin/users"), "read", "mixed corrupt scopes deny users");
  } finally {
    await h.close();
  }
});

test("pillar 2: adminAddOwners and adminCreateWorkspace commit atomically in a single transaction with zero partial privilege escalation on 429", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const bobTokens = await h.login("bob");
    const aliceAdmin = h.as(aliceTokens, "admin");
    const bob = h.as(bobTokens);

    // Create a workspace capped at 2 members: owner=alice, member=bob (full: 2/2 seats)
    const wsRes = await aliceAdmin("POST", "/v1/admin/workspaces", {
      name: "Tight Cap",
      owners: ["alice@example.test"],
      members: 2,
      stations: 4,
    });
    assert.equal(wsRes.status, 200);
    const wsId = ((await wsRes.json()) as { id: string }).id;
    const alice = h.as(aliceTokens);
    assert.equal((await alice("POST", `/v1/workspaces/${wsId}/members`, { role: "member", emails: ["bob@example.test"] })).status, 200);

    // Attempt to promote bob AND add a 3rd email in one adminAddOwners call -> hits 429 too_many_members
    const failed = await aliceAdmin("POST", `/v1/admin/workspaces/${wsId}/owners`, {
      emails: ["bob@example.test", "extra@example.com"],
    });
    assert.equal(failed.status, 429);
    assert.deepEqual(await failed.json(), { error: "too_many_members" });

    // Bob MUST still be a plain member (promotion rolled back!), extra email NOT added, and NO workspace.owners audit row!
    const view = (await (await bob("GET", `/v1/workspaces/${wsId}`)).json()) as { role: string; members: { email: string; role: string }[]; added: { email: string }[] };
    assert.equal(view.role, "member", "bob must not be promoted when transaction rolled back");
    assert.equal(view.members.find((m) => m.email === "bob@example.test")?.role, "member");
    assert.deepEqual(view.added, []);
    const audit = ((await (await aliceAdmin("GET", "/v1/admin/audit")).json()) as { audit: { action: string }[] }).audit;
    assert.equal(audit.some((e) => e.action === "workspace.owners"), false, "no audit entry on rolled-back 429");

    // adminCreateWorkspace with owners exceeding limit leaves zero orphan workspace rows
    const beforeCount = ((await (await aliceAdmin("GET", "/v1/admin/workspaces")).json()) as { workspaces: unknown[] }).workspaces.length;
    const overCreate = await aliceAdmin("POST", "/v1/admin/workspaces", {
      name: "Should Not Exist",
      owners: ["lin@example.com", "chen@example.com"],
      members: 1,
      stations: 4,
    });
    assert.equal(overCreate.status, 429);
    const afterWorkspaces = ((await (await aliceAdmin("GET", "/v1/admin/workspaces")).json()) as { workspaces: { name: string }[] }).workspaces;
    assert.equal(afterWorkspaces.length, beforeCount);
    assert.equal(afterWorkspaces.some((w) => w.name === "Should Not Exist"), false);

    // Multi-account email seat cap: two users sharing one lowercase email need 2 seats, not 1
    const singleSeatRes = await aliceAdmin("POST", "/v1/admin/workspaces", {
      name: "One Seat Left",
      owners: ["alice@example.test"],
      members: 2,
      stations: 4,
    });
    assert.equal(singleSeatRes.status, 200);
    const singleSeatWs = ((await singleSeatRes.json()) as { id: string }).id;
    const directory = await h.object("DIRECTORY", "primary");
    await directory.seedUserRow("google_dup_1", "dup@example.com", "Dup Google");
    await directory.seedUserRow("oidc_dup_2", "DUP@example.com", "Dup OIDC");

    // Adding dup@example.com would insert 2 rows into a workspace with only 1 seat left -> 429 and 0 rows inserted
    const dupOwners = await aliceAdmin("POST", `/v1/admin/workspaces/${singleSeatWs}/owners`, { emails: ["dup@example.com"] });
    assert.equal(dupOwners.status, 429);
    assert.deepEqual(await dupOwners.json(), { error: "too_many_members" });
    const dupMembers = await alice("POST", `/v1/workspaces/${singleSeatWs}/members`, { role: "member", emails: ["dup@example.com"] });
    assert.equal(dupMembers.status, 429);
    assert.deepEqual(await dupMembers.json(), { error: "too_many_members" });
    const singleSeatView = (await (await alice("GET", `/v1/workspaces/${singleSeatWs}`)).json()) as { members: { email: string }[] };
    assert.equal(singleSeatView.members.length, 1, "neither multi-sub account was inserted when over seat cap");
  } finally {
    await h.close();
  }
});

test("pillar 3: edge format pre-check, LOGIN_LIMITS rate limiting, structured audit/denied logs without plaintext secrets, and idempotent removePending", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const alice = h.as(aliceTokens);
    const aliceAdmin = h.as(aliceTokens, "admin");
    const directory = await h.object("DIRECTORY", "primary");

    const ws = ((await (await alice("POST", "/v1/workspaces", { name: "Logs WS" })).json()) as { id: string }).id;
    const pk = (await (await alice("POST", `/v1/workspaces/${ws}/provision-keys`, { name: "K1" })).json()) as { key: string };
    const ak = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "ReadKey", scopes: ["read"] })).json()) as { id: string; key: string; prefix: string };

    await h.takeLogs();
    await directory.resetKeyVerifyCounts();

    // 3a. Edge format pre-check rejects malformed sfa_ and sfpk_ with 401 (or 404 when rejected by bearerToken) and ZERO Directory DO calls
    for (const badSfa of ["sfa_short", `sfa_${"a".repeat(42)}`, `sfa_${"a".repeat(44)}`, `sfa_${".".repeat(43)}`]) {
      const res = await h.fetch("/v1/admin/me", { headers: { authorization: `Bearer ${badSfa}`, "cf-connecting-ip": "198.51.100.1" } });
      assert.equal(res.status, 401, badSfa);
    }
    assert.equal(
      (await h.fetch("/v1/admin/me", { headers: { authorization: `Bearer sfa_${"!".repeat(43)}`, "cf-connecting-ip": "198.51.100.1" } })).status,
      404,
      "non-token characters rejected at bearerToken edge before Directory DO",
    );
    for (const badSfpk of ["sfpk_short", `sfpk_${"a".repeat(42)}`, `sfpk_${"a".repeat(44)}`]) {
      const res = await h.fetch("/v1/provision/verify", { headers: { authorization: `Bearer ${badSfpk}`, "cf-connecting-ip": "198.51.100.1" } });
      assert.equal(res.status, 401, badSfpk);
    }
    const countsAfterBad = await directory.keyVerifyCounts();
    assert.deepEqual([countsAfterBad.admin, countsAfterBad.provision], [0, 0], "invalid formats never hit Directory DO");

    // 3b. Auth-failure rate limiting for sfa_ (10 failures -> 401, 11th -> 429 without hitting Directory DO)
    const forgedSfa = `sfa_${"x".repeat(43)}`;
    for (let i = 0; i < API_KEY_RATE.maxFail; i++) {
      const res = await callWith(h, forgedSfa, "198.51.100.2")("GET", "/v1/admin/me");
      assert.equal(res.status, 401, `sfa fail ${i + 1}`);
    }
    assert.equal((await directory.keyVerifyCounts()).admin, API_KEY_RATE.maxFail);
    const sfaBlocked = await callWith(h, forgedSfa, "198.51.100.2")("GET", "/v1/admin/me");
    assert.equal(sfaBlocked.status, 429);
    assert.deepEqual(await sfaBlocked.json(), { error: "rate_limited" });
    assert.ok(Number(sfaBlocked.headers.get("retry-after")) >= 1);
    assert.equal((await directory.keyVerifyCounts()).admin, API_KEY_RATE.maxFail, "rate-limited sfa_ did not hit Directory DO");
    // Different IP is unaffected
    assert.equal((await callWith(h, ak.key, "198.51.100.3")("GET", "/v1/admin/me")).status, 200);

    // 3c. Auth-failure rate limiting for sfpk_ (10 failures -> 401, 11th -> 429 without hitting Directory DO)
    await directory.resetKeyVerifyCounts();
    const forgedSfpk = `sfpk_${"y".repeat(43)}`;
    for (let i = 0; i < API_KEY_RATE.maxFail; i++) {
      const res = await callWith(h, forgedSfpk, "198.51.100.4")("GET", "/v1/provision/verify");
      assert.equal(res.status, 401, `sfpk fail ${i + 1}`);
    }
    assert.equal((await directory.keyVerifyCounts()).provision, API_KEY_RATE.maxFail);
    const sfpkBlocked = await callWith(h, forgedSfpk, "198.51.100.4")("GET", "/v1/provision/verify");
    assert.equal(sfpkBlocked.status, 429);
    assert.deepEqual(await sfpkBlocked.json(), { error: "rate_limited" });
    assert.equal((await directory.keyVerifyCounts()).provision, API_KEY_RATE.maxFail, "rate-limited sfpk_ did not hit Directory DO");
    assert.equal((await callWith(h, pk.key, "198.51.100.5")("GET", "/v1/provision/verify")).status, 200);

    // 3d. Burst rate limit on valid sfa_ requests (120 allowed, 121st -> 429)
    const burstCall = callWith(h, ak.key, "198.51.100.6");
    for (let i = 0; i < API_KEY_RATE.maxReq; i++) {
      assert.equal((await burstCall("GET", "/v1/admin/me")).status, 200, `burst ${i + 1}`);
    }
    const burstLimited = await burstCall("GET", "/v1/admin/me");
    assert.equal(burstLimited.status, 429);
    assert.deepEqual(await burstLimited.json(), { error: "rate_limited" });

    // 3e. Structured external logs: admin_audit & admin_denied emitted, NEVER containing plaintext keys
    await h.takeLogs();
    assert.equal((await callWith(h, ak.key, "198.51.100.7")("POST", "/v1/admin/pending", { email: "lin@example.com", beta: true })).status, 403);
    assert.equal((await callWith(h, forgedSfa, "198.51.100.8")("GET", "/v1/admin/me")).status, 401);
    assert.equal((await aliceAdmin("POST", "/v1/admin/pending", { email: "lin@example.com", beta: true })).status, 200);

    const logs = await h.takeLogs();
    const parsed = logs.flatMap((l) => {
      try {
        return [{ level: l.level, json: JSON.parse(l.text) as Record<string, unknown>, raw: l.text }];
      } catch {
        return [];
      }
    });
    assert.ok(parsed.some((p) => p.level === "log" && p.json.kind === "admin_audit" && p.json.action === "pending.set" && p.json.target === "lin@example.com"));
    assert.ok(parsed.some((p) => p.level === "warn" && p.json.kind === "admin_denied" && p.json.status === 403 && p.json.reason === "insufficient_scope" && p.json.key_prefix === ak.prefix));
    assert.ok(parsed.some((p) => p.level === "warn" && p.json.kind === "admin_denied" && p.json.status === 401 && p.json.reason === "invalid_key" && p.json.key_prefix === forgedSfa.slice(0, 12)));
    for (const l of logs) {
      assert.equal(l.text.includes(ak.key), false, "plaintext admin key must never appear in logs");
      assert.equal(l.text.includes(forgedSfa), false, "full supplied sfa_ secret must never appear in logs");
      assert.equal(l.text.includes(pk.key), false, "plaintext provision key must never appear in logs");
    }

    // 3f. Idempotent removePending: removing nonexistent email produces NO audit entry
    const countPendingRemoves = async () =>
      (((await (await aliceAdmin("GET", "/v1/admin/audit")).json()) as { audit: { action: string }[] }).audit)
        .filter((e) => e.action === "pending.remove").length;
    assert.equal(await countPendingRemoves(), 0);
    assert.equal((await aliceAdmin("POST", "/v1/admin/pending/remove", { email: "never-existed@example.com" })).status, 200);
    assert.equal(await countPendingRemoves(), 0, "no-op removePending must not spam audit log");
    assert.equal((await aliceAdmin("POST", "/v1/admin/pending/remove", { email: "lin@example.com" })).status, 200);
    assert.equal(await countPendingRemoves(), 1);
    assert.equal((await aliceAdmin("POST", "/v1/admin/pending/remove", { email: "lin@example.com" })).status, 200);
    assert.equal(await countPendingRemoves(), 1, "second idempotent removePending must not duplicate audit log");
  } finally {
    await h.close();
  }
});

test("pillar 4: Cloudflare Access single-sided config fails closed, rejects pw-/apple_ accounts, and logs dual-identity audit trail", async () => {
  // 4a. Single-sided ACCESS_TEAM_DOMAIN only -> fails closed (never falls back to ADMIN_EMAIL)
  for (const accessOpt of [{ team: true, aud: false }, { team: false, aud: true }] as const) {
    const h = await harness({ access: accessOpt });
    try {
      const aliceTokens = await h.login("alice");
      const aliceAdmin = h.as(aliceTokens, "admin");
      assert.equal((await aliceAdmin("GET", "/v1/admin/me")).status, 404, `half-configured Access must fail closed: ${JSON.stringify(accessOpt)}`);
      const me = (await (await aliceAdmin("GET", "/v1/me")).json()) as { operator?: boolean };
      assert.equal(me.operator, false, `operator must be false when Access misconfigured: ${JSON.stringify(accessOpt)}`);
      // Even sfa_ admin keys fail closed when Access config is half-configured
      assert.equal((await h.fetch("/v1/admin/me", { headers: { authorization: `Bearer sfa_${"z".repeat(43)}` } })).status, 401);
    } finally {
      await h.close();
    }
  }

  // 4b. Full Access mode: rejects pw- review accounts, and audits dual-identity when Access email differs from session email
  const h = await harness({
    access: true,
    reviewAccounts: JSON.stringify([{ email: "review@example.test", password: "correct horse battery", name: "App Review" }]),
  });
  try {
    const bobTokens = await h.login("bob");
    const pwRes = await h.fetch("/v1/auth/password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "review@example.test", password: "correct horse battery", name: "iPhone" }),
    });
    assert.equal(pwRes.status, 200);
    const pwTokens = (await pwRes.json()) as { access_token: string };

    // pw- account is rejected even with a valid Cloudflare Access assertion
    const pwAccess = await h.accessToken("ops@team.example");
    assert.equal(
      (await h.fetchAdmin("/v1/admin/me", { headers: { authorization: `Bearer ${pwTokens.access_token}`, "cf-access-jwt-assertion": pwAccess } })).status,
      404,
    );
    const pwMe = (await (await h.fetchAdmin("/v1/me", { headers: { authorization: `Bearer ${pwTokens.access_token}`, "cf-access-jwt-assertion": pwAccess } })).json()) as { operator?: boolean };
    assert.equal(pwMe.operator, false);

    // Unlinked Apple (`apple_`) accounts are likewise rejected in both ADMIN_EMAIL and Cloudflare Access modes
    const appleResult = await consoleAdminResult(
      new Request("https://admin.relay.example/v1/admin/me", { headers: { "cf-access-jwt-assertion": pwAccess } }),
      { ADMIN_EMAIL: "alice@example.test", ACCESS_TEAM_DOMAIN: "https://team.cloudflareaccess.example", ACCESS_AUD: "test-access-aud" } as never,
      "alice@example.test",
      "apple_001234.abcdef",
    );
    assert.deepEqual(appleResult, { ok: false, reason: "disallowed_account_kind" });

    // Dual-identity: bob@example.test authenticated through Access as ops@team.example -> audit records both emails
    const diffRes = await h.fetchAdmin("/v1/admin/pending", {
      method: "POST",
      headers: {
        authorization: `Bearer ${bobTokens.access_token}`,
        "cf-access-jwt-assertion": await h.accessToken("ops@team.example"),
        "content-type": "application/json",
      },
      body: JSON.stringify({ email: "dual@example.com", beta: true }),
    });
    assert.equal(diffRes.status, 200);

    // Matching identity (case-insensitive): bob@example.test + Access BOB@example.test -> single email actor
    const sameRes = await h.fetchAdmin("/v1/admin/pending", {
      method: "POST",
      headers: {
        authorization: `Bearer ${bobTokens.access_token}`,
        "cf-access-jwt-assertion": await h.accessToken("BOB@example.test"),
        "content-type": "application/json",
      },
      body: JSON.stringify({ email: "same@example.com", beta: true }),
    });
    assert.equal(sameRes.status, 200);

    const auditRes = await h.fetchAdmin("/v1/admin/audit", {
      headers: { authorization: `Bearer ${bobTokens.access_token}`, "cf-access-jwt-assertion": await h.accessToken("ops@team.example") },
    });
    const audit = ((await auditRes.json()) as { audit: { actor: string; action: string; target: string }[] }).audit;
    assert.ok(audit.some((e) => e.action === "pending.set" && e.target === "dual@example.com" && e.actor === "bob@example.test [access:ops@team.example]"));
    assert.ok(audit.some((e) => e.action === "pending.set" && e.target === "same@example.com" && e.actor === "bob@example.test"));
  } finally {
    await h.close();
  }
});

test("pillar 5: hub rotate-key guards active 24h grace window (409 unless force:true) and move/export enforces MOVING gate with audit", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const aliceAdmin = h.as(aliceTokens, "admin");

    // 5a. Hub rotate-key: 1st succeeds, immediate 2nd returns 409 rotation_in_progress, force:true overrides with audit detail
    const rot1Res = await aliceAdmin("POST", "/v1/admin/hub/rotate-key", {});
    assert.equal(rot1Res.status, 200);
    const rot1 = (await rot1Res.json()) as { key_id: string; prev_key_id: string };

    const rot2Blocked = await aliceAdmin("POST", "/v1/admin/hub/rotate-key", {});
    assert.equal(rot2Blocked.status, 409);
    assert.deepEqual(await rot2Blocked.json(), { error: "rotation_in_progress" });
    // Previous key was NOT clobbered
    const cfgAfterBlocked = (await (await aliceAdmin("GET", "/v1/admin/hub")).json()) as { key_id: string; prev_key_id: string };
    assert.deepEqual([cfgAfterBlocked.key_id, cfgAfterBlocked.prev_key_id], [rot1.key_id, rot1.prev_key_id]);

    // Explicit force: true overrides grace window and records "force" in audit
    const rotForcedRes = await aliceAdmin("POST", "/v1/admin/hub/rotate-key", { force: true });
    assert.equal(rotForcedRes.status, 200);
    const rotForced = (await rotForcedRes.json()) as { key_id: string; prev_key_id: string };
    assert.equal(rotForced.prev_key_id, rot1.key_id);

    const auditAfterForce = ((await (await aliceAdmin("GET", "/v1/admin/audit")).json()) as { audit: { action: string; detail: string }[] }).audit
      .filter((e) => e.action === "hub.rotate_key");
    assert.deepEqual(auditAfterForce.map((e) => e.detail), ["force", ""]);

    // After grace window expires (> 24h), normal rotation without force succeeds again
    const infraKey = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "Hub Rotator", scopes: ["infra", "read"] })).json()) as { key: string };
    await h.fetch("/__test/later", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ seconds: HUB_KEY_ROTATION_GRACE_SEC + 1 }),
    });
    const infraCall = callWith(h, infraKey.key, "198.51.100.20");
    const rotAfterGrace = await infraCall("POST", "/v1/admin/hub/rotate-key", {});
    assert.equal(rotAfterGrace.status, 200);

    // 5b. move/export fails 409 not_moving when MOVING is unset; succeeds and audits once MOVING is set
    const expBlocked = await h.fetch("/v1/admin/move/export", {
      method: "POST",
      headers: { authorization: `Bearer ${h.adminToken}` },
    });
    assert.equal(expBlocked.status, 409);
    assert.deepEqual(await expBlocked.json(), { error: "not_moving" });

    await h.takeLogs();
    await h.setMoving(true);
    const expOk = await h.fetch("/v1/admin/move/export", {
      method: "POST",
      headers: { authorization: `Bearer ${h.adminToken}` },
    });
    assert.equal(expOk.status, 200);
    const moveLogs = await h.takeLogs();
    assert.ok(moveLogs.some((l) => l.level === "log" && l.text.includes('"kind":"admin_audit"') && l.text.includes('"action":"move.export"')));

    await h.setMoving(false);
    const auditAfterMove = ((await (await infraCall("GET", "/v1/admin/audit")).json()) as { audit: { actor: string; action: string; target: string; detail: string }[] }).audit;
    assert.ok(auditAfterMove.some((e) => e.actor === "admin-token" && e.action === "move.export" && e.target === "cloud" && e.detail === "accounts=1"));
  } finally {
    await h.close();
  }
});

test("invite codes are redacted in external logs, admin_denied uses route templates, and read-only keys never see redeemable codes", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const aliceAdmin = h.as(aliceTokens, "admin");
    const readKey = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "ReadOnly", scopes: ["read"] })).json()) as { key: string };
    const usersKey = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "UsersKey", scopes: ["users"] })).json()) as { key: string };
    const readCall = callWith(h, readKey.key, "198.51.100.30");
    const usersCall = callWith(h, usersKey.key, "198.51.100.31");

    // Seed a pre-existing legacy audit row holding a raw invite code
    const legacyCode = "ABCD-EFGH-JKMN";
    const directory = await h.object("DIRECTORY", "primary");
    await directory.seedLegacyAuditRow("alice@example.test", "code.create", legacyCode, "legacy");

    await h.takeLogs();

    // Mint two real invite codes, attempt a denied revoke with a read-only key, then legitimately revoke the second
    const made1 = (await (await aliceAdmin("POST", "/v1/admin/invite-codes", { note: "partner-1", days: 7 })).json()) as { code: string; url: string };
    const made2 = (await (await aliceAdmin("POST", "/v1/admin/invite-codes", { note: "partner-2", days: 7 })).json()) as { code: string; url: string };
    assert.equal((await readCall("POST", `/v1/admin/invite-codes/${made1.code}/revoke`)).status, 403);
    assert.equal((await aliceAdmin("POST", `/v1/admin/invite-codes/${made2.code}/revoke`)).status, 200);

    // 1. External logs (admin_audit and admin_denied) NEVER contain real invite codes and use route templates
    const logs = await h.takeLogs();
    for (const l of logs) {
      assert.equal(l.text.includes(made1.code), false, `real code 1 leaked to log: ${l.text}`);
      assert.equal(l.text.includes(made2.code), false, `real code 2 leaked to log: ${l.text}`);
    }
    const parsed = logs.flatMap((l) => {
      try {
        return [JSON.parse(l.text) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
    assert.ok(parsed.some((j) => j.kind === "admin_audit" && j.action === "code.create" && j.target === redactInviteCode(made1.code)));
    assert.ok(parsed.some((j) => j.kind === "admin_audit" && j.action === "code.revoke" && j.target === redactInviteCode(made2.code)));
    assert.ok(parsed.some((j) => j.kind === "admin_denied" && j.path === "/v1/admin/invite-codes/:code/revoke" && j.reason === "insufficient_scope"));
    assert.equal(adminRouteTemplate(`/v1/admin/invite-codes/${made1.code}/revoke`), "/v1/admin/invite-codes/:code/revoke");

    // 2. read-only key GET /v1/admin/invite-codes redacts codes and omits url/links
    const readCodesRes = await readCall("GET", "/v1/admin/invite-codes");
    assert.equal(readCodesRes.status, 200);
    const readCodesText = await readCodesRes.text();
    assert.equal(readCodesText.includes(made1.code), false, "read-only invite-codes must not expose code 1");
    assert.equal(readCodesText.includes(made2.code), false, "read-only invite-codes must not expose code 2");
    const readCodes = (JSON.parse(readCodesText) as { codes: { code: string; url?: string; links?: unknown }[] }).codes;
    assert.equal(readCodes.length, 2);
    for (const row of readCodes) {
      assert.match(row.code, /^[A-Z2-9]{4}-\*\*\*\*-\*\*\*\*$/);
      assert.equal(row.url, undefined);
      assert.equal(row.links, undefined);
    }

    // 3. read-only key GET /v1/admin/audit redacts both new and legacy code.create/code.revoke targets
    const readAuditRes = await readCall("GET", "/v1/admin/audit");
    assert.equal(readAuditRes.status, 200);
    const readAuditText = await readAuditRes.text();
    assert.equal(readAuditText.includes(made1.code), false, "read-only audit must not expose code 1");
    assert.equal(readAuditText.includes(made2.code), false, "read-only audit must not expose code 2");
    assert.equal(readAuditText.includes(legacyCode), false, "read-only audit must not expose legacy code");
    const readAudit = (JSON.parse(readAuditText) as { audit: { action: string; target: string }[] }).audit;
    for (const row of readAudit.filter((e) => e.action === "code.create" || e.action === "code.revoke")) {
      assert.match(row.target, /^[A-Z2-9]{4}-\*\*\*\*-\*\*\*\*$/);
    }

    // 4. Console session and `users`-scoped key still see full invite codes and sign-up URLs
    const usersCodes = ((await (await usersCall("GET", "/v1/admin/invite-codes")).json()) as { codes: { code: string; url?: string }[] }).codes;
    assert.ok(usersCodes.some((c) => c.code === made1.code && c.url?.includes(made1.code)));
    const consoleCodes = ((await (await aliceAdmin("GET", "/v1/admin/invite-codes")).json()) as { codes: { code: string; url?: string }[] }).codes;
    assert.ok(consoleCodes.some((c) => c.code === made1.code && c.url?.includes(made1.code)));
  } finally {
    await h.close();
  }
});

test("Access mode unconditionally rejects legacy scopes-NULL admin API keys owned by apple_ and pw- accounts", async () => {
  const h = await harness({
    access: true,
    reviewAccounts: JSON.stringify([{ email: "review@example.test", password: "correct horse battery", name: "App Review" }]),
  });
  try {
    const directory = await h.object("DIRECTORY", "primary");
    const appleSecret = `sfa_${"A".repeat(43)}`;
    const pwSecret = `sfa_${"B".repeat(43)}`;
    await directory.seedLegacyAdminKey("apple_001234.abcdef", "apple@example.test", "Legacy Apple", await digest(appleSecret), appleSecret.slice(0, 12));
    await directory.seedLegacyAdminKey("pw-review-01", "review@example.test", "Legacy Review", await digest(pwSecret), pwSecret.slice(0, 12));

    for (const [label, secret] of [["apple_", appleSecret], ["pw-", pwSecret]] as const) {
      const meRes = await callWith(h, secret, "198.51.100.40")("GET", "/v1/admin/me");
      assert.equal(meRes.status, 401, `${label} legacy key must be rejected in Access mode`);
      assert.deepEqual(await meRes.json(), { error: "invalid_session" });
      const usersRes = await callWith(h, secret, "198.51.100.41")("GET", "/v1/admin/users");
      assert.equal(usersRes.status, 401, `${label} legacy key must be rejected on /users`);
    }
  } finally {
    await h.close();
  }
});

test("tracing route() redacts lowercase redeemable invite codes in sampled spans, 429 telemetry logs, and root error spans", async () => {
  const got: { url: string; body: Record<string, unknown> }[] = [];
  const waiting = new Set<() => void>();
  const until = async <T>(find: (items: typeof got) => T | undefined): Promise<T> => {
    for (;;) {
      const found = find(got);
      if (found !== undefined) return found;
      await new Promise<void>((resolve) => {
        const wake = () => {
          waiting.delete(wake);
          resolve();
        };
        waiting.add(wake);
      });
    }
  };
  const h = await harness({
    telemetry: async (request: Request) => {
      got.push({ url: request.url, body: (await request.json()) as Record<string, unknown> });
      for (const wake of waiting) wake();
      return new Response("{}", { status: 200 });
    },
  });
  try {
    const aliceTokens = await h.login("alice");
    const aliceAdmin = h.as(aliceTokens, "admin");
    const readKey = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "ReadTrace", scopes: ["read"] })).json()) as { key: string };
    const made = (await (await aliceAdmin("POST", "/v1/admin/invite-codes", { note: "trace-check", days: 7 })).json()) as { code: string };
    const lowerCode = made.code.toLowerCase();
    const revokePath = `/v1/admin/invite-codes/${lowerCode}/revoke`;
    assert.equal(adminRouteTemplate(revokePath), "/v1/admin/invite-codes/:code/revoke");

    await h.takeLogs();

    // 1. Sampled W3C traceparent request with lowercase invite code (denied 403 -> code remains redeemable!)
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const deniedRes = await h.fetch(revokePath, {
      method: "POST",
      headers: {
        authorization: `Bearer ${readKey.key}`,
        "cf-connecting-ip": "198.51.100.50",
        traceparent: `00-${traceId}-00f067aa0ba902b7-01`,
      },
    });
    assert.equal(deniedRes.status, 403);
    const traceSpan = await until((items) =>
      items.find((g) => g.url.endsWith("/traces") && JSON.stringify(g.body).includes(traceId)),
    );
    const spanText = JSON.stringify(traceSpan.body);
    assert.ok(spanText.includes("POST /v1/admin/invite-codes/:code/revoke"), spanText);
    assert.equal(spanText.includes(lowerCode), false, "lowercase invite code leaked to OTLP trace span");
    assert.equal(spanText.includes(made.code), false, "uppercase invite code leaked to OTLP trace span");

    // 2. Trigger 429 rate-limited telemetry log + root span on lowercase invite code path
    const forgedSfa = `sfa_${"q".repeat(43)}`;
    for (let i = 0; i < API_KEY_RATE.maxFail; i++) {
      assert.equal((await callWith(h, forgedSfa, "198.51.100.51")("POST", revokePath)).status, 401);
    }
    assert.equal((await callWith(h, forgedSfa, "198.51.100.51")("POST", revokePath)).status, 429);
    const rateLog = await until((items) =>
      items.find((g) => g.url.endsWith("/logs") && JSON.stringify(g.body).includes("rate limited")),
    );
    const rateSpan = await until((items) =>
      items.find((g) => g.url.endsWith("/traces") && JSON.stringify(g.body).includes("cloud.http") && JSON.stringify(g.body).includes('"stringValue":"429"')),
    );
    assert.ok(JSON.stringify(rateLog.body).includes("/v1/admin/invite-codes/:code/revoke"));
    assert.ok(JSON.stringify(rateSpan.body).includes("/v1/admin/invite-codes/:code/revoke"));

    // 3. Exhaustive check across ALL emitted OTLP payloads and Worker logs
    const allTelemetry = JSON.stringify(got);
    assert.equal(allTelemetry.includes(lowerCode), false, "lowercase invite code leaked in telemetry payload");
    assert.equal(allTelemetry.includes(made.code), false, "uppercase invite code leaked in telemetry payload");
    for (const l of await h.takeLogs()) {
      assert.equal(l.text.includes(lowerCode), false, `lowercase invite code leaked in worker log: ${l.text}`);
      assert.equal(l.text.includes(made.code), false, `uppercase invite code leaked in worker log: ${l.text}`);
    }
  } finally {
    await h.close();
  }
});

test("Worker/Directory version skew fails closed without TypeError on missing admin key scopes and revokes unscoped creates", async () => {
  // 1. Direct scopeSatisfies defensive checks (no TypeError on undefined/null/non-array)
  assert.equal(scopeSatisfies(undefined, ["read"]), false);
  assert.equal(scopeSatisfies(null, ["read"]), false);
  assert.equal(scopeSatisfies("read" as unknown as never, ["read"]), false);
  assert.equal(scopeSatisfies([], ["read"]), false);
  assert.equal(scopeSatisfies(["*"], undefined), false);
  assert.equal(scopeSatisfies(["*"], []), false);
  assert.equal(scopeSatisfies(["feedback"], ["read", "feedback"]), true);

  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const bobTokens = await h.login("bob");
    const aliceAdmin = h.as(aliceTokens, "admin");
    const bob = h.as(bobTokens);
    const directory = await h.object("DIRECTORY", "primary");

    const fbRes = await bob("POST", "/v1/feedback", { key: "fb-skew", title: "Skew bug", body: "details", area: "web" });
    assert.equal(fbRes.status, 201);
    const fb = (await fbRes.json()) as { id: string; number: number };

    const fbKey = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "FeedbackBot", scopes: ["feedback", "read"] })).json()) as {
      id: string;
      key: string;
      prefix: string;
      scopes: string[];
    };
    const keyCall = callWith(h, fbKey.key, "203.0.113.70");

    // 2. Simulate pre-#11120 Directory DO returning verifyAdminKey without `scopes`
    await directory.setAdminRpcSkew("omit_scopes");
    await h.takeLogs();

    const getFbRes = await keyCall("GET", `/v1/admin/feedback/${fb.id}`);
    assert.equal(getFbRes.status, 503);
    assert.equal(getFbRes.headers.get("retry-after"), "5");
    assert.deepEqual(await getFbRes.json(), { error: "admin_scopes_unavailable" });

    const replyFbRes = await keyCall("POST", `/v1/admin/feedback/${fb.id}/reply`, { text: "fixed" });
    assert.equal(replyFbRes.status, 503);
    assert.equal(replyFbRes.headers.get("retry-after"), "5");
    assert.deepEqual(await replyFbRes.json(), { error: "admin_scopes_unavailable" });

    // Unmapped route and /v1/admin/keys still fail closed 403 under DO skew
    await assertInsufficientScope(await keyCall("POST", "/v1/admin/not-a-route", {}), "unknown", "unmapped route fails closed 403 under skew");
    const keysRes = await keyCall("GET", "/v1/admin/keys");
    assert.equal(keysRes.status, 403);
    assert.deepEqual(await keysRes.json(), { error: "forbidden" });

    // 3. Key creation under DO skew: older DO lacking `createScopedAdminKey` fails closed 503 with ZERO writes on both endpoints across retries
    const countsBeforeSkew = await directory.adminKeyCounts();
    assert.equal(countsBeforeSkew.total, 1);
    assert.equal(countsBeforeSkew.active, 1);
    await directory.setAdminRpcSkew("missing_scoped_create");
    const badScopeRes = await aliceAdmin("POST", "/v1/admin/keys", { name: "BadUnderSkew", scopes: ["bogus"] });
    assert.equal(badScopeRes.status, 400);
    assert.deepEqual(await badScopeRes.json(), { error: "invalid_scopes" });

    for (let attempt = 0; attempt < 3; attempt++) {
      const resDefault = await aliceAdmin("POST", "/v1/admin/keys", { name: `SkewDefault-${attempt}` });
      assert.equal(resDefault.status, 503);
      assert.equal(resDefault.headers.get("retry-after"), "5");
      assert.deepEqual(await resDefault.json(), { error: "admin_scopes_unavailable" });

      const resScoped = await aliceAdmin("POST", "/v1/admin/keys/scoped", { name: `SkewScoped-${attempt}`, scopes: ["feedback"] });
      assert.equal(resScoped.status, 503);
      assert.equal(resScoped.headers.get("retry-after"), "5");
      assert.deepEqual(await resScoped.json(), { error: "admin_scopes_unavailable" });
    }
    const countsAfterRetries = await directory.adminKeyCounts();
    assert.equal(countsAfterRetries.total, countsBeforeSkew.total, "repeated retries against older DO must leave total admin_keys rows unchanged");
    assert.equal(countsAfterRetries.active, countsBeforeSkew.active, "repeated retries against older DO must leave active admin_keys count unchanged");

    // Defense-in-depth: mismatched response scopes trigger immediate revocation; revoke failure is logged loudly instead of swallowed
    await directory.setAdminRpcSkew("mismatch_scopes");
    const skewMismatchRes = await aliceAdmin("POST", "/v1/admin/keys/scoped", { name: "SkewMismatch", scopes: ["feedback"] });
    assert.equal(skewMismatchRes.status, 503);
    assert.equal(skewMismatchRes.headers.get("retry-after"), "5");
    assert.deepEqual(await skewMismatchRes.json(), { error: "admin_scopes_unavailable" });

    await directory.setAdminRpcSkew("mismatch_revoke_failed");
    const skewRevokeFailRes = await aliceAdmin("POST", "/v1/admin/keys/scoped", { name: "SkewRevokeFail", scopes: ["feedback"] });
    assert.equal(skewRevokeFailRes.status, 503);
    assert.equal(skewRevokeFailRes.headers.get("retry-after"), "5");
    assert.deepEqual(await skewRevokeFailRes.json(), { error: "admin_scopes_unavailable" });

    await directory.setAdminRpcSkew("off");

    // Verify SkewMismatch was revoked in SQLite and neither mismatch wrote a `key.create` audit entry
    const allKeys = ((await (await aliceAdmin("GET", "/v1/admin/keys")).json()) as { keys: { name: string; revoked_at: number | null }[] }).keys;
    const mismatchKey = allKeys.find((k) => k.name === "SkewMismatch");
    assert.ok(mismatchKey && mismatchKey.revoked_at !== null, "SkewMismatch key must be revoked immediately");
    assert.equal(allKeys.some((k) => k.name.startsWith("SkewDefault-") || k.name.startsWith("SkewScoped-")), false, "zero rows written when DO lacks createScopedAdminKey");

    const auditRows = ((await (await aliceAdmin("GET", "/v1/admin/audit")).json()) as { audit: { action: string; target: string }[] }).audit;
    assert.equal(auditRows.some((e) => e.action === "key.create" && (e.target === "SkewMismatch" || e.target === "SkewRevokeFail")), false);
    assert.ok(auditRows.some((e) => e.action === "key.revoke" && e.target === "SkewMismatch"));

    // Once DO recovers, both creation endpoints persist exact requested scopes and the feedback key succeeds
    const recoveredGet = await keyCall("GET", `/v1/admin/feedback/${fb.id}`);
    assert.equal(recoveredGet.status, 200);

    const postSkewDefault = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "PostSkewDefault" })).json()) as { id: string; key: string; scopes: string[] };
    assert.deepEqual(postSkewDefault.scopes, ["read"]);
    const postSkewDefaultMe = (await (await callWith(h, postSkewDefault.key, "203.0.113.71")("GET", "/v1/admin/me")).json()) as { key: { scopes: string[] } };
    assert.deepEqual(postSkewDefaultMe.key.scopes, ["read"]);

    const postSkewScoped = (await (await aliceAdmin("POST", "/v1/admin/keys/scoped", { name: "PostSkewScoped", scopes: ["feedback", "read"] })).json()) as { id: string; key: string; scopes: string[] };
    assert.deepEqual(postSkewScoped.scopes, ["feedback", "read"]);
    const postSkewScopedMe = (await (await callWith(h, postSkewScoped.key, "203.0.113.72")("GET", "/v1/admin/me")).json()) as { key: { scopes: string[] } };
    assert.deepEqual(postSkewScopedMe.key.scopes, ["feedback", "read"]);

    // 4. pending/remove skew: omitted `removed` (pre-#11120 DO) still records audit; explicit `removed: false` suppresses it
    await directory.setAdminRpcSkew("omit_removed");
    assert.equal((await aliceAdmin("POST", "/v1/admin/pending/remove", { email: "legacy-pending@example.test" })).status, 200);
    await directory.setAdminRpcSkew("off");
    assert.equal((await aliceAdmin("POST", "/v1/admin/pending/remove", { email: "noop-pending@example.test" })).status, 200);
    const auditAfterPending = ((await (await aliceAdmin("GET", "/v1/admin/audit")).json()) as { audit: { action: string; target: string }[] }).audit;
    assert.ok(auditAfterPending.some((e) => e.action === "pending.remove" && e.target === "legacy-pending@example.test"));
    assert.equal(auditAfterPending.some((e) => e.action === "pending.remove" && e.target === "noop-pending@example.test"), false);

    // 5. Verify structured denial logs and ZERO unhandled TypeError logs
    const logs = await h.takeLogs();
    const parsedWarnings = logs.flatMap((l) => {
      try {
        return [JSON.parse(l.text) as { kind?: string; status?: number; reason?: string; path?: string }];
      } catch {
        return [];
      }
    });
    assert.equal(logs.some((l) => l.text.includes("Cannot read properties of undefined")), false, "no TypeError under skew");
    assert.ok(parsedWarnings.some((w) => w.kind === "admin_denied" && w.status === 503 && w.reason === "scopes_unavailable" && w.path === "/v1/admin/feedback/:id"));
    assert.ok(parsedWarnings.some((w) => w.kind === "admin_denied" && w.status === 503 && w.reason === "scopes_unavailable" && w.path === "/v1/admin/feedback/:id/reply"));
    assert.ok(parsedWarnings.some((w) => w.kind === "admin_denied" && w.status === 503 && w.reason === "scopes_unavailable" && w.path === "/v1/admin/keys"));
    assert.ok(parsedWarnings.some((w) => w.kind === "admin_denied" && w.status === 503 && w.reason === "scopes_unavailable" && w.path === "/v1/admin/keys/scoped"));
    assert.ok(parsedWarnings.some((w) => w.kind === "admin_denied" && w.status === 503 && w.reason === "scopes_mismatch_revoke_failed" && w.path === "/v1/admin/keys/scoped"));
    for (const l of logs) {
      assert.equal(l.text.includes(fbKey.key), false, "raw admin key leaked to worker logs");
    }
  } finally {
    await h.close();
  }
});
