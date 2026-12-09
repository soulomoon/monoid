// Black-box HTTP member-door parity tests (Batch 7B): preview-redirect.test.ts
// (end-to-end HTTP 302 Location rewriting through GET /preview/:port/...: redirects to another authority
// keep their complete address; redirects to the previewed service rewrite to path, query, and fragment)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: preview proxy 302 Location keeps other authorities and rewrites same-service origins", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  let nextLocation = "";
  const service = createServer((_req, res) => {
    res.writeHead(302, { location: nextLocation }).end();
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  const svcPort = (service.address() as AddressInfo).port;
  const otherPort = svcPort === 30001 ? 30002 : 30001;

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

    const redirect = async (value: string): Promise<string | undefined> => {
      nextLocation = value;
      const r = await adminRaw(owner.conn, "GET", `/preview/${svcPort}/old/page`, { "stillfail-lang": "en" });
      assert.equal(r.status, 302, `expected 302 for ${value}, got ${r.status}: ${r.body.toString("utf8")}`);
      return Object.entries(r.headers).find(([k]) => k.toLowerCase() === "location")?.[1];
    };

    // 1. Redirects to another authority or relative URLs keep their exact address.
    for (const value of [
      `http://localhost:${otherPort}/login`,
      `https://127.0.0.1:${otherPort}/login`,
      `http://[::1]:${otherPort}/login`,
      `http://localhost:${svcPort}@example.test/login`,
      "https://example.test/login",
      "/new?x=1",
      "../login",
    ]) {
      assert.equal(await redirect(value), value, `other authority must stay unchanged: ${value}`);
    }

    // 2. Redirects to this previewed service rewrite to path, query, and fragment.
    for (const origin of [`http://localhost:${svcPort}`, `https://127.0.0.1:${svcPort}`, `http://[::1]:${svcPort}`]) {
      for (const [suffix, want] of [
        ["/new?x=1#part", "/new?x=1#part"],
        ["", "/"],
        ["?x=1", "/?x=1"],
        ["#part", "/#part"],
      ] as const) {
        assert.equal(await redirect(origin + suffix), want, `same-service redirect ${origin + suffix} must rewrite to ${want}`);
      }
    }
  } finally {
    await ep.close();
    service.close();
    service.closeAllConnections();
    await station.stop();
  }
});
