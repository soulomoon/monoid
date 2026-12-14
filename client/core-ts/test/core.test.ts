// The Rust core's core/tests.rs, ported (same names, same checks): the protocol, the calls, the account topics and
// still.fail cloud's events socket, prefs and drafts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { STORAGE_KEY } from "../src/accounts.ts";
import { answer, Core, CREDENTIAL_429_COOLDOWN_MS, CREDENTIAL_ASK_CONCURRENCY, CREDENTIAL_FOR_S, CREDENTIAL_KEY, relaysOf } from "../src/core.ts";
import { SOCKET_IDLE_MS, SOCKET_RETRY_MS } from "../src/sync/cloud.ts";
import { REREAD_WAIT_MS } from "../src/core/execute.ts";
import { run } from "./run.ts";
import { parseCall } from "../src/core/calls.ts";
import { diff } from "../src/delta.ts";
import { CoreError, HostError } from "../src/error.ts";
import { encode } from "../src/ops.ts";
import * as prefs from "../src/prefs.ts";
import { parseClientMessage, TOPICS } from "../src/protocol.ts";
import { TOPIC_SHAPES } from "../src/shapes/schema.ts";
import { EVICT_AFTER_MS } from "../src/store.ts";
import { FakeHost, jsonResponse } from "../src/testing.ts";
import { fromBase64, base64, parseJson, toJsonBytes } from "../src/util.ts";
import { account, apply, call, cloudCore, count, nowS, signIn, stationAnswers, subscribe, v, answers } from "./helpers.ts";
import { current, tr } from "../src/i18n.ts";

/// A draft as written, without the name the core gives it (its own test: draft-id.test.ts).
const noId = ({ id: _, ...d }: any) => d;

const code = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as CoreError).code;
  }
  throw new Error("parsed");
};

test("the_relays_are_the_list_or_the_one_from_before_there_were_several", () => {
  assert.deepEqual(relaysOf({ relay_url: "https://a", relay_urls: ["https://a", "https://b"] }), ["https://a", "https://b"]);
  assert.deepEqual(relaysOf({ relay_url: "https://a" }), ["https://a"]);
  assert.deepEqual(relaysOf({ relay_url: "https://a", relay_urls: [] }), ["https://a"]);
  assert.equal(relaysOf({}), null);
});

test("refreshing_an_account_updates_its_relay_entrances", async () => {
  const host = new FakeHost();
  signIn(host);
  const relay = "https://hong-kong.test";
  const entry = "https://beijing.test:8443";
  let withEntry = false;
  host.onFetch((req) => req.url.endsWith("/v1/me")
    ? jsonResponse(200, { workspaces: [], invitations: [], relay_urls: [relay], relay_entries: withEntry ? [entry] : [], relay_entry_targets: withEntry ? { [entry]: relay } : {} })
    : jsonResponse(404, { error: "not_found" }));
  const core = await Core.create(host, { clock: host.time.clock });
  await host.settle();
  const seen: unknown[] = [];
  core.inner.cloudSync.onRelays = (relays, entries, targets) => seen.push({ relays, entries, targets });
  withEntry = true;
  await run(core.inner.cloudSync.refreshAccount("s1"));
  assert.deepEqual(seen.at(-1), { relays: [relay], entries: [entry], targets: { [entry]: relay } });
  assert.deepEqual(core.inner.cloudSync.entriesNow(), [entry]);
  assert.deepEqual(core.inner.cloudSync.entryTargetsNow(), { [entry]: relay });
  core.close();
});

test("parses_the_client_messages_of_the_protocol", () => {
  assert.deepEqual(parseClientMessage({ id: 7, call: "job.stop", params: { station: "ws1/st1", id: "j1" } }), { kind: "call", id: 7, call: "job.stop", params: { station: "ws1/st1", id: "j1" } });
  assert.deepEqual(parseClientMessage({ id: 1, call: "auth.signOut" }), { kind: "call", id: 1, call: "auth.signOut", params: null });
  assert.deepEqual(parseClientMessage({ id: 4, subscribe: { topic: "chats", scope: "w", mine: true } }), { kind: "subscribe", id: 4, subscribe: { topic: "chats", scope: "w", mine: true } });
  assert.deepEqual(parseClientMessage({ id: 4, subscribe: { topic: "chats", scope: "ws" } }), { kind: "subscribe", id: 4, subscribe: { topic: "chats", scope: "ws", mine: false } });
  assert.deepEqual(parseClientMessage({ id: 5, subscribe: { topic: "chat", station: "w/s", thread: 7 } }), { kind: "subscribe", id: 5, subscribe: { topic: "chat", station: "w/s", thread: 7, session: null } });
  assert.deepEqual(parseClientMessage({ id: 6, subscribe: { topic: "chat", station: "w/s", session: "ds:C1:1.0" } }), { kind: "subscribe", id: 6, subscribe: { topic: "chat", station: "w/s", thread: null, session: "ds:C1:1.0" } });
  assert.deepEqual(parseClientMessage({ id: 6, subscribe: { topic: "chat", station: "w/s", session: "ds:C1:1.0", compact: true } }), { kind: "subscribe", id: 6, subscribe: { topic: "chat", station: "w/s", thread: null, session: "ds:C1:1.0", compact: true } });
  assert.deepEqual(parseClientMessage({ id: 7, subscribe: { topic: "chatJobs", station: "w/s", session: "k", compact: true, summary: true } }), { kind: "subscribe", id: 7, subscribe: { topic: "chatJobs", station: "w/s", thread: null, session: "k", compact: true, summary: true } });
  // The cards of links in a message (a screen's, a station's 共享调试) are asked for by the UIs as any topic is.
  assert.deepEqual(parseClientMessage({ id: 8, subscribe: { topic: "screenCard", station: "w/s", screen: "desktop" } }), { kind: "subscribe", id: 8, subscribe: { topic: "screenCard", station: "w/s", screen: "desktop" } });
  assert.deepEqual(parseClientMessage({ id: 9, subscribe: { topic: "adbCard", station: "w/s" } }), { kind: "subscribe", id: 9, subscribe: { topic: "adbCard", station: "w/s" } });
  assert.deepEqual(parseClientMessage({ id: 8, subscribe: { topic: "session", station: "ws1/st1", key: "k" } }), { kind: "subscribe", id: 8, subscribe: { topic: "session", station: "ws1/st1", key: "k" } });
  assert.deepEqual(parseClientMessage({ id: 2, subscribe: { topic: "accounts" } }), { kind: "subscribe", id: 2, subscribe: { topic: "accounts" } });
  assert.deepEqual(parseClientMessage({ id: 3, subscribe: { topic: "workspace", workspace: "w" } }), { kind: "subscribe", id: 3, subscribe: { topic: "workspace", workspace: "w" } });
  assert.deepEqual(parseClientMessage({ id: 8, unsubscribe: true }), { kind: "unsubscribe", id: 8, unsubscribe: true });
});

test("each_shaped_topic_is_registered_in_the_client_protocol", () => {
  assert.deepEqual(Object.keys(TOPIC_SHAPES).filter((name) => !(name in TOPICS)), []);
});

test("answers_take_the_shapes_of_the_protocol", () => {
  const wire = (m: unknown) => JSON.parse(JSON.stringify(m));
  assert.deepEqual(wire(answer(7, { ok: { url: "u" } })), { id: 7, ok: { url: "u" } });
  assert.deepEqual(wire(answer(7, { ok: null })), { id: 7, ok: null });
  assert.deepEqual(wire(answer(7, { err: new CoreError("forbidden", "没有权限", 403) })), { id: 7, error: { code: "forbidden", message: "没有权限", status: 403 } });
  assert.deepEqual(wire({ id: 8, delta: diff({ t: [1] }, { t: [1, 2] }) }), { id: 8, delta: [{ path: ["t"], append: [2] }] });
  assert.deepEqual(wire(answer(9, { err: new CoreError("unknown_call", "未知调用：x") })), { id: 9, error: { code: "unknown_call", message: "未知调用：x" } });
});

test("unknown_calls_are_refused", () => {
  assert.equal(code(() => parseCall("station.delete", {})), "unknown_call");
  assert.equal(code(() => parseCall("", null)), "unknown_call");
});

test("parses_each_call", () => {
  assert.deepEqual(parseCall("auth.begin", { redirect_uri: "r", return_to: "/", device_name: "Mac" }), { kind: "authBegin", redirectUri: "r", returnTo: "/", deviceName: "Mac" });
  assert.deepEqual(parseCall("auth.complete", { query: "?code=c&state=s" }), { kind: "authComplete", query: "?code=c&state=s" });
  assert.deepEqual(parseCall("auth.signOut", { account: "sub1" }), { kind: "signOut", account: "sub1" });
  assert.deepEqual(parseCall("auth.deleteAccount", { account: "sub1" }), { kind: "deleteAccount", account: "sub1" });
  assert.deepEqual(parseCall("client.error", { source: "android.decode", message: "chat: 读不懂" }), { kind: "clientError", source: "android.decode", message: "chat: 读不懂" });
  assert.deepEqual(parseCall("workspace.rename", { account: "a", workspace: "w", name: "n" }), {
    kind: "op",
    op: { target: { cloud: "a" }, method: "PATCH", path: "/v1/workspaces/w", body: { name: "n" }, fallback: null, effect: { kind: "none" } },
  });
  assert.deepEqual(parseCall("job.stop", { station: "ws/st", id: "j1" }), {
    kind: "op",
    op: { target: { station: "ws/st" }, method: "POST", path: "/jobs/j1/stop", body: null, fallback: null, effect: { kind: "job" } },
  });
  assert.equal(code(() => parseCall("station.request", { station: "ws/st", method: "GET", path: "/sessions" })), "unknown_call");
  assert.equal(code(() => parseCall("cloud.request", { account: "a", method: "GET", path: "/v1/me" })), "unknown_call");
  const hello = new TextEncoder().encode("hello");
  const part = parseCall("station.upload.part", { station: "w/s", id: "abcdefgh12", name: "a.bin", size: 10, offset: 4 }, hello);
  assert.deepEqual({ ...part, bytes: [...(part as { bytes: Uint8Array }).bytes] }, { kind: "stationUploadPart", station: "w/s", id: "abcdefgh12", name: "a.bin", size: 10, offset: 4, bytes: [...new TextEncoder().encode("hello")], progress: false });
  assert.equal((parseCall("station.upload.part", { station: "w/s", id: "abcdefgh12", name: "a.bin", size: 10, offset: 4, progress: true }, hello) as { progress: boolean }).progress, true);
  const upload = parseCall("station.upload", { station: "w/s", name: "a.png" }, hello);
  assert.deepEqual({ ...upload, bytes: [...(upload as { bytes: Uint8Array }).bytes] }, { kind: "stationUpload", station: "w/s", name: "a.png", bytes: [...new TextEncoder().encode("hello")] });
  assert.deepEqual(parseCall("station.file", { station: "w/s", key: "k", name: "a.png" }), { kind: "stationFile", station: "w/s", key: "k", name: "a.png", thumb: false, progress: false, keep: null });
  assert.deepEqual(parseCall("station.file", { station: "w/s", key: "k", name: "a.png", thumb: true }), { kind: "stationFile", station: "w/s", key: "k", name: "a.png", thumb: true, progress: false, keep: null });
  assert.deepEqual(parseCall("station.file", { station: "w/s", key: "k", name: "a.png", progress: true }), { kind: "stationFile", station: "w/s", key: "k", name: "a.png", thumb: false, progress: true, keep: null });
  assert.deepEqual(parseCall("station.file.part", { station: "w/s", key: "k", name: "a.bin", offset: 0, length: 4 }), { kind: "stationFilePart", station: "w/s", key: "k", name: "a.bin", offset: 0, length: 4, progress: false, stream: false, keep: null });
  assert.deepEqual(parseCall("station.file", { station: "w/s", key: "k", name: "a.pdf", keep: true, size: 9 }), { kind: "stationFile", station: "w/s", key: "k", name: "a.pdf", thumb: false, progress: false, keep: 9 });
  assert.deepEqual(parseCall("station.file.part", { station: "w/s", key: "k", name: "a.mp4", offset: 0, length: 4, keep: true, size: 9 }), { kind: "stationFilePart", station: "w/s", key: "k", name: "a.mp4", offset: 0, length: 4, progress: false, stream: false, keep: 9 });
  // (kept only with its size, and never a thumbnail: kept as it is)
  assert.equal((parseCall("station.file", { station: "w/s", key: "k", name: "a.pdf", keep: true }) as { keep: unknown }).keep, null);
  assert.equal((parseCall("station.file", { station: "w/s", key: "k", name: "a.png", thumb: true, keep: true, size: 9 }) as { keep: unknown }).keep, null);
  // `preview` only with `keep` (an image whose size its message says): what the whole-window viewer shows first.
  assert.equal((parseCall("station.file", { station: "w/s", key: "k", name: "a.png", keep: true, size: 9, preview: true }) as { preview?: true }).preview, true);
  assert.equal("preview" in parseCall("station.file", { station: "w/s", key: "k", name: "a.png", preview: true }), false);
  assert.deepEqual(parseCall("drive.read", { station: "w/s", root: "/r", path: "/r/a", offset: 4, length: 4, progress: true }), { kind: "driveRead", station: "w/s", root: "/r", path: "/r/a", offset: 4, length: 4, progress: true, stream: false, keep: null, mtime: null, size: null });
  assert.deepEqual(parseCall("drive.read", { station: "w/s", root: "/r", path: "/r/a", offset: 4, length: 4, stream: true }), { kind: "driveRead", station: "w/s", root: "/r", path: "/r/a", offset: 4, length: 4, progress: false, stream: true, keep: null, mtime: null, size: null });
  assert.deepEqual(parseCall("drive.read", { station: "w/s", root: "/r", path: "/r/a", offset: 0, length: 4, keep: "played", mtime: 9, size: 40 }), { kind: "driveRead", station: "w/s", root: "/r", path: "/r/a", offset: 0, length: 4, progress: false, stream: false, keep: "played", mtime: 9, size: 40 });
  // (kept only as its folder said the file is)
  assert.equal((parseCall("drive.read", { station: "w/s", root: "/r", path: "/r/a", offset: 0, length: 4, keep: "file" }) as { keep: unknown }).keep, null);
  assert.throws(() => parseCall("drive.read", { station: "w/s", root: "/r", path: "/r/a", offset: 0, length: 4, keep: "all", mtime: 9, size: 40 }));
  assert.deepEqual(parseCall("chat.send", { station: "w/s", thread: 7, text: "hi" }), { kind: "chatSend", station: "w/s", thread: 7, text: "hi", attachments: [], quotes: [], client: null });
  assert.deepEqual(parseCall("chat.send", { station: "w/s", thread: 7, text: "hi", client: "android 0.1.1123" }), { kind: "chatSend", station: "w/s", thread: 7, text: "hi", attachments: [], quotes: [], client: "android 0.1.1123" });
  assert.equal(code(() => parseCall("chat.send", { station: "w/s", thread: 7, text: "  \n\t " })), "invalid_params");
  assert.equal(code(() => parseCall("chat.send", { station: "w/s", session: "new:1-1", text: "" })), "invalid_params");
  assert.equal(parseCall("chat.send", { station: "w/s", thread: 7, text: "", attachments: [{ name: "a.txt" }] }).kind, "chatSend");
  assert.equal(parseCall("chat.send", { station: "w/s", session: "new:1-1", text: "", quotes: [{ text: "q" }] }).kind, "chatSendTo");
  assert.equal(parseCall("chat.send", { station: "w/s", thread: 7, text: "", uploads: [{ id: "u1", name: "a.png", size: 4 }] }).kind, "chatSend");
  assert.deepEqual(parseCall("chat.retry", { station: "w/s", thread: 7, id: "out-1" }), { kind: "chatRetry", station: "w/s", thread: 7, id: "out-1" });
  assert.deepEqual(parseCall("chat.discard", { station: "w/s", thread: 7, id: "out-1" }), { kind: "chatDiscard", station: "w/s", thread: 7, id: "out-1" });
  assert.deepEqual(parseCall("chat.older", { station: "w/s", thread: 7 }), { kind: "chatOlder", station: "w/s", thread: 7, rows: null });
  assert.deepEqual(parseCall("chat.older", { station: "w/s", thread: 7, rows: 20 }), { kind: "chatOlder", station: "w/s", thread: 7, rows: 20 });
  assert.deepEqual(parseCall("chat.window", { station: "w/s", session: "k", rows: 30 }), { kind: "chatWindow", station: "w/s", thread: null, session: "k", rows: 30 });
  assert.throws(() => parseCall("chat.window", { station: "w/s", rows: 30 }));
  assert.deepEqual(parseCall("chat.around", { station: "w/s", thread: 7, seq: 3 }), { kind: "chatAround", station: "w/s", thread: 7, seq: 3, ts: null });
  assert.deepEqual(parseCall("chat.around", { station: "w/s", thread: 7, ts: "9.0" }), { kind: "chatAround", station: "w/s", thread: 7, seq: null, ts: "9.0" });
  assert.throws(() => parseCall("chat.around", { station: "w/s", thread: 7 }));
  assert.deepEqual(parseCall("chat.find", { station: "w/s", thread: 7, query: "a b" }), { kind: "chatFind", station: "w/s", thread: 7, query: "a b", bring: false });
  assert.deepEqual(parseCall("chat.bring", { station: "w/s", thread: 7 }), { kind: "chatBring", station: "w/s", thread: 7 });
  assert.deepEqual(parseCall("chat.outline.find", { station: "w/s", thread: 7, query: "a", bring: true }), { kind: "chatOutlineFind", station: "w/s", thread: 7, query: "a", bring: true });
  assert.deepEqual(parseCall("chat.outline.rows", { station: "w/s", thread: 7, seqs: [3, 1] }), { kind: "chatOutlineRows", station: "w/s", thread: 7, seqs: [3, 1] });
  // A hundred seqs at most, each a seq.
  assert.equal(parseCall("chat.outline.rows", { station: "w/s", thread: 7, seqs: Array.from({ length: 100 }, (_, i) => i + 1) }).kind, "chatOutlineRows");
  assert.throws(() => parseCall("chat.outline.rows", { station: "w/s", thread: 7, seqs: Array.from({ length: 101 }, (_, i) => i + 1) }), /invalid length 101, expected at most 100 seqs/);
  assert.throws(() => parseCall("chat.outline.rows", { station: "w/s", thread: 7, seqs: ["1"] }), /expected u64/);
  assert.throws(() => parseCall("chat.outline.rows", { station: "w/s", thread: 7 }), /missing field `seqs`/);
  assert.deepEqual(parseCall("history.older", { station: "w/s", key: "chat:c-1" }), { kind: "historyOlder", station: "w/s", key: "chat:c-1" });
  assert.deepEqual(parseCall("station.measure", { station: "w/s" }), { kind: "stationMeasure", station: "w/s" });
  assert.deepEqual(parseCall("chat.read", { station: "w/s", thread: 7, seq: 12 }), { kind: "chatRead", station: "w/s", thread: 7, seq: 12 });
  assert.equal(code(() => parseCall("chat.send", { station: "w/s", key: "k", text: "hi" })), "invalid_params");
  assert.deepEqual(parseCall("chat.create", { station: "w/s", runtime: "claude", model: "opus", effort: "" }), { kind: "chatCreate", station: "w/s", ask: { runtime: "claude", model: "opus" } });
  assert.deepEqual(parseCall("chat.send", { station: "w/s", session: "new:1-1", text: "hi" }), { kind: "chatSendTo", station: "w/s", session: "new:1-1", text: "hi", attachments: [], quotes: [], client: null });
  assert.deepEqual(parseCall("chat.retry", { station: "w/s", session: "k", id: "out-1" }), { kind: "chatRetryIn", station: "w/s", session: "k", id: "out-1" });
  assert.deepEqual(parseCall("decision.answer", { station: "w/s", thread: 7, seq: 4, option: " 先不改 " }), { kind: "decisionAnswer", station: "w/s", thread: 7, seq: 4, option: "先不改" });
  assert.equal(code(() => parseCall("decision.answer", { station: "w/s", thread: 7, seq: 4, option: " " })), "invalid_params");
  assert.equal(code(() => parseCall("decision.answer", { station: "w/s", thread: 7, option: "x" })), "invalid_params");
  assert.deepEqual(parseCall("decision.reply", { station: "w/s", thread: 7, seq: 4, text: " sk_test_1 " }), { kind: "decisionReply", station: "w/s", thread: 7, seq: 4, text: "sk_test_1", attachments: [], quotes: [] });
  assert.equal(code(() => parseCall("decision.reply", { station: "w/s", thread: 7, seq: 4, text: "  " })), "invalid_params");
  assert.equal(code(() => parseCall("decision.reply", { station: "w/s", thread: 7, text: "x" })), "invalid_params");
  assert.deepEqual(parseCall("chat.discard", { station: "w/s", session: "k", id: "out-1" }), { kind: "chatDiscardIn", station: "w/s", session: "k", id: "out-1" });
});

test("checks_params", () => {
  try {
    parseCall("auth.begin", { redirect_uri: "r" });
    assert.fail("parsed");
  } catch (e) {
    assert.equal((e as CoreError).code, "invalid_params");
    assert.ok((e as CoreError).message.includes("return_to"), (e as CoreError).message);
  }
  assert.equal(code(() => parseCall("auth.signOut", null)), "invalid_params");
  assert.equal(code(() => parseCall("auth.deleteAccount", {})), "invalid_params");
  assert.equal(code(() => parseCall("workspace.rename", { account: "a", name: "n" })), "invalid_params");
  // A file going up carries its bytes beside the call; base64 in it is not taken.
  assert.equal(code(() => parseCall("station.upload", { station: "w/s", name: "n", bytes: "aGVsbG8=" })), "invalid_params");
});

test("migrate_takes_accounts_and_a_32_byte_device_key", () => {
  const key = base64(new Uint8Array(32).fill(7));
  const m = parseCall("migrate", { accounts: [{ sub: "s" }], device: key }) as { accounts: unknown; device: Uint8Array };
  assert.deepEqual([m.accounts, [...m.device]], [[{ sub: "s" }], [...new Uint8Array(32).fill(7)]]);
  assert.deepEqual(parseCall("migrate", { accounts: null }), { kind: "migrate", accounts: null, device: null });
  assert.deepEqual(parseCall("migrate", null), { kind: "migrate", accounts: null, device: null });
  assert.equal(code(() => parseCall("migrate", { device: base64(new Uint8Array(16).fill(1)) })), "invalid_params");
  assert.ok(fromBase64(key));
});

test("a_kept_credential_reaches_the_stations_without_ember_cloud", async () => {
  const host = new FakeHost();
  host.store(STORAGE_KEY, [account("s1", "a@x.com", "阿一", "a", "r", nowS(host) + 3600)]);
  let up = true;
  let asked = 0;
  let tried = 0;
  host.onFetch((req) => {
    const path = req.url.replace("https://stillfail.test", "");
    if (path === "/v1/workspaces/ws/credential") tried++;
    if (!up) throw new HostError("offline");
    if (path === "/v1/me") return jsonResponse(200, { workspaces: [{ id: "ws", name: "W" }], invitations: [], relay_url: "https://relay.test" });
    if (path === "/v1/workspaces/ws/credential") {
      asked++;
      return jsonResponse(200, { credential: `c${asked}`, issued_at: nowS(host), expires_at: nowS(host) + 30 * 86400, relay_url: "https://relay.test" });
    }
    return jsonResponse(404, { error: "not_found" });
  });
  const core = await Core.create(host, { clock: host.time.clock });
  const inner = core.inner;
  const credential = (fresh: boolean) => run(inner.cloudSync.credential("ws", "dev", fresh, null));
  const kept = (c: object, device = "dev") => toJsonBytes({ device, ...c });
  assert.equal((await credential(false)).credential, "c1");
  assert.equal((await credential(false)).credential, "c1");
  assert.equal(asked, 1);
  assert.equal((await credential(true)).credential, "c2");
  const old = { credential: "old", issued_at: nowS(host) - 2 * 86400, expires_at: nowS(host) + 28 * 86400, relay_url: "https://relay.test" };
  host.store(`${CREDENTIAL_KEY}/s1/ws`, kept(old));
  up = false;
  assert.equal((await credential(false)).credential, "old");
  await assert.rejects(credential(true));
  host.store(`${CREDENTIAL_KEY}/s1/ws`, kept({ ...old, expires_at: nowS(host) - 1 }));
  await assert.rejects(credential(false));
  host.store(`${CREDENTIAL_KEY}/s1/ws`, kept(old));
  up = true;
  // A day old: served at once, the new one asked for beside it, not waited on.
  const release = host.hold("/v1/workspaces/ws/credential");
  assert.equal(await Promise.race([credential(false).then((c) => c.credential), host.settle().then(() => "waited on still.fail cloud")]), "old");
  release();
  await host.settle();
  assert.equal(asked, 3);
  assert.equal((await credential(false)).credential, "c3");
  // Kept from before the cloud gave relay tokens, an hour old (a device key not asked for this run): served, and asked
  // for again beside it once a run; an ask that failed (offline) is asked again; the cloud giving none, nothing more asked.
  const hourOld = { credential: "tokenless", issued_at: nowS(host) - 3600, expires_at: nowS(host) + 29 * 86400, relay_url: "https://relay.test" };
  const other = () => run(inner.cloudSync.credential("ws", "dev2", false, null));
  host.store(`${CREDENTIAL_KEY}/s1/ws`, kept(hourOld, "dev2"));
  const askedBefore = asked;
  const triedBefore = tried;
  up = false;
  assert.equal((await other()).credential, "tokenless");
  await host.settle();
  assert.equal([tried - triedBefore, asked - askedBefore].join(), "1,0", "asked beside it, the cloud out of reach");
  up = true;
  assert.equal((await other()).credential, "tokenless");
  await host.settle();
  assert.equal(asked, askedBefore + 1, "asked again beside it");
  host.store(`${CREDENTIAL_KEY}/s1/ws`, kept(hourOld, "dev2"));
  assert.equal((await other()).credential, "tokenless");
  await host.settle();
  assert.equal(asked, askedBefore + 1, "once a run");
  host.store(`${CREDENTIAL_KEY}/s1/ws`, kept(old, "other"));
  assert.equal((await credential(false)).credential, "c5");
  await run(inner.accounts.signOut("s1"));
  await host.time.pass(10);
  assert.equal(host.stored(`${CREDENTIAL_KEY}/s1/ws`), undefined);
  core.close();
});

test("every_endpoints_credential_is_kept_when_they_are_answered_together", async () => {
  const host = new FakeHost();
  host.store(STORAGE_KEY, [account("s1", "a@x.com", "阿一", "a", "r", nowS(host) + 3600)]);
  const asked: string[] = [];
  host.onFetch((req) => {
    const path = req.url.replace("https://stillfail.test", "");
    if (path === "/v1/me") return jsonResponse(200, { workspaces: [{ id: "ws", name: "W" }], invitations: [], relay_url: "https://relay.test" });
    if (path === "/v1/workspaces/ws/credential") {
      const device = (parseJson(req.body!) as { device: string }).device;
      asked.push(device);
      return jsonResponse(200, { credential: `c-${device}`, issued_at: nowS(host), expires_at: nowS(host) + 30 * 86400, relay_url: "https://relay.test" });
    }
    return jsonResponse(404, { error: "not_found" });
  });
  // Kept credentials are read and written as a phone's or a browser's storage does, later than asked: what another
  // fiber does meanwhile comes between the reading and the writing.
  const storageGet = host.storageGet.bind(host);
  host.storageGet = (key) => Effect.andThen(Effect.yieldNow, storageGet(key));
  const core = await Core.create(host, { clock: host.time.clock });
  const inner = core.inner;
  // Every way the workspace is reached, each an endpoint of its own beside the mesh's: 16 relays, lan, tailnet, fences.
  const endpoints = Array.from({ length: 16 }, (_, i) => `endpoint-${i}`);
  const all = () => run(Effect.all(endpoints.map((d) => inner.cloudSync.credential("ws", d, false, "main")), { concurrency: "unbounded" }));
  const first = await all();
  assert.deepEqual(first.map((c) => c.credential), endpoints.map((d) => `c-${d}`));
  assert.deepEqual([...asked].sort(), [...endpoints].sort(), "each endpoint asked once");
  const kept = parseJson(host.stored(`${CREDENTIAL_KEY}/s1/ws/others`)!) as { device: string }[];
  assert.deepEqual(kept.map((k) => k.device).sort(), [...endpoints].sort(), "none written over, none pushed out");
  // Dialled again together: every one served from what is kept, the cloud not asked.
  const again = await all();
  assert.deepEqual(again.map((c) => c.credential), endpoints.map((d) => `c-${d}`));
  assert.equal(asked.length, endpoints.length);
  core.close();
});

test("credential_asks_are_paced_and_cool_down_after_429", async () => {
  // (production 2026-11-23: a device dialling every endpoint at once was refused 379 times in 4 minutes, asking again
  // the moment it was refused, and the account's other requests were refused with it)
  const host = new FakeHost();
  host.store(STORAGE_KEY, [account("s1", "a@x.com", "阿一", "a", "r", nowS(host) + 3600)]);
  const asked: string[] = [];
  let limited = true;
  host.onFetch((req) => {
    const path = req.url.replace("https://stillfail.test", "");
    if (path === "/v1/me") return jsonResponse(200, { workspaces: [{ id: "ws", name: "W" }], invitations: [], relay_url: "https://relay.test" });
    if (path === "/v1/workspaces/ws/credential") {
      const device = (parseJson(req.body!) as { device: string }).device;
      asked.push(device);
      if (limited) return jsonResponse(429, { error: "rate_limited" });
      return jsonResponse(200, { credential: `c-${device}`, issued_at: nowS(host), expires_at: nowS(host) + 30 * 86400, relay_url: "https://relay.test" });
    }
    return jsonResponse(404, { error: "not_found" });
  });
  const core = await Core.create(host, { clock: host.time.clock });
  const inner = core.inner;
  const endpoints = Array.from({ length: 12 }, (_, i) => `endpoint-${i}`);
  const all = () => run(Effect.all(endpoints.map((d) => Effect.result(inner.cloudSync.credential("ws", d, false, "main"))), { concurrency: "unbounded" }));
  // The first asks held out: only so many go at once.
  const releases = Array.from({ length: CREDENTIAL_ASK_CONCURRENCY }, () => host.hold("/v1/workspaces/ws/credential"));
  const first = all();
  await host.settle();
  assert.equal(asked.length, CREDENTIAL_ASK_CONCURRENCY, "only so many out at once");
  for (const release of releases) release();
  const refused = await first;
  assert.deepEqual(refused.map((r) => (r._tag === "Failure" ? r.failure.status : 200)), endpoints.map(() => 429));
  assert.equal(asked.length, CREDENTIAL_ASK_CONCURRENCY, "the rest waiting their turn ask nothing once refused");
  // Within the cool-down: refused here, the cloud not asked.
  const again = await run(Effect.result(inner.cloudSync.credential("ws", "endpoint-0", false, "main")));
  assert.equal(again._tag === "Failure" ? again.failure.status : 200, 429);
  assert.equal(asked.length, CREDENTIAL_ASK_CONCURRENCY);
  // After it: asked again, and answered.
  limited = false;
  await host.time.pass(CREDENTIAL_429_COOLDOWN_MS);
  const answered = await all();
  assert.deepEqual(answered.map((r) => (r._tag === "Success" ? r.success.credential : r.failure.code)), endpoints.map((d) => `c-${d}`));
  assert.equal(asked.length, CREDENTIAL_ASK_CONCURRENCY + endpoints.length);
  core.close();
});

test("a_credential_answered_after_another_was_refused_keeps_the_cool_down", async () => {
  // (asks out together across the cloud's limit: the one refused answers at once, the one let through later, from the
  // Directory; its answer must not end the cool-down the refusal began)
  const host = new FakeHost();
  host.store(STORAGE_KEY, [account("s1", "a@x.com", "阿一", "a", "r", nowS(host) + 3600)]);
  const asked: string[] = [];
  host.onFetch((req) => {
    const path = req.url.replace("https://stillfail.test", "");
    if (path === "/v1/me") return jsonResponse(200, { workspaces: [{ id: "ws", name: "W" }], invitations: [], relay_url: "https://relay.test" });
    if (path === "/v1/workspaces/ws/credential") {
      const device = (parseJson(req.body!) as { device: string }).device;
      asked.push(device);
      if (device === "refused") return jsonResponse(429, { error: "rate_limited" });
      return jsonResponse(200, { credential: `c-${device}`, issued_at: nowS(host), expires_at: nowS(host) + 30 * 86400, relay_url: "https://relay.test" });
    }
    return jsonResponse(404, { error: "not_found" });
  });
  const core = await Core.create(host, { clock: host.time.clock });
  const inner = core.inner;
  const release = host.hold("/v1/workspaces/ws/credential");
  const through = run(inner.cloudSync.credential("ws", "through", false, "main"));
  await host.settle();
  const refused = await run(Effect.result(inner.cloudSync.credential("ws", "refused", false, "main")));
  assert.equal(refused._tag === "Failure" ? refused.failure.status : 200, 429);
  release();
  assert.equal((await through).credential, "c-through");
  assert.deepEqual(asked, ["through", "refused"]);
  const next = await run(Effect.result(inner.cloudSync.credential("ws", "next", false, "main")));
  assert.equal(next._tag === "Failure" ? next.failure.status : 200, 429, "still cooling down");
  assert.deepEqual(asked, ["through", "refused"], "nothing asked of the cloud");
  core.close();
});

test("stale_kept_credential_skips_background_renewal_during_429_cooldown", async () => {
  const host = new FakeHost();
  host.store(STORAGE_KEY, [account("s1", "a@x.com", "阿一", "a", "r", nowS(host) + 3 * 86400)]);
  const asked: string[] = [];
  let limited = false;
  host.onFetch((req) => {
    const path = req.url.replace("https://stillfail.test", "");
    if (path === "/v1/me") return jsonResponse(200, { workspaces: [{ id: "ws", name: "W" }], invitations: [], relay_url: "https://relay.test" });
    if (path === "/v1/workspaces/ws/credential") {
      const device = (parseJson(req.body!) as { device: string }).device;
      asked.push(device);
      if (limited) return jsonResponse(429, { error: "rate_limited" });
      return jsonResponse(200, { credential: `c-${asked.length}`, issued_at: nowS(host), expires_at: nowS(host) + 30 * 86400, relay_url: "https://relay.test" });
    }
    return jsonResponse(404, { error: "not_found" });
  });
  const core = await Core.create(host, { clock: host.time.clock });
  const inner = core.inner;
  assert.equal((await run(inner.cloudSync.credential("ws", "dev", false, null))).credential, "c-1");
  host.advance((CREDENTIAL_FOR_S + 60) * 1000);
  // Another endpoint's ask refused for too many: the account cools down.
  limited = true;
  const refused = await run(Effect.result(inner.cloudSync.credential("ws", "endpoint", false, "dev")));
  assert.equal(refused._tag === "Failure" ? refused.failure.status : 200, 429);
  assert.deepEqual(asked, ["dev", "endpoint"]);
  // A day old, read meanwhile: it serves, and nothing is asked beside it.
  limited = false;
  assert.equal((await run(inner.cloudSync.credential("ws", "dev", false, null))).credential, "c-1");
  await host.settle();
  assert.deepEqual(asked, ["dev", "endpoint"]);
  // Once cooled down: it still serves, and its renewal is asked beside it.
  await host.time.pass(CREDENTIAL_429_COOLDOWN_MS);
  assert.equal((await run(inner.cloudSync.credential("ws", "dev", false, null))).credential, "c-1");
  await host.settle();
  assert.deepEqual(asked, ["dev", "endpoint", "dev"]);
  assert.equal((await run(inner.cloudSync.credential("ws", "dev", false, null))).credential, "c-3");
  core.close();
});

test("a_credential_answered_after_its_account_signed_out_is_not_kept", async () => {
  const host = new FakeHost();
  host.store(STORAGE_KEY, [account("s1", "a@x.com", "阿一", "a", "r", nowS(host) + 3600)]);
  host.onFetch((req) => {
    const path = req.url.replace("https://stillfail.test", "");
    if (path === "/v1/me") return jsonResponse(200, { workspaces: [{ id: "ws", name: "W" }], invitations: [], relay_url: "https://relay.test" });
    if (path === "/v1/workspaces/ws/credential") return jsonResponse(200, { credential: "c", issued_at: nowS(host), expires_at: nowS(host) + 30 * 86400, relay_url: "https://relay.test" });
    return jsonResponse(404, { error: "not_found" });
  });
  const core = await Core.create(host, { clock: host.time.clock });
  const inner = core.inner;
  await run(inner.cloudSync.credential("ws", "dev", false, null));
  const release = host.hold("/v1/workspaces/ws/credential");
  const asking = run(Effect.result(inner.cloudSync.credential("ws", "endpoint", false, "main")));
  await host.settle();
  await run(inner.accounts.signOut("s1"));
  await host.time.pass(10);
  release();
  await asking;
  await host.settle();
  assert.equal(host.stored(`${CREDENTIAL_KEY}/s1/ws`), undefined);
  assert.equal(host.stored(`${CREDENTIAL_KEY}/s1/ws/others`), undefined);
  core.close();
});

test("an_accounts_devices_are_a_topic_read_again_after_a_write", async () => {
  const { host, core } = await cloudCore();
  const ui = core.connect();
  const values = new Map();
  subscribe(core, ui, 1, { topic: "loginSessions", account: "s1" });
  await host.settle();
  apply(host, values);
  assert.deepEqual(values.get(1), [{ id: "d1", current: true }]);
  const before = count(host, "/v1/auth/sessions");
  call(core, ui, 2, "loginSession.revoke", { account: "s1", id: "d2" });
  await host.settle();
  assert.equal(count(host, "/v1/auth/sessions"), before + 1);
  core.close();
});

test("a_write_answers_once_the_reads_after_it_have_had_their_while_and_they_go_on", async () => {
  const { host, core } = await cloudCore();
  const ui = core.connect();
  await host.settle();
  host.takeEmitted();
  // The account's sign-ins read again after the write (no event tells them) do not answer (a link where nothing comes).
  const release = host.hold("/v1/auth/sessions");
  const before = count(host, "/v1/auth/sessions");
  call(core, ui, 2, "loginSession.revoke", { account: "s1", id: "d2" });
  await host.settle();
  assert.equal(count(host, "/v1/auth/sessions"), before + 1);
  assert.equal(answers(host.takeEmitted(), 2), undefined);
  await host.time.pass(REREAD_WAIT_MS);
  assert.ok("ok" in (answers(host.takeEmitted(), 2) ?? {}));
  // The read goes on after the answer: what it brings is held as it comes.
  release();
  await host.settle();
  assert.equal(count(host, "/v1/auth/sessions"), before + 1);
  core.close();
});

test("what_a_person_does_is_under_way_until_it_answers_and_reads_are_not", async () => {
  const { host, core } = await cloudCore();
  const ui = core.connect();
  const values = new Map();
  subscribe(core, ui, 1, { topic: "doing" });
  await host.settle();
  apply(host, values);
  assert.deepEqual(values.get(1), { doing: [] });
  call(core, ui, 2, "loginSession.revoke", { account: "s1", id: "d2" });
  call(core, ui, 3, "account.referral", { account: "s1" });
  const doing = core.inner.doing.value(() => false) as { doing: Record<string, unknown>[] };
  assert.equal(doing.doing.length, 1);
  assert.equal(doing.doing[0].call, "loginSession.revoke");
  assert.deepEqual(doing.doing[0].params, { account: "s1", id: "d2" });
  await host.settle();
  apply(host, values);
  assert.deepEqual(values.get(1), { doing: [] });
  core.close();
});

test("what_was_known_shows_after_a_restart_with_no_network", async () => {
  const { host, core } = await cloudCore();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "workspaces" });
  subscribe(core, ui, 2, { topic: "workspace", workspace: "ws" });
  await host.settle();
  core.close();
  host.takeEmitted();
  host.onFetch(() => jsonResponse(503, { error: "unavailable" }));
  const again = await Core.create(host, { clock: host.time.clock });
  const ui2 = again.connect();
  const values = new Map();
  subscribe(again, ui2, 1, { topic: "workspaces" });
  subscribe(again, ui2, 2, { topic: "workspace", workspace: "ws" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1)[0].workspaces[0].id, "ws");
  assert.equal(v(values, 1)[0].loaded, false);
  assert.equal(v(values, 2).stations[0].id, "st");
  // (The chats view's `me` from what was kept: views.ts, below.)
  assert.equal(again.inner.workspaces.owner("ws"), "s1");
  again.close();
});

test("account_topics_follow_the_cloud_socket", async () => {
  const { host, core } = await cloudCore();
  const ui = core.connect();
  const values = new Map();
  subscribe(core, ui, 1, { topic: "workspaces" });
  subscribe(core, ui, 2, { topic: "workspace", workspace: "ws" });
  await host.settle();
  assert.deepEqual(
    host.sockets.map((s) => [s.url, s.protocols]),
    [["wss://stillfail.test/v1/events", ["stillfail-events", "stillfail-token.fresh-1"]]],
  );
  assert.deepEqual([count(host, "/v1/me"), count(host, "/v1/workspaces/ws")], [1, 1]);
  apply(host, values);
  assert.equal(v(values, 1)[0].workspaces[0].id, "ws");
  assert.equal(v(values, 1)[0].loaded, true);
  assert.equal(v(values, 2).stations[0].id, "st");
  await host.time.pass((EVICT_AFTER_MS * 5) / 4, 500);
  assert.equal(host.openSockets("/v1/events"), 1);
  core.close();
});

test("a_refused_socket_still_reads_the_topics_and_retries_with_backoff", async () => {
  const { host, core } = await cloudCore();
  host.refuseSockets = true;
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "workspaces" });
  await host.settle();
  assert.equal(count(host, "/v1/me"), 1, "read although the socket did not open");
  await host.time.pass(SOCKET_RETRY_MS * 7, 50);
  const doubling = [1_000, 2_000, 4_000];
  for (const wait of host.time.sleeps) if (doubling[0] === wait) doubling.shift();
  assert.deepEqual(doubling, [], JSON.stringify(host.time.sleeps));
  assert.equal(count(host, "/v1/me"), 1, "failed retries read nothing");
  host.refuseSockets = false;
  await host.time.pass(SOCKET_RETRY_MS * 10, 50);
  await host.settle();
  assert.equal(host.openSockets("/v1/events"), 1);
  assert.equal(count(host, "/v1/me"), 2, "read again once it opened");
  core.close();
});

test("back_after_being_away_a_socket_waiting_to_retry_tries_at_once", async () => {
  const { host, core } = await cloudCore();
  host.refuseSockets = true;
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "workspaces" });
  await host.settle();
  await host.time.pass(SOCKET_RETRY_MS * 40, 100);
  host.refuseSockets = false;
  assert.equal(host.openSockets("/v1/events"), 0);
  host.takeEmitted();
  call(core, ui, 9, "client.wake", { away: 60_000 });
  await host.time.pass(0);
  assert.equal(host.openSockets("/v1/events"), 1);
  assert.ok(host.takeEmitted().some(([, m]) => JSON.stringify(m) === JSON.stringify({ id: 9, ok: {} })));
  core.close();
});

/// 2026-10-30: a phone's links all went at once every few minutes, taken for the app frozen off screen with nothing to
/// say so. Every return is said, with how long it was away.
test("back_on_screen_is_said_with_how_long_it_was_away", async () => {
  const { host, core } = await cloudCore();
  const spans: { name: string; at: Record<string, unknown> }[] = [];
  core.inner.tracer.setExport((body) =>
    Effect.sync(() => {
      for (const r of (JSON.parse(new TextDecoder().decode(body)) as { resourceSpans: { scopeSpans: { spans: { name: string; attributes: { key: string; value: Record<string, unknown> }[] }[] }[] }[] }).resourceSpans)
        for (const sc of r.scopeSpans)
          for (const sp of sc.spans) spans.push({ name: sp.name, at: Object.fromEntries(sp.attributes.map((a) => [a.key, Object.values(a.value)[0]])) });
    }),
  );
  const ui = core.connect();
  call(core, ui, 8, "client.reports", { on: true });
  call(core, ui, 9, "client.wake", { away: 60_000 });
  call(core, ui, 10, "client.wake", { away: 0, network: true });
  await host.time.pass(0);
  core.inner.tracer.flush();
  await host.time.pass(0);
  assert.deepEqual(spans.filter((s) => s.name === "client.wake").map((s) => s.at), [
    { "stillfail.away_ms": "60000", "stillfail.reset": true },
    { "stillfail.away_ms": "0", "stillfail.network": true, "stillfail.reset": true },
  ]);
  core.close();
});

test("UI fault spans never include an arbitrary fault message", async () => {
  const { host, core } = await cloudCore();
  const spans: { name: string; at: Record<string, unknown> }[] = [];
  core.inner.tracer.setExport((body) => Effect.sync(() => {
    for (const r of (JSON.parse(new TextDecoder().decode(body)) as { resourceSpans: { scopeSpans: { spans: { name: string; attributes: { key: string; value: Record<string, unknown> }[] }[] }[] }[] }).resourceSpans)
      for (const sc of r.scopeSpans)
        for (const sp of sc.spans) spans.push({ name: sp.name, at: Object.fromEntries(sp.attributes.map((a) => [a.key, Object.values(a.value)[0]])) });
  }));
  try {
    const ui = core.connect();
    call(core, ui, 0, "client.reports", { on: true });
    call(core, ui, 1, "client.error", { source: "ui_fault", message: "Ctx::editor: /sentinel-private-folder/secret.txt" });
    call(core, ui, 2, "client.error", { source: "ui_fault", message: "editor field reused" });
    call(core, ui, 3, "client.error", { source: "android.decode", message: "a safe unrelated diagnostic" });
    call(core, ui, 4, "client.error", { source: "ui_fault", message: "editor field reused /another-secret" });
    call(core, ui, 5, "client.error", { source: "ui_fault", message: "editor field already in tree" });
    call(core, ui, 6, "client.error", { source: "ui_fault", message: "tree field reused" });
    call(core, ui, 7, "client.error", { source: "ui_fault", message: "scene layer conflict" });
    call(core, ui, 8, "client.error", { source: "ui_fault", message: "panel cannot be presented" });
    call(core, ui, 9, "client.error", { source: "ui_fault", message: "chat sent unseen: listed=1 row=0 staged=1 held=0 sending=0" });
    call(core, ui, 10, "client.error", { source: "ui_fault", message: "chat sent unseen" });
    // (the app's own and invar's, as categories; their words as a fault says them, or a category with more after it, are
    // no category: told as the first "UI fault" was, once a minute)
    const added = ["first page read undeclared", "parked source raw read", "effect in watch", "effect in computed", "native view reused", "stream reused", "native grab in progress", "recursive room layout", "raised node nested", "binding left without frame", "shared key conflict"];
    added.forEach((message, i) => call(core, ui, 11 + i, "client.error", { source: "ui_fault", message }));
    const unsorted = [
      "first_page_node (stillfail/src/sfapp/app.mbt): the first page reads sentinel-topic {\"station\":\"sentinel-station\"}, which the shell's function it opens by (sfapp's home_opens, sfdesk's frame_opens) does not say",
      "parked-source-raw-read: sentinel-topic",
      "[EFFECT_IN_WATCH] An effect made as a frame is read (a build, an after_build, a Ctx::tell) is let go as the next frame is read. Effect made at /sentinel-private-folder/view.pion:12. Fix: make it in a handler, or in @signals.untracked with its owner set (@signals.set_owner).",
      "NativeView::grab_frame: view 4242 grabs a frame already: one at a time, its `grabbed` taken first",
      "shared: sentinel-shared made while another of it lives",
      "shared key conflict sentinel-shared",
      "effect in watch\n/sentinel-private-folder",
      " stream reused",
      "",
      // (a place no entry sorts, its words with a place and a line: UI fault still)
      "style_node at /sentinel-private-folder/view.pion:4242: radius=Around is laid on no node",
    ];
    unsorted.forEach((message, i) => call(core, ui, 30 + i, "client.error", { source: "ui_fault", message }));
    // (another source's words are its own, as before: only a UI fault's are sorted)
    call(core, ui, 40, "client.error", { source: "ui_hang", message: "parked-source-raw-read: hang-topic" });
    await host.time.pass(0);
    core.inner.tracer.flush();
    await host.time.pass(0);
    assert.deepEqual(spans.filter((s) => s.name === "client.error").map((s) => [s.at["stillfail.source"], s.at["exception.message"]]), [
      ["ui_fault", "UI fault"],
      ["ui_fault", "editor field reused"],
      ["android.decode", "a safe unrelated diagnostic"],
      ["ui_fault", "editor field already in tree"],
      ["ui_fault", "tree field reused"],
      ["ui_fault", "scene layer conflict"],
      ["ui_fault", "panel cannot be presented"],
      ["ui_fault", "chat sent unseen: listed=1 row=0 staged=1 held=0 sending=0"],
      ["ui_fault", "chat sent unseen"],
      ...added.map((message) => ["ui_fault", message]),
      ["ui_hang", "parked-source-raw-read: hang-topic"],
    ]);
    // (what is said as stillfail.message is what exception.message says, a category or another source's words alone)
    assert.ok(spans.filter((s) => s.name === "client.error").every((s) => s.at["stillfail.message"] === s.at["exception.message"]));
    assert.deepEqual([...core.inner.reported.keys()].filter((key) => key.startsWith("ui_fault\u0000")).map((key) => key.slice("ui_fault\u0000".length)).sort(), [
      "UI fault", "editor field reused", "editor field already in tree", "tree field reused", "scene layer conflict", "panel cannot be presented",
      "chat sent unseen: listed=1 row=0 staged=1 held=0 sending=0", "chat sent unseen", ...added,
    ].sort());
    assert.ok([...core.inner.reported.keys()].every((key) => !key.includes("sentinel") && !key.includes("another-secret") && !key.includes("4242")));
  } finally { core.close(); }
});

test("a_socket_that_answered_pings_and_went_silent_is_opened_again", async () => {
  const { host, core } = await cloudCore();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "workspaces" });
  await host.settle();
  const opened = host.sockets.length;
  assert.equal(host.openSockets("/v1/events"), 1);
  await host.time.pass(SOCKET_IDLE_MS / 2, 500);
  assert.equal(host.sockets.length, opened);
  host.socketSend("/v1/events", "pong");
  await host.time.pass(SOCKET_IDLE_MS / 2, 500);
  assert.equal(host.sockets.length, opened, "answered a while ago: still there");
  await host.time.pass(SOCKET_IDLE_MS, 500);
  assert.equal(host.sockets.length, opened + 1, "silent past its pings: opened again");
  assert.equal(host.openSockets("/v1/events"), 1);
  core.close();
});

test("a_released_app_says_nothing_of_a_channel", async () => {
  const { host, core } = await cloudCore();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "workspaces" });
  await host.settle();
  assert.ok(count(host, "/v1/me") > 0);
  assert.ok(host.requests.every((r) => r.headers.every(([k]) => k !== "x-stillfail-channel")));
  const values = new Map();
  apply(host, values);
  assert.deepEqual([v(values, 1)[0].beta, v(values, 1)[0].blocked], [undefined, undefined]);
  core.close();
});

test("the_network_changing_opens_the_socket_again_at_once", async () => {
  const { host, core } = await cloudCore();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "workspaces" });
  await host.settle();
  const opened = host.sockets.length;
  host.socketSend("/v1/events", "pong");
  await host.time.pass(0);
  call(core, ui, 9, "client.wake", { away: 0, network: true });
  await host.time.pass(0);
  assert.equal(host.sockets.length, opened + 1);
  assert.equal(host.openSockets("/v1/events"), 1);
  assert.equal(host.resets, 1, "the host let its connections go");
  core.close();
});

async function stationCore() {
  const host = new FakeHost();
  signIn(host);
  stationAnswers(host, () => jsonResponse(404, {}));
  const core = await Core.create(host, { clock: host.time.clock, sample: 0 });
  return { host, core };
}

test("workspace order and those kept on the rail survive a restart and a malformed patch leaves them intact", async () => {
  const { host, core } = await stationCore();
  const ui = core.connect();
  const order = ["w2", "w1"];
  const pinned = ["w1"];
  call(core, ui, 1, "prefs.set", { workspaceOrder: order, workspacePinned: pinned });
  await host.settle();
  call(core, ui, 2, "prefs.set", { workspaceOrder: ["w1", 1] });
  call(core, ui, 4, "prefs.set", { workspacePinned: ["w2", 1] });
  await host.settle();
  assert.ok(host.emitted.some(([, m]) => "id" in m && m.id === 2 && "error" in m));
  assert.ok(host.emitted.some(([, m]) => "id" in m && m.id === 4 && "error" in m));
  await run(core.inner.data.written);
  core.close();
  const reopened = await Core.create(host, { clock: host.time.clock, sample: 0 });
  const ui2 = reopened.connect();
  subscribe(reopened, ui2, 3, { topic: "prefs" });
  await host.settle();
  const values = new Map();
  apply(host, values);
  assert.deepEqual(v(values, 3).workspaceOrder, order);
  assert.deepEqual(v(values, 3).workspacePinned, pinned);
  reopened.close();
});

test("workspaces in windows of their own survive a restart and a malformed patch leaves them intact", async () => {
  const { host, core } = await stationCore();
  const ui = core.connect();
  const windows = ["w2"];
  call(core, ui, 1, "prefs.set", { workspaceWindows: windows });
  await host.settle();
  call(core, ui, 2, "prefs.set", { workspaceWindows: "w1" });
  await host.settle();
  assert.ok(host.emitted.some(([, m]) => "id" in m && m.id === 2 && "error" in m));
  await run(core.inner.data.written);
  core.close();
  const reopened = await Core.create(host, { clock: host.time.clock, sample: 0 });
  const ui2 = reopened.connect();
  subscribe(reopened, ui2, 3, { topic: "prefs" });
  await host.settle();
  const values = new Map();
  apply(host, values);
  assert.deepEqual(v(values, 3).workspaceWindows, windows);
  reopened.close();
});

test("removed legacy shortcuts are kept per workspace on the device", async () => {
  const { host, core } = await stationCore();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "prefs" });
  await host.settle();
  const removed = JSON.stringify([{ station: "w1/s1", root: "/docs", path: "", name: "" }]);
  call(core, ui, 2, "prefs.set", { driveFavoritesHidden: { w1: removed, w2: "[]" } });
  call(core, ui, 3, "prefs.set", { driveFavoritesHidden: { w2: null } });
  await host.settle();
  const values = new Map();
  apply(host, values);
  assert.deepEqual(v(values, 1).driveFavoritesHidden, { w1: removed });
  await run(core.inner.data.written);
  core.close();
  const reopened = await Core.create(host, { clock: host.time.clock, sample: 0 });
  const ui2 = reopened.connect();
  subscribe(reopened, ui2, 1, { topic: "prefs" });
  await host.settle();
  const after = new Map();
  apply(host, after);
  assert.deepEqual(v(after, 1).driveFavoritesHidden, { w1: removed });
  reopened.close();
});

test("what_changes_while_no_page_shows_goes_out_as_one_difference_once_one_shows_again", async () => {
  const { host, core } = await stationCore();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "prefs" });
  subscribe(core, ui, 2, { topic: "notify" });
  call(core, ui, 3, "client.focus", { visible: true, focused: true });
  await host.settle();
  const values = new Map();
  apply(host, values);
  // The app behind (a phone's draws nothing then and keeps every message for its first frame back): what changes
  // meanwhile waits, however often it changes.
  call(core, ui, 4, "client.focus", { visible: false, focused: false });
  await host.settle();
  apply(host, values);
  const sent = (id: number) => host.emitted.filter(([, m]) => (m as { id?: number }).id === id).length;
  for (let n = 0; n < 30; n++) {
    prefs.chatOpened(core.inner.data, `w${n}/st`, `k${n}`);
    await host.settle();
  }
  assert.equal(sent(1), 0);
  // What the app acts on while behind still goes (its notices).
  call(core, ui, 5, "notify.set", { on: false });
  await host.settle();
  assert.equal(sent(2), 1);
  // Shown again: one difference, to what the core holds now.
  call(core, ui, 6, "client.focus", { visible: true, focused: true });
  await host.settle();
  assert.equal(sent(1), 1);
  apply(host, values);
  assert.equal(Object.keys(v(values, 1).openChat).length, 30);
  assert.equal(v(values, 2).on, false);
  core.close();
});

test("prefs_are_kept_on_the_device_and_moved_in_once_without_writing_over", async () => {
  const { host, core } = await stationCore();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "prefs" });
  await host.settle();
  const values = new Map();
  apply(host, values);
  assert.deepEqual([v(values, 1).onlyMine, v(values, 1).appearance, v(values, 1).rowPicture], [false, "system", "auto"]);
  assert.equal(v(values, 1).device.app, "");
  let id = 0;
  const set = (n: number, params: unknown) => call(core, ui, n, "prefs.set", params);
  set(2, { onlyMine: true, appearance: "dark", lastChat: { w1: "/w/w1/s/st/chats/k1", ws: "/w/ws/new" }, chatTabs: { "ws/st:t": { tabs: ["k1"], active: "k1" } } });
  await host.settle();
  apply(host, values);
  assert.deepEqual([v(values, 1).onlyMine, v(values, 1).appearance], [true, "dark"]);
  assert.deepEqual(v(values, 1).chatTabs["ws/st:t"], { tabs: ["k1"], active: "k1" });
  set(20, { onlyWatching: true });
  await host.settle();
  apply(host, values);
  assert.deepEqual([v(values, 1).onlyMine, v(values, 1).onlyWatching], [false, true]);
  set(21, { onlyMine: true });
  await host.settle();
  apply(host, values);
  assert.deepEqual([v(values, 1).onlyMine, v(values, 1).onlyWatching], [true, false]);
  set(24, { onlyMine: true });
  await host.settle();
  apply(host, values);
  // Each workspace keeps its own filter; the one-for-all fields stay as they were for the workspaces not chosen in.
  set(25, { listFilter: { w1: "watching", w2: "archive" } });
  set(26, { listFilter: { w2: "all" } });
  await host.settle();
  apply(host, values);
  assert.deepEqual(v(values, 1).listFilter, { w1: "watching", w2: "all" });
  assert.equal(v(values, 1).onlyMine, true);
  set(27, { listFilter: { w1: "everything" } });
  await host.settle();
  assert.equal(host.takeEmitted().filter(([, m]) => "error" in m && m.id === 27).length, 1);
  set(3, { lastChat: { ws: null } });
  set(4, { fill: true, appearance: "light", rowPicture: "people", lastChat: { w1: "/w/w1/s/st/chats/old", other: "/w/other/new" } });
  await host.settle();
  apply(host, values);
  assert.deepEqual([v(values, 1).appearance, v(values, 1).rowPicture], ["dark", "people"]);
  assert.deepEqual(v(values, 1).lastChat, { w1: "/w/w1/s/st/chats/k1", other: "/w/other/new" });
  set(5, { appearance: "blue" });
  set(6, { device: { app: "web" } });
  await host.settle();
  const refused = host.takeEmitted().filter(([, m]) => "error" in m && (m.id === 5 || m.id === 6)).length;
  assert.equal(refused, 2);
  // Motion: reduced or full, or (none) as the system asks.
  set(30, { motion: "reduce" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).motion, "reduce");
  set(31, { motion: "slow" });
  await host.settle();
  assert.equal(host.takeEmitted().filter(([, m]) => "error" in m && m.id === 31).length, 1);
  set(32, { motion: null });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).motion, undefined);
  // The accent: one of the app's colours, or (none) still.fail's orange.
  set(33, { accent: "teal" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).accent, "teal");
  set(34, { accent: "#ff0000" });
  await host.settle();
  assert.equal(host.takeEmitted().filter(([, m]) => "error" in m && m.id === 34).length, 1);
  set(36, { accent: "custom:210" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).accent, "custom:210");
  set(38, { accent: "rainbow" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).accent, "rainbow");
  set(37, { accent: "custom:360" });
  await host.settle();
  assert.equal(host.takeEmitted().filter(([, m]) => "error" in m && m.id === 37).length, 1);
  set(35, { accent: null });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).accent, undefined);
  // The grounds: untinted (`off`), or (none) in the colour theme's hue.
  set(39, { groundTint: "off" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).groundTint, "off");
  set(40, { groundTint: "on" });
  await host.settle();
  assert.equal(host.takeEmitted().filter(([, m]) => "error" in m && m.id === 40).length, 1);
  set(41, { groundTint: null });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).groundTint, undefined);
  // Separate notification windows and keeping them on top are independent, both on by default.
  const notices = () => [v(values, 1).noticeWindow, v(values, 1).noticeWindowOnTop];
  assert.deepEqual(notices(), [undefined, undefined]);
  set(42, { noticeWindow: "off" });
  await host.settle();
  apply(host, values);
  assert.deepEqual(notices(), ["off", undefined]);
  set(43, { noticeWindowOnTop: "off" });
  await host.settle();
  apply(host, values);
  assert.deepEqual(notices(), ["off", "off"]);
  set(44, { noticeWindow: null, noticeWindowOnTop: "on" });
  set(45, { noticeWindowOnTop: null, noticeWindow: false });
  await host.settle();
  for (const n of [44, 45]) assert.ok(host.emitted.some(([, m]) => "error" in m && m.id === n));
  apply(host, values);
  assert.deepEqual(notices(), ["off", "off"]);
  set(7,{ invite: "ABCD-EFGH" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).invite, "ABCD-EFGH");
  prefs.inviteUsed(core.inner.data);
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).invite, undefined);
  call(core, ui, 80, "station.updateNotice", { station: "ws/st", action: "dismiss", version: "stable:2" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).stationUpdatesDismissed["ws/st"], "stable:2");
  await run(core.inner.data.written);
  core.close();
  const again = await Core.create(host, { clock: host.time.clock, sample: 0 });
  const ui2 = again.connect();
  subscribe(again, ui2, 1, { topic: "prefs" });
  await host.settle();
  const values2 = new Map();
  apply(host, values2);
  assert.deepEqual([v(values2, 1).onlyMine, v(values2, 1).appearance, v(values2, 1).lastChat.w1], [true, "dark", "/w/w1/s/st/chats/k1"]);
  assert.equal(v(values2, 1).stationUpdatesDismissed["ws/st"], "stable:2");
  assert.equal(v(values2, 1).stationUpdatesDismissed["other/st"], undefined);
  assert.deepEqual([v(values2, 1).noticeWindow, v(values2, 1).noticeWindowOnTop], ["off", "off"]);
  call(again, ui2, 2, "prefs.set", { noticeWindow: null });
  await host.settle();
  apply(host, values2);
  assert.deepEqual([v(values2, 1).noticeWindow, v(values2, 1).noticeWindowOnTop], [undefined, "off"]);
  call(again, ui2, 3, "prefs.set", { noticeWindowOnTop: null });
  await host.settle();
  apply(host, values2);
  assert.deepEqual([v(values2, 1).noticeWindow, v(values2, 1).noticeWindowOnTop], [undefined, undefined]);
  for (let i = 0; i < 205; i++) {
    call(again, ui2, 10 + i, "prefs.set", { chatTabs: { [`ws/st:${i}`]: { tabs: [], active: null } } });
    await host.settle();
  }
  apply(host, values2);
  const tabs = v(values2, 1).chatTabs;
  assert.equal(Object.keys(tabs).length, 200);
  assert.ok("ws/st:204" in tabs && !("ws/st:4" in tabs) && !("ws/st:t" in tabs));
  void id;
  again.close();
});

test("a_service_page_s_size_and_folded_toolbar_are_kept_on_the_device", async () => {
  const { host, core } = await stationCore();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "prefs" });
  await host.settle();
  const values = new Map();
  apply(host, values);
  assert.deepEqual(v(values, 1).previewSizes, {});
  call(core, ui, 2, "prefs.set", { previewSizes: { "ws/st\nj1": "390x844", "ws/st\nj2": "1280" } });
  call(core, ui, 3, "prefs.set", { previewSizes: { "ws/st\nj2": null } });
  await host.settle();
  apply(host, values);
  assert.deepEqual(v(values, 1).previewSizes, { "ws/st\nj1": "390x844" });
  // a size is digits, or two with an x between
  call(core, ui, 4, "prefs.set", { previewSizes: { "ws/st\nj1": "wide" } });
  await host.settle();
  assert.equal(host.takeEmitted().filter(([, m]) => "error" in m && m.id === 4).length, 1);
  apply(host, values);
  assert.deepEqual(v(values, 1).previewSizes, { "ws/st\nj1": "390x844" });
});

test("the_jobs_a_bell_has_shown_are_kept_by_workspace", async () => {
  const { host, core } = await stationCore();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "prefs" });
  await host.settle();
  const values = new Map();
  apply(host, values);
  call(core, ui, 2, "prefs.set", { jobsSeen: { ws: ["ws/st/j1", "ws/st/j2"] }, badgeKinds: { services: false } });
  await host.settle();
  apply(host, values);
  assert.deepEqual(v(values, 1).jobsSeen, { ws: ["ws/st/j1", "ws/st/j2"] });
  assert.equal(v(values, 1).badgeKinds.services, false);
  // each a job's key
  call(core, ui, 3, "prefs.set", { jobsSeen: { ws: [1] } });
  await host.settle();
  assert.equal(host.takeEmitted().filter(([, m]) => "error" in m && m.id === 3).length, 1);
  apply(host, values);
  assert.deepEqual(v(values, 1).jobsSeen, { ws: ["ws/st/j1", "ws/st/j2"] });
});

test("the_failures_let_go_in_待处理_are_added_to_those_kept_by_workspace", async () => {
  const { host, core } = await stationCore();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "prefs" });
  await host.settle();
  const values = new Map();
  apply(host, values);
  call(core, ui, 2, "prefs.set", { failsGone: { ws: ["ws/st/a@1"] } });
  await host.settle();
  call(core, ui, 3, "prefs.set", { failsGone: { ws: ["ws/st/b@2", "ws/st/a@1"] } });
  await host.settle();
  apply(host, values);
  // each let go from 待处理 one at a time: added to those before, none twice
  assert.deepEqual(v(values, 1).failsGone, { ws: ["ws/st/a@1", "ws/st/b@2"] });
  call(core, ui, 4, "prefs.set", { failsGone: { ws: [1] } });
  await host.settle();
  assert.equal(host.takeEmitted().filter(([, m]) => "error" in m && m.id === 4).length, 1);
});

test("a_screen_s_picture_size_is_kept_on_the_device", async () => {
  const { host, core } = await stationCore();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "prefs" });
  await host.settle();
  const values = new Map();
  apply(host, values);
  assert.equal(v(values, 1).screenQuality, undefined);
  call(core, ui, 2, "prefs.set", { screenQuality: "original" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).screenQuality, "original");
  // 超清 (2K) and 4K (uhd) are among them
  call(core, ui, 65, "prefs.set", { screenQuality: "qhd" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).screenQuality, "qhd");
  call(core, ui, 66, "prefs.set", { screenQuality: "uhd" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).screenQuality, "uhd");
  // only the sizes there are; none again is as the window is
  call(core, ui, 3, "prefs.set", { screenQuality: "8k" });
  await host.settle();
  assert.equal(host.takeEmitted().filter(([, m]) => "error" in m && m.id === 3).length, 1);
  call(core, ui, 4, "prefs.set", { screenQuality: null });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).screenQuality, undefined);
  // Bitrate ceiling (Mbps), 4:4:4 chroma and gamepad mouse emulation prefs
  call(core, ui, 67, "prefs.set", { screenBitrate: 35, screenChroma444: "on", screenGamepadMouse: "on", screenHoldMenu: "on", screenAutoFit: "on", screenBrowserDesktop: "on" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).screenBitrate, 35);
  assert.equal(v(values, 1).screenChroma444, "on");
  assert.equal(v(values, 1).screenGamepadMouse, "on");
  assert.equal(v(values, 1).screenHoldMenu, "on");
  assert.equal(v(values, 1).screenAutoFit, "on");
  assert.equal(v(values, 1).screenBrowserDesktop, "on");
  call(core, ui, 68, "prefs.set", { screenBitrate: 42 });
  await host.settle();
  assert.equal(host.takeEmitted().filter(([, m]) => "error" in m && m.id === 68).length, 1);
  call(core, ui, 6801, "prefs.set", { screenBrowserDesktop: "off" });
  await host.settle();
  assert.equal(host.takeEmitted().filter(([, m]) => "error" in m && m.id === 6801).length, 1);
  call(core, ui, 69, "prefs.set", { screenBitrate: null, screenChroma444: null, screenGamepadMouse: null, screenHoldMenu: null, screenAutoFit: null, screenBrowserDesktop: null });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).screenBitrate, undefined);
  assert.equal(v(values, 1).screenChroma444, undefined);
  assert.equal(v(values, 1).screenGamepadMouse, undefined);
  assert.equal(v(values, 1).screenHoldMenu, undefined);
  assert.equal(v(values, 1).screenAutoFit, undefined);
  assert.equal(v(values, 1).screenBrowserDesktop, undefined);
  // The 帧率: one of those offered, or none (自动); nothing else.
  call(core, ui, 70, "prefs.set", { screenFps: 30 });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).screenFps, 30);
  call(core, ui, 71, "prefs.set", { screenFps: 45 });
  await host.settle();
  assert.equal(host.takeEmitted().filter(([, m]) => "error" in m && m.id === 71).length, 1);
  call(core, ui, 72, "prefs.set", { screenFps: null });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).screenFps, undefined);
  // The codec: H.264 only, or none (the best both ends have); nothing else.
  call(core, ui, 5, "prefs.set", { screenCodec: "h264" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).screenCodec, "h264");
  call(core, ui, 6, "prefs.set", { screenCodec: "vp9" });
  await host.settle();
  assert.equal(host.takeEmitted().filter(([, m]) => "error" in m && m.id === 6).length, 1);
  call(core, ui, 7, "prefs.set", { screenCodec: null });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).screenCodec, undefined);
  // `pokeModel`, the model the retired 戳一下 asked, is no field any more.
  call(core, ui, 9101, "prefs.set", { pokeModel: "claude claude-haiku-5" });
  await host.settle();
  assert.equal(host.takeEmitted().filter(([, m]) => "error" in m && m.id === 9101).length, 1);
  // The mouse's buttons over it: off, or none (shown); nothing else.
  call(core, ui, 8, "prefs.set", { screenMouse: "off" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).screenMouse, "off");
  call(core, ui, 9, "prefs.set", { screenMouse: "on" });
  await host.settle();
  assert.equal(host.takeEmitted().filter(([, m]) => "error" in m && m.id === 9).length, 1);
  call(core, ui, 10, "prefs.set", { screenMouse: null });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).screenMouse, undefined);
  // Cross-OS shortcut mapping on a station's screen: off, or none (swapped); nothing else.
  call(core, ui, 11, "prefs.set", { screenKeyMap: "off" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).screenKeyMap, "off");
  call(core, ui, 12, "prefs.set", { screenKeyMap: "on" });
  await host.settle();
  assert.equal(host.takeEmitted().filter(([, m]) => "error" in m && m.id === 12).length, 1);
  call(core, ui, 13, "prefs.set", { screenKeyMap: null });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).screenKeyMap, undefined);
  // Keep physical Control as Ctrl on Mac -> Windows/Linux/Android: off, or none (keep Ctrl); nothing else.
  call(core, ui, 14, "prefs.set", { screenKeepCtrl: "off" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).screenKeepCtrl, "off");
  call(core, ui, 15, "prefs.set", { screenKeepCtrl: "on" });
  await host.settle();
  assert.equal(host.takeEmitted().filter(([, m]) => "error" in m && m.id === 15).length, 1);
  call(core, ui, 16, "prefs.set", { screenKeepCtrl: null });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).screenKeepCtrl, undefined);
});

test("the_language_is_as_chosen_else_as_the_device_is", async () => {
  const { host, core } = await stationCore();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "prefs" });
  await host.settle();
  const values = new Map();
  apply(host, values);
  assert.equal(v(values, 1).lang, undefined);
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
  call(core, ui, 2, "client.device", { app: "web", userAgent: mac, locale: "en-US" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).lang, "en");
  assert.equal(v(values, 1).productName, "still.fail");
  assert.equal(prefs.deviceName(core.inner.data), "still.fail Web · Chrome · macOS");
  const set = (n: number, params: unknown) => call(core, ui, n, "prefs.set", params);
  set(3, { language: "zh" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).lang, "zh");
  set(4, { language: null });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).lang, "en");
  set(5, { language: "fr" });
  await host.settle();
  assert.ok(host.takeEmitted().some(([, m]) => "error" in m && m.id === 5));
  call(core, ui, 6, "client.device", { app: "web", userAgent: mac, locale: "zh-CN" });
  set(7, { language: "en" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).lang, "en");
  assert.equal(current(), "zh");
  assert.equal(tr("en", "core-misc.params.missing", { field: "x" }), "Invalid params: missing x");
  core.close();
});

test("a_devices_name_comes_apart_as_its_app_and_its_machine_whichever_language_named_it", async () => {
  // The security page groups a person's devices by app and names each by its machine (views/lock.ts): the names the
  // hosts' devices are given, in either language, taken apart again (a web page's machine may end in Android); one
  // given otherwise is all machine.
  const { host, core } = await stationCore();
  const ui = core.connect();
  const phone = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36";
  let id = 0;
  const parts = async (params: Record<string, string>) => {
    call(core, ui, ++id, "client.device", params);
    await host.settle();
    return prefs.deviceParts(prefs.deviceName(core.inner.data) ?? "");
  };
  for (const locale of ["zh-CN", "en-US"]) {
    assert.deepEqual(await parts({ app: "desktop", userAgent: "Macintosh; Mac OS X", machine: "林的 MacBook Air", client: "still.fail mbui", locale }),
      { group: "desktop still.fail", app: "still.fail 桌面版", machine: "林的 MacBook Air" }, locale);
    assert.deepEqual(await parts({ app: "web", userAgent: phone, locale }), { group: "web still.fail", app: "still.fail 网页版", machine: "Chrome · Android" }, locale);
    assert.deepEqual(await parts({ app: "android", model: "", locale }), { group: "android still.fail", app: "still.fail Android", machine: "" }, locale);
  }
  // Names already signed into the workspace keep their historical bytes, but group with newly named devices.
  assert.deepEqual(prefs.deviceParts("still.fail mbui Android · OPPO Find N6"),
    { group: "android still.fail", app: "still.fail Android", machine: "OPPO Find N6" });
  assert.deepEqual(prefs.deviceParts("still.fail Android · OPPO Find N6"),
    { group: "android still.fail", app: "still.fail Android", machine: "OPPO Find N6" });
  assert.deepEqual(prefs.deviceParts("someone else's mbui Android · Phone"),
    { group: "android someone else's mbui", app: "someone else's mbui Android", machine: "Phone" });
  assert.deepEqual(prefs.deviceParts("这台手机"), { group: null, app: null, machine: "这台手机" });
  core.close();
});

test("a_draft_is_kept_on_the_device_until_emptied", async () => {
  const { host, core } = await stationCore();
  const ui = core.connect();
  const topic = { topic: "draft", station: "ws/st", chat: "new" };
  subscribe(core, ui, 1, topic);
  await host.settle();
  const values = new Map();
  apply(host, values);
  assert.deepEqual(noId(values.get(1)), { text: "", quotes: [], files: [], links: [] });
  call(core, ui, 2, "draft.put", { station: "ws/st", chat: "new", text: "修一下登录", quotes: [{ author: "a", text: "b", comment: "" }], files: [{ name: "x.png", path: "up/x.png", size: 3 }] });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).text, "修一下登录");
  assert.equal(v(values, 1).files[0].path, "up/x.png");
  // its name, the core's, kept with it
  const named = v(values, 1).id;
  assert.match(named, /^[A-Za-z0-9_-]{8,64}$/);
  await host.time.pass(350);
  await run(core.inner.data.written);
  core.close();
  host.takeEmitted();
  let again = await Core.create(host, { clock: host.time.clock, sample: 0 });
  let ui2 = again.connect();
  subscribe(again, ui2, 1, topic);
  await host.settle();
  let values2 = new Map();
  apply(host, values2);
  assert.equal(v(values2, 1).text, "修一下登录");
  assert.equal(v(values2, 1).quotes[0].author, "a");
  assert.equal(v(values2, 1).id, named);
  call(again, ui2, 2, "draft.put", { station: "ws/st", chat: "new", text: " ", quotes: [], files: [] });
  await host.settle();
  apply(host, values2);
  assert.deepEqual(noId(values2.get(1)), { text: "", quotes: [], files: [], links: [] });
  // emptied: what is written next is another draft
  assert.notEqual(v(values2, 1).id, named);
  await run(again.inner.data.written);
  again.close();
  again = await Core.create(host, { clock: host.time.clock, sample: 0 });
  ui2 = again.connect();
  subscribe(again, ui2, 1, topic);
  await host.settle();
  values2 = new Map();
  apply(host, values2);
  assert.equal(v(values2, 1).text, "");
  call(again, ui2, 3, "draft.put", { station: "ws/st", chat: "new", text: 3 });
  call(again, ui2, 4, "draft.put", { chat: "new", text: "x" });
  await host.settle();
  const refused = host.takeEmitted().filter(([, m]) => "error" in m && (m.id === 3 || m.id === 4)).length;
  assert.equal(refused, 2);
  again.close();
});

test("encodes_path_segments_like_encode_uri_component", () => {
  assert.equal(encode("ws_01-a.b~"), "ws_01-a.b~");
  assert.equal(encode("a/b c?"), "a%2Fb%20c%3F");
  assert.equal(encode("工"), "%E5%B7%A5");
});

void answers;
void parseJson;
