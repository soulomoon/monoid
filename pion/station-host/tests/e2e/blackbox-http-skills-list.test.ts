// Black-box HTTP member-door parity tests (Batch 7G): skills-list.test.ts
// (GET /skills runtime switching, Antigravity builtins/plugins/frontmatter flags, workspace & project-memory
// filtering, and GET /sessions/:key/skills session-local discovery + 404 unknown session)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

function writeSkill(root: string, dirName: string, content: string) {
  const dir = join(root, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), content);
}

test("blackbox HTTP: GET /skills and GET /sessions/:key/skills list runtime, plugin, workspace, and session-local skills", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
      { id: "agy", name: "Antigravity", runtime: "agy", home: "homes/agy", access: { kind: "subscription" }, models: ["gemini-4-neon"] },
    ],
  });

  // Populate Antigravity profile builtins, config skills, enabled & disabled plugins.
  // geminiDir(home) resolves to <home>/agy/.gemini.
  const agyGemini = join(a.data, "homes", "agy", "agy", ".gemini");
  writeSkill(
    join(agyGemini, "antigravity-cli", "builtin", "skills"),
    "native_swarm",
    "---\nname: swarm\ndescription: >-\n  Coordinate parallel swarm workers\ndisable-model-invocation: true\n---\n# Swarm\n",
  );
  writeSkill(
    join(agyGemini, "antigravity-cli", "builtin", "skills"),
    "swarm_monitor",
    "---\nname: swarm_monitor\ndescription: Internal monitor\ndisable-slash-command: true\n---\n",
  );
  writeSkill(
    join(agyGemini, "config", "skills"),
    "my-agy-skill",
    "---\nname: my-agy-skill\ndescription: Custom Antigravity skill\n---\n",
  );
  mkdirSync(join(agyGemini, "config"), { recursive: true });
  writeFileSync(
    join(agyGemini, "config", "config.json"),
    JSON.stringify({ plugins: { "disabled-plug": { enabled: false }, "enabled-plug": { enabled: true } } }),
  );
  writeSkill(join(agyGemini, "config", "plugins", "enabled-plug", "skills"), "plug-skill", "---\nname: plug-skill\ndescription: From enabled plugin\n---\n");
  writeSkill(join(agyGemini, "config", "plugins", "disabled-plug", "skills"), "hidden-plug-skill", "---\nname: hidden-plug-skill\ndescription: From disabled plugin\n---\n");

  // Populate workspace skills (normal team skill + project memory skill).
  const wsSkills = join(a.data, "agent", "skills");
  writeSkill(wsSkills, "team-deploy", "---\nname: team-deploy\ndescription: Deploy team staging\n---\n");
  writeSkill(wsSkills, "monoid-mem", "---\nname: monoid-mem\ndescription: 项目记忆：monoid 仓库构建与测试\n---\n");

  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    assert.ok(owner.helloReply.ok);

    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. GET /skills?runtime=agy&profile=agy
    const agyRes = await ask("GET", "/skills?runtime=agy&profile=agy");
    assert.equal(agyRes.status, 200, agyRes.text);
    assert.equal(agyRes.json.runtime, "agy");
    const agyByName = new Map<string, any>((agyRes.json.skills as any[]).map((s) => [s.name, s]));
    assert.equal(agyByName.get("swarm")?.description, "Coordinate parallel swarm workers");
    assert.ok(agyByName.has("my-agy-skill"), `missing my-agy-skill in ${agyRes.text}`);
    assert.ok(agyByName.has("plug-skill"), `missing plug-skill in ${agyRes.text}`);
    assert.ok(agyByName.has("team-deploy"), `missing team-deploy in ${agyRes.text}`);
    assert.equal(agyByName.has("swarm_monitor"), false, "disable-slash-command: true must be excluded");
    assert.equal(agyByName.has("hidden-plug-skill"), false, "disabled plugin skill must be excluded");
    assert.equal(agyByName.get("monoid-mem")?.source, "project", "project memory skill must have source=project");
    // Priority ordering: agent before workspace before project.
    const idx = (name: string) => (agyRes.json.skills as any[]).findIndex((s) => s.name === name);
    assert.ok(idx("swarm") < idx("team-deploy"), `expected swarm before team-deploy: ${agyRes.text}`);
    assert.ok(idx("team-deploy") < idx("monoid-mem"), `expected team-deploy before monoid-mem: ${agyRes.text}`);

    // 2. GET /skills?runtime=claude&profile=cc switches runtime and excludes agy-only skills.
    const ccRes = await ask("GET", "/skills?runtime=claude&profile=cc");
    assert.equal(ccRes.status, 200, ccRes.text);
    assert.equal(ccRes.json.runtime, "claude");
    const ccNames = new Set((ccRes.json.skills as any[]).map((s) => s.name));
    assert.ok(ccNames.has("team-deploy"), ccRes.text);
    assert.equal(ccNames.has("my-agy-skill"), false, "agy profile skill must not leak to claude runtime");

    // 3. GET /sessions/:key/skills includes session-local skills; unknown session returns 404.
    const made = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", title: "SkillsSessionTest" });
    assert.equal(made.status, 200, made.text);
    const key = made.json.key as string;
    const sessionDir = join(a.data, "sessions", "chat", key.replace(/^chat:/, ""), "workspace");
    writeSkill(join(sessionDir, ".claude", "skills"), "local-only", "---\nname: local-only\ndescription: Session local skill\n---\n");

    const sessSkills = await ask("GET", `/sessions/${encodeURIComponent(key)}/skills`);
    assert.equal(sessSkills.status, 200, sessSkills.text);
    const sessNames = new Set((sessSkills.json.skills as any[]).map((s) => s.name));
    assert.ok(sessNames.has("team-deploy"), sessSkills.text);
    assert.ok(sessNames.has("local-only"), `expected session-local skill in ${sessSkills.text}`);

    const unknown = await ask("GET", "/sessions/chat%3Anosuchsession/skills");
    assert.equal(unknown.status, 404, unknown.text);
  } finally {
    await ep.close();
    await station.stop();
  }
});
