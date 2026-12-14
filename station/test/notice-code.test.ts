// The station's own words as codes (ops/notice-code.ts): a `Said` and every notice says the same text as before, in the
// station's language, beside a code a client takes; notices keep it in `entries.notice` and readers give it as
// `noticeCode`.
import { withoutSidebarProjection } from "./legacy-message-fixture.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { LANGS, Said, setStationLang, stationLang, tr, type Lang } from "../src/ops/i18n.ts";
import { asNotice, code, failedCode, placeholdersOf, quote, reasonOf, render, restingAt, type NoticeArg, type NoticeCode, validCode } from "../src/ops/notice-code.ts";
import {
  cannotStartWords, cannotStartWordsCoded, codexStillOldCoded, compactFailed, compactFailedCoded, compactFailedNotice, compactFailedNoticeCoded,
  failureNotice, failureNoticeCoded, limitShownNotice, limitShownNoticeCoded, withSaid,
} from "../src/sessions/actor.ts";
import { formatOverageCreditsNotice, overageCreditsCode } from "../src/sessions/accounts.ts";
import { ccCoded } from "../src/sessions/cc.ts";
import { calledCode } from "../src/move/scheduler.ts";
import { sayCodeOf } from "../src/move/module.ts";
import { Refused } from "../src/mesh/bus.ts";
import { RenewRefused, renewAnswer } from "../src/accounts/console.ts";
import { ModelUnsupportedError } from "../src/agents/runtime.ts";
import { errorBack } from "../src/sessions/mb-actor.ts";
import { leaderNameOf } from "../src/sessions/chat-configure.ts";
import type { ThreadRow } from "../src/store/rows.ts";
import { unreadableDirCode, unreadableDirMessage } from "../src/ops/files.ts";
import { Store } from "../src/store/store.ts";
import { entryJson } from "../src/store/archive.ts";
import { STATION_AUTHOR } from "../src/store/rows.ts";
import { codeProblems } from "./notice-code-check.ts";

const was = stationLang();
const dirs: string[] = [];
after(() => {
  setStationLang(was);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/// Each of the station's two first languages, said in turn.
function inEach(f: (lang: Lang) => void) {
  for (const lang of ["zh", "en"] as const) {
    setStationLang(lang);
    f(lang);
  }
  setStationLang(was);
}

const valid = (c: NoticeCode, text?: string) => assert.deepEqual(codeProblems(c, text), [], JSON.stringify(c));

// Every `Said` of station/src as it is made there (plan §2.6), with values of each kind it is given.
const SAID: [string, Record<string, unknown>][] = [
  ["station.claudeAuth.machineRunsOut", {}], ["station.updates.codexMissingHostChat", {}], ["station.speed.ultrafast_unavailable", {}],
  ["station.dsh.noTools", {}], ["station.session.cwdDenied", { cwd: "/w/a" }], ["station.session.cwdDeniedMac", { cwd: "/w/a", program: "still.fail" }],
  ["station.claudeAuth.noCredentials", {}], ["station.claudeAuth.keychainUnreadable", {}], ["station.claudeAuth.credentialsUnreadable", {}],
  ["station.claudeAuth.saveFailed", {}], ["station.claudeAuth.keychainAccount", {}], ["station.claudeAuth.keychainTimeout", {}],
  ["station.claudeAuth.keychainWrite", {}], ["station.claudeAuth.keychainSaveFailed", {}], ["station.claudeToken.saveFailed", {}],
  ["station.claudeAuth.refreshFailed", {}], ["station.claudeAuth.refreshUnavailable", { status: 503 }], ["station.claudeAuth.badResponse", {}],
  ["station.claudeAuth.noAccessToken", {}], ["station.claudeAuth.noExpiry", {}], ["station.claudeAuth.changedDuringRefresh", {}],
  ["station.claudeAuth.lockFailed", {}], ["station.claudeAuth.refreshLocked", {}], ["station.claudeAuth.expiredNoRefresh", {}],
  ["station.claudeAuth.refreshRefused", { status: 401 }], ["station.quota.signInExpired", {}], ["station.quota.agyLocationUnavailable", {}],
  ["station.quota.codexLogin", {}], ["station.share.notLent", {}], ["station.share.notRenewed", {}], ["station.claudeToken.notToken", {}], ["station.claudeToken.refused", { status: 401 }],
  ["station.claudeToken.unchecked", { status: "-" }],
  ["station.notice.codexVersionUnknown", {}], ["station.notice.codexNoNewVersion", {}], ["station.notice.codexDifferentPath", {}],
  ["station.move.onItsWay", { station: "Cedar" }], ["station.move.noAnswer", { station: "Cedar" }], ["station.move.gone", { station: "Cedar" }],
  ["station.move.off", {}], ["station.move.unreachable", { station: "Cedar" }], ["station.move.offThere", { station: "Cedar" }],
  ["station.move.previousStill", {}], ["station.move.why.allNoRoom", { station: "Cedar", free: "1.0 GB", adds: "3.0 GB", floor: "20.0 GB", short: "22.0 GB", n: 7 }],
  ["station.move.why.cloneLogin", { station: "Cedar", url: "https://github.com/o/r.git", host: "github.com" }],
  ["station.move.why.cloneLate", { url: "https://github.com/o/r.git", station: "Cedar", minutes: 30 }],
  ["station.move.sched.nothing", {}], ["station.move.sched.nothingThere", {}],
  ["station.move.why.unanswered", {}], ["station.move.why.failedHere", {}],
  ["station.move.why.carryUnanswered", {}], ["station.move.why.carryFailed", {}], ["station.move.why.cannotRead", { path: "/w/a", count: 1 }],
  ["station.move.why.noSpace", {}], ["station.move.why.abandonedBy", { by: "ada@x.com" }], ["station.move.why.abandoned", {}],
  ["station.move.why.inTurn", { chat: "Fix the build" }], ["station.move.why.turnLate", { chat: "Fix the build", minutes: 10 }],
  ["station.move.why.noRoom", { station: "Cedar", free: "1.0 GB", need: "3.0 GB", floor: "20.0 GB" }], ["station.move.why.noGit", { station: "Cedar", n: 2 }],
  ["station.move.why.stopping", {}], ["station.move.why.filesMissing", { n: 3 }],
  ["station.move.restartedMidway", { station: "Cedar" }],
  ["station.share.stationsUnknown", {}], ["station.share.moveUnknown", {}], ["station.share.moveMachine", {}], ["station.share.moveBorrowed", {}],
  ["station.share.moveWhere", {}], ["station.share.moving", {}], ["station.share.moveNotTaken", {}],
  ["station.place.gone", { cwd: "/w/a" }], ["station.place.notDir", { cwd: "/w/a" }], ["station.place.timeout", { cwd: "/w/a", seconds: 5, machine: "Mac" }],
];

test("a Said is its code: its words are the catalog's for that code, byte for byte, in every language it is said in", () => {
  for (const [key, args] of SAID) {
    const c = code(key, args as Record<string, string | number>);
    valid(c);
    for (const lang of LANGS) assert.equal(new Said(c, lang).message, tr(lang, key, args), `${key} (${lang})`);
    inEach((lang) => assert.equal(new Said(c).message, tr(lang, key, args), `${key} in the station's language (${lang})`));
  }
});

test("a code names its args in its en words' order, only those its words take, nothing for none", () => {
  assert.deepEqual(code("station.move.why.noSpace"), { key: "station.move.why.noSpace" });
  assert.deepEqual(Object.keys(code("station.move.why.noRoom", { floor: "f", need: "n", free: "x", station: "s" }).args!), placeholdersOf("station.move.why.noRoom"));
  // (a value the words do not take: left out, as `here` of a stop of a chat whose need was moved away)
  const stopped = code("station.move.stoppedChatHere", { here: "A", item: "chat x", there: "" });
  assert.deepEqual(Object.keys(stopped.args!).sort(), ["here", "item"]);
  valid(stopped);
  assert.deepEqual(Object.keys(failedCode(restingAt(code("station.cc.said", { who: "Ada" }), 9))), ["key", "args", "failed", "restAt"]);
});

test("a nested code is said first, a list joined as the station joins one, in the language asked", () => {
  const files = ["/w/a", "/w/b"];
  for (const lang of LANGS) {
    const c = code("station.move.why.cannotRead", { path: { list: files }, count: 2 });
    valid(c);
    assert.equal(render(c, lang), tr(lang, "station.move.why.cannotRead", { path: files.join(tr(lang, "station.list.separator")), count: 2 }));
    const at = code("station.move.why.atStage", { stage: code("station.move.stage.put"), why: code("station.move.why.noSpace") });
    valid(at);
    assert.equal(render(at, lang), tr(lang, "station.move.why.atStage", { stage: tr(lang, "station.move.stage.put"), why: tr(lang, "station.move.why.noSpace") }));
    const differs = code("station.move.why.notWhatSent", { what: code("station.move.why.countRows", { sent: 3, table: "turns", there: 2 }) });
    valid(differs);
    assert.equal(render(differs, lang), tr(lang, "station.move.why.notWhatSent", { what: tr(lang, "station.move.why.countRows", { sent: 3, table: "turns", there: 2 }) }));
  }
  const item = calledCode({ module: "chats", label: "chat:Fix the build" });
  valid(item);
  inEach((lang) => assert.equal(render(code("station.move.sched.noItem", { item })), tr(lang, "station.move.sched.noItem", { item: tr(lang, "station.move.called", { what: tr(lang, "station.move.module.chats"), label: "Fix the build" }) })));
});

test("a failed turn's notice: the same words as before, its code failed, the runtime's first line a quote in it", () => {
  inEach((lang) => {
    const t = (key: string, args?: Record<string, unknown>) => tr(lang, key, args);
    const cases: [Parameters<typeof failureNotice>[0], string, NoticeCode][] = [
      [{ kind: "failed", reason: "rate_limit", message: "429 Too Many Requests" }, `⚠️ ${withSaid(t("station.notice.rateLimit"), "429 Too Many Requests")}`, { key: "station.notice.rateLimit", failed: true }],
      [{ kind: "failed", reason: "auth", message: "401" }, `⚠️ ${withSaid(t("station.notice.auth"), "401")}`, { key: "station.notice.auth", failed: true }],
      [{ kind: "failed", reason: "other", message: "boom\nstack" }, `⚠️ ${withSaid(t("station.notice.failedWhy", { why: "boom" }), "boom\nstack")}`, { key: "station.notice.failedWhy", args: { why: "boom" }, failed: true }],
      [{ kind: "failed", reason: "other", message: "" }, `⚠️ ${t("station.notice.failed")}`, { key: "station.notice.failed", failed: true }],
      [{ kind: "failed", reason: "model_unsupported" as never, message: "The 'gpt-x' model is not supported" }, `⚠️ ${withSaid(t("station.notice.modelWhy", { why: "The 'gpt-x' model is not supported" }), "The 'gpt-x' model is not supported")}`, { key: "station.notice.modelWhy", args: { why: "The 'gpt-x' model is not supported" }, failed: true }],
    ];
    for (const [outcome, text, c] of cases) {
      const got = failureNoticeCoded(outcome);
      assert.equal(got.text, text);
      assert.equal(failureNotice(outcome), text);
      assert.deepEqual(got.code, c);
      valid(got.code!, got.text);
    }
    assert.deepEqual(failureNoticeCoded({ kind: "completed" } as never), { text: "", code: null });
    const shown = limitShownNoticeCoded("gpt-5", "limit hit");
    assert.equal(shown.text, `⚠️ ${withSaid(t("station.notice.limitShown", { model: "gpt-5" }), "limit hit")}`);
    assert.equal(limitShownNotice(null, "x"), `⚠️ ${withSaid(t("station.notice.limitShownAccount"), "x")}`);
    assert.deepEqual(shown.code, { key: "station.notice.limitShown", args: { model: "gpt-5" }, failed: true });
    valid(shown.code, shown.text);
    const old = codexStillOldCoded("needs 0.130");
    assert.equal(old.text, `⚠️ ${withSaid(t("station.notice.codexStillOld"), "needs 0.130")}`);
    valid(old.code, old.text);
  });
});

test("compaction that failed or could not begin: the same words, the reason nested (a Said's own code)", () => {
  inEach((lang) => {
    const t = (key: string, args?: Record<string, unknown>) => tr(lang, key, args);
    const short = compactFailedNoticeCoded({ kind: "failed", reason: "other", message: "Not enough messages to compact" });
    assert.equal(short.text, `⚠️ ${withSaid(t("station.notice.compactFailed", { why: t("station.context.tooShort") }), "Not enough messages to compact")}`);
    assert.deepEqual(short.code, { key: "station.notice.compactFailed", args: { why: { key: "station.context.tooShort" } }, failed: true });
    valid(short.code, short.text);
    const limit = compactFailedNoticeCoded({ kind: "failed", reason: "rate_limit", message: "429" });
    assert.equal(limit.text, compactFailedNotice({ kind: "failed", reason: "rate_limit", message: "429" }));
    assert.deepEqual(limit.code.args, { why: { key: "station.failure.rateLimit" } });
    const said = new Said(code("station.claudeAuth.refreshFailed"));
    const begun = compactFailedCoded(said);
    assert.equal(begun.text, t("station.notice.compactFailed", { why: said.message }));
    assert.equal(compactFailed(said), begun.text);
    assert.deepEqual(begun.code, { key: "station.notice.compactFailed", args: { why: { key: "station.claudeAuth.refreshFailed" } } });
    valid(begun.code);
  });
});

test("an agent that could not start: a Said's code nested as why, a provider's failure by its kind, else the bare frame; the error's words in the detail only", () => {
  inEach((lang) => {
    const t = (key: string, args?: Record<string, unknown>) => tr(lang, key, args);
    const said = new RenewRefused(401, code("station.claudeAuth.refreshRefused", { status: 401 }));
    const own = cannotStartWordsCoded(said);
    assert.equal(own.text, t("station.notice.cannotStartWhy", { why: said.message }));
    assert.equal(cannotStartWords(said), own.text);
    assert.deepEqual(own.code, { key: "station.notice.cannotStartWhy", args: { why: { key: "station.claudeAuth.refreshRefused", args: { status: 401 } } } });
    valid(own.code);
    const auth = cannotStartWordsCoded(new Error("Invalid API key · Please run /login"));
    assert.equal(auth.text, withSaid(t("station.notice.cannotStartWhy", { why: t("station.failure.auth") }), "Invalid API key · Please run /login"));
    assert.deepEqual(auth.code, { key: "station.notice.cannotStartWhy", args: { why: { key: "station.failure.auth" } } });
    const bare = cannotStartWordsCoded(new Error("spawn ENOENT"));
    assert.equal(bare.text, withSaid(t("station.notice.cannotStart"), "spawn ENOENT"));
    assert.deepEqual(bare.code, { key: "station.notice.cannotStart" });
    // (FB-121: ModelUnsupportedError formats with actionable station.failure.modelUnsupported, including across errorBack)
    const unsupported = cannotStartWordsCoded(new ModelUnsupportedError("agy session/set_model: Unknown model ID: gemini-4-argon", "p1"));
    assert.equal(unsupported.text, withSaid(t("station.notice.cannotStartWhy", { why: t("station.failure.modelUnsupported") }), "agy session/set_model: Unknown model ID: gemini-4-argon"));
    assert.deepEqual(unsupported.code, { key: "station.notice.cannotStartWhy", args: { why: { key: "station.failure.modelUnsupported" } } });
    valid(unsupported.code);
    const roundTripped = errorBack({ message: "agy session/set_model: Unknown model ID: gemini-4-argon", said: false, modelUnsupported: true, modelUnsupportedProfile: "p1" });
    assert.ok(roundTripped instanceof ModelUnsupportedError);
    assert.deepEqual(cannotStartWordsCoded(roundTripped).code, unsupported.code);
    // (a Said made in another language than the station's: its words as it said them, its code the same)
    const other = new Said(code("station.claudeAuth.lockFailed"), lang === "zh" ? "en" : "zh");
    assert.equal(cannotStartWordsCoded(other).text, t("station.notice.cannotStartWhy", { why: other.message }));
  });
});

test("the station's other notices and words: credits, a folder it cannot read, a copy to a thread, a move's reasons", () => {
  inEach((lang) => {
    for (const credits of [{ unlimited: true, balance: null }, { unlimited: false, balance: "1234.5 CU" }, { unlimited: false, balance: "1234.567" }]) {
      const c = overageCreditsCode("Team Max", credits);
      valid(c);
      assert.equal(render(c), formatOverageCreditsNotice(lang, "Team Max", credits));
    }
    assert.deepEqual(overageCreditsCode("Team Max", { unlimited: false, balance: "12" }).args?.credits, { key: "station.notice.creditsBalance", args: { balance: "12" } });
    assert.equal(render(unreadableDirCode("/w/a", ["node"])), unreadableDirMessage(lang, "/w/a", ["node"]));
    const cc = ccCoded("<@UADA>", "can you look at #42?");
    assert.equal(cc.text, `${tr(lang, "station.cc.said", { who: "<@UADA>" })}\n\ncan you look at #42?`);
    assert.equal(cc.text.slice(cc.code.restAt), "can you look at #42?");
    valid(cc.code, cc.text);
    assert.deepEqual(ccCoded("Ada", "").code, { key: "station.cc.said", args: { who: "Ada" } });
    // (a move's reason: the station's own by its code; the other station's words as they came, with none)
    assert.deepEqual(sayCodeOf(new Said(code("station.move.why.noSpace")), "x").code, { key: "station.move.why.noSpace" });
    // (a refusal, this station's or another's: its words as they came, with no code)
    assert.deepEqual(sayCodeOf(new Refused("not a station of this workspace"), "x"), { text: "not a station of this workspace", code: null });
    assert.deepEqual(sayCodeOf(new Error("EIO"), "x"), { text: tr(lang, "station.move.why.failedHere"), code: { key: "station.move.why.failedHere" } });
  });
  assert.deepEqual(reasonOf(new Said(code("station.dsh.noTools"))), { key: "station.dsh.noTools" });
  assert.equal(reasonOf(new Error("not_in_channel")), "not_in_channel");
});

test("a notice keeps its code in entries.notice, read back and told as noticeCode after change; a person's entry and a notice from before have none", () => {
  const dir = mkdtempSync(join(tmpdir(), "notice-code-"));
  dirs.push(dir);
  const path = join(dir, "s.db");
  let store = Store.open(path);
  const thread = store.openThread("ember", "c", "1", null, null).id;
  const c = failedCode(code("station.notice.toolsOutOfReach", { runtime: "Claude Code", profile: "Max" }));
  const text = `⚠️ ${render(c)}`;
  store.insertMessage({ thread, ts: "1", authorKind: STATION_AUTHOR, author: STATION_AUTHOR, text, notice: c, change: { was: { runtime: "claude" }, now: { runtime: "codex" } } as never });
  store.insertMessage({ thread, ts: "2", authorKind: "person", author: "ada@x.com", text: "hi" });
  const [person, notice] = store.entriesBefore(thread, null, 10).reverse();
  assert.deepEqual(notice!.noticeCode, c);
  assert.equal(notice!.text, text, "the text as it always was");
  assert.equal(person!.noticeCode, undefined);
  assert.deepEqual(Object.keys(entryJson(notice!)).slice(-3), ["at", "change", "noticeCode"]);
  assert.ok(!("noticeCode" in entryJson(person!)));
  assert.ok(!("notice" in entryJson(notice!)), "never `notice`: cores from before read that as other words");
  const raw = store.db.prepare("SELECT notice FROM entries WHERE thread = ? ORDER BY n").all(thread) as { notice: string | null }[];
  assert.deepEqual(raw.map((r) => r.notice), [JSON.stringify(c), null]);
  store.close();
  // (a station from before the column: brought up once, its rows with none; opened again, nothing more)
  const db = new DatabaseSync(path);
  withoutSidebarProjection(db);
  db.exec("ALTER TABLE entries DROP COLUMN notice");
  db.close();
  store = Store.open(path);
  assert.deepEqual(store.entriesBefore(thread, null, 10).map((e) => e.noticeCode), [undefined, undefined]);
  store.close();
  store = Store.open(path);
  assert.equal((store.db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('entries') WHERE name = 'notice'").get() as { n: number }).n, 1);
  // (one not a code, as a hand-edited row: read as none)
  store.db.prepare("UPDATE entries SET notice = ? WHERE thread = ?").run("{\"words\":1}", thread);
  assert.deepEqual(store.entriesBefore(thread, null, 10).map((e) => e.noticeCode), [undefined, undefined]);
  // (`failed` is kept exactly when its text begins with "⚠️ ", whatever the code said, as the program marks it)
  const plain = code("station.notice.stopped");
  store.insertMessage({ thread, ts: "3", authorKind: STATION_AUTHOR, author: STATION_AUTHOR, text: `⚠️ ${render(plain)}`, notice: restingAt(plain, 3) });
  store.insertMessage({ thread, ts: "4", authorKind: STATION_AUTHOR, author: STATION_AUTHOR, text: render(plain), notice: failedCode(plain) });
  const [unmarked, marked] = store.entriesBefore(thread, null, 10).reverse();
  assert.deepEqual(Object.entries(marked!.noticeCode!), [["key", "station.notice.stopped"], ["failed", true], ["restAt", 3]]);
  assert.deepEqual(unmarked!.noticeCode, plain);
  // (one not valid whole, a leader's title over 4,000 units, kept as none, as the Pion station keeps it: its text read)
  const long = code("station.session.adoptedByAgent", { from: "x".repeat(4001) });
  store.insertMessage({ thread, ts: "5", authorKind: STATION_AUTHOR, author: STATION_AUTHOR, text: render(long), notice: long });
  assert.equal(store.entriesBefore(thread, null, 1)[0]!.noticeCode, undefined);
  assert.equal((store.db.prepare("SELECT notice FROM entries WHERE thread = ? AND ts = '5'").get(thread) as { notice: string | null }).notice, null);
  // (an edit keeps a code as a message does: valid whole, `failed` by its own text; with none, none)
  const resting = restingAt(plain, render(plain).length + 2);
  store.editMessage("ember", "c", "1", "4", `${render(plain)}\n\nmore`, failedCode(resting));
  const edited = store.entriesBefore(thread, null, 1)[0]!;
  assert.equal(edited.kind, "edit");
  assert.deepEqual(edited.noticeCode, resting);
  store.editMessage("ember", "c", "1", "4", `${render(plain)}\n\nmore still`, long);
  assert.equal(store.entriesBefore(thread, null, 1)[0]!.noticeCode, undefined);
  store.editMessage("ember", "c", "1", "4", "words of no code");
  assert.equal(store.entriesBefore(thread, null, 1)[0]!.noticeCode, undefined);
  assert.deepEqual(store.entriesBefore(thread, null, 3).map((e) => e.kind), ["edit", "edit", "edit"]);
  store.close();
});

test("a renewal the provider refused: its code quotes its own words after the station's, its text the provider's words as before codes", () => {
  inEach((lang) => {
    const refused = (said: string) => {
      try {
        renewAnswer(400, null, () => said);
      } catch (e) {
        assert.ok(e instanceof RenewRefused);
        return e;
      }
      assert.fail("not refused");
    };
    const quoted = refused("invalid_grant");
    assert.deepEqual(quoted.code, { key: "station.quota.signInExpiredSaying", args: { said: "invalid_grant" } });
    assert.equal(quoted.message, "invalid_grant", "the text every core reads, as it was");
    valid(quoted.code!);
    const status = refused("HTTP 401");
    assert.deepEqual(status.code, { key: "station.quota.signInExpired" });
    assert.equal(status.message, "HTTP 401");
    // (so the cannot-start notice an old core reads is the same as before codes)
    assert.equal(cannotStartWords(quoted), tr(lang, "station.notice.cannotStartWhy", { why: "invalid_grant" }));
    assert.deepEqual(cannotStartWordsCoded(quoted).code, { key: "station.notice.cannotStartWhy", args: { why: { key: "station.quota.signInExpiredSaying", args: { said: "invalid_grant" } } } });
  });
});

test("a code from elsewhere is taken only when valid, as a client takes it; render never throws", () => {
  const deep = (n: number): unknown => (n === 1 ? { key: "station.context.tooShort" } : { key: "station.notice.compactFailed", args: { why: deep(n - 1) } });
  assert.ok(validCode(deep(4)), "four codes deep");
  assert.ok(!validCode(deep(5)), "five codes deep");
  assert.ok(validCode({ key: "station.notice.stopped", failed: true, restAt: 3 }));
  assert.ok(validCode({ key: "station.notice.stopped", restAt: 2.5 }));
  assert.ok(validCode({ key: "station.notice.stopped", restAt: -1 }));
  for (const bad of [
    null, "station.notice.stopped", [], { key: "station.nope.never" }, { key: "Station.notice.stopped" }, { key: "station.notice.stopped", args: {} },
    { key: "station.notice.stopped", extra: 1 }, { key: "station.notice.stopped", failed: false },
    { key: "station.notice.failedWhy" }, { key: "station.notice.failedWhy", args: { why: null } }, { key: "station.notice.failedWhy", args: { why: "x", more: "y" } },
    { key: "station.notice.failedWhy", args: { why: "x".repeat(4001) } }, { key: "station.notice.failedWhy", args: { why: Infinity } },
    { key: "station.notice.failedWhy", args: { why: { list: "abc" } } }, { key: "station.notice.failedWhy", args: { why: { list: Array(101).fill("a") } } },
    { key: "station.notice.failedWhy", args: { why: { list: ["a"], more: 1 } } },
    { key: "station.notice.compactFailed", args: { why: { key: "station.context.tooShort", failed: true } } },
    { key: "station.notice.compactFailed", args: { why: { key: "station.context.tooShort", restAt: 1 } } },
    // (restAt only a finite number, as Pion station_ops `valid_code` has it)
    { key: "station.notice.stopped", restAt: "3" }, { key: "station.notice.stopped", restAt: null }, { key: "station.notice.stopped", restAt: Infinity },
  ]) assert.ok(!validCode(bad), JSON.stringify(bad));
  for (const odd of [{ key: "station.notice.failedWhy", args: { why: null } }, { key: "station.notice.failedWhy", args: { why: { list: "abc" } } }, { key: "station.notice.failedWhy", args: null }])
    assert.equal(typeof render(odd as unknown as NoticeCode), "string");
  // (a code this station made is said whole however deep: only one from elsewhere is held to four)
  const five = deep(5) as NoticeCode;
  assert.equal(render(five, "en"), tr("en", "station.notice.compactFailed", { why: render(deep(4) as NoticeCode, "en") }));
  assert.ok(render(five, "en").includes(tr("en", "station.context.tooShort")), render(five, "en"));
  assert.equal(quote("a".repeat(3999) + "😀"), "a".repeat(3999), "a surrogate pair is never cut");
});

test("a notice's code is kept byte for byte as the Pion station keeps it (notice-bodies.json, Pion station_ops/station_store notice_bodies_test.pion)", () => {
  const { cases } = JSON.parse(readFileSync(new URL("./notice-bodies.json", import.meta.url), "utf8")) as {
    cases: { key: string; args: [string, NoticeArg][]; restAt?: number; text: string; notice: string }[];
  };
  assert.ok(cases.length > 0);
  setStationLang("en");
  try {
    for (const c of cases) {
      const made = code(c.key, Object.fromEntries(c.args));
      const kept = asNotice(c.text, c.restAt !== undefined ? restingAt(made, c.restAt) : made);
      assert.equal(JSON.stringify(kept), c.notice, c.key);
      assert.ok(validCode(kept), c.key);
      if (!c.text.startsWith("⚠️ ") && c.restAt === undefined) assert.equal(render(made), c.text, c.key);
    }
  } finally {
    setStationLang(was);
  }
});

test("a failed turn's notice is the Pion station's byte for byte, its provider's first line cut by UTF-16 units (notice-bodies.json failures)", () => {
  const { failures } = JSON.parse(readFileSync(new URL("./notice-bodies.json", import.meta.url), "utf8")) as {
    failures: { outcome: Parameters<typeof failureNoticeCoded>[0]; text: string; notice: string }[];
  };
  assert.ok(failures.some((f) => /\p{Script=Han}/u.test(f.outcome.kind === "failed" ? f.outcome.message : "")), "CJK cases");
  assert.ok(failures.some((f) => f.outcome.kind === "failed" && /\p{Extended_Pictographic}/u.test(f.outcome.message)), "emoji cases");
  setStationLang("en");
  try {
    for (const f of failures) {
      const { text, code: made } = failureNoticeCoded(f.outcome);
      assert.equal(text, f.text);
      assert.equal(JSON.stringify(asNotice(text, made!)), f.notice);
      const why = (made!.args as { why?: unknown } | undefined)?.why;
      // (never half a surrogate pair, never over 200 units)
      if (typeof why === "string") assert.ok(why.length <= 200 && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(why), why);
      valid(made!, text);
    }
  } finally {
    setStationLang(was);
  }
});

test("a said error a program from before codes hands back keeps the station's words in the headline (mb-actor errorBack)", () => {
  inEach((lang) => {
    const old = errorBack({ message: "Startup timed out; reply to retry", said: true });
    assert.ok(old instanceof Said);
    assert.equal(cannotStartWords(old), tr(lang, "station.notice.cannotStartWhy", { why: "Startup timed out; reply to retry" }));
    assert.deepEqual(cannotStartWordsCoded(old).code, { key: "station.notice.cannotStartWhy", args: { why: "Startup timed out; reply to retry" } });
    // (one with a code not valid, the same; one valid, its code nested and its words as they came)
    assert.deepEqual(cannotStartWordsCoded(errorBack({ message: "x", said: true, code: { key: "station.notice.noSuchKey" } })).code, { key: "station.notice.cannotStartWhy", args: { why: "x" } });
    const coded = errorBack({ message: "Timed out", said: true, code: { key: "station.notice.openTimedOut" } });
    assert.equal(cannotStartWords(coded), tr(lang, "station.notice.cannotStartWhy", { why: "Timed out" }));
    assert.deepEqual(cannotStartWordsCoded(coded).code, { key: "station.notice.cannotStartWhy", args: { why: { key: "station.notice.openTimedOut" } } });
    assert.ok(!(errorBack({ message: "boom", said: false }) instanceof Said));
  });
});

test("an error the program hands back is worded as the Pion station words it: a said one's words whole in the text, its code nested (notice-bodies.json saidErrors)", () => {
  const { saidErrors } = JSON.parse(readFileSync(new URL("./notice-bodies.json", import.meta.url), "utf8")) as {
    saidErrors: { words: "cannotStartWords" | "compactFailed"; error: Parameters<typeof errorBack>[0]; text: string; notice: string }[];
  };
  // (one said whose words are not its code's, one longer than a code's value may be)
  assert.ok(saidErrors.some((s) => s.error.said === true && s.error.message.length > 4000));
  setStationLang("en");
  try {
    for (const s of saidErrors) {
      const { text, code: made } = (s.words === "cannotStartWords" ? cannotStartWordsCoded : compactFailedCoded)(errorBack(s.error));
      assert.equal(text, s.text, s.words);
      assert.equal(JSON.stringify(asNotice(text, made)), s.notice, s.words);
      valid(made, text);
    }
  } finally {
    setStationLang(was);
  }
});

test("a lead notice names its leader as the Pion station names it (notice-bodies.json leaders)", () => {
  const { leaders } = JSON.parse(readFileSync(new URL("./notice-bodies.json", import.meta.url), "utf8")) as {
    leaders: { chat: { title: string | null; autoTitle: string | null; surface: string; channel: string; firstText: string | null } | null; sessionTitle: string | null; from: NoticeArg }[];
  };
  assert.ok(leaders.length > 0);
  for (const l of leaders) {
    const chat = l.chat === null ? null : { thread: { title: l.chat.title, autoTitle: l.chat.autoTitle, surface: l.chat.surface, channel: l.chat.channel } as ThreadRow, firstText: l.chat.firstText };
    assert.deepEqual(leaderNameOf(chat, l.sessionTitle), l.from, JSON.stringify(l));
    // (as a lead notice keeps it)
    valid(code("station.session.adoptedByAgent", { from: l.from }));
  }
});
