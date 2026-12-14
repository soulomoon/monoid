// A speech-to-text session a plugin runs on a station (views/plugin-stt.ts): its calls read and sent to the station's
// door, the session held only once begun here, what the station pushes said on the `sttSession` topic, bounded.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { counts } from "../src/core/calls.ts";
import { CoreError } from "../src/error.ts";
import { parsePlugin } from "../src/plugin-parse.ts";
import { StationAddr } from "../src/station/addr.ts";
import { STT_HELD, STT_TEXT_BYTES, type SttEnv, runStt, sttBegun, sttHeard, sttState, sttValue } from "../src/views/plugin-stt.ts";

const WS = "ws-1";
const SESSION = "stt-0123456789abcdef01234567";

test("stt calls: read by their shape, the session's id spelled as the station spells it", () => {
  const start = parsePlugin("plugin.stt.start", { workspace: WS, station: "st1", id: "monoid.example.stt-stream", encoding: "pcm_s16le", locale: "zh-CN", hints: ["Monoid"] });
  assert.deepEqual(start, { kind: "sttStart", workspace: WS, station: "st1", id: "monoid.example.stt-stream", encoding: "pcm_s16le", sampleRate: 16000, channels: 1, locale: "zh-CN", hints: ["Monoid"] });
  assert.deepEqual(parsePlugin("plugin.stt.audio", { workspace: WS, station: "st1", sessionId: SESSION, seq: 3, audioBase64: "AAAA", durationMs: 20 }), {
    kind: "sttAudio", workspace: WS, station: "st1", session: SESSION, seq: 3, audioBase64: "AAAA", durationMs: 20,
  });
  assert.deepEqual(parsePlugin("plugin.stt.end", { workspace: WS, station: "st1", sessionId: SESSION, reason: "commit", mimeType: "audio/ogg" }), {
    kind: "sttEnd", workspace: WS, station: "st1", session: SESSION, reason: "commit", mimeType: "audio/ogg",
  });
  for (const [name, p] of [
    ["plugin.stt.start", { id: "monoid.example.stt-stream" }],
    ["plugin.stt.start", { id: "monoid.example.stt-stream", encoding: "pcm_s16le", sampleRate: 4000 }],
    ["plugin.stt.start", { id: "monoid.example.stt-stream", encoding: "pcm_s16le", hints: [1] }],
    ["plugin.stt.audio", { sessionId: "stt-../x", seq: 0, audioBase64: "AAAA", durationMs: 1 }],
    ["plugin.stt.audio", { sessionId: SESSION, seq: -1, audioBase64: "AAAA", durationMs: 1 }],
    ["plugin.stt.end", { sessionId: SESSION, reason: "stop" }],
  ] as const) {
    assert.throws(() => parsePlugin(name, { workspace: WS, station: "st1", ...p }), `${name} ${JSON.stringify(p)}`);
  }
});

test("stt: only a session begun here is held; partials replaced, finals kept, its end said once", () => {
  const s = sttState();
  const at = `${WS}/st1`;
  assert.equal(sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: 0, text: "x", final: false }), null, "not begun here: nothing held");
  sttBegun(s, WS, "st1", SESSION, 4);
  const key = sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: 0, text: "你", final: false });
  assert.equal(key, `${at}/${SESSION}`);
  sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: 0, text: "你好。", final: true });
  assert.equal(sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: 0, text: "late", final: false }), null, "a final is never taken back");
  sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: 1, text: "世", final: false });
  assert.equal(sttHeard(s, "ws-1/st2", "stt.transcript", { sessionId: SESSION, segment: 2, text: "other station", final: true }), null, "another station's");
  assert.equal(sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: 1.5, text: "x", final: true }), null, "not the station's shape");
  sttHeard(s, at, "stt.ended", { sessionId: SESSION, reason: "commit", code: "", message: "" });
  assert.equal(sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: 3, text: "after", final: true }), null, "nothing after its end");
  assert.deepEqual(sttValue(s.held.get(key!)!), {
    sessionId: SESSION,
    segments: [{ segment: 0, text: "你好。", final: true }, { segment: 1, text: "世", final: false }],
    ended: { reason: "commit", code: "", message: "" },
  });
});

test("stt: bounded: a long final kept whole, the latest segments within the topic's bytes, the oldest ended session let go first", () => {
  const s = sttState();
  const at = `${WS}/st1`;
  sttBegun(s, WS, "st1", SESSION, 1);
  // (one final of a long batch recording: kept whole up to what a transcript may say)
  sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: 0, text: "a".repeat(STT_TEXT_BYTES), final: true });
  let v = sttValue(s.held.get(`${at}/${SESSION}`)!) as { segments: { segment: number; text: string }[] };
  assert.equal(v.segments[0].text.length, STT_TEXT_BYTES, "a 16 KiB final whole");
  sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: 0, text: "a".repeat(STT_TEXT_BYTES + 100), final: true });
  v = sttValue(s.held.get(`${at}/${SESSION}`)!) as { segments: { segment: number; text: string }[] };
  assert.equal(v.segments[0].text.length, STT_TEXT_BYTES, "cut at what a transcript may say");
  for (let i = 1; i <= 21; i++) sttHeard(s, at, "stt.transcript", { sessionId: SESSION, segment: i, text: "字".repeat(600), final: true });
  v = sttValue(s.held.get(`${at}/${SESSION}`)!) as { segments: { segment: number; text: string }[] };
  assert.deepEqual([v.segments.length, v.segments[0].segment, v.segments[v.segments.length - 1].segment], [13, 9, 21], "the latest within 24 KiB of words");
  assert.ok(Buffer.byteLength(JSON.stringify(v)) <= 32 * 1024, "within a topic's 32 KB");
  for (let i = 0; i < STT_HELD; i++) sttBegun(s, WS, "st1", `stt-${String(i).padStart(24, "0")}`, 1);
  assert.equal(s.held.size, STT_HELD);
  sttHeard(s, at, "stt.ended", { sessionId: "stt-000000000000000000000002", reason: "cancel" });
  sttBegun(s, WS, "st1", "stt-aaaaaaaaaaaaaaaaaaaaaaaa", 1);
  assert.ok(!s.held.has(`${at}/stt-000000000000000000000002`), "the ended one let go first");
  assert.equal(sttHeard(s, at, "stt.transcript", { sessionId: "", segment: 0, text: "x", final: true }), null, "no session named");
});

test("stt: the calls go to the station's door while the account and authorization stand", async () => {
  const asked: [string, string, unknown][] = [];
  const begun: string[] = [];
  let gen = 7;
  const env: SttEnv = {
    sub: () => "u-lin",
    gen: () => gen,
    call: (_at: StationAddr, method, path, body, guard) =>
      Effect.suspend(() => {
        asked.push([method, path, body]);
        if (!guard()) return Effect.fail(new CoreError("auth_stale", "stale"));
        return Effect.succeed(path === "/plugins/stt/start" ? { sessionId: SESSION, mode: "stream" } : { ok: true });
      }),
    begun: (ws, st, session, g) => begun.push(`${ws}/${st}/${session}@${g}`),
  };
  const start = parsePlugin("plugin.stt.start", { workspace: WS, station: "st1", id: "monoid.example.stt-stream", encoding: "pcm_s16le" })!;
  assert.deepEqual(await Effect.runPromise(runStt(env, start as never)), { sessionId: SESSION, mode: "stream" });
  assert.deepEqual(asked[0], ["POST", "/plugins/stt/start", { plugin: "monoid.example.stt-stream", encoding: "pcm_s16le", sampleRate: 16000, channels: 1, locale: "", hints: [] }]);
  assert.deepEqual(begun, [`${WS}/st1/${SESSION}@7`]);
  const audio = parsePlugin("plugin.stt.audio", { workspace: WS, station: "st1", sessionId: SESSION, seq: 0, audioBase64: "AAAA", durationMs: 20 })!;
  await Effect.runPromise(runStt(env, audio as never));
  assert.deepEqual(asked[1], ["POST", "/plugins/stt/audio", { sessionId: SESSION, seq: 0, audioBase64: "AAAA", durationMs: 20 }]);
  const end = parsePlugin("plugin.stt.end", { workspace: WS, station: "st1", sessionId: SESSION, reason: "cancel" })!;
  await Effect.runPromise(runStt(env, end as never));
  assert.deepEqual(asked[2], ["POST", "/plugins/stt/end", { sessionId: SESSION, reason: "cancel" }]);
  // (the workspace's authorization moving while the start is under way: nothing held, the call refused)
  const moving: SttEnv = { ...env, call: (at, m, p, b, guard) => Effect.suspend(() => { gen += 1; return env.call(at, m, p, b, guard); }) };
  const r = await Effect.runPromise(Effect.result(runStt(moving, start as never)));
  assert.equal(r._tag, "Failure");
  assert.equal(begun.length, 1, "nothing held of it");
});

test("stt: a piece of audio is never shown under way on `doing`; its start and end are", () => {
  const of = (name: string, params: Record<string, unknown>) => ({ kind: "plugin" as const, call: parsePlugin(name, params)! });
  assert.equal(counts(of("plugin.stt.start", { workspace: WS, station: "st1", id: "monoid.example.stt-stream", encoding: "pcm_s16le" }) as never, "plugin.stt.start"), true);
  assert.equal(counts(of("plugin.stt.audio", { workspace: WS, station: "st1", sessionId: SESSION, seq: 0, audioBase64: "AAAA", durationMs: 20 }) as never, "plugin.stt.audio"), false);
  assert.equal(counts(of("plugin.stt.end", { workspace: WS, station: "st1", sessionId: SESSION, reason: "commit" }) as never, "plugin.stt.end"), true);
});

test("stt: a start answered with an empty session id is a bad answer, nothing held", async () => {
  const begun: string[] = [];
  const env: SttEnv = {
    sub: () => "u-lin",
    gen: () => 1,
    call: () => Effect.succeed({ sessionId: "", mode: "stream" }),
    begun: (ws, st, session, g) => begun.push(`${ws}/${st}/${session}@${g}`),
  };
  const start = parsePlugin("plugin.stt.start", { workspace: WS, station: "st1", id: "monoid.example.stt-stream", encoding: "pcm_s16le" })!;
  const r = await Effect.runPromise(Effect.result(runStt(env, start as never)));
  assert.equal(r._tag === "Failure" && r.failure.code, "bad_response");
  assert.deepEqual(begun, []);
});
