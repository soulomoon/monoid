import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Admin } from "../src/api/admin.ts";
import { overview } from "../src/api/overview.ts";
import type { Request } from "../src/api/request.ts";
import type { Lang } from "../src/ops/i18n.ts";
import { Readers } from "../src/read/pool.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { Hub } from "../src/sessions/hub.ts";
import { InternalChat } from "../src/sessions/internal.ts";
import { Store, newMessage } from "../src/store/store.ts";
import { FakeDriver } from "./hub-fakes.ts";
import { REFERENCE } from "./reference.ts";

function setup() {
  const prevTestHost = process.env.STILLFAIL_TEST_HOST;
  const data = mkdtempSync(join(tmpdir(), "s1a-cond-"));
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
  const cloud = { state: null } as any;
  const admin = new Admin(readers, {
    store,
    cloud,
    agents: {
      hub,
      overview: (viewer: any, lang: Lang) => overview({ store, hub, cloud, config: () => config }, viewer, lang),
    } as any,
  });

  const alice = { sub: "u-alice", email: "alice@example.com", name: "Alice", role: "member", workspace: "ws-a", device: "d1", home: false };
  const handle = (
    method: string,
    path: string,
    query: [string, string][] = [],
    headers: Record<string, string> = {},
    body: unknown = undefined,
    viewer = alice,
    lang: Lang = "en",
  ) => {
    const req: Request = {
      method,
      path,
      query,
      headers,
      body: Buffer.from(body === undefined ? "" : JSON.stringify(body)),
      viewer,
      lang,
    };
    return admin.handle(req);
  };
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
  return { store, handle, close, alice };
}

test("S1A GET /overview emits ETag after runtime/viewer projection and returns 304 on matching If-None-Match", async () => {
  const rig = setup();
  try {
    const first = await rig.handle("GET", "/overview", [], { "stillfail-runtimes": "claude,codex" });
    assert.equal(first.status, 200, String(first.body));
    const etag1 = first.headers?.etag;
    assert.ok(etag1 && etag1.startsWith('"'), `expected quoted ETag, got ${etag1}`);

    const hit = await rig.handle("GET", "/overview", [], {
      "stillfail-runtimes": "codex,claude",
      "if-none-match": `W/"other", ${etag1}`,
    });
    assert.equal(hit.status, 304);
    assert.ok(Buffer.isBuffer(hit.body));
    assert.equal(hit.body.byteLength, 0);
    assert.equal(hit.headers?.etag, etag1);

    // Different viewer permission/workspace or runtime set invalidates ETag.
    const roleDiff = await rig.handle("GET", "/overview", [], {
      "stillfail-runtimes": "claude,codex",
      "if-none-match": etag1,
    }, undefined, { ...rig.alice, role: "owner" });
    assert.equal(roleDiff.status, 200);
    assert.notEqual(roleDiff.headers?.etag, etag1);

    const rtDiff = await rig.handle("GET", "/overview", [], {
      "stillfail-runtimes": "claude",
      "if-none-match": etag1,
    });
    assert.equal(rtDiff.status, 200);
    assert.notEqual(rtDiff.headers?.etag, etag1);

    // Legacy caller without If-None-Match receives full 200 JSON + ETag.
    const legacy = await rig.handle("GET", "/overview", [], { "stillfail-runtimes": "claude,codex" });
    assert.equal(legacy.status, 200);
    assert.equal(legacy.headers?.etag, etag1);
    assert.ok(JSON.parse(String(legacy.body)).viewer !== undefined);
  } finally {
    await rig.close();
  }
});

test("S1A GET /chats?marks=1&own=1 returns 304 empty body on unchanged marks and invalidates on mark/viewer change", async () => {
  const rig = setup();
  try {
    rig.store.insertSession({ key: "s1", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: "s1", createdAt: 1, lastActiveAt: 100, ws: "ws-a" } as any);
    const th = rig.store.openThread("ember", "CHAT", "s1", "Chat 1", null).id;
    rig.store.joinThread(th, "s1", "ember");
    rig.store.insertMessage({ ...newMessage(th, "1", "person", "alice@example.com", "hi"), at: 100 } as any);
    rig.store.insertMessage({ ...newMessage(th, "2", "agent", "s1", "hello"), at: 101 } as any);

    const m1 = await rig.handle("GET", "/chats", [["marks", "1"], ["own", "1"]]);
    assert.equal(m1.status, 200, String(m1.body));
    const etag1 = m1.headers?.etag;
    assert.ok(etag1 && etag1.startsWith('"'));

    const hit = await rig.handle("GET", "/chats", [["marks", "1"], ["own", "1"]], { "if-none-match": etag1 });
    assert.equal(hit.status, 304);
    assert.ok(Buffer.isBuffer(hit.body));
    assert.equal(hit.body.byteLength, 0);
    assert.equal(hit.headers?.etag, etag1);

    // Scoped marks (&thread=...) must NOT return 304 under whole-marks ETag.
    const scoped = await rig.handle("GET", "/chats", [["marks", "1"], ["own", "1"], ["thread", String(th)]], { "if-none-match": etag1 });
    assert.equal(scoped.status, 200);

    // Different viewer identity must miss ETag -> 200.
    const bob = { ...rig.alice, sub: "u-bob", email: "bob@example.com" };
    const bobRes = await rig.handle("GET", "/chats", [["marks", "1"], ["own", "1"]], { "if-none-match": etag1 }, undefined, bob);
    assert.equal(bobRes.status, 200);
    assert.notEqual(bobRes.headers?.etag, etag1);

    // Updating a mark invalidates ETag for Alice.
    const putRead = await rig.handle("PUT", `/threads/${th}/read`, [], {}, { n: 2 });
    assert.equal(putRead.status, 200);
    const m2 = await rig.handle("GET", "/chats", [["marks", "1"], ["own", "1"]], { "if-none-match": etag1 });
    assert.equal(m2.status, 200);
    assert.notEqual(m2.headers?.etag, etag1);
    const hit2 = await rig.handle("GET", "/chats", [["marks", "1"], ["own", "1"]], { "if-none-match": m2.headers!.etag! });
    assert.equal(hit2.status, 304);
    assert.ok(Buffer.isBuffer(hit2.body));
    assert.equal(hit2.body.byteLength, 0);
  } finally {
    await rig.close();
  }
});

test("S1A GET /chats?shared=1&check=1, GET /chats?shared=1, and POST /changed/shared share consistent ETags and 0B 304", async () => {
  const rig = setup();
  try {
    rig.store.insertSession({ key: "s1", connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: "s1", createdAt: 1, lastActiveAt: 100, ws: "ws-a" } as any);
    const th = rig.store.openThread("ember", "CHAT", "s1", "Shared 1", null).id;
    rig.store.joinThread(th, "s1", "ember");
    rig.store.insertMessage({ ...newMessage(th, "1", "person", "alice@example.com", "one"), at: 100 } as any);

    const whole = await rig.handle("GET", "/chats", [["shared", "1"]], { "stillfail-runtimes": "claude,codex" }, undefined, rig.alice, "en");
    assert.equal(whole.status, 200, String(whole.body));
    const etag1 = whole.headers?.etag;
    assert.ok(etag1 && etag1.startsWith('"'));

    // check=1 with matching If-None-Match -> 304, 0 B body.
    const checkHit = await rig.handle("GET", "/chats", [["shared", "1"], ["check", "1"]], {
      "stillfail-runtimes": "claude,codex",
      "if-none-match": etag1,
    }, undefined, rig.alice, "en");
    assert.equal(checkHit.status, 304);
    assert.ok(Buffer.isBuffer(checkHit.body));
    assert.equal(checkHit.body.byteLength, 0);
    assert.equal(checkHit.headers?.etag, etag1);

    // POST /changed/shared also emits identical ETag (and 304 when matching).
    const changed = await rig.handle("POST", "/changed/shared", [], { "stillfail-runtimes": "claude,codex" }, { held: {} }, rig.alice, "en");
    assert.equal(changed.status, 200);
    assert.equal(changed.headers?.etag, etag1);

    // Mutate message -> check=1 with old ETag returns tiny {"changed":true} (never full array!) and new ETag.
    rig.store.insertMessage({ ...newMessage(th, "2", "agent", "s1", "two"), at: 200 } as any);
    const checkMiss = await rig.handle("GET", "/chats", [["shared", "1"], ["check", "1"]], {
      "stillfail-runtimes": "claude,codex",
      "if-none-match": etag1,
    }, undefined, rig.alice, "en");
    assert.equal(checkMiss.status, 200);
    assert.deepEqual(JSON.parse(String(checkMiss.body)), { changed: true });
    const etag2 = checkMiss.headers?.etag;
    assert.ok(etag2 && etag2 !== etag1);

    // Language or runtime-set change invalidates check=1 even if DB did not change.
    const langMiss = await rig.handle("GET", "/chats", [["shared", "1"], ["check", "1"]], {
      "stillfail-runtimes": "claude,codex",
      "if-none-match": etag2,
    }, undefined, rig.alice, "zh");
    assert.equal(langMiss.status, 200);
    assert.deepEqual(JSON.parse(String(langMiss.body)), { changed: true });
    assert.notEqual(langMiss.headers?.etag, etag2);

    const rtMiss = await rig.handle("GET", "/chats", [["shared", "1"], ["check", "1"]], {
      "stillfail-runtimes": "codex",
      "if-none-match": etag2,
    }, undefined, rig.alice, "en");
    assert.equal(rtMiss.status, 200);
    assert.deepEqual(JSON.parse(String(rtMiss.body)), { changed: true });
    assert.notEqual(rtMiss.headers?.etag, etag2);
  } finally {
    await rig.close();
  }
});
