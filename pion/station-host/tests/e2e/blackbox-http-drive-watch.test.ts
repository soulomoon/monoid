// Black-box HTTP member-door parity tests (Batch 7D): drive-watch.test.ts
// (GET /drive/watch unpinned root refusal, SSE live folder change delivery with burst coalescing,
// and rejection without SSE before allocating a watch) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, http, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const q = (o: Record<string, string>) => "?" + new URLSearchParams(o).toString();

test("blackbox HTTP: GET /drive/watch refuses unpinned roots, streams live SSE bursts, and rejects non-SSE requests without a watch", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const homeRoot = fresh("drive-watch-root");
  const unpinnedRoot = fresh("drive-watch-unpinned");
  const a = stationDir({
    language: "en",
    drive: { roots: [homeRoot] },
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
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
  const epFollow = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const viewer = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "viewer", { sub: "u-view", email: "viewer@example.com" }));
    const follower = await openAdminConn(epFollow, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", epFollow.id(), "owner", { sub: "u-own", email: "owner@example.com" }));
    assert.ok(viewer.helloReply.ok && follower.helloReply.ok);

    // 1. Negative control: read-only viewer watching an unpinned folder is refused with 404 { code: "not_a_root" }.
    const refused = await adminRaw(viewer.conn, "GET", "/drive/watch" + q({ root: unpinnedRoot, path: "" }), {
      accept: "text/event-stream",
      "stillfail-lang": "en",
    });
    assert.equal(refused.status, 404, refused.body.toString("utf8"));
    assert.equal(JSON.parse(refused.body.toString("utf8")).code, "not_a_root", refused.body.toString("utf8"));

    // 2. A missing Accept header cannot mask a folder error or allocate a watch.
    const unpinned = await adminRaw(viewer.conn, "GET", "/drive/watch" + q({ root: unpinnedRoot, path: "" }));
    assert.equal(unpinned.status, 404, unpinned.body.toString());
    assert.equal(JSON.parse(unpinned.body.toString()).code, "not_a_root");
    const fdDir = `/proc/${station.child.pid}/fd`;
    const watching = () => readdirSync(fdDir).filter((fd) => {
      try { return readlinkSync(join(fdDir, fd)).includes("inotify"); } catch { return false; }
    }).length;
    const counted = existsSync(fdDir);
    const base = counted ? watching() : 0;

    const legacy = await adminRaw(viewer.conn, "GET", "/drive/watch" + q({ root: homeRoot, path: "", id: "dev-watch-1" }));
    assert.equal(legacy.status, 400, legacy.body.toString());
    assert.equal(JSON.parse(legacy.body.toString()).code, "invalid_request");
    if (counted) assert.equal(watching(), base);

    // The local admin door accepts a socket directly, bypassing the member watch table.
    const local = await http(station.door, "/admin-api/drive/watch" + q({ root: homeRoot, path: "" }));
    assert.equal(local.status, 400, local.text);
    assert.equal(local.json.code, "invalid_request");
    if (counted) assert.equal(watching(), base);

    // 3. Only the event stream holds a descriptor.
    const sse = await follower.conn.openBi();
    await writeLine(sse, {
      method: "GET",
      path: "/admin/api/drive/watch" + q({ root: homeRoot, path: "" }),
      headers: { accept: "text/event-stream", "stillfail-lang": "en" },
    });
    await sse.finish();
    const reader = new LineReader(sse);
    const head = await reader.line();
    assert.equal(head.status, 200, JSON.stringify(head));
    assert.equal(head.headers["content-type"], "text/event-stream");
    assert.equal(head.headers["cache-control"], "no-store");

    if (counted) assert.equal(watching(), base + 1);
    let told = "";
    const nextEvent = async (): Promise<string> => {
      while (!told.includes("\n\n")) {
        const c = await reader.chunk();
        if (c === null) throw new Error("the watch ended: " + told);
        told += c.toString("utf8");
      }
      const at = told.indexOf("\n\n");
      const ev = told.slice(0, at + 2);
      told = told.slice(at + 2);
      return ev.startsWith(":") ? nextEvent() : ev;
    };

    // Trigger a burst of writes in the watched folder and verify coalesced SSE delivery.
    const waiting = nextEvent();
    for (let i = 0; i < 4; i++) writeFileSync(join(homeRoot, `burst-${i}.txt`), `v${i}\n`);
    assert.equal(await waiting, "event: changed\ndata: {}\n\n");
    writeFileSync(join(homeRoot, "later.txt"), "later\n");
    assert.equal(await nextEvent(), "event: changed\ndata: {}\n\n");
    follower.conn.close(0, "gone");
    if (counted) await given("sse watch let go", () => (watching() === base ? true : null), station.err);
  } finally {
    await Promise.all([epFollow.close(), ep.close()]);
    await station.stop();
  }
});
