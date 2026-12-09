// Self-contained 3-scale native view-work & ranked-search scaling suite (`view-work [1]`).
// Runs in sparse-checkout CI (`pion-client-core-test`) with ZERO `pnpm` and ZERO `client/core-ts/test/` imports,
// loading the checked-in brotli-compressed corpus + SQLite seeds produced by
// `pion/client-core/scripts/gen-view-work-corpus.mjs`.
//
// Proves across all 3 scales — `(shown=1, held=1)`, `(shown=3, held=1)`, `(shown=1, held=3)`:
//   1. All 48/48 `CAUSES` variants run with 0 unsupported inputs and 0 errors.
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
import { Pion, buildPion, nodeSql } from "./parity-b6d2-budgets-support.mjs";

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
  quota: ["rows", "bytes"],
  message: ["rows", "bytes"],
  minute: ["rows", "bytes"],
  agent: ["rows", "bytes"],
  edit: ["rows", "bytes"],
  said: ["rows", "bytes"],
  thing: ["rows", "bytes"],
  letter: ["rows", "bytes"],
  card: ["rows", "bytes"],
  archived: ["rows", "bytes"],
  renamed: ["rows", "bytes"],
  grown: ["rows", "bytes"],
  down: ["rows", "bytes"],
  sample: ["rows", "bytes"],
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
  rates: ["rows", "bytes"],
  subchat: ["rows", "bytes"],
};

// Explicit only-falls ratchet allowlist for `held ×3` (`s11 -> s13`), mirroring TS `OVER_CHATS`.
// Notice: ONLY `approved` (deliberate workspace lock auth-boundary `search_auth_boundary(ws)` fence)
// grows in `chatJsonRows` / `rankedSearchRows`; all other 47/48 causes have ZERO `chatJsonRows`
// and ZERO `rankedSearchRows` growth under `held ×3`!
const OVER_HELD = {
  quota: ["rows", "bytes"],
  message: ["rows"],
  minute: ["rows", "bytes"],
  agent: ["rows"],
  edit: ["rows"],
  said: ["rows"],
  thing: ["rows"],
  card: ["rows"],
  archived: ["rows"],
  renamed: ["rows"],
  grown: ["bytes"],
  job: ["rows", "bytes"],
  usage: ["rows", "bytes"],
  file: ["rows", "bytes"],
  device: ["rows", "bytes"],
  approved: ["rows", "bytes", "chatJsonRows", "rankedSearchRows"],
  used: ["rows", "bytes"],
  item: ["bytes"],
  member: ["rows", "bytes"],
  session: ["rows", "bytes"],
  decided: ["rows", "bytes"],
  updating: ["rows", "bytes"],
  machine: ["rows", "bytes"],
  login: ["rows", "bytes"],
  archiving: ["rows", "bytes"],
  off: ["rows", "bytes"],
  rates: ["rows", "bytes"],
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

const RANKED_SEARCH_SQL_MARKER = "SELECT station, archived, id, thread, last_active, json FROM chat";
const CHAT_JSON_SQL_MARKER = "FROM chat";

function isChatJsonRead(sql) {
  const s = sql.replace(/\s+/g, " ");
  return s.includes(CHAT_JSON_SQL_MARKER) && /\bjson\b/.test(s.split("FROM")[0] ?? "");
}

async function setupRig(pion, db, scale, run) {
  const call = (op, args) => pion.call(db, op, args);
  const wire = (msg) => call("viewwork.wire", { msg });
  await call("viewwork.open", {
    workspace: "ws",
    station: scale.chatStation,
    email: scale.email,
    sub: scale.sub,
    openAccount: true,
    startMs: scale.base + 1,
    me: scale.me,
  });
  // Ephemeral per-worker temp SQLite file (deleted right after the run): disable disk fsync barriers
  // so 6 concurrent workers do not serialize on Linux ext4/xfs journal commits (zero effect on SQL/rows/bytes).
  db.exec("PRAGMA synchronous = OFF; PRAGMA temp_store = MEMORY;");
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
  await call("viewwork.wireBatch", { msgs: subMsgs });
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
  return { call, wire, ids, nextId: () => next++ };
}

function attachSqlTracker(db) {
  let active = null;
  const stmts = new Map();
  const prep = (sql, returnArrays) => {
    const key = (returnArrays ? "A:" : "R:") + sql;
    let s = stmts.get(key);
    if (!s) {
      s = db.raw.prepare(sql);
      if (returnArrays) s.setReturnArrays(true);
      stmts.set(key, s);
    }
    return s;
  };
  const baseExec = db.exec;
  db.exec = (sql) => {
    stmts.clear();
    return baseExec(sql);
  };
  db.run = (sql, params = []) => Number(prep(sql, false).run(...params).changes ?? 0);
  db.all = (sql, params = []) => {
    const rows = prep(sql, true).all(...params);
    if (active && rows.length) {
      const norm = sql.replace(/\s+/g, " ");
      let rowBytes = 0;
      for (const row of rows) for (const c of row) if (typeof c === "string") rowBytes += Buffer.byteLength(c);
      if (norm.includes(RANKED_SEARCH_SQL_MARKER)) {
        active.rankedSearchRows += rows.length;
        active.rankedSearchBytes += rowBytes;
      }
      if (isChatJsonRead(norm)) {
        active.chatJsonRows += rows.length;
        active.chatJsonBytes += rowBytes;
      }
    }
    return rows;
  };
  return {
    begin() {
      active = { rankedSearchRows: 0, rankedSearchBytes: 0, chatJsonRows: 0, chatJsonBytes: 0 };
      return active;
    },
    end() {
      const out = active;
      active = null;
      return out;
    },
  };
}

async function runScaleWorker({ parityBin, scale, mode }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `vw-3scale-${scale.id}-${mode}-`));
  const pion = new Pion(parityBin);
  const rawDb = brotliDecompressSync(readFileSync(path.join(fixtureDir, scale.dbFile)));
  try {
    if (mode === "delta") {
      // Separate fresh rig: 1-row `sharedDelta` title mutation (`chatRenamed(base)[RENAMED_ROW]`)
      const shortRun = scale.runs.find((r) => !r.long);
      const deltaDbPath = path.join(dir, "delta1row.sqlite");
      writeFileSync(deltaDbPath, rawDb);
      const deltaDb = nodeSql(deltaDbPath);
      const deltaTracker = attachSqlTracker(deltaDb);
      try {
        const { call, ids } = await setupRig(pion, deltaDb, scale, shortRun);
        const counts = { statements: 0, rows: 0, bytes: 0, writes: 0, ops: 0, wireBytes: 0, sent: [] };
        const note = ({ ok, count }) => {
          assert.ok(ok !== undefined, `parity_cli returned error on ${scale.id}/sharedDelta1Row`);
          for (const k of ["statements", "rows", "bytes", "writes"]) counts[k] += count[k];
          for (const frame of Array.isArray(ok) ? ok : []) {
            const topic = ids.get(frame?.id);
            if (!topic) continue;
            if (!counts.sent.includes(topic)) counts.sent.push(topic);
            counts.wireBytes += Buffer.byteLength(JSON.stringify(frame));
            counts.ops += frame.delta?.length ?? 1;
          }
        };
        deltaTracker.begin();
        note(await call("viewwork.sharedDelta", { station: scale.chatStation, rows: [scale.renamedRow], gone: [] }));
        note(await call("viewwork.advance", { ms: 1000 }));
        return { id: scale.id, sharedDelta1Row: { ...counts, ...deltaTracker.end() } };
      } finally {
        deltaDb.close();
      }
    }

    const results = {};
    for (const run of scale.runs) {
      const dbPath = path.join(dir, run.long ? "long.sqlite" : "short.sqlite");
      writeFileSync(dbPath, rawDb);
      const db = nodeSql(dbPath);
      const tracker = attachSqlTracker(db);
      try {
        const { call, ids, nextId } = await setupRig(pion, db, scale, run);
        for (const cause of run.causes) {
          const counts = {
            statements: 0,
            rows: 0,
            bytes: 0,
            writes: 0,
            ops: 0,
            wireBytes: 0,
            sent: [],
          };
          const note = ({ ok, count }) => {
            assert.ok(ok !== undefined, `parity_cli returned error on ${scale.id}/${cause.key}`);
            for (const k of ["statements", "rows", "bytes", "writes"]) counts[k] += count[k];
            for (const frame of Array.isArray(ok) ? ok : []) {
              const topic = ids.get(frame?.id);
              if (!topic) continue;
              if (!counts.sent.includes(topic)) counts.sent.push(topic);
              counts.wireBytes += Buffer.byteLength(JSON.stringify(frame));
              counts.ops += frame.delta?.length ?? 1;
            }
          };
          tracker.begin();
          for (const step of cause.ops) {
            const args =
              step.op === "viewwork.wire" ? { msg: { id: nextId(), ...step.args.msg } } : step.args;
            note(await call(step.op, args));
          }
          note(await call("viewwork.advance", { ms: cause.advanceMs }));
          const sqlBreakdown = tracker.end();
          results[cause.key] = { ...counts, ...sqlBreakdown };
        }
      } finally {
        db.close();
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

export async function runViewWork3Scale(parityBin) {
  const corpus = JSON.parse(brotliDecompressSync(readFileSync(path.join(fixtureDir, "corpus.json.br"))).toString("utf8"));
  assert.equal(corpus.version, 1);
  assert.equal(corpus.scales.length, 3);
  const totalAsked = corpus.scales[0].runs.reduce((n, r) => n + r.asked.length, 0);
  const totalCauses = corpus.scales[0].runs.reduce((n, r) => n + r.causes.length, 0);
  assert.equal(totalAsked, 94, `expected 94 ASKED requests, got ${totalAsked}`);
  assert.equal(totalCauses, 48, `expected 48 cause variants, got ${totalCauses}`);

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

  const [mainResults, deltaResults] = await Promise.all([
    Promise.all(corpus.scales.map((scale) => spawnWorker(scale, "main"))),
    Promise.all(corpus.scales.map((scale) => spawnWorker(scale, "delta"))),
  ]);
  const scaleResults = mainResults.map((m, i) => ({ ...m, sharedDelta1Row: deltaResults[i].sharedDelta1Row }));

  const [s11, s31, s13] = scaleResults;
  for (const s of [s11, s31, s13]) {
    assert.equal(Object.keys(s.results).length, 48, `${s.label}: expected 48 causes`);
    // Quiet sharedDelta: 0 SQLite statements, 0 rows, 0 bytes, 0 frames at every scale.
    const quiet = s.results.sharedDelta;
    assert.equal(quiet.statements, 0, `${s.label} sharedDelta statements`);
    assert.equal(quiet.rows, 0, `${s.label} sharedDelta rows`);
    assert.equal(quiet.bytes, 0, `${s.label} sharedDelta bytes`);
    assert.deepEqual(quiet.sent, [], `${s.label} sharedDelta sent`);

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

    // Ranked search full scan MUST be strictly 0 rows and 0 bytes on all 47 non-auth-boundary causes
    // (only `approved` intentionally clears workspace search caches on a lock auth boundary) and on `sharedDelta1Row`.
    for (const [key, r] of Object.entries(s.results)) {
      if (key === "approved") continue;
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

  // Cross-scale only-falls ratchet across ALL 48/48 causes for `shown ×3` (`s11 -> s31`)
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
  assert.deepEqual(ratchetFail, [], `48/48 cross-scale ratchet failed:\n${ratchetFail.join("\n")}`);

  // O(1)-in-held scaling invariants: 3x held chats MUST NOT cause O(N) full `chat.json` payload rereads!
  assert.equal(
    s13.results.renamed.chatJsonRows,
    s11.results.renamed.chatJsonRows,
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
  assert.equal(
    s13.sharedDelta1Row.chatJsonRows,
    s11.sharedDelta1Row.chatJsonRows,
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
