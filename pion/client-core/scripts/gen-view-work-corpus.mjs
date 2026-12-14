#!/usr/bin/env node
// Deterministic fixture generator for the sparse-checkout-safe 3-scale native view-work suite
// (`pion/client-core/test/view-work-3scale.mjs`).
//
// Runs in a full checkout against `client/core-ts/test/real-size-asked.ts` (`held()`, `ASKED`,
// `CAUSES`, `LONG`, `WINDOWS`) and emits compressed SQLite seeds + raw station/host/event corpus
// under `pion/client-core/test/fixtures/view-work/`.
//
// Usage:
//   node pion/client-core/scripts/gen-view-work-corpus.mjs
//   node pion/client-core/scripts/gen-view-work-corpus.mjs --check
// Optional:
//   CORE_TS_DEPS=/path/to/isolated/node_modules/index.js node pion/client-core/scripts/gen-view-work-corpus.mjs

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from "node:zlib";
import { attachmentChange } from "../test/real-size-replay.mjs";

const brotli = (buf) => brotliCompressSync(buf, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 9 } });

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const outDir = path.join(repoRoot, "pion/client-core/test/fixtures/view-work");

if (!isMainThread && process.env.CORE_TS_DEPS) {
  const baseUrl = pathToFileURL(process.env.CORE_TS_DEPS).href;
  registerHooks({
    resolve(spec, ctx, next) {
      try {
        return next(spec, ctx);
      } catch (e) {
        if (!spec.startsWith(".") && !spec.startsWith("/") && !spec.startsWith("node:") && !spec.startsWith("#")) {
          return next(spec, { ...ctx, parentURL: baseUrl });
        }
        throw e;
      }
    },
  });
}

function sqliteLogicalDigest(sqlitePath) {
  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const schema = db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
      .all();
    const tables = schema.filter((r) => r.type === "table").map((r) => r.name);
    const data = {};
    for (const tbl of tables) {
      const q = `"${tbl.replace(/"/g, '""')}"`;
      data[tbl] = db.prepare(`SELECT * FROM ${q}`).all();
    }
    return JSON.stringify({ schema, data });
  } finally {
    db.close();
  }
}

if (isMainThread) {
  const check = process.argv.includes("--check");
  const targetDir = check ? mkdtempSync(path.join(os.tmpdir(), "gen-vw-check-")) : outDir;
  try {
    mkdirSync(targetDir, { recursive: true });
    const scales = [
      { id: "s11", label: "shown=1,held=1", shown: 1, realSize: {}, dbFile: "held1.sqlite.br", writeDb: true, targetDir },
      { id: "s31", label: "shown=3,held=1", shown: 3, realSize: {}, dbFile: "held1.sqlite.br", writeDb: false, targetDir },
      { id: "s13", label: "shown=1,held=3", shown: 1, realSize: { chats: 3 }, dbFile: "held3.sqlite.br", writeDb: true, targetDir },
    ];
    const generated = await Promise.all(
      scales.map(
        (wd) =>
          new Promise((resolve, reject) => {
            const w = new Worker(new URL(import.meta.url), { workerData: wd });
            w.once("message", resolve);
            w.once("error", reject);
            w.once("exit", (code) => {
              if (code !== 0) reject(new Error(`generator worker ${wd.id} exited ${code}`));
            });
          }),
      ),
    );
    const corpus = {
      version: 1,
      source: "client/core-ts/test/real-size-asked.ts",
      scales: generated,
    };
    const corpusRaw = Buffer.from(JSON.stringify(corpus));
    const corpusPath = path.join(targetDir, "corpus.json.br");
    writeFileSync(corpusPath, brotli(corpusRaw));

    if (check) {
      const drifts = [];
      for (const name of ["held1.sqlite.br", "held3.sqlite.br", "corpus.json.br"]) {
        const expectedPath = path.join(outDir, name);
        const actualPath = path.join(targetDir, name);
        if (!existsSync(expectedPath)) {
          drifts.push(`${name}: missing checked-in fixture`);
          continue;
        }
        const expRaw = brotliDecompressSync(readFileSync(expectedPath));
        const actRaw = brotliDecompressSync(readFileSync(actualPath));
        if (name.endsWith(".json.br")) {
          if (!expRaw.equals(actRaw)) {
            drifts.push(`${name}: JSON payload differs (${expRaw.length} vs ${actRaw.length} bytes)`);
          }
        } else if (!expRaw.equals(actRaw)) {
          const expSqlite = path.join(targetDir, `exp-${name}.sqlite`);
          const actSqlite = path.join(targetDir, `act-${name}.sqlite`);
          writeFileSync(expSqlite, expRaw);
          writeFileSync(actSqlite, actRaw);
          if (sqliteLogicalDigest(expSqlite) !== sqliteLogicalDigest(actSqlite)) {
            drifts.push(`${name}: SQLite logical contents differ`);
          }
        }
      }
      if (drifts.length > 0) {
        for (const d of drifts) console.error(`gen-view-work-corpus --check: DRIFT: ${d}`);
        console.error("Re-run: node pion/client-core/scripts/gen-view-work-corpus.mjs");
        process.exit(1);
      }
      console.log("gen-view-work-corpus --check: ok (held1.sqlite.br, held3.sqlite.br, corpus.json.br match)");
    } else {
      for (const name of ["held1.sqlite.br", "held3.sqlite.br", "corpus.json.br"]) {
        const sz = statSync(path.join(outDir, name)).size;
        console.log(`wrote ${name}: ${(sz / 1024).toFixed(1)} KB`);
      }
    }
  } finally {
    if (check) rmSync(targetDir, { recursive: true, force: true });
  }
} else {
  const { ASKED, CAUSES, LONG, WINDOWS, held } = await import(pathToFileURL(path.join(repoRoot, "client/core-ts/test/real-size-asked.ts")).href);
  const { holdLanguage } = await import(pathToFileURL(path.join(repoRoot, "client/core-ts/src/i18n.ts")).href);
  const size = await import(pathToFileURL(path.join(repoRoot, "client/core-ts/test/real-size.ts")).href);
  const { id, label, shown, dbFile, writeDb, targetDir } = workerData;
  holdLanguage();
  for (const name of Object.keys(WINDOWS)) WINDOWS[name] *= shown;
  for (let i = 0; i < size.JOB_LOG_LINES.length; i++) size.JOB_LOG_LINES[i] *= shown;
  for (const a of Object.values(ASKED)) {
    if (typeof a.limit === "number") a.limit *= shown;
    if (a.topic === "jobLog") a.lines *= shown;
    if (a.topic === "usage") a.days *= shown;
  }

  const withOnline = (wsObj) => ({
    ...wsObj,
    stations: (wsObj.stations ?? []).map((s) => ({
      ...s,
      online: typeof s.online === "boolean" ? s.online : size.UP.includes(`${wsObj.id}/${s.id}`),
    })),
  });

  const dir = mkdtempSync(path.join(os.tmpdir(), `gen-vw-${id}-`));
  try {
    const h = await held(false);
    const base = h.base;
    try {
      await h.t.host.settle();
      if (writeDb) {
        const accounts = [...h.t.host.sqls].filter(([name]) => name.startsWith("account-"));
        assert.equal(accounts.length, 1);
        const rawSqlite = path.join(dir, "seed.sqlite");
        await backup(accounts[0][1].db, rawSqlite);
        // Remove TS's unsigned synthetic `lock` pref so native `lockSeed` starts with a clean,
        // genuinely Ed25519-verified workspace lock chain instead of flagging corrupt unsigned data.
        const cleanupDb = new DatabaseSync(rawSqlite);
        cleanupDb.prepare("DELETE FROM workspace_pref WHERE workspace = ? AND key = ?").run("ws", "lock");
        cleanupDb.exec("VACUUM");
        cleanupDb.close();
        writeFileSync(path.join(targetDir, dbFile), brotli(readFileSync(rawSqlite)));
      }
    } finally {
      h.t.store.runner.shutdown();
    }

    const me = size.records(base).find(([table, k]) => table === "me" && k === "s1")[2];
    const fixtureShort = size.fixture(base, size.OPENS * shown);
    const fixtureLong = size.fixture(base, size.CHAT_MESSAGES * shown);
    const moreItems = size.more(base);
    const wsView = withOnline(fixtureShort.find(([t]) => t.topic === "workspace" && t.workspace === "ws")[1]);
    const offlineStations = [];
    for (const [topic] of fixtureShort) {
      if (topic.station && !size.UP.includes(topic.station) && !offlineStations.includes(topic.station)) {
        offlineStations.push(topic.station);
      }
    }
    const plainStation = `${size.PLAIN_WORKSPACE}/maple`;
    const driveInitial = [...fixtureShort, ...moreItems].find(([t]) => t.topic === "drive")?.[1] ?? { path: "", entries: [] };
    const searchInitial =
      moreItems.find(([t]) => t.topic === "stationSearch" && t.station === size.CHAT.station && t.kind === "chat,message")?.[1] ?? {
        groups: [],
      };
    const clFeedInitial = size.changelogFeed(base);
    const presetRecordsInitial = Object.values(size.records(base).find(([t]) => t === "presetRecords")[2].records);
    const extractThreadEntries = (fx) => {
      const th = fx.find(([t]) => t.topic === "thread" && t.station === size.CHAT.station && t.thread === size.CHAT.thread)?.[1];
      const entries = (th?.entries ?? []).filter((e) => e.n >= 1).map((e) => ({ ...e, thread: size.CHAT.thread }));
      const maxN = Math.max(th?.last ?? 0, ...entries.map((e) => e.n));
      return { last: maxN, entries };
    };
    const renamedRow = size.chatRenamed(base)[size.RENAMED_ROW];
    assert.ok(renamedRow && renamedRow.id, "expected RENAMED_ROW");

    const runs = [];
    for (const long of [false, true]) {
      const asked = [];
      for (const [name, subscribe] of Object.entries(ASKED)) {
        if (LONG.has(name) !== long) continue;
        asked.push({ name, subscribe, windowRows: WINDOWS[name] ?? null });
      }
      let now = base + 300;
      let vaultReqSeq = 0;
      const initialEntries = extractThreadEntries(long ? fixtureLong : fixtureShort);
      let summary;
      const causes = [];
      for (const [name, cause] of Object.entries(CAUSES)) {
        // As in real-size-corpus, Maple's model toggle shares the off sample and its clock tick.
        if (name === "modelToggle" || (long && !cause.long)) continue;
        const key = long ? `${name} six pages` : name;
        const ops = [];
        let extraMs = cause.ms ?? 1000;
        const unsupported = [];
        const station = size.CHAT.station;
        const reply = (st, p, body) => ops.push({ op: "viewwork.stationReply", args: { station: st, path: p, body } });
        const add = (st, ev, body) => ops.push({ op: "viewwork.stationEvent", args: { station: st, event: ev, body } });
        const set = (topic, body) => {
          switch (topic.topic) {
            case "workspace":
              ops.push({ op: "viewwork.cloudWorkspace", args: { value: withOnline(body) } });
              break;
            case "jobLog":
              add(topic.station, "job-log", {
                id: topic.job,
                lines: topic.lines,
                text: size.jobLogOf(base, topic.lines, 1).text,
                outputAt: body.outputAt,
              });
              break;
            case "stationUsage":
              reply(topic.station, "/usage?*", body);
              add(topic.station, "usage", {});
              break;
            case "stationWorkload":
              reply(topic.station, `/usage/workload?*stepMs=${topic.stepMs}`, body);
              add(topic.station, "workload", {});
              break;
            case "stationResources":
              ops.push({ op: "viewwork.streamChunk", args: { kind: "resources", station: topic.station, event: "resources", body } });
              break;
            case "net":
              ops.push({
                op: "viewwork.netSample",
                args: {
                  station: topic.station,
                  way: body.path || "direct",
                  relay: body.relay || "https://relay-bj.still.fail",
                  reading: {
                    rttMs: body.rttMs,
                    rxBytes: body.rxBytes,
                    txBytes: body.txBytes,
                    sent: body.samples?.at(-1)?.sent ?? 40,
                    lost: body.samples?.at(-1)?.lost ?? 0,
                  },
                },
              });
              if (extraMs < 2000) extraMs = 2000;
              break;
            case "stationRates":
              ops.push({
                op: "viewwork.streamChunk",
                args: {
                  kind: "events",
                  station: topic.station,
                  event: "live",
                  body: { type: "rate", key: "live-0", tokensPerSecond: body.items?.[0]?.rate ?? 11 },
                },
              });
              break;
            case "stationSearch": {
              const p = `/search?q=${encodeURIComponent(topic.q)}&kinds=${encodeURIComponent(topic.kind)}&limit=${topic.limit}`;
              ops.push({ op: "viewwork.subchat", args: { station: topic.station, path: p, body } });
              if (extraMs < 2200) extraMs = 2200;
              break;
            }
            case "drive":
              reply(topic.station, `/drive/list?root=${encodeURIComponent(topic.root)}&path=${encodeURIComponent(topic.path)}`, body);
              ops.push({ op: "viewwork.streamChunk", args: { kind: "driveWatch", station: topic.station, event: "changed", body: {} } });
              break;
            case "stationMove":
              reply(
                topic.station,
                `/move?to=${encodeURIComponent(topic.to)}${topic.module ? `&module=${encodeURIComponent(topic.module)}&limit=${Math.min(50, topic.limit ?? 50)}` : ""}`,
                body,
              );
              add(topic.station, "move", {});
              break;
            case "host":
            case "overview":
            case "presets":
            case "live":
              if (topic.topic === "live") {
                const last = body.timeline.at(-1);
                add(topic.station, "live", {
                  key: topic.key,
                  type: "timeline",
                  start: body.first + body.timeline.length - 1,
                  entries: [last],
                  usage: body.usage,
                });
                add(topic.station, "live", {
                  key: topic.key,
                  type: "steps",
                  steps: body.steps,
                  phase: { phase: body.phase.phase, elapsedMs: now - body.phase.since },
                });
              } else {
                if (topic.topic === "presets") reply(topic.station, "/presets", body);
                add(topic.station, topic.topic, body);
              }
              break;
            case "link":
              ops.push({ op: "viewwork.link", args: { station: topic.station, state: body.state } });
              break;
            case "letters":
              add(topic.station, "letters", { id: topic.thread, letters: body.letters });
              break;
            case "thread": {
              const last = body.entries.at(-1);
              ops.push({
                op: "viewwork.entries",
                args: { station: topic.station, thread: topic.thread, last: body.last, entries: [{ ...last, thread: topic.thread }] },
              });
              break;
            }
            default:
              unsupported.push(topic.topic);
          }
        };
        const putItems = (kind, st, thread, items) => {
          if (kind !== "entry") {
            unsupported.push(kind);
            return;
          }
          const thNum = Number(thread);
          ops.push({
            op: "viewwork.entries",
            args: {
              station: st,
              thread: thNum,
              last: Math.max(...items.map(([n]) => n)),
              entries: items.map(([, x]) => ({ ...x, thread: thNum })),
            },
          });
        };
        const data = {
          putChat: (st, body) => add(st, "chat-shared", body),
          dropChat: (st, cid) => add(st, "chat-shared-removed", { id: cid }),
          patchOverview: (st, _set, _del, profilesPatch) => {
            add(st, "overview-patch", { profilesPatch });
            return true;
          },
          putThread: (st, body) => {
            if (st === station && body.id === size.CHAT.thread) summary = body;
            add(st, "thread", body);
          },
          putSummary: (st, body) => add(st, "session", body),
          putJob: (st, body) => add(st, "job", body),
          patchDetail: () => {},
          putItems,
          put: (table, k, value) => {
            switch (`${table}/${k}`) {
              case "boardDrafts/ws":
                reply(station, "/board/drafts", {
                  drafts: Object.values(value.drafts),
                  files: value.files[station.split("/")[1]] ?? [],
                });
                add(station, "boardDrafts", { workspace: "ws" });
                break;
              case "choice/ws:ws:projectsInfo":
                reply(station, "/projects/info", { projects: value });
                add(station, "projectsInfo", { workspace: "ws" });
                break;
              case "changelog/feed":
                ops.push({ op: "viewwork.changelog", args: { feed: value } });
                break;
              case "presetRecords/ws":
                reply(station, "/presets/kept", { records: Object.values(value.records ?? {}) });
                add(station, "presets", {});
                break;
              case "lock/ws":
                ops.push({
                  op: "viewwork.lockApprove",
                  args: { station, sub: wsView.members[1]?.sub ?? "s1", label: "Approved Phone" },
                });
                break;
              case `vault/${size.PLAIN_WORKSPACE}`: {
                vaultReqSeq += 1;
                const usesList = Object.values(value.uses ?? {}).flat();
                ops.push({
                  op: "viewwork.vaultUsed",
                  args: {
                    station: plainStation,
                    vault: size.PERSONAL_VAULT,
                    item: size.VAULT_ITEM,
                    requestId: `req-use-${vaultReqSeq}`,
                    uses: usesList,
                  },
                });
                break;
              }
              case `vaultItems/${size.PLAIN_WORKSPACE}/${size.PERSONAL_VAULT}`: {
                const entries = Object.values(value);
                const latest = entries[entries.length - 1];
                ops.push({
                  op: "viewwork.vaultItem",
                  args: {
                    workspace: size.PLAIN_WORKSPACE,
                    station: plainStation,
                    vault: size.PERSONAL_VAULT,
                    id: latest?.id ?? "i_added_new",
                    name: latest?.listing?.name ?? "Added token",
                    version: latest?.version ?? 1,
                    at: now,
                  },
                });
                break;
              }
              default:
                unsupported.push(`${table}/${k}`);
            }
          },
          applySharedChanged: (st, rows, gone) => ops.push({ op: "viewwork.sharedDelta", args: { station: st, rows, gone } }),
        };
        const t = {
          set,
          data,
          host: { nowMs: () => now },
          store: { inUse: () => false, invalidateAll: () => {} },
          window: (topic, rows) => ops.push({ op: "viewwork.wire", args: { msg: { call: "chats.window", params: { ...topic, rows } } } }),
        };
        if (name === "attachmentRevision") {
          // Revise a placed picture still on screen after the latest message, without changing its words or number.
          const original = initialEntries.entries.findLast((e) => e.authorKind === "agent" && e.attachments?.[0]?.name.endsWith(".png"));
          const file = original.attachments[0];
          const entry = { ...original, attachments: [{ ...file, path: file.path.replace(".png", "-corrected.png") }] };
          const page = { last: summary.last, entries: [entry], revisedThrough: 1 };
          attachmentChange(station, summary, page, (path, body, st) => reply(st, path, body), add);
        } else cause.run({
          t,
          base,
          chat: (long ? size.CHAT_MESSAGES : size.OPENS) * shown,
          notices: { changed: () => {} },
          devices: { heard: (st, type, body) => add(st, type, body) },
          presets: {
            heard: (_ws, st, recs) => {
              reply(st, "/presets/others", { records: recs });
              add(st, "presets", {});
            },
          },
          screensAre: (body) => add(station, "screens", body),
        });
        if (name === "off") CAUSES.modelToggle.run({ t, base });
        assert.deepEqual(unsupported, [], `generator had unsupported inputs on ${id}/${key}`);
        causes.push({ key, name, advanceMs: extraMs, ops });
        now += extraMs;
      }
      runs.push({
        long,
        asked,
        initialEntries,
        causes,
      });
    }

    parentPort.postMessage({
      id,
      label,
      shown,
      dbFile,
      base,
      email: size.PEOPLE[0].email,
      sub: "s1",
      me,
      wsView,
      plainWorkspace: size.PLAIN_WORKSPACE,
      plainStation,
      up: size.UP,
      offlineStations,
      chatStation: size.CHAT.station,
      chatThread: size.CHAT.thread,
      personalVault: size.PERSONAL_VAULT,
      vaultItem: size.VAULT_ITEM,
      searchQuery: size.SEARCH,
      drive: size.DRIVE,
      initialReplies: [
        {
          station: size.DRIVE.station,
          path: `/drive/list?root=${encodeURIComponent(size.DRIVE.root)}&path=${encodeURIComponent(size.DRIVE.path)}`,
          body: driveInitial,
        },
        {
          station: size.CHAT.station,
          path: `/search?q=${encodeURIComponent(size.SEARCH)}&kinds=chat%2Cmessage&limit=200`,
          body: searchInitial,
        },
        {
          station: size.CHAT.station,
          path: `/search?q=${encodeURIComponent(size.SEARCH)}&kinds=chat%2Cmessage&limit=200&again=1`,
          body: searchInitial,
        },
        {
          station: size.CHAT.station,
          path: "/presets/kept",
          body: { records: presetRecordsInitial },
        },
      ],
      initialResources: size.resourcesOf(base, 0, 0),
      changelogInitial: {
        record: { feed: clFeedInitial, seen: size.CHANGELOG_SEEN, device: size.CHANGELOG_DEVICE },
        feed: clFeedInitial,
      },
      renamedRow,
      runs,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
