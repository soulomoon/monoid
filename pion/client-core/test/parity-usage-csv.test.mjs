// Cross-core byte-for-byte parity test between TypeScript (`client/core-ts`) and Pion (`pion/client-core`)
// for usage billing split (`costSplit`, `profiles[].billing`, `tile[0].sub`, `basis`) and untruncated CSV export (`usageCsv`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { holdLanguage, setCurrent } from "../../../client/core-ts/src/i18n.ts";
import { CoreError } from "../../../client/core-ts/src/error.ts";
import { usageView } from "../../../client/core-ts/src/views/usage.ts";
import { buildUsageRollup } from "../../../client/core-ts/src/views/usage-rollup.ts";
import { parseUsageCsvParams, usageCsv } from "../../../client/core-ts/src/views/usage-csv.ts";
import { Pion, nodeSql } from "./parity-b6d2-budgets-support.mjs";

holdLanguage();

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function findPionc() {
  if (process.env.PIONC) return process.env.PIONC;
  const pin = fs.readFileSync(path.join(repoRoot, "pion/app/TOOLCHAIN"), "utf8").trim();
  const pinned = path.join(os.homedir(), ".cache/pion-ui-toolchain", pin, "bin/pionc");
  return fs.existsSync(pinned) ? pinned : path.join(os.homedir(), ".pion/bin/pionc");
}

let tmpDir;
let cliBin;

function runCli(requests) {
  const input = `${requests.map((r) => JSON.stringify(r)).join("\n")}\n`;
  const raw = execFileSync(cliBin, { input, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return raw
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parity-usage-csv-"));
  if (process.env.PION_PARITY_BIN) {
    cliBin = process.env.PION_PARITY_BIN;
  } else {
    cliBin = path.join(tmpDir, "parity_cli");
    execFileSync(findPionc(), ["build", "--release", "-o", cliBin, "pion/client-core/packages/parity_cli"], {
      cwd: repoRoot,
      stdio: "pipe",
    });
  }
});

after(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

const NOW = Date.UTC(2026, 9, 2, 8, 0, 0);
const row = (day, person, thread, profile, model, calls, cost) => ({
  day,
  session: `chat:c-${thread}`,
  thread,
  person,
  profile,
  runtime: "claude",
  model,
  calls,
  input: 100 * calls,
  cacheRead: 900 * calls,
  cacheWrite: 0,
  output: 10 * calls,
  cost,
});

test("TS and Pion cores produce byte-identical usageView (costSplit + billing) and untruncated usageCsv", () => {
  const rows = [];
  const threads = {};
  const accounts = [];
  for (let i = 1; i <= 24; i++) {
    const pid = `p-${i}`;
    const day = i % 2 === 0 ? "2026-10-02" : "2026-10-01";
    const person = i % 3 === 0 ? "system:auto" : i % 2 === 0 ? "lin@example.com" : "ana@example.com";
    rows.push(row(day, person, i, pid, i % 2 === 0 ? "claude-opus-5-5" : "gpt-6", i, i * 1.25));
    threads[String(i)] = {
      title: i === 1 ? '=CMD|\'/C calc\'!A0, "quoted"' : i === 2 ? "@SUM(1,2)" : `Chat ${i}`,
      surface: "ember",
      home: `chat:c-${i}`,
      archived: false,
    };
    if (i <= 20) {
      const kind = i % 3 === 0 ? "api-provider" : i % 3 === 1 ? "subscription" : "anthropic-api";
      const access =
        kind === "api-provider"
          ? i === 6
            ? { kind: "api-provider", provider: "ollama-local" }
            : { kind: "api-provider", provider: "kimi-code", login: true }
          : kind === "subscription"
            ? { kind: "subscription" }
            : { kind: "anthropic-api", key: `sk-${i}` };
      accounts.push({
        key: `acc-${i}`,
        title: i === 3 ? "+1+2" : `Account ${i}`,
        group: kind === "anthropic-api" ? "key" : i === 6 ? "local" : "claude",
        profile: { access },
        members: [{ station: "ws/st", profileId: pid }],
      });
    }
  }
  const sources = [
    {
      address: "ws/st",
      name: "Willow",
      online: true,
      value: {
        ok: {
          since: 0,
          from: 0,
          reading: false,
          rows,
          threads,
          people: {
            "lin@example.com": { id: "lin@example.com", name: "林", email: "lin@example.com" },
            "ana@example.com": { id: "ana@example.com", name: "Ana", email: "ana@example.com" },
          },
          profiles: {},
          owners: { "chat:c-3": "lin@example.com", "chat:c-6": "ana@example.com" },
        },
      },
    },
  ];
  const me = { id: "lin@example.com", email: "lin@example.com" };
  const members = [
    { email: "lin@example.com", name: "林" },
    { email: "ana@example.com", name: "Ana" },
  ];

  const cases = [
    { lang: "zh", pick: {} },
    { lang: "en", pick: { day: "2026-10-02", autoToOwner: true } },
    { lang: "ja", pick: { only: { list: "profiles", key: "acc-2" } } },
  ];

  const reqs = [];
  for (const c of cases) {
    reqs.push({ op: "usage.view", args: { sources, days: 7, now: NOW, offset: 480, me, members, accounts, pick: c.pick, lang: c.lang } });
    reqs.push({ op: "usage.csv", args: { sources, scope: "ws/1", days: 7, now: NOW, offset: 480, me, members, accounts, pick: c.pick, lang: c.lang } });
  }
  const replies = runCli(reqs);

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    setCurrent(c.lang);
    const tsView = usageView(sources, 7, NOW, 480, me, members, c.pick, accounts);
    const tsCsv = usageCsv(sources, "ws/1", 7, NOW, 480, me, members, c.pick, accounts);
    const pionViewResp = replies[i * 2];
    const pionCsvResp = replies[i * 2 + 1];
    const pionView = pionViewResp.ok;
    const pionCsv = pionCsvResp.ok;
    assert.ok(pionView !== undefined, `usage.view failed: ${JSON.stringify(pionViewResp)}`);
    assert.ok(pionCsv !== undefined, `usage.csv failed: ${JSON.stringify(pionCsvResp)}`);
    assert.deepEqual(pionView.costSplit, tsView.costSplit, `costSplit mismatch (${c.lang})`);
    assert.equal(pionView.tiles[0].sub, tsView.tiles[0].sub, `tile[0].sub mismatch (${c.lang})`);
    assert.equal(pionView.basis, tsView.basis, `basis mismatch (${c.lang})`);
    assert.deepEqual(
      pionView.lists[2].items.map((x) => [x.key, x.billing]),
      tsView.lists[2].items.map((x) => [x.key, x.billing]),
      `profiles billing mismatch (${c.lang})`,
    );
    assert.equal(pionCsv.filename, tsCsv.filename, `csv filename mismatch (${c.lang})`);
    assert.equal(pionCsv.csv, tsCsv.csv, `csv byte-for-byte mismatch (${c.lang})`);
  }
  setCurrent("zh");
});

test("TS and Pion parity on edge cases: kimi-code/opencode-go, row.billing, 6 copy combos, rounding, OWASP, unicode scope, notes", () => {
  const accounts = [
    { key: "api1", title: "  =API+1", group: "key", profile: { access: { kind: "anthropic-api", key: "sk-1" } }, members: [{ station: "ws/st", profileId: "a1" }] },
    { key: "kimi", title: "＝Kimi", group: "key", profile: { access: { kind: "api-provider", provider: "kimi-code", key: "sk-k" } }, members: [{ station: "ws/st", profileId: "k1" }] },
    { key: "ocgo", title: "＋OpenCode", group: "key", profile: { access: { kind: "opencode-go", key: "sk-o" } }, members: [{ station: "ws/st", profileId: "o1" }] },
    { key: "loc1", title: "－Local", group: "local", profile: { access: { kind: "api-provider", provider: "ollama-local" } }, members: [{ station: "ws/st", profileId: "l1" }] },
  ];
  const rows = [
    row("2026-10-02", "lin@example.com", 1, "a1", "claude-opus-5-5", 1, 0.0000005),
    row("2026-10-02", "lin@example.com", 2, "k1", "kimi-k2", 1, 0.0000015),
    row("2026-10-02", "lin@example.com", 3, "o1", "gpt-6", 1, 1.005),
    { ...row("2026-10-02", "lin@example.com", 4, "a1", "claude-opus-5-5", 1, 0), billing: "subscription" },
    row("2026-10-02", "lin@example.com", 5, "l1", "qwen-local", 1, 2.5),
  ];
  const threads = {
    "1": { title: "\t=CMD|calc", surface: "ember", home: "chat:c-1", archived: false },
    "2": { title: "\n+1", surface: "ember", home: "chat:c-2", archived: false },
    "3": { title: "＠SUM(A1)", surface: "ember", home: "chat:c-3", archived: false },
    "4": { title: "\u3000-2", surface: "ember", home: "chat:c-4", archived: false },
    "5": { title: "\r@X", surface: "ember", home: "chat:c-5", archived: false },
  };
  const sources = [
    {
      address: "ws/st",
      name: "Willow",
      online: true,
      value: { ok: { since: 0, from: 0, reading: false, rows, threads, people: {}, profiles: {}, owners: {} } },
    },
    { address: "ws/off", name: "Cedar", online: false, value: undefined },
    { address: "ws/err", name: "Maple", online: true, value: { err: { code: "io", status: 500, message: "disk full" } } },
  ];
  const reqs = [
    { op: "usage.view", args: { sources, days: 7, now: NOW, offset: 480, me: {}, members: [], accounts, pick: {}, lang: "zh" } },
    { op: "usage.csv", args: { sources, scope: "用😀", days: 7, now: NOW, offset: 480, me: {}, members: [], accounts, pick: {}, lang: "zh" } },
    { op: "usage.csv", args: { sources: [sources[2]], scope: "ws1", days: 7, now: NOW, offset: 480, me: {}, members: [], accounts: [], pick: {}, lang: "zh" } },
  ];
  const [vResp, cResp, errResp] = runCli(reqs);
  setCurrent("zh");
  const tsView = usageView(sources, 7, NOW, 480, {}, [], {}, accounts);
  const tsCsv = usageCsv(sources, "用😀", 7, NOW, 480, {}, [], {}, accounts);
  assert.deepEqual(vResp.ok.costSplit, tsView.costSplit);
  assert.equal(vResp.ok.tiles[0].sub, tsView.tiles[0].sub);
  assert.equal(vResp.ok.basis, tsView.basis);
  assert.equal(cResp.ok.filename, "usage-__-7d-2026-10-02.csv");
  assert.equal(cResp.ok.filename, tsCsv.filename);
  assert.equal(cResp.ok.csv, tsCsv.csv);
  assert.ok(errResp.err && errResp.err.includes("disk full"), `expected err on all-failed stations: ${JSON.stringify(errResp)}`);
  assert.throws(() => usageCsv([sources[2]], "ws1", 7, NOW, 480, {}, []), CoreError);
});

test("TS and Pion real usage.csv RPC parameter validation matches 1:1", async () => {
  const pion = new Pion(cliBin);
  const sql = nodeSql(":memory:");
  try {
    const badCases = [
      { name: "missing scope", params: { days: 7 } },
      { name: "empty scope", params: { scope: "", days: 7 } },
      { name: "whitespace scope", params: { scope: "   ", days: 7 } },
      { name: "unicode whitespace scope", params: { scope: "\u3000\u3000", days: 7 } },
      { name: "days=0", params: { scope: "ws1", days: 0 } },
      { name: "days=-3", params: { scope: "ws1", days: -3 } },
      { name: "days=1.5", params: { scope: "ws1", days: 1.5 } },
      { name: "days='7'", params: { scope: "ws1", days: "7" } },
      { name: "days=2^53", params: { scope: "ws1", days: 9007199254740992 } },
      { name: "days=2147483648", params: { scope: "ws1", days: 2147483648 } },
      { name: "invalid only", params: { scope: "ws1", days: 7, only: { list: "bad", key: "x" } } },
      { name: "non-object only", params: { scope: "ws1", days: 7, only: "people" } },
      { name: "non-bool autoToOwner", params: { scope: "ws1", days: 7, autoToOwner: "yes" } },
      { name: "null autoToOwner", params: { scope: "ws1", days: 7, autoToOwner: null } },
    ];
    for (const tc of badCases) {
      let tsCode = null;
      try {
        parseUsageCsvParams(tc.params);
      } catch (e) {
        tsCode = e instanceof CoreError ? e.code : "other";
      }
      assert.equal(tsCode, "invalid_params", `TS must reject ${tc.name} with invalid_params`);
      const { ok: wire } = await pion.call(sql, "usage.csv.rpc", { workspace: "ws1", station: "ws1/st", params: tc.params }, false);
      assert.ok(wire?.error, `Pion must reject ${tc.name}: ${JSON.stringify(wire)}`);
      assert.equal(wire.error.code, "invalid_params", `Pion error code for ${tc.name}: ${JSON.stringify(wire)}`);
    }
    // Valid params against an unloaded/unauthorized workspace must also return an error (not an empty CSV)
    const { ok: unavail } = await pion.call(sql, "usage.csv.rpc", { workspace: "ws-missing", station: "ws-missing/st", params: { scope: "ws-missing", days: 7 } }, false);
    assert.ok(unavail?.error, `Pion must fail on missing/unreadable workspace: ${JSON.stringify(unavail)}`);
    // Unicode whitespace around a valid scope trims identically to TS String.prototype.trim() (not invalid_params)
    const parsedUni = parseUsageCsvParams({ scope: "\u3000ws1\u3000", days: 7 });
    assert.equal(parsedUni.scope, "ws1");
    const { ok: uniResp } = await pion.call(sql, "usage.csv.rpc", { workspace: "ws-missing", station: "ws-missing/st", params: { scope: "\u3000ws1\u3000", days: 7 } }, false);
    assert.ok(uniResp?.error && uniResp.error.code !== "invalid_params", `Pion must trim unicode whitespace around scope: ${JSON.stringify(uniResp)}`);
  } finally {
    sql.close();
    pion.close();
  }
});

test("TS and Pion parity on unread stations (P2-3) and mixed-billing profile row order independence (P2-4)", () => {
  setCurrent("zh");
  const accounts = [
    { key: "acc-mix", title: "Mixed Account", group: "key", profile: { access: { kind: "anthropic-api", key: "sk-1" } }, members: [{ station: "ws/st", profileId: "m1" }] },
  ];
  const rApi = { ...row("2026-10-02", "lin@example.com", 1, "m1", "claude-opus-5-5", 1, 10.0), billing: "api" };
  const rSub = { ...row("2026-10-02", "lin@example.com", 2, "m1", "claude-opus-5-5", 1, 20.0), billing: "subscription" };
  const srcA = (rs) => ({
    address: "ws/st",
    name: "Willow",
    online: true,
    value: { ok: { since: 0, from: 0, reading: false, rows: rs, threads: {}, people: {}, profiles: {}, owners: {} } },
  });
  const srcUnread = { address: "ws/b", name: "Birch", online: true, value: undefined };
  const srcPrep = {
    address: "ws/p",
    name: "Pine",
    online: true,
    value: { ok: { since: 0, from: 0, reading: false, detailsPreparing: true, rows: [], threads: {}, people: {}, profiles: {}, owners: {} } },
  };

  const reqs = [
    { op: "usage.view", args: { sources: [srcA([rApi, rSub])], days: 7, now: NOW, offset: 480, me: {}, members: [], accounts, pick: {}, lang: "zh" } },
    { op: "usage.view", args: { sources: [srcA([rSub, rApi])], days: 7, now: NOW, offset: 480, me: {}, members: [], accounts, pick: {}, lang: "zh" } },
    { op: "usage.csv", args: { sources: [srcA([rApi, rSub])], scope: "ws1", days: 7, now: NOW, offset: 480, me: {}, members: [], accounts, pick: {}, lang: "zh" } },
    { op: "usage.csv", args: { sources: [srcA([rSub, rApi])], scope: "ws1", days: 7, now: NOW, offset: 480, me: {}, members: [], accounts, pick: {}, lang: "zh" } },
    { op: "usage.csv", args: { sources: [srcA([rApi]), srcUnread], scope: "ws1", days: 7, now: NOW, offset: 480, me: {}, members: [], accounts, pick: {}, lang: "zh" } },
    { op: "usage.csv", args: { sources: [srcUnread], scope: "ws1", days: 7, now: NOW, offset: 480, me: {}, members: [], accounts, pick: {}, lang: "zh" } },
    { op: "usage.csv", args: { sources: [srcA([rApi]), srcPrep], scope: "ws1", days: 7, now: NOW, offset: 480, me: {}, members: [], accounts, pick: {}, lang: "zh" } },
    { op: "usage.csv", args: { sources: [srcPrep], scope: "ws1", days: 7, now: NOW, offset: 480, me: {}, members: [], accounts, pick: {}, lang: "zh" } },
  ];
  const [v1, v2, c1, c2, cPartialUnread, cOnlyUnread, cPartialPrep, cOnlyPrep] = runCli(reqs);

  const tsV1 = usageView([srcA([rApi, rSub])], 7, NOW, 480, {}, [], {}, accounts);
  const tsV2 = usageView([srcA([rSub, rApi])], 7, NOW, 480, {}, [], {}, accounts);
  assert.equal(tsV1.lists[2].items[0].billing, undefined, "mixed account omits billing in UsageView");
  assert.equal(tsV2.lists[2].items[0].billing, undefined, "reversed mixed account omits billing in UsageView");
  assert.equal(v1.ok.lists[2].items[0].billing, undefined, "Pion mixed account omits billing in UsageView");
  assert.equal(v2.ok.lists[2].items[0].billing, undefined, "Pion reversed mixed account omits billing in UsageView");

  const tsC1 = usageCsv([srcA([rApi, rSub])], "ws1", 7, NOW, 480, {}, [], {}, accounts);
  const tsC2 = usageCsv([srcA([rSub, rApi])], "ws1", 7, NOW, 480, {}, [], {}, accounts);
  assert.equal(tsC1.csv, tsC2.csv, "TS CSV identical across row orders");
  assert.equal(c1.ok.csv, tsC1.csv, "Pion CSV matches TS (order 1)");
  assert.equal(c2.ok.csv, tsC2.csv, "Pion CSV matches TS (order 2)");
  assert.ok(tsC1.csv.includes("profiles,acc-mix,Mixed Account,mixed,"), "mixed account emits billing=mixed in CSV");

  const tsPartial = usageCsv([srcA([rApi]), srcUnread], "ws1", 7, NOW, 480, {}, [], {}, accounts);
  assert.equal(cPartialUnread.ok.csv, tsPartial.csv, "partial unread station CSV matches byte-for-byte");
  assert.ok(tsPartial.csv.includes("note,note_1,"), "partial unread station emits reading note");

  assert.ok(cOnlyUnread.err && cOnlyUnread.err.length > 0, `Pion must fail on unread-only station: ${JSON.stringify(cOnlyUnread)}`);
  assert.throws(() => usageCsv([srcUnread], "ws1", 7, NOW, 480, {}, []), CoreError);

  const tsPartialPrep = usageCsv([srcA([rApi]), srcPrep], "ws1", 7, NOW, 480, {}, [], {}, accounts);
  assert.equal(cPartialPrep.ok.csv, tsPartialPrep.csv, "partial detailsPreparing station CSV matches byte-for-byte");
  assert.ok(tsPartialPrep.csv.includes("note,note_1,"), "partial detailsPreparing station emits reading note");
  assert.ok(cOnlyPrep.err && cOnlyPrep.err.length > 0, `Pion must fail on detailsPreparing-only station: ${JSON.stringify(cOnlyPrep)}`);
  assert.throws(() => usageCsv([srcPrep], "ws1", 7, NOW, 480, {}, []), (e) => e instanceof CoreError && e.code === "unavailable");
});

// Costs in thousandths (`(i % 81) / 1000`) and on half cents, which added in another order or grouping in doubles round
// either way: both cores add them up in billionths of a dollar, whole numbers, so the 60 days read call by call and their
// 7- and 30-day rollups say the same to the last bit, in each core and across them.
test("TS and Pion parity on decimal costs: 60-day documents and their 7- and 30-day rollups, every split", () => {
  const DAY = 86_400_000;
  const now = Date.UTC(2026, 11, 11, 15, 0, 0);
  const offset = 480;
  const dayOf = (ms) => new Date(ms + offset * 60_000).toISOString().slice(0, 10);
  const todayFrom = Math.floor((now + offset * 60_000) / DAY) * DAY - offset * 60_000;
  const models = ["claude-sonnet-4-6", "claude-opus-5-5", "gpt-5.4", "unpriced-local-x"];
  const doc = (idx, chats) => {
    const rows = [];
    const threads = {};
    const owners = {};
    let i = 0;
    for (let d = 0; d < 60; d++) {
      const day = dayOf(todayFrom - d * DAY);
      for (let c = 0; c < chats; c++) {
        if ((c + d) % 5 === 4) continue;
        const tid = 1000 + idx * 1000 + c;
        const session = c === chats - 1 ? `channel:cmft-${idx}` : `s-${idx}-${c}`;
        if (c % 7 !== 3) threads[String(tid)] = { title: c % 9 === 0 ? "" : `Chat ${idx}-${c % 11}`, surface: c % 4 ? "chat" : "slack", home: session, archived: c % 6 === 0 };
        const auto = c % 5 === 0;
        if (auto && c !== chats - 1) owners[session] = c % 10 === 0 ? "lin@example.com" : "ana@example.com";
        const model = models[(c + d) % models.length];
        i++;
        rows.push({ day, session, thread: c === chats - 1 ? null : tid, person: auto ? "system:auto" : c % 2 ? "lin@example.com" : "ana@example.com",
          profile: c % 2 ? "p-api" : "p-sub", runtime: "claude", model, calls: 1 + ((c * 7 + d) % 9), input: 1000 * (c + 1) + d, cacheRead: 300 * c,
          cacheWrite: 50 * d, output: 120 + c, cost: model === "unpriced-local-x" ? null : (i % 81) / 1000 + 0.005 * ((c + d) % 2) });
      }
    }
    const from = todayFrom - 59 * DAY;
    return { from, to: now, since: from - 10 * DAY, reading: false, rows, threads, owners,
      people: { "lin@example.com": { id: "lin@example.com", name: "Lin", email: "lin@example.com" }, "ana@example.com": { id: "ana@example.com", name: "Ana", email: "ana@example.com" } },
      profiles: { "p-api": { name: "API", access: { kind: "anthropic-api" } }, "p-sub": { name: "Max", access: { kind: "subscription" } } } };
  };
  const docs = [doc(0, 26), doc(1, 31)];
  const src = (values) => values.map((v, i) => ({ address: `ws/s${i}`, name: `Station ${i}`, online: true, value: { ok: v } }));
  const me = { id: "u-lin", email: "lin@example.com" };
  const members = [{ id: "u-lin", name: "Lin", email: "lin@example.com" }, { id: "u-ana", name: "Ana", email: "ana@example.com" }];
  const byDays = { 7: src(docs.map((d) => buildUsageRollup(d, offset, 7))), 30: src(docs.map((d) => buildUsageRollup(d, offset, 30))) };
  const cases = [];
  for (const days of [7, 30]) {
    for (const split of [undefined, "people", "chats", "profiles", "models"]) {
      for (const autoToOwner of [false, true]) {
        const pick = { ...(split ? { split } : {}), autoToOwner };
        cases.push({ days, pick, sources: src(docs), name: `${days}d whole split=${split} owners=${autoToOwner}` });
        cases.push({ days, pick, sources: byDays[days], name: `${days}d rollup split=${split} owners=${autoToOwner}` });
      }
    }
  }
  const replies = runCli(cases.map((c) => ({ op: "usage.view", args: { sources: c.sources, days: c.days, now, offset, me, members, accounts: [], pick: c.pick, lang: "en" } })));
  setCurrent("en");
  for (let k = 0; k < cases.length; k++) {
    const c = cases[k];
    const tsView = JSON.parse(JSON.stringify(usageView(c.sources, c.days, now, offset, me, members, c.pick, [])));
    assert.ok(replies[k].ok !== undefined, `usage.view failed (${c.name}): ${JSON.stringify(replies[k])}`);
    assert.deepEqual(replies[k].ok, tsView, `Pion vs TS (${c.name})`);
    // (the rollup says what the 60 days say, to the last bit)
    if (k % 2 === 1) assert.deepEqual(tsView, JSON.parse(JSON.stringify(usageView(cases[k - 1].sources, c.days, now, offset, me, members, c.pick, []))), `rollup vs whole (${c.name})`);
  }
  setCurrent("zh");
});
