// A workspace's installed plugins kept level between three Pion stations over real loopback iroh with the
// workspace's hub on (host_plugins, `plugin.*`): station A has a plugin on its disk; B, whose stations A and C list,
// takes it (head through the hub, the registry and the module's pieces by iroh: `plugin.registry.get` and
// `plugin.blob.get` answer with bytes, which the hub never carries); C, which never reaches A, gets it from B's offer;
// an upgrade on A goes the same way. The registry files and modules end byte for byte the same on every station.
// Under scripts/native.ts run (mesh runner), as memory-sync.test.ts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { binOf, fresh, given, launch, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";
import { hubPlane } from "./plugins-hub-harness.ts";

setupRetireHarness();

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const WS = "w1";
const ID = "monoid.example.sched-vn-affinity";

function leb(out: number[], v: number) {
  for (;;) {
    const b = v & 0x7f;
    v >>>= 7;
    if (v === 0) return void out.push(b);
    out.push(b | 0x80);
  }
}
function name(out: number[], s: string) {
  leb(out, s.length);
  for (const c of Buffer.from(s)) out.push(c);
}
function section(out: number[], id: number, body: number[]) {
  out.push(id);
  leb(out, body.length);
  for (const b of body) out.push(b);
}
/// A canonical `monoid-plugin-v1` module importing nothing (as host_plugins' fixtures assemble it), padded to several pieces.
function pluginModule(tag: string, pad: number): Buffer {
  const out = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0];
  const custom: number[] = [];
  name(custom, tag);
  for (let i = 0; i < pad; i++) custom.push(i & 0xff);
  section(out, 0, custom);
  section(out, 1, [5, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 1, 0x7f, 0, 0x60, 0, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7e, 0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7e]);
  section(out, 3, [5, 0, 1, 2, 3, 4]);
  section(out, 5, [1, 0, 1]);
  const ex: number[] = [];
  leb(ex, 6);
  ["memory", "pion_plugin_alloc", "pion_plugin_free", "monoid_plugin_abi", "monoid_plugin_init", "monoid_plugin_invoke"].forEach((n, i) => {
    name(ex, n);
    ex.push(i === 0 ? 2 : 0);
    leb(ex, i === 0 ? 0 : i - 1);
  });
  section(out, 7, ex);
  section(out, 10, [5, 4, 0, 0x41, 0, 0x0b, 2, 0, 0x0b, 4, 0, 0x41, 0, 0x0b, 4, 0, 0x42, 0, 0x0b, 4, 0, 0x42, 0, 0x0b]);
  return Buffer.from(out);
}

/// The registry's canonical text (`plugin_registry::canonical_json`): fixed key order, compact; unlocked, so unsigned.
function registryText(epoch: number, wasm: Buffer, version: string): string {
  const manifest = JSON.stringify({
    schema: 1, id: ID, version, name: "VN affinity", abi: "monoid-plugin-v1",
    wasm: { file: "plugin.wasm", sha256: sha(wasm), profile: "core1+bulk+signext" },
    contributes: { sched: { hooks: ["filter", "score"], protocol: 2 } }, limits: { maxMemoryPages: 64, fuelPerCall: 2000000 },
  });
  return JSON.stringify({
    schema: 1, workspace: WS, epoch,
    entries: [{
      id: ID, version, enabled: true, manifest_json: manifest, manifest_sha256: sha(manifest), wasm_sha256: sha(wasm), wasm_size: wasm.length,
      tier: "Tier1PureWorkspace", granted_caps: JSON.stringify([{ key: "sched.hooks", params: ["filter", "score"] }]),
      installed_by: "sub_lin", installed_epoch: epoch, approval_sig: null,
    }],
    head_sig: null,
  });
}

function install(data: string, epoch: number, wasm: Buffer, version: string) {
  const dir = join(data, "workspaces", WS, "plugins");
  mkdirSync(join(dir, "blobs"), { recursive: true });
  writeFileSync(join(dir, "blobs", `${sha(wasm)}.wasm`), wasm);
  writeFileSync(join(dir, "registry.json"), registryText(epoch, wasm, version));
}

const registryOf = (data: string) => {
  const p = join(data, "workspaces", WS, "plugins", "registry.json");
  return existsSync(p) ? readFileSync(p, "utf8") : null;
};
const blobOf = (data: string, wasm: Buffer) => {
  const p = join(data, "workspaces", WS, "plugins", "blobs", `${sha(wasm)}.wasm`);
  return existsSync(p) ? readFileSync(p) : null;
};

test("plugins kept level between three stations with the hub on: head by the hub, registry and pieces by iroh, offers onward", { skip, timeout: 120_000 }, async () => {
  const [a, b, c] = [stationDir({ language: "en" }), stationDir({ language: "en" }), stationDir({ language: "en" })];
  const peer = (s: { id: string }, n: string) => ({ id: s.id, name: n, ips: [] as string[] });
  const [pa, pb, pc] = [peer(a, "a"), peer(b, "b"), peer(c, "c")];
  // (C never reaches A, nor A C: what C has of A's comes through B)
  const peersOf = (id: string) => (id === a.id ? [pa, pb] : id === c.id ? [pb, pc] : [pa, pb, pc]);
  const hub = await hubPlane(WS, (id, hubUrl) => ({
    workspace: WS, workspace_name: "Team", name: id.slice(0, 4), relay_url: "", relay_urls: [], revocations: [],
    peers: peersOf(id), hub: { url: hubUrl, workspaces: [WS] },
  }));
  const { hubs, viaHub, push } = hub;
  for (const s of [a, b, c]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    writeFileSync(join(s.data, "mesh", "cloud.json"), hub.cloud(s.id));
  }
  const w1 = pluginModule("vn", 700_000);
  install(a.data, 1, w1, "0.1.0");
  const env = (n: string) => ({ PATH: binOf(`${n}-reply`), FAKE_OUT: fresh("out"), FAKE_STATION: n, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const [sa, sb, sc] = [await launch(a.data, a.app, env("a")), await launch(b.data, b.app, env("b")), await launch(c.data, c.app, env("c"))];
  const detail = () => `hub asks=${JSON.stringify(viaHub)}\nA ${sa.err()}\nB ${sb.err()}\nC ${sc.err()}`;
  try {
    const ports = [await given("A's mesh", () => sa.meshPort(), detail), await given("B's mesh", () => sb.meshPort(), detail), await given("C's mesh", () => sc.meshPort(), detail)];
    [pa, pb, pc].forEach((p, i) => (p.ips = [`127.0.0.1:${ports[i]}`]));
    await given("the hub welcomed all three", () => hubs.size === 3, detail);
    push(a.id, b.id, c.id);
    for (const s of [a, b, c]) await given("its peers' addresses", () => readJson(join(s.data, "mesh", "cloud.json"))?.peers?.every((x: any) => x.ips.length === 1), detail);

    // 1. A's plugin reaches B (its head through the hub, the rest by iroh) and C (through B), byte for byte.
    const text1 = registryOf(a.data)!;
    await given("A's registry on B", () => registryOf(b.data) === text1, detail, 40_000);
    await given("A's registry on C", () => registryOf(c.data) === text1, detail, 40_000);
    for (const s of [b, c]) assert.deepEqual(blobOf(s.data, w1), w1, "the module byte for byte");
    assert.ok(viaHub.includes("plugin.registry.head"), `the hub carried heads: ${JSON.stringify(viaHub)}`);
    for (const m of ["plugin.registry.get", "plugin.blob.get", "plugin.registry.offer"]) assert.ok(!viaHub.includes(m), `${m} never through the hub: ${JSON.stringify(viaHub)}`);

    // 2. An upgrade on A, told to B alone: B takes it and offers it on to C, which takes the new module from B.
    const w2 = pluginModule("vn-0.2", 500_000);
    install(a.data, 2, w2, "0.2.0");
    const text2 = registryOf(a.data)!;
    push(b.id);
    await given("the upgrade on B", () => registryOf(b.data) === text2, detail, 40_000);
    await given("the upgrade on C, offered on by B", () => registryOf(c.data) === text2, detail, 40_000);
    for (const s of [b, c]) {
      assert.deepEqual(blobOf(s.data, w2), w2, "the new module byte for byte");
      await given("the old module pruned", () => blobOf(s.data, w1) === null, detail);
    }
    for (const m of ["plugin.registry.get", "plugin.blob.get", "plugin.registry.offer"]) assert.ok(!viaHub.includes(m), `${m} never through the hub: ${JSON.stringify(viaHub)}`);
  } finally {
    await sa.stop();
    await sb.stop();
    await sc.stop();
  }
});
