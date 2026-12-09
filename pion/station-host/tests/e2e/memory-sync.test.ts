// The agents' memory kept level between two hosts of one workspace (share/memory.ts; station/test/memory-sync.test.ts,
// memory-edit.test.ts and memory-follow.test.ts's cases on real processes): an edit of MEMORY.md or a team skill on one
// reaches the other over the mesh (`memory.get`, `memory.blobs`, `memory.put`), two edits made beside each other are
// merged alike on both, a person's edit from a page (`PUT /memory`) is refused when the file changed since it was read
// and goes everywhere when it was not, and `GET /memory` and `GET /skills` read it. Under scripts/native.ts run (mesh
// runner), as ways-told.test.ts.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { adminCall, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { binOf, fresh, given, http, launch, plane, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const json = (o: unknown) => Buffer.from(JSON.stringify(o));
const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null);

test("the memory kept level between two stations: edits, merges, a person's edit, the pages' reads", { skip, timeout: 90_000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const [a, b] = [stationDir({ language: "en" }), stationDir({ language: "en" })];
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }, { id: b.id, name: "b", ips: [] as string[] }];
  const placeOf = (st: string) => ({ workspace: "w1", workspace_name: "Team", name: st === a.id ? "a" : "b", peers, grant_keys: grantKeys });
  const p = await plane(placeOf);
  for (const s of [a, b]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    writeFileSync(join(s.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: s.id, relay_url: "", relay_urls: [], revocations: [], ...placeOf(s.id) }));
    mkdirSync(join(s.data, "agent", "skills"), { recursive: true });
  }
  // (what each had before the memory was shared: its first look takes it as of when it was last changed)
  writeFileSync(join(a.data, "agent", "MEMORY.md"), "# Team\n\n- from a\n");
  mkdirSync(join(a.data, "agent", "skills", "deploy"), { recursive: true });
  writeFileSync(join(a.data, "agent", "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: How to deploy\n---\n\nRun make deploy.\n");
  // (a file only its owner reads stays on its machine)
  writeFileSync(join(a.data, "agent", "skills", "deploy", "key.pem"), "secret");
  chmodSync(join(a.data, "agent", "skills", "deploy", "key.pem"), 0o600);
  const env = (name: string) => ({ PATH: binOf(`${name}-reply`), FAKE_OUT: fresh("out"), FAKE_STATION: name, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_PARTS_DOOR: "1" });
  const [sa, sb] = [await launch(a.data, a.app, env("a")), await launch(b.data, b.app, env("b"))];
  const detail = () => `A ${sa.err()}\nB ${sb.err()}`;
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const device = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const [pa, pb] = [await given("A's mesh", () => sa.meshPort(), detail), await given("B's mesh", () => sb.meshPort(), detail)];
    peers[0]!.ips = [`127.0.0.1:${pa}`];
    peers[1]!.ips = [`127.0.0.1:${pb}`];
    p.push();
    for (const s of [a, b]) await given("its peer's address", () => readJson(join(s.data, "mesh", "cloud.json"))?.peers?.every((x: any) => x.ips.length === 1), detail);

    // 1. A's memory and skill reach B (its private file stays on A).
    const bMemory = join(b.data, "agent", "MEMORY.md");
    await given("A's MEMORY.md on B", () => read(bMemory)?.includes("- from a"), detail, 30_000);
    await given("A's skill on B", () => read(join(b.data, "agent", "skills", "deploy", "SKILL.md"))?.includes("Run make deploy."), detail);
    assert.equal(existsSync(join(b.data, "agent", "skills", "deploy", "key.pem")), false, "a private file stays on its machine");
    // (its record kept beside the files it wrote: by A)
    await given("B's record of A's MEMORY.md", () => readJson(join(b.data, "share", "memory", "w1.json"))?.files?.["MEMORY.md"]?.by === a.id, detail);

    // 2. An edit on B (watched, settled) reaches A.
    writeFileSync(bMemory, "# Team\n\n- from a\n- from b\n");
    await given("B's edit on A", () => read(join(a.data, "agent", "MEMORY.md"))?.includes("- from b"), detail, 30_000);

    // (the parts' door: what is kept of the workspace, a peer's `memory.get` answered, every workspace brought level)
    const keptB = await given("B's records of both edits", async () => {
      const r = await http(sb.door, "/parts/ask/memory.kept", { body: { workspace: "w1" } });
      return r.status === 200 && r.json?.files?.["MEMORY.md"]?.by === b.id ? r : null;
    }, detail);
    assert.equal(keptB.json.files["skills/deploy/SKILL.md"].by, a.id, keptB.text);
    assert.equal((await http(sb.door, "/parts/ask/memory.kept", { body: { workspace: "w-none" } })).text, "null");
    const got = await http(sb.door, "/parts/peer/memory.get", { body: { method: "memory.get", workspace: "w1" } });
    assert.equal(got.status, 200, got.text);
    assert.ok(typeof got.json.files["MEMORY.md"]?.hash === "string", got.text);
    const refused = await http(sb.door, "/parts/peer/memory.get", { body: { method: "memory.get", workspace: "w9" } });
    assert.deepEqual([refused.status, refused.json], [400, { error: "not a workspace of this station's" }]);
    assert.deepEqual((await http(sb.door, "/parts/ask/memory.level", { body: {} })).json, { ok: true });

    // 3. A person's edit from a page: refused when the file changed since it was read, written and shared otherwise.
    const toA = (await openAdminConn(device, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", device.id()))).conn;
    const page = async (conn: Connection) => {
      const r = await adminCall(conn, "GET", "/memory");
      assert.equal(r.status, 200, r.body);
      return JSON.parse(r.body);
    };
    const shown = await page(toA);
    assert.ok(JSON.stringify(shown).includes("- from b"), JSON.stringify(shown).slice(0, 400));
    const now = readFileSync(join(a.data, "agent", "MEMORY.md"), "utf8");
    const stale = await adminCall(toA, "PUT", "/memory", { "content-type": "application/json" }, json({ path: "MEMORY.md", text: "# overwritten\n", baseHash: sha("# something else\n") }));
    assert.equal(stale.status, 409, stale.body);
    assert.deepEqual(JSON.parse(stale.body), { error: "the file changed since it was read", errorCode: { key: "station.refused.memory.changed" } });
    const bad = await adminCall(toA, "PUT", "/memory", { "content-type": "application/json" }, json({ path: "skills/stillfail-chats/SKILL.md", text: "x" }));
    assert.equal(bad.status, 400, bad.body);
    const missing = await adminCall(toA, "PUT", "/memory", { "content-type": "application/json" }, json({ path: "skills/nope/SKILL.md", text: "x" }));
    assert.equal(missing.status, 404, missing.body);
    const text = now + "- from a page\n";
    const put = await adminCall(toA, "PUT", "/memory", { "content-type": "application/json" }, json({ path: "MEMORY.md", text, baseHash: sha(now) }));
    assert.equal(put.status, 200, put.body);
    assert.deepEqual(JSON.parse(put.body), { ok: true, hash: sha(text), size: Buffer.byteLength(text) });
    await given("the page's edit on B", () => read(bMemory)?.includes("- from a page"), detail, 30_000);

    // 4. Two edits made beside each other: merged, the same on both.
    const base = readFileSync(bMemory, "utf8");
    writeFileSync(join(a.data, "agent", "MEMORY.md"), base.replace("# Team\n", "# Team\n\nA's line\n"));
    writeFileSync(bMemory, base + "B's line\n");
    await given("merged alike", () => {
      const [x, y] = [read(join(a.data, "agent", "MEMORY.md")), read(bMemory)];
      return x !== null && x === y && x.includes("A's line") && x.includes("B's line") ? x : null;
    }, detail, 40_000);

    // 5. The projects' notes (PROJECTS.jsonl) changed on A: B's devices told `projects` once B has them.
    const toB = (await openAdminConn(device, b.id, `127.0.0.1:${pb}`, signMemberJwt("w1", device.id()))).conn;
    const stream = await toB.openBi();
    await writeLine(stream, { method: "GET", path: "/admin/api/events", headers: {} });
    await stream.finish();
    const reader = new LineReader(stream);
    assert.equal((await reader.line()).status, 200);
    const told = { text: "" };
    void (async () => { for (;;) { const c = await reader.chunk().catch(() => null); if (c === null) return; told.text += c.toString("utf8"); } })();
    writeFileSync(join(a.data, "agent", "PROJECTS.jsonl"), JSON.stringify({ name: "app", note: "the app" }) + "\n");
    await given("B's devices told the projects changed", () => /event: projects\ndata: \{"workspace":"w1"\}\n/.test(told.text), () => `${told.text.slice(-600)}\n${detail()}`, 30_000);

    // 6. A skill's directory removed and made again under its name: an edit in the new one still reaches B.
    const deployA = join(a.data, "agent", "skills", "deploy");
    rmSync(deployA, { recursive: true, force: true });
    await given("the skill's removal on B", () => !existsSync(join(b.data, "agent", "skills", "deploy", "SKILL.md")), detail, 30_000);
    mkdirSync(deployA, { recursive: true });
    writeFileSync(join(deployA, "SKILL.md"), "---\nname: deploy\ndescription: How to deploy\n---\n\nRun make deploy v2.\n");
    await given("the skill made again on B", () => read(join(b.data, "agent", "skills", "deploy", "SKILL.md"))?.includes("v2"), detail, 30_000);
    writeFileSync(join(deployA, "SKILL.md"), "---\nname: deploy\ndescription: How to deploy\n---\n\nRun make deploy v3.\n");
    await given("an edit in the directory made again on B", () => read(join(b.data, "agent", "skills", "deploy", "SKILL.md"))?.includes("v3"), detail, 30_000);

    // 7. A new chat's skills, and a preset's (its folders' own skills).
    const folder = fresh("preset");
    mkdirSync(join(folder, ".claude", "skills", "lint"), { recursive: true });
    writeFileSync(join(folder, ".claude", "skills", "lint", "SKILL.md"), "---\nname: lint\ndescription: How to lint\n---\n\nRun make lint.\n");
    writeFileSync(join(a.data, "agent", "presets.json"), JSON.stringify({ presets: [{ id: "p1", name: "Web", dirs: [{ path: folder }] }] }));
    const withPreset = await adminCall(toA, "GET", "/skills?runtime=claude&preset=p1");
    assert.equal(withPreset.status, 200, withPreset.body);
    assert.ok(JSON.parse(withPreset.body).skills.some((s: any) => s.name === "lint"), withPreset.body);
    assert.ok(!JSON.parse((await adminCall(toA, "GET", "/skills?runtime=claude")).body).skills.some((s: any) => s.name === "lint"), "a preset's skills only with it");
    const skills = await adminCall(toA, "GET", "/skills?runtime=claude");
    assert.equal(skills.status, 200, skills.body);
    const listed = JSON.parse(skills.body);
    assert.equal(listed.runtime, "claude");
    assert.ok(listed.skills.some((s: any) => s.name === "deploy" && s.description === "How to deploy"), skills.body);
  } finally {
    await device.close();
    await sa.stop();
    await sb.stop();
  }
});
