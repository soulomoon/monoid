// Adversarial security tests for replica-carry, replica-restore, replica-export, peer restore,
// verified send, rebuildGits, mergeAgentHome, and Handover rollback in the station's reader.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { withBytes } from "../src/mesh/bus.ts";
import { pionBinary, resetReaderSelectionStateForTest } from "../src/read/mb-reader.ts";
import { mergeAgentHome } from "../src/replica/agent-carry.ts";
import { type PlaceAuth, placeSoon } from "../src/replica/carry.ts";
import { Copies } from "../src/replica/copies.ts";
import { Handover } from "../src/replica/handover.ts";
import { PeerPlace } from "../src/replica/peers.ts";
import { FolderPlace, level } from "../src/replica/places.ts";
import { copyDir, outcomeFile, readyFile, takeBackSoon } from "../src/replica/restore.ts";
import { rebuildGits } from "../src/replica/retire.ts";
import { ProgramRunner } from "../src/replica/runner.ts";
import { openVerifiedFile } from "../src/replica/verified-file.ts";
import { sessionUploadTag } from "../src/sessions/uploads-dir.ts";
import { Store } from "../src/store/store.ts";
import { nothingTold } from "./reference/replica-export.ts";
import { HOME, ORIGIN, attach, chat, station } from "./replica-fakes.ts";

const NOW = 1_700_000_000_000;
const cleanupDirs: string[] = [];
after(() => { for (const d of cleanupDirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} } });
const tempDir = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); cleanupDirs.push(d); return d; };
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
async function* oneBytes(buf: Buffer): AsyncIterable<Buffer> { yield buf; }

/// Runs `fn` with the station's reader (`stillfail-pion`); skipped where it is not built.
async function forEachEngine(t: test.TestContext, fn: (engine: "pion") => Promise<void>) {
  if (pionBinary() === null) return t.skip("no reader binary built");
  resetReaderSelectionStateForTest();
  try { await fn("pion"); } finally { resetReaderSelectionStateForTest(); }
}

function makeCarryFx(prefix: string) {
  const base = tempDir(prefix), oldData = join(base, "old-data"), newData = join(base, "new-data");
  const fromDir = join(base, "from"), outsideDir = join(base, "outside");
  for (const d of [newData, fromDir, outsideDir]) mkdirSync(d, { recursive: true });
  const roomOld = join(oldData, "sessions", "chat", "room-a"), roomNew = join(newData, "sessions", "chat", "room-a");
  return { base, oldData, newData, fromDir, outsideDir, roomOld, roomNew, wsOld: join(roomOld, "workspace") };
}

function writeCarryIndex(fromDir: string, oldData: string, s: { key?: string; workspace: string; room?: string; list: string; files?: number }, listFile: string | null, lines: unknown[]): string {
  if (listFile !== null) writeFileSync(join(fromDir, listFile), lines.map((l) => JSON.stringify(l)).join("\n") + (lines.length ? "\n" : ""));
  const idxPath = join(fromDir, "index.json");
  writeFileSync(idxPath, JSON.stringify({
    v: 2, dataDir: oldData,
    sessions: [{ key: s.key ?? "chat:room-a", workspace: s.workspace, room: s.room ?? join(s.workspace, ".."), list: s.list, files: s.files ?? lines.length, bytes: 0, at: "" }],
    gits: [], skipped: [], jobs: [], bundles: {}, files: lines.length, bytes: 0, agent: null,
  }));
  return idxPath;
}

const threadRow = (id: number) => ({ r: "threads", row: { id, surface: "ember", channel: "C", thread_ts: `${id}.1`, title: `t${id}`, creator: "p@x", created_at: 1 } });
const sessionRow = (key: string, workspace: string, runtime = "claude", runtimeSessionId = "", profile = "p1") => ({ r: "sessions", row: { key, connect: key.split(":")[0]!, scope: "all", runtime, profile, workspace, runtime_session_id: runtimeSessionId || null, token: `tok-${key}`, created_at: 1, last_active_at: 1, ws: HOME } });
const linkRow = (thread: number, session: string) => ({ r: "thread_sessions", row: { thread, session, connect: session.split(":")[0]!, joined_at: 1 } });
const entryRow = (id: number, thread: number, attachments: Array<{ path: string }>) => ({ r: "entries", row: { id, thread, n: id, ts: `${id}.1`, kind: "message", author_kind: "person", author: "p@x", text: "hi", attachments: JSON.stringify(attachments.map((a, i) => ({ name: `f${i}`, size: 10, ...a }))), at: 1 } });

function writeRestoreBundle(opts: { dataDir: string; origin?: string; gen?: string; headDataDir: string; headFiles: Record<string, number>; headTrFiles?: Record<string, number>; merge?: boolean; batchRecords: unknown[]; blobs: Record<string, Buffer | string> }) {
  const origin = opts.origin ?? ORIGIN, gen = opts.gen ?? "1a2b3c-0123abcd";
  const copyRoot = copyDir(opts.dataDir), genDir = join(copyRoot, gen);
  mkdirSync(join(genDir, "log"), { recursive: true });
  mkdirSync(join(copyRoot, "files"), { recursive: true });
  const zst = zstdCompressSync(Buffer.from([JSON.stringify({ v: 1, gen, from: 1, to: 1, made: NOW }), ...opts.batchRecords.map((r) => JSON.stringify(r))].join("\n") + "\n", "utf8"));
  const batchName = `0000000001-0000000001-${sha256(zst).slice(0, 8)}.ndjson.zst`;
  writeFileSync(join(genDir, "log", batchName), zst);
  writeFileSync(join(genDir, "head.json"), JSON.stringify({
    v: 1, origin, workspace: HOME, name: "test-origin", gen, to: 1, dataDir: opts.headDataDir, batches: [batchName], files: opts.headFiles, runs: [],
    ...(opts.headTrFiles !== undefined ? { transcriptFiles: opts.headTrFiles } : {}),
  }));
  for (const [k, v] of Object.entries(opts.blobs)) writeFileSync(join(copyRoot, "files", k), v);
  writeFileSync(readyFile(opts.dataDir), JSON.stringify({ origin, workspace: HOME, gen, name: "test-origin", from: "peer-1", ...(opts.merge ? { merge: true } : {}) }));
}

const makeEmptyDb = (d: string) => { const p = join(d, "stillfail.db"); Store.open(p, join(d, "archive")).close(); return p; };
const readOutcome = (d: string) => (existsSync(outcomeFile(d)) ? JSON.parse(readFileSync(outcomeFile(d), "utf8")) : null);
const makeHandover = (dataDir: string, store: Store) => new Handover({
  data: dataDir, reposDir: join(dataDir, "repos"), store, here: () => "b".repeat(64), home: () => HOME,
  ask: async () => ({ ok: true }), accounts: { here: () => "cc", present: () => true } as any,
  fibers: { now: () => NOW, sleep: async () => {}, after: () => () => {}, fork: () => ({ interrupt: async () => {} }) } as any,
  told: { tell: async () => {}, wait: async () => ({ ok: true }), answer: () => {}, settle: async () => {}, close: () => {} } as any,
  hold: () => () => {}, release: async () => {}, route: async () => {}, stopJobs: async () => [], startJobs: async () => {},
  isOpen: () => true, inWorkspace: () => true,
} as any);

// ===========================================================================
// 1. replica-carry security
// ===========================================================================

test("carry: rejects hash/list traversal, symlink & room escapes, widening, and empty allowedRooms", async (t) => {
  await forEachEngine(t, async (eng) => {
    const okData = "safe-bytes", okHash = sha256(okData);
    const fRec = (path: string, hash = okHash, size = okData.length) => ({ path, hash, size, mode: 0o644, mtimeMs: NOW });
    const cases: Array<{ name: string; setup: (fx: ReturnType<typeof makeCarryFx>) => { idx: string; auth?: PlaceAuth; secret?: string } }> = [
      { name: "malicious hash traversal", setup: (fx) => { const secret = join(fx.outsideDir, "secret.txt"); writeFileSync(secret, "SECRET"); return { secret, idx: writeCarryIndex(fx.fromDir, fx.oldData, { workspace: fx.wsOld, list: "a.jsonl" }, "a.jsonl", [fRec(join(fx.wsOld, "stolen.txt"), relative(fx.fromDir, secret), 6)]) }; } },
      { name: "s.list traversal", setup: (fx) => { const ext = join(fx.outsideDir, "evil.jsonl"); writeFileSync(ext, `${JSON.stringify(fRec(join(fx.wsOld, "x.txt")))}\n`); writeFileSync(join(fx.fromDir, okHash), okData); return { idx: writeCarryIndex(fx.fromDir, fx.oldData, { workspace: fx.wsOld, list: relative(fx.fromDir, ext) }, null, []) }; } },
      { name: "single-pass intermediate symlink", setup: (fx) => { mkdirSync(join(fx.roomNew, "workspace"), { recursive: true }); symlinkSync(fx.outsideDir, join(fx.roomNew, "workspace", "esc")); writeFileSync(join(fx.fromDir, okHash), okData); return { idx: writeCarryIndex(fx.fromDir, fx.oldData, { workspace: fx.wsOld, list: "a.jsonl" }, "a.jsonl", [fRec(join(fx.wsOld, "esc", "pwn.txt"))]) }; } },
      { name: "two-pass residual symlink", setup: (fx) => { writeFileSync(join(fx.fromDir, okHash), okData); return { idx: writeCarryIndex(fx.fromDir, fx.oldData, { workspace: fx.wsOld, list: "a.jsonl" }, "a.jsonl", [{ path: join(fx.wsOld, "esc"), link: fx.outsideDir }, fRec(join(fx.wsOld, "esc", "pwn.txt"))]) }; } },
      { name: "cross-room write", setup: (fx) => { writeFileSync(join(fx.fromDir, okHash), okData); return { idx: writeCarryIndex(fx.fromDir, fx.oldData, { workspace: fx.wsOld, list: "a.jsonl" }, "a.jsonl", [fRec(join(fx.oldData, "sessions", "chat", "victim", "workspace", "pwn.txt"))]) }; } },
      { name: "1-level s.room widening", setup: (fx) => { writeFileSync(join(fx.fromDir, okHash), okData); return { idx: writeCarryIndex(fx.fromDir, fx.oldData, { workspace: fx.wsOld, room: join(fx.oldData, "sessions", "chat"), list: "a.jsonl" }, "a.jsonl", [fRec(join(fx.wsOld, "a.txt"))]) }; } },
      { name: "3-level room + victim workspace mismatch", setup: (fx) => { writeFileSync(join(fx.fromDir, okHash), okData); return { idx: writeCarryIndex(fx.fromDir, fx.oldData, { workspace: join(fx.oldData, "sessions", "chat", "victim", "workspace"), room: join(fx.roomOld, "extra"), list: "a.jsonl" }, "a.jsonl", [fRec(join(fx.oldData, "sessions", "chat", "victim", "workspace", "a.txt"))]) }; } },
      { name: "empty allowedRooms fail-closed", setup: (fx) => { writeFileSync(join(fx.fromDir, okHash), okData); return { auth: { allowedRooms: {} }, idx: writeCarryIndex(fx.fromDir, fx.oldData, { workspace: fx.wsOld, list: "a.jsonl" }, "a.jsonl", [fRec(join(fx.wsOld, "a.txt"))]) }; } },
    ];
    for (const c of cases) {
      const fx = makeCarryFx("carry-rej-");
      const { idx, auth, secret } = c.setup(fx);
      await assert.rejects(() => placeSoon(fx.newData, idx, fx.fromDir, null, null, null, false, auth), `[${eng}] ${c.name}`);
      if (secret) assert.equal(readFileSync(secret, "utf8"), "SECRET");
      assert.equal(existsSync(join(fx.outsideDir, "pwn.txt")), false, `[${eng}] ${c.name} leaked outside`);
    }
  });
});

test("carry: mode masking, no CAS hardlink, harmless external symlink, JSONL logs, fast-path, and transcript layouts", async (t) => {
  await forEachEngine(t, async (eng) => {
    const fx = makeCarryFx("carry-ok-");
    const body = "hello-world";
    const h = sha256(body);
    writeFileSync(join(fx.fromDir, h), body);
    const tricky = "tab\tname.txt";
    const idx = writeCarryIndex(fx.fromDir, fx.oldData, { workspace: fx.wsOld, list: "s.jsonl" }, "s.jsonl", [
      { path: join(fx.wsOld, "suid.sh"), hash: h, size: body.length, mode: 0o4755, mtimeMs: NOW },
      { path: join(fx.wsOld, tricky), hash: h, size: body.length, mode: 0o644, mtimeMs: NOW },
      { path: join(fx.wsOld, "ext-link"), link: "/usr/bin/env" },
      { path: join(fx.oldData, "transcripts", "grok", "projA", "g1", "chat_history.jsonl"), hash: h, size: body.length, mode: 0o644, mtimeMs: NOW },
      { path: join(fx.oldData, "transcripts", "dsh", "projA", "d1", "session.v2.jsonl.zst"), hash: h, size: body.length, mode: 0o644, mtimeMs: NOW },
      { path: join(fx.oldData, "transcripts", "codex", "2026", "rollout-2026-11-30T12-00-00-cid1.jsonl"), hash: h, size: body.length, mode: 0o644, mtimeMs: NOW },
    ]);
    const made = join(fx.base, "made.txt");
    const placed = join(fx.base, "placed.txt");
    const auth: PlaceAuth = {
      allowedRooms: { "chat:room-a": fx.roomNew },
      allowedTranscripts: ["grok-id:g1", "dsh-id:d1", "codex-id:cid1"],
    };
    const r1 = await placeSoon(fx.newData, idx, fx.fromDir, made, null, placed, false, auth);
    assert.equal(r1.placed, 6, `[${eng}] placed 6`);
    const suid = join(fx.roomNew, "workspace", "suid.sh");
    assert.equal(statSync(suid).mode & 0o7777, 0o755, `[${eng}] setuid bit masked`);
    assert.notEqual(statSync(suid).ino, statSync(join(fx.fromDir, h)).ino, `[${eng}] never hardlinked to CAS blob`);
    assert.equal(readlinkSync(join(fx.roomNew, "workspace", "ext-link")), "/usr/bin/env", `[${eng}] harmless external symlink kept`);
    const madeRecs = readFileSync(made, "utf8").trim().split("\n").map((l) => JSON.parse(l).path);
    assert.ok(madeRecs.includes(join(fx.roomNew, "workspace", tricky)), `[${eng}] JSONL encodes tab filename`);

    // Fast-path keeps same (size, mtime), but replaces same-size different-mtime tampered file.
    const r2 = await placeSoon(fx.newData, idx, fx.fromDir, made, null, placed, false, auth);
    assert.equal(r2.kept, 6, `[${eng}] fast-path kept all 6`);
    writeFileSync(suid, "TAMPERED!!!"); // same length 11, different mtime
    const r3 = await placeSoon(fx.newData, idx, fx.fromDir, made, null, placed, false, auth);
    assert.equal(readFileSync(suid, "utf8"), body, `[${eng}] tampered same-size file replaced`);
    assert.equal(r3.placed, 1);

    // Reject cross-session transcript, prefix spoof, Codex suffix overlap, malformed DSH name; allow skipUnallowedTranscripts.
    const badTrs = [
      join(fx.oldData, "transcripts", "codex", "2026", "rollout-2026-11-30T12-00-00-other-cid1.jsonl"),
      join(fx.oldData, "transcripts", "dsh", "projA", "d1", "session.v2.evil.jsonl"),
      join(fx.oldData, "homes", "p1", "agy", ".gemini", "antigravity-cli", "conversations", "other.pb"),
    ];
    for (const bt of badTrs) {
      const idxBad = writeCarryIndex(fx.fromDir, fx.oldData, { workspace: fx.wsOld, list: "bad.jsonl" }, "bad.jsonl", [{ path: bt, hash: h, size: body.length, mode: 0o644, mtimeMs: NOW }]);
      await assert.rejects(() => placeSoon(fx.newData, idxBad, fx.fromDir, null, null, null, false, auth), `[${eng}] reject ${bt}`);
      const skipped = await placeSoon(fx.newData, idxBad, fx.fromDir, null, null, null, false, { ...auth, skipUnallowedTranscripts: true });
      assert.equal(skipped.placed, 0, `[${eng}] skipUnallowedTranscripts skips ${bt}`);
    }
  });
});

// ===========================================================================
// 2. replica-restore security
// ===========================================================================

test("restore: attachment confinement, hash/partialHead checks, stripping, merge isolation, AGY annotations, and auth_v=2", async (t) => {
  await forEachEngine(t, async (eng) => {
    const oldData = "/old/data";
    const ok = Buffer.from("good-attachment");
    const okH = sha256(ok);
    const badH = sha256("expected-other");
    const roomA = join(oldData, "sessions", "chat", "a");
    const roomB = join(oldData, "sessions", "chat", "b");

    // 2a. Hard rejections: outside path, non-uploads inside room, bad/unlisted batch hash, intermediate symlink.
    const baseRecs = (p: string, h = okH) => [threadRow(1), sessionRow("chat:a", join(roomA, "workspace")), linkRow(1, "chat:a"), entryRow(1, 1, [{ path: p }]), { file: h, size: ok.length, path: p }];
    const hardCases: Array<{ name: string; setup?: (d: string) => void; headFiles: Record<string, number>; records: unknown[] }> = [
      { name: "absolute outside dataDir", headFiles: { [okH]: ok.length }, records: baseRecs("/etc/passwd") },
      { name: "non-uploads inside room (.claude/settings.json)", headFiles: { [okH]: ok.length }, records: baseRecs(join(roomA, "workspace", ".claude", "settings.json")) },
      { name: "malicious batch file hash", headFiles: { [okH]: ok.length }, records: baseRecs(join(roomA, "workspace", "uploads", "a.txt"), "../evil") },
      { name: "unlisted batch file hash", headFiles: {}, records: baseRecs(join(roomA, "workspace", "uploads", "a.txt")) },
      {
        name: "intermediate symlink in uploads",
        setup: (d) => { const ext = join(d, "..", "ext-up"); mkdirSync(ext, { recursive: true }); mkdirSync(join(d, "sessions", "chat", "a", "workspace"), { recursive: true }); symlinkSync(ext, join(d, "sessions", "chat", "a", "workspace", "uploads")); },
        headFiles: { [okH]: ok.length },
        records: baseRecs(join(roomA, "workspace", "uploads", "a.txt")),
      },
    ];
    for (const c of hardCases) {
      const base = tempDir("rst-hard-"), d = join(base, "data");
      mkdirSync(d, { recursive: true });
      const db = makeEmptyDb(d);
      c.setup?.(d);
      writeRestoreBundle({ dataDir: d, headDataDir: oldData, headFiles: c.headFiles, batchRecords: c.records, blobs: { [okH]: ok } });
      await takeBackSoon(d, db, NOW);
      const out = readOutcome(d);
      assert.ok(out?.error !== null && out?.error !== undefined, `[${eng}] ${c.name} must fail: ${JSON.stringify(out)}`);
    }

    // 2b. Graceful fault tolerance & stripping: tampered blob, cross-room, empty allowed_rooms, legacy uploads, host secret, conflict, partialHead, AGY annotations.
    {
      const base = tempDir("rst-soft-"), d = join(base, "data");
      mkdirSync(d, { recursive: true });
      const db = makeEmptyDb(d);
      const conflictPath = join(d, "sessions", "chat", "a", "workspace", "uploads", "conflict.txt");
      mkdirSync(dirname(conflictPath), { recursive: true });
      writeFileSync(conflictPath, "local-conflict");
      const agyZst = zstdCompressSync(Buffer.from("ann-pbtxt")), agyChunk = sha256(agyZst), omittedChunk = sha256("omitted-chunk");
      const hostSecret = join(base, "host-secret.txt");
      writeFileSync(hostSecret, "HOST-SECRET");
      const upA = (n: string) => join(roomA, "workspace", "uploads", n);
      writeRestoreBundle({
        dataDir: d, headDataDir: oldData, headFiles: { [okH]: ok.length, [badH]: 7 }, headTrFiles: { [agyChunk]: agyZst.length },
        batchRecords: [
          threadRow(1), sessionRow("chat:a", join(roomB, "workspace"), "agy", "conv1", "p1"), linkRow(1, "chat:a"),
          entryRow(1, 1, [{ path: upA("good.txt") }, { path: upA("tampered.txt") }, { path: upA("conflict.txt") }, { path: join(roomB, "workspace", "uploads", "cross.txt") }, { path: join(oldData, "uploads", "legacy.txt") }, { path: hostSecret }]),
          threadRow(2), entryRow(2, 2, [{ path: upA("orphan.txt") }]),
          { file: okH, size: ok.length, path: upA("good.txt") }, { file: badH, size: 7, path: upA("tampered.txt") },
          { file: okH, size: ok.length, path: upA("conflict.txt") }, { file: okH, size: ok.length, path: join(roomB, "workspace", "uploads", "cross.txt") },
          { file: okH, size: ok.length, path: join(oldData, "uploads", "legacy.txt") }, { file: okH, size: ok.length, path: upA("orphan.txt") },
          { tr: join(oldData, "homes", "p1", "agy", ".gemini", "antigravity-cli", "annotations", "conv1.pbtxt"), mode: 0o644, chunks: [agyChunk] },
          { tr: join(oldData, "transcripts", "agy", "conv1.jsonl"), mode: 0o644, chunks: [omittedChunk] },
          { tr: join(oldData, "transcripts", "agy", "unowned.jsonl"), mode: 0o644, chunks: [agyChunk] },
        ],
        blobs: { [okH]: ok, [badH]: Buffer.from("TAMPER!"), [agyChunk]: agyZst },
      });
      await takeBackSoon(d, db, NOW);
      const out = readOutcome(d);
      assert.equal(out?.error, null, `[${eng}] soft restore ok: ${JSON.stringify(out)}`);
      assert.equal(readFileSync(join(d, "sessions", "chat", "a", "workspace", "uploads", "good.txt"), "utf8"), "good-attachment");
      assert.equal(readFileSync(conflictPath, "utf8"), "local-conflict", `[${eng}] conflict preserved`);
      assert.equal(existsSync(join(d, "sessions", "chat", "b", "workspace", "uploads", "cross.txt")), false, `[${eng}] cross-room blocked`);
      assert.equal(existsSync(join(d, "sessions", "chat", "a", "workspace", "uploads", "orphan.txt")), false, `[${eng}] empty allowed_rooms blocked`);
      assert.equal(readFileSync(join(d, "homes", "p1", "agy", ".gemini", "antigravity-cli", "annotations", "conv1.pbtxt"), "utf8"), "ann-pbtxt");
      assert.equal(existsSync(join(d, "transcripts", "agy", "unowned.jsonl")), false, `[${eng}] unbound transcript blocked`);
      const s = new DatabaseSync(db);
      const att1 = String((s.prepare("SELECT attachments FROM entries WHERE thread = 1 AND n = 1").get() as any).attachments);
      s.close();
      assert.ok(!att1.includes(hostSecret) && !att1.includes("cross.txt") && !att1.includes("legacy.txt"), `[${eng}] untrusted paths stripped`);
      assert.ok(out.missing >= 5, `[${eng}] missing counted (${out.missing})`);
    }

    // 2c. merge:true isolation + existing runtime_session_id protection + legacy auth_v upgrade replay gate.
    {
      const base = tempDir("rst-merge-");
      const d = join(base, "data");
      mkdirSync(d, { recursive: true });
      const db = makeEmptyDb(d);
      const st = Store.open(db, join(d, "archive"));
      const extLocal = join(base, "local-ext.txt");
      writeFileSync(extLocal, "local-keep");
      st.insertSession({ key: "chat:local", connect: "chat", runtime: "agy", profile: "p1", workspace: join(d, "sessions", "chat", "local", "workspace"), token: "tok-local", createdAt: NOW, lastActiveAt: NOW, ws: HOME });
      st.setRuntimeSessionId("chat:local", "OwnedID");
      const lt = st.openThread("chat", "CHAT", "10.0", "local", "u").id;
      st.joinThread(lt, "chat:local", "chat");
      st.insertMessage({ thread: lt, ts: "10.0", authorKind: "person", author: "u", text: "keep", attachments: [{ name: "local-ext.txt", path: extLocal, size: 10 }] });
      st.close();
      const trZst = zstdCompressSync(Buffer.from("stolen-tr"));
      const trH = sha256(trZst);
      writeRestoreBundle({
        dataDir: d, headDataDir: oldData, merge: true,
        headFiles: { [okH]: ok.length }, headTrFiles: { [trH]: trZst.length },
        batchRecords: [
          threadRow(11),
          sessionRow("chat:imp", join(oldData, "sessions", "chat", "imp", "workspace"), "agy", "ownedid"), // case-insensitive collision!
          linkRow(11, "chat:imp"),
          entryRow(10, 10, [{ path: join(oldData, "sessions", "chat", "local", "workspace", "uploads", "dup.txt") }]), // duplicate local rowid
          { file: okH, size: ok.length, path: join(oldData, "sessions", "chat", "local", "workspace", "uploads", "dup.txt") },
          { tr: join(oldData, "transcripts", "agy", "ownedid.jsonl"), mode: 0o644, chunks: [trH] },
        ],
        blobs: { [okH]: ok, [trH]: trZst },
      });
      await takeBackSoon(d, db, NOW);
      assert.equal(readOutcome(d)?.error, null);
      assert.equal(existsSync(join(d, "transcripts", "agy", "ownedid.jsonl")), false, `[${eng}] merge blocked existing runtime_session_id`);
      assert.equal(existsSync(join(d, "sessions", "chat", "local", "workspace", "uploads", "dup.txt")), false, `[${eng}] merge did not backfill duplicate local message`);
      const s2 = new DatabaseSync(db);
      assert.ok(String((s2.prepare("SELECT attachments FROM entries WHERE thread = ? AND n = 1").get(lt) as any).attachments).includes(extLocal), `[${eng}] local external attachment untouched`);

      // Legacy pending restore without auth_v=2 must be re-filtered before placement.
      s2.exec(`CREATE TABLE IF NOT EXISTS replica_restore_files (path TEXT PRIMARY KEY, hash TEXT NOT NULL) WITHOUT ROWID;
               INSERT OR REPLACE INTO replica_restore_files VALUES ('${join(d, "sessions", "chat", "unowned", "workspace", "uploads", "x.txt")}', '${okH}');`);
      s2.close();
      writeRestoreBundle({ dataDir: d, headDataDir: oldData, merge: true, headFiles: { [okH]: ok.length }, batchRecords: [], blobs: { [okH]: ok } });
      await takeBackSoon(d, db, NOW);
      assert.equal(existsSync(join(d, "sessions", "chat", "unowned", "workspace", "uploads", "x.txt")), false, `[${eng}] legacy auth_v replay blocked unowned room`);
    }
  });
});

test("restore: managed uploads require the imported thread's external session", async (t) => {
  await forEachEngine(t, async () => {
    const base = tempDir("restore-managed-");
    const data = join(base, "new-data");
    const oldData = join(base, "old-data");
    const external = join(base, "external-repo");
    mkdirSync(data);
    mkdirSync(external);
    const db = makeEmptyDb(data);
    const store = Store.open(db);
    const localKey = "chat:local-external";
    store.insertSession({ key: localKey, connect: "chat", runtime: "claude", profile: "p1", workspace: external, token: "local-token", createdAt: 1, lastActiveAt: 1, ws: HOME });
    store.close();

    const current = "chat:imported-external";
    const other = "chat:other-external";
    const internal = "chat:internal";
    const pathFor = (key: string, name: string) => join(oldData, "session-uploads", sessionUploadTag(key), name);
    const valid = pathFor(current, join("0123456789ab", "allowed.txt"));
    const rejected = [
      join(oldData, "session-uploads", "0".repeat(24), "forged.txt"),
      pathFor(other, "other-thread.txt"),
      pathFor(localKey, "existing-session.txt"),
      pathFor(internal, "internal-session.txt"),
      pathFor(current, join("not-station", "nested.txt")),
      join(external, "uploads", "external-repo.txt"),
    ];
    const unbound = pathFor(current, "unbound.txt");
    const contents = "attachment contents";
    const hash = sha256(contents);
    writeRestoreBundle({
      dataDir: data, headDataDir: oldData, merge: true, headFiles: { [hash]: contents.length }, blobs: { [hash]: contents },
      batchRecords: [
        threadRow(1), threadRow(2), threadRow(3),
        sessionRow(current, external), sessionRow(other, external), sessionRow(localKey, external),
        sessionRow(internal, join(oldData, "sessions", "chat", "internal", "workspace")),
        linkRow(1, current), linkRow(1, localKey), linkRow(1, internal), linkRow(2, other),
        entryRow(1, 1, [valid, ...rejected].map((path) => ({ path }))), entryRow(3, 3, [{ path: unbound }]),
        ...[valid, ...rejected, unbound].map((path) => ({ file: hash, size: contents.length, path })),
      ],
    });
    await takeBackSoon(data, db, NOW);
    const outcome = readOutcome(data);
    assert.equal(outcome.error, null);
    assert.equal(outcome.files, 1);
    assert.equal(outcome.missing, rejected.length + 1);
    const dest = join(data, relative(oldData, valid));
    assert.equal(readFileSync(dest, "utf8"), contents);
    for (const path of [...rejected, unbound]) assert.equal(existsSync(join(data, relative(oldData, path))), false, path);
    assert.equal(existsSync(join(external, "uploads")), false);
    const restored = new DatabaseSync(db, { readOnly: true });
    try {
      const rows = restored.prepare("SELECT attachments FROM entries ORDER BY n").all() as { attachments: string }[];
      const paths = rows.flatMap((r) => (JSON.parse(r.attachments) as { path: string }[]).map((a) => a.path));
      assert.deepEqual(paths, [dest, ...Array<string>(rejected.length + 1).fill("")]);
    } finally {
      restored.close();
    }
  });
});

test("restore: pending managed uploads survive restart with thread authorization", async (t) => {
  await forEachEngine(t, async () => {
    for (const mode of ["authorized-merge", "legacy-empty", "legacy-merge"]) {
      const base = tempDir("replay-managed-");
      const data = join(base, "new-data");
      const oldData = join(base, "old-data");
      const external = join(base, "external-repo");
      mkdirSync(data);
      mkdirSync(external);
      const db = makeEmptyDb(data);
      const key = "chat:external";
      const merge = mode !== "legacy-empty";
      if (merge) {
        const store = Store.open(db);
        store.openThread("ember", "local", "local-thread", "Local", "lin@example.com");
        store.close();
      }
      const dir = join("session-uploads", sessionUploadTag(key));
      const dest = join(data, dir, "allowed.txt");
      const src = join(oldData, dir, "allowed.txt");
      const missingOwner = join(data, dir, "unbound.txt");
      mkdirSync(join(data, "session-uploads"));
      symlinkSync(external, dirname(dest), "dir");
      const contents = "managed upload";
      const hash = sha256(contents);
      writeRestoreBundle({
        dataDir: data, headDataDir: oldData, merge, headFiles: { [hash]: contents.length }, blobs: { [hash]: contents },
        batchRecords: [threadRow(1), threadRow(2), sessionRow(key, external), linkRow(1, key),
          entryRow(1, 1, [{ path: src }]), entryRow(2, 2, [{ path: join(oldData, dir, "unbound.txt") }]),
          { file: hash, size: contents.length, path: src }],
      });
      await takeBackSoon(data, db, NOW);
      assert.equal(readOutcome(data).pending, true, mode);
      assert.equal(existsSync(join(external, "allowed.txt")), false, mode);
      rmSync(dirname(dest));
      if (mode !== "authorized-merge") {
        // Recreate a file list from before restore checked the thread that named each path.
        const pending = new DatabaseSync(db);
        try {
          pending.exec("DROP TABLE replica_restore_meta");
          pending.prepare("UPDATE entries SET attachments = ? WHERE n = 2").run(JSON.stringify([{ path: missingOwner }]));
          pending.prepare("INSERT INTO replica_restore_files VALUES (?, ?)").run(missingOwner, hash);
        } finally {
          pending.close();
        }
      }
      await takeBackSoon(data, db, NOW + 1);
      const outcome = readOutcome(data);
      const placed = mode === "legacy-merge" ? 0 : 1;
      assert.equal(outcome.error, null, mode);
      assert.equal(outcome.files, placed, mode);
      assert.equal(outcome.missing, mode === "authorized-merge" ? 0 : 2 - placed, mode);
      assert.equal(existsSync(missingOwner), false, mode);
      if (placed === 1) assert.equal(readFileSync(dest, "utf8"), contents, mode);
      else assert.equal(existsSync(dest), false, mode);
    }
  });
});

// ===========================================================================
// 3. replica-export security
// ===========================================================================

test("export: blocks final/intermediate symlinks & cross-room uploads symlink, preserves external workspace & cross-disk uploads symlink", async (t) => {
  await forEachEngine(t, async (eng) => {
    const base = tempDir("exp-sec-");
    const dataDir = join(base, "data");
    mkdirSync(dataDir, { recursive: true });
    const secret = join(base, "secret.txt");
    writeFileSync(secret, "TOP-SECRET");
    const extWs = join(base, "ext-ws"), extDisk = join(base, "ext-disk-uploads");
    const victimUp = join(dataDir, "sessions", "chat", "chat:victim", "workspace", "uploads");
    for (const d of [extWs, extDisk, victimUp]) mkdirSync(d, { recursive: true });
    writeFileSync(join(extWs, "legit.txt"), "EXT-OK");
    writeFileSync(join(extDisk, "xfile.txt"), "XDISK-OK");
    symlinkSync(secret, join(extDisk, "xfile-sym.txt"));
    writeFileSync(join(victimUp, "v.txt"), "VICTIM");

    const { db, store } = station(dataDir);
    const t1 = chat(store, dataDir, "chat:sym", null, 1);
    const ws1 = join(dataDir, "sessions", "chat", "chat:sym", "workspace");
    mkdirSync(ws1, { recursive: true });
    symlinkSync(secret, join(ws1, "sym.txt"));
    symlinkSync(base, join(ws1, "symdir"));
    symlinkSync(extDisk, join(ws1, "uploads")); // valid cross-disk uploads symlink
    const addAtt = (thread: number, ts: string, paths: string[]) => store.insertMessage({
      thread, ts, authorKind: "person", author: "p@x", text: "att",
      attachments: paths.map((p, i) => ({ name: `f${i}`, path: p, size: 10 })),
    });
    addAtt(t1, "t1.1", [join(ws1, "sym.txt"), join(ws1, "symdir", "secret.txt"), join(ws1, "uploads", "xfile.txt"), join(ws1, "uploads", "xfile-sym.txt")]);

    const t2 = chat(store, dataDir, "chat:xroom", null, 1);
    const ws2 = join(dataDir, "sessions", "chat", "chat:xroom", "workspace");
    mkdirSync(ws2, { recursive: true });
    symlinkSync(victimUp, join(ws2, "uploads")); // malicious cross-room uploads symlink
    addAtt(t2, "t2.1", [join(ws2, "uploads", "v.txt")]);

    store.insertSession({ key: "chat:ext", connect: "chat", runtime: "claude", profile: "cc", workspace: extWs, token: "t-ext", createdAt: 1, lastActiveAt: 1, ws: null });
    const t3 = store.openThread("ember", "C", "ts-ext", "Ext", "p@x").id;
    store.joinThread(t3, "chat:ext", "chat");
    addAtt(t3, "t3.1", [join(extWs, "legit.txt")]);
    store.close();

    const runner = new ProgramRunner({ db, replica: join(dataDir, "replica"), dataDir, origin: ORIGIN });
    try {
      await runner.places({ home: HOME, workspaces: [{ workspace: HOME, name: "laptop" }] });
      const res = await runner.pass(nothingTold());
      const head = res.heads[HOME]!;
      assert.equal(sha256("TOP-SECRET") in head.files, false, `[${eng}] secret not exported`);
      assert.equal(sha256("VICTIM") in head.files, false, `[${eng}] cross-room uploads symlink blocked`);
      assert.equal(sha256("EXT-OK") in head.files, true, `[${eng}] external workspace attachment preserved`);
      assert.equal(sha256("XDISK-OK") in head.files, true, `[${eng}] cross-disk uploads symlink preserved`);
    } finally {
      await runner.close();
    }
  });
});

// ===========================================================================
// 4. Node Copies, Verified Send, rebuildGits, mergeAgentHome, Handover
// ===========================================================================

test("Node Copies peer restore + openVerifiedFile + level() enforce SHA-256, O_NOFOLLOW, and head/batch binding", async () => {
  const base = tempDir("node-sec-");
  const good = Buffer.from("good-file"), goodH = sha256(good), badH = sha256("expected");

  const srcDir = join(base, "src");
  mkdirSync(srcDir, { recursive: true });
  const goodPath = join(srcDir, "good"), badPath = join(srcDir, "bad"), symPath = join(srcDir, "sym");
  writeFileSync(goodPath, good);
  writeFileSync(badPath, "tampered");
  symlinkSync(goodPath, symPath);
  await assert.rejects(() => openVerifiedFile(symPath, goodH));
  await assert.rejects(() => openVerifiedFile(badPath, badH), /sha256 changed/i);

  const dstPlace = new FolderPlace(join(base, "dst-place"));
  const peer = new PeerPlace("p1", async (_s: string, req: any) => {
    if (req.method === "replica.held") return withBytes({}, oneBytes(Buffer.from(JSON.stringify({ gens: [], files: [] }))));
    if (req.method === "replica.put" && req.kind === "file") { for await (const _ of req[Symbol.asyncIterator]?.() ?? []) {} }
    return { ok: true };
  });
  await assert.rejects(() => peer.putFile(HOME, ORIGIN, goodH, symPath));
  const gen = "100-aaaaaaaa";
  const bBytes = zstdCompressSync(Buffer.from(`${JSON.stringify({ v: 1, gen, from: 1, to: 1, made: NOW })}\n`));
  const bName = `0000000001-0000000001-${sha256(bBytes).slice(0, 8)}.ndjson.zst`;
  const validHead = { v: 1 as const, origin: ORIGIN, workspace: HOME, name: "o", gen, to: 1, made: NOW, chats: 1, messages: 1, bytes: good.length, dataDir: srcDir, batches: [bName], files: { [goodH]: good.length, [badH]: 8 }, runs: [] };
  const lvl = await level(dstPlace, HOME, {
    head: validHead,
    batch: async () => bBytes,
    sources: async (hs: string[]) => new Map(hs.map((h) => [h, h === goodH ? goodPath : badPath])),
  });
  assert.equal("missing" in lvl ? lvl.missing : -1, 1);
  assert.ok(existsSync(join(dstPlace.dir(HOME, ORIGIN), "files", goodH)));

  const makeCopies = (heldObj: any, readFn: (gen: string | null, name: string) => Buffer) => {
    const d = tempDir("copies-");
    return {
      d,
      c: new Copies({
        data: d, here: () => "b".repeat(64),
        ask: async (_p: string, req: any) => {
          if (req.method === "replica.held") return withBytes({}, oneBytes(Buffer.from(JSON.stringify(heldObj))));
          if (req.method === "replica.get") return withBytes({}, oneBytes(readFn(req.gen ?? null, req.name)));
          return { ok: true };
        },
        peers: () => [], roster: () => [], home: () => HOME, restart: async () => null, backup: () => ({ mode: "auto", stations: [], acceptOthers: true, s3: [] }), changed: () => {},
        fibers: { now: () => NOW, sleep: async () => {}, after: () => () => {}, fork: () => ({ interrupt: async () => {} }) } as any,
      } as any),
    };
  };
  const restoreOpts = { merge: true as const, connects: {}, ws: HOME };
  const cBadPref = makeCopies({ gens: [{ gen, batches: [bName], head: validHead }], files: [goodH] }, () => Buffer.from("wrong-batch"));
  await assert.rejects(() => cBadPref.c.restore(HOME, ORIGIN, gen, { station: "p1" }, restoreOpts), /prefix mismatch/i);
  const cBadBind = makeCopies({ gens: [{ gen, batches: [bName], head: { ...validHead, workspace: "other-ws" } }], files: [] }, () => bBytes);
  await assert.rejects(() => cBadBind.c.restore(HOME, ORIGIN, gen, { station: "p1" }, restoreOpts));
  const cMix = makeCopies({ gens: [{ gen, batches: [bName], head: validHead }], files: [goodH, badH] }, (g, n) => (g !== null ? bBytes : n === goodH ? good : Buffer.from("BAD")));
  await cMix.c.restore(HOME, ORIGIN, gen, { station: "p1" }, restoreOpts);
  assert.ok(existsSync(join(copyDir(cMix.d), "files", goodH)));
  assert.equal(existsSync(join(copyDir(cMix.d), "files", badH)), false);
});

test("rebuildGits + mergeAgentHome block traversal, symlink fallback hijack, and hash mismatch", async () => {
  const base = tempDir("git-agent-");
  const dataDir = join(base, "data");
  const fromDir = join(base, "from");
  const ext = join(base, "ext-secret.txt");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(fromDir, { recursive: true });
  writeFileSync(ext, "SECRET");

  // rebuildGits: traversal bundle & pre-existing symlink at <dir>.carried.bundle
  const room = join(dataDir, "sessions", "chat", "a");
  const ws = join(room, "workspace");
  mkdirSync(ws, { recursive: true });
  const bHash = sha256("bundle");
  writeFileSync(join(fromDir, bHash), "bundle");
  symlinkSync(ext, `${join(ws, "repo")}.carried.bundle`);
  const gRes = await rebuildGits(
    dataDir, join(dataDir, "repos"),
    { dataDir, gits: [
      { dir: join(ws, "repo"), remote: "https://example.com/r.git", head: "a".repeat(40), branch: null, bundle: bHash },
      { dir: join(ws, "evil"), remote: "https://example.com/r.git", head: "a".repeat(40), branch: "-bad", bundle: "../ext-secret.txt" },
    ] },
    fromDir, async () => { throw new Error("git fail"); }, { allowedRooms: [room] },
  );
  assert.equal(gRes.failed, 2);
  assert.equal(readFileSync(ext, "utf8"), "SECRET");

  // mergeAgentHome: traversal list & tampered blob rejected
  const toHome = join(base, "agent-home");
  mkdirSync(toHome, { recursive: true });
  await assert.rejects(() => mergeAgentHome(toHome, { dir: "/old/agent", list: "../ext-secret.txt" } as any, ext, fromDir, { origin: ORIGIN, name: "o", at: NOW }));
  const badH = sha256("expected-mem");
  writeFileSync(join(fromDir, badH), "TAMPERED");
  const listP = join(fromDir, "agent.jsonl");
  writeFileSync(listP, `${JSON.stringify({ path: "/old/agent/MEMORY.md", hash: badH, size: 8, mode: 0o644, mtimeMs: NOW })}\n`);
  const mRes = await mergeAgentHome(toHome, { dir: "/old/agent", list: "agent.jsonl" } as any, listP, fromDir, { origin: ORIGIN, name: "o", at: NOW });
  assert.equal(mRes.memory, "none");
});

test("Handover: Slack room key, allowedTranscripts + runtimeIdOwnedByOther, and idempotent #dropIn rollback", async () => {
  const base = tempDir("ho-sec-");
  const dataDir = join(base, "data");
  mkdirSync(dataDir, { recursive: true });
  const store = Store.open(join(dataDir, "stillfail.db"), join(dataDir, "archive"));
  let handover: Handover | undefined;
  try {
    // Seed an existing local session owning runtime_session_id `ownedsid` (case-insensitive check).
    store.insertSession({ key: "chat:victim", connect: "chat", runtime: "agy", profile: "p1", workspace: join(dataDir, "sessions", "chat", "victim", "workspace"), token: "tok-v", createdAt: NOW, lastActiveAt: NOW, ws: HOME });
    store.setRuntimeSessionId("chat:victim", "ownedsid");
    assert.equal(store.runtimeIdOwnedByOther("OWNEDSID", new Set(["cl:C1:1001.000100"])), true);

    handover = makeHandover(dataDir, store);
    const answer = handover.answers(() => true);
    const id = "ho-slack-1";
    const key = "cl:C1:1001.000100";
    const oldData = "/old/data";
    const oldRoom = join(oldData, "sessions", "cl", "C1-1001-000100");
    const oldWs = join(oldRoom, "workspace");
    await answer(ORIGIN, {
      method: "handover.begin", workspace: HOME, origin: ORIGIN, id, keys: [key], ws: HOME, dataDir: oldData,
      accounts: {}, nowhere: [], machines: {}, connects: {}, described: [], stoppedFor: null, bindings: {},
      runtimeSessions: [{ key, runtime: "agy", id: "ownedsid", profile: "p1" }, { key, runtime: "agy", id: "ok-tr", profile: "p1" }],
    }, HOME);

    const payload = "slack-file";
    const fH = sha256(payload);
    const putBlob = (name: string, buf: Buffer) => answer(ORIGIN, withBytes({ method: "handover.put", workspace: HOME, origin: ORIGIN, id, name }, oneBytes(buf)), HOME);
    await putBlob(fH, Buffer.from(payload));

    // Pre-existing file at target so handover puts it aside for rollback testing.
    const dstFile = join(dataDir, "sessions", "cl", "C1-1001-000100", "workspace", "notes.txt");
    mkdirSync(dirname(dstFile), { recursive: true });
    writeFileSync(dstFile, "ORIGINAL");

    const putCarry = async (lines: unknown[]) => {
      const listTxt = lines.map((x) => JSON.stringify(x)).join("\n") + "\n", lH = sha256(listTxt);
      const idxBuf = Buffer.from(JSON.stringify({ v: 2, dataDir: oldData, sessions: [{ key, workspace: oldWs, room: oldRoom, list: lH, files: lines.length, bytes: payload.length * lines.length, at: lH }], gits: [], skipped: [], jobs: [], bundles: {}, files: lines.length, bytes: payload.length * lines.length }));
      const iH = sha256(idxBuf);
      await putBlob(lH, Buffer.from(listTxt));
      await putBlob(iH, idxBuf);
      return iH;
    };
    const badIH = await putCarry([{ path: join(oldData, "transcripts", "agy", "ownedsid.jsonl"), hash: fH, size: payload.length, mode: 0o644, mtimeMs: NOW }]);
    await assert.rejects(() => answer(ORIGIN, { method: "handover.place", workspace: HOME, origin: ORIGIN, id, carry: badIH }, HOME));
    const okIH = await putCarry([
      { path: join(oldWs, "notes.txt"), hash: fH, size: payload.length, mode: 0o644, mtimeMs: NOW },
      { path: join(oldData, "transcripts", "agy", "ok-tr.jsonl"), hash: fH, size: payload.length, mode: 0o644, mtimeMs: NOW },
    ]);
    const placed = await answer(ORIGIN, { method: "handover.place", workspace: HOME, origin: ORIGIN, id, carry: okIH }, HOME);
    assert.equal(placed?.ok, true);
    assert.equal(readFileSync(dstFile, "utf8"), payload);

    // Corrupt made.txt blocks drop without mutating state (leaves staged originals & logs intact); fixing log lets drop restore ORIGINAL cleanly.
    const hoIn = join(dataDir, "replica", "handover", "in", id);
    const madePath = join(hoIn, "made.txt");
    const savedMade = readFileSync(madePath, "utf8");
    writeFileSync(madePath, "not-json\n");
    await answer(ORIGIN, { method: "handover.drop", workspace: HOME, origin: ORIGIN, id }, HOME);
    await handover.settle();
    assert.equal(readFileSync(dstFile, "utf8"), payload, "corrupt made.txt must not mutate placed files");
    assert.ok(existsSync(join(hoIn, "aside", "list.txt")), "corrupt made.txt must preserve aside log");
    writeFileSync(madePath, savedMade);

    // Simulate chmod 0555 on parent dir to force rename failure, verify staged original preserved, then retry succeeds.
    if (process.getuid?.() !== 0) {
      chmodSync(dirname(dstFile), 0o555);
      try {
        await answer(ORIGIN, { method: "handover.drop", workspace: HOME, origin: ORIGIN, id }, HOME);
        await handover.settle();
      } finally {
        chmodSync(dirname(dstFile), 0o755);
      }
      assert.ok(existsSync(join(hoIn, "aside", "list.txt")), "failed rename must preserve aside log for retry");
    }
    const dropped = await answer(ORIGIN, { method: "handover.drop", workspace: HOME, origin: ORIGIN, id }, HOME);
    await handover.settle();
    assert.equal(dropped?.ok, true);
    assert.equal(readFileSync(dstFile, "utf8"), "ORIGINAL");
    assert.equal(existsSync(join(dataDir, "transcripts", "agy", "ok-tr.jsonl")), false);
  } finally {
    await handover?.close();
    store.close();
  }
});

test("carry rejects workspace/uploads symlink; restore publish_excl preserves local conflict", async (t) => {
  await forEachEngine(t, async (engine) => {
    const fx = makeCarryFx(`s1-p1-${engine}-`);
    const hostSecretDir = join(fx.outsideDir, "host-ssh");
    mkdirSync(hostSecretDir, { recursive: true });
    writeFileSync(join(hostSecretDir, "id_rsa"), "PRIVATE-KEY");

    // Opus P1-3 / P1-A: carried symlink at <room>/workspace/uploads or <room>/uploads (case-insensitive) must be rejected
    for (const badLinkPath of [join(fx.wsOld, "uploads"), join(fx.wsOld, "UPLOADS"), join(fx.roomOld, "Uploads")]) {
      const idxPath = writeCarryIndex(fx.fromDir, fx.oldData, { workspace: fx.wsOld, room: fx.roomOld, list: "up.jsonl" }, "up.jsonl", [{ path: badLinkPath, link: hostSecretDir }]);
      await assert.rejects(
        () => placeSoon(fx.newData, idxPath, fx.fromDir, null, null, null, true, { allowedRooms: { "chat:room-a": fx.roomNew } }),
        /uploads/i,
        `[${engine}] carry must reject symlink at ${badLinkPath}`,
      );
    }

    // Astra P1-3: pre-written aside/list.txt intent without staged aside/<slot> (crash before rename) must REUSE that slot, never delete original or orphan the intent
    const asideDir = join(fx.base, "aside-crash");
    mkdirSync(asideDir, { recursive: true });
    const origDest = join(fx.roomNew, "workspace", "keep.txt");
    mkdirSync(dirname(origDest), { recursive: true });
    writeFileSync(origDest, "KEEP-ORIGINAL");
    writeFileSync(join(asideDir, "list.txt"), `${JSON.stringify({ path: origDest, name: "missing-slot-1234" })}\n`);
    const repPayload = "REPLACED-NEW";
    const repH = sha256(repPayload);
    writeFileSync(join(fx.fromDir, repH), repPayload);
    const idxCrash = writeCarryIndex(fx.fromDir, fx.oldData, { workspace: fx.wsOld, room: fx.roomOld, list: "cr.jsonl" }, "cr.jsonl", [
      { path: join(fx.wsOld, "keep.txt"), hash: repH, size: repPayload.length, mode: 0o644, mtimeMs: NOW },
    ]);
    await placeSoon(fx.newData, idxCrash, fx.fromDir, null, asideDir, null, true, { allowedRooms: { "chat:room-a": fx.roomNew } });
    const asideLines = readFileSync(join(asideDir, "list.txt"), "utf8").trim().split("\n");
    assert.equal(asideLines.length, 1, `[${engine}] retry must reuse pending slot without appending duplicate intent`);
    assert.equal(readFileSync(join(asideDir, "missing-slot-1234"), "utf8"), "KEEP-ORIGINAL", `[${engine}] reused slot must hold original content`);

    // Astra P1-5: restore publish_excl never overwrites existing conflicting file & counts mismatch as missing
    const rData = join(fx.base, "rdata");
    mkdirSync(rData, { recursive: true });
    const dbPath = join(rData, "stillfail.db");
    const st = Store.open(dbPath, join(rData, "archive"));
    st.close();
    const localAtt = join(rData, "sessions", "chat", "room-a", "workspace", "uploads", "doc.txt");
    mkdirSync(dirname(localAtt), { recursive: true });
    writeFileSync(localAtt, "LOCAL-CONFLICT");
    const restoredContent = "RESTORED-NEW";
    const restoredH = sha256(restoredContent);
    const oldAtt = join(fx.wsOld, "uploads", "doc.txt");
    writeRestoreBundle({
      dataDir: rData, headDataDir: fx.oldData, headFiles: { [restoredH]: restoredContent.length }, merge: true,
      batchRecords: [
        threadRow(1), sessionRow("chat:room-a", fx.wsOld), linkRow(1, "chat:room-a"),
        entryRow(1, 1, [{ path: oldAtt }]),
        { file: restoredH, size: restoredContent.length, path: oldAtt },
      ],
      blobs: { [restoredH]: restoredContent },
    });
    await takeBackSoon(rData, dbPath, NOW);
    const outcome = JSON.parse(readFileSync(outcomeFile(rData), "utf8"));
    assert.equal(outcome.error, null, `[${engine}] restore error: ${outcome.error}`);
    assert.equal(readFileSync(localAtt, "utf8"), "LOCAL-CONFLICT", `[${engine}] existing conflicting file must not be overwritten`);
    assert.equal(outcome.missing, 1, `[${engine}] conflicting file must be counted as missing`);
  });
});

