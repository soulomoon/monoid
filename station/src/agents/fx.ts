// fx driver (Vercel's `fx`, fx.sh): one `fx acp --permission-mode full-access` per session, spoken to in ACP (acp.ts)
// with one ACP session in it.
//
// Behaviour pinned against fx 0.0.20, beside what ACP says:
// - `--permission-mode full-access` runs every action with no approval asked (its default, `auto`, asks a second model
//   to review each one);
// - fx keeps its settings, sign-ins and sessions in `FX_HOME` (never the person's `~/.fx`): `<profile.home>/fx/home`,
//   beside the transcripts the station keeps (`<profile.home>/fx/sessions`). `FX_HOME` may not be `HOME` itself;
//   `FX_DISABLE_KEYCHAIN=1` keeps macOS sign-ins in its files too, `FX_AUTO_UPGRADE=0` leaves updating to the station;
// - its provider is the profile's: Google (`--provider google`) on the Google AI Ultra plan (accounts/ultra.ts) or a
//   Gemini key, Vercel AI Gateway on a Gateway key; a profile naming `FX_PROVIDER` itself chooses;
// - the station's instructions go in `session/new`'s `systemPrompt` (appended to fx's own, at most 64 KiB, kept with the
//   session). A session resumed keeps the instructions it began with: where the station's have changed since (as the
//   hash kept beside the transcript says, `<id>.instructions`), or did not fit in the system prompt, they go once with
//   the next prompt, as Hermes takes them (`<stillfail-context>`);
// - a session the station keeps is taken up with `session/resume`, which does not say its history again;
// - its model and effort are config options known by category (`model`, `thought_level`), set with
//   `session/set_config_option` (kiro.ts `kiroOption`); an effort of `auto` is the model's own;
// - a turn's usage is in its prompt's answer (`result.usage`), the context it reached in `usage_update`s;
// - a turn that failed (a provider's error, its content filter) is answered `stopReason: "refusal"`, why said in a
//   message of its own, its last; the model's own refusal ends `end_turn`. The station's reader classifies it
//   (parse_acp `Session::end_with`, the Pion station's `acp_exchange`, one list of fx's words: parse_acp `classify`);
// - fx keeps each session it was prompted in in `<FX_HOME>/sessions/v2/<id>/` (its log and blobs), gone with the
//   station's session (`fxForget`); a session opened and never prompted (an account's probe) keeps nothing.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { keepLocal } from "../ops/agent-env.ts";
import { applyGitIdentityEnv } from "../ops/git-identity.ts";
import { log } from "../ops/log.ts";
import { peerHttpBase } from "../tools/http.ts";
import { ultraOf } from "../accounts/ultra.ts";
import { stationLang, tr } from "../ops/i18n.ts";
import { AcpDriver, AcpSession, KeptTranscript, type AcpStart } from "./acp.ts";
import { kiroChoices, kiroLevels, kiroOption } from "./kiro.ts";
import type { Events } from "./own-process.ts";
import { expandRoute, profileEnv, profileModel } from "./profiles.ts";
import { cleanEnv, uuid, type OpenOptions, type Profile } from "./runtime.ts";

type Json = any;

/// What fx keeps of a profile: its own home (`FX_HOME`: settings, sign-ins, sessions) and the transcripts the station
/// keeps.
export const fxDir = (home: string) => join(home, "fx");
/// (absolute: fx refuses a relative one)
export const fxHome = (home: string) => resolve(fxDir(home), "home");
export const SESSIONS = "sessions";
export const fxSessions = (home: string) => join(fxDir(home), SESSIONS);
/// Where the hash of the instructions a session was last given is kept, beside its transcript.
export const fxInstructionsFile = (home: string, id: string) => join(fxSessions(home), `${id}.instructions`);

/// The oldest fx the station runs: the first with `systemPrompt`, `session/resume` and the Google AI Ultra plan.
export const FX_MIN_VERSION = "0.0.20";
/// How much of the station's instructions fx takes as a session's system prompt (its limit, in UTF-8 bytes).
export const FX_SYSTEM_PROMPT_MOST = 64 * 1024;

/// Inherited variables that would run a session as another account, provider, home or permission mode than its
/// profile's: fx's own (`FX_*`), and the keys it reads.
const SCRUBBED_KEYS = ["AI_GATEWAY_API_KEY", "VERCEL_OIDC_TOKEN", "GEMINI_API_KEY", "GOOGLE_API_KEY"];
export function fxScrubbed(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !k.toUpperCase().startsWith("FX_") && !SCRUBBED_KEYS.includes(k.toUpperCase())));
}

/// The session ids fx gives: a path segment of the transcript's.
const SESSION_ID = /^[a-zA-Z0-9_-]+$/;

/// Where fx keeps a session it was prompted in (fx 0.0.20 src/core/session_manager: its log and blobs; its index's line
/// of it, a path and a time, stays, fx passing over one whose folder is gone).
export const fxSessionStore = (home: string, id: string) => join(fxHome(home), "sessions", "v2", id);

/// Lets go of what fx keeps of session `id` of a profile's (`fxSessionStore`): the station's session deleted, its
/// conversation goes with it. Never one that is not a session id of fx's.
export async function fxForget(home: string, id: string): Promise<void> {
  if (!SESSION_ID.test(id)) return;
  await rm(fxSessionStore(home, id), { recursive: true, force: true });
}

/// Whether fx `version` (its `agentInfo.version`) is one the station runs.
export function fxVersionOk(version: unknown): boolean {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(typeof version === "string" ? version : "");
  if (m === null) return false;
  const [a, b, c] = FX_MIN_VERSION.split(".").map(Number) as [number, number, number];
  const [x, y, z] = [+m[1]!, +m[2]!, +m[3]!];
  return x !== a ? x > a : y !== b ? y > b : z >= c;
}

/// The provider fx runs a profile's sessions on (`--provider`): Google on the Google AI Ultra plan; else as the keys its
/// variables give (a Gateway key Gateway's, a Gemini key Google's); none where it names `FX_PROVIDER` itself or gives
/// no key (fx's own choice).
export function fxProvider(profile: Profile, env: Record<string, string>): string | null {
  if (ultraOf("fx", profile.access) !== undefined) return "google";
  if ((env.FX_PROVIDER ?? "").trim() !== "") return null;
  if ((env.AI_GATEWAY_API_KEY ?? "") !== "" || (env.VERCEL_OIDC_TOKEN ?? "") !== "") return "gateway";
  if ((env.GEMINI_API_KEY ?? "") !== "") return "google";
  return null;
}

/// How its process is started.
export function fxArgs(provider: string | null): string[] {
  return ["acp", "--permission-mode", "full-access", ...(provider !== null ? ["--provider", provider] : [])];
}

/// A profile's fx environment: the station's, less what would run it otherwise (`fxScrubbed`), the profile's own, then
/// fx's home and switches.
export function fxEnv(options: Pick<OpenOptions, "profile" | "route" | "mcpUrl" | "gitIdentity">): Record<string, string> {
  const env = keepLocal({ ...fxScrubbed(cleanEnv([])), ...expandRoute(profileEnv(options.profile, "fx"), options.route) });
  if (ultraOf("fx", options.profile.access) !== undefined) {
    // (the plan's sign-in is in fx's home: no key of the profile's may choose another)
    for (const name of [...SCRUBBED_KEYS, "FX_PROVIDER"]) delete env[name];
  }
  env.FX_HOME = fxHome(options.profile.home);
  env.FX_DISABLE_KEYCHAIN = "1";
  env.FX_AUTO_UPGRADE = "0";
  env.STILLFAIL_PEER_HTTP = peerHttpBase(options.mcpUrl);
  applyGitIdentityEnv(env, options.gitIdentity);
  return env;
}

/// The hash a note beside a transcript says: 64 lower-case hex digits, a line of its own; anything else is none.
export const hashIn = (text: string): string | null => {
  const t = text.endsWith("\n") ? text.slice(0, -1) : text;
  return /^[0-9a-f]{64}$/.test(t) ? t : null;
};

/// The hash a session's instructions are known by.
export const instructionsHash = (instructions: string) => createHash("sha256").update(instructions).digest("hex");

/// The models a session offers, current first, each one's effort levels where it says them (`thought_level`'s
/// choices, `auto` aside), as the account's check keeps them (`modelEfforts`).
export type FxCatalog = { models: string[]; efforts: Record<string, string[]> };

/// What its config options say of the model it runs on: its models and the current one's levels.
export function fxOptionCatalog(configOptions: Json): FxCatalog | null {
  const picker = kiroOption(configOptions, "model");
  if (picker === null) return null;
  const models = new Set<string>();
  if (typeof picker.currentValue === "string" && picker.currentValue !== "") models.add(picker.currentValue);
  for (const choice of kiroChoices(picker)) models.add(choice.value);
  const efforts: Record<string, string[]> = {};
  if (typeof picker.currentValue === "string" && picker.currentValue !== "") {
    const thought = kiroOption(configOptions, "thought_level");
    efforts[picker.currentValue] = thought === null ? [] : kiroLevels(kiroChoices(thought).map((o) => o.value));
  }
  return { models: [...models], efforts };
}

/// A turn's token usage from its prompt's answer (`result.usage`), if it said any. fx's `inputTokens` is the whole prompt,
/// what was read from the cache and written to it included (a turn's input and output are its context's `used`): the
/// station counts the input past them apart (grok.ts `usageLine` alike). Its `outputTokens` already counts the model's
/// thinking (`reasoningTokens` is a part of it: fx 0.0.20 src/gateway/gemini_interactions_protocol.zig `final_usage`,
/// the AI SDK's `outputTokens.total`), so it is taken as it is.
export function fxTurnUsage(answer: Json): { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number } | null {
  const u = answer?.result?.usage;
  if (u === null || typeof u !== "object") return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const read = n(u.cacheReadTokens);
  const written = n(u.cacheWriteTokens);
  const usage = { inputTokens: Math.max(0, n(u.inputTokens) - read - written), cacheReadTokens: read, cacheWriteTokens: written, outputTokens: n(u.outputTokens) };
  return usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens > 0 ? usage : null;
}

/// The station's instructions as a prompt carries them, before the person's message (hermes.ts `promptText`).
export const fxContext = (instructions: string, text: string) => `<stillfail-context>\n${instructions}\n</stillfail-context>\n\n${text}`;

/// How many of an account's models are set in turn to read their effort levels, at most (a Gateway account offers
/// hundreds: only the one it opened on is read there).
const FX_WALK_MOST = 8;
const FX_WALK_MS = 30_000;

export type FxDriverOptions = {
  /// The station's data directory: runners live in <data>/run/runners.
  data: string;
  /// The CLI, by name on the agent's PATH or a path.
  command?: string;
};

/// How a session is started, and what it was given of the station's instructions.
type FxStart = AcpStart & { instructions: { hash: string; due: boolean } };

export class FxDriver extends AcpDriver<FxSession> {
  protected readonly keepsTranscript = true;
  private readonly command: string;

  constructor(options: FxDriverOptions) {
    super(options.data);
    this.command = options.command ?? "fx";
  }

  runtime(): "fx" {
    return "fx";
  }

  /// A session opened only to read what the profile's fx offers: no tools of the station's, nothing of it kept.
  private async probing(profile: Profile): Promise<FxSession> {
    await mkdir(profile.home, { recursive: true });
    return this.begin({ key: `models-${profile.id}-${uuid()}`, profile, cwd: profile.home, instructions: "", mcpToken: "", mcpUrl: "", route: "model-discovery" }, () => {}, true);
  }

  /// The models a profile's fx offers: `session/new`'s.
  async models(profile: Profile): Promise<string[]> {
    return (await this.catalog(profile)).models;
  }

  /// The models a profile's fx offers and their effort levels, read in one probe session with no prompt: the model it
  /// opened on as it says, and up to `FX_WALK_MOST` models in all set in turn and read.
  async catalog(profile: Profile): Promise<FxCatalog> {
    const session = await this.probing(profile);
    try {
      return await session.catalog();
    } finally {
      await session.dispose();
    }
  }

  protected session(options: OpenOptions, events: Events, start?: AcpStart) {
    return new FxSession(this, events, options, (start as FxStart | undefined)?.instructions ?? null);
  }

  protected async starting(options: OpenOptions, probe: boolean): Promise<FxStart> {
    if (options.resume !== undefined && !SESSION_ID.test(options.resume)) throw new Error("invalid fx session id");
    const home = options.profile.home;
    await mkdir(fxSessions(home), { recursive: true });
    await mkdir(fxHome(home), { recursive: true });
    const env = fxEnv(options);
    const start: FxStart = { command: this.command, args: fxArgs(fxProvider(options.profile, env)), env, resumeMethod: "session/resume", instructions: { hash: "", due: false } };
    if (probe) return start;
    const hash = instructionsHash(options.instructions);
    if (options.resume !== undefined) {
      // Not one the station kept: started afresh by the caller.
      const kept = await readFile(join(fxSessions(home), `${options.resume}.jsonl`)).then(() => true, () => false);
      if (!kept) throw new Error(`no fx session ${options.resume}`);
      // (a note that cannot be read, or is not a hash, is none: the instructions go again, noted anew)
      const given = await readFile(fxInstructionsFile(home, options.resume), "utf8").then(hashIn, () => null);
      start.instructions = { hash, due: options.instructions !== "" && given !== hash };
      return start;
    }
    const fits = Buffer.byteLength(options.instructions, "utf8") <= FX_SYSTEM_PROMPT_MOST;
    if (options.instructions !== "" && fits) start.opening = { systemPrompt: [{ type: "text", text: options.instructions }] };
    start.instructions = { hash, due: options.instructions !== "" && !fits };
    return start;
  }

  /// Too old an fx (one without what the station asks of it) is refused, with what to do.
  protected async initialized(_session: FxSession, answer: Json) {
    if (!fxVersionOk(answer.result?.agentInfo?.version)) throw new Error(tr(stationLang(), "station.fx.tooOld", { version: FX_MIN_VERSION }));
  }

  protected async ready(session: FxSession, options: OpenOptions, probe: boolean) {
    if (probe) return;
    const model = options.model ?? fxModel(options.profile);
    const target = model ?? session.currentModelId ?? undefined;
    if (target === undefined) return;
    await session.set(target, options.effort);
    if (model !== undefined) session.model = model;
  }
}

/// The model a profile names: on the Google AI Ultra plan, one of the plan's (fx names them bare).
export function fxModel(profile: Profile): string | undefined {
  const named = profileModel(profile);
  const ultra = ultraOf("fx", profile.access);
  return ultra !== undefined ? ultra.sessionModel(named ?? ultra.defaultModel) : named;
}

export class FxSession extends AcpSession {
  /// What it offers (its `model` option's choices) and the model it runs now.
  availableModels: string[] = [];
  currentModelId: string | null = null;
  /// Its config options as last said (an answer's `configOptions`, a `config_option_update`).
  configOptions: Json[] | null = null;
  /// The context its last call had and the model's window, as `usage_update` says them.
  private context = { used: 0, size: 0 };
  /// Its model and effort being set between turns (`retune`): a prompt waits for it.
  #tuning: Promise<void> | null = null;
  /// The station's instructions, and whether they go with its next prompt (`FxStart.instructions`); null: as it was
  /// given, nothing more to say.
  #instructions: string;
  #given: { hash: string; due: boolean } | null;
  readonly #home: string;

  constructor(driver: FxDriver, events: Events, options: OpenOptions, given: { hash: string; due: boolean } | null) {
    super(driver, events, new KeptTranscript("fx", fxSessions(options.profile.home)));
    this.model = options.model ?? fxModel(options.profile) ?? null;
    this.#instructions = options.instructions;
    this.#given = given;
    this.#home = options.profile.home;
  }

  named(id: string) {
    if (!SESSION_ID.test(id)) throw new Error("invalid fx session id");
    super.named(id);
  }

  /// A new session: the instructions its system prompt carries are the ones it was given.
  override began(cwd: string) {
    super.began(cwd);
    if (this.#given !== null && !this.#given.due && this.#instructions !== "") this.#noteGiven(this.#given.hash);
  }

  /// The note of the instructions it has: a cache, written whole and private; one not written is none, the
  /// instructions then going again.
  #noteGiven(hash: string) {
    const id = this.id();
    const path = fxInstructionsFile(this.#home, id);
    const part = `${path}.${uuid()}.part`;
    void writeFile(part, `${hash}\n`, { mode: 0o600 })
      .then(() => rename(part, path))
      .catch((e) => {
        log.warn("agents::fx", "the instructions given were not noted", { session: id, error: (e as Error).message });
        return rm(part, { force: true });
      });
  }

  opened(result: Json, resumed = false) {
    super.opened(result, resumed);
    this.absorb(result?.configOptions);
    if (this.model === null) this.model = this.currentModelId;
  }

  /// Its config options said anew: its models, the one it runs on.
  private absorb(configOptions: Json) {
    if (!Array.isArray(configOptions)) return;
    this.configOptions = configOptions;
    const catalog = fxOptionCatalog(configOptions);
    if (catalog === null) return;
    this.availableModels = catalog.models;
    const current = kiroOption(configOptions, "model")?.currentValue;
    if (typeof current === "string" && current !== "") this.currentModelId = current;
  }

  /// Its config options are read in any answer, beside what the protocol's own reading makes of the line.
  protected heard(line: string) {
    try {
      const message = JSON.parse(line);
      if (message?.method === undefined) this.absorb(message?.result?.configOptions);
    } catch {}
    super.heard(line);
  }

  /// Its models and their effort levels (FxDriver `catalog`), no prompt given.
  async catalog(): Promise<FxCatalog> {
    const said = fxOptionCatalog(this.configOptions);
    if (said === null) return { models: [], efforts: {} };
    const efforts = { ...said.efforts };
    const picker = kiroOption(this.configOptions, "model");
    if (said.models.length <= FX_WALK_MOST && picker !== null) {
      for (const model of said.models) {
        if (efforts[model] !== undefined) continue;
        try {
          const answer = await this.request(`config:${uuid()}`, "session/set_config_option", { sessionId: this.sessionId, configId: picker.id, value: model }, FX_WALK_MS);
          const now = fxOptionCatalog(answer?.result?.configOptions);
          if (now?.efforts[model] !== undefined) efforts[model] = now.efforts[model]!;
        } catch {}
      }
    }
    return { models: said.models, efforts };
  }

  /// Sets `model`, then `effort` where the model offers it (no effort asked for: the model's own, `auto`).
  async set(model: string, effort: string | undefined) {
    const sessionId = this.sessionId;
    const picker = kiroOption(this.configOptions, "model");
    if (picker === null) return;
    if (picker.currentValue !== model) {
      const answer = await this.request(`config:${uuid()}`, "session/set_config_option", { sessionId, configId: picker.id, value: model });
      this.absorb(answer?.result?.configOptions);
      this.currentModelId = model;
    }
    const thought = kiroOption(this.configOptions, "thought_level");
    const level = effort ?? "auto";
    if (thought === null || thought.currentValue === level || !kiroChoices(thought).some((o) => o.value === level)) return;
    const answer = await this.request(`config:${uuid()}`, "session/set_config_option", { sessionId, configId: thought.id, value: level });
    this.absorb(answer?.result?.configOptions);
  }

  protected kept() {
    return { availableModels: this.availableModels, currentModelId: this.currentModelId, configOptions: this.configOptions, context: this.context };
  }

  protected taken(snapshot: Json) {
    this.availableModels = Array.isArray(snapshot.availableModels) ? snapshot.availableModels.filter((x: unknown): x is string => typeof x === "string") : [];
    this.currentModelId = typeof snapshot.currentModelId === "string" ? snapshot.currentModelId : null;
    this.configOptions = Array.isArray(snapshot.configOptions) ? snapshot.configOptions : null;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
    this.context = { used: n(snapshot.context?.used), size: n(snapshot.context?.size) };
  }

  protected updated(update: Json, _owner: string | null) {
    if (update?.sessionUpdate !== "usage_update") return;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
    if (n(update.used) > 0) this.context.used = n(update.used);
    if (n(update.size) > 0) this.context.size = n(update.size);
  }

  protected ending(id: string, answer: Json) {
    const usage = fxTurnUsage(answer);
    if (usage === null) return;
    this.transcript?.keep(this.sessionId, { type: "usage", run: id.slice(id.indexOf(":") + 1), model: this.model, usage, calls: 1, context: this.context.used, window: this.context.size });
  }

  /// The station's instructions go once with the next prompt where its system prompt does not carry them as they are.
  protected promptText(text: string) {
    const given = this.#given;
    if (given === null || !given.due) return text;
    given.due = false;
    this.#said = true;
    return fxContext(this.#instructions, text);
  }
  /// The instructions went with the prompt just written: noted now, never before (a station ending between the two
  /// says them again, never not at all).
  #said = false;

  /// A prompt is given once its model and effort are set (`retune`).
  async prompt(text: string) {
    if (this.#tuning !== null) await this.#tuning;
    try {
      await super.prompt(text);
    } catch (error) {
      // (not written: the instructions are still due, with the next prompt)
      if (this.#said && this.#given !== null) this.#given.due = true;
      this.#said = false;
      throw error;
    }
    if (this.#said && this.#given !== null) {
      this.#said = false;
      this.#noteGiven(this.#given.hash);
    }
  }

  /// Between turns, another model and effort are set in the running process, read from its next turn on. A model it
  /// does not offer is not set: false, so that its process is started again.
  retune(options: OpenOptions) {
    if (this.turn.closed || this.turn.busy || this.sessionId === "") return false;
    // (none named: the model it runs, only its effort set anew)
    const model = options.model ?? fxModel(options.profile) ?? this.currentModelId ?? undefined;
    if (model === undefined) return false;
    if (this.availableModels.length > 0 && !this.availableModels.includes(model)) return false;
    const next: Promise<void> = (this.#tuning ?? Promise.resolve())
      .then(() => this.set(model, options.effort))
      .catch((e) => log.warn("agents::fx", "its model or effort was not set", { session: this.sessionId, model, error: (e as Error).message }));
    this.#tuning = next;
    void next.then(() => {
      if (this.#tuning === next) this.#tuning = null;
    });
    this.model = model;
    return true;
  }
}
