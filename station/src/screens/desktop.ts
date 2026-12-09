// This machine's display as a screen source (`desktop`): on macOS, still.fail Helper
// (helper/app.ts) captures the main display with ScreenCaptureKit, encodes H.264 with VideoToolbox (or a JPEG a
// picture, for a view that takes no H.264) and posts input with CGEvent, a view a connection to it. Windows' is
// win-desktop.ts (its views are this file's HelperView too); Linux's X11 source is x11-desktop.ts. Elsewhere the
// desktop says it is not supported, and opens nothing.
//
// macOS grants Screen Recording and Accessibility to the helper app. Opening the desktop while one is missing puts the
// helper's window up on this Mac (once an attempt, the system's own prompt not asked: it would fight the window): a
// row per grant, Allow opens System Settings with the app to drag into its list. The helper starts itself again once a
// grant is taken, so the grant is in effect; the station's process is never restarted for it. What is missing, and
// whether the window is up, is told with the screens (`access`).
//
// A view a person drives carries the Mac's clipboard both ways (text, PNG): the helper sets NSPasteboard and pastes with
// ⌘V, and, while the view watches it, looks at its changeCount every half a second and says what was copied.
//
// A person who drives it sets the display's resolution (the helper's `resolution`: Resolution.swift, its sizes in
// points, HiDPI kept on a Retina display), for this login session alone; once the last view ends, or the station
// stops, the mode it was in before the first change is put back. A helper from before it has no resolution to give:
// none is told, and nothing is set. A size no mode of the Mac's display has (an upright phone's, 390×844) is a display
// of the helper's own (VirtualDisplay.swift), at the rate asked (60 or 120 Hz).
//
// The person who drives it puts up its privacy curtain (the helper's `curtain`, Curtain.swift, a helper that says it in
// its `hello`'s capabilities): the Mac's displays black, its keyboard, mouse and speakers held. It is held by the view
// that put it up; that view only watching or ending takes it away (never one another view put up since), as do the
// last view's end and the station stopping, before the helper quits, each locking the screen first (only the person
// driving asking it gone takes it away unlocked). The Mac's own person ending it (Esc twice) is told on the helper's
// watch, and heard by `watchCurtain`.
import { hostname } from "node:os";
import type { HelperApp } from "../helper/app.ts";
import { HelperGrants } from "../helper/grants.ts";
import { wall } from "../ops/fibers.ts";
import { type Lang, stationLang, tr } from "../ops/i18n.ts";
import { log } from "../ops/log.ts";
import { ScreenRefused } from "./hub.ts";
import { MacInput } from "./mac-input.ts";
import { helperUi } from "./ui.ts";
export type { HelperStatus } from "../helper/grants.ts";
import { type AudioCodec, type AudioFrame, type Clip, type ClipType, PRIVACY_CODE, privacyOf, type Codec, type Frame, type FrameConfig, type Region, type ScreenAccess, type ScreenCursor, type ScreenGamepad, type ScreenInput, type ScreenMic, type ScreenResolution, type ScreenCurtain, type ScreenVideo, type ScreenSource, type ScreenView, type ScreenWindows, type ViewOptions, CURSOR_IMAGES_MOST, CURSOR_SHAPE, MIC_PCM_MAX, OPUS_MAX, clipFits, codecFor, cursorImageShape, regionOf, resolutionOf, windowsOf } from "./source.ts";

export type DesktopOptions = {
  /// Whether this machine's display can be seen at all (platform.desktopScreen: the helper).
  supported: boolean;
  /// still.fail Helper, null when the release has none.
  helper: HelperApp | null;
  /// What is known of its grants, shared with the station's other parts (default: its own).
  grants?: HelperGrants | null;
  /// Told when its size or access changed.
  changed: () => void;
  /// Its title (default: the machine's name).
  title?: () => string;
  /// The language of the helper's window (default: the station's).
  lang?: () => Lang;
  /// The side test's measurement of the encoder and the link without Screen Recording: made-up pictures, no capture.
  /// Never set by the station.
  synthetic?: "moving" | "still";
};

/// The helper's window's words, in `lang` (Permissions.swift; PermissionFlow's panel under `panel`).
export function windowWords(lang: Lang): Record<string, unknown> {
  const w = (key: string, args: Record<string, unknown> = {}) => tr(lang, `station.helper.window.${key}`, args);
  return {
    title: w("title"),
    subtitle: w("subtitle"),
    capture: w("capture"),
    captureWhy: w("captureWhy"),
    control: w("control"),
    controlWhy: w("controlWhy"),
    allow: w("allow"),
    done: w("done"),
    panel: {
      // String(format:) positions: the app, then the grant.
      "permission_flow.panel.title": w("drag", { app: "%1$@", grant: "%2$@" }),
      "permission_flow.panel.step": w("step", { n: "%d" }),
      "permission_flow.drag.label": w("dragLabel"),
      "permission_flow.pane.screen_recording": w("capture"),
      "permission_flow.pane.accessibility": w("control"),
      "permission_flow.pane.permission": w("grant"),
      "permission_flow.app.this_app": "still.fail Helper",
    },
  };
}

/// Cached screen grants stay fresh for optimistic `open()` this long before re-checking the helper's `status`.
export const OPEN_GRANTS_TTL_MS = 30_000;

export class Desktop implements ScreenSource {
  readonly id = "desktop";
  readonly kind = "desktop" as const;
  readonly reveal = true;
  readonly #o: DesktopOptions;
  readonly #grants: HelperGrants | null;
  readonly #views = new Set<HelperView>();
  /// Its window was put up for grants not all taken yet: up again when the helper comes back still lacking one.
  #wanted = false;
  /// The display's mode before a view first changed it (its size, and its id where the helper said it), put back once
  /// the last view ends; null while unchanged.
  #originalMode: { width: number; height: number; modeID?: number } | null = null;
  /// Resolution and curtain changes, one after another.
  #sizing: Promise<unknown> = Promise.resolve();
  /// The view holding the curtain the station put up (null: none up, or gone by itself), and whether its helper has one
  /// (asked once a helper).
  #curtainOwner: object | null = null;
  #curtainHelper: Promise<boolean> | null = null;
  readonly #curtainHeard = new Set<(curtain: ScreenCurtain) => void>();

  constructor(options: DesktopOptions) {
    this.#o = options;
    this.#grants = options.helper === null ? null : (options.grants ?? new HelperGrants({ helper: options.helper }));
    // Its grants or display changed: told with the screens.
    this.#grants?.onChange(() => this.#o.changed());
    // The curtain gone by itself (the Mac's Esc twice, the helper's last view ended).
    options.helper?.listen((event) => {
      if (event.event !== "curtain" || event.on !== false) return;
      this.#curtainOwner = null;
      const reason = event.reason === "escape" || event.reason === "ended" ? event.reason : undefined;
      for (const listener of [...this.#curtainHeard]) listener({ on: false, ...(reason ? { reason } : {}) });
    });
  }

  get #status() {
    return this.#grants?.status() ?? null;
  }

  title(): string {
    return this.#o.title?.() ?? hostname().replace(/\.local$/, "");
  }

  size(): { width: number; height: number } {
    return { width: this.#status?.display?.width ?? 0, height: this.#status?.display?.height ?? 0 };
  }

  /// Text and pictures, wherever the helper is.
  clipboard(): ClipType[] {
    return this.#o.supported && this.#o.helper !== null ? ["text", "png"] : [];
  }

  access(): ScreenAccess {
    if (!this.#o.supported) return { capture: false, control: false, unsupported: "platform" };
    if (this.#o.helper === null) return { capture: false, control: false, unsupported: "helper" };
    const s = this.#status;
    // Not looked at yet: nothing said.
    if (s === null) return { capture: true, control: true };
    const who = s.responsible?.path ? { app: s.responsible.name, path: s.responsible.path } : {};
    return { capture: s.capture, control: s.control, ...who, ...(s.asking ? { asking: true } : {}) };
  }

  /// The grants and the display as macOS has them now (at most a moment old, unless `force`); the helper started for it.
  refresh(force = false): Promise<void> {
    if (!this.#o.supported || this.#grants === null) return Promise.resolve();
    return this.#grants.refresh(force);
  }

  async open(options: ViewOptions): Promise<ScreenView> {
    const helper = this.#o.helper;
    if (!this.#o.supported) throw new ScreenRefused(501, "station.screen.unsupported", {}, this.access());
    if (helper === null) throw new ScreenRefused(501, "station.screen.noHelper", {}, this.access());
    // H.265 where it is taken (the hardware's, smallest; the helper makes H.264 where this Mac encodes no H.265), H.264,
    // else a JPEG a picture (an agent's view, a client without either).
    const codec = codecFor(options, ["h265", "h264", "jpeg"]);
    if (codec === undefined) throw new ScreenRefused(415, "station.screen.codec", { codec: "H.264, JPEG" });
    const synthetic = this.#o.synthetic !== undefined;
    const cached = this.#status;
    const fresh = this.#grants?.fresh(OPEN_GRANTS_TTL_MS) === true;
    const optimistic = fresh && (synthetic || (cached !== null && cached.capture && cached.control));
    if (!optimistic) {
      await this.refresh(true);
      if (!synthetic && this.#status === null) throw new ScreenRefused(503, "station.screen.failed", { said: "still.fail Helper did not answer" });
      if (!synthetic && this.#status !== null && (!this.#status.capture || !this.#status.control)) await this.#ask(helper);
      if (!synthetic && this.#status?.capture !== true) throw this.#refused();
    }
    // Granted since the helper started: it starts itself again to have it, and is asked once more.
    // The Mac's system output too, when the client asked for it (never a preview's): a helper from before it says no
    // `audio` in its info, and none is pulled.
    const audio = options.audio === true && !options.peek;
    for (let attempt = 0; ; attempt++) {
      let view: HelperView;
      try {
        view = new HelperView(
          codec,
          await helper.connect({
            op: "screen.view",
            codec,
            maxWidth: options.maxWidth,
            maxHeight: options.maxHeight,
            ...(options.bitrate ? { bitrate: Math.round(options.bitrate) } : {}),
            ...(options.fps ? { fps: options.fps } : {}),
            ...(options.gamut ? { gamut: options.gamut } : {}),
            ...(options.chroma ? { chroma: options.chroma } : {}),
            ...(options.gamepadMouse ? { gamepadMouse: true } : {}),
            ...(this.#status?.display ? { display: this.#status.display.id } : {}),
            ...(audio ? { audio: true, ...(options.opus ? { audioCodec: "opus" } : {}) } : {}),
            ...(synthetic ? { synthetic: this.#o.synthetic } : {}),
          }),
          () => (this.#views.delete(view), this.#putBack()),
          new MacInput(),
          "ScreenCaptureKit",
          audio,
          true,
        );
      } catch (error) {
        this.#grants?.invalidate();
        throw new ScreenRefused(503, "station.screen.failed", { said: (error as Error).message });
      }
      this.#views.add(view);
      try {
        await view.ready;
        return view;
      } catch (error) {
        view.close();
        const code = (error as HelperError).code;
        if (code === "restart" && attempt === 0) {
          this.#grants?.invalidate();
          await helper.back();
          continue;
        }
        if (code === "capture" || code === "restart") {
          await this.refresh(true);
          if (!synthetic && this.#status !== null && (!this.#status.capture || !this.#status.control)) await this.#ask(helper);
          throw this.#refused();
        }
        throw new ScreenRefused(503, "station.screen.failed", { said: (error as Error).message });
      }
    }
  }

  #refused(): ScreenRefused {
    const access = this.access();
    return new ScreenRefused(503, "station.screen.captureOff", { app: access.app || "still.fail Helper" }, access);
  }

  /// The helper came back after it ended by itself (macOS's Quit & Reopen after a grant, a crash): its window again,
  /// with what is still missing, when it was asking.
  async helperBack() {
    // (another process: what it has asked again, and no curtain of the one before up)
    this.#curtainHelper = null;
    this.#curtainOwner = null;
    await this.refresh(true);
    const s = this.#status;
    if (s === null) return;
    if (s.capture && s.control) this.#wanted = false;
    else if (this.#wanted && this.#o.helper !== null) await this.#ask(this.#o.helper);
  }

  /// The helper's window asking for what is missing, on this Mac, in its language; what it says then.
  async #ask(helper: HelperApp) {
    this.#wanted = true;
    try {
      await helper.request({ op: "permissions.show", words: windowWords(this.#o.lang?.() ?? stationLang()), grants: ["capture", "control"] });
      await this.refresh(true);
    } catch (error) {
      log.warn("screens", "still.fail Helper's window did not show", { error: (error as Error).message });
    }
  }

  /// Its apps' accessibility trees: agent-desktop in still.fail Helper, with the helper's Accessibility (screens/ui.ts).
  ui(args: string[]): Promise<unknown> {
    const helper = this.#o.helper;
    if (!this.#o.supported || helper === null) return Promise.reject(new ScreenRefused(501, this.#o.supported ? "station.screen.noHelper" : "station.screen.unsupported", {}, this.access()));
    return helperUi(helper)(args);
  }

  /// The helper's `resolution` op for its display, with `more` (a size to set).
  #resolutionOp(more: Record<string, unknown> = {}): Record<string, unknown> {
    const display = this.#status?.display?.id;
    return { op: "resolution", ...more, ...(display !== undefined ? { display } : {}) };
  }

  /// As it is once the changes asked before are made; null where it is not had (no helper, one from before it).
  resolution(): Promise<ScreenResolution | null> {
    const helper = this.#o.helper;
    if (!this.#o.supported || helper === null) return Promise.resolve(null);
    const read = this.#sizing.then(() => helper.request(this.#resolutionOp())).then(resolutionOf, (error) => {
      log.info("screens", "the display's resolution was not had", { error: (error as Error).message });
      return null;
    });
    this.#sizing = read;
    return read;
  }

  setResolution(width: number, height: number, hz?: number): Promise<ScreenResolution> {
    const helper = this.#o.helper;
    if (!this.#o.supported || helper === null) return Promise.reject(new Error("the display's resolution was not had"));
    const rate = hz === 60 || hz === 120 ? { hz } : {};
    const set = this.#sizing.then(async () => {
      if (this.#originalMode === null) {
        const told = await helper.request(this.#resolutionOp());
        const before = resolutionOf(told);
        if (before === null) throw new Error("the display's resolution was not had");
        this.#originalMode = { width: before.width, height: before.height, ...(Number.isInteger(told.modeID) ? { modeID: told.modeID } : {}) };
      }
      const now = resolutionOf(await helper.request(this.#resolutionOp({ width: Math.round(width), height: Math.round(height), ...rate })));
      if (now === null) throw new Error("the display's resolution was not had");
      log.info("screens", "the display's resolution set", { width: now.width, height: now.height, was: this.#originalMode });
      // (its size in pixels another now: had again, and listed anew)
      await this.refresh(true);
      this.#o.changed();
      return now;
    });
    this.#sizing = set.catch(() => {});
    return set;
  }

  /// Whether its helper has a curtain (its `hello`'s capabilities say so: a helper from before it has none), asked once
  /// a helper (again as it comes back: `helperBack`).
  #hasCurtain(helper: HelperApp): Promise<boolean> {
    this.#curtainHelper ??= helper
      .request({ op: "hello" })
      .then((hello) => Array.isArray(hello?.capabilities) && hello.capabilities.includes("curtain"))
      .catch(() => ((this.#curtainHelper = null), false));
    return this.#curtainHelper;
  }

  /// As it is once the changes asked before are made; null where it is not had (no helper, one from before it).
  curtain(): Promise<ScreenCurtain | null> {
    const helper = this.#o.helper;
    if (!this.#o.supported || helper === null) return Promise.resolve(null);
    const read = this.#sizing
      .then(async () => {
        if (!(await this.#hasCurtain(helper))) return null;
        const told = await helper.request({ op: "curtain" });
        return typeof told?.on === "boolean" ? { on: told.on } : null;
      })
      .catch((error) => {
        log.info("screens", "the curtain was not had", { error: (error as Error).message });
        return null;
      });
    this.#sizing = read;
    return read;
  }

  setCurtain(on: boolean, owner: object): Promise<ScreenCurtain> {
    const helper = this.#o.helper;
    if (!this.#o.supported || helper === null) return Promise.reject(new Error("this Mac has no curtain"));
    const set = this.#sizing.then(async () => {
      if (!(await this.#hasCurtain(helper))) throw new Error("still.fail Helper here has no curtain");
      // (another view's, put up since: never taken away by this one)
      if (!on && this.#curtainOwner !== null && this.#curtainOwner !== owner) return { on: true };
      const words = tr(this.#o.lang?.() ?? stationLang(), "station.helper.curtain");
      // (taken away as the person driving asks: no lock)
      const told = await helper.request({ op: "curtain", on, ...(on ? { words } : {}) }).catch((error: unknown) => {
        // (refused by the helper, which says it as it is: down, said refused; up still, another's going as the screen
        // locks, left as it is; anything else not known, thrown)
        const was = (error as { on?: unknown } | null)?.on;
        if (on && typeof was === "boolean") return { refused: true, on: was, error: (error as Error).message };
        throw error;
      });
      if (told?.refused === true && told.on === true) {
        log.info("screens", "the curtain was refused, another's still up", { error: told.error });
        return { on: true };
      }
      if (told?.refused === true) {
        this.#curtainOwner = null;
        log.info("screens", "the curtain was refused", { error: told.error });
        this.#curtainWent();
        return { on: false, reason: "refused" as const };
      }
      if (typeof told?.on !== "boolean") throw new Error("still.fail Helper did not say the curtain");
      this.#curtainOwner = told.on ? owner : null;
      log.info("screens", on ? "the curtain put up" : "the curtain taken away", { on: told.on });
      // (down: every view driving it told, not the asking one alone)
      if (!told.on) this.#curtainWent();
      return { on: told.on };
    });
    this.#sizing = set.catch(() => {});
    return set;
  }

  dropCurtain(owner: object, heir?: () => object | null) {
    const helper = this.#o.helper;
    if (helper !== null) this.#curtainDown(helper, owner, heir);
  }

  /// It is down now (taken away, not by itself): said to every view that hears it.
  #curtainWent() {
    for (const listener of [...this.#curtainHeard]) listener({ on: false });
  }

  watchCurtain(listener: (curtain: ScreenCurtain) => void): () => void {
    this.#curtainHeard.add(listener);
    return () => this.#curtainHeard.delete(listener);
  }

  /// The curtain taken away, the screen locked first, where it is up and held by `owner` (any: the last view ended,
  /// the station stopping), as the changes asked before it are made; handed on to `heir`'s view instead where it names
  /// one then (a put up asked before it, still on its way, done first: never one against the other).
  #curtainDown(helper: HelperApp, owner?: object, heir?: () => object | null) {
    this.#sizing = this.#sizing.then(async () => {
      if (this.#curtainOwner === null || (owner !== undefined && this.#curtainOwner !== owner)) return;
      const next = heir?.() ?? null;
      if (next !== null) {
        this.#curtainOwner = next;
        log.info("screens", "the curtain handed on to the same person's next view", {});
        return;
      }
      // (held on to where the helper did not say it went)
      await helper.request({ op: "curtain", on: false, lock: true }).then(
        (told) => {
          // (still up: kept where the screen did not lock, held on to)
          if (told?.on === false) {
            this.#curtainOwner = null;
            log.info("screens", "the curtain taken away, the screen locked", {});
            this.#curtainWent();
          } else log.info("screens", "the curtain stayed up", { on: told?.on });
        },
        (error) => log.warn("screens", "the curtain was not taken away", { error: (error as Error).message }),
      );
    });
  }

  /// The last view ended: the curtain taken away, the display's mode as it was before a view changed it.
  #putBack() {
    const helper = this.#o.helper;
    if (this.#views.size === 0 && helper !== null) this.#curtainDown(helper);
    const mode = this.#originalMode;
    if (this.#views.size > 0 || mode === null || helper === null) return;
    this.#originalMode = null;
    this.#sizing = this.#sizing.then(() =>
      helper.request(this.#resolutionOp(mode)).then(
        async () => {
          log.info("screens", "the display's resolution put back", mode);
          await this.refresh(true);
          this.#o.changed();
        },
        (error) => log.warn("screens", "the display's resolution was not put back", { ...mode, error: (error as Error).message }),
      ),
    );
  }

  /// The station stopping: every view ends, the display's resolution is put back, then the helper goes (resolved once
  /// it is gone).
  async close(): Promise<void> {
    for (const view of [...this.#views]) view.close();
    // (taken away and put back before the helper quits: it is the helper that sets them)
    if (this.#o.helper) this.#curtainDown(this.#o.helper);
    await this.#sizing;
    await this.#o.helper?.quit().catch(() => {});
  }
}

type HelperError = Error & { code?: string };

/// The helper's messages: a kind byte, the payload's length (4 bytes), the payload (native/helper's ScreenView.swift).
/// To it: 1 next, 2 keyframe, 3 input, 4 clipboard (flags: bit 0 paste, bits 1..2 the clip's mark, 1 concealed, 2
/// transient, 3 auto, which a helper from before lets be; type: 1 text, 2 PNG; the bytes), 5 watch the
/// clipboard (1 on, 0 off), 6 reveal (the path), 7 rate (bits a second, 4 bytes), 8 bounds (JSON {maxWidth, maxHeight,
/// region?}: `region` a part of the display, 0..1 of it, framed alone; none, the whole); a helper from before 7 and 8
/// lets them be, one from before regions frames the whole display (its info says `regions: true` where it frames parts);
/// 9 audio (empty: the next 20 ms packet of system output, a view opened with `audio: true` whose info says `audio: true`),
/// 11 watch the virtual microphone (1 on, 0 off), 12 a packet for it (flags, the recording's epoch u32 big-endian, 48
/// kHz mono s16le; a helper from before lets 11 and 12 be, and says nothing of a microphone).
/// From it: 1 info, 2 config, 3 frame, 4 event (JSON: `{windows, window}`, `{pointerLock}` whether an app holds the
/// pointer, `{mic: {available, active, epoch}}` the virtual microphone while it is watched, else its log), 5 clipboard (type, bytes), 12 a clipboard marked private (its mark, type, bytes), 6 cursor (JSON {x, y, shape}: a video's
/// pictures leave the pointer out), 7 region (JSON {region}: the part of the display the frames from the next on show,
/// as it was framed; null the whole; said before the frame whose part is another than the last one's), 8 audio config
/// (JSON {codec: "pcm_s16le" | "opus", sampleRate: 48000, channels: 2}, or {error}: no more audio; `opus` only to a
/// view opened with `audioCodec: "opus"`, which a helper that encodes none lets be), 9 audio (8 bytes timestamp µs, then
/// 3840 bytes of interleaved stereo PCM16, or one Opus packet of those 20 ms), 11 cursor image (a pointer of an app's own,
/// before the first 6 that names it "custom:<id>": source.ts `cursorImageShape`; a helper from before says "default").
export const TO_HELPER = { next: 1, keyframe: 2, input: 3, clipboard: 4, watch: 5, reveal: 6, rate: 7, bounds: 8, audio: 9, window: 10, watchMic: 11, mic: 12 } as const;
/// Maximum payload bytes accepted for a single IPC frame from the screen helper.
export const MAX_HELPER_FRAME = 64 * 1024 * 1024;
const CLIP_BYTE: Record<ClipType, number> = { text: 1, png: 2 };

/// A clip as the helper's `clipboard` message has it: from the helper (`flags` none) or to it.
export function helperClip(clip: Clip, flags?: number): Buffer {
  if (flags !== undefined && clip.privacy !== undefined) flags |= PRIVACY_CODE[clip.privacy] << 1;
  const body = clip.type === "text" ? Buffer.from(clip.text, "utf8") : Buffer.from(clip.data);
  return Buffer.concat([Buffer.from(flags === undefined ? [CLIP_BYTE[clip.type]] : [flags, CLIP_BYTE[clip.type]]), body]);
}
export function helperMessage(kind: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5);
  head[0] = kind;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

/// What carries a view's messages to and from the helper: its socket (macOS), or a process's pipes (Windows'
/// stillfail-screen, win-desktop.ts).
export type HelperPipe = { write(data: Buffer): unknown; destroy(): unknown; on(event: "data", listener: (chunk: Buffer) => void): unknown; on(event: "error" | "close", listener: () => void): unknown };

/// How a view's input is posted on the machine: the ops its helper takes for one person's event (mac-input.ts,
/// win-input.ts), at `now` (ms); `release`, those that let go of what it holds down, as the view ends.
export type InputOps = { ops(event: ScreenInput, now: number): object[]; release?(): object[] };

/// One view: a connection to the helper, asked for each frame.
export class HelperView implements ScreenView {
  readonly ready: Promise<{ width: number; height: number }>;
  readonly #socket: HelperPipe;
  readonly #input: InputOps;
  readonly #header = Buffer.alloc(5);
  #headerBytes = 0;
  #bodyLeft = 0;
  readonly #bodyParts: Buffer[] = [];
  #waiting: ((frame: Frame | null) => void)[] = [];
  #config: FrameConfig | undefined;
  #audio = false;
  /// What the helper said its packets are (message 8).
  #audioCodec: AudioCodec = "pcm_s16le";
  #audioWait: ((frame: AudioFrame | null) => void) | null = null;
  /// The latest config said (a frame of another part of the display goes with it again, its part said), the part the
  /// next frame shows as the helper said it (null: the whole), and whether its info said it frames parts.
  #lastConfig: FrameConfig | undefined;
  #region: Region | null = null;
  #sentRegion: Region | null = null;
  #regions = false;
  #ended = false;
  /// Its connection ended or broke: nothing more reaches the helper.
  #cut = false;
  #settle!: { resolve: (v: { width: number; height: number }) => void; reject: (e: Error) => void };
  readonly #gone: () => void;
  /// Who hears the clipboard as it changes, while it is watched.
  #clipboard: ((clip: Clip) => void) | null = null;
  /// Who hears whether an app holds the pointer, and the last it said (told at once to one who starts to hear it).
  #pointerLock: ((locked: boolean) => void) | null = null;
  #lastPointerLock = false;
  /// Who hears the virtual microphone while it is watched, and the last the helper said of it.
  #micHeard: ((mic: ScreenMic) => void) | null = null;
  #lastMic: ScreenMic | null = null;
  /// Who hears the host's virtual gamepad driver capability and mouse-emulation mode, and the last the helper said.
  #gamepadHeard: ((gamepad: ScreenGamepad) => void) | null = null;
  #lastGamepad: ScreenGamepad | null = null;
  /// Who hears the pointer, and the last it said (told at once to one who starts to hear it).
  #cursor: ((cursor: ScreenCursor) => void) | null = null;
  #lastCursor: ScreenCursor | null = null;
  /// The pictures of the pointers of apps' own it said (message 11), by shape: "custom:<id>".
  readonly #cursorImages = new Map<string, Uint8Array>();
  /// Who hears how a simulator's picture is turned, and the last it said (message 10).
  #turn: ((turn: number) => void) | null = null;
  #lastTurn: number | null = null;
  /// The desktop's windows and the one shown alone as the helper last said them (its info, then message 4), and who
  /// hears them; none from a helper from before windows.
  #windows: ScreenWindows | null = null;
  #heardWindows: ((windows: ScreenWindows) => void) | null = null;

  /// What it was asked for, then what it encodes (its `info`).
  #codec: Codec;

  /// What captures its pictures (still.fail Helper's ScreenCaptureKit, stillfail-screen's Windows.Graphics.Capture), and
  /// the encoder as its info named it.
  readonly #capture: string;
  #encoder = "";

  /// The machine's virtual microphone, where its helper has one to watch (`mic`: a desktop's, not a simulator's).
  readonly watchMic?: (heard: (mic: ScreenMic) => void) => () => void;

  constructor(codec: Codec, socket: HelperPipe, gone: () => void, input: InputOps = new MacInput(), capture = "ScreenCaptureKit", audio = false, mic = false) {
    if (mic) this.watchMic = (heard) => this.#watchMic(heard);
    this.#audio = audio;
    this.#codec = codec;
    this.#capture = capture;
    this.#socket = socket;
    this.#input = input;
    this.#gone = gone;
    this.ready = new Promise((resolve, reject) => (this.#settle = { resolve, reject }));
    socket.on("data", (chunk: Buffer) => this.#heard(chunk));
    socket.on("error", () => {
      this.#cut = true;
      this.close();
    });
    socket.on("close", () => {
      this.#cut = true;
      this.#settle.reject(new Error("the screen's helper ended the view"));
      this.close();
    });
  }

  #fail(reason: string) {
    if (this.#ended) return;
    log.warn("screens", "closing helper view on malformed frame", { reason });
    this.#cut = true;
    this.#settle.reject(new Error(reason));
    this.close();
  }

  #heard(chunk: Buffer) {
    let at = 0;
    while (!this.#ended && at < chunk.length) {
      if (this.#headerBytes < this.#header.length) {
        const got = chunk.copy(this.#header, this.#headerBytes, at);
        this.#headerBytes += got;
        at += got;
        if (this.#headerBytes < this.#header.length) return;
        this.#bodyLeft = this.#header.readUInt32BE(1);
        if (this.#bodyLeft > MAX_HELPER_FRAME) {
          this.#fail(`helper frame too large (${this.#bodyLeft} bytes)`);
          return;
        }
      }

      // A picture can span many pipe reads. Join the pieces only when the last one arrives.
      const part = chunk.subarray(at, at + this.#bodyLeft);
      at += part.length;
      this.#bodyLeft -= part.length;
      if (this.#bodyLeft > 0) {
        if (part.length > 0) this.#bodyParts.push(part);
        return;
      }
      let payload = part;
      if (this.#bodyParts.length > 0) {
        this.#bodyParts.push(part);
        payload = Buffer.concat(this.#bodyParts, this.#header.readUInt32BE(1));
        this.#bodyParts.length = 0;
      }
      this.#headerBytes = 0;
      this.#message(this.#header[0]!, payload);
    }
  }

  #message(kind: number, payload: Buffer) {
    switch (kind) {
      case 1: {
        let info: any;
        try {
          info = JSON.parse(payload.toString("utf8"));
        } catch {
          this.#fail("malformed helper info frame");
          return;
        }
        if (info === null || typeof info !== "object" || Array.isArray(info)) {
          this.#fail("invalid helper info frame");
          return;
        }
        if (typeof info.error === "string") this.#settle.reject(Object.assign(new Error(info.error), { code: info.code }));
        else if (typeof info.width !== "number" || typeof info.height !== "number") {
          this.#fail("invalid helper info dimensions");
          return;
        } else {
          // What it encodes: as it says (H.264 where H.265 was asked and this Mac has no encoder of it; a helper from
          // before H.265 says nothing and makes H.264 of anything but JPEG).
          this.#codec = info.codec === "h265" || info.codec === "h264" || info.codec === "jpeg" ? info.codec : this.#codec === "jpeg" ? "jpeg" : "h264";
          log.info("screens", "a view opened", { capture: this.#capture, width: info.width, height: info.height, encoder: info.encoder });
          if (typeof info.encoder === "string") this.#encoder = info.encoder.slice(0, 200);
          this.#regions = info.regions === true;
          if (Array.isArray(info.windows)) this.#windows = { windows: windowsOf(info.windows), window: typeof info.window === "number" ? info.window : null };
          this.#audio = this.#audio && info.audio === true;
          this.#settle.resolve({ width: info.width, height: info.height });
        }
        return;
      }
      case 8: {
        let config: any;
        try { config = JSON.parse(payload.toString()); } catch { config = null; }
        if ((config?.codec === "pcm_s16le" || config?.codec === "opus") && config.sampleRate === 48000 && config.channels === 2) this.#audioCodec = config.codec;
        else {
          this.#audio = false;
          const resolve = this.#audioWait;
          this.#audioWait = null;
          resolve?.(null);
        }
        return;
      }
      case 9: {
        const resolve = this.#audioWait;
        this.#audioWait = null;
        if (!resolve) return;
        const size = payload.length - 8;
        if (this.#audioCodec === "pcm_s16le" ? size !== 3840 : size < 1 || size > OPUS_MAX) { this.#audio = false; resolve(null); return; }
        resolve({ ts: Number(payload.readBigUInt64BE(0)), data: new Uint8Array(payload.subarray(8)), codec: this.#audioCodec });
        return;
      }
      case 2:
        if (payload.length < 8) {
          this.#fail("truncated helper config frame");
          return;
        }
        this.#config = { codec: this.#codec, width: payload.readUInt32BE(0), height: payload.readUInt32BE(4), ...(this.#codec !== "jpeg" ? { description: new Uint8Array(payload.subarray(8)) } : {}) };
        return;
      case 7: {
        let said: any = null;
        try {
          said = JSON.parse(payload.toString());
        } catch {}
        this.#region = regionOf(said?.region);
        return;
      }
      case 3: {
        if (payload.length < 9) {
          this.#fail("truncated helper video frame");
          return;
        }
        const frame: Frame = { key: (payload[0]! & 1) === 1, ts: Number(payload.readBigUInt64BE(1)), data: new Uint8Array(payload.subarray(9)) };
        // Another part of the display than the last frame's: a config again, saying it (the same codec and size).
        if (this.#config === undefined && this.#lastConfig !== undefined && JSON.stringify(this.#region) !== JSON.stringify(this.#sentRegion)) this.#config = this.#lastConfig;
        if (this.#config !== undefined) {
          const { region: _, ...config } = this.#config;
          this.#lastConfig = config;
          this.#sentRegion = this.#region;
          frame.config = this.#region ? { ...config, region: this.#region } : config;
          this.#config = undefined;
        }
        this.#waiting.shift()?.(frame);
        return;
      }
      case 4: {
        let said: any = null;
        try {
          said = JSON.parse(payload.toString());
        } catch {}
        if (said !== null && typeof said === "object" && typeof said.pointerLock === "boolean") {
          if (said.pointerLock === this.#lastPointerLock) return;
          this.#lastPointerLock = said.pointerLock;
          this.#pointerLock?.(said.pointerLock);
          return;
        }
        if (said !== null && typeof said === "object" && said.mic !== null && typeof said.mic === "object") {
          const m = said.mic;
          const epoch = typeof m.epoch === "number" && Number.isInteger(m.epoch) && m.epoch >= 0 ? m.epoch >>> 0 : 0;
          const mic: ScreenMic = { available: m.available === true, active: m.available === true && m.active === true, epoch };
          if (this.#micHeard === null) return;
          this.#lastMic = mic;
          this.#micHeard(mic);
          return;
        }
        if (said !== null && typeof said === "object" && said.gamepad !== null && typeof said.gamepad === "object") {
          const g = said.gamepad;
          const driver = g.driver === "vigembus" || g.driver === "uinput" || g.driver === "missing" || g.driver === "unsupported" ? g.driver : "missing";
          const pad: ScreenGamepad = { native: g.native === true, driver, mouse: g.mouse === true };
          this.#lastGamepad = pad;
          this.#gamepadHeard?.(pad);
          return;
        }
        // The windows changed, or the one shown alone (asked, or it closed): told; anything else is the helper's log.
        if (said !== null && typeof said === "object" && (Array.isArray(said.windows) || said.window === null || typeof said.window === "number")) {
          const was = this.#windows ?? { windows: [], window: null };
          this.#windows = {
            windows: Array.isArray(said.windows) ? windowsOf(said.windows) : was.windows,
            window: said.window === null || typeof said.window === "number" ? said.window : was.window,
          };
          this.#heardWindows?.(this.#windows);
          return;
        }
        log.info("screens", "still.fail Helper", { said: payload.toString() });
        return;
      }
      case 6: {
        let said: any = null;
        try {
          said = JSON.parse(payload.toString());
        } catch {}
        const unit = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
        if (said === null || !unit(said.x) || !unit(said.y)) return;
        // (one of an app's own whose picture it did not say: the default)
        const shape = typeof said.shape === "string" && CURSOR_SHAPE.test(said.shape) && (!said.shape.startsWith("custom:") || this.#cursorImages.has(said.shape)) ? said.shape : "default";
        this.#lastCursor = { x: said.x, y: said.y, shape };
        this.#cursor?.(this.#lastCursor);
        return;
      }
      case 11: {
        const shape = cursorImageShape(payload);
        if (shape === null) return;
        if (this.#cursorImages.size >= CURSOR_IMAGES_MOST && !this.#cursorImages.has(shape)) this.#cursorImages.clear();
        this.#cursorImages.set(shape, new Uint8Array(payload));
        return;
      }
      case 10: {
        let said: any = null;
        try {
          said = JSON.parse(payload.toString());
        } catch {}
        if (![0, 1, 2, 3].includes(said?.turn)) return;
        this.#lastTurn = said.turn;
        this.#turn?.(said.turn);
        return;
      }
      case 5: {
        const body = payload.subarray(1);
        const clip: Clip | null = payload[0] === 1 ? { type: "text", text: body.toString("utf8") } : payload[0] === 2 ? { type: "png", data: new Uint8Array(body) } : null;
        if (clip !== null && clipFits(clip)) this.#clipboard?.(clip);
        return;
      }
      case 12: {
        const privacy = privacyOf(payload[0] ?? 0);
        const body = payload.subarray(2);
        const clip: Clip | null = payload[1] === 1 ? { type: "text", text: body.toString("utf8") } : payload[1] === 2 ? { type: "png", data: new Uint8Array(body) } : null;
        if (clip !== null && clipFits(clip)) this.#clipboard?.(privacy ? { ...clip, privacy } : clip);
        return;
      }
    }
  }

  #send(kind: number, payload?: Buffer) {
    if (this.#ended) return;
    this.#socket.write(helperMessage(kind, payload));
  }

  next(): Promise<Frame | null> {
    if (this.#ended) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.#waiting.push(resolve);
      this.#send(TO_HELPER.next);
    });
  }

  hasAudio(): boolean { return this.#audio; }

  nextAudio(): Promise<AudioFrame | null> {
    if (this.#ended || !this.#audio) return Promise.resolve(null);
    if (this.#audioWait) return Promise.reject(new Error("audio already pending"));
    return new Promise((resolve) => {
      this.#audioWait = resolve;
      this.#send(TO_HELPER.audio);
    });
  }

  keyframe() {
    this.#send(TO_HELPER.keyframe);
  }

  video(): ScreenVideo {
    // The helpers name a software encoder so ("software", "Microsoft H.264 (software)"); a JPEG is no encoder's.
    if (this.#codec === "jpeg" || this.#encoder === "") return { capture: this.#capture, ...(this.#encoder ? { encoder: this.#encoder } : {}) };
    return { capture: this.#capture, encoder: this.#encoder, hardware: !/software/i.test(this.#encoder) };
  }

  rate(bitsPerSecond: number) {
    if (this.#codec === "jpeg") return;
    const payload = Buffer.alloc(4);
    payload.writeUInt32BE(Math.min(0xffff_ffff, Math.max(0, Math.round(bitsPerSecond))));
    this.#send(TO_HELPER.rate, payload);
  }

  bounds(maxWidth: number, maxHeight: number, region?: Region | null) {
    const part = region && this.#regions ? { region } : {};
    this.#send(TO_HELPER.bounds, Buffer.from(JSON.stringify({ maxWidth: Math.round(maxWidth), maxHeight: Math.round(maxHeight), ...part })));
  }

  regions(): boolean {
    return this.#regions;
  }

  async input(event: ScreenInput): Promise<void> {
    for (const op of this.#input.ops(event, wall.now())) this.#send(TO_HELPER.input, Buffer.from(JSON.stringify(op)));
  }

  async setClipboard(clip: Clip, paste: boolean): Promise<void> {
    this.#send(TO_HELPER.clipboard, helperClip(clip, paste ? 1 : 0));
  }

  watchClipboard(heard: (clip: Clip) => void): () => void {
    this.#clipboard = heard;
    this.#send(TO_HELPER.watch, Buffer.from([1]));
    return () => {
      if (this.#clipboard !== heard) return;
      this.#clipboard = null;
      this.#send(TO_HELPER.watch, Buffer.from([0]));
    };
  }

  watchPointerLock(heard: (locked: boolean) => void): () => void {
    this.#pointerLock = heard;
    if (this.#lastPointerLock) heard(true);
    return () => {
      if (this.#pointerLock === heard) this.#pointerLock = null;
    };
  }

  /// The machine's virtual microphone (Helper's Microphone.swift, stillfail-screen's mic.rs), watched by the helper.
  #watchMic(heard: (mic: ScreenMic) => void): () => void {
    this.#micHeard = heard;
    this.#lastMic = null;
    this.#send(TO_HELPER.watchMic, Buffer.from([1]));
    return () => {
      if (this.#micHeard !== heard) return;
      this.#micHeard = null;
      this.#lastMic = null;
      this.#send(TO_HELPER.watchMic, Buffer.from([0]));
    };
  }

  feedMic(pcm16le: Uint8Array, epoch: number) {
    const mic = this.#lastMic;
    if (mic === null || !mic.active || mic.epoch !== epoch || pcm16le.byteLength < 2 || pcm16le.byteLength > MIC_PCM_MAX || pcm16le.byteLength % 2 !== 0) return;
    const head = Buffer.alloc(5);
    head.writeUInt32BE(epoch >>> 0, 1);
    this.#send(TO_HELPER.mic, Buffer.concat([head, pcm16le]));
  }

  async reveal(path: string): Promise<void> {
    this.#send(TO_HELPER.reveal, Buffer.from(path, "utf8"));
  }

  watchCursor(heard: (cursor: ScreenCursor) => void): () => void {
    this.#cursor = heard;
    if (this.#lastCursor) heard(this.#lastCursor);
    return () => {
      if (this.#cursor === heard) this.#cursor = null;
    };
  }

  cursorImage(shape: string): Uint8Array | undefined {
    return this.#cursorImages.get(shape);
  }

  watchWindows(heard: (windows: ScreenWindows) => void): () => void {
    this.#heardWindows = heard;
    if (this.#windows !== null) heard(this.#windows);
    return () => {
      if (this.#heardWindows === heard) this.#heardWindows = null;
    };
  }

  window(id: number | null) {
    if (id !== null && !(this.#windows?.windows ?? []).some((w) => w.id === id)) return;
    this.#send(TO_HELPER.window, Buffer.from(JSON.stringify({ window: id })));
  }

  watchTurn(heard: (turn: number) => void): () => void {
    this.#turn = heard;
    if (this.#lastTurn !== null) heard(this.#lastTurn);
    return () => {
      if (this.#turn === heard) this.#turn = null;
    };
  }

  watchGamepad(heard: (gamepad: ScreenGamepad) => void): () => void {
    this.#gamepadHeard = heard;
    if (this.#lastGamepad !== null) heard(this.#lastGamepad);
    return () => {
      if (this.#gamepadHeard === heard) this.#gamepadHeard = null;
    };
  }

  close() {
    if (this.#ended) return;
    // What its person holds down is let go of on the machine, else it stays held after them (x11-desktop.ts the same).
    if (!this.#cut) for (const op of this.#input.release?.() ?? []) this.#send(TO_HELPER.input, Buffer.from(JSON.stringify(op)));
    this.#ended = true;
    this.#bodyParts.length = 0;
    this.#socket.destroy();
    for (const resolve of this.#waiting.splice(0)) resolve(null);
    this.#audioWait?.(null);
    this.#audioWait = null;
    this.#gone();
  }
}
