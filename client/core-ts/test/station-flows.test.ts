// The Rust core's station/tests.rs, ported (same names; the checks as the TS core's design has them: the station is
// read into records by its sync, and its topics read only those). The Rust tests drove the station
// module with a fake wire and sink; these drive a core over the host's fetch (station-fixture.ts).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { Decompress } from "fzstd";
import { test } from "node:test";
import { Effect, Queue } from "effect";
import { dbName, HEARD_FLUSH_MS } from "../src/data.ts";
import { NodeSql } from "../src/hosts/node-sql.ts";
import { Core } from "../src/core.ts";
import { CoreError, HostError } from "../src/error.ts";
import { encode, request } from "../src/ops.ts";
import { topicKey } from "../src/protocol.ts";
import { StationAddr } from "../src/station/addr.ts";
import { SseParser } from "../src/sse.ts";
import { run } from "./run.ts";
import { Raw, base, chatsOf, entries, entry, overview, session, started, status, stationLater, stationReplies, threadView } from "./station-fixture.ts";
import { merge } from "../src/entries.ts";
import { answers as callAnswer, apply, call, readsOf, subscribe, v } from "./helpers.ts";
import { COALESCE_MS, EVICT_AFTER_MS } from "../src/store.ts";
import { dayOf, usageHistoryRange } from "../src/station/usage-part.ts";
import { LAST_SEEN } from "../src/station/link.ts";
import { CHANGES_RETRY_MS, EVENTS_COALESCE_MS, LINK_KEY, LONG_MISSES, OFFLINE_RETRY_MS, READ_RETRY_MS, RECONNECT_MAX_MS, RECONNECT_MS, STREAM_IDLE_MS, retryAfter } from "../src/station/sync.ts";
import { digest } from "../src/digest.ts";
import { Priority } from "../src/sync/scheduler.ts";
import { LIMITED_MS } from "../src/sync/limited.ts";
import { card } from "../src/views/brief.ts";
import * as present from "../src/present.ts";
import { holdLanguage, t } from "../src/i18n.ts";
import { JSON_IDLE_MS, SOCKET_OPEN_MS } from "../src/station/requests.ts";
import { HostWire, concat, encodeFrame, readAll, takeFrames, type HubStatus, type LinkNet } from "../src/station/wire.ts";
import { NET_EVERY_MS } from "../src/station/topics.ts";
import { apply as applyOps, type Op } from "../src/delta.ts";
import { jsonResponse, type FakeHost } from "../src/testing.ts";
import { parse } from "../src/markdown.ts";
import { wordsIn } from "./md-words.ts";

const gets = (host: FakeHost, path: string) => host.requests.flatMap(readsOf).filter((url) => url.endsWith(path)).length;
const text = (b: Uint8Array | null | undefined) => (b === undefined || b === null ? undefined : new TextDecoder().decode(b));

// deno-lint-ignore no-explicit-any
type J = any;
const ST = "ws/st";
const remote = () => StationAddr.parse(ST);
const op = (name: string, params: J) => request(name, { station: ST, ...params })!;
const failure = async (e: Effect.Effect<unknown, CoreError>) => {
  const r = await Effect.runPromise(Effect.result(e));
  assert.equal(r._tag, "Failure");
  return (r as { failure: CoreError }).failure;
};

test("parses_addresses", () => {
  assert.deepEqual([remote().workspace, remote().station], ["ws", "st"]);
  assert.equal(remote().toString(), "ws/st");
  for (const bad of ["", "ws", "/st", "ws/", "a/b/c", "Local"]) {
    assert.throws(() => StationAddr.parse(bad), (e: CoreError) => e.code === "invalid_params", bad);
  }
  // A station's own page, still in kept links and prefs: gone, said so.
  assert.throws(() => StationAddr.parse("local"), (e: CoreError) => e.code === "gone");
});

test("parses_sse_across_chunks", () => {
  const p = new SseParser();
  const bytes = (s: string) => new TextEncoder().encode(s);
  assert.deepEqual(p.feed(bytes("retry: 2000\n\n: ping\n\nevent: sess")), []);
  assert.deepEqual(p.feed(bytes('ion\r\ndata: {"key":"a"}\r\n\r\ndata: x\ndata:y\n\nevent: e\n')), [
    ["session", '{"key":"a"}'],
    ["message", "x\ny"],
  ]);
  const text = bytes("data: 你好\n\n");
  assert.deepEqual(p.feed(text.slice(0, 7)), []);
  assert.deepEqual(p.feed(text.slice(7)), [["e", "你好"]]);
});

test("encodes_like_the_web", () => {
  assert.equal(encode("a b/ç!"), "a%20b%2F%C3%A7!");
});

test("maps_request_errors", async () => {
  const { host, core } = await started({
    ...base(),
    "GET /overview": { connects: [] },
    "POST /sessions/k/stop": status(403, { error: "没有权限" }),
    "GET /host": status(500, "oops"),
  });
  const requests = core.inner.stations.requests;
  assert.deepEqual(await run(requests.call(remote(), "GET", "/overview", null)), { connects: [] });
  let e = await failure(core.inner.stations.perform(op("session.stop", { key: "k" }), null));
  assert.deepEqual([e.code, e.message, e.status], ["http_403", "没有权限", 403]);
  e = await failure(requests.call(remote(), "GET", "/host", null));
  assert.deepEqual([e.code, e.message, e.status], ["http_500", "请求失败（500）", 500]);
  // A bodyless named operation stays bodyless.
  const stop = host.requests.find((r) => r.url.endsWith("/sessions/k/stop"))!;
  assert.equal(stop.body?.length ?? 0, 0);
  core.close();
});

test("uploads_and_reads_files", async () => {
  const { host, core } = await started({
    ...base(),
    "POST /uploads?name=a%20b.png": { name: "a b.png" },
    "GET /sessions/k/files?name=x": status(404, { error: "文件不存在" }),
  });
  const requests = core.inner.stations.requests;
  const saved = (await run(requests.upload(remote(), "a b.png", new Uint8Array([1, 2, 3]), null))) as J;
  assert.equal(saved.name, "a b.png");
  assert.deepEqual([...host.requests.find((r) => r.url.includes("/uploads"))!.body!], [1, 2, 3]);
  const e = await failure(requests.file(remote(), "k", "x", false, () => {}, null));
  assert.deepEqual([e.message, e.status], ["无法读取文件", 404]);
  core.close();
});

test("uploads_in_parts_and_whole_to_a_station_before_parts", async () => {
  const { host, core } = await started({
    ...base(),
    "POST /uploads/parts?id=abcdefgh12&name=a.bin&size=3&offset=0": { have: 3, file: { name: "a.bin", path: "/u/a.bin", size: 3 } },
    "POST /uploads?name=b.bin": { name: "b.bin", path: "/u/b.bin", size: 4 },
  });
  const requests = core.inner.stations.requests;
  assert.deepEqual(await run(requests.uploadPart(remote(), { id: "abcdefgh12", name: "a.bin", size: 3, offset: 0 }, new Uint8Array([1, 2, 3]), null)), { have: 3, file: { name: "a.bin", path: "/u/a.bin", size: 3 } });
  // A station from before parts (404): the parts are kept here, and the whole file goes in one upload.
  const q = { id: "oldstation", name: "b.bin", size: 4 };
  assert.deepEqual(await run(requests.uploadPart(remote(), { ...q, offset: 0 }, new Uint8Array([1, 2]), null)), { have: 2 });
  assert.deepEqual(await run(requests.uploadPart(remote(), { ...q, offset: 0 + 9 }, new Uint8Array([9]), null)), { have: 2 });
  assert.deepEqual(await run(requests.uploadPart(remote(), { ...q, offset: 2 }, new Uint8Array([3, 4]), null)), { have: 4, file: { name: "b.bin", path: "/u/b.bin", size: 4 } });
  assert.deepEqual([...host.requests.find((r) => r.url.includes("/uploads?name=b.bin"))!.body!], [1, 2, 3, 4]);
  // Too big for it: said so.
  const e = await failure(requests.uploadPart(remote(), { id: "toobig1234", name: "c.bin", size: 60 * 1024 * 1024, offset: 0 }, new Uint8Array([1]), null));
  assert.equal(e.status, 413);
  core.close();
});

test("fetches_a_file_in_parts_and_a_poster", async () => {
  const { core, host } = await started({
    ...base(),
    "GET /sessions/k/parts?name=old.mp4&offset=0&length=4": status(404, { error: "no route GET /sessions/k/parts" }),
    "GET /sessions/k/parts?name=gone.mp4&offset=0&length=4": status(404, { error: "文件不存在" }),
    "GET /sessions/k/poster?name=v.mp4": "jpeg",
  });
  stationReplies(host, (req) => req.url.endsWith("/sessions/k/parts?name=v.mp4&offset=0&length=4")
    ? new Raw({ status: 200, headers: [["stillfail-total", "8"]], body: new TextEncoder().encode("abcd") })
    : undefined);
  const requests = core.inner.stations.requests;
  const got = await run(requests.filePart(remote(), "k", "v.mp4", 0, 4, null));
  assert.equal(new TextDecoder().decode(got.bytes), "abcd");
  // A station from before parts, and a file that is not there, apart.
  assert.equal((await failure(requests.filePart(remote(), "k", "old.mp4", 0, 4, null))).code, "unsupported");
  assert.equal((await failure(requests.filePart(remote(), "k", "gone.mp4", 0, 4, null))).code, "http_404");
  assert.equal(new TextDecoder().decode((await run(requests.poster(remote(), "k", "v.mp4", null)))!), JSON.stringify("jpeg"));
  assert.equal(await run(requests.poster(remote(), "k", "none.mp4", null)), null);
  core.close();
});

test("tells_how_far_a_file_has_come", async () => {
  const big = "x".repeat(300 * 1024);
  const { core } = await started({ ...base(), "GET /sessions/k/files?name=big": big });
  const heard: [number, number | null][] = [];
  const [, bytes] = await run(core.inner.stations.requests.file(remote(), "k", "big", false, (loaded, total) => heard.push([loaded, total]), null));
  // At the start, then once past 64 KB (the size not given, it comes in one chunk here).
  assert.deepEqual(heard, [[0, null], [bytes.length, null]]);
  core.close();
});

test("tells_how_far_a_small_file_has_come", async () => {
  // A chat's thumbnail (13 KB, its size said) coming in pieces: told on its way, not only 0 until it is all here.
  const whole = 13249;
  class Pieces extends HostWire {
    override request(...args: Parameters<HostWire["request"]>) {
      if (!args[1].path.includes("/sessions/k/files?name=thumb")) return super.request(...args);
      let at = 0;
      return Effect.succeed({
        status: 200,
        headers: [["content-type", "image/png"], ["content-length", String(whole)]] as [string, string][],
        via: null,
        body: { take: Effect.sync(() => {
          if (at >= whole) return null;
          const n = Math.min(1400, whole - at);
          at += n;
          return new Uint8Array(n).fill(7);
        }) },
      });
    }
  }
  const { core } = await started(base(), 0, (h) => new Pieces(h));
  try {
    const heard: [number, number | null][] = [];
    const [, bytes] = await run(core.inner.stations.requests.file(remote(), "k", "thumb", true, (loaded, total) => heard.push([loaded, total]), null));
    assert.equal(bytes.length, whole);
    assert.deepEqual(heard[0], [0, whole]);
    assert.ok(heard.some(([loaded, total]) => loaded > 0 && loaded < whole && total === whole), JSON.stringify(heard));
    // (a twentieth at a time: never more than some twenty times)
    assert.ok(heard.length <= 22, JSON.stringify(heard));
  } finally { core.close(); }
});

test("tells_how_far_a_part_has_come", async () => {
  const big = "x".repeat(300 * 1024);
  const { core } = await started({ ...base(), "GET /sessions/k/parts?name=big&offset=0&length=4194304": big });
  const heard: number[] = [];
  const got = await run(core.inner.stations.requests.filePart(remote(), "k", "big", 0, 4194304, null, (loaded) => heard.push(loaded)));
  // Past 64 KB (it comes in one chunk here); nothing heard without asking.
  assert.deepEqual(heard, [got.bytes.length]);
  core.close();
});

test("hands_a_part_over_as_it_comes", async () => {
  const big = "x".repeat(300 * 1024);
  const { host, core } = await started({
    ...base(),
    "GET /sessions/k/parts?name=big&offset=0&length=4194304": big,
    "GET /sessions/k/parts?name=gone&offset=0&length=4194304": status(404, { error: "文件不存在" }),
  });
  const ui = core.connect();
  const said = (id: number) => host.takeEmitted().map(([, m]) => m as J).filter((m) => m.id === id);
  call(core, ui, 1, "station.file.part", { station: ST, key: "k", name: "big", offset: 0, length: 4194304, stream: true });
  await host.settle();
  const one = said(1);
  const pieces = one.filter((m) => m.bytes !== undefined);
  // Its bytes beside values saying how far it has come, none in its answer.
  assert.equal(text(concat(pieces.map((m) => m.bytes))), JSON.stringify(big));
  assert.deepEqual(pieces.at(-1)?.value, { loaded: JSON.stringify(big).length });
  assert.equal(one.find((m) => "ok" in m)?.ok.bytes, undefined);
  // An error's body is not handed over as the file's.
  call(core, ui, 2, "station.file.part", { station: ST, key: "k", name: "gone", offset: 0, length: 4194304, stream: true });
  await host.settle();
  const two = said(2);
  assert.equal(two.filter((m) => m.bytes !== undefined).length, 0);
  assert.equal(two.find((m) => "error" in m)?.error.code, "http_404");
  core.close();
});

test("a slow video delivers small pieces before the part ends", async () => {
  for (const drive of [false, true]) {
    const chunks = Effect.runSync(Queue.unbounded<Uint8Array | null>());
    class SlowVideo extends HostWire {
      override request(...args: Parameters<HostWire["request"]>) {
        const path = args[1].path;
        if (!(drive ? path.includes("/drive/read?") : path.includes("/sessions/k/parts?"))) return super.request(...args);
        return Effect.succeed({
          status: 200,
          headers: [["content-type", "video/mp4"], ["stillfail-total", "5096"], ["stillfail-mtime", "7"]] as [string, string][],
          via: null,
          body: { take: Queue.take(chunks) },
        });
      }
    }
    const { host, core } = await started(base(), 0, h => new SlowVideo(h));
    try {
      const pieces: Uint8Array[] = [];
      const requests = core.inner.stations.requests;
      const take = (bytes: Uint8Array) => pieces.push(bytes);
      const reading = core.inner.runner.run(drive
        ? requests.driveRead(remote(), "root", "/video.mp4", 0, 5096, null, undefined, take)
        : requests.filePart(remote(), "k", "video.mp4", 0, 5096, null, undefined, take));
      await host.settle();
      Queue.offerUnsafe(chunks, new Uint8Array(2048).fill(1));
      await host.settle();
      assert.equal(pieces.length, 0, "a small network packet is batched");
      Queue.offerUnsafe(chunks, new Uint8Array(2048).fill(2));
      await host.settle();
      assert.equal(pieces.length, 1, "the player has 4 KB while the request is still open");
      assert.deepEqual(pieces[0], concat([new Uint8Array(2048).fill(1), new Uint8Array(2048).fill(2)]));
      Queue.offerUnsafe(chunks, new Uint8Array(1000).fill(3));
      Queue.offerUnsafe(chunks, null);
      const result = await reading;
      assert.equal(result.bytes.length, 0, "streamed bytes are not returned again");
      assert.deepEqual(pieces.map(p => p.length), [4096, 1000], "the final short piece is delivered too");
    } finally { core.close(); }
  }
});

test("a_file_a_message_names_opens_whole_its_bytes_beside_from_a_station_new_or_old", async () => {
  const { host, core } = await started(base());
  stationReplies(host, (req) => {
    if (req.url.includes("/sessions/k/open?path=%2Fw%2Fnew.png&raw=1")) {
      return new Raw({ status: 200, headers: [["content-type", "image/png"], ["stillfail-name", "new.png"], ["stillfail-path", encodeURIComponent("/w/new.png")]], body: new Uint8Array([1, 2, 3]) });
    }
    // A station from before `raw`: its JSON, the bytes in it as base64.
    if (req.url.includes("/sessions/k/open?path=%2Fw%2Fold.png&raw=1")) return { name: "old.png", path: "/w/old.png", type: "image/png", size: 2, bytes: Buffer.from([4, 5]).toString("base64") };
    if (req.url.includes("/sessions/k/open?path=%2Fw%2Fgone.png&raw=1")) return status(404, { error: "no such file" });
    return undefined;
  });
  const ui = core.connect();
  const said = (id: number) => host.takeEmitted().map(([, m]) => m as J).find((m) => m.id === id && ("ok" in m || "error" in m)) as J;
  call(core, ui, 1, "file.open", { station: ST, key: "k", path: "/w/new.png" });
  await host.settle();
  const fresh = said(1);
  assert.deepEqual([fresh.ok, [...fresh.bytes]], [{ name: "new.png", path: "/w/new.png", type: "image/png", size: 3 }, [1, 2, 3]]);
  call(core, ui, 2, "file.open", { station: ST, key: "k", path: "/w/old.png" });
  await host.settle();
  const old = said(2);
  assert.deepEqual([old.ok, [...old.bytes]], [{ name: "old.png", path: "/w/old.png", type: "image/png", size: 2 }, [4, 5]]);
  call(core, ui, 3, "file.open", { station: ST, key: "k", path: "/w/gone.png" });
  await host.settle();
  assert.equal(said(3).error.code, "http_404");
  core.close();
});

test("a_file_a_message_names_is_kept_by_its_version_and_asked_again_by_it_each_time_it_is_opened", async () => {
  const { host, core } = await started(base());
  // The file on the station: its bytes and its version, changed as the test goes.
  let file = { bytes: new Uint8Array([1, 2, 3]), mtime: 100 };
  const asked: string[] = [];
  stationReplies(host, (req) => {
    const url = new URL(req.url);
    if (!url.pathname.endsWith("/sessions/k/open")) return undefined;
    const have = url.searchParams.get("have");
    asked.push(have ?? "");
    const headers: [string, string][] = [["content-type", "image/png"], ["stillfail-name", "a.png"], ["stillfail-path", encodeURIComponent("/w/a.png")], ["stillfail-mtime", String(file.mtime)]];
    if (have === `${file.mtime}:${file.bytes.length}`) return new Raw({ status: 304, headers: [...headers, ["stillfail-total", String(file.bytes.length)]], body: new Uint8Array() });
    return new Raw({ status: 200, headers, body: file.bytes });
  });
  const ui = core.connect();
  const said = (id: number) => host.takeEmitted().map(([, m]) => m as J).find((m) => m.id === id && ("ok" in m || "error" in m)) as J;
  const open = async (id: number, more: Record<string, unknown> = {}) => {
    call(core, ui, id, "file.open", { station: ST, key: "k", path: "/w/a.png", ...more });
    await host.settle();
    return said(id);
  };
  try {
    // Nothing kept yet: only what is kept asked for, none; then read whole and kept.
    assert.equal((await open(1, { kept: true })).error.code, "not_kept");
    const first = await open(2);
    assert.deepEqual([first.ok, [...first.bytes]], [{ name: "a.png", path: "/w/a.png", type: "image/png", size: 3 }, [1, 2, 3]]);
    // Kept: shown at once with no station asked, then asked again by its version: the same, none of its bytes sent.
    const kept = await open(3, { kept: true });
    assert.deepEqual([kept.ok, [...kept.bytes]], [{ name: "a.png", path: "/w/a.png", type: "image/png", size: 3 }, [1, 2, 3]]);
    const same = await open(4);
    assert.deepEqual([same.ok.same, [...same.bytes]], [true, [1, 2, 3]]);
    // Changed on the station: read anew, and that is what is kept from then.
    file = { bytes: new Uint8Array([7, 8]), mtime: 200 };
    const changed = await open(5);
    assert.deepEqual([changed.ok.same, [...changed.bytes]], [undefined, [7, 8]]);
    assert.deepEqual([...(await open(6, { kept: true })).bytes], [7, 8]);
    // (only what is not kept, or kept and asked again by its version, went to the station)
    assert.deepEqual(asked, ["", "100:3", "100:3"]);
  } finally { core.close(); }
});

test("a_video_a_message_names_is_played_from_what_was_kept_and_let_go_of_once_it_changed", async () => {
  const { host, core } = await started(base());
  let file = { bytes: new Uint8Array([1, 2, 3, 4, 5, 6]), mtime: 100 };
  const asked: string[] = [];
  stationReplies(host, (req) => {
    const url = new URL(req.url);
    if (!url.pathname.endsWith("/sessions/k/open")) return undefined;
    const have = url.searchParams.get("have");
    const at = Number(url.searchParams.get("offset") ?? 0);
    const length = Number(url.searchParams.get("length") ?? file.bytes.length);
    asked.push(`${at}:${have ?? ""}`);
    const headers: [string, string][] = [["content-type", "video/mp4"], ["stillfail-name", "a.mp4"], ["stillfail-path", encodeURIComponent("/w/a.mp4")], ["stillfail-mtime", String(file.mtime)], ["stillfail-total", String(file.bytes.length)]];
    if (have === `${file.mtime}:${file.bytes.length}`) return new Raw({ status: 304, headers, body: new Uint8Array() });
    return new Raw({ status: 200, headers, body: file.bytes.slice(at, at + length) });
  });
  const ui = core.connect();
  const said = (id: number) => host.takeEmitted().map(([, m]) => m as J).find((m) => m.id === id && ("ok" in m || "error" in m)) as J;
  const part = async (id: number, kept: boolean) => {
    call(core, ui, id, "file.open", { station: ST, key: "k", path: "/w/a.mp4", offset: 0, length: 3, played: true, ...(kept ? { kept: true } : {}) });
    await host.settle();
    return said(id);
  };
  try {
    assert.equal((await part(1, true)).error.code, "not_kept");
    assert.deepEqual([...(await part(2, false)).bytes], [1, 2, 3]);
    // Played again: from what was kept, and its start asked again by its version (the same: nothing more)
    assert.deepEqual([...(await part(3, true)).bytes], [1, 2, 3]);
    assert.deepEqual(asked, ["0:", "0:100:6"]);
    // Changed on the station: the next play still starts from what was kept, and what is kept from then is the new
    file = { bytes: new Uint8Array([9, 8, 7, 6]), mtime: 200 };
    assert.deepEqual([...(await part(4, true)).bytes], [1, 2, 3]);
    await host.settle();
    assert.deepEqual([...(await part(5, true)).bytes], [9, 8, 7]);
  } finally { core.close(); }
});

test("a_windows_file_an_agent_names_in_code_can_be_peeked_and_opened_by_its_marked_path", async () => {
  const { host, core } = await started(base());
  const paths = ["C:/work/report.md", "C:\\work\\报告.md", "D:\\work\\proj\\report.md", ".\\scripts\\deploy.ps1", "src\\main.dart", "analysis.ipynb", "cases.xlsx"];
  const asked: string[] = [];
  stationReplies(host, (req) => {
    const url = new URL(req.url);
    const at = url.pathname.replace(/^\/admin\/api/, "");
    if (!/^\/sessions\/k\/(?:peek|open)$/.test(at)) return undefined;
    const path = url.searchParams.get("path")!;
    assert(paths.includes(path));
    asked.push(at + ":" + path);
    if (at.endsWith("/peek")) return { kind: "text", path, text: "report" };
    return new Raw({ status: 200, headers: [["content-type", "text/markdown"], ["stillfail-name", "report.md"], ["stillfail-path", encodeURIComponent(path)]], body: new TextEncoder().encode("report") });
  });
  const ui = core.connect();
  const said = (id: number) => host.takeEmitted().map(([, m]) => m as J).find((m) => m.id === id && ("ok" in m || "error" in m)) as J;
  try {
    for (const path of paths) {
      const message = "See `" + path + ":12`";
      const [[, [, [, file]]]] = wordsIn(parse(message), message) as [[string, [string, [string, { path?: string; line?: number }]]]];
      assert.equal(file.path, path, "the file chip carries the station path, without its line suffix");
      assert.equal(file.line, 12);
      // The app's file chip passes this path to open_named: file.peek first, then the viewer's file.open.
      call(core, ui, 1, "file.peek", { station: ST, key: "k", path: file.path });
      await host.settle();
      assert.equal(said(1).ok?.kind, "text");
      call(core, ui, 2, "file.open", { station: ST, key: "k", path: file.path });
      await host.settle();
      const opened = said(2);
      assert.equal(opened.ok.path, path);
      assert.equal(new TextDecoder().decode(opened.bytes), "report");
    }
    assert.deepEqual(asked, paths.flatMap(path => [`/sessions/k/peek:${path}`, `/sessions/k/open:${path}`]));
  } finally { core.close(); }
});

test("a_part_of_a_file_a_message_names_is_read_by_its_path_its_whole_size_said_or_cut_from_the_whole_of_an_old_station", async () => {
  const { host, core } = await started(base());
  stationReplies(host, (req) => {
    if (req.url.endsWith("/sessions/k/open?path=%2Fw%2Fnew.log&raw=1&offset=2&length=3")) {
      return new Raw({ status: 200, headers: [["content-type", "text/plain"], ["stillfail-name", "new.log"], ["stillfail-path", encodeURIComponent("/w/new.log")], ["stillfail-total", "40"]], body: new Uint8Array([3, 4, 5]) });
    }
    // A station from before parts by path: the whole, no total.
    if (req.url.endsWith("/sessions/k/open?path=%2Fw%2Fold.log&raw=1&offset=2&length=3")) {
      return new Raw({ status: 200, headers: [["content-type", "text/plain"], ["stillfail-name", "old.log"], ["stillfail-path", encodeURIComponent("/w/old.log")]], body: new Uint8Array([1, 2, 3, 4, 5, 6, 7]) });
    }
    return undefined;
  });
  const ui = core.connect();
  const said = (id: number) => host.takeEmitted().map(([, m]) => m as J).find((m) => m.id === id && ("ok" in m || "error" in m)) as J;
  call(core, ui, 1, "file.open", { station: ST, key: "k", path: "/w/new.log", offset: 2, length: 3 });
  await host.settle();
  const fresh = said(1);
  assert.deepEqual([fresh.ok, [...fresh.bytes]], [{ name: "new.log", path: "/w/new.log", type: "text/plain", size: 40 }, [3, 4, 5]]);
  call(core, ui, 2, "file.open", { station: ST, key: "k", path: "/w/old.log", offset: 2, length: 3 });
  await host.settle();
  const old = said(2);
  assert.deepEqual([old.ok, [...old.bytes]], [{ name: "old.log", path: "/w/old.log", type: "text/plain", size: 7 }, [3, 4, 5]]);
  core.close();
});

void stationReplies;

const linkOf = (values: Map<number, unknown>, id: number) => (values.get(id) as J)?.state;

test("a_station_not_reached_is_down_and_asked_for_nothing_until_it_is", async () => {
  // Never reached: down (whatever else says otherwise), and kept so for the next start.
  const { host, core, gate } = await started({ ...base(), "GET /overview": { connects: [], profiles: [] } }, 0, undefined, (s) => (s.gate.stream = "fail"));
  const ui = core.connect();
  const values = new Map();
  subscribe(core, ui, 1, { topic: "link", station: ST });
  subscribe(core, ui, 2, { topic: "overview", station: ST });
  await host.settle();
  apply(host, values);
  assert.equal(linkOf(values, 1), "offline");
  assert.equal(core.inner.data.record("link", ST), "offline");
  assert.equal(gets(host, "/admin/api/overview"), 0, "down: nothing asked");
  // Reached: what it holds is read.
  gate.stream = "open";
  await host.time.pass(RECONNECT_MS * 2 + 50, 50);
  apply(host, values);
  assert.equal(linkOf(values, 1), "online");
  assert.equal(gets(host, "/admin/api/overview"), 1, "back: what it holds is read");
  assert.equal(core.inner.data.record("link", ST), "online");
  core.close();
});

test("a_station_the_cloud_says_is_not_online_is_tried_seldom_and_at_once_when_it_is_back", async () => {
  const { host, core, gate } = await started(base(), 0, undefined, (s) => {
    s.gate.stream = "fail";
    s.cloud.online = false;
  });
  const tries = () => host.requests.filter((r) => r.url.includes("/admin/api/events")).length;
  const first = tries();
  assert.ok(first >= 1);
  // Not tried again each minute while the cloud says it is not online.
  await host.time.pass(5 * RECONNECT_MAX_MS, 1_000);
  assert.equal(tries(), first);
  // The cloud says it is back: tried at once.
  gate.stream = "open";
  host.socketSend("/v1/events", JSON.stringify({ type: "station", workspace: "ws", id: "st", online: true }));
  await host.time.pass(1_000, 100);
  assert.equal(tries(), first + 1);
  core.close();
});

test("a_station_that_was_up_is_tried_again_at_once_though_the_cloud_says_it_is_not_online", async () => {
  // The cloud hears of a station on a way of its own: it says the station is not online while its stream here is open.
  const { host, core, end, push } = await started();
  const tries = () => host.requests.filter((r) => r.url.includes("/admin/api/events")).length;
  host.socketSend("/v1/events", JSON.stringify({ type: "station", workspace: "ws", id: "st", online: false }));
  await host.settle();
  const before = tries();
  // Its stream ends: opened again as one coming back, not left OFFLINE_RETRY_MS.
  end();
  await host.time.pass(RECONNECT_MS + 50, 50);
  assert.equal(tries(), before + 1);
  assert.equal(core.inner.data.record("link", ST), "online");
  // And what the agent says comes as it is said.
  push("thread", { id: 7, entries: [entry(4, "来了")] });
  await host.settle();
  assert.deepEqual([...core.inner.data.logRange("entry", ST, "7", 4, 4).keys()], [4]);
  core.close();
});

test("a_push_brings_its_chat_onto_the_device_whether_the_stream_told_it_or_not", async () => {
  const answers: J = { ...base() };
  const { host, core } = await started(answers);
  const ui = core.connect();
  const held = (thread: number) => [...core.inner.data.logRange("entry", ST, String(thread), 1, 100).keys()];
  assert.deepEqual(held(7), [1, 2, 3]);
  const answered = (id: number) => host.takeEmitted().map(([, m]) => m as J).find((m) => m.id === id && ("ok" in m || "error" in m));
  // Said while the phone slept: its stream did not tell it, its push did.
  answers["GET /threads/7/entries?after=3&limit=50"] = { last: 4, entries: [entry(4, "做完了")] };
  call(core, ui, 1, "notice.bring", { station: ST, session: "k1", seq: 4 });
  await host.settle();
  assert.deepEqual(answered(1)?.ok, null);
  assert.deepEqual(held(7), [1, 2, 3, 4]);
  // Held already (the stream told it first): nothing is asked.
  let from = host.requests.length;
  call(core, ui, 2, "notice.bring", { station: ST, session: "k1", seq: 4 });
  await host.settle();
  assert.deepEqual(answered(2)?.ok, null);
  assert.equal(host.requests.slice(from).filter((r) => r.url.includes("/entries")).length, 0);
  // An older station's push says no message: asked what came after what is held.
  answers["GET /threads/7/entries?after=4&limit=50"] = { last: 5, entries: [entry(5, "又一条")] };
  call(core, ui, 3, "notice.bring", { station: ST, session: "k1" });
  await host.settle();
  assert.deepEqual(held(7), [1, 2, 3, 4, 5]);
  // A chat the device has not heard of: its session's detail says which it is, and its latest is read.
  answers["GET /sessions/k2?turns=0&jobs=now"] = { session: session("k2"), threads: [{ ...threadView(8, 1), sessions: [{ thread: 8, session: "k2", connect: "ember", joinedAt: 1 }] }], turns: [], jobs: [] };
  answers["GET /threads/8/entries?limit=50"] = { last: 1, entries: [{ ...entry(1, "你好"), thread: 8 }] };
  call(core, ui, 4, "notice.bring", { station: ST, session: "k2", seq: 1 });
  await host.settle();
  assert.deepEqual(answered(4)?.ok, null);
  assert.deepEqual(held(8), [1]);
  // Of a station the device does not reach: nothing is read.
  from = host.requests.length;
  call(core, ui, 5, "notice.bring", { station: "ws/other", session: "k1", seq: 1 });
  await host.settle();
  assert.deepEqual(answered(5)?.ok, null);
  assert.equal(host.requests.slice(from).filter((r) => r.url.includes("/admin/api/")).length, 0);
  // Non-chat synthetic sessions (profile login / billed fallback) never hit the station.
  from = host.requests.length;
  call(core, ui, 6, "notice.bring", { station: ST, session: "profile:sh-1", seq: null });
  await host.settle();
  assert.deepEqual(answered(6)?.ok, null);
  call(core, ui, 7, "notice.bring", { station: ST, session: "billed:claude", seq: null });
  await host.settle();
  assert.deepEqual(answered(7)?.ok, null);
  assert.equal(host.requests.slice(from).filter((r) => r.url.includes("/admin/api/")).length, 0);
  core.close();
});

test("notice_bring_on_a_core_started_for_the_push_reads_from_its_first_call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stillfail-bring-cold-"));
  const opened: DatabaseSync[] = [];
  const answers: J = base();
  try {
    const first = await started(answers, 0, undefined, (s) => {
      s.host.openDbHook = () => {
        const db = new DatabaseSync(join(dir, "account.sqlite"));
        opened.push(db);
        return new NodeSql(db, true);
      };
    });
    await first.host.settle();
    first.core.close();
    await first.host.settle();
    answers["GET /threads/7/entries?after=3&limit=50"] = { last: 4, entries: [entry(4, "手机睡着时说的")] };
    // The process woken by a push: a core on what the last one kept, asked before any time passes.
    const core = await Core.create(first.host, { clock: first.host.time.clock, sample: 0, wire: () => new HostWire(first.host) });
    assert.equal(core.inner.stations.online(ST), true, "its links are made from what is kept, before the first call");
    const ui = core.connect();
    call(core, ui, 1, "notice.bring", { station: ST, session: "k1", seq: 4 });
    await first.host.settle();
    assert.deepEqual([...core.inner.data.logRange("entry", ST, "7", 1, 100).keys()], [1, 2, 3, 4]);
    core.close();
  } finally {
    for (const db of opened) { try { db.close(); } catch {} }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("notice_bring_commits_sqlite_before_answering_even_if_core_stops_at_once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stillfail-bring-commit-"));
  const dbPath = join(dir, "account.sqlite");
  const opened: DatabaseSync[] = [];
  const answers: J = {
    ...base(),
    "GET /sessions/k2?turns=0&jobs=now": { session: session("k2"), threads: [{ ...threadView(8, 1), sessions: [{ thread: 8, session: "k2", connect: "ember", joinedAt: 1 }] }], turns: [], jobs: [] },
    "GET /threads/8": { ...threadView(8, 1), sessions: [{ thread: 8, session: "k2", connect: "ember", joinedAt: 1 }] },
    "GET /threads/8/entries?limit=50": { last: 1, entries: [{ ...entry(1, "落盘测试"), thread: 8 }] },
  };
  try {
    const { host, core } = await started(answers, 0, undefined, (s) => {
      s.host.openDbHook = () => {
        const db = new DatabaseSync(dbPath);
        opened.push(db);
        return new NodeSql(db, true);
      };
    });
    const ui = core.connect();
    let committedOnReply = false;
    let threadCommittedOnReply = false;
    const origEmit = host.emit.bind(host);
    host.emit = (client, message) => {
      origEmit(client, message);
      const m = message as J;
      if (m.id === 1 && "ok" in m) {
        const ro = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const rows = ro.prepare("SELECT n FROM entry WHERE station = ? AND thread = ?").all(ST, 8) as { n: number }[];
          committedOnReply = rows.some((r) => r.n === 1);
          const threads = ro.prepare("SELECT id FROM thread WHERE station = ? AND id = ?").all(ST, 8);
          threadCommittedOnReply = threads.length > 0;
        } finally {
          ro.close();
        }
      }
    };
    call(core, ui, 1, "notice.bring", { station: ST, session: "k2", seq: 1 });
    await host.settle();
    assert.equal(committedOnReply, true, "entries must be COMMITted in SQLite before notice.bring resolves");
    assert.equal(threadCommittedOnReply, true, "thread summary must be COMMITted in SQLite before notice.bring resolves");
    core.close();
  } finally {
    for (const db of opened) { try { db.close(); } catch {} }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("notice_bring_retries_offline_non_lock_link_after_wake_and_respects_lock_refusal", async () => {
  const answers: J = {
    ...base(),
    "GET /threads/7/entries?after=3&limit=50": { last: 4, entries: [entry(4, "醒来就拉到")] },
  };
  const { host, core, gate, cloud } = await started(answers);
  const ui = core.connect();
  // Drop the stream and let the link enter offline (non-lock) state, as happens while phone slept.
  gate.stream = "fail";
  cloud.online = false;
  host.socketSend("/v1/events", JSON.stringify({ type: "station", workspace: "ws", id: "st", online: false }));
  await host.time.pass(RECONNECT_MAX_MS * 4, 1_000);
  assert.equal(core.inner.stations.reachable(ST), false, "link is offline before wake");
  // Station is back when wake + notice.bring arrive back-to-back without waiting for #follow fiber.
  gate.stream = "open";
  call(core, ui, 1, "client.wake", { awayMs: 60_000 });
  call(core, ui, 2, "notice.bring", { station: ST, session: "k1", seq: 4 });
  await host.settle();
  const held = [...core.inner.data.logRange("entry", ST, "7", 1, 100).keys()];
  assert.deepEqual(held, [1, 2, 3, 4], "notice.bring retries offline non-lock link immediately");

  // A lock-refused offline link must NOT be retried or queried by notice.bring.
  gate.stream = new CoreError("lock_unconfirmed", "device unapproved", 403);
  await host.time.pass(RECONNECT_MAX_MS * 4, 1_000);
  assert.equal(core.inner.stations.reachable(ST), false, "link is offline due to lock");
  const from = host.requests.length;
  call(core, ui, 3, "notice.bring", { station: ST, session: "k1", seq: 5 });
  await host.settle();
  assert.equal(host.requests.slice(from).filter((r) => r.url.includes("/entries")).length, 0, "lock-refused link is not queried");
  core.close();
});

test("scoped_client_wake_does_not_bounce_cloud_ws_or_other_station_stream", async () => {
  const { host, core } = await started(base());
  const ui = core.connect();
  const origWs = host.websocket.bind(host);
  let wsOpens = 0;
  host.websocket = (url, protocols) => {
    wsOpens++;
    return origWs(url, protocols);
  };
  const streamOpens = () => host.requests.filter((r) => r.url.includes("/admin/api/events")).length;
  const beforeStreams = streamOpens();

  // Advance 60s with no traffic so an untargeted wake would drop both ST's stream and cloud WS.
  await host.time.pass(30_000, 1_000);
  call(core, ui, 1, "client.wake", { away: 60_000, station: "ws/other" });
  await host.settle();
  assert.equal(wsOpens, 0, "station-scoped wake must not bounce cloud WebSocket");
  assert.equal(streamOpens(), beforeStreams, "station-scoped wake for another station must not drop ST's stream");

  // Targeting ST itself wakes ST's stream while still leaving cloud WS untouched.
  call(core, ui, 2, "client.wake", { away: 60_000, station: ST });
  await host.settle();
  assert.equal(wsOpens, 0, "station-scoped wake for ST must still not bounce cloud WebSocket");
  assert.ok(streamOpens() > beforeStreams, "station-scoped wake for ST must wake ST's stream");
  core.close();
});

test("notice_bring_fetches_missing_thread_summary_so_chat_view_opens_without_waiting", async () => {
  const answers: J = {
    ...base(),
    "GET /sessions/k2?turns=0&jobs=now": { session: session("k2"), threads: [{ ...threadView(8, 1), sessions: [{ thread: 8, session: "k2", connect: "ember", joinedAt: 1 }] }], turns: [], jobs: [] },
    "GET /threads/8": { ...threadView(8, 1), sessions: [{ thread: 8, session: "k2", connect: "ember", joinedAt: 1 }] },
    "GET /threads/8/entries?limit=50": { last: 1, entries: [{ ...entry(1, "新对话首条"), thread: 8 }] },
  };
  const { host, core } = await started(answers);
  const ui = core.connect();
  assert.equal(core.inner.data.thread(ST, 8), undefined, "thread summary not yet local");
  call(core, ui, 1, "notice.bring", { station: ST, session: "k2", seq: 1 });
  await host.settle();
  assert.notEqual(core.inner.data.thread(ST, 8), undefined, "thread summary fetched locally");
  assert.deepEqual([...core.inner.data.logRange("entry", ST, "8", 1, 10).keys()], [1]);
  // Subscribing to chat view immediately yields a non-waiting value (views.ts:3986 reads summary from data.thread).
  const chatTopic = { topic: "chat", station: ST, thread: 8 };
  subscribe(core, ui, 2, chatTopic);
  await host.settle();
  const chatVal = (core.inner.store.value(chatTopic) as J)?.ok;
  assert.ok(chatVal && chatVal.waiting !== true, "chat view is ready immediately without waiting");
  assert.equal(chatVal.messages?.length, 1);
  core.close();
});

test("notice_bring_fetches_target_page_directly_when_behind_by_more_than_one_page", async () => {
  const answers: J = {
    ...base(),
    "GET /threads/7/entries?from=31&to=80": { last: 80, entries: entries(31, 80) },
  };
  const { host, core } = await started(answers);
  const ui = core.connect();
  assert.deepEqual([...core.inner.data.logRange("entry", ST, "7", 1, 100).keys()], [1, 2, 3]);
  call(core, ui, 1, "notice.bring", { station: ST, session: "k1", seq: 80 });
  await host.settle();
  const held = [...core.inner.data.logRange("entry", ST, "7", 31, 80).keys()];
  assert.equal(held.length, 50, "full latest page 31..80 is held locally");
  assert.equal(held[0], 31);
  assert.equal(held[held.length - 1], 80);
  assert.equal(core.inner.data.threadLast(ST, 7), 80);
  core.close();
});

test("a_station_that_answers_a_request_has_its_stream_tried_now_not_when_its_wait_ends", async () => {
  // Not reached while the cloud says it is not online: tried again in OFFLINE_RETRY_MS.
  const answers = { ...base(), "POST /threads/7/messages": { n: 4 }, "GET /threads/7/entries?limit=50": { last: 4, entries: entries(1, 4) } };
  const { host, core, gate, push } = await started(answers, 0, undefined, (s) => {
    s.gate.stream = "fail";
    s.cloud.online = false;
  });
  const tries = () => host.requests.filter((r) => r.url.includes("/admin/api/events")).length;
  await host.time.pass(RECONNECT_MAX_MS, 1_000);
  const before = tries();
  // A person's message goes through (the station is there after all): its stream is opened now.
  gate.stream = "open";
  assert.equal(await run(core.inner.stations.post(ST, 7, { text: "在吗" }, null)), 4);
  await host.time.pass(1_000, 100);
  assert.equal(tries(), before + 1);
  assert.equal(core.inner.data.record("link", ST), "online");
  // What the agent says after it comes as it is said, without another message asked for.
  push("thread", { id: 7, entries: [entry(5, "在")] });
  await host.settle();
  assert.deepEqual([...core.inner.data.logRange("entry", ST, "7", 5, 5).keys()], [5]);
  core.close();
});

test("a_station_the_cloud_lists_online_again_is_tried_at_once_though_its_event_went_by", async () => {
  const { host, core, gate, cloud } = await started(base(), 0, undefined, (s) => {
    s.gate.stream = "fail";
    s.cloud.online = false;
  });
  const tries = () => host.requests.filter((r) => r.url.includes("/admin/api/events")).length;
  await host.time.pass(RECONNECT_MAX_MS, 1_000);
  const before = tries();
  // The workspace read anew (its socket was down as the station came back) lists it online.
  gate.stream = "open";
  cloud.online = true;
  host.socketSend("/v1/events", JSON.stringify({ type: "workspace", id: "ws" }));
  await host.time.pass(1_000, 100);
  assert.equal(tries(), before + 1);
  assert.equal(core.inner.data.record("link", ST), "online");
  core.close();
});

test("a_workspace_view_the_cloud_turns_away_for_too_many_asks_is_read_again_a_while_later", async () => {
  const { host, core, cloud } = await started(base(), 0);
  // Its lock moved on, told; the account's asks this minute spent (its other devices read at once): turned away once.
  cloud.also = { lock: { seq: 1, hash: "ab".repeat(32) } };
  let limited = 1;
  stationLater(host, (req) => (req.url.endsWith("/v1/workspaces/ws") && limited-- > 0 ? Promise.resolve(jsonResponse(429, { error: "rate_limited" })) : undefined));
  host.socketSend("/v1/events", JSON.stringify({ type: "workspace", id: "ws" }));
  await host.time.pass(1_000, 100);
  assert.equal(limited, 0, "turned away once");
  const lock = () => (core.inner.data.shared({ topic: "workspace", workspace: "ws" }) as { lock?: { seq: number } }).lock?.seq;
  assert.equal(lock(), undefined, "not read yet");
  await host.time.pass(LIMITED_MS, 1_000);
  assert.equal(lock(), 1, "read again");
  core.close();
});

test("a_workspace_whose_lock_alone_moved_on_as_its_event_says_is_not_asked_for_again", async () => {
  const { host, core } = await started(base(), 0);
  await host.time.pass(1_000, 100);
  const reads = () => host.requests.filter((r) => r.url.endsWith("/v1/workspaces/ws")).length;
  const before = reads();
  const view = () => core.inner.data.shared({ topic: "workspace", workspace: "ws" }) as Record<string, unknown>;
  const { lock: _l, locked: _k, ...rest } = view();
  const head = { seq: 2, hash: "cd".repeat(32), genesis: "ef".repeat(32) };
  host.socketSend("/v1/events", JSON.stringify({ type: "workspace", id: "ws", lock: { head, locked: true } }));
  await host.time.pass(1_000, 100);
  assert.equal(reads(), before, "not asked for again");
  const { lock, locked, ...after } = view();
  assert.deepEqual([lock, locked], [head, true], "its lock as said, in place");
  assert.deepEqual(after, rest, "the rest as it was");
  // Any other change (one from before says no more): asked for again.
  host.socketSend("/v1/events", JSON.stringify({ type: "workspace", id: "ws" }));
  await host.time.pass(1_000, 100);
  assert.equal(reads(), before + 1);
  core.close();
});

test("a station last heard two minutes ago keeps that time through failed retries and restart", async () => {
  const { host, core, push, gate, cloud } = await started(base(), 0, undefined, (s) => {
    s.cloud.also = { stations: [{ id: "st", name: "studio", last_seen: Math.floor(s.host.nowMs() / 1000) - 32 * 60 }] };
  });
  const show = (app: Core) => {
    const ui = app.connect();
    const values = new Map();
    subscribe(app, ui, 1, { topic: "stations", scope: "ws" });
    subscribe(app, ui, 2, { topic: "station", scope: "ws", station: ST });
    subscribe(app, ui, 3, { topic: "stationDiag", station: ST });
    return { ui, values };
  };
  const check = (values: Map<number, unknown>, seen: number, minutes: number) => {
    apply(host, values);
    const row = v(values, 1)[0];
    const page = v(values, 2);
    assert.deepEqual([row.stateText, page.stateText], Array(2).fill(`${minutes} 分钟前在线`));
    assert.equal(row.lastSeen, seen);
    assert.match(v(values, 3).lastOnlineText, new RegExp(`^${minutes} 分钟前`));
  };
  let app = core;
  try {
    await host.time.pass(5_000);
    const lastReply = Math.floor(host.nowMs() / 1000);
    push("ping", {});
    gate.stream = "fail";
    // The station goes quiet. The client discovers the loss on its stream timeout and then retries.
    await host.time.pass(120_000, 1_000);
    const { ui, values } = show(app);
    await host.settle();
    check(values, lastReply, 2);
    call(app, ui, 4, "client.wake", { away: 0, network: true });
    await host.settle();
    check(values, lastReply, 2);

    await run(app.inner.data.written);
    app.close();
    app = await Core.create(host, { clock: host.time.clock, sample: 0, wire: () => new HostWire(host) });
    const restarted = show(app);
    await host.settle();
    check(restarted.values, lastReply, 2);

    const newer = lastReply + 60;
    cloud.also = { stations: [{ id: "st", name: "studio", last_seen: newer }] };
    host.socketSend("/v1/events", JSON.stringify({ type: "workspace", id: "ws" }));
    await host.settle();
    check(restarted.values, newer, 1);
  } finally {
    app.close();
  }
});

test("a successful station request counts as contact while its event stream is unreachable", async () => {
  const { host, core } = await started({ ...base(), "POST /threads/7/messages": { n: 4 } }, 0, undefined, (s) => {
    s.gate.stream = "fail";
    s.cloud.online = false;
  });
  try {
    const values = new Map();
    subscribe(core, core.connect(), 1, { topic: "stations", scope: "ws" });
    await host.settle();
    apply(host, values);
    assert.equal(v(values, 1)[0].stateText, "尚未上线");

    const seen = Math.floor(host.nowMs() / 1000);
    assert.equal(await run(core.inner.stations.post(ST, 7, { text: "在吗" }, null)), 4);
    await host.settle();
    apply(host, values);
    const row = v(values, 1)[0];
    assert.deepEqual([row.online, row.lastSeen, row.stateText], [false, seen, "刚刚在线"]);
  } finally {
    core.close();
  }
});

test("closing while online flushes a buffered lastSeen update within the cadence window", async () => {
  const { host, core, push, gate } = await started(base(), 0, undefined, (s) => {
    s.cloud.also = { stations: [{ id: "st", name: "studio", last_seen: Math.floor(s.host.nowMs() / 1000) - 32 * 60 }] };
  });
  let app = core;
  try {
    await host.time.pass(5_000);
    push("ping", {});
    await host.time.pass(HEARD_FLUSH_MS + 100);
    await host.time.pass(5_000);
    const closedAt = Math.floor(host.nowMs() / 1000);
    push("ping", {});
    await host.settle();
    assert.notEqual(app.inner.data.stationMemory(ST, LAST_SEEN), closedAt, "later contact stays buffered before close");

    gate.stream = "fail";
    await app.close();
    app = await Core.create(host, { clock: host.time.clock, sample: 0, wire: () => new HostWire(host) });
    const values = new Map();
    subscribe(app, app.connect(), 1, { topic: "stations", scope: "ws" });
    await host.settle();
    apply(host, values);
    assert.equal(v(values, 1)[0].lastSeen, closedAt);
  } finally {
    await app.close();
  }
});

test("a future lastSeen timestamp recorded under a fast clock recovers on the next confirmed contact", async () => {
  const { host, core, push, gate } = await started(base(), 0, undefined, (s) => {
    s.cloud.online = false;
  });
  let app = core;
  try {
    const skewed = Math.floor(host.nowMs() / 1000) + 3600;
    app.inner.data.keepStationMemory(ST, LAST_SEEN, skewed);
    await app.close();

    app = await Core.create(host, { clock: host.time.clock, sample: 0, wire: () => new HostWire(host) });
    await host.time.pass(5_000);
    const real = Math.floor(host.nowMs() / 1000);
    push("ping", {});
    gate.stream = "fail";
    await host.time.pass(120_000, 1_000);
    const values = new Map();
    subscribe(app, app.connect(), 1, { topic: "stations", scope: "ws" });
    await host.settle();
    apply(host, values);
    assert.equal(v(values, 1)[0].lastSeen, real);
  } finally {
    await app.close();
  }
});

test("idle keepalives while online do not commit lastSeen to SQLite every minute", async () => {
  let lastSeenCommits = 0;
  let lastSeenWrites = 0;
  let sawLastSeenInTx = false;
  const opened: DatabaseSync[] = [];
  const { host, core, push } = await started(base(), 0, undefined, (s) => {
    s.host.openDbHook = () => {
      const db = new DatabaseSync(":memory:");
      opened.push(db);
      const raw = new NodeSql(db, true);
      return {
        exec(sql: string) {
          if (/^\s*COMMIT\b/i.test(sql)) {
            if (sawLastSeenInTx) lastSeenCommits++;
            sawLastSeenInTx = false;
          } else if (/^\s*ROLLBACK\b/i.test(sql)) {
            sawLastSeenInTx = false;
          }
          raw.exec(sql);
        },
        run(sql: string, params?: readonly unknown[]) {
          if (/\bINTO station\b/i.test(sql) && params?.some((p) => p === `memory\n${LAST_SEEN}`)) {
            lastSeenWrites++;
            sawLastSeenInTx = true;
          }
          return raw.run(sql, params as never);
        },
        all(sql: string, params?: readonly unknown[]) {
          return raw.all(sql, params as never);
        },
        close() {
          raw.close();
        },
      };
    };
  });
  try {
    await host.time.pass(5_000);
    push("ping", {});
    await host.time.pass(HEARD_FLUSH_MS + 100);
    await host.settle();
    lastSeenWrites = 0;
    lastSeenCommits = 0;
    sawLastSeenInTx = false;
    for (let i = 0; i < 10; i++) {
      await host.time.pass(20_000, 1_000);
      push("ping", {});
      await host.settle();
    }
    assert.equal(core.inner.stations.link(ST)?.state.state, "online");
    assert.equal(lastSeenWrites, 0);
    assert.equal(lastSeenCommits, 0);
    for (let i = 0; i < 20; i++) {
      await host.time.pass(20_000, 1_000);
      push("ping", {});
      await host.settle();
    }
    assert.equal(core.inner.stations.link(ST)?.state.state, "online");
    assert.equal(lastSeenWrites, 1);
    assert.equal(lastSeenCommits, 1);
  } finally {
    await core.close();
    for (const db of opened) { try { db.close(); } catch {} }
  }
});

test("a failure while flushing lastSeen during close does not skip closing databases or flushing liveMe", async () => {
  const { host, core, gate } = await started(base());
  try {
    await host.time.pass(5_000);
    core.inner.data.put("heard", ST, "99", true);
    const link = core.inner.stations.link(ST)!;
    const origLinkFlush = link.memory.flush.bind(link.memory);
    let linkFlushAttempts = 0;
    link.memory.flush = () => {
      linkFlushAttempts++;
      throw new Error("link flush failed");
    };
    assert.doesNotThrow(() => core.inner.stations.flushLastSeen());
    assert.equal(linkFlushAttempts, 1);
    link.memory.flush = origLinkFlush;

    let closedDbs = 0;
    let flushedLiveMe = 0;
    const origClosing = core.inner.data.closing.bind(core.inner.data);
    core.inner.data.closing = () => {
      closedDbs++;
      origClosing();
    };
    const origFlushLiveMe = core.inner.cloudSync.flushLiveMe.bind(core.inner.cloudSync);
    core.inner.cloudSync.flushLiveMe = () => {
      flushedLiveMe++;
      return origFlushLiveMe();
    };
    core.inner.stations.flushLastSeen = () => {
      throw new Error("flushLastSeen failed");
    };
    await core.close();
    assert.equal(closedDbs, 1);
    assert.equal(flushedLiveMe, 1);

    gate.stream = "fail";
    const app2 = await Core.create(host, { clock: host.time.clock, sample: 0, wire: () => new HostWire(host) });
    try {
      await host.settle();
      assert.equal(app2.inner.data.record("heard", ST), "99");
    } finally {
      await app2.close();
    }
  } finally {
    await core.close();
  }
});

test("an in-process backward clock step immediately writes the corrected lastSeen without restarting Core", async () => {
  const { host, core, push, gate } = await started(base());
  try {
    await host.time.pass(5_000);
    // Simulate a fast clock jumping +1 hour ahead, recording a future lastSeen in-process.
    host.advance(3600_000);
    const future = Math.floor(host.nowMs() / 1000);
    push("ping", {});
    await host.time.pass(HEARD_FLUSH_MS + 100);
    await host.settle();
    assert.equal(core.inner.data.stationMemory(ST, LAST_SEEN), future);

    // NTP steps the clock back in-process without restarting Core; the next contact overwrites immediately.
    host.advance(-3600_000);
    const real = Math.floor(host.nowMs() / 1000);
    push("ping", {});
    await host.time.pass(HEARD_FLUSH_MS + 100);
    await host.settle();
    assert.equal(core.inner.data.stationMemory(ST, LAST_SEEN), real);
    gate.stream = "fail";
    await core.close();
  } finally {
    await core.close();
  }
});

test("flushLastSeen commits an already queued soon write immediately before HEARD_FLUSH_MS elapses", async () => {
  let lastSeenCommits = 0;
  let sawLastSeenInTx = false;
  const opened: DatabaseSync[] = [];
  const { host, core, push } = await started(base(), 0, undefined, (s) => {
    s.host.openDbHook = () => {
      const db = new DatabaseSync(":memory:");
      opened.push(db);
      const raw = new NodeSql(db, true);
      return {
        exec(sql: string) {
          if (/^\s*COMMIT\b/i.test(sql)) {
            if (sawLastSeenInTx) lastSeenCommits++;
            sawLastSeenInTx = false;
          } else if (/^\s*ROLLBACK\b/i.test(sql)) {
            sawLastSeenInTx = false;
          }
          raw.exec(sql);
        },
        run(sql: string, params?: readonly unknown[]) {
          if (/\bINTO station\b/i.test(sql) && params?.some((p) => p === `memory\n${LAST_SEEN}`)) {
            sawLastSeenInTx = true;
          }
          return raw.run(sql, params as never);
        },
        all(sql: string, params?: readonly unknown[]) {
          return raw.all(sql, params as never);
        },
        close() {
          raw.close();
        },
      };
    };
  });
  try {
    await host.time.pass(5_000);
    push("ping", {});
    await host.time.pass(HEARD_FLUSH_MS + 100);
    await host.settle();

    host.advance(600_000);
    await host.time.pass(1_000);
    lastSeenCommits = 0;
    sawLastSeenInTx = false;

    const flushedAt = Math.floor(host.nowMs() / 1000);
    push("ping", {});
    await host.settle();
    assert.equal(lastSeenCommits, 0, "periodic write stays queued inside the soon window");

    core.inner.stations.flushLastSeen();
    await host.time.pass(100);
    await host.settle();
    assert.equal(lastSeenCommits, 1, "flushLastSeen hurries the active soon write into SQLite at once");
    assert.equal(core.inner.data.stationMemory(ST, LAST_SEEN), flushedAt);

    await host.time.pass(HEARD_FLUSH_MS + 100);
    await host.settle();
    assert.equal(lastSeenCommits, 1, "no duplicate commit after soon window expires");
  } finally {
    await core.close();
    for (const db of opened) { try { db.close(); } catch {} }
  }
});

test("a_station_down_shows_it_is_tried_again_as_soon_as_a_person_asks", async () => {
  const { host, core, gate } = await started(base(), 0, undefined, (s) => (s.gate.stream = "fail"));
  const ui = core.connect();
  const values = new Map();
  subscribe(core, ui, 1, { topic: "link", station: ST });
  await host.settle();
  apply(host, values);
  assert.equal(linkOf(values, 1), "offline");
  subscribe(core, ui, 3, { topic: "stations", scope: "ws" });
  subscribe(core, ui, 4, { topic: "station", scope: "ws", station: ST });
  await host.settle();
  apply(host, values);
  const shown = () => (values.get(3) as J[]).find((s) => s.station === ST);
  assert.equal(shown().online, false);
  // 重试 (client.wake, network), and the try it starts takes a while: said to be tried, still down meanwhile (what
  // shows of it does not change to come back as the try fails).
  gate.stream = "hang";
  call(core, ui, 2, "client.wake", { away: 0, network: true });
  await host.time.pass(COALESCE_MS * 4, 10);
  apply(host, values);
  assert.equal(linkOf(values, 1), "connecting");
  assert.equal((values.get(1) as J).retrying, true);
  assert.deepEqual([shown().online, shown().reconnecting, (values.get(4) as J).link.retrying], [false, false, true]);
  core.close();
});

test("a_stations_host_reading_makes_its_overview_in_the_list_again_not_every_time", async () => {
  // A station tells its host reading every few seconds, each station of a workspace in turn: the list was made anew
  // each time, every station's overview copied and its times put in words again, and the new chat's view after it
  // (50-80 ms a time on a phone, 2026-10-31). Its overview as the list shows it is made again only as it changes.
  const { host, core } = await started(base());
  const ui = core.connect();
  const values = new Map();
  subscribe(core, ui, 3, { topic: "stations", scope: "ws" });
  await host.settle();
  apply(host, values);
  const item = () => (core.inner.store.get({ topic: "stations", scope: "ws" }) as J[]).find((s) => s.station === ST);
  const before = item();
  assert.ok(before.overview !== null && typeof before.overview === "object", JSON.stringify(before).slice(0, 300));
  core.inner.stations.link(ST)!.memory.set("host", { hostname: "studio", os: "macOS", arch: "arm64", cpus: 8, cpuModel: "M4", load: 1, uptimeSec: 100, memory: { totalBytes: 2, usedBytes: 1, swapUsedBytes: null }, disk: { path: "/", totalBytes: 2, freeBytes: 1 }, stationRssBytes: 1, checkedAt: 1 });
  core.inner.stations.onChange(ST, "host");
  await host.time.pass(COALESCE_MS * 2, 10);
  const after = item();
  assert.notEqual(after.host, before.host, "its reading shown");
  assert.equal(after.overview, before.overview, "its overview as it was made");
  core.close();
});

test("a station's profile warning follows changes to its quota", async () => {
  const { host, core, push } = await started(base());
  const ui = core.connect();
  const values = new Map();
  subscribe(core, ui, 1, { topic: "station", scope: "ws", station: ST });
  await host.settle();
  apply(host, values);
  const profile = {
    id: "p1", name: "Account", runtime: "claude", runtimes: ["claude"], access: { kind: "subscription", key: "" },
    home: "", homeExists: true, models: [], env: [], usedBy: [], loginCommand: "",
    check: { state: "ok", detail: "", checkedAt: 1 },
    quota: { state: "unavailable", windows: [], checkedAt: 1, detail: "No quota returned" },
  };
  const shown = () => v(values, 1) as J;
  push("overview", { ...overview, profiles: [profile] });
  await host.settle();
  apply(host, values);
  assert.equal(shown().profileGroups[0].attention, 1);
  assert.deepEqual(shown().profileStates.p1, { text: "额度查询失败", tone: "amber" });
  push("overview", { ...overview, profiles: [{ ...profile, quota: { state: "ok", windows: [], checkedAt: 2 } }] });
  await host.settle();
  apply(host, values);
  assert.equal(shown().profileGroups[0].attention, 0);
  assert.deepEqual(shown().profileStates, {});
  core.close();
});

const summary = (key: string, turns: number) => ({ ...session(key, turns), title: null, archivedAt: null, lastTurn: null });

test("a_rows_digest_is_the_stations_whatever_the_order_of_its_fields", () => {
  // The values station/test/hub-routes.test.ts takes: the station makes the same digests.
  const v = { b: [1, "x", null, true, { z: 2, y: [] }], a: { d: 1.5, c: '中文 \u2028 "q"' }, e: -0 };
  const w = { e: 0, a: { c: '中文 \u2028 "q"', d: 1.5 }, b: [1, "x", null, true, { y: [], z: 2 }] };
  assert.deepEqual([digest(v), digest(w), digest(Object.freeze({ k: 1 })), digest({ k: 2 })], ["txw0i07ix8", "txw0i07ix8", "1x451bsuzqf", "1jui8glvs7p"]);
});

/// The digests a list was asked with (POST /changed/<list>) in the requests from `from` on.
/// A list as the core asks it: the threads the live chats' alone (`?archived=0`).
const listPath = (list: string) => (list === "threads" ? "threads?archived=0" : list);
const heldIn = (host: FakeHost, from: number, list: string): J[] =>
  host.requests
    .slice(from)
    .filter((r) => r.method === "POST" && r.url.endsWith(`/admin/api/changed/${listPath(list)}`))
    .map((r) => JSON.parse(new TextDecoder().decode(r.body!)).held);

/// A station of `n` chats (threads 1 to n, each of `last` entries) beside its one session.
const manyChats = (n: number, last: number): J => {
  const answers: J = { ...base(), "GET /threads": Array.from({ length: n }, (_, i) => threadView(i + 1, last)) };
  for (let id = 1; id <= n; id++) answers[`GET /threads/${id}/entries?limit=50`] = { last, entries: entries(1, last).map((e) => ({ ...e, thread: id })) };
  return answers;
};
const batchesIn = (host: FakeHost, from = 0) => host.requests.slice(from).filter((r) => r.method === "POST" && r.url.endsWith("/admin/api/batch"));

test("a_stations_history_comes_in_batches", async () => {
  const { host, core } = await started(manyChats(60, 3));
  // 60 chats' entries and the session's detail in batches of what was 61 requests, nothing read alone: the 20 latest
  // chats' messages first, the agent's detail after them; the other 40 once the lane is idle, ten at a time; and no
  // transcript (one is read as it is shown).
  const batches = batchesIn(host).map((r) => JSON.parse(new TextDecoder().decode(r.body!)).gets as string[]);
  assert.deepEqual(batches.map((b) => b.length), [21, 10, 10, 10, 10]);
  assert.deepEqual(batches[0]!.slice(0, 2), ["/threads/60/entries?limit=50", "/threads/59/entries?limit=50"], "the latest chats first");
  assert.deepEqual(batches[0]!.at(-1), "/sessions/k1?turns=0&jobs=now", "the agent's detail after the chats' messages");
  assert.deepEqual(batches[1]![0], "/threads/40/entries?limit=50", "the rest once the lane is idle");
  assert.ok(!batches.flat().some((p) => p.includes("/timeline")));
  assert.equal(host.requests.filter((r) => r.method === "GET" && r.url.includes("/entries")).length, 0);
  for (const id of [1, 30, 60]) assert.deepEqual(core.inner.data.logNumbers("entry", ST, String(id)), [1, 2, 3]);
  core.close();
});

test("a_chat_opened_is_read_at_once_not_behind_the_batches", async () => {
  const s = await ui(manyChats(60, 3), (st) => st.host.hold("/admin/api/batch"));
  // The history's batch hangs on a slow link; a chat opened: its latest page alone, at once.
  assert.equal(batchesIn(s.host).length, 1);
  subscribe(s.core, s.ui, 1, { topic: "thread", station: ST, thread: 1 });
  await s.read();
  assert.deepEqual(nums(s.values), [1, 2, 3]);
  assert.equal(gets(s.host, "/admin/api/threads/1/entries?limit=50"), 1);
  s.core.close();
});

test("a_cached_chat_opens_while_a_background_history_batch_is_being_kept", async () => {
  let release!: () => void;
  const s = await ui(manyChats(60, 3), (st) => { release = st.host.hold("/admin/api/batch"); });
  const data = s.core.inner.data;
  // The chat was opened before. Its own messages are already on the device, while the station's other histories
  // come back in a batch. Start opening it as the first of those histories is put.
  data.putItems("entry", ST, "1", entries(1, 3).map((e) => [e.n, { ...e, thread: 1 }]));
  await s.host.settle();
  const put = data.putItems.bind(data);
  const saved: string[] = [];
  data.putItems = (...args) => {
    put(...args);
    if (args[0] !== "entry" || args[1] !== ST || args[2] === "1") return;
    saved.push(args[2]);
    if (saved.length === 1) setImmediate(() => subscribe(s.core, s.ui, 1, { topic: "thread", station: ST, thread: 1 }));
  };
  const emit = s.host.emit.bind(s.host);
  let savedAtDisplay: number | null = null;
  s.host.emit = (client, message) => {
    const value = message as J;
    if (client === s.ui && value.id === 1 && value.value?.entries?.length === 3 && savedAtDisplay === null) savedAtDisplay = saved.length;
    emit(client, message);
  };
  try {
    release();
    await s.host.time.pass(1000, 20);
    assert.ok(savedAtDisplay !== null, "the cached chat is shown");
    assert.ok(savedAtDisplay < 39, `the chat opens before all 39 other histories in the batch are kept (saw ${savedAtDisplay})`);
    for (const id of [1, 30, 60]) assert.deepEqual(data.logNumbers("entry", ST, String(id)), [1, 2, 3]);
  } finally {
    s.core.close();
  }
});

test("a_thread_removed_while_a_history_batch_is_kept_stays_removed", async () => {
  let release!: () => void;
  const s = await ui(manyChats(60, 3), (st) => { release = st.host.hold("/admin/api/batch"); });
  const data = s.core.inner.data;
  const put = data.putItems.bind(data);
  let removed = false;
  let staleAnswerArrived = false;
  data.putItems = (...args) => {
    put(...args);
    if (args[0] !== "entry" || args[1] !== ST) return;
    if (args[2] === "60") setImmediate(() => {
      removed = true;
      s.core.inner.stations.onEvent(ST, "thread-removed", JSON.stringify({ id: 58 }));
    });
    if (args[2] === "58" && removed) staleAnswerArrived = true;
  };
  try {
    release();
    await s.host.time.pass(1000, 20);
    assert.equal(staleAnswerArrived, true, "the old batch answer came after the removal");
    assert.equal(data.thread(ST, 58), undefined);
    assert.deepEqual(data.logNumbers("entry", ST, "58"), [], "an old batch cannot bring the removed chat's messages back");
  } finally {
    s.core.close();
  }
});

test("a_cached_chat_opens_while_the_station_prepares_its_history_sweep", async () => {
  const s = await ui(manyChats(60, 3));
  const data = s.core.inner.data;
  // (the history sweep reads the span of each short thread in channels.ts `#fillNext`)
  const numbers = data.logSpan.bind(data);
  const inspected: string[] = [];
  data.logSpan = (...args) => {
    const result = numbers(...args);
    if (args[0] !== "entry" || args[1] !== ST || args[2] === "1") return result;
    inspected.push(args[2]);
    if (inspected.length === 1) setImmediate(() => subscribe(s.core, s.ui, 1, { topic: "thread", station: ST, thread: 1 }));
    return result;
  };
  const emit = s.host.emit.bind(s.host);
  let inspectedAtDisplay: number | null = null;
  s.host.emit = (client, message) => {
    const value = message as J;
    if (client === s.ui && value.id === 1 && value.value?.entries?.length === 3 && inspectedAtDisplay === null) inspectedAtDisplay = inspected.length;
    emit(client, message);
  };
  try {
    // A fresh sweep starts after the station's lists are read again. Opening this cached chat must not wait for the
    // station's other histories to be inspected before the core gives the page its value.
    s.core.inner.stations.snapshot(ST);
    await s.host.time.pass(1000, 20);
    assert.ok(inspectedAtDisplay !== null, "the cached chat is shown");
    assert.ok(inspectedAtDisplay < 59, `the chat opens while the history sweep is prepared (inspected ${inspectedAtDisplay})`);
  } finally {
    s.core.close();
  }
});

test("a_cached_chat_opens_while_changed_channels_are_checked", async () => {
  const s = await ui(manyChats(60, 3));
  await s.host.time.pass(5_000, 50);
  // Watch `behind` directly because it skips `logSpan` when the span is cached.
  const channels = s.core.inner.stations.channels;
  const behind = channels.behind.bind(channels);
  const inspected = new Set<string>();
  let checking = false;
  channels.behind = (c) => {
    const result = behind(c);
    if (!checking || c.kind.name !== "entry" || c.station !== ST || c.id === "1") return result;
    const first = inspected.size === 0;
    inspected.add(c.id);
    if (first) setImmediate(() => subscribe(s.core, s.ui, 1, { topic: "thread", station: ST, thread: 1 }));
    return result;
  };
  const emit = s.host.emit.bind(s.host);
  let inspectedAtDisplay: number | null = null;
  s.host.emit = (client, message) => {
    const value = message as J;
    if (client === s.ui && value.id === 1 && value.value?.entries?.length === 3 && inspectedAtDisplay === null) inspectedAtDisplay = inspected.size;
    emit(client, message);
  };
  try {
    // A burst of summaries is coalesced before checking whether each channel is behind.
    for (let id = 2; id <= 60; id++) s.core.inner.stations.putThread(ST, threadView(id, 3));
    checking = true;
    await s.host.time.pass(1_000, 20);
    assert.ok(inspectedAtDisplay !== null, "the cached chat is shown");
    assert.ok(inspectedAtDisplay >= 1, "the chat opens after checking starts");
    assert.ok(inspectedAtDisplay < 59, `the chat opens before all 59 other channels are checked (inspected ${inspectedAtDisplay})`);
    assert.equal(inspected.size, 59, "all other channels are checked");
  } finally {
    s.core.close();
  }
});

test("a_cached_chat_opens_while_an_older_station_schedules_history", async () => {
  let release!: () => void;
  const s = await ui(manyChats(60, 3), (st) => {
    st.batches.on = false;
    release = st.host.hold("/admin/api/batch");
  });
  const data = s.core.inner.data;
  data.putItems("entry", ST, "1", entries(1, 3).map((e) => [e.n, { ...e, thread: 1 }]));
  await s.host.settle();
  const scheduled = new Set<string>();
  stationLater(s.host, (req) => {
    const id = req.method === "GET" && /\/threads\/(\d+)\/entries\?/.exec(req.url)?.[1];
    if (id && id !== "1" && !scheduled.has(id)) {
      scheduled.add(id);
      if (scheduled.size === 1) setImmediate(() => subscribe(s.core, s.ui, 1, { topic: "thread", station: ST, thread: 1 }));
    }
    return undefined;
  });
  const emit = s.host.emit.bind(s.host);
  let scheduledAtDisplay: number | null = null;
  s.host.emit = (client, message) => {
    const value = message as J;
    if (client === s.ui && value.id === 1 && value.value?.entries?.length === 3 && scheduledAtDisplay === null) scheduledAtDisplay = scheduled.size;
    emit(client, message);
  };
  try {
    release();
    await s.host.time.pass(1_000, 20);
    assert.ok(scheduledAtDisplay !== null, "the cached chat is shown");
    assert.ok(scheduledAtDisplay < 59, `the chat opens before all 59 other histories are scheduled (saw ${scheduledAtDisplay})`);
  } finally {
    s.core.close();
  }
});

test("a_station_from_before_batches_is_read_a_request_a_read", async () => {
  const { host, core } = await started(manyChats(3, 3), 0, undefined, (st) => (st.batches.on = false));
  // Asked once, refused (it has no such route): each read its own request, as before.
  const alone = (path: string) => host.requests.filter((r) => r.method === "GET" && r.url.endsWith(path)).length;
  assert.equal(batchesIn(host).length, 1);
  assert.deepEqual([1, 2, 3].map((id) => alone(`/admin/api/threads/${id}/entries?limit=50`)), [1, 1, 1]);
  assert.equal(alone("/admin/api/sessions/k1?turns=0&jobs=now"), 1);
  for (const id of [1, 2, 3]) assert.deepEqual(core.inner.data.logNumbers("entry", ST, String(id)), [1, 2, 3]);
  core.close();
});

test("a_read_of_the_history_that_brings_nothing_is_not_asked_again_until_the_next_sweep", async () => {
  // A chat said to go to 5, whose station gives nothing.
  const answers: J = { ...base(), "GET /threads": [threadView(7, 5)], "GET /threads/7/entries?limit=50": { last: 5, entries: [] } };
  const { host, core } = await started(answers);
  await host.time.pass(5_000, 500);
  assert.equal(gets(host, "/admin/api/threads/7/entries?limit=50"), 1);
  core.inner.stations.snapshot(ST);
  await host.settle();
  assert.equal(gets(host, "/admin/api/threads/7/entries?limit=50"), 2, "asked again in the next");
  core.close();
});

test("lists_held_are_read_again_as_what_changed_of_them", async () => {
  const answers: J = { ...base(), "GET /sessions": [session("k1"), session("k2")], "GET /sessions/k2": { session: session("k2"), threads: [], turns: [], jobs: [] } };
  const s = await ui(answers);
  const { host, core } = s;
  // Nothing held: read whole.
  assert.deepEqual([gets(host, "/admin/api/threads?archived=0"), heldIn(host, 0, "threads").length], [1, 0]);
  // Held, each row as the station has it (the fields the device keeps apart put back too): read again, every row is
  // held as it is, and the station would send none.
  const lists: [string, string, string][] = [["threads", "id", "GET /threads"], ["sessions", "key", "GET /sessions"]];
  const asked = (from: number) => lists.map(([list]) => heldIn(host, from, list).at(-1));
  const as = (rows: J[], id: string) => Object.fromEntries(rows.map((r) => [String(r[id]), digest(r)]));
  let from = host.requests.length;
  core.inner.stations.snapshot(ST);
  await host.settle();
  assert.deepEqual(asked(from), lists.map(([, id, get]) => as(answers[get], id)));
  // So after the app starts anew, the rows read from its database.
  const again = await reopen(s);
  from = host.requests.length;
  again.core.inner.stations.snapshot(ST);
  await host.settle();
  assert.deepEqual(asked(from), lists.map(([, id, get]) => as(answers[get], id)));
  // One thread on, one new: the device has the lists as the station does.
  answers["GET /threads"] = [threadView(7, 4), threadView(8, 1)];
  answers["GET /threads/7/entries?after=3&limit=50"] = { last: 4, entries: [entry(4, "m4")] };
  again.core.inner.stations.snapshot(ST);
  await host.settle();
  const threads = (again.core.inner.data.get({ topic: "threads", station: ST }) as J[]).map((t) => [t.id, t.last]).sort();
  assert.deepEqual(threads, [[7, 4], [8, 1]]);
  assert.deepEqual((again.core.inner.data.get({ topic: "sessions", station: ST }) as J[]).map((x) => x.key).sort(), ["k1", "k2"]);
  assert.equal(host.requests.filter((r) => r.method === "GET" && r.url.endsWith("/admin/api/threads?archived=0")).length, 1, "whole only the first time");
  again.core.close();
});

test("a_station_from_before_is_read_whole_and_asked_again_after_a_while", async () => {
  const { host, core, changes } = await started(base());
  changes.on = false;
  const lists = ["threads", "sessions"];
  const asked = (from: number) => lists.map((l) => heldIn(host, from, l).length).reduce((a, b) => a + b, 0);
  const whole = (from: number) => lists.map((l) => host.requests.slice(from).filter((r) => r.method === "GET" && r.url.endsWith(`/admin/api/${listPath(l)}`)).length);
  let from = host.requests.length;
  core.inner.stations.snapshot(ST);
  await host.settle();
  // Asked what changed, refused (it has no such route): read whole, and the rest whole at once.
  assert.ok(asked(from) >= 1);
  assert.deepEqual(whole(from), [1, 1]);
  from = host.requests.length;
  core.inner.stations.snapshot(ST);
  await host.settle();
  assert.deepEqual([asked(from), whole(from)], [0, [1, 1]]);
  // Updated since, maybe: asked again after a while.
  changes.on = true;
  host.advance(CHANGES_RETRY_MS);
  from = host.requests.length;
  core.inner.stations.snapshot(ST);
  await host.settle();
  assert.deepEqual([asked(from), whole(from)], [2, [0, 0]]);
  core.close();
});

test("what_changed_answered_no_or_not_adding_up_is_read_whole", async () => {
  const { host, core } = await started(base());
  // A row in the order neither held nor sent.
  let reply: unknown = { order: ["7", "x"], rows: [] };
  stationReplies(host, (req) => (req.method === "POST" && req.url.endsWith("/admin/api/changed/threads?archived=0") ? reply : undefined));
  const whole = (from: number) => host.requests.slice(from).filter((r) => r.method === "GET" && r.url.endsWith("/admin/api/threads?archived=0")).length;
  let from = host.requests.length;
  core.inner.stations.snapshot(ST);
  await host.settle();
  assert.equal(whole(from), 1);
  assert.deepEqual((core.inner.data.get({ topic: "threads", station: ST }) as J[]).map((r) => r.id), [7]);
  // Answered no (too much held, say): read whole, and asked again the next time.
  reply = status(413, { error: "request too large" });
  for (const _ of [1, 2]) {
    from = host.requests.length;
    core.inner.stations.snapshot(ST);
    await host.settle();
    assert.deepEqual([heldIn(host, from, "threads").length, whole(from)], [1, 1]);
  }
  core.close();
});

test("writes_bring_what_they_touch_up_to_date", async () => {
  const { host, core } = await started({
    ...base(),
    "GET /sessions": [summary("k 1", 0), summary("other", 0)],
    "GET /sessions/k%201": { session: summary("k 1", 0), threads: [], turns: [] },
    "GET /sessions/other": { session: summary("other", 0), threads: [], turns: [] },
    "GET /threads": [],
    "POST /sessions/k%201/stop": {},
    "GET /slack/config-token": {},
    "POST /profiles/p/check": {},
    "POST /updates/channel": [],
    "POST /slack/config-tokens": {},
  });
  const perform = (name: string, params: J) => run(core.inner.stations.perform(op(name, params), null));
  await host.settle();
  assert.notEqual(core.inner.data.get({ topic: "session", station: ST, key: "k 1" }), undefined);
  const [s, k, o, other, chats] = ["/admin/api/sessions", "/admin/api/sessions/k%201?turns=0&jobs=now", "/admin/api/overview", "/admin/api/sessions/other?turns=0&jobs=now", "/admin/api/chats"].map((p) => gets(host, p));
  await perform("session.stop", { key: "k 1" });
  await host.settle();
  // Its process stopped: its own detail read again before the call answers; the lists that show it its station tells
  // as they change, and are not read whole again.
  assert.equal(gets(host, "/admin/api/sessions"), s);
  assert.equal(gets(host, "/admin/api/sessions/k%201?turns=0&jobs=now"), k + 1);
  assert.equal(gets(host, "/admin/api/chats"), chats);
  assert.equal(gets(host, "/admin/api/sessions/other?turns=0&jobs=now"), other);
  assert.equal(gets(host, "/admin/api/overview"), o);
  // A profile edit answers the overview: that is the record now, nothing is read again.
  // (Checked already: a profile not checked yet is checked as it appears, which reads the overview again.)
  const edited = { ...overview, profiles: [{ id: "p", check: { state: "ok", detail: "", checkedAt: 1 } }] };
  stationReplies(host, (req) => (req.method === "PUT" && req.url.endsWith("/profiles/p") ? edited : undefined));
  const put = await perform("profile.put", { id: "p", input: {} });
  assert.deepEqual(put, edited, JSON.stringify(host.requests.slice(-3).map((r) => [r.method, r.url])));
  assert.deepEqual(core.inner.data.get({ topic: "overview", station: ST }), edited);
  assert.equal(gets(host, "/admin/api/overview"), o);
  await perform("profile.check", { id: "p" });
  await host.settle();
  assert.equal(gets(host, "/admin/api/overview"), o + 1);
  // Put on another update channel: its versions (the overview's) read again.
  await perform("software.channel", { channel: "beta" });
  await host.settle();
  assert.equal(gets(host, "/admin/api/overview"), o + 2);
  // Another chat on a session answers its thread, which goes into the records without a request.
  const reads = host.requests.length;
  stationReplies(host, (req) => (req.method === "POST" && req.url.endsWith("/admin/api/threads") ? { ...threadView(9, 0), sessions: [{ thread: 9, session: "k 1" }] } : undefined));
  await perform("chat.forSession", { session: "k 1" });
  await host.settle();
  assert.equal((core.inner.data.get({ topic: "session", station: ST, key: "k 1" }) as J).threads[0].id, 9);
  assert.equal((core.inner.data.get({ topic: "threads", station: ST }) as J)[0].id, 9);
  // The threads and sessions are not read again for it. (The station's marks of the chats are, which say what only it
  // can of the new chat; and the sync brings the new chat's entries onto the device.)
  assert.deepEqual(
    host.requests.slice(reads).map((r) => `${r.method} ${r.url.replace("https://stillfail.test/admin/api", "")}`).filter((r) => !r.includes("/threads/9/entries") && r !== "GET /chats?marks=1&own=1"),
    ["POST /threads"],
  );
  // A read changes nothing.
  await run(core.inner.stations.requests.call(remote(), "GET", "/slack/config-token", null));
  assert.equal(gets(host, "/admin/api/overview"), o + 2);
  // The workspace's app configuration token: every Slack connect's app is read again, as it now reads.
  let app = "no_config_token";
  stationReplies(host, (req) => (req.url.endsWith("/connects/ds/slack-app") ? { state: app } : req.url.endsWith("/overview") ? { ...edited, connects: [{ id: "ds", kind: "slack" }] } : undefined));
  core.inner.data.set({ topic: "overview", station: ST }, { ...edited, connects: [{ id: "ds", kind: "slack" }] });
  app = "ok";
  await perform("slack.addConfigToken", { refreshToken: "x" });
  assert.equal((core.inner.data.get({ topic: "slackApp", station: ST, connect: "ds" }) as J).state, "ok");
  core.close();
});

test("operation_effects_do_not_depend_on_the_wire_path", async () => {
  const { host, core } = await started({ ...base(), "POST /different-endpoint": {}, "POST /slack/verify": {}, "GET /jobs/j": { connects: [], profiles: [] } });
  await host.settle();
  const before = gets(host, "/admin/api/overview");
  const check = op("profile.check", { id: "p" });
  await run(core.inner.stations.perform({ ...check, path: "/different-endpoint" }, null));
  await host.settle();
  assert.equal(gets(host, "/admin/api/overview"), before + 1);
  await run(core.inner.stations.perform(op("slack.verify", { appToken: "app", botToken: "bot" }), null));
  await host.settle();
  assert.equal(gets(host, "/admin/api/overview"), before + 1, "checking tokens is not a settings change");
  // A response that happens to resemble an overview does not give a read write effects.
  await run(core.inner.stations.perform(op("job.get", { id: "j" }), null));
  await host.settle();
  assert.equal(gets(host, "/admin/api/overview"), before + 1);
  core.close();
});

test("archive_fallback_updates_the_session_only_after_success", async () => {
  const answers: J = { ...base(), "GET /sessions/k": { session: summary("k", 0), threads: [], turns: [] }, "GET /sessions": [summary("k", 0)] };
  const { host, core } = await started(answers);
  await host.settle();
  const archive = op("chat.archive", { thread: 7, session: "k", archived: true });
  const before = gets(host, "/admin/api/sessions/k?turns=0&jobs=now");
  const posts = (path: string) => host.requests.filter((r) => r.method === "POST" && r.url.endsWith(path)).length;
  answers["POST /threads/7/archive"] = status(403, { error: "denied" });
  assert.equal((await failure(core.inner.stations.perform(archive, null))).status, 403);
  assert.equal(posts("/admin/api/sessions/k/archive"), 0);
  assert.equal(gets(host, "/admin/api/sessions/k?turns=0&jobs=now"), before);
  answers["POST /threads/7/archive"] = status(404, {});
  answers["POST /sessions/k/archive"] = status(500, {});
  await failure(core.inner.stations.perform(archive, null));
  await host.settle();
  assert.equal(gets(host, "/admin/api/sessions/k?turns=0&jobs=now"), before);
  answers["POST /sessions/k/archive"] = {};
  await run(core.inner.stations.perform(archive, null));
  await host.settle();
  assert.equal(gets(host, "/admin/api/sessions/k?turns=0&jobs=now"), before + 1);
  assert.equal(posts("/admin/api/sessions/k/archive"), 2);
  core.close();
});

/// A log as the station said it (the topic goes out with its last line and when, in words, besides).
/// A job's log as sent: its lines' words (its last line where it is asked alone), and when it grew.
const raw = (log: J) => ({ text: log.lines ? log.lines.map((l: J) => l.runs.map((r: J) => r.text).join("")).join("\n") : (log.last ?? ""), outputAt: log.outputAt });
const sessionOf = (core: J, key: string) => core.inner.data.get({ topic: "session", station: ST, key }) as J;
const reqs = (host: FakeHost) => host.requests.filter((r) => r.url.includes("/admin/api/")).length;

test("messages_its_agent_takes_leave_it_at_work_until_its_summary_says_the_turn_they_began", async () => {
  // Asked something of the viewer (need_help), then answered: the station tells at once that its agent took the answer
  // (`session-pending`), its summary with the turn that took it read after. Between the two the agent stood asking
  // again, and the chat's end said what it needed once more for a moment (2026-11-04).
  const asked = { kind: "message", declared: "block", ending: "need_help", need: "手机空出来时告诉我", outcome: "completed", startedAt: 1, endedAt: 2 };
  const told = { ...summary("a", 1), pending: 1, lastTurn: asked };
  const answers: J = { ...base(), "GET /sessions": [told], "GET /sessions/a": { session: told, threads: [], turns: [], jobs: [] } };
  const { host, core, push } = await started(answers);
  await host.settle();
  const held = () => core.inner.data.summary(ST, "a") as J;
  const status = () => present.sessionStatus(held());
  assert.equal(status(), "queued");
  push("session-pending", { key: "a", pending: 0 });
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  assert.equal(held().pending, 0);
  assert.equal(status(), "running");
  // Its summary, read after, says where it stands.
  push("session", { ...summary("a", 2), lastTurn: { ...asked, declared: null, ending: null, need: null, outcome: null, startedAt: 3, endedAt: null } });
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  assert.equal(status(), "running");
  core.close();
});

test("a new message clears a failed start until the station reports the new attempt", async () => {
  const failed = { ...summary("a", 1), pending: 1, process: "cold", startFailed: true };
  const answers: J = { ...base(), "GET /sessions": [failed], "GET /sessions/a": { session: failed, threads: [], turns: [], jobs: [] } };
  const { host, core, push } = await started(answers);
  await host.settle();
  const held = () => core.inner.data.summary(ST, "a") as J;
  assert.equal(present.sessionStatus(held()), "failed");
  push("session-pending", { key: "a", pending: 2 });
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  assert.equal(present.sessionStatus(held()), "queued");
  push("session", { ...failed, pending: 2 });
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  assert.equal(present.sessionStatus(held()), "failed");
  push("session-pending", { key: "a", pending: 0 });
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  assert.equal(present.sessionStatus(held()), "running");
  core.close();
});

test("a chat stops showing its agent at work when the station reports a refused start", async () => {
  const initial: J = base();
  const queued = { ...session("k1"), pending: 1 };
  const row = { ...initial["GET /chats?shared=1"][0], agents: [{ key: "k1", runtime: "claude", model: null, effort: null, process: "cold", pending: 1, lastTurn: null }] };
  const answers: J = { ...initial, "GET /sessions": [queued], "GET /sessions/k1": { session: queued, threads: [], turns: [], jobs: [] }, "GET /chats?shared=1": [row] };
  const { host, core, push, ui: id, values, read } = await ui(answers);
  push("made", { rows: true, marks: true, shared: true });
  subscribe(core, id, 1, { topic: "chat", station: ST, thread: 7 });
  await coalesce(host);
  await read();
  assert.equal(v(values, 1).agents[0].status, "queued");
  push("session", { ...queued, startFailed: true });
  push("chat-shared", { ...row, agents: [{ ...row.agents[0], startFailed: true }] });
  await coalesce(host);
  await read();
  assert.equal(v(values, 1).agents[0].status, "failed");
  assert.equal(v(values, 1).agents[0].session.pending, 1, "the message remains waiting for a later attempt");
  core.close();
});

test("a_chats_end_says_nothing_of_its_ended_turn_from_the_viewers_words_sent_until_the_next_turn_ends", async () => {
  // Words sent to an agent that ended done: its end said 完成 again under them, from the shared row read after the
  // station took them, the turn they began not in it yet (2026-11-08). The page's own summary says at once.
  const done = { kind: "input", declared: "final", ending: "all_done", need: "已合进 main", outcome: "completed", startedAt: 1, endedAt: 2 };
  const marks = { card: {}, need: {}, answered: {}, suggested: [], verdicts: {}, reviews: false, kept: [], hidden: [], muted: [], pins: {}, openers: {}, opened: {}, shares: {}, clientKeys: {}, teams: {}, selves: [], dismissed: [], reads: { 7: 3 } };
  const told = { ...summary("k1", 1), lastTurn: done };
  const shared = (lastTurn: J, process = "cold") => ({
    id: "k1", session: "k1", thread: 7, title: "", agents: [{ key: "k1", runtime: "claude", model: null, effort: null, process, pending: 0, lastTurn }],
    last: { seq: 3, authorKind: "agent", author: "k1", text: "好", createdAt: 3 }, unread: false, mine: true, lastActiveAt: 3, connect: null, origin: null, creator: null,
    people: [], ws: null, named: { thread: { surface: "ember", title: "部署", autoTitle: null }, firstText: null, channelName: null }, mineOf: [], said: { n: 3, authorKind: "agent", author: "k1", other: 3 }, pinned: null,
  });
  const answers: J = { ...base(), "GET /sessions": [told], "GET /sessions/k1": { session: told, threads: [], turns: [], jobs: [] }, "GET /chats?marks=1": marks, "GET /chats?shared=1": [shared(done)] };
  let accept: (res: ReturnType<typeof jsonResponse>) => void = () => {};
  const { host, core, push, ui: id, values, read } = await ui(answers, (s) => stationLater(s.host, (req) => (req.method === "POST" && req.url.endsWith("/threads/7/messages") ? new Promise((r) => (accept = r)) : undefined)));
  push("made", { rows: true, marks: true, shared: true });
  subscribe(core, id, 1, { topic: "chat", station: ST, thread: 7 });
  await coalesce(host);
  await read();
  const state = () => v(values, 1).stateText ?? null;
  assert.equal(state(), "已完成：已合进 main");
  // On its way.
  call(core, id, 2, "chat.send", { station: ST, thread: 7, text: "继续" });
  await read();
  assert.equal(v(values, 1).outbox.length, 1);
  assert.equal(state(), null);
  // Had, waiting for its agent, then taken: the shared row still the one before.
  accept(jsonResponse(200, { n: 4 }));
  push("thread", { id: 7, entries: [entry(4, "继续")] });
  push("session-pending", { key: "k1", pending: 1 });
  await coalesce(host);
  await read();
  assert.equal(v(values, 1).outbox.length, 0);
  assert.equal(state(), null);
  push("session-pending", { key: "k1", pending: 0 });
  await coalesce(host);
  await read();
  assert.equal(state(), null);
  // The turn it began ended: said again.
  const again = { ...done, need: "又合了一个", startedAt: 4, endedAt: 5 };
  push("session", { ...summary("k1", 2), lastTurn: again });
  push("chat-shared", shared(again));
  await coalesce(host);
  await read();
  assert.equal(state(), "已完成：又合了一个");
  core.close();
});

test("an_agent_waiting_on_its_work_stays_at_it_as_messages_are_given_it_until_the_turn_they_begin", async () => {
  // Waiting on a job it started, then written to: between the station's word that a message waits for it and that it
  // took it, it stood queued, its activity in the chat gone and back (2026-11-08).
  const waits = { kind: "input", declared: "waiting", ending: "waiting", waitFor: "CI 跑完", outcome: "completed", startedAt: 1, endedAt: 2 };
  const told = { ...summary("a", 1), lastTurn: waits };
  const answers: J = { ...base(), "GET /sessions": [told], "GET /sessions/a": { session: told, threads: [], turns: [], jobs: [] } };
  const { host, core, push } = await started(answers);
  await host.settle();
  const held = () => core.inner.data.summary(ST, "a") as J;
  const at = () => [present.sessionStatus(held()), present.waiting(held())?.text ?? null];
  assert.deepEqual(at(), ["running", "等待：CI 跑完"]);
  push("session-pending", { key: "a", pending: 1 });
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  assert.deepEqual(at(), ["running", "等待：CI 跑完"]);
  push("session-pending", { key: "a", pending: 0 });
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  assert.deepEqual(at(), ["running", null]);
  core.close();
});

test("jobs_are_put_in_place_from_their_events_and_from_stopping_them", async () => {
  const job = (id: string, state: string) => ({ id, session: "a", name: id, state, port: 4817, startedAt: 1 });
  const answers: J = {
    ...base(),
    "GET /sessions": [summary("a", 0)],
    "GET /sessions/a": { session: summary("a", 0), threads: [], turns: [], jobs: [job("j1", "running")] },
    "GET /jobs": [{ ...job("j1", "running"), chat: { id: "7", title: "t", archived: false } }],
    "POST /jobs/j1/stop": job("j1", "stopped"),
  };
  const { host, core, push } = await started(answers);
  await host.settle();
  const open = () => core.inner.data.get({ topic: "jobs", station: ST }) as J[];
  const reads = reqs(host);
  // Stopped from a page: the answer is the job as it is now, in its chat and gone from the open ones, with nothing
  // read again.
  await run(core.inner.stations.perform(op("job.stop", { id: "j1" }), null));
  await host.settle();
  assert.equal(sessionOf(core, "a").jobs[0].state, "stopped");
  assert.deepEqual(open(), []);
  assert.equal(reqs(host), reads + 1);
  // Started again elsewhere (an agent, another device): its event puts it back directly without re-reading /jobs.
  push("job", job("j1", "running"));
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  assert.equal(sessionOf(core, "a").jobs[0].state, "running");
  assert.equal(open()[0].chat.id, "7");
  assert.equal(gets(host, "/admin/api/jobs?chats=0"), 1);
  // A brand-new open job goes straight to the front of open jobs without re-reading /jobs.
  push("job", job("j3", "running"));
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  assert.deepEqual(open().map((j: J) => j.id), ["j3", "j1"]);
  assert.equal(gets(host, "/admin/api/jobs?chats=0"), 1);
  push("job-removed", { id: "j3", session: "a" });
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  assert.deepEqual(open().map((j: J) => j.id), ["j1"]);
  // A new one goes in front of its session's; one listed keeps its chat as it changes.
  push("job", job("j2", "failed"));
  push("job", { ...job("j1", "exited"), restarts: 1 });
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  const jobs = sessionOf(core, "a").jobs;
  assert.deepEqual([jobs[0].id, jobs[1].state], ["j2", "exited"]);
  assert.equal(open()[0].restarts, 1);
  assert.equal(open()[0].chat.id, "7");
  assert.equal(gets(host, "/admin/api/jobs?chats=0"), 1);
  // One that was over, cleared (here or on another device): out of its chat's.
  push("job-removed", { id: "j2", session: "a" });
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  assert.deepEqual(sessionOf(core, "a").jobs.map((j: J) => j.id), ["j1"]);
  // One still up removed (its station dropped it): no longer among the open ones at once, nothing read again.
  const before = gets(host, "/admin/api/jobs?chats=0");
  push("job-removed", { id: "j1", session: "a" });
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  assert.deepEqual(sessionOf(core, "a").jobs, []);
  assert.deepEqual(open(), []);
  assert.equal(gets(host, "/admin/api/jobs?chats=0"), before);
  core.close();
});

test("a_sessions_jobs_leave_the_open_ones_as_it_is_removed", async () => {
  const job = (id: string, session: string) => ({ id, session, name: id, state: "running", port: 4817, startedAt: 1 });
  const answers: J = {
    ...base(),
    "GET /sessions": [summary("a", 0), summary("b", 0)],
    "GET /jobs": [job("j1", "a"), job("j2", "b")],
  };
  const { host, core, push } = await started(answers);
  await host.settle();
  const open = () => (core.inner.data.get({ topic: "jobs", station: ST }) as J[]).map((j: J) => j.id);
  assert.deepEqual(open().sort(), ["j1", "j2"]);
  push("session-removed", { key: "a" });
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  assert.deepEqual(open(), ["j2"], "the other session's stays");
  core.close();
});

test("a_jobs_log_is_read_once_and_then_kept_current_by_the_stations_events", async () => {
  const { host, core, push, streams } = await started({
    ...base(),
    "GET /jobs/j1/log?lines=400": { text: "a\nb", outputAt: 5, follows: true },
    "GET /jobs/j1/log?lines=1": { text: "b", outputAt: 5, follows: true },
  });
  const ui = core.connect();
  const values = new Map();
  const log = (lines: number) => ({ topic: "jobLog", station: ST, job: "j1", lines });
  const openStreams = () => streams.filter((s) => !s.closed).map((s) => s.path);
  subscribe(core, ui, 1, log(400));
  await host.settle();
  await host.settle();
  apply(host, values);
  assert.deepEqual(raw(v(values, 1)), { text: "a\nb", outputAt: 5 });
  assert.deepEqual(openStreams(), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&job=j1&lines=400&spare=1"]);
  // As it grows the station says so, each topic its own lines; nothing is read again, and nothing waits to.
  subscribe(core, ui, 2, log(1));
  await host.settle();
  await host.settle();
  assert.deepEqual(openStreams(), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&job=j1&lines=1&job=j1&lines=400&spare=1"]);
  host.time.sleeps.length = 0;
  push("job-log", { id: "j1", lines: 400, text: "a\nb\nc", outputAt: 9 });
  push("job-log", { id: "j1", lines: 1, text: "c", outputAt: 9 });
  await host.settle();
  apply(host, values);
  assert.deepEqual(raw(v(values, 1)), { text: "a\nb\nc", outputAt: 9 });
  assert.deepEqual(raw(v(values, 2)), { text: "c", outputAt: 9 });
  // (each line by its number, those there before as they were: a line more is that line)
  assert.deepEqual(v(values, 1).lines.map((l: J) => l.n), [0, 1, 2]);
  await host.time.pass(5_000, 100);
  assert.deepEqual([gets(host, "/admin/api/jobs/j1/log?lines=400"), gets(host, "/admin/api/jobs/j1/log?lines=1")], [1, 1]);
  // Given up: the stream no longer asks for it (once its grace is over).
  core.receive(ui, { kind: "unsubscribe", id: 1, unsubscribe: true });
  await host.time.pass(EVICT_AFTER_MS + 500, 500);
  assert.deepEqual(openStreams(), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&job=j1&lines=1&spare=1"]);
  core.close();
});

test("a_jobs_log_on_a_station_that_does_not_follow_it_is_read_again_less_often_while_it_stays_the_same", async () => {
  // Deliberately otherwise (rule 2): the Rust core read an older station's log again and again,
  // backing off; the TS core reads it once as it opens and never again.
  const answers: J = { ...base(), "GET /jobs/j1/log?lines=1": { text: "a", outputAt: 5 } };
  const { host, core } = await started(answers);
  const ui = core.connect();
  const values = new Map();
  subscribe(core, ui, 1, { topic: "jobLog", station: ST, job: "j1", lines: 1 });
  await host.settle();
  await host.settle();
  apply(host, values);
  assert.deepEqual(raw(v(values, 1)), { text: "a", outputAt: 5 });
  answers["GET /jobs/j1/log?lines=1"] = { text: "b", outputAt: 6 };
  await host.time.pass(60_000, 1_000);
  assert.equal(gets(host, "/admin/api/jobs/j1/log?lines=1"), 1);
  core.close();
});

test("requests_carry_the_trace_they_are_made_in", async () => {
  // Adapted: a topic asks nothing (rule 6), so what carries a trace is the station's reading (one trace from its
  // connecting) and a request made inside a call (its call's trace); one outside every trace has its own.
  const { host, core } = await started(base(), 1);
  const parents = host.requests.filter((r) => r.url.includes("/admin/api/")).map((r) => [r.url, r.headers.find(([k]) => k === "traceparent")?.[1] ?? ""]);
  const trace = parents[0][1].slice(3, 35);
  for (const [url, parent] of parents) {
    assert.ok(parent.startsWith("00-") && parent.endsWith("-01") && parent.length === 55, `${url}: ${parent}`);
  }
  const snapshot = ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&spare=1", "/overview", "/sessions", "/threads?archived=0", "/chats?marks=1&own=1", "/jobs?chats=0"].map((p) => parents.find(([u]) => u === `https://stillfail.test/admin/api${p}`)![1]);
  assert.ok(snapshot.every((p) => p.slice(3, 35) === trace), JSON.stringify(snapshot));
  // Each request is a span of its own.
  assert.equal(new Set(snapshot.map((p) => p.slice(36, 52))).size, snapshot.length);
  // Outside every trace: a trace of its own.
  await run(core.inner.stations.requests.call(remote(), "GET", "/overview", null));
  const last = host.requests.at(-1)!.headers.find(([k]) => k === "traceparent")![1];
  assert.notEqual(last.slice(3, 35), trace);
  core.close();
});

test("topics_are_read_once_and_nothing_runs_on_a_timer", async () => {
  const { host, core, streams } = await started();
  const ui = core.connect();
  const topics = [
    { topic: "session", station: ST, key: "k1" }, { topic: "sessions", station: ST }, { topic: "overview", station: ST }, { topic: "threads", station: ST },
    { topic: "thread", station: ST, thread: 7 }, { topic: "host", station: ST }, { topic: "link", station: ST }, { topic: "live", station: ST, key: "k1" },
  ];
  // (an agent's history shown is the sync's to bring, its latest page first: channel-kinds.ts)
  const counted = (r: { url: string }) => r.url.includes("/admin/api/") && !r.url.includes("/events") && !r.url.includes("/timeline?");
  const reads = () => host.requests.filter(counted).length;
  const before = reads();
  topics.forEach((t, i) => subscribe(core, ui, i + 1, t));
  await host.settle();
  await host.settle();
  // (its live events of the history shown alone, `spare`)
  assert.deepEqual(streams.filter((s) => !s.closed).map((s) => s.path), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&host=1&spare=1&open=k1"]);
  // Subscribing reads nothing: what is held shows (the stream opened anew for the host).
  assert.equal(reads(), before, JSON.stringify(host.requests.filter(counted).slice(before).map((r) => r.url)));
  const requests = reqs(host);
  host.time.sleeps.length = 0;
  await host.time.pass(RECONNECT_MS * 2, 100);
  assert.equal(reqs(host), requests, "idle: no request");
  core.close();
});

// ── threads: their entries are records on the device, a chat's window is read from them ──

const edit = (n: number, target: number, text: string) => ({ thread: 7, n, kind: "edit", target, ts: null, authorKind: "person", author: "a@x.com", text, at: n });
const coalesce = (host: FakeHost) => host.time.pass(EVENTS_COALESCE_MS + 100, 50);

/// A core whose station has `answers`, and a UI on it with its values.
async function ui(answers: J, before?: Parameters<typeof started>[3]) {
  const s = await started(answers, 0, undefined, before);
  const id = s.core.connect();
  const values = new Map<number, unknown>();
  const read = async () => {
    await s.host.settle();
    apply(s.host, values);
  };
  return { ...s, ui: id, values, read };
}

const page = (values: Map<number, unknown>, id = 1) => v(values, id);
const nums = (values: Map<number, unknown>, id = 1) => page(values, id).entries.map((e: J) => e.n);
const texts = (values: Map<number, unknown>, id = 1) => merge(page(values, id).entries).map((m: J) => m.text);
const windowOf = (values: Map<number, unknown>, id = 1) => [page(values, id).first, page(values, id).last, page(values, id).end];
const thread7 = { topic: "thread", station: ST, thread: 7 };
const threadsOf = (core: J) => core.inner.data.get({ topic: "threads", station: ST }) as J[];

test("thread_events_append_entries_and_refresh_summaries", async () => {
  const answers: J = {
    ...base(),
    "GET /threads/7/entries?limit=50": { last: 12, entries: [entry(11, "a"), entry(12, "b")] },
    "GET /threads": [threadView(7, 12, 12, 0)],
    "GET /threads/7": threadView(7, 15, 12, 2),
    "GET /threads/8": threadView(8, 20, 0, 1),
  };
  const { host, core, push, values, read } = await ui(answers);
  core.receive(1, { kind: "subscribe", id: 1, subscribe: thread7 });
  await read();
  assert.deepEqual(texts(values), ["a", "b"]);
  // New entries (an edit among them), in one burst: appended at once, one known already skipped; the summary made
  // from them here (station/thread-after.ts), not read.
  push("thread", { id: 7, entries: [entry(13, "c")] });
  push("thread", { id: 7, entries: [entry(13, "c"), entry(14, "d"), edit(15, 12, "b 改了")] });
  await read();
  assert.deepEqual(nums(values), [11, 12, 13, 14, 15]);
  assert.deepEqual(texts(values), ["a", "b 改了", "c", "d"]);
  assert.equal(page(values).last, 15);
  await coalesce(host);
  assert.equal(gets(host, "/admin/api/threads/7"), 0);
  assert.deepEqual([threadsOf(core)[0].last, threadsOf(core)[0].unread, threadsOf(core)[0].lastMessage.text], [15, 0, "d"], "the viewer's own messages: none unread");
  // A thread not listed yet comes in, first (its last message is the newest).
  push("thread", { id: 8, entries: [{ ...entry(20, "x"), thread: 8 }] });
  await coalesce(host);
  assert.deepEqual(threadsOf(core).map((t) => t.id), [8, 7]);
  // Reading up to the last entry: nothing unread, without a request. Short of it: counted again.
  push("read", { viewer: "a@x.com", thread: 7, n: 15 });
  await host.settle();
  assert.deepEqual([threadsOf(core)[1].unread, threadsOf(core)[1].read], [0, 15]);
  push("read", { viewer: "a@x.com", thread: 8, n: 15 });
  await coalesce(host);
  assert.equal(gets(host, "/admin/api/threads/8"), 2);
  // A thread gone: out of the list.
  answers["GET /threads/8"] = status(404, { error: "unknown thread 8" });
  push("thread", { id: 8, entries: [] });
  await coalesce(host);
  assert.equal(threadsOf(core).length, 1);
  core.close();
});

test("a_chat_not_in_the_threads_held_waits_for_its_station_and_only_one_it_says_is_gone_is_not_there", async () => {
  // A chat made since its station's threads were read (elsewhere, while away; its row on the list already): 对话不存在
  // at once from the list held, while the chat was there to read (2026-11-09).
  const of8 = (n: number, text: string) => ({ ...entry(n, text), thread: 8 });
  const answers: J = {
    ...base(),
    "GET /threads/8/entries?limit=50": { last: 2, entries: [of8(1, "a"), of8(2, "b")] },
    "GET /threads/8": threadView(8, 2),
    "GET /threads/9/entries?limit=50": status(404, { error: "unknown thread 9" }),
    "GET /threads/9": status(404, { error: "unknown thread 9" }),
  };
  const { host, core, ui: id, values, read } = await ui(answers);
  const errors = new Map<number, J>();
  const take = host.takeEmitted.bind(host);
  host.takeEmitted = () => {
    const out = take();
    for (const [, m] of out as [number, J][]) if ("error" in m) errors.set(m.id, m.error);
    return out;
  };
  await read();
  assert.deepEqual(threadsOf(core).map((t) => t.id), [7], "the threads held: read, without 8");
  subscribe(core, id, 1, { topic: "chat", station: ST, thread: 8 });
  subscribe(core, id, 2, { topic: "chat", station: ST, thread: 9 });
  await read();
  await coalesce(host);
  await read();
  assert.equal(errors.get(1), undefined, "a chat not in the threads held is not said to be gone");
  assert.equal(v(values, 1).thread.id, 8);
  assert.deepEqual((v(values, 1).messages as J[]).map((m) => m.text), ["a", "b"]);
  // One its station says is gone: so.
  assert.equal(errors.get(2)?.code, "http_404");
  assert.equal(v(values, 2), undefined);
  core.close();
});

test("a_chat_asked_by_a_session_its_station_does_not_know_says_so_and_never_waits_for_good", async () => {
  // A chat opened by a reference the station has no chat for (a job's chat named by another station, a session a
  // list put in the wrong field): the page waited for good, 「一直 loading」 (2026-11-12). The session is read as the
  // page asks for it, as a thread's summary is, and the station's no is the page's error.
  const answers: J = {
    ...base(),
    "GET /sessions/nope": status(404, { error: "unknown session nope" }),
    "GET /sessions/remote%3Aws%3Aother%3Ak1": status(404, { error: "unknown session" }),
  };
  const { host, core, ui: id, values, read } = await ui(answers);
  const errors = new Map<number, J>();
  const take = host.takeEmitted.bind(host);
  host.takeEmitted = () => {
    const out = take();
    for (const [, m] of out as [number, J][]) if ("error" in m) errors.set(m.id, m.error);
    return out;
  };
  await read();
  subscribe(core, id, 1, { topic: "chat", station: ST, session: "k1" });
  subscribe(core, id, 2, { topic: "chat", station: ST, session: "nope" });
  subscribe(core, id, 3, { topic: "chat", station: ST, session: "remote:ws:other:k1" });
  await read();
  await coalesce(host);
  await read();
  assert.equal(errors.get(1), undefined, "a chat it knows opens");
  assert.notEqual(v(values, 1), undefined);
  for (const n of [2, 3]) {
    assert.equal(errors.get(n)?.code, "http_404", `chat ${n}: the station's no, not a wait`);
    assert.equal(errors.get(n)?.message, t("core-views.error.no_chat"));
    assert.equal(v(values, n), undefined);
  }
  core.close();
});

test("a_thread_its_summary_is_made_of_what_is_said_in_it_is_not_read_again", async () => {
  const { host, core, push, read } = await ui({ ...base(), "GET /threads": [threadView(7, 3)], "GET /threads/7/entries?limit=50": { last: 3, entries: entries(1, 3) } });
  await read();
  const summaries = () => gets(host, "/admin/api/threads/7");
  // The station leaves it to the device: made here from what was said (thread-after.ts), not read.
  push("thread", { id: 7, entries: [entry(4, "m4")] });
  await host.time.pass(EVENTS_COALESCE_MS + 100, 50);
  assert.equal(summaries(), 0);
  const made = threadsOf(core).find((x: J) => x.id === 7);
  assert.deepEqual([made.last, made.lastMessage.text], [4, "m4"]);
  // One it cannot make (an entry left out before it): read.
  push("thread", { id: 7, entries: [entry(9, "m9")] });
  await host.time.pass(EVENTS_COALESCE_MS + 100, 50);
  assert.equal(summaries(), 1);
  core.close();
});

test("a_station_that_makes_the_chat_list_for_everyone_has_the_sidebar_made_of_it_and_what_is_the_viewers", async () => {
  // A row is a chat, named by it: made here of the agents' and the chats' summaries, an agent whose chat the device did
  // not hold was a row of its own named by the agent (none), every chat a 新对话 on a Mac after its update (2026-11-04).
  // The station makes the chat list once for everyone; the device puts on it what is the viewer's own.
  const marks = { card: {}, need: {}, answered: {}, suggested: [], verdicts: {}, reviews: false, kept: [], hidden: [], muted: [], pins: { k1: 9 }, openers: {}, opened: {}, shares: {}, clientKeys: {}, teams: {}, selves: [], dismissed: [], reads: { 7: 2 } };
  const shared = (over: J = {}) => ({
    id: "k1", session: "k1", thread: 7, title: "", agents: [{ key: "k1", runtime: "claude" }], last: { seq: 3, authorKind: "agent", author: "k1", text: "好", createdAt: 3 },
    unread: false, mine: false, lastActiveAt: 3, connect: null, origin: null, creator: null, people: [],
    ws: null, named: { thread: { surface: "ember", title: null, autoTitle: "部署" }, firstText: null, channelName: null },
    mineOf: [{ id: "a@x.com", email: "a@x.com", via: "cloud" }], said: { n: 3, authorKind: "agent", author: "k1", other: 3 }, pinned: null, ...over,
  });
  // The device holds none of the chats' summaries: the list is the station's, not made of them.
  const answers: J = { ...base(), "GET /chats?marks=1": marks, "GET /threads": [], "GET /chats?shared=1": [shared()] };
  answers["GET /chats"] = [];
  const { host, core, push, read } = await ui(answers);
  await read();
  push("made", { rows: true, marks: true, shared: true });
  await coalesce(host);
  const held = () => core.inner.data.chat(ST, "k1") as J;
  assert.deepEqual([held().thread, held().title, held().unread, held().mine, held().pinned], [7, "部署", true, true, 9]);
  push("hidden", { thread: 7, hidden: true });
  await coalesce(host);
  assert.equal(held().hidden, true, "another device's mark is applied to this viewer's shared row");
  push("muted", { thread: 7, muted: true });
  await coalesce(host);
  assert.equal(held().muted, true, "the separate notification setting is synced too");
  // Renamed: the row as the station made it again, told to everyone who sees it.
  push("chat-shared", shared({ named: { thread: { surface: "ember", title: "上线", autoTitle: "部署" }, firstText: null, channelName: null } }));
  // Read up to its latest: not unread.
  push("read", { viewer: "a@x.com", thread: 7, n: 3 });
  await coalesce(host);
  assert.deepEqual([held().title, held().unread], ["上线", false]);
  assert.equal(held().hidden, true, "new activity does not reveal a hidden chat");
  push("chat-shared-removed", { id: "k1" });
  await coalesce(host);
  assert.equal(held(), undefined);
  core.close();
});

test("a_shared_row_read_here_is_read_at_once_without_waiting_for_the_streams_read", async () => {
  // Read on this device, its row unread till the station's stream said the read again: a read whose event never came
  // left the row unread for good (未读消不掉, 2026-11-10).
  const marks = { card: {}, need: {}, answered: {}, suggested: [], verdicts: {}, reviews: false, kept: [], hidden: [], muted: [], pins: {}, openers: {}, opened: {}, shares: {}, clientKeys: {}, teams: {}, selves: [], dismissed: [], reads: { 7: 2 } };
  const shared = {
    id: "k1", session: "k1", thread: 7, title: "", agents: [{ key: "k1", runtime: "claude" }], last: { seq: 3, authorKind: "agent", author: "k1", text: "好", createdAt: 3 },
    unread: false, mine: false, lastActiveAt: 3, connect: null, origin: null, creator: null, people: [],
    ws: null, named: { thread: { surface: "ember", title: null, autoTitle: "部署" }, firstText: null, channelName: null },
    mineOf: [], said: { n: 3, authorKind: "agent", author: "k1", other: 3 }, pinned: null,
  };
  const answers: J = { ...base(), "GET /chats?marks=1": marks, "GET /threads": [], "GET /chats?shared=1": [shared], "PUT /threads/7/read": { n: 3 } };
  answers["GET /chats"] = [];
  const { host, core, push, read } = await ui(answers);
  await read();
  push("made", { rows: true, marks: true, shared: true });
  await coalesce(host);
  const held = () => core.inner.data.chat(ST, "k1") as J;
  assert.equal(held().unread, true);
  await Effect.runPromise(core.inner.stations.read(ST, 7, 3, null));
  await coalesce(host);
  assert.equal(held().unread, false);
  core.close();
});

test("a_shared_chat_created_while_the_stream_is_away_is_listed_when_it_cannot_resume", async () => {
  const marks = { card: {}, need: {}, answered: {}, suggested: [], verdicts: {}, reviews: false, kept: [], pins: {}, openers: {}, opened: {}, shares: {}, clientKeys: {}, teams: {}, selves: [], dismissed: [], reads: {} };
  const row = {
    id: "new-chat", session: "new-chat", thread: 8, title: "", agents: [{ key: "new-chat", runtime: "claude" }],
    last: { seq: 1, authorKind: "agent", author: "new-chat", text: "ready", createdAt: 1 },
    lastActiveAt: 1, ws: null, named: { thread: { surface: "ember", title: "New chat" }, firstText: null, channelName: null },
    mineOf: [], said: { n: 1, authorKind: "agent", author: "new-chat", other: 1 },
  };
  const answers: J = { ...base(), "GET /chats": [], "GET /chats?marks=1": marks, "GET /chats?shared=1": [] };
  const { host, core, push, read, end, streams } = await ui(answers);
  await read();
  push("made", { rows: true, marks: true, shared: true });
  await coalesce(host);
  assert.equal(core.inner.data.chat(ST, "new-chat"), undefined);

  // Another device creates the chat while this stream is away. The station cannot replay the missed events.
  Queue.offerUnsafe(streams.at(-1)!.queue, new TextEncoder().encode('id: 1f2e3d4c.9\nevent: overview\ndata: {}\n\n'));
  await host.settle();
  answers["GET /chats?shared=1"] = [row];
  end();
  await host.time.pass(RECONNECT_MS + 50, 50);
  await coalesce(host);
  assert.equal((core.inner.data.chat(ST, "new-chat") as J)?.title, "New chat", "the refreshed list includes the missed chat");
  core.close();
});

test("a_resumed_shared_stream_does_not_read_the_list_again", async () => {
  const marks = { card: {}, need: {}, answered: {}, suggested: [], verdicts: {}, reviews: false, kept: [], pins: {}, openers: {}, opened: {}, shares: {}, clientKeys: {}, teams: {}, selves: [], dismissed: [], reads: {} };
  const answers: J = { ...base(), "GET /chats": [], "GET /chats?marks=1": marks, "GET /chats?shared=1": [] };
  const { host, core, push, read, end, streams, gate } = await ui(answers);
  await read();
  push("made", { rows: true, marks: true, shared: true });
  await coalesce(host);
  const before = gets(host, "/admin/api/chats?shared=1");
  assert.equal(before, 1);
  Queue.offerUnsafe(streams.at(-1)!.queue, new TextEncoder().encode('id: 1f2e3d4c.9\nevent: overview\ndata: {}\n\n'));
  await host.settle();
  gate.resumes = true;
  end();
  await host.time.pass(RECONNECT_MS + 50, 50);
  await coalesce(host);
  assert.equal(gets(host, "/admin/api/chats?shared=1"), before);
  core.close();
});

test("a_failed_shared_list_refresh_keeps_the_old_list_and_retries", async () => {
  const marks = { card: {}, need: {}, answered: {}, suggested: [], verdicts: {}, reviews: false, kept: [], pins: {}, openers: {}, opened: {}, shares: {}, clientKeys: {}, teams: {}, selves: [], dismissed: [], reads: {} };
  const row = (id: string) => ({ id, session: id, thread: 8, agents: [{ key: id, runtime: "claude" }], lastActiveAt: 1, ws: null, named: { thread: { surface: "ember", title: id }, firstText: null, channelName: null }, mineOf: [], said: null });
  const answers: J = { ...base(), "GET /chats": [], "GET /chats?marks=1": marks, "GET /chats?shared=1": [row("old")] };
  const { host, core, push, read, end, streams } = await ui(answers);
  await read();
  push("made", { rows: true, marks: true, shared: true });
  await coalesce(host);
  assert.ok(core.inner.data.chat(ST, "old"));
  Queue.offerUnsafe(streams.at(-1)!.queue, new TextEncoder().encode('id: 1f2e3d4c.9\nevent: overview\ndata: {}\n\n'));
  await host.settle();
  answers["GET /chats?shared=1"] = status(503, { error: "not ready" });
  end();
  await host.time.pass(RECONNECT_MS + 50, 50);
  await coalesce(host);
  assert.ok(core.inner.data.chat(ST, "old"), "a failed refresh does not empty the list");
  answers["GET /chats?shared=1"] = [row("new")];
  await host.time.pass(READ_RETRY_MS + 200, 50);
  await coalesce(host);
  assert.equal(core.inner.data.chat(ST, "old"), undefined);
  assert.ok(core.inner.data.chat(ST, "new"));
  core.close();
});

test("an_unrelated_read_does_not_reapply_an_older_shared_chat", async () => {
  const marks = { card: {}, need: {}, answered: {}, suggested: [], verdicts: {}, reviews: false, kept: [], pins: {}, openers: {}, opened: {}, shares: {}, clientKeys: {}, teams: {}, selves: [], dismissed: [], reads: {} };
  const row = (title: string) => ({ id: "k1", session: "k1", thread: 8, agents: [{ key: "k1", runtime: "claude" }], lastActiveAt: 1, ws: null, named: { thread: { surface: "ember", title }, firstText: null, channelName: null }, mineOf: [], said: null });
  const answers: J = { ...base(), "GET /chats": [], "GET /sessions": [], "GET /chats?marks=1": marks, "GET /chats?shared=1": [row("first")] };
  const { host, core, push, read } = await ui(answers);
  await read();
  push("made", { rows: true, marks: true, shared: true });
  await coalesce(host);
  let finishOverview: (() => void) | undefined;
  let finishMarks: (() => void) | undefined;
  stationLater(host, (req) => {
    if (req.url.endsWith("/overview")) return new Promise((resolve) => { finishOverview = () => resolve(jsonResponse(200, answers["GET /overview"])); });
    if (req.url.endsWith("/chats?marks=1&own=1")) return new Promise((resolve) => { finishMarks = () => resolve(jsonResponse(200, answers["GET /chats?marks=1"])); });
    return undefined;
  });
  answers["GET /chats?shared=1"] = [row("newer")];
  core.inner.stations.snapshot(ST);
  await host.time.pass(300, 20);
  assert.ok(finishOverview);
  assert.ok(finishMarks);
  push("chat-shared", row("older"));
  await coalesce(host);
  finishMarks();
  await host.time.pass(500, 20);
  assert.equal((core.inner.data.chat(ST, "k1") as J)?.title, "newer");
  finishOverview();
  await coalesce(host);
  assert.equal((core.inner.data.chat(ST, "k1") as J)?.title, "newer");
  core.close();
});

for (const removed of [false, true]) test(`a_shared_chat_${removed ? "removed" : "added"}_while_the_list_is_read_is_not_lost`, async () => {
  const marks = { card: {}, need: {}, answered: {}, suggested: [], verdicts: {}, reviews: false, kept: [], pins: {}, openers: {}, opened: {}, shares: {}, clientKeys: {}, teams: {}, selves: [], dismissed: [], reads: {} };
  const row = {
    id: "new-chat", session: "new-chat", thread: 8, agents: [{ key: "new-chat", runtime: "claude" }],
    lastActiveAt: 1, ws: null, named: { thread: { surface: "ember", title: "New chat" }, firstText: null, channelName: null },
    mineOf: [], said: null,
  };
  const answers: J = { ...base(), "GET /chats": [], "GET /chats?marks=1": marks, "GET /chats?shared=1": [] };
  const { host, core, push, read } = await ui(answers);
  await read();
  let answer: (() => void) | undefined;
  stationLater(host, (req) => req.url.endsWith("/chats?shared=1")
    ? new Promise((resolve) => { answer = () => resolve(jsonResponse(200, removed ? [row] : [])); })
    : undefined);
  core.inner.stations.snapshot(ST);
  await host.time.pass(400, 20);
  assert.ok(answer, "the station is answering the list");
  push(removed ? "chat-shared-removed" : "chat-shared", removed ? { id: row.id } : row);
  await host.time.pass(400, 20);
  answer();
  await coalesce(host);
  assert.equal((core.inner.data.chat(ST, row.id) as J)?.title, removed ? undefined : "New chat");
  core.close();
});

test("a_gap_is_read_once_and_what_came_meanwhile_waits_for_it", async () => {
  const { host, core, push, values, read } = await ui({
    ...base(),
    "GET /threads": [threadView(7, 3)],
    "GET /threads/7/entries?limit=50": { last: 3, entries: entries(1, 3) },
    "GET /threads/7/entries?from=4&to=5": { last: 7, entries: entries(4, 5) },
  });
  core.receive(1, { kind: "subscribe", id: 1, subscribe: thread7 });
  await read();
  // Entries 4 and 5 never came: 6 shows the gap, and 7 comes while it is read.
  push("thread", { id: 7, entries: [entry(6, "m6")] });
  push("thread", { id: 7, entries: [entry(7, "m7")] });
  await read();
  await read();
  assert.deepEqual(nums(values), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(gets(host, "/admin/api/threads/7/entries?from=4&to=5"), 1);
  assert.equal(entryReads(host).length, 2, JSON.stringify(entryReads(host)));
  core.close();
});

test("a_thread_its_summary_says_goes_further_than_what_is_held_is_read", async () => {
  const answers: J = { ...base(), "GET /threads": [threadView(7, 3, 1, 2)] };
  const { host, core, push, values, read } = await ui(answers);
  core.receive(1, { kind: "subscribe", id: 1, subscribe: thread7 });
  await read();
  const from = host.requests.length;
  // A read of its summary (after something was read, say) says it goes to 5 (the entries were never told): read.
  answers["GET /threads/7"] = threadView(7, 5, 3, 2);
  answers["GET /threads/7/entries?after=3&limit=50"] = { last: 5, entries: entries(4, 5) };
  push("read", { viewer: "a@x.com", thread: 7, n: 2 });
  await coalesce(host);
  await coalesce(host);
  await read();
  assert.deepEqual(entryReads(host, from), ["/threads/7/entries?after=3&limit=50"]);
  assert.deepEqual(nums(values), [1, 2, 3, 4, 5]);
  core.close();
});

test("a_thread_not_open_its_summary_says_goes_further_is_read_too", async () => {
  const answers: J = {
    ...base(),
    "GET /threads": [threadView(7, 3), threadView(8, 2)],
    "GET /threads/8/entries?limit=50": { last: 2, entries: [{ ...entry(1, "x1"), thread: 8 }, { ...entry(2, "x2"), thread: 8 }] },
    "GET /threads/8/entries?after=2&limit=50": { last: 3, entries: [{ ...entry(3, "x3"), thread: 8 }] },
  };
  const { host, core, push } = await started(answers);
  await host.settle();
  const held = (id: number) => core.inner.data.logNumbers("entry", ST, String(id));
  assert.deepEqual(held(8), [1, 2]);
  const from = host.requests.length;
  // Its summary read again says it goes to 3.
  answers["GET /threads/8"] = threadView(8, 3, 2, 1);
  core.inner.stations.summaryOf(ST, 8);
  await coalesce(host);
  await host.settle();
  assert.deepEqual(entryReads(host, from), ["/threads/8/entries?after=2&limit=50"]);
  assert.deepEqual(held(8), [1, 2, 3]);
  core.close();
});

test("a_thread_keeps_a_page_ahead_so_going_back_does_not_wait", async () => {
  // Further than the Rust core (which kept one page ahead): the whole thread is brought onto the device, so going
  // back asks the station nothing.
  const { host, core, values, read } = await ui({
    ...base(),
    "GET /threads": [threadView(7, 300)],
    "GET /threads/7/entries?limit=50": { last: 300, entries: entries(251, 300) },
    "GET /threads/7/entries?from=201&to=250": { last: 300, entries: entries(201, 250) },
    "GET /threads/7/entries?from=151&to=200": { last: 300, entries: entries(151, 200) },
    "GET /threads/7/entries?from=101&to=150": { last: 300, entries: entries(101, 150) },
    "GET /threads/7/entries?from=51&to=100": { last: 300, entries: entries(51, 100) },
    "GET /threads/7/entries?from=1&to=50": { last: 300, entries: entries(1, 50) },
  });
  await host.time.pass(1_000, 50);
  assert.equal(gets(host, "/admin/api/threads/7/entries?from=201&to=250"), 1, "the page before, brought in ahead");
  core.receive(1, { kind: "subscribe", id: 1, subscribe: thread7 });
  await read();
  const asked = host.requests.length;
  assert.equal(await run(core.inner.stationTopics.older(ST, 7)), true);
  await read();
  assert.equal(page(values).first, 201);
  assert.equal(host.requests.length, asked, "going back asks nothing");
  core.close();
});

/// The core closed (its writes done) and another started over the same device and station.
async function reopen(s: { host: FakeHost; core: J }) {
  await run(s.core.inner.data.written);
  s.core.close();
  s.host.takeEmitted();
  const { Core } = await import("../src/core.ts");
  const { HostWire } = await import("../src/station/wire.ts");
  const core = await Core.create(s.host, { clock: s.host.time.clock, sample: 0, wire: () => new HostWire(s.host) });
  await s.host.time.pass(500);
  const id = core.connect();
  const values = new Map<number, unknown>();
  const read = async () => {
    await s.host.settle();
    apply(s.host, values);
  };
  return { core, ui: id, values, read };
}
const entryReads = (host: FakeHost, from = 0) => host.requests.slice(from).flatMap(readsOf).filter((url) => url.includes("/entries")).map((url) => url.replace("https://stillfail.test/admin/api", ""));
const topicOf = (core: J, topic: J) => core.inner.stationTopics.compute(topic);

test("session_events_update_in_place", async () => {
  const turn = { id: "t1", kind: "chat", outcome: null, declared: null, detail: null, startedAt: 1, endedAt: null };
  const { host, core, push } = await started({
    ...base(),
    "GET /sessions": [summary("a", 1), summary("b", 0)],
    "GET /sessions/a": { session: summary("a", 1), threads: [], turns: [turn] },
    "GET /sessions/b": { session: summary("b", 0), threads: [], turns: [] },
    "GET /sessions/c": { session: summary("c", 0), threads: [], turns: [] },
  });
  await host.settle();
  const detailOfA = gets(host, "/admin/api/sessions/a?turns=0&jobs=now");
  // The same turns: the summary changes in place, its detail not read. (A session new to the device has its detail
  // brought in, rule 6.)
  const renamed = { ...summary("a", 1), title: "新名字", lastTurn: turn };
  push("session", renamed);
  push("session", summary("c", 0));
  await host.settle();
  assert.equal(gets(host, "/admin/api/sessions/c?turns=0&jobs=now"), 1, "brought in, once");
  assert.equal(gets(host, "/admin/api/sessions/a?turns=0&jobs=now"), detailOfA);
  const list = () => core.inner.data.get({ topic: "sessions", station: ST }) as J[];
  assert.deepEqual(list().map((s) => s.key), ["c", "a", "b"]);
  assert.equal(list()[1].title, "新名字");
  assert.equal(sessionOf(core, "a").session.title, "新名字");
  // The turn ended, then one more, as they go on, each said with its id: put in place; nothing read.
  push("session", { ...renamed, lastTurn: { ...turn, endedAt: 3 } });
  push("session", { ...renamed, turns: 2, lastTurn: { ...turn, id: "t2", startedAt: 4 } });
  await host.settle();
  assert.equal(gets(host, "/admin/api/sessions/a?turns=0&jobs=now"), detailOfA);
  assert.deepEqual(sessionOf(core, "a").turns.map((t: J) => [t.id, t.endedAt]), [["t1", 3], ["t2", null]]);
  // Turns it did not hear of (two at once): read again.
  push("session", { ...renamed, turns: 4, lastTurn: { ...turn, id: "t4", startedAt: 9 } });
  await host.settle();
  assert.equal(gets(host, "/admin/api/sessions/a?turns=0&jobs=now"), detailOfA + 1);
  // Archived: gone from the list. Removed: gone, and its topic says so.
  push("session", { ...summary("b", 0), archivedAt: 5 });
  push("session-removed", { key: "a" });
  await host.settle();
  assert.deepEqual(list().map((s) => s.key), ["c"]);
  assert.equal(topicOf(core, { topic: "session", station: ST, key: "a" }).err.status, 404);
  core.close();
});

// On a station (2026-11-03) a session's detail with its many turns took 25 s to read, again after each turn: the device
// read them all to add up how long they ran.
test("a station that counts a sessions turns has its detail read once, without them, and its work said from the summary", async () => {
  const turn = { id: "t9", kind: "chat", outcome: null, declared: null, detail: null, startedAt: 90 * 60_000, endedAt: null };
  const counted = (n: number, workMs: number | null, last: J) => ({ ...summary("a", n), turns: n, workMs, lastTurn: last });
  const { host, core, push } = await started({
    ...base(),
    "GET /sessions": [counted(9, 72 * 60_000, turn)],
    "GET /sessions/a?turns=0&jobs=now": { session: counted(9, 72 * 60_000, turn), threads: [], turns: [] },
  });
  await host.settle();
  const once = gets(host, "/admin/api/sessions/a?turns=0&jobs=now");
  assert.equal(once, 1, "without its turns, asked as such");
  assert.equal(gets(host, "/admin/api/sessions/a"), 0, "never all of them");
  // Its turn ends, another starts and ends: the summary says so, and nothing is read.
  push("session", counted(9, 75 * 60_000, { ...turn, endedAt: 93 * 60_000 }));
  push("session", counted(10, 75 * 60_000, { ...turn, id: "t10", startedAt: 94 * 60_000 }));
  push("session", counted(10, 80 * 60_000, { ...turn, id: "t10", startedAt: 94 * 60_000, endedAt: 99 * 60_000 }));
  await host.settle();
  assert.equal(gets(host, "/admin/api/sessions/a?turns=0&jobs=now"), once);
  assert.equal(card(sessionOf(core, "a"), null, undefined, 0).work, t("core-views.agent.work", { time: t("core-views.agent.hours", { h: 1, m: 20 }) }), "as long as the summary says");
  // One with turns from before its station kept the work: omitted when no duration is known.
  push("session", counted(11, null, { ...turn, id: "t11", startedAt: 100 * 60_000 }));
  await host.settle();
  assert.equal(gets(host, "/admin/api/sessions/a?turns=0&jobs=now"), once);
  assert.equal(card(sessionOf(core, "a"), null, undefined, 0).work, null);
  core.close();
});

test("overview_and_host_come_from_events", async () => {
  const { host, core, push, streams } = await started();
  const ui = core.connect();
  const values = new Map();
  const open = () => streams.filter((s) => !s.closed).map((s) => s.path);
  assert.deepEqual(open(), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&spare=1"]);
  push("overview", { connects: [1] });
  await host.settle();
  assert.deepEqual(core.inner.data.get({ topic: "overview", station: ST }), { connects: [1] });
  // Host samples are asked for while a host topic is live: the stream opens anew with ?host=1, and the old one goes
  // once it has.
  subscribe(core, ui, 1, { topic: "host", station: ST });
  await host.settle();
  await host.settle();
  assert.deepEqual(open(), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&host=1&spare=1"]);
  const sample = { hostname: "studio", os: "macOS 26", arch: "arm64", cpus: 8, cpuModel: "M4", load: 0.2, uptimeSec: 100, memory: { totalBytes: 1024, usedBytes: 512, swapUsedBytes: null }, disk: { path: "/", totalBytes: 1024, freeBytes: 512 }, stationRssBytes: 10, checkedAt: 1 };
  push("host", sample);
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).hostname, "studio");
  assert.equal(gets(host, "/admin/api/overview"), 1, "a handover is no reconnect: nothing is read again");
  core.receive(ui, { kind: "unsubscribe", id: 1, unsubscribe: true });
  await host.time.pass(EVICT_AFTER_MS + 500, 500);
  assert.deepEqual(open(), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&spare=1"]);
  assert.equal(gets(host, "/admin/api/host"), 0);
  core.close();
});

test("a_station_saying_what_this_core_cannot_read_keeps_its_row_and_says_so", async () => {
  // A station newer than the app: one required field gone from its reading must not fail the list it is in.
  const { host, core, push } = await started();
  const ui = core.connect();
  const values = new Map();
  subscribe(core, ui, 1, { topic: "stations", scope: "ws" });
  await host.settle();
  const reading = { hostname: "studio", os: "macOS 26", arch: "arm64", cpus: 8, cpuModel: "M4", load: 0.2, uptimeSec: 100, memory: { totalBytes: 1024, usedBytes: 512, swapUsedBytes: null }, disk: { path: "/", totalBytes: 1024, freeBytes: 512 }, stationRssBytes: 1, checkedAt: 1 };
  subscribe(core, ui, 2, { topic: "host", station: ST });
  subscribe(core, ui, 3, { topic: "chats", scope: "ws", mine: false });
  await host.settle();
  await host.settle();
  push("host", reading);
  await host.settle();
  apply(host, values);
  const chats = () => core.inner.store.get({ topic: "chats", scope: "ws", mine: false }) as J;
  const station = () => (values.get(1) as J[]).find((s) => s.station === ST);
  assert.equal(station().host.os, "macOS 26");
  assert.deepEqual(station().problems, []);
  const { memory: _gone, ...unreadable } = reading;
  push("host", unreadable);
  await host.settle();
  apply(host, values);
  assert.equal(station().host, undefined);
  assert.equal(station().summary, t("core-views.station.incompatible_short"));
  assert.deepEqual(station().problems.map((p: J) => p.key), ["incompatible"]);
  // And the rail's bell says it, as it does a station down.
  assert.equal(chats().trouble.state, "incompatible");
  // Fixed by an update: as any other reading, and silent is not said for it meanwhile.
  await host.time.pass(60_000, 1000);
  apply(host, values);
  assert.deepEqual(station().problems.map((p: J) => p.key), ["incompatible"]);
  push("host", reading);
  await host.settle();
  apply(host, values);
  assert.equal(station().host.os, "macOS 26");
  assert.deepEqual(station().problems, []);
  assert.equal(chats().trouble ?? null, null);
  core.close();
});

test("the_stations_list_goes_out_again_as_the_way_to_a_station_changes_not_with_each_reading_of_its_connection", async () => {
  // One sampler for a station's `net` and `way`: a reading whose round trip and bytes moved puts out its card's figures
  // (`stationNet`) alone; the list, which says only how it is reached, goes out again once that changes.
  let reading: LinkNet = { path: "direct", relay: null, rttMs: 12, measured: null, today: null, rxBytes: 1000, txBytes: 100, packets: null };
  let readings = 0;
  const net = () => ((readings += 1), reading);
  const { host, core } = await started(base(), 0, (h) => Object.assign(new HostWire(h), { net }));
  const ui = core.connect();
  const values = new Map<number, J>();
  const said = new Map<number, number>();
  const read = async () => {
    await host.time.pass(NET_EVERY_MS, 100);
    for (const [, m] of host.takeEmitted()) {
      const id = (m as { id: number }).id;
      if ("value" in m) values.set(id, m.value);
      else if ("delta" in m) values.set(id, applyOps(values.get(id), m.delta as Op[]));
      else continue;
      said.set(id, (said.get(id) ?? 0) + 1);
    }
  };
  const station = () => (values.get(1) as J[]).find((s) => s.station === ST);
  subscribe(core, ui, 1, { topic: "stations", scope: "ws" });
  subscribe(core, ui, 2, { topic: "stationNet", station: ST });
  await read();
  await read();
  assert.deepEqual(station().way, { path: "直连", via: "direct" });
  assert.equal(values.get(2).rtt.text, "12 ms");
  const [list, card] = [said.get(1), said.get(2)];
  reading = { ...reading, rttMs: 340, rxBytes: 9000, txBytes: 700 };
  await read();
  await read();
  assert.deepEqual(values.get(2).rtt, { text: "340 ms", level: "amber" });
  assert.ok(said.get(2)! > card!, "the card's figures go out");
  assert.equal(said.get(1), list, "the list does not");
  reading = { ...reading, path: "relay", relay: "relay.test" };
  await read();
  await read();
  assert.deepEqual(station().way, { path: "中继 relay.test", via: "relay" });
  assert.equal(values.get(2).path, "中继 relay.test");
  assert.equal(said.get(1), list! + 1);
  // Its figures no longer shown: the list's way is still sampled; with the list gone too, nothing is.
  core.receive(ui, { kind: "unsubscribe", id: 2, unsubscribe: true });
  await host.time.pass(EVICT_AFTER_MS + 500, 500);
  reading = { ...reading, path: "direct", relay: null };
  await read();
  await read();
  assert.deepEqual(station().way, { path: "直连", via: "direct" });
  // The list goes after its grace, and the topics it watched after theirs.
  core.receive(ui, { kind: "unsubscribe", id: 1, unsubscribe: true });
  await host.time.pass(2 * EVICT_AFTER_MS + 500, 500);
  const before = readings;
  await read();
  assert.equal(readings, before);
  core.close();
});

test("hub_view_samples_the_hub_link_only_while_shown_and_is_null_without_one", async () => {
  const hubNet = (rxBytes: number): LinkNet => ({ path: "hub", relay: "hub.example.com", rttMs: 120, measured: null, today: null, rxBytes, txBytes: 100, packets: null });
  let status: HubStatus | null = { host: "hub.example.com", online: true, reconnecting: false, routedStations: 2, routedStationIds: ["ws/a", "ws/b"], net: hubNet(1000) };
  let calls = 0;
  const { host, core } = await started(base(), 0, (h) =>
    Object.assign(new HostWire(h), { hubStatus: () => ((calls += 1), status) }),
  );
  const ui = core.connect();
  const values = new Map<number, J>();
  const read = async (ms = NET_EVERY_MS) => {
    await host.time.pass(ms, 100);
    for (const [, m] of host.takeEmitted()) {
      const id = (m as { id: number }).id;
      if ("value" in m) values.set(id, m.value);
      else if ("delta" in m) values.set(id, applyOps(values.get(id), m.delta as Op[]));
    }
  };
  try {
    assert.equal(calls, 0, "nothing samples the Hub link while no row shows it");
    subscribe(core, ui, 1, { topic: "hub", scope: "ws" });
    await read(200);
    const first = values.get(1);
    assert.equal(first.host, "hub.example.com");
    assert.equal(first.online, true);
    assert.equal(first.reconnecting, false);
    assert.equal(first.routedStations, 2);
    assert.deepEqual(first.routedStationIds, ["ws/a", "ws/b"]);
    assert.equal(first.connectorsAvailable, false);
    assert.equal(first.connectsCount, 0);
    assert.equal(first.net.rtt.text, "120 ms");
    assert.equal(first.net.path, "Hub hub.example.com");

    // Its bytes a second, as a station's card says them, from one sample to the next.
    status = { ...status!, net: hubNet(1000 + 2 * 4096) };
    await read();
    assert.match(values.get(1).net.down, /KB\/s$/);
    assert.ok(values.get(1).net.rttHistory.length >= 1);

    // Down and coming back: no figures, the row says it is reconnecting.
    status = { ...status!, online: false, reconnecting: true, routedStations: 0, routedStationIds: [], net: null };
    await read();
    assert.equal(values.get(1).online, false);
    assert.equal(values.get(1).reconnecting, true);
    assert.equal(values.get(1).net ?? null, null);

    // No Hub (or safe mode keeping the workspace off it): no row.
    status = null;
    await read();
    assert.equal(values.get(1), null);

    core.receive(ui, { kind: "unsubscribe", id: 1, unsubscribe: true });
    await host.time.pass(2 * EVICT_AFTER_MS + 500, 500);
    const after = calls;
    await read();
    await read();
    assert.equal(calls, after, "the Hub link stops being sampled once its row is gone");
  } finally {
    core.close();
  }
});

test("stations_list_uses_lightweight_wire_way_when_stationNet_is_not_open", async () => {
  let wayReading: { path: string | null; relay: string | null } = { path: "relay", relay: "r1.test" };
  let netReading: LinkNet = { path: "relay", relay: "r1.test", rttMs: 42, measured: null, today: null, rxBytes: 1000, txBytes: 100, packets: null };
  let wayCalls = 0;
  let netCalls = 0;
  const { host, core } = await started(base(), 0, (h) =>
    Object.assign(new HostWire(h), {
      way: () => ((wayCalls += 1), wayReading),
      net: () => ((netCalls += 1), netReading),
    }),
  );
  const ui = core.connect();
  const values = new Map<number, J>();
  const read = async (ms = NET_EVERY_MS) => {
    await host.time.pass(ms, 100);
    for (const [, m] of host.takeEmitted()) {
      const id = (m as { id: number }).id;
      if ("value" in m) values.set(id, m.value);
      else if ("delta" in m) values.set(id, applyOps(values.get(id), m.delta as Op[]));
    }
  };
  const station = () => (values.get(1) as J[]).find((s) => s.station === ST);
  try {
    // Subscribing only to `stations` (`way` without `net`) polls `wire.way` and never calls `wire.net`.
    subscribe(core, ui, 1, { topic: "stations", scope: "ws" });
    await read();
    await read();
    assert.ok(wayCalls >= 2, `expected way calls, got ${wayCalls}`);
    assert.equal(netCalls, 0, "stations list must not trigger full wire.net() sampling");
    assert.deepEqual(station().way, { path: "中继 r1.test", via: "relay" });

    // Way changes still propagate through `wire.way`.
    wayReading = { path: "direct", relay: null };
    netReading = { ...netReading, path: "direct", relay: null };
    await read();
    await read();
    assert.deepEqual(station().way, { path: "直连", via: "direct" });
    assert.equal(netCalls, 0);

    // Opening `stationNet` switches immediately to `wire.net()` and populates the card.
    subscribe(core, ui, 2, { topic: "stationNet", station: ST });
    await read(200);
    assert.ok(netCalls >= 1, "subscribing stationNet immediately samples wire.net()");
    assert.equal(values.get(2)?.rtt?.text, "42 ms");

    // Closing `stationNet` returns to lightweight `wire.way()` once both `stationNet` and its watched `net` evict.
    core.receive(ui, { kind: "unsubscribe", id: 2, unsubscribe: true });
    await host.time.pass(2 * EVICT_AFTER_MS + 500, 500);
    const netAfterStop = netCalls;
    const wayBefore = wayCalls;
    wayReading = { path: "relay", relay: "r2.test" };
    await read();
    await read();
    assert.equal(netCalls, netAfterStop, "wire.net() must stop once stationNet unsubscribes");
    assert.ok(wayCalls > wayBefore, "wire.way() resumes for stations list");
    assert.deepEqual(station().way, { path: "中继 r2.test", via: "relay" });
  } finally {
    core.close();
  }
});

test("stations_list_drops_host_stream_after_initial_sample_until_a_live_meter_view_opens", async () => {
  const { host, core, push, streams } = await started();
  const ui = core.connect();
  const values = new Map<number, J>();
  const open = () => streams.filter((s) => !s.closed).map((s) => s.path);
  const sample = (load: number) => ({
    hostname: "studio",
    os: "macOS 26",
    arch: "arm64",
    cpus: 8,
    cpuModel: "M4",
    load,
    uptimeSec: 100,
    memory: { totalBytes: 1024, usedBytes: 512, swapUsedBytes: null },
    disk: { path: "/", totalBytes: 1024, freeBytes: 512 },
    stationRssBytes: 10,
    checkedAt: 1,
  });
  const station = () => (values.get(1) as J[]).find((s) => s.station === ST);
  try {
    // Subscribing `stations` when no host sample is cached yet requests ?host=1 for the initial sample.
    subscribe(core, ui, 1, { topic: "stations", scope: "ws" });
    await host.settle();
    await host.settle();
    assert.deepEqual(open(), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&host=1&spare=1"]);

    // Once the first readable host sample arrives and is cached, the stream hands over back to ?host=0 (no overview refetch).
    push("host", sample(0.2));
    await host.settle();
    await host.settle();
    apply(host, values);
    assert.equal(station()?.host?.os, "macOS 26");
    assert.deepEqual(open(), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&spare=1"]);
    assert.equal(gets(host, "/admin/api/overview"), 1);

    // Opening `stationNet` (Station tab / picker / peek) hands over to ?host=1 for live meter updates.
    subscribe(core, ui, 2, { topic: "stationNet", station: ST });
    await host.settle();
    await host.settle();
    assert.deepEqual(open(), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&host=1&spare=1"]);
    push("host", sample(0.8));
    await host.settle();
    apply(host, values);
    assert.equal(station()?.host?.os, "macOS 26");

    // Closing `stationNet` hands back to ?host=0 after grace while `stations` keeps its cached host reading.
    core.receive(ui, { kind: "unsubscribe", id: 2, unsubscribe: true });
    await host.time.pass(2 * EVICT_AFTER_MS + 500, 500);
    assert.deepEqual(open(), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&spare=1"]);
    assert.equal(station()?.host?.os, "macOS 26");

    // Opening single-station detail (`station`) also turns on live ?host=1.
    subscribe(core, ui, 3, { topic: "station", scope: "ws", station: ST });
    await host.settle();
    await host.settle();
    assert.deepEqual(open(), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&host=1&spare=1"]);
    core.receive(ui, { kind: "unsubscribe", id: 3, unsubscribe: true });
    await host.time.pass(2 * EVICT_AFTER_MS + 500, 500);
    assert.deepEqual(open(), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&spare=1"]);

    // Re-subscribing `stations` when host is already cached never reopens ?host=1.
    core.receive(ui, { kind: "unsubscribe", id: 1, unsubscribe: true });
    await host.time.pass(2 * EVICT_AFTER_MS + 500, 500);
    subscribe(core, ui, 4, { topic: "stations", scope: "ws" });
    await host.settle();
    await host.settle();
    assert.deepEqual(open(), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&spare=1"]);
  } finally {
    core.close();
  }
});

test("a_stream_taking_over_asks_for_what_came_after_the_last_event_its_predecessor_gave", async () => {
  const { host, core, streams } = await started();
  const ui = core.connect();
  const open = () => streams.filter((s) => !s.closed).map((s) => s.path);
  assert.deepEqual(open(), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&spare=1"]);
  // Events with ids (a station of this run, numbered); one from before ids had a run says nothing.
  const said = (id: string, name: string, data: unknown) =>
    Queue.offerUnsafe(streams.at(-1)!.queue, new TextEncoder().encode(`id: ${id}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
  said("1f2e3d4c.6", "overview", { connects: [] });
  said("1f2e3d4c.9", "overview", { connects: [1] });
  said("12", "overview", { connects: [2] });
  await host.settle();
  // Something more is wanted of it: the stream taking over asks for what came after 9 (the one it replaces may be let
  // go before it gives what was said as this one was asked for).
  subscribe(core, ui, 1, { topic: "host", station: ST });
  await host.settle();
  await host.settle();
  assert.deepEqual(open(), [`/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&host=1&spare=1&since=${encodeURIComponent("1f2e3d4c.9")}`]);
  assert.equal(gets(host, "/admin/api/overview"), 1, "a handover reads nothing again");
  core.close();
});

test("a_stream_coming_back_after_its_link_went_is_told_what_it_missed_and_reads_nothing_again", async () => {
  const { host, core, push, streams, end, gate } = await started();
  const reads = () => ["/admin/api/overview", "/admin/api/sessions", "/admin/api/threads?archived=0", "/admin/api/chats?marks=1&own=1"].map((p) => gets(host, p));
  const said = (id: string, name: string, data: unknown) =>
    Queue.offerUnsafe(streams.at(-1)!.queue, new TextEncoder().encode(`id: ${id}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
  said("1f2e3d4c.9", "overview", { connects: [1] });
  await host.settle();
  const first = reads();
  assert.deepEqual(first, [1, 1, 1, 1], "the first stream reads the station");
  // The stream goes (its link moved to another way, or lost its way): the next asks for what came after the last event
  // heard, and is told it first.
  gate.resumes = true;
  end();
  await host.time.pass(RECONNECT_MS + 50, 50);
  assert.equal(streams.at(-1)!.path, `/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&spare=1&since=${encodeURIComponent("1f2e3d4c.9")}`);
  said("1f2e3d4c.10", "overview", { connects: [2] });
  await host.settle();
  assert.deepEqual(reads(), first, "told what it missed: nothing read again");
  assert.deepEqual(core.inner.data.get({ topic: "overview", station: ST }), { connects: [2] });
  // One that could not be told all it missed (too long ago, or the station started anew): read again, once, though
  // it says `missed` too.
  gate.resumes = false;
  end();
  // The second in a row that ended at once: it waits twice as long.
  await host.time.pass(2 * RECONNECT_MS + 50, 50);
  assert.equal(streams.at(-1)!.path, `/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&spare=1&since=${encodeURIComponent("1f2e3d4c.10")}`);
  push("missed", {});
  await host.settle();
  assert.deepEqual(reads(), first.map((n) => n + 1));
  core.close();
});

test("a_resumed_station_refreshes_its_phone_grants_kept_by_an_older_core", async () => {
  const { host, core, streams, end, gate } = await started();
  const reads: string[] = [];
  const unchanged: string[] = [];
  core.inner.stations.also.push({ read: (address) => Effect.sync(() => { reads.push(address); }), event: () => {}, resume: true });
  core.inner.stations.also.push({ read: (address) => Effect.sync(() => { unchanged.push(address); }), event: () => {} });
  Queue.offerUnsafe(streams.at(-1)!.queue, new TextEncoder().encode('id: 1f2e3d4c.9\nevent: overview\ndata: {}\n\n'));
  await host.settle();
  gate.resumes = true;
  end();
  await host.time.pass(RECONNECT_MS + 50, 50);
  await host.settle();
  assert.deepEqual(reads, [ST], "refresh the station's grants even when its event stream resumes");
  assert.deepEqual(unchanged, [], "parts that did not ask for a refresh are not read");
  core.close();
});

test("a_chat_open_is_asked_what_was_said_since_before_the_station_is_read_again", async () => {
  const answers: J = { ...base(), "GET /threads/7/entries?after=3&limit=50": { last: 3, entries: [] } };
  const { host, core, end, values, read } = await ui(answers);
  core.receive(1, { kind: "subscribe", id: 1, subscribe: thread7 });
  await read();
  assert.deepEqual(nums(values), [1, 2, 3]);
  // The stream goes and comes back without being told what it missed (its station started anew, say): what the agent
  // said meanwhile shows without waiting on the lists and the history read behind them.
  answers["GET /threads/7/entries?after=3&limit=50"] = { last: 5, entries: entries(4, 5) };
  answers["GET /threads"] = [threadView(7, 5)];
  const from = host.requests.length;
  end();
  await host.time.pass(RECONNECT_MS + 50, 50);
  await read();
  assert.deepEqual(nums(values), [1, 2, 3, 4, 5]);
  const asked = host.requests.slice(from).map((r) => r.url.replace("https://stillfail.test/admin/api", ""));
  const at = asked.indexOf("/threads/7/entries?after=3&limit=50");
  assert.ok(at >= 0, "asked what was said since");
  for (const list of ["/changed/threads?archived=0", "/changed/chats", "/changed/sessions", "/batch"]) assert.ok(asked.indexOf(list) < 0 || at < asked.indexOf(list), `before ${list}`);
  core.close();
});

test("a_chat_open_is_asked_what_was_said_since_though_its_stream_came_back_told_what_it_missed", async () => {
  const answers: J = {
    ...base(),
    "GET /threads": [threadView(7, 3), threadView(8, 2)],
    "GET /threads/8/entries?limit=50": { last: 2, entries: [{ ...entry(1, "x1"), thread: 8 }, { ...entry(2, "x2"), thread: 8 }] },
  };
  const { host, core, push, streams, end, gate, values, read } = await ui(answers);
  core.receive(1, { kind: "subscribe", id: 1, subscribe: thread7 });
  await read();
  const said = (id: string, name: string, data: unknown) =>
    Queue.offerUnsafe(streams.at(-1)!.queue, new TextEncoder().encode(`id: ${id}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
  said("1f2e3d4c.9", "overview", { connects: [1] });
  await host.settle();
  // The stream goes and comes back saying it told all that was missed, though it did not tell what was said in the
  // chat (what the device hears of a station's events is not what says how far a chat goes): the chat shown is asked,
  // and nothing else is read, a chat not shown neither.
  answers["GET /threads/7/entries?after=3&limit=50"] = { last: 5, entries: entries(4, 5) };
  gate.resumes = true;
  const from = host.requests.length;
  end();
  await host.time.pass(RECONNECT_MS + 50, 50);
  await read();
  assert.equal(streams.at(-1)!.path, `/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&spare=1&since=${encodeURIComponent("1f2e3d4c.9")}`);
  assert.deepEqual(nums(values), [1, 2, 3, 4, 5]);
  // Its screens are the exception: held in memory only and changing as people come and go, they are asked again
  // whenever the stream was away (a small list; screens.ts).
  const asked = host.requests.slice(from).flatMap(readsOf).filter((url) => url.includes("/admin/api/") && !url.includes("/events") && !url.endsWith("/screens")).map((url) => url.replace("https://stillfail.test/admin/api", ""));
  // (and the person's own lock, read of the station as it is reached again: of the cloud before, unseen here)
  assert.deepEqual(asked.filter((url) => url !== "/lock/person"), ["/threads/7/entries?after=3&limit=50"]);
  core.close();
});

test("a_stream_taking_over_told_it_missed_what_came_since_reads_the_station_again", async () => {
  const { host, core, push, streams } = await started();
  const ui = core.connect();
  const reads = () => ["/admin/api/overview", "/admin/api/sessions", "/admin/api/threads?archived=0", "/admin/api/chats?marks=1&own=1"].map((p) => gets(host, p));
  Queue.offerUnsafe(streams.at(-1)!.queue, new TextEncoder().encode(`id: 1f2e3d4c.9\nevent: overview\ndata: {}\n\n`));
  await host.settle();
  const before = reads();
  // Taking over from a stream still open: nothing read again, unless the station could not tell all it missed.
  subscribe(core, ui, 1, { topic: "host", station: ST });
  await host.settle();
  await host.settle();
  assert.deepEqual(reads(), before);
  push("missed", {});
  await host.settle();
  assert.deepEqual(reads(), before.map((n) => n + 1));
  core.close();
});

test("answers_come_compressed_as_asked_and_are_read_as_they_were", async () => {
  const many = Array.from({ length: 300 }, (_, i) => threadView(i + 1, 3));
  const answers = { ...base(), "GET /threads": many };
  const { host, core, push } = await started(answers);
  const asked = host.requests.find((r) => r.url.endsWith("/admin/api/threads?archived=0"))!;
  assert.ok(asked.headers.some(([k, v]) => k === "accept-encoding" && v === "zstd"));
  assert.equal((core.inner.data.get({ topic: "threads", station: ST }) as J[]).length, 300);
  // The stream too, event by event.
  push("overview", { connects: ["compressed"] });
  await host.settle();
  assert.deepEqual(core.inner.data.get({ topic: "overview", station: ST }), { connects: ["compressed"] });
  core.close();
});

test("what_a_person_waits_on_is_not_held_up_by_reads_that_take_long", async () => {
  const { host, core } = await started({ ...base(), "GET /threads/9/entries?limit=50": { last: 1, entries: [entry(1, "m1")] } });
  const sync = core.inner.stations;
  // A slow link: the station read again, its first two reads taking all the time there is (the sessions, held here,
  // asked as what changed of them).
  const release = [host.hold("/admin/api/overview"), host.hold("/admin/api/changed/sessions")];
  sync.snapshot(ST);
  await host.settle();
  const ran: string[] = [];
  const task = (name: string) => Effect.sync(() => void ran.push(name));
  core.inner.scheduler.enqueue(ST, `${ST} shown`, Priority.shown, task("shown"));
  const asked = run(sync.ask(ST, "asked", task("asked")));
  core.inner.scheduler.enqueue(ST, `${ST} focused`, Priority.focused, task("focused"));
  await host.settle();
  // What a person waits on and the chat open run at once; the rest waits its turn.
  assert.deepEqual(ran.sort(), ["asked", "focused"]);
  await asked;
  // A chat opened as they hang: its messages read at once.
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "thread", station: ST, thread: 9 });
  await host.settle();
  assert.equal(gets(host, "/admin/api/threads/9/entries?limit=50"), 1);
  release.forEach((r) => r());
  await host.settle();
  assert.ok(ran.includes("shown"));
  core.close();
});

test("what_the_agents_spent_is_read_only_while_a_page_shows_it", async () => {
  const { host, core, push, streams, gate } = await started();
  stationReplies(host, (req) => (req.url.includes("/admin/api/usage?") ? { rows: [] } : undefined));
  // Its stream, gone quiet as time passes here, comes back told what it missed (a stream read anew may have missed a
  // change: what is held is read again as it is next shown).
  gate.resumes = true;
  Queue.offerUnsafe(streams.at(-1)!.queue, new TextEncoder().encode(`id: 1f2e3d4c.1\nevent: overview\ndata: {}\n\n`));
  const usage = () => host.requests.filter((r) => r.url.includes("/admin/api/usage?")).length;
  assert.equal(usage(), 0, "not shown as the station is read");
  push("usage", {});
  await host.settle();
  assert.equal(usage(), 0, "nor as it changes: with every model call, some 200 KB each time");
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "stationUsage", station: ST });
  await host.settle();
  assert.equal(usage(), 1, "shown: read");
  push("usage", {});
  await host.settle();
  assert.equal(usage(), 2, "and again as it changes while shown");
  core.receive(ui, { kind: "unsubscribe", id: 1, unsubscribe: true });
  await host.time.pass(EVICT_AFTER_MS + 500, 500);
  subscribe(core, ui, 2, { topic: "stationUsage", station: ST });
  await host.settle();
  assert.equal(usage(), 2, "shown again, unchanged since: what is held is current");
  core.receive(ui, { kind: "unsubscribe", id: 2, unsubscribe: true });
  await host.time.pass(EVICT_AFTER_MS + 500, 500);
  push("usage", {});
  await host.settle();
  subscribe(core, ui, 3, { topic: "stationUsage", station: ST });
  await host.settle();
  assert.equal(usage(), 3, "changed while not shown: read as it is shown again");
  // The page of usage (a view made from it) shows it as well.
  core.receive(ui, { kind: "unsubscribe", id: 3, unsubscribe: true });
  await host.time.pass(EVICT_AFTER_MS + 500, 500);
  subscribe(core, ui, 4, { topic: "usage", scope: "ws" });
  await host.settle();
  assert.equal(usage(), 3);
  push("usage", {});
  await host.settle();
  assert.equal(usage(), 4, "changed while the page shows it: read");
  core.close();
});

test("the_usage_page_is_split_and_narrowed_as_a_ui_asks", async () => {
  // The topic kept only its scope and days, so a UI's picks were dropped on the way in: 按模型 changed nothing.
  const { host, core } = await started();
  const now = host.nowMs();
  const offset = host.utcOffsetMin(now);
  const today = dayOf(now, offset);
  const yesterday = dayOf(now - 86_400_000, offset);
  const row = (day: string, person: string, model: string, cost: number) => ({ day, session: "k", thread: 1, person, profile: "cc", runtime: "claude", model, calls: 1, input: 1, cacheRead: 0, cacheWrite: 0, output: 1, cost });
  const rows = [row(today.day, "a@x", "opus", 1), row(today.day, "b@x", "haiku", 2), row(yesterday.day, "a@x", "haiku", 4)];
  stationReplies(host, (req) => (req.url.includes("/admin/api/usage?") ? { from: 0, to: 9223372036854775807, since: 0, reading: false, prices: { note: "", rows: [] }, rows, threads: {}, people: {}, profiles: {}, remoteRuns: [] } : undefined));
  const ui = core.connect();
  const ask = (id: number, picks: J) => core.receiveRaw(ui, { id, subscribe: { topic: "usage", scope: "ws", ...picks } });
  ask(1, {});
  ask(2, { split: "models" });
  ask(3, { only: { list: "people", key: "b@x" } });
  ask(4, { day: yesterday.day });
  await host.settle();
  const values = new Map<number, J>();
  apply(host, values);
  const cost = (n: number) => values.get(n).tiles[0].value;
  assert.equal(values.get(1).split, "people");
  assert.equal(values.get(2).split, "models");
  assert.equal(cost(1), "$7.00");
  assert.equal(cost(3), "$2.00");
  assert.equal(cost(4), "$4.00");
  core.close();
});

test("a station from before usage streams still answers with complete JSON", async () => {
  const { host, core } = await started();
  try {
    const now = host.nowMs(), offset = host.utcOffsetMin(now), today = dayOf(now, offset);
    const from = today.from - 59 * 86_400_000;
    const history = { days: [{ day: today.day, runtime: "", model: null, calls: 1, tokens: 2 }], cards: 0, picked: 0, places: {}, archived: 0, remoteRuns: 0 };
    const row = (calls: number) => ({ day: today.day, session: "k", thread: 1, person: "a@x", profile: "cc", runtime: "claude", model: "m", calls, input: calls, cacheRead: 0, cacheWrite: 0, output: calls, cost: null });
    stationReplies(host, (req) => req.url.includes("/admin/api/usage?")
      ? { from, since: 0, reading: false, prices: { rows: [] }, threads: {}, people: {}, profiles: {}, remoteRuns: [], rows: [row(1)], history }
      : undefined);
    const ui = core.connect();
    subscribe(core, ui, 1, { topic: "stationUsage", station: ST });
    await host.settle();
    const held = core.inner.data.shared({ topic: "stationUsage", station: ST }) as J;
    assert.notEqual(held?.detailsPreparing, true);
    assert.deepEqual(held.history, history);
    assert.equal(held.rows[0].calls, 1);
  } finally {
    await core.close();
  }
});

test("usage preparation keeps one stream without occupying a station sync slot", async () => {
  const chunks = Effect.runSync(Queue.unbounded<Uint8Array | null>());
  const blockers = Effect.runSync(Queue.unbounded<void>());
  const bytes = (s: string) => new TextEncoder().encode(s);
  const event = (value: unknown) => bytes(`event: usage\ndata: ${JSON.stringify(value)}\n\n`);
  let opened = 0, closed = 0;
  let fresh: unknown;
  class UsageStream extends HostWire {
    override request(...args: Parameters<HostWire["request"]>) {
      const head = args[1];
      if (head.path.includes("/usage?")) {
        opened++;
        if (opened === 1) return Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Effect.sync(() => { closed++; }));
          return { status: 200, headers: [["content-type", "text/event-stream"]] as [string, string][], body: { take: Queue.take(chunks) }, via: null };
        });
        const data = bytes(JSON.stringify(fresh));
        let sent = false;
        return Effect.succeed({ status: 200, headers: [["content-type", "application/json"]] as [string, string][],
          body: { take: Effect.sync(() => sent ? null : (sent = true, data)) }, via: null });
      }
      return super.request(...args);
    }
  }
  const { host, core, push } = await started(base(), 0, (h) => new UsageStream(h));
  try {
    const now = host.nowMs(), offset = host.utcOffsetMin(now), today = dayOf(now, offset);
    const from = today.from - 59 * 86_400_000;
    const history = { days: [{ day: today.day, runtime: "", model: null, calls: 1, tokens: 2 }], cards: 0, picked: 0, places: {}, archived: 0, remoteRuns: 0 };
    const row = (calls: number) => ({ day: today.day, session: "k", thread: 1, person: "a@x", profile: "cc", runtime: "claude", model: "m", calls, input: calls, cacheRead: 0, cacheWrite: 0, output: calls, cost: null });
    const common = { from, since: 0, reading: false, prices: { rows: [] }, threads: {}, people: {}, profiles: {}, remoteRuns: [] };
    fresh = { ...common, from: today.from, rows: [row(3)] };
    stationReplies(host, (req) => req.url.includes("/admin/api/usage?") ? { ...common, rows: [row(1)], history } : undefined);
    const ui = core.connect();
    subscribe(core, ui, 1, { topic: "stationUsage", station: ST });
    await host.settle();
    assert.equal(opened, 1, "the station is asked for one stream");
    Queue.offerUnsafe(chunks, event({ ...common, rows: [], history, detailsPreparing: true }));
    await host.settle();
    let held = core.inner.data.shared({ topic: "stationUsage", station: ST }) as J;
    assert.equal(held.detailsPreparing, true);
    assert.deepEqual(held.history, history);
    let entered = 0;
    for (const key of ["first", "second"]) core.inner.scheduler.enqueue(ST, `${ST} ${key} while usage prepares`, Priority.shown,
      Effect.sync(() => { entered++; }).pipe(Effect.andThen(Queue.take(blockers))));
    await host.settle();
    assert.equal(entered, 2, "both ordinary station sync slots remain available");
    Queue.offerUnsafe(blockers, undefined);
    Queue.offerUnsafe(blockers, undefined);
    // Longer than the JSON idle deadline: heartbeats keep this same preparation and its range cursor alive.
    for (let i = 0; i < 4; i++) {
      push("usage", { from: now - 1 });
      Queue.offerUnsafe(chunks, bytes(": ping\n\n"));
      await host.time.pass(16_000, 1_000);
    }
    assert.equal(opened, 1, "changes while waiting are coalesced rather than starting another preparation");
    Queue.offerUnsafe(chunks, event({ ...common, rows: [row(1)], history }));
    Queue.offerUnsafe(chunks, null);
    await host.settle();
    held = core.inner.data.shared({ topic: "stationUsage", station: ST }) as J;
    assert.notEqual(held.detailsPreparing, true);
    assert.equal(held.rows[0].calls, 3, "changes during preparation are read after the completed answer");
    assert.equal(opened, 2);
    assert.equal(closed, 1);
  } finally {
    Queue.offerUnsafe(blockers, undefined);
    Queue.offerUnsafe(blockers, undefined);
    await core.close();
  }
});

test("leaving a preparing usage page closes its stream and reopening starts a new read", async () => {
  const feeds: { queue: Queue.Queue<Uint8Array | null>; closed: boolean }[] = [];
  class UsageStream extends HostWire {
    override request(...args: Parameters<HostWire["request"]>) {
      if (args[1].path.includes("/usage?")) {
        return Effect.gen(function* () {
          const queue = yield* Queue.unbounded<Uint8Array | null>();
          const feed = { queue, closed: false };
          feeds.push(feed);
          yield* Effect.addFinalizer(() => Effect.sync(() => { feed.closed = true; }));
          return { status: 200, headers: [["content-type", "text/event-stream"]] as [string, string][], body: { take: Queue.take(queue) }, via: null };
        });
      }
      return super.request(...args);
    }
  }
  const { host, core } = await started(base(), 0, (h) => new UsageStream(h));
  try {
    const ui = core.connect();
    const topic = { topic: "stationUsage", station: ST };
    subscribe(core, ui, 1, topic);
    await host.settle();
    assert.equal(feeds.length, 1);
    core.receive(ui, { kind: "unsubscribe", id: 1, unsubscribe: true });
    assert.equal(core.inner.store.inUse(topic), false);
    Queue.offerUnsafe(feeds[0]!.queue, new TextEncoder().encode(": ping\n\n"));
    await host.settle();
    assert.equal(feeds[0]!.closed, true, "the next heartbeat lets go of preparation when no view needs it");
    subscribe(core, ui, 2, topic);
    await host.settle();
    assert.equal(feeds.length, 2, "reopening in the topic's grace period reads again");
  } finally {
    await core.close();
  }
});

test("a usage read again while its station prepares keeps what was read whole till the station says it", async () => {
  // (a phone whose link to a station came back read it again: the station's first word, still preparing, took the
  // station out of the workspace's totals till it answered whole)
  const feeds: { queue: Queue.Queue<Uint8Array | null>; closed: boolean }[] = [];
  class UsageStream extends HostWire {
    override request(...args: Parameters<HostWire["request"]>) {
      if (args[1].path.includes("/usage?")) {
        return Effect.gen(function* () {
          const queue = yield* Queue.unbounded<Uint8Array | null>();
          const feed = { queue, closed: false };
          feeds.push(feed);
          yield* Effect.addFinalizer(() => Effect.sync(() => { feed.closed = true; }));
          return { status: 200, headers: [["content-type", "text/event-stream"]] as [string, string][], body: { take: Queue.take(queue) }, via: null };
        });
      }
      return super.request(...args);
    }
  }
  const { host, core, push } = await started(base(), 0, (h) => new UsageStream(h));
  try {
    const ui = core.connect(), topic = { topic: "stationUsage", station: ST };
    const send = (index: number, data: unknown) => Queue.offerUnsafe(feeds[index]!.queue,
      new TextEncoder().encode(`event: usage\ndata: ${JSON.stringify(data)}\n\n`));
    const whole = (calls: number) => ({ rows: [{ day: "d", calls }], history: { days: [] } });
    subscribe(core, ui, 1, topic);
    await host.settle();
    send(0, { detailsPreparing: true, rows: [], history: { days: [] } });
    await host.settle();
    assert.equal((core.inner.data.shared(topic) as J).detailsPreparing, true, "nothing read before: preparing is what there is");
    send(0, whole(1));
    await host.settle();
    assert.equal((core.inner.data.shared(topic) as J).rows[0].calls, 1);
    // (read whole again, as after a link came back)
    push("usage", { from: host.nowMs() - 1 });
    await host.settle();
    assert.equal(feeds.length, 2);
    send(1, { detailsPreparing: true, rows: [], history: { days: [] } });
    await host.settle();
    const held = core.inner.data.shared(topic) as J;
    assert.notEqual(held.detailsPreparing, true, "what was read whole stands while the station prepares");
    assert.equal(held.rows[0].calls, 1);
    send(1, whole(2));
    await host.settle();
    assert.equal((core.inner.data.shared(topic) as J).rows[0].calls, 2);
  } finally {
    await core.close();
  }
});

test("usage asked for while its station is away is read once its stream resumes", async () => {
  // (the usage page reads every station's held usage, away or not: one asked while away is read when it is back,
  // though its stream resumes rather than starting anew)
  const { host, core, streams, end, gate } = await started();
  const now = host.nowMs(), offset = host.utcOffsetMin(now), today = dayOf(now, offset);
  const row = { day: today.day, session: "k", thread: 1, person: "a@x", profile: "cc", runtime: "claude", model: "m", calls: 2, input: 2, cacheRead: 0, cacheWrite: 0, output: 2, cost: null };
  stationReplies(host, (req) => req.url.includes("/admin/api/usage?")
    ? { from: today.from - 59 * 86_400_000, since: 0, reading: false, prices: { rows: [] }, threads: {}, people: {}, profiles: {}, remoteRuns: [], rows: [row], history: { days: [] } }
    : undefined);
  const usageReads = () => host.requests.flatMap(readsOf).filter((url) => url.includes("/admin/api/usage?")).length;
  try {
    Queue.offerUnsafe(streams.at(-1)!.queue, new TextEncoder().encode('id: 1f2e3d4c.9\nevent: overview\ndata: {}\n\n'));
    await host.settle();
    // (its stream ends and is not opened again for some ten minutes: offline)
    gate.stream = "fail";
    end();
    await host.time.pass(OFFLINE_RETRY_MS + RECONNECT_MAX_MS, 1_000);
    assert.equal(core.inner.stations.reachable(ST), false);
    const ui = core.connect(), topic = { topic: "stationUsage", station: ST };
    subscribe(core, ui, 1, topic);
    await host.settle();
    assert.equal(usageReads(), 0, "nothing is asked of a station that is away");
    gate.stream = "open";
    gate.resumes = true;
    await host.time.pass(OFFLINE_RETRY_MS + RECONNECT_MAX_MS, 1_000);
    await host.settle();
    assert.equal(core.inner.stations.reachable(ST), true);
    assert.equal(usageReads(), 1, "asked once its stream resumes");
    assert.equal((core.inner.data.shared(topic) as J).rows[0].calls, 2);
  } finally {
    await core.close();
  }
});

test("a dropped usage preparation retries, and a later refusal removes incomplete data", async () => {
  const feeds: { queue: Queue.Queue<Uint8Array | null>; closed: boolean }[] = [];
  class UsageStream extends HostWire {
    override request(...args: Parameters<HostWire["request"]>) {
      if (args[1].path.includes("/usage?")) {
        return Effect.gen(function* () {
          const queue = yield* Queue.unbounded<Uint8Array | null>();
          const feed = { queue, closed: false };
          feeds.push(feed);
          yield* Effect.addFinalizer(() => Effect.sync(() => { feed.closed = true; }));
          return { status: 200, headers: [["content-type", "text/event-stream"]] as [string, string][], body: { take: Queue.take(queue) }, via: null };
        });
      }
      return super.request(...args);
    }
  }
  const { host, core, push } = await started(base(), 0, (h) => new UsageStream(h));
  try {
    const ui = core.connect(), topic = { topic: "stationUsage", station: ST };
    const send = (index: number, name: string, data: unknown) => Queue.offerUnsafe(feeds[index]!.queue,
      new TextEncoder().encode(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
    subscribe(core, ui, 1, topic);
    await host.settle();
    send(0, "usage", { detailsPreparing: true, rows: [], history: { days: [] } });
    await host.settle();
    assert.equal((core.inner.data.shared(topic) as J).detailsPreparing, true);
    Queue.offerUnsafe(feeds[0]!.queue, null);
    await host.settle();
    push("usage", { from: host.nowMs() - 1 });
    push("usage", { from: host.nowMs() - 1 });
    await host.settle();
    assert.equal(feeds.length, 1, "usage changes do not bypass the retry delay after a dropped stream");
    await host.time.pass(READ_RETRY_MS + 100, 100);
    assert.equal(feeds.length, 2, "a lost connection is retried while the page is open");
    assert.equal(feeds[0]!.closed, true);
    send(1, "error", { status: 403, body: { error: "not allowed" } });
    await host.settle();
    assert.equal(core.inner.data.shared(topic), undefined, "a refused read cannot leave an incomplete history visible");
    assert.equal(core.inner.stations.link(ST)?.errors.get(topicKey(topic))?.status, 403);
    await host.time.pass(2 * READ_RETRY_MS, 100);
    assert.equal(feeds.length, 2, "a refusal is not retried in a loop");
  } finally {
    await core.close();
  }
});

test("what_the_agents_spent_is_read_again_from_the_day_a_change_touched", async () => {
  // Read whole at every change while a page showed it: some 200 KB a minute while agents worked, 2 to 23 s of the
  // station's time a read on a station (2026-11-02).
  const { host, core, push } = await started();
  const now = host.nowMs();
  const offset = host.utcOffsetMin(now);
  const today = dayOf(now, offset);
  const yesterday = dayOf(now - 86_400_000, offset);
  const from = today.from - 59 * 86_400_000;
  const range = usageHistoryRange(now, offset);
  const row = (day: string, calls: number) => ({ day, session: "k", thread: 1, person: "a@x", profile: "cc", runtime: "claude", model: "m", calls, input: calls, cacheRead: 0, cacheWrite: 0, output: calls, cost: null });
  const answer = (at: number, rows: unknown[], history?: unknown) => ({ from: at, to: 9223372036854775807, since: from, reading: false, prices: { note: "", rows: [] }, rows, threads: {}, people: {}, profiles: {}, remoteRuns: [], ...(history ? { history } : {}) });
  const days = (rows: { day: string; calls: number }[]) => rows.map((r) => ({ day: r.day, runtime: "claude", model: "m", tokens: 2 * r.calls, calls: r.calls }));
  stationReplies(host, (req) => {
    if (!req.url.includes("/admin/api/usage?")) return undefined;
    if (req.url.includes("history=1")) return answer(from, [row(yesterday.day, 1), row(today.day, 1)], { days: days([row(yesterday.day, 1), row(today.day, 1)]), cards: 2, picked: 1, places: {}, archived: 0, remoteRuns: 0 });
    return answer(today.from, [row(today.day, 5)]);
  });
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "stationUsage", station: ST });
  await host.settle();
  const urls = () => host.requests.filter((r) => r.url.includes("/admin/api/usage?")).map((r) => r.url.slice(r.url.indexOf("?") + 1));
  // (a whole read without fleet subscribed omits remoteRuns via remoteRuns=0)
  const asked = () => urls().map((u) => u.replace(/&remoteFrom=\d+/, "").replace(/&remoteRuns=0/, ""));
  assert.ok(urls()[0]!.includes("&remoteRuns=0"), `expected remoteRuns=0 in ${urls()[0]}`);
  assert.deepEqual(asked(), [`from=${from}&tz=${offset}&history=1&historyFrom=${range.from}&historyTo=${range.to}&allowPartial=1`], "shown: read whole");
  // A call recorded today: today alone read again, in place of what is held of it.
  push("usage", { from: now - 1000 });
  await host.settle();
  assert.deepEqual(asked().slice(1), [`from=${today.from}&tz=${offset}`]);
  const held: any = core.inner.data.shared({ topic: "stationUsage", station: ST });
  assert.deepEqual(held.rows.map((r: any) => [r.day, r.calls]), [[yesterday.day, 1], [today.day, 5]]);
  // (the days read again kept by day alone, as the station adds them up)
  assert.deepEqual(held.history, { days: [...days([row(yesterday.day, 1)]), { day: today.day, runtime: "", model: null, tokens: 10, calls: 5 }],
    cards: 2, picked: 1, places: {}, archived: 0, remoteRuns: 0 });
  assert.equal(held.from, from);
  // A change that does not say when (a station from before): all of it again.
  push("usage", {});
  await host.settle();
  assert.deepEqual(asked().slice(2), [`from=${from}&tz=${offset}&history=1&historyFrom=${range.from}&historyTo=${range.to}&allowPartial=1`]);
  core.close();
});

// On a station (2026-11-03) the whole archive was made at once: many chats in 60 s, every other read of devices waiting.
test("the archive is read a page at a time, each on from where the one before ended, all of it held at its end", async () => {
  const row = (id: string, at: number) => ({ id, session: id, thread: null, title: id, last: null, lastActiveAt: at, archived: { at, by: "manual", alone: false } });
  const s = await ui({
    ...base(),
    "GET /chats?archived=1&page=": { rows: [row("c", 30), row("b", 20)], next: "20:b" },
    "GET /chats?archived=1&page=20%3Ab": { rows: [row("a", 10)], next: null },
  });
  subscribe(s.core, s.ui, 2, { topic: "archive", scope: "ws" });
  await s.read();
  assert.deepEqual((s.core.inner.data.get({ topic: "archivedRows", station: ST }) as J[]).map((r) => r.id), ["c", "b", "a"]);
  assert.equal(gets(s.host, "/chats?archived=1"), 0, "never whole");
});

test("the_archive_filtered_by_a_project_or_a_tag_lists_and_counts_those_alone_and_says_when_none_is", async () => {
  const row = (id: string, at: number, project: string | null, tags: string[]) => ({
    id, session: id, thread: null, title: id, last: null, lastActiveAt: at, archived: { at, by: "manual", alone: false },
    ...(project !== null ? { project } : {}), ...(tags.length > 0 ? { tags } : {}),
  });
  const s = await ui({
    ...base(),
    "GET /chats?archived=1&page=": { rows: [row("d", 40, "monoid", ["bug"]), row("c", 30, "monoid", []), row("b", 20, null, ["bug"]), row("a", 10, "", [])], next: null },
  });
  const ids = (id: number) => (v(s.values, id).days as J[]).flatMap((d) => d.items).map((i: J) => i.id);
  subscribe(s.core, s.ui, 1, { topic: "archive", scope: "ws" });
  subscribe(s.core, s.ui, 2, { topic: "archive", scope: "ws", project: "monoid" });
  subscribe(s.core, s.ui, 3, { topic: "archive", scope: "ws", project: "" });
  subscribe(s.core, s.ui, 4, { topic: "archive", scope: "ws", tag: "bug" });
  subscribe(s.core, s.ui, 5, { topic: "archive", scope: "ws", project: "monoid", tag: "bug" });
  subscribe(s.core, s.ui, 6, { topic: "archive", scope: "ws", project: "nope" });
  subscribe(s.core, s.ui, 7, { topic: "archive", scope: "ws", project: "monoid", limit: 1 });
  subscribe(s.core, s.ui, 8, { topic: "archive", scope: "ws", project: "monoid", q: "c" });
  await s.read();
  assert.deepEqual(ids(1), ["d", "c", "b", "a"]);
  assert.deepEqual(ids(2), ["d", "c"]);
  // ("" the unclassified: none and "" alike, as the list's filter)
  assert.deepEqual(ids(3), ["b", "a"]);
  assert.deepEqual(ids(4), ["d", "b"]);
  assert.deepEqual(ids(5), ["d"]);
  assert.deepEqual([ids(6), v(s.values, 6).total, v(s.values, 6).note], [[], 0, t("core-views.archive.no_match_filter")]);
  assert.deepEqual([ids(7), v(s.values, 7).total, v(s.values, 7).more], [["d"], 2, true]);
  assert.deepEqual(ids(8), ["c"]);
  // What its filter offers: every project and tag of the archive whatever it is filtered by now, the most chats first;
  // `bug` and `monoid` are of archived chats alone, so the list's own projects and tags (archived = 0) have neither.
  for (const id of [1, 2, 4, 6]) assert.deepEqual([v(s.values, id).projects, v(s.values, id).unclassified, v(s.values, id).tags], [["monoid"], true, ["bug"]], `filter offered under ${id}`);
  subscribe(s.core, s.ui, 9, { topic: "tags", scope: "ws" });
  await s.read();
  assert.ok(!JSON.stringify(v(s.values, 9)).includes("\"bug\""), JSON.stringify(v(s.values, 9)));
  s.core.close();
});

test("the_archive_filtered_says_it_is_still_read_while_a_page_of_it_has_not_come_and_finds_it_as_it_comes", async () => {
  const row = (id: string, at: number, tags: string[]) => ({ id, session: id, thread: null, title: id, last: null, lastActiveAt: at, archived: { at, by: "manual", alone: false }, ...(tags.length > 0 ? { tags } : {}) });
  let second: (r: ReturnType<typeof jsonResponse>) => void = () => {};
  const s = await ui(
    {
      ...base(),
      "GET /chats?archived=1&page=": { rows: [row("c", 30, []), row("b", 20, [])], next: "20:b" },
    },
    (st) => stationLater(st.host, (req) => (req.url.includes("/chats?archived=1&page=20%3Ab") ? new Promise((r) => (second = r)) : undefined)),
  );
  const ids = (id: number) => (v(s.values, id).days as J[]).flatMap((d) => d.items).map((i: J) => i.id);
  subscribe(s.core, s.ui, 1, { topic: "archive", scope: "ws", tag: "ops", limit: 40 });
  await s.read();
  // (its first page held, none of the tag in it: still reading, not "none under this filter")
  assert.deepEqual([ids(1), v(s.values, 1).note, v(s.values, 1).wait.reading], [[], t("core-views.archive.reading"), true]);
  second(jsonResponse(200, { rows: [row("a", 10, ["ops"])], next: null }));
  await s.read();
  assert.deepEqual([ids(1), v(s.values, 1).total, v(s.values, 1).note ?? null], [["a"], 1, null]);
  s.core.close();
});

test("the_archive_filtered_with_no_words_reads_its_window_and_counts_the_rest_of_its_index", async () => {
  const many = 3000;
  const row = (i: number) => ({ id: `k${i}`, session: `k${i}`, thread: null, title: `k${i}`, last: null, lastActiveAt: 10_000 - i, archived: { at: 10_000 - i, by: "manual", alone: false }, project: "big", tags: ["ops"] });
  const s = await ui({ ...base(), "GET /chats?archived=1&page=": { rows: Array.from({ length: many }, (_, i) => row(i)), next: null } });
  subscribe(s.core, s.ui, 1, { topic: "archive", scope: "ws" });
  await s.read();
  // (rows each filtered read gives back, of the filter's windows and counts)
  const data = s.core.inner.data as J;
  const counted = data.chatCounted.bind(data);
  const gave: [string, number][] = [];
  data.chatCounted = (read: J, p: J) => {
    const rows = counted(read, p);
    gave.push([read.name, rows.length]);
    return rows;
  };
  for (const [id, of] of [[2, { project: "big" }], [3, { tag: "ops" }], [4, { project: "big", tag: "ops" }]] as const) {
    gave.length = 0;
    subscribe(s.core, s.ui, id, { topic: "archive", scope: "ws", limit: 40, ...of });
    await s.read();
    const items = (v(s.values, id).days as J[]).flatMap((d) => d.items);
    assert.deepEqual([items.length, items[0].id, v(s.values, id).total, v(s.values, id).more], [40, "k0", many, true], JSON.stringify(of));
    const windows = gave.filter(([name]) => name === "$chat-station-archived-project" || name === "$chat-station-archived-tag");
    assert.ok(windows.length > 0 && windows.every(([, n]) => n <= 40), `${JSON.stringify(of)} read its window alone: ${JSON.stringify(gave)}`);
  }
  data.chatCounted = counted;
  s.core.close();
});

test("the_archive_first_payload_stays_under_32KB_with_201_long_filters_and_archive_filters_reaches_item_201", async () => {
  const n = 201;
  const projOf = (i: number) => `project-${String(i).padStart(3, "0")}-${"x".repeat(31)}`; // 43 chars
  const tagOf = (i: number) => `tagname-${String(i).padStart(3, "0")}-${"y".repeat(31)}`; // 43 chars
  assert.equal(projOf(1).length, 43);
  assert.equal(tagOf(1).length, 43);
  const rows = Array.from({ length: n }, (_, idx) => {
    const i = idx + 1;
    return {
      id: `k${i}`, session: `k${i}`, thread: null, title: `Chat ${i}`, last: null,
      lastActiveAt: 100_000 - i, archived: { at: 100_000 - i, by: "manual", alone: false },
      project: projOf(i), tags: [tagOf(i)],
    };
  });
  const s = await ui({ ...base(), "GET /chats?archived=1&page=": { rows, next: null } });
  try {
    subscribe(s.core, s.ui, 1, { topic: "archive", scope: "ws", limit: 1 });
    await s.read();
    const first = v(s.values, 1);
    const bytes = Buffer.byteLength(JSON.stringify(first), "utf8");
    assert.ok(bytes < 32768, `archive(limit=1) payload must stay < 32768 B, got ${bytes}`);
    assert.equal(first.moreFilters, true);
    assert.equal(first.projects.length, 4);
    assert.equal(first.tags.length, 4);

    // Search via archive.filters reaches the 201st project and 201st tag directly.
    const proj201 = projOf(201);
    const tag201 = tagOf(201);
    call(s.core, s.ui, 10, "archive.filters", { scope: "ws", q: "project-201", limit: 50 });
    call(s.core, s.ui, 11, "archive.filters", { scope: "ws", q: "#tagname-201", limit: 50 });
    await s.host.settle();
    const emitted1 = s.host.takeEmitted();
    const rProj = callAnswer(emitted1, 10)?.ok as J;
    const rTag = callAnswer(emitted1, 11)?.ok as J;
    assert.deepEqual(rProj?.items, [{ kind: "project", name: proj201, count: 1 }]);
    assert.deepEqual(rTag?.items, [{ kind: "tag", name: tag201, count: 1 }]);

    // Paginating archive.filters with no query visits all 402 items including #201 of each.
    const all: { kind: string; name: string; count: number }[] = [];
    let off = 0;
    let cid = 20;
    for (;;) {
      const myId = cid++;
      call(s.core, s.ui, myId, "archive.filters", { scope: "ws", limit: 50, offset: off });
      await s.host.settle();
      const page = callAnswer(s.host.takeEmitted(), myId)?.ok as J;
      assert.equal(page.total, 402);
      all.push(...page.items);
      if (!page.more) break;
      off += page.items.length;
    }
    assert.equal(all.length, 402);
    assert.ok(all.some((it) => it.kind === "project" && it.name === proj201));
    assert.ok(all.some((it) => it.kind === "tag" && it.name === tag201));

    // Selecting the 201st project / tag filters to that exact archived chat.
    subscribe(s.core, s.ui, 2, { topic: "archive", scope: "ws", project: proj201, limit: 10 });
    subscribe(s.core, s.ui, 3, { topic: "archive", scope: "ws", tag: tag201, limit: 10 });
    await s.read();
    const ids = (id: number) => (v(s.values, id).days as J[]).flatMap((d) => d.items).map((i: J) => i.id);
    assert.deepEqual(ids(2), ["k201"]);
    assert.deepEqual(ids(3), ["k201"]);
  } finally {
    s.core.close();
  }
});

test("the_archive_rare_tag_query_takes_constant_sqlite_steps_at_1000_vs_10000_rows", async () => {
  const measureSteps = (dbPath: string, sqlStr: string, params: unknown[]) =>
    Number(
      execFileSync(
        "python3",
        [
          "-c",
          `import json, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
q, args = json.load(sys.stdin)
db.execute("SELECT count(*) FROM sqlite_master").fetchone()
steps = 0
def tick():
    global steps
    steps += 1
    return 0
db.set_progress_handler(tick, 1)
rows = db.execute(q, args).fetchall()
print(json.dumps({"steps": steps, "rows": len(rows)}))`,
          dbPath,
        ],
        { input: JSON.stringify([sqlStr, params]), encoding: "utf8" },
      ),
    );
  // (parse JSON output helper)
  const runSqlSteps = (dbPath: string, sqlStr: string, params: unknown[]): { steps: number; rows: number } =>
    JSON.parse(
      execFileSync(
        "python3",
        [
          "-c",
          `import json, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
q, args = json.load(sys.stdin)
db.execute("SELECT count(*) FROM sqlite_master").fetchone()
steps = 0
def tick():
    global steps
    steps += 1
    return 0
db.set_progress_handler(tick, 1)
rows = db.execute(q, args).fetchall()
print(json.dumps({"steps": steps, "rows": len(rows)}))`,
          dbPath,
        ],
        { input: JSON.stringify([sqlStr, params]), encoding: "utf8" },
      ),
    );
  void measureSteps;
  const dir = mkdtempSync(join(tmpdir(), "stillfail-rare-tag-ts-"));
  const stepsBySize: Record<number, { tagOnly: number; projTag: number }> = {};
  try {
    for (const total of [1000, 10000]) {
      const dbPath = join(dir, `rare-${total}.sqlite`);
      const db = new DatabaseSync(dbPath);
      const nodeSql = new NodeSql(db, true);
      const rows = Array.from({ length: total }, (_, idx) => {
        const isOldest = idx === total - 1;
        return {
          id: `r${idx}`, session: `r${idx}`, thread: null, title: `r${idx}`, last: null,
          lastActiveAt: 1_000_000 - idx, archived: { at: 1_000_000 - idx, by: "manual", alone: false },
          project: "monoid", tags: isOldest ? ["rare-tag"] : ["common"],
        };
      });
      const s = await ui({ ...base(), "GET /chats?archived=1&page=": { rows, next: null } }, (st) => {
        st.host.openDbHook = (name: string) => (name === dbName("s1") ? nodeSql : null);
      });
      try {
        const captured: { tagOnly?: [string, unknown[]]; projTag?: [string, unknown[]] } = {};
        const origAll = nodeSql.all.bind(nodeSql);
        let activeCase: "tagOnly" | "projTag" | null = null;
        nodeSql.all = (q: string, p?: readonly unknown[]) => {
          if (activeCase && q.includes("chat_tag_archive") && q.includes("LIMIT")) {
            captured[activeCase] = [q, [...(p ?? [])]];
          }
          return origAll(q, p as J);
        };
        activeCase = "tagOnly";
        subscribe(s.core, s.ui, 1, { topic: "archive", scope: "ws", tag: "rare-tag", limit: 1 });
        await s.read();
        activeCase = "projTag";
        subscribe(s.core, s.ui, 2, { topic: "archive", scope: "ws", project: "monoid", tag: "rare-tag", limit: 1 });
        await s.read();
        activeCase = null;
        nodeSql.all = origAll;
        const ids = (id: number) => (v(s.values, id).days as J[]).flatMap((d) => d.items).map((i: J) => i.id);
        assert.deepEqual([ids(1), v(s.values, 1).total], [[`r${total - 1}`], 1]);
        assert.deepEqual([ids(2), v(s.values, 2).total], [[`r${total - 1}`], 1]);
        assert.ok(captured.tagOnly && captured.projTag, "captured stationArchivedTag queries");
        s.core.close();
        const mTag = runSqlSteps(dbPath, captured.tagOnly[0], captured.tagOnly[1]);
        const mProjTag = runSqlSteps(dbPath, captured.projTag[0], captured.projTag[1]);
        assert.equal(mTag.rows, 1);
        assert.equal(mProjTag.rows, 1);
        stepsBySize[total] = { tagOnly: mTag.steps, projTag: mProjTag.steps };
      } finally {
        try { s.core.close(); } catch { /* already closed */ }
      }
    }
    assert.ok(stepsBySize[10000].tagOnly < 500, `rare tag steps at 10k must be constant O(log N): ${JSON.stringify(stepsBySize)}`);
    assert.ok(stepsBySize[10000].projTag < 500, `project+rare tag steps at 10k must be constant O(log N): ${JSON.stringify(stepsBySize)}`);
    assert.ok(stepsBySize[10000].tagOnly <= stepsBySize[1000].tagOnly * 2, `steps must not grow linearly 1k->10k: ${JSON.stringify(stepsBySize)}`);
    assert.ok(stepsBySize[10000].projTag <= stepsBySize[1000].projTag * 2, `project+tag steps must not grow linearly 1k->10k: ${JSON.stringify(stepsBySize)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("r3_p2_1_archive_filters_pagination_resets_when_second_batch_lifts_p51", async () => {
  const proj = (i: number) => `P${String(i).padStart(2, "0")}`;
  const batch1 = Array.from({ length: 51 }, (_, idx) => {
    const i = idx + 1;
    return {
      id: `a${i}`, session: `a${i}`, thread: null, title: `A ${i}`, last: null,
      lastActiveAt: 100_000 - i, archived: { at: 100_000 - i, by: "manual", alone: false },
      project: proj(i), tags: [],
    };
  });
  const batch2 = [
    {
      id: "a51-extra", session: "a51-extra", thread: null, title: "A 51 extra", last: null,
      lastActiveAt: 200_000, archived: { at: 200_000, by: "manual", alone: false },
      project: "P51", tags: [],
    },
  ];
  let releaseBatch2: (res: ReturnType<typeof jsonResponse>) => void = () => {};
  const s = await ui(
    {
      ...base(),
      "GET /chats?archived=1&page=": { rows: batch1, next: "page2" },
    },
    (st) => {
      stationLater(st.host, (req) =>
        req.url.includes("/chats?archived=1&page=page2") ? new Promise((r) => (releaseBatch2 = r)) : undefined,
      );
    },
  );
  try {
    subscribe(s.core, s.ui, 1, { topic: "archive", scope: "ws", limit: 10 });
    await s.read();

    // Page 1 returns P01..P50 with snapshot version v1.
    call(s.core, s.ui, 10, "archive.filters", { scope: "ws", limit: 50, offset: 0 });
    await s.host.settle();
    const p1 = callAnswer(s.host.takeEmitted(), 10)?.ok as J;
    assert.equal(p1.items.length, 50);
    assert.equal(p1.total, 51);
    assert.equal(p1.more, true);
    assert.equal(p1.items[0].name, "P01");
    assert.ok(typeof p1.version === "string" && p1.version.length > 0);

    // Second archive batch arrives, giving P51 count=2 and lifting it to rank 0.
    releaseBatch2(jsonResponse(200, { rows: batch2, next: null }));
    await s.read();

    // Page 2 carrying stale version v1 must trigger reset: true from offset 0 with P51 first.
    call(s.core, s.ui, 11, "archive.filters", { scope: "ws", limit: 50, offset: 50, version: p1.version });
    await s.host.settle();
    const p2 = callAnswer(s.host.takeEmitted(), 11)?.ok as J;
    assert.equal(p2.reset, true);
    assert.notEqual(p2.version, p1.version);
    assert.equal(p2.items[0].name, "P51");
    assert.equal(p2.items[0].count, 2);
    assert.equal(p2.items.length, 50);
    assert.equal(p2.more, true);

    // Next page carrying updated version v2 returns the remaining 1 item (P50) with no loss or duplicate.
    call(s.core, s.ui, 12, "archive.filters", { scope: "ws", limit: 50, offset: 50, version: p2.version });
    await s.host.settle();
    const p3 = callAnswer(s.host.takeEmitted(), 12)?.ok as J;
    assert.equal(p3.reset, undefined);
    assert.equal(p3.more, false);
    assert.equal(p3.items.length, 1);

    const collected = [...p2.items, ...p3.items].map((it: J) => it.name);
    assert.equal(collected.length, 51);
    assert.equal(new Set(collected).size, 51);
    assert.ok(collected.includes("P51"));
    assert.ok(collected.includes("P50"));
  } finally {
    s.core.close();
  }
});

test("r3_p2_2_archive_filtered_search_pushes_sql_like_and_scopes_remote_hits", async () => {
  const db = new DatabaseSync(":memory:");
  const nodeSql = new NodeSql(db, true);
  const rows: J[] = [];
  for (let i = 0; i < 3000; i++) {
    rows.push({
      id: `m${i}`, session: `m${i}`, thread: 10000 + i,
      title: i === 2500 ? "Target needle-r3 title" : `Ordinary archived chat ${i}`,
      last: null, lastActiveAt: 500_000 - i,
      archived: { at: 500_000 - i, by: "manual", alone: false },
      project: "monoid", tags: i === 2500 || i === 10 ? ["ops"] : ["common"],
    });
  }
  rows.push({
    id: "other-proj", session: "other-proj", thread: 99001, title: "Unrelated title",
    last: null, lastActiveAt: 600_000, archived: { at: 600_000, by: "manual", alone: false },
    project: "other", tags: ["ops"],
  });
  const s = await ui(
    {
      ...base(),
      "GET /chats?archived=1&page=": { rows, next: null },
    },
    (st) => {
      st.host.openDbHook = (name: string) => (name === dbName("s1") ? nodeSql : null);
      stationReplies(st.host, (req) =>
        req.url.includes("/search?")
          ? {
              groups: [
                {
                  kind: "message",
                  hits: [
                    { chat: "m10", thread: 10010, archived: true, text: "deep message contains needle-r3" },
                    { chat: "other-proj", thread: 99001, archived: true, text: "other project needle-r3" },
                  ],
                },
              ],
            }
          : undefined,
      );
    },
  );
  try {
    subscribe(s.core, s.ui, 1, { topic: "archive", scope: "ws", limit: 1 });
    await s.read();

    const projectSqlRows: number[] = [];
    const origAll = nodeSql.all.bind(nodeSql);
    nodeSql.all = (q: string, p?: readonly unknown[]) => {
      const out = origAll(q, p as J);
      if (q.includes("chat_station_archive_project") && q.includes("instr(lower(replace")) projectSqlRows.push(out.length);
      return out;
    };

    subscribe(s.core, s.ui, 2, { topic: "archive", scope: "ws", project: "monoid", q: "needle-r3", limit: 1 });
    await s.host.time.pass(500, 100);
    await s.read();
    nodeSql.all = origAll;

    // SQLite returned ONLY the 1 LIKE-matching row out of 3,000 in project "monoid"!
    assert.ok(projectSqlRows.length >= 1, "expected LIKE-prefiltered stationArchivedProject query");
    assert.ok(projectSqlRows.every((n) => n === 1), `SQLite must return 1 row (not 3000), got ${JSON.stringify(projectSqlRows)}`);

    // Remote message hit m10 (in "monoid") is recovered (total=2, m10 newer than m2500); other-proj is excluded.
    const view2 = v(s.values, 2);
    assert.equal(view2.total, 2);
    const ids2 = (view2.days as J[]).flatMap((d) => d.items).map((i: J) => i.id);
    assert.deepEqual(ids2, ["m10"]);

    subscribe(s.core, s.ui, 3, { topic: "archive", scope: "ws", project: "monoid", q: "needle-r3", limit: 10 });
    await s.host.time.pass(500, 100);
    await s.read();
    const ids3 = (v(s.values, 3).days as J[]).flatMap((d) => d.items).map((i: J) => i.id);
    assert.deepEqual(ids3, ["m10", "m2500"]);
  } finally {
    s.core.close();
  }
});

test("r3_p2_3_ts_archive_filters_shares_station_cache_with_0_group_by_on_typing", async () => {
  const db = new DatabaseSync(":memory:");
  const nodeSql = new NodeSql(db, true);
  let extra = false;
  const baseRows = [
    { id: "c1", session: "c1", thread: 1, title: "Chat 1", last: null, lastActiveAt: 1000, archived: { at: 1000, by: "manual", alone: false }, project: "P50", tags: ["ops"] },
    { id: "c2", session: "c2", thread: 2, title: "Chat 2", last: null, lastActiveAt: 900, archived: { at: 900, by: "manual", alone: false }, project: "P51", tags: ["bug"] },
  ];
  const s = await ui(
    {
      ...base(),
      "POST /threads/3/archive": { ok: true },
    },
    (st) => {
      st.host.openDbHook = (name: string) => (name === dbName("s1") ? nodeSql : null);
      stationReplies(st.host, (req) =>
        req.url.includes("/chats?archived=1&page=")
          ? {
              rows: extra
                ? [...baseRows, { id: "c3", session: "c3", thread: 3, title: "Chat 3", last: null, lastActiveAt: 1100, archived: { at: 1100, by: "manual", alone: false }, project: "P51", tags: ["bug"] }]
                : baseRows,
              next: null,
            }
          : undefined,
      );
    },
  );
  try {
    let groupBys = 0;
    const origAll = nodeSql.all.bind(nodeSql);
    nodeSql.all = (q: string, p?: readonly unknown[]) => {
      if (/GROUP BY\s+(?:coalesce\(c\.project, ''\)|g\.tag)/i.test(q)) groupBys++;
      return origAll(q, p as J);
    };

    // Opening archive populates the shared per-station archive filter cache.
    subscribe(s.core, s.ui, 1, { topic: "archive", scope: "ws", limit: 10 });
    await s.read();
    assert.ok(groupBys >= 2);

    // Consecutive non-reactive archive.filters calls ("", "P", "P5") execute 0 GROUP BY queries!
    groupBys = 0;
    for (const [id, q] of [[10, ""], [11, "P"], [12, "P5"]] as const) {
      call(s.core, s.ui, id, "archive.filters", { scope: "ws", q, limit: 50 });
    }
    await s.host.settle();
    const emitted = s.host.takeEmitted();
    assert.equal(groupBys, 0, `expected 0 GROUP BY queries while typing, got ${groupBys}`);
    assert.equal((callAnswer(emitted, 12)?.ok as J)?.items.length, 2);

    // After archiving a new chat on the station, the cache invalidates and refreshes counts.
    extra = true;
    call(s.core, s.ui, 20, "chat.archive", { station: ST, session: "c3", thread: 3, archived: true });
    await s.read();
    call(s.core, s.ui, 21, "archive.filters", { scope: "ws", q: "P51", limit: 50 });
    await s.host.settle();
    const refreshed = callAnswer(s.host.takeEmitted(), 21)?.ok as J;
    assert.deepEqual(refreshed?.items, [{ kind: "project", name: "P51", count: 2 }]);
  } finally {
    s.core.close();
  }
});

test("r3_p3_5_and_p3_6_archive_filters_localized_unclassified_and_codepoint_tie_order", async () => {
  const names = ["A", "B", "C", "📦", "Ａ"];
  const rows = [
    ...names.map((project, idx) => ({
      id: `p${idx}`, session: `p${idx}`, thread: null, title: `P ${idx}`, last: null,
      lastActiveAt: 10_000 - idx, archived: { at: 10_000 - idx, by: "manual", alone: false },
      project, tags: [],
    })),
    {
      id: "uncl", session: "uncl", thread: null, title: "No project", last: null,
      lastActiveAt: 5_000, archived: { at: 5_000, by: "manual", alone: false },
      tags: [],
    },
  ];
  const s = await ui({ ...base(), "GET /chats?archived=1&page=": { rows, next: null } });
  holdLanguage();
  try {
    subscribe(s.core, s.ui, 1, { topic: "archive", scope: "ws", limit: 10 });
    await s.read();
    // P3-6: Unicode code point order puts "Ａ" (U+FF21) before "📦" (U+1F4E6), matching Pion UTF-8 order.
    assert.deepEqual(v(s.values, 1).projects, ["A", "B", "C", "Ａ"]);

    // P3-5: Under lang="zh", searching localized "未归类" and English "unclassified" both match unclassified.
    call(s.core, s.ui, 10, "archive.filters", { scope: "ws", q: "未归类", limit: 50 });
    call(s.core, s.ui, 11, "archive.filters", { scope: "ws", q: "unclassified", limit: 50 });
    call(s.core, s.ui, 12, "archive.filters", { scope: "ws", limit: 50 });
    await s.host.settle();
    const emitted = s.host.takeEmitted();
    assert.deepEqual((callAnswer(emitted, 10)?.ok as J)?.items, [{ kind: "unclassified", name: "", count: 1 }]);
    assert.deepEqual((callAnswer(emitted, 11)?.ok as J)?.items, [{ kind: "unclassified", name: "", count: 1 }]);
    const projNames = ((callAnswer(emitted, 12)?.ok as J)?.items as J[]).filter((it) => it.kind === "project").map((it) => it.name);
    assert.deepEqual(projNames, ["A", "B", "C", "Ａ", "📦"]);
  } finally {
    s.core.close();
  }
});

test("r4_p2_1_archive_like_prefilter_matches_unicode_dotted_i_and_kelvin_without_remote_hits", async () => {
  const rows = [
    {
      id: "tr1", session: "tr1", thread: null, title: "TAKSİM Square", last: null,
      lastActiveAt: 10_000, archived: { at: 10_000, by: "manual", alone: false },
      project: "monoid", tags: ["travel"],
    },
    {
      id: "k1", session: "k1", thread: null, title: "KELVIN Scale", last: null,
      lastActiveAt: 9_000, archived: { at: 9_000, by: "manual", alone: false },
      project: "monoid", tags: ["science"],
    },
    {
      id: "other1", session: "other1", thread: null, title: "Unrelated chat", last: null,
      lastActiveAt: 8_000, archived: { at: 8_000, by: "manual", alone: false },
      project: "monoid", tags: ["travel"],
    },
  ];
  // Remote stationSearch returns empty so local SQLite LIKE prefilter must not drop TAKSİM / KELVIN.
  const s = await ui({ ...base(), "GET /chats?archived=1&page=": { rows, next: null } }, (st) => {
    stationReplies(st.host, (req) => (req.url.includes("/search?") ? { groups: [] } : undefined));
  });
  try {
    subscribe(s.core, s.ui, 1, { topic: "archive", scope: "ws", q: "taksi", limit: 10 });
    subscribe(s.core, s.ui, 2, { topic: "archive", scope: "ws", project: "monoid", q: "taksi", limit: 10 });
    subscribe(s.core, s.ui, 3, { topic: "archive", scope: "ws", project: "monoid", q: "kelvin", limit: 10 });
    await s.host.time.pass(500, 100);
    await s.read();
    const ids = (id: number) => (v(s.values, id).days as J[]).flatMap((d) => d.items).map((i: J) => i.id);
    assert.deepEqual(ids(1), ["tr1"]);
    assert.deepEqual(ids(2), ["tr1"]);
    assert.deepEqual(ids(3), ["k1"]);
  } finally {
    s.core.close();
  }
});

test("r4_p2_2_archive_filtered_search_ignores_project_and_tag_json_metadata", async () => {
  const db = new DatabaseSync(":memory:");
  const nodeSql = new NodeSql(db, true);
  const rows: J[] = [];
  for (let i = 0; i < 3000; i++) {
    rows.push({
      id: `b${i}`, session: `b${i}`, thread: 20000 + i,
      title: i === 2500 ? "One big match here" : `Ordinary archived chat ${i}`,
      last: null, lastActiveAt: 500_000 - i,
      archived: { at: 500_000 - i, by: "manual", alone: false },
      project: "big", tags: ["big"],
    });
  }
  const s = await ui({ ...base(), "GET /chats?archived=1&page=": { rows, next: null } }, (st) => {
    st.host.openDbHook = (name: string) => (name === dbName("s1") ? nodeSql : null);
    stationReplies(st.host, (req) => (req.url.includes("/search?") ? { groups: [] } : undefined));
  });
  try {
    subscribe(s.core, s.ui, 1, { topic: "archive", scope: "ws", limit: 1 });
    await s.read();

    const projSqlRows: number[] = [];
    const tagSqlRows: number[] = [];
    const origAll = nodeSql.all.bind(nodeSql);
    nodeSql.all = (q: string, p?: readonly unknown[]) => {
      const out = origAll(q, p as J);
      if (q.includes("chat_station_archive_project") && q.includes("instr(lower(replace")) projSqlRows.push(out.length);
      if (q.includes("chat_tag_archive") && q.includes("instr(lower(replace")) tagSqlRows.push(out.length);
      return out;
    };

    subscribe(s.core, s.ui, 2, { topic: "archive", scope: "ws", project: "big", q: "big", limit: 1 });
    subscribe(s.core, s.ui, 3, { topic: "archive", scope: "ws", tag: "big", q: "big", limit: 1 });
    await s.host.time.pass(500, 100);
    await s.read();
    nodeSql.all = origAll;

    assert.ok(projSqlRows.length >= 1 && projSqlRows.every((n) => n === 1), `project="big" q="big" must return 1 row from SQLite, got ${JSON.stringify(projSqlRows)}`);
    assert.ok(tagSqlRows.length >= 1 && tagSqlRows.every((n) => n === 1), `tag="big" q="big" must return 1 row from SQLite, got ${JSON.stringify(tagSqlRows)}`);
    const ids = (id: number) => (v(s.values, id).days as J[]).flatMap((d) => d.items).map((i: J) => i.id);
    assert.deepEqual(ids(2), ["b2500"]);
    assert.deepEqual(ids(3), ["b2500"]);
  } finally {
    s.core.close();
  }
});

test("r5_p2_1_and_p3_3_archive_instr_prefilter_kit_selectivity_and_embedded_nul", async () => {
  const db = new DatabaseSync(":memory:");
  const nodeSql = new NodeSql(db, true);
  const rows: J[] = [];
  for (let i = 0; i < 2999; i++) {
    rows.push({
      id: `inc${i}`, session: `inc${i}`, thread: 30000 + i,
      title: `Incident report ${i}`,
      last: null, lastActiveAt: 600_000 - i,
      archived: { at: 600_000 - i, by: "manual", alone: false },
      project: "ops", tags: ["incident"],
    });
  }
  rows.push({
    id: "kit1", session: "kit1", thread: 39000,
    title: "Kit update",
    last: null, lastActiveAt: 500_000,
    archived: { at: 500_000, by: "manual", alone: false },
    project: "ops", tags: ["release"],
  });
  rows.push({
    id: "nul1", session: "nul1", thread: 39001,
    title: "Ordinary title",
    last: { text: "prefix\u0000error", at: 499_000 }, lastActiveAt: 499_000,
    archived: { at: 499_000, by: "manual", alone: false },
    project: "ops", tags: ["nul"],
  });
  const s = await ui({ ...base(), "GET /chats?archived=1&page=": { rows, next: null } }, (st) => {
    st.host.openDbHook = (name: string) => (name === dbName("s1") ? nodeSql : null);
    stationReplies(st.host, (req) => (req.url.includes("/search?") ? { groups: [] } : undefined));
  });
  try {
    subscribe(s.core, s.ui, 1, { topic: "archive", scope: "ws", limit: 1 });
    await s.read();

    const searchSqlRows: number[] = [];
    const projSqlRows: number[] = [];
    const origAll = nodeSql.all.bind(nodeSql);
    nodeSql.all = (q: string, p?: readonly unknown[]) => {
      const out = origAll(q, p as J);
      if (!q.includes("chat_station_archive_project") && q.includes("chat_station_archive") && q.includes("instr(lower(replace")) searchSqlRows.push(out.length);
      if (q.includes("chat_station_archive_project") && q.includes("instr(lower(replace")) projSqlRows.push(out.length);
      return out;
    };

    subscribe(s.core, s.ui, 2, { topic: "archive", scope: "ws", q: "kit", limit: 1 });
    subscribe(s.core, s.ui, 3, { topic: "archive", scope: "ws", project: "ops", q: "kit", limit: 1 });
    await s.host.time.pass(500, 100);
    await s.read();
    nodeSql.all = origAll;

    assert.ok(searchSqlRows.length >= 1 && searchSqlRows.every((n) => n === 1), `unfiltered q="kit" must return 1 row from SQLite, got ${JSON.stringify(searchSqlRows)}`);
    assert.ok(projSqlRows.length >= 1 && projSqlRows.every((n) => n === 1), `project="ops" q="kit" must return 1 row from SQLite, got ${JSON.stringify(projSqlRows)}`);
    const ids = (id: number) => (v(s.values, id).days as J[]).flatMap((d) => d.items).map((i: J) => i.id);
    assert.deepEqual(ids(2), ["kit1"]);
    assert.deepEqual(ids(3), ["kit1"]);

    // Embedded NUL in last.text ("prefix\u0000error") searched by "error" under unfiltered, project, and tag.
    subscribe(s.core, s.ui, 4, { topic: "archive", scope: "ws", q: "error", limit: 10 });
    subscribe(s.core, s.ui, 5, { topic: "archive", scope: "ws", project: "ops", q: "error", limit: 10 });
    subscribe(s.core, s.ui, 6, { topic: "archive", scope: "ws", tag: "nul", q: "error", limit: 10 });
    await s.host.time.pass(500, 100);
    await s.read();
    assert.deepEqual(ids(4), ["nul1"]);
    assert.deepEqual(ids(5), ["nul1"]);
    assert.deepEqual(ids(6), ["nul1"]);
  } finally {
    s.core.close();
  }
});

test("r5_p3_2_archive_filters_version_changes_when_other_project_added_while_filtered", async () => {
  const batch1: J[] = [];
  for (let i = 1; i <= 6; i++) {
    batch1.push({
      id: `p${i}`, session: `p${i}`, thread: 40000 + i,
      title: `Chat P0${i}`, last: null, lastActiveAt: 100_000 - i * 1000,
      archived: { at: 100_000 - i * 1000, by: "manual", alone: false },
      project: `P0${i}`, tags: [],
    });
  }
  const batch2: J[] = [
    {
      id: "p7", session: "p7", thread: 40007,
      title: "Chat P07", last: null, lastActiveAt: 90_000,
      archived: { at: 90_000, by: "manual", alone: false },
      project: "P07", tags: [],
    },
  ];
  let releaseBatch2: (r: ReturnType<typeof jsonResponse>) => void = () => {};
  const s = await ui(
    { ...base(), "GET /chats?archived=1&page=": { rows: batch1, next: "p2" } },
    (st) => {
      stationLater(st.host, (req) =>
        req.url.includes("/chats?archived=1&page=p2") ? new Promise((res) => (releaseBatch2 = res)) : undefined,
      );
    },
  );
  try {
    subscribe(s.core, s.ui, 1, { topic: "archive", scope: "ws", project: "P01", limit: 10 });
    await s.read();
    const v1 = v(s.values, 1);
    const fv1 = String(v1.filtersVersion ?? "");
    assert.equal(v1.total, 1);
    assert.deepEqual(v1.projects, ["P01", "P02", "P03", "P04"]);
    assert.equal(v1.moreFilters, true);
    assert.ok(fv1.length > 0);

    call(s.core, s.ui, 2, "archive.filters", { scope: "ws", limit: 50 });
    await s.host.settle();
    const f1 = callAnswer(s.host.takeEmitted(), 2)?.ok as J;
    assert.equal(f1.version, fv1);

    // Second archive sync batch adds P07: total(1), top-4 projects, and moreFilters(true) stay unchanged,
    // while filtersVersion MUST change so an open 更多… picker auto-refreshes.
    releaseBatch2(jsonResponse(200, { rows: batch2, next: null }));
    await s.read();

    const v2 = v(s.values, 1);
    const fv2 = String(v2.filtersVersion ?? "");
    assert.equal(v2.total, 1);
    assert.deepEqual(v2.projects, ["P01", "P02", "P03", "P04"]);
    assert.equal(v2.moreFilters, true);
    assert.notEqual(fv2, fv1, "filtersVersion must change when P07 is archived while filtered on P01");

    call(s.core, s.ui, 3, "archive.filters", { scope: "ws", limit: 50 });
    await s.host.settle();
    const f2 = callAnswer(s.host.takeEmitted(), 3)?.ok as J;
    assert.equal(f2.version, fv2);
    assert.equal(f2.items.length, 7);
  } finally {
    s.core.close();
  }
});

test("the_archive_is_read_only_while_a_page_shows_it", async () => {
  const s = await ui({ ...base(), "POST /threads/7/archive": { ok: true } });
  // Its stream comes back told what it missed, as in the test before.
  s.gate.resumes = true;
  Queue.offerUnsafe(s.streams.at(-1)!.queue, new TextEncoder().encode(`id: 1f2e3d4c.1\nevent: overview\ndata: {}\n\n`));
  const archived = () => gets(s.host, "/chats?archived=1&page=");
  const archive = async (id: number) => {
    call(s.core, s.ui, id, "chat.archive", { station: ST, session: "k1", thread: 7, archived: true });
    await s.read();
  };
  const shown = async (id: number) => {
    subscribe(s.core, s.ui, id, { topic: "archive", scope: "ws" });
    await s.read();
  };
  const left = async (id: number) => {
    s.core.receive(s.ui, { kind: "unsubscribe", id, unsubscribe: true });
    await s.host.time.pass(EVICT_AFTER_MS + 500, 500);
  };
  assert.equal(archived(), 0, "not shown as the station is read");
  await archive(1);
  assert.equal(archived(), 0, "nor as a chat is archived");
  await shown(2);
  assert.equal(archived(), 1, "shown: read");
  await archive(3);
  assert.equal(archived(), 2, "and again as one is archived while it is shown");
  await left(2);
  await shown(4);
  assert.equal(archived(), 2, "shown again, unchanged since: what is held is current");
  await left(4);
  await archive(5);
  await shown(6);
  assert.equal(archived(), 3, "one archived while not shown: read as it is shown again");
  s.core.close();
});

test("what_a_chat_shows_small_is_read_once_and_kept_on_the_device", async () => {
  const s = await ui({
    ...base(),
    "GET /sessions/k/files?name=a.png&thumb=1": "small",
    "GET /sessions/k/files?name=v.mp4&thumb=1": "video thumb",
    "GET /sessions/k/files?name=a.png": "whole",
  });
  let body = "broken";
  stationReplies(s.host, (req) => req.url.endsWith("/sessions/k/poster?name=v.mp4")
    ? new Raw({ status: body === "" ? 404 : 200, headers: [["content-type", "image/jpeg"]], body: new TextEncoder().encode(body) })
    : undefined);
  const asked = async (c: { core: J; ui: number }, id: number, name: string, params: J) => {
    call(c.core, c.ui, id, name, params);
    await s.host.settle();
    // Its answer and the bytes beside it.
    const m = s.host.takeEmitted().map(([, m]) => m as J).find((m) => m.id === id && ("ok" in m || "error" in m)) as J;
    return { ok: m?.ok, bytes: m?.bytes === undefined ? undefined : new TextDecoder().decode(m.bytes) };
  };
  const thumb = { station: ST, key: "k", name: "a.png", thumb: true };
  const poster = { station: ST, key: "k", name: "v.mp4" };
  const small = await asked(s, 1, "station.file", thumb);
  assert.deepEqual(small, { ok: { type: "application/json" }, bytes: JSON.stringify("small") });
  // (what the device had says so: what shows it shows it as it is)
  const held = (a: { ok: J; bytes: string | undefined }) => ({ ...a, ok: { ...a.ok, held: true } });
  assert.deepEqual(await asked(s, 2, "station.file", thumb), held(small), "shown again: from the device");
  const broken = await asked(s, 3, "station.poster", poster);
  assert.equal(broken.bytes, "broken");
  body = "jpeg";
  assert.deepEqual(await asked(s, 4, "station.poster", poster), held(broken));
  assert.deepEqual([gets(s.host, "/sessions/k/files?name=a.png&thumb=1"), gets(s.host, "/sessions/k/poster?name=v.mp4")], [1, 1]);
  const jpeg = await asked(s, 9, "station.poster", { ...poster, refresh: true });
  assert.deepEqual(jpeg, { ok: { type: "image/jpeg" }, bytes: "jpeg" });
  assert.deepEqual(await asked(s, 10, "station.poster", { ...poster, refresh: false }), held(jpeg));
  const sameName = { ...poster, thumb: true };
  const videoThumb = await asked(s, 11, "station.file", sameName);
  assert.equal(videoThumb.bytes, JSON.stringify("video thumb"));
  body = "";
  assert.deepEqual(await asked(s, 12, "station.poster", { ...poster, refresh: true }), { ok: null, bytes: undefined });
  assert.deepEqual(await asked(s, 13, "station.file", sameName), held(videoThumb));
  body = "recovered";
  const recovered = await asked(s, 14, "station.poster", poster);
  assert.deepEqual(recovered, { ok: { type: "image/jpeg" }, bytes: "recovered" });
  assert.deepEqual(await asked(s, 15, "station.poster", poster), held(recovered));
  // The whole file is read as it is opened: not kept.
  await asked(s, 5, "station.file", { ...thumb, thumb: false });
  await asked(s, 6, "station.file", { ...thumb, thumb: false });
  assert.equal(gets(s.host, "/sessions/k/files?name=a.png"), 2);
  // The app started anew: still there.
  const later = await reopen(s);
  assert.deepEqual(await asked(later, 7, "station.file", thumb), held(small));
  assert.deepEqual(await asked(later, 8, "station.poster", poster), held(recovered));
  assert.deepEqual([gets(s.host, "/sessions/k/files?name=a.png&thumb=1"), gets(s.host, "/sessions/k/poster?name=v.mp4")], [1, 4]);
  later.core.close();
});

test("what_a_widget_kept_is_kept_on_the_device_answered_at_once_and_read_again_behind", async () => {
  const answers: J = { ...base(), "GET /sessions/k/widget-state?path=a.html": { state: { n: 1 } }, "PUT /sessions/k/widget-state": {} };
  const s = await ui(answers);
  const asked = async (c: { core: J; ui: number }, id: number, name: string, params: J) => {
    call(c.core, c.ui, id, name, { station: ST, key: "k", path: "a.html", ...params });
    await s.host.settle();
    return (s.host.takeEmitted().map(([, m]) => m as J).find((m) => m.id === id && ("ok" in m || "error" in m)) as J)?.ok;
  };
  const reads = () => gets(s.host, "/sessions/k/widget-state?path=a.html");
  assert.deepEqual(await asked(s, 1, "widget.state", {}), { state: { n: 1 } });
  // The station's changed meanwhile (another device): what is kept answers at once, what it says now kept after.
  answers["GET /sessions/k/widget-state?path=a.html"] = { state: { n: 2 } };
  assert.deepEqual(await asked(s, 2, "widget.state", {}), { state: { n: 1 } });
  assert.equal(reads(), 2);
  // Kept here: kept on the device at once, as it goes to the station.
  await asked(s, 3, "widget.setState", { state: { n: 3 } });
  assert.equal(s.host.requests.filter((r) => r.method === "PUT" && r.url.endsWith("/sessions/k/widget-state")).length, 1);
  // The app started anew: what was kept last.
  const later = await reopen(s);
  assert.deepEqual(await asked(later, 4, "widget.state", {}), { state: { n: 3 } });
  later.core.close();
});

test("a_thread_opens_from_what_is_kept_and_asks_only_for_what_came_after", async () => {
  const answers: J = {
    ...base(),
    "GET /threads": [threadView(7, 300)],
    "GET /threads/7/entries?limit=50": { last: 300, entries: entries(251, 300) },
  };
  const s = await ui(answers);
  s.core.receive(s.ui, { kind: "subscribe", id: 1, subscribe: thread7 });
  await s.read();
  s.push("thread", { id: 7, entries: [entry(301, "m301")] });
  await s.read();
  assert.equal(nums(s.values).length, 51);
  // Started anew: the kept page at once, then only what came after it is asked for (and the rest of the thread, in
  // the background: here the station has no more to give).
  answers["GET /threads"] = [threadView(7, 302)];
  answers["GET /threads/7/entries?after=301&limit=50"] = { last: 302, entries: [entry(302, "m302")] };
  const asked = s.host.requests.length;
  const again = await reopen(s);
  again.core.receive(again.ui, { kind: "subscribe", id: 1, subscribe: thread7 });
  await again.read();
  assert.deepEqual(windowOf(again.values), [253, 302, true]);
  assert.equal(page(again.values).thread.id, 7);
  // Caught up on (kept, then read): none of it was said while the chat was open.
  assert.equal(page(again.values).caught, 302);
  const read = entryReads(s.host, asked);
  assert.ok(!read.some((p) => p.endsWith("/entries?limit=50")), JSON.stringify(read));
  assert.equal(read.filter((p) => p === "/threads/7/entries?after=301&limit=50").length, 1, JSON.stringify(read));
  // Scrolling up reads what is kept first; past it, the station (and what it answers is kept too).
  answers["GET /threads/7/entries?before=253&limit=50"] = { last: 302, entries: entries(203, 252) };
  assert.equal(await run(again.core.inner.stationTopics.older(ST, 7)), true);
  await again.read();
  assert.equal(page(again.values).first, 203);
  const third = await reopen({ host: s.host, core: again.core });
  third.core.receive(third.ui, { kind: "subscribe", id: 1, subscribe: thread7 });
  await third.read();
  const before = s.host.requests.length;
  assert.equal(await run(third.core.inner.stationTopics.older(ST, 7)), true);
  await third.read();
  assert.deepEqual(nums(third.values), Array.from({ length: 100 }, (_, i) => 203 + i), "two pages, both from what is kept");
  assert.equal(entryReads(s.host, before).filter((p) => p.includes("before=")).length, 0);
  assert.equal(texts(third.values).at(-1), "m302");
  third.core.close();
});

test("an unread chat waits for its opening position before showing a newly read window", async () => {
  const answers: J = {
    ...base(),
    "GET /threads": [threadView(7, 300, 200, 100)],
    "GET /threads/7/entries?limit=50": { last: 300, entries: entries(251, 300) },
    "GET /threads/7/entries?from=151&to=250": { last: 300, entries: entries(151, 250) },
    "GET /threads/7/entries?from=151&to=200": { last: 300, entries: entries(151, 200) },
    "GET /threads/7/entries?from=201&to=250": { last: 300, entries: entries(201, 250) },
  };
  let background!: () => void;
  const s = await ui(answers, (state) => { background = state.host.hold("/admin/api/batch"); });
  // Hold either the previous one-request opening or its second half. The earlier half may arrive, but the first
  // unread entry (201) has not, so a new window cannot yet open at its requested position.
  const whole = s.host.hold("/admin/api/threads/7/entries?from=151&to=250");
  const second = s.host.hold("/admin/api/threads/7/entries?from=201&to=250");
  try {
    subscribe(s.core, s.ui, 1, thread7);
    await s.read();
    await s.read();
    if (gets(s.host, "/admin/api/threads/7/entries?from=201&to=250")) {
      assert.equal(s.core.inner.data.logCount("entry", ST, "7", 151, 200), 50, "the earlier half has arrived");
    } else {
      assert.equal(gets(s.host, "/admin/api/threads/7/entries?from=151&to=250"), 1, "the whole opening is held");
    }
    assert.equal(s.core.inner.data.logCount("entry", ST, "7", 201, 201), 0, `the opening position has not arrived; requests: ${JSON.stringify(entryReads(s.host, 0))}`);
    const shown = page(s.values);
    assert.ok(!shown?.entries?.length || shown.entries.some((e: J) => e.n === 201), "the opening position has not arrived yet");
    whole();
    second();
    await s.read();
    await s.read();
    assert.deepEqual(windowOf(s.values), [151, 250, false]);
  } finally {
    whole();
    second();
    background();
    s.core.close();
  }
});

test("a_chat_with_something_unread_opens_whole_at_it_and_pages_either_way", async () => {
  // 300 entries, read up to 200: the window is the page before the first unread and the page from it.
  const answers: J = {
    ...base(),
    "GET /threads": [threadView(7, 300, 200, 100)],
    "GET /threads/7/entries?limit=50": { last: 300, entries: entries(251, 300) },
    "GET /threads/7/entries?from=151&to=250": { last: 300, entries: entries(151, 250) },
  };
  const { host, core, push, values, read } = await ui(answers);
  core.receive(1, { kind: "subscribe", id: 1, subscribe: thread7 });
  await read();
  await read();
  assert.deepEqual(windowOf(values), [151, 250, false]);
  // Said meanwhile, past the window: it waits (kept for when the window comes down to it).
  push("thread", { id: 7, entries: [entry(301, "m301")] });
  await read();
  assert.deepEqual(windowOf(values), [151, 250, false]);
  // Down: the page after, from the device (brought in by the sync, not asked again); then what waited, and the
  // window is at its end, as many gone at its start.
  assert.equal(await run(core.inner.stationTopics.newer(ST, 7)), true);
  await read();
  assert.deepEqual(windowOf(values), [151, 300, false]);
  assert.equal(await run(core.inner.stationTopics.newer(ST, 7)), false);
  await read();
  assert.deepEqual(windowOf(values), [152, 301, true]);
  assert.equal(page(values).caught, 301);
  // Up: the page before comes in, and as many go at the other end.
  answers["GET /threads/7/entries?before=152&limit=50"] = { last: 301, entries: entries(102, 151) };
  assert.equal(await run(core.inner.stationTopics.older(ST, 7)), true);
  await read();
  assert.deepEqual(windowOf(values), [102, 251, false]);
  assert.equal(nums(values).length, 150);
  // To the end: its latest page in place of the window, from the device.
  const asked = host.requests.length;
  await run(core.inner.stationTopics.latest(ST, 7));
  await read();
  assert.deepEqual(windowOf(values), [252, 301, true]);
  assert.deepEqual(entryReads(host, asked), []);
  // At its end, what is said joins it.
  push("thread", { id: 7, entries: [entry(302, "m302")] });
  await read();
  assert.equal(windowOf(values)[1], 302);
  core.close();
});

test("a_chat_opens_from_the_device_when_what_is_kept_is_current_and_else_waits_to_be_whole", async () => {
  const answers: J = {
    ...base(),
    "GET /threads": [threadView(7, 300)],
    "GET /threads/7/entries?limit=50": { last: 300, entries: entries(251, 300) },
  };
  const s = await ui(answers);
  // Opened again, nothing new: from the device alone.
  let asked = s.host.requests.length;
  let again = await reopen(s);
  again.core.receive(again.ui, { kind: "subscribe", id: 1, subscribe: thread7 });
  await again.read();
  assert.deepEqual(windowOf(again.values), [251, 300, true]);
  assert.ok(entryReads(s.host, asked).every((p) => !p.includes("limit=50")), JSON.stringify(entryReads(s.host, asked)));
  // Opened again with 20 new (read): what came after is read; the first value is whole.
  answers["GET /threads"] = [threadView(7, 320)];
  answers["GET /threads/7/entries?after=300&limit=50"] = { last: 320, entries: entries(301, 320) };
  asked = s.host.requests.length;
  again = await reopen({ host: s.host, core: again.core });
  again.core.receive(again.ui, { kind: "subscribe", id: 1, subscribe: thread7 });
  await again.read();
  assert.deepEqual(windowOf(again.values), [271, 320, true]);
  assert.equal(page(again.values).caught, 320, "read, not said");
  // Left short of its end and opened again: there.
  again.core.inner.stationTopics.place(ST, 7, 120, null);
  again.core.receive(again.ui, { kind: "unsubscribe", id: 1, unsubscribe: true });
  await s.host.time.pass(EVICT_AFTER_MS + 500, 500);
  answers["GET /threads/7/entries?from=70&to=169"] = { last: 320, entries: entries(70, 169) };
  again.core.receive(again.ui, { kind: "subscribe", id: 2, subscribe: thread7 });
  await again.read();
  await again.read();
  assert.deepEqual(windowOf(again.values, 2), [70, 169, false]);
  again.core.close();
});

test("where_a_chat_was_left_is_kept_on_the_device_for_a_core_started_anew", async () => {
  const answers: J = {
    ...base(),
    "GET /threads": [threadView(7, 300)],
    "GET /threads/7/entries?limit=50": { last: 300, entries: entries(251, 300) },
  };
  const s = await ui(answers);
  s.core.receive(s.ui, { kind: "subscribe", id: 1, subscribe: thread7 });
  await s.read();
  // Left 180 down: the core goes (the page reloaded) before the chat is opened again.
  s.core.inner.stationTopics.place(ST, 7, 180, -36.5);
  await s.host.settle();
  answers["GET /threads/7/entries?from=130&to=229"] = { last: 300, entries: entries(130, 229) };
  let again = await reopen(s);
  again.core.receive(again.ui, { kind: "subscribe", id: 1, subscribe: thread7 });
  await again.read();
  await again.read();
  assert.deepEqual(windowOf(again.values), [130, 229, false]);
  assert.deepEqual([page(again.values).at, page(again.values).atOffset], [180, -36.5]);
  // Left at its end: the next core opens it there.
  again.core.inner.stationTopics.place(ST, 7, null, null);
  await s.host.settle();
  again = await reopen({ host: s.host, core: again.core });
  again.core.receive(again.ui, { kind: "subscribe", id: 1, subscribe: thread7 });
  await again.read();
  assert.equal(windowOf(again.values)[2], true);
  assert.equal(page(again.values).at, undefined);
  again.core.close();
});

test("a_chat_not_open_keeps_up_on_the_device", async () => {
  const answers: J = {
    ...base(),
    "GET /threads": [threadView(7, 300)],
    "GET /threads/7/entries?limit=50": { last: 300, entries: entries(251, 300) },
  };
  const { host, core, push, values, read } = await ui(answers);
  // Nobody looking; what is said meanwhile carries on what is kept. Past a gap, what came after what is kept is read
  // then, so it stays whole.
  answers["GET /threads/7/entries?from=302&to=302"] = { last: 303, entries: [entry(302, "m302")] };
  push("thread", { id: 7, entries: [entry(301, "m301")] });
  push("thread", { id: 7, entries: [entry(303, "m303")] });
  await host.settle();
  await host.settle();
  assert.equal(gets(host, "/admin/api/threads/7/entries?from=302&to=302"), 1, "asked only for the gap");
  // Opened: whole from the device, asking nothing.
  const asked = host.requests.length;
  core.receive(1, { kind: "subscribe", id: 1, subscribe: thread7 });
  await read();
  assert.equal(texts(values).at(-1), "m303");
  assert.deepEqual(nums(values).slice(-3), [301, 302, 303]);
  assert.deepEqual(entryReads(host, asked), []);
  assert.equal(page(values).caught, 303);
  core.close();
});

test("a_removed_thread_and_a_removed_sessions_transcript_are_forgotten", async () => {
  const { host, core, push } = await started({ ...base(), "GET /threads/7/entries?limit=50": { last: 2, entries: entries(1, 2) } });
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "live", station: ST, key: "k1" });
  await host.settle();
  await host.settle();
  push("live", { key: "k1", type: "timeline", start: 0, entries: ["a"], usage: {} });
  await host.settle();
  await run(core.inner.data.written);
  const keys = (table: string) => host.rows(dbName("s1"), `SELECT * FROM ${table} WHERE station = 'ws/st'`);
  assert.ok(keys("entry").length > 0 && keys("transcript").length > 0);
  push("thread-removed", { id: 7 });
  push("session-removed", { key: "k1" });
  await host.settle();
  await run(core.inner.data.written);
  assert.deepEqual([keys("entry"), keys("transcript")], [[], []]);
  core.close();
});

test("chat_rows_come_from_the_station_and_follow_what_is_read_and_written", async () => {
  const row = (session: string, thread: number | null, last: number, unread: boolean, at = 1) => ({ session, thread, title: session, lastActiveAt: at, last: last > 0 ? { seq: last, text: "…" } : null, unread });
  const answers: J = { ...base(), ...chatsOf([row("k1", 7, 12, true, 2), row("k", null, 0, false, 1)]), "PUT /threads/7/read": { n: 12 } };
  const { host, core, push, streams } = await started(answers);
  await host.settle();
  assert.deepEqual(streams.filter((s) => !s.closed).map((s) => s.path), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&spare=1"]);
  const rows = () => core.inner.data.get({ topic: "chatRows", station: ST }) as J[];
  const ids = () => rows().map((r) => r.id);
  assert.deepEqual(ids(), ["k1", "k"]);
  // Read short of the last message: still unread; up to it: read, at once.
  push("read", { viewer: "a@x.com", thread: 7, n: 11 });
  await host.settle();
  assert.equal(rows()[0].unread, true);
  await run(core.inner.stations.read(ST, 7, 12, null));
  assert.equal(rows()[0].unread, false);
  // A new chat is written: the rows are current when the write answers.
  answers["POST /threads"] = { ...threadView(9, 0), sessions: [{ thread: 9, session: "k1", connect: "ember", joinedAt: 2 }] };
  await run(core.inner.stations.perform(op("chat.forSession", { session: "k1" }), null));
  assert.ok((core.inner.data.get({ topic: "threads", station: ST }) as J[]).some((t) => t.id === 9));
  // So is saying who one is on Slack: what the station keeps beside the chats read again.
  answers["PUT /me/slack/U7"] = { ...overview, slackUsers: ["U7"] };
  const before = gets(host, "/admin/api/chats?marks=1&own=1");
  await run(core.inner.stations.perform(op("slack.identity", { user: "U7", bound: true }), null));
  assert.equal(gets(host, "/admin/api/chats?marks=1&own=1"), before + 1);
  core.close();
});

test("a_read_is_held_on_the_device_as_it_is_asked_not_once_the_station_answers", async () => {
  // A message come into a chat looked at was the list's unread, and its workspace's, for a round trip to the station:
  // marked, and unmarked as the station answered (2026-11-08).
  const row = (last: number, unread: boolean) => ({ thread: 7, session: "k1", title: "7", lastActiveAt: 1, last: { seq: last, text: "…" }, unread });
  const { host, core } = await started({ ...base(), ...chatsOf([row(13, true)]) });
  await host.settle();
  const rows = () => core.inner.data.get({ topic: "chatRows", station: ST }) as J[];
  assert.equal(rows()[0].unread, true);
  // the station slow to answer
  stationLater(host, (req) => (req.method === "PUT" && req.url.endsWith("/threads/7/read") ? new Promise(() => {}) : undefined));
  core.inner.runner.fork(Effect.ignore(core.inner.stations.read(ST, 7, 13, null)));
  await host.settle();
  const puts = () => host.requests.filter((r) => r.method === "PUT" && r.url.endsWith("/threads/7/read")).length;
  assert.equal(puts(), 1);
  assert.equal(rows()[0].unread, false);
  // one the station did not take is asked again, though it is held read here
  stationLater(host, (req) => (req.method === "PUT" && req.url.endsWith("/threads/7/read") ? Promise.reject(new HostError("连不上")) : undefined));
  const failed = await run(Effect.result(core.inner.stations.read(ST, 7, 14, null)));
  assert.equal(failed._tag, "Failure");
  assert.equal(puts(), 2);
  stationLater(host, () => undefined);
  await run(Effect.ignore(core.inner.stations.read(ST, 7, 14, null)));
  assert.equal(puts(), 3);
  core.close();
});

test("a_message_read_in_a_chat_looked_at_is_read_on_the_list_at_once_not_after_its_stations_answer", async () => {
  // Words sent and answered at once: the answer came while the list was still taking the words sent (its end not in
  // view), was the list's and the workspace's unread, and was read on them only once the station took the read, a
  // round trip later (2026-11-08).
  const marks = { card: {}, need: {}, answered: {}, suggested: [], verdicts: {}, reviews: false, kept: [], hidden: [], pins: {}, openers: {}, opened: {}, shares: {}, clientKeys: {}, teams: {}, selves: [], dismissed: [], reads: { 7: 3 } };
  const shared = (seq: number, text: string) => ({
    id: "k1", session: "k1", thread: 7, title: "", agents: [{ key: "k1", runtime: "claude" }],
    last: { seq, authorKind: "agent", author: "k1", authorName: "bot", text, createdAt: seq },
    unread: false, mine: false, lastActiveAt: seq, connect: null, origin: null, creator: null, people: [],
    ws: null, named: { thread: { surface: "ember", title: "部署" }, firstText: null, channelName: null },
    mineOf: [{ id: "a@x.com", email: "a@x.com", via: "cloud" }],
    said: { n: seq, authorKind: "agent", author: "k1", other: seq }, pinned: null,
  });
  const { host, core, push, values, read } = await ui({ ...base(), "GET /chats?marks=1": marks, "GET /chats?shared=1": [shared(3, "…")], "GET /chats": [], "GET /sessions": [{ ...session("k1"), creator: { id: "a@x.com", name: "A", email: "a@x.com", via: "cloud" } }] });
  // the station slow to take the read
  stationLater(host, (req) => (req.method === "PUT" && req.url.endsWith("/threads/7/read") ? new Promise(() => {}) : undefined));
  subscribe(core, 1, 1, { topic: "chat", station: ST, thread: 7 });
  subscribe(core, 1, 2, { topic: "chats", scope: "ws" });
  call(core, 1, 3, "client.focus", { visible: true, focused: true, chat: { station: ST, thread: 7, end: false } });
  await read();
  const unread = () => (v(values, 2).days as J[]).flatMap((d) => d.items).find((i: J) => i.thread === 7)?.unread;
  push("thread", { id: 7, entries: [{ ...entry(4, "来了"), authorKind: "agent", author: "k1", authorName: "bot" }] });
  push("chat-shared", shared(4, "来了"));
  await read();
  assert.equal(unread(), true);
  // its end in view: read, on the list too, while the station has not answered
  call(core, 1, 4, "client.focus", { chat: { station: ST, thread: 7, end: true } });
  // (the chat made again, its read held, the list made again: an emission's window each)
  await read();
  await read();
  assert.equal(host.requests.filter((r) => r.method === "PUT" && r.url.endsWith("/threads/7/read")).length, 1);
  assert.equal(unread(), false);
  core.close();
});

test("a_session_topic_follows_its_threads", async () => {
  const members = (id: number, keys: string[]) => keys.map((session) => ({ thread: id, session }));
  const answers: J = {
    ...base(),
    "GET /sessions/k1": { session: summary("k1", 0), threads: [{ ...threadView(7, 12, 0, 1) }], turns: [] },
    "GET /threads/9": { ...threadView(9, 30, 0, 1), sessions: members(9, ["k1", "j"]) },
  };
  const { host, core, push } = await started(answers);
  await host.settle();
  push("thread", { id: 9, entries: [] });
  push("read", { viewer: "a@x.com", thread: 7, n: 12 });
  await coalesce(host);
  const detail = () => sessionOf(core, "k1");
  assert.deepEqual(detail().threads.map((t: J) => t.id), [9, 7]);
  assert.equal(detail().threads[1].unread, 0);
  // The session left thread 9.
  answers["GET /threads/9"] = { ...threadView(9, 30, 0, 1), sessions: members(9, ["j"]) };
  push("thread", { id: 9, entries: [] });
  await coalesce(host);
  assert.equal(detail().threads.length, 1);
  core.close();
});

test("a_thread_pages_back_and_catches_up", async () => {
  const answers: J = {
    ...base(),
    "GET /threads": [threadView(7, 4)],
    "GET /threads/7/entries?limit=50": { last: 4, entries: [entry(3, "c"), entry(4, "d")] },
    "GET /threads/7/entries?from=1&to=2": { last: 4, entries: [entry(1, "a"), entry(2, "b")] },
  };
  const { host, core, values, read, end } = await ui(answers);
  core.receive(1, { kind: "subscribe", id: 1, subscribe: thread7 });
  core.receive(1, { kind: "subscribe", id: 2, subscribe: { topic: "link", station: ST } });
  await read();
  // The whole thread came onto the device, nobody asking: its window has it all, nothing older.
  assert.deepEqual(texts(values), ["a", "b", "c", "d"]);
  assert.equal(await run(core.inner.stationTopics.older(ST, 7)), false);
  assert.equal(page(values).caught, 4);
  assert.equal(host.requests.filter((r) => r.url.includes("/entries?before=")).length, 0);
  // The stream was down: what came after the last entry is read, and the pages stay.
  answers["GET /threads"] = [threadView(7, 5)];
  answers["GET /threads/7/entries?after=4&limit=50"] = { last: 5, entries: [entry(5, "e")] };
  end();
  await read();
  assert.equal(v(values, 2).state, "reconnecting");
  await host.time.pass(RECONNECT_MS + 50, 50);
  await read();
  assert.equal(v(values, 2).state, "online");
  assert.deepEqual(texts(values), ["a", "b", "c", "d", "e"]);
  assert.equal(page(values).caught, 5, "what was missed while the stream was down is caught up on");
  assert.equal(gets(host, "/admin/api/threads/7/entries?limit=50"), 1);
  core.close();
});

test("posts_into_a_thread_answering_as_the_station_takes_it_its_entry_coming_as_any_does", async () => {
  const answers: J = {
    ...base(),
    "GET /threads": [threadView(7, 12)],
    "GET /threads/7/entries?limit=50": { last: 12, entries: [entry(12, "d")] },
    "POST /threads/7/messages": { n: 13 },
    "GET /threads/7/entries?after=12&limit=50": { last: 13, entries: [entry(13, "你好")] },
    "PUT /threads/7/read": { viewer: "a@x.com", thread: 7, n: 13 },
  };
  const { host, core, values, read, push } = await ui(answers);
  core.receive(1, { kind: "subscribe", id: 1, subscribe: thread7 });
  await read();
  const entryReads = (from: number) => host.requests.slice(from).filter((r) => r.url.includes("/threads/7/entries")).length;
  // Sent once the station takes it: nothing of the thread is read for it.
  let from = host.requests.length;
  assert.equal(await run(core.inner.stations.post(ST, 7, { text: "你好" }, null)), 13);
  assert.equal(entryReads(from), 0);
  // Its stream not telling it, its entry is read once the burst is over.
  await host.time.pass(EVENTS_COALESCE_MS + 50, 50);
  await read();
  assert.deepEqual(texts(values), ["d", "你好"]);
  assert.equal(entryReads(from), 1);
  // Reading: sent once, not again for less.
  await run(core.inner.stations.read(ST, 7, 13, null));
  await run(core.inner.stations.read(ST, 7, 12, null));
  const puts = host.requests.filter((r) => r.method === "PUT" && r.url.endsWith("/threads/7/read"));
  assert.equal(puts.length, 1);
  assert.equal(text(puts[0].body), '{"n":13}');
  assert.equal(threadsOf(core)[0].unread, 0);
  // Told by its stream (as it mostly is): not read at all.
  answers["POST /threads/7/messages"] = { n: 14 };
  from = host.requests.length;
  assert.equal(await run(core.inner.stations.post(ST, 7, { text: "再一条" }, null)), 14);
  push("thread", { id: 7, entries: [entry(14, "再一条")] });
  await host.time.pass(EVENTS_COALESCE_MS + 50, 50);
  await read();
  assert.deepEqual(texts(values), ["d", "你好", "再一条"]);
  assert.equal(entryReads(from), 0);
  core.close();
});

test("events_reconnect_report_the_link_and_read_everything_once", async () => {
  const { host, core, gate, end, streams } = await started();
  const ui = core.connect();
  const values = new Map();
  subscribe(core, ui, 1, { topic: "link", station: ST });
  const read = async () => {
    await host.settle();
    apply(host, values);
  };
  await read();
  assert.equal(linkOf(values, 1), "online");
  gate.stream = "fail";
  end();
  await read();
  // It was up and dropped: coming back, for a few tries.
  assert.equal(linkOf(values, 1), "reconnecting");
  await host.time.pass(RECONNECT_MS + 50, 50);
  await read();
  assert.deepEqual(v(values, 1), { state: "reconnecting", message: "网络连接失败（10月6日 09:00:02）" });
  gate.stream = 403;
  await host.time.pass(RECONNECT_MS + 50, 50);
  await read();
  assert.deepEqual(v(values, 1), { state: "error", message: "没有权限" });
  const s = gets(host, "/admin/api/sessions");
  gate.stream = "open";
  // Tries come less often as they miss: twice the wait by now.
  await host.time.pass(RECONNECT_MS + 50, 50);
  await read();
  assert.equal(linkOf(values, 1), "error");
  await host.time.pass(RECONNECT_MS, 50);
  await read();
  assert.equal(linkOf(values, 1), "online");
  assert.equal(gets(host, "/admin/api/sessions"), s + 1, "a reconnect reads the station once");
  // Deliberately otherwise (rule 6): nothing shown, the stream stays open (the sync keeps the station current).
  core.receive(ui, { kind: "unsubscribe", id: 1, unsubscribe: true });
  await host.time.pass(EVICT_AFTER_MS + 500, 500);
  assert.equal(streams.filter((x) => !x.closed).length, 1);
  core.close();
});

/// 2026-10-18: a phone on its station's LAN showed 正在重连 every minute or so, as its requests moved between the LAN and
/// a relay and its stream opened again on the new way. A stream that ends while another way to the station is up opens
/// again at once, the station shown as reached all along; with none up, it is coming back as before.
test("a_stream_gone_while_another_way_is_up_opens_again_with_the_station_still_reached", async () => {
  class Ways extends HostWire {
    up = true;
    standing() {
      return this.up;
    }
  }
  const made: Ways[] = [];
  const { host, core, end, streams } = await started(base(), 0, (h) => {
    const w = new Ways(h);
    made.push(w);
    return w;
  });
  const ui = core.connect();
  const values = new Map();
  const seen: unknown[] = [];
  subscribe(core, ui, 1, { topic: "link", station: ST });
  const read = async () => {
    await host.settle();
    apply(host, values);
    seen.push(linkOf(values, 1));
  };
  await read();
  assert.equal(linkOf(values, 1), "online");
  await host.time.pass(RECONNECT_MS + 50, 50);
  const opened = streams.length;
  end();
  await read();
  // Open again on the other way at once, nothing waited out, never shown as coming back.
  assert.equal(streams.length, opened + 1);
  assert.equal(streams.filter((x) => !x.closed).length, 1);
  assert.deepEqual([...new Set(seen)], ["online"]);
  // One that ends as soon as it opens, after another that did not hold either (STREAM_HELD_MS), waits out twice
  // RECONNECT_MS, the station still reached.
  end();
  await read();
  assert.equal(streams.length, opened + 1);
  assert.equal(linkOf(values, 1), "online");
  await host.time.pass(2 * RECONNECT_MS + 50, 50);
  await read();
  assert.equal(streams.length, opened + 2);
  assert.deepEqual([...new Set(seen)], ["online"]);
  // No way up: coming back.
  await host.time.pass(RECONNECT_MS + 50, 50);
  for (const w of made) w.up = false;
  end();
  await read();
  assert.equal(linkOf(values, 1), "reconnecting");
  await host.time.pass(4 * RECONNECT_MS + 50, 50);
  await read();
  assert.equal(linkOf(values, 1), "online");
  core.close();
});

const liveK = { topic: "live", station: ST, key: "k1" };
/// Its history page: the transcript kept whole from what is held while shown (an agent's card asks its latest page alone).
const historyK = { topic: "history", station: ST, key: "k1" };
/// The live topic's value as the core makes it (before the protocol's shapes: these items are only markers).
const liveOf = (core: J) => topicOf(core, liveK).ok;
const streamPaths = (host: FakeHost) => host.requests.filter((r) => r.url.includes("/admin/api/events")).map((r) => r.url.replace("https://stillfail.test/admin/api", ""));

test("live_holds_the_transcript_and_its_usage", async () => {
  const s = await ui(base());
  const { host, core, values, read } = s;
  core.receive(1, { kind: "subscribe", id: 1, subscribe: liveK });
  await read();
  await read();
  const push = (m: J) => s.push("live", { key: "k1", ...m });
  push({ type: "timeline", start: 0, entries: ["a", "b"], usage: { modelCalls: 1, model: "claude-opus" } });
  push({ type: "steps", steps: [], phase: null });
  await read();
  assert.deepEqual([liveOf(core).loaded, liveOf(core).timeline, liveOf(core).usage.model], [true, ["a", "b"], "claude-opus"]);
  push({ type: "timeline", start: 2, entries: ["c"], usage: { modelCalls: 2 } });
  await read();
  assert.deepEqual(liveOf(core).timeline, ["a", "b", "c"]);
  assert.equal(liveOf(core).usage.modelCalls, 2);
  // Overlap: replaced from `start`.
  push({ type: "timeline", start: 1, entries: ["B", "c", "d"], usage: {} });
  await read();
  assert.deepEqual(liveOf(core).timeline, ["a", "B", "c", "d"]);
  // Started anew: the kept transcript at once, and only what came after it is asked for.
  let again = await reopen(s);
  const asked = streamPaths(host).length;
  again.core.receive(again.ui, { kind: "subscribe", id: 1, subscribe: liveK });
  await again.read();
  await again.read();
  assert.deepEqual(liveOf(again.core).timeline, ["a", "B", "c", "d"]);
  // Written anew and shorter: what is kept is cut there too.
  s.push("live", { key: "k1", type: "timeline", start: 1, entries: [], usage: {} });
  await again.read();
  assert.deepEqual(liveOf(again.core).timeline, ["a"]);
  again = await reopen({ host, core: again.core });
  again.core.receive(again.ui, { kind: "subscribe", id: 1, subscribe: liveK });
  await again.read();
  await again.read();
  assert.deepEqual(liveOf(again.core).timeline, ["a"]);
  // Past what is here (the station sent only its latest page): the timeline starts there.
  s.push("live", { key: "k1", type: "timeline", start: 9, entries: ["z"], usage: {} });
  await again.read();
  assert.deepEqual([liveOf(again.core).first, liveOf(again.core).timeline], [9, ["z"]]);
  again = await reopen({ host, core: again.core });
  again.core.receive(again.ui, { kind: "subscribe", id: 1, subscribe: liveK });
  await again.read();
  await again.read();
  assert.deepEqual([liveOf(again.core).first, liveOf(again.core).timeline], [9, ["z"]]);
  again.core.close();
});

test("a_transcript_shows_its_latest_page_and_the_ones_before_as_asked", async () => {
  const items = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `e${from + i}`);
  const answers: J = base();
  const s = await ui(answers);
  const { host, core, values, read } = s;
  core.receive(1, { kind: "subscribe", id: 1, subscribe: liveK });
  await read();
  await read();
  s.push("live", { key: "k1", type: "timeline", start: 300, entries: items(300, 499), usage: {} });
  await read();
  assert.equal(liveOf(core).first, 300);
  // From the station, and kept.
  answers["GET /sessions/k1/timeline?before=300&limit=200&brief=1"] = { start: 100, entries: items(100, 299) };
  assert.equal(await run(core.inner.stationTopics.historyOlder(ST, "k1")), true);
  await read();
  assert.deepEqual([liveOf(core).first, liveOf(core).timeline.length, liveOf(core).timeline[0]], [100, 400, "e100"]);
  answers["GET /sessions/k1/timeline?before=100&limit=200&brief=1"] = { start: 0, entries: items(0, 99) };
  assert.equal(await run(core.inner.stationTopics.historyOlder(ST, "k1")), false);
  await read();
  assert.equal(liveOf(core).first, 0);
  assert.equal(await run(core.inner.stationTopics.historyOlder(ST, "k1")), false);
  // Opened again: the latest page from the device, the one before it from the device too.
  const again = await reopen(s);
  const asked = host.requests.length;
  again.core.receive(again.ui, { kind: "subscribe", id: 1, subscribe: liveK });
  await again.read();
  await again.read();
  assert.deepEqual([liveOf(again.core).first, liveOf(again.core).timeline[0]], [300, "e300"]);
  assert.equal(await run(again.core.inner.stationTopics.historyOlder(ST, "k1")), true);
  await again.read();
  assert.equal(liveOf(again.core).first, 100);
  assert.ok(!host.requests.slice(asked).some((r) => r.url.includes("/timeline")));
  again.core.close();
});

test("an_agents_history_shown_brings_its_latest_page_and_loads_older_pages_on_demand", async () => {
  const items = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `e${from + i}`);
  const answers: J = base();
  answers["GET /sessions/k1/timeline?before=1000000000000000&limit=200&brief=1"] = { start: 300, entries: items(300, 499), end: 500 };
  answers["GET /sessions/k1/timeline?before=300&limit=200&brief=1"] = { start: 100, entries: items(100, 299), end: 500 };
  answers["GET /sessions/k1/timeline?before=100&limit=200&brief=1"] = { start: 0, entries: items(0, 99), end: 500 };
  const s = await ui(answers);
  const { host, core, read } = s;
  const older = () => host.requests.filter((r) => /timeline\?before=(300|100)&/.test(r.url)).length;
  const latest = () => host.requests.filter((r) => r.url.includes("/timeline?before=1000000000000000&")).length;
  // Its chat opened (an agent never in Slack): its history is not read for it.
  core.receive(s.ui, { kind: "subscribe", id: 9, subscribe: thread7 });
  await read();
  assert.deepEqual([latest(), older()], [0, 0]);
  // Its card (its last steps): its latest page, nothing before it.
  core.receive(s.ui, { kind: "subscribe", id: 10, subscribe: { topic: "agentCard", station: ST, key: "k1" } });
  for (let i = 0; i < 3; i++) await read();
  assert.deepEqual([latest(), older()], [1, 0]);
  core.receive(s.ui, { kind: "unsubscribe", id: 10, unsubscribe: true });
  await read();
  // Its history shown: only its latest page is held; older pages are not automatically backfilled.
  core.receive(s.ui, { kind: "subscribe", id: 11, subscribe: { topic: "history", station: ST, key: "k1" } });
  for (let i = 0; i < 3; i++) await read();
  assert.equal(older(), 0);
  assert.deepEqual([core.inner.data.logSpan("transcript", ST, "k1")?.min, core.inner.data.logCount("transcript", ST, "k1", 0, 499)], [300, 200]);
  // Older pages load one at a time on demand via `history.older`.
  core.receive(s.ui, { kind: "call", id: 12, call: "history.older", params: { station: ST, key: "k1" } });
  for (let i = 0; i < 3; i++) await read();
  assert.equal(older(), 1);
  assert.deepEqual([core.inner.data.logSpan("transcript", ST, "k1")?.min, core.inner.data.logCount("transcript", ST, "k1", 0, 499)], [100, 400]);
  core.receive(s.ui, { kind: "call", id: 13, call: "history.older", params: { station: ST, key: "k1" } });
  for (let i = 0; i < 3; i++) await read();
  assert.equal(older(), 2);
  assert.deepEqual([core.inner.data.logSpan("transcript", ST, "k1")?.min, core.inner.data.logCount("transcript", ST, "k1", 0, 499)], [0, 500]);
  core.close();
});

test("identical_chat_shared_events_skip_db_writes_and_chats_deltas", async () => {
  const initial: J = base();
  const row = { ...initial["GET /chats?shared=1"][0] };
  const answers: J = { ...initial, "GET /chats?shared=1": [row] };
  const s = await ui(answers);
  const { host, core, push, read } = s;
  push("made", { rows: true, marks: true, shared: true });
  core.receive(s.ui, { kind: "subscribe", id: 1, subscribe: { topic: "chats", scope: "ws" } });
  await coalesce(host);
  await read();
  await read();
  // Drain baseline emissions and wait for initial SQL writes to commit before instrumenting.
  await host.time.pass(100);
  await read();
  const sqlWrites: string[] = [];
  for (const sql of host.sqls.values()) {
    const orig = sql.run.bind(sql);
    sql.run = (q: string, params?: readonly any[]) => {
      if (/^(INSERT|UPDATE|DELETE)/.test(q) && !q.includes("workspace_pref")) sqlWrites.push(q);
      return orig(q, params);
    };
  }
  push("chat-shared", JSON.parse(JSON.stringify(row)));
  push("chat-shared", JSON.parse(JSON.stringify(row)));
  await coalesce(host);
  await host.settle();
  const identicalEmitted = host.takeEmitted().filter(([, m]) => (m as J).id === 1);
  assert.deepEqual(sqlWrites, [], "identical chat-shared should perform 0 chat/row sql.run writes");
  assert.equal(identicalEmitted.length, 0, "identical chat-shared should emit 0 chats deltas");
  // A genuinely changed chat-shared still writes and notifies.
  push("chat-shared", {
    ...row,
    title: "changed",
    named: { ...row.named, thread: { surface: "ember", title: "changed" } },
    lastActiveAt: (row.lastActiveAt ?? 0) + 1000,
  });
  await coalesce(host);
  await host.settle();
  const changedEmitted = host.takeEmitted().filter(([, m]) => (m as J).id === 1);
  assert.ok(sqlWrites.length > 0, "changed chat-shared must write to SQLite");
  assert.ok(changedEmitted.length > 0, "changed chat-shared must emit a chats update");
  core.close();
});

test("a_history_opened_while_its_station_is_away_is_read_as_its_stream_goes_on", async () => {
  // A station that follows the sessions at work itself, its stream going on from where it was (an update of the station,
  // a phone waking): a history opened meanwhile, of a session at rest the device holds nothing of, is read then.
  const answers: J = base();
  const timeline = "GET /sessions/k1/timeline?before=1000000000000000&limit=200&brief=1";
  delete answers[timeline];
  const s = await ui(answers, (st) => ((st.gate.follows = true), (st.gate.resumes = true), (st.gate.marks = true)));
  const { host, core, read, gate } = s;
  await read();
  gate.stream = "fail";
  s.end();
  await host.time.pass(50, 10);
  // Its read fails while the station is away (as one over a link that is gone does).
  answers[timeline] = status(502, { error: "away" });
  core.receive(s.ui, { kind: "subscribe", id: 1, subscribe: liveK });
  await read();
  assert.deepEqual([liveOf(core).offline, liveOf(core).timeline], [true, []]);
  answers[timeline] = { start: 0, entries: ["a", "b"], end: 2 };
  gate.stream = "open";
  await host.time.pass(RECONNECT_MAX_MS + 50, 50);
  await read();
  await read();
  assert.deepEqual([liveOf(core).loaded, liveOf(core).timeline], [true, ["a", "b"]]);
  core.close();
});

test("an_agent_at_rest_says_what_it_used_and_what_can_be_done_to_its_context_as_its_summary_says_now", async () => {
  const answers: J = base();
  const used = { modelCalls: 4, inputTokens: 1000, cachedTokens: 900, outputTokens: 20, model: "claude-opus-5-5", contextTokens: 300, contextWindow: null, cost: 1.5, unpricedCalls: 0 };
  const ended = { id: "t1", kind: "input", startedAt: 1, endedAt: 2, outcome: "completed" };
  const rested = { ...session("k1", 1), runtimeSessionId: "r", lastTurn: ended };
  // Its detail as a station said it before either was said; its list as the station says it now.
  answers["GET /sessions/k1"] = { session: rested, threads: [], turns: [ended], jobs: [] };
  answers["GET /sessions"] = [{ ...rested, contextActions: ["compact", "clear"], usage: used }];
  // A station that follows the sessions at work itself: one at rest is named on no stream, which says nothing of it.
  const s = await ui(answers, (st) => (st.gate.follows = true));
  const { core, values, read } = s;
  core.receive(s.ui, { kind: "subscribe", id: 1, subscribe: { topic: "agentCard", station: ST, key: "k1" } });
  core.receive(s.ui, { kind: "subscribe", id: 2, subscribe: { topic: "history", station: ST, key: "k1" } });
  await read();
  await read();
  const card = v(values, 1) as J;
  assert.deepEqual([card.cost, card.cache.text, card.context.text], ["$1.50", "90%", "300"]);
  assert.equal((v(values, 2) as J).usage[0].value, "4 次");
  const agent = core.inner.views.agent(ST, "k1");
  assert.deepEqual([agent.session.canCompact, agent.session.canClear], [true, true]);
  core.close();
});

test("an_agents_card_says_what_it_has_going_in_the_background_and_its_checklist_as_its_station_tells_them", async () => {
  const s = await ui(base());
  const { host, core, values, read } = s;
  core.receive(s.ui, { kind: "subscribe", id: 1, subscribe: { topic: "agentCard", station: ST, key: "k1" } });
  await read();
  await read();
  const card = () => v(values, 1) as J;
  // A station from before says neither: nothing.
  assert.deepEqual([card().tasks, card().plan, card().planText, card().workLine], [[], [], undefined, undefined]);
  const now = host.nowMs();
  const task = (id: string, kind: string, description: string, elapsedMs: number) => ({ id, kind, description, startedAt: 1, elapsedMs });
  const plan = [["Read", "completed"], ["Fix", "in_progress"], ["Test", "pending"], ["Docs", "pending"], ["Ship", "pending"]].map(([text, status]) => ({ text, status }));
  s.push("live", { key: "k1", type: "work", tasks: [task("a1", "agent", "Survey the gaps\nmore", 90_000), task("b1", "command", "", 5_000), task("b2", "command", "watch CI", 1), task("b3", "command", "lint", 1)], plan });
  await read();
  await read();
  const c = card();
  // Each task by what it is (its description's first line, else its kind), since when on this device's clock.
  assert.deepEqual(c.tasks.slice(0, 2).map((t: J) => [t.id, t.kind, t.text, t.kindText]), [["a1", "agent", "Survey the gaps", "子代理"], ["b1", "command", "命令", "命令"]]);
  assert.ok(Math.abs(c.tasks[0].since - (now - 90_000)) < 1000);
  // Its checklist whole and how much is done; all of it in one line, with the item under way.
  assert.equal(c.plan.length, 5);
  assert.equal(c.planText, "已完成 1/5");
  assert.equal(c.workLine, "后台 4 · 清单 1/5：Fix");
  assert.deepEqual([c.workMark, c.workMarkShort, c.workMarkCount], ["后台 4 · 1/5", "4 · 1/5", "4"]);
  // Said again whole: what ended is gone; a turn ending (clear) leaves them be.
  s.push("live", { key: "k1", type: "work", tasks: [task("b2", "command", "watch CI", 1)], plan: plan.map((p) => ({ ...p, status: "completed" })) });
  s.push("live", { key: "k1", type: "clear" });
  await read();
  await read();
  assert.deepEqual([card().tasks.map((t: J) => t.id), card().planText, card().workLine], [["b2"], "已完成 5/5", "后台 1 · 清单 5/5"]);
  assert.equal(card().workMark, "后台 1 · 5/5");
  // Only a checklist: its part alone; neither: no line.
  s.push("live", { key: "k1", type: "work", tasks: [], plan });
  await read();
  await read();
  assert.equal(card().workLine, "清单 1/5：Fix");
  assert.deepEqual([card().workMark, card().workMarkCount], ["清单 1/5", "1/5"]);
  s.push("live", { key: "k1", type: "work", tasks: [task("b2", "command", "watch CI", 1)], plan: [] });
  await read();
  await read();
  assert.deepEqual([card().workLine, card().workMark], ["后台 1", "后台 1"]);
  s.push("live", { key: "k1", type: "work", tasks: [], plan: [] });
  await read();
  await read();
  assert.deepEqual([card().workLine, card().workMark], [undefined, undefined]);
  core.close();
});

test("a_history_step_in_brief_is_read_whole_as_it_is_opened_and_shown_so", async () => {
  const answers: J = base();
  const s = await ui(answers);
  const { core, values, read } = s;
  core.receive(1, { kind: "subscribe", id: 1, subscribe: { topic: "history", station: ST, key: "k1" } });
  await read();
  await read();
  // In brief, as the station pushes it: the call by what says what it does, the result without what it gave. (After
  // the agent's words: a page's first calls with none before them go on a group begun on the page before, and wait for it.)
  const call = { at: "2026-10-08T00:00:00Z", kind: "tool_call", text: JSON.stringify({ command: "pnpm test", description: "Run the tests" }), tool: "Bash", callId: "c" };
  s.push("live", { key: "k1", type: "timeline", start: 6, entries: [{ kind: "assistant", text: "on it" }, { ...call, brief: true }, { at: "2026-10-08T00:00:03Z", kind: "tool_result", text: "", ok: true, callId: "c", brief: true }], usage: {} });
  await read();
  const step = () => {
    const group = (v(values, 1) as J).items.find((i: J) => i.body.kind === "group").body.content;
    return group.rows.find((r: J) => r.kind === "step").content;
  };
  assert.deepEqual([step().said, step().brief, step().entries], ["Run the tests", true, [7, 8]]);
  // Opened: read whole, behind what is shown in brief, and shown so.
  const whole = { ...call, text: JSON.stringify({ command: "pnpm test --runInBand", description: "Run the tests", timeout: 600000 }, null, 2) };
  answers["GET /sessions/k1/timeline?from=7&to=8"] = { start: 7, entries: [whole, { at: "2026-10-08T00:00:03Z", kind: "tool_result", text: "Tests: 18 passed", ok: true, callId: "c" }] };
  await run(core.inner.stationTopics.historyDetail(ST, "k1", 7, 8));
  await read();
  assert.deepEqual([step().brief, step().result, JSON.parse(step().call).timeout], [false, "Tests: 18 passed", 600000]);
  core.close();
});

test("a_stream_silent_past_its_keepalive_is_read_again", async () => {
  const { host, core, streams } = await started();
  const ui = core.connect();
  subscribe(core, ui, 1, liveK);
  await host.settle();
  await host.settle();
  const path = "/admin/api/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&spare=1&open=k1";
  assert.equal(gets(host, path), 1);
  // The keepalive keeps it open.
  await host.time.pass(STREAM_IDLE_MS / 2, 500);
  const open = streams.filter((s) => !s.closed).at(-1)!;
  Queue.offerUnsafe(open.queue, new TextEncoder().encode(": ping\n\n"));
  await host.time.pass(STREAM_IDLE_MS / 2 + 5_000, 500);
  assert.equal(gets(host, path), 1);
  // Nothing at all for longer: the link is taken for gone, and it is asked for again.
  await host.time.pass(STREAM_IDLE_MS + RECONNECT_MS + 5_000, 500);
  assert.equal(gets(host, path), 2);
  core.close();
});

test("a_stream_silent_past_its_keepalive_takes_its_way_for_gone_and_one_never_answered_is_given_up", async () => {
  const { host, core, streams } = await started();
  const ui = core.connect();
  subscribe(core, ui, 1, liveK);
  await host.settle();
  await host.settle();
  const path = "/admin/api/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&spare=1&open=k1";
  const resets: string[] = [];
  const wire = core.inner.stations.requests.wire;
  const reset = wire.reset?.bind(wire);
  wire.reset = (station) => (resets.push(station.toString()), reset?.(station));
  // Its station killed and started anew while the connection here stays open: nothing comes, and the next open is
  // never answered on it.
  stationLater(host, (req) => (req.url.includes("/admin/api/events") ? new Promise(() => {}) : undefined));
  await host.time.pass(STREAM_IDLE_MS + RECONNECT_MS + 5_000, 500);
  assert.equal(gets(host, path), 2, "asked again");
  assert.deepEqual(resets, [ST], "on a way dialled anew");
  // That open never answered either: given up as long after, the way dialled anew again, and tried again.
  stationLater(host, () => undefined);
  await host.time.pass(STREAM_IDLE_MS - 10_000, 1_000);
  assert.deepEqual(resets, [ST], "waited on as long as a stream may be silent");
  await host.time.pass(10_000 + RECONNECT_MAX_MS, 1_000);
  assert.deepEqual(resets.slice(0, 2), [ST, ST]);
  assert.ok(gets(host, path) >= 3, "tried again");
  core.close();
});

test("a_stream_replaced_after_it_went_quiet_reads_again_what_it_may_have_missed", async () => {
  const answers: J = {
    ...base(),
    "GET /threads": [threadView(7, 12)],
    "GET /threads/7/entries?limit=50": { last: 12, entries: [entry(11, "a"), entry(12, "b")] },
  };
  const { host, core, values, read } = await ui(answers);
  core.receive(1, { kind: "subscribe", id: 1, subscribe: thread7 });
  await read();
  assert.deepEqual(nums(values), [11, 12]);
  // Opened for something more while its stream is heard from: nothing is read again.
  const lists = gets(host, "/admin/api/threads?archived=0");
  core.receive(1, { kind: "subscribe", id: 2, subscribe: { topic: "host", station: ST } });
  await read();
  assert.equal(gets(host, "/admin/api/threads?archived=0"), lists);
  // The app away for a minute: its stream died unnoticed, and 13 was said meanwhile (its event never came).
  answers["GET /threads"] = [threadView(7, 13, 12, 1)];
  answers["GET /threads/7/entries?after=12&limit=50"] = { last: 13, entries: [entry(13, "c")] };
  host.advance(60_000);
  // Back, a new stream opened in its place (asking for something else): what it missed is read.
  core.receive(1, { kind: "unsubscribe", id: 2, unsubscribe: true });
  await host.time.pass(EVICT_AFTER_MS + 500, 500);
  await read();
  assert.deepEqual(nums(values), [11, 12, 13]);
  assert.equal(threadsOf(core)[0].last, 13);
  core.close();
});

test("a_preview_socket_nothing_answers_fails_in_time", async () => {
  class Silent extends HostWire {
    socket() {
      return Effect.never;
    }
  }
  const { host, core } = await started(base(), 0, (h) => new Silent(h));
  host.time.sleeps.length = 0;
  const opening = core.inner.runner.run(Effect.result(Effect.scoped(core.inner.stations.requests.previewSocket(remote(), 5180, "/", [], null))));
  await host.time.pass(SOCKET_OPEN_MS + 100, 1_000);
  const r = (await opening) as J;
  assert.equal(r._tag, "Failure");
  assert.equal(r.failure.code, "timeout");
  assert.ok(host.time.sleeps.includes(SOCKET_OPEN_MS));
  core.close();
});

test("live_steps_and_phase", async () => {
  const s = await ui(base());
  const { host, core, values, read } = s;
  core.receive(1, { kind: "subscribe", id: 1, subscribe: liveK });
  await read();
  await read();
  const push = (m: J) => s.push("live", { key: "k1", ...m });
  const now = host.nowMs();
  push({ type: "steps", steps: [{ id: "s0", step: "text", subagent: true, input: "", startedAt: 1 }], phase: { phase: "thinking", elapsedMs: 5000 } });
  await read();
  let x = liveOf(core);
  assert.equal(x.steps[0].id, "s0");
  assert.equal(x.phase.phase, "thinking");
  assert.ok(Number.isInteger(x.phase.since), "a whole number of ms: clients read it as one");
  assert.ok(Math.abs(x.phase.since - (now - 5000)) < 1000, `${x.phase.since} vs ${now}`);
  push({ type: "step", event: { kind: "start", id: "t1", step: "tool", tool: "Bash", input: "ls" } });
  push({ type: "step", event: { kind: "end", id: "t1" } });
  push({ type: "step", event: { kind: "phase", phase: "responding" } });
  await read();
  x = liveOf(core);
  const t1 = x.steps[1];
  // What it is, not what it wrote: the station tells turning points only.
  assert.deepEqual([t1.tool, t1.input, t1.ended], ["Bash", "ls", true]);
  assert.ok(t1.output === undefined && t1.text === undefined && t1.subagent === undefined);
  assert.equal(x.phase.phase, "responding");
  assert.ok(x.phase.since >= now);
  // No entries: ended steps stay.
  push({ type: "timeline", start: 0, entries: [], usage: {} });
  await read();
  assert.equal(liveOf(core).steps.length, 2);
  // Entries: they recorded the ended step.
  push({ type: "timeline", start: 0, entries: ["x"], usage: {} });
  await read();
  assert.deepEqual(liveOf(core).steps.map((st: J) => st.id), ["s0"]);
  // A restarted id replaces the old step.
  push({ type: "step", event: { kind: "start", id: "s0", step: "text", subagent: true, parent: "t0" } });
  await read();
  x = liveOf(core);
  assert.equal(x.steps.length, 1);
  assert.deepEqual([x.steps[0].step, x.steps[0].subagent, x.steps[0].parent], ["text", true, "t0"]);
  push({ type: "clear" });
  await read();
  x = liveOf(core);
  assert.deepEqual([x.steps, x.phase, x.timeline], [[], null, ["x"]]);
  core.close();
});

test("unfinished_thinking_is_replaced_even_without_an_end_or_transcript_progress", async () => {
  const s = await ui(base(), (st) => (st.gate.follows = true));
  const { core, read } = s;
  core.receive(1, { kind: "subscribe", id: 1, subscribe: historyK });
  await read();
  await read();
  const push = (m: J) => s.push("live", { key: "k1", ...m });
  const step = (event: J) => push({ type: "step", event });
  const ids = () => liveOf(core).steps.map((st: J) => st.id);
  const steps = Array.from({ length: 8 }, (_, i) => ({ id: "rs_" + i, step: "thinking" }));
  push({ type: "steps", steps, phase: { phase: "requesting", elapsedMs: 0 } });
  await read();
  assert.deepEqual(page(s.values).live, [{ text: t("core-logic.history.live.thinking") }]);
  for (const advance of [{ kind: "phase", phase: "requesting" }, { kind: "phase", phase: "working" }, { kind: "start", id: "cmd", step: "tool" }]) {
    push({ type: "steps", steps, phase: { phase: "requesting", elapsedMs: 0 } });
    step(advance);
    await read();
    assert.deepEqual(ids(), advance.kind === "start" ? ["cmd"] : []);
  }
  for (const item of steps) step({ kind: "start", ...item });
  step({ kind: "phase", phase: "responding" });
  step({ kind: "start", id: "child", step: "thinking", subagent: true });
  await read();
  assert.deepEqual(ids(), ["cmd", "rs_7", "child"]);
  step({ kind: "start", id: "reply", step: "text" });
  await read();
  assert.deepEqual(ids(), ["cmd", "child", "reply"]);
  core.close();
});

test("finished_thinking_does_not_stack_while_the_transcript_lags_behind_tools", async () => {
  const s = await ui(base(), (st) => (st.gate.follows = true));
  const { core, read } = s;
  core.receive(1, { kind: "subscribe", id: 1, subscribe: historyK });
  await read();
  await read();
  const push = (m: J) => s.push("live", { key: "k1", ...m });
  push({ type: "timeline", start: 0, entries: ["a", "b"], usage: {} });
  push({ type: "steps", steps: [], phase: null });
  for (let i = 0; i < 5; i++) {
    push({ type: "step", event: { kind: "start", id: `thought:${i}`, step: "thinking" } });
    push({ type: "step", event: { kind: "end", id: `thought:${i}` } });
    push({ type: "step", event: { kind: "start", id: `call:${i}`, step: "tool", tool: "Bash" } });
    if (i < 4) push({ type: "step", event: { kind: "end", id: `call:${i}` } });
  }
  await read();
  const live = liveOf(core);
  assert.deepEqual(live.timeline, ["a", "b"]);
  assert.deepEqual(live.steps.map((st: J) => st.id), ["call:0", "call:1", "call:2", "call:3", "call:4"]);
  assert.equal(live.steps[4].ended, undefined);
  core.close();
});

test("an_ended_step_goes_once_the_transcript_held_goes_past_it_however_it_came", async () => {
  const answers: J = base();
  const s = await ui(answers, (st) => (st.gate.follows = true));
  const { host, core, read } = s;
  core.receive(1, { kind: "subscribe", id: 1, subscribe: historyK });
  await read();
  await read();
  const push = (m: J) => s.push("live", { key: "k1", ...m });
  push({ type: "timeline", start: 0, entries: ["a", "b"], usage: {} });
  push({ type: "steps", steps: [], phase: null });
  push({ type: "step", event: { kind: "start", id: "s1", step: "thinking" } });
  push({ type: "step", event: { kind: "end", id: "s1" } });
  await read();
  assert.deepEqual(liveOf(core).steps.map((st: J) => [st.id, st.ended]), [["s1", true]]);
  // What came after it is read, not told on the stream (its summary says the transcript went further): the step it
  // recorded goes all the same.
  answers["GET /sessions/k1/timeline?after=1&before=1000000000000000&limit=200&brief=1"] = { start: 2, entries: ["c", "d"], end: 4 };
  s.push("session", { ...session("k1"), transcriptLength: 4 });
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  await read();
  assert.deepEqual(liveOf(core).timeline, ["a", "b", "c", "d"]);
  assert.deepEqual(liveOf(core).steps, []);
  core.close();
});

test("a_history_held_short_of_where_its_stream_says_keeps_its_steps_in_flight_and_one_read_shorter_lets_go_what_ended_past_it", async () => {
  const answers: J = base();
  const s = await ui(answers, (st) => (st.gate.follows = true));
  const { host, core, read } = s;
  core.receive(1, { kind: "subscribe", id: 1, subscribe: historyK });
  await read();
  await read();
  const push = (m: J) => s.push("live", { key: "k1", ...m });
  push({ type: "timeline", start: 0, entries: ["a", "b"], usage: {} });
  push({ type: "steps", steps: [], phase: null });
  push({ type: "step", event: { kind: "start", id: "s1", step: "thinking" } });
  await read();
  // A stream back after a while says it goes further than what is held: what is held shows, the step in flight after
  // it, while the rest is read (no flash of it gone).
  push({ type: "timeline", start: 5, entries: [], usage: {} });
  await read();
  let x = liveOf(core);
  assert.deepEqual([x.loaded, x.timeline, x.steps.map((st: J) => st.id)], [true, ["a", "b"], ["s1"]]);
  // It ends there; the transcript read says it was written anew shorter (2 entries, not 5): nothing is waited for
  // past it.
  push({ type: "step", event: { kind: "end", id: "s1" } });
  await read();
  assert.deepEqual(liveOf(core).steps.map((st: J) => [st.id, st.ended]), [["s1", true]]);
  answers["GET /sessions/k1/timeline?after=1&before=1000000000000000&limit=200&brief=1"] = { start: 2, entries: [], end: 2 };
  s.push("session", { ...session("k1"), transcriptLength: 5 });
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  await read();
  x = liveOf(core);
  assert.deepEqual([x.loaded, x.timeline, x.steps], [true, ["a", "b"], []]);
  core.close();
});

test("a_history_whose_stream_said_it_has_entries_and_whose_read_says_none_is_loaded_and_empty", async () => {
  const answers: J = base();
  answers["GET /sessions/k1/timeline?before=1000000000000000&limit=200&brief=1"] = { start: 0, entries: [], end: 0 };
  const s = await ui(answers, (st) => (st.gate.follows = true));
  const { host, core, read } = s;
  const push = (m: J) => s.push("live", { key: "k1", ...m });
  push({ type: "timeline", start: 3, entries: [], usage: {} });
  push({ type: "steps", steps: [], phase: null });
  await read();
  assert.equal(core.inner.stations.link(ST)?.lives.get("k1")?.told, 3);
  core.receive(1, { kind: "subscribe", id: 1, subscribe: liveK });
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  await read();
  await read();
  const x = liveOf(core);
  assert.deepEqual([x.loaded, x.timeline, x.failed], [true, [], undefined]);
  core.close();
});

test("a_bad_station_and_a_stations_no_are_errors_a_passing_failure_keeps_loading", async () => {
  const answers: J = { ...base(), "GET /sessions": status(404, { error: "没有" }), "GET /threads": status(502, { error: "坏了" }) };
  const { host, core } = await started(answers);
  await host.settle();
  assert.equal(topicOf(core, { topic: "overview", station: "nope" }).err.code, "invalid_params");
  assert.equal(topicOf(core, { topic: "sessions", station: ST }).err.message, "没有");
  // A failure that passes (a 502): no error, still loading, read again shortly.
  assert.equal(topicOf(core, { topic: "threads", station: ST }), undefined);
  assert.equal(core.inner.data.get({ topic: "threads", station: ST }), undefined, "loading, not an error");
  answers["GET /threads"] = [];
  await host.time.pass(READ_RETRY_MS + 100, 100);
  assert.deepEqual(core.inner.data.get({ topic: "threads", station: ST }), []);
  core.close();
});

test("socket_frames_are_taken_whole_however_they_come_apart", () => {
  const frames: J[] = [{ text: "héllo" }, { binary: new Uint8Array([0, 255]) }, { close: [4001, "done"] }];
  const bytes = new Uint8Array(frames.flatMap((f) => [...encodeFrame(f)]));
  assert.deepEqual([...bytes.slice(0, 5)], [1, 0, 0, 0, 6], "kind, then the length big-endian");
  // One byte at a time: each frame once it is all there, nothing before.
  let buf: Uint8Array = new Uint8Array();
  const got: J[] = [];
  for (const b of bytes) {
    const [taken, rest] = takeFrames(new Uint8Array([...buf, b]));
    got.push(...taken);
    buf = rest;
  }
  assert.deepEqual(got, frames);
  assert.equal(buf.length, 0);
  // All at once, with the start of another after them.
  const [all, rest] = takeFrames(new Uint8Array([...bytes, 2, 0, 0]));
  assert.deepEqual(all, frames);
  assert.deepEqual([...rest], [2, 0, 0]);
  // A close with no code says 1005, as a WebSocket does.
  assert.deepEqual(takeFrames(new Uint8Array([8, 0, 0, 0, 0]))[0], [{ close: [1005, ""] }]);
});

const posted = (host: FakeHost, path: string) => host.requests.filter((r) => r.method === "POST" && r.url.endsWith(path));

test("updating_available_software_skips_installs_and_updates_station_last", async () => {
  const items = [
    { id: "station", installed: true, updatable: true, newer: true },
    { id: "claude", installed: true, updatable: true, newer: true },
    { id: "codex", installed: false, updatable: true, newer: true },
    { id: "manual", installed: true, updatable: false, newer: true },
  ];
  const { host, core } = await started({ ...base(), "GET /overview": { ...overview, updates: items }, "POST /updates": items });
  await run(core.inner.stations.perform(op("software.updateAll", {}), null));
  assert.deepEqual(posted(host, "/admin/api/updates").map((r) => JSON.parse(text(r.body)!).id), ["claude", "station"]);
  assert.equal(posted(host, "/admin/api/updates/all").length, 0, "batch remains compatible with the existing station API");
  core.close();
});

test("update all skips a local station replacement even after a failed restore", async () => {
  for (const offer of [{ newer: true }, { downgrade: true }, { state: "failed" }]) {
    const items = [
      { id: "station", installed: true, updatable: true, overridden: true, ...offer },
      { id: "claude", installed: true, updatable: true, newer: true },
    ];
    const { host, core } = await started({ ...base(), "GET /overview": { ...overview, updates: items }, "POST /updates": items });
    await run(core.inner.stations.perform(op("software.updateAll", {}), null));
    assert.deepEqual(posted(host, "/admin/api/updates").map((r) => JSON.parse(text(r.body)!).id), ["claude"]);
    core.close();
  }
});

test("a replacement reported while a runtime updates keeps the station out of this batch", async () => {
  for (const source of ["reply", "event"]) {
    const station = { id: "station", installed: true, updatable: true, newer: true };
    const runtime = { id: "claude", installed: true, updatable: true, newer: true };
    const held = { ...station, overridden: true };
    const { host, core, push } = await started({
      ...base(),
      "GET /overview": { ...overview, updates: [station, runtime] },
      "POST /updates": [{ ...runtime, state: "updating" }, source === "reply" ? held : station],
    });
    const done = Effect.runPromise(Effect.result(core.inner.stations.perform(op("software.updateAll", {}), null)));
    await host.time.pass(500, 100);
    assert.equal(posted(host, "/admin/api/updates").length, 1);
    if (source === "event") {
      push("overview", { ...overview, updates: [{ ...runtime, state: "updating" }, held] });
      await host.time.pass(500, 100);
    }
    // A final progress event with only the runtime must not reinstate the station.
    push("overview", { ...overview, updates: [{ id: "claude", state: "idle" }] });
    await host.time.pass(500, 100);
    assert.equal((await done)._tag, "Success");
    assert.deepEqual(posted(host, "/admin/api/updates").map((r) => JSON.parse(text(r.body)!).id), ["claude"]);
    core.close();
  }
});

test("a_failed_runtime_stops_the_batch_before_station_restarts", async () => {
  const { host, core } = await started({
    ...base(),
    "GET /overview": { ...overview, updates: [{ id: "station", installed: true, updatable: true, newer: true }, { id: "claude", installed: true, updatable: true, newer: true }] },
    "POST /updates": [{ id: "claude", state: "failed", message: "download failed" }],
  });
  const e = await failure(core.inner.stations.perform(op("software.updateAll", {}), null));
  assert.ok(e.message.includes("download failed"));
  assert.equal(posted(host, "/admin/api/updates").length, 1);
  core.close();
});

test("an_existing_update_is_not_started_twice_by_a_batch", async () => {
  const { host, core } = await started({ ...base(), "GET /overview": { ...overview, updates: [{ id: "codex", state: "updating" }] } });
  const e = await failure(core.inner.stations.perform(op("software.updateAll", {}), null));
  assert.ok(e.message.includes("正在更新"), e.message);
  assert.equal(posted(host, "/admin/api/updates").length, 0);
  core.close();
});

test("a_batch_waits_for_a_runtime_to_finish_before_starting_station", async () => {
  const items = [{ id: "station", installed: true, updatable: true, newer: true }, { id: "claude", installed: true, updatable: true, newer: true }];
  const answers: J = { ...base(), "GET /overview": { ...overview, updates: items }, "POST /updates": [{ id: "claude", state: "updating" }] };
  const { host, core, push } = await started(answers);
  const done = Effect.runPromise(Effect.result(core.inner.stations.perform(op("software.updateAll", {}), null)));
  await host.time.pass(3_000, 100);
  assert.equal(posted(host, "/admin/api/updates").length, 1, "station cannot restart during a runtime update");
  // Its progress is the station's to tell (its overview event, as the pages see it), not asked again each second.
  const asked = () => host.requests.filter((r) => r.method === "GET" && r.url.endsWith("/admin/api/overview")).length;
  const before = asked();
  await host.time.pass(10_000, 100);
  assert.equal(asked(), before);
  assert.equal(posted(host, "/admin/api/updates").length, 1);
  push("overview", { ...overview, updates: [{ id: "claude", state: "idle" }] });
  await host.time.pass(500, 100);
  assert.equal(((await done) as J)._tag, "Success");
  assert.equal(posted(host, "/admin/api/updates").length, 2);
  core.close();
});

test("an_old_notification_to_a_missing_or_forbidden_thread_reports_the_failure", async () => {
  for (const code of [403, 404, 410]) {
    // A chat the station does not list (an old notification's): opened, it is read, and its failure shows.
    const { core, read } = await ui({
      ...base(),
      "GET /threads/9": status(code, { error: "对话已不可用" }),
      "GET /threads/9/entries?limit=50": status(code, { error: "对话已不可用" }),
    });
    core.receive(1, { kind: "subscribe", id: 1, subscribe: { topic: "thread", station: ST, thread: 9 } });
    await read();
    await read();
    assert.equal(topicOf(core, { topic: "thread", station: ST, thread: 9 })?.err?.status, code, String(code));
    core.close();
  }
});

test("how_a_station_was_last_time_is_there_as_its_link_starts_and_an_old_file_of_it_moves_into_the_database", async () => {
  const { host, core } = await started({ ...base(), "GET /overview": { connects: [], profiles: [] } }, 0, undefined, (s) => (s.gate.stream = "fail"));
  await host.settle();
  assert.equal(core.inner.data.record("link", ST), "offline");
  await run(core.inner.data.written);
  core.close();
  host.onFetchStream(() => Effect.never);
  const again = await Core.create(host, { clock: host.time.clock, sample: 0, wire: () => new HostWire(host) });
  const ui = again.connect();
  const values = new Map();
  subscribe(again, ui, 1, { topic: "link", station: ST });
  await host.settle();
  apply(host, values);
  // Why, as the device can tell before it tries: still.fail cloud is reached and lists it online.
  assert.deepEqual(values.get(1), { state: "connecting", last: "offline", cause: "unreached" }, "as it was, from the start");
  again.inner.data.forgetRecord("link", ST);
  await run(again.inner.data.written);
  again.close();
  host.store(`${LINK_KEY}/${ST}`, new TextEncoder().encode("offline"));
  const third = await Core.create(host, { clock: host.time.clock, sample: 0, wire: () => new HostWire(host) });
  third.connect();
  await host.settle();
  assert.equal(third.inner.data.record("link", ST), "offline");
  assert.equal(host.stored(`${LINK_KEY}/${ST}`), undefined);
  third.close();
});

test("a_station_not_reached_for_long_is_tried_seldom_though_the_cloud_says_it_is_online", async () => {
  const { host, core, gate } = await started(base(), 0, undefined, (s) => (s.gate.stream = "fail"));
  const tries = () => host.requests.filter((r) => r.url.includes("/admin/api/events")).length;
  // Tried less and less often, at most RECONNECT_MAX_MS apart: its LONG_MISSES-th miss some seven minutes in…
  await host.time.pass(LONG_MISSES * RECONNECT_MAX_MS, 1_000);
  assert.equal(tries(), LONG_MISSES);
  // …and then not for OFFLINE_RETRY_MS, as one the cloud says is not online.
  await host.time.pass(4 * RECONNECT_MAX_MS, 1_000);
  assert.equal(tries(), LONG_MISSES);
  await host.time.pass(OFFLINE_RETRY_MS - 4 * RECONNECT_MAX_MS, 1_000);
  assert.equal(tries(), LONG_MISSES + 1);
  // Reached at the try after.
  gate.stream = "open";
  await host.time.pass(OFFLINE_RETRY_MS / 2 + 30_000, 1_000);
  assert.equal(tries(), LONG_MISSES + 2);
  assert.equal(core.inner.data.record("link", ST), "online");
  core.close();
});

test("a_station_that_follows_the_agents_at_work_itself_names_none_and_one_starting_opens_no_stream", async () => {
  const { host, core, push, streams } = await started(base());
  const open = () => streams.filter((s) => !s.closed).map((s) => s.path);
  assert.deepEqual(open(), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&spare=1"]);
  const opened = streams.length;
  // Agents starting and ending their turns: the stream goes on as it is.
  for (const process of ["running", "warm", "running"]) {
    push("session", { ...session("k1"), process });
    await host.settle();
    await host.settle();
  }
  assert.equal(streams.length, opened);
  assert.deepEqual(open(), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&spare=1"]);
  // A page showing an agent's history: the stream is opened anew for its live events alone (`spare`, `open`).
  const id = core.connect();
  core.receive(id, { kind: "subscribe", id: 1, subscribe: { topic: "live", station: ST, key: "k1" } });
  await host.settle();
  await host.settle();
  assert.equal(streams.length, opened + 1);
  assert.deepEqual(open(), ["/events?running=1&views=1&rows=1&shared=1&overviewPatch=1&profilePatch=1&spare=1&open=k1"]);
  core.close();
});

test("what_a_device_lacks_of_a_transcript_after_what_it_holds_is_read_in_the_background_once_anything_says_it_goes_further", async () => {
  const items = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `e${from + i}`);
  const answers: J = base();
  const s = await ui(answers, (st) => (st.gate.follows = true));
  const { host, core, read } = s;
  const timelines = () => host.requests.filter((r) => r.url.includes("/sessions/k1/timeline")).map((r) => r.url.replace("https://stillfail.test/admin/api", ""));
  // Its history shown: what a stream tells of it is taken (one not shown is left as it is, sync.ts `#transcriptSpared`).
  core.receive(s.ui, { kind: "subscribe", id: 9, subscribe: historyK });
  await read();
  // What it holds: told as it was written.
  s.push("live", { key: "k1", type: "timeline", start: 0, entries: items(0, 3), usage: {} });
  await read();
  const before = timelines().length;
  // A stream opening says where it stands now, nothing of what came before: what came after what is held is read.
  answers["GET /sessions/k1/timeline?after=3&before=1000000000000000&limit=200&brief=1"] = { start: 4, entries: items(4, 8), end: 9 };
  s.push("live", { key: "k1", type: "timeline", start: 9, entries: [], usage: {} });
  s.push("live", { key: "k1", type: "steps", steps: [], phase: null });
  // (what says it goes further is looked at once the burst is over)
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  await read();
  assert.deepEqual(timelines().slice(before), ["/sessions/k1/timeline?after=3&before=1000000000000000&limit=200&brief=1"]);
  assert.deepEqual([core.inner.data.logSpan("transcript", ST, "k1")?.max, core.inner.data.logCount("transcript", ST, "k1", 0, 8)], [8, 9]);
  // Its summary says it went further while nothing was told (a stream away as its turn ended): read the same way.
  answers["GET /sessions/k1/timeline?after=8&before=1000000000000000&limit=200&brief=1"] = { start: 9, entries: items(9, 11), end: 12 };
  s.push("session", { ...session("k1"), transcriptLength: 12 });
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  await read();
  assert.deepEqual([core.inner.data.logSpan("transcript", ST, "k1")?.max, core.inner.data.logCount("transcript", ST, "k1", 0, 11)], [11, 12]);
  // Told past a hole (entries a stream missed): the hole is read, in brief.
  answers["GET /sessions/k1/timeline?from=12&to=13&brief=1"] = { start: 12, entries: items(12, 13), end: 15 };
  s.push("live", { key: "k1", type: "timeline", start: 14, entries: ["e14"], usage: {} });
  await read();
  await read();
  assert.ok(timelines().includes("/sessions/k1/timeline?from=12&to=13&brief=1"), JSON.stringify(timelines()));
  assert.equal(core.inner.data.logCount("transcript", ST, "k1", 0, 14), 15);
  // Nothing more: nothing more is read.
  const asked = timelines().length;
  s.push("session", { ...session("k1"), transcriptLength: 15 });
  await host.time.pass(EVENTS_COALESCE_MS + 100);
  await read();
  assert.equal(timelines().length, asked);
  core.close();
});

test("a_core_started_again_takes_its_stations_up_from_the_last_event_kept_and_reads_nothing_again_when_told", async () => {
  for (const resumes of [true, false]) {
    const { host, core, streams, gate } = await started();
    gate.resumes = resumes;
    await host.settle();
    // An event with its id, as a station tells it: written down with what it changed.
    const open = streams.filter((s) => !s.closed).at(-1)!;
    const row = { id: "7", thread: 7, session: "k1", title: "部署", lastActiveAt: 1, agents: [] };
    Queue.offerUnsafe(open.queue, new TextEncoder().encode(`id: 1a.7\nevent: chat\ndata: ${JSON.stringify(row)}\n\n`));
    await host.settle();
    await run(core.inner.data.written);
    core.close();
    const before = host.requests.length;
    const again = await Core.create(host, { clock: host.time.clock, sample: 0, wire: () => new HostWire(host) });
    again.connect();
    await host.settle();
    await host.settle();
    const asked = host.requests.slice(before).map((r) => r.url.replace("https://stillfail.test/admin/api", "")).filter((u) => !u.startsWith("http"));
    assert.ok(asked.some((u) => u.startsWith("/events") && u.includes("since=1a.7")), JSON.stringify(asked));
    const lists = asked.filter((u) => ["/overview", "/chats", "/sessions", "/threads?archived=0", "/jobs?chats=0"].includes(u) || (u.startsWith("/changed/") && u !== "/changed/shared"));
    // Told what came after it: only cold-start sidebar reconciliation (`marks=1&own=1` + `/changed/shared`), none of
    // overview/sessions/threads/jobs. Not told so (more than an hour later): everything is read again.
    if (resumes) {
      assert.deepEqual(lists, [], JSON.stringify(asked));
      assert.ok(asked.includes("/chats?marks=1&own=1"), JSON.stringify(asked));
      assert.ok(asked.includes("/changed/shared"), JSON.stringify(asked));
    } else assert.ok(lists.includes("/overview"), JSON.stringify(asked));
    again.close();
  }
});

test("invalid_json_and_truncated_compression_fail_instead_of_becoming_empty_pages", async () => {
  const { core, host } = await started();
  const path = "/threads/7/entries?from=4&to=5";
  const call = () => core.inner.stations.requests.call(remote(), "GET", path, null);
  let response = { status: 200, headers: [] as [string, string][], body: new TextEncoder().encode('{"entries":[') };
  stationReplies(host, req => req.url.endsWith(path) ? new Raw(response) : undefined);
  try {
    assert.equal((await failure(call())).code, "bad_response");
    const encoded = zstdCompressSync(Buffer.from(JSON.stringify({ entries: entries(4, 5) })));
    response = { status: 200, headers: [["content-encoding", "zstd"]], body: encoded.subarray(0, encoded.length - 1) };
    await failure(call());
    response = { status: 200, headers: [], body: new TextEncoder().encode(JSON.stringify({ entries: entries(4, 5) })) };
    assert.deepEqual(await run(call()), { entries: entries(4, 5) }, "a fresh retry reads the intact reply");
    response = { status: 204, headers: [], body: new Uint8Array() };
    assert.deepEqual(await run(call()), {}, "intentional no-content replies remain valid");
  } finally { core.close(); }
});

/// A host that takes zstd apart itself (Host.unzstd: a native app's shell, libzstd), stood in for by fzstd: what each
/// piece makes, whole once all it took decompresses; how often one was opened, closed and pushed to.
function hostUnzstd(host: FakeHost) {
  const counts = { opened: 0, closed: 0, pushes: 0 };
  Object.assign(host, {
    unzstd: () =>
      Effect.acquireRelease(
        Effect.sync(() => {
          counts.opened++;
          const took: Uint8Array[] = [];
          const made: Uint8Array[] = [];
          const d = new Decompress((data) => made.push(data));
          return {
            push: (piece: Uint8Array) =>
              Effect.sync(() => {
                counts.pushes++;
                took.push(piece);
                d.push(piece);
                let whole = true;
                try {
                  zstdDecompressSync(concat(took));
                } catch {
                  whole = false;
                }
                return { bytes: concat(made.splice(0)), whole };
              }),
          };
        }),
        () => Effect.sync(() => void counts.closed++),
      ),
  });
  return counts;
}

test("a_host_that_takes_zstd_apart_itself_is_given_every_compressed_reply_and_a_cut_one_still_fails", async () => {
  let counts = { opened: 0, closed: 0, pushes: 0 };
  const { core, host } = await started(base(), 0, undefined, (s) => (counts = hostUnzstd(s.host)));
  const path = "/threads/7/entries?from=4&to=5";
  const call = () => core.inner.stations.requests.call(remote(), "GET", path, null);
  const encoded = zstdCompressSync(Buffer.from(JSON.stringify({ entries: entries(4, 5) })));
  let response = { status: 200, headers: [["content-encoding", "zstd"]] as [string, string][], body: new Uint8Array(encoded) };
  stationReplies(host, (req) => (req.url.endsWith(path) ? new Raw(response) : undefined));
  try {
    // (what the core read as it started, its stream among it, went through the host's)
    assert.ok(counts.pushes > 0, JSON.stringify(counts));
    const was = { ...counts };
    assert.deepEqual(await run(call()), { entries: entries(4, 5) });
    assert.ok(counts.pushes > was.pushes);
    response = { status: 200, headers: [["content-encoding", "zstd"]], body: encoded.subarray(0, encoded.length - 1) };
    await failure(call());
    // each let go once what read it is done, whole or failed
    assert.equal(counts.opened - was.opened, 2);
    assert.equal(counts.closed - was.closed, 2);
  } finally {
    core.close();
  }
});

test("a stream request requires a complete compressed JSON reply but permits a stopped live stream", async () => {
  const { host, core } = await started(base(), 0, undefined, (s) => {
    // The native decompressor tells the caller whether its compressed frame ended; model a cut frame directly.
    Object.assign(s.host, { unzstd: () => Effect.acquireRelease(
      Effect.succeed({ push: (piece: Uint8Array) => Effect.succeed({ bytes: piece, whole: false }) }), () => Effect.void) });
  });
  const path = "/usage?legacy=1";
  const encoded = new TextEncoder().encode('{"rows":[]}');
  let type = "application/json";
  stationReplies(host, (req) => req.url.endsWith(path) ? new Raw({ status: 200,
    headers: [["content-type", type], ["content-encoding", "zstd"]], body: encoded }) : undefined);
  const read = () => core.inner.runner.run(Effect.result(Effect.scoped(Effect.gen(function* () {
    const reply = yield* core.inner.stations.requests.stream(remote(), path, null);
    return yield* readAll(reply.body);
  }))));
  try {
    const cut = await read();
    assert.equal(cut._tag, "Failure", "an old station's cut JSON is not used as a complete answer");
    type = "application/x-ndjson";
    assert.equal((await read())._tag, "Success", "a live stream can close between compression frames");
  } finally {
    await core.close();
  }
});

test("a_partial_chat_page_keeps_the_reading_window_and_retries_through_the_core_call", async () => {
  const path = "GET /threads/7/entries?from=151&to=200";
  const replies: J = {
    ...base(),
    "GET /threads": [threadView(7, 300, 100, 200)],
    "GET /threads/7/entries?limit=50": { last: 300, entries: entries(251, 300) },
    "GET /threads/7/entries?from=51&to=150": { last: 300, entries: entries(51, 150) },
    [path]: { last: 300, entries: entries(151, 175) },
  };
  const s = await ui(replies);
  try {
    subscribe(s.core, s.ui, 1, thread7);
    await s.read();
    assert.deepEqual(windowOf(s.values), [51, 150, false]);
    const newer = async (id: number) => {
      call(s.core, s.ui, id, "chat.newer", { station: ST, thread: 7 });
      await s.host.settle();
      const answer = s.host.emitted.map(([, m]) => m as J).find(m => m.id === id && ("ok" in m || "error" in m));
      assert.ok(answer, "the core answers the UI call");
      await s.read();
      return answer;
    };
    assert.equal((await newer(2)).error.code, "bad_response");
    assert.deepEqual(windowOf(s.values), [51, 150, false], "a partial reply does not advance the visible window");
    assert.equal(s.core.inner.data.logCount("entry", ST, "7", 151, 175), 25, "valid records from the failed page remain cached");
    replies[path] = { last: 300, entries: entries(151, 200) };
    assert.ok("ok" in await newer(3));
    assert.deepEqual(windowOf(s.values), [51, 200, false]);
    assert.deepEqual(nums(s.values), Array.from({ length: 150 }, (_, i) => i + 51), "retry fills the gap without losing or duplicating records");
  } finally { s.core.close(); }
});

test("json_requests_time_out_on_silent_heads_or_bodies_and_release_their_scope", async () => {
  for (const stalled of ["head", "body"]) {
    let closed = 0;
    class Silent extends HostWire {
      override request(...args: Parameters<HostWire["request"]>) {
        if (!args[1].path.endsWith("/silent-json")) return super.request(...args);
        return Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Effect.sync(() => { closed++; }));
          if (stalled === "head") return yield* Effect.never;
          return { status: 200, headers: [] as [string, string][], via: null, body: { take: Effect.never } };
        });
      }
    }
    const { host, core } = await started(base(), 0, h => new Silent(h));
    try {
      const reading = core.inner.runner.run(Effect.result(core.inner.stations.requests.call(remote(), "GET", "/silent-json", null)));
      await host.time.pass(JSON_IDLE_MS + 100, 1000);
      const result = await reading;
      assert.equal(result._tag === "Failure" && result.failure.code, "timeout", stalled);
      assert.equal(closed, 1, stalled + ": the request scope closes on timeout");
    } finally { core.close(); }
  }
});

test("json_idle_timeout_resets_as_bytes_arrive_on_a_slow_link", async () => {
  class Slow extends HostWire {
    override request(...args: Parameters<HostWire["request"]>) {
      if (!args[1].path.endsWith("/slow-json")) return super.request(...args);
      let next = 0;
      const chunks = ['{"entries":', '[]', '}'];
      return Effect.succeed({ status: 200, headers: [] as [string, string][], via: null, body: {
        take: Effect.gen(function* () {
          if (next === chunks.length) return null;
          yield* Effect.sleep(JSON_IDLE_MS * 0.75);
          return new TextEncoder().encode(chunks[next++]!);
        }),
      } });
    }
  }
  const { host, core } = await started(base(), 0, h => new Slow(h));
  try {
    const reading = core.inner.runner.run(Effect.result(core.inner.stations.requests.call(remote(), "GET", "/slow-json", null)));
    await host.time.pass(JSON_IDLE_MS * 3, 1000);
    const result = await reading;
    assert.equal(result._tag, "Success");
    assert.deepEqual(result._tag === "Success" && result.success, { entries: [] });
  } finally { core.close(); }
});

test("a_history_whose_first_read_fails_says_why_and_is_read_again_while_its_stream_stays_open", async () => {
  // A station that follows the sessions at work itself tells nothing of one at rest: its stream staying open, nothing
  // but the history itself asks again (it stayed in its loading bones for ever).
  const answers: J = base();
  const timeline = "GET /sessions/k1/timeline?before=1000000000000000&limit=200&brief=1";
  answers[timeline] = status(502, { error: "busy" });
  const s = await ui(answers, (st) => (st.gate.follows = true));
  const { host, core, read } = s;
  await read();
  core.receive(s.ui, { kind: "subscribe", id: 1, subscribe: liveK });
  await read();
  assert.deepEqual([liveOf(core).loaded, liveOf(core).failed, liveOf(core).timeline], [false, "busy", []]);
  const reads = () => host.requests.filter((r) => r.url.includes("/sessions/k1/timeline")).length;
  const streams = streamPaths(host).length;
  // Failing again: asked less often each time.
  const first = reads();
  await host.time.pass(retryAfter(0) + 50, 50);
  await read();
  assert.equal(reads(), first + 1);
  await host.time.pass(retryAfter(0) + 50, 50);
  await read();
  assert.equal(reads(), first + 1, "the second retry waits twice as long");
  answers[timeline] = { start: 0, entries: ["a", "b"], end: 2 };
  await host.time.pass(retryAfter(1), 50);
  await read();
  assert.deepEqual([liveOf(core).loaded, liveOf(core).failed, liveOf(core).timeline], [true, undefined, ["a", "b"]]);
  assert.equal(streamPaths(host).length, streams, "read again on its own, not by the stream opening again");
  core.close();
});

test("the_page_before_a_history_is_read_on_till_an_item_begins_in_what_came", async () => {
  // Calls of one group from entry 150 to 699, the agent's words at 149: the page before the latest (300 to 499) is all
  // within the group and shows nothing more, so the one before it (100 to 299) is read in the same asking.
  const entry = (n: number) => (n === 149 ? { kind: "assistant", text: "so" } : { kind: "tool_call", tool: "Bash", text: '{"command":"ls"}', callId: `c${n}` });
  const items = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => entry(from + i));
  const answers: J = base();
  const s = await ui(answers);
  const { host, core, read } = s;
  core.receive(1, { kind: "subscribe", id: 1, subscribe: liveK });
  await read();
  await read();
  s.push("live", { key: "k1", type: "timeline", start: 500, entries: items(500, 699), usage: {} });
  await read();
  assert.equal(liveOf(core).first, 500);
  answers["GET /sessions/k1/timeline?before=500&limit=200&brief=1"] = { start: 300, entries: items(300, 499) };
  answers["GET /sessions/k1/timeline?before=300&limit=200&brief=1"] = { start: 100, entries: items(100, 299) };
  assert.equal(await run(core.inner.stationTopics.historyOlder(ST, "k1")), true);
  await read();
  assert.equal(liveOf(core).first, 100);
  // (the pages before alone: the transcript's channel reads its latest page as well, before=1000000000000000)
  const pages = host.requests.map((r) => r.url).filter((u) => u.includes("/sessions/k1/timeline?before=") && !u.includes("before=1000000000000000"));
  assert.deepEqual(pages.map((u) => u.replace(/.*timeline\?/, "")), ["before=500&limit=200&brief=1", "before=300&limit=200&brief=1"]);
  core.close();
});

test("the_page_before_a_history_is_read_once_at_a_time_and_a_failure_says_why_and_waits", async () => {
  const items = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `e${from + i}`);
  const answers: J = base();
  const s = await ui(answers);
  const { host, core, read } = s;
  core.receive(1, { kind: "subscribe", id: 1, subscribe: liveK });
  await read();
  await read();
  s.push("live", { key: "k1", type: "timeline", start: 300, entries: items(300, 499), usage: {} });
  await read();
  const older = "GET /sessions/k1/timeline?before=300&limit=200&brief=1";
  const asked = () => host.requests.filter((r) => r.url.includes("timeline?before=300&")).length;
  answers[older] = status(502, { error: "busy" });
  await assert.rejects(run(core.inner.stationTopics.historyOlder(ST, "k1")));
  await read();
  assert.deepEqual([liveOf(core).older, liveOf(core).olderFailed, liveOf(core).first], ["failed", "busy", 300]);
  // Asked again before the while is up: nothing is read.
  assert.equal(await run(core.inner.stationTopics.historyOlder(ST, "k1")), true);
  assert.equal(asked(), 1);
  await host.time.pass(retryAfter(0) + 50, 50);
  await read();
  assert.equal(liveOf(core).older, undefined);
  answers[older] = { start: 100, entries: items(100, 299) };
  assert.equal(await run(core.inner.stationTopics.historyOlder(ST, "k1")), true);
  await read();
  assert.deepEqual([liveOf(core).older, liveOf(core).first, asked()], [undefined, 100, 2]);
  core.close();
});

test("a thumbnail can receive its fallback head after the Hub times out", async () => {
  class SlowThumbnail extends HostWire {
    override request(...args: Parameters<HostWire["request"]>) {
      if (!args[1].path.includes("/sessions/k/files?name=thumb")) return super.request(...args);
      return Effect.sleep(30_100).pipe(Effect.as({
        status: 200, headers: [] as [string, string][], via: null,
        body: { take: Effect.succeed(null) },
      }));
    }
  }
  const { core, host } = await started(base(), 0, (h) => new SlowThumbnail(h));
  try {
    const read = core.inner.runner.run(Effect.result(core.inner.stations.requests.file(remote(), "k", "thumb", true, () => {}, null)));
    await host.time.pass(31_000, 1000);
    const result = await read;
    assert.equal(result._tag, "Success");
  } finally {
    core.close();
  }
});
