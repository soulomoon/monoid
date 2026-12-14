// The core on a native shell that is not Node (the Android app's: Hermes in C++, its IO in Rust, apps/android/core):
// the Host and the iroh over one narrow bridge. The JS asks for an operation by name with JSON and maybe bytes; the
// shell does it on its own threads and answers (`complete`) with JSON and maybe bytes. What the shell does is what
// the Rust core's native host did (HTTP, the cloud's WebSocket, files per storage key and `core.db`, TCP to adbd) and what the
// station's addon does for Node (iroh), so a phone moving from the Rust core keeps its files. The accounts' databases
// are SQLite in the shell, used synchronously (the `sql.*` calls), files `databases/<name>.db` beside the former
// `core.db`, which is only read (`db.read`), once.
//
// Operations (`op`, its JSON → its answer):
//   fetch {url, method, headers} + body → {status, headers} + body
//   stream.open {url, method, headers} + body → {status, headers, id}; stream.read {id} → bytes, or {end}; stream.close {id}
//   ws.open {url, protocols, binary?, control?} → {id}; ws.next {id} → {text}, {binary} and its bytes (only where `binary` was
//   asked: else such a frame is let go), {ping} or {pong} (only where `control` was asked), or {end}; ws.send {id, text} or {id} and its bytes; ws.ping {id}; ws.close {id}
//   storage.get {key, sha256?} → bytes (with {verified} when sha256 matched), {damaged} or {none}; storage.set {key} + value; storage.delete {key}
//   kept.read {at, start, end} → bytes or {none} — a file the app saved where the person keeps files, read back
//     (`at` as the system named it: a path; on Android a content address), answered by the app (Apple: apple_core.mm;
//     Android: CoreHost; Windows: win_core.c)
//   kept.stage {name, offset} + bytes → {path, size} — a file a station sends this phone, written where its adb shell
//     reads (Android: CoreHost); offset -1 only asks
//   secure.get {key, user, reason?} → bytes or {none}; secure.getMany {keys, user, reason?} → {sizes} + bytes;
//     secure.set {key, user} + value; secure.delete {key}; secure.ask {reason} — answered by the app (Kotlin: the
//     Keystore, and the prompt when `user` or asked), not the shell ("设备上的钥匙")
//   db.read {table, from, to} → {keys, sizes} + the values one after another (the former records store, read once)
//   tcp.open {port} → {id}; tcp.read {id} → bytes or {end}; tcp.write {id} + bytes; tcp.end {id}; tcp.close {id}
//   adb.pair {port, code}; adb.hold {port} (fails `unpaired` while adbd does not take the key); adb.state {} → {port};
//     adb.open {} → {id}, read and written as a tcp one: this device's own adb session (the shell's adb.rs)
//   listen.open {port, host} → {id} (fails when the port is taken there); listen.next {id} → {request, method, path,
//     headers: [[name, value]]} + the body, or {end}; listen.respond {id, request, status, headers} + body;
//     listen.close {id} — a login's loopback listener, answered by the app (Kotlin:
//  Loopback.kt, where the app keeps itself running while it listens), not the shell
//   picked.read {file, start, end} → bytes; picked.hash {file} → {sha256}; picked.release {file} — a file picked in
//     the app, read a part at a time as it goes up (`composer.add` with `blob: {hostFile, size, type}`; a drive's
//     `drive.upload.part` with it, let go of by `drive.upload.release`) and named by
//  its content first (a station that has it already copies its own), answered by the app.
//     Or held whole by the app and handed over with the call, its bytes beside it (`blob: {hostBytes: [start,
//     length], type, sha256}`: mbui's app, whose picked files are read whole), read from those as it goes up
//   reset {} — the connections kept for requests are taken for gone
//   zstd.open {} → {id}; zstd.push {id} + bytes → {whole} + what they make; zstd.close {id} — a station's reply taken
//     apart in the shell (libzstd), not in JS (Host.unzstd)
//   iroh.bind {relayUrls, lookup, dht?, relayOnly, alpns: [hex]} + key → {id}; iroh.connect {id, addr, additional: [hex]} +
//     alpn → {id}; iroh.accept {id} → {id, alpn: hex} (the next connection coming, its handshake done; {end} once the
//     endpoint is gone); iroh.networkChange {id}; iroh.setRelayEntries {id, entries}; iroh.disabledRelays {id, peer, relays};
//     iroh.insertRelay {id, url, token?}; iroh.removeRelay {id, url}; iroh.close {id}
//   conn.openBi / conn.acceptBi / conn.openUni {id} → {id} (acceptBi: {end} once gone); conn.closed {id} → reason;
//     conn.close {id, code, reason}
//   istream.read {id} → bytes or {end}; istream.write {id} + bytes; istream.finish {id}; istream.stopped {id} → {code};
//     istream.reset {id, code}; istream.tap {id, call} + what was read past the reply → {tapped} (a remote screen's
//     picture and sound said to the app by the shell itself, where its host gave it a way to: Apple's)
// And at once (`callSync`, answering {value} or {error}): sql.open {name} → {id} (`:memory:` one in memory);
//   sql.exec {id, sql}; sql.run {id, sql, params} → changes; sql.all {id, sql, params} → rows (arrays);
//   sql.close {id}; sql.delete {name}; storage.path {key} → the file it is kept in, or null while none is;
//   fetch.cancel {id} → whether the pending call (a fetch, iroh.connect's dial) was cancelled (a call id, not a handle);
//   iroh.endpointId {id}; iroh.addAddr {id, addr};
//   iroh.relayStatus {id}; conn.remoteId {id};
//   conn.closeReason {id}; conn.paths {id}; conn.stats {id}; release {id} (a handle let go); text.collate {names} →
//   each one's place in the order people read them (the system's collation; a shell without it: an error, and the
//   core orders them by hand); ed25519.sign {seed, message} (hex) → {publicKey, signature} (hex; a shell without it:
//   an error, and the core signs in JS: Host.ed25519Sign); crypto.verify {alg, key, signature, message} (hex) → whether
//   it is (libcrux's; a shell without it: an error, and the core checks in JS: Host.verify).
import type { Recorder } from "../record.ts";
import { Deferred, Effect, Fiber, type Scope } from "effect";
import { type Boot, Core } from "../core.ts";
import { FileSource } from "../file-source.ts";
import { HostError } from "../error.ts";
import type { CloseReason, Iroh, IrohAddr, IrohConnection, IrohEndpoint, IrohPath, IrohStats, IrohStream } from "../iroh.ts";
import { createAccessCache } from "../iroh-access.ts";
import { SOCKET_PING, SOCKET_PING_MS, type DbRange, type DuplexSocket, type Host, type HttpRequest, type HttpResponse, type LoopbackRequest, type Pull, type Sql, type SqlRow, type SqlValue, type StreamResponse, type TcpConnection, type SqlError, type Unzstd, sqlError, type SqlBudget, type SqlPreempted, type SqlWithin, type SqlMeterTable, type SqlTurnTop, SqlOutOfBudget } from "../host.ts";
import type { ClientId, CoreMessage } from "../protocol.ts";
import { t } from "../i18n.ts";
import { sqlTimed } from "../spent.ts";
import { service } from "../trace.ts";
import { laterSleep } from "../runtime.ts";

/// What the shell gives the JS.
export interface Native {
  /// Starts operation `id`; its answer comes to `Bridge.complete`.
  call(id: number, op: string, json: string, bytes: Uint8Array | null): void;
  /// An operation answered at once (JSON).
  callSync(op: string, json: string): string;
  /// What the core says to one UI.
  emit(client: number, json: string): void;
  /// What the core says to one UI with bytes beside it (a screen view's frame, protocol.ts): the JSON without them.
  emitBytes(client: number, json: string, bytes: Uint8Array): void;
  now(): number;
  monotonic(): number;
  utcOffset(atMs: number): number;
  random(buf: Uint8Array): void;
  /// The app's performance record, where it keeps one (record.ts): whether it is kept now, a line into it.
  recording?(): boolean;
  record?(line: string): void;
}

type Answer = { json: unknown; bytes: Uint8Array | null };
type Waiting = { resolve(a: Answer): void; reject(e: HostError): void };

/// The JS end of the bridge: what is waiting on the shell, by id.
export class Bridge {
  readonly native: Native;
  #next = 1;
  readonly #waiting = new Map<number, Waiting>();
  readonly #orphanedBinds = new Set<number>();
  readonly #orphanedStreams = new Set<number>();
  readonly #orphanedWs = new Set<number>();

  constructor(native: Native) {
    this.native = native;
  }

  /// Operation `op`; interrupted, its answer is let go. A fetch and a dial (iroh.connect) are also cancelled in the
  /// shell: dropping only this waiter would leave its HTTP exchange alive through every subsequent retry on a weak
  /// network, and a dial retransmitting for ten minutes. An interrupted `iroh.bind` or stream open/accept cannot be
  /// cancelled mid-flight, so its late handle is closed/reset as soon as the shell completes it. `givenUp`: once it
  /// succeeds, the call is cancelled in the shell (`fetch.cancel`) and its answer still waited for, the cancellation's
  /// error or what came first.
  call(op: string, json: unknown, bytes: Uint8Array | null = null, givenUp?: Effect.Effect<void>): Effect.Effect<Answer, HostError> {
    return Effect.suspend(() => {
      const id = this.#next++;
      // A shell from before fetch.cancel says an error; it still completes the call on its own as before.
      const cancel = () => void this.native.callSync("fetch.cancel", JSON.stringify({ id }));
      const answer = Effect.callback<Answer, HostError>((resume) => {
        this.#waiting.set(id, { resolve: (a) => resume(Effect.succeed(a)), reject: (e) => resume(Effect.fail(e)) });
        this.native.call(id, op, JSON.stringify(json ?? {}), bytes);
        return Effect.sync(() => {
          if (this.#waiting.delete(id)) {
            if (op === "fetch" || op === "iroh.connect") cancel();
            else if (op === "iroh.bind") this.#orphanedBinds.add(id);
            else if (op === "conn.openBi" || op === "conn.openUni" || op === "conn.acceptBi") this.#orphanedStreams.add(id);
            else if (op === "ws.open") this.#orphanedWs.add(id);
          }
        });
      });
      if (givenUp === undefined) return answer;
      return Effect.gen(function* () {
        const told = yield* Effect.forkChild(Effect.andThen(givenUp, Effect.sync(cancel)));
        return yield* Effect.ensuring(answer, Fiber.interrupt(told));
      });
    });
  }

  sync(op: string, json: unknown): unknown {
    const out = this.native.callSync(op, JSON.stringify(json ?? {}));
    const parsed = JSON.parse(out) as { error?: string; value?: unknown; preempted?: SqlPreempted; refused?: string };
    if (typeof parsed.error === "string") throw new HostError(parsed.error);
    // (only a call that gave a budget, or one inside a step that ran out: sql.rs `SqlFail`)
    if (parsed.preempted !== undefined) throw new SqlOutOfBudget(parsed.preempted);
    if (typeof parsed.refused === "string") throw new SqlRefused(parsed.refused);
    return parsed.value;
  }

  /// The shell's answer to `id`: `error` set when it failed.
  complete(id: number, json: string | null, error: string | null, bytes: Uint8Array | null): void {
    const w = this.#waiting.get(id);
    if (!w) {
      if (this.#orphanedBinds.delete(id) && error === null && json !== null && json !== "") {
        try {
          const parsed = JSON.parse(json) as { id?: unknown };
          if (typeof parsed?.id === "number") {
            this.native.call(this.#next++, "iroh.close", JSON.stringify({ id: parsed.id, forget: true }), null);
          }
        } catch {
          // Ignore malformed JSON from a late orphaned bind answer.
        }
      } else if (this.#orphanedStreams.delete(id) && error === null && json !== null && json !== "") {
        try {
          const parsed = JSON.parse(json) as { id?: unknown };
          if (typeof parsed?.id === "number") {
            this.native.call(this.#next++, "istream.reset", JSON.stringify({ id: parsed.id, code: 0 }), null);
          }
        } catch {
          // Ignore malformed JSON from a late orphaned stream answer.
        }
      } else if (this.#orphanedWs.delete(id) && error === null && json !== null && json !== "") {
        try {
          const parsed = JSON.parse(json) as { id?: unknown };
          if (typeof parsed?.id === "number") {
            this.native.call(this.#next++, "ws.close", JSON.stringify({ id: parsed.id }), null);
          }
        } catch {
          // Ignore malformed JSON from a late orphaned ws.open answer.
        }
      }
      return;
    }
    this.#waiting.delete(id);
    if (error !== null) w.reject(new HostError(error));
    else w.resolve({ json: json === null || json === "" ? null : JSON.parse(json), bytes });
  }
}

type J = any;

/// Bytes put one after another, and their sizes.
function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));

/// A pull over a shell operation that answers bytes, or `{end}`.
function pullBytes(bridge: Bridge, op: string, id: number): Pull<Uint8Array> {
  return { take: Effect.map(bridge.call(op, { id }), (a) => ((a.json as J)?.end === true ? null : (a.bytes ?? new Uint8Array(0)))) };
}

/// A socket the shell opened with `op` (a port of this machine's, a station's session on its adb), closed with the scope.
function socketOf(bridge: Bridge, op: string, args: J): Effect.Effect<TcpConnection, HostError, Scope.Scope> {
  return Effect.gen(function* () {
    const opened = yield* Effect.acquireRelease(bridge.call(op, args), (a) => Effect.ignore(bridge.call("tcp.close", { id: (a.json as J).id }), { log: "Unhandled", message: "tcp closed" }));
    const id = (opened.json as J).id as number;
    return {
      read: pullBytes(bridge, "tcp.read", id),
      write: (bytes: Uint8Array) => Effect.asVoid(bridge.call("tcp.write", { id }, bytes)),
      end: () => void Effect.runFork(Effect.ignore(bridge.call("tcp.end", { id }))),
    };
  });
}

export class BridgeHost implements Host {
  /// The app's performance record, where the engine keeps one (record.ts).
  get recorder(): Recorder | undefined {
    const n = this.#bridge.native;
    if (n.recording === undefined || n.record === undefined) return undefined;
    return { on: () => n.recording!(), line: (text) => n.record!(text) };
  }
  readonly #bridge: Bridge;
  readonly #origin: string;
  readonly #beta: boolean;

  constructor(bridge: Bridge, cloudOrigin: string, beta: boolean) {
    this.#bridge = bridge;
    this.#origin = cloudOrigin.replace(/\/+$/, "");
    this.#beta = beta;
  }

  /// The shell's collation (`text.collate`), until it says it has none.
  #collates = true;
  collate(names: readonly string[]): number[] | null {
    if (!this.#collates || names.length < 2) return null;
    try {
      const at = this.#bridge.sync("text.collate", { names });
      if (Array.isArray(at) && at.length === names.length && at.every((n) => typeof n === "number")) return at as number[];
    } catch {
      // A shell from before it.
    }
    this.#collates = false;
    return null;
  }

  /// The shell's signature check (`crypto.verify`: libcrux, `crypto.mldsa87Verify`: FIPS 204), until it says it has none.
  #verifies = true;
  #verifiesMlDsa87 = true;
  verify(alg: "Ed25519" | "ES256" | "ES256-der" | "ML-DSA-87", key: Uint8Array, signature: Uint8Array, message: Uint8Array): boolean | null {
    if (alg === "ML-DSA-87") {
      if (!this.#verifiesMlDsa87) return null;
      try {
        const out = this.#bridge.sync("crypto.mldsa87Verify", {
          publicKey: hex(key),
          signature: hex(signature),
          message: hex(message),
        });
        if (typeof out === "object" && out !== null && typeof (out as { ok?: unknown }).ok === "boolean") {
          return (out as { ok: boolean }).ok;
        }
      } catch {
        // A shell from before crypto.mldsa87Verify: fall back to @noble/post-quantum.
      }
      this.#verifiesMlDsa87 = false;
      return null;
    }
    if (!this.#verifies) return null;
    try {
      const out = this.#bridge.sync("crypto.verify", { alg, key: hex(key), signature: hex(signature), message: hex(message) });
      if (typeof out === "boolean") return out;
    } catch {
      // A shell from before it.
    }
    this.#verifies = false;
    return null;
  }

  /// The shell's Argon2id (`crypto.argon2id`), until it says it has none.
  #argon2 = true;
  argon2id(password: Uint8Array, salt: Uint8Array, opts: { iterations: number; memoryKiB: number; parallelism: number; length: number }): Uint8Array | null {
    if (!this.#argon2) return null;
    try {
      const out = this.#bridge.sync("crypto.argon2id", {
        password: hex(password),
        salt: hex(salt),
        iterations: opts.iterations,
        memoryKiB: opts.memoryKiB,
        parallelism: opts.parallelism,
        length: opts.length,
      });
      if (typeof out === "string") return unhex(out);
    } catch {
      // A shell from before it.
    }
    this.#argon2 = false;
    return null;
  }

  /// The shell's PBKDF2-HMAC-SHA256 (`crypto.pbkdf2Sha256`), until it says it has none.
  #pbkdf2 = true;
  pbkdf2Sha256(password: Uint8Array, salt: Uint8Array, iterations: number, length: number): Uint8Array | null {
    if (!this.#pbkdf2) return null;
    try {
      const out = this.#bridge.sync("crypto.pbkdf2Sha256", { password: hex(password), salt: hex(salt), iterations, length });
      if (typeof out === "string") return unhex(out);
    } catch {
      // A shell from before it.
    }
    this.#pbkdf2 = false;
    return null;
  }

  /// The shell's Ed25519 (`ed25519.sign`), until it says it has none.
  #signs = true;
  ed25519Sign(seed: Uint8Array, message: Uint8Array): { publicKey: Uint8Array; signature: Uint8Array } | null {
    if (!this.#signs) return null;
    try {
      const out = this.#bridge.sync("ed25519.sign", { seed: hex(seed), message: hex(message) }) as J;
      if (typeof out?.publicKey === "string" && typeof out?.signature === "string") return { publicKey: unhex(out.publicKey), signature: unhex(out.signature) };
    } catch {
      // A shell from before it.
    }
    this.#signs = false;
    return null;
  }

  /// The shell's ML-DSA-87 (`crypto.mldsa87Keygen` / `crypto.mldsa87Sign`), until it says it has none.
  #mldsa87 = true;
  mldsa87Keygen(seed: Uint8Array): Uint8Array | null {
    if (!this.#mldsa87) return null;
    try {
      const out = this.#bridge.sync("crypto.mldsa87Keygen", { seed: hex(seed) }) as J;
      if (typeof out?.publicKey === "string") return unhex(out.publicKey);
    } catch {
      // A shell from before it.
    }
    this.#mldsa87 = false;
    return null;
  }

  mldsa87Sign(seed: Uint8Array, message: Uint8Array): Uint8Array | null {
    if (!this.#mldsa87) return null;
    try {
      const out = this.#bridge.sync("crypto.mldsa87Sign", { seed: hex(seed), message: hex(message) }) as J;
      if (typeof out?.signature === "string") return unhex(out.signature);
    } catch {
      // A shell from before it.
    }
    this.#mldsa87 = false;
    return null;
  }

  cloudOrigin(): string {
    return this.#origin;
  }
  beta(): boolean {
    return this.#beta;
  }
  testChannel(): boolean {
    return this.#beta;
  }

  fetch(request: HttpRequest): Effect.Effect<HttpResponse, HostError> {
    return Effect.map(this.#bridge.call("fetch", { url: request.url, method: request.method, headers: request.headers }, request.body ?? null), (a) => ({
      status: (a.json as J).status,
      headers: (a.json as J).headers,
      body: a.bytes ?? new Uint8Array(0),
    }));
  }

  fetchStream(request: HttpRequest): Effect.Effect<StreamResponse, HostError, Scope.Scope> {
    const bridge = this.#bridge;
    return Effect.gen(function* () {
      const opened = yield* Effect.acquireRelease(bridge.call("stream.open", { url: request.url, method: request.method, headers: request.headers }, request.body ?? null), (a) =>
        Effect.ignore(bridge.call("stream.close", { id: (a.json as J).id }), { log: "Unhandled", message: "stream closed" }),
      );
      const head = opened.json as J;
      return { status: head.status, headers: head.headers, body: pullBytes(bridge, "stream.read", head.id) };
    });
  }

  /// A zstd stream taken apart by the shell, off the core's thread (zstd.open, zstd.push, zstd.close as the scope ends).
  unzstd(): Effect.Effect<Unzstd, HostError, Scope.Scope> {
    const bridge = this.#bridge;
    return Effect.map(
      Effect.acquireRelease(bridge.call("zstd.open", {}), (a) => Effect.ignore(bridge.call("zstd.close", { id: (a.json as J).id }), { log: "Unhandled", message: "zstd closed" })),
      (a): Unzstd => {
        const id = (a.json as J).id as number;
        return { push: (piece) => Effect.map(bridge.call("zstd.push", { id }, piece), (r) => ({ bytes: r.bytes ?? new Uint8Array(0), whole: (r.json as J)?.whole === true })) };
      },
    );
  }

  websocket(url: string, protocols: string[]): Effect.Effect<Pull<string>, HostError, Scope.Scope> {
    const bridge = this.#bridge;
    return Effect.gen(function* () {
      const opened = yield* Effect.acquireRelease(bridge.call("ws.open", { url, protocols }), (a) => Effect.ignore(bridge.call("ws.close", { id: (a.json as J).id }), { log: "Unhandled", message: "socket closed" }));
      const id = (opened.json as J).id as number;
      // The host's ping.
      yield* Effect.forkScoped(Effect.forever(laterSleep(SOCKET_PING_MS).pipe(Effect.andThen(Effect.ignore(bridge.call("ws.send", { id, text: SOCKET_PING }), { log: "Unhandled", message: "socket pinged" })))));
      return { take: Effect.map(bridge.call("ws.next", { id }), (a) => ((a.json as J)?.end === true ? null : String((a.json as J).text))) };
    });
  }

  websocketDuplex(url: string, protocols: string[]): Effect.Effect<DuplexSocket, HostError, Scope.Scope> {
    const bridge = this.#bridge;
    return Effect.uninterruptibleMask((restore) => Effect.gen(function* () {
      const opened = yield* restore(bridge.call("ws.open", { url, protocols, binary: true }));
      const id = (opened.json as J).id as number;
      yield* Effect.addFinalizer(() => Effect.ignore(bridge.call("ws.close", { id }), { log: "Unhandled", message: "socket closed" }));
      return {
        take: Effect.map(bridge.call("ws.next", { id }), ({ json, bytes }) => {
          const frame = json as J;
          if (frame.end === true) return null;
          if (frame.binary === true) return bytes ?? new Uint8Array();
          return String(frame.text);
        }),
        send: (frame) => Effect.asVoid(typeof frame === "string" ? bridge.call("ws.send", { id, text: frame }) : bridge.call("ws.send", { id }, frame)),
      };
    }));
  }

  resetConnections(): void {
    Effect.runFork(Effect.ignore(this.#bridge.call("reset", {})));
  }

  tcp(port: number): Effect.Effect<TcpConnection, HostError, Scope.Scope> {
    return socketOf(this.#bridge, "tcp.open", { port });
  }

  get adb(): NonNullable<Host["adb"]> {
    const bridge = this.#bridge;
    return {
      pair: (port, code) => Effect.asVoid(bridge.call("adb.pair", { port, code })),
      hold: (port) => Effect.asVoid(bridge.call("adb.hold", { port })),
      open: () => socketOf(bridge, "adb.open", {}),
    };
  }

  /// A loopback listener (a login's browser coming back), the app's: a request at a time, each
  /// answered once (the app closes its connection then).
  listen(port: number, host: string): Effect.Effect<Pull<LoopbackRequest>, HostError, Scope.Scope> {
    const bridge = this.#bridge;
    return Effect.gen(function* () {
      if (host !== "127.0.0.1" && host !== "::1") return yield* Effect.fail(new HostError(`not a loopback address: ${host}`));
      const opened = yield* Effect.acquireRelease(bridge.call("listen.open", { port, host }), (a) => Effect.ignore(bridge.call("listen.close", { id: (a.json as J).id }), { log: "Unhandled", message: "listener closed" }));
      const id = (opened.json as J).id as number;
      const request = (a: { json: unknown; bytes: Uint8Array | null }): LoopbackRequest | null => {
        const r = a.json as J;
        if (r?.end === true) return null;
        let answered = false;
        return {
          method: String(r.method),
          path: String(r.path),
          headers: Array.isArray(r.headers) ? (r.headers as unknown[]).filter((h): h is [string, string] => Array.isArray(h) && typeof h[0] === "string" && typeof h[1] === "string") : [],
          body: a.bytes ?? new Uint8Array(0),
          respond: (status, headers, body) => {
            if (answered) return;
            answered = true;
            Effect.runFork(Effect.ignore(bridge.call("listen.respond", { id, request: r.request, status, headers }, body)));
          },
        };
      };
      return { take: Effect.map(bridge.call("listen.next", { id }), request) };
    });
  }

  storageGet(key: string): Effect.Effect<Uint8Array | null, HostError> {
    return Effect.map(this.#bridge.call("storage.get", { key }), (a) => ((a.json as J)?.none === true ? null : (a.bytes ?? new Uint8Array(0))));
  }
  storageGetVerified(key: string, sha256: string): Effect.Effect<{ bytes: Uint8Array; verified: boolean } | "damaged" | null, HostError> {
    return Effect.flatMap(
      this.#bridge.call("storage.get", { key, sha256 }),
      (a): Effect.Effect<{ bytes: Uint8Array; verified: boolean } | "damaged" | null, HostError> => {
        const j = a.json as J;
        if (j?.none === true) return Effect.succeed(null);
        if (j?.damaged === true) return Effect.succeed("damaged");
        if (j?.verified === true) {
          if (a.bytes === null) return Effect.fail(new HostError("storage.get verified without bytes"));
          return Effect.succeed({ bytes: a.bytes, verified: true });
        }
        return Effect.succeed({ bytes: a.bytes ?? new Uint8Array(0), verified: false });
      },
    );
  }
  storageSet(key: string, value: Uint8Array): Effect.Effect<void, HostError> {
    return Effect.asVoid(this.#bridge.call("storage.set", { key }, value));
  }
  savedRead(at: string, start: number, end: number): Effect.Effect<Uint8Array | null, HostError> {
    return Effect.map(this.#bridge.call("kept.read", { at, start, end }), (a) => ((a.json as J)?.none === true ? null : (a.bytes ?? new Uint8Array(0))));
  }
  stage(name: string, offset: number, bytes: Uint8Array): Effect.Effect<{ path: string; size: number }, HostError> {
    return Effect.map(this.#bridge.call("kept.stage", { name, offset }, bytes), (a) => ({ path: String((a.json as J)?.path ?? ""), size: Number((a.json as J)?.size ?? 0) }));
  }
  storageDelete(key: string): Effect.Effect<void, HostError> {
    return Effect.asVoid(this.#bridge.call("storage.delete", { key }));
  }
  /// The shell's file for a key (`storage.path`), until it says it has none.
  #paths = true;
  storagePath(key: string): string | null {
    if (!this.#paths) return null;
    try {
      const path = this.#bridge.sync("storage.path", { key });
      return typeof path === "string" ? path : null;
    } catch {
      // A shell from before it.
      this.#paths = false;
      return null;
    }
  }

  secureGet(key: string, opts: { user: boolean; reason?: string }): Effect.Effect<Uint8Array | null, HostError> {
    return Effect.map(this.#bridge.call("secure.get", { key, user: opts.user, reason: opts.reason ?? "" }), (a) => ((a.json as J)?.none === true ? null : (a.bytes ?? new Uint8Array(0))));
  }
  secureGetMany(keys: readonly string[], opts: { user: boolean; reason?: string }): Effect.Effect<(Uint8Array | null)[], HostError> {
    if (keys.length === 0) return Effect.succeed([]);
    return Effect.catch(
      Effect.map(this.#bridge.call("secure.getMany", { keys: [...keys], user: opts.user, reason: opts.reason ?? "" }), (a) => {
        const sizes = ((a.json as J)?.sizes ?? []) as number[];
        const bytes = a.bytes ?? new Uint8Array(0);
        let at = 0;
        return keys.map((_, i) => {
          const n = sizes[i];
          if (typeof n !== "number" || n < 0) return null;
          return bytes.slice(at, (at += n));
        });
      }),
      (e) => (e.message === "unsupported" ? Effect.forEach(keys, (k) => this.secureGet(k, opts)) : Effect.fail(e)),
    );
  }
  secureSet(key: string, value: Uint8Array, opts: { user: boolean }): Effect.Effect<void, HostError> {
    return Effect.asVoid(this.#bridge.call("secure.set", { key, user: opts.user }, value));
  }
  secureDelete(key: string): Effect.Effect<void, HostError> {
    return Effect.asVoid(this.#bridge.call("secure.delete", { key }));
  }
  /// A host from before `secure.past` (and every one but Apple's, whose Keychain items were named by a home that moves)
  /// answers `unsupported`: none. Any other failure is passed on, not taken as none.
  securePast(key: string): Effect.Effect<Uint8Array[], HostError> {
    return Effect.catch(
      Effect.map(this.#bridge.call("secure.past", { key }), (a) => {
        const sizes = ((a.json as J)?.sizes ?? []) as number[];
        const bytes = a.bytes ?? new Uint8Array(0);
        let at = 0;
        return sizes.map((n) => bytes.slice(at, (at += n)));
      }),
      (e) => (e.message === "unsupported" ? Effect.succeed([]) : Effect.fail(e)),
    );
  }
  secureAsk(reason: string): Effect.Effect<void, HostError> {
    return Effect.asVoid(this.#bridge.call("secure.ask", { reason }));
  }

  legacyRead(range: DbRange): Effect.Effect<[string, Uint8Array][], HostError> {
    return Effect.map(this.#bridge.call("db.read", range), (a) => {
      const { keys, sizes } = a.json as { keys: string[]; sizes: number[] };
      const bytes = a.bytes ?? new Uint8Array(0);
      let at = 0;
      return keys.map((k, i) => {
        const v = bytes.slice(at, at + sizes[i]);
        at += sizes[i];
        return [k, v] as [string, Uint8Array];
      });
    });
  }

  /// The shell sees the app's messages wait while SQLite runs: a budget that gives way does (host-of.ts `sqlYields`).
  readonly sqlYields = true;

  sqlMeter(take = false): SqlMeterTable | null {
    try {
      return this.#bridge.sync("sql.meter", { take }) as SqlMeterTable;
    } catch {
      return null;
    }
  }

  sqlTotal(): { calls: number; us: number } | null {
    try {
      return this.#bridge.sync("sql.total", {}) as { calls: number; us: number };
    } catch {
      return null;
    }
  }

  sqlTurn(ms: number): SqlTurnTop | null {
    try {
      return this.#bridge.sync("sql.turn", { ms }) as SqlTurnTop;
    } catch {
      return null;
    }
  }

  sqlStrict(steps: number): void {
    this.#bridge.sync("sql.meter", { strict: steps });
  }

  openDb(name: string): Effect.Effect<Sql, HostError | SqlError> {
    return Effect.try({ try: () => new BridgeSql(this.#bridge, name), catch: (e) => sqlError(e) });
  }

  memoryDb(): Sql {
    return new BridgeSql(this.#bridge, ":memory:");
  }

  deleteDb(name: string): Effect.Effect<void, HostError> {
    return Effect.try({ try: () => void this.#bridge.sync("sql.delete", { name }), catch: (e) => (e instanceof HostError ? e : new HostError(String(e))) });
  }

  nowMs(): number {
    // Match Date.now() on web and Node: persisted and transmitted wall times use whole milliseconds.
    return Math.floor(this.#bridge.native.now());
  }
  monotonicMs(): number {
    return this.#bridge.native.monotonic();
  }
  utcOffsetMin(atMs: number): number {
    return this.#bridge.native.utcOffset(atMs);
  }
  /// An app's: what it keeps is the device's, not code still.fail cloud serves (lock.ts).
  readonly appKeys = true;

  randomBytes(buf: Uint8Array): void {
    this.#bridge.native.random(buf);
  }
  emit(client: ClientId, message: CoreMessage): void {
    if ("bytes" in message && message.bytes !== undefined) {
      const { bytes, ...rest } = message;
      this.#bridge.native.emitBytes(client, JSON.stringify(rest), bytes);
    } else this.#bridge.native.emit(client, JSON.stringify(message));
  }
}

/// A budget the shell would not run (`refused`): it would have rolled back a transaction another opened.
class SqlRefused extends Error {
  readonly why: string;
  constructor(why: string) {
    super(`refused: ${why}`);
    this.why = why;
  }
}

/// A call under a budget, as `Sql`'s `*Within` say how it ended.
function within<T>(run: () => T): SqlWithin<T> {
  try {
    return { done: run() };
  } catch (e) {
    if (e instanceof SqlOutOfBudget) return { preempted: e.preempted };
    if (e instanceof SqlRefused) return { refused: e.why };
    throw e;
  }
}

/// An account's database in the shell (SQLite, its statements prepared once there and kept), asked synchronously.
export class BridgeSql implements Sql {
  entryGeneration = 0;
  readonly #bridge: Bridge;
  readonly #id: number;
  #closed = false;

  constructor(bridge: Bridge, name: string) {
    this.#bridge = bridge;
    this.#id = (bridge.sync("sql.open", { name }) as { id: number }).id;
  }

  #ask(op: string, json: unknown): unknown {
    try {
      // (a statement counted, a write apart: opening, a step's ends and closing are none)
      const write = op === "sql.run" || op === "sql.exec";
      return write || op === "sql.all" ? sqlTimed(() => this.#bridge.sync(op, json), write) : this.#bridge.sync(op, json);
    } catch (e) {
      // (a statement out of its budget and one refused pass as they are: `within` and the step tell them apart)
      if (e instanceof SqlOutOfBudget || e instanceof SqlRefused) throw e;
      throw sqlError(e);
    }
  }

  allWithin(budget: SqlBudget, sql: string, params: readonly SqlValue[] = []): SqlWithin<SqlRow[]> {
    return within(() => this.#ask("sql.all", { id: this.#id, sql, params, budget }) as SqlRow[]);
  }

  runWithin(budget: SqlBudget, sql: string, params: readonly SqlValue[] = []): SqlWithin<number> {
    if (/\bentry\b/i.test(sql)) this.entryGeneration++;
    return within(() => this.#ask("sql.run", { id: this.#id, sql, params, budget }) as number);
  }

  step<T>(budget: SqlBudget, fn: () => T): SqlWithin<T> {
    const begun = within(() => this.#ask("sql.begin", { id: this.#id, budget }));
    if (!("done" in begun)) return begun as SqlWithin<T>;
    let out: { ok: T } | { err: unknown };
    try {
      out = { ok: fn() };
    } catch (e) {
      out = { err: e };
    }
    const end = this.#ask("sql.end", { id: this.#id, commit: "ok" in out }) as { preempted?: SqlPreempted } | null;
    if (end?.preempted !== undefined) return { preempted: end.preempted };
    if ("err" in out) throw out.err;
    return { done: out.ok };
  }

  exec(sql: string): void {
    if (/\bentry\b/i.test(sql)) this.entryGeneration++;
    this.#ask("sql.exec", { id: this.#id, sql });
  }

  run(sql: string, params: readonly SqlValue[] = []): number {
    if (/\bentry\b/i.test(sql)) this.entryGeneration++;
    return this.#ask("sql.run", { id: this.#id, sql, params }) as number;
  }

  all(sql: string, params: readonly SqlValue[] = []): SqlRow[] {
    return this.#ask("sql.all", { id: this.#id, sql, params }) as SqlRow[];
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#ask("sql.close", { id: this.#id });
  }
}

/// The shell's iroh as the core's (iroh.ts).
/// `now` reads the clock the relay access cache ages by (a test holds it).
export function bridgeIroh(bridge: Bridge, now?: () => number): Iroh {
  const handle = (a: Answer) => (a.json as J).id as number;
  const stream = (id: number): IrohStream => ({
    read: () => Effect.map(bridge.call("istream.read", { id }), (a) => ((a.json as J)?.end === true ? null : (a.bytes ?? new Uint8Array(0)))),
    write: (bytes) => Effect.asVoid(bridge.call("istream.write", { id }, bytes)),
    finish: () => Effect.asVoid(bridge.call("istream.finish", { id })),
    stopped: () => Effect.map(bridge.call("istream.stopped", { id }), (a) => (typeof (a.json as J)?.code === "number" ? (a.json as J).code : null)),
    reset: (code) => void Effect.runFork(Effect.ignore(bridge.call("istream.reset", { id, code }))),
    tap: (call, prefix, cursor) =>
      Effect.map(bridge.call("istream.tap", { id, call, ...(cursor ? { cursor: true } : {}) }, prefix), (a) => ((a.json as J)?.tapped !== true ? false : (a.json as J)?.cursor === true ? ("cursor" as const) : true)),
    receiveMediaDatagrams: (token) => Effect.map(bridge.call("istream.receiveMediaDatagrams", { id, token }), (a) => a.json === true),
  });
  const connection = (id: number, mapPaths: (paths: IrohPath[]) => IrohPath[]): IrohConnection => {
    let closedReason: CloseReason | null = null;
    let closedWait: Deferred.Deferred<CloseReason> | null = null;
    let closeSent = false;
    let forgotten = false;
    let remoteIdCached: string | null = null;
    let lastStats: IrohStats | null = null;

    const snapshotBeforeForget = () => {
      if (remoteIdCached === null) {
        try {
          const r = bridge.sync("conn.remoteId", { id });
          if (r !== null && r !== undefined) remoteIdCached = String(r);
        } catch {}
      }
      try {
        const s = bridge.sync("conn.stats", { id }) as IrohStats | null;
        if (s !== null && s !== undefined) lastStats = s;
      } catch {}
    };

    const forgetOnce = () => {
      if (forgotten) return;
      snapshotBeforeForget();
      forgotten = true;
      void Effect.runFork(Effect.ignore(bridge.call("conn.close", { id, code: 0, reason: "", forget: true })));
    };

    const ensureClosedWatch = (): Effect.Effect<CloseReason> => {
      if (closedReason !== null) return Effect.succeed(closedReason);
      if (closedWait === null) {
        const done = Deferred.makeUnsafe<CloseReason>();
        closedWait = done;
        void Effect.runFork(
          Effect.match(bridge.call("conn.closed", { id }), {
            onSuccess: (a) => {
              const reason = a.json as CloseReason;
              closedReason = reason;
              forgetOnce();
              Deferred.doneUnsafe(done, Effect.succeed(reason));
            },
            onFailure: () => {
              const reason: CloseReason = { kind: "other", reason: "" };
              closedReason = reason;
              Deferred.doneUnsafe(done, Effect.succeed(reason));
            },
          }),
        );
      }
      return Deferred.await(closedWait);
    };

    return {
      remoteId: () => {
        if (remoteIdCached !== null) return remoteIdCached;
        if (forgotten) return "";
        const r = String(bridge.sync("conn.remoteId", { id }));
        remoteIdCached = r;
        return r;
      },
      openBi: () =>
        Effect.suspend(() =>
          forgotten
            ? Effect.fail(new HostError(`connection closed: ${closedReason?.reason ?? ""}`))
            : Effect.map(bridge.call("conn.openBi", { id }), (a) => stream(handle(a))),
        ),
      acceptBi: () =>
        Effect.suspend(() =>
          forgotten
            ? Effect.succeed(null)
            : Effect.orElseSucceed(Effect.map(bridge.call("conn.acceptBi", { id }), (a) => ((a.json as J)?.end === true ? null : stream(handle(a)))), () => null),
        ),
      openUni: () =>
        Effect.suspend(() =>
          forgotten
            ? Effect.fail(new HostError(`connection closed: ${closedReason?.reason ?? ""}`))
            : Effect.map(bridge.call("conn.openUni", { id }), (a) => stream(handle(a))),
        ),
      close: (code, reason) => {
        if (forgotten || closeSent) return;
        closeSent = true;
        void Effect.runFork(Effect.ignore(bridge.call("conn.close", { id, code, reason })));
        if (closedWait === null && closedReason === null) void ensureClosedWatch();
      },
      closeReason: () => {
        if (closedReason !== null) return closedReason;
        if (forgotten) return null;
        return (bridge.sync("conn.closeReason", { id }) as CloseReason | null) ?? null;
      },
      closed: () => Effect.suspend(ensureClosedWatch),
      paths: () => (forgotten ? [] : mapPaths((bridge.sync("conn.paths", { id }) as IrohPath[]) ?? [])),
      stats: () => {
        if (forgotten) return lastStats ?? { rxBytes: 0, txBytes: 0 };
        const s = bridge.sync("conn.stats", { id }) as IrohStats;
        lastStats = s;
        return s;
      },
    };
  };
  const endpoint = (id: number): IrohEndpoint => {
    let endpointIdCached: string | null = null;
    let endpointClosed = false;
    let endpointClose: Effect.Effect<void> | null = null;
    // Logical relay URL -> access URL per endpoint, so `conn.paths()` does not issue a sync `iroh.relayStatus` FFI call
    // each time; read again after `ACCESS_CACHE_MS` (iroh switches entrance in the background), on unknown URLs, and
    // after relay/network changes.
    const access = createAccessCache(() => (endpointClosed ? [] : ((bridge.sync("iroh.relayStatus", { id }) as { url: string; connected: boolean; access?: string }[]) ?? [])), { ...(now && { now }) });
    const mapPaths = (paths: IrohPath[]): IrohPath[] => {
      if (!paths.some((p) => p.relay !== null)) return paths;
      const relays = access.resolveAll(paths.map((p) => p.relay));
      return paths.map((p, i) => (p.relay === null ? p : { ...p, relay: relays[i]! }));
    };
    return {
      id: () => {
        if (endpointIdCached !== null) return endpointIdCached;
        if (endpointClosed) return "";
        const epId = String(bridge.sync("iroh.endpointId", { id }));
        endpointIdCached = epId;
        return epId;
      },
      connect: (addr: IrohAddr, alpn, additional, givenUp) =>
        Effect.suspend(() =>
          endpointClosed
            ? Effect.fail(new HostError("the endpoint is closed"))
            : Effect.map(bridge.call("iroh.connect", { id, addr, additional: additional.map(hex) }, alpn, givenUp), (a) => connection(handle(a), mapPaths)),
        ),
      accept: () =>
        Effect.suspend(() =>
          endpointClosed
            ? Effect.succeed(null)
            : Effect.orElseSucceed(
                Effect.map(bridge.call("iroh.accept", { id }), (a) => ((a.json as J)?.end === true ? null : { connection: connection(handle(a), mapPaths), alpn: unhex(String((a.json as J).alpn)) })),
                () => null,
              ),
        ),
      addAddr: (addr) => {
        if (endpointClosed) return;
        void bridge.sync("iroh.addAddr", { id, addr });
      },
      networkChange: (reconnectRelays?: boolean) =>
        Effect.suspend(() =>
          endpointClosed
            ? Effect.void
            : Effect.ensuring(
                Effect.ignore(bridge.call("iroh.networkChange", reconnectRelays ? { id, reconnectRelays: true } : { id }), { log: "Unhandled", message: "network change told" }),
                Effect.sync(access.clear),
              ),
        ),
      relayStatus: () => (endpointClosed ? [] : access.readStatus()),
      dhtSaid: (keep) => (bridge.sync("dht.said", { keep }) as ReturnType<NonNullable<IrohEndpoint["dhtSaid"]>> | null) ?? { lines: [], dropped: 0 },
      meshUseLeaf: (value) =>
        Effect.suspend(() =>
          endpointClosed
            ? Effect.fail(new HostError("the endpoint is closed"))
            : Effect.asVoid(bridge.call("iroh.meshUseLeaf", { id, ...value })),
        ),
      meshDetachLeaf: (value) =>
        Effect.suspend(() =>
          endpointClosed
            ? Effect.fail(new HostError("the endpoint is closed"))
            : Effect.asVoid(bridge.call("iroh.meshDetachLeaf", { id, ...value })),
        ),
      meshConfigure: (scope) =>
        Effect.suspend(() =>
          endpointClosed
            ? Effect.fail(new HostError("the endpoint is closed"))
            : Effect.map(bridge.call("iroh.meshConfigure", { id, ...scope }), (a) => a.json as import("../iroh.ts").IrohMeshDescriptor),
        ),
      meshRemove: (scope) =>
        Effect.suspend(() =>
          endpointClosed
            ? Effect.fail(new HostError("the endpoint is closed"))
            : Effect.asVoid(bridge.call("iroh.meshRemove", { id, scope })),
        ),
      setRelayEntries: (entries) =>
        Effect.suspend(() =>
          endpointClosed
            ? Effect.void
            : Effect.ensuring(Effect.asVoid(bridge.call("iroh.setRelayEntries", { id, entries })), Effect.sync(access.clear)),
        ),
      setDisabledRelays: (peer, relays) =>
        Effect.suspend(() =>
          endpointClosed
            ? Effect.fail(new HostError("the endpoint is closed"))
            : Effect.asVoid(bridge.call("iroh.disabledRelays", { id, peer, relays })),
        ),
      insertRelay: (url, token) =>
        Effect.suspend(() =>
          endpointClosed
            ? Effect.fail(new HostError("the endpoint is closed"))
            : Effect.ensuring(Effect.asVoid(bridge.call("iroh.insertRelay", { id, url, ...(token ? { token } : {}) })), Effect.sync(access.clear)),
        ),
      removeRelay: (url) =>
        Effect.suspend(() =>
          endpointClosed
            ? Effect.fail(new HostError("the endpoint is closed"))
            : Effect.ensuring(Effect.asVoid(bridge.call("iroh.removeRelay", { id, url })), Effect.sync(access.clear)),
        ),
      // (a shell from before says no such op: PCM)
      opus: () => {
        try {
          return bridge.sync("tap.opus", {}) === true;
        } catch {
          return false;
        }
      },
      // (a shell from before says no such op: none)
      mediaDatagrams: () => {
        try {
          return bridge.sync("istream.datagrams", {}) === true;
        } catch {
          return false;
        }
      },
      close: () =>
        Effect.suspend(() => {
          if (endpointClose !== null) return endpointClose;
          if (endpointIdCached === null) {
            try {
              const epId = bridge.sync("iroh.endpointId", { id });
              if (epId !== null && epId !== undefined) endpointIdCached = String(epId);
            } catch {}
          }
          endpointClosed = true;
          access.clear();
          const done = Deferred.makeUnsafe<void>();
          void Effect.runFork(
            Effect.ensuring(
              Effect.ignore(bridge.call("iroh.close", { id, forget: true }), { log: "Unhandled", message: "endpoint closed" }),
              Effect.sync(() => {
                Deferred.doneUnsafe(done, Effect.void);
              }),
            ),
          );
          endpointClose = Deferred.await(done);
          return endpointClose;
        }),
    };
  };
  return {
    bind: (o) =>
      Effect.map(
        bridge.call(
          "iroh.bind",
          {
            relayUrls: o.relayUrls,
            ...(o.relayEntries ? { relayEntries: o.relayEntries } : {}),
            ...(o.relayAllowlist !== undefined ? { relayAllowlist: o.relayAllowlist } : {}),
            ...(o.allowPublicRelays === true ? { allowPublicRelays: true } : {}),
            lookup: o.lookup,
            ...(o.dht === false ? { dht: false } : {}),
            ...(o.dscp !== undefined ? { dscp: o.dscp } : {}),
            relayOnly: o.relayOnly,
            alpns: (o.alpns ?? []).map(hex),
            ...(o.relayToken ? { relayToken: o.relayToken } : {}),
            ...(o.backupKeepAliveMs !== undefined ? { backupKeepAliveMs: o.backupKeepAliveMs } : {}),
            ...(o.backupIdleMs !== undefined ? { backupIdleMs: o.backupIdleMs } : {}),
          },
          o.secretKey,
        ),
        (a) => endpoint(handle(a)),
      ),
  };
}

/// A core on a shell: the API the Rust core's Node addon had (connect / receive(json) / disconnect). A bug that ends a fiber ends it as a
/// panic ended the Rust core: `onFatal` (each UI is told `{"fatal": …}` by the shell, which starts another).
export function startBridged(native: Native, cloudOrigin: string, beta: boolean, os: string, onFatal: (reason: string) => void, boot?: Boot) {
  service.name = "stillfail-native";
  service.os = os;
  const bridge = new Bridge(native);
  const host = new BridgeHost(bridge, cloudOrigin, beta);
  let dead = false;
  const fatal = (error: unknown) => {
    if (dead) return;
    dead = true;
    onFatal(t("core-misc.host.crashed", { reason: error instanceof Error ? error.message : String(error) }));
  };
  const ready = Core.create(host, { iroh: bridgeIroh(bridge), ...(boot !== undefined ? { boot } : {}) }).then((core) => {
    // A database found damaged on the way is marked first: the core that follows makes it again (data.ts).
    core.inner.runner.onDefect = (error) => void core.inner.data.damageKept().then(() => fatal(error));
    if (!dead) core.keepTime();
    return core;
  });
  ready.catch(fatal);
  let next = 1;
  let closing: Promise<void> | null = null;
  let chain: Promise<unknown> = ready;
  // A file picked in the app as the core reads it: a part at a time (`picked.read`), let go of (`picked.release`),
  // named by its content where the app says it (`picked.hash`, `hashed`).
  const pickedSource = (file: number, size: number, type: string, hashed: boolean) => new FileSource(size, type,
    (start, end) => Effect.runPromise(Effect.map(bridge.call("picked.read", { file, start, end }), (a) => {
      const got = a.bytes ?? new Uint8Array(0);
      return (got.buffer as ArrayBuffer).slice(got.byteOffset, got.byteOffset + got.byteLength);
    })),
    () => { Effect.runFork(Effect.ignore(bridge.call("picked.release", { file }))); },
    hashed ? () => Effect.runPromise(Effect.orElseSucceed(Effect.map(bridge.call("picked.hash", { file }), (a) => {
      const sha = (a.json as { sha256?: unknown } | null)?.sha256;
      return typeof sha === "string" && /^[0-9a-f]{64}$/.test(sha) ? sha : null;
    }), () => null)) : undefined);
  const later = (job: (core: Core) => void) => {
    chain = chain.then(() => ready.then((core) => !dead && job(core))).catch(fatal);
  };
  return {
    bridge,
    connect(options?: { authHandshake?: boolean; requireCallAuth?: boolean }): number {
      const id = next++;
      later((core) => core.connect(options ?? { authHandshake: true, requireCallAuth: true }));
      return id;
    },
    receive(client: number, json: string, bytes?: Uint8Array): void {
      // A file picked in the app: read from there as it goes up, as the desktop's page's is (file-port.ts).
      if (json.includes('"hostFile"') || json.includes('"hostBytes"')) {
        let raw: unknown;
        try { raw = JSON.parse(json); } catch { raw = null; }
        const files = (raw as { call?: unknown; params?: { files?: unknown } } | null)?.params?.files;
        if ((raw as { call?: unknown } | null)?.call === "composer.add" && Array.isArray(files)) {
          let held = false;
          for (const f of files) {
            const b = (f as { blob?: unknown } | null)?.blob as { hostFile?: unknown; hostBytes?: unknown; size?: unknown; type?: unknown; sha256?: unknown } | undefined;
            // Handed over whole beside the call: read from those bytes, named by what the app worked out.
            const at = b?.hostBytes;
            if (bytes && Array.isArray(at) && at.length === 2 && Number.isSafeInteger(at[0]) && Number.isSafeInteger(at[1]) && at[0] >= 0 && at[1] >= 0 && at[0] + at[1] <= bytes.length) {
              const part = bytes.subarray(at[0], at[0] + at[1]);
              const sha = typeof b?.sha256 === "string" && /^[0-9a-f]{64}$/.test(b.sha256) ? b.sha256 : null;
              (f as { blob: unknown }).blob = new FileSource(at[1], typeof b?.type === "string" ? b.type : "",
                (start, end) => Promise.resolve(part.slice(start, end).buffer as ArrayBuffer), () => {},
                sha ? () => Promise.resolve(sha) : undefined);
              held = true;
              continue;
            }
            if (!b || !Number.isSafeInteger(b.hostFile) || !Number.isSafeInteger(b.size) || (b.size as number) < 0) continue;
            (f as { blob: unknown }).blob = pickedSource(b.hostFile as number, b.size as number, typeof b.type === "string" ? b.type : "", true);
          }
          later((core) => core.receiveRaw(client, raw, held ? undefined : bytes));
          return;
        }
        // A file picked in the app going up into a drive a part at a time (`drive.upload.part`), and let go of
        // (`drive.upload.release`): its parts read from the app as each goes, as a composer's are.
        const call = (raw as { call?: unknown } | null)?.call;
        const params = (raw as { params?: { blob?: unknown } } | null)?.params;
        const b = params?.blob as { hostFile?: unknown; size?: unknown; type?: unknown } | undefined;
        if ((call === "drive.upload.part" || call === "drive.upload.release") && params && b && Number.isSafeInteger(b.hostFile) && Number.isSafeInteger(b.size) && (b.size as number) >= 0) {
          params.blob = pickedSource(b.hostFile as number, b.size as number, typeof b.type === "string" ? b.type : "", false);
          later((core) => core.receiveRaw(client, raw, bytes));
          return;
        }
      }
      later((core) => core.receiveJson(client, json, bytes));
    },
    disconnect(client: number): void {
      later((core) => core.disconnect(client));
    },
    close(): Promise<void> {
      dead = true;
      return (closing ??= ready.then((core) => core.close(), () => {}));
    },
  };
}
