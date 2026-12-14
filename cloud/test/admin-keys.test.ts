import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";

test("console creates, lists, and revokes admin API keys; plaintext is returned once and never listed", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const aliceAdmin = h.as(aliceTokens, "admin");

    assert.deepEqual(await (await aliceAdmin("GET", "/v1/admin/keys")).json(), { keys: [] });

    // Validation errors
    assert.equal((await aliceAdmin("POST", "/v1/admin/keys", { name: "   " })).status, 400);
    assert.equal((await aliceAdmin("POST", "/v1/admin/keys", { name: "x".repeat(81) })).status, 400);
    assert.equal((await aliceAdmin("POST", "/v1/admin/keys", { name: "bad-days", days: 0 })).status, 400);
    assert.equal((await aliceAdmin("POST", "/v1/admin/keys", { name: "bad-days", days: 3651 })).status, 400);
    assert.equal((await aliceAdmin("POST", "/v1/admin/keys", { name: "bad-days", days: 1.5 })).status, 400);
    assert.equal((await aliceAdmin("POST", "/v1/admin/keys/ak_missing/revoke")).status, 404);

    // Create with expiry
    const res1 = await aliceAdmin("POST", "/v1/admin/keys", { name: "  Ops   CLI ", days: 30 });
    assert.equal(res1.status, 201);
    const made1 = (await res1.json()) as any;
    assert.match(made1.id, /^ak_/);
    assert.equal(made1.name, "Ops CLI");
    assert.match(made1.key, /^sfa_[A-Za-z0-9_-]{43}$/);
    assert.equal(made1.prefix, made1.key.slice(0, 12));
    assert.deepEqual(made1.scopes, ["read"]);
    assert.equal(made1.created_by, aliceTokens.subject);
    assert.equal(made1.created_by_email, "alice@example.test");
    assert.equal(made1.expires_at - made1.created_at, 30 * 86_400);
    assert.equal(made1.last_used_at, null);
    assert.equal(made1.revoked_at, null);
    assert.equal(made1.origin, h.origin);
    assert.equal(made1.host, new URL(h.origin).hostname);

    // Create without expiry (never expires), default least-privilege scopes = ["read"]
    const res2 = await aliceAdmin("POST", "/v1/admin/keys", { name: "CI Script" });
    assert.equal(res2.status, 201);
    const made2 = (await res2.json()) as any;
    assert.equal(made2.expires_at, null);
    assert.deepEqual(made2.scopes, ["read"]);

    // Listing omits key and key_hash
    const listed = (await (await aliceAdmin("GET", "/v1/admin/keys")).json()) as { keys: Record<string, unknown>[] };
    assert.equal(listed.keys.length, 2);
    for (const k of listed.keys) {
      assert.equal("key" in k, false);
      assert.equal("key_hash" in k, false);
    }

    // Revoke + idempotent revoke
    const rev1 = await aliceAdmin("POST", `/v1/admin/keys/${made1.id}/revoke`);
    assert.equal(rev1.status, 200);
    assert.deepEqual(await rev1.json(), { ok: true });
    const rev2 = await aliceAdmin("POST", `/v1/admin/keys/${made1.id}/revoke`);
    assert.equal(rev2.status, 200);

    // Audit entries recorded (including granted scopes; idempotent revoke does not duplicate audit)
    const audit = (await (await aliceAdmin("GET", "/v1/admin/audit")).json()) as { audit: { actor: string; action: string; target: string; detail: string }[] };
    assert.ok(audit.audit.some((e) => e.action === "key.create" && e.target === "Ops CLI" && e.detail === `${made1.prefix} · days=30 · scopes=read`));
    assert.ok(audit.audit.some((e) => e.action === "key.create" && e.target === "CI Script" && e.detail === `${made2.prefix} · never · scopes=read`));
    assert.equal(audit.audit.filter((e) => e.action === "key.revoke" && e.target === "Ops CLI" && e.detail === made1.prefix).length, 1);
  } finally {
    await h.close();
  }
});

test("admin API key works on PUBLIC_ORIGIN across all admin endpoints, enforces boundaries, and audits with key name", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const bobTokens = await h.login("bob");
    const aliceAdmin = h.as(aliceTokens, "admin");

    const made = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "Automation", days: 7, scopes: ["*"] })).json()) as { id: string; key: string; prefix: string; scopes: string[] };
    const call = (method: string, path: string, body?: unknown) =>
      h.fetch(path, {
        method,
        headers: {
          authorization: `Bearer ${made.key}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    // whoami
    const meRes = await call("GET", "/v1/admin/me");
    assert.equal(meRes.status, 200);
    assert.deepEqual(await meRes.json(), {
      email: "alice@example.test",
      pages: true,
      key: { id: made.id, name: "Automation", prefix: made.prefix, scopes: ["*"] },
    });

    // Key management endpoints are forbidden (403) for API keys
    assert.equal((await call("GET", "/v1/admin/keys")).status, 403);
    assert.equal((await call("POST", "/v1/admin/keys", { name: "escalate" })).status, 403);
    assert.equal((await call("POST", `/v1/admin/keys/${made.id}/revoke`)).status, 403);

    // Cannot block creator / ADMIN_EMAIL (403)
    assert.equal((await call("POST", `/v1/admin/users/${aliceTokens.subject}/block`, { on: true })).status, 403);

    // Users & pending
    assert.equal((await call("GET", "/v1/admin/users")).status, 200);
    assert.equal((await call("POST", `/v1/admin/users/${bobTokens.subject}/beta`, { on: true })).status, 200);
    assert.equal((await call("POST", `/v1/admin/users/${bobTokens.subject}/may-create`, { on: true })).status, 200);
    assert.equal((await call("POST", `/v1/admin/users/${bobTokens.subject}/block`, { on: true })).status, 200);
    assert.equal((await call("POST", `/v1/admin/users/${bobTokens.subject}/block`, { on: false })).status, 200);
    assert.equal((await call("POST", "/v1/admin/pending", { email: "newbie@example.test", beta: true })).status, 200);
    assert.equal((await call("POST", "/v1/admin/pending/remove", { email: "newbie@example.test" })).status, 200);

    // Workspaces
    const wsRes = await call("POST", "/v1/admin/workspaces", { name: "Enterprise Co", owners: ["owner@co.test"], members: 30, stations: 64 });
    assert.equal(wsRes.status, 200);
    const ws = (await wsRes.json()) as { id: string };
    assert.equal((await call("GET", "/v1/admin/workspaces")).status, 200);
    assert.equal((await call("POST", `/v1/admin/workspaces/${ws.id}/limits`, { members: 50, stations: 64 })).status, 200);
    assert.equal((await call("POST", `/v1/admin/workspaces/${ws.id}/owners`, { emails: ["cto@co.test"] })).status, 200);
    assert.equal((await call("POST", `/v1/admin/workspaces/${ws.id}/added/remove`, { email: "cto@co.test" })).status, 200);
    assert.equal((await call("POST", `/v1/admin/workspaces/${ws.id}/enrollments`, { name: "box-1" })).status, 200);
    assert.equal((await call("POST", `/v1/admin/workspaces/${ws.id}/delete`)).status, 200);

    // Invite codes
    const codeRes = await call("POST", "/v1/admin/invite-codes", { note: "cli test", days: 7 });
    assert.equal(codeRes.status, 200);
    const code = (await codeRes.json()) as { code: string; note: string; beta: boolean; used_by: unknown; workspace: unknown };
    assert.deepEqual([code.note, code.beta, code.used_by, code.workspace], ["cli test", false, null, null]);
    const listRes = await call("GET", "/v1/admin/invite-codes");
    assert.equal(listRes.status, 200);
    // createInviteCode reads back only its own code: the view it answers is the list's row of it.
    assert.deepEqual(((await listRes.json()) as { codes: { code: string }[] }).codes.find((c) => c.code === code.code), code);
    assert.equal((await call("POST", `/v1/admin/invite-codes/${code.code}/revoke`)).status, 200);

    // Feedback (blocking bob signed out his prior session, so sign him in again)
    const bob = h.as(await h.login("bob"));
    const fbRes = await bob("POST", "/v1/feedback", { key: "k-1", title: "Test bug", body: "details", area: "web" });
    assert.equal(fbRes.status, 201);
    const fb = (await fbRes.json()) as { id: string; number: number };
    assert.equal((await call("GET", "/v1/admin/feedback")).status, 200);
    assert.equal((await call("GET", `/v1/admin/feedback/FB-${fb.number}`)).status, 200);
    assert.equal((await call("POST", `/v1/admin/feedback/${fb.id}/status`, { status: "triaged" })).status, 200);

    // Relays
    assert.equal((await call("GET", "/v1/admin/relays")).status, 200);
    assert.equal((await call("POST", "/v1/admin/relays/list")).status, 200);
    assert.equal((await call("POST", "/v1/admin/relays/put", { url: "https://sg.relay.example", name: "Singapore" })).status, 200);
    assert.equal((await call("POST", "/v1/admin/relays/remove", { url: "https://sg.relay.example" })).status, 200);

    // Audit records actor as `<email> (key:<name>)`
    const auditRes = await call("GET", "/v1/admin/audit");
    assert.equal(auditRes.status, 200);
    const audit = (await auditRes.json()) as { audit: { actor: string; action: string }[] };
    assert.ok(audit.audit.some((e) => e.actor === "alice@example.test (key:Automation)" && e.action === "user.beta"));
    assert.ok(audit.audit.some((e) => e.actor === "alice@example.test (key:Automation)" && e.action === "relay.put"));

    // Revoking immediately rejects key with 401
    assert.equal((await aliceAdmin("POST", `/v1/admin/keys/${made.id}/revoke`)).status, 200);
    assert.equal((await call("GET", "/v1/admin/me")).status, 401);

    // Forged sfa_ key returns 401
    assert.equal((await h.fetch("/v1/admin/me", { headers: { authorization: `Bearer sfa_${"a".repeat(43)}` } })).status, 401);

    // Expired key returns 401
    const shortKey = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "Short", days: 1 })).json()) as { id: string; key: string };
    assert.equal((await h.fetch("/v1/admin/me", { headers: { authorization: `Bearer ${shortKey.key}` } })).status, 200);
    const directories: any = await h.mf.getDurableObjectNamespace("DIRECTORY", "api");
    await directories.get(directories.idFromName("primary")).expireAdminKey(shortKey.id);
    assert.equal((await h.fetch("/v1/admin/me", { headers: { authorization: `Bearer ${shortKey.key}` } })).status, 401);
  } finally {
    await h.close();
  }
});

test("admin API key works across guest-forwarded origin alongside ADMIN_TOKEN", async () => {
  const secret = "s".repeat(40);
  const guest = "https://app.still.fail";
  const h = await harness({
    origin: "https://app.monoid.build",
    guests: [{ origin: guest, beta: "https://app.youdid.wtf", google_client_id: "g-id", google_client_secret: "g-sec" }],
    forwardSecret: secret,
  });
  try {
    const aliceTokens = await h.login("alice");
    const aliceAdmin = h.as(aliceTokens, "admin");
    const made = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "Guest CLI" })).json()) as { key: string };

    const res = await h.fetch("/v1/admin/me", {
      headers: {
        authorization: `Bearer ${made.key}`,
        "x-stillfail-forwarded-origin": guest,
        "x-stillfail-forward-secret": secret,
        "x-stillfail-forwarded-for": "203.0.113.7",
      },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { email: string; key: { name: string } };
    assert.equal(body.email, "alice@example.test");
    assert.equal(body.key.name, "Guest CLI");

    // Legacy ADMIN_TOKEN still works
    assert.equal((await h.fetch("/v1/admin/workspaces/list", { method: "POST", headers: { authorization: `Bearer ${h.adminToken}` } })).status, 200);
  } finally {
    await h.close();
  }
});

test("admin API workspace provision-keys manage keys for workspaces the actor owns or admins and refuse others with 403", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const bobTokens = await h.login("bob");
    const aliceAdmin = h.as(aliceTokens, "admin");
    const bob = h.as(bobTokens);

    const adminKey = (await (await aliceAdmin("POST", "/v1/admin/keys", { name: "Provision Bot", days: 7, scopes: ["workspaces:provision", "read"] })).json()) as { id: string; key: string; prefix: string };
    const call = (method: string, path: string, body?: unknown) =>
      h.fetch(path, {
        method,
        headers: {
          authorization: `Bearer ${adminKey.key}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    const withProvisionKey = (bearer: string, method: string, path: string, body?: unknown) =>
      h.fetch(path, {
        method,
        headers: {
          authorization: `Bearer ${bearer}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    // 1. Enterprise workspace where alice (the admin key's owner) is an owner
    const ownedRes = await call("POST", "/v1/admin/workspaces", {
      name: "Acme Fleet",
      owners: ["alice@example.test", "lin@example.com"],
      members: 30,
      stations: 64,
    });
    assert.equal(ownedRes.status, 200);
    const ownedWs = ((await ownedRes.json()) as { id: string }).id;
    const ownedPath = `/v1/admin/workspaces/${ownedWs}/provision-keys`;

    // Initially empty
    const emptyRes = await call("GET", ownedPath);
    assert.equal(emptyRes.status, 200);
    assert.deepEqual(await emptyRes.json(), { keys: [] });

    // Validation errors: invalid name / days -> 400
    for (const badBody of [{}, { name: "" }, { name: "   " }, { name: 7 }, { name: "x".repeat(81) }]) {
      const bad = await call("POST", ownedPath, badBody);
      assert.equal(bad.status, 400, JSON.stringify(badBody));
      assert.deepEqual(await bad.json(), { error: "invalid_name" }, JSON.stringify(badBody));
    }
    for (const badDays of [0, -1, 3651, 1.5, "7"]) {
      const bad = await call("POST", ownedPath, { name: "bad", days: badDays });
      assert.equal(bad.status, 400, String(badDays));
      assert.deepEqual(await bad.json(), { error: "invalid_days" }, String(badDays));
    }

    // Create provision key with expiry
    const createdRes = await call("POST", ownedPath, { name: "  Elastic   Group ", days: 30 });
    assert.equal(createdRes.status, 200);
    const created = (await createdRes.json()) as any;
    assert.match(created.id, /^pk_[0-9A-Z]{26}$/);
    assert.equal(created.workspace, ownedWs);
    assert.equal(created.name, "Elastic Group");
    assert.match(created.key, /^sfpk_[A-Za-z0-9_-]{43}$/);
    assert.equal(created.prefix, created.key.slice(0, 13));
    assert.equal(created.created_by, aliceTokens.subject);
    assert.equal(created.expires_at - created.created_at, 30 * 86_400);
    assert.deepEqual([created.last_used_at, created.revoked_at], [null, null]);

    // Listed via GET without plaintext key or hash
    const listRes = await call("GET", ownedPath);
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as { keys: Record<string, unknown>[] };
    assert.equal(listed.keys.length, 1);
    assert.equal(listed.keys[0]!.id, created.id);
    assert.equal(listed.keys[0]!.prefix, created.prefix);
    assert.equal("key" in listed.keys[0]!, false);
    assert.equal("key_hash" in listed.keys[0]!, false);

    // Issued sfpk_ passes /v1/provision/verify and mints an enrollment via /v1/provision/enrollments
    const verifyOk = await withProvisionKey(created.key, "GET", "/v1/provision/verify");
    assert.equal(verifyOk.status, 200);
    assert.deepEqual(await verifyOk.json(), {
      key_id: created.id,
      name: "Elastic Group",
      prefix: created.prefix,
      workspace: ownedWs,
      workspace_name: "Acme Fleet",
      expires_at: created.expires_at,
    });
    const enrollOk = await withProvisionKey(created.key, "POST", "/v1/provision/enrollments", { name: "node-01" });
    assert.equal(enrollOk.status, 200);
    const enrolled = (await enrollOk.json()) as { workspace: string; token: string };
    assert.equal(enrolled.workspace, ownedWs);
    assert.equal(typeof enrolled.token, "string");

    // Revoke via admin API immediately invalidates sfpk_ (and is idempotent)
    const revRes = await call("POST", `${ownedPath}/${created.id}/revoke`);
    assert.equal(revRes.status, 200);
    assert.deepEqual(await revRes.json(), { id: created.id, name: "Elastic Group", prefix: created.prefix, ok: true });
    assert.equal((await withProvisionKey(created.key, "GET", "/v1/provision/verify")).status, 401);
    assert.equal((await withProvisionKey(created.key, "POST", "/v1/provision/enrollments", { name: "node-02" })).status, 401);
    assert.equal((await call("POST", `${ownedPath}/${created.id}/revoke`)).status, 200);
    assert.equal((await call("POST", `${ownedPath}/pk_missing/revoke`)).status, 404);

    // 2. Enterprise workspace where alice is NOT a member: GET / POST / revoke all return 403
    const otherRes = await call("POST", "/v1/admin/workspaces", {
      name: "Other Customer",
      owners: ["bob@example.test"],
      members: 20,
      stations: 64,
    });
    assert.equal(otherRes.status, 200);
    const otherWs = ((await otherRes.json()) as { id: string }).id;
    const bobsKey = (await (await bob("POST", `/v1/workspaces/${otherWs}/provision-keys`, { name: "Customer Key" })).json()) as { id: string; key: string };
    const otherPath = `/v1/admin/workspaces/${otherWs}/provision-keys`;

    for (const [method, path, body] of [
      ["GET", otherPath, undefined],
      ["POST", otherPath, { name: "Unauthorized" }],
      ["POST", `${otherPath}/${bobsKey.id}/revoke`, undefined],
    ] as const) {
      const deniedRes = await call(method, path, body);
      assert.equal(deniedRes.status, 403, `non-member ${method} ${path}`);
      assert.deepEqual(await deniedRes.json(), { error: "forbidden" }, `non-member ${method} ${path}`);
    }
    // Cross-workspace revoke attempt on ownedWs with otherWs's key id -> 404
    assert.equal((await call("POST", `${ownedPath}/${bobsKey.id}/revoke`)).status, 404);
    // Customer's own key was unaffected
    assert.equal((await withProvisionKey(bobsKey.key, "GET", "/v1/provision/verify")).status, 200);

    // 3. Workspace where alice is only a plain member: GET / POST / revoke all return 403
    assert.equal((await bob("POST", `/v1/workspaces/${otherWs}/members`, { role: "member", emails: ["alice@example.test"] })).status, 200);
    for (const [method, path, body] of [
      ["GET", otherPath, undefined],
      ["POST", otherPath, { name: "Member Attempt" }],
      ["POST", `${otherPath}/${bobsKey.id}/revoke`, undefined],
    ] as const) {
      const deniedRes = await call(method, path, body);
      assert.equal(deniedRes.status, 403, `plain member ${method} ${path}`);
      assert.deepEqual(await deniedRes.json(), { error: "forbidden" }, `plain member ${method} ${path}`);
    }

    // 4. Promoted to workspace admin -> allowed; demoted back -> issued sfpk_ stops working via #provisionKey
    assert.equal((await bob("PATCH", `/v1/workspaces/${otherWs}/members/${aliceTokens.subject}`, { role: "admin" })).status, 200);
    const adminIssuedRes = await call("POST", otherPath, { name: "Admin Managed" });
    assert.equal(adminIssuedRes.status, 200);
    const adminIssued = (await adminIssuedRes.json()) as { id: string; key: string; prefix: string; expires_at: number | null };
    assert.equal(adminIssued.expires_at, null);
    assert.equal((await withProvisionKey(adminIssued.key, "GET", "/v1/provision/verify")).status, 200);
    assert.equal((await bob("PATCH", `/v1/workspaces/${otherWs}/members/${aliceTokens.subject}`, { role: "member" })).status, 200);
    assert.equal((await withProvisionKey(adminIssued.key, "GET", "/v1/provision/verify")).status, 401);

    // 5. Non-existent workspace -> 404
    const missingPath = "/v1/admin/workspaces/01NONEXISTENTWORKSPACE0000/provision-keys";
    assert.equal((await call("GET", missingPath)).status, 404);
    assert.equal((await call("POST", missingPath, { name: "x" })).status, 404);
    assert.equal((await call("POST", `${missingPath}/${created.id}/revoke`)).status, 404);

    // 6. Audit entries recorded with key actor and workspace name; refused requests are not audited
    const auditRes = await call("GET", "/v1/admin/audit");
    assert.equal(auditRes.status, 200);
    const audit = ((await auditRes.json()) as { audit: { actor: string; action: string; target: string; detail: string }[] }).audit;
    const expectedActor = "alice@example.test (key:Provision Bot)";
    assert.ok(audit.some((e) => e.actor === expectedActor && e.action === "workspace.provision_key_create" && e.target === "Acme Fleet" && e.detail === `${created.prefix} · ${created.id} · days=30 · Elastic Group`));
    assert.ok(audit.some((e) => e.actor === expectedActor && e.action === "workspace.provision_key_revoke" && e.target === "Acme Fleet" && e.detail === `${created.prefix} · ${created.id} · Elastic Group`));
    assert.ok(audit.some((e) => e.actor === expectedActor && e.action === "workspace.provision_key_create" && e.target === "Other Customer" && e.detail === `${adminIssued.prefix} · ${adminIssued.id} · never · Admin Managed`));
    assert.equal(audit.some((e) => e.detail.includes("Unauthorized") || e.detail.includes("Member Attempt")), false);
  } finally {
    await h.close();
  }
});
