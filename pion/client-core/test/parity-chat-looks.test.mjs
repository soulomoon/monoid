// What a chat's page says of its station, the pure Pion core (`views`' `chat_looks.pion`, `store`'s `features.pion`)
// against the live TypeScript core (`client/core-ts/src/looks.ts` `linkShown`, `stationUpdate`, `outboxWaits`,
// `outboxShown`, `outboxHeld`, `offlineNote`, `movingOf`, `movingAsked`, `moveListed`, `moveFailedOf`; `client/core-ts/src/features.ts`; the chats'
// list's `views.ts` `#moveFailedRow` and, where `client/core-ts`'s packages are installed, `rowWords`), through
// `parity_cli`'s `looks.*` and `features.prefs` handlers: seeded cases in each of the five languages must come out the
// same, as `conform.ts` sends them (a field the shape leaves out, `stationUpdate`'s `dismissible`, and nulls dropped).
//
//   node --test pion/client-core/test/parity-chat-looks.test.mjs   (needs no `node_modules`)

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import * as looks from "../../../client/core-ts/src/looks.ts";
import { codeWords, errorSaid, keptCode } from "../../../client/core-ts/src/notice-code.ts";
import * as features from "../../../client/core-ts/src/features.ts";
import { holdLanguage, setCurrent, t } from "../../../client/core-ts/src/i18n.ts";

holdLanguage();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const pioncBin = process.env.PIONC || path.join(os.homedir(), ".pion/bin/pionc");
const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];
const CASES = Number(process.env.CASES || 400);

class ParityClient {
  constructor(binPath) {
    this.proc = spawn(binPath, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout.setEncoding("utf8");
    this.buf = "";
    this.queue = [];
    this.stderr = "";
    this.proc.stderr.on("data", (d) => (this.stderr += d.toString("utf8")));
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk;
      let nl;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        const w = this.queue.shift();
        if (w) w.resolve(JSON.parse(line));
      }
    });
    this.proc.on("exit", (code) => {
      while (this.queue.length > 0) this.queue.shift().reject(new Error(`parity_cli exited ${code}: ${this.stderr}`));
    });
  }
  async call(op, args) {
    const resp = await new Promise((resolve, reject) => {
      this.queue.push({ resolve, reject });
      this.proc.stdin.write(`${JSON.stringify({ op, args })}\n`);
    });
    if ("err" in resp) throw new Error(`parity_cli error on ${op}: ${resp.err}`);
    return resp.ok;
  }
  close() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

let rpc;
let builtBin;
before(() => {
  builtBin = path.join(os.tmpdir(), `pion-client-core-parity-chat-looks-${process.pid}`);
  execFileSync(pioncBin, ["build", "-o", builtBin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "pipe" });
  rpc = new ParityClient(builtBin);
});
after(() => {
  if (rpc) rpc.close();
  if (builtBin && fs.existsSync(builtBin)) fs.unlinkSync(builtBin);
});

function makeRng(seed) {
  let a = seed >>> 0;
  return {
    next() {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(lo, hi) {
      return lo + Math.floor(this.next() * (hi - lo + 1));
    },
    pick(xs) {
      return xs[this.int(0, xs.length - 1)];
    },
    chance(p) {
      return this.next() < p;
    },
  };
}

/// As `conform.ts` sends it: nulls and `undefined` of an object left out (`skipNone`), and `drop`'s fields.
function sent(v, drop = []) {
  if (Array.isArray(v)) return v.map((x) => sent(x));
  if (v === null || typeof v !== "object") return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (x === null || x === undefined || drop.includes(k)) continue;
    out[k] = sent(x);
  }
  return out;
}

function maybe(r, p, f) {
  return r.chance(p) ? f() : undefined;
}

function linkOf(r) {
  const link = { state: r.pick(["online", "offline", "error", "reconnecting", "connecting"]) };
  if (r.chance(0.3)) link.retrying = r.chance(0.5);
  if (r.chance(0.6))
    link.message = r.pick([
      "无法连接此 station：超时",
      "连不上 station: refused",
      "Can't reach the station: timeout",
      "Couldn't reach it",
      "Station refused this device",
      "被拒绝：安全模式",
      "",
    ]);
  if (r.chance(0.6)) link.cause = r.pick(["lock", "network", "unreached", "updating", "other"]);
  if (r.chance(0.3)) link.old = r.pick(["app", "station"]);
  return link;
}

/// Codes an outbox entry may keep (`errorCode`): valid, one not valid, and a no-route one.
const ERROR_CODES = [
  { key: "station.refused.readOnly" },
  { key: "station.refused.failed", args: { status: 500 } },
  { key: "station.refused.noRoute", args: { method: "GET", path: "/x" } },
  { key: "station.refused.nowhere" },
];

function outboxOf(r) {
  const n = r.int(0, 4);
  const out = [];
  for (let i = 0; i < n; i++) {
    const e = { id: `o${i}`, text: `m${i}`, state: r.pick(["sending", "failed", "sent"]) };
    if (r.chance(0.4)) e.seq = r.chance(0.3) ? null : r.int(1, 9);
    if (r.chance(0.5)) e.queued = r.chance(0.5);
    if (r.chance(0.6)) e.unreached = r.chance(0.6);
    if (r.chance(0.3)) e.final = r.chance(0.5);
    if (r.chance(0.5)) e.error = "refused";
    // (a failure kept as its station's code: held with the rest of the failure it goes with, `outboxHeld`)
    if (e.error !== undefined && r.chance(0.5)) e.errorCode = r.pick(ERROR_CODES);
    out.push(e);
  }
  return out;
}

function updateOf(r) {
  const u = { id: r.chance(0.9) ? "station" : "app" };
  if (r.chance(0.7)) u.state = r.pick(["updating", "failed", "idle"]);
  if (r.chance(0.7)) u.version = r.pick(["0.1.9", "0.2.0"]);
  if (r.chance(0.7)) u.latest = r.pick(["0.1.9", "0.2.0", "0.2.1"]);
  if (r.chance(0.5)) u.channel = r.pick(["beta", "stable"]);
  if (r.chance(0.6)) u.newer = r.chance(0.7);
  if (r.chance(0.6)) u.updatable = r.chance(0.7);
  if (r.chance(0.3)) u.auto = r.chance(0.5);
  if (r.chance(0.3)) u.idleOnly = r.chance(0.5);
  if (r.chance(0.4)) u.progress = "下载 40%";
  if (r.chance(0.4)) u.percent = r.pick([-5, 0, 42.5, 100, 130]);
  if (r.chance(0.3)) u.message = "disk full";
  // (conditions it waits on before it updates itself: none, empty, blank or one)
  if (r.chance(0.3)) u.autoWhen = r.pick([[], [""], ["until 2026-12-14T08:20:00Z"], "until 2026-12-14T08:20:00Z"]);
  return u;
}

const IDS = ["aaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbb", "short"];
const NAMES = { aaaaaaaaaaaaaaaaaaaa: "Willow", bbbbbbbbbbbbbbbbbbbb: "bbbbbbbbbbbbbbbbbbbb", short: "" };

for (const lang of LANGS) {
  test(`chat looks: linkShown, offlineNote, stationUpdate and the outbox as looks.ts says them (${lang})`, async () => {
    setCurrent(lang);
    for (const state of ["idle", "updating", "failed"]) {
      const overview = { updates: [{ id: "station", newer: true, updatable: true, overridden: true, state, latest: "0.2.1" }] };
      const chat = { link: { state: "online" } };
      const ts = looks.stationUpdate(overview, chat, null, true, true, "Willow");
      const pion = await rpc.call("looks.stationUpdate", { lang, overview, chat, open: true, manager: true, name: "Willow" });
      assert.deepEqual(pion, sent(ts, ["dismissible"]), state);
      assert.equal(ts === null, state === "idle");
      assert.notEqual(ts?.canUpdate, true);
    }
    // (waiting on conditions of its own: no newer release offered, its progress and error still shown)
    for (const state of ["idle", "updating", "failed"]) {
      const overview = { updates: [{ id: "station", newer: true, updatable: true, auto: false, autoWhen: ["until 2026-12-14T08:20:00Z"], state, latest: "0.2.1" }] };
      const chat = { link: { state: "online" } };
      const ts = looks.stationUpdate(overview, chat, null, true, true, "Willow");
      const pion = await rpc.call("looks.stationUpdate", { lang, overview, chat, open: true, manager: true, name: "Willow" });
      assert.deepEqual(pion, sent(ts, ["dismissible"]), `autoWhen ${state}`);
      assert.equal(ts === null, state === "idle");
    }
    const r = makeRng(0xc0ffee ^ lang.length);
    for (let i = 0; i < CASES; i++) {
      const link = linkOf(r);
      const name = r.pick(["", "Willow", "上海"]);
      assert.deepEqual(await rpc.call("looks.linkShown", { lang, link, name }), sent(looks.linkShown(link, name)), `linkShown ${JSON.stringify(link)}`);
      assert.equal(await rpc.call("looks.offlineNote", { lang, link, name }), looks.offlineNote(link, name), `offlineNote ${JSON.stringify(link)}`);
      const overview = r.chance(0.9) ? { updates: [updateOf(r), ...(r.chance(0.3) ? [updateOf(r)] : [])] } : {};
      const outbox = outboxOf(r);
      const chat = { link: { state: r.pick(["online", "offline", "connecting"]) }, outbox };
      const dismissed = r.chance(0.3) ? r.pick(["beta:0.2.1", "stable:0.2.0", ":0.2.1"]) : null;
      const open = r.chance(0.5);
      const manager = r.chance(0.5);
      const ts = looks.stationUpdate(overview, chat, dismissed, open, manager, name);
      const pion = await rpc.call("looks.stationUpdate", { lang, overview, chat, ...(dismissed !== null ? { dismissed } : {}), open, manager, name });
      assert.deepEqual(pion, sent(ts, ["dismissible"]), `stationUpdate ${JSON.stringify(overview)} ${JSON.stringify(chat)}`);
      const offline = r.chance(0.5);
      let want = looks.outboxWaits(looks.outboxShown(outbox), ts);
      if (offline) want = looks.outboxHeld(want);
      const got = await rpc.call("looks.outbox", { lang, outbox, ...(ts !== null ? { notice: ts } : {}), offline });
      assert.deepEqual(sent(got), sent(want), `outbox ${JSON.stringify(outbox)} ${JSON.stringify(ts)} offline=${offline}`);
    }
  });

  test(`chat looks: an outbox entry's errorCode said in the reader's language, the field dropped, as errorSaid says it (${lang})`, async () => {
    setCurrent(lang);
    for (const code of [...ERROR_CODES, undefined]) {
      for (const error of ["refused", undefined]) {
        const item = { id: "o1", text: "m", state: "failed", ...(error !== undefined ? { error } : {}), ...(code !== undefined ? { errorCode: code } : {}) };
        const got = await rpc.call("looks.outgoing", { lang, item });
        const want = errorSaid(item);
        assert.equal(got.errorCode, undefined, `no errorCode shown ${JSON.stringify(item)}`);
        assert.equal(got.error, want.error, `error ${JSON.stringify(item)}`);
      }
    }
  });

  test(`chat looks: a failed outbox, pending or first-message row whose failure is a no-route refusal keeps its text; another code is said in the language of the moment (${lang})`, async () => {
    setCurrent(lang);
    const words = "no route GET /nope";
    const noRoute = { key: "station.refused.noRoute", args: { method: "GET", path: "/nope" } };
    const coded = { key: "station.refused.readOnly" };
    // what a core keeps of a failure (`keptCode`): none for a no-route one, the code for any other
    assert.equal(keptCode({ coded: noRoute }), undefined);
    assert.deepEqual(keptCode({ coded }), coded);
    assert.equal(keptCode({}), undefined);
    // a row that carries a no-route code anyway (one kept by a core from before this): its text stays, in each language
    const row = { id: "o1", text: "m", state: "failed", error: words, errorCode: noRoute };
    assert.equal((await rpc.call("looks.outgoing", { lang, item: row })).error, words);
    assert.equal(errorSaid(row).error, words);
    const pending = await rpc.call("looks.pending", { lang, queue: [row], failed: words, failedCode: noRoute });
    assert.equal(pending.failed, words);
    assert.equal(pending.outbox[0].error, words);
    assert.equal(pending.outbox[0].errorCode, undefined);
    assert.equal(codeWords(noRoute), null);
    // a row kept with no code (what is kept now): the same text, whatever language
    const plain = { id: "o2", text: "m", state: "failed", error: words };
    assert.equal((await rpc.call("looks.outgoing", { lang, item: plain })).error, words);
    assert.equal((await rpc.call("looks.pending", { lang, queue: [plain], failed: words })).failed, words);
    // another code: its words in the language of the moment, on the row, the pending chat and what waits in it
    const said = codeWords(coded, lang);
    assert.notEqual(said, null);
    const coded1 = { id: "o3", text: "m", state: "failed", error: "refused", errorCode: coded };
    assert.equal((await rpc.call("looks.outgoing", { lang, item: coded1 })).error, said);
    const p2 = await rpc.call("looks.pending", { lang, queue: [coded1], failed: "refused", failedCode: coded });
    assert.equal(p2.failed, said);
    assert.equal(p2.outbox[0].error, said);
    // a text-only failure after a coded one: the new text (no code is kept with it)
    const p3 = await rpc.call("looks.pending", { lang, queue: [{ ...coded1, error: "boom", errorCode: undefined }], failed: "boom" });
    assert.equal(p3.failed, "boom");
  });

  test(`chat looks: checking hides progress and offline takes precedence (${lang})`, async () => {
    setCurrent(lang);
    const keys = ["s1"];
    const chats = [{ sessions: keys, to: "b", stage: "put", progress: { done: 3, total: 9, unit: "files" } }];
    const row = { session: "s1" };
    const named = (id) => NAMES[id] ?? id;
    for (const offline of [false, true]) {
      const options = { offline, checking: true };
      const args = { lang, names: NAMES, ...options };
      const detail = offline ? t("core-logic.looks.moving.confirming") : t("core-logic.looks.moving.checking");
      const moving = looks.movingOf(chats, keys, named, options);
      assert.equal(moving.detail, detail);
      assert.equal(moving.progress, undefined);
      assert.deepEqual(await rpc.call("looks.moving", { ...args, chats, keys }), sent(moving));
      const asked = looks.movingAsked("Pine", offline, true);
      assert.equal(asked.detail, detail);
      assert.deepEqual(await rpc.call("looks.movingAsked", { ...args, to: "Pine" }), sent(asked));
      const shown = await rpc.call("looks.moveFailedRow", { ...args, row, move: { chats }, dismissed: {} });
      assert.deepEqual(shown, sent({ ...row, moving: looks.movingOf(chats, keys, named, { ...options, brief: true }) }));
    }
  });

  test(`chat looks: movingOf and moveFailedOf as looks.ts says them (${lang})`, async () => {
    setCurrent(lang);
    const r = makeRng(0xbeef ^ lang.length);
    const named = (id) => NAMES[id] ?? id;
    for (let i = 0; i < CASES; i++) {
      const sessions = ["s1", "s2", "s3", ""];
      const chats = [];
      for (let j = r.int(0, 3); j > 0; j--) {
        const c = { sessions: [r.pick(sessions), ...(r.chance(0.4) ? [r.pick(sessions)] : [])] };
        if (r.chance(0.8)) c.to = r.pick(IDS);
        if (r.chance(0.4)) c.toName = r.pick(["Pine", ""]);
        if (r.chance(0.5)) c.held = r.chance(0.5);
        if (r.chance(0.7)) c.stage = r.pick(["begin", "gather", "lacking", "put", "place", "turn", "rows", "prune", "counts", "show", "later"]);
        if (r.chance(0.5)) c.progress = r.pick([{ done: 5, total: 10, unit: "files" }, { done: 1536, total: 1048576 * 12.5, unit: "bytes" }, { done: 3, total: 0, unit: "files" }, { done: 11, total: 10, unit: "files" }, { done: 1.5, total: 10, unit: "bytes" }, { done: 1, total: 2, unit: "parts" }, null]);
        if (r.chance(0.2)) c.stopping = true;
        chats.push(c);
      }
      const failed = [];
      for (let j = r.int(0, 4); j > 0; j--) {
        const f = { sessions: [r.pick(sessions), ...(r.chance(0.4) ? [r.pick(sessions)] : [])], at: r.pick([0, -1, 1000, 2000, 3000, 2000]) };
        if (r.chance(0.8)) f.to = r.pick(IDS);
        if (r.chance(0.4)) f.toName = r.pick(["Pine", ""]);
        if (r.chance(0.85)) f.error = r.pick(["refused", "", "timeout"]);
        failed.push(f);
      }
      const keys = [r.pick(sessions), ...(r.chance(0.5) ? [r.pick(sessions)] : [])];
      const dismissed = {};
      for (const s of ["s1", "s2", "s3"]) if (r.chance(0.3)) dismissed[s] = r.pick([500, 2000, 5000]);
      const chatsArg = r.chance(0.1) ? null : chats;
      const offline = r.chance(0.2);
      const brief = r.chance(0.3);
      assert.deepEqual(await rpc.call("looks.moving", { lang, chats: chatsArg, keys, names: NAMES, offline, brief }), sent(looks.movingOf(chatsArg, keys, named, { offline, brief })), `movingOf ${JSON.stringify(chats)} ${keys} ${offline} ${brief}`);
      const part = { offered: true, chats: chatsArg, failed };
      assert.deepEqual(await rpc.call("looks.moveListed", { lang, move: part }), looks.moveListed(part), `moveListed ${JSON.stringify(part)}`);
      assert.deepEqual(await rpc.call("looks.movingAsked", { lang, to: "Pine", offline }), sent(looks.movingAsked("Pine", offline)), `movingAsked ${offline}`);
      const ts = looks.moveFailedOf(failed, keys, named, (k) => dismissed[k] ?? 0);
      assert.deepEqual(await rpc.call("looks.moveFailed", { lang, failed, keys, names: NAMES, dismissed }), sent(ts), `moveFailedOf ${JSON.stringify(failed)} ${keys} ${JSON.stringify(dismissed)}`);
    }
  });
}

/// `views.ts` `#moveFailedRow` (a private method of `Views`, made of `looks.ts` alone, no move asked here): a row with
/// its chat going now as a list says it, else its chat's latest failed move where one is not let be.
function moveFailedRow(row, move, named, dismissed) {
  const session = typeof row.session === "string" ? row.session : null;
  if (session === null || session === "") return row;
  const moving = looks.movingOf(move?.chats, [session], named, { brief: true });
  if (moving !== null) return { ...row, moving };
  const failed = move === null || typeof move !== "object" ? undefined : move.failed;
  if (!Array.isArray(failed) || failed.length === 0) return row;
  const mf = looks.moveFailedOf(failed, [session], named, (k) => dismissed[k] ?? 0);
  if (mf === null) return row;
  return { ...row, moveFailed: mf };
}

/// `views.ts` `rowWords` and `downWords`, where its packages are installed (`client/core-ts`'s `node_modules`).
async function viewsTs() {
  try {
    return await import("../../../client/core-ts/src/views/views.ts");
  } catch {
    return null;
  }
}

for (const lang of LANGS) {
  test(`chats looks: a row's failed move as views.ts #moveFailedRow puts it (${lang})`, async () => {
    setCurrent(lang);
    const r = makeRng(0xf00d ^ lang.length);
    const named = (id) => NAMES[id] ?? id;
    const sessions = ["s1", "s2", "s3", ""];
    for (let i = 0; i < CASES; i++) {
      const move = {};
      if (r.chance(0.8)) {
        move.failed = [];
        for (let j = r.int(0, 3); j > 0; j--) {
          const f = { sessions: [r.pick(sessions), ...(r.chance(0.4) ? [r.pick(sessions)] : [])], at: r.pick([0, 1000, 2000, 3000]) };
          if (r.chance(0.8)) f.to = r.pick(IDS);
          if (r.chance(0.4)) f.toName = r.pick(["Pine", ""]);
          if (r.chance(0.85)) f.error = r.pick(["refused", "", "timeout"]);
          move.failed.push(f);
        }
      }
      if (r.chance(0.4)) move.chats = [{ sessions: [r.pick(sessions)], to: r.pick(IDS), ...(r.chance(0.5) ? { stage: r.pick(["put", "turn", "show"]), held: r.chance(0.5), progress: { done: 1, total: 4, unit: "files" } } : {}) }];
      const row = { id: "c-1", title: "T", ...(r.chance(0.9) ? { session: r.pick(sessions) } : {}) };
      const dismissed = {};
      for (const s of ["s1", "s2", "s3"]) if (r.chance(0.3)) dismissed[s] = r.pick([500, 2000, 5000]);
      const ts = moveFailedRow(row, move, named, dismissed);
      const pion = await rpc.call("looks.moveFailedRow", { lang, row, move, names: NAMES, dismissed });
      assert.deepEqual(pion, sent(ts), `moveFailedRow ${JSON.stringify(row)} ${JSON.stringify(move)} ${JSON.stringify(dismissed)}`);
    }
  });

  test(`chats looks: a station's rows as views.ts rowWords says them (${lang})`, async (t) => {
    const views = await viewsTs();
    if (views === null) return t.skip("needs client/core-ts's node_modules");
    setCurrent(lang);
    const r = makeRng(0xab1e ^ lang.length);
    for (let i = 0; i < CASES; i++) {
      const link = linkOf(r);
      const name = r.pick(["Willow", "上海", ""]);
      const online = r.chance(0.5);
      const ts = views.rowWords({ address: "w/s", id: "s", name, emoji: null, icon: null, online, lastSeen: null, version: null, joined: false }, link);
      assert.deepEqual(await rpc.call("looks.rowWords", { lang, online, name, link }), sent(ts), `rowWords ${online} ${JSON.stringify(link)}`);
    }
  });
}

test("features: what the prefs say of the registry and a station's capabilities as features.ts says them", async () => {
  const r = makeRng(0xfea7);
  const ids = ["board", "cmdQuote", "projects", "terminal", "nope"];
  for (let i = 0; i < CASES; i++) {
    const experimental = {};
    for (const id of ids) if (r.chance(0.4)) experimental[id] = r.pick([true, false, "yes", 1, null]);
    const prefs = r.chance(0.9) ? { experimental: r.chance(0.9) ? experimental : [] } : null;
    const test = r.chance(0.5);
    const overview = r.chance(0.8) ? { features: r.chance(0.9) ? ids.filter(() => r.chance(0.4)) : "projects" } : r.chance(0.5) ? {} : null;
    const got = await rpc.call("features.prefs", { prefs, test, overview });
    assert.deepEqual(got, {
      experimental: features.experimentalOf(prefs),
      features: features.featuresOf(prefs, test),
      experimentalItems: features.experimentalItemsOf(prefs, test),
      terminal: features.stationHasCapability(overview, "terminal"),
      projects: features.stationHasCapability(overview, "projects"),
    }, `features ${JSON.stringify(prefs)} ${test} ${JSON.stringify(overview)}`);
  }
});
