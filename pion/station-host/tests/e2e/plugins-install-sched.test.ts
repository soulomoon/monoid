// Vertical slice 1 between two Pion stations over real loopback iroh with the workspace's hub on: an owner installs
// the real `sched_vn_affinity` build on A through the member door (`POST /plugins/install`, host_plugins
// `install.pion`), it reaches B by `plugin.*`, and B's `POST /scheduling/explain` runs it (its score in the trace,
// the VN station chosen). Refused: a member who is no owner or admin (403), an epoch read before (409), the same copy
// again (409). A module changed by a byte on B's disk is left out and the explain answers as without it (fail-open);
// its traps quarantine it on B alone, and `POST /plugins/clear-quarantine` lifts that with no epoch spent. Under a
// policy in force, B's `POST /scheduling/place` (the placement members' cores ask for a new chat) runs it too: the
// station placed first, once it says it is draining, is left out by the plugin's filter and the chat placed on the
// other; with the module broken on B the placement is the one without the plugin again (the label alone moves nothing). Safe mode's
// signatures (403 with nothing kept, an owner's head signed again at the same epoch) are host_plugins' install_test.
// Then an agent's asks (host_plugins `asks.pion`): a chat's `plugin_install` posts its card and stages the package, any
// member reads the ask, its manifest and its module a piece at a time, an owner installs it by the ask alone (no
// module sent again) and it reaches B; an ask is answered once (410 after), a member decides nothing (403), a reject
// closes its card and removes what it staged, and B serves the installed module by its hash. Each decision closes the
// card by the owner's email, comes as the card's edit (`plugin.outcome`) and is told the asking agent; a withdrawal
// tells no one. The tool is off unless the station is started with STILLFAIL_PLUGIN_INSTALL_TOOL=1 (A is, B is not:
// there it is neither listed nor called). Last, the whole loop as an app answers a card: an agent on A asks for
// the real `kv_counter` build, a device reads the ask, its manifest and its module a piece at a time and checks both
// hashes, installs it by the ask (`{registry, ask, expectedEpoch}`, the grants the manifest asks for), the card is
// closed with its outcome queued, the agent is told, and its tools answer through `/mcp` on A and, once synced, on B.
// Under scripts/native.ts run (mesh runner), as plugins-hub-sync.test.ts.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { binOf, fresh, given, launch, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { hubPlane } from "./plugins-hub-harness.ts";

setupRetireHarness();

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const WS = "w1";
const ID = "monoid.example.sched-vn-affinity";
const repo = (p: string) => new URL(`../../../../${p}`, import.meta.url);
const wasm = readFileSync(repo("pion/sched/packages/sched_plugin/testdata/sched_vn_affinity.wasm"));
const manifest = readFileSync(repo("pion/plugin_sdk/examples/sched_vn_affinity/manifest.json"), "utf8");

const KV_ID = "monoid.example.kv-counter";
const kvWasm = readFileSync(repo("pion/station-host/host_plugins/testdata/kv_counter.wasm"));
const kvManifest = readFileSync(repo("pion/plugin_sdk/examples/kv_counter/manifest.json"), "utf8");

/// An entry as a device outside safe mode makes it, granting what `granted` says.
const entryOf = (id: string, m: string, w: Buffer, tier: string, granted: unknown[], epoch: number) => ({
  id, version: "0.1.0", enabled: true, manifest_json: m, manifest_sha256: sha(m), wasm_sha256: sha(w), wasm_size: w.length,
  tier, granted_caps: JSON.stringify(granted), installed_by: "u-owner", installed_epoch: epoch, approval_sig: null,
});
const schedEntry = (epoch: number) => entryOf(ID, manifest, wasm, "Tier1PureWorkspace", [{ key: "sched.hooks", params: ["filter", "score"] }], epoch);
/// What `plugin_proto::full_grants` makes of kv_counter's manifest: its tools, then its store.
const kvGrants = [...["kv_get", "kv_put", "kv_del", "kv_bump"].map((t) => ({ key: "tool", params: [t] })), { key: "kv", params: ["workspace", "64"] }];

/// The registry at `epoch` with the plugin (installed at `schedAt`) and `more`, as a device outside safe mode makes it
/// (`plugin_registry::canonical_json`: its entries by id).
const registryText = (epoch: number, more: ReturnType<typeof entryOf>[] = [], schedAt = epoch) => JSON.stringify({
  schema: 1, workspace: WS, epoch,
  entries: [...more, schedEntry(schedAt)].sort((x, y) => (x.id < y.id ? -1 : 1)),
  head_sig: null,
});

/// What the plugin's conformance case `vn-connect-affinity-picks-vn` decides, asked of a station.
function explainBody() {
  const v = JSON.parse(readFileSync(repo("pion/sched/vectors/plugin_conformance.json"), "utf8"));
  const c = v.cases.find((x: any) => x.name === "vn-connect-affinity-picks-vn");
  const w = v.worlds[c.world];
  return { policy: w.policy, world: w.world, request: c.request, nowMs: c.nowMs };
}

test("vertical slice 1: an owner's install on A reaches B and B's scheduler runs it; refusals, fail-open and quarantine", { skip, timeout: 120_000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const profile = { id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] };
  const [a, b] = [stationDir({ language: "en", profiles: [profile], connects: [] }), stationDir({ language: "en", profiles: [profile], connects: [] })];
  const [pa, pb] = [{ id: a.id, name: "a", ips: [] as string[] }, { id: b.id, name: "b", ips: [] as string[] }];
  const hub = await hubPlane(WS, (id, hubUrl) => ({
    workspace: WS, workspace_name: "Team", name: id.slice(0, 4), relay_url: "", relay_urls: [], revocations: [],
    peers: [pa, pb], grant_keys: grantKeys, hub: { url: hubUrl, workspaces: [WS] },
  }));
  for (const s of [a, b]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    writeFileSync(join(s.data, "mesh", "cloud.json"), hub.cloud(s.id));
  }
  const env = (n: string) => ({ PATH: binOf(`${n}-reply`), FAKE_OUT: fresh("out"), FAKE_STATION: n, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const [sa, sb] = [await launch(a.data, a.app, { ...env("a"), STILLFAIL_PLUGIN_INSTALL_TOOL: "1" }), await launch(b.data, b.app, env("b"))];
  const detail = () => `hub asks=${JSON.stringify(hub.viaHub)}\nA ${sa.err()}\nB ${sb.err()}`;
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const device = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const ports = [await given("A's mesh", () => sa.meshPort(), detail), await given("B's mesh", () => sb.meshPort(), detail)];
    [pa, pb].forEach((p, i) => (p.ips = [`127.0.0.1:${ports[i]}`]));
    await given("the hub welcomed both", () => hub.hubs.size === 2, detail);
    hub.push(a.id, b.id);
    for (const s of [a, b]) await given("its peers' addresses", () => readJson(join(s.data, "mesh", "cloud.json"))?.peers?.every((x: any) => x.ips.length === 1), detail);
    const held: unknown[] = [];
    const member = async (station: string, port: number, role: string, sub: string) => {
      const ep = await device();
      // (held for the test's length: an endpoint let go of is collected, and its connections dropped with it)
      held.push(ep);
      const c = await openAdminConn(ep, station, `127.0.0.1:${port}`, signMemberJwt(WS, ep.id(), role, { sub, email: `${sub}@example.com` }));
      assert.ok(c.helloReply.ok, JSON.stringify(c.helloReply));
      return async (method: string, path: string, body?: unknown) => {
        const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
        const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
        const text = r.body.toString("utf8");
        return { status: r.status, text, json: r.headers["content-type"] === "application/octet-stream" ? null : JSON.parse(text || "null"), bytes: r.body, headers: r.headers };
      };
    };
    const ownerA = await member(a.id, ports[0]!, "owner", "u-owner");
    const plainA = await member(a.id, ports[0]!, "member", "u-member");
    const ownerB = await member(b.id, ports[1]!, "owner", "u-owner");

    const before = await ownerA("GET", "/plugins");
    assert.equal(before.status, 200, before.text);
    assert.equal(before.json.epoch, 0);
    assert.equal(before.json.headOk, true);
    const install = { registry: registryText(1), blobs: { [sha(wasm)]: wasm.toString("base64") }, expectedEpoch: 0 };
    // ② a member who is no owner or admin
    assert.equal((await plainA("POST", "/plugins/install", install)).status, 403);
    const done = await ownerA("POST", "/plugins/install", install);
    assert.equal(done.status, 200, done.text);
    assert.equal(done.json.epoch, 1);
    // ③ the epoch read before, and the same copy again at the new one: 409, never a silent 200
    assert.equal((await ownerA("POST", "/plugins/install", install)).status, 409);
    assert.equal((await ownerA("POST", "/plugins/install", { ...install, expectedEpoch: 1 })).status, 409);

    // it reaches B over `plugin.*`, and B's scheduler runs it
    const blobOnB = join(b.data, "workspaces", WS, "plugins", "blobs", `${sha(wasm)}.wasm`);
    await given("the install on B", () => { try { return readFileSync(join(b.data, "workspaces", WS, "plugins", "registry.json"), "utf8") === registryText(1); } catch { return false; } }, detail, 40_000);
    const onB = await ownerB("GET", "/plugins");
    assert.deepEqual(onB.json.plugins.map(({ id, state, why }: any) => ({ id, state, why })), [{ id: ID, state: "ready", why: "" }], onB.text);
    assert.deepEqual(onB.json.plugins[0].effectiveCaps, ["sched.hooks"], onB.text);
    assert.equal(onB.json.plugins[0].quarantined, false, onB.text);
    const t0 = performance.now();
    const ex = await ownerB("POST", "/scheduling/explain", explainBody());
    const ms = performance.now() - t0;
    assert.equal(ex.status, 200, ex.text);
    assert.equal(ex.json.decision.selected.targetId, "vn-hcm-1", ex.text);
    assert.ok(ex.text.includes(`"plugin:${ID}/vn-connect-affinity":80`), ex.text);
    console.log(`explain on B with the plugin: ${ms.toFixed(1)} ms over the member door`);

    // ⑤ a real placement: B's policy in force, the plugin's filter moves where a new chat goes
    const enforce = await ownerB("PUT", "/scheduling/policy", { policy: { version: 1, mode: "enforce", pools: [], rules: [] } });
    assert.equal(enforce.status, 200, enforce.text);
    const placedOn = async () => {
      const r = await ownerB("POST", "/scheduling/place", { request: { kind: "chat", runtime: "claude" } });
      assert.equal(r.status, 200, r.text);
      return (r.json.decision?.selected?.targetId ?? null) as string | null;
    };
    const first = await given("a placement on B", placedOn, detail);
    assert.ok(first === a.id || first === b.id, first);
    const other = first === a.id ? b.id : a.id;
    const drain = await (first === a.id ? ownerA : ownerB)("PUT", "/scheduling/station", { scheduling: { labels: { drain: "true" } } });
    assert.equal(drain.status, 200, drain.text);
    await given("placed by the plugin away from the draining station", async () => (await placedOn()) === other, detail);
    const p0 = performance.now();
    assert.equal(await placedOn(), other);
    console.log(`place on B with the plugin: ${(performance.now() - p0).toFixed(1)} ms over the member door (the stations listed live)`);

    // ① a byte changed on B's disk: B answers as without the plugin, and its traps quarantine it there alone
    const good = readFileSync(blobOnB);
    const bad = Buffer.from(good);
    bad[bad.length - 1] ^= 1;
    writeFileSync(blobOnB, bad);
    assert.equal(await placedOn(), first, "the placement without the plugin: the draining label alone moves nothing");
    for (let i = 0; i < 3; i++) {
      const open = await ownerB("POST", "/scheduling/explain", explainBody());
      assert.equal(open.status, 200, open.text);
      assert.ok(!open.text.includes('"plugin:'), open.text);
    }
    const quarantined = await given("quarantined on B", async () => {
      const r = await ownerB("GET", "/plugins");
      return r.json.plugins[0].state === "quarantined" ? r : null;
    }, detail);
    assert.equal(quarantined.json.epoch, 1);
    assert.equal((await ownerA("GET", "/plugins")).json.plugins[0].state, "ready", "A's own is untouched");

    // ⑥ the module put right, the quarantine lifted on B alone, no epoch spent
    writeFileSync(blobOnB, good);
    assert.equal((await ownerB("POST", "/plugins/clear-quarantine", { workspace: "w2", id: ID })).status, 403);
    const lifted = await ownerB("POST", "/plugins/clear-quarantine", { workspace: WS, id: ID });
    assert.equal(lifted.status, 200, lifted.text);
    const after = await ownerB("GET", "/plugins");
    assert.equal(after.json.epoch, 1);
    assert.equal(after.json.plugins[0].state, "ready", after.text);
    assert.equal(after.json.registry, registryText(1));
    assert.ok((await ownerB("POST", "/scheduling/explain", explainBody())).text.includes(`"plugin:${ID}/vn-connect-affinity":80`));
    assert.equal(await placedOn(), other, "the plugin places again once its module is put right");
    const policyOff = await ownerB("PUT", "/scheduling/policy", { policy: { version: 1, mode: "off", pools: [], rules: [] }, expectedEpoch: 1 });
    assert.equal(policyOff.status, 200, policyOff.text);

    // ---- an agent asks, a person answers ----
    const agentOf = async (station: typeof a, owner: typeof ownerA) => {
      const made = await owner("POST", "/sessions", { runtime: "claude", profile: "p", title: "Build a plugin" });
      assert.equal(made.status, 200, made.text);
      const rows = <T>(sql: string, ...args: string[]) => {
        const db = new DatabaseSync(join(station.data, "stillfail.db"), { readOnly: true });
        try { return db.prepare(sql).all(...args).map((r) => ({ ...r })) as T[]; } finally { db.close(); }
      };
      const token = rows<{ token: string }>("SELECT token FROM sessions WHERE key = ?", made.json.key)[0]!.token;
      const port = await given("the agents' door", () => readJson(join(station.data, "run", "mcp.json"))?.port ?? readJson(join(station.data, "run", "ports.json"))?.mcp ?? null, detail);
      const mcp = async (method: string, params: unknown) => {
        const r = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
        return (await r.json()) as any;
      };
      return { rows, mcp, session: made.json.key as string };
    };
    // B was started without the switch: the tool is not told to its chats and is no tool they can call
    const onB2 = await agentOf(b, ownerB);
    assert.ok(!(await onB2.mcp("tools/list", {})).result.tools.some((t: any) => t.name === "plugin_install"));
    const off = await onB2.mcp("tools/call", { name: "plugin_install", arguments: { manifest, wasmBase64: wasm.toString("base64"), reason: "off" } });
    assert.ok(off.error !== undefined || off.result?.isError === true, JSON.stringify(off));
    assert.ok(JSON.stringify(off).includes("unknown tool"), JSON.stringify(off));
    assert.ok(!existsSync(join(b.data, "workspaces", WS, "plugin-asks")));
    const { rows, mcp, session } = await agentOf(a, ownerA);
    const listed = await mcp("tools/list", {});
    assert.ok(listed.result.tools.some((t: any) => t.name === "plugin_install"), JSON.stringify(listed).slice(0, 400));
    const built = join(fresh("built"), "plugin.wasm");
    writeFileSync(built, wasm);
    const install_tool = async (args: object) => {
      const r = await mcp("tools/call", { name: "plugin_install", arguments: args });
      return { error: r.result?.isError === true, text: String(r.result?.content?.[0]?.text ?? JSON.stringify(r)) };
    };
    const staged = () => { try { return readdirSync(join(a.data, "workspaces", WS, "plugin-asks")); } catch { return []; } };
    // a package that fails the station's checks: no card, nothing staged
    const junk = await install_tool({ manifest, wasmBase64: Buffer.from("no module").toString("base64"), reason: "try" });
    assert.ok(junk.error && junk.text.includes("refused"), junk.text);
    assert.deepEqual(staged(), []);
    const asked = await install_tool({ manifest, wasmPath: built, reason: "keep Vietnamese chats on Vietnamese stations" });
    assert.ok(!asked.error, asked.text);
    const ask = JSON.parse(asked.text).request as string;
    assert.deepEqual(staged(), [ask]);
    const card = rows<{ card: string }>("SELECT card FROM entries WHERE card LIKE '%' || ? || '%'", ask);
    assert.equal(card.length, 1);
    // (no state in the card itself: what comes of it is an edit's `plugin.outcome`)
    assert.ok(card[0]!.card.length < 1024 && JSON.parse(card[0]!.card).plugin.request === ask && !("status" in JSON.parse(card[0]!.card).plugin), card[0]!.card);
    // every member reads it: the row, the manifest, the module piece by piece; no permission is said
    const asks = await plainA("GET", "/plugins/asks");
    assert.equal(asks.status, 200, asks.text);
    assert.deepEqual(asks.json.asks.map((x: any) => [x.id, x.kind, x.pluginId, x.manifestSha256, x.wasmSha256, x.wasmSize, x.expectedEpoch, x.status]), [[ask, "install", ID, sha(manifest), sha(wasm), wasm.length, 1, "pending"]], asks.text);
    assert.ok(!asks.text.includes("permission") && !asks.text.includes("tier"), asks.text);
    assert.equal((await plainA("GET", `/plugins/asks/${ask}/manifest`)).text, manifest);
    const pull = async (who: typeof plainA, key: string) => {
      const parts: Buffer[] = [];
      for (let at = 0, total = 1; at < total; ) {
        const r = await who("GET", `/plugins/module?${key}&offset=${at}`);
        assert.equal(r.status, 200, r.text.slice(0, 200));
        total = Number(r.headers["stillfail-total"]);
        assert.ok(r.bytes.length === 262144 || at + r.bytes.length === total, `piece of ${r.bytes.length} at ${at} of ${total}`);
        parts.push(r.bytes);
        at += r.bytes.length;
      }
      return Buffer.concat(parts);
    };
    assert.equal(sha(await pull(plainA, `ask=${ask}`)), sha(wasm));
    assert.equal((await plainA("GET", `/plugins/module?ask=${ask}&offset=5`)).status, 400);
    // a member decides nothing; an owner installs it by the ask alone, once
    const byAsk = { registry: registryText(2), ask, expectedEpoch: 1 };
    assert.equal((await plainA("POST", "/plugins/install", byAsk)).status, 403);
    assert.equal((await plainA("POST", `/plugins/asks/${ask}/reject`)).status, 403);
    assert.equal((await ownerA("POST", "/plugins/install", { ...byAsk, expectedEpoch: 0 })).status, 409);
    const approved = await ownerA("POST", "/plugins/install", byAsk);
    assert.equal(approved.status, 200, approved.text);
    assert.equal(approved.json.epoch, 2);
    assert.equal(approved.json.askClosed, true);
    assert.deepEqual(staged(), []);
    assert.deepEqual(rows("SELECT status, decided_by FROM plugin_asks WHERE id = ?", ask), [{ status: "approved", decided_by: "u-owner@example.com" }]);
    // its card is closed by who approved, by their email; the entry itself is never rewritten (entries are
    // append-only): its outcome comes as an edit, written by the card outbox worker at once, not at its next round
    assert.deepEqual(rows("SELECT c.viewer FROM closed_cards c JOIN plugin_asks p ON p.card_thread = c.thread AND p.card_n = c.n WHERE p.id = ?", ask), [{ viewer: "u-owner@example.com" }]);
    assert.deepEqual(rows("SELECT card FROM entries WHERE kind = 'message' AND card LIKE '%' || ? || '%'", ask), card);
    const outcome = (id: string) => rows<{ card: string }>("SELECT card FROM entries WHERE kind = 'edit' AND card LIKE '%' || ? || '%'", id).map((r) => JSON.parse(r.card).plugin.outcome);
    await given("the approved card's outcome", () => outcome(ask).length === 1, detail, 10_000);
    assert.deepEqual(outcome(ask), [{ status: "approved", by: "u-owner@example.com" }]);
    // the asking agent told by a station message kept for it (a restart loses none)
    const toldOf = (key: string) => rows<{ text: string }>("SELECT e.text FROM entries e JOIN deliveries d ON d.thread = e.thread AND d.n = e.n WHERE e.author_kind = 'station' AND d.session = ? AND e.text LIKE '%plugin request%'", key).map((r) => r.text);
    assert.ok(toldOf(session).some((t) => t.includes(`${ask}`) && t.includes("was approved by u-owner@example.com")), JSON.stringify(toldOf(session)));
    for (const again of [await ownerA("POST", "/plugins/install", byAsk), await ownerA("POST", `/plugins/asks/${ask}/reject`), await plainA("GET", `/plugins/asks/${ask}/manifest`)]) {
      assert.equal(again.status, 410, again.text);
      assert.equal(again.json.code, "plugin_ask_gone");
    }
    assert.deepEqual((await plainA("GET", "/plugins/asks")).json.asks, []);
    await given("the ask's install on B", () => { try { return readFileSync(join(b.data, "workspaces", WS, "plugins", "registry.json"), "utf8") === registryText(2); } catch { return false; } }, detail, 40_000);
    // B serves the installed module by its hash to any member; an unknown one is not served
    const plainB = await member(b.id, ports[1]!, "member", "u-member");
    assert.equal(sha(await pull(plainB, `sha256=${sha(wasm)}`)), sha(wasm));
    const unknown = await plainB("GET", `/plugins/module?sha256=${"0".repeat(64)}&offset=0`);
    assert.equal(unknown.status, 404, unknown.text);
    assert.equal(unknown.json.code, "plugin_module_unavailable");
    // a second ask rejected: its card closed, nothing left staged, answered once
    const second = JSON.parse((await install_tool({ manifest, wasmBase64: wasm.toString("base64"), reason: "again" })).text).request as string;
    assert.ok(existsSync(join(a.data, "workspaces", WS, "plugin-asks", second, "plugin.wasm")));
    const rejected = await ownerA("POST", `/plugins/asks/${second}/reject`);
    assert.equal(rejected.status, 200, rejected.text);
    assert.deepEqual(staged(), []);
    assert.deepEqual(rows("SELECT p.status, c.viewer FROM plugin_asks p JOIN closed_cards c ON p.card_thread = c.thread AND p.card_n = c.n WHERE p.id = ?", second), [{ status: "rejected", viewer: "u-owner@example.com" }]);
    await given("the rejected card's outcome", () => outcome(second).length === 1, detail, 10_000);
    assert.deepEqual(outcome(second), [{ status: "rejected", by: "u-owner@example.com" }]);
    assert.ok(toldOf(session).some((t) => t.includes(second) && t.includes("was rejected by u-owner@example.com")), JSON.stringify(toldOf(session)));
    // the chat archived: an ask still waiting is withdrawn, its card closed by the session itself, nothing left staged
    const third = JSON.parse((await install_tool({ manifest, wasmPath: built, reason: "third" })).text).request as string;
    assert.deepEqual(staged(), [third]);
    const archived = await ownerA("POST", `/sessions/${encodeURIComponent(session)}/archive`);
    assert.equal(archived.status, 200, archived.text);
    await given("the archived chat's ask withdrawn", () => rows<{ status: string }>("SELECT status FROM plugin_asks WHERE id = ?", third)[0]?.status === "withdrawn", detail);
    assert.deepEqual(rows("SELECT c.viewer FROM closed_cards c JOIN plugin_asks p ON p.card_thread = c.thread AND p.card_n = c.n WHERE p.id = ?", third), [{ viewer: session }]);
    await given("the withdrawn card's outcome", () => outcome(third).length === 1, detail, 10_000);
    assert.deepEqual(outcome(third), [{ status: "withdrawn" }]);
    assert.ok(!toldOf(session).some((t) => t.includes(third)), "an archived chat's agent is told nothing");
    assert.deepEqual(staged(), []);
    assert.equal((await ownerA("POST", `/plugins/asks/${second}/reject`)).status, 410);
    assert.equal((await ownerA("GET", "/plugins")).json.epoch, 2, "a reject spends no epoch");

    // ---- the whole loop as the app answers a card: kv_counter asked for, read, checked, installed, called ----
    const kv = await agentOf(a, ownerA);
    const kvBuilt = join(fresh("built"), "kv_counter.wasm");
    writeFileSync(kvBuilt, kvWasm);
    const kvTool = (t: string) => `p_${sha(KV_ID).slice(0, 8)}_${t}`;
    const kvTools = async (on: typeof kv) => ((await on.mcp("tools/list", {})).result.tools as any[]).map((t) => t.name).filter((n: string) => n.startsWith(kvTool("")));
    assert.deepEqual(await kvTools(kv), [], "no tool of it before it is approved");
    const kvAsked = await kv.mcp("tools/call", { name: "plugin_install", arguments: { manifest: kvManifest, wasmPath: kvBuilt, reason: "count the builds of this chat" } });
    assert.ok(kvAsked.result !== undefined && kvAsked.result.isError !== true, JSON.stringify(kvAsked));
    const kvAsk = JSON.parse(kvAsked.result.content[0].text).request as string;
    assert.equal(rows<{ card: string }>("SELECT card FROM entries WHERE kind = 'message' AND card LIKE '%' || ? || '%'", kvAsk).length, 1, "its card in the asking chat");
    // the device reads the ask's row, its manifest and its module, and checks both against the row before it signs
    const kvRow = (await ownerA("GET", "/plugins/asks")).json.asks.find((x: any) => x.id === kvAsk);
    assert.deepEqual([kvRow.kind, kvRow.pluginId, kvRow.wasmSize, kvRow.expectedEpoch, kvRow.status], ["install", KV_ID, kvWasm.length, 2, "pending"], JSON.stringify(kvRow));
    const kvRead = (await ownerA("GET", `/plugins/asks/${kvAsk}/manifest`)).text;
    const kvModule = await pull(ownerA, `ask=${kvAsk}`);
    assert.equal(sha(kvRead), kvRow.manifestSha256);
    assert.equal(sha(kvModule), kvRow.wasmSha256);
    // the grants it may have, as the app works them out of the manifest it read, approved with nothing sent but the ask
    const kvRegistry = registryText(3, [entryOf(KV_ID, kvRead, kvModule, "Tier2Networked", kvGrants, 3)], 2);
    const kvInstalled = await ownerA("POST", "/plugins/install", { registry: kvRegistry, ask: kvAsk, expectedEpoch: kvRow.expectedEpoch });
    assert.equal(kvInstalled.status, 200, kvInstalled.text);
    assert.equal(kvInstalled.json.epoch, 3);
    assert.equal(kvInstalled.json.askClosed, true);
    assert.deepEqual(rows("SELECT status, decided_by FROM plugin_asks WHERE id = ?", kvAsk), [{ status: "approved", decided_by: "u-owner@example.com" }]);
    // the card closed by the owner, its outcome queued and written as its edit; the agent woken by a station message kept for it
    assert.deepEqual(rows("SELECT c.viewer FROM closed_cards c JOIN plugin_asks p ON p.card_thread = c.thread AND p.card_n = c.n WHERE p.id = ?", kvAsk), [{ viewer: "u-owner@example.com" }]);
    await given("the kv card's outcome", () => outcome(kvAsk).length === 1, detail, 10_000);
    assert.deepEqual(outcome(kvAsk), [{ status: "approved", by: "u-owner@example.com" }]);
    assert.deepEqual(rows("SELECT field, close_card, outcome FROM card_outbox_done WHERE agent = ? AND field = 'plugin'", kv.session), [{ field: "plugin", close_card: 1, outcome: JSON.stringify({ status: "approved", by: "u-owner@example.com" }) }], "queued in card_outbox, closing the card, and taken");
    assert.ok(toldOf(kv.session).some((t) => t.includes(kvAsk) && t.includes("was approved by u-owner@example.com")), JSON.stringify(toldOf(kv.session)));
    // its tools at once, through the agents' door
    assert.deepEqual((await kvTools(kv)).sort(), ["kv_bump", "kv_del", "kv_get", "kv_put"].map(kvTool));
    const bump = async (on: typeof kv) => {
      const r = await on.mcp("tools/call", { name: kvTool("kv_bump"), arguments: { key: "builds" } });
      assert.ok(r.result !== undefined && r.result.isError !== true, JSON.stringify(r));
      return JSON.parse(r.result.content[0].text);
    };
    assert.deepEqual(await bump(kv), { count: "1" });
    assert.deepEqual(await bump(kv), { count: "2" });
    // and on B once the registry reached it
    await given("kv_counter on B", () => { try { return readFileSync(join(b.data, "workspaces", WS, "plugins", "registry.json"), "utf8") === kvRegistry; } catch { return false; } }, detail, 40_000);
    const kvB = await agentOf(b, ownerB);
    assert.deepEqual((await kvTools(kvB)).sort(), ["kv_bump", "kv_del", "kv_get", "kv_put"].map(kvTool));
    assert.ok(typeof (await bump(kvB)).count === "string");
  } finally {
    await sa.stop();
    await sb.stop();
  }
});
