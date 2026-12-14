// The connects' routes as members ask them over the member door and the station's own door (api/routes/connects.ts,
// slack.ts, feishu.ts, comma.ts, group.ts; connects/workspace.ts `move`), against stand-ins of Slack's and Feishu's
// APIs (STILLFAIL_SLACK_API, STILLFAIL_FEISHU_API): config.json written as Node writes it, Slack's app API and Feishu's
// registration asked as Node asks them, each workspace's connects its own, read-only members refused. Under
// scripts/native.ts run (mesh runner), as settings and drive-members are.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { closers, stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip, http } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

type Asked = { path: string; auth: string; form: URLSearchParams; json: any };

/// Slack's and Feishu's APIs as the routes ask them, each call kept.
async function platforms() {
  const asked: Asked[] = [];
  const said: Record<string, (a: Asked) => unknown> = {};
  const body = (req: IncomingMessage) => new Promise<string>((resolve) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => resolve(b)); });
  const server = createServer(async (req, res) => {
    const text = await body(req);
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    const path = (req.url ?? "").split("?")[0]!;
    const a: Asked = { path, auth: String(req.headers.authorization ?? ""), form: new URLSearchParams(text), json };
    asked.push(a);
    const answer = said[path]?.(a) ?? { ok: false, error: "unknown_method" };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(answer));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => server.close());
  const port = (server.address() as { port: number }).port;
  return { origin: `http://127.0.0.1:${port}`, asked, said, of: (path: string) => asked.filter((a) => a.path === path) };
}

test("connects' routes over the member door and the station's own: Slack, Feishu, Comma and group connects, each workspace's own", { skip, timeout: 90000 }, async () => {
  const p0 = await platforms();
  const s = p0.said;
  // Slack's Web API (web.ts), its app API (apps.ts) and the bots' tokens checked (surface.ts `verifySlackTokens`).
  s["/api/auth.test"] = (a) => a.auth === "Bearer xoxb-good" ? { ok: true, team: "Acme", team_id: "T1", url: "https://acme.slack.com/", user_id: "UBOT", user: "bot", bot_id: "B1" }
    : a.auth.startsWith("Bearer xoxe.xoxp-") ? { ok: true, team: "Acme", user_id: "UME", user: "me" } : { ok: false, error: "invalid_auth" };
  let botDisplayName = "Mock Bot";
  s["/api/users.info"] = (a) => a.form.get("user") === "UBOT" ? { ok: true, user: { real_name: botDisplayName, profile: { display_name: botDisplayName, image_72: "https://img/bot.png" } } } : { ok: true, user: { profile: { display_name: "Lin", email: "lin@example.com" } } };
  s["/api/team.info"] = () => ({ ok: true, team: { name: "Acme Inc", domain: "acme" } });
  s["/api/apps.connections.open"] = (a) => a.auth === "Bearer xapp-good" ? { ok: true, url: "ws://127.0.0.1:1/never" } : { ok: false, error: "invalid_auth" };
  s["/api/tooling.tokens.rotate"] = (a) => a.form.get("refresh_token") === "xoxe-1-refresh" ? { ok: true, token: "xoxe.xoxp-access", refresh_token: "xoxe-1-next", exp: Math.floor(Date.now() / 1000) + 43200, team_id: "T1" } : { ok: false, error: "invalid_refresh_token" };
  s["/api/apps.manifest.create"] = (a) => (a.auth === "Bearer xoxe.xoxp-access" ? { ok: true, app_id: "A9", credentials: { client_id: "c1", client_secret: "cs1" } } : { ok: false, error: "invalid_auth" });
  let manifest: any = null;
  s["/api/apps.manifest.export"] = () => ({ ok: true, manifest });
  s["/api/apps.manifest.validate"] = () => ({ ok: true });
  s["/api/apps.manifest.update"] = (a) => {
    manifest = JSON.parse(a.form.get("manifest")!);
    if (manifest?.display_information?.name) botDisplayName = manifest.display_information.name;
    return { ok: true, permissions_updated: true };
  };
  s["/api/bots.info"] = () => ({ ok: true, bot: { app_id: "A7" } });
  s["/api/users.list"] = () => ({ ok: true, members: [
    { id: "U2", name: "zed", profile: { email: "Zed@Example.com", real_name: "Zed" }, is_restricted: true },
    { id: "U1", name: "amy", profile: { email: "amy@example.com", real_name: "Amy" } },
    { id: "UB", is_bot: true, profile: { email: "bot@example.com" } },
    { id: "USLACKBOT", profile: { email: "sb@example.com" } },
  ], response_metadata: { next_cursor: "" } });
  s["/api/oauth.v2.access"] = (a) => (a.form.get("code") === "code-1" ? { ok: true, access_token: "xoxb-installed", team: { name: "Acme" } } : { ok: false, error: "invalid_code" });
  // Feishu's open API (web.ts) and its registration (register.ts), one poll pending before its app comes.
  s["/open-apis/auth/v3/tenant_access_token/internal"] = (a) => (a.json?.app_secret === "good" || a.json?.app_secret === "made-secret" || a.json?.app_secret === "new" ? { code: 0, tenant_access_token: "t-1", expire: 7200 } : { code: 10014, msg: "app secret invalid" });
  s["/open-apis/bot/v3/info"] = () => ({ code: 0, bot: { app_name: "Fei Bot", open_id: "ou_bot", avatar_url: "https://img/fei.png" } });
  s["/open-apis/tenant/v2/tenant/query"] = () => ({ code: 0, data: { tenant: { name: "Acme", tenant_key: "tk1" } } });
  s["/callback/ws/endpoint"] = () => ({ code: 0, data: { URL: "wss://127.0.0.1:1/never", ClientConfig: { PingInterval: 120 } } });
  const polls = new Map<string, number>();
  s["/oauth/v1/app/registration"] = (a) => {
    const action = a.form.get("action");
    if (action === "init") return { supported_auth_methods: ["client_secret"] };
    if (action === "begin") return { device_code: `dc-${p0.of("/oauth/v1/app/registration").length}`, verification_uri_complete: "https://open.feishu.cn/page?code=1", expires_in: 600, interval: 1 };
    const code = a.form.get("device_code") ?? "";
    const n = (polls.get(code) ?? 0) + 1;
    polls.set(code, n);
    return n < 2 ? { error: "authorization_pending" } : { client_id: "cli_made1", client_secret: "made-secret", user_info: { open_id: "ou_me" } };
  };

  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const pl = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: pl.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_SLACK_API: `${p0.origin}/api`, STILLFAIL_FEISHU_API: p0.origin });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id()));
    const reader = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "user-kai", email: "kai@example.com" }));
    const joined = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "user-mo", email: "mo@example.com" }));
    assert.ok(owner.helloReply.ok && reader.helloReply.ok && joined.helloReply.ok);
    const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const config = () => JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
    const connect = (id: string) => (config().connects ?? []).find((c: any) => c.id === id);

    // Slack tokens checked as given, then a connect made of them, named as its bot is.
    const bad = await ask(owner, "POST", "/slack/verify", { appToken: "nope", botToken: "xoxb-bad" });
    assert.equal(bad.status, 200, bad.text);
    assert.equal(bad.json.identity, null);
    assert.equal(bad.json.errors.length, 2, bad.text);
    const good = await ask(owner, "POST", "/slack/verify", { appToken: "xapp-good", botToken: "xoxb-good" });
    assert.deepEqual(good.json, { identity: { team: "Acme", teamId: "T1", url: "https://acme.slack.com/", botUserId: "UBOT", botName: "Mock Bot", botImage: "https://img/bot.png" }, errors: [] });
    assert.equal((await ask(reader, "POST", "/connects", { slack: { appToken: "xapp-good", botToken: "xoxb-good" }, bind: { runtime: "claude" } })).status, 403, "a read-only member adds none");
    assert.equal((await ask(owner, "POST", "/connects", { slack: { appToken: "xapp-good", botToken: "xoxb-bad" }, bind: { runtime: "claude" } })).status, 400);
    const made = await ask(owner, "POST", "/connects", { slack: { appToken: " xapp-good ", botToken: "xoxb-good", appId: "A7" }, bind: { runtime: "claude", profile: "p" } });
    assert.equal(made.status, 200, made.text);
    assert.equal(made.json.id, "mock-bot");
    assert.ok(made.json.overview.connects.some((c: any) => c.id === "mock-bot"), "the overview says it");
    assert.deepEqual(connect("mock-bot"), {
      id: "mock-bot", enabled: true, kind: "slack", mode: "multi-session", requireMention: true,
      slack: { appToken: "xapp-good", botToken: "xoxb-good", team: { id: "T1", name: "Acme" }, botName: "Mock Bot", botImage: "https://img/bot.png", appId: "A7" },
      createdBy: { id: "lin@example.com", name: "Lin" }, bind: { runtime: "claude", profile: "p" },
    });
    assert.equal((await ask(owner, "POST", "/connects", { slack: { appToken: "xapp-good", botToken: "xoxb-good" }, bind: { runtime: "claude" } })).json.id, "mock-bot-2", "the next id free");

    // Another workspace's connect is none of theirs.
    assert.equal((await ask(joined, "POST", "/slack/verify", { connect: "mock-bot" })).status, 404);
    assert.equal((await ask(joined, "POST", "/connects/mock-bot/reconnect")).status, 404);
    assert.equal((await ask(joined, "GET", "/connects/mock-bot/slack-app")).status, 404);
    assert.equal((await ask(owner, "POST", "/connects/mock-bot/reconnect")).text, '{"ok":true}');

    // The people of the viewer's workspace's Slack connects: bots gone, guests last, each once.
    const people = await ask(owner, "GET", "/slack/people");
    assert.deepEqual(people.json.people.map((x: any) => [x.email, x.guest]), [["amy@example.com", false], ["zed@example.com", true]]);
    assert.deepEqual((await ask(joined, "GET", "/slack/people")).json, { people: [], errors: [] }, "another workspace's Slack people are not theirs");

    // A configuration token: rotated, owned, the overview's Slack workspaces; then an app made with it, installed.
    assert.equal((await ask(owner, "POST", "/slack/config-tokens", { refreshToken: "xoxp-1" })).status, 400);
    const token = await ask(owner, "POST", "/slack/config-tokens", { refreshToken: "xoxe-1-refresh" });
    assert.equal(token.json.teamId, "T1", token.text);
    assert.deepEqual(token.json.overview.slackTeams.map((t: any) => [t.teamId, t.name]), [["T1", "Acme Inc"]]);
    assert.equal(config().slackConfigTokens[0].refreshToken, "xoxe-1-next");
    const app = await ask(owner, "POST", "/slack/apps", { settings: { name: "Helper", backgroundColor: "#112233" } });
    assert.deepEqual(app.json, { appId: "A9", iconError: null }, app.text);
    const createdManifest = JSON.parse(p0.of("/api/apps.manifest.create")[0]!.form.get("manifest")!);
    assert.equal(createdManifest.display_information.name, "Helper");
    assert.equal(createdManifest.settings.socket_mode_enabled, false);
    assert.deepEqual(createdManifest.oauth_config.redirect_urls, [`${pl.origin}/slack/installed`]);
    const waiting = config().slackApps[0];
    assert.equal(waiting.by, "lin@example.com");
    assert.match(waiting.oauth.state, new RegExp(`^w1/${a.id}~[0-9a-f]{32}$`));
    assert.equal((await ask(owner, "GET", "/overview")).json.slackApps[0].appId, "A9");
    assert.equal((await ask(owner, "POST", "/slack/installs", { state: "nope", code: "code-1" })).status, 400);
    const inst = await ask(owner, "POST", "/slack/installs", { state: waiting.oauth.state, code: "code-1" });
    assert.deepEqual(inst.json, { team: "Acme" }, inst.text);
    assert.equal(config().slackApps[0].oauth.botToken, "xoxb-installed");
    assert.equal((await ask(joined, "DELETE", "/slack/apps/A9")).status, 404, "another person's app is not theirs to drop");
    assert.equal((await ask(owner, "DELETE", "/slack/apps/A9")).status, 200);
    assert.deepEqual(config().slackApps, []);

    // The connect's app as its settings form shows it, changed in its manifest.
    manifest = createdManifest;
    const form = await ask(owner, "GET", "/connects/mock-bot/slack-app");
    assert.equal(form.json.state, "ok", form.text);
    assert.equal(form.json.appId, "A7");
    assert.equal(form.json.settings.name, "Helper");
    const changed = await ask(owner, "PUT", "/connects/mock-bot/slack-app", { name: "Renamed", groups: { files: false } });
    assert.equal(changed.json.permissionsUpdated, true, changed.text);
    assert.equal(manifest.display_information.name, "Renamed");
    assert.ok(!manifest.oauth_config.scopes.bot.includes("files:read"));
    await given("reconnected Slack worker refreshes local botName", () => connect("mock-bot")?.slack?.botName === "Renamed", station.err);
    assert.equal((await ask(owner, "GET", "/overview")).json.connects.find((c: any) => c.id === "mock-bot")?.name, "Renamed");
    assert.equal((await ask(owner, "PUT", "/connects/mock-bot/slack-app", { backgroundColor: "red" })).status, 400);
    assert.equal((await ask(owner, "POST", "/connects/mock-bot/slack-app", {})).status, 400, "it has an app already");
    assert.equal((await ask(owner, "DELETE", "/slack/config-tokens/T1")).status, 200);
    assert.deepEqual(config().slackConfigTokens, []);
    assert.match((await ask(owner, "GET", "/slack/create-app-url?name=Bot")).json.url, /^https:\/\/api\.slack\.com\/apps\?new_app=1&manifest_json=/);

    // "这是我" on a Slack user: the viewer's, kept in the store.
    assert.equal((await ask(owner, "PUT", "/me/slack/U1")).status, 200);
    assert.equal((await ask(reader, "PUT", "/me/slack/U1")).status, 403);
    const ids = () => { const d = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true }); const r = d.prepare("SELECT viewer, slack_user FROM identities").all().map((x: any) => ({ ...x })); d.close(); return r; };
    assert.deepEqual(ids(), [{ viewer: "lin@example.com", slack_user: "U1" }]);
    assert.equal((await ask(owner, "DELETE", "/me/slack/U1")).status, 200);
    assert.deepEqual(ids(), []);

    // Feishu: an app checked, a connect made of it, its secret replaced; one made by a scan saved by itself.
    const fv = await ask(owner, "POST", "/feishu/verify", { appId: "cli_abc", appSecret: "good" });
    assert.deepEqual(fv.json, { identity: { botName: "Fei Bot", botImage: "https://img/fei.png", botOpenId: "ou_bot", tenant: { key: "tk1", name: "Acme" } }, errors: [] });
    assert.deepEqual((await ask(owner, "POST", "/feishu/verify", { appId: "bad", appSecret: "good" })).json.errors.length, 1);
    const fc = await ask(owner, "POST", "/feishu/connects", { feishu: { appId: "cli_abc", appSecret: "good", threads: true }, bind: { runtime: "claude" } });
    assert.equal(fc.json.id, "fei-bot", fc.text);
    assert.deepEqual(connect("fei-bot").feishu, { appId: "cli_abc", appSecret: "good", domain: "feishu", threads: true, botName: "Fei Bot", botOpenId: "ou_bot", botImage: "https://img/fei.png", tenant: { key: "tk1", name: "Acme" } });
    await given("initial Feishu worker authenticates with old secret", () => p0.of("/open-apis/auth/v3/tenant_access_token/internal").filter((a) => a.json?.app_id === "cli_abc" && a.json?.app_secret === "good").length >= 2, station.err);
    assert.equal((await ask(owner, "PUT", "/feishu/connects/fei-bot/secret", { appSecret: "wrong" })).status, 400);
    const newSecretBefore = p0.of("/open-apis/auth/v3/tenant_access_token/internal").filter((a) => a.json?.app_id === "cli_abc" && a.json?.app_secret === "new").length;
    assert.equal((await ask(owner, "PUT", "/feishu/connects/fei-bot/secret", { appSecret: "new" })).status, 200);
    assert.equal(connect("fei-bot").feishu.appSecret, "new");
    await given("reconnected Feishu worker authenticates with rotated secret", () => p0.of("/open-apis/auth/v3/tenant_access_token/internal").filter((a) => a.json?.app_id === "cli_abc" && a.json?.app_secret === "new").length >= newSecretBefore + 2, station.err);
    assert.equal((await ask(joined, "PUT", "/feishu/connects/fei-bot/secret", { appSecret: "new" })).status, 404);
    const scan = await ask(owner, "POST", "/feishu/registrations", { name: "Scanned", bind: { runtime: "claude" } });
    assert.equal(scan.status, 200, scan.text);
    const link = new URL(scan.json.url);
    assert.equal(link.searchParams.get("name"), "Scanned");
    assert.equal(JSON.parse(gunzipSync(Buffer.from(link.searchParams.get("addons")!, "base64url")).toString()).events.items.tenant[0], "im.message.receive_v1");
    assert.equal(scan.json.overview.feishuRegistrations[0].state, "waiting");
    const saved = await given("the scanned app saved as a connect", () => (config().connects ?? []).find((c: any) => c.feishu?.registration === scan.json.id), station.err);
    assert.equal(saved.feishu.appId, "cli_made1");
    assert.equal(saved.createdBy.id, "lin@example.com");
    assert.equal((await ask(owner, "POST", "/feishu/connects", { feishu: { registration: scan.json.id } })).json.id, saved.id, "an older client's save finds the same one");
    const kept = JSON.parse(readFileSync(join(a.data, "feishu-registrations.json"), "utf8"));
    assert.equal(kept[0].connectId, saved.id);
    assert.equal(kept[0].app, null, "the secret is not kept once saved");
    const plain = await ask(owner, "POST", "/feishu/registrations", {});
    assert.equal((await ask(joined, "DELETE", `/feishu/registrations/${plain.json.id}`)).status, 404, "another person's scan");
    assert.equal((await ask(owner, "DELETE", `/feishu/registrations/${plain.json.id}`)).status, 200);

    // Comma's and a group's: made of what their pages give, checked in the asker's words.
    assert.equal((await ask(owner, "POST", "/comma/connects", { line: "comma https://c short", bind: { runtime: "claude" } })).status, 400);
    const comma = await ask(owner, "POST", "/comma/connects", { line: "comma wss://Comma.Example.com/ws token-12345678", bind: { runtime: "claude" } });
    assert.equal(comma.json.id, "comma", comma.text);
    assert.deepEqual(connect("comma").comma, { server: "https://comma.example.com", token: "token-12345678" });
    assert.equal((await ask(owner, "POST", "/group/connects", { group: { server: "zz" }, bind: { runtime: "claude" } })).status, 400);
    const group = await ask(joined, "POST", "/group/connects", { group: { server: "A".repeat(64), relays: "https://r1", code: "abcd efgh jkmn pqrs", botName: "Crew" }, bind: { runtime: "claude" }, mode: "single-session" });
    assert.equal(group.json.id, "crew", group.text);
    assert.equal(connect("crew").workspace, "w2", "added in the joined workspace: its own");
    assert.equal(connect("crew").group.code, "ABCD-EFGH-JKMN-PQRS");
    assert.match(connect("crew").group.key, /^[0-9a-f]{64}$/);
    assert.equal((await ask(owner, "POST", "/connects/crew/session", {})).status, 404, "the home workspace's owner does not see it");
    const bound1 = await ask(joined, "POST", "/connects/crew/session", { title: "Room" });
    assert.match(bound1.json.session, /^crew:s-[0-9a-f]{8}$/, bound1.text);
    assert.equal((await ask(joined, "POST", "/connects/crew/move", { station: "elsewhere" })).status, 400, "no such station of the workspace");

    // The station's own door: the same routes, as the station's owner of its home workspace.
    const local = await http(station.door, "/admin-api/slack/create-app-url?name=Door");
    assert.equal(local.status, 200, local.text);
    const lv = await http(station.door, "/admin-api/feishu/verify", { body: { appId: "cli_abc", appSecret: "good" } });
    assert.equal(lv.json.identity.botName, "Fei Bot", lv.text);
  } finally {
    for (const ep of eps) ep.close?.();
    await station.stop();
  }
});
