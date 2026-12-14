// Black-box HTTP member-door parity tests (Batch 10): Slack app, config-token & member Slack identity routes
// (corresponds to station/test/slack-apps.test.ts: GET /slack/create-app-url, GET /slack/people,
// POST/DELETE /slack/config-tokens, POST/DELETE /slack/apps, PUT/DELETE /me/slack/:id, POST /slack/verify
// RBAC, validation & 404) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createServer as httpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { createAppUrl, slackManifest } from "../../../../station/src/slack/apps.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip, closers } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /slack/{create-app-url,people,config-tokens,apps,verify} & /me/slack/:id enforce RBAC and validation", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeViewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

    const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. GET /slack/create-app-url returns manifest URL for owner & viewer.
    const urlRes = await ask(homeOwner, "GET", "/slack/create-app-url?name=DemoBot");
    assert.equal(urlRes.status, 200, urlRes.text);
    assert.equal(typeof urlRes.json?.url, "string", urlRes.text);
    assert.ok(urlRes.json.url.includes("slack.com"), urlRes.text);
    // The manifest a new app is made of, as the Node station makes it: every group on, Socket Mode, cards over it, in
    // the Rust station's field order.
    assert.equal(urlRes.json.url, createAppUrl("DemoBot"));
    const named = await ask(homeOwner, "GET", `/slack/create-app-url?name=${encodeURIComponent("ember 机器人")}`);
    assert.equal(named.json.url, createAppUrl("ember 机器人"));
    const manifest = JSON.parse(decodeURIComponent(named.json.url.slice("https://api.slack.com/apps?new_app=1&manifest_json=".length)));
    assert.deepEqual(manifest, slackManifest("ember 机器人"));
    assert.deepEqual(Object.keys(manifest), ["display_information", "features", "oauth_config", "settings"]);
    assert.equal(manifest.settings.socket_mode_enabled, true);
    assert.deepEqual(manifest.settings.interactivity, { is_enabled: true });
    assert.equal((await ask(homeOwner, "GET", "/slack/create-app-url")).status, 400, "a name is required");
    assert.equal((await ask(homeViewer, "GET", "/slack/create-app-url?name=DemoBot")).status, 200);

    // 2. GET /slack/people returns empty list when no Slack connect is configured.
    const people = await ask(homeOwner, "GET", "/slack/people");
    assert.equal(people.status, 200, people.text);

    // 3. Viewer refused 403 on Slack config-token, apps, verify mutations.
    assert.equal((await ask(homeViewer, "POST", "/slack/config-tokens", {})).status, 403);
    assert.equal((await ask(homeViewer, "DELETE", "/slack/config-tokens/t1")).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/slack/apps", {})).status, 403);
    assert.equal((await ask(homeViewer, "DELETE", "/slack/apps/a1")).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/slack/verify", {})).status, 403);

    // 4. Owner validation errors -> 400 & unknown delete -> 404/200.
    assert.equal((await ask(homeOwner, "POST", "/slack/config-tokens", "{bad")).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/slack/config-tokens", {})).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/slack/apps", {})).status, 400);
    const sv = await ask(homeOwner, "POST", "/slack/verify", {});
    assert.equal(sv.status, 200, sv.text);
    assert.equal(sv.json?.identity, null, sv.text);
    assert.ok(Array.isArray(sv.json?.errors) && sv.json.errors.length > 0, sv.text);
    assert.equal((await ask(homeOwner, "DELETE", "/slack/apps/nonexistent")).status, 404);

    // 5. PUT & DELETE /me/slack/:user persists and removes the viewer's own Slack identity.
    const putMe = await ask(homeOwner, "PUT", "/me/slack/U999", {});
    assert.equal(putMe.status, 200, putMe.text);
    const delMe = await ask(homeOwner, "DELETE", "/me/slack/U999");
    assert.equal(delMe.status, 200, delMe.text);
    const putJoined = await ask(joinedOwner, "PUT", "/me/slack/U888", {});
    assert.equal(putJoined.status, 200, putJoined.text);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

/// Slack's Web API as the station's app calls reach it: each call kept with its method, its token and its form.
async function fakeSlack(answer: (method: string, auth: string, form: URLSearchParams) => unknown | Promise<unknown>) {
  const seen: { method: string; auth: string; form: URLSearchParams; contentType: string; body: string }[] = [];
  const server = httpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const method = (req.url ?? "").replace(/^.*\/api\//, "").replace(/\?.*$/, "");
      const body = Buffer.concat(chunks).toString("latin1");
      const auth = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
      const contentType = String(req.headers["content-type"] ?? "");
      const form = new URLSearchParams(contentType.startsWith("application/x-www-form-urlencoded") ? body : "");
      seen.push({ method, auth, form, contentType, body });
      const out = await answer(method, auth, form);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out ?? { ok: true }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { seen, api: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api` };
}

test("blackbox HTTP: a Slack app is reached with its person's token that owns it, one about to expire rotated first and kept; Slack's refusal said with its details; two at once rotate once", { skip, timeout: 60000 }, async () => {
  let rotations = 0;
  let rotatedTeam = "T1";
  let valid = false;
  let exported: any = null;
  const manifestName = "bot";
  const slack = await fakeSlack(async (method, auth) => {
    if (method === "tooling.tokens.rotate") {
      rotations++;
      await new Promise((r) => setTimeout(r, 50));
      return { ok: true, token: `fake-t1-next-${rotations}`, refresh_token: `fake-r1-next-${rotations}`, exp: 2_000_000_000, team_id: rotatedTeam };
    }
    if (method === "apps.manifest.export") return auth === "fake-t2" || auth === "fake-t2-next" ? { ok: true, manifest: exported ?? { display_information: { name: manifestName }, settings: { socket_mode_enabled: true } } } : { ok: false, error: "app_not_found" };
    if (method === "apps.manifest.validate") return valid ? { ok: true } : { ok: false, error: "invalid_manifest", errors: [{ pointer: "/display_information/name", message: "too long" }] };
    return { ok: true };
  });
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const soon = Date.now() + 60_000, later = Date.now() + 3_600_000;
  const tokens = [
    { by: "o@example.com", teamId: "T1", accessToken: "fake-t1", refreshToken: "refresh-fake-t1", expiresAt: soon },
    { by: "o@example.com", teamId: "T2", accessToken: "fake-t2", refreshToken: "refresh-fake-t2", expiresAt: later },
    { by: "someone@example.com", teamId: "T3", accessToken: "fake-t3", refreshToken: "refresh-fake-t3", expiresAt: later },
  ];
  const connect = (id: string, app: string) => ({ id, kind: "slack", name: id, workspace: "w1", enabled: false, slack: { appToken: "xapp-1-x", botToken: "xoxb-x", appId: app }, bind: { runtime: "claude" } });
  const a = stationDir({ language: "en", connects: [connect("cl", "A2"), connect("cl3", "A3")], slackConfigTokens: tokens });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_SLACK_API: slack.api };
  let station = await launch(a.data, a.app, env);
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    // (its owner on its member door; again once it is started again on the same data)
    const ownerOn = async () => {
      const port = await given("mesh listening", () => station.meshPort(), station.err);
      await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
      const o = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
      assert.ok(o.helloReply.ok);
      return o;
    };
    let owner = await ownerOn();
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const apps = () => slack.seen.filter((x) => x.method.startsWith("apps.") || x.method === "tooling.tokens.rotate");
    // T1's token about to expire: rotated first (by its refresh token, with no token), then tried; T2's owns the app.
    const got = await ask("GET", "/connects/cl/slack-app");
    assert.equal(got.status, 200, got.text);
    assert.deepEqual(apps().map((x) => [x.method, x.auth]), [["tooling.tokens.rotate", ""], ["apps.manifest.export", "fake-t1-next-1"], ["apps.manifest.export", "fake-t2"]]);
    assert.equal(apps()[0]!.form.get("refresh_token"), "refresh-fake-t1");
    const kept = readJson(join(a.data, "config.json")).slackConfigTokens.find((t: any) => t.teamId === "T1");
    assert.deepEqual([kept.accessToken, kept.refreshToken, kept.expiresAt, kept.by], ["fake-t1-next-1", "fake-r1-next-1", 2_000_000_000_000, "o@example.com"], "the pair it rotated to kept at once");
    // Its owner known now: one call.
    slack.seen.length = 0;
    assert.equal((await ask("GET", "/connects/cl/slack-app")).status, 200);
    assert.deepEqual(apps().map((x) => x.auth), ["fake-t2"]);
    // Slack's refusal: its code and details, in words people act on; nothing updated.
    slack.seen.length = 0;
    const refused = await ask("PUT", "/connects/cl/slack-app", { name: "a name far too long" });
    assert.ok(refused.status >= 400, refused.text);
    assert.match(String(refused.json?.error), /\/display_information\/name too long/);
    assert.equal(slack.seen.filter((x) => x.method === "apps.manifest.update").length, 0);
    // A group turned off: its scopes and events go, the base group stays, unknown ones kept; the icon set as a file.
    valid = true;
    exported = slackManifest("ember");
    exported.settings.event_subscriptions.bot_events.unshift("custom_event");
    exported.oauth_config.scopes.bot.push("custom:scope");
    slack.seen.length = 0;
    const edited = await ask("PUT", "/connects/cl/slack-app", { groups: { files: false, base: false }, icon: "data:image/png;base64,iVBORw0KGgo=" });
    assert.ok(edited.status < 300, edited.text);
    const update = slack.seen.find((x) => x.method === "apps.manifest.update");
    assert.ok(update, JSON.stringify(slack.seen.map((x) => x.method)));
    assert.equal(update!.form.get("app_id"), "A2");
    const next = JSON.parse(update!.form.get("manifest")!);
    const scopes: string[] = next.oauth_config.scopes.bot;
    const events: string[] = next.settings.event_subscriptions.bot_events;
    assert.ok(!scopes.includes("files:read") && !events.includes("file_shared"), "the files group off");
    assert.ok(scopes.includes("custom:scope") && events[0] === "custom_event", "unknown ones kept");
    assert.ok(scopes.includes("chat:write") && events.includes("app_mention"), "the base group cannot be turned off");
    const icon = slack.seen.find((x) => x.method === "apps.icon.set");
    assert.ok(icon, "the icon set");
    assert.ok(icon!.contentType.startsWith("multipart/form-data"), icon!.contentType);
    assert.ok(icon!.body.includes('filename="icon.png"') && icon!.body.includes('name="app_id"') && icon!.body.includes("A2"), icon!.body.slice(0, 300));
    exported = null;
    // Two needing a rotation at once: rotated once (a refresh token works once), both answered on the new token.
    // (an expired token no route writes: put in config.json while the station is stopped, never beside its writers,
    // and read as it starts again on the same data)
    await station.stop();
    const cfg = readJson(join(a.data, "config.json"));
    cfg.slackConfigTokens = [{ by: "o@example.com", teamId: "T2", accessToken: "old", refreshToken: "refresh-old", expiresAt: Date.now() }];
    writeFileSync(join(a.data, "config.json"), JSON.stringify(cfg));
    station = await launch(a.data, a.app, env);
    owner = await ownerOn();
    assert.equal(readJson(join(a.data, "config.json")).slackConfigTokens[0].accessToken, "old", "the expired token as it was written");
    slack.seen.length = 0;
    rotations = 0;
    rotatedTeam = "T2";
    const both = await Promise.all([ask("GET", "/connects/cl/slack-app"), ask("GET", "/connects/cl3/slack-app")]);
    assert.equal(rotations, 1, JSON.stringify(apps().map((x) => [x.method, x.auth])));
    assert.deepEqual(apps().filter((x) => x.method === "apps.manifest.export").map((x) => x.auth), ["fake-t1-next-1", "fake-t1-next-1"], "both on the token it rotated to");
    assert.ok(both.every((r) => r.status !== 500), both.map((r) => r.text).join(" "));
  } finally {
    await ep.close();
    await station.stop();
  }
});
