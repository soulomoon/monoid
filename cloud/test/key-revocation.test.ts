// Admin API keys (`sfa_`, src/directory/admin.ts) and provisioning keys (`sfpk_`, src/directory/stations.ts) stop
// working the moment their maker may no longer act: blocked, deleted, or (without Access) no longer ADMIN_EMAIL; their
// limits hold against keys made at once; and the console's 操作记录 notes each provisioning key made or revoked once,
// by its id, name and prefix, never the key itself.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { harness } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;

/** A call with a bearer key (an admin API key or a provisioning key), as a script or a console makes it. */
const withKey = (h: Harness, bearer: string, method: string, path: string, value?: unknown) =>
  h.fetch(path, {
    method,
    headers: { authorization: `Bearer ${bearer}`, ...(value === undefined ? {} : { "content-type": "application/json" }) },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
  });

/** A call on the console's host by a signed-in account that Cloudflare Access let through. */
const viaAccess = (h: Harness, tokens: { access_token: string }, email: string) => async (method: string, path: string, value?: unknown) =>
  h.fetchAdmin(path, {
    method,
    headers: {
      authorization: `Bearer ${tokens.access_token}`,
      "cf-access-jwt-assertion": await h.accessToken(email),
      ...(value === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(value === undefined ? {} : { body: JSON.stringify(value) }),
  });

type KeyRow = { id: string; created_by: string; revoked_at: number | null };
/** The console as a test calls it (signed in, or through Access). */
type Console = (method: string, path: string) => Promise<{ json(): Promise<unknown> }>;
const adminKeysOf = async (console: Console) => ((await (await console("GET", "/v1/admin/keys")).json()) as { keys: KeyRow[] }).keys;
type AuditRow = { actor: string; action: string; target: string; detail: string };
const auditOf = async (console: Console) => ((await (await console("GET", "/v1/admin/audit")).json()) as { audit: AuditRow[] }).audit;

test("blocking an account revokes its admin API keys at once and stops its provisioning keys; letting it back gives the admin keys back no more", async () => {
  const h = await harness({ access: true });
  try {
    const aliceTokens = await h.login("alice");
    const bobTokens = await h.login("bob");
    const aliceConsole = viaAccess(h, aliceTokens, "alice@team.example");
    const bobConsole = viaAccess(h, bobTokens, "bob@team.example");
    const bob = h.as(bobTokens);

    // bob (let through by Access, not ADMIN_EMAIL) makes an admin API key, and a provisioning key of his own workspace.
    const made = await bobConsole("POST", "/v1/admin/keys", { name: "Bob CLI" });
    assert.equal(made.status, 201);
    const adminKey = (await made.json()) as { id: string; key: string };
    const other = (await (await bobConsole("POST", "/v1/admin/keys", { name: "Bob CI", days: 30 })).json()) as { id: string; key: string };
    const alicesKey = (await (await aliceConsole("POST", "/v1/admin/keys", { name: "Alice CLI" })).json()) as { id: string; key: string };
    assert.equal((await withKey(h, adminKey.key, "GET", "/v1/admin/me")).status, 200, "with Access, a team member's key works");
    const ws = ((await (await bob("POST", "/v1/workspaces", { name: "Fleet" })).json()) as { id: string }).id;
    const provision = (await (await bob("POST", `/v1/workspaces/${ws}/provision-keys`, { name: "Elastic" })).json()) as { id: string; key: string };
    assert.equal((await withKey(h, provision.key, "GET", "/v1/provision/verify")).status, 200);
    assert.equal((await withKey(h, provision.key, "POST", "/v1/provision/enrollments", { name: "m-001" })).status, 200);

    assert.equal((await aliceConsole("POST", `/v1/admin/users/${bobTokens.subject}/block`, { on: true })).status, 200);
    await h.settled();

    // Both of bob's admin keys stop and are listed revoked; alice's goes on.
    for (const key of [adminKey, other]) {
      const answer = await withKey(h, key.key, "GET", "/v1/admin/me");
      assert.equal(answer.status, 401);
      assert.deepEqual(await answer.json(), { error: "invalid_session" });
      assert.equal((await withKey(h, key.key, "GET", "/v1/admin/users")).status, 401);
    }
    const listed = await adminKeysOf(aliceConsole);
    for (const id of [adminKey.id, other.id]) assert.equal(typeof listed.find((k) => k.id === id)!.revoked_at, "number", id);
    assert.equal(listed.find((k) => k.id === alicesKey.id)!.revoked_at, null);
    assert.equal((await withKey(h, alicesKey.key, "GET", "/v1/admin/me")).status, 200);

    // His provisioning key, though he still owns the workspace, verifies no more and enrolls nothing.
    assert.equal((await withKey(h, provision.key, "GET", "/v1/provision/verify")).status, 401);
    assert.equal((await withKey(h, provision.key, "POST", "/v1/provision/enrollments", { name: "m-002" })).status, 401);

    // Let back: the admin keys stay revoked (made again if wanted); the provisioning key, never revoked, works again.
    assert.equal((await aliceConsole("POST", `/v1/admin/users/${bobTokens.subject}/block`, { on: false })).status, 200);
    assert.equal((await withKey(h, adminKey.key, "GET", "/v1/admin/me")).status, 401);
    assert.equal((await withKey(h, provision.key, "GET", "/v1/provision/verify")).status, 200);
    // Blocked again, nothing more to revoke: the revocation times stay as they were.
    const before = (await adminKeysOf(aliceConsole)).find((k) => k.id === adminKey.id)!.revoked_at;
    assert.equal((await aliceConsole("POST", `/v1/admin/users/${bobTokens.subject}/block`, { on: true })).status, 200);
    assert.equal((await adminKeysOf(aliceConsole)).find((k) => k.id === adminKey.id)!.revoked_at, before);
  } finally {
    await h.close();
  }
});

test("blocking through ADMIN_TOKEN revokes the account's admin API keys too", async () => {
  const h = await harness({ access: true });
  try {
    const aliceConsole = viaAccess(h, await h.login("alice"), "alice@team.example");
    const bobTokens = await h.login("bob");
    const key = (await (await viaAccess(h, bobTokens, "bob@team.example")("POST", "/v1/admin/keys", { name: "Bob CLI" })).json()) as { id: string; key: string };
    const blocked = await h.fetch(`/v1/admin/accounts/${bobTokens.subject}`, { method: "POST", headers: { authorization: `Bearer ${h.adminToken}`, "content-type": "application/json" }, body: JSON.stringify({ blocked: true }) });
    assert.equal(blocked.status, 200);
    assert.equal((await withKey(h, key.key, "GET", "/v1/admin/me")).status, 401);
    assert.equal(typeof (await adminKeysOf(aliceConsole)).find((k) => k.id === key.id)!.revoked_at, "number");
  } finally {
    await h.close();
  }
});

test("deleting an account revokes its admin API keys and its provisioning keys stop", async () => {
  const h = await harness({ access: true });
  try {
    const aliceConsole = viaAccess(h, await h.login("alice"), "alice@team.example");
    const carolTokens = await h.login("carol");
    const carol = h.as(carolTokens);
    const key = (await (await viaAccess(h, carolTokens, "carol@team.example")("POST", "/v1/admin/keys", { name: "Carol CLI" })).json()) as { id: string; key: string };
    assert.equal((await withKey(h, key.key, "GET", "/v1/admin/me")).status, 200);

    assert.deepEqual(await (await carol("DELETE", "/v1/me")).json(), { deleted: true });
    await h.settled();
    assert.equal((await withKey(h, key.key, "GET", "/v1/admin/me")).status, 401);
    assert.equal((await withKey(h, key.key, "GET", "/v1/admin/workspaces")).status, 401);
    const row = (await adminKeysOf(aliceConsole)).find((k) => k.id === key.id)!;
    assert.equal(typeof row.revoked_at, "number", "kept, revoked");

    // Signing in again is a new account: the old key is still nobody's.
    await h.login("carol");
    assert.equal((await withKey(h, key.key, "GET", "/v1/admin/me")).status, 401);
  } finally {
    await h.close();
  }
});

test("without Access, an admin API key opens nothing once its maker is not ADMIN_EMAIL; with Access it is the team's", async () => {
  const dir = await mkdtemp(join(tmpdir(), "key-revocation-"));
  const signingKey = "k".repeat(64);
  try {
    let key: { id: string; key: string };
    {
      const h = await harness({ persist: dir, signingKey });
      try {
        const aliceAdmin = h.as(await h.login("alice"), "admin");
        key = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "Ops" })).json()) as { id: string; key: string };
        assert.equal((await withKey(h, key.key, "GET", "/v1/admin/me")).status, 200);
      } finally {
        await h.close();
      }
    }
    {
      // The same cloud, its ADMIN_EMAIL another's now: alice's key is refused everywhere, though never revoked.
      const h = await harness({ persist: dir, signingKey, adminEmail: "lin@example.test" });
      try {
        for (const path of ["/v1/admin/me", "/v1/admin/users", "/v1/admin/workspaces", "/v1/admin/audit"]) {
          const answer = await withKey(h, key.key, "GET", path);
          assert.equal(answer.status, 401, path);
          assert.deepEqual(await answer.json(), { error: "invalid_session" }, path);
        }
        const linAdmin = h.as(await h.login("lin"), "admin");
        const row = (await adminKeysOf(linAdmin)).find((k) => k.id === key.id)!;
        assert.equal(row.revoked_at, null);
      } finally {
        await h.close();
      }
    }
    {
      // Given ADMIN_EMAIL back, it works again: nothing was revoked by the change alone.
      const h = await harness({ persist: dir, signingKey });
      try {
        assert.equal((await withKey(h, key.key, "GET", "/v1/admin/me")).status, 200);
      } finally {
        await h.close();
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("admin API keys made at once stop at ADMIN_KEYS_MAX", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const aliceAdmin = h.as(aliceTokens, "admin");
    for (let i = 0; i < 48; i++) assert.equal((await aliceAdmin("POST", "/v1/admin/keys", { name: `k${i}` })).status, 201, `key ${i}`);
    const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => aliceAdmin("POST", "/v1/admin/keys", { name: `at once ${i}` })));
    const statuses = answers.map((a) => a.status).sort();
    assert.deepEqual(statuses, [201, 201, 409, 409, 409, 409, 409, 409]);
    for (const a of answers.filter((a) => a.status === 409)) assert.deepEqual(await a.json(), { error: "too_many_keys" });
    assert.equal((await adminKeysOf(aliceAdmin)).filter((k) => k.revoked_at === null).length, 50);

    // Asked within the object itself, every one counts before any hash is made: the count again after it holds.
    const revoked = (await adminKeysOf(aliceAdmin)).slice(0, 3);
    for (const k of revoked) assert.equal((await aliceAdmin("POST", `/v1/admin/keys/${k.id}/revoke`)).status, 200);
    const directory = await h.object("DIRECTORY", "primary");
    const outcomes = (await directory.adminKeysAtOnce(aliceTokens.subject, "alice@example.test", 10)) as string[];
    assert.deepEqual(outcomes.slice().sort(), [...Array(3).fill("made"), ...Array(7).fill("too_many_keys")]);
    assert.equal((await adminKeysOf(aliceAdmin)).filter((k) => k.revoked_at === null).length, 50);
  } finally {
    await h.close();
  }
});

test("provisioning keys made at once stop at PROVISION_KEYS_MAX, on the members' route and the admin API's", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const alice = h.as(aliceTokens);
    const aliceAdmin = h.as(aliceTokens, "admin");
    const ws = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as { id: string }).id;
    const path = `/v1/workspaces/${ws}/provision-keys`;
    for (let i = 0; i < 18; i++) assert.equal((await alice("POST", path, { name: `k${i}` })).status, 200, `key ${i}`);
    const answers = await Promise.all(Array.from({ length: 8 }, (_, i) => alice("POST", path, { name: `at once ${i}` })));
    assert.deepEqual(answers.map((a) => a.status).sort(), [200, 200, 409, 409, 409, 409, 409, 409]);
    const listed = ((await (await alice("GET", path)).json()) as { keys: KeyRow[] }).keys;
    assert.equal(listed.filter((k) => k.revoked_at === null).length, 20);

    // Room for two again, asked at once by the admin API.
    const adminKey = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "Ops", scopes: ["workspaces:provision"] })).json()) as { key: string };
    for (const k of listed.slice(0, 2)) assert.equal((await alice("DELETE", `${path}/${k.id}`)).status, 200);
    const viaKey = await Promise.all(Array.from({ length: 6 }, (_, i) => withKey(h, adminKey.key, "POST", `/v1/admin/workspaces/${ws}/provision-keys`, { name: `api ${i}` })));
    assert.deepEqual(viaKey.map((a) => a.status).sort(), [200, 200, 409, 409, 409, 409]);
    assert.equal((((await (await alice("GET", path)).json()) as { keys: KeyRow[] }).keys).filter((k) => k.revoked_at === null).length, 20);

    // Asked within the object itself, every one counts before any hash is made: the count again after it holds.
    const now = ((await (await alice("GET", path)).json()) as { keys: KeyRow[] }).keys.filter((k) => k.revoked_at === null);
    for (const k of now.slice(0, 4)) assert.equal((await alice("DELETE", `${path}/${k.id}`)).status, 200);
    const outcomes = (await (await h.object("DIRECTORY", "primary")).provisionKeysAtOnce(aliceTokens.subject, ws, 10)) as string[];
    assert.deepEqual(outcomes.slice().sort(), [...Array(4).fill("made"), ...Array(6).fill("too_many_keys")]);
    assert.equal((((await (await alice("GET", path)).json()) as { keys: KeyRow[] }).keys).filter((k) => k.revoked_at === null).length, 20);
  } finally {
    await h.close();
  }
});

test("the admin API notes a provisioning key made and revoked by its id, name and prefix, never the key, and a repeat revoke once", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const alice = h.as(aliceTokens);
    const aliceAdmin = h.as(aliceTokens, "admin");
    const ws = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as { id: string }).id;
    const adminKey = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "Ops", scopes: ["workspaces:provision"] })).json()) as { id: string; key: string; prefix: string };
    const path = `/v1/admin/workspaces/${ws}/provision-keys`;

    const made = (await (await withKey(h, adminKey.key, "POST", path, { name: "  Elastic   Group ", days: 30 })).json()) as { id: string; key: string; prefix: string; name: string };
    const forever = (await (await withKey(h, adminKey.key, "POST", path, { name: "Forever" })).json()) as { id: string; key: string; prefix: string };

    const revoked = await withKey(h, adminKey.key, "POST", `${path}/${made.id}/revoke`);
    assert.equal(revoked.status, 200);
    assert.deepEqual(await revoked.json(), { id: made.id, name: "Elastic Group", prefix: made.prefix, ok: true }, "the answer as before");
    for (let i = 0; i < 3; i++) {
      const again = await withKey(h, adminKey.key, "POST", `${path}/${made.id}/revoke`);
      assert.equal(again.status, 200);
      assert.deepEqual(await again.json(), { id: made.id, name: "Elastic Group", prefix: made.prefix, ok: true });
    }
    // The members' route answers as before too, and notes nothing in the console's record.
    const members = await alice("DELETE", `/v1/workspaces/${ws}/provision-keys/${forever.id}`);
    assert.deepEqual(await members.json(), { id: forever.id, name: "Forever", prefix: forever.prefix, ok: true });
    assert.deepEqual(await (await alice("DELETE", `/v1/workspaces/${ws}/provision-keys/${forever.id}`)).json(), { id: forever.id, name: "Forever", prefix: forever.prefix, ok: true });
    // An unknown key answers 404 and notes nothing.
    assert.equal((await withKey(h, adminKey.key, "POST", `${path}/pk_nothing/revoke`)).status, 404);

    const audit = await auditOf(aliceAdmin);
    const by = `alice@example.test (key:Ops)`;
    const creates = audit.filter((e) => e.action === "workspace.provision_key_create");
    assert.deepEqual(creates.map((e) => [e.actor, e.target, e.detail]).sort(), [
      [by, "Home", `${forever.prefix} · ${forever.id} · never · Forever`],
      [by, "Home", `${made.prefix} · ${made.id} · days=30 · Elastic Group`],
    ].sort());
    const revokes = audit.filter((e) => e.action === "workspace.provision_key_revoke");
    assert.deepEqual(revokes.map((e) => [e.actor, e.target, e.detail]), [[by, "Home", `${made.prefix} · ${made.id} · Elastic Group`]], "revoked four times, noted once");
    for (const e of audit) {
      assert.ok(!e.detail.includes(made.key) && !e.detail.includes(forever.key) && !e.detail.includes(adminKey.key), e.action);
      assert.doesNotMatch(e.detail, /sfpk_[A-Za-z0-9_-]{20,}/, e.action);
    }
  } finally {
    await h.close();
  }
});

test("the console notes an admin API key revoked once, however often it is revoked", async () => {
  const h = await harness();
  try {
    const aliceAdmin = h.as(await h.login("alice"), "admin");
    const made = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "Ops" })).json()) as { id: string; prefix: string };
    for (let i = 0; i < 3; i++) {
      const answer = await aliceAdmin("POST", `/v1/admin/keys/${made.id}/revoke`);
      assert.equal(answer.status, 200);
      assert.deepEqual(await answer.json(), { ok: true });
    }
    const revokes = (await auditOf(aliceAdmin)).filter((e) => e.action === "key.revoke");
    assert.deepEqual(revokes.map((e) => [e.target, e.detail]), [["Ops", made.prefix]]);
  } finally {
    await h.close();
  }
});

test("in-flight key issuance racing with block or delete is rejected and cannot resurrect after unblock", async () => {
  const h = await harness({ access: true });
  try {
    const aliceTokens = await h.login("alice");
    const bobTokens = await h.login("bob");
    const carolTokens = await h.login("carol");
    const aliceConsole = viaAccess(h, aliceTokens, "alice@team.example");
    const bob = h.as(bobTokens);
    const ws = ((await (await bob("POST", "/v1/workspaces", { name: "RaceFleet" })).json()) as { id: string }).id;
    const directory = await h.object("DIRECTORY", "primary");

    // 1. Block commits while createAdminKey awaits digest -> rejected 403, nothing inserted, unblock does not resurrect.
    assert.equal(await directory.raceCreateAdminKeyWithBlock(bobTokens.subject, "bob@example.test"), "forbidden");
    assert.equal((await adminKeysOf(aliceConsole)).filter((k) => k.created_by === bobTokens.subject).length, 0);
    assert.equal((await aliceConsole("POST", `/v1/admin/users/${bobTokens.subject}/block`, { on: false })).status, 200);
    assert.equal((await adminKeysOf(aliceConsole)).filter((k) => k.created_by === bobTokens.subject).length, 0);

    // 2. Block commits while createProvisionKey awaits digest -> rejected 403, nothing inserted, unblock does not resurrect.
    assert.equal(await directory.raceCreateProvisionKeyWithBlock(bobTokens.subject, ws), "forbidden");
    assert.equal((await aliceConsole("POST", `/v1/admin/users/${bobTokens.subject}/block`, { on: false })).status, 200);
    const provKeys = ((await (await bob("GET", `/v1/workspaces/${ws}/provision-keys`)).json()) as { keys: KeyRow[] }).keys;
    assert.equal(provKeys.length, 0);

    // 3. Delete commits while createAdminKey awaits digest -> rejected 403, nothing inserted even if carol signs in again.
    assert.equal(await directory.raceCreateAdminKeyWithDelete(carolTokens.subject, "carol@example.test"), "forbidden");
    await h.login("carol");
    assert.equal((await adminKeysOf(aliceConsole)).filter((k) => k.created_by === carolTokens.subject).length, 0);
  } finally {
    await h.close();
  }
});

test("revoking an admin or provisioning key rolls back if audit fails so retry commits revocation and writes one audit row", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const alice = h.as(aliceTokens);
    const aliceAdmin = h.as(aliceTokens, "admin");
    const ws = ((await (await alice("POST", "/v1/workspaces", { name: "AtomicWs" })).json()) as { id: string }).id;
    const opsKey = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "Ops", scopes: ["workspaces:provision"] })).json()) as { id: string; key: string; prefix: string };
    const victimKey = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "Victim" })).json()) as { id: string; key: string; prefix: string };
    const provKey = (await (await withKey(h, opsKey.key, "POST", `/v1/admin/workspaces/${ws}/provision-keys`, { name: "Elastic" })).json()) as { id: string; key: string; prefix: string };
    const directory = await h.object("DIRECTORY", "primary");

    // Simulate audit write failure inside SQLite: both revocations must roll back `revoked_at`.
    await directory.failAuditInsert(true);
    try {
      const failAdmin = await aliceAdmin("POST", `/v1/admin/keys/${victimKey.id}/revoke`);
      assert.equal(failAdmin.status, 500);
      assert.equal((await withKey(h, victimKey.key, "GET", "/v1/admin/me")).status, 200, "revoked_at rolled back");

      const failProv = await withKey(h, opsKey.key, "POST", `/v1/admin/workspaces/${ws}/provision-keys/${provKey.id}/revoke`);
      assert.equal(failProv.status, 500);
      assert.equal((await withKey(h, provKey.key, "GET", "/v1/provision/verify")).status, 200, "provision key rolled back");
    } finally {
      await directory.failAuditInsert(false);
    }

    // Retry after clearing failure: both revoke cleanly and record exactly one audit row each (even on repeat).
    for (let i = 0; i < 2; i++) {
      const r1 = await aliceAdmin("POST", `/v1/admin/keys/${victimKey.id}/revoke`);
      assert.equal(r1.status, 200);
      assert.deepEqual(await r1.json(), { ok: true });

      const r2 = await withKey(h, opsKey.key, "POST", `/v1/admin/workspaces/${ws}/provision-keys/${provKey.id}/revoke`);
      assert.equal(r2.status, 200);
      assert.deepEqual(await r2.json(), { id: provKey.id, name: "Elastic", prefix: provKey.prefix, ok: true });
    }
    assert.equal((await withKey(h, victimKey.key, "GET", "/v1/admin/me")).status, 401);
    assert.equal((await withKey(h, provKey.key, "GET", "/v1/provision/verify")).status, 401);

    const audit = await auditOf(aliceAdmin);
    assert.deepEqual(
      audit.filter((e) => e.action === "key.revoke").map((e) => [e.target, e.detail]),
      [["Victim", victimKey.prefix]],
    );
    assert.deepEqual(
      audit.filter((e) => e.action === "workspace.provision_key_revoke").map((e) => [e.target, e.detail]),
      [["AtomicWs", `${provKey.prefix} · ${provKey.id} · Elastic`]],
    );
  } finally {
    await h.close();
  }
});
