// The calls that change a chat (the views' part): sending, making a chat, answering a card, renaming,
// pinning, archiving. Each takes effect here at once (local.ts: the outbox, a chat asked for, a change laid over its
// row) and answers once its station has it; nothing a person does waits on the network to show (rule 4). What was on
// its way when the core stopped goes on as it starts again, under the same idempotency key.
import { Deferred, Effect, Exit } from "effect";
import type { Inner } from "../core.ts";
import { handlers, hooks } from "../core/execute.ts";
import type { Call } from "../core/calls.ts";
import { AGY_FILE_INPUT_NAME, isThreadCommand, makeAgyFileInputName } from "../agy-file-input.ts";
import * as chatTabs from "../chat-tabs.ts";
import * as decisions from "../decisions.ts";
import { FAILED_SHOWN_MS } from "../doing.ts";
import { CoreError, asCoreError } from "../error.ts";
import * as looks from "../looks.ts";
import { t } from "../i18n.ts";
import * as ops from "../ops.ts";
import * as prefs from "../prefs.ts";
import { mergeModelPatches, modelDeltaValid, MODEL_DELTA_FIELDS, modelReplacements, type ModelPatch } from "../profile-model-edits.ts";
import * as refs from "../refs.ts";
import type { SpanContext } from "../trace.ts";
import { StationAddr } from "../station/addr.ts";
import { ofAddress } from "../workspace.ts";
import { MOVED } from "../station/requests.ts";
import type { SendFailure, SendTraceHandle } from "../station/send-trace.ts";
import { arr as arrU, get as getU, hex, isObject, utf8 } from "../util.ts";
import { keptCode } from "../notice-code.ts";
import { PENDING_PREFIX, sentAs, type Change } from "./local.ts";
import type { Views } from "./views.ts";
import type { AccountDb } from "../db/account.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);

type Of<K extends Call["kind"]> = Extract<Call, { kind: K }>;

/// An operation by name, its params checked.
const request = (name: string, params: unknown) =>
  Effect.flatMap(Effect.try({ try: () => ops.request(name, params), catch: asCoreError }), (op) => (op === null ? Effect.fail(CoreError.invalid(name)) : Effect.succeed(op)));

/// A call's result, back as its effect.
const settle = <A>(r: { _tag: "Success"; success: A } | { _tag: "Failure"; failure: CoreError }): Effect.Effect<A, CoreError> =>
  r._tag === "Success" ? Effect.succeed(r.success) : Effect.fail(r.failure);

/// Whether a request failed for its station not being reached (the network, the link), not for what it asked.
const unreachedCode = (error: CoreError) => error.code === "host" || error.code === "mesh" || error.code === "timeout";

const parse = (station: string) => Effect.try({ try: () => StationAddr.parse(station), catch: asCoreError });

/// What goes out of a message written here, with the key that makes it go once however often it is sent.
function outgoing(inner: Inner, station: string, text: string, attachments: unknown, quotes: unknown, client: string | null, uploads: { id: string; name: string; size: number; width?: number; height?: number }[] = [], serialized = false): J {
  const key = new Uint8Array(16);
  inner.host.randomBytes(key);
  // An image's size the page had not heard of yet when it sent it: as the core has read it since.
  uploads = uploads.map((u) => u.width && u.height ? u : { ...u, ...inner.composers.sizeOf(u.id) });
  // And how far it has gone already: its card goes on from there.
  uploads = uploads.map((u) => ({ ...u, ...inner.composers.sentOf(u.id) }));
  const message: J = { text: serialized ? text : refs.expand(inner.data, station, text, inner.host.cloudOrigin()), attachments, quotes, queued: true, ...(uploads.length ? { uploads } : {}), idem: hex(key) };
  const from = client ?? prefs.sentFrom(inner.data);
  if (from !== null && from !== "") message.client = from;
  return message;
}

/// One profile's model writes. A sent batch is immutable while the next batch collects new intents.
type ModelBatch = { body: ModelPatch; done: Deferred.Deferred<unknown, CoreError> };
type ProfileModelsSlot = { wire: ModelBatch | null; next: ModelBatch | null };

export class ViewCalls {
  readonly #inner: Inner;
  readonly #resumed = new WeakSet<AccountDb>();
  readonly #views: Views;
  readonly #deliveries = new Map<string, Deferred.Deferred<unknown, CoreError>>();
  /// The archives held for their stations (local.ts `held`) being asked of them now (`#archiveAgain`), by change id.
  readonly #archivingNow = new Set<number>();
  readonly #tails = new Map<string, Deferred.Deferred<unknown, CoreError>>();
  readonly #writes = new Map<string, Deferred.Deferred<unknown, CoreError>>();
  readonly #profileModels = new Map<string, ProfileModelsSlot>();
  readonly #pendingTraces = new Map<string, { trace: SendTraceHandle; queueKey: string }>();

  #sessionFor(station: string, thread: number): string | null {
    const row = this.#inner.data.chatOfThread(station, thread);
    const id = get(row, "id");
    if (typeof id === "string" && id !== "") return id;
    const raw = this.#views.threadOf(station, thread);
    const first = arr(get(raw, "sessions")).map((m) => get(m, "session")).find((s) => typeof s === "string" && s !== "");
    return typeof first === "string" ? first : null;
  }

  /// Whether a message to this chat goes as a file its agent reads (workspace-wide experimental `agyFileInput`): one
  /// of its agents is an Antigravity one, or a chat asked for here is to be one. In a mixed-runtime thread that
  /// includes an `agy` session, the shared thread message goes in file form so the `agy` session still reads it via
  /// tool; checks both persisted chat rows (`agents[].runtime`, available immediately on cold start) and loaded
  /// session records.
  #agyTarget(station: string, thread: number | null, session: string | null): boolean {
    if (!this.#inner.workspaceSettings.agyFileInput(ofAddress(station))) return false;
    if (session !== null && session.startsWith(PENDING_PREFIX)) {
      const ask = this.#local.pending(session)?.ask;
      const runtime = get(ask, "runtime");
      if (typeof runtime === "string" && runtime !== "") return runtime === "agy";
      const presetId = get(ask, "preset");
      if (typeof presetId === "string" && presetId !== "") {
        const presetStation = typeof get(ask, "presetStation") === "string" && get(ask, "presetStation") !== "" ? String(get(ask, "presetStation")) : station;
        const list = arr(get(this.#views.ok({ topic: "presets", station: presetStation }), "presets"));
        const found = list.find((p) => get(p, "id") === presetId);
        if (get(found, "runtime") === "agy") return true;
      }
      return false;
    }
    const keys = new Set<string>();
    const rows: unknown[] = [];
    if (session !== null) {
      keys.add(session);
      rows.push(this.#inner.data.chatForSession(station, session));
    }
    if (thread !== null) {
      rows.push(this.#inner.data.chatOfThread(station, thread));
      const own = this.#sessionFor(station, thread);
      if (own !== null) keys.add(own);
      for (const m of arr(get(this.#views.threadOf(station, thread), "sessions"))) {
        const key = get(m, "session");
        if (typeof key === "string" && key !== "") keys.add(key);
      }
    }
    for (const row of rows) {
      if (get(row, "runtime") === "agy") return true;
      for (const a of arr(get(row, "agents"))) {
        if (get(a, "runtime") === "agy") return true;
        const key = get(a, "key");
        if (typeof key === "string" && key !== "") keys.add(key);
      }
    }
    for (const key of keys) if (get(get(this.#views.agent(station, key), "session"), "runtime") === "agy") return true;
    return false;
  }

  /// A message as it goes to such a chat: its words up as a file of their own, none sent beside it (`sentAs`); its own
  /// still here, as the outbox shows it. Control commands (`-stop`/`-compact`/`-clear`) and CC messages stay plain
  /// text so station command handling and external platform copies keep working; `/<skill>` prompts intentionally stay
  /// file-wrapped so Antigravity reads the full prompt via tool.
  #asFile(station: string, message: J, agy: boolean): J {
    const text = typeof message.text === "string" ? message.text : "";
    if (!agy || typeof message.inlineUpload === "string" || text.trim() === "" || isThreadCommand(text)) return message;
    if (Array.isArray(message.cc) && message.cc.length > 0) return message;
    const random = new Uint8Array(16);
    this.#inner.host.randomBytes(random);
    const upload = this.#inner.composers.stageInlineText(station, makeAgyFileInputName(random), utf8(text));
    return { ...message, uploads: [...arr(message.uploads), upload], inlineUpload: upload.id };
  }

  #takeTrace(id: string): SendTraceHandle | null {
    const item = this.#pendingTraces.get(id);
    if (item === undefined) return null;
    this.#pendingTraces.delete(id);
    return item.trace;
  }

  #failPendingTraces(queueKey: string, why: SendFailure): void {
    for (const [id, item] of [...this.#pendingTraces]) {
      if (item.queueKey !== queueKey) continue;
      this.#pendingTraces.delete(id);
      item.trace.failed(why);
    }
  }

  #movePendingTraces(fromQueueKey: string, toQueueKey: string, nextStation: string): void {
    for (const item of this.#pendingTraces.values()) {
      if (item.queueKey !== fromQueueKey) continue;
      item.queueKey = toQueueKey;
      item.trace.bindStation(nextStation);
    }
  }

  constructor(inner: Inner, views: Views) {
    this.#inner = inner;
    this.#views = views;
  }

  get #local() {
    return this.#views.local;
  }

  /// A chat's archive writes reach its station in the order asked, including a restore from sending a message.
  #archiveInOrder(station: string, thread: number | null, session: string, work: Effect.Effect<unknown, CoreError>): Effect.Effect<unknown, CoreError> {
    return this.#writeInOrder(JSON.stringify([station, thread === null ? ["session", session] : ["thread", thread]]), work);
  }

  /// Writes to the same chat field reach its station in the order chosen; other chats and fields go independently.
  #writeInOrder(key: string, work: Effect.Effect<unknown, CoreError>): Effect.Effect<unknown, CoreError> {
    return Effect.suspend(() => {
      const before = this.#writes.get(key);
      const done = Deferred.makeUnsafe<unknown, CoreError>();
      this.#writes.set(key, done);
      return Effect.andThen(before ? Effect.ignore(Deferred.await(before)) : Effect.void, work).pipe(
        Effect.onExit((exit) => Effect.sync(() => {
          Deferred.doneUnsafe(done, exit);
          if (this.#writes.get(key) === done) this.#writes.delete(key);
        })),
      );
    });
  }

  /// The chat as its open view knows it; keep the session for older stations' restore route too.
  #restoreTarget(station: string, thread: number | null, session: string | null = null): string | null {
    const raw = thread === null ? null : (this.#views.threadOf(station, thread) ?? get(this.#views.ok({ topic: "thread", station, thread }), "thread"));
    const view = session === null ? undefined : this.#views.ok({ topic: "chat", station, session });
    // An optimistic restore is not the station's confirmation. A second message sent during it still needs a restore
    // if the first one fails, including when the restore button started the operation.
    const changing = this.#local.archivedChanging(station, thread, session);
    const archived = changing === true || (raw != null ? get(raw, "hiddenAt") != null : get(view, "archived") === true);
    if (!archived) return null;
    return session ?? arr(get(raw, "sessions")).map((m) => get(m, "session")).find((s) => typeof s === "string") ?? "";
  }

  /// Restore through the same operation as the explicit button, including its old-station fallback and local overlay.
  #restore(station: string, thread: number, session: string, ctx: SpanContext | null): Effect.Effect<unknown, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const op = yield* request("chat.archive", { station, thread, session, archived: false });
      const change = this.#local.changing(station, thread, session, {}, false);
      const result = yield* Effect.result(this.#archiveInOrder(station, thread, session, this.#inner.stations.perform(op, ctx)));
      this.#local.changed(change, result._tag === "Success", this.#inner.data.rowsRev(station));
      if (result._tag === "Success") this.#inner.stations.checkRestores(station, { change });
      return yield* settle(result);
    });
  }

  /// The chat a side panel's tabs are kept by (`<station>:<session>`, or its thread's id), as its view has it now, and
  /// its session; none for one not shown (a workspace's new chat's, `new:<workspace>`).
  #chatOf(key: string): [J, string | null] {
    const at = key.indexOf(":");
    const station = at > 0 ? key.slice(0, at) : "";
    if (!station.includes("/")) return [null, null];
    const rest = key.slice(at + 1);
    // As its pages subscribe to it: by its agent's key, or by its thread.
    const bySession = this.#views.ok({ topic: "chat", station, session: rest }) ?? this.#views.ok({ topic: "chat", station, thread: null, session: rest });
    if (bySession !== undefined) return [bySession, rest];
    const thread = /^[0-9]+$/.test(rest) ? (this.#views.ok({ topic: "chat", station, thread: Number(rest) }) ?? this.#views.ok({ topic: "chat", station, thread: Number(rest), session: null })) : undefined;
    return [thread ?? null, null];
  }

  /// Posts an outgoing message into a chat: it leaves the outbox as the chat's entries reach it; a failure leaves it
  /// there as `failed`.
  deliver(station: string, thread: number, id: string, ctx: SpanContext | null, retry = false, trace: SendTraceHandle | null = null): Effect.Effect<unknown, CoreError> {
    return Effect.suspend(() => {
      const chat = `${station}:${thread}`;
      const key = `${chat}:${id}`;
      const existing = this.#deliveries.get(key);
      if (existing) return Deferred.await(existing);
      const before = this.#tails.get(chat);
      const done = Deferred.makeUnsafe<unknown, CoreError>();
      this.#deliveries.set(key, done);
      this.#tails.set(chat, done);
      return Effect.andThen(before ? Effect.ignore(Deferred.await(before)) : Effect.void, this.#deliver(station, thread, id, ctx, retry, trace)).pipe(
        Effect.onExit((exit) => Effect.sync(() => {
          Deferred.doneUnsafe(done, exit);
          this.#deliveries.delete(key);
          if (this.#tails.get(chat) === done) this.#tails.delete(chat);
        })),
      );
    });
  }

  #deliver(station: string, thread: number, id: string, ctx: SpanContext | null, retry: boolean, trace: SendTraceHandle | null): Effect.Effect<unknown, CoreError> {
    return Effect.gen({ self: this }, function* () {
      let entry = this.#local.outboxGet(station, thread, id);
      if (entry === undefined) {
        trace?.failed("outbox_missing");
        return yield* Effect.fail(CoreError.invalid(t("core-misc.call.no_outbox")));
      }
      let restoring = false;
      // (the step it is at: where it failed, if it fails, said as its trace's `error.type`)
      const stage: { step: SendFailure } = { step: "waiting_station" };
      const result = yield* Effect.result(Effect.gen({ self: this }, function* () {
        // Its station down: not tried (each try waits for a station that is not there), sent once it is reached.
        if ((!this.#inner.stations.reachable(station) || this.#inner.stations.down(station)) && !this.#inner.stations.sleeping(station)) return yield* Effect.fail(new CoreError("mesh", t("core-misc.call.waitingStation")));
        if (entry.uploads?.length) {
          stage.step = "upload_failed";
          const files = yield* this.#inner.composers.uploaded(station, entry.uploads, retry);
          // The user may discard the queued message while its uploads are running.
          if (!this.#local.outboxGet(station, thread, id)) return null;
          this.#local.outboxUploaded(station, thread, id, files);
          this.#inner.composers.release(entry.uploads);
          entry = this.#local.outboxGet(station, thread, id)!;
          // Its words, as the file that carries them: what every page shows in its place, from the moment it is in the chat.
          if (typeof entry.inlineUpload === "string" && typeof entry.text === "string") {
            const file = files.find((f) => AGY_FILE_INPUT_NAME.test(String(get(f, "name") ?? "")));
            const path = get(file, "path");
            if (typeof path === "string") this.#local.agyTexts.put(station, path, entry.text, this.#inner.data.of(station));
          }
        }
        if (!this.#local.outboxGet(station, thread, id)) return null;
        stage.step = "invalid_station";
        yield* parse(station);
        if (typeof entry.restore === "string") {
          stage.step = "restore_failed";
          restoring = true;
          yield* this.#restore(station, thread, entry.restore, ctx);
          restoring = false;
          this.#local.outboxRestored(station, thread);
          // The user may have discarded it while restoration was in progress.
          if (!this.#local.outboxGet(station, thread, id)) return null;
          entry = this.#local.outboxGet(station, thread, id)!;
        }
        this.#local.outboxDelivering(station, thread, id);
        stage.step = "post_failed";
        return yield* this.#inner.stations.post(station, thread, sentAs(entry), ctx, typeof entry.idem === "string" ? entry.idem : undefined);
      }));
      // (where it failed, for its trace alone: its POST refused where the station's answer said a status, else the step
      // it was at; the Hub not waking the station says none)
      const failedAt = (failure: CoreError): SendFailure => stage.step === "post_failed" && failure.status !== undefined ? "post_refused" : stage.step;
      // If the chat moved while its POST was out, the answer belongs to the copy there (views/moved.ts).
      const now = this.#local.outboxGet(station, thread, id) === undefined ? this.#inner.data.chatNow(station, { thread }) : null;
      const there = now !== null && now.thread !== null && this.#local.outboxGet(now.station, now.thread, id) !== undefined ? now : null;
      if (result._tag === "Success") {
        if (result.success === null) {
          // (gone from its outbox meanwhile: whether the person dropped it is not known here)
          trace?.failed("outbox_missing");
          return null;
        }
        if (there !== null) {
          this.#views.outboxSent(there.station, there.thread!, id, result.success);
          trace?.bindStation(there.station);
          trace?.bindThread(there.thread!);
          trace?.acked(this.#sessionFor(there.station, there.thread!));
          return { seq: result.success };
        }
        this.#views.outboxSent(station, thread, id, result.success);
        trace?.acked(this.#sessionFor(station, thread));
        return { seq: result.success };
      }
      if (there !== null) {
        trace?.bindStation(there.station);
        trace?.bindThread(there.thread!);
      }
      // The source refused this write during the move. Only the person may send it again.
      if (result.failure.status === 409 && result.failure.coded?.key === "station.refused.chat.moving") {
        const at = there?.station ?? station;
        const lane = there?.thread ?? thread;
        const current = this.#local.outboxGet(at, lane, id);
        if (current?.state === "sending" && current.seq == null && current.idem === entry.idem) {
          this.#local.outboxState(at, lane, id, result.failure.message, false, false, keptCode(result.failure));
        }
        trace?.failed(failedAt(result.failure));
        return yield* Effect.fail(result.failure);
      }
      if (there !== null) return yield* this.deliver(there.station, there.thread!, id, ctx, retry, trace);
      if (result.failure.code === MOVED) {
        const moved = this.#inner.data.chatNow(station, { thread });
        if (moved !== null && moved.thread !== null) {
          this.#local.moved(station, moved.session, thread, moved.station, moved.thread);
          trace?.bindStation(moved.station);
          trace?.bindThread(moved.thread);
          return yield* this.deliver(moved.station, moved.thread, id, ctx, retry, trace);
        }
      }
      // A 400 is the station refusing the message as it is (a file it does not have: one that went up to another
      // station): sent again, it would be refused again.
      // Not reached (no answer at all): sent again once its station is (`stationBack`).
      this.#local.outboxState(station, thread, id, result.failure.message, !restoring && result.failure.status === 400, result.failure.status === undefined && unreachedCode(result.failure), keptCode(result.failure));
      trace?.failed(failedAt(result.failure));
      return yield* Effect.fail(result.failure);
    });
  }

  /// Messages of a chat's outbox aimed at its copy on the station it went to (views/moved.ts, local.ts `moved`) that were
  /// on their way: sent there, each once (one whose try here is still out goes there as that one is answered).
  movedSends(station: string, thread: number, ids: readonly string[]): void {
    for (const id of ids) {
      if ([...this.#deliveries.keys()].some((k) => k.endsWith(`:${id}`))) continue;
      this.#inner.runner.fork(Effect.ignore(this.deliver(station, thread, id, null, true), { log: "Unhandled", message: "message delivered" }));
    }
  }

  /// Asks the station for a chat asked for here; once made, what waited for it goes, in order.
  makeChat(key: string): void {
    const tried = this.#local.pendingTry(key);
    if (tried === null) return;
    const [station, ask] = tried;
    // Its station down as it was asked for: asked once it is reached again (`stationBack`).
    if ((!this.#inner.stations.reachable(station) || this.#inner.stations.down(station)) && !this.#inner.stations.sleeping(station)) {
      this.#local.pendingFailed(key, t("core-misc.call.waitingStation"), true);
      this.#failPendingTraces(`p:${key}`, "waiting_station");
      return;
    }
    this.#inner.runner.fork(
      Effect.gen({ self: this }, function* () {
        const made = yield* Effect.result(
          Effect.gen({ self: this }, function* () {
            yield* parse(station);
            // What the new chat changes (the lists) is read again beside what waited for it, not before.
            const op: ops.Request = { target: { station }, method: "POST", path: "/sessions", body: ask, fallback: null, effect: { kind: "none" } };
            const answer = yield* this.#inner.stations.perform(op, null);
            const session = get(answer, "key");
            const thread = get(get(answer, "thread"), "id");
            if (typeof session !== "string" || typeof thread !== "number") return yield* Effect.fail(new CoreError("bad_response", t("core-misc.call.no_new_session")));
            return [session, thread, answer] as [string, number, unknown];
          }),
        );
        if (made._tag === "Failure") {
          // The station may have made the chat before its connection went away. It recognizes this request by its
          // client key, so the first message can continue to that same chat when the station comes back.
          this.#local.pendingFailed(key, made.failure.message, made.failure.status === undefined && unreachedCode(made.failure), keptCode(made.failure));
          this.#failPendingTraces(`p:${key}`, "pending_failed");
          return;
        }
        const [session, thread, answer] = made.success;
        const sends = this.#local.pendingMade(key, session, thread);
        const readGen = this.#inner.store.authGen.workspaceAuthGen(ofAddress(station));
        yield* Effect.all(
          [
            this.#inner.stations.afterWrite(station, { kind: "session", key: null }, answer, readGen),
            Effect.forEach(sends, ([id]) => {
              const trace = this.#takeTrace(id);
              trace?.bindSession(session);
              trace?.bindThread(thread);
              return Effect.ignore(this.deliver(station, thread, id, null, false, trace), { log: "Unhandled", message: "message delivered" });
            }, { discard: true }),
          ],
          { concurrency: "unbounded", discard: true },
        );
      }),
    );
  }

  /// Asks an agent's station for its chat, behind what was sent to it meanwhile.
  makeFirst(station: string, key: string): void {
    this.#inner.runner.fork(
      Effect.gen({ self: this }, function* () {
        const made = yield* Effect.result(
          Effect.gen({ self: this }, function* () {
            yield* parse(station);
            const op = yield* request("chat.forSession", { station, session: key });
            const answer = yield* this.#inner.stations.perform(op, null);
            const id = get(answer, "id");
            if (typeof id !== "number") return yield* Effect.fail(new CoreError("bad_response", t("core-misc.call.no_chat")));
            return id;
          }),
        );
        if (made._tag === "Failure") {
          // Its agent's chat went to another station (views/moved.ts): what waited for it is asked for there.
          const now = made.failure.code === MOVED ? this.#inner.data.chatNow(station, { session: key }) : null;
          if (now !== null) {
            this.#movePendingTraces(`f:${station}\u0000${key}`, `f:${now.station}\u0000${key}`, now.station);
            if (this.#local.firstTry(now.station, key)) this.makeFirst(now.station, key);
            return;
          }
          this.#local.firstFailed(station, key, made.failure.message, keptCode(made.failure));
          this.#failPendingTraces(`f:${station}\u0000${key}`, "first_send_failed");
          return;
        }
        for (const [id] of this.#local.firstMade(station, key, made.success)) {
          const trace = this.#takeTrace(id);
          trace?.bindThread(made.success);
          yield* Effect.ignore(this.deliver(station, made.success, id, null, false, trace), { log: "Unhandled", message: "message delivered" });
        }
      }),
    );
  }

  /// The station is reached again: its messages that failed as it was not go now, each chat's in order, and the chats
  /// asked for here while it was down are asked for.
  stationBack(station: string): void {
    const { messages, chats } = this.#local.unreached(station);
    for (const key of chats) this.makeChat(key);
    for (const [thread, id] of messages) {
      this.#local.outboxState(station, thread, id, null);
      this.#inner.runner.fork(Effect.ignore(this.deliver(station, thread, id, null, true), { log: "Unhandled", message: "message delivered" }));
    }
    // and the chats archived here while it was not (or before the core last stopped) are archived of it
    this.#sendHeld(station);
  }

  /// The archives held for `station` (local.ts `held`) asked of it, each once at a time (`#archivingNow`).
  #sendHeld(station: string): void {
    for (const change of this.#local.held(station)) {
      if (!this.#archivingNow.has(change.id)) this.#inner.runner.fork(Effect.ignore(this.#archiveAgain(change), { log: "Unhandled", message: "chat archived" }));
    }
  }

  /// An archive held for its station, asked of it now it is reached (`stationBack`): under way and failed as a call is
  /// (`doing`), as nobody waits on it. Done: settled as an archive is. Refused: its row back, and why. Not reached again:
  /// held still.
  #archiveAgain(change: Change): Effect.Effect<void, CoreError> {
    const inner = this.#inner;
    const { id, station, thread, session } = change;
    return Effect.gen({ self: this }, function* () {
      const params = thread === null ? { station, session, archived: true } : { station, thread, session, archived: true };
      const op = yield* request("chat.archive", params);
      this.#archivingNow.add(id);
      const doing = inner.doing.start("chat.archive", params, inner.host.nowMs());
      const r = yield* Effect.result(this.#archiveInOrder(station, thread, session, inner.stations.perform(op, null))).pipe(
        Effect.ensuring(Effect.sync(() => this.#archivingNow.delete(id))),
      );
      if (r._tag === "Failure" && r.failure.status === undefined && unreachedCode(r.failure)) return inner.doing.end(doing);
      this.#local.changed(id, r._tag === "Success", inner.data.rowsRev(station));
      if (r._tag === "Success") return inner.doing.end(doing);
      inner.doing.fail(doing, r.failure.message);
      yield* Effect.sleep(FAILED_SHOWN_MS); // timer: deadline of a failure shown, as a call's (core.ts)
      inner.doing.end(doing);
    });
  }

  /// What was on its way when the core last stopped goes on: messages sent and not answered, chats asked for.
  resume(): void {
    for (const db of this.#inner.data.dbs()) this.resumeFor(db);
  }

  /// Resumes pending local operations stored in `db` alone (idempotent per `AccountDb` instance), so deferred
  /// account databases resume their own outboxes/chats once opened without duplicating primary-account deliveries.
  resumeFor(db: AccountDb): void {
    if (this.#resumed.has(db)) return;
    this.#resumed.add(db);
    this.#local.forgetUnansweredFor(db);
    for (const key of this.#local.unmadeFor(db)) this.makeChat(key);
    for (const [station, key] of this.#local.firstsMakingFor(db)) {
      if (this.#local.firstTry(station, key)) this.makeFirst(station, key);
    }
    for (const [station, thread, list] of this.#local.outboxesFor(db)) {
      for (const m of list) {
        if (m.state === "sending" && (m.seq === undefined || m.seq === null)) this.#inner.runner.fork(Effect.ignore(this.deliver(station, thread, String(m.id), null), { log: "Unhandled", message: "message delivered" }));
      }
    }
    // Its archives held for stations whose links are up already (a database opened after they came up: their
    // `stationBack` came before it) go now; those of the others as their links come up.
    for (const station of this.#local.heldStationsFor(db)) if (this.#inner.stations.online(station)) this.#sendHeld(station);
    this.#local.clearOpenedFor(db);
  }

  /// The card a row asks with, still pending: else it was answered already.
  #pendingCard(station: string, thread: number, seq: number): Effect.Effect<J, CoreError> {
    const row = this.#inner.data.chatOfThread(station, thread);
    const card = row !== undefined ? decisions.asked(row) : null;
    return card !== null && get(card, "seq") === seq ? Effect.succeed(card) : Effect.fail(CoreError.invalid(t("core-misc.call.already_answered")));
  }

  install(): void {
    const inner = this.#inner;
    const local = this.#local;
    const views = this.#views;
    const ready = (station: string): Effect.Effect<void, CoreError> => {
      if (!inner.cloudSync.needsWriteVerification()) return Effect.void;
      const at = station.indexOf("/");
      return inner.cloudSync.ensureVerifiedOwner(at >= 0 ? station.slice(0, at) : station);
    };
    const postOutboxRefusedCodes = new Set([
      "cancelled",
      "auth_stale",
      "closed",
      "core_restarted",
      "invalid_params",
      "bad_params",
      "unauthenticated",
      "access_revoked",
      "auth_confirm_pending",
      "storage",
      "storage_failed",
      "sql_error",
      "host",
      "gone",
      "bad_message",
    ]);
    const send = (station: string, thread: number, message: J, ctx: SpanContext | null, at: readonly [number, number] | undefined, session?: string | null) => {
      // Copied to the chat's Slack and Feishu threads ticked (`chat.cc`).
      const ccTo = views.ccTo(station, thread);
      if (ccTo.length > 0) message.cc = ccTo;
      const prepared = this.#asFile(station, message, this.#agyTarget(station, thread, session ?? null));
      const restore = this.#restoreTarget(station, thread);
      if (restore !== null) prepared.restore = restore;
      let id: string;
      try {
        id = views.outboxAdd(station, thread, prepared);
      } catch (e) {
        if (typeof prepared.inlineUpload === "string") inner.composers.release([{ id: prepared.inlineUpload }]);
        return Effect.fail(asCoreError(e));
      }
      if (at !== undefined) inner.callOutboxKept.add(`${at[0]}/${at[1]}`);
      const trace = inner.sendTrace.start(station, { thread, session: session ?? this.#sessionFor(station, thread) });
      return this.deliver(station, thread, id, ctx, false, trace).pipe(
        Effect.mapError((err) => (postOutboxRefusedCodes.has(err.code) ? new CoreError("outbox_kept", err.message) : err)),
      );
    };
    handlers.chatSend = (_inner, call, _p, at, ctx) => {
      const c = call as Of<"chatSend">;
      return Effect.andThen(parse(c.station), Effect.andThen(ready(c.station), Effect.suspend(() => send(c.station, c.thread, outgoing(inner, c.station, c.text, c.attachments, c.quotes, c.client, c.uploads, c.serialized === true), ctx, at))));
    };
    handlers.chatCc = (_inner, call) => {
      const c = call as Of<"chatCc">;
      return Effect.andThen(parse(c.station), Effect.andThen(ready(c.station), Effect.sync(() => (views.setCc(c.station, c.thread, c.to, c.on), null))));
    };
    handlers.chatsWindow = (_inner, call) => {
      const c = call as Of<"chatsWindow">;
      return Effect.sync(() => (views.setChatsWindow(c.list, c.rows, c.group, c.groupRows), null));
    };
    handlers.chatWindow = (_inner, call) => {
      const c = call as Of<"chatWindow">;
      return Effect.sync(() => (views.setChatWindow(c.station, c.thread, c.session, c.rows), null));
    };
    handlers.chatCreate = (_inner, call) => {
      const c = call as Of<"chatCreate">;
      return Effect.andThen(
        parse(c.station),
        Effect.andThen(
          ready(c.station),
          Effect.try({
            try: () => {
              const key = local.pendingNew(c.station, c.ask, c.key);
              this.makeChat(key);
              return { key };
            },
            catch: asCoreError,
          }),
        ),
      );
    };
    handlers.chatSendTo = (_inner, call, _p, at, ctx) => {
      const c = call as Of<"chatSendTo">;
      return Effect.andThen(ready(c.station), Effect.suspend((): Effect.Effect<unknown, CoreError> => {
        const message = outgoing(inner, c.station, c.text, c.attachments, c.quotes, c.client, c.uploads, c.serialized === true);
        const restore = this.#restoreTarget(c.station, null, c.session);
        if (restore !== null) message.restore = restore;
        const pending = local.pendingThread(c.station, c.session);
        if (typeof pending === "number") return send(c.station, pending, message, ctx, at, c.session);
        if (pending === null) {
          const failed = local.pendingFailedNow(c.session);
          const queued = this.#asFile(c.station, message, this.#agyTarget(c.station, null, c.session));
          let id: string | null;
          try {
            id = local.pendingQueue(c.session, queued);
          } catch (e) {
            if (typeof queued.inlineUpload === "string") inner.composers.release([{ id: queued.inlineUpload }]);
            return Effect.fail(asCoreError(e));
          }
          if (id === null) {
            if (typeof queued.inlineUpload === "string") inner.composers.release([{ id: queued.inlineUpload }]);
            return Effect.fail(CoreError.invalid(t("core-misc.call.no_chat")));
          }
          const trace = inner.sendTrace.start(c.station, { session: c.session, onEnd: () => { this.#pendingTraces.delete(id); } });
          if (trace !== null) this.#pendingTraces.set(id, { trace, queueKey: `p:${c.session}` });
          if (failed) this.makeChat(c.session);
          return Effect.succeed({ id });
        }
        if (c.session.startsWith(PENDING_PREFIX)) return Effect.fail(CoreError.invalid(t("core-misc.call.no_chat")));
        const bound = local.firstWaits(c.station, c.session) ? null : views.boundThread(c.station, c.session);
        if (bound !== null) return send(c.station, bound, message, ctx, at, c.session);
        const queued = this.#asFile(c.station, message, this.#agyTarget(c.station, null, c.session));
        let id: string;
        let ask: boolean;
        try {
          [id, ask] = local.firstQueue(c.station, c.session, queued);
        } catch (e) {
          if (typeof queued.inlineUpload === "string") inner.composers.release([{ id: queued.inlineUpload }]);
          return Effect.fail(asCoreError(e));
        }
        const trace = inner.sendTrace.start(c.station, { session: c.session, onEnd: () => { this.#pendingTraces.delete(id); } });
        if (trace !== null) this.#pendingTraces.set(id, { trace, queueKey: `f:${c.station}\u0000${c.session}` });
        if (ask) this.makeFirst(c.station, c.session);
        return Effect.succeed({ id });
      }));
    };
    handlers.chatRetry = (_inner, call, _p, _at, ctx) => {
      const c = call as Of<"chatRetry">;
      return Effect.andThen(ready(c.station), Effect.suspend(() => {
        const entry = local.outboxGet(c.station, c.thread, c.id);
        if (entry === undefined) return Effect.fail(CoreError.invalid(t("core-misc.call.no_outbox")));
        if (entry.final === true) return Effect.fail(CoreError.invalid(t("core-misc.call.refused_for_good")));
        const restore = this.#restoreTarget(c.station, c.thread);
        if (typeof entry.restore !== "string" && restore !== null) local.outboxRestore(c.station, c.thread, c.id, restore);
        local.outboxState(c.station, c.thread, c.id, null);
        return this.deliver(c.station, c.thread, c.id, ctx, true);
      }));
    };
    handlers.chatDiscard = (_inner, call) => {
      const c = call as Of<"chatDiscard">;
      return Effect.andThen(ready(c.station), Effect.suspend(() => {
        const entry = local.outboxGet(c.station, c.thread, c.id);
        // Its POST out and not answered yet: the station may take it, so it is not dropped here.
        if (entry !== undefined && entry.queued === false && entry.state === "sending") return Effect.fail(CoreError.invalid(t("core-misc.call.discard_sending")));
        // Out and never answered: the station may have it, so it is only sent again (looks.ts outboxUnsure).
        if (entry !== undefined && looks.outboxUnsure(entry)) return Effect.fail(CoreError.invalid(t("core-misc.call.discard_unsure")));
        const uploads = entry?.uploads;
        local.outboxRemove(c.station, c.thread, c.id);
        // its files no longer going up for it, nor kept
        if (uploads?.length) inner.composers.release(uploads);
        return Effect.succeed(null);
      }));
    };
    handlers.chatRetryIn = (_inner, call, progress, at, ctx) => {
      const c = call as Of<"chatRetryIn">;
      return Effect.suspend((): Effect.Effect<unknown, CoreError> => {
        const pending = local.pendingThread(c.station, c.session);
        if (typeof pending === "number") return handlers.chatRetry!(inner, { kind: "chatRetry", station: c.station, thread: pending, id: c.id }, progress, at, ctx);
        if (pending === null) {
          this.makeChat(c.session);
          return Effect.succeed(null);
        }
        if (local.firstWaits(c.station, c.session)) {
          if (local.firstTry(c.station, c.session)) this.makeFirst(c.station, c.session);
          return Effect.succeed(null);
        }
        return Effect.fail(CoreError.invalid(t("core-misc.call.no_chat")));
      });
    };
    handlers.chatDiscardIn = (_inner, call, progress, at, ctx) => {
      const c = call as Of<"chatDiscardIn">;
      return Effect.suspend((): Effect.Effect<unknown, CoreError> => {
        const pending = local.pendingThread(c.station, c.session);
        if (typeof pending === "number") return handlers.chatDiscard!(inner, { kind: "chatDiscard", station: c.station, thread: pending, id: c.id }, progress, at, ctx);
        else if (pending === null) {
          const uploads = local.pendingDiscard(c.session, c.id);
          if (uploads.length > 0) inner.composers.release(uploads);
          this.#takeTrace(c.id)?.failed("discarded");
        } else if (local.firstWaits(c.station, c.session)) {
          const uploads = local.firstDiscard(c.station, c.session, c.id);
          if (uploads.length > 0) inner.composers.release(uploads);
          this.#takeTrace(c.id)?.failed("discarded");
        } else return Effect.fail(CoreError.invalid(t("core-misc.call.no_chat")));
        return Effect.succeed(null);
      });
    };
    handlers.chatArchive = (_inner, call, progress, at, ctx) => {
      const c = call as Of<"chatArchive">;
      const self = this;
      return Effect.gen(function* () {
        if (!("station" in c.op.target)) return yield* Effect.fail(CoreError.invalid(t("core-misc.params.station")));
        const station = c.op.target.station;
        yield* ready(station);
        let [thread, session, op] = [c.thread, c.session, c.op];
        // A chat asked for here (its row's key `new:…`): its station knows it only once it is made, by the session and
        // thread it gave; before that it is this device's alone, and so is archiving it.
        if (session.startsWith(PENDING_PREFIX)) {
          const pending = local.pending(session);
          if (pending?.made) {
            [session, thread] = pending.made;
            op = yield* request("chat.archive", { station, thread, session, archived: c.archived });
          } else if (pending?.making) return yield* Effect.fail(CoreError.invalid(t("core-misc.call.pending_making")));
          else if (!c.archived) {
            // Nothing to restore of one never archived; one given up here is gone, its station never had it.
            if (pending === undefined) return yield* Effect.fail(CoreError.invalid(t("core-misc.call.pending_gone")));
            return null;
          } else {
            // What did not go (or was dropped already): given up here, with the files its messages carried.
            const uploads = local.pendingGiveUp(session);
            if (uploads?.length) inner.composers.release(uploads);
            return null;
          }
        }
        // Taken out again before its archive was asked of its station (held: the station not reached): taken back here
        // alone, the station never told.
        if (!c.archived && local.unhold(station, thread, session, (id) => self.#archivingNow.has(id))) return null;
        const change = local.changing(station, thread, session, {}, c.archived);
        // Archived while its station is not reached: held, its row out of the lists meanwhile (across restarts too), and
        // asked of the station as it is reached again (`stationBack`); so too where asking it now did not reach it.
        if (c.archived && !inner.stations.online(station)) {
          local.hold(change);
          return { waiting: true };
        }
        const result = yield* Effect.result(self.#archiveInOrder(station, thread, session, handlers.op!(inner, { kind: "op", op }, progress, at, ctx)));
        if (c.archived && result._tag === "Failure" && result.failure.status === undefined && unreachedCode(result.failure)) {
          local.hold(change);
          return { waiting: true };
        }
        local.changed(change, result._tag === "Success", inner.data.rowsRev(station));
        if (!c.archived && result._tag === "Success") inner.stations.checkRestores(station, { change });
        return yield* settle(result);
      });
    };
    handlers.chatChange = (_inner, call, progress, at, ctx) => {
      const c = call as Of<"chatChange">;
      const self = this;
      return Effect.gen(function* () {
        if (!("station" in c.op.target)) return yield* Effect.fail(CoreError.invalid(t("core-misc.params.station")));
        const station = c.op.target.station;
        yield* ready(station);
        const row: Record<string, unknown> = {};
        if (c.title !== null) row.title = c.title;
        if (c.pinned !== null) row.pinned = c.pinned ? inner.host.nowMs() : null;
        if (c.keep !== null) row.archiveReminderDismissed = c.keep;
        if (c.hidden !== null) row.hidden = c.hidden;
        if (c.muted !== null) row.muted = c.muted;
        const change = local.changing(station, c.thread, c.session, row, null);
        const result = yield* Effect.result(self.#writeInOrder(JSON.stringify([station, c.op.path]), handlers.op!(inner, { kind: "op", op: c.op }, progress, at, ctx)));
        local.changed(change, result._tag === "Success", inner.data.rowsRev(station));
        return yield* settle(result);
      });
    };
    handlers.decisionAnswer = (_inner, call, progress, at, ctx) => {
      const c = call as Of<"decisionAnswer">;
      const self = this;
      return Effect.gen(function* () {
        yield* ready(c.station);
        const card = yield* self.#pendingCard(c.station, c.thread, c.seq);
        const pickedOptions = c.options ?? (c.option !== undefined ? [c.option] : []);
        const picked = decisions.resolveOptions(card, pickedOptions);
        if (picked === null || picked.length === 0) return yield* Effect.fail(CoreError.invalid(t("core-misc.call.no_option")));
        if (picked.length === 1 && picked[0]!.closes) {
          const single = picked[0]!;
          // (the card's own label and its id: the station keeps and decides by those, not by the words shown here)
          const op = yield* request("decision.close", { station: c.station, thread: c.thread, seq: c.seq, option: single.label, ...(single.id !== undefined ? { optionId: single.id } : {}) });
          const change = local.changing(c.station, c.thread, "", { card: null, decision: null }, null, c.seq);
          const result = yield* Effect.result(handlers.op!(inner, { kind: "op", op }, progress, at, ctx));
          local.changed(change, result._tag === "Success", inner.data.rowsRev(c.station));
          return yield* settle(result);
        }
        const answer = decisions.answer(card, pickedOptions);
        if (answer === null) return yield* Effect.fail(CoreError.invalid(t("core-misc.call.no_option")));
        const [text, quotes] = answer;
        return yield* send(c.station, c.thread, outgoing(inner, c.station, text, [], quotes, null, [], c.serialized === true), ctx, at);
      });
    };
    handlers.decisionReply = (_inner, call, _p, at, ctx) => {
      const c = call as Of<"decisionReply">;
      const self = this;
      return Effect.gen(function* () {
        yield* ready(c.station);
        const card = yield* self.#pendingCard(c.station, c.thread, c.seq);
        const extras = arr(c.attachments).length > 0 || (c.uploads?.length ?? 0) > 0 || arr(c.quotes).length > 0;
        const reply = decisions.reply(card, c.text, extras);
        if (reply === null) return yield* Effect.fail(CoreError.invalid(t("core-misc.call.reply_in_chat")));
        const [text, quotes] = reply;
        return yield* send(c.station, c.thread, outgoing(inner, c.station, text, c.attachments, [...quotes, ...arr(c.quotes)], null, c.uploads, c.serialized === true), ctx, at);
      });
    };
    handlers.decisionDismiss = (_inner, call, progress, at, ctx) => {
      const c = call as Of<"decisionDismiss">;
      return Effect.gen(function* () {
        yield* ready(c.station);
        local.letGo(c.station, c.thread, c.seq);
        const result = yield* Effect.result(handlers.op!(inner, { kind: "op", op: c.op }, progress, at, ctx));
        local.letGoEnded(c.station, c.thread, c.seq, result._tag === "Success", inner.data.rowsRev(c.station));
        return yield* settle(result);
      });
    };
    handlers.chatRef = (_inner, call) => {
      const c = call as Of<"chatRef">;
      return Effect.sync(() => ({ mark: refs.mark(inner.data, c.base ?? inner.host.cloudOrigin(), c.station, c.id, c.title, c.into) }));
    };
    handlers.chatRefsKeep = (_inner, call) => {
      const c = call as Of<"chatRefsKeep">;
      return Effect.sync(() => {
        refs.keep(inner.data, c.links, undefined, inner.host.cloudOrigin());
        return null;
      });
    };
    handlers.profileModels = (_inner, call, progress, at, ctx) => {
      const c = call as Of<"profileModels">;
      return Effect.suspend((): Effect.Effect<unknown, CoreError> => {
        if (!("station" in c.op.target)) return Effect.fail(CoreError.invalid(t("core-misc.params.missing_station")));
        const station = c.op.target.station;
        const key = JSON.stringify([station, c.id]);
        const body = isObject(c.op.body) ? c.op.body : {};
        const slot = this.#profileModels.get(key) ?? { wire: null, next: null };
        const show = () => {
          inner.data.showModelPatches(station, c.id, [slot.wire, slot.next].flatMap((batch) => batch === null ? [] : [batch.body]));
          if (slot.wire === null && slot.next === null) this.#profileModels.delete(key);
        };
        if (slot.next !== null) {
          const next = slot.next.body;
          if (next.modelPolicy !== undefined || body.modelPolicy !== undefined || next.expectedPolicy !== body.expectedPolicy) {
            return Effect.fail(CoreError.invalid(t("core-misc.params.bad_models")));
          }
          slot.next.body = mergeModelPatches(slot.next.body, body);
          show();
          return Deferred.await(slot.next.done);
        }
        const batch: ModelBatch = { body: mergeModelPatches({}, body), done: Deferred.makeUnsafe() };
        if (slot.wire !== null) slot.next = batch;
        else slot.wire = batch;
        this.#profileModels.set(key, slot);
        show();
        const send = Effect.suspend(() => {
          if (slot.next === batch) {
            slot.next = null;
            slot.wire = batch;
            show();
          }
          const patch = { ...batch.body };
          const overview = inner.data.overviewModelFields(station);
          const legacy = get(overview, "profileModelDelta") !== true;
          if (["modelPolicy", "expectedPolicy", "allowedModels"].some((key) => patch[key] !== undefined) &&
              get(overview, "profileModelPolicy") !== true) {
            return Effect.fail(CoreError.invalid(t("web-pages.profiles.modelsUpdateStation")));
          }
          if (!modelDeltaValid(patch)) return Effect.fail(CoreError.invalid(t("core-misc.params.bad_models")));
          if (legacy) {
            const replacements = modelReplacements(inner.data.confirmedProfile(station, c.id), patch);
            if (Object.values(replacements).some((items) => Array.isArray(items) && items.length > 200)) {
              return Effect.fail(CoreError.invalid(t("web-pages.profiles.modelsUpdateStation")));
            }
            if (MODEL_DELTA_FIELDS.some((field) => patch[field] !== undefined)) {
              for (const field of MODEL_DELTA_FIELDS) delete patch[field];
              Object.assign(patch, replacements);
            }
          }
          return handlers.op!(inner, { kind: "op", op: { ...c.op, body: ops.profileInput(patch) } }, progress, at, ctx);
        });
        const wire = slot.wire;
        const run = wire !== null && wire !== batch ? Effect.andThen(Effect.ignore(Deferred.await(wire.done)), send) : send;
        return run.pipe(Effect.onExit((exit) => Effect.sync(() => {
          if (slot.wire === batch) slot.wire = null;
          if (slot.next === batch) slot.next = null;
          show();
          Deferred.doneUnsafe(batch.done, exit);
        })));
      });
    };
    handlers.profilesReorder = (_inner, call, progress, at, ctx) => {
      const c = call as Of<"profilesReorder">;
      const self = this;
      return Effect.gen(function* () {
        // Group `{ profileId: priorityRank }` by target station.
        const byStation = new Map<string, Record<string, number>>();
        const push = (station: string, id: string, rank: number) => {
          if (station === "" || id === "") return;
          let map = byStation.get(station);
          if (!map) {
            map = {};
            byStation.set(station, map);
          }
          map[id] = rank;
        };
        if (c.station !== null) {
          for (let i = 0; i < c.keys.length; i++) push(c.station, c.keys[i]!, i);
        } else {
          const whole = self.#views.ok({ topic: "profilesWhole", scope: c.scope });
          const items = arr(get(whole, "items"));
          const byKey = new Map<string, J>();
          for (const item of items) {
            const k = get(item, "key");
            if (typeof k === "string") byKey.set(k, item);
          }
          for (let i = 0; i < c.keys.length; i++) {
            const item = byKey.get(c.keys[i]!);
            if (!item) continue;
            const members = arr(get(item, "members"));
            let added = false;
            for (const m of members) {
              if (get(m, "role") === "user") continue;
              const st = get(m, "station");
              const pid = get(m, "profileId");
              if (typeof st === "string" && typeof pid === "string" && pid !== "" && get(m, "online") === true) {
                push(st, pid, i);
                added = true;
              }
            }
            if (!added && get(item, "editable") === true) {
              const st = get(item, "station");
              const pid = get(get(item, "profile"), "id");
              if (typeof st === "string" && typeof pid === "string" && pid !== "") push(st, pid, i);
            }
          }
        }
        let updated = 0;
        for (const [station, priorities] of byStation) {
          const batchOp = yield* request("profile.setPriorities", { station, priorities });
          const batchRes = yield* Effect.result(handlers.op!(inner, { kind: "op", op: batchOp }, progress, at, ctx));
          if (batchRes._tag === "Success") {
            updated += Object.keys(priorities).length;
            continue;
          }
          // Older stations that don't expose PUT /profiles/priorities return 404: fall back to PUT /profiles/:id.
          if (batchRes.failure.code === "http" && batchRes.failure.status === 404) {
            for (const [id, priority] of Object.entries(priorities)) {
              const singleOp = yield* request("profile.put", { station, id, input: { priority } });
              yield* handlers.op!(inner, { kind: "op", op: singleOp }, progress, at, ctx);
              updated += 1;
            }
            continue;
          }
          return yield* Effect.fail(batchRes.failure);
        }
        return { updated };
      });
    };
    handlers.chatTabs = (_inner, call) => {
      const c = call as Of<"chatTabs">;
      return Effect.try({
        try: () => {
          const kept = get(get(inner.data.get({ topic: "prefs" }), "chatTabs"), c.chat);
          const [chat, session] = this.#chatOf(c.chat);
          const next = chatTabs.changed(kept, arr(get(chat, "agents")), get(chat, "noChat") === true, session, {
            action: c.action,
            tab: c.tab,
            auto: c.auto,
            ...(c.was !== undefined ? { was: c.was } : {}),
            ...(c.to !== undefined ? { to: c.to } : {}),
          });
          if (next !== null) prefs.set(inner.data, { chatTabs: { [c.chat]: next } }, false, inner.host.nowMs());
          return null;
        },
        catch: asCoreError,
      });
    };
    handlers.chatDismissMoveFailed = (_inner, call) => {
      const c = call as Of<"chatDismissMoveFailed">;
      this.#local.dismissMoveFailed(c.station, c.session, c.at);
      return Effect.succeed(null);
    };
    hooks.updateNoticeOpen = (_inner, station, open) => views.updateNoticeOpen(station, open);
  }
}
