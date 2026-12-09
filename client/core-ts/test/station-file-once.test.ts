// A whole file asked again while it is coming (a preview closed and opened again, an image put up anew) waits for the read
// going, told how far it has come, rather than being brought again beside it: a desktop app had six images coming fifteen
// times at once from a station, each at a fifteenth of the line (2026-10-28).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { chatKeptId } from "../src/drive-kept.ts";
import type { HttpResponse } from "../src/host.ts";
import { call } from "./helpers.ts";
import { base, started, stationLater } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;

test("a_whole_file_asked_again_while_it_comes_is_read_once", async () => {
  const { host, core } = await started(base());
  const asked: string[] = [];
  let answer: ((r: HttpResponse) => void) | null = null;
  stationLater(host, (req) => {
    if (!req.url.includes("/admin/api/sessions/k1/files?")) return undefined;
    asked.push(req.url);
    return new Promise<HttpResponse>((resolve) => (answer = resolve));
  });
  const ui = core.connect();
  call(core, ui, 1, "station.file", { station: "ws/st", key: "k1", name: "a.png", progress: true });
  await host.settle();
  call(core, ui, 2, "station.file", { station: "ws/st", key: "k1", name: "a.png", progress: true });
  await host.settle();
  assert.equal(asked.length, 1, "asked of the station once");
  answer!({ status: 200, headers: [["content-type", "image/png"]], body: new Uint8Array([1, 2, 3]) });
  await host.settle();
  await host.settle();
  const done = host.takeEmitted().map(([, m]) => m as J).filter((m) => (m.id === 1 || m.id === 2) && ("ok" in m || "error" in m));
  assert.deepEqual(done.map((m) => [m.id, m.ok?.type, m.error?.message]).sort(), [[1, "image/png", undefined], [2, "image/png", undefined]]);
  // each its own bytes, whole: the page takes those it is given away (the web's worker; FakeHost.emit too)
  for (const id of [1, 2]) assert.deepEqual([...(done.find((m) => m.id === id)?.bytes ?? [])], [1, 2, 3], `file ${id}`);
  // Come and gone: asked again, it is read again.
  call(core, ui, 3, "station.file", { station: "ws/st", key: "k1", name: "a.png" });
  await host.settle();
  assert.equal(asked.length, 2);
  core.close();
});

test("station.file progress frames and terminal ok carry conn/authGen and emit initial onHead + real total for keep(size=0) and preview", async () => {
  const { host, core } = await started(base());
  const ui = core.connect();
  // Establish auth handshake so conn > 0 and wire auth stamping is active (same as production UI).
  call(core, ui, 1, "client.syncAuth", {});
  await host.settle();
  const hs = host.takeEmitted().map(([, m]) => m as J).find((m) => m.auth && typeof m.auth.conn === "number");
  assert.ok(hs && hs.auth.conn > 0, "handshake conn established");
  const conn = hs.auth.conn as number;

  // 1) Whole thumbnail with progress:true — emits initial & completion progress + ok, all with conn/authGen.
  const thumbBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  stationLater(host, (req) => {
    if (req.url.includes("/admin/api/sessions/k1/files?name=thumb.png&thumb=1")) {
      return Promise.resolve({
        status: 200,
        headers: [["content-type", "image/png"], ["content-length", String(thumbBytes.length)]],
        body: thumbBytes,
      });
    }
    if (req.url.includes("/admin/api/sessions/k1/parts?name=unknown-size.png")) {
      return Promise.resolve({
        status: 200,
        headers: [["content-type", "image/png"], ["stillfail-total", "12"]],
        body: new Uint8Array(12).fill(7),
      });
    }
    if (req.url.includes("/admin/api/sessions/k1/parts?name=big.png") && req.url.includes("thumb=2")) {
      return Promise.resolve({
        status: 200,
        headers: [["content-type", "image/webp"], ["stillfail-total", "4000"], ["stillfail-preview", "3"]],
        body: new Uint8Array(4000).fill(9),
      });
    }
    return undefined;
  });

  call(core, ui, 10, "station.file", { station: "ws/st", key: "k1", name: "thumb.png", thumb: true, progress: true });
  await host.settle();
  await host.settle();
  const thumbFrames = host.takeEmitted().map(([, m]) => m as J).filter((m) => m.id === 10);
  const thumbProg = thumbFrames.filter((m) => "value" in m);
  const thumbOk = thumbFrames.find((m) => "ok" in m);
  assert.ok(thumbProg.length >= 1, "thumb emits progress frames");
  assert.equal(thumbProg[0].value.loaded, 0);
  assert.equal(thumbProg[0].value.total, thumbBytes.length);
  for (const f of [...thumbProg, thumbOk]) {
    assert.equal(f.conn, conn, "thumb frame carries conn");
    assert.equal(typeof f.authGen, "number", "thumb frame carries authGen");
  }

  // 2) keep:true with unknown size:0 — must emit initial onHead {loaded:0, total:12} and never total:0!
  call(core, ui, 11, "station.file", { station: "ws/st", key: "k1", name: "unknown-size.png", keep: true, size: 0, progress: true });
  await host.settle();
  await host.settle();
  const keepFrames = host.takeEmitted().map(([, m]) => m as J).filter((m) => m.id === 11);
  const keepProg = keepFrames.filter((m) => "value" in m);
  const keepOk = keepFrames.find((m) => "ok" in m);
  assert.ok(keepProg.length >= 2, `keep(size=0) emits initial onHead + chunk progress: ${JSON.stringify(keepProg)}`);
  assert.deepEqual(keepProg[0].value, { loaded: 0, total: 12 });
  assert.deepEqual(keepProg[keepProg.length - 1].value, { loaded: 12, total: 12 });
  for (const f of keepProg) assert.notEqual(f.value.total, 0, "keep(size=0) must never report total: 0");
  for (const f of [...keepProg, keepOk]) {
    assert.equal(f.conn, conn);
    assert.equal(typeof f.authGen, "number");
  }

  // 3) keep:true, preview:true — emits initial onHead {loaded:0, total:4000} + completion progress + ok with conn/authGen.
  call(core, ui, 12, "station.file", { station: "ws/st", key: "k1", name: "big.png", keep: true, size: 1_000_000, preview: true, progress: true });
  await host.settle();
  await host.settle();
  const pvFrames = host.takeEmitted().map(([, m]) => m as J).filter((m) => m.id === 12);
  const pvProg = pvFrames.filter((m) => "value" in m);
  const pvOk = pvFrames.find((m) => "ok" in m);
  assert.ok(pvProg.length >= 2, `preview emits initial onHead + chunk progress: ${JSON.stringify(pvProg)}`);
  assert.deepEqual(pvProg[0].value, { loaded: 0, total: 4000 });
  assert.deepEqual(pvProg[pvProg.length - 1].value, { loaded: 4000, total: 4000 });
  assert.equal(pvOk?.ok?.preview, true);
  for (const f of [...pvProg, pvOk]) {
    assert.equal(f.conn, conn);
    assert.equal(typeof f.authGen, "number");
  }

  core.close();
});

test("station.file keep: a cached prefix stays counted when the resumed range header arrives", async () => {
  const { host, core } = await started(base());
  try {
    const ui = core.connect();
    const args = { station: "ws/st", key: "k1", name: "resume.png", keep: true, progress: true, size: 10_000 };
    const prefix = 6_000;
    const id = chatKeptId(args.station, args.key, args.name);
    await Effect.runPromise(core.inner.driveKept.keep(id, "chat", 0, args.size, "image/png", 0, new Uint8Array(prefix)));
    stationLater(host, (request) => {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/sessions/k1/parts") || url.searchParams.get("name") !== args.name) return undefined;
      assert.equal(url.searchParams.get("offset"), String(prefix));
      return Promise.resolve({
        status: 200,
        headers: [["content-type", "image/png"], ["stillfail-total", String(args.size)]],
        body: new Uint8Array(args.size - prefix),
      });
    });

    call(core, ui, 10, "station.file", args);
    await host.settle();
    const frames = host.takeEmitted().map(([, m]) => m as { id?: number; value?: { loaded: number; total?: number | null }; bytes?: Uint8Array }).filter((m) => m.id === 10);
    assert.equal(frames.at(-1)?.bytes?.length, args.size);
    const loaded = frames.flatMap((m) => m.value ? [m.value.loaded] : []);
    assert.equal(loaded[0], prefix);
    assert.deepEqual(loaded, [...loaded].sort((a, b) => a - b));
  } finally {
    core.close();
  }
});
