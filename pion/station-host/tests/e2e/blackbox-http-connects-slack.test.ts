// Black-box HTTP member-door parity tests (Batch 3C): connects & Slack HTTP routes
// (POST/PUT/DELETE /connects, /connects/:id/session, /connects/:id/reconnect, /slack/verify,
// /slack/create-app-url, /slack/config-tokens, /slack/people, /me/slack/:id, /slack/apps,
// /slack/installs, /connects/:id/slack-app, workspace isolation, viewer 403 RBAC) against
// the compiled `stillfail-station-pion` binary with `STILLFAIL_SLACK_API` mock.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

type Asked = { path: string; auth: string; form: URLSearchParams; json: any };

async function startSlackMock() {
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
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    asked,
    said,
    of: (path: string) => asked.filter((a) => a.path === path),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

async function bootStation(slackOrigin: string, extraConfig: Record<string, unknown> = {}) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "zh",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
      { id: "cx", name: "Codex", runtime: "codex", home: "homes/cx", access: { kind: "subscription" }, models: ["gpt-6-sol"] },
    ],
    connects: [
      {
        id: "ds",
        kind: "slack",
        mode: "multi-session",
        bind: { runtime: "claude" },
        slack: { appToken: "xapp-1-aaaaaaaaaaaa", botToken: "xoxb-bbbbbbbbbbbb", appId: "A0DS", team: { id: "T0", name: "Acme" }, botName: "ember" },
      },
    ],
    ...extraConfig,
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
    STILLFAIL_SLACK_API: `${slackOrigin}/api`,
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound(), await bound()];
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  const at = `127.0.0.1:${port}`;
  const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "user-lin", email: "lin@example.com", name: "Owner" }));
  const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "user-kai", email: "kai@example.com", name: "" }));
  const viewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "user-ivy", email: "ivy@example.com", name: "Ivy" }));
  const joined = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w2", eps[3]!.id(), "owner", { sub: "user-bob", email: "bob@example.com", name: "Bob" }));
  assert.ok(owner.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok && joined.helloReply.ok);

  const ask = async (c: typeof owner, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) => {
    const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const r = await adminRaw(
      c.conn,
      method,
      path,
      { "content-type": "application/json", "stillfail-lang": "zh", ...extraHeaders, ...(bytes ? { "content-length": String(bytes.length) } : {}) },
      bytes,
    );
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, text, json };
  };
  const saved = () => JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
  const close = async () => {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  };
  return { a, owner, member, viewer, joined, ask, saved, close };
}

test("blackbox HTTP: connects CRUD, blank-token preservation, 0600 config, invalid edits, owner transfer, Feishu collision, workspace isolation, viewer 403", { skip, timeout: 60000 }, async () => {
  const mock = await startSlackMock();
  mock.said["/api/auth.test"] = () => ({ ok: true, team: "Acme", team_id: "T1", url: "https://acme.slack.com/", user_id: "UBOT", user: "ember", bot_id: "B1" });
  mock.said["/api/users.info"] = () => ({ ok: true, user: { real_name: "ember", profile: { display_name: "ember", image_72: "https://img/ember.png" } } });
  mock.said["/api/apps.connections.open"] = () => ({ ok: true, url: "ws://127.0.0.1:1/never" });
  const s = await bootStation(mock.origin, {
    connects: [
      { id: "ds", kind: "slack", mode: "multi-session", bind: { runtime: "claude" }, slack: { appToken: "xapp-1-aaaaaaaaaaaa", botToken: "xoxb-bbbbbbbbbbbb", appId: "A0DS", team: { id: "T0", name: "Acme" }, botName: "ember" } },
      { id: "ember", kind: "feishu", mode: "multi-session", bind: { runtime: "claude" }, feishu: { appId: "cli_a", appSecret: "secret", domain: "lark", botName: "ember" } },
    ],
  });
  try {
    // Viewer (read-only) refused 403 on connects & slack mutations.
    assert.equal((await s.ask(s.viewer, "POST", "/connects", { bind: { runtime: "claude" }, slack: { appToken: "xapp-1", botToken: "xoxb-1" } })).status, 403);
    assert.equal((await s.ask(s.viewer, "PUT", "/connects/ds", { enabled: false })).status, 403);
    assert.equal((await s.ask(s.viewer, "DELETE", "/connects/ds")).status, 403);

    // Bad token prefixes & missing install refused 400.
    const badTok = await s.ask(s.owner, "POST", "/connects", { bind: { runtime: "claude" }, slack: { appToken: "xoxb-1", botToken: "xapp-1" } });
    assert.equal(badTok.status, 400, badTok.text);
    assert.match(badTok.json.error, /xoxb-/);
    assert.equal((await s.ask(s.owner, "POST", "/connects", { slack: { appToken: "xapp-1", install: "nope" } })).status, 400);

    // POST /connects collides with existing Feishu connect "ember" -> takes "ember-2", leaves Feishu intact.
    const made = await s.ask(s.owner, "POST", "/connects", { bind: { runtime: "codex" }, slack: { appToken: " xapp-2-x ", botToken: "xoxb-2-y", appId: "A0GIVEN" } });
    assert.equal(made.status, 200, made.text);
    assert.equal(made.json.id, "ember-2");
    const feishuKept = s.saved().connects.find((c: any) => c.id === "ember");
    assert.equal(feishuKept.kind, "feishu");
    assert.equal(feishuKept.feishu.appId, "cli_a");
    const savedNew = s.saved().connects.find((c: any) => c.id === "ember-2");
    assert.deepEqual([savedNew.slack.appToken, savedNew.slack.appId, savedNew.bind.runtime, savedNew.kind], ["xapp-2-x", "A0GIVEN", "codex", "slack"]);

    // Blank tokens on PUT preserve stored tokens and keep config.json 0600.
    const edit = await s.ask(s.owner, "PUT", "/connects/ds", { bind: { model: "claude-opus-5-5" }, slack: { appToken: "", botToken: "" } });
    assert.equal(edit.status, 200, edit.text);
    const dsAfter = s.saved().connects.find((c: any) => c.id === "ds");
    assert.equal(dsAfter.slack.botToken, "xoxb-bbbbbbbbbbbb");
    assert.equal(dsAfter.slack.appToken, "xapp-1-aaaaaaaaaaaa");
    assert.equal(dsAfter.slack.appId, "A0DS");
    if (process.platform !== "win32") assert.equal(statSync(join(s.a.data, "config.json")).mode & 0o777, 0o600);

    // Invalid edits refused 400 and leave config unchanged.
    const countBefore = s.saved().connects.length;
    assert.equal((await s.ask(s.owner, "PUT", "/connects/bad-rt", { bind: { runtime: "nope" } })).status, 400);
    assert.equal((await s.ask(s.owner, "PUT", "/connects/no-rt", {})).status, 400);
    assert.equal((await s.ask(s.owner, "PUT", "/connects/ds", { bind: { profile: "cx" } })).status, 400);
    assert.equal((await s.ask(s.owner, "PUT", "/connects/ds", { bind: { effort: "ultra" } })).status, 400);
    assert.equal(s.saved().connects.length, countBefore);

    // Creator & owner transfer rules.
    assert.equal((await s.ask(s.owner, "PUT", "/connects/ds", { owner: { id: "not an email" } })).status, 400);
    assert.equal((await s.ask(s.member, "PUT", "/connects/ds", { owner: { id: "kai@example.com" } })).status, 400);
    assert.equal((await s.ask(s.owner, "PUT", "/connects/ds", { owner: { id: "Bob@Example.test", name: "Bob" } })).status, 200);
    assert.deepEqual(s.saved().connects.find((c: any) => c.id === "ds").createdBy, { id: "bob@example.test", name: "Bob" });

    // Workspace isolation: joined workspace creates its own connect, cannot touch home's, home cannot touch joined's.
    const jMade = await s.ask(s.joined, "PUT", "/connects/theirs", { bind: { runtime: "claude" } });
    assert.equal(jMade.status, 200, jMade.text);
    assert.equal(s.saved().connects.find((c: any) => c.id === "theirs").workspace, "w2");
    assert.equal((await s.ask(s.joined, "PUT", "/connects/ds", { enabled: false })).status, 404);
    assert.equal((await s.ask(s.joined, "DELETE", "/connects/ds")).status, 404);
    assert.equal((await s.ask(s.owner, "DELETE", "/connects/theirs")).status, 404);
    assert.equal((await s.ask(s.owner, "POST", "/connects/theirs/reconnect")).status, 404);
    assert.equal((await s.ask(s.joined, "DELETE", "/connects/theirs")).status, 200);
    assert.equal((await s.ask(s.owner, "DELETE", "/connects/ember-2")).status, 200);
    // (none such: refused 400 as Node's config edit refuses it, connects.ts `save`)
    assert.equal((await s.ask(s.owner, "DELETE", "/connects/ember-2")).status, 400);
  } finally {
    await s.close();
    await mock.close();
  }
});

test("blackbox HTTP: single-session connect binding, /slack/verify, /slack/create-app-url, /slack/config-tokens, /slack/people, /me/slack/:id, /connects/:id/reconnect", { skip, timeout: 60000 }, async () => {
  const mock = await startSlackMock();
  let botName = "ember";
  mock.said["/api/auth.test"] = () => ({ ok: true, team: "Acme", team_id: "T1", url: "https://acme.slack.com/", user_id: "UBOT", user: botName, bot_id: "B1" });
  mock.said["/api/users.info"] = () => ({ ok: true, user: { real_name: botName, profile: { display_name: botName, image_72: "https://img/ember.png" } } });
  mock.said["/api/apps.connections.open"] = () => ({ ok: true, url: "ws://127.0.0.1:1/never" });
  mock.said["/api/tooling.tokens.rotate"] = (a) =>
    a.form.get("refresh_token") === "xoxe-1-good"
      ? { ok: true, token: "xoxe.xoxp-1-access", refresh_token: "xoxe-1-next", exp: 2_000_000_000, team_id: "T5" }
      : { ok: false, error: "invalid_refresh_token" };
  mock.said["/api/team.info"] = () => ({ ok: true, team: { name: "Five", domain: "five", icon: { image_68: "https://img/five" } } });
  let failPeople = false;
  mock.said["/api/users.list"] = (a) => {
    if (failPeople) return { ok: false, error: "missing_scope" };
    if (!a.form.get("cursor")) {
      return {
        ok: true,
        members: [
          { id: "U1", profile: { real_name: "Ada", email: "Ada@Example.test", image_72: "https://img/ada" } },
          { id: "U2", is_bot: true, profile: { real_name: "Bot", email: "bot@example.test" } },
          { id: "U3", deleted: true, profile: { real_name: "Gone", email: "gone@example.test" } },
        ],
        response_metadata: { next_cursor: "more" },
      };
    }
    return {
      ok: true,
      members: [
        { id: "U4", is_restricted: true, profile: { real_name: "Guest", email: "guest@example.test" } },
        { id: "U5", profile: { real_name: "No email" } },
        { id: "USLACKBOT", profile: { real_name: "Slackbot", email: "slackbot@example.test" } },
        { id: "U6", profile: { real_name: "Ada again", email: "ada@example.test" } },
      ],
    };
  };

  const s = await bootStation(mock.origin);
  try {
    // 1. Single-session connect binding.
    assert.equal((await s.ask(s.owner, "PUT", "/connects/ds", { mode: "single-session", requireMention: false })).status, 200);
    const bound = await s.ask(s.owner, "POST", "/connects/ds/session", { title: "night shift" });
    assert.equal(bound.status, 200, bound.text);
    assert.match(bound.json.session, /^ds:s-[0-9a-f]{8}$/);
    assert.equal((await s.ask(s.owner, "POST", "/connects/ds/session", { session: "nope" })).status, 500);
    assert.deepEqual((await s.ask(s.owner, "POST", "/connects/ds/session", { session: bound.json.session })).json, { session: bound.json.session });
    assert.equal((await s.ask(s.owner, "PUT", "/connects/ds", { mode: "multi-session" })).status, 200);
    assert.equal((await s.ask(s.owner, "POST", "/connects/ds/session", {})).status, 500);

    // 2. /slack/verify + /slack/create-app-url + /connects/ds/reconnect.
    const verified = await s.ask(s.owner, "POST", "/slack/verify", { connect: "ds", appToken: " ", botToken: "" });
    assert.equal(verified.status, 200, verified.text);
    assert.equal(verified.json.identity.teamId, "T1");
    assert.deepEqual(verified.json.errors, []);
    const badVer = await s.ask(s.owner, "POST", "/slack/verify", { appToken: "nope", botToken: "nope" });
    assert.equal(badVer.status, 200, badVer.text);
    assert.equal(badVer.json.identity, null);
    assert.equal(badVer.json.errors.length, 2);

    const urlRes = await s.ask(s.owner, "GET", "/slack/create-app-url?name=%20ember%20");
    assert.equal(urlRes.status, 200, urlRes.text);
    assert.equal(JSON.parse(decodeURIComponent(urlRes.json.url.split("manifest_json=")[1])).display_information.name, "ember");
    assert.equal((await s.ask(s.owner, "GET", "/slack/create-app-url?name=%20")).status, 400);

    botName = "ember renamed";
    const recon = await s.ask(s.owner, "POST", "/connects/ds/reconnect");
    assert.equal(recon.status, 200, recon.text);
    assert.deepEqual(recon.json, { ok: true });

    // 3. /slack/config-tokens add, per-viewer scoping, remove.
    assert.equal((await s.ask(s.owner, "POST", "/slack/config-tokens", { refreshToken: "xoxe.xoxp-1-abc" })).status, 400);
    assert.equal((await s.ask(s.owner, "POST", "/slack/config-tokens", { refreshToken: "xoxe-1-bad" })).status, 400);
    const added = await s.ask(s.owner, "POST", "/slack/config-tokens", { refreshToken: " xoxe-1-good " });
    assert.equal(added.status, 200, added.text);
    assert.equal(added.json.teamId, "T5");
    assert.equal(s.saved().slackConfigTokens[0].by, "lin@example.com");
    // Another member cannot remove owner's config token.
    assert.equal((await s.ask(s.member, "DELETE", "/slack/config-tokens/T5")).status, 200);
    assert.equal(s.saved().slackConfigTokens.length, 1);
    assert.equal((await s.ask(s.owner, "DELETE", "/slack/config-tokens/T5")).status, 200);
    assert.equal(s.saved().slackConfigTokens.length, 0);

    // 4. /slack/people pagination, deduplication, guest flag, error reporting.
    const people = await s.ask(s.owner, "GET", "/slack/people");
    assert.equal(people.status, 200, people.text);
    assert.deepEqual(
      people.json.people.map((p: any) => [p.email, p.name, p.guest, p.team]),
      [
        ["ada@example.test", "Ada", false, "Acme"],
        ["guest@example.test", "Guest", true, "Acme"],
      ],
    );
    assert.equal(people.json.people[0].image, "https://img/ada");
    assert.deepEqual(people.json.errors, []);
    failPeople = true;
    const peopleErr = await s.ask(s.owner, "GET", "/slack/people");
    assert.equal(peopleErr.status, 200, peopleErr.text);
    assert.equal(peopleErr.json.errors.length, 1);
    assert.match(peopleErr.json.errors[0], /missing_scope/);

    // 5. /me/slack/:id per-viewer identity binding.
    const me1 = await s.ask(s.owner, "PUT", "/me/slack/U42");
    assert.equal(me1.status, 200, me1.text);
    assert.deepEqual(me1.json.slackUsers, ["U42"]);
    const me2 = await s.ask(s.member, "PUT", "/me/slack/U7");
    assert.equal(me2.status, 200, me2.text);
    assert.deepEqual(me2.json.slackUsers, ["U7"]);
    const del2 = await s.ask(s.member, "DELETE", "/me/slack/U7");
    assert.equal(del2.status, 200, del2.text);
    assert.deepEqual(del2.json.slackUsers, []);
    assert.equal((await s.ask(s.owner, "PUT", "/me/slack/U7/more")).status, 404);
  } finally {
    await s.close();
    await mock.close();
  }
});
