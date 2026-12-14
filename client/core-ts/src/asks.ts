// What a UI asks the core to find out: where one of still.fail's links opens in the app, whether a newer
// app is out, a picture (fetched once and kept on the device), the buddies a Slack app can wear, a dev cloud's sign-in.
import { Deferred, Effect, type Result, Semaphore } from "effect";
import buddiesList from "../../../web/public/avatars/index.json" with { type: "json" };
import { RELEASE_KEYS } from "../../../shared/release-keys.ts";
import { type Deltas, type DesktopReleaseKind, SIGNED_DESKTOP_FROM_BUILD, deltaFrom, desktopReleaseWords, feedDeltas } from "./app-release.ts";
import { encodeComponent } from "./accounts.ts";
import type { AccountSessions } from "./account-provider.ts";
import type { Ask } from "./asks-parse.ts";
import * as brand from "./brand.ts";
import { conform } from "./conform.ts";
import { CoreError, HostError } from "./error.ts";
import { header, type Host } from "./host.ts";
import { t } from "./i18n.ts";
import { Beside } from "./protocol.ts";
import { CLOUD_HOSTS } from "./refLinks.ts";
import { fromUtf8, hex, isObject, parseJson, sha256, toJsonBytes, utf8 } from "./util.ts";

// deno-lint-ignore no-explicit-any
type J = any;

const PICTURES = 256;
/// In-memory byte cap for `#pictures` so decoded image caches stay bounded without thrashing on clear-all.
const PICTURES_MEM_BYTES = 16 * 1024 * 1024;
/// A picture that could not be fetched is not asked for again for this long: a Google account's, where Google cannot be
/// reached, waited 15 s each time it was drawn, about half of a phone's.
export const PICTURE_RETRY_MS = 10 * 60_000;
/// Bounded deadline for an explicit interactive `app.update (now: true)` cloud check.
export const UPDATE_NOW_TIMEOUT_MS = 4_000;
/// Pictures kept on the device past the app's life, so a face is there before (or without) the network: each under
/// `picture-<sha256 of its address>` (its kind, a newline, its bytes); `pictures` lists them, the least lately had
/// first, with what stands in for an address not had yet (an account's picture changed: its last one). An address
/// names one picture for good (still.fail cloud's icons are by their hash, a Google account's changes with its
/// picture), so one kept is never fetched again. Past either bound the least lately had go.
export const PICTURES_KEY = "pictures";
export const PICTURES_KEPT = 256;
export const PICTURES_BYTES = 32 * 1024 * 1024;

type Picture = Deferred.Deferred<[string, Uint8Array] | null, CoreError>;
type PictureEntry = { deferred: Picture; bytes: number; settled: boolean };
/// What is kept: each picture's name and size, the least lately had first; the name of the one standing in for each
/// not had yet.
type Kept = { kept: [string, number][]; standIn: Record<string, string> };

/// What build `to` brings this app at build `from`: the changelog's lines for it (Changelog.brings).
export type Brings = (from: number, to: number) => Effect.Effect<string[]>;

export class Asks {
  readonly #host: Host;
  readonly #brings: Brings;
  /// The newest release of each feed as read (when, the release, its deltas, optional expiry ms), shared by every build asking.
  readonly #releases = new Map<string, [number, J, Deltas | null, number | null]>();
  readonly #pictures = new Map<string, PictureEntry>();
  #pictureBytes = 0;
  /// Pictures that could not be fetched: when, and why.
  readonly #pictureFailed = new Map<string, [number, CoreError]>();
  /// What is kept on the device, read once.
  #kept: Kept | null = null;
  /// The accounts' pictures changed (`[before, now]`), not yet among what is kept: taken in turn, before any picture
  /// is answered for one not had.
  readonly #changed: [string, string][] = [];
  readonly #taking = Semaphore.makeUnsafe(1);

  /// The station a link names now (views.ts `stationNow`: one that took a lost one's place).
  readonly #now: (address: string) => string;

  /// Where a chat a link names went to another station (data.ts chatNow).
  readonly #chatNow: ChatNow;

  constructor(host: Host, brings: Brings, now: (address: string) => string = (a) => a, chatNow: ChatNow = () => null) {
    this.#host = host;
    this.#brings = brings;
    this.#now = now;
    this.#chatNow = chatNow;
  }

  run(ask: Ask, accounts: AccountSessions): Effect.Effect<unknown, CoreError> {
    switch (ask.kind) {
      case "linkParse":
        return Effect.succeed(linkNow(linkTarget(ask.url, this.#host.cloudOrigin()), this.#now, this.#chatNow));
      case "appUpdate":
        // (youdid.wtf's builds are its platform's beta feed; an app of its own on the test channel names its feed whole)
        return this.update(ask.platform, ask.version, ask.now, brand.testApp(), ask.keys);
      case "picture":
        // (what goes beside the answer is the UI's, moved away on the web (its worker's toPage): `picture`'s bytes are
        // shared by everyone asking and kept for the next (#pictures), so each answer is a copy of them)
        return ask.kept
          ? Effect.map(this.pictureKept(ask.url), ([kind, bytes]) => new Beside({ type: kind }, bytes))
          : Effect.map(this.picture(ask.url), ([kind, bytes]) => new Beside({ type: kind }, bytes.slice()));
      case "buddies":
        return Effect.succeed(buddies());
      case "devSignIn":
        return Effect.gen({ self: this }, function* () {
          const origin = this.#host.cloudOrigin();
          if (!devCloud(origin)) return yield* Effect.fail(CoreError.invalid(t("core-misc.ask.dev_only")));
          const url = `${origin}/__dev/account?user=${encodeComponent(ask.user)}`;
          const response = yield* Effect.mapError(this.#host.fetch({ method: "GET", url, headers: [], body: null }), (e) => new CoreError("dev_cloud", t("core-misc.ask.dev_cloud", { error: e.message })));
          const account = response.status === 200 ? parseJson(response.body) : undefined;
          if (account === undefined) return yield* Effect.fail(new CoreError("dev_cloud", t("core-misc.ask.dev_cloud", { error: response.status })));
          yield* accounts.migrate([account]);
          return null;
        });
    }
  }

  /// The newest build of `platform`'s feed (its beta feed, `<platform>/beta`, where `beta`) when newer than `version`,
  /// with what it brings this app (`news`: the changelog's lines for it after `version`; the app's home offers a build
  /// only with some), and the delta from `version` where the feed offers one (`delta`, app-release.ts). A Windows build
  /// signed by one of `keys` is taken too (app-release.ts).
  update(platform: string, version: number, now: boolean, beta: boolean, keys: readonly string[] = []): Effect.Effect<J, CoreError> {
    return Effect.flatMap(this.#newest(platform, version, now, beta, keys), (kept) =>
      kept === null ? Effect.succeed(null) : Effect.map(this.#brings(version, kept[0].versionCode), (news) => ({ ...kept[0], news, delta: deltaFrom(kept[1], version) })),
    );
  }

  /// still.fail cloud says a release is out: the newest of each feed is read again when next asked.
  released(): void {
    this.#releases.clear();
  }

  #newest(platform: string, version: number, now: boolean, beta: boolean, keys: readonly string[]): Effect.Effect<[J, Deltas | null] | null, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const feed = beta ? `${platform}/beta` : platform;
      const newer = (kept: [number, J, Deltas | null, number | null] | undefined): [J, Deltas | null] | null => {
        if (!kept) return null;
        if (kept[3] !== null && time > kept[3]) return null;
        const release = kept[1];
        return release !== null && release !== undefined && typeof release.versionCode === "number" && release.versionCode > version ? [release, kept[2]] : null;
      };
      const time = this.#host.nowMs();
      const kept = this.#releases.get(feed);
      // What was read is kept until still.fail cloud says a release is out (`released`), or its signed `expires` passes;
      // the person's own check always asks anew.
      if (kept && !now && (kept[3] === null || time <= kept[3])) return newer(kept);
      this.#releases.set(feed, [time, kept?.[1] ?? null, kept?.[2] ?? null, kept?.[3] ?? null]);
      const url = `${this.#host.cloudOrigin()}/releases/${feed}/latest.json`;
      const req = this.#host.fetch({ method: "GET", url, headers: [["cache-control", "no-cache"]], body: null });
      const response = yield* Effect.result(
        now
          ? Effect.flatMap(
              Effect.timeoutOption(req, UPDATE_NOW_TIMEOUT_MS), // timer: bound interactive app.update check deadline
              (o) => (o._tag === "Some" ? Effect.succeed(o.value) : Effect.fail(new HostError("timed out"))),
            )
          : req,
      );
      if (response._tag === "Failure") {
        // Not read: asked again the next time it is asked for.
        if (kept) this.#releases.set(feed, kept);
        else this.#releases.delete(feed);
        if (now) return yield* Effect.fail(CoreError.plainly("app_update", response.failure, t("core-misc.ask.update_failed", { error: CoreError.host(response.failure).message })));
        return newer(kept);
      }
      const raw = response.success.status === 200 ? parseJson(response.success.body) : undefined;
      // (`delta` is the answer's, picked for the build asking: never the feed's own)
      const shaped = raw !== undefined ? conform("AppRelease", isObject(raw) ? { ...raw, delta: null } : raw) : null;
      let release = shaped !== null && "ok" in shaped ? shaped.ok : null;
      // Desktop release Ed25519 verification (app-release.ts):
      // - Windows: always required (unsigned feeds are always rejected).
      // - macOS / Linux: required for all builds >= SIGNED_DESKTOP_FROM_BUILD (prevents signature-stripping
      //   attacks on all new releases) AND whenever a feed carries a `signed` manifest.
      const platHead = platform.split("/")[0];
      // (a machine's own feed is its platform's: Windows on ARM64's win-arm64, as linux-arm64's is Linux's)
      const win = platHead === "win" || platHead === "win-arm64";
      const desktopKind: DesktopReleaseKind | null =
        win ? "stillfail-desktop-win"
        : platHead === "mac" ? "stillfail-desktop-mac"
        : platHead === "linux" || platHead === "linux-arm64" ? "stillfail-desktop-linux"
        : null;
      const releaseBuild = isObject(release) && typeof release.versionCode === "number" ? release.versionCode : 0;
      const mustVerify =
        win ||
        (desktopKind !== null &&
          (releaseBuild >= SIGNED_DESKTOP_FROM_BUILD || (isObject(raw) && raw.signed !== undefined)));
      const signed = release !== null && desktopKind !== null && mustVerify
        ? desktopReleaseWords(raw, desktopKind, [...RELEASE_KEYS, ...keys], Math.floor(time / 1000))
        : null;
      // (one kind signs both Windows machines' installers: a feed of one taking the other's, signed and whole, is
      // refused by the machine its signed file names, x64's `-x64-win.exe`, ARM64's `-arm64-win.exe`)
      const machine = platHead === "win-arm64" ? "-arm64-win.exe" : "-x64-win.exe";
      const verified = signed !== null && win && "words" in signed && !String(signed.words.file ?? "").endsWith(machine)
        ? { why: `the signed installer ${String(signed.words.file ?? "")} is not this machine's (${machine})` }
        : signed;
      if (verified !== null && "why" in verified) {
        console.warn(`app.update: ${feed}: ${verified.why}`);
        if (now) return yield* Effect.fail(new CoreError("app_update", t("core-misc.ask.update_unsigned")));
        release = null;
      }
      if (now && release === null) return yield* Effect.fail(new CoreError("app_update", t("core-misc.ask.update_retry")));
      // Whenever a desktop feed is Ed25519-verified (Windows always; macOS/Linux when signed), delta reconstruction MUST
      // bind to the signed words' `raw` hash/size (never falling back to an unauthenticated outer `feed.raw`).
      // If signed words omit `raw`, `signedRaw = null` disables deltas and falls back cleanly to the signed full package.
      const signedRaw =
        verified !== null && "words" in verified
          ? (verified.words.raw ?? null)
          : undefined;
      const expiresAtMs =
        verified !== null && "words" in verified && typeof verified.words.expires === "number"
          ? verified.words.expires * 1000
          : null;
      if (release !== null) this.#releases.set(feed, [time, release, feedDeltas(raw, release, signedRaw), expiresAtMs]);
      return newer(this.#releases.get(feed));
    });
  }

  /// A picture by its address, fetched once (those asking together share the one fetch) and kept: one kept is answered
  /// from the device. One that cannot be had is answered with what stands in for it, when something does.
  picture(url: string): Effect.Effect<[string, Uint8Array], CoreError> {
    return Effect.gen({ self: this }, function* () {
      if (!(url.startsWith("https://") || url.startsWith("http://"))) return yield* Effect.fail(CoreError.invalid(t("core-misc.ask.bad_picture_url")));
      while (true) {
        const failed = this.#pictureFailed.get(url);
        if (failed !== undefined && this.#host.nowMs() - failed[0] < PICTURE_RETRY_MS) return yield* this.#standIn(url, failed[1]);
        let entry = this.#pictures.get(url);
        if (entry) {
          this.#pictures.delete(url);
          this.#pictures.set(url, entry);
        } else {
          const made = Deferred.makeUnsafe<[string, Uint8Array] | null, CoreError>();
          const own: PictureEntry = { deferred: made, bytes: 0, settled: false };
          entry = own;
          this.#pictures.set(url, own);
          this.#trimPictures(url);
          // Settled in the same step the fetch ends in: an interruption anywhere before that (or a defect) lets the entry go
          // and answers null, so those waiting fetch it themselves rather than wait for ever.
          let finished = false;
          const settle = (fetched: Result.Result<[string, Uint8Array], CoreError>) => Effect.sync(() => {
            finished = true;
            if (fetched._tag === "Success") {
              own.settled = true;
              own.bytes = fetched.success[1].byteLength;
              if (this.#pictures.get(url) === own) {
                this.#pictureBytes += own.bytes;
                this.#trimPictures(url);
              }
              Deferred.doneUnsafe(made, Effect.succeed(fetched.success));
            } else {
              if (this.#pictures.get(url) === own) {
                this.#pictures.delete(url);
                this.#pictureBytes -= own.bytes;
              }
              Deferred.doneUnsafe(made, Effect.fail(fetched.failure));
            }
          });
          yield* Effect.ensuring(
            Effect.tap(
              Effect.result(
                Effect.flatMap(this.#keptPicture(pictureName(url)), (kept) =>
                  kept !== null
                    ? Effect.succeed(kept)
                    : Effect.flatMap(
                        Effect.mapError(this.#host.fetch({ method: "GET", url: this.#host.pictureVia?.(url) ?? url, headers: [], body: null }), (e) => CoreError.plainly("picture", e, t("core-misc.ask.picture_failed", { error: CoreError.host(e).message }))),
                        (r) => (r.status !== 200 ? Effect.fail(new CoreError("picture", t("core-misc.ask.picture_failed", { error: r.status }))) : Effect.as(this.#keep(url, header(r, "content-type") ?? "", r.body), [header(r, "content-type") ?? "", r.body] as [string, Uint8Array])),
                      ),
                ),
              ),
              settle,
            ),
            Effect.sync(() => {
              if (finished) return;
              if (this.#pictures.get(url) === own) this.#pictures.delete(url);
              Deferred.doneUnsafe(made, Effect.succeed(null));
            }),
          );
        }
        const got = yield* Effect.result(Deferred.await(entry.deferred));
        if (got._tag === "Failure") {
          if (this.#pictures.get(url) === entry) {
            this.#pictures.delete(url);
            this.#pictureBytes -= entry.bytes;
          }
          if (this.#pictureFailed.size >= PICTURES) this.#pictureFailed.delete(this.#pictureFailed.keys().next().value!);
          this.#pictureFailed.set(url, [this.#host.nowMs(), got.failure]);
          return yield* this.#standIn(url, got.failure);
        }
        if (got.success === null) continue;
        this.#pictureFailed.delete(url);
        return got.success;
      }
    });
  }

  #trimPictures(keepUrl: string): void {
    if (this.#pictures.size <= PICTURES && this.#pictureBytes <= PICTURES_MEM_BYTES) return;
    for (const [k, v] of this.#pictures) {
      if (this.#pictures.size <= PICTURES && this.#pictureBytes <= PICTURES_MEM_BYTES) break;
      if (k === keepUrl || !v.settled) continue;
      this.#pictures.delete(k);
      this.#pictureBytes -= v.bytes;
    }
  }

  /// A picture by its address as the device holds it, never waiting on the network: kept (or what stands in for it),
  /// else none (no bytes, the kind ""), its fetch set off meanwhile as `picture` does it, so that the asking that follows
  /// shares it. What the app's page opening waits for (apps/mbui's core_pictures.mbt: a page waits for a face the device
  /// has, never for one the network is to bring).
  pictureKept(url: string): Effect.Effect<[string, Uint8Array], CoreError> {
    return Effect.gen({ self: this }, function* () {
      if (!(url.startsWith("https://") || url.startsWith("http://"))) return yield* Effect.fail(CoreError.invalid(t("core-misc.ask.bad_picture_url")));
      const kept = yield* this.#keptPicture(pictureName(url));
      if (kept !== null) return kept;
      const failed = this.#pictureFailed.get(url);
      if (failed !== undefined && this.#host.nowMs() - failed[0] < PICTURE_RETRY_MS) {
        const standing = yield* Effect.result(this.#standIn(url, failed[1]));
        return standing._tag === "Success" ? standing.success : (["", new Uint8Array(0)] as [string, Uint8Array]);
      }
      // (not on the device: fetched as `picture` fetches it, once, whoever asks; answered none now)
      if (!this.#pictures.has(url)) Effect.runFork(Effect.ignore(this.picture(url)));
      return ["", new Uint8Array(0)] as [string, Uint8Array];
    });
  }

  /// Follows the accounts' pictures: one changed has its last one stand in for it until it is had (its new address
  /// not reached yet, as a Google account's where Google cannot be).
  follow(accounts: AccountSessions): void {
    const was = new Map(accounts.list().map((a) => [a.sub, a.picture]));
    accounts.onChange(() => {
      for (const a of accounts.list()) {
        const before = was.get(a.sub);
        was.set(a.sub, a.picture);
        if (before === undefined || before === "" || a.picture === "" || before === a.picture) continue;
        this.#changed.push([before, a.picture]);
        Effect.runFork(this.#takeChanged());
      }
    });
  }

  #takeChanged(): Effect.Effect<void> {
    return this.#taking.withPermits(1)(Effect.suspend(() => Effect.forEach(this.#changed.splice(0), ([before, now]) => this.replaced(before, now), { discard: true })));
  }

  /// `now` is the picture `before` was: until `now` is had, `before` (when kept) is answered for it.
  replaced(before: string, now: string): Effect.Effect<void> {
    return Effect.flatMap(this.#index(), (kept) => {
      const [from, to] = [pictureName(before), pictureName(now)];
      const has = (name: string) => kept.kept.some(([n]) => n === name);
      // `before` itself, else what stood in for it (never had either): the last picture had.
      const other = has(from) ? from : kept.standIn[from];
      if (other === undefined || has(to)) return Effect.void;
      kept.standIn[to] = other;
      return this.#writeIndex(kept);
    });
  }

  /// What stands in for `url`, or `error`.
  #standIn(url: string, error: CoreError): Effect.Effect<[string, Uint8Array], CoreError> {
    return Effect.flatMap(Effect.andThen(this.#takeChanged(), this.#index()), (kept) => {
      const other = kept.standIn[pictureName(url)];
      if (other === undefined) return Effect.fail(error);
      return Effect.flatMap(this.#keptPicture(other), (picture) => (picture === null ? Effect.fail(error) : Effect.succeed(picture)));
    });
  }

  /// A kept picture by its name, now the most lately had; null when none is.
  #keptPicture(name: string): Effect.Effect<[string, Uint8Array] | null> {
    return Effect.flatMap(this.#index(), (kept) => {
      const at = kept.kept.findIndex(([n]) => n === name);
      if (at < 0) return Effect.succeed(null);
      return Effect.map(Effect.orElseSucceed(this.#host.storageGet(`picture-${name}`), () => null), (bytes) => {
        const cut = bytes === null ? -1 : bytes.indexOf(10);
        if (bytes === null || cut < 0) return null;
        // (Written down with the next one kept: a picture had is not a write.)
        kept.kept.push(...kept.kept.splice(at, 1));
        return [fromUtf8(bytes.subarray(0, cut)), bytes.slice(cut + 1)] as [string, Uint8Array];
      });
    });
  }

  /// Keeps a picture fetched, best effort: the least lately had go past the bounds.
  #keep(url: string, kind: string, body: Uint8Array): Effect.Effect<void> {
    return Effect.flatMap(this.#index(), (kept) =>
      Effect.gen({ self: this }, function* () {
        const name = pictureName(url);
        const head = utf8(`${kind.replaceAll("\n", "")}\n`);
        const bytes = new Uint8Array(head.length + body.length);
        bytes.set(head);
        bytes.set(body, head.length);
        if (bytes.length > PICTURES_BYTES) return;
        const written = yield* Effect.result(this.#host.storageSet(`picture-${name}`, bytes));
        if (written._tag === "Failure") return;
        kept.kept = kept.kept.filter(([n]) => n !== name);
        kept.kept.push([name, bytes.length]);
        delete kept.standIn[name];
        let total = kept.kept.reduce((sum, [, size]) => sum + size, 0);
        while (kept.kept.length > PICTURES_KEPT || total > PICTURES_BYTES) {
          const [gone, size] = kept.kept.shift()!;
          total -= size;
          yield* Effect.ignore(this.#host.storageDelete(`picture-${gone}`), { log: "Unhandled", message: "asked picture removed" });
        }
        yield* this.#writeIndex(kept);
      }),
    );
  }

  #index(): Effect.Effect<Kept> {
    return Effect.suspend(() => {
      if (this.#kept !== null) return Effect.succeed(this.#kept);
      return Effect.map(Effect.orElseSucceed(this.#host.storageGet(PICTURES_KEY), () => null), (bytes) => {
        if (this.#kept === null) this.#kept = readKept(parseJson(bytes));
        return this.#kept;
      });
    });
  }

  /// Writes what is kept down, what stands in for none kept left out.
  #writeIndex(kept: Kept): Effect.Effect<void> {
    const names = new Set(kept.kept.map(([name]) => name));
    for (const [name, other] of Object.entries(kept.standIn)) if (!names.has(other)) delete kept.standIn[name];
    return Effect.ignore(this.#host.storageSet(PICTURES_KEY, toJsonBytes(kept)), { log: "Unhandled", message: "asked pictures kept" });
  }
}

/// A picture's name among those kept: its address's sha256.
function pictureName(url: string): string {
  return hex(sha256(utf8(url)));
}

function readKept(raw: unknown): Kept {
  const kept: Kept = { kept: [], standIn: {} };
  if (!isObject(raw)) return kept;
  if (Array.isArray(raw.kept)) for (const e of raw.kept) if (Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "number") kept.kept.push([e[0], e[1]]);
  if (isObject(raw.standIn)) for (const [name, other] of Object.entries(raw.standIn)) if (typeof other === "string") kept.standIn[name] = other;
  return kept;
}

/// A dev cloud on this machine or the emulator's host.
export function devCloud(origin: string): boolean {
  if (!origin.startsWith("http://")) return false;
  const rest = origin.slice(7);
  const at = rest.indexOf(":");
  if (at < 0) return false;
  const host = rest.slice(0, at);
  const port = rest.slice(at + 1);
  return ["127.0.0.1", "localhost", "10.0.2.2"].includes(host) && port !== "" && /^[0-9]+$/.test(port);
}

export function buddies(): J {
  return structuredClone(buddiesList);
}

type Url = { scheme: string; host: string; port: string | null; segments: string[]; query: string; fragment: string };

function splitUrl(url: string): Url | null {
  const at = url.indexOf("://");
  if (at < 0) return null;
  const scheme = url.slice(0, at);
  let rest = url.slice(at + 3);
  const cut = (s: string, c: string): [string, string] => {
    const i = s.indexOf(c);
    return i < 0 ? [s, ""] : [s.slice(0, i), s.slice(i + 1)];
  };
  let fragment: string;
  let query: string;
  [rest, fragment] = cut(rest, "#");
  [rest, query] = cut(rest, "?");
  const [authorityAll, path] = cut(rest, "/");
  const atSign = authorityAll.lastIndexOf("@");
  const authority = atSign >= 0 ? authorityAll.slice(atSign + 1) : authorityAll;
  const colon = authority.lastIndexOf(":");
  let host = authority;
  let port: string | null = null;
  if (colon >= 0) {
    const p = authority.slice(colon + 1);
    if (p !== "" && /^[0-9]+$/.test(p)) {
      host = authority.slice(0, colon);
      port = p;
    }
  }
  return {
    scheme: scheme.toLowerCase(),
    host: host.toLowerCase(),
    port,
    segments: path.split("/").filter((s) => s !== "").map(decode),
    query,
    fragment: decode(fragment),
  };
}

function decode(s: string): string {
  const bytes = new TextEncoder().encode(s);
  const out: number[] = [];
  const hex = (b: number | undefined) => (b === undefined ? null : /[0-9a-fA-F]/.test(String.fromCharCode(b)) ? parseInt(String.fromCharCode(b), 16) : null);
  for (let i = 0; i < bytes.length; ) {
    const a = hex(bytes[i + 1]);
    const b = hex(bytes[i + 2]);
    if (bytes[i] === 37 && a !== null && b !== null) {
      out.push(a * 16 + b);
      i += 3;
    } else {
      out.push(bytes[i]);
      i++;
    }
  }
  return fromUtf8(new Uint8Array(out));
}

/// A query's value of `name` (its first), decoded; null when it has none. By hand: Android's engine (Hermes) has no
/// URLSearchParams.
export function param(query: string, name: string): string | null {
  for (const kv of query.split("&")) {
    const i = kv.indexOf("=");
    if (i >= 0 && kv.slice(0, i) === name) return decode(kv.slice(i + 1).replaceAll("+", " "));
  }
  return null;
}

/// The agent's execution history a link names (`?history=<session>&entry=<n>`): `history`, and `entry` when it says
/// one; nothing for a link that names none.
function historyOf(query: string): { history?: string; entry?: number } {
  const history = param(query, "history");
  if (history === null || history === "") return {};
  const entry = param(query, "entry");
  return entry !== null && /^\d{1,15}$/.test(entry) ? { history, entry: Number(entry) } : { history };
}

/// A message destination is a positive, exactly representable sequence number.
function messageOf(query: string): { message?: number } {
  const value = param(query, "message");
  return value !== null && /^[1-9]\d{0,14}$/.test(value) ? { message: Number(value) } : {};
}

/// A link's target with its station as it is now (a lost one's link opens the station that took its place).
/// Where a chat a link names went to another station, as its stations said it (data.ts `chatNow`): its station there,
/// its session and its thread there; null where it did not.
export type ChatNow = (address: string, by: { session: string } | { thread: number }) => { station: string; session: string; thread: number | null } | null;

/// The most stations a link is followed through (`linkNow`): each hop a station that took another's place or a chat
/// handed on.
const HOPS_MOST = 16;

/// What a link opens where it is now: its station's, where another took its place (`now`); a chat's (`chat`, by its
/// row's id, its session, or its thread; an item's session), where its station said it went to another (`chatNow`), and
/// so on from there, any number of times; one that goes round is opened where it was named.
export function linkNow(target: J, now: (address: string) => string, chatNow: ChatNow = () => null): J {
  if (target === null || typeof target !== "object" || typeof target.workspace !== "string" || typeof target.station !== "string") return target;
  const ws = target.workspace;
  const chat = target.opens === "chat" && typeof target.chat === "string" ? target.chat : target.opens === "item" && typeof target.session === "string" ? target.session : null;
  let address = `${ws}/${target.station}`;
  let named = chat;
  const seen = new Set<string>();
  for (let hops = 0; hops < HOPS_MOST; hops++) {
    address = now(address);
    if (seen.has(address)) return target;
    seen.add(address);
    if (named === null) break;
    const there = chatNow(address, { session: named }) ?? (/^[0-9]+$/.test(named) ? chatNow(address, { thread: Number(named) }) : null);
    if (there === null) break;
    named = named === there.session || there.thread === null ? named : String(there.thread);
    if (seen.has(there.station)) return target;
    address = there.station;
  }
  const station = address.slice(address.lastIndexOf("/") + 1);
  if (station === target.station && named === chat) return target;
  const moved = { ...target, station };
  if (target.opens === "chat" && named !== null) moved.chat = named;
  return moved;
}

/// What one of still.fail's own links opens in the app; null for any other link. A chat's page or an item, with
/// `history` (and `entry`) when it names one of its agents' execution history; a link of only that (`?history=…`, as
/// a chat's notes write it) opens it in the chat it is in (`history`).
export function linkTarget(url: string, origin: string): J {
  if (url.startsWith("?")) {
    const h = historyOf(url.slice(1).split("#")[0]!);
    return h.history === undefined ? null : { opens: "history", ...h };
  }
  // A path with no host of its own (`/w/…/adb`, as a message may write one) is the cloud's own, as the cards the
  // library draws for such links read it (refLinks.ts: `adbOfLink`, `screenOfLink`), so that one shown is one opened
  // (2026-10-30: a 共享调试 link's card was drawn, and its 详情 opened nothing).
  const u = splitUrl(url.startsWith("/") && !url.startsWith("//") ? `${origin.replace(/\/+$/, "")}${url}` : url);
  const o = splitUrl(origin);
  if (u === null || o === null) return null;
  const same = u.scheme === o.scheme && u.host === o.host && u.port === o.port;
  const sameCloud = u.scheme === "https" && u.port === null && CLOUD_HOSTS.includes(o.host) && CLOUD_HOSTS.includes(u.host);
  if (!(same || sameCloud)) return null;
  const s = u.segments;
  if (s.length === 1 && s[0] === "invite" && u.fragment !== "") return { opens: "invite", token: u.fragment };
  if (s.length === 6 && s[0] === "w" && s[2] === "s" && s[4] === "chats") return { opens: "chat", workspace: s[1], station: s[3], chat: s[5], ...historyOf(u.query), ...messageOf(u.query) };
  if (s.length === 5 && s[0] === "w" && s[2] === "s" && s[4] === "adb") return { opens: "adbShare", workspace: s[1], station: s[3] };
  if (s.length === 5 && s[0] === "w" && s[2] === "s" && s[4] === "profiles") return { opens: "profiles", workspace: s[1], station: s[3] };
  // A workspace's 设置 › 安全 (`/w/<workspace>/security`), as the cloud's push of a newcomer waiting to be let in opens it.
  if (s.length === 3 && s[0] === "w" && s[2] === "security" && s[1] !== "") return { opens: "security", workspace: s[1] };
  // A station's web service on a page of its own (its "open on its own"): the service over the app.
  if (s.length === 6 && s[0] === "w" && s[2] === "s" && s[4] === "services" && s[5] !== "") return { opens: "service", workspace: s[1], station: s[3], service: s[5] };
  // One of a station's screens, as its agents' `screen` tool links it.
  if (s.length === 6 && s[0] === "w" && s[2] === "s" && s[4] === "screen" && s[5] !== "") return { opens: "screen", workspace: s[1], station: s[3], screen: s[5] };
  // One of a station's terminals (`/w/<workspace>/s/<station>/terminal/<id>`).
  if (s.length === 6 && s[0] === "w" && s[2] === "s" && s[4] === "terminal" && s[5] !== "") return { opens: "terminal", workspace: s[1], station: s[3], terminal: s[5] };
  // A login an agent started on a station, as its `login` tool links it: its card on the
  // station's page.
  if (s.length === 6 && s[0] === "w" && s[2] === "s" && s[4] === "login" && s[5] !== "") return { opens: "login", workspace: s[1], station: s[3], login: s[5] };
  if (s.length === 4 && s[0] === "o") {
    if (s[3].startsWith("profile:") || s[3].startsWith("billed:")) {
      return { opens: "profiles", workspace: s[1], station: s[2] };
    }
    const service = param(u.query, "service");
    return { opens: "item", workspace: s[1], station: s[2], session: s[3], service: service !== null && service !== "" ? service : null, ...historyOf(u.query), ...messageOf(u.query) };
  }
  return null;
}
