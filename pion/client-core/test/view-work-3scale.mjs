// Self-contained 3-scale native view-work & ranked-search scaling suite (`view-work [1]`).
// Runs in sparse-checkout CI (`pion-client-core-test`) with ZERO `pnpm` and ZERO `client/core-ts/test/` imports,
// loading the checked-in brotli-compressed corpus + SQLite seeds produced by
// `pion/client-core/scripts/gen-view-work-corpus.mjs`.
//
// Proves across all 3 scales — `(shown=1, held=1)`, `(shown=3, held=1)`, `(shown=1, held=3)`:
//   1. All 49/49 `CAUSES` variants run with 0 unsupported inputs and 0 errors.
//   2. Every frame-emitting cause emits its expected topic frames (including the 7 newly closed causes:
//      `sample`, `approved`, `used`, `item`, `carried`, `rates`, `subchat`, plus `file`, `boardDraft`,
//      `member`, `release`, `renamed`, and `message six pages`), and the 3 legitimately quiet causes
//      (`sharedDelta`, `host six pages`, `quota six pages`) satisfy source-backed no-output invariants.
//   3. `renamed` ranked search (`sql_search_listed_chats`) performs 0 full-scan rows and 0 full-scan bytes
//      across all 3 scales, full `chat.json` payload reads stay O(1) in `held` (zero `held` growth),
//      and 1-row `sharedDelta` title-rename matches `renamed`'s O(1)-in-`held` bound.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { brotliDecompressSync } from "node:zlib";
import { checkRevisionApplied, heldAfter } from "./real-size-replay.mjs";
import { Pion, buildPion } from "./parity-b6d2-budgets-support.mjs";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(testDir, "fixtures/view-work");

const EXPECTED_QUIET_CAUSES = new Set([
  // Quiet 0-row POST /changed/shared delta: 0 SQLite statements, 0 rows, 0 bytes, 0 frames.
  "sharedDelta",
  // `long=true` only subscribes to `chat six pages` & `chat compact six pages`, which do not read station host telemetry.
  "host six pages",
  // `long=true` only subscribes to `chat six pages` & `chat compact six pages`; quota overview change yields equal projected chat values (0 wire frames).
  "quota six pages",
]);

// Key topic frames that MUST be emitted by each cause at every scale.
const REQUIRED_FRAMES = {
  attachmentRevision: ["chat"],
  renamed: ["search", "chatSearch", "chats", "chats grouped", "chatSubchats q"],
  sample: ["resources", "stationNet"],
  file: ["drive", "driveBrowse phone", "driveBrowse columns"],
  approved: ["lock"],
  used: ["vaults", "vaultUses"],
  item: ["vaults", "vaultItems"],
  carried: ["presets", "newChat"],
  rates: ["agentRates"],
  subchat: ["chatSubchats q"],
  boardDraft: ["boardDrafts"],
  member: ["workspace"],
  release: ["changelog", "changelog station"],
  "message six pages": ["chat six pages", "chat compact six pages"],
};

const SCALING_METRICS = ["rows", "bytes", "chatJsonRows", "rankedSearchRows"];

// Explicit only-falls ratchet allowlist for `shown ×3` (`s11 -> s31`), mirroring TS
// `client/core-ts/test/view-work.test.ts` `OVER_SHOWN`.
// Every (cause, metric) pair NOT listed here MUST NOT grow (`s31 <= s11`).
// Every pair listed here MUST still grow (`s31 > s11`) — once fixed, remove it so the set only falls.
// Notice: ZERO causes grow in `chatJsonRows` or `rankedSearchRows` under `shown ×3`!
const OVER_SHOWN = {
  message: ["rows", "bytes"],
  minute: ["rows"],
  agent: ["rows", "bytes"],
  edit: ["rows", "bytes"],
  said: ["rows", "bytes"],
  thing: ["rows", "bytes"],
  card: ["rows", "bytes"],
  archived: ["rows", "bytes"],
  renamed: ["rows", "bytes"],
  grown: ["rows", "bytes"],
  down: ["rows", "bytes"],
  sample: ["rows", "bytes"],
  approved: ["rows", "bytes"],
  member: ["rows", "bytes"],
  updating: ["rows", "bytes"],
  subchat: ["rows", "bytes"],
  attachmentRevision: ["rows", "bytes"],
};

// Explicit only-falls ratchet allowlist for `held ×3` (`s11 -> s13`), mirroring TS `OVER_CHATS`.
// Notice: NO cause grows in `chatJsonRows` / `rankedSearchRows` under `held ×3` (a search reads what finds each chat
// kept beside it, `chat_find`, even across a lock auth boundary).
// The last ten were hidden while each step asked its station's kept parts again (`store::station_part_source`), more
// often at `s11` than at `s13`: held now, every count falls at both scales, and what is left is the project counts'
// rows (`SELECT c.project, count(*)`, one a project: `s13` holds more projects).
const OVER_HELD = {
  quota: ["rows", "bytes"],
  minute: ["rows", "bytes"],
  renamed: ["rows", "bytes"],
  file: ["rows", "bytes"],
  device: ["rows", "bytes"],
  approved: ["rows", "bytes"],
  used: ["rows", "bytes"],
  member: ["rows", "bytes"],
  session: ["rows", "bytes"],
  decided: ["rows", "bytes"],
  updating: ["rows", "bytes"],
  machine: ["rows", "bytes"],
  login: ["rows", "bytes"],
  archiving: ["rows", "bytes"],
  off: ["rows", "bytes"],
  rates: ["rows", "bytes"],
  message: ["rows"],
  step: ["bytes"],
  thing: ["rows"],
  letter: ["bytes"],
  job: ["bytes"],
  screen: ["bytes"],
  item: ["bytes"],
  attachmentRevision: ["bytes"],
  "message six pages": ["bytes"],
  "minute six pages": ["bytes"],
};

function holdScalingRatchet(name, over, base, other, causes, fail) {
  const grown = [];
  const grownSet = new Set();
  for (const cause of causes) {
    for (const k of SCALING_METRICS) {
      const was = base[cause][k];
      const now = other[cause][k];
      if (now > was) {
        grown.push({ cause, k, was, now });
        grownSet.add(`${cause}\u0001${k}`);
        if (!(over[cause] ?? []).includes(k)) {
          fail.push(`${name}: ${cause} ${k} grows (${was} -> ${now})`);
        }
      }
    }
  }
  for (const [cause, ks] of Object.entries(over)) {
    for (const k of ks) {
      if (!grownSet.has(`${cause}\u0001${k}`)) {
        fail.push(`${name}: ${cause} ${k} no longer grows: take it out`);
      }
    }
  }
  const lines = causes.flatMap((cause) => {
    const ks = grown.filter((g) => g.cause === cause).map((g) => g.k);
    return ks.length === 0 ? [] : [`  ${JSON.stringify(cause)}: [${ks.map((k) => JSON.stringify(k)).join(", ")}],`];
  });
  return [`const ${name} = {`, ...lines, "};", `// ${grown.length} over, ${causes.length * SCALING_METRICS.length - grown.length} within`].join("\n");
}

/// What the `@` menu is typed, a letter at a time (`@`, a CJK letter and two, a word, Latin letters, two words).
const MENU_QUERIES = ["", "迁", "迁移", "迁移方", "a", "ab", "deploy", "slack 重连"];
/// The menu's `limit` (the corpus's `chatSearch`, as the app asks it).
const MENU_LIMIT = 8;

export async function setupRig(pion, dbPath, scale, run) {
  const call = (op, args) => pion.call(null, op, args, false);
  const wire = (msg) => call("viewwork.wire", { msg });
  await call("viewwork.open", {
    workspace: "ws",
    station: scale.chatStation,
    email: scale.email,
    sub: scale.sub,
    openAccount: true,
    startMs: scale.base + 1,
    me: scale.me,
    dbPath,
    // Ephemeral per-worker temp SQLite file (deleted right after the run): disable disk fsync barriers
    // so 6 concurrent workers do not serialize on Linux ext4/xfs journal commits (zero effect on SQL/rows/bytes).
    pragma: "PRAGMA synchronous = OFF; PRAGMA temp_store = MEMORY;",
    countSql: true,
  });
  for (const st of scale.up) {
    await call("viewwork.attachStation", { station: st, workspace: "ws", online: true });
  }
  for (const st of scale.offlineStations) {
    await call("viewwork.attachStation", { station: st, workspace: "ws", online: false });
  }
  await call("viewwork.attachStation", { station: scale.plainStation, workspace: scale.plainWorkspace, online: true });
  await call("viewwork.cloudWorkspace", { value: scale.wsView });
  await call("viewwork.cloudWorkspace", {
    value: {
      id: scale.plainWorkspace,
      name: "周末项目",
      rev: 1,
      members: [{ sub: scale.sub, email: scale.email, role: "member" }],
      stations: [{ id: "maple", name: "Maple", online: true }],
    },
  });
  for (const r of scale.initialReplies) {
    await call("viewwork.stationReply", r);
  }
  await call("viewwork.changelog", scale.changelogInitial);
  await call("viewwork.netSample", {
    station: scale.chatStation,
    way: "direct",
    relay: "https://relay-bj.still.fail",
    reading: { rttMs: 23.4, rxBytes: 412331004, txBytes: 38120551, sent: 40, lost: 0 },
  });
  await wire({ id: 1, call: "client.focus", params: { visible: true, focused: true, workspace: "ws" } });
  await call("viewwork.start", { ratesStations: [scale.chatStation] });
  for (const st of scale.up) {
    await call("viewwork.sharedMarks", {
      station: st,
      body: {
        reads: st === scale.chatStation ? { [String(scale.chatThread)]: run.initialEntries.last } : {},
        pins: {},
        kept: [],
        dismissed: [],
        selves: [],
      },
    });
    await call("viewwork.sharedDelta", { station: st, rows: [], gone: [] });
  }
  await call("viewwork.lockSeed", {
    workspace: "ws",
    station: scale.chatStation,
    sub: scale.sub,
    email: scale.email,
    members: scale.wsView.members,
    stations: scale.wsView.stations.map((s) => s.name),
  });
  await call("viewwork.vaultSeed", {
    workspace: scale.plainWorkspace,
    station: scale.plainStation,
    sub: scale.sub,
    vault: scale.personalVault,
  });
  await call("viewwork.vaultItem", {
    workspace: scale.plainWorkspace,
    station: scale.plainStation,
    vault: scale.personalVault,
    id: scale.vaultItem,
    name: "GitHub token",
    version: 0,
    at: scale.base,
  });
  const initEntries = run.initialEntries.entries;
  for (let off = 0; off < initEntries.length; off += 50) {
    await call("viewwork.entries", {
      station: scale.chatStation,
      thread: scale.chatThread,
      last: run.initialEntries.last,
      entries: initEntries.slice(off, off + 50),
    });
  }

  let next = 100;
  const ids = new Map();
  const subMsgs = [];
  for (const item of run.asked) {
    if (item.windowRows !== null) {
      const { topic, ...params } = item.subscribe;
      subMsgs.push({ id: next++, call: "chats.window", params: { ...params, rows: item.windowRows } });
    }
    const id = next++;
    ids.set(id, item.name);
    subMsgs.push({ id, subscribe: item.subscribe, keyed: true });
  }
  const first = await call("viewwork.wireBatch", { msgs: subMsgs });
  if (!run.long) {
    await call("viewwork.streamChunk", {
      kind: "resources",
      station: scale.chatStation,
      event: "resources",
      body: scale.initialResources,
    });
    await call("viewwork.streamChunk", {
      kind: "events",
      station: scale.chatStation,
      event: "live",
      body: { type: "rate", key: "live-0", tokensPerSecond: 10 },
    });
  }
  await call("viewwork.advance", { ms: 299 });
  return { call, wire, ids, first: first.ok, nextId: () => next++ };
}

const SQL_COUNT_KEYS = [
  "statements",
  "rows",
  "bytes",
  "writes",
  "rankedSearchRows",
  "rankedSearchBytes",
  "chatJsonRows",
  "chatJsonBytes",
];

function emptyCounts() {
  return {
    statements: 0,
    rows: 0,
    bytes: 0,
    writes: 0,
    rankedSearchRows: 0,
    rankedSearchBytes: 0,
    chatJsonRows: 0,
    chatJsonBytes: 0,
    ops: 0,
    wireBytes: 0,
    sent: [],
  };
}

// Hold the correction to the original page and the last summary the station sent before it.
function checkVisibleRevision(scale, run) {
  const { chatStation: station, chatThread: thread } = scale;
  const revisions = run.causes.filter((c) => c.key === "attachmentRevision");
  assert.equal(revisions.length, run.long ? 0 : 1);
  if (run.long) return;
  const previous = run.causes.slice(0, run.causes.indexOf(revisions[0])).flatMap((c) => c.ops);
  const summary = previous.findLast(({ args: a }) => a.station === station && a.event === "thread" && a.body.id === thread).args.body;
  const original = run.initialEntries.entries.find((e) => e.n === 276);
  const path = ".stillfail/uploads/276-screenshot-corrected.png";
  const entry = { ...original, attachments: [{ ...original.attachments[0], path }] };
  assert.equal(original.attachments[0].path, ".stillfail/uploads/276-screenshot.png");
  assert.deepEqual(revisions[0].ops, [
    { op: "viewwork.stationReply", args: { station, path: "/threads/" + thread, body: { ...summary, entryRevision: 1 } } },
    { op: "viewwork.stationReply", args: { station, path: "/threads/" + thread + "/entries?revisedAfter=0&limit=8", body: { last: summary.last, entries: [entry], revisedThrough: 1 } } },
    { op: "viewwork.stationEvent", args: { station, event: "chat-changed", body: { thread } } },
  ]);
}

async function runScaleWorker({ parityBin, scale, mode }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `vw-3scale-${scale.id}-${mode}-`));
  const pion = new Pion(parityBin);
  const rawDb = brotliDecompressSync(readFileSync(path.join(fixtureDir, scale.dbFile)));
  try {
    if (mode === "menu") {
      // The `@` menu: a letter typed at a time, each a new `chatSearch` (the app's `ref_menu_node`), the one before let
      // go of; then a chat changing and the station's entries committed while it is open.
      const run = scale.runs.find((r) => !r.long);
      const menuDbPath = path.join(dir, "menu.sqlite");
      writeFileSync(menuDbPath, rawDb);
      try {
        const rig = await setupRig(pion, menuDbPath, scale, run);
        const ask = run.asked.find((a) => a.name === "chatSearch").subscribe;
        const steps = {};
        const measure = async (key, ops) => {
          const counts = { ...emptyCounts(), frames: 0, menuFrames: 0, items: null };
          for (const op of ops) {
            const { ok, count } = await op();
            for (const k of SQL_COUNT_KEYS) counts[k] += count[k];
            for (const f of Array.isArray(ok) ? ok : []) {
              counts.frames++;
              if (f?.id === rig.menuId) {
                counts.menuFrames++;
                if (f.value) counts.items = (f.value.items ?? []).map((i) => i.id);
                assert.ok(!f.error, `${scale.id} ${key}: ${JSON.stringify(f.error)}`);
              }
            }
          }
          steps[key] = counts;
        };
        let prev = null;
        for (const q of MENU_QUERIES) {
          const id = rig.nextId();
          rig.menuId = id;
          const ops = [];
          if (prev !== null) ops.push(() => rig.wire({ id: prev, unsubscribe: true }));
          ops.push(() => rig.wire({ id, subscribe: { ...ask, query: q }, keyed: true }));
          ops.push(() => rig.call("viewwork.advance", { ms: 50 }));
          await measure(`@${q}`, ops);
          prev = id;
        }
        await measure("chat changes, menu open", [
          () => rig.call("viewwork.sharedDelta", { station: scale.chatStation, rows: [{ ...scale.renamedRow, title: "改个名字" }], gone: [] }),
          () => rig.call("viewwork.advance", { ms: 1000 }),
        ]);
        const last = run.initialEntries.last;
        await measure("entries committed, menu open", [
          () => rig.call("viewwork.entries", { station: scale.chatStation, thread: scale.chatThread, last: last + 1, entries: [{ thread: scale.chatThread, n: last + 1, kind: "message", ts: `${scale.chatThread}.000${last + 1}`, authorKind: "person", author: scale.email, text: "又一条消息 迁移", at: scale.base + 5000 }] }),
          () => rig.call("viewwork.advance", { ms: 1000 }),
        ]);
        return { id: scale.id, menu: steps };
      } finally {
        await pion.call(null, "viewwork.close", {}, false).catch(() => {});
      }
    }
    if (mode === "delta") {
      // Separate fresh rig: 1-row `sharedDelta` title mutation (`chatRenamed(base)[RENAMED_ROW]`)
      const shortRun = scale.runs.find((r) => !r.long);
      const deltaDbPath = path.join(dir, "delta1row.sqlite");
      writeFileSync(deltaDbPath, rawDb);
      try {
        const { call, ids } = await setupRig(pion, deltaDbPath, scale, shortRun);
        const counts = emptyCounts();
        const note = ({ ok, count }) => {
          assert.ok(ok !== undefined, `parity_cli returned error on ${scale.id}/sharedDelta1Row`);
          for (const k of SQL_COUNT_KEYS) counts[k] += count[k];
          for (const frame of Array.isArray(ok) ? ok : []) {
            const topic = ids.get(frame?.id);
            if (!topic) continue;
            if (!counts.sent.includes(topic)) counts.sent.push(topic);
            counts.wireBytes += Buffer.byteLength(JSON.stringify(frame));
            counts.ops += frame.delta?.length ?? 1;
          }
        };
        note(await call("viewwork.sharedDelta", { station: scale.chatStation, rows: [scale.renamedRow], gone: [] }));
        note(await call("viewwork.advance", { ms: 1000 }));
        return { id: scale.id, sharedDelta1Row: counts };
      } finally {
        await pion.call(null, "viewwork.close", {}, false).catch(() => {});
      }
    }

    const results = {};
    for (const run of scale.runs) {
      const dbPath = path.join(dir, run.long ? "long.sqlite" : "short.sqlite");
      writeFileSync(dbPath, rawDb);
      try {
        checkVisibleRevision(scale, run);
        const { call, ids, nextId, first } = await setupRig(pion, dbPath, scale, run);
        const chat = first.filter((frame) => ids.get(frame.id) === "chat");
        for (const cause of run.causes) {
          const prior = chat.length;
          const counts = emptyCounts();
          const note = ({ ok, count }) => {
            assert.ok(ok !== undefined, `parity_cli returned error on ${scale.id}/${cause.key}`);
            for (const k of SQL_COUNT_KEYS) counts[k] += count[k];
            for (const frame of Array.isArray(ok) ? ok : []) {
              const topic = ids.get(frame?.id);
              if (!topic) continue;
              if (topic === "chat") chat.push(frame);
              if (!counts.sent.includes(topic)) counts.sent.push(topic);
              counts.wireBytes += Buffer.byteLength(JSON.stringify(frame));
              counts.ops += frame.delta?.length ?? 1;
            }
          };
          for (const step of cause.ops) {
            const args =
              step.op === "viewwork.wire" ? { msg: { id: nextId(), ...step.args.msg } } : step.args;
            note(await call(step.op, args));
          }
          if (cause.key === "sharedDelta") {
            counts.op = {
              statements: counts.statements,
              rows: counts.rows,
              bytes: counts.bytes,
              sent: [...counts.sent],
            };
          }
          note(await call("viewwork.advance", { ms: cause.advanceMs }));
          if (cause.key === "attachmentRevision") {
            checkRevisionApplied(dbPath, cause.ops);
            const image = (value) => value.messages.find((m) => m.seq === 276).attachments[0].path;
            const before = await heldAfter(pion, undefined, chat.slice(0, prior));
            assert.equal(image(before), ".stillfail/uploads/276-screenshot.png");
            assert.equal(image(await heldAfter(pion, before, chat.slice(prior))), ".stillfail/uploads/276-screenshot-corrected.png");
          }
          results[cause.key] = counts;
        }
      } finally {
        await pion.call(null, "viewwork.close", {}, false).catch(() => {});
      }
    }

    return { id: scale.id, label: scale.label, results };
  } finally {
    pion.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (!isMainThread && workerData?.viewWork3Scale === true) {
  runScaleWorker(workerData).then(
    (res) => parentPort.postMessage(res),
    (err) => parentPort.postMessage({ error: String(err?.stack ?? err) }),
  );
}

/// The `@` menu at every scale: each letter reads no chat whole (no ranked scan, no record past what it shows), the
/// same at 3x the chats; a chat changing while it is open reads none whole either; entries committed say it again not
/// at all (it lists no messages).
function holdMenu(menuResults) {
  const [m11, m31, m13] = menuResults.map((r) => r.menu);
  for (const [label, m] of [["shown=1,held=1", m11], ["shown=3,held=1", m31], ["shown=1,held=3", m13]]) {
    for (const q of MENU_QUERIES) {
      const r = m[`@${q}`];
      assert.equal(r.rankedSearchRows, 0, `${label} @${q}: chats read whole (${r.rankedSearchRows} rows)`);
      assert.ok(r.chatJsonRows <= 9, `${label} @${q}: records read past what is shown (${r.chatJsonRows})`);
      assert.ok(r.menuFrames >= 1, `${label} @${q}: answered`);
    }
    assert.equal(m["chat changes, menu open"].rankedSearchRows, 0, `${label}: a chat changing reads none whole`);
    assert.equal(m["entries committed, menu open"].menuFrames, 0, `${label}: entries committed do not say the menu again`);
  }
  if (process.env.VIEW_WORK_PRINT === "1") {
    for (const q of [...MENU_QUERIES.map((x) => `@${x}`), "chat changes, menu open", "entries committed, menu open"]) {
      const f = (r) => `${r.statements}/${r.rows}/${r.bytes}/rk${r.rankedSearchRows}/cj${r.chatJsonRows}/f${r.menuFrames}`;
      console.log(`menu ${q.padEnd(32)} s11 ${f(m11[q])}  s13 ${f(m13[q])}`);
    }
  }
  // (what a letter reads follows what it shows, not how many chats there are: for empty and title-hit queries, at 3x
  // the chats the same statements and at most the rows its two walks take past what they took (each at most the menu's
  // `limit` + 1) more. Queries with fewer than `limit` title hits (`迁移方`, `ab`, `deploy`) walk `chat_find_recent` in
  // bounded 512-row parts until a gram index lands, so their parts grow with ceil(N / 512) while reading no `chat`
  // whole and no extra `chat.json` records.)
  const walked = 2 * (MENU_LIMIT + 1);
  const linearNoTitle = new Set(["迁移方", "ab", "deploy"]);
  for (const q of MENU_QUERIES) {
    const [a, b] = [m11[`@${q}`], m13[`@${q}`]];
    assert.equal(b.chatJsonRows, a.chatJsonRows, `@${q}: records read grow with 3x the chats (${a.chatJsonRows} -> ${b.chatJsonRows})`);
    if (!linearNoTitle.has(q)) {
      assert.equal(b.statements, a.statements, `@${q}: statements grow with 3x the chats (${a.statements} -> ${b.statements})`);
      assert.ok(b.rows <= a.rows + walked, `@${q}: rows read grow with 3x the chats (${a.rows} -> ${b.rows})`);
    }
  }
}

export async function runViewWork3Scale(parityBin) {
  const corpus = JSON.parse(brotliDecompressSync(readFileSync(path.join(fixtureDir, "corpus.json.br"))).toString("utf8"));
  assert.equal(corpus.version, 1);
  assert.equal(corpus.scales.length, 3);
  for (const scale of corpus.scales) {
    assert.equal(scale.runs.reduce((n, r) => n + r.asked.length, 0), 96, scale.label);
    assert.equal(scale.runs.reduce((n, r) => n + r.causes.length, 0), 49, scale.label);
  }

  const spawnWorker = (scale, mode) =>
    new Promise((resolve, reject) => {
      const w = new Worker(new URL(import.meta.url), {
        workerData: { viewWork3Scale: true, parityBin, scale, mode },
      });
      w.once("message", (msg) => {
        if (msg?.error) reject(new Error(msg.error));
        else resolve(msg);
      });
      w.once("error", reject);
      w.once("exit", (code) => {
        if (code !== 0) reject(new Error(`view-work-3scale worker ${scale.id}/${mode} exited ${code}`));
      });
    });

  const [mainResults, deltaResults, menuResults] = await Promise.all([
    Promise.all(corpus.scales.map((scale) => spawnWorker(scale, "main"))),
    Promise.all(corpus.scales.map((scale) => spawnWorker(scale, "delta"))),
    Promise.all(corpus.scales.map((scale) => spawnWorker(scale, "menu"))),
  ]);
  holdMenu(menuResults);
  const scaleResults = mainResults.map((m, i) => ({ ...m, sharedDelta1Row: deltaResults[i].sharedDelta1Row }));

  const [s11, s31, s13] = scaleResults;
  for (const s of [s11, s31, s13]) {
    assert.equal(Object.keys(s.results).length, 49, `${s.label}: expected 49 causes`);
    // Quiet sharedDelta: the 0-row delta itself runs 0 SQLite statements, 0 rows, 0 bytes, 0 frames at every scale.
    // The 1000ms clock advance after it may only tick `chatJobs` relative time (constant across scales) once `session_detail` jobs are read.
    const quiet = s.results.sharedDelta;
    assert.equal(quiet.op.statements, 0, `${s.label} sharedDelta op statements`);
    assert.equal(quiet.op.rows, 0, `${s.label} sharedDelta op rows`);
    assert.equal(quiet.op.bytes, 0, `${s.label} sharedDelta op bytes`);
    assert.deepEqual(quiet.op.sent, [], `${s.label} sharedDelta op sent`);
    assert.ok(quiet.sent.every((t) => t.startsWith("chatJobs")), `${s.label} sharedDelta advance sent only chatJobs ticks: ${JSON.stringify(quiet.sent)}`);

    // Source-backed quiet assertions on six-pages-only non-output causes.
    assert.deepEqual(s.results["host six pages"].sent, [], `${s.label} host six pages emits 0 frames`);
    assert.deepEqual(s.results["quota six pages"].sent, [], `${s.label} quota six pages emits 0 frames`);

    // Every non-quiet cause must emit at least one real wire frame.
    for (const [key, r] of Object.entries(s.results)) {
      if (EXPECTED_QUIET_CAUSES.has(key)) continue;
      assert.ok(r.sent.length > 0, `${s.label}: cause ${key} emitted 0 frames`);
    }
    // Verify required specific topic frames for all newly closed & capstone causes.
    for (const [key, topics] of Object.entries(REQUIRED_FRAMES)) {
      const sent = s.results[key]?.sent ?? [];
      for (const topic of topics) {
        assert.ok(sent.includes(topic), `${s.label}: cause ${key} missing expected frame ${topic} (got ${JSON.stringify(sent)})`);
      }
    }

    // Ranked search full scan MUST be strictly 0 rows and 0 bytes on all 49 causes and on `sharedDelta1Row`.
    for (const [key, r] of Object.entries(s.results)) {
      assert.equal(r.rankedSearchRows, 0, `${s.label} ${key} triggered ranked-search full scan (${r.rankedSearchRows})`);
      assert.equal(r.rankedSearchBytes, 0, `${s.label} ${key} read ranked-search full-scan bytes (${r.rankedSearchBytes})`);
    }
    assert.equal(s.sharedDelta1Row.rankedSearchRows, 0, `${s.label} sharedDelta1Row triggered ranked-search full scan`);
    assert.equal(s.sharedDelta1Row.rankedSearchBytes, 0, `${s.label} sharedDelta1Row read ranked-search full-scan bytes`);
    for (const topic of ["search", "chatSearch", "chats"]) {
      assert.ok(
        s.sharedDelta1Row.sent.includes(topic),
        `${s.label}: sharedDelta1Row missing expected frame ${topic} (got ${JSON.stringify(s.sharedDelta1Row.sent)})`,
      );
    }
  }

  // Cross-scale only-falls ratchet across ALL 49/49 causes for `shown ×3` (`s11 -> s31`)
  // and `held ×3` (`s11 -> s13`) across `rows`, `bytes`, `chatJsonRows`, and `rankedSearchRows`.
  const allCauses = Object.keys(s11.results);
  const ratchetFail = [];
  const ratchetTables = [
    holdScalingRatchet("OVER_SHOWN", OVER_SHOWN, s11.results, s31.results, allCauses, ratchetFail),
    holdScalingRatchet("OVER_HELD", OVER_HELD, s11.results, s13.results, allCauses, ratchetFail),
  ].join("\n");
  if (process.env.VIEW_WORK_PRINT === "1" || ratchetFail.length > 0) {
    console.log(ratchetTables);
  }
  assert.deepEqual(ratchetFail, [], `49/49 cross-scale ratchet failed:\n${ratchetFail.join("\n")}`);

  // Tight upper-bound caps on the two `OVER_HELD` row deltas exposed by `#11785` (`db.row_caches`), preventing
  // unbounded `s13.rows` growth while keeping the only-falls ratchet to remove both entries once eliminated.
  // `chat_find_gram` O(1) zero-hit short-circuit lets `s13` finish `search` in the same turn as `s11` instead of
  // deferring ~177 statements / ~87 rows via `find_defer` (`statements` 681->679, `bytes` 1.88MB->1.86MB, `chatJsonRows` 313->313).
  assert.ok(
    s13.results.card.rows - s11.results.card.rows <= 208,
    `card held x3 row delta grew past cap 208: ${s11.results.card.rows} -> ${s13.results.card.rows} (delta=${s13.results.card.rows - s11.results.card.rows})`,
  );
  assert.ok(
    s13.results.renamed.rows - s11.results.renamed.rows <= 210,
    `renamed held x3 row delta grew past cap 210: ${s11.results.renamed.rows} -> ${s13.results.renamed.rows} (delta=${s13.results.renamed.rows - s11.results.renamed.rows})`,
  );

  // O(1)-in-held scaling invariants: 3x held chats MUST NOT cause O(N) full `chat.json` payload rereads!
  assert.ok(
    s13.results.renamed.chatJsonRows <= s11.results.renamed.chatJsonRows,
    `renamed chat.json rows grew with 3x held: ${s11.results.renamed.chatJsonRows} -> ${s13.results.renamed.chatJsonRows}`,
  );
  assert.ok(
    s13.results.renamed.chatJsonBytes <= s11.results.renamed.chatJsonBytes + 256,
    `renamed chat.json bytes grew with 3x held: ${s11.results.renamed.chatJsonBytes} -> ${s13.results.renamed.chatJsonBytes}`,
  );
  assert.ok(
    s13.results.renamed.bytes - s11.results.renamed.bytes < 32_768,
    `renamed total SQLite bytes grew with 3x held: ${s11.results.renamed.bytes} -> ${s13.results.renamed.bytes}`,
  );
  assert.ok(
    s13.sharedDelta1Row.chatJsonRows <= s11.sharedDelta1Row.chatJsonRows,
    `sharedDelta1Row chat.json rows grew with 3x held: ${s11.sharedDelta1Row.chatJsonRows} -> ${s13.sharedDelta1Row.chatJsonRows}`,
  );
  assert.ok(
    s13.sharedDelta1Row.bytes - s11.sharedDelta1Row.bytes < 32_768,
    `sharedDelta1Row total SQLite bytes grew with 3x held: ${s11.sharedDelta1Row.bytes} -> ${s13.sharedDelta1Row.bytes}`,
  );

  return { s11, s31, s13 };
}

if (isMainThread && path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "vw-3scale-bin-"));
  try {
    let bin = process.env.PION_PARITY_BIN;
    if (!bin) {
      const p = buildPion(dir);
      p.close();
      bin = path.join(dir, "parity_cli");
    }
    const t0 = Date.now();
    const { s11, s31, s13 } = await runViewWork3Scale(bin);
    const ms = Date.now() - t0;
    console.log(
      JSON.stringify({
        ok: true,
        elapsedMs: ms,
        renamed: {
          rows: [s11.results.renamed.rows, s31.results.renamed.rows, s13.results.renamed.rows],
          bytes: [s11.results.renamed.bytes, s31.results.renamed.bytes, s13.results.renamed.bytes],
          chatJsonRows: [s11.results.renamed.chatJsonRows, s31.results.renamed.chatJsonRows, s13.results.renamed.chatJsonRows],
          chatJsonBytes: [s11.results.renamed.chatJsonBytes, s31.results.renamed.chatJsonBytes, s13.results.renamed.chatJsonBytes],
          rankedSearchRows: [s11.results.renamed.rankedSearchRows, s31.results.renamed.rankedSearchRows, s13.results.renamed.rankedSearchRows],
        },
        sharedDelta1Row: {
          rows: [s11.sharedDelta1Row.rows, s31.sharedDelta1Row.rows, s13.sharedDelta1Row.rows],
          bytes: [s11.sharedDelta1Row.bytes, s31.sharedDelta1Row.bytes, s13.sharedDelta1Row.bytes],
          chatJsonRows: [s11.sharedDelta1Row.chatJsonRows, s31.sharedDelta1Row.chatJsonRows, s13.sharedDelta1Row.chatJsonRows],
        },
      }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
