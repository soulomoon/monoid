// WeChat ClawBot (iLink) QR login & re-bind registrations, mirroring feishu/register.ts:
// The person scans the QR code in WeChat (and enters a PIN if `need_verifycode` is returned); the station
// long-polls `get_qrcode_status` (following `scaned_but_redirect` and refreshing expired QR codes up to 3 times),
// persists the registration journal across restarts, and automatically creates or re-binds the connect once confirmed.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Clock, Effect, Exit, FiberSet, Result, Scope } from "effect";
import type { Viewer } from "../mesh/credential.ts";
import { liveClock } from "../ops/fibers.ts";
import { PrivateFile } from "../ops/files.ts";
import type { Lang } from "../ops/i18n.ts";
import { InvalidJsonFile } from "../ops/json-file.ts";
import { log } from "../ops/log.ts";
import {
  DEFAULT_BASE_URL,
  type FetchLike,
  type QrCodeResp,
  type QrStatusResp,
  WeixinClient,
  assertTrustedIlinkUrl,
  assertTrustedRedirectHost,
} from "./client.ts";

export type WeixinRegistrationState = "waiting" | "scanned" | "verify" | "done" | "expired" | "failed";

export type WeixinRegistrationContext = {
  viewer: Viewer;
  lang: Lang;
  input: Record<string, unknown>;
  /// When set, confirmed credentials update this existing connect instead of creating a new one.
  rebindConnectId?: string | null;
};

export type WeixinConfirmed = {
  botToken: string;
  botId: string;
  baseUrl: string;
  userId: string;
};

export type WeixinRegistration = {
  id: string;
  by: string;
  url: string;
  qrcode: string;
  baseUrl: string;
  pollBaseUrl: string;
  routeTag: string | null;
  expiresAt: number;
  state: WeixinRegistrationState;
  error: string | null;
  refreshes: number;
  confirmed: WeixinConfirmed | null;
  botId: string | null;
  workspace: string | null;
  context: WeixinRegistrationContext | null;
  connectId: string | null;
  rebindConnectId: string | null;
};

/// Overview representation (never exposes `botToken` or `qrcode` secret).
export const shownWeixinRegistration = (r: WeixinRegistration) => ({
  id: r.id,
  url: r.url,
  expiresAt: r.expiresAt,
  state: r.state,
  error: r.error,
  botId: r.confirmed?.botId ?? r.botId,
  connectId: r.connectId,
  rebindConnectId: r.rebindConnectId ?? r.context?.rebindConnectId ?? null,
});

export type WeixinQrApi = {
  fetchQrCode(baseUrl: string, routeTag?: string): Promise<QrCodeResp>;
  pollQrStatus(
    baseUrl: string,
    qrcode: string,
    opts: { verifyCode?: string; routeTag?: string; signal?: AbortSignal },
  ): Promise<QrStatusResp>;
};

const MAX_QR_REFRESHES = 3;
const QR_TTL_MS = 5 * 60_000;
const POLL_GAP_MS = 1_000;
const RETRY_GAP_MS = 2_000;
const RETAIN_MS = 24 * 60 * 60_000;
const AUTO_SAVE_MAX_BACKOFF_MS = 30_000;

function defaultApi(doFetch?: FetchLike): WeixinQrApi {
  return {
    fetchQrCode: (baseUrl, routeTag) => new WeixinClient({ baseUrl, routeTag, fetch: doFetch }).fetchQrCode({ baseUrl }),
    pollQrStatus: (baseUrl, qrcode, opts) =>
      new WeixinClient({ baseUrl, routeTag: opts.routeTag, fetch: doFetch }).pollQrStatus(qrcode, {
        baseUrl,
        verifyCode: opts.verifyCode,
        signal: opts.signal,
      }),
  };
}

export class WeixinRegistrations {
  private all = new Map<string, WeixinRegistration>();
  private aborters = new Map<string, AbortController>();
  /// Verification PINs are kept in memory only and never persisted to disk.
  private verifyCodes = new Map<string, string>();
  private listeners = new Set<() => void>();
  private scope: Scope.Closeable;
  private run: (effect: Effect.Effect<void>) => Promise<void>;
  private clock: Clock.Clock;
  private api: WeixinQrApi;
  private pollGapMs: number;
  private file: PrivateFile | undefined;
  private readonly loading: Promise<void>;
  private unread: Error | null = null;
  private loaded = false;
  private create: ((r: WeixinRegistration) => Promise<string>) | null = null;
  private completing = new Map<string, Promise<string>>();
  private started = false;

  constructor(options: { clock?: Clock.Clock; api?: WeixinQrApi; fetch?: FetchLike; file?: string; pollGapMs?: number } = {}) {
    this.clock = options.clock ?? liveClock;
    this.api = options.api ?? defaultApi(options.fetch);
    this.pollGapMs = options.pollGapMs ?? POLL_GAP_MS;
    this.file = options.file === undefined ? undefined : new PrivateFile(options.file);
    this.scope = Effect.runSync(Scope.make());
    const run = Effect.runSync(Scope.provide(FiberSet.makeRuntimePromise<never, void, never>(), this.scope));
    this.run = (effect) => run(effect.pipe(Effect.provideService(Clock.Clock, this.clock)));
    this.loading = this.load();
  }

  private async load(): Promise<void> {
    try {
      await this.read();
    } finally {
      this.loaded = true;
    }
  }

  private async read(): Promise<void> {
    if (this.file === undefined) return;
    let text: string;
    try {
      text = await readFile(this.file.path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.unread = e as Error;
      return;
    }
    let saved: unknown;
    try {
      saved = JSON.parse(text);
    } catch {
      this.unread = new InvalidJsonFile(this.file.path);
      return;
    }
    if (!Array.isArray(saved)) {
      this.unread = new Error("invalid weixin registration store");
      return;
    }
    for (const raw of saved as Array<Record<string, unknown>>) {
      const r = raw as unknown as WeixinRegistration;
      if ("pendingVerifyCode" in raw) delete raw.pendingVerifyCode;
      r.rebindConnectId = r.rebindConnectId ?? r.context?.rebindConnectId ?? null;
      if (!this.all.has(r.id)) this.all.set(r.id, r);
    }
  }

  ready(): Promise<void> {
    return this.loading;
  }

  private persist(): Promise<void> {
    if (this.file === undefined) return Promise.resolve();
    if (!this.loaded) return this.loading.then(() => this.persist());
    if (this.unread !== null) return Promise.reject(this.unread);
    return this.file.write(`${JSON.stringify([...this.all.values()])}\n`);
  }

  async written(): Promise<void> {
    await this.loading;
    await this.file?.written();
  }

  private persistSoon(id: string) {
    this.persist().catch((e) => log.warn("weixin", "weixin registration not stored", { id, error: (e as Error).message }));
  }

  start(create: (r: WeixinRegistration) => Promise<string>) {
    this.create = create;
    if (this.started) return;
    this.started = true;
    void this.loading.then(() => this.resume());
  }

  private resume() {
    const now = this.now();
    let changed = false;
    for (const r of this.all.values()) {
      if (r.state === "waiting" || r.state === "scanned" || r.state === "verify") {
        if (r.expiresAt <= now) {
          r.state = "expired";
          r.url = "";
          r.qrcode = "";
          changed = true;
          this.expireLater(r);
        } else {
          this.watch(r);
        }
      } else if (r.state === "done" && r.confirmed !== null && r.connectId === null && r.context !== null) {
        this.autoSave(r);
      } else {
        this.expireLater(r);
      }
    }
    if (changed) {
      this.persistSoon("resume");
      this.changed();
    }
  }

  private expireLater(r: WeixinRegistration) {
    const wait = Math.max(0, r.expiresAt + RETAIN_MS - this.now());
    void this.run(
      Effect.sleep(wait).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (this.all.get(r.id) !== r) return;
            if (r.state === "waiting" || r.state === "scanned" || r.state === "verify") return;
            if (r.state === "done" && r.confirmed !== null && r.connectId === null) return;
            this.all.delete(r.id);
            this.verifyCodes.delete(r.id);
            this.persistSoon(r.id);
            this.changed();
          }),
        ),
      ),
    ).catch(() => {});
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed() {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (e) {
        log.warn("weixin", "weixin registration listener failed", { error: (e as Error).message });
      }
    }
  }

  private now(): number {
    return this.clock.currentTimeMillisUnsafe();
  }

  private prune() {
    const cutoff = this.now() - RETAIN_MS;
    let dropped = false;
    for (const [id, r] of this.all) {
      const unsavedConfirmed = r.state === "done" && r.confirmed !== null && r.connectId === null;
      if (r.state !== "waiting" && r.state !== "scanned" && r.state !== "verify" && !unsavedConfirmed && r.expiresAt < cutoff) {
        this.all.delete(id);
        dropped = true;
      }
    }
    if (dropped) this.persistSoon("prune");
  }

  /// Registrations visible to `by` in `workspace` (only their own).
  of(by: string, workspace?: string | null): ReturnType<typeof shownWeixinRegistration>[] {
    this.prune();
    const out: ReturnType<typeof shownWeixinRegistration>[] = [];
    for (const r of this.all.values()) {
      if (r.by !== by) continue;
      if (workspace !== undefined && r.workspace !== workspace) continue;
      out.push(shownWeixinRegistration(r));
    }
    return out;
  }

  /// Begin a new QR login flow.
  async begin(
    by: string,
    opts: {
      baseUrl?: string | null;
      routeTag?: string | null;
      context?: WeixinRegistrationContext | null;
      workspace?: string | null;
    } = {},
  ): Promise<WeixinRegistration> {
    await this.loading;
    this.prune();
    const baseUrl = assertTrustedIlinkUrl(opts.baseUrl, DEFAULT_BASE_URL, "baseUrl");
    const routeTag = opts.routeTag?.trim() || null;
    const qr = await this.api.fetchQrCode(baseUrl, routeTag ?? undefined);
    const id = randomBytes(12).toString("hex");
    const r: WeixinRegistration = {
      id,
      by,
      url: qr.qrcode_img_content,
      qrcode: qr.qrcode,
      baseUrl,
      pollBaseUrl: baseUrl,
      routeTag,
      expiresAt: this.now() + QR_TTL_MS,
      state: "waiting",
      error: null,
      refreshes: 0,
      confirmed: null,
      botId: null,
      workspace: opts.workspace ?? null,
      context: opts.context ?? null,
      connectId: null,
      rebindConnectId: opts.context?.rebindConnectId ?? null,
    };
    this.all.set(id, r);
    await this.persist();
    this.changed();
    this.watch(r);
    return r;
  }

  /// Submit a phone PIN verification code when the registration is in state `verify` (kept in memory only).
  async submitVerifyCode(id: string, by: string, workspace: string | null, code: string): Promise<WeixinRegistration | null> {
    await this.loading;
    const r = this.all.get(id);
    if (!r || r.by !== by || r.workspace !== workspace) return null;
    if (r.state !== "verify" && r.state !== "scanned" && r.state !== "waiting") return null;
    const trimmed = code.trim();
    if (trimmed === "") return null;
    this.verifyCodes.set(id, trimmed);
    r.error = null;
    this.changed();
    this.aborters.get(id)?.abort();
    return r;
  }

  /// Cancel an in-flight or finished registration.
  async cancel(id: string, by: string, workspace: string | null): Promise<boolean> {
    await this.loading;
    const r = this.all.get(id);
    if (!r || r.by !== by || r.workspace !== workspace) return false;
    this.aborters.get(id)?.abort();
    this.aborters.delete(id);
    this.verifyCodes.delete(id);
    this.all.delete(id);
    await this.persist();
    this.changed();
    return true;
  }

  /// Idempotent completion used by both `autoSave` and explicit `POST /weixin/connects`.
  async complete(
    id: string,
    by: string,
    workspace: string | null,
    save: (r: WeixinRegistration) => Promise<string>,
  ): Promise<string | null> {
    await this.loading;
    const r = this.all.get(id);
    if (!r || r.by !== by || r.workspace !== workspace) return null;
    if (r.connectId !== null) return r.connectId;
    if (r.state !== "done" || r.confirmed === null) return null;
    const running = this.completing.get(id);
    if (running) return running;
    const task = (async () => {
      try {
        const connectId = await save(r);
        const prev = {
          connectId: r.connectId,
          botId: r.botId,
          confirmed: r.confirmed,
          context: r.context,
          url: r.url,
          qrcode: r.qrcode,
          error: r.error,
        };
        r.connectId = connectId;
        r.botId = r.confirmed?.botId ?? r.botId;
        r.confirmed = null;
        r.context = null;
        r.url = "";
        r.qrcode = "";
        r.error = null;
        this.verifyCodes.delete(id);
        try {
          await this.persist();
        } catch (e) {
          Object.assign(r, prev);
          throw e;
        }
        this.expireLater(r);
        this.changed();
        return connectId;
      } finally {
        this.completing.delete(id);
      }
    })();
    this.completing.set(id, task);
    return task;
  }

  private autoSave(r: WeixinRegistration) {
    if (this.create === null || r.context === null || r.confirmed === null) return;
    const save = this.create;
    const self = this;
    void this.run(
      Effect.gen(function* () {
        let waitMs = RETRY_GAP_MS;
        while (self.all.get(r.id) === r && r.connectId === null && r.confirmed !== null && r.context !== null) {
          const out = yield* Effect.result(
            Effect.tryPromise({
              try: () => self.complete(r.id, r.by, r.workspace, save),
              catch: (e) => e as Error,
            }),
          );
          if (Result.isSuccess(out)) return;
          r.error = out.failure.message;
          self.persistSoon(r.id);
          self.changed();
          yield* Effect.sleep(waitMs);
          waitMs = Math.min(waitMs * 2, AUTO_SAVE_MAX_BACKOFF_MS);
        }
      }),
    ).catch(() => {});
  }

  private watch(r: WeixinRegistration) {
    const self = this;
    const loop: Effect.Effect<void, never> = Effect.gen(function* () {
      while (self.all.get(r.id) === r && (r.state === "waiting" || r.state === "scanned" || r.state === "verify")) {
        if (self.now() >= r.expiresAt) {
          const refreshed = yield* Effect.promise(() => self.tryRefresh(r));
          if (!refreshed) return;
          continue;
        }
        const ac = new AbortController();
        self.aborters.set(r.id, ac);
        const sentCode = self.verifyCodes.get(r.id);
        const polled = yield* Effect.result(
          Effect.tryPromise({
            try: () =>
              self.api.pollQrStatus(r.pollBaseUrl, r.qrcode, {
                verifyCode: sentCode,
                routeTag: r.routeTag ?? undefined,
                signal: ac.signal,
              }),
            catch: (e) => e as Error,
          }),
        );
        if (self.aborters.get(r.id) === ac) self.aborters.delete(r.id);
        if (self.all.get(r.id) !== r) return;
        if (Result.isFailure(polled)) {
          if (ac.signal.aborted && self.verifyCodes.has(r.id)) continue;
          if (ac.signal.aborted) return;
          log.warn("weixin", "qr status poll error; retrying", { id: r.id, error: polled.failure.message });
          yield* Effect.sleep(RETRY_GAP_MS);
          continue;
        }
        const st = polled.success;
        const status = st.status;
        if (status === "wait") {
          yield* Effect.sleep(self.pollGapMs);
          continue;
        }
        if (status === "scaned") {
          if (sentCode !== undefined && self.verifyCodes.get(r.id) === sentCode) self.verifyCodes.delete(r.id);
          if (r.state !== "scanned") {
            r.state = "scanned";
            r.error = null;
            self.persistSoon(r.id);
            self.changed();
          }
          yield* Effect.sleep(self.pollGapMs);
          continue;
        }
        if (status === "scaned_but_redirect") {
          if (typeof st.redirect_host === "string" && st.redirect_host.trim() !== "") {
            try {
              r.pollBaseUrl = assertTrustedRedirectHost(st.redirect_host);
            } catch {
              r.state = "failed";
              r.error = "WeChat redirected to an untrusted host";
              r.url = "";
              r.qrcode = "";
              self.verifyCodes.delete(r.id);
              self.persistSoon(r.id);
              self.expireLater(r);
              self.changed();
              return;
            }
          }
          if (r.state !== "scanned") r.state = "scanned";
          r.error = null;
          self.persistSoon(r.id);
          self.changed();
          yield* Effect.sleep(self.pollGapMs);
          continue;
        }
        if (status.includes("need_verifycode")) {
          if (sentCode !== undefined && self.verifyCodes.get(r.id) === sentCode) {
            self.verifyCodes.delete(r.id);
            r.error = "Invalid verification code; please check your phone and try again";
          } else {
            r.error = null;
          }
          r.state = "verify";
          self.persistSoon(r.id);
          self.changed();
          yield* Effect.sleep(self.pollGapMs);
          continue;
        }
        if (status === "expired" || status === "verify_code_blocked") {
          const refreshed = yield* Effect.promise(() => self.tryRefresh(r));
          if (!refreshed) return;
          continue;
        }
        if (status === "confirmed") {
          const botToken = typeof st.bot_token === "string" ? st.bot_token.trim() : "";
          const botId = typeof st.ilink_bot_id === "string" ? st.ilink_bot_id.trim() : "";
          const userId = typeof st.ilink_user_id === "string" ? st.ilink_user_id.trim() : "";
          self.verifyCodes.delete(r.id);
          if (botToken === "" || botId === "" || userId === "") {
            r.state = "failed";
            r.error = "WeChat confirmation returned incomplete credentials";
            r.url = "";
            r.qrcode = "";
            self.persistSoon(r.id);
            self.expireLater(r);
            self.changed();
            return;
          }
          let baseUrl: string;
          try {
            baseUrl = assertTrustedIlinkUrl(st.baseurl, r.baseUrl, "baseurl");
          } catch {
            r.state = "failed";
            r.error = "WeChat confirmation returned an untrusted baseUrl";
            r.url = "";
            r.qrcode = "";
            self.persistSoon(r.id);
            self.expireLater(r);
            self.changed();
            return;
          }
          r.state = "done";
          r.error = null;
          r.botId = botId;
          r.url = "";
          r.qrcode = "";
          r.confirmed = { botToken, botId, baseUrl, userId };
          self.persistSoon(r.id);
          self.changed();
          self.autoSave(r);
          return;
        }
        if (status === "binded_redirect") {
          r.state = "failed";
          r.error = "This WeChat bot is already bound";
          r.url = "";
          r.qrcode = "";
          self.verifyCodes.delete(r.id);
          self.persistSoon(r.id);
          self.expireLater(r);
          self.changed();
          return;
        }
        yield* Effect.sleep(self.pollGapMs);
      }
    });
    void this.run(loop).catch(() => {});
  }

  private async tryRefresh(r: WeixinRegistration): Promise<boolean> {
    if (r.refreshes >= MAX_QR_REFRESHES) {
      r.state = "expired";
      r.url = "";
      r.qrcode = "";
      this.verifyCodes.delete(r.id);
      this.persistSoon(r.id);
      this.expireLater(r);
      this.changed();
      return false;
    }
    try {
      const next = await this.api.fetchQrCode(r.baseUrl, r.routeTag ?? undefined);
      r.refreshes += 1;
      r.qrcode = next.qrcode;
      r.url = next.qrcode_img_content;
      r.pollBaseUrl = r.baseUrl;
      r.expiresAt = this.now() + QR_TTL_MS;
      r.state = "waiting";
      this.verifyCodes.delete(r.id);
      r.error = null;
      this.persistSoon(r.id);
      this.changed();
      return true;
    } catch (e) {
      r.state = "failed";
      r.error = (e as Error).message;
      r.url = "";
      r.qrcode = "";
      this.verifyCodes.delete(r.id);
      this.persistSoon(r.id);
      this.expireLater(r);
      this.changed();
      return false;
    }
  }

  async close(): Promise<void> {
    for (const ac of this.aborters.values()) ac.abort();
    this.aborters.clear();
    this.verifyCodes.clear();
    await Effect.runPromise(Scope.close(this.scope, Exit.void));
    await this.written().catch(() => {});
  }
}
