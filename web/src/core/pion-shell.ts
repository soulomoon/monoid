// Only persistent opens can suspend a SQL ask. Statements and memory opens stay synchronous.
// Storage and network completion frames may arrive after the call returns.
// Keep this module free of npm imports so bare-Node Wasm host tests can import it without `node_modules`.
import { checkShutdown } from "./pion-directory.ts";
import type { LoadIroh } from "./pion-iroh.ts";
import { pionNetwork } from "./pion-network.ts";
import type { PendingStorage, PionMemory } from "./pion-host.ts";

export type ShellCrypto = {
  ask(op: string, args: Record<string, unknown>): { value: unknown } | undefined;
};
export type ShellZstdStream = {
  push(input: Uint8Array, most: number): { bytes: Uint8Array<ArrayBuffer>; whole: boolean };
};
export type ShellZstd = {
  unpack(input: Uint8Array, most: number): Uint8Array<ArrayBuffer>;
  open(): ShellZstdStream;
};

type Value = number | string | null | Uint8Array;
type Budget = { steps?: number; ms?: number; yield?: boolean };
type Within<T> = { done: T } | { preempted: unknown } | { refused: string };
type Meter = {
  readonly totalCalls: number;
  readonly totalUs: number;
  turn(sinceMs: number): unknown;
  table(take: boolean): unknown;
};
export type Database = {
  beginStep(budget: Budget): Within<null>;
  endStep(commit: boolean): { steps: number } | { preempted: unknown };
  readonly stepPreempted: unknown;
  execWithin(budget: Budget, sql: string): Within<void>;
  exec(sql: string): void;
  run(sql: string, params: Value[]): number;
  all(sql: string, params: Value[]): Value[][];
  runWithin(budget: Budget, sql: string, params: Value[]): Within<number>;
  allWithin(budget: Budget, sql: string, params: Value[]): Within<Value[][]>;
  /// `sql.all.bin`'s frame of `all`'s rows (wasm-sql.ts `BinFrame`), where the database can make one (`binRows`).
  allBin?(sql: string, params: Value[]): Uint8Array;
  allBinWithin?(budget: Budget, sql: string, params: Value[]): Within<Uint8Array>;
  readonly binRows?: boolean;
  inTransaction(): boolean;
  close(): void;
};
type Result<T> = T | Promise<T>;
type Storage = {
  get(key: string): Result<Uint8Array | undefined>;
  set(key: string, data: Uint8Array): Result<void>;
  delete(key: string): Result<void>;
};
type Args = Record<string, unknown>;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function param(v: unknown): Value {
  if (v === null || typeof v === "number" || typeof v === "string") return v;
  if (typeof v === "boolean") return Number(v);
  if (Array.isArray(v)) return Uint8Array.from(v);
  return JSON.stringify(v);
}

function string(v: unknown) {
  if (typeof v !== "string") throw new Error("Expected a string");
  return v;
}

function message(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

// shell_pion.c bsh_frame: an empty byte payload is different from no payload.
function frame(id: bigint, text: string, bytes?: Uint8Array, failed = false) {
  const data = encoder.encode(text);
  const answer = new Uint8Array(13 + data.length + (bytes?.length ?? 0));
  const header = new DataView(answer.buffer);
  header.setBigUint64(0, id, true);
  header.setUint8(8, failed ? 2 : bytes ? 1 : 0);
  header.setUint32(9, data.length, true);
  answer.set(data, 13);
  if (bytes) answer.set(bytes, 13 + data.length);
  return answer;
}

async function verifiedFrame(id: bigint, value: Uint8Array, sha256: string, subtle: SubtleCrypto) {
  // The storage view can change or detach while WebCrypto runs. Reply with exactly what we hash.
  const bytes = new Uint8Array(value);
  let digest: ArrayBuffer;
  try {
    digest = await subtle.digest("SHA-256", bytes);
  } catch {
    return frame(id, "{}", bytes);
  }
  const actual = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  return actual === sha256 ? frame(id, '{"verified":true}', bytes) : frame(id, '{"damaged":true}');
}

export type PionShellOptions = {
  loadIroh?: LoadIroh;
  deleteDatabase?: (mem: PionMemory, dir: string, name: string) => void;
  crypto?: ShellCrypto;
  zstd?: ShellZstd;
};

export function pionShell(
  mem: PionMemory,
  dir: string,
  storage: Storage,
  open: (name: string) => Result<Database>,
  meter: Meter,
  wake: () => void,
  pendingStorage?: PendingStorage,
  options?: PionShellOptions,
) {
  const { loadIroh, deleteDatabase, crypto: shellCrypto, zstd: shellZstd } = options ?? {};
  let started = false;
  let generation = 0;
  const network = pionNetwork(frame, loadIroh);
  let waitingForAnswer: (() => void) | undefined;
  let next = 0;
  const dbs = new Map<number, { name: string; db: Database }>();
  const zstdStreams = new Map<number, ShellZstdStream>();
  const failedCloses = new Set<string>();
  let opening = false;
  const answers: { bytes: Uint8Array; call: Promise<unknown> | undefined }[] = [];
  // A timer deadline of -1 says nothing about shell replies. Wake once off the Wasm stack,
  // clearing the ticket first so a reply made during the wake gets its own turn (core_pion.c).
  // Stopping invalidates the ticket, even if this same instance starts again on the same stack.
  let pending: symbol | undefined;
  function notify() {
    if (!started || pending) return;
    const ticket = pending = Symbol();
    queueMicrotask(() => {
      if (pending !== ticket) return;
      pending = undefined;
      wake();
    });
  }
  function take(out: bigint) {
    const answer = answers.shift();
    const ptr = mem.answer(answer?.bytes, out);
    if (answer?.call) pendingStorage?.delivered(answer.call);
    return ptr;
  }
  function enqueue(bytes: Uint8Array, call?: Promise<unknown>) {
    answers.push({ bytes, call });
    waitingForAnswer?.();
    notify();
  }

  let waiting = 0n;
  function queued() {
    if (!waiting) throw new Error("Missing Pion queue counter");
    const bytes = mem.view(waiting, 8n);
    return new DataView(bytes.buffer, bytes.byteOffset, 8).getBigInt64(0, true);
  }
  function ask(op: string, text: string) {
    if (!started) throw new Error("the shell is not started");
    if (op === "fetch.cancel") return { value: network.cancel(text) };
    const args: Args = JSON.parse(text);
    if (op === "tap.opus" || op === "istream.datagrams" || op.startsWith("iroh.") || op.startsWith("conn.")) {
      return { value: network.ask(op, args) };
    }
    if (op.startsWith("crypto.") && shellCrypto) {
      const answered = shellCrypto.ask(op, args);
      if (answered !== undefined) return answered;
    }
    if (op === "sql.total") return { value: { calls: meter.totalCalls, us: meter.totalUs } };
    if (op === "sql.turn") return { value: meter.turn(performance.now() - Number(args.ms ?? 0)) };
    if (op === "sql.meter") {
      if ("strict" in args || "waiting" in args) throw new Error("Unsupported SQL meter test controls");
      return { value: meter.table(args.take === true) };
    }
    if (op === "sql.open" || op === "sql.delete") {
      if (op === "sql.delete" && !deleteDatabase) throw new Error("no operation sql.delete");
      const name = string(args.name);
      if (opening) throw new Error("Database open in progress");
      // SAH pool files have one writer. Keep the original handle until the core closes it.
      if (name !== ":memory:") {
        if (failedCloses.has(name)) throw new Error("Database close failed");
        for (const entry of dbs.values()) {
          if (entry.name === name) throw new Error("Database already open");
        }
      }
      if (op === "sql.delete") {
        deleteDatabase!(mem, dir, name);
        return { value: null };
      }
      function keep(db: Database) {
        dbs.set(++next, { name, db });
        return { value: { id: next } };
      }
      const result = open(name);
      if (!(result instanceof Promise)) return keep(result);
      if (!mem.suspending) {
        void result.then(db => db.close(), () => {});
        throw new Error("Asynchronous database opens require JSPI");
      }
      const ticket = generation;
      opening = true;
      return result.then(db => {
        if (ticket !== generation) {
          db.close();
          return;
        }
        opening = false;
        return keep(db);
      }, error => {
        if (ticket === generation) opening = false;
        throw error;
      });
    }
    const id = args.id;
    if (typeof id !== "number" || !dbs.has(id)) throw new Error("Invalid database handle");
    const { db, name } = dbs.get(id)!;
    if (op === "sql.all.bin") {
      // (a database that cannot frame rows says so as an old host does: the core reads JSON rows from then on)
      if (!db.allBin || !db.allBinWithin || db.binRows === false) throw new Error("no operation sql.all.bin");
      if (args.named === true) return { refused: "named" };
    }
    if (op === "sql.close") {
      dbs.delete(id);
      try { db.close() } catch (error) {
        if (deleteDatabase) failedCloses.add(name);
        throw error;
      }
      return { value: null };
    }
    if (op === "sql.inTransaction") return { value: db.inTransaction() };
    const budget = args.budget as Budget | undefined;
    if (op === "sql.begin") {
      const begun = db.beginStep(budget ?? {});
      return "done" in begun ? { value: null } : begun;
    }
    if (op === "sql.end") return { value: db.endStep(args.commit === true) };
    if (db.stepPreempted) return { preempted: db.stepPreempted };
    try {
      return statement(db, op, args, budget);
    } catch (e) {
      if (db.stepPreempted) return { preempted: db.stepPreempted };
      throw e;
    }
  }

  function statement(db: Database, op: string, args: Args, budget: Budget | undefined) {
    const sql = string(args.sql);
    const params = Array.isArray(args.params) ? args.params.map(param) : [];
    switch (op) {
      case "sql.exec": {
        const result = budget ? db.execWithin(budget, sql) : { done: db.exec(sql) };
        return "done" in result ? { value: null } : result;
      }
      case "sql.run": {
        if (!budget) return { value: db.run(sql, params) };
        const result = db.runWithin(budget, sql, params);
        return "done" in result ? { value: result.done } : result;
      }
      case "sql.all": {
        const result = budget ? db.allWithin(budget, sql, params) : { done: db.all(sql, params) };
        if (!("done" in result)) return result;
        return { value: result.done.map(row => row.map(v => v instanceof Uint8Array ? [...v] : v)) };
      }
      case "sql.all.bin": {
        // (the frame alone, its first byte 0, where a JSON answer's is '{': shell_native.pion `native_asks_bin`)
        const result = budget ? db.allBinWithin!(budget, sql, params) : { done: db.allBin!(sql, params) };
        return "done" in result ? result.done : result;
      }
      default: throw new Error("no operation " + op);
    }
  }
  function complete<T>(value: Result<T>, encode: (result: T) => Result<Uint8Array>) {
    return value instanceof Promise ? value.then(encode) : encode(value);
  }
  function call(id: bigint, op: string, args: Args, payload: Uint8Array<ArrayBuffer> | undefined) {
    if (!started) throw new Error("the shell is not started");
    if (op.startsWith("iroh.") || op.startsWith("conn.") || op.startsWith("istream.")) {
      return network.iroh(id, op, args, payload);
    }
    switch (op) {
      case "ws.open":
      case "ws.next":
      case "ws.send":
      case "ws.close":
      case "fetch":
      case "stream.open":
      case "stream.read":
      case "stream.close":
        return network.call(id, op, args, payload);
      case "storage.get": {
        const { sha256 } = args;
        return complete(storage.get(string(args.key)), value => {
          if (value === undefined) return frame(id, '{"none":true}');
          if (typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256)) {
            const subtle = globalThis.crypto?.subtle;
            if (typeof subtle?.digest === "function") return verifiedFrame(id, value, sha256, subtle);
          }
          return frame(id, "{}", value);
        });
      }
      case "storage.set":
        return complete(storage.set(string(args.key), payload ?? new Uint8Array()), () => frame(id, "{}"));
      case "storage.delete":
        return complete(storage.delete(string(args.key)), () => frame(id, "{}"));
      case "zstd.unpack": {
        if (!shellZstd) throw new Error("no operation " + op);
        const most = args.most;
        if (typeof most !== "number" || !Number.isSafeInteger(most) || most < 0) throw new Error("most is required");
        const bytes = shellZstd.unpack(payload ?? new Uint8Array(0), most);
        return frame(id, "{}", bytes);
      }
      case "zstd.open": {
        if (!shellZstd) throw new Error("no operation " + op);
        const handle = ++next;
        zstdStreams.set(handle, shellZstd.open());
        return frame(id, JSON.stringify({ id: handle }));
      }
      case "zstd.push": {
        if (!shellZstd) throw new Error("no operation " + op);
        const handle = args.id;
        if (typeof handle !== "number" || !zstdStreams.has(handle)) throw new Error("no handle " + String(handle));
        const most = args.most === undefined ? Number.MAX_SAFE_INTEGER : args.most;
        if (typeof most !== "number" || !Number.isSafeInteger(most) || most < 0) throw new Error("invalid zstd output limit");
        const { bytes, whole } = zstdStreams.get(handle)!.push(payload ?? new Uint8Array(0), most);
        return frame(id, JSON.stringify({ whole }), bytes);
      }
      case "zstd.close": {
        if (!shellZstd) throw new Error("no operation " + op);
        const handle = args.id;
        if (typeof handle !== "number" || !Number.isSafeInteger(handle)) throw new Error("missing id");
        zstdStreams.delete(handle);
        return frame(id, "{}");
      }
      default: throw new Error("no operation " + op);
    }
  }
  function reject(id: bigint, reason: string, call?: Promise<unknown>) {
    enqueue(frame(id, reason, undefined, true), call);
  }
  // Both the Wasm import and the lock owner's fallback retire this shell.
  function shutdown() {
    if (!started) return;
    started = false;
    generation++;
    waitingForAnswer?.();
    pending = undefined;
    waiting = 0n;
    answers.length = 0;
    zstdStreams.clear();
    network.shutdown();
    opening = false;
    const errors: unknown[] = [];
    for (const [id, { db }] of dbs) {
      dbs.delete(id);
      try { db.close() } catch (e) { errors.push(e) }
    }
    checkShutdown(errors);
  }
  const imports = {
    bsh_start(path: bigint) {
      if (started || !dir || mem.cstr(path) !== dir) return 0;
      started = true;
      return 1;
    },
    bsh_stop: shutdown,
    bsh_set_waiting(word: bigint) {
      if (word) mem.view(word, 8n);
      waiting = word;
    },
    mb_core_queued: queued,
    bsh_now: () => BigInt(Math.floor(performance.now())),
    bsh_random(n: number) {
      if (n <= 0) return 0n;
      const ptr = mem.alloc(BigInt(n));
      const bytes = mem.view(ptr, BigInt(n));
      for (let i = 0; i < n; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
      return ptr;
    },
    bsh_free: mem.free,
    bsh_ask(op: bigint, json: bigint, len: bigint, out: bigint) {
      const name = mem.cstr(op);
      const text = decoder.decode(mem.view(json, len));
      const ticket = generation;
      // Do not retain a view into Wasm across reserve(). A stopped shell no longer owns out.
      const answer = (reply: unknown) => ticket === generation
        ? mem.answer(reply instanceof Uint8Array ? reply : encoder.encode(JSON.stringify(reply)), out) : 0n;
      const failed = (error: unknown) => answer({ error: message(error) });
      let reply;
      try {
        reply = ask(name, text);
      } catch (error) {
        return failed(error);
      }
      return reply instanceof Promise ? reply.then(answer, failed) : answer(reply);
    },
    bsh_call(id: bigint, op: bigint, json: bigint, len: bigint, ptr: bigint, size: bigint, has: number) {
      const name = mem.cstr(op);
      const text = decoder.decode(mem.view(json, len));
      const payload = has ? mem.view(ptr, size).slice() : undefined;
      try {
        const ticket = generation;
        const result = call(id, name, JSON.parse(text), payload);
        if (result instanceof Promise) {
          const stored = name.startsWith("storage.") ? result : undefined;
          if (stored) pendingStorage?.issued(stored);
          result.then(
            answer => { if (ticket === generation) enqueue(answer, stored) },
            error => { if (ticket === generation) reject(id, message(error), stored) },
          );
        } else enqueue(result);
      } catch (e) {
        reject(id, message(e));
      }
    },
    bsh_wait(ms: bigint, out: bigint) {
      if (answers.length || ms === 0n) return take(out);
      if (!pendingStorage || ms < 0n) throw new Error("A worker cannot block for a pending shell reply");
      if (waitingForAnswer) throw new Error("Concurrent shell wait");
      const ticket = generation;
      return new Promise<bigint>((resolve, rejectWait) => {
        const timer = setTimeout(finish, Number(ms));
        waitingForAnswer = finish;
        function finish() {
          clearTimeout(timer);
          waitingForAnswer = undefined;
          try {
            // Memory may have grown while suspended. Never touch a prior generation's output.
            resolve(ticket === generation ? take(out) : 0n);
          } catch (e) {
            rejectWait(e);
          }
        }
      });
    },
  };
  return { imports, reject, notify, shutdown };
}
