// Black-box HTTP member-door parity tests for settings, diagnostics, agent-env and updates routes
// against the compiled `stillfail-station-pion` binary.
// Full coverage: station/test/context-settings.test.ts
// Partial HTTP route coverage: network-settings, agent-env, log-export, updates-routes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

async function bootSingleStation(extraConfig: Record<string, unknown> = {}) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "zh",
    unrelated: true,
    telemetry: { errors: true },
    network: { other: 1 },
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
    ...extraConfig,
  });
  writeFileSync(join(a.app, "BUILD"), "1300");
  writeFileSync(join(a.app, "CHANNEL"), "beta");
  symlinkSync(a.app, join(a.data, "app"));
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
  const eps = [await bound(), await bound(), await bound()];
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  const at = `127.0.0.1:${port}`;
  const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "user-lin", email: "lin@example.com" }));
  const admin = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "admin", { sub: "user-ana", email: "ana@example.com" }));
  const member = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "member", { sub: "user-kai", email: "kai@example.com" }));
  assert.ok(owner.helloReply.ok && admin.helloReply.ok && member.helloReply.ok);

  const ask = async (c: typeof owner, method: string, path: string, body?: unknown, lang = "zh") => {
    const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const r = await adminRaw(
      c.conn,
      method,
      path,
      { "content-type": "application/json", "stillfail-lang": lang, ...(bytes ? { "content-length": String(bytes.length) } : {}) },
      bytes,
    );
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, text, json };
  };
  const config = () => JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
  const close = async () => {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  };
  return { a, owner, admin, member, ask, config, close };
}

test("blackbox HTTP: context-settings (PUT /context/settings RBAC, validation, config persistence)", { skip, timeout: 60000 }, async () => {
  const s = await bootSingleStation();
  try {
    assert.equal((await s.ask(s.member, "PUT", "/context/settings", { afreshAbove: 2 })).status, 403);
    for (const bad of [-1, "2", null]) {
      assert.equal((await s.ask(s.admin, "PUT", "/context/settings", { afreshAbove: bad })).status, 400, `bad afreshAbove=${JSON.stringify(bad)}`);
    }
    assert.equal((await s.ask(s.admin, "PUT", "/context/settings", {})).status, 400, "empty body rejected");
    assert.equal((await s.ask(s.admin, "PUT", "/context/settings", { afreshWhenCold: true })).status, 200);
    assert.equal((await s.ask(s.admin, "PUT", "/context/settings", { afreshAbove: 2.5 })).status, 200);
    assert.equal(s.config().afreshWhenCold, true);
    assert.equal(s.config().afreshAbove, 2.5);
    assert.equal((await s.ask(s.admin, "PUT", "/context/settings", { afreshWhenCold: false })).status, 200);
    assert.equal(s.config().afreshWhenCold, undefined);
    assert.equal(s.config().afreshAbove, 2.5);
    assert.equal((await s.ask(s.admin, "PUT", "/context/settings", { afreshAbove: 0 })).status, 200);
    assert.equal(s.config().afreshAbove, 0);
    assert.equal((await s.ask(s.admin, "PUT", "/context/settings", { afreshAbove: 1 })).status, 200);
    assert.equal(s.config().afreshAbove, undefined, "default threshold 1 is omitted from config.json");
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: network-settings (PUT /network/settings & POST /station/restart)", { skip, timeout: 60000 }, async () => {
  const s = await bootSingleStation();
  try {
    assert.equal((await s.ask(s.member, "PUT", "/network/settings", { congestion: "cubic" })).status, 403);
    for (const bad of ["reno", null, 3]) {
      assert.equal((await s.ask(s.owner, "PUT", "/network/settings", { congestion: bad })).status, 400, `bad congestion=${JSON.stringify(bad)}`);
    }
    for (const bad of [{ relayUdp: true }, {}]) {
      assert.equal((await s.ask(s.owner, "PUT", "/network/settings", bad)).status, 400, `bad body=${JSON.stringify(bad)}`);
    }
    for (const choice of ["cubic", "bbr"]) {
      assert.equal((await s.ask(s.admin, "PUT", "/network/settings", { congestion: choice })).status, 200);
      const cfg = s.config();
      assert.equal(cfg.network.congestion, choice);
      assert.equal(cfg.network.other, 1);
      assert.equal(cfg.unrelated, true);
    }
    // POST /station/restart with launcher control fd: member 403, owner 202.
    assert.equal((await s.ask(s.member, "POST", "/station/restart")).status, 403);
    assert.equal((await s.ask(s.owner, "POST", "/station/restart")).status, 202);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: agent-env (PUT /agent-env RBAC, masking, null delete, validation)", { skip, timeout: 60000 }, async () => {
  const s = await bootSingleStation();
  try {
    assert.equal((await s.ask(s.member, "PUT", "/agent-env", { env: { HTTPS_PROXY: "http://127.0.0.1:7890" } })).status, 403);
    assert.equal((await s.ask(s.admin, "PUT", "/agent-env", { env: { "BAD=KEY": "1" } })).status, 400);
    assert.equal((await s.ask(s.admin, "PUT", "/agent-env", { env: { FOO: "line1\nline2" } })).status, 400);
    const put = await s.ask(s.admin, "PUT", "/agent-env", {
      env: { HTTPS_PROXY: "http://127.0.0.1:7890", API_TOKEN: "secret-value-123456" },
    });
    assert.equal(put.status, 200, put.text);
    assert.equal(s.config().agentEnv.HTTPS_PROXY, "http://127.0.0.1:7890");
    assert.equal(s.config().agentEnv.API_TOKEN, "secret-value-123456");
    // Unmentioned key stays; null removes a key.
    const del = await s.ask(s.owner, "PUT", "/agent-env", { env: { API_TOKEN: null } });
    assert.equal(del.status, 200, del.text);
    assert.equal(s.config().agentEnv.HTTPS_PROXY, "http://127.0.0.1:7890");
    assert.equal(s.config().agentEnv.API_TOKEN, undefined);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: log-export diagnostics settings (PUT /diagnostics/settings)", { skip, timeout: 60000 }, async () => {
  const s = await bootSingleStation();
  try {
    assert.equal((await s.ask(s.member, "PUT", "/diagnostics/settings", { logs: false })).status, 403);
    assert.equal((await s.ask(s.owner, "PUT", "/diagnostics/settings", { logs: "no" })).status, 400);
    assert.equal((await s.ask(s.admin, "PUT", "/diagnostics/settings", { logs: false })).status, 200);
    assert.deepEqual(s.config().telemetry, { errors: true, logs: false });
    assert.equal((await s.ask(s.owner, "PUT", "/diagnostics/settings", { logs: true })).status, 200);
    assert.deepEqual(s.config().telemetry, { errors: true });
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: updates-routes (POST /updates/check, /updates/channel, /updates/auto, /updates)", { skip, timeout: 60000 }, async () => {
  const s = await bootSingleStation();
  try {
    assert.equal((await s.ask(s.member, "POST", "/updates/check")).status, 403);
    assert.equal((await s.ask(s.member, "POST", "/updates/channel", { channel: "stable" })).status, 403);
    assert.equal((await s.ask(s.admin, "POST", "/updates/channel", { channel: "nightly" })).status, 400);
    assert.equal((await s.ask(s.admin, "POST", "/updates/channel", "{")).status, 400);
    const ch = await s.ask(s.admin, "POST", "/updates/channel", { channel: "stable" });
    assert.equal(ch.status, 200, ch.text);
    assert.equal(s.config().updateChannel, "stable");

    assert.equal((await s.ask(s.member, "POST", "/updates/auto", { on: true })).status, 403);
    assert.equal((await s.ask(s.admin, "POST", "/updates/auto", { on: "yes" })).status, 400);
    const on = await s.ask(s.admin, "POST", "/updates/auto", { on: true });
    assert.equal(on.status, 200, on.text);
    assert.equal(s.config().autoUpdate, true);
    const off = await s.ask(s.admin, "POST", "/updates/auto", { on: false });
    assert.equal(off.status, 200, off.text);
    assert.equal(s.config().autoUpdate, false);

    assert.equal((await s.ask(s.admin, "POST", "/updates", { id: "nope" })).status, 400);
    assert.equal((await s.ask(s.member, "POST", "/updates", { id: "codex", repair: true })).status, 403);
  } finally {
    await s.close();
  }
});
