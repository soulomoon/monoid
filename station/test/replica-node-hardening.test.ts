import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { withBytes } from "../src/mesh/bus.ts";
import { openVerifiedFile } from "../src/replica/verified-file.ts";
import { FolderPlace } from "../src/replica/places.ts";
import { Copies } from "../src/replica/copies.ts";
import { placeSoon } from "../src/replica/carry.ts";
import { rebuildGits, planRetireCarry } from "../src/replica/retire.ts";
import { ProgramRunner } from "../src/replica/runner.ts";
import { Handover } from "../src/replica/handover.ts";
import { Store } from "../src/store/store.ts";
import { handedWs } from "../src/store/rows.ts";
import { nothingTold } from "./reference/replica-export.ts";
import { DatabaseSync } from "node:sqlite";

async function* oneBytes(buf: Buffer): AsyncIterable<Buffer> { yield buf; }

const cleanups: string[] = [];
after(() => {
  for (const d of cleanups.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(d);
  return d;
}
const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const HOME = "ws-home";
const ORIGIN = "a".repeat(64);
const NOW = 1_760_000_000_000;

function writeReplicaCopyGen(copyGenDir: string, oldData: string, records: unknown[], opts: { tamperPrefix?: boolean } = {}) {
  mkdirSync(join(copyGenDir, "log"), { recursive: true });
  const gen = "1a2b3c-0123abcd";
  const batch = [JSON.stringify({ v: 1, gen, from: 1, to: 1, made: NOW }), ...records.map((r) => JSON.stringify(r))].join("\n") + "\n";
  const zst = zstdCompressSync(Buffer.from(batch));
  const prefix = opts.tamperPrefix ? "00000000" : sha256(zst).slice(0, 8);
  const bName = `0000000001-0000000001-${prefix}.ndjson.zst`;
  writeFileSync(join(copyGenDir, "log", bName), zst);
  writeFileSync(join(copyGenDir, "head.json"), JSON.stringify({ v: 1, origin: ORIGIN, workspace: HOME, gen, to: 1, dataDir: oldData, batches: [bName], files: {}, runs: [] }));
}

describe("Node replica hardening (Opus + Astra R1/R2)", () => {
  test("Astra P1-2: openVerifiedFile yields 0 bytes on mismatch and streams immutable snapshot on in-place mutation", async () => {
    const dir = tempDir("vf-p12-");
    const file = join(dir, "blob.bin");
    writeFileSync(file, "SENSITIVE-TAMPERED-PAYLOAD");
    await assert.rejects(() => openVerifiedFile(file, sha256("EXPECTED-DIFFERENT")), /mismatch/i);

    // Test both small (memory buffer) and large (private unlinked 0600 temp fd) snapshot paths under in-place mutation.
    const good = Buffer.from("VERIFIED-IMMUTABLE-SNAPSHOT-DATA");
    const goodH = sha256(good);
    for (const smallLimit of [1024 * 1024, 8]) {
      writeFileSync(file, good);
      const vf = await openVerifiedFile(file, goodH, smallLimit);
      writeFileSync(file, "IN-PLACE-MUTATED-ATTACKER-BYTES!");
      const chunks: Buffer[] = [];
      try {
        for await (const c of vf.stream()) chunks.push(Buffer.from(c));
      } finally {
        await vf.close();
      }
      assert.equal(Buffer.concat(chunks).toString("utf8"), good.toString("utf8"));
    }
  });

  test("Astra P1-3: FolderPlace.putFileFrom rejects tampered CAS upload without publishing", async () => {
    const dir = tempDir("fp-p13-");
    const place = new FolderPlace(dir);
    const expectedHash = sha256("REAL-CONTENT");
    await assert.rejects(
      () => place.putFileFrom(HOME, ORIGIN, expectedHash, oneBytes(Buffer.from("TAMPERED-CONTENT"))),
      /mismatch/i,
    );
    assert.equal(existsSync(join(dir, HOME, ORIGIN, "files", expectedHash)), false);
    await place.putFileFrom(HOME, ORIGIN, expectedHash, oneBytes(Buffer.from("REAL-CONTENT")));
    assert.equal(readFileSync(join(dir, HOME, ORIGIN, "files", expectedHash), "utf8"), "REAL-CONTENT");
  });

  test("Astra P1-4: Copies.restore skips 404/ENOENT single chat attachment and restores remaining chat", async () => {
    const d = tempDir("cp-p14-");
    const gen = "100-aaaaaaaa";
    const good = Buffer.from("GOOD-ATT");
    const goodH = sha256(good);
    const missingH = sha256("MISSING-ATT");
    const bBytes = zstdCompressSync(Buffer.from(`${JSON.stringify({ v: 1, gen, from: 1, to: 1, made: NOW })}\n`));
    const bName = `0000000001-0000000001-${sha256(bBytes).slice(0, 8)}.ndjson.zst`;
    const validHead = { v: 1, origin: ORIGIN, workspace: HOME, name: "o", gen, to: 1, dataDir: "/old", batches: [bName], files: { [goodH]: good.length, [missingH]: 11 }, runs: [] };
    const copies = new Copies({
      data: d, here: () => "b".repeat(64),
      ask: async (_p: string, req: any) => {
        if (req.method === "replica.held") return withBytes({}, oneBytes(Buffer.from(JSON.stringify({ gens: [{ gen, batches: [bName], head: validHead }], files: [goodH, missingH] }))));
        if (req.method === "replica.get") {
          if (req.gen !== undefined && req.gen !== null) return withBytes({}, oneBytes(bBytes));
          if (req.name === goodH) return withBytes({}, oneBytes(good));
          throw Object.assign(new Error("not kept here"), { code: "ENOENT" });
        }
        return { ok: true };
      },
      peers: () => [], roster: () => [], home: () => HOME, restart: async () => null,
      backup: () => ({ mode: "auto", stations: [], acceptOthers: true, s3: [] }), changed: () => {},
      fibers: { now: () => NOW, sleep: async () => {}, after: () => () => {}, fork: () => ({ interrupt: async () => {} }) } as any,
    } as any);
    await copies.restore(HOME, ORIGIN, gen, { station: "p1" }, { merge: true as const, connects: {}, ws: HOME });
    assert.equal(readFileSync(join(d, "restore", "copy", "files", goodH), "utf8"), "GOOD-ATT");
    assert.equal(existsSync(join(d, "restore", "copy", "files", missingH)), false);
  });

  test("Opus P1-B + Astra P1-1 + P1-6: planRetireCarry restores handed-over session, enforces case-insensitive rooms, and rejects snuck transcript via real place", async () => {
    const base = tempDir("ret-p11-");
    const dataDir = join(base, "data");
    const carryFrom = join(base, "carry");
    const copyGenDir = join(base, "copy-g1");
    mkdirSync(carryFrom, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const store = Store.open(join(dataDir, "stillfail.db"), join(dataDir, "archive"));
    try {
      // Active local session `chat:existing` with runtime_session_id "LocalSid"
      const existingWs = join(dataDir, "sessions", "chat", "existing", "workspace");
      mkdirSync(existingWs, { recursive: true });
      writeFileSync(join(existingWs, "local.txt"), "LOCAL-KEEP");
      store.insertSession({ key: "chat:existing", connect: "chat", runtime: "agy", profile: "p1", workspace: existingWs, token: "tok1", createdAt: NOW, lastActiveAt: NOW, ws: HOME });
      store.setRuntimeSessionId("chat:existing", "LocalSid");

      // Session `chat:roundtrip` was handed over A -> B (`ws = handedWs(HOME)`): when B retires back to A, it MUST be restored!
      const rtWs = join(dataDir, "sessions", "chat", "roundtrip", "workspace");
      store.insertSession({ key: "chat:roundtrip", connect: "chat", runtime: "agy", profile: "p1", workspace: rtWs, token: "tok2", createdAt: NOW, lastActiveAt: NOW, ws: handedWs(HOME) });
      store.setRuntimeSessionId("chat:roundtrip", "rtsid");

      const oldData = "/old/data";
      writeReplicaCopyGen(copyGenDir, oldData, [
        { r: "sessions", row: { key: "chat:existing", connect: "chat", runtime: "agy", profile: "p1", workspace: join(oldData, "sessions", "chat", "existing", "workspace"), runtime_session_id: "LocalSid" } },
        { r: "sessions", row: { key: "chat:roundtrip", connect: "chat", runtime: "agy", profile: "p1", workspace: join(oldData, "sessions", "chat", "roundtrip", "workspace"), runtime_session_id: "rtsid" } },
        { r: "sessions", row: { key: "chat:fresh", connect: "chat", runtime: "agy", profile: "p1", workspace: join(oldData, "sessions", "chat", "fresh", "workspace"), runtime_session_id: "freshsid" } },
        { r: "runtime_sessions", row: { session_key: "chat:fresh", runtime: "agy", id: "LOCALSID" } },
        // Inserted then deleted session: its transcript id MUST NOT be authorized!
        { r: "sessions", row: { key: "chat:deleted", connect: "chat", runtime: "agy", profile: "p1", workspace: join(oldData, "sessions", "chat", "deleted", "workspace"), runtime_session_id: "delsid" } },
        { gone: "session", key: "chat:deleted" },
      ]);

      const payload = "RESTORED-DATA";
      const fH = sha256(payload);
      writeFileSync(join(carryFrom, fH), payload);
      const writeList = (lines: unknown[]) => {
        const txt = lines.map((x) => JSON.stringify(x)).join("\n") + "\n";
        const h = sha256(txt);
        writeFileSync(join(carryFrom, h), txt);
        return h;
      };
      const lExH = writeList([{ path: join(oldData, "sessions", "chat", "existing", "workspace", "local.txt"), hash: fH, size: payload.length, mode: 0o644, mtimeMs: NOW }]);
      const lRtH = writeList([
        { path: join(oldData, "sessions", "chat", "roundtrip", "workspace", "back.txt"), hash: fH, size: payload.length, mode: 0o644, mtimeMs: NOW },
        { path: join(oldData, "transcripts", "agy", "rtsid.jsonl"), hash: fH, size: payload.length, mode: 0o644, mtimeMs: NOW },
      ]);
      const lFrH = writeList([
        { path: join(oldData, "sessions", "chat", "fresh", "workspace", "new.txt"), hash: fH, size: payload.length, mode: 0o644, mtimeMs: NOW },
        { path: join(oldData, "transcripts", "agy", "freshsid.jsonl"), hash: fH, size: payload.length, mode: 0o644, mtimeMs: NOW },
      ]);
      const lSneakH = writeList([
        { path: join(oldData, "transcripts", "agy", "unowned-sneak.jsonl"), hash: fH, size: payload.length, mode: 0o644, mtimeMs: NOW },
      ]);

      const mkIdx = (sessions: unknown[]) => ({ v: 2, dataDir: oldData, sessions, gits: [], skipped: [], jobs: [], bundles: {}, files: 1, bytes: payload.length });
      const idx = mkIdx([
        { key: "chat:existing", workspace: join(oldData, "sessions", "chat", "existing", "workspace"), room: join(oldData, "sessions", "chat", "existing"), list: lExH, files: 1, bytes: payload.length, at: lExH },
        // Astra P1-6: case-variant room collision on macOS/Windows
        { key: "chat:case-dup", workspace: join(oldData, "sessions", "chat", "EXISTING", "workspace"), room: join(oldData, "sessions", "chat", "EXISTING"), list: lExH, files: 1, bytes: payload.length, at: lExH },
        { key: "chat:roundtrip", workspace: join(oldData, "sessions", "chat", "roundtrip", "workspace"), room: join(oldData, "sessions", "chat", "roundtrip"), list: lRtH, files: 2, bytes: payload.length * 2, at: lRtH },
        { key: "chat:fresh", workspace: join(oldData, "sessions", "chat", "fresh", "workspace"), room: join(oldData, "sessions", "chat", "fresh"), list: lFrH, files: 2, bytes: payload.length * 2, at: lFrH },
      ]);
      // Case-variant & Windows trailing dot/space room must be excluded on caseInsensitive + stripWinTrailing
      idx.sessions[1] = { key: "chat:EXISTING. ", workspace: join(oldData, "sessions", "chat", "EXISTING. ", "workspace"), room: join(oldData, "sessions", "chat", "EXISTING. "), list: lExH, files: 1, bytes: payload.length, at: lExH };
      idx.sessions.push({ key: "chat:deleted", workspace: join(oldData, "sessions", "chat", "deleted", "workspace"), room: join(oldData, "sessions", "chat", "deleted"), list: lFrH, files: 1, bytes: payload.length, at: lFrH });

      const plan = await planRetireCarry(dataDir, idx as any, { store, copyGenDir, caseInsensitive: true, stripWinTrailing: true });
      assert.deepEqual(plan.newSessions.map((s) => s.key), ["chat:roundtrip", "chat:fresh", "chat:deleted"]);
      assert.equal(plan.skipUnallowedTranscripts, false);
      assert.ok(plan.allowedTranscripts.includes(join(dataDir, "transcripts", "agy", "rtsid.jsonl")));
      assert.ok(plan.allowedTranscripts.includes(join(dataDir, "transcripts", "agy", "freshsid.jsonl")));
      assert.equal(plan.allowedTranscripts.some((p) => p.toLowerCase().includes("localsid")), false);
      assert.equal(plan.allowedTranscripts.some((p) => p.includes("delsid")), false, "deleted session transcript must not be authorized");

      // Tampered batch digest prefix must fail closed
      const badCopyDir = join(base, "copy-tampered");
      writeReplicaCopyGen(badCopyDir, oldData, [], { tamperPrefix: true });
      await assert.rejects(() => planRetireCarry(dataDir, idx as any, { store, copyGenDir: badCopyDir }), /prefix mismatch/i);

      // (a) Real place restores roundtrip room file & transcript while preserving local existing session
      const filteredPath = join(carryFrom, "filtered.json");
      writeFileSync(filteredPath, JSON.stringify({ ...idx, sessions: plan.newSessions.filter((s) => s.key !== "chat:deleted") }));
      await placeSoon(dataDir, filteredPath, carryFrom, null, null, null, false, {
        allowedRooms: plan.allowedRoomsMap, allowedWorkspaces: plan.allowedWorkspacesMap,
        allowedTranscripts: plan.allowedTranscripts, skipUnallowedTranscripts: plan.skipUnallowedTranscripts,
      });
      assert.equal(readFileSync(join(rtWs, "back.txt"), "utf8"), payload);
      assert.equal(readFileSync(join(dataDir, "transcripts", "agy", "rtsid.jsonl"), "utf8"), payload);
      assert.equal(readFileSync(join(existingWs, "local.txt"), "utf8"), "LOCAL-KEEP");

      // (b) Carry list sneaking unowned transcript in same dir is REJECTED by actual placeSoon
      const sneakIdxPath = join(carryFrom, "sneak.json");
      writeFileSync(sneakIdxPath, JSON.stringify(mkIdx([
        { key: "chat:fresh", workspace: join(oldData, "sessions", "chat", "fresh", "workspace"), room: join(oldData, "sessions", "chat", "fresh"), list: lSneakH, files: 1, bytes: payload.length, at: lSneakH },
      ])));
      await assert.rejects(
        () => placeSoon(dataDir, sneakIdxPath, carryFrom, null, null, null, false, {
          allowedRooms: plan.allowedRoomsMap, allowedWorkspaces: plan.allowedWorkspacesMap,
          allowedTranscripts: plan.allowedTranscripts, skipUnallowedTranscripts: plan.skipUnallowedTranscripts,
        }),
        /transcript|authorized/i,
      );
      assert.equal(existsSync(join(dataDir, "transcripts", "agy", "unowned-sneak.jsonl")), false);
    } finally {
      store.close();
    }
  });

  test("Astra P1-4 + P1-6 + P1-7 + P2-3: rebuildGits rollback preserves bystander .git-carrying & cleans mkdtemp; Handover aside/legacy rollback", async () => {
    const base = tempDir("ho-p14-");
    const dataDir = join(base, "data");
    const fromDir = join(base, "from");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(fromDir, { recursive: true });
    const store = Store.open(join(dataDir, "stillfail.db"), join(dataDir, "archive"));
    try {
      const handover = new Handover({
        data: dataDir, store, home: () => HOME, here: () => "b".repeat(64),
        ask: async () => ({ ok: true }), carry: {} as any, configs: {} as any,
        roster: () => [], peers: () => [], changed: () => {},
        git: async () => "",
        // (nothing told goes on here: settle() waits on the drops alone)
        told: { settle: async () => {} },
        fibers: { now: () => NOW, sleep: async () => {}, after: () => () => {}, fork: () => ({ interrupt: async () => {} }) } as any,
      } as any);
      const answer = handover.answers(() => true);

      // Astra P1-4 + P1-6: bystander <dir>.git-carrying is untouched by both rebuildGits AND handover rollback, while recorded mkdtemp beside IS cleaned.
      const room = join(dataDir, "sessions", "chat", "s1");
      const ws = join(room, "workspace");
      mkdirSync(ws, { recursive: true });
      const repoDir = join(ws, "myrepo");
      const bystander = `${repoDir}.git-carrying`;
      mkdirSync(bystander, { recursive: true });
      writeFileSync(join(bystander, "keep.txt"), "DO-NOT-DELETE");
      const bHash = sha256("bundle-data");
      writeFileSync(join(fromDir, bHash), "bundle-data");
      const res = await rebuildGits(
        dataDir, join(dataDir, "repos"),
        { dataDir, gits: [{ dir: repoDir, remote: "https://example.com/r.git", head: "a".repeat(40), branch: null, bundle: bHash }] },
        fromDir, async () => { throw new Error("git fail"); }, { allowedRooms: [room] },
      );
      assert.equal(res.failed, 1);
      assert.equal(readFileSync(join(bystander, "keep.txt"), "utf8"), "DO-NOT-DELETE");

      const idGit = "ho-git-rb";
      await answer(ORIGIN, {
        method: "handover.begin", workspace: HOME, origin: ORIGIN, id: idGit, keys: ["chat:s1"], ws: HOME, dataDir: "/old/data",
        accounts: {}, nowhere: [], machines: {}, connects: {}, described: [], stoppedFor: null, bindings: {}, runtimeSessions: [],
      }, HOME);
      const recordedBeside = mkdtempSync(join(room, ".git-carrying-"));
      writeFileSync(join(recordedBeside, "temp.txt"), "CLEAN-ME");
      const hoGitDir = join(dataDir, "replica", "handover", "in", idGit);
      mkdirSync(hoGitDir, { recursive: true });
      writeFileSync(join(hoGitDir, "gits.jsonl"), `${JSON.stringify({ dir: repoDir, repo: join(dataDir, "repos", "r"), branch: null, ref: null, beside: recordedBeside })}\n`);
      await answer(ORIGIN, { method: "handover.drop", workspace: HOME, origin: ORIGIN, id: idGit }, HOME);
      await handover.settle();
      assert.equal(readFileSync(join(bystander, "keep.txt"), "utf8"), "DO-NOT-DELETE", "rollback must never delete unrelated <dir>.git-carrying");
      assert.equal(existsSync(recordedBeside), false, "rollback must clean recorded mkdtemp beside dir");

      // P2-3 + P1-3: legacy plain-text rollback + crash-before-rename intent (missing aside/<slot>) preserves original
      const id1 = "ho-legacy-1";
      await answer(ORIGIN, {
        method: "handover.begin", workspace: HOME, origin: ORIGIN, id: id1, keys: ["chat:leg1"], ws: HOME, dataDir: "/old/data",
        accounts: {}, nowhere: [], machines: {}, connects: {}, described: [], stoppedFor: null, bindings: {}, runtimeSessions: [],
      }, HOME);
      const ho1 = join(dataDir, "replica", "handover", "in", id1);
      const aside1 = join(ho1, "aside");
      mkdirSync(aside1, { recursive: true });
      const room1 = join(dataDir, "sessions", "chat", "leg1", "workspace");
      mkdirSync(room1, { recursive: true });
      const madeFile = join(room1, "fresh.txt");
      const origFile = join(room1, "orig.txt");
      const intentOnlyFile = join(room1, "intent-only.txt");
      writeFileSync(madeFile, "NEW");
      writeFileSync(origFile, "REPLACED");
      writeFileSync(intentOnlyFile, "STILL-AT-DEST");
      writeFileSync(join(aside1, "bak-1"), "LEGACY-ORIG");
      writeFileSync(join(ho1, "made.txt"), `${madeFile}\n`);
      writeFileSync(join(aside1, "list.txt"), `${origFile}\tbak-1\n${JSON.stringify({ path: intentOnlyFile, name: "never-renamed" })}\n`);
      await answer(ORIGIN, { method: "handover.drop", workspace: HOME, origin: ORIGIN, id: id1 }, HOME);
      await handover.settle();
      assert.equal(existsSync(madeFile), false);
      assert.equal(readFileSync(origFile, "utf8"), "LEGACY-ORIG");
      assert.equal(readFileSync(intentOnlyFile, "utf8"), "STILL-AT-DEST");

      // Astra P1-3 full chain: pre-write unfinished aside intent -> retry placeSoon (reuses slot) -> #dropIn restores original losslessly
      const idRetry = "ho-retry-rb";
      await answer(ORIGIN, {
        method: "handover.begin", workspace: HOME, origin: ORIGIN, id: idRetry, keys: ["chat:rtrb"], ws: HOME, dataDir: "/old/data",
        accounts: {}, nowhere: [], machines: {}, connects: {}, described: [], stoppedFor: null, bindings: {}, runtimeSessions: [],
      }, HOME);
      const hoR = join(dataDir, "replica", "handover", "in", idRetry);
      const asideR = join(hoR, "aside");
      mkdirSync(asideR, { recursive: true });
      const roomR = join(dataDir, "sessions", "chat", "rtrb");
      const dstR = join(roomR, "workspace", "doc.txt");
      mkdirSync(dirname(dstR), { recursive: true });
      writeFileSync(dstR, "ORIG-BEFORE-CRASH");
      writeFileSync(join(asideR, "list.txt"), `${JSON.stringify({ path: dstR, name: "slot-before-crash" })}\n`);
      const newP = "OVERWRITTEN-BY-RETRY", newH = sha256(newP);
      writeFileSync(join(fromDir, newH), newP);
      const listR = `${JSON.stringify({ path: "/old/data/sessions/chat/rtrb/workspace/doc.txt", hash: newH, size: newP.length, mode: 0o644, mtimeMs: NOW })}\n`;
      const listRH = sha256(listR);
      writeFileSync(join(fromDir, listRH), listR);
      const idxR = join(fromDir, "idx-rtrb.json");
      writeFileSync(idxR, JSON.stringify({ v: 2, dataDir: "/old/data", sessions: [{ key: "chat:rtrb", workspace: "/old/data/sessions/chat/rtrb/workspace", room: "/old/data/sessions/chat/rtrb", list: listRH, files: 1, bytes: newP.length, at: listRH }], gits: [], skipped: [], jobs: [], bundles: {}, files: 1, bytes: newP.length }));
      await placeSoon(dataDir, idxR, fromDir, join(hoR, "made.txt"), asideR, null, true, { allowedRooms: { "chat:rtrb": roomR } });
      assert.equal(readFileSync(dstR, "utf8"), newP);
      assert.equal(readFileSync(join(asideR, "slot-before-crash"), "utf8"), "ORIG-BEFORE-CRASH");
      await answer(ORIGIN, { method: "handover.drop", workspace: HOME, origin: ORIGIN, id: idRetry }, HOME);
      await handover.settle();
      assert.equal(readFileSync(dstR, "utf8"), "ORIG-BEFORE-CRASH", "full retry + #dropIn rollback must restore original losslessly");

      // P1-7: non-empty aside/ with untracked file refuses deletion and preserves the untracked file
      const id2 = "ho-untracked-1";
      await answer(ORIGIN, {
        method: "handover.begin", workspace: HOME, origin: ORIGIN, id: id2, keys: ["chat:untr1"], ws: HOME, dataDir: "/old/data",
        accounts: {}, nowhere: [], machines: {}, connects: {}, described: [], stoppedFor: null, bindings: {}, runtimeSessions: [],
      }, HOME);
      const ho2 = join(dataDir, "replica", "handover", "in", id2);
      const aside2 = join(ho2, "aside");
      mkdirSync(aside2, { recursive: true });
      const untracked = join(aside2, "orphan-staged");
      writeFileSync(untracked, "PRESERVE-ME");
      writeFileSync(join(aside2, "list.txt"), "");
      await answer(ORIGIN, { method: "handover.drop", workspace: HOME, origin: ORIGIN, id: id2 }, HOME);
      await handover.settle();
      assert.equal(readFileSync(untracked, "utf8"), "PRESERVE-ME");
    } finally {
      store.close();
    }
  });

  test("Astra P1-1 real exporter: deleting one runtime_sessions row on a live session revokes its transcript allowlist", async () => {
    const base = tempDir("exp-p11-");
    const srcData = join(base, "src");
    const dstData = join(base, "dst");
    mkdirSync(srcData, { recursive: true });
    mkdirSync(dstData, { recursive: true });
    const srcDb = join(srcData, "stillfail.db");
    const srcStore = Store.open(srcDb, join(srcData, "archive"));
    const srcWs = join(srcData, "sessions", "chat", "live", "workspace");
    mkdirSync(srcWs, { recursive: true });
    srcStore.insertSession({ key: "chat:live", connect: "chat", runtime: "agy", profile: "p1", workspace: srcWs, token: "t1", createdAt: NOW, lastActiveAt: NOW, ws: HOME });
    srcStore.ranIn("chat:live", "rt-keep", "p1");
    srcStore.ranIn("chat:live", "rt-drop", "p1");
    const tId = srcStore.openThread("ember", "C", "1.1", "t", "p@x").id;
    srcStore.joinThread(tId, "chat:live", "chat");
    srcStore.close();

    const replicaRoot = join(srcData, "replica");
    const dstStore = Store.open(join(dstData, "stillfail.db"), join(dstData, "archive"));
    const idx = {
      v: 2, dataDir: srcData,
      sessions: [{ key: "chat:live", workspace: srcWs, room: join(srcData, "sessions", "chat", "live"), list: "a".repeat(64), files: 0, bytes: 0, at: "" }],
      gits: [], skipped: [], jobs: [], bundles: {}, files: 0, bytes: 0,
    };
    try {
      // 1. First real export pass: both rt-keep and rt-drop must be authorized.
      const runner1 = new ProgramRunner({ db: srcDb, replica: replicaRoot, dataDir: srcData, origin: ORIGIN });
      let gen: string;
      try {
        await runner1.places({ home: HOME, workspaces: [{ workspace: HOME, name: "src" }] });
        const r1 = await runner1.pass(nothingTold());
        gen = r1.heads[HOME]!.gen;
      } finally {
        runner1.close();
      }
      const copyGenDir = join(replicaRoot, "own", HOME, gen);
      const plan1 = await planRetireCarry(dstData, idx as any, { store: dstStore, copyGenDir });
      assert.equal(plan1.skipUnallowedTranscripts, false);
      assert.ok(plan1.allowedTranscripts.includes(join(dstData, "transcripts", "agy", "rt-keep.jsonl")), "before delete: rt-keep must be allowed");
      assert.ok(plan1.allowedTranscripts.includes(join(dstData, "transcripts", "agy", "rt-drop.jsonl")), "before delete: rt-drop must be allowed");

      // 2. Delete ONLY rt-drop from runtime_sessions and assert changes === 1.
      const db = new DatabaseSync(srcDb, { timeout: 30_000 });
      try {
        const delInfo = db.prepare("DELETE FROM runtime_sessions WHERE session_key = ? AND id = ?").run("chat:live", "rt-drop");
        assert.equal(Number(delInfo.changes), 1, "DELETE FROM runtime_sessions must delete exactly 1 row");
      } finally {
        db.close();
      }

      // 3. Second real export pass via fresh ProgramRunner (triggers full small-table diff scan -> emits real `del` record).
      const runner2 = new ProgramRunner({ db: srcDb, replica: replicaRoot, dataDir: srcData, origin: ORIGIN });
      try {
        await runner2.places({ home: HOME, workspaces: [{ workspace: HOME, name: "src" }] });
        await runner2.pass(nothingTold());
      } finally {
        runner2.close();
      }

      // 4. Verify latest exported batch literally contains named composite-key `del` for `runtime_sessions`.
      const head = JSON.parse(readFileSync(join(copyGenDir, "head.json"), "utf8")) as { batches: string[] };
      const lastBatch = head.batches[head.batches.length - 1]!;
      const records = zstdDecompressSync(readFileSync(join(copyGenDir, "log", lastBatch)))
        .toString("utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { del?: string; key?: { session_key?: string; id?: string } });
      assert.ok(
        records.some((r) => r.del === "runtime_sessions" && r.key?.session_key === "chat:live" && r.key?.id === "rt-drop"),
        "exported batch must contain named composite-key del record for runtime_sessions",
      );

      // 5. After batch 2, planRetireCarry must keep rt-keep and revoke rt-drop.
      const plan2 = await planRetireCarry(dstData, idx as any, { store: dstStore, copyGenDir });
      assert.equal(plan2.skipUnallowedTranscripts, false);
      assert.ok(plan2.allowedTranscripts.includes(join(dstData, "transcripts", "agy", "rt-keep.jsonl")), "after delete: rt-keep must remain allowed");
      assert.equal(plan2.allowedTranscripts.some((p) => p.includes("rt-drop")), false, "after delete: rt-drop must NOT be allowed");
    } finally {
      dstStore.close();
    }
  });
});
