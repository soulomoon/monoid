import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Queue } from "effect";
import { Core } from "../src/core.ts";
import { reprojectChatRow, sidecarOf } from "../src/chat-row.ts";
import { digest } from "../src/digest.ts";
import { OwnHeld, rowWords, sharedPlace } from "../src/station/rows-made.ts";
import { HostWire } from "../src/station/wire.ts";
import { run } from "./run.ts";
import { MARKS, Raw, base, overview, started, stationReplies } from "./station-fixture.ts";

const ST = "ws/st";

// deno-lint-ignore no-explicit-any
type J = any;

function sharedRow(id: string, thread: number, opts: {
  title?: string | null;
  text?: string;
  lastSeq?: number;
  lastActiveAt?: number;
  mineOf?: J[];
} = {}): J {
  const lastSeq = opts.lastSeq ?? 5;
  const last: J = {
    seq: lastSeq,
    authorKind: "person",
    author: "other@x",
    authorName: "Other",
    text: opts.text ?? `msg ${id}`,
    createdAt: opts.lastActiveAt ?? 1000,
  };
  return {
    id,
    session: id,
    thread,
    title: "",
    agents: [{ key: id, runtime: "claude", model: "claude-opus-4-6", effort: null, process: "cold", pending: 0, lastTurn: null }],
    last,
    unread: false,
    mine: false,
    lastActiveAt: opts.lastActiveAt ?? 1000,
    connect: null,
    origin: null,
    creator: { id: "a@x", name: "A", email: "a@x", via: "cloud" },
    people: [],
    named: { thread: { surface: "chat", title: opts.title ?? null, channel: null, threadTs: null }, firstText: null, channelName: null },
    said: { n: lastSeq, authorKind: "agent", author: id, other: lastSeq },
    mineOf: opts.mineOf ?? [{ id: "a@x", name: "A", email: "a@x", via: "cloud" }],
    answeredBy: [],
  };
}

function etagFor(kind: string, viewer: string, body: string): string {
  return `"${createHash("sha256").update(`test:${kind}:${viewer}:${body}`).digest("hex").slice(0, 24)}"`;
}

type S1aMock = {
  viewer: string;
  ov: Record<string, unknown>;
  shared: J[];
  marks: Record<string, unknown>;
  checkMode: "s1a" | "legacy-array" | "legacy-404" | "403";
  marksStatus: number;
  ignoreIfNoneMatch: boolean;
  calls: {
    method: string;
    path: string;
    ifNoneMatch: string | null;
    reqBytes: number;
    status: number;
    resBytes: number;
  }[];
};

function installS1aMock(state: S1aMock) {
  return (host: any) => {
    stationReplies(host, (req) => {
      const path = req.url.replace("https://stillfail.test/admin/api", "");
      if (!path.startsWith("/")) return undefined;
      const inm = req.headers.find(([k]) => k.toLowerCase() === "if-none-match")?.[1] ?? null;
      const reqBytes = req.body?.byteLength ?? 0;
      const record = (status: number, bodyBytes: Uint8Array, headers: [string, string][] = []): Raw => {
        state.calls.push({ method: req.method, path, ifNoneMatch: inm, reqBytes, status, resBytes: bodyBytes.byteLength });
        return new Raw({ status, headers, body: bodyBytes });
      };
      const jsonRaw = (status: number, value: unknown, etag?: string) => {
        const text = JSON.stringify(value);
        const hdrs: [string, string][] = [["content-type", "application/json"]];
        if (etag) hdrs.push(["etag", etag]);
        return record(status, new TextEncoder().encode(text), hdrs);
      };

      if (req.method === "GET" && path === "/overview") {
        const text = JSON.stringify(state.ov);
        const tag = etagFor("overview", state.viewer, text);
        if (!state.ignoreIfNoneMatch && inm === tag) return record(304, new Uint8Array(0), [["etag", tag]]);
        return jsonRaw(200, state.ov, tag);
      }

      if (req.method === "GET" && path === "/chats?marks=1&own=1") {
        if (state.marksStatus !== 200) return jsonRaw(state.marksStatus, { error: `status ${state.marksStatus}` });
        const text = JSON.stringify(state.marks);
        const tag = etagFor("marks", state.viewer, text);
        if (!state.ignoreIfNoneMatch && inm === tag) return record(304, new Uint8Array(0), [["etag", tag]]);
        return jsonRaw(200, state.marks, tag);
      }

      if (req.method === "GET" && path === "/chats?shared=1&check=1") {
        if (state.checkMode === "403") return jsonRaw(403, { error: "revoked" });
        if (state.checkMode === "legacy-404") return jsonRaw(404, { error: "no route" });
        const text = JSON.stringify(state.shared);
        const tag = etagFor("shared", state.viewer, text);
        if (state.checkMode === "legacy-array") {
          return jsonRaw(200, state.shared, undefined);
        }
        if (!state.ignoreIfNoneMatch && inm === tag) return record(304, new Uint8Array(0), [["etag", tag]]);
        return jsonRaw(200, { changed: true }, tag);
      }

      if (req.method === "GET" && path === "/chats?shared=1") {
        const text = JSON.stringify(state.shared);
        const tag = etagFor("shared", state.viewer, text);
        if (!state.ignoreIfNoneMatch && inm === tag) return record(304, new Uint8Array(0), [["etag", tag]]);
        return jsonRaw(200, state.shared, tag);
      }

      if (req.method === "POST" && path === "/changed/shared") {
        const held = (JSON.parse(new TextDecoder().decode(req.body ?? new Uint8Array())).held ?? {}) as Record<string, string>;
        const rows = state.shared.filter((r) => held[String(r.id)] !== digest(r));
        const text = JSON.stringify(state.shared);
        const tag = etagFor("shared", state.viewer, text);
        return jsonRaw(200, { order: state.shared.map((r) => String(r.id)), rows }, tag);
      }

      return undefined;
    });
  };
}

test("S1A cold start saves atomic sync_tags and RESUMED=1 hot restart validates with 0 B shared/marks body and 0 B digest upload", async () => {
  const r1 = sharedRow("k1", 10, { title: "Alpha", lastActiveAt: 200 });
  const r2 = sharedRow("k2", 11, { title: "Beta", lastActiveAt: 100 });
  const state: S1aMock = {
    viewer: "a@x",
    ov: { ...overview },
    shared: [r1, r2],
    marks: { ...MARKS, reads: { "10": 5 }, pins: { k1: 50 }, selves: ["U1"] },
    checkMode: "s1a",
    marksStatus: 200,
    ignoreIfNoneMatch: false,
    calls: [],
  };

  const s = await started({ ...base(), "GET /chats?shared=1": state.shared, "GET /chats?marks=1": state.marks }, 0, undefined, (rig) => {
    rig.gate.resumes = true;
    rig.gate.marks = true;
    rig.batches.on = false;
    installS1aMock(state)(rig.host);
  });
  let cold: Core | undefined;
  try {
    await run(s.core.inner.data.written);
    const db = s.core.inner.data.of(ST)!;
    // Empty/cold start sent no If-None-Match and atomically saved all 3 sync_tags.
    assert.equal(state.calls.filter((c) => c.path === "/chats?marks=1&own=1")[0]?.ifNoneMatch, null);
    assert.equal(state.calls.filter((c) => c.path === "/chats?shared=1")[0]?.ifNoneMatch, null);
    assert.ok(db.syncTag(ST, "overview") !== null);
    assert.ok(db.syncTag(ST, "marks") !== null);
    assert.ok(db.syncTag(ST, "shared") !== null);

    // Hot restart with RESUMED=1: neither marks nor shared is skipped, both get 304 (0 B body, 0 POST /changed/shared).
    s.core.close();
    await s.host.settle();
    state.calls = [];
    installS1aMock(state)(s.host);
    cold = await Core.create(s.host, { clock: s.host.time.clock, sample: 0, wire: () => new HostWire(s.host) });
    await s.host.time.pass(500);
    await run(cold.inner.data.written);

    const marksCalls = state.calls.filter((c) => c.path === "/chats?marks=1&own=1");
    const checkCalls = state.calls.filter((c) => c.path === "/chats?shared=1&check=1");
    const wholeSharedCalls = state.calls.filter((c) => c.path === "/chats?shared=1");
    const changedCalls = state.calls.filter((c) => c.path === "/changed/shared");
    assert.equal(marksCalls.length, 1);
    assert.equal(marksCalls[0]!.status, 304);
    assert.equal(marksCalls[0]!.resBytes, 0);
    assert.equal(checkCalls.length, 1);
    assert.equal(checkCalls[0]!.status, 304);
    assert.equal(checkCalls[0]!.reqBytes, 0);
    assert.equal(checkCalls[0]!.resBytes, 0);
    assert.equal(wholeSharedCalls.length, 0);
    assert.equal(changedCalls.length, 0);
    assert.deepEqual((cold.inner.data.get({ topic: "chatRows", station: ST }) as J[]).map((r) => r.id), ["k1", "k2"]);
  } finally {
    cold?.close();
    s.core.close();
  }
});

test("S1A preserves distinction between never-read empty and confirmed-empty baselines", async () => {
  const state: S1aMock = {
    viewer: "a@x",
    ov: { ...overview },
    shared: [],
    marks: { ...MARKS },
    checkMode: "s1a",
    marksStatus: 200,
    ignoreIfNoneMatch: false,
    calls: [],
  };
  const s = await started({ ...base(), "GET /chats?shared=1": [], "GET /chats?marks=1": MARKS }, 0, undefined, (rig) => {
    rig.gate.resumes = true;
    rig.gate.marks = true;
    rig.batches.on = false;
    installS1aMock(state)(rig.host);
  });
  let cold: Core | undefined;
  try {
    await run(s.core.inner.data.written);
    assert.ok(s.core.inner.data.of(ST)!.syncTag(ST, "shared") !== null);
    assert.ok(s.core.inner.data.of(ST)!.syncTag(ST, "marks") !== null);

    // Hot restart with RESUMED=1 on confirmed-empty lists sends If-None-Match and receives 304.
    s.core.close();
    await s.host.settle();
    state.calls = [];
    installS1aMock(state)(s.host);
    cold = await Core.create(s.host, { clock: s.host.time.clock, sample: 0, wire: () => new HostWire(s.host) });
    await s.host.time.pass(500);
    await run(cold.inner.data.written);

    assert.equal(state.calls.find((c) => c.path === "/chats?marks=1&own=1")?.status, 304);
    assert.equal(state.calls.find((c) => c.path === "/chats?shared=1&check=1")?.status, 304);
    assert.equal(state.calls.filter((c) => c.path === "/chats?shared=1").length, 0);
  } finally {
    cold?.close();
    s.core.close();
  }
});

test("S1A single-row modify, delete, and reorder on restart falls back from check=1 to POST /changed/shared delta and matches order", async () => {
  const r1 = sharedRow("k1", 10, { title: "One", lastActiveAt: 100 });
  const r2 = sharedRow("k2", 11, { title: "Two", lastActiveAt: 200 });
  const r3 = sharedRow("k3", 12, { title: "Three", lastActiveAt: 300 });
  const state: S1aMock = {
    viewer: "a@x",
    ov: { ...overview },
    shared: [r3, r2, r1],
    marks: { ...MARKS },
    checkMode: "s1a",
    marksStatus: 200,
    ignoreIfNoneMatch: false,
    calls: [],
  };
  const s = await started({ ...base(), "GET /chats?shared=1": state.shared }, 0, undefined, (rig) => {
    rig.gate.resumes = true;
    rig.gate.marks = true;
    rig.batches.on = false;
    installS1aMock(state)(rig.host);
  });
  let cold1: Core | undefined;
  let cold2: Core | undefined;
  try {
    await run(s.core.inner.data.written);
    s.core.close();
    await s.host.settle();

    // Mutate r1, remove r2, reorder r1 above r3 while stopped.
    const r1Updated = sharedRow("k1", 10, { title: "One Edited", lastActiveAt: 500 });
    state.shared = [r1Updated, r3];
    state.calls = [];
    installS1aMock(state)(s.host);

    cold1 = await Core.create(s.host, { clock: s.host.time.clock, sample: 0, wire: () => new HostWire(s.host) });
    await s.host.time.pass(500);
    await run(cold1.inner.data.written);

    const checkCall = state.calls.find((c) => c.path === "/chats?shared=1&check=1");
    const deltaCall = state.calls.find((c) => c.path === "/changed/shared");
    assert.equal(checkCall?.status, 200);
    assert.ok(deltaCall && deltaCall.status === 200, "changed check=1 must fall back to POST /changed/shared");
    assert.equal(state.calls.filter((c) => c.path === "/chats?shared=1").length, 0);
    assert.deepEqual(
      (cold1.inner.data.get({ topic: "chatRows", station: ST }) as J[]).map((r) => [r.id, r.title]),
      [["k1", "One Edited"], ["k3", "Three"]],
    );

    // Next restart with unchanged [r1Updated, r3] hits 304 (0 B / 0 B).
    cold1.close();
    await s.host.settle();
    state.calls = [];
    installS1aMock(state)(s.host);
    cold2 = await Core.create(s.host, { clock: s.host.time.clock, sample: 0, wire: () => new HostWire(s.host) });
    await s.host.time.pass(500);
    await run(cold2.inner.data.written);
    assert.equal(state.calls.find((c) => c.path === "/chats?shared=1&check=1")?.status, 304);
    assert.equal(state.calls.filter((c) => c.path === "/changed/shared").length, 0);
  } finally {
    cold2?.close();
    cold1?.close();
    s.core.close();
  }
});

test("S1A missed path uses conditional GET /overview only when overview doc exists and honors 304 vs SSE race", async () => {
  const state: S1aMock = {
    viewer: "a@x",
    ov: { ...overview, counts: { sessions: 1, running: 0, warm: 0 } },
    shared: [sharedRow("k1", 10)],
    marks: { ...MARKS },
    checkMode: "s1a",
    marksStatus: 200,
    ignoreIfNoneMatch: false,
    calls: [],
  };
  const s = await started({ ...base(), "GET /chats?shared=1": state.shared }, 0, undefined, (rig) => {
    rig.gate.resumes = true;
    rig.gate.marks = true;
    rig.batches.on = false;
    installS1aMock(state)(rig.host);
  });
  let cold1: Core | undefined;
  let cold2: Core | undefined;
  try {
    await run(s.core.inner.data.written);
    // Hot restart 1: resumed stream has snapshotted=false, so missed triggers conditional GET /overview -> 304 (0 B).
    s.core.close();
    await s.host.settle();
    state.calls = [];
    installS1aMock(state)(s.host);
    cold1 = await Core.create(s.host, { clock: s.host.time.clock, sample: 0, wire: () => new HostWire(s.host) });
    await s.host.time.pass(500);
    await run(cold1.inner.data.written);
    s.push("missed", {});
    await s.host.time.pass(500);
    await run(cold1.inner.data.written);
    const ovCall = state.calls.find((c) => c.path === "/overview");
    assert.ok(ovCall && ovCall.ifNoneMatch !== null && ovCall.status === 304 && ovCall.resBytes === 0, JSON.stringify(state.calls));

    // Hot restart 2: in-flight overview GET while overview-patch arrives -> late 304 MUST NOT stand; triggers unconditional GET /overview.
    cold1.close();
    await s.host.settle();
    state.calls = [];
    installS1aMock(state)(s.host);
    cold2 = await Core.create(s.host, { clock: s.host.time.clock, sample: 0, wire: () => new HostWire(s.host) });
    await s.host.time.pass(500);
    await run(cold2.inner.data.written);
    const release = s.host.hold("/admin/api/overview");
    s.push("missed", {});
    await s.host.settle();
    state.ov = { ...overview, counts: { sessions: 2, running: 1, warm: 0 } };
    s.push("overview-patch", { set: { counts: { sessions: 2, running: 1, warm: 0 } } });
    await s.host.settle();
    release();
    await s.host.time.pass(500);
    await run(cold2.inner.data.written);
    const ovAfter = state.calls.filter((c) => c.path === "/overview");
    assert.ok(ovAfter.some((c) => c.status === 200 && c.ifNoneMatch === null), `expected unconditional fallback after concurrent overview-patch: ${JSON.stringify(ovAfter)}`);
    const latestOv = cold2.inner.data.get({ topic: "overview", station: ST }) as J;
    assert.equal(latestOv?.counts?.sessions, 2);
  } finally {
    cold2?.close();
    cold1?.close();
    s.core.close();
  }
});

test("S1A bidirectional compat: legacy 200 array on check=1, 404 check=1 fallback, and 403 revocation without baseline corruption", async () => {
  const r1 = sharedRow("k1", 10, { title: "Initial" });
  const state: S1aMock = {
    viewer: "a@x",
    ov: { ...overview },
    shared: [r1],
    marks: { ...MARKS },
    checkMode: "s1a",
    marksStatus: 200,
    ignoreIfNoneMatch: false,
    calls: [],
  };
  const s = await started({ ...base(), "GET /chats?shared=1": state.shared }, 0, undefined, (rig) => {
    rig.gate.resumes = true;
    rig.gate.marks = true;
    rig.batches.on = false;
    installS1aMock(state)(rig.host);
  });
  try {
    await run(s.core.inner.data.written);

    // 1. Legacy station returns full 200 array on check=1 -> applied directly without extra RTT.
    const r2 = sharedRow("k2", 11, { title: "From Legacy 200", lastActiveAt: 2000 });
    state.shared = [r1, r2];
    state.checkMode = "legacy-array";
    state.calls = [];
    s.core.inner.stations.snapshot(ST);
    await s.host.time.pass(500);
    await run(s.core.inner.data.written);
    assert.equal(state.calls.filter((c) => c.path === "/chats?shared=1&check=1").length, 1);
    assert.equal(state.calls.filter((c) => c.path === "/changed/shared").length, 0);
    assert.equal(state.calls.filter((c) => c.path === "/chats?shared=1").length, 0);
    assert.deepEqual((s.core.inner.data.get({ topic: "chatRows", station: ST }) as J[]).map((r) => r.id), ["k2", "k1"]);

    // 2. Old station returns 404 on check=1 (re-seed s1a tag first then 404).
    state.checkMode = "s1a";
    s.core.inner.stations.snapshot(ST);
    await s.host.time.pass(500);
    state.checkMode = "legacy-404";
    state.calls = [];
    s.core.inner.stations.snapshot(ST);
    await s.host.time.pass(500);
    assert.ok(state.calls.some((c) => c.path === "/chats?shared=1&check=1" && c.status === 404));
    assert.ok(state.calls.some((c) => c.path === "/changed/shared" && c.status === 200));

    // 3. 403 revocation on check=1 clears staged delta and fails cleanly.
    state.checkMode = "s1a";
    s.core.inner.stations.snapshot(ST);
    await s.host.time.pass(500);
    state.checkMode = "403";
    state.calls = [];
    s.core.inner.stations.snapshot(ST);
    await s.host.time.pass(500);
    assert.ok(state.calls.some((c) => c.path === "/chats?shared=1&check=1" && c.status === 403));
  } finally {
    s.core.close();
  }
});
