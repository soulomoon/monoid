import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { checkConfig } from "../src/accounts/check.ts";
import { isHomeManager } from "../src/accounts/index.ts";
import { GenericAcpDriver, acpCatalog, acpUsage } from "../src/agents/generic-acp.ts";
import { acpSessionId, acpSessions, acpSpecDigest, parseAcpSessionId, rawAcpSessionId } from "../src/agents/generic-acp-id.ts";
import { acpEnvValid, acpSpec } from "../src/agents/generic-acp-profile.ts";
import type { OpenOptions, Profile, RuntimeEvent } from "../src/agents/runtime.ts";
import { portable, shareRefusal } from "../src/share/index.ts";

const local = "00112233-4455-4677-8899-aabbccddeeff";
const fake = fileURLToPath(new URL("./fake/generic-acp.mjs", import.meta.url));
const frames = async (file: string) => (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line));

test("ACP composite IDs preserve opaque IDs and reject noncanonical or unbound components", () => {
  const prefix = `acp1:${local}:acp-a:`;
  for (const [raw, encoded] of [["1", "MQ"], ["a:/../b", "YTovLi4vYg"], ["你好", "5L2g5aW9"]]) {
    assert.equal(acpSessionId(local, "acp-a", raw!), prefix + "b64:" + encoded);
    assert.equal(parseAcpSessionId(prefix + "b64:" + encoded)?.raw, raw);
  }
  assert.match(acpSessionId(local, "acp-a", "a".repeat(257)), /:sha256:[0-9a-f]{64}$/);
  assert.equal(acpSpecDigest({ command: "~/é-acp", args: ["model/vendor", 'quote"backslash\\', "line\n\t"] }), "bf00e1f82bfd67f9e8601d87c003b780a2999e6b045dcb0b3f267c1e816d92bb");
  assert.equal(acpSpecDigest({ command: "~/é-acp", args: ["model/vendor", 'quote"backslash\\', "line\n\t"] }, { B: "2", A: "1" }), "02d1a3ee57984aff5a615c6a2c45adef0526b71b1975f498554f8035a2674c14");
  assert.notEqual(acpSpecDigest({ command: "acp", args: [] }, { API_TOKEN: "a" }), acpSpecDigest({ command: "acp", args: [] }, { API_TOKEN: "b" }));
  for (const tail of ["b64:MQ=", "b64:MR", "b64:__8", "b64:../1", "sha256:wrong"]) assert.equal(parseAcpSessionId(prefix + tail), null);
});

test("ACP profile IDs agree in config and transcript identity", () => {
  const profile = { id: "VF_Local.1", runtime: "acp", home: "homes/VF_Local.1", access: { kind: "env" }, acp: { command: "harness" } };
  for (const id of [profile.id, "A".repeat(128)]) {
    const wire = `acp1:${local}:${id}:b64:MQ`;
    assert.equal(acpSessionId(local, id, "1"), wire);
    assert.deepEqual(parseAcpSessionId(wire), { uuid: local, profile: id, raw: "1", digest: null });
    assert.doesNotThrow(() => checkConfig({ profiles: [{ ...profile, id }] }, ""));
  }
  for (const id of ["", ".", "..", "a:b", "a/b", "a\\b", "a\n", "é", "A".repeat(129)]) {
    assert.throws(() => acpSessionId(local, id, "1"), /invalid ACP session identity/);
    assert.equal(parseAcpSessionId(`acp1:${local}:${id}:b64:MQ`), null);
    assert.throws(() => checkConfig({ profiles: [{ ...profile, id }] }, ""), /invalid ACP profile id/);
  }
});

test("ACP profile gates and usage accept empty catalogs, forbid inherited injection variables and keep cache counts", () => {
  const viewer = { workspace: "home", sub: "", email: "", name: "", device: "", role: "admin", home: true };
  assert.equal(isHomeManager(viewer, "home"), true);
  for (const denied of [{ ...viewer, workspace: "joined" }, { ...viewer, home: false }, { ...viewer, role: "member" }]) {
    assert.equal(isHomeManager(denied, "home"), false);
  }
  assert.deepEqual(acpSpec({ command: " harness " }), { command: "harness", args: [] });
  for (const command of ["", "x\r", "x\ny", "a\0b", "relative/run", "a".repeat(1025)]) assert.equal(acpSpec({ command }), null);
  const command = "é".repeat(512);
  const args = ["x".repeat(998)];
  assert.ok(acpSpec({ command, args }), "serialized JSON <= 2048 UTF-8 bytes");
  assert.equal(acpSpec({ command, args: ["x".repeat(999)] }), null, "serialized JSON exceeds 2048 UTF-8 bytes");
  assert.equal(acpSpec({ command: "acp", args: ['"'.repeat(1024)] }), null, "JSON escape expansion exceeds 2048 bytes");
  assert.equal(acpSpec({ command: command + "z" }), null);
  assert.equal(acpSpec({ command: "acp", args: [command + "z"] }), null);
  assert.equal(acpSpec({ command: "acp", args: Array(33).fill("") }), null);
  for (const key of ["LD_PRELOAD", "node_options", "Node_Debug", "STILLFAIL_MCP_TOKEN", "DyLd_insert_libraries", "BASH_ENV", "LD_LIBRARY_PATH", "ENV", "IFS"]) {
    assert.equal(acpEnvValid({ [key]: "blocked" }), false);
  }
  assert.equal(acpEnvValid({ API_TOKEN: "local-only", A_B: "accepted" }), true);
  assert.ok(shareRefusal({ runtime: "acp" }));
  assert.throws(() => portable({ runtime: "acp" }));
  assert.deepEqual(acpCatalog({}).models, []);
  assert.deepEqual(acpCatalog({ models: { currentModelId: "same", availableModelIds: ["same", "other"] } }).models, ["same", "other"]);
  assert.deepEqual(acpUsage({ result: { usage: { inputTokens: 3, cachedReadTokens: 9, cacheWriteTokens: 6, outputTokens: 2 } } }), {
    inputTokens: 3, cacheReadTokens: 9, cacheWriteTokens: 6, outputTokens: 2,
  });
});

test("two ACP harnesses with the same opaque ID keep independent sessions through HTTP and stdio MCP", { timeout: 30_000 }, async (t) => {
  const data = await mkdtemp(join(tmpdir(), "acp-live-"));
  const driver = new GenericAcpDriver(data);
  const seen: string[] = [];
  const mcp = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const frame = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(req.headers.authorization, "Bearer ACP-fixture");
    seen.push(frame.params.name);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { content: [] } }));
  });
  mcp.listen(0, "127.0.0.1");
  await once(mcp, "listening");
  t.after(async () => {
    await driver.shutdown();
    mcp.close();
    await rm(data, { recursive: true, force: true });
  });
  const address = mcp.address();
  assert.ok(address && typeof address !== "string");
  const options = async (id: string, mode: string, resume: string, catalog: string): Promise<OpenOptions> => {
    const home = join(data, "homes", id);
    await mkdir(home, { recursive: true });
    const profile: Profile = {
      id, runtime: "acp", home, access: { kind: "env" }, acp: { command: process.execPath, args: [fake, id, "1", mode, resume, catalog] },
      env: { ACP_TEST_DUMP: join(data, id + ".rpc"), ACP_TEST_CALL_TOOLS: "1", ACP_TEST_INITIAL: "probe fixture" },
    };
    return { key: "chat-" + id, profile, cwd: home, instructions: "Station rules", mcpUrl: `http://127.0.0.1:${address.port}/mcp`, mcpToken: "ACP-fixture", route: id };
  };
  const a = await options("acp-a", "http", "load", "empty");
  const b = await options("acp-b", "stdio", "resume", "empty");
  for (const p of [a, b]) assert.deepEqual((await driver.probe(p.profile)).models, []);
  assert.equal((await frames(join(data, "acp-a.rpc")))[0].initial, "probe fixture");
  const ids = new Map<string, string>();
  for (const p of [a, b]) {
    let resolve!: (e: RuntimeEvent) => void;
    const ended = new Promise<RuntimeEvent>((done) => { resolve = done; });
    const session = await driver.open(p, (e) => { if (e.type === "turnEnded") resolve(e); });
    ids.set(p.key, session.id());
    assert.equal(parseAcpSessionId(session.id())?.profile, p.profile.id);
    assert.equal(await rawAcpSessionId(session.id(), p.profile.id, p.profile.home), "1");
    if (p === a) {
      const changed = { ...p, profile: { ...p.profile, acp: { ...p.profile.acp!, command: join(data, "changed-harness") } } };
      await assert.rejects(driver.adopt(changed, null, () => {}), /no longer matches/);
    }
    await session.prompt("one prompt");
    assert.equal((await ended).type, "turnEnded");
    const saved = await frames(join(data, p.profile.id + ".rpc"));
    assert.deepEqual(saved.find((x) => x.id === "permission" && x.result)?.result.outcome, { outcome: "selected", optionId: "once" });
    const actual = saved.findLast((x) => x.method === "session/new");
    assert.equal(actual.params.systemPrompt?.mode, p === a ? "append" : undefined);
    const prompt = saved.findLast((x) => x.method === "session/prompt");
    assert.equal(prompt.params.prompt[0].text.includes("<stillfail-context>"), p === b);
    const localId = parseAcpSessionId(session.id())!.uuid;
    const path = join(acpSessions(p.profile.home), localId + ".jsonl");
    const kept = await frames(path);
    assert.equal(kept[0].id, session.id());
    assert.equal(kept[0].acpSpec, acpSpecDigest(p.profile.acp!, p.profile.env));
    assert.equal((await stat(path)).ino, (await stat(join(data, "transcripts/acp", localId + ".jsonl"))).ino);
    await session.dispose();
  }
  assert.notEqual(ids.get(a.key), ids.get(b.key));
  assert.deepEqual(seen, ["chat_post", "chat_state", "chat_post", "chat_state"]);
  await assert.rejects(driver.open({ ...a, textOnly: true }, () => {}));
  await assert.rejects(driver.open({ ...a, noLocalTools: true }, () => {}));
  const resumed = await driver.open({ ...a, resume: ids.get(a.key)! }, () => {});
  assert.equal(resumed.id(), ids.get(a.key));
  const resumedMethods = (await frames(join(data, "acp-a.rpc"))).map((x) => x.method).filter((m) => m === "session/resume" || m === "session/load");
  assert.deepEqual(resumedMethods, ["session/resume", "session/load"]);
  await resumed.dispose();
  const previous = ids.get(a.key)!;
  const changedTrace = join(data, "changed.rpc");
  const changed = { ...a.profile, acp: { command: a.profile.acp!.command, args: [fake, "new-harness", "2", "http", "resume"] }, env: { ACP_TEST_DUMP: changedTrace } };
  const fresh = await driver.open({ ...a, profile: changed, resume: previous }, () => {});
  assert.notEqual(fresh.id(), previous);
  assert.equal(parseAcpSessionId(fresh.id())?.raw, "2");
  assert.deepEqual((await frames(changedTrace)).filter((x) => x.method?.startsWith("session/")).map((x) => x.method), ["session/new"]);
  assert.ok(await stat(join(acpSessions(a.profile.home), parseAcpSessionId(previous)!.uuid + ".jsonl")));
  await fresh.dispose();
  const envChangedTrace = join(data, "env-changed.rpc");
  const envChanged = { ...a.profile, env: { ...(a.profile.env as Record<string, string>), ACP_TEST_DUMP: envChangedTrace, ENDPOINT_GEN: "v2" } };
  const freshEnv = await driver.open({ ...a, profile: envChanged, resume: previous }, () => {});
  assert.notEqual(freshEnv.id(), previous);
  assert.deepEqual((await frames(envChangedTrace)).filter((x) => x.method?.startsWith("session/")).map((x) => x.method), ["session/new"]);
  await freshEnv.dispose();
  await assert.rejects(rawAcpSessionId(ids.get(b.key)!, a.profile.id, a.profile.home), /does not belong/);
});
