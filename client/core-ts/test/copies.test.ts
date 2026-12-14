// A station's backups as its 设置 shows them (copies.ts): one row, and on a new station a backup of a station no
// longer there to restore; a station retired and one taking a retired one's chats in, as its page's 迁移 says them;
// and a lost station's links opening the station that took its place (asks.ts `linkNow`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { linkNow, linkTarget } from "../src/asks.ts";
import { conform } from "../src/conform.ts";
import { copiesShown } from "../src/copies.ts";
import { Doing } from "../src/doing.ts";
import { holdLanguage } from "../src/i18n.ts";
import { request } from "../src/ops.ts";
import { shapeOf } from "../src/present.ts";
import { parseTopic } from "../src/protocol.ts";
import { answers, call, count } from "./helpers.ts";
import { base, started, stationReplies, status } from "./station-fixture.ts";

holdLanguage();
const c = { now: 10 * 60_000, offsetMin: 0 };
const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

const keeper = (station: string, name: string, o: { to?: number; at?: number | null; error?: string | null; reason?: string | null; partial?: boolean; lacking?: number }) =>
  ({ station, name, to: o.to ?? 7, at: o.at === undefined ? 8 * 60_000 : o.at, error: o.error ?? null, reason: o.reason ?? null, partial: o.partial ?? false, lacking: o.lacking ?? 0 });

test("S3 snapshot versions survive projection and conformance only when present", () => {
  const versioned = copiesShown({ backup: { s3Version: A, s3: [] } }, c);
  assert.equal(versioned.backup.s3Version, A);
  assert.ok("ok" in conform("StationCopies", versioned));
  for (const s3Version of [undefined, "", null, 42, {}]) {
    const legacy = copiesShown({ backup: { s3Version, s3: [] } }, c);
    assert.ok(!Object.hasOwn(legacy.backup, "s3Version"));
  }
});

test("S3 snapshot writes forward the version and refresh the overview when refused", async () => {
  const params = { station: "ws/st", s3: [], expectedS3Version: A };
  const pending = { key: "station.refused.copies.cleanupPending", args: { deletes: 2, legacy: 1, compaction: 3 } };
  const held = { key: "station.refused.copies.archiveHeld", args: { n: 1 } };
  assert.deepEqual(request("copies.setSettings", params)?.body, { s3: [], expectedS3Version: A });
  const forced = { ...params, forceRemovePending: true, forceRemoveToken: B };
  assert.deepEqual(request("copies.setSettings", forced)?.body, { s3: [], expectedS3Version: A, forceRemovePending: true, forceRemoveToken: B });
  for (const invalid of [undefined, null, "", {}, 42]) {
    assert.deepEqual(request("copies.setSettings", { ...params, expectedS3Version: invalid })?.body, { s3: [] });
  }

  const doing = new Doing();
  doing.start("copies.setSettings", forced, 0);
  assert.ok(!JSON.stringify(doing.value(() => false)).includes("forceRemoveToken"));

  const { core, host } = await started(base());
  try {
    const ui = core.connect();
    const replies = [
      { statusCode: 409, errorCode: pending, token: B, expected: B, refresh: false },
      { statusCode: 409, errorCode: pending, token: "", refresh: true },
      { statusCode: 409, errorCode: held, token: B, refresh: true },
      { statusCode: 409, errorCode: pending.key, token: B, refresh: true },
      { statusCode: 409, refresh: true },
      { statusCode: 409, force: true, refresh: true },
      { statusCode: 409, errorCode: pending, token: C, expected: C, force: true, refresh: true },
      { statusCode: 409, legacy: true, refresh: false },
      { statusCode: 403, errorCode: pending, token: B, refresh: false },
    ];
    for (const [i, { statusCode, errorCode, token, expected, refresh, force, legacy }] of replies.entries()) {
      stationReplies(host, (req) =>
        req.method === "PUT" && new URL(req.url).pathname.endsWith("/copies/settings")
          ? status(statusCode, { error: "raw refusal", errorCode, forceToken: token })
          : undefined,
      );
      const before = count(host, "/admin/api/overview");
      const write = force ? forced : legacy ? { station: "ws/st", s3: [] } : params;
      call(core, ui, i + 1, "copies.setSettings", write);
      await host.settle();
      assert.equal(count(host, "/admin/api/overview") > before, refresh, `refresh for reply ${i + 1}`);
      const answer = answers(host.emitted, i + 1);
      assert.ok(answer?.error);
      const error = answer.error as { status: number; message: string; errorCode?: unknown; forceToken?: string };
      assert.equal(error.status, statusCode);
      const coded = statusCode === 409 && typeof errorCode === "object";
      assert.deepEqual(error.errorCode, coded ? errorCode : undefined);
      assert.equal(error.forceToken, expected);
      assert.equal(Object.hasOwn(error, "forceToken"), expected !== undefined);
      if (coded) assert.notEqual(error.message, "raw refusal");
    }
  } finally {
    core.close();
  }
});

test("cloud backup cleanup sends one request and requires the station's acceptance", async () => {
  const { core, host } = await started(base());
  try {
    const ui = core.connect();
    const route = "/admin/api/copies/compact";
    for (const [id, reply, expectedError] of [
      [1, status(503, { code: "unavailable" }), "unavailable"],
      [2, status(200, { accepted: true }), "bad_response"],
      [3, status(202, { accepted: false }), "bad_response"],
      [4, status(202, { accepted: true }), null],
    ] as const) {
      stationReplies(host, (req) => new URL(req.url).pathname === route ? reply : undefined);
      call(core, ui, id, "copies.compact", { station: "ws/st", s3: "unused" });
      await host.settle();
      const answer = answers(host.emitted, id);
      if (expectedError === null) assert.deepEqual(answer?.ok, { accepted: true });
      else assert.equal((answer?.error as { code: string } | undefined)?.code, expectedError);
      const posts = host.requests.filter((req) => new URL(req.url).pathname === route);
      assert.equal(posts.length, id);
      assert.equal(posts[id - 1]?.method, "POST");
      assert.equal(new TextDecoder().decode(posts[id - 1]?.body ?? undefined), "{}");
    }
  } finally {
    core.close();
  }
});

test("the cleanup capability passes through a station that only sends backup settings", () => {
  for (const flag of [true, false, undefined, "true"]) {
    const shown = copiesShown({ manage: true, backup: { canCompact: flag, s3: [{ id: "r2" }] } }, c);
    assert.ok(shown);
    assert.ok("ok" in conform("StationCopies", shown));
    assert.equal(shown.backup.canCompact, flag === true ? true : undefined);
  }
});

test("its backups in one row: the stations up to date and since when; one not reached or behind said briefly", () => {
  const both = copiesShown({ to: 7, chats: 12, keepers: [keeper(A, "Cedar", {}), keeper(B, "Aspen", { at: 9 * 60_000 })], empty: false, manage: true, formerly: [] }, c);
  assert.equal(both.line, "已备份到 Cedar 和 Aspen · 1 分钟前");
  assert.equal(both.level, "ok");
  assert.deepEqual(both.offers, []);
  assert.ok("ok" in conform("StationCopies", both), JSON.stringify(conform("StationCopies", both)));
  const one = copiesShown({ to: 7, chats: 12, keepers: [keeper(A, "Cedar", {}), keeper(B, "Aspen", { to: 5, error: "station unreachable", reason: "offline" })], empty: false, formerly: [] }, c);
  assert.equal(one.line, "已备份到 Cedar · 2 分钟前 · Aspen 连不上");
  assert.equal(one.level, "amber");
  const behind = copiesShown({ to: 7, chats: 12, keepers: [keeper(A, "Cedar", { to: 3 }), keeper(B, "Aspen", { to: 5, error: "x", reason: "old" })], empty: false, formerly: [] }, c);
  assert.equal(behind.line, "还没备份好 · Cedar 还没跟上 · Aspen 版本太旧");
});

test("a row for each station that keeps them: up to date by what it holds, not by whether the last try to it went; the chats there with transcripts still going; behind and why; not yet", () => {
  // (Aspen holds all of it though the try after missed it; Birch has the chats, transcripts still going)
  const v = copiesShown({ to: 7, chats: 12, keepers: [
    keeper(A, "Cedar", { to: 5, error: "x", reason: "offline" }),
    keeper(B, "Aspen", { error: "connection lost", reason: "offline" }),
    keeper(C, "Birch", { at: 9 * 60_000, partial: true, lacking: 33_000 }),
  ], empty: false, formerly: [] }, c);
  assert.equal(v.line, "已备份到 Aspen 和 Birch · 1 分钟前 · Cedar 连不上");
  assert.deepEqual(v.keepers.map((k: { name: string; line: string; level: string }) => [k.name, k.line, k.level]), [
    ["Cedar", "2 分钟前备份过，之后连不上", "amber"],
    ["Aspen", "2 分钟前已备份到最新", "ok"],
    ["Birch", "聊天已备份到最新（1 分钟前），会话记录还差 33000 个文件", "ok"],
  ]);
  assert.ok("ok" in conform("StationCopies", v), JSON.stringify(conform("StationCopies", v)));
  const fresh = copiesShown({ to: 7, chats: 12, keepers: [keeper(A, "Cedar", { at: null }), keeper(B, "Aspen", { at: null, error: "x", reason: "old" }), keeper(C, "Birch", { to: 3 })], empty: false, formerly: [] }, c);
  assert.deepEqual(fresh.keepers.map((k: { line: string }) => k.line), ["正在第一次备份", "还没备份上：版本太旧", "2 分钟前备份过，正在跟上"]);
});

test("the only station of its workspace says another one backs it up; backups stopped say why", () => {
  const alone = copiesShown({ to: 1, chats: 2, keepers: [], empty: false, formerly: [] }, c);
  assert.equal(alone.line, "再加一台 station 就会自动备份");
  const stopped = copiesShown({ to: 1, chats: 2, keepers: [keeper(A, "Cedar", {})], stopped: { error: "SQLITE_FULL", tries: 3, reason: "full" }, empty: false, formerly: [] }, c);
  assert.equal(stopped.line, "备份停了：磁盘满了，会自己再试");
  assert.equal(stopped.level, "red");
});

test("a new station: a backup of a station no longer there in the row's place, how its restore goes in the same row", () => {
  const offered = { looking: false, at: 1, copies: [{ station: A, name: "Old Mac", gen: "1-abcdef01", made: 60_000, to: 9, chats: 128, from: [{ station: B, name: "Cedar" }] }] };
  const v = copiesShown({ to: 0, chats: 0, keepers: [], empty: true, manage: true, formerly: [], restorable: offered, restoring: null }, c);
  assert.equal(v.offers.length, 1);
  assert.equal(v.offers[0].line, "Old Mac 的 128 个聊天");
  assert.equal(v.offers[0].fromStation, B);
  assert.equal(v.canRestore, true);
  assert.ok("ok" in conform("StationCopies", v), JSON.stringify(conform("StationCopies", v)));
  const going = copiesShown({ to: 0, chats: 0, keepers: [], empty: true, manage: true, formerly: [], restorable: offered,
    restoring: { origin: A, name: "Old Mac", workspace: "w", gen: "1-abcdef01", from: B, done: 37, total: 412, error: null, restart: false } }, c);
  assert.equal(going.offers.length, 1, "one row, not one beside it");
  assert.equal(going.offers[0].line, "正在恢复：37 / 412 个文件");
  assert.equal(going.offers[0].busy, true);
  assert.equal(going.canRestore, false, "not while one is under way");
  // a station with chats, or a viewer who may not: nothing to restore, or no press
  assert.deepEqual(copiesShown({ to: 3, chats: 1, keepers: [], empty: false, formerly: [], restorable: offered }, c).offers, []);
  assert.equal(copiesShown({ to: 0, chats: 0, keepers: [], empty: true, manage: false, formerly: [], restorable: offered }, c).canRestore, false);
});

test("after the restart, what came of the restore in the row until a station is up to date with it; one that left files to place says so", () => {
  const restored = { origin: C, name: "Old Mac", from: A, at: 8 * 60_000, rows: { threads: 128, entries: 900 }, files: 12, missing: 0, error: null, reason: null, pending: false, left: 0 };
  const now = copiesShown({ to: 7, chats: 128, keepers: [keeper(A, "Cedar", { at: null })], restored, empty: false, formerly: [C] }, c);
  assert.equal(now.line, "已恢复 Old Mac 的 128 个聊天 · 2 分钟前");
  const later = copiesShown({ to: 7, chats: 128, keepers: [keeper(A, "Cedar", {})], restored, empty: false, formerly: [C] }, c);
  assert.equal(later.line, "已备份到 Cedar · 2 分钟前", "said no more once a station is up to date");
  const pending = copiesShown({ to: 7, chats: 128, keepers: [keeper(A, "Cedar", {})], empty: false, formerly: [C],
    restored: { ...restored, error: "ENOSPC", reason: "full", pending: true, left: 3 } }, c);
  assert.equal(pending.line, "已恢复 Old Mac 的聊天，还有 3 个附件下次启动接着放：磁盘满了");
  for (const v of [now, later, pending]) assert.doesNotMatch(JSON.stringify(v), /副本|取回|保管|丢失|文件夹/);
});

test("a link to a lost station's chat opens the station that took its place", () => {
  const target = linkTarget(`https://app.still.fail/o/ws1/${A}/chat%3Ax`, "https://app.still.fail");
  const now = (address: string) => (address === `ws1/${A}` ? `ws1/${B}` : address);
  assert.equal(linkNow(target, now).station, B);
  assert.equal(linkNow(target, now).session, "chat:x");
  assert.equal(linkNow(linkTarget("https://app.still.fail/invite#t", "https://app.still.fail"), now).opens, "invite");
});

test("a station retired: its steps a row each, done, under way, failed or not yet, what may be done of it as its station says; may be retired only by one who manages it, while it has chats and none is recorded", () => {
  const base = { to: 7, chats: 12, keepers: [keeper(A, "Cedar", {})], empty: false, manage: true, formerly: [] };
  const free = copiesShown(base, c);
  assert.equal(free.canRetire, true, "one who manages it may retire it");
  assert.equal(free.retire, null);
  assert.deepEqual(free.taking, []);
  assert.equal(copiesShown({ ...base, manage: false }, c).canRetire, false, "not one who does not manage it");
  assert.equal(copiesShown({ ...base, chats: 0 }, c).canRetire, false, "not one with no chats");
  assert.equal(copiesShown({ ...base, empty: true, chats: 0 }, c).canRetire, false, "not a new station");
  const retiring = (step: string, o: Record<string, unknown> = {}, manage = true) =>
    copiesShown({ ...base, manage, retiring: { workspace: "w", to: B, toName: "Aspen", by: "p@x", at: 1, step, done: 1_500_000, total: 3_200_000_000, error: null, reason: null, cancellable: false, retriable: false, home: true, accountsLeft: [], ...o } }, c);
  const rows = (v: { retire: { steps: { key: string; label: string; state: string; note: string }[] } }) => v.retire.steps.map((x) => `${x.label}:${x.state}${x.note === "" ? "" : `:${x.note}`}`);
  const labels = ["传文件", "暂停聊天，补传改动", "Aspen 接收聊天", "移账号", "移连接"];
  const at = (i: number, now: string) => labels.map((l, j) => `${l}:${j < i ? "done" : j === i ? now : "todo"}`);
  const sending = retiring("sending", { cancellable: true });
  assert.deepEqual(rows(sending), [`传文件:now:1.5 MB / 3.2 GB`, ...at(0, "now").slice(1)]);
  assert.equal(sending.retire.cancellable, true);
  assert.equal(sending.retire.stopped, false);
  assert.equal(sending.retire.done, false);
  assert.equal(sending.retire.to, B);
  assert.equal(sending.retire.toName, "Aspen");
  assert.equal(sending.retire.left, null);
  assert.equal(sending.canRetire, false, "one recorded");
  assert.ok("ok" in conform("StationCopies", sending), JSON.stringify(conform("StationCopies", sending)));
  for (const [i, step] of ["quiet", "handing", "accounts", "connects"].entries()) {
    const v = retiring(step);
    assert.deepEqual(rows(v), at(i + 1, "now"), step);
    assert.equal(v.retire.stopped, true, step);
    assert.equal(v.retire.done, false, step);
  }
  const done = retiring("done");
  assert.deepEqual(rows(done), labels.map((l) => `${l}:done`));
  assert.equal(done.retire.done, true);
  assert.equal(done.retire.stopped, false);
  // accounts' step only where they move (its home workspace), or where the station is at it
  assert.deepEqual(rows(retiring("connects", { home: false })), at(4, "now").filter((r) => !r.startsWith("移账号")).map((r) => r.replace("移连接:todo", "移连接:now")));
  assert.deepEqual(rows(retiring("accounts", { home: undefined })), at(3, "now"));
  // a failure marks its step, why in words; tried again and let go of as its station says, by one who manages it
  const why: Record<string, string> = {
    offline: "连不上 Aspen",
    full: "磁盘满了",
    old: "Aspen 的版本太旧，先更新它",
    failed: "Aspen 放入聊天时出错",
    error: "出错了，详情在 station 日志里",
  };
  for (const [reason, note] of Object.entries(why)) {
    const v = retiring("handing", { error: "station said so", reason, retriable: true, cancellable: true });
    assert.deepEqual(v.retire.steps[2], { key: "handing", label: "Aspen 接收聊天", state: "failed", note }, reason);
    assert.deepEqual(v.retire.steps.map((x: { state: string }) => x.state), ["done", "done", "failed", "todo", "todo"], reason);
    assert.equal(v.retire.retriable, true, reason);
    assert.equal(v.retire.cancellable, true, reason);
    assert.equal(v.retire.done, false, reason);
    assert.ok("ok" in conform("StationCopies", v), JSON.stringify(conform("StationCopies", v)));
  }
  assert.equal(retiring("sending", { cancellable: true }, false).retire.cancellable, false, "not let go of by one who does not manage it");
  assert.equal(retiring("handing", { error: "x", reason: "offline", retriable: true }, false).retire.retriable, false, "nor tried again");
  assert.equal(retiring("sending", { toName: "" }).retire.toName, B.slice(0, 8), "one with no name by its id");
  // the accounts that could not go: a row of their own, how many and which, done or not
  const left = retiring("done", { accountsLeft: [{ id: "p1", name: "cuesurf5@proton.me", error: "x" }, { id: "p2", name: "Kimi key", error: "y" }] });
  assert.deepEqual(left.retire.left, { label: "2 个账号没移过去", note: "cuesurf5@proton.me 和 Kimi key：需要在 Aspen 上重新添加" });
  assert.equal(left.retire.done, true);
  assert.deepEqual(retiring("connects", { home: false, accountsLeft: [{ id: "p1", name: "", error: "x" }] }).retire.left?.label, "1 个账号没移过去");
  assert.ok("ok" in conform("StationCopies", left), JSON.stringify(conform("StationCopies", left)));
  // all of it sent, waiting for the hand-over's confirmation: no row of its own, the chats still working
  const sent = retiring("sent", { cancellable: true });
  assert.deepEqual(rows(sent), ["传文件:done", "暂停聊天，补传改动:todo:等待确认", "Aspen 接收聊天:todo", "移账号:todo", "移连接:todo"]);
  assert.equal(sent.retire.stopped, false);
  assert.equal(sent.retire.done, false);
  assert.equal(sent.retire.cancellable, true);
  // back there after a hand-over failed (the chats working again): why, and that they work again, tried again as a failed
  // row is
  const fell = retiring("sent", { error: "station said so", reason: "failed", retriable: true, cancellable: true });
  assert.deepEqual(rows(fell), ["传文件:done", "暂停聊天，补传改动:failed:Aspen 放入聊天时出错，聊天已恢复", "Aspen 接收聊天:todo", "移账号:todo", "移连接:todo"]);
  assert.equal(fell.retire.retriable, true);
  assert.equal(fell.retire.stopped, false);
  assert.ok("ok" in conform("StationCopies", fell), JSON.stringify(conform("StationCopies", fell)));
});

test("a station taking retired ones' chats in: a row for each, whose and where it stands at each step, and one that failed", () => {
  const base = { to: 7, chats: 12, keepers: [keeper(A, "Cedar", {})], empty: false, manage: true, formerly: [] };
  const step = (s: string, o: Record<string, unknown> = {}) => ({ origin: C, name: "Old Mac", step: s, error: null, ...o });
  const v = copiesShown({ ...base, taking: [step("coming"), step("placing"), step("gits"), step("copy"), step("restart"), step("failed", { error: "x" }), step("placing", { error: "x" }), { origin: A, name: "", step: "coming", error: null }] }, c);
  assert.deepEqual(v.taking.map((x: { name: string; line: string; level: string }) => [x.name, x.line, x.level]), [
    ["Old Mac", "正在接收聊天", "ok"],
    ["Old Mac", "正在放入聊天", "ok"],
    ["Old Mac", "正在重建工作目录", "ok"],
    ["Old Mac", "正在放入工作目录里的文件", "ok"],
    ["Old Mac", "聊天已就绪，这台重启后接上", "ok"],
    ["Old Mac", "没接收成：出错了，详情在 station 日志里", "amber"],
    ["Old Mac", "没接收成：出错了，详情在 station 日志里", "amber"],
    [A.slice(0, 8), "正在接收聊天", "ok"],
  ]);
  assert.equal(v.taking[0].origin, C);
  assert.equal(v.canRetire, true, "taking others' in, it may be retired itself");
  assert.ok("ok" in conform("StationCopies", v), JSON.stringify(conform("StationCopies", v)));
});

const s3Target = (id: string, name: string, o: Record<string, unknown> = {}) => ({
  id,
  name,
  endpoint: "https://acct.r2.cloudflarestorage.com",
  region: "auto",
  bucket: "stillfail-backups",
  prefix: "stillfail-backup",
  forcePathStyle: true,
  accessKeyMask: "AKIA****1234",
  keyFingerprint: "ab12cd34",
  includeTranscripts: true,
  to: 7,
  at: 8 * 60_000,
  error: null,
  reason: null,
  ...o,
});

test("S3 target options keep explicit false and default missing fields to true", () => {
  const omitted = { id: "legacy", bucket: "synthetic-legacy" };
  const disabled = { id: "updated", bucket: "synthetic-updated", forcePathStyle: false, includeTranscripts: false };
  const view = copiesShown({ to: 7, backup: { mode: "manual", s3: [omitted, disabled] } }, c);
  assert.deepEqual(view.backup.s3.map((target: { forcePathStyle: boolean; includeTranscripts: boolean }) =>
    [target.forcePathStyle, target.includeTranscripts]), [[true, true], [false, false]]);
  assert.deepEqual(request("copies.testS3", {
    station: "ws1/st1", id: "updated", forcePathStyle: false, includeTranscripts: false,
  })?.body, { id: "updated", forcePathStyle: false, includeTranscripts: false });
});

test("backup settings: S3-only, mixed station+S3, partial failure, unconfigured, manual peers, and S3 restore offer", () => {
  // Older station without backup field stays backward compatible
  const legacy = copiesShown({ to: 7, chats: 12, keepers: [keeper(A, "Cedar", {})], empty: false, manage: true, formerly: [] }, c);
  assert.equal(legacy.backup, undefined);
  assert.ok("ok" in conform("StationCopies", legacy), JSON.stringify(conform("StationCopies", legacy)));

  // S3-only target (station backups off): no longer says "add another station"
  const s3Only = copiesShown({
    to: 7,
    chats: 12,
    keepers: [],
    empty: false,
    manage: true,
    formerly: [],
    backup: {
      mode: "manual",
      stations: [],
      acceptOthers: true,
      peers: [{ station: A, name: "Cedar", acceptOthers: true, online: true }],
      s3: [s3Target("r2-1", "Cloudflare R2")],
    },
  }, c);
  assert.equal(s3Only.line, "已备份到 Cloudflare R2 · 2 分钟前");
  assert.equal(s3Only.level, "ok");
  assert.equal(s3Only.backup.settingsSummary, "未开启互备 · Cloudflare R2 · 接收互备");
  assert.equal(s3Only.backup.s3[0].statusLine, "已同步 · 2 分钟前");
  assert.equal(s3Only.backup.s3[0].level, "ok");
  assert.ok("ok" in conform("StationCopies", s3Only), JSON.stringify(conform("StationCopies", s3Only)));

  // Mixed station + S3 targets all up to date
  const mixed = copiesShown({
    to: 7,
    chats: 12,
    keepers: [keeper(A, "Cedar", {}), keeper(B, "Aspen", { at: 9 * 60_000 })],
    empty: false,
    manage: true,
    formerly: [],
    backup: {
      mode: "manual",
      stations: [A, B],
      acceptOthers: false,
      uploadMbps: 20,
      evictArchivedAfterDays: 45,
      peers: [
        { station: A, name: "Cedar", acceptOthers: true, online: true },
        { station: B, name: "Aspen", acceptOthers: false, online: false },
      ],
      s3: [s3Target("r2-1", "Cloudflare R2", { at: 8 * 60_000 })],
    },
  }, c);
  assert.equal(mixed.line, "已备份到 Cedar、Aspen 和 Cloudflare R2 · 1 分钟前");
  assert.equal(mixed.level, "ok");
  assert.equal(mixed.backup.settingsSummary, "手动互备：Cedar 和 Aspen · Cloudflare R2 · 不接收他人备份");
  assert.equal(mixed.backup.acceptOthers, false);
  // The upload limit as the station says it; absent from a station before backups were paced.
  assert.equal(mixed.backup.uploadMbps, 20);
  assert.equal("uploadMbps" in s3Only.backup, false);
  // The days an archived chat stays once its cloud archive holds it; absent from a station before the cloud archive.
  assert.equal(mixed.backup.evictArchivedAfterDays, 45);
  assert.equal("evictArchivedAfterDays" in s3Only.backup, false);
  const evictOf = (v: unknown) => copiesShown({ to: 7, chats: 1, keepers: [], empty: false, manage: true, formerly: [], backup: { mode: "auto", stations: [], acceptOthers: true, evictArchivedAfterDays: v, peers: [], s3: [] } }, c).backup;
  assert.equal(evictOf(0).evictArchivedAfterDays, 0);
  assert.equal(evictOf(15).evictArchivedAfterDays, 15);
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "15", null, true]) {
    assert.equal("evictArchivedAfterDays" in evictOf(bad), false, String(bad));
  }
  assert.ok("ok" in conform("StationCopies", { ...mixed, backup: evictOf(0) }));
  assert.ok("ok" in conform("StationCopies", mixed), JSON.stringify(conform("StationCopies", mixed)));
  assert.equal(mixed.backup.peers.length, 2);
  assert.equal(mixed.backup.peers[1].acceptOthers, false);
  assert.ok("ok" in conform("StationCopies", mixed), JSON.stringify(conform("StationCopies", mixed)));

  // Partial failure: station ok, S3 failing
  const partial = copiesShown({
    to: 7,
    chats: 12,
    keepers: [keeper(A, "Cedar", {})],
    empty: false,
    manage: true,
    formerly: [],
    backup: {
      mode: "auto",
      stations: [],
      acceptOthers: true,
      peers: [],
      s3: [s3Target("r2-1", "Cloudflare R2", { error: "AccessDenied", reason: "error" })],
    },
  }, c);
  assert.equal(partial.line, "已备份到 Cedar · 2 分钟前 · Cloudflare R2 出错了");
  assert.equal(partial.level, "amber");
  assert.equal(partial.backup.settingsSummary, "自动互备（2 台） · Cloudflare R2 · 接收互备");
  assert.equal(partial.backup.s3[0].level, "red");
  assert.equal(partial.backup.s3[0].statusLine, "同步失败");
  assert.ok("ok" in conform("StationCopies", partial), JSON.stringify(conform("StationCopies", partial)));

  // Unconfigured: manual mode with no stations and no S3
  const none = copiesShown({
    to: 7,
    chats: 12,
    keepers: [],
    empty: false,
    manage: true,
    formerly: [],
    backup: { mode: "manual", stations: [], acceptOthers: true, peers: [], s3: [] },
  }, c);
  assert.equal(none.line, "未配置备份目标");
  assert.equal(none.level, "amber");
  assert.equal(none.backup.settingsSummary, "未开启互备 · 接收互备");
  assert.ok("ok" in conform("StationCopies", none), JSON.stringify(conform("StationCopies", none)));

  const offDecline = copiesShown({
    to: 7,
    chats: 12,
    keepers: [],
    empty: false,
    manage: true,
    formerly: [],
    backup: { mode: "manual", stations: [], acceptOthers: false, peers: [], s3: [] },
  }, c);
  assert.equal(offDecline.backup.settingsSummary, "未开启互备 · 不接收他人备份");
  assert.ok("ok" in conform("StationCopies", offDecline), JSON.stringify(conform("StationCopies", offDecline)));

  // Restore offer from S3/R2
  const offeredS3 = {
    looking: false,
    at: 1,
    copies: [{ station: A, name: "Old Mac", gen: "1-abcdef01", made: 60_000, to: 9, chats: 128, from: [{ s3: "r2-1", name: "Cloudflare R2" }] }],
  };
  const restoreS3 = copiesShown({ to: 0, chats: 0, keepers: [], empty: true, manage: true, formerly: [], restorable: offeredS3, restoring: null }, c);
  assert.equal(restoreS3.offers.length, 1);
  assert.equal(restoreS3.offers[0].line, "Old Mac 的 128 个聊天 · 来自 Cloudflare R2");
  assert.equal(restoreS3.offers[0].fromStation, null);
  assert.equal(restoreS3.offers[0].fromS3, "r2-1");
  assert.equal(restoreS3.offers[0].fromName, "Cloudflare R2");
  assert.ok("ok" in conform("StationCopies", restoreS3), JSON.stringify(conform("StationCopies", restoreS3)));

  // Ops wire contract: setSettings, testS3, and restore with fromS3 vs fromStation
  const setReq = request("copies.setSettings", { station: "ws1/st1", mode: "manual", stations: [A], acceptOthers: false, s3: [] });
  assert.equal(setReq?.method, "PUT");
  assert.equal(setReq?.path, "/copies/settings");
  assert.deepEqual(setReq?.body, { mode: "manual", stations: [A], acceptOthers: false, s3: [] });
  assert.deepEqual(setReq?.effect, { kind: "overview" });

  const testReq = request("copies.testS3", { station: "ws1/st1", endpoint: "https://r2.example", bucket: "b", accessKeyId: "k", secretAccessKey: "s" });
  assert.equal(testReq?.method, "POST");
  assert.equal(testReq?.path, "/copies/s3/test");
  assert.deepEqual(testReq?.effect, { kind: "none" });

  const restoreS3Req = request("copies.restore", { station: "ws1/st1", origin: A, gen: "1-abcdef01", fromS3: "r2-1" });
  assert.equal(restoreS3Req?.method, "POST");
  assert.equal(restoreS3Req?.path, "/copies/restore");
  assert.deepEqual(restoreS3Req?.body, { station: A, gen: "1-abcdef01", from: { s3: "r2-1" } });

  const restoreStReq = request("copies.restore", { station: "ws1/st1", origin: A, gen: "1-abcdef01", fromStation: B });
  assert.deepEqual(restoreStReq?.body, { station: A, gen: "1-abcdef01", from: { station: B } });

  // A chat of a station that does not answer, gone on with on this one from its backup (any member)
  const handoffReq = request("copies.handoff", { station: "ws1/st1", origin: A, thread: 42 });
  assert.equal(handoffReq?.method, "POST");
  assert.equal(handoffReq?.path, "/copies/handoff");
  assert.deepEqual(handoffReq?.body, { origin: A, thread: 42 });
  assert.deepEqual(handoffReq?.effect, { kind: "session", key: null });
  assert.deepEqual(request("copies.handoff", { station: "ws1/st1", origin: A, thread: 42, key: "k-1", runtime: "codex", model: "gpt-x" })?.body, { origin: A, thread: 42, key: "k-1", runtime: "codex", model: "gpt-x" });

  const histDefault = request("copies.history", { station: "ws1/st1" });
  assert.equal(histDefault?.method, "GET");
  assert.equal(histDefault?.path, "/copies/history");
  assert.deepEqual(histDefault?.effect, { kind: "none" });

  const histLimit = request("copies.history", { station: "ws1/st1", limit: 30 });
  assert.equal(histLimit?.path, "/copies/history?limit=30");
  assert.equal(request("copies.history", { station: "ws1/st1", limit: 999 })?.path, "/copies/history?limit=50");
  assert.equal(request("copies.history", { station: "ws1/st1", limit: 0 })?.path, "/copies/history?limit=1");

  // stationPart "copies" is an allowed overview part with StationCopies shape
  const partTopic = parseTopic({ topic: "stationPart", scope: "ws1", station: "ws1/st1", part: "copies" });
  assert.deepEqual(partTopic, { topic: "stationPart", scope: "ws1", station: "ws1/st1", part: "copies" });
  assert.deepEqual(shapeOf(partTopic!), { opt: "StationCopies" });
});
