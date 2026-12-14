// Universal GET JSON `s1a:get:v1` ETag / 304 tests for Node Admin (`admin.ts`) and Node Mesh (`serve.ts`),
// with byte-for-byte golden vectors shared with Pion `--serve` (`reader_serve/src/s1a_get_etag_test.pion`)
// and Pion `host_mesh` (`host_mesh/src/s1a_get_etag_test.pion`).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Admin } from "../src/api/admin.ts";
import { BUILD_HEADER } from "../src/api/oldest.ts";
import { applyUniversalS1aGetTag, canonicalApiPath, s1aGetTag } from "../src/api/s1a-tag.ts";
import type { Request } from "../src/api/request.ts";
import { type Members, answerGiven } from "../src/mesh/serve.ts";
import type { Lang } from "../src/ops/i18n.ts";
import { Readers } from "../src/read/pool.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { Hub } from "../src/sessions/hub.ts";
import { InternalChat } from "../src/sessions/internal.ts";
import { Store } from "../src/store/store.ts";
import { FakeDriver } from "./hub-fakes.ts";
import { REFERENCE } from "./reference.ts";

const GOLDEN_VIEWER = {
  sub: "u-alice",
  email: "alice@example.com",
  name: "Alice",
  role: "member",
  workspace: "ws-a",
  device: "d1",
  home: false,
};

// Exact SHA-256 golden vectors verified byte-for-byte in Node TS, Pion `--serve`, and Pion `host_mesh`.
const GOLDEN_VECTORS: readonly [string, string, string, string][] = [
  ["/jobs?chats=0", "en", "{\"jobs\":[]}", "\"e546fd53d473b6f1de534c968d183c88\""],
  ["/presets", "en", "{\"presets\":[]}", "\"f3e262e1f643a5dc653af4e711adab26\""],
  ["/stars", "en", "{\"stars\":[]}", "\"0c74da35678ce70f18c95164ad2f3bf6\""],
  ["/progress", "en", "{\"progress\":[]}", "\"576a997c00e324100b1741f21b3d4f99\""],
  ["/board/drafts", "en", "{\"drafts\":[]}", "\"fcc1374dd10e1855a4f484e16e1bf90b\""],
  ["/projects/info", "en", "{\"projects\":[]}", "\"1a6f1e3c67d726a7eeda276da5f674f7\""],
  ["/vault/items", "en", "{\"items\":[]}", "\"e68f56fef96b8d7c7fbc2dd91be2415d\""],
  ["/lock", "en", "{\"head\":null,\"entries\":[]}", "\"1a444f18175077a88cfd405b281a9cbb\""],
  ["/ways", "en", "{\"ways\":[]}", "\"323969c42c1c4141070f148359c735a6\""],
  ["/station-marks", "en", "{\"marks\":[]}", "\"b935937db7150c6083fda2aa1ee63d90\""],
];

test("s1aGetTag matches cross-engine golden vectors byte-for-byte across all 10 routes", () => {
  for (const [path, lang, body, expected] of GOLDEN_VECTORS) {
    assert.equal(s1aGetTag(GOLDEN_VIEWER, path, lang, body), expected, `golden mismatch for ${path}`);
    assert.equal(canonicalApiPath(`/admin/api${path}`), path, `canonicalApiPath strips /admin/api for ${path}`);
  }
});

test("applyUniversalS1aGetTag skips non-GET, non-200, non-JSON, /events, empty path, and existing ETag", () => {
  const base = { status: 200, headers: { "content-type": "application/json" }, body: Buffer.from("{\"ok\":true}") };
  assert.equal(applyUniversalS1aGetTag("POST", "/presets", {}, GOLDEN_VIEWER, "en", base).headers.etag, undefined);
  assert.equal(applyUniversalS1aGetTag("GET", "/presets", {}, GOLDEN_VIEWER, "en", { ...base, status: 404 }).headers.etag, undefined);
  assert.equal(applyUniversalS1aGetTag("GET", "/presets", {}, GOLDEN_VIEWER, "en", { ...base, headers: { "content-type": "text/plain" } }).headers.etag, undefined);
  assert.equal(applyUniversalS1aGetTag("GET", "/events", {}, GOLDEN_VIEWER, "en", base).headers.etag, undefined);
  assert.equal(applyUniversalS1aGetTag("GET", "/events?since=1", {}, GOLDEN_VIEWER, "en", base).headers.etag, undefined);
  assert.equal(applyUniversalS1aGetTag("GET", "", {}, GOLDEN_VIEWER, "en", base).headers.etag, undefined);
  const custom = { status: 200, headers: { "content-type": "application/json", ETag: "\"custom-tag\"" }, body: Buffer.from("{\"ok\":true}") };
  assert.equal(applyUniversalS1aGetTag("GET", "/overview", { "if-none-match": "\"custom-tag\"" }, GOLDEN_VIEWER, "en", custom), custom);
});

test("applyUniversalS1aGetTag skips raw file downloads (.json with stillfail-total / stillfail-mtime / stillfail-name / stillfail-path / content-disposition)", () => {
  const body = Buffer.from("{\"raw\":true}");
  const tag = s1aGetTag(GOLDEN_VIEWER, "/drive/read?path=data.json", "en", body);
  const cases: Record<string, string>[] = [
    { "content-type": "application/json", "cache-control": "no-store", "stillfail-total": "12345" },
    { "content-type": "application/json", "cache-control": "no-store", "stillfail-mtime": "1700000000000" },
    { "content-type": "application/json", "cache-control": "no-store", "stillfail-name": "data.json", "stillfail-path": "data.json" },
    { "content-type": "application/json", "content-disposition": "attachment; filename=\"data.json\"" },
  ];
  for (const headers of cases) {
    const raw = { status: 200, headers, body };
    const out = applyUniversalS1aGetTag("GET", "/drive/read?path=data.json", { "if-none-match": tag }, GOLDEN_VIEWER, "en", raw);
    assert.equal(out, raw, `raw file response must pass through untouched for ${JSON.stringify(headers)}`);
    assert.equal(out.status, 200);
    assert.equal(out.headers.etag, undefined);
  }
});

function setupAdminAndMesh() {
  const prevTestHost = process.env.STILLFAIL_TEST_HOST;
  const data = mkdtempSync(join(tmpdir(), "s1a-univ-"));
  const config = hubConfig({ profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", models: ["opus"] }] }, data);
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const hub = new Hub({
    config: () => config,
    store,
    chats: () => undefined,
    drivers: [new FakeDriver("claude"), new FakeDriver("codex")],
    mcpUrl: "http://127.0.0.1:1/mcp",
    internal: new InternalChat(),
    runners: () => [],
  });
  const readers = new Readers(data, 1, REFERENCE);
  readers.processes = () => hub.processes();
  const cloud = {
    data,
    state: null,
    home: () => "ws-a",
    chain: () => null,
    lockAfter: () => [],
    lockReset: () => null,
    locked: () => null,
    membership: () => null,
    memberships: () => [],
    waysSaid: () => null,
  } as any;
  const admin = new Admin(readers, {
    store,
    cloud,
    data,
    agents: {
      hub,
    } as any,
  });
  const members = { cloud, admin, up: () => true } as unknown as Members;
  const close = async () => {
    try {
      await hub.shutdown();
      readers.close();
      store.close();
      rmSync(data, { recursive: true, force: true });
    } finally {
      if (prevTestHost === undefined) delete process.env.STILLFAIL_TEST_HOST;
      else process.env.STILLFAIL_TEST_HOST = prevTestHost;
    }
  };
  process.env.STILLFAIL_TEST_HOST = "1";
  return { admin, members, store, close };
}

test("Node Admin universal ETag/304 works on /jobs?chats=0, /presets, /stars, /progress, /board/drafts, /projects/info", async () => {
  const rig = setupAdminAndMesh();
  try {
    const routes: [string, [string, string][], string][] = [
      ["/jobs", [["chats", "0"]], "?chats=0"],
      ["/presets", [], ""],
      ["/stars", [], ""],
      ["/progress", [], ""],
      ["/board/drafts", [], ""],
      ["/projects/info", [], ""],
    ];
    for (const [path, query, search] of routes) {
      const req = (headers: Record<string, string> = {}, viewer = GOLDEN_VIEWER, lang: Lang = "en"): Request => ({
        method: "GET",
        path,
        query,
        search,
        headers,
        body: Buffer.alloc(0),
        viewer,
        lang,
      });

      const first = await rig.admin.handle(req());
      assert.equal(first.status, 200, `${path}${search} first 200: ${String(first.body)}`);
      assert.ok(Buffer.isBuffer(first.body));
      const expectedTag = s1aGetTag(GOLDEN_VIEWER, `${path}${search}`, "en", first.body);
      assert.equal(first.headers.etag, expectedTag, `${path}${search} ETag matches s1aGetTag`);

      // Matching If-None-Match (including comma-separated list) -> 304 0 B + etag + idempotent/build.
      const hit = await rig.admin.handle(req({ "if-none-match": `W/"other", ${expectedTag}` }));
      assert.equal(hit.status, 304, `${path}${search} 304 on hit`);
      assert.ok(Buffer.isBuffer(hit.body));
      assert.equal(hit.body.byteLength, 0);
      assert.equal(hit.headers.etag, expectedTag);
      assert.equal(hit.headers["stillfail-idempotent"], "1");
      assert.ok(hit.headers[BUILD_HEADER]);

      // Role change -> 200 + new ETag.
      const roleMiss = await rig.admin.handle(req({ "if-none-match": expectedTag }, { ...GOLDEN_VIEWER, role: "owner" }));
      assert.equal(roleMiss.status, 200, `${path}${search} role diff -> 200`);
      assert.notEqual(roleMiss.headers.etag, expectedTag);

      // Viewer change -> 200 + new ETag.
      const viewerMiss = await rig.admin.handle(req({ "if-none-match": expectedTag }, { ...GOLDEN_VIEWER, sub: "u-bob", email: "bob@example.com" }));
      assert.equal(viewerMiss.status, 200, `${path}${search} viewer diff -> 200`);
      assert.notEqual(viewerMiss.headers.etag, expectedTag);

      // Lang change -> 200 + new ETag.
      const langMiss = await rig.admin.handle(req({ "if-none-match": expectedTag }, GOLDEN_VIEWER, "zh"));
      assert.equal(langMiss.status, 200, `${path}${search} lang diff -> 200`);
      assert.notEqual(langMiss.headers.etag, expectedTag);

      // Legacy client without If-None-Match -> 200 + exact same body + ETag.
      const legacy = await rig.admin.handle(req());
      assert.equal(legacy.status, 200);
      assert.equal(legacy.headers.etag, expectedTag);
      assert.deepEqual(legacy.body, first.body);
    }
  } finally {
    await rig.close();
  }
});

test("Node Mesh handledOf universal ETag/304 works on /lock, /ways, /station-marks while preserving /lock/person", async () => {
  const rig = setupAdminAndMesh();
  try {
    for (const fullPath of ["/admin/api/lock", "/admin/api/ways", "/admin/api/station-marks"]) {
      const canonical = fullPath.slice("/admin/api".length);
      const first = await answerGiven(rig.members, GOLDEN_VIEWER, { method: "GET", path: fullPath, headers: { "stillfail-lang": "en" } }, Buffer.alloc(0));
      assert.equal(first.status, 200, `${canonical} first 200`);
      assert.ok(Buffer.isBuffer(first.body));
      const expectedTag = s1aGetTag(GOLDEN_VIEWER, canonical, "en", first.body);
      assert.equal(first.headers.etag, expectedTag, `${canonical} ETag matches s1aGetTag`);

      const hit = await answerGiven(
        rig.members,
        GOLDEN_VIEWER,
        { method: "GET", path: fullPath, headers: { "stillfail-lang": "en", "if-none-match": expectedTag } },
        Buffer.alloc(0),
      );
      assert.equal(hit.status, 304, `${canonical} 304 on hit`);
      assert.ok(Buffer.isBuffer(hit.body));
      assert.equal(hit.body.byteLength, 0);
      assert.equal(hit.headers.etag, expectedTag);

      const langMiss = await answerGiven(
        rig.members,
        GOLDEN_VIEWER,
        { method: "GET", path: fullPath, headers: { "stillfail-lang": "zh", "if-none-match": expectedTag } },
        Buffer.alloc(0),
      );
      assert.equal(langMiss.status, 200, `${canonical} lang change -> 200`);
      assert.notEqual(langMiss.headers.etag, expectedTag);
    }

    // /lock/person keeps its legacy body-hash tagged() ETag (differs from s1a:get:v1).
    const person = await answerGiven(rig.members, GOLDEN_VIEWER, { method: "GET", path: "/admin/api/lock/person", headers: { "stillfail-lang": "en" } }, Buffer.alloc(0));
    assert.equal(person.status, 200);
    assert.ok(Buffer.isBuffer(person.body));
    assert.ok(person.headers.etag);
    assert.notEqual(person.headers.etag, s1aGetTag(GOLDEN_VIEWER, "/lock/person", "en", person.body));
  } finally {
    await rig.close();
  }
});
