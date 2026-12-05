// `builders_search` (`--builder search`) on the station's reader: deterministic no-sleep concurrency and cancel, the
// wire protocol's edge cases, packed `.zst` history, `transcript-marks/<sha1>.json` written by one of the reader's
// paths and resumed by the other (raw partial UTF-8 bytes), and the production `Search` on it, each held to MoonBit's
// answers (fixtures/golden/builders-search.json, pion-golden.ts).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { open as openAsync, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { test } from "node:test";
import { MbProcess, pionBinary, resetReaderSelectionStateForTest } from "../src/read/mb-reader.ts";
import { Search } from "../src/search/search.ts";
import { packFile } from "../src/sessions/archive.ts";
import { Store, newMessage } from "../src/store/store.ts";
import { readersOf } from "./reference.ts";
import { golden } from "./pion-golden.ts";
import { pinnedPion } from "./pion-pinned.ts";

const GOLDEN = golden("builders-search");

function resolveDualBinaries(t: { skip: (msg: string) => void }): { pion: string } | null {
  const explicitPion = pinnedPion();
  const realPion = pionBinary();
  if (explicitPion) {
    assert.ok(realPion !== null, `STILLFAIL_PION_READER is required (${explicitPion}) but resolved to null`);
  } else if (realPion === null) {
    if (process.env.CI) assert.fail("stillfail-pion is required in CI");
    t.skip("STILLFAIL_PION_READER / built stillfail-pion binary not present in this environment");
    return null;
  }
  return { pion: realPion };
}

function makeRecordingWrapper(dir: string, name: string, realBin: string, logFile: string): string {
  const wrapper = join(dir, name);
  const sh = [
    "#!/bin/sh",
    `printf '%s %s\\n' "$$" "$*" >> ${JSON.stringify(logFile)}`,
    `exec ${JSON.stringify(realBin)} "$@"`,
    "",
  ].join("\n");
  writeFileSync(wrapper, sh, "utf8");
  chmodSync(wrapper, 0o755);
  return wrapper;
}

function readSpawns(logFile: string): string[] {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8").split("\n").map((s) => s.trim()).filter(Boolean);
}

async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetReaderSelectionStateForTest();
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetReaderSelectionStateForTest();
  }
}

class RawLineClient {
  readonly child: ReturnType<typeof spawn>;
  #buf = "";
  #lines: string[] = [];
  #waiters: ((line: string) => void)[] = [];

  constructor(bin: string, args: string[]) {
    this.child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (chunk: string) => {
      this.#buf += chunk;
      for (;;) {
        const nl = this.#buf.indexOf("\n");
        if (nl < 0) break;
        const line = this.#buf.slice(0, nl);
        this.#buf = this.#buf.slice(nl + 1);
        const w = this.#waiters.shift();
        if (w) w(line);
        else this.#lines.push(line);
      }
    });
  }

  writeRaw(text: string): void {
    this.child.stdin!.write(text);
  }

  send(obj: unknown): void {
    this.child.stdin!.write(`${JSON.stringify(obj)}\n`);
  }

  sendAndFlush(obj: unknown): Promise<void> {
    return new Promise((resolve, reject) => {
      this.child.stdin!.write(`${JSON.stringify(obj)}\n`, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }

  nextLine(): Promise<string> {
    if (this.#lines.length > 0) return Promise.resolve(this.#lines.shift()!);
    return new Promise((resolve, reject) => {
      const onExit = (code: number | null) => {
        reject(new Error(`process exited prematurely (code=${code}) while awaiting line`));
      };
      this.child.once("exit", onExit);
      this.#waiters.push((line) => {
        this.child.off("exit", onExit);
        resolve(line);
      });
    });
  }

  async nextJson(): Promise<any> {
    return JSON.parse(await this.nextLine());
  }

  async close(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      this.child.once("exit", () => resolve());
      this.child.stdin!.end();
    });
  }
}

function makeFixture(opts: { multiChunkHistory?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "w6-search-switch-"));
  const dbPath = join(dir, "stillfail.db");
  const store = Store.open(dbPath, join(dir, "archive"));

  const addSession = (key: string, runtime: string, ws: string | null, lastActiveAt: number) => {
    store.insertSession({
      key,
      connect: "ember",
      runtime,
      profile: "cc",
      workspace: `/w/${key}`,
      token: `tok-${key}`,
      createdAt: 1,
      lastActiveAt,
      ws,
    } as Parameters<Store["insertSession"]>[0]);
  };

  addSession("s-chat", "claude", "W1", 10);
  const tid = store.openThreadOf("ember", "ember", "s-chat", null, "a@x", "s-chat").id;
  store.joinThread(tid, "s-chat", "ember");

  // Populate 1,800 messages across 8 batches (256/batch) so a message scan yields >= 7 times at P1.
  let ts = 0;
  for (let i = 0; i < 1800; i++) {
    const body = i === 1750 ? "slowneedle final batch hit" : `filler message number ${i} padding text`;
    store.insertMessage({ ...newMessage(tid, String(++ts), "person", "a@x", body) } as ReturnType<typeof newMessage>);
  }
  // Message whose UTF-16 excerpt boundary cuts right through a surrogate pair (😀 at units 2..3, needle at unit 83).
  store.insertMessage({
    ...newMessage(tid, String(++ts), "person", "a@x", `xx😀${"a".repeat(79)}surrogateneedle`),
  } as ReturnType<typeof newMessage>);

  // Distinguishable profiles for fast single-step queries & 1 vs 1.0 vs "1" assertions.
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      profiles: [
        { id: "fastprof", home: "homes/fast", runtime: "claude", name: "FastProfileHit" },
        { id: "prof-alpha", home: "homes/alpha", runtime: "claude", name: "ProfileAlphaHit" },
        { id: "prof-beta", home: "homes/beta", runtime: "claude", name: "ProfileBetaHit" },
      ],
    }),
  );

  const put = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };

  // Real >8 MiB multi-chunk transcripts (Rust shell TEXT_PART = 8 MiB -> 2 chunks across P11!).
  // Combined with the single-writeRaw POSIX FIFO MEMORY.md kernel barrier, A and B are mathematically
  // guaranteed to pause at P11 in Round 3 right before qGate blocks the event loop in kernel `read(fifo)`.
  const chunkLine = `${JSON.stringify({ type: "assistant", message: { content: "x".repeat(4000) } })}\n`;
  const repeats = opts.multiChunkHistory ? 2200 : 80; // 2200 * ~4060B ≈ 8.93 MiB -> 2 x 8 MiB chunks

  // Isolate h-a (WA) and h-b (WB) into distinct workspaces so query A ONLY scans ha1.jsonl
  // and query B ONLY scans hb1.jsonl during dual-handle P11 concurrency verification.
  addSession("h-a", "claude", "WA", 100);
  store.ranIn("h-a", "ha1", "cc");
  store.setRuntimeSessionId("h-a", "ha1");
  const bigA =
    chunkLine.repeat(repeats) +
    `${JSON.stringify({ type: "assistant", timestamp: "2026-11-01T10:00:00Z", message: { content: "alphaonlytoken" } })}\n`;
  put(join(dir, "transcripts", "claude", "-w-h-a", "ha1.jsonl"), bigA);

  addSession("h-b", "claude", "WB", 90);
  store.ranIn("h-b", "hb1", "cc");
  store.setRuntimeSessionId("h-b", "hb1");
  const bHead = `${JSON.stringify({ type: "assistant", timestamp: "2026-11-01T10:30:00Z", message: { content: "betafirstchunk" } })}\n`;
  const bigB =
    bHead +
    chunkLine.repeat(repeats) +
    `${JSON.stringify({ type: "assistant", timestamp: "2026-11-01T11:00:00Z", message: { content: "betafirstchunk betaonlytoken overlapcheck" } })}\n`;
  put(join(dir, "transcripts", "claude", "-w-h-b", "hb1.jsonl"), bigB);

  // Small history transcript with a plain keyword + raw JSON-escaped lone surrogates (\ud800 and \ude00).
  addSession("h-surr", "claude", "W1", 80);
  store.ranIn("h-surr", "hs1", "cc");
  store.setRuntimeSessionId("h-surr", "hs1");
  put(
    join(dir, "transcripts", "claude", "-w-h-surr", "hs1.jsonl"),
    `{"type":"assistant","timestamp":"2026-11-01T12:00:00Z","message":{"content":"surrogatehisttoken \\ud800 mid \\ude00 end"}}\n`,
  );

  // Cursor assistant transcript with raw JSON-escaped lone surrogate (\ud800).
  addSession("h-cursor", "cursor", "W1", 75);
  store.ranIn("h-cursor", "cu1", "cc");
  store.setRuntimeSessionId("h-cursor", "cu1");
  put(
    join(dir, "transcripts", "cursor", "cu1.jsonl"),
    `{"type":"assistant","time":1700000000000,"text":"cursorneedle \\ud800 end"}\n`,
  );

  // Claude transcript: 4000 leading spaces + <command-name> user record MUST be filtered BEFORE 4000-code-point clipping,
  // so the following assistant record lands at entry index 0 on both MB and Pion!
  addSession("h-cmd", "claude", "W1", 70);
  store.ranIn("h-cmd", "hc1", "cc");
  store.setRuntimeSessionId("h-cmd", "hc1");
  put(
    join(dir, "transcripts", "claude", "-w-h-cmd", "hc1.jsonl"),
    [
      JSON.stringify({ type: "user", timestamp: "2026-11-01T12:00:00Z", message: { role: "user", content: `${" ".repeat(4000)}<command-name>/clear</command-name>` } }),
      JSON.stringify({ type: "assistant", timestamp: "2026-11-01T12:00:01Z", message: { content: "cmdfilterneedle hit after filtered command" } }),
      "",
    ].join("\n"),
  );

  // POSIX FIFO barrier at `<data>/agent/workspaces/WG/MEMORY.md` for zero-sleep deterministic P11 interception on Linux/macOS.
  let fifoPath: string | null = null;
  if (opts.multiChunkHistory && process.platform !== "win32") {
    const wgDir = join(dir, "agent", "workspaces", "WG");
    mkdirSync(wgDir, { recursive: true });
    fifoPath = join(wgDir, "MEMORY.md");
    execFileSync("mkfifo", [fifoPath]);
  }

  return {
    dir,
    dbPath,
    store,
    fifoPath,
    close: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function openFdTargets(pid: number): string[] | null {
  if (process.platform !== "linux") return null;
  // On Linux, never swallow /proc errors (test must fail loudly if /proc/<pid>/fd is unreadable).
  const out: string[] = [];
  for (const fd of readdirSync(`/proc/${pid}/fd`)) {
    out.push(readlinkSync(`/proc/${pid}/fd/${fd}`));
  }
  return out;
}

function openFdCount(pid: number): number | null {
  if (process.platform !== "linux") return null;
  return readdirSync(`/proc/${pid}/fd`).length;
}

test("deterministic no-sleep concurrency: fast query B overtakes slow A; POSIX FIFO MEMORY.md barrier dual-FD P11 interleaved cancel A preserves B with strict 0 FD leak", async (t) => {
  const bins = resolveDualBinaries(t);
  if (!bins) return;
  const fx = makeFixture({ multiChunkHistory: true });
  const asker = { workspace: "W1", home: true, scopes: [] };
  const askerA = { workspace: "WA", home: false, scopes: [] };
  const askerB = { workspace: "WB", home: false, scopes: [] };
  const askerGate = { workspace: "WG", home: false, scopes: [] };
  const client = new RawLineClient(bins.pion, ["--builder", "search", "--db", fx.dbPath, "--data", fx.dir, "--sep", sep]);
  const pid = client.child.pid!;

  // 1.5 MiB invalid-JSON padding line (starts with '!' so `parse_json` rejects at byte 0 in O(1),
  // 24 x 64 KiB chunks < MAX_STDIN_DRAIN=64, well below STH_STDIN_MOST=16 MiB, and > 3x kernel
  // socketpair/pipe buffer (~426 KiB Linux default / <= 64 KiB macOS)). Completing `stdin.write` of
  // `cancel + fence + STDIN_FLUSH_PAD` establishes a strict OS-enforced happens-before:
  // `read_stdin_thread` MUST have completed `sth_push_stdin_chunk` for chunk 0 (`cancel` + `fence`)
  // before issuing subsequent `read(0)` calls to drain the remaining > 1 MiB!
  const STDIN_FLUSH_PAD = `!${" ".repeat(1536 << 10)}\n`;

  /// Run `onBlocked()` while the Pion event loop is strictly kernel-blocked in Round 3 inside
  /// `std::fs::read(fifoPath)`, then atomically write `cancel(cancelId)` + synchronous empty-query
  /// `fence(fenceId)` + `STDIN_FLUSH_PAD` and await the `stdin.write` callback before closing the FIFO.
  ///   Round 1: history queries yield P9; qGate skips s-chat -> yields P3 (`ThreadsAfterPage`).
  ///   Round 2: history queries yield P12; qGate skips home (None, home:false) -> yields P7 (`MemoryWalk`).
  ///   Round 3: history queries open >8 MiB transcripts and yield P11 (holding open FDs!);
  ///            qGate opens `agent/workspaces/WG/MEMORY.md` (FIFO) -> blocks Pion in kernel `read(fifo)`.
  /// When the FIFO closes, `read_stdin_thread` has already pushed `cancel` + `fence` into `g_head`
  /// (happens-before via kernel pipe/socketpair capacity), so the very next `wait(0)` drain registers
  /// `cancel(cancelId)` and emits `fence(fenceId)` strictly before any P11 query steps Round 4 (zero sleeps).
  const withFifoCancelBarrier = async (
    prefixLines: string,
    cancelId: number,
    gateId: number,
    fenceId: number,
    onBlocked: () => Promise<void>,
  ) => {
    assert.ok(fx.fifoPath !== null, "FIFO path required");
    const qGate = JSON.stringify({ type: "query", id: gateId, query: "gateunused", asker: askerGate, kinds: ["chat", "memory"] });
    const openWriter = openAsync(fx.fifoPath, "w");
    let gateFh: FileHandle | null = null;
    try {
      client.writeRaw(`${prefixLines}${qGate}\n`);
      gateFh = await openWriter;
      await onBlocked();
      // `fence` MUST stay an empty query (`query: ""`) so `dispatch_search_line` answers it synchronously
      // without enqueuing onto `active` (a non-empty query would later touch the FIFO and deadlock).
      const cancelLine = JSON.stringify({ type: "cancel", id: cancelId });
      const fenceObj = { type: "query", id: fenceId, query: "", asker: askerGate, kinds: ["memory"] };
      assert.equal(fenceObj.query, "", "fence query must be empty to reply synchronously during stdin drain");
      const fenceLine = JSON.stringify(fenceObj);
      await new Promise<void>((resolve, reject) => {
        client.child.stdin!.write(`${cancelLine}\n${fenceLine}\n${STDIN_FLUSH_PAD}`, (err) => (err ? reject(err) : resolve()));
      });
    } finally {
      if (gateFh !== null) {
        await gateFh.close();
      } else {
        // Unblock pending open(O_WRONLY) if an error happened before the child opened the FIFO.
        try {
          const fd = openSync(fx.fifoPath, constants.O_RDONLY | constants.O_NONBLOCK);
          closeSync(fd);
        } catch {
          // ignore
        }
        await openWriter.then((fh) => fh.close()).catch(() => {});
      }
    }
  };

  try {
    // 1. Slow message scan (A, id=1) + fast profile query (B, id=2) sent back-to-back in one write:
    //    B finishes in 2 steps (ProfileRun -> FinalPause), while A yields >= 7 times across P1 message batches.
    const qSlow = JSON.stringify({ type: "query", id: 1, query: "slowneedle", asker, kinds: ["message"] });
    const qFast = JSON.stringify({ type: "query", id: 2, query: "FastProfileHit", asker, kinds: ["profile"] });
    client.writeRaw(`${qSlow}\n${qFast}\n`);

    const replies1: any[] = [];
    while (replies1.length < 2) {
      const m = await client.nextJson();
      if ("scopePending" in m || "sessionListPending" in m) continue;
      replies1.push(m);
    }
    assert.equal(replies1[0].id, 2, `fast query B must finish before slow query A; got order ${JSON.stringify(replies1.map((r) => r.id))}`);
    assert.equal(replies1[0].groups[0].kind, "profile");
    assert.equal(replies1[1].id, 1);
    assert.equal(replies1[1].groups[0].kind, "message");

    // 2. Real >8 MiB isolated-workspace dual-FD P11 interleaving with single-writeRaw POSIX FIFO kernel barrier:
    //    Query A (askerA -> WA) ONLY scans ha1.jsonl; Query B (askerB -> WB) ONLY scans hb1.jsonl.
    //    Written in ONE chunk with qGate(13) -> Round 3 freezes Pion in kernel `read(fifo)` right after A & B enter P11!
    const fdBase = openFdCount(pid);
    const qHistA = JSON.stringify({ type: "query", id: 10, query: "alphaonlytoken", asker: askerA, kinds: ["history"] });
    const qHistB = JSON.stringify({ type: "query", id: 11, query: "betafirstchunk betaonlytoken overlapcheck", asker: askerB, kinds: ["history"] });

    const dualGate = 13;
    const dualFence = 14;
    if (fx.fifoPath !== null) {
      await withFifoCancelBarrier(`${qHistA}\n${qHistB}\n`, 10, dualGate, dualFence, async () => {
        if (process.platform === "linux") {
          const midP11Targets = openFdTargets(pid)!;
          assert.ok(
            midP11Targets.some((t) => t.endsWith("ha1.jsonl")),
            `expected ha1.jsonl open in /proc/${pid}/fd while kernel-blocked at FIFO P11 barrier; got ${JSON.stringify(midP11Targets)}`,
          );
          assert.ok(
            midP11Targets.some((t) => t.endsWith("hb1.jsonl")),
            `expected hb1.jsonl open in /proc/${pid}/fd while kernel-blocked at FIFO P11 barrier; got ${JSON.stringify(midP11Targets)}`,
          );
        }
      });
    } else {
      client.writeRaw(`${qHistA}\n${qHistB}\n`);
      await client.sendAndFlush({ type: "cancel", id: 10 });
    }

    const expectedIds = fx.fifoPath !== null ? 4 : 2;
    const histReplies = new Map<number, any>();
    const histOrder: number[] = [];
    while (histReplies.size < expectedIds) {
      const m = await client.nextJson();
      if ("scopePending" in m || "sessionListPending" in m) continue;
      histReplies.set(m.id, m);
      histOrder.push(m.id);
    }
    if (fx.fifoPath !== null) {
      assert.equal(histReplies.get(dualGate)?.error, undefined, "FIFO memory gate query must finish cleanly");
      assert.deepEqual(histReplies.get(dualFence)?.groups, [], "stdin cancel fence query must finish cleanly");
      assert.ok(
        histOrder.indexOf(dualFence) < histOrder.indexOf(10),
        `expected stdin fence (${dualFence}) before cancelled query 10; got order ${JSON.stringify(histOrder)}`,
      );
    }
    assert.equal(histReplies.get(10)?.error, "the search took too long");
    assert.equal(histReplies.get(11)?.error, undefined);
    assert.equal(histReplies.get(11)?.groups?.length, 1);
    assert.equal(histReplies.get(11)?.groups[0].kind, "history");
    assert.equal(histReplies.get(11)?.groups[0].hits.length, 1);
    assert.ok(histReplies.get(11)?.groups[0].hits[0].text.includes("betaonlytoken"));

    // 3. Repeated FIFO-barrier-verified mid-P11 cancellations across 4 >8 MiB history queries -> STRICT 0 FD leak.
    for (let i = 0; i < 4; i++) {
      const qid = 100 + i * 3;
      const gid = qid + 1;
      const fid = qid + 2;
      const qLine = `${JSON.stringify({ type: "query", id: qid, query: "alphaonlytoken", asker: askerA, kinds: ["history"] })}\n`;
      if (fx.fifoPath !== null) {
        await withFifoCancelBarrier(qLine, qid, gid, fid, async () => {
          if (process.platform === "linux") {
            const targets = openFdTargets(pid)!;
            assert.ok(
              targets.some((t) => t.endsWith("ha1.jsonl")),
              `iteration ${i}: expected ha1.jsonl open in /proc/${pid}/fd at FIFO barrier; got ${JSON.stringify(targets)}`,
            );
          }
        });
        const pair = new Map<number, any>();
        const pairOrder: number[] = [];
        while (pair.size < 3) {
          const m = await client.nextJson();
          if ("scopePending" in m || "sessionListPending" in m) continue;
          pair.set(m.id, m);
          pairOrder.push(m.id);
        }
        assert.equal(pair.get(gid)?.error, undefined);
        assert.deepEqual(pair.get(fid)?.groups, []);
        assert.ok(
          pairOrder.indexOf(fid) < pairOrder.indexOf(qid),
          `iteration ${i}: expected stdin fence (${fid}) before cancelled query ${qid}; got order ${JSON.stringify(pairOrder)}`,
        );
        assert.equal(pair.get(qid)?.error, "the search took too long");
      } else {
        client.writeRaw(qLine);
        await client.sendAndFlush({ type: "cancel", id: qid });
        const ans = await client.nextJson();
        assert.equal(ans.id, qid);
        assert.equal(ans.error, "the search took too long");
      }
    }
    const fdAfter = openFdCount(pid);
    if (fdBase !== null && fdAfter !== null) {
      assert.equal(fdAfter, fdBase, `expected strict 0 FD leak across FIFO-barrier >8 MiB P11 cancellations: before=${fdBase} after=${fdAfter}`);
    }
  } finally {
    await client.close();
    fx.close();
  }
});

test("protocol & wire as MoonBit: unknown/finished cancel silent, distinguishable 1 vs 1.0 vs string id, lone-surrogate query, same-chunk cancel, message & history lone-surrogate excerpt", async (t) => {
  const bins = resolveDualBinaries(t);
  if (!bins) return;
  const fx = makeFixture();
  const asker = { workspace: "W1", home: true, scopes: [] };

  const runSharedScenario = async (bin: string) => {
    const c = new RawLineClient(bin, ["--builder", "search", "--db", fx.dbPath, "--data", fx.dir, "--sep", sep]);
    try {
      const rawLines: string[] = [];
      // A. Unknown id cancel -> NO reply; followed by sentinel empty query id=900
      c.writeRaw(`{"type":"cancel","id":99999}\n{"type":"query","id":900,"query":"   ","asker":${JSON.stringify(asker)}}\n`);
      rawLines.push(await c.nextLine());

      // B. Cancel already-completed id=900 -> NO reply; followed by pre-cancelled empty query id=901
      c.writeRaw(
        `{"type":"cancel","id":900}\n` +
        `{"type":"cancel","id":901}\n` +
        `{"type":"query","id":901,"query":"","asker":${JSON.stringify(asker)}}\n`,
      );
      rawLines.push(await c.nextLine());

      // B2. Lone-surrogate query string (`\ud800`) followed by sentinel id=903:
      //     both MB (`@json.parse` catch -> continue) and Pion (`sql_db::parse_json` Err -> return) silently ignore 902 and reply only 903.
      c.writeRaw(
        `{"type":"query","id":902,"query":"\\ud800","asker":${JSON.stringify(asker)},"kinds":["profile"]}\n` +
        `{"type":"query","id":903,"query":"   ","asker":${JSON.stringify(asker)}}\n`,
      );
      rawLines.push(await c.nextLine());

      // C. Distinguishable numeric `1.0` / `1` vs string `"1"`:
      //    cancel `1` cancels `1.0` (ProfileAlphaHit -> error) and consumes cancel so subsequent `1` succeeds (ProfileBetaHit);
      //    string `"1"` is a distinct key and succeeds with ProfileAlphaHit.
      c.writeRaw(
        `{"type":"cancel","id":1}\n` +
        `{"type":"query","id":1.0,"query":"ProfileAlphaHit","asker":${JSON.stringify(asker)},"kinds":["profile"]}\n` +
        `{"type":"query","id":1,"query":"ProfileBetaHit","asker":${JSON.stringify(asker)},"kinds":["profile"]}\n` +
        `{"type":"query","id":"1","query":"ProfileAlphaHit","asker":${JSON.stringify(asker)},"kinds":["profile"]}\n`,
      );
      const trio: string[] = [];
      while (trio.length < 3) {
        const line = await c.nextLine();
        const obj = JSON.parse(line);
        if ("scopePending" in obj || "sessionListPending" in obj) continue;
        trio.push(line);
      }
      rawLines.push(...trio);

      // D. Same-chunk query + cancel -> "the search took too long"
      c.writeRaw(
        `{"type":"query","id":42,"query":"slowneedle","asker":${JSON.stringify(asker)},"kinds":["message"]}\n` +
        `{"type":"cancel","id":42}\n`,
      );
      for (;;) {
        const line = await c.nextLine();
        const obj = JSON.parse(line);
        if ("scopePending" in obj || "sessionListPending" in obj) continue;
        rawLines.push(line);
        break;
      }

      // D2. Claude 4000-leading-spaces `<command-name>` filtered BEFORE 4000-code-point clipping -> assistant hit at index 0
      c.writeRaw(`{"type":"query","id":43,"query":"cmdfilterneedle","asker":${JSON.stringify(asker)},"kinds":["history"]}\n`);
      for (;;) {
        const line = await c.nextLine();
        const obj = JSON.parse(line);
        if ("scopePending" in obj || "sessionListPending" in obj) continue;
        rawLines.push(line);
        break;
      }
      return rawLines;
    } finally {
      await c.close();
    }
  };

  // Normalize MoonBit Failure source-location prefix (`src/search/match.mbt:...:... FAILED: `) when comparing error replies.
  const normalize = (lines: string[]) =>
    lines.map((l) => {
      const obj = JSON.parse(l);
      if (typeof obj.error === "string") {
        obj.error = obj.error.replace(/^.*FAILED:\s*/, "");
      }
      return obj;
    });

  try {
    const pionRaw = await runSharedScenario(bins.pion);
    const pionNorm = normalize(pionRaw);

    // Explicitly verify distinguishable targets for 1.0 (cancelled), 1 (ProfileBetaHit), and "1" (ProfileAlphaHit)
    const id1Replies = pionNorm.filter((o) => o.id === 1);
    assert.equal(id1Replies.length, 2, "expected 2 numeric id=1 replies (1.0 cancelled + 1 succeeded)");
    assert.equal(id1Replies.filter((o) => o.error === "the search took too long").length, 1, "cancel 1 must cancel 1.0");
    const id1Ok = id1Replies.find((o) => Array.isArray(o.groups));
    assert.equal(id1Ok?.groups?.[0]?.hits?.[0]?.profile, "prof-beta", "subsequent id=1 must succeed with prof-beta");
    const strIdOk = pionNorm.find((o) => o.id === "1");
    assert.equal(strIdOk?.groups?.[0]?.hits?.[0]?.profile, "prof-alpha", 'string id="1" must succeed with prof-alpha');
    const cmdHit = pionNorm.find((o) => o.id === 43);
    assert.equal(cmdHit?.groups?.[0]?.hits?.[0]?.index, 0, "4000-space <command-name> must be filtered before clip so assistant hit is index 0");

    // Full 0-diff against real MB (preserving exact per-step reply structure)
    const byKey = (arr: any[]) => [...arr].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    GOLDEN.check("protocol & wire: responses", byKey(pionNorm), "Pion must answer as MoonBit across all protocol/wire cases");

    // E. Pion-side UTF-16 lone-surrogate preservation on BOTH message excerpt cut AND history transcript JSON escapes:
    //    `js_json::stringify_line` cleanly escapes lone surrogates as `\ud800`/`\ude00` (matching JS JSON.stringify),
    //    whereas MB's UTF-8 stdout encoder aborts on lone surrogates.
    const pc = new RawLineClient(bins.pion, ["--builder", "search", "--db", fx.dbPath, "--data", fx.dir, "--sep", sep]);
    try {
      pc.writeRaw(`{"type":"query","id":77,"query":"surrogateneedle","asker":${JSON.stringify(asker)},"kinds":["message"]}\n`);
      let msgSurrLine = "";
      for (;;) {
        const line = await pc.nextLine();
        const obj = JSON.parse(line);
        if ("scopePending" in obj || "sessionListPending" in obj) continue;
        msgSurrLine = line;
        break;
      }
      assert.ok(msgSurrLine.includes("\\ude00"), `expected lone surrogate escape in message excerpt: ${msgSurrLine}`);
      assert.equal(JSON.parse(msgSurrLine).id, 77);

      // History transcript with raw JSON-escaped lone surrogates (\ud800 and \ude00)
      pc.writeRaw(`{"type":"query","id":78,"query":"surrogatehisttoken","asker":${JSON.stringify(asker)},"kinds":["history"]}\n`);
      let histSurrLine = "";
      for (;;) {
        const line = await pc.nextLine();
        const obj = JSON.parse(line);
        if ("scopePending" in obj || "sessionListPending" in obj) continue;
        histSurrLine = line;
        break;
      }
      assert.ok(histSurrLine.includes("\\ud800"), `expected raw \\ud800 preserved in history excerpt: ${histSurrLine}`);
      assert.ok(histSurrLine.includes("\\ude00"), `expected raw \\ude00 preserved in history excerpt: ${histSurrLine}`);
      assert.ok(!histSurrLine.includes("\ufffd"), `history excerpt must NOT replace lone surrogates with U+FFFD: ${histSurrLine}`);
      const histParsed = JSON.parse(histSurrLine);
      assert.equal(histParsed.id, 78);
      assert.equal(histParsed.groups[0].hits.length, 1);

      // Cursor assistant transcript with raw JSON-escaped lone surrogate (\ud800)
      pc.writeRaw(`{"type":"query","id":79,"query":"cursorneedle","asker":${JSON.stringify(asker)},"kinds":["history"]}\n`);
      let curSurrLine = "";
      for (;;) {
        const line = await pc.nextLine();
        const obj = JSON.parse(line);
        if ("scopePending" in obj || "sessionListPending" in obj) continue;
        curSurrLine = line;
        break;
      }
      assert.ok(curSurrLine.includes("\\ud800"), `expected raw \\ud800 preserved in Cursor history excerpt: ${curSurrLine}`);
      assert.ok(!curSurrLine.includes("\ufffd"), `Cursor history excerpt must NOT replace lone surrogate with U+FFFD: ${curSurrLine}`);
      const curParsed = JSON.parse(curSurrLine);
      assert.equal(curParsed.id, 79);
      assert.equal(curParsed.groups[0].hits.length, 1);
    } finally {
      await pc.close();
    }
  } finally {
    fx.close();
  }
});

test("the reader searches CodeBuddy's kept transcript", async (t) => {
  const bins = resolveDualBinaries(t);
  if (!bins) return;
  const dir = mkdtempSync(join(tmpdir(), "codebuddy-search-switch-"));
  const dbPath = join(dir, "stillfail.db");
  const store = Store.open(dbPath, join(dir, "archive"));
  try {
    store.insertSession({
      key: "ses-codebuddy", connect: "ember", runtime: "codebuddy", profile: "cb",
      workspace: "/w/codebuddy", token: "tok", createdAt: 1, lastActiveAt: 2, ws: "W1",
    });
    store.ranIn("ses-codebuddy", "cb-1", "cb");
    store.setRuntimeSessionId("ses-codebuddy", "cb-1");
    const transcriptDir = join(dir, "transcripts", "codebuddy");
    mkdirSync(transcriptDir, { recursive: true });
    writeFileSync(join(transcriptDir, "cb-1.jsonl"), "{\"type\":\"assistant\",\"time\":1700000000000,\"text\":\"codebuddyneedle in the answer\"}\n");

    const client = new RawLineClient(bins.pion, ["--builder", "search", "--db", dbPath, "--data", dir, "--sep", sep]);
    try {
      client.send({ type: "query", id: 1, query: "codebuddyneedle", asker: { workspace: "W1", home: true, scopes: [] }, kinds: ["history"] });
      for (;;) {
        const reply = await client.nextJson();
        if ("scopePending" in reply || "sessionListPending" in reply) continue;
        assert.equal(reply.groups[0].kind, "history");
        assert.equal(reply.groups[0].hits.length, 1);
        assert.match(JSON.stringify(reply.groups[0].hits[0]), /codebuddyneedle/);
        return;
      }
    } finally {
      await client.close();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("packed .zst history and the production Search on the station's reader as MoonBit, and transcript-marks written by the data reader resumed by --smoke-history-marks and back (raw partial UTF-8 bytes)", async (t) => {
  const bins = resolveDualBinaries(t);
  if (!bins) return;
  const fx = makeFixture();
  const wrapDir = mkdtempSync(join(tmpdir(), "w6-search-wrap-"));
  const pionLog = join(wrapDir, "pion.log");
  const pionWrap = makeRecordingWrapper(wrapDir, "pion-wrap.sh", bins.pion, pionLog);

  try {
    // 1. Pack h-a transcript to .zst -> history search as MoonBit's
    await packFile(join(fx.dir, "transcripts", "claude", "-w-h-a", "ha1.jsonl"));
    const asker = { workspace: "W1", home: true, scopes: [] };
    const askerA = { workspace: "WA", home: false, scopes: [] };
    const pionProc = new MbProcess(bins.pion, ["--builder", "search", "--db", fx.dbPath, "--data", fx.dir, "--sep", sep]);
    const askOne = (proc: MbProcess, query: string) =>
      new Promise<any>((resolve) => {
        const handler = (m: any) => {
          if ("scopePending" in m || "sessionListPending" in m) return;
          proc.off("message", handler);
          resolve(m);
        };
        proc.on("message", handler);
        proc.postMessage({ type: "query", id: 1, query, asker: askerA, kinds: ["history"] });
      });
    try {
      const pionA = await askOne(pionProc, "alphaonlytoken");
      GOLDEN.check("packed .zst history search", pionA, "packed .zst history search must answer as MoonBit's");
      assert.equal(pionA.groups.length, 1);
      assert.equal(pionA.groups[0].hits.length, 1);
    } finally {
      await pionProc.terminate();
    }

    // 2. The production `new Search` runs the station's reader: one spawn, its answers as MoonBit's.
    await withEnv({ STILLFAIL_PION_READER: pionWrap }, async () => {
      const searchSpawns = (logFile: string) => readSpawns(logFile).filter((l) => /--builder search(?:\s|$)/.test(l));
      const search = new Search({ data: fx.dir, backfill: {} });
      try {
        const r1 = await search.query("FastProfileHit", asker, { kinds: ["profile"] });
        assert.equal(r1.groups.length, 1);
        assert.equal(r1.groups[0]!.kind, "profile");
        const r2 = await search.query("slowneedle", asker, { kinds: ["message"] });
        assert.equal(r2.groups.length, 1);
        assert.equal(r2.groups[0]!.kind, "message");
        assert.equal(searchSpawns(pionLog).length, 1, "the station's reader is spawned once for both queries");
        GOLDEN.check("Search: answers", JSON.parse(JSON.stringify([r1, r2]).replaceAll(fx.dir, "<DIR>")), "the production Search answers as MoonBit's");
      } finally {
        await search.stop();
      }
    });
    // 3. Bidirectional real SHA-1 `transcript-marks/<sha1>.json` interop between the data reader (`--data`) and
    //    `--smoke-history-marks`:
    //    Includes an incomplete multi-byte UTF-8 char (€ = E2 82 AC split after E2 82) in a half-written JSONL line,
    //    and tampers with line 1 (preserving byte length) so any engine that ignores marks and re-scans from 0 FAILS!
    const marksDir = join(fx.dir, "transcript-marks");
    const mSessPath = join(fx.dir, "transcripts", "claude", "-w-h-marks", "hm1.jsonl");
    fx.store.insertSession({
      key: "h-marks",
      connect: "ember",
      runtime: "claude",
      profile: "cc",
      workspace: "/w/h-marks",
      token: "tok-h-marks",
      createdAt: 1,
      lastActiveAt: 110,
      ws: "W1",
    } as Parameters<Store["insertSession"]>[0]);
    fx.store.ranIn("h-marks", "hm1", "cc");
    fx.store.setRuntimeSessionId("h-marks", "hm1");
    const expectedSha1 = createHash("sha1").update(mSessPath, "utf8").digest("hex");
    const expectedMarkFile = join(marksDir, `${expectedSha1}.json`);

    const line1 = `${JSON.stringify({ type: "assistant", timestamp: "2026-11-01T12:00:00Z", message: { content: "line-one-original" } })}\n`;
    const halfLineFull = Buffer.from(
      `${JSON.stringify({ type: "assistant", timestamp: "2026-11-01T12:01:00Z", message: { content: "price €100" } })}\n`,
      "utf8",
    );
    const euroPos = halfLineFull.indexOf(Buffer.from([0xe2, 0x82, 0xac]));
    assert.ok(euroPos > 0);
    // Split RIGHT inside the 3-byte UTF-8 sequence of '€' (keep 0xE2 0x82 in partial, 0xAC in the appended suffix)
    const halfPart1 = halfLineFull.subarray(0, euroPos + 2);
    const halfPart2 = halfLineFull.subarray(euroPos + 2);
    const line3 = `${JSON.stringify({ type: "assistant", timestamp: "2026-11-01T12:02:00Z", message: { content: "line-three-final" } })}\n`;

    const writeInitialTranscript = () => {
      mkdirSync(dirname(mSessPath), { recursive: true });
      writeFileSync(mSessPath, Buffer.concat([Buffer.from(line1, "utf8"), halfPart1]));
    };
    const tamperLine1AndAppend = () => {
      // Overwrite line 1 with invalid JSON of EXACT same byte length (would drop count from 3 -> 2 if mark were ignored!)
      const cur = readFileSync(mSessPath);
      const l1Len = Buffer.byteLength(line1, "utf8");
      const tampered = Buffer.concat([Buffer.from(`${"x".repeat(l1Len - 1)}\n`, "utf8"), cur.subarray(l1Len), halfPart2, Buffer.from(line3, "utf8")]);
      writeFileSync(mSessPath, tampered);
    };

    // 3a. The data reader writes the mark -> tamper line 1 & append rest -> --smoke-history-marks resumes from it!
    rmSync(marksDir, { recursive: true, force: true });
    writeInitialTranscript();
    const dataReader1 = readersOf(fx.dir, bins.pion);
    try {
      const st1 = JSON.parse(await dataReader1.read("transcriptState", { key: "h-marks" }, "en"));
      assert.equal(st1.states[0].count, 1);
    } finally {
      dataReader1.close();
    }
    assert.ok(existsSync(expectedMarkFile), `the data reader must write mark at exact SHA-1 path ${expectedMarkFile}`);
    const dataWrittenMark = JSON.parse(readFileSync(expectedMarkFile, "utf8"));
    assert.equal(dataWrittenMark.state.partial, halfPart1.toString("base64"), "mark partial must be raw base64 of incomplete UTF-8 bytes");
    GOLDEN.check("transcript mark", JSON.parse(JSON.stringify(dataWrittenMark).replaceAll(fx.dir, "<DIR>")), "the mark as MoonBit wrote it");

    tamperLine1AndAppend();
    const pionResumed = JSON.parse(
      execFileSync(bins.pion, ["--smoke-history-marks", "--data", fx.dir, "--path", mSessPath, "--runtime", "claude", "--sep", sep], {
        encoding: "utf8",
      }),
    );
    assert.equal(pionResumed.markFile, expectedMarkFile);
    assert.equal(pionResumed.count, 3, "must resume from the data reader's mark (count=3 including tampered line 1; ignoring mark would give 2)");
    assert.ok(
      pionResumed.tailEntries.some((e: any) => typeof e.text === "string" && e.text.includes("price €100")),
      `must reassemble split UTF-8 € from the base64 partial: ${JSON.stringify(pionResumed.tailEntries)}`,
    );

    // 3b. --smoke-history-marks writes the mark -> the same file and schema -> tamper line 1 & append rest -> the data
    //     reader resumes from it!
    rmSync(marksDir, { recursive: true, force: true });
    writeInitialTranscript();
    const pionInitial = JSON.parse(
      execFileSync(bins.pion, ["--smoke-history-marks", "--data", fx.dir, "--path", mSessPath, "--runtime", "claude", "--sep", sep], {
        encoding: "utf8",
      }),
    );
    assert.equal(pionInitial.count, 1);
    assert.ok(existsSync(expectedMarkFile), `--smoke-history-marks must write mark at exact SHA-1 path ${expectedMarkFile}`);
    const pionWrittenMark = JSON.parse(readFileSync(expectedMarkFile, "utf8"));
    assert.deepEqual(pionWrittenMark, dataWrittenMark, "both paths' transcript-marks/<sha1>.json must be byte/schema identical");

    tamperLine1AndAppend();
    const dataReader2 = readersOf(fx.dir, bins.pion);
    try {
      const st2 = JSON.parse(await dataReader2.read("transcriptState", { key: "h-marks" }, "en"));
      assert.equal(st2.states[0].count, 3, "the data reader must resume from the mark (count=3 including tampered line 1; ignoring mark would give 2)");
      const tl2 = JSON.parse(await dataReader2.read("timeline", { key: "h-marks", from: "0", to: "10" }, "en"));
      assert.ok(
        tl2.entries.some((e: any) => typeof e.text === "string" && e.text.includes("price €100")),
        `the data reader must reassemble split UTF-8 € from the base64 partial: ${JSON.stringify(tl2.entries)}`,
      );
    } finally {
      dataReader2.close();
    }

  } finally {
    fx.close();
    rmSync(wrapDir, { recursive: true, force: true });
  }
});
