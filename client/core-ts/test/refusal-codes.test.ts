// A station's refusal with its code (`errorCode`, station/requests.ts `httpError`): said in this device's language, the
// station's own text kept as the cause; the readers' fallbacks for a station from before codes and for a code that is
// not valid; the outbox keeping the code to say it again in the language of the moment.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CoreError } from "../src/error.ts";
import { hooks } from "../src/core/execute.ts";
import type { Inner } from "../src/core.ts";
import { LockStation, LockUnconfirmed, refusedForLock } from "../src/station/mesh-wire.ts";
import { Workspaces } from "../src/workspace.ts";
import { install as installLock } from "../src/views/lock.ts";
import { holdLanguage, setCurrent, t, tr, type Lang } from "../src/i18n.ts";
import { codeWords, errorSaid, keptCode, noRoute, validCode } from "../src/notice-code.ts";
import { httpError } from "../src/station/requests.ts";
import { fromBeforeRoute } from "../src/views/presets.ts";
import { memberNotInLock, requestGone, rootMissingRefusal } from "../src/views/vault.ts";
import { otherShared, xshareConflict } from "../src/views/xshare.ts";
import { verdict as farviewVerdict } from "../src/farview.ts";
import { verdict as screenVerdict } from "../src/screens.ts";
import { verdict as terminalVerdict } from "../src/terminals.ts";
import { outboxHeld } from "../src/looks.ts";
import { INVALID_CODES, SCENARIOS } from "./refusal-fixtures.ts";
import type { Topic } from "../src/protocol.ts";
import { link, prefs, setup, ui, workspace } from "./views-rig.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;
const LANGS: Lang[] = ["zh", "zh-TW", "en", "ja", "ko"];

/// NEVER EDIT: `httpError` as origin/main a2f2f2bd51 had it (client/core-ts/src/station/requests.ts:76-82), the
/// reader of every released core; a station with codes must still read through it.
function oldHttpError(status: number, data: unknown): CoreError {
  const get = (o: unknown, k: string): unknown => (o !== null && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined);
  const e = get(data, "error");
  const code = get(data, "code");
  const said = typeof e === "string" ? (/^station\.[a-zA-Z]+\.[a-zA-Z.]+$/.test(e) ? t(e) : e) : t("station.core.requestFailed", { status });
  return new CoreError(typeof code === "string" && /^[a-z][a-z0-9_]*$/.test(code) ? code : `http_${status}`, said, status);
}

const bodyOf = (s: string): J => JSON.parse(s);

test("R1: a station with codes, a new core: the code said in this device's language, the station's text the cause", () => {
  for (const s of SCENARIOS) {
    for (const lang of LANGS) {
      setCurrent(lang);
      const data = bodyOf(s.body);
      const e = httpError(s.status, data);
      // (a refusal's own legacy `code` word stays the error's code: the vault's `vault_refused`…)
      assert.equal(e.code, typeof data.code === "string" ? data.code : `http_${s.status}`, s.name);
      assert.equal(e.status, s.status);
      if (s.key === null) {
        assert.equal(e.coded, undefined, s.name);
        assert.equal(e.message, data.error);
        continue;
      }
      assert.deepEqual(e.coded, data.errorCode, s.name);
      if (s.key === "station.refused.noRoute") {
        // R5: apps match `no route ` in the message; the code beside it
        assert.equal(e.message, data.error);
        assert.equal(noRoute(e), true);
        continue;
      }
      assert.equal(e.message, tr(lang, s.key, s.args), `${s.name} ${lang}`);
      assert.equal(e.cause, data.error, s.name);
      assert.equal(e.message, codeWords(data.errorCode, lang));
    }
  }
  setCurrent("zh");
});

test("R2: a station from before codes, a new core: what main said", () => {
  for (const s of SCENARIOS) {
    setCurrent("en");
    const data = bodyOf(s.before);
    const e = httpError(s.status, data);
    assert.equal(e.coded, undefined, s.name);
    assert.equal(e.message, data.error === "station.files.notFound" ? t("station.files.notFound") : data.error, s.name);
  }
  assert.equal(httpError(404, bodyOf('{"error":"station.files.notFound"}')).message, "No such file");
  assert.equal(noRoute(httpError(404, bodyOf('{"error":"no route GET /nope"}'))), true);
  assert.equal(noRoute(httpError(404, bodyOf('{"error":"unknown session x"}'))), false);
});

test("R3: a station with codes, an old core: the same message as before, but the vanished file", () => {
  setCurrent("en");
  for (const s of SCENARIOS) {
    const now = oldHttpError(s.status, bodyOf(s.body));
    const was = oldHttpError(s.status, bodyOf(s.before));
    if (/^S(2|2b|3) /.test(s.name)) assert.equal(now.message, t("station.files.notFound"), s.name);
    else assert.equal(now.message, was.message, s.name);
  }
  // (what main said, spelled out: S1 has the same text before and now, so it must be `No such file` and not a generic one)
  const one = SCENARIOS.find((s) => s.name.startsWith("S1 "))!;
  assert.equal(oldHttpError(one.status, bodyOf(one.body)).message, "No such file");
  assert.notEqual(oldHttpError(one.status, bodyOf(one.body)).message, t("station.core.requestFailed", { status: one.status }));
  // a Pion station's own bytes read the same
  assert.ok(SCENARIOS.some((s) => / pion$/.test(s.name)));
});

test("R5: a code that is not valid is not used: the station's text, no code", () => {
  setCurrent("en");
  for (const c of INVALID_CODES) {
    const data = bodyOf(c.body);
    assert.equal(validCode(data.errorCode), false, c.name);
    const e = httpError(400, data);
    assert.equal(e.message, "x", c.name);
    assert.equal(e.coded, undefined, c.name);
    assert.equal(e.cause, undefined, c.name);
  }
  // (no `error` either: the generic words, as before)
  assert.equal(httpError(400, { errorCode: { key: "foo.bar" } }).message, t("station.core.requestFailed", { status: 400 }));
});

test("R6: a code in a code is said first, up to 4 deep, in each language", () => {
  const inner = (n: number): J => (n === 0 ? { key: "station.refused.readOnly" } : { key: "station.notice.failedWhy", args: { why: inner(n - 1) } });
  for (const [lang, words] of [["en", "This turn failed: This turn failed: This turn failed: Read-only members can't change this station; ask a workspace admin"], ["ja", null]] as const) {
    setCurrent(lang);
    const code = inner(3);
    const e = httpError(400, { error: "x", errorCode: code });
    assert.deepEqual(e.coded, code);
    const flat = tr(lang, "station.notice.failedWhy", { why: tr(lang, "station.notice.failedWhy", { why: tr(lang, "station.notice.failedWhy", { why: tr(lang, "station.refused.readOnly") }) }) });
    assert.equal(e.message, flat);
    if (words !== null) assert.equal(e.message, words);
  }
  // 5 deep is not a code
  assert.equal(httpError(400, { error: "x", errorCode: inner(4) }).coded, undefined);
  setCurrent("zh");
});

test("a coded 4xx with the station's text is not time-stamped; a 5xx still is", () => {
  setCurrent("en");
  const at = Date.UTC(2026, 10, 2, 6, 46, 33);
  const refused = httpError(400, { error: "x", errorCode: { key: "station.refused.readOnly" } });
  const before = refused.message;
  refused.stamped(at, 480);
  assert.equal(refused.message, before);
  assert.equal(refused.at, undefined);
  const broke = httpError(500, { error: "x", errorCode: { key: "station.refused.failed", args: { status: 500 } } });
  broke.stamped(at, 480);
  assert.notEqual(broke.at, undefined);
  // (a text-only refusal with a string cause is as it was: not stamped either way here, a 4xx has no cause)
  const plain = httpError(400, { error: "x" });
  plain.stamped(at, 480);
  assert.equal(plain.at, undefined);
  setCurrent("zh");
});

test("every site that matches `no route ` takes the code first, the text second", () => {
  const code = { key: "station.refused.noRoute", args: { method: "GET", path: "/nope" } };
  const withCode = httpError(404, { errorCode: code }); // (no text: the code alone)
  const withText = httpError(404, { error: "no route GET /nope" });
  const gone = httpError(404, { error: "unknown session k", errorCode: { key: "station.refused.chat.gone" } });
  for (const e of [withCode, withText]) {
    assert.equal(noRoute(e), true);
    assert.equal(fromBeforeRoute(e), true);
    assert.equal(farviewVerdict(e)?.phase, "outdated");
    assert.equal(terminalVerdict(e)?.phase, "outdated");
    assert.equal(screenVerdict(e, false)?.phase, "outdated");
  }
  assert.equal(noRoute(gone), false);
  assert.equal(fromBeforeRoute(gone), false);
  assert.equal(farviewVerdict(gone)?.phase, "gone");
  assert.equal(terminalVerdict(gone)?.phase, "gone");
  assert.equal(screenVerdict(gone, false)?.phase, "gone");
});

test("errorSaid says a kept code in the language now, and strips it; a text only, or an invalid code, is as it was", () => {
  const code = { key: "station.refused.profile.noneForRuntime", args: { runtime: "Claude Code" } };
  setCurrent("ja");
  const shown = errorSaid({ id: "a", error: "no claude profile configured", errorCode: code });
  assert.equal(shown.error, tr("ja", code.key, code.args));
  assert.equal("errorCode" in shown, false);
  const plain = { id: "b", error: "連絡できません" };
  assert.equal(errorSaid(plain), plain);
  assert.deepEqual(errorSaid({ id: "c", error: "x", errorCode: { key: "station.refused.nope" } }), { id: "c", error: "x" });
  assert.equal(outboxHeld([{ state: "failed", unreached: true, error: "x", errorCode: code, id: "d" }])[0]!.errorCode, undefined);
  // a no-route failure keeps its `no route ` text: no code said, none kept
  const none = { key: "station.refused.noRoute", args: { method: "GET", path: "/nope" } };
  assert.equal(codeWords(none), null);
  assert.deepEqual(errorSaid({ id: "e", error: "no route GET /nope", errorCode: none }), { id: "e", error: "no route GET /nope" });
  assert.equal(keptCode(httpError(404, { error: "no route GET /nope", errorCode: none })), undefined);
  assert.deepEqual(keptCode(httpError(400, { error: "x", errorCode: code })), code);
  assert.equal(keptCode(httpError(400, { error: "x" })), undefined);
  // a count's words chosen by it: one archived chat said as one, two as many
  const held = (n: number) => httpError(409, { error: `${n} archived conversation(s) are kept only in the cloud archive`, errorCode: { key: "station.refused.copies.archiveHeld", args: { n } } });
  assert.equal(codeWords(keptCode(held(1)), "en"), "1 archived chat is kept only in this S3/R2 target's cloud archive, so it cannot be removed or changed; unarchive it first (it comes back to this station), or keep the target as it is");
  assert.equal(codeWords(keptCode(held(2)), "en"), "2 archived chats are kept only in this S3/R2 target's cloud archive, so it cannot be removed or changed; unarchive them first (they come back to this station), or keep the target as it is");
  assert.equal(codeWords(keptCode(held(1)), "zh"), "1 个已归档对话只保存在这个 S3/R2 目标的云端归档里，不能删除或改动它；请先取消归档这些对话（会自动取回本机），或保持这个目标不变");
  setCurrent("zh");
});

const NO_PROFILE = SCENARIOS.find((s) => s.name.startsWith("S13"))!;

test("outbox: a refused message keeps the code; the drawn outbox says it in the language now; a resend or a text failure clears it", async () => {
  setCurrent("zh");
  const x = setup();
  const failure = httpError(NO_PROFILE.status, bodyOf(NO_PROFILE.body));
  const code = failure.coded as { key: string; args: Record<string, string | number> };
  assert.ok(code);
  const local = x.views.local;
  // a sent message
  const id = x.views.outboxAdd("ws/a", 7, { text: "你好", attachments: [], quotes: [] });
  local.outboxState("ws/a", 7, id, failure.message, true, false, failure.coded);
  assert.deepEqual(local.outbox("ws/a", 7)[0].errorCode, code);
  local.outboxState("ws/a", 7, id, null);
  assert.equal(local.outbox("ws/a", 7)[0].errorCode, undefined, "sent again");
  local.outboxState("ws/a", 7, id, failure.message, true, false, failure.coded);
  local.outboxState("ws/a", 7, id, "连不上");
  assert.equal(local.outbox("ws/a", 7)[0].errorCode, undefined, "a later failure with no code");
  // a pending chat
  const key = local.pendingNew("ws/st", { runtime: "claude" });
  local.pendingQueue(key, { text: "修一下", attachments: [], quotes: [] });
  local.pendingFailed(key, failure.message, false, failure.coded);
  assert.deepEqual(local.pending(key)?.failedCode, code);
  assert.deepEqual(local.pending(key)?.queue[0].errorCode, code);
  local.pendingTry(key);
  assert.equal(local.pending(key)?.failedCode, undefined);
  assert.equal(local.pending(key)?.queue[0].errorCode, undefined);
  local.pendingFailed(key, "连不上");
  assert.equal(local.pending(key)?.failedCode, undefined);
  assert.equal(local.pending(key)?.queue[0].errorCode, undefined);
  // a first message
  local.firstQueue("ws/a", "k", { text: "修一下", attachments: [], quotes: [] });
  local.firstFailed("ws/a", "k", failure.message, failure.coded);
  assert.deepEqual(local.firstOutbox("ws/a", "k")[0].errorCode, code);
  local.firstTry("ws/a", "k");
  assert.equal(local.firstOutbox("ws/a", "k")[0].errorCode, undefined);
  local.firstFailed("ws/a", "k", "连不上");
  assert.equal(local.firstOutbox("ws/a", "k")[0].errorCode, undefined);
  // drawn: a pending chat's page in zh, then ja
  local.pendingFailed(key, failure.message, false, failure.coded);
  const u = ui();
  x.subscribe(1, { topic: "chat", station: "ws/st", thread: null, session: key } as Topic);
  x.set(workspace(), { id: "ws", stations: [{ id: "st", name: "studio", last_seen: null, version: null }] });
  x.set(link("ws/st"), { state: "online" });
  await x.read(u, 1);
  assert.equal(u.value.outbox[0].error, tr("zh", code.key, code.args));
  assert.equal(u.value.failed, tr("zh", code.key, code.args));
  assert.equal("errorCode" in u.value.outbox[0], false);
  setCurrent("ja");
  x.set(prefs(), { lang: "ja" });
  await x.read(u, 1);
  assert.equal(u.value.outbox[0].error, tr("ja", code.key, code.args));
  assert.equal(u.value.failed, tr("ja", code.key, code.args));
  assert.equal("errorCode" in u.value.outbox[0], false);
  setCurrent("zh");
});

test("every matcher of a station's English refusal takes the code first", () => {
  const cases: { name: string; match: (e: CoreError) => boolean; status: number; code: string; english: string; key: string; other: string }[] = [
    { name: "requestGone", match: requestGone, status: 409, code: "vault_refused", english: "no such request", key: "station.refused.request.gone", other: "station.refused.request.changed" },
    { name: "requestGone granted", match: requestGone, status: 409, code: "vault_refused", english: "the request is granted", key: "station.refused.request.granted", other: "station.refused.request.notYours" },
    { name: "memberNotInLock", match: memberNotInLock, status: 400, code: "vault_invalid", english: "member user-kai is not in the lock", key: "station.refused.vault.memberNotInLock", other: "station.refused.vault.keyDeviceGone" },
    { name: "rootMissingRefusal key device", match: rootMissingRefusal, status: 400, code: "vault_invalid", english: "the box certificate's device is not an app device in the lock", key: "station.refused.vault.keyDeviceGone", other: "station.refused.vault.memberNotInLock" },
    { name: "rootMissingRefusal signer", match: rootMissingRefusal, status: 400, code: "vault_invalid", english: "a vault is signed by one of its owner's devices in the lock", key: "station.refused.vault.signerGone", other: "station.refused.vault.memberNotInLock" },
    { name: "rootMissingRefusal key device, own lock", match: rootMissingRefusal, status: 400, code: "vault_invalid", english: "the box certificate's device is not an app device in the lock", key: "station.refused.vault.personalKeyDeviceGone", other: "station.refused.vault.personalDeviceNotAdmitted" },
    { name: "rootMissingRefusal signer, own lock", match: rootMissingRefusal, status: 400, code: "vault_invalid", english: "a vault is signed by one of its owner's devices in the lock", key: "station.refused.vault.personalSignerGone", other: "station.refused.vault.memberNotInLock" },
    { name: "xshare otherShared", match: otherShared, status: 409, code: "http_409", english: "another chat of this agent is shared: stop sharing that one first", key: "station.refused.xshare.otherShared", other: "station.refused.xshare.notItself" },
  ];
  for (const c of cases) {
    const plain = c.code.startsWith("http_") ? {} : { code: c.code };
    // (a) a station from before codes
    setCurrent("en");
    assert.equal(c.match(httpError(c.status, { error: c.english, ...plain })), true, `${c.name} english`);
    for (const lang of LANGS) {
      setCurrent(lang);
      // (b) the code, the words this device's own
      const coded = httpError(c.status, { error: c.english, errorCode: { key: c.key }, ...plain });
      assert.equal(coded.message, tr(lang, c.key), c.name);
      assert.equal(c.match(coded), true, `${c.name} ${lang}`);
      // (c) another key
      assert.equal(c.match(httpError(c.status, { error: c.english, errorCode: { key: c.other }, ...plain })), false, `${c.name} other ${lang}`);
    }
  }
  setCurrent("zh");
});

test("a 409 to a sharing: a station from before is said in this core's words; any other, coded or moved, is kept as the station said it", () => {
  const english = { error: "another chat of this agent is shared: stop sharing that one first" };
  for (const lang of LANGS) {
    setCurrent(lang);
    const said = (key: string | null, error = "words of the station") =>
      xshareConflict(httpError(409, key === null ? { error } : { error, errorCode: { key, ...(key === "station.refused.conflict" ? { args: { status: 409 } } : {}) } }));
    assert.equal(xshareConflict(httpError(409, english)).message, t("core-misc.xshare.otherShared"), `${lang} english`);
    assert.equal(
      xshareConflict(httpError(409, { error: "this conversation cannot be shared by itself: it goes by an agent of another chat; start a chat for this work and share it" })).message,
      t("core-misc.xshare.notItself"),
      `${lang} notItself english`,
    );
    assert.equal(
      xshareConflict(httpError(409, { error: "this chat's agent goes by more than one conversation: update the app to share it" })).message,
      tr(lang, "station.refused.xshare.updateApp"),
      `${lang} updateApp english`,
    );
    // (any other 409 is the station's own: kept, and a chat that moved keeps its code)
    const other = httpError(409, { error: "words of the station" });
    assert.equal(xshareConflict(other), other, `${lang} no code, other words`);
    const moved = httpError(409, { error: "this chat moved to another station" });
    moved.code = "chat_moved";
    assert.equal(xshareConflict(moved), moved, `${lang} moved`);
    assert.equal(xshareConflict(moved).code, "chat_moved", `${lang} moved code`);
    for (const key of ["station.refused.xshare.otherShared", "station.refused.xshare.notItself", "station.refused.xshare.updateApp", "station.refused.conflict"]) {
      const kept = said(key);
      assert.equal(kept.message, tr(lang, key, { status: 409 }), `${lang} ${key}`);
      assert.equal(kept.code, "http_409", `${lang} ${key} code`);
    }
  }
  setCurrent("zh");
});

test("no language's station.refused.* words hold a fragment an English text matcher looks for", () => {
  const anywhere = ["is not in the lock", "not an app device in the lock", "signed by one of its owner's devices in the lock", "another chat of this agent"];
  const atStart = [/^no such .*request\b/i, /^the request is (?:granted|denied|expired|withdrawn)\b/i];
  let seen = 0;
  for (const lang of LANGS) {
    const catalog = JSON.parse(readFileSync(new URL(`../../i18n/catalog/${lang}/station.refused.json`, import.meta.url), "utf8")) as Record<string, string>;
    for (const key of Object.keys(catalog)) {
      seen++;
      const text = tr(lang, key, { status: 409, method: "GET", path: "/x", limit: 1, most: 1, field: "f", email: "e", name: "n", runtime: "r" });
      for (const f of anywhere) assert.equal(text.includes(f), false, `${lang} ${key} holds ${f}`);
      for (const r of atStart) assert.equal(r.test(text), false, `${lang} ${key} starts as ${r}`);
    }
  }
  assert.ok(seen > 400);
});

test("mesh handshake refusals: refusedForLock reads errorCode when present and falls back without it", () => {
  const unconfirmed: [string, string][] = [
    ["this station's workspace lock is broken; run `stillfail lock reset` on it", "station.refused.lock.broken"],
    ["this device goes by its person's own lock in this workspace, and it brought none", "station.refused.lock.needsPersonLock"],
    ["this device brought a lock at odds with the one its person has here", "station.refused.lock.atOdds"],
  ];
  const stationCases: [string, string, string][] = [
    ["waiting", "not given", "station.refused.lock.notGiven"],
    ["update", "Update the app on this device to request approval for its first trusted app.", "station.refused.lock.updateApp"],
    ["pending", "pending", "station.refused.lock.leftOutPending"],
    ["unpinned", "unpinned", "station.refused.lock.leftOutUnpinned"],
    ["home", "home", "station.refused.lock.leftOutHome"],
  ];
  for (const lang of LANGS) {
    setCurrent(lang);
    for (const [reason, key] of unconfirmed) {
      const coded = refusedForLock({ error: reason, errorCode: { key }, code: "lock_unconfirmed", lock: null }, reason);
      assert.ok(coded instanceof LockUnconfirmed);
      assert.equal(coded.message, t("core-logic.mesh.lock_unconfirmed", { reason: tr(lang, key) }), `${lang} ${key}`);
      assert.deepEqual(coded.coded, { key });
      assert.equal(coded.cause, reason);
      const plain = refusedForLock({ error: reason, code: "lock_unconfirmed", lock: null }, reason);
      assert.ok(plain instanceof LockUnconfirmed);
      assert.equal(plain.message, t("core-logic.mesh.lock_unconfirmed", { reason }));
      assert.equal(plain.coded, undefined);
    }
    for (const [why, reason, key] of stationCases) {
      const coded = refusedForLock({ error: reason, errorCode: { key }, code: "lock_station", why }, reason);
      assert.ok(coded instanceof LockStation);
      assert.equal(coded.why, why);
      assert.equal(coded.message, tr(lang, key), `${lang} ${key}`);
      assert.deepEqual(coded.coded, { key });
      assert.equal(coded.cause, reason);
      const plain = refusedForLock({ error: reason, code: "lock_station", why }, reason);
      assert.ok(plain instanceof LockStation);
      assert.equal(plain.coded, undefined);
      if (why === "update") assert.equal(plain.message, t("core-logic.mesh.credential_refused_why", { reason }));
      else assert.equal(plain.message, t(`core-logic.mesh.lock_station.${why}`));
    }
    const invalid = refusedForLock({ error: "raw", errorCode: { key: "station.refused.nope" }, code: "lock_station", why: "waiting" }, "raw");
    assert.ok(invalid instanceof LockStation);
    assert.equal(invalid.coded, undefined);
    assert.equal(invalid.message, t("core-logic.mesh.lock_station.waiting"));
    const noRouteUnconfirmed = refusedForLock({ error: "raw", errorCode: { key: "station.refused.noRoute", args: { method: "GET", path: "/x" } }, code: "lock_unconfirmed", lock: null }, "raw");
    assert.ok(noRouteUnconfirmed instanceof LockUnconfirmed);
    assert.equal(noRouteUnconfirmed.coded, undefined);
    assert.equal(noRouteUnconfirmed.message, t("core-logic.mesh.lock_unconfirmed", { reason: "raw" }));
    const noRouteStation = refusedForLock({ error: "raw", errorCode: { key: "station.refused.noRoute", args: { method: "GET", path: "/x" } }, code: "lock_station", why: "waiting" }, "raw");
    assert.ok(noRouteStation instanceof LockStation);
    assert.equal(noRouteStation.coded, undefined);
    assert.equal(noRouteStation.message, t("core-logic.mesh.lock_station.waiting"));
  }
  setCurrent("zh");
});

test("normal workspace lockRefused + lockWaiting preserves broken/needsPersonLock/atOdds errorCode and keeps generic prompt without code", () => {
  const x = setup();
  const ws = "ws";
  const st = "st1";
  x.set(workspace(), { id: ws, name: "Team", stations: [{ id: st, name: "studio", last_seen: null, version: null }] });
  const workspaces = new Workspaces(x.host, null as any);
  const inner = { provider: { kind: "stillfail" }, data: x.data, store: x.store, router: x.router, workspaces, host: x.host, runner: { fork: () => {} }, cloudSync: { workspaceName: () => "Team" }, stations: { also: [] } } as unknown as Inner;
  installLock(inner);
  const passThrough = (answer: Record<string, unknown>, reason: string): CoreError => {
    const e = refusedForLock(answer, reason)!;
    assert.ok(e !== null);
    const replaced =
      e.code === "lock_unconfirmed"
        ? (hooks.lockRefused?.(inner, ws, st, e instanceof LockUnconfirmed ? e.lock : null, e instanceof LockUnconfirmed ? { person: e.person, entries: e.entries, out: e.out, left: e.left, coded: e.coded, cause: typeof e.cause === "string" ? e.cause : undefined } : undefined) ?? e)
        : e instanceof LockStation
          ? (hooks.lockRefused?.(inner, ws, st, null, { why: e.why }) ?? e)
          : e;
    return replaced;
  };
  const sampleHead = { seq: 0, hash: "aa".repeat(32), genesis: "aa".repeat(32) };
  for (const [reason, key] of [
    ["this station's workspace lock is broken; run `stillfail lock reset` on it", "station.refused.lock.broken"],
    ["this device goes by its person's own lock in this workspace, and it brought none", "station.refused.lock.needsPersonLock"],
    ["this device brought a lock at odds with the one its person has here", "station.refused.lock.atOdds"],
  ] as const) {
    setCurrent("zh");
    const got = passThrough({ error: reason, errorCode: { key }, code: "lock_unconfirmed", lock: sampleHead }, reason);
    assert.equal(got.code, "lock_unconfirmed");
    assert.deepEqual(got.coded, { key });
    assert.equal(got.message, t("core-logic.mesh.lock_unconfirmed", { reason: tr("zh", key) }));
    assert.deepEqual(got.data, { head: sampleHead }, "fresh coded refusal preserves data.head for adoption probing");
    // Subsequent lockWaiting preserves the coded refusal in the active language without replaying a stale head.
    setCurrent("en");
    const waited = hooks.lockWaiting?.(inner, ws, st);
    assert.ok(waited !== null && waited !== undefined);
    assert.deepEqual(waited.coded, { key });
    assert.equal(waited.message, t("core-logic.mesh.lock_unconfirmed", { reason: tr("en", key) }));
    assert.equal(waited.data, undefined, "waiting cache does not replay stale head");
  }
  // Plain lock_unconfirmed without errorCode still shows the generic approval prompt.
  setCurrent("en");
  const plain = passThrough({ error: "this device is not in the lock", code: "lock_unconfirmed", lock: null }, "this device is not in the lock");
  assert.equal(plain.code, "lock_unconfirmed");
  assert.equal(plain.coded, undefined);
  assert.equal(plain.message, t("core-misc.lock.unconfirmedNoCode", { name: "Team" }));
  // lock_station with errorCode passes through lockRefused unchanged.
  for (const [why, key] of [
    ["waiting", "station.refused.lock.notGiven"],
    ["update", "station.refused.lock.updateApp"],
    ["pending", "station.refused.lock.leftOutPending"],
    ["unpinned", "station.refused.lock.leftOutUnpinned"],
    ["home", "station.refused.lock.leftOutHome"],
  ] as const) {
    const ls = passThrough({ error: "raw", errorCode: { key }, code: "lock_station", why }, "raw");
    assert.equal(ls.code, "lock_station");
    assert.deepEqual(ls.coded, { key });
    assert.equal(ls.message, tr("en", key));
  }
  setCurrent("zh");
});
