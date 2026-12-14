// Black-box HTTP refusals (Refusals PR 1): the refusals the member door answers carry the code a client words them by,
// beside the `error` bytes this station already said. Each scenario of station/test/fixtures/refusal-routes.json that
// this station runs is asked of the built host and answered as the fixture says (`pionBody` and `pionStatus` where it
// differs from Node's), and no body anywhere says `"errorCode":null`.
// Full coverage on Node: station/test/refusal-routes.test.ts, refusal-routes-chats.test.ts
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { validCode } from "../../../../station/src/ops/notice-code.ts";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

async function bootStation(profilesOverride?: unknown[]) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: profilesOverride ?? [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"], withheld: ["w2"] },
      { id: "spare", name: "Spare", runtime: "claude", home: "homes/spare", enabled: false, access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
    ],
    ...(profilesOverride === undefined ? { connects: [{ id: "sl-refusal", kind: "slack", enabled: false, bind: { runtime: "codex" } }] } : {}),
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
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound(), await bound()];
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  const at = `127.0.0.1:${port}`;
  const member = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "member", { sub: "user-kai", email: "kai@example.com" }));
  const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "user-ivy", email: "ivy@example.com" }));
  const joined = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "user-bob", email: "bob@example.com" }));
  const owner = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w1", eps[3]!.id(), "owner", { sub: "user-lin", email: "lin@example.com" }));
  assert.ok(member.helloReply.ok && viewer.helloReply.ok && joined.helloReply.ok && owner.helloReply.ok);

  const ask = async (c: typeof member, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) => {
    const bytes = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const r = await adminRaw(
      c.conn,
      method,
      path,
      { "content-type": "application/json", "stillfail-lang": "en", ...extraHeaders, ...(bytes ? { "content-length": String(bytes.length) } : {}) },
      bytes,
    );
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, raw: r.body, text, json };
  };
  const close = async () => {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  };
  return { a, member, viewer, joined, owner, ask, close };
}


type Row = { id: string; name: string; status: number; body: string; same: boolean; pionBody?: string | null; pionStatus?: number; nodeOnly?: boolean };
const { scenarios } = JSON.parse(readFileSync(new URL("../../../../station/test/fixtures/refusal-routes.json", import.meta.url), "utf8")) as { scenarios: Row[] };
const row = (name: string): Row => scenarios.find((s) => s.name === name) ?? assert.fail(`no scenario ${name}`);
/// What this station answers of a scenario: the fixture's bytes, or its own where it differs (`same: false`).
const pion = (s: Row): { status: number; body: string } => {
  assert.ok(!s.nodeOnly, `${s.name} is Node's alone`);
  return { status: s.pionStatus ?? s.status, body: s.same ? s.body : (s.pionBody as string) };
};

/// Every body this file saw: none may say `"errorCode":null` (B8), and a code a body has is one a client takes.
const seen: string[] = [];
const same = (got: { status: number; text: string }, s: Row) => {
  seen.push(got.text);
  const want = pion(s);
  assert.deepEqual([got.status, got.text], [want.status, want.body], s.name);
  const code = (JSON.parse(got.text) as { errorCode?: unknown }).errorCode;
  if (code !== undefined) assert.ok(validCode(code), `${s.name}: a code a client takes`);
};
const coded = (got: { status: number; text: string }, status: number, error: string, key: string, args?: Record<string, unknown>) => {
  seen.push(got.text);
  assert.deepEqual([got.status, got.text], [status, JSON.stringify({ error, errorCode: args === undefined ? { key } : { key, args } })]);
};

test("blackbox HTTP: refusals carry their codes (B1 to B8)", { skip, timeout: 120000 }, async () => {
  const s = await bootStation();
  try {
    const created = await s.ask(s.member, "POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(created.status, 200, created.text);
    const key = created.json.key as string;
    const encKey = encodeURIComponent(key);
    const thread = created.json.thread.id as number;
    const workspace = ((await s.ask(s.member, "GET", `/sessions/${encKey}`)).json.session as { workspace: string }).workspace;
    mkdirSync(join(workspace, "uploads"), { recursive: true });
    writeFileSync(join(workspace, "uploads/a.txt"), "x");

    // B1: the fixture's scenarios this station runs.
    same(await s.ask(s.member, "GET", `/sessions/${encKey}/files?name=nope`), row("files.lookupMiss"));
    symlinkSync("/nonexistent-target-for-the-test", join(workspace, "uploads/gone.txt"));
    same(await s.ask(s.member, "GET", `/sessions/${encKey}/files?name=gone.txt`), row("files.vanished"));
    same(await s.ask(s.member, "GET", "/sessions/nokey/files?name=x"), row("files.unknownSession"));
    mkdirSync(join(workspace, "src"), { recursive: true });
    same(await s.ask(s.member, "GET", `/sessions/${encKey}/open?path=src`), row("open.isFolder"));
    writeFileSync(join(workspace, "big.bin"), "");
    truncateSync(join(workspace, "big.bin"), 16 * 1024 * 1024 + 1);
    same(await s.ask(s.member, "GET", `/sessions/${encKey}/open?path=big.bin`), row("open.tooBig"));
    same(await s.ask(s.member, "GET", `/sessions/${encKey}/parts?name=a.txt&offset=x`), row("parts.badRange"));
    writeFileSync(join(workspace, "b.txt"), "x");
    same(await s.ask(s.member, "GET", `/sessions/${encKey}/open?path=b.txt&raw=1&offset=x`), row("parts.badRange"));
    same(await s.ask(s.member, "GET", "/nope"), row("noRoute"));
    same(await s.ask(s.viewer, "POST", "/sessions", {}), row("readOnly"));
    same(await s.ask(s.member, "PUT", "/progress", "{"), row("invalidJson"));
    same(await s.ask(s.member, "PUT", "/progress", Buffer.alloc(1_000_001, 0x20)), row("tooLarge"));
    same(await s.ask(s.member, "GET", "/threads/99"), row("thread.gone"));
    same(await s.ask(s.member, "GET", "/threads/99/entries"), row("entries.gone"));
    same(await s.ask(s.member, "POST", "/changed/sessions", "{}"), row("changed.badHeld"));
    same(await s.ask(s.member, "POST", `/sessions/${encKey}/retry`, { thread, seq: 1 }), row("retry.nothingToRetry"));

    // B2: the thread family.
    coded(await s.ask(s.member, "PUT", `/threads/${thread}/dismissed`, { n: "x" }), 400, "n must be an integer", "station.admin.badN");
    const hidden = await s.ask(s.member, "PUT", `/threads/${thread}/hidden`, { hidden: 1 });
    seen.push(hidden.text);
    assert.deepEqual([hidden.status, hidden.text], [400, '{"error":"hidden must be a boolean","errorCode":{"key":"station.refused.badRequest","args":{"status":400}}}']);
    const none = await s.ask(s.member, "PUT", `/threads/${thread}/dismissed`, { n: 99 });
    seen.push(none.text);
    assert.equal(none.status, 404);
    assert.equal(none.json.errorCode.key, "station.admin.nothingWaiting");

    // B3: /batch embeds each answer as it is, code and all.
    const many = await s.ask(s.member, "POST", "/batch", { gets: Array.from({ length: 65 }, () => "/status") });
    seen.push(many.text);
    assert.deepEqual([many.status, many.json.errorCode], [400, { key: "station.refused.badRequest", args: { status: 400 } }]);
    const batch = await s.ask(s.member, "POST", "/batch", { gets: ["/threads/99", "/nope"] });
    seen.push(batch.text);
    assert.equal(batch.status, 200, batch.text);
    const lines = (batch.json.answers ?? batch.json) as { status: number; body: { errorCode?: { key: string } } }[];
    assert.deepEqual(lines.map((l) => [l.status, l.body.errorCode?.key]), [[404, "station.refused.chat.gone"], [400, "station.refused.badRequest"]]);

    // B4: search, and who may set what it finds.
    const long = await s.ask(s.member, "GET", `/search?q=${"x".repeat(201)}`);
    coded(long, 400, "a search is at most 200 characters", "station.refused.search.tooLong", { limit: 200 });
    const ro = await s.ask(s.viewer, "PUT", "/search/settings", { personal: true });
    seen.push(ro.text);
    assert.equal(ro.json.errorCode.key, "station.refused.readOnly");
    const notManager = await s.ask(s.member, "PUT", "/search/settings", { personal: true });
    seen.push(notManager.text);
    assert.equal(notManager.status, 403);
    assert.equal(notManager.json.errorCode.key, "station.refused.search.managersOnly");

    // B7: a refused keyed write answers again byte for byte, its code with it.
    const first = await s.ask(s.member, "PUT", "/progress", "{", { "idempotency-key": "k-refused-1" });
    const again = await s.ask(s.member, "PUT", "/progress", "{", { "idempotency-key": "k-refused-1" });
    seen.push(first.text, again.text);
    assert.deepEqual([again.status, again.text], [first.status, first.text]);
    assert.equal(first.json.errorCode.key, "station.refused.badRequest");

    // B9: bodies that are not JSON, on the routes that read them as `input()` does, and the report and title routes.
    const bad = { error: "invalid JSON", errorCode: { key: "station.refused.badRequest", args: { status: 400 } } };
    const badJson = async (who: typeof s.member, method: string, path: string, body: string = "{") => {
      const got = await s.ask(who, method, path, body);
      seen.push(got.text);
      assert.deepEqual([got.status, got.json], [400, bad], `${method} ${path}`);
    };
    await badJson(s.member, "POST", "/threads");
    await badJson(s.member, "POST", `/threads/${thread}/sessions`);
    await badJson(s.member, "POST", "/machine-sessions");
    await badJson(s.member, "PUT", "/preset-projects");
    const bigProjects = await s.ask(s.member, "PUT", "/preset-projects", Buffer.alloc(1_048_577, 0x20));
    seen.push(bigProjects.text);
    assert.deepEqual([bigProjects.status, bigProjects.json.errorCode], [413, { key: "station.refused.tooLarge" }]);
    const badN = await s.ask(s.member, "POST", `/threads/${thread}/report`, { n: "x" });
    coded(badN, 400, "n must be an integer", "station.admin.badN");
    const empty = await s.ask(s.member, "POST", `/threads/${thread}/regenerate-title`, {});
    seen.push(empty.text);
    assert.equal(empty.status, 400, empty.text);
    assert.equal(empty.json.errorCode.key, "station.title.empty");
    await badJson(s.joined, "PUT", "/mcp-servers");
    await badJson(s.joined, "POST", "/workspaces/join");

    // B10: workspace trust and sharing (Refusals PR 2): the vault, password, sign-in, share, Git and settings routes.
    // (vault.needsLock, vault.decideNeedsLock and xshare.noChat are Node's alone here: this host answers a member with no
    // pinned lock from the personal lock, and a key no chat goes by as `station.refused.chat.gone` before the share code
    // runs; host_vault and host_sessions unit tests cover their bytes.)
    same(await s.ask(s.member, "POST", "/passwords/grants", {}), row("password.needsLock"));
    same(await s.ask(s.member, "POST", "/browser/sign-ins/nope/deny", {}), row("signin.gone"));
    same(await s.ask(s.member, "PUT", "/git-identities", {}), row("git.nothing"));
    same(await s.ask(s.member, "PUT", "/git-identities", { gitEmail: "nope" }), row("git.badEmail"));
    same(await s.ask(s.member, "PUT", "/git-identities", { email: "ivy@example.com", gitName: "x" }), row("git.managersOnly"));
    same(await s.ask(s.member, "PUT", "/workspace-settings", {}), row("workspace.managersOnly"));
    // A config check no key names stays words alone.
    const profile = await s.ask(s.member, "PUT", "/profiles/nope", {});
    seen.push(profile.text);
    // (accounts/index.ts `putProfile`: an id config.json lacks is made, and one with no runtime refused as config.json's check says)
    assert.deepEqual([profile.status, profile.json], [400, { error: "profile nope: env needs a runtime (claude, codex or dsh)" }]);

    // B11: the member door's lock, ways and memory refusals (the Node answers are station/test/lock-forks.test.ts,
    // person-forks.test.ts, ways.test.ts and memory-edit.test.ts); a lock's own members keep their order after the code.
    const genesis = { v: 1, ws: "w1", seq: 0, prev: null, at: 1, kind: "genesis", sig: { key: "00", sig: "00", alg: "Ed25519" }, body: {} };
    coded(await s.ask(s.member, "POST", "/lock", { entries: [genesis] }), 403, "only the workspace's owner turns its lock on", "station.refused.lock.ownerTurnsOn");
    coded(await s.ask(s.member, "POST", "/lock", { person: [{}] }), 409, "no lock of their own bound here", "station.refused.lock.noOwnLockHere");
    coded(await s.ask(s.member, "POST", "/ways", { way: "nope", on: true }), 400, "no such way: a registered relay, or ours, lan, tailnet, direct", "station.refused.relay.noSuchWay");
    coded(
      await s.ask(s.member, "POST", "/ways", { relays: [1, 2, 3, 4, 5].map((n) => `https://relay${n}.example.invalid`) }),
      400, "a workspace has at most 4 relays of its own", "station.refused.relay.tooMany", { limit: 4 },
    );
    coded(await s.ask(s.member, "PUT", "/memory", { path: "MEMORY.md", text: "x".repeat(524_289) }), 413, "a file of the memory is at most 524288 bytes", "station.refused.memory.tooLarge", { most: 524288 });
    coded(await s.ask(s.member, "PUT", "/memory", { path: "MEMORY.md", text: "x", baseHash: "a".repeat(64) }), 409, "the file changed since it was read", "station.refused.memory.changed");
    // a member's share of a profile is refused first as `station.share.managersOnly` words, which no key names.
    const noProfile = await s.ask(s.member, "POST", "/profiles/nope/share", {});
    seen.push(noProfile.text);
    assert.equal(noProfile.json?.errorCode, undefined, noProfile.text);

    // B12: POST /sessions refusal codes (S13 noProfile, S14 profileDisabled incl. anthropic-api->pi/dsh, S15 plain uncoded, S16 saidPassthrough, noProfileHere in en/ja).
    const noCodex = await s.ask(s.member, "POST", "/sessions", { runtime: "codex" });
    coded(noCodex, 400, "no codex profile configured", "station.refused.profile.noneForRuntime", { runtime: "Codex" });
    same(await s.ask(s.member, "POST", "/sessions", { runtime: "claude", profile: "spare" }, { "stillfail-lang": "ja" }), row("profileDisabled"));
    for (const rt of ["claude", "pi", "dsh"] as const) {
      const disabledEn = await s.ask(s.member, "POST", "/sessions", { runtime: rt, profile: "spare" }, { "stillfail-lang": "en" });
      seen.push(disabledEn.text);
      assert.equal(disabledEn.status, 400, `${rt}: ${disabledEn.text}`);
      assert.deepEqual(disabledEn.json.errorCode, { key: "station.profile.disabled", args: { profile: "Spare" } });
    }
    const piEnabled = await s.ask(s.member, "POST", "/sessions", { runtime: "pi", profile: "cc" });
    assert.equal(piEnabled.status, 200, `enabled anthropic-api profile must serve pi: ${piEnabled.text}`);
    const piKey = encodeURIComponent(piEnabled.json.key as string);
    const plainMissing = await s.ask(s.member, "POST", "/sessions", { runtime: "claude", profile: "missing-profile-id" });
    seen.push(plainMissing.text);
    assert.deepEqual([plainMissing.status, plainMissing.text], [400, '{"error":"no claude profile missing-profile-id"}']);
    for (const lang of ["en", "ja"] as const) {
      const noHere = await s.ask(s.joined, "POST", "/sessions", { runtime: "claude" }, { "stillfail-lang": lang });
      seen.push(noHere.text);
      assert.equal(noHere.status, 400, noHere.text);
      assert.deepEqual(noHere.json.errorCode, { key: "station.session.noProfileHere", args: { runtime: "Claude Code" } });
    }
    const turnOff = await s.ask(s.owner, "PUT", "/runtimes", { runtime: "claude", enabled: false });
    assert.equal(turnOff.status, 200, turnOff.text);
    same(await s.ask(s.member, "POST", "/sessions", { runtime: "claude" }), row("saidPassthrough"));
    const turnOn = await s.ask(s.owner, "PUT", "/runtimes", { runtime: "claude", enabled: true });
    assert.equal(turnOn.status, 200, turnOn.text);

    // B13: the device group's refusals (Refusals PR 3): copies, retire, devices, rigs, terminals and the drive's roots.
    // (the Node answers are station/test/refusal-routes.test.ts for copies and drive, and the domain tests for the rest)
    same(await s.ask(s.member, "PUT", "/copies/settings", {}), row("copies.settingsManagersOnly"));
    same(await s.ask(s.owner, "PUT", "/copies/settings", { s3: [{ id: "a", name: "a", bucket: "bkt", accessKeyId: "k", secretAccessKey: "s", encryptionKey: "ab".repeat(32) }] }), row("copies.endpointRequired"));
    same(await s.ask(s.member, "POST", "/copies/restore", {}), row("copies.restoreManagersOnly"));
    const lostStation = "0123456789abcdef".repeat(4);
    same(await s.ask(s.owner, "POST", "/copies/restore", { station: lostStation, gen: "g1-01234567", from: { station: lostStation } }), row("copies.notEmpty"));
    same(await s.ask(s.member, "POST", "/retire/again", {}), row("retire.managersOnly"));
    same(await s.ask(s.owner, "POST", "/retire/again", {}), row("retire.notUnderway"));
    same(await s.ask(s.owner, "POST", "/devices", { kind: "tcp", name: "x", target: "nohost" }), row("device.tcpTarget"));
    const firstDevice = await s.ask(s.owner, "POST", "/devices", { kind: "tcp", name: "x", target: "127.0.0.1:9" });
    assert.equal(firstDevice.status, 200, firstDevice.text);
    same(await s.ask(s.owner, "POST", "/devices", { kind: "tcp", name: "x", target: "127.0.0.1:9" }), row("device.nameTaken"));
    same(await s.ask(s.owner, "POST", "/devices/pair/finish", { pairId: "nope" }), row("device.pairSessionLost"));
    same(await s.ask(s.owner, "POST", "/rigs/requests/nope/decide", {}), row("request.gone"));
    same(await s.ask(s.owner, "GET", `/rigs/${"0123456789abcdef".repeat(4)}/log`), row("rig.gone"));
    same(await s.ask(s.member, "PUT", "/drive/roots", { roots: ["relative"] }), row("drive.rootNotAbsolute"));
    same(await s.ask(s.member, "POST", "/terminals/nope/end", {}), row("terminal.gone"));

    // B14: the project, environment, MCP, tool and profile refusals (Refusals PR 3): the fixture's S49 to S54.
    same(await s.ask(s.member, "POST", "/projects/rename", { from: "a", to: "a" }), row("project.sameName"));
    same(await s.ask(s.member, "PUT", `/threads/${thread}/classification`, { project: "x".repeat(81) }), row("project.nameTooLong"));
    same(await s.ask(s.member, "PUT", `/threads/${thread}/classification`, { tags: ["a", "b", "c", "d"] }), row("project.tooManyTags"));
    same(await s.ask(s.owner, "PUT", "/agent-env", { env: { "A-B": "x" } }), row("env.badName"));
    same(await s.ask(s.member, "PUT", "/mcp-servers", { servers: {} }), row("mcp.managersOnly"));
    same(await s.ask(s.member, "PUT", "/tools/access", { access: "off" }), row("tool.managersOnly"));
    // (Pion's own words: the Node answer is `tr(station.context.managersOnly)`)
    coded(await s.ask(s.member, "PUT", "/profiles/cc", { enabled: false }), 403, "only the workspace's owners and admins can enable or disable a profile", "station.refused.profile.managersOnly");
    // Real PUT /connects/:id through connects_door.pion preserves profile.noModelEnabled errorCode.
    const disableAll = await s.ask(s.owner, "PUT", "/profiles/cc", { modelPolicy: "allowlist", allowedModels: [] });
    assert.equal(disableAll.status, 200, disableAll.text);
    coded(await s.ask(s.owner, "PUT", "/connects/sl-refusal", { bind: { runtime: "claude" } }), 400, "no profile has any model enabled for Claude Code", "station.refused.profile.noModelEnabled", { runtime: "Claude Code" });

    // B15 (Refusals PR 4): the chat routes' tier A refusals as JSON (S55 to S60, S3), the Git email line (S61), the
    // diagnostics switch (S62), the pinned folders' limit (S47) and a settings change to a runtime with no model on.
    // (`disableAll` above left no profile a model: the chats here are made before it, the archived one last)
    same(await s.ask(s.member, "POST", `/threads/${thread}/messages`, { text: "" }), row("message.empty"));
    same(await s.ask(s.member, "POST", `/threads/${thread}/messages`, { text: "x", attachments: [{ path: "/nowhere/ghost.txt" }] }), row("message.notUploaded"));
    same(await s.ask(s.member, "PUT", `/threads/${thread}/read`, { n: "x" }), row("read.badN"));
    same(await s.ask(s.member, "PUT", `/threads/${thread}/closed-card`, { n: 0, option: "x" }), row("card.badN"));
    same(await s.ask(s.member, "PUT", `/threads/${thread}/closed-card`, { n: 1 }), row("card.badOption"));
    const card409 = await s.ask(s.member, "PUT", `/threads/${thread}/closed-card`, { n: 1, option: "x" });
    seen.push(card409.text);
    assert.equal(card409.status, 409, card409.text);
    assert.deepEqual(card409.json?.errorCode, { key: "station.admin.waitChanged" }, card409.text);
    same(await s.ask(s.member, "PUT", "/git-identities", { gitEmail: `${"a".repeat(253)}@b.c` }), row("git.emailLine"));
    // Non-ASCII gitEmail: 86 CJK chars = 258 UTF-8 bytes, 86 UTF-16 code units -> badEmail (not emailLine).
    const cjkEmail = `${"测".repeat(86)}@x`;
    coded(
      await s.ask(s.member, "PUT", "/git-identities", { gitEmail: cjkEmail }),
      400,
      `invalid gitEmail: ${cjkEmail}`,
      "station.refused.git.badEmail",
      { email: cjkEmail },
    );
    same(await s.ask(s.member, "PUT", "/diagnostics/settings", { logs: false }), row("diagnostics.managersOnly"));
    // S3: a part of a file gone before its open is 404 here, as a file is (S2).
    same(await s.ask(s.member, "GET", `/sessions/${encKey}/parts?name=gone.txt`), row("parts.vanished"));
    // S47: a 33rd pinned folder (the limit Node has; Pion's own words and member order).
    same(await s.ask(s.owner, "PUT", "/drive/roots", { roots: Array.from({ length: 33 }, (_, i) => join(s.a.data, `root${i}`)) }), row("drive.tooManyRoots"));
    // (a list of 32 is no refusal of the limit)
    const most = await s.ask(s.owner, "PUT", "/drive/roots", { roots: Array.from({ length: 32 }, (_, i) => join(s.a.data, `root${i}`)) });
    seen.push(most.text);
    assert.notEqual(most.json, null, most.text);
    assert.notEqual(most.json?.errorCode?.key, "station.refused.drive.tooManyRoots", most.text);
    // B15: a session moved to a runtime whose only profile has every model off refuses with `profile.noModelEnabled`
    // (both unpinned and with an explicit profile).
    coded(
      await s.ask(s.member, "POST", `/sessions/${piKey}/settings`, { runtime: "claude" }),
      400,
      "no profile has any model enabled; enable a model on a profile first",
      "station.refused.profile.noModelEnabled",
      { runtime: "Claude Code" },
    );
    coded(
      await s.ask(s.member, "POST", `/sessions/${piKey}/settings`, { runtime: "claude", profile: "cc" }),
      400,
      "no profile has any model enabled; enable a model on a profile first",
      "station.refused.profile.noModelEnabled",
      { runtime: "Claude Code" },
    );
    // (any other words of a settings change stay without a code)
    const unknownRuntime = await s.ask(s.member, "POST", `/sessions/${piKey}/settings`, { runtime: "nope" });
    seen.push(unknownRuntime.text);
    assert.equal(unknownRuntime.json?.errorCode, undefined, unknownRuntime.text);
    // S57: a chat archived by hand is 409 here (Node 500) with the code of `station.chat.archived`.
    const archived = await s.ask(s.member, "POST", `/sessions/${encKey}/archive`);
    assert.equal(archived.status, 200, archived.text);
    same(await s.ask(s.member, "POST", `/threads/${thread}/messages`, { text: "hello" }), row("message.archived"));

    // B8: no body of any answer says `"errorCode":null`.
    assert.ok(seen.length >= 30, `${seen.length} bodies seen`);
    for (const text of seen) assert.ok(!text.includes('"errorCode":null') && !text.includes('"errorCode": null'), text);
  } finally {
    await s.close();
  }
  // S13 exact fixture check + noProfileLent across en/zh on a station with no claude profile (and a borrowed-only codex profile).
  const sNoClaude = await bootStation([
    { id: "cx", name: "lent@x", runtime: "codex", home: "homes/cx", access: { kind: "openai-api", key: "sk-openai-fixture-key" }, share: { borrowed: true, host: "st-other", workspaces: ["w1"] } },
  ]);
  try {
    same(await sNoClaude.ask(sNoClaude.member, "POST", "/sessions", { runtime: "claude" }), row("noProfile"));
    for (const lang of ["en", "zh"] as const) {
      const noLent = await sNoClaude.ask(sNoClaude.joined, "POST", "/sessions", { runtime: "codex" }, { "stillfail-lang": lang });
      assert.equal(noLent.status, 400, noLent.text);
      assert.deepEqual(noLent.json.errorCode, { key: "station.session.noProfileLent", args: { runtime: "Codex", profiles: "lent@x" } });
      assert.ok(noLent.json.error.includes("lent@x"), `${lang}: ${noLent.text}`);
    }
  } finally {
    await sNoClaude.close();
  }
});
