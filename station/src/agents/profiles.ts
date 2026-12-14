// How a profile's account reaches its models (`codex_overrides`), and the
// environment a profile's runtime is started with, as config.rs parse_config makes it (`envs`: what the access kind
// needs there plus the profile's own variables, which win). A profile here is config.json's, its home made absolute.
import { join } from "node:path";
import { KIMI_TOKEN_FILE } from "../accounts/kimi.ts";
import { platform } from "../platform/index.ts";
import { acpLocal } from "./generic-acp-profile.ts";
import { runtimeKind, type Profile, type RuntimeKind } from "./runtime.ts";
import { cleanEndpoint, endpoints, find, runtimesOf, type Endpoints, type Source } from "./providers.ts";

export type AccessKind = "subscription" | "opencode-go" | "anthropic-api" | "env" | "api-provider" | "service";
export type Runtime = RuntimeKind;

/// Which provider an API-provider profile is on, and where.
export type Via = { provider?: string; endpoint?: string; protocol?: string };

/// A profile's fields as the drivers read them (config.json's names).
/// `login`: its key is a sign-in's token (an OpenCode Go one's in `key`; a Kimi Code one's in its home, kimiSignedIn).
export type ProfileAccess = { kind?: AccessKind; key?: string; provider?: string; endpoint?: string; protocol?: string; service?: string; login?: boolean };

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const access = (p: Profile): ProfileAccess => (p.access && typeof p.access === "object" ? (p.access as ProfileAccess) : {});

export const accessKind = (p: Profile): AccessKind => access(p).kind ?? "env";
/// The service id of a service profile (`access.kind === "service"`).
export const profileService = (p: Profile): string | undefined => (accessKind(p) === "service" ? str(access(p).service) : undefined);
/// The providers of Kimi Code's membership (providers.ts): China (`kimi-code`, api.kimi.com) and Global (`kimi-code-global`, api.kimi.ai).
export const KIMI_CODE = "kimi-code";
export const KIMI_CODE_GLOBAL = "kimi-code-global";
export const isKimiCode = (provider: unknown): boolean => provider === KIMI_CODE || provider === KIMI_CODE_GLOBAL;
/// Whether a profile's account is billed for what it uses, not paid for already: an Anthropic key, a provider's key
/// (but Kimi Code's membership), or a runtime's own variables (a gateway of one's own). The pool runs on these only when
/// no account paid for already can (sessions/pool.ts).
export const billedPerUse = (p: Profile): boolean => {
  const kind = accessKind(p);
  return kind === "anthropic-api" || kind === "env" || (kind === "api-provider" && !isKimiCode(access(p).provider));
};
/// A Kimi Code profile signed in to the person's Kimi account (accounts/kimi.ts): its token, renewed every few minutes,
/// is in its home, never its key; Claude Code, Codex and MAR read it there (`keyFile`).
export const kimiSignedIn = (p: Profile): boolean => accessKind(p) === "api-provider" && isKimiCode(access(p).provider) && access(p).login === true;
/// The file a profile's runtime reads its current key from, where it has one (a Kimi sign-in's token: KIMI_TOKEN_FILE).
export const keyFile = (p: Profile): string | undefined => (kimiSignedIn(p) ? join(p.home, KIMI_TOKEN_FILE) : undefined);
/// Where a Google Vertex AI profile's service account JSON is written for `agy` (`GOOGLE_APPLICATION_CREDENTIALS`).
export const vertexKeyFile = (home: string): string => join(home, "agy", "vertex-credentials.json");
/// Parses a Google Cloud service account JSON key; returns its project id when valid, else null.
export function vertexAccount(key: string): { project: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(key);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  const nonEmpty = (v: unknown) => typeof v === "string" && v.trim() !== "";
  if (o.type !== "service_account" || !nonEmpty(o.project_id) || !nonEmpty(o.client_email) || !nonEmpty(o.private_key)) return null;
  return { project: (o.project_id as string).trim() };
}
/// Its model, when it names one.
export const profileModel = (p: Profile): string | undefined => str(p.model);
/// On the machine's own login.
export const isMachine = (p: Profile): boolean => p.machine === true;
export const profileFast = (p: Profile): boolean => p.fast === true;
/// The runtimes a session can be set to Fast on (its own `fast`, else its profile's).
export const FAST_RUNTIMES: readonly string[] = ["codex", "claude"];
/// Whether a profile's account takes Fast: an OpenAI subscription on Codex (its service tier); on Claude Code (its
/// `fastMode` setting) an Anthropic key, a Claude subscription, whose Fast is billed to its usage credits (offered
/// only while they are on: `fastNeedsCredits`; Claude Code runs at standard speed without them), or an OpenRouter key
/// (OpenRouter takes Claude Code's `speed: "fast"` and serves it from Anthropic's fast tier; checked 2026-11-11 with
/// Claude Code 2.1.321, which sends it to a base URL of its own as to Anthropic's).
export const takesFast = (p: Profile): boolean => {
  const kind = accessKind(p);
  if (p.runtime === "codex") return kind === "subscription";
  if (p.runtime !== "claude") return false;
  return kind === "anthropic-api" || kind === "subscription" || (kind === "api-provider" && access(p).provider === "openrouter");
};
/// A Claude subscription: its Fast is offered only while its allowance says its usage credits are on.
export const fastNeedsCredits = (p: Profile): boolean => p.runtime === "claude" && accessKind(p) === "subscription";
export const profileVia = (p: Profile): Via => {
  const a = access(p);
  return { provider: str(a.provider), endpoint: a.endpoint === undefined ? undefined : cleanEndpoint(a.endpoint), protocol: str(a.protocol) };
};

/// The source of an API-provider profile and where it speaks, when it names a known provider (and a usable address).
export function apiSource(via: Via): [Source, Endpoints] | undefined {
  const source = via.provider === undefined ? undefined : find(via.provider);
  const at = source && endpoints(source, via.endpoint, via.protocol);
  return source && at ? [source, at] : undefined;
}

/// The key the runtimes are given where the profile has none (a provider that works without): they ask for one.
const NO_KEY = "none";
export const OPENCODE = "https://opencode.ai/zen/go";
/// What Claude Code's background calls run on an OpenCode Go profile that names no model (`accessEnv`).
export const OPENCODE_SMALL = "claude-haiku-5-5";
/// The variable a Codex provider config reads an API provider's key from.
const CODEX_KEY = "STILLFAIL_API_KEY";
/// The variable DeepSeek Harness reads a profile's key from (its route's `apiKeyEnv`, dsh.ts); DeepSeek's own route
/// and its web search read DEEPSEEK_API_KEY.
export const DSH_KEY = "STILLFAIL_DSH_KEY";
/// The variable Pi reads a profile's key from (the provider the station registers in it, pi.ts).
export const PI_KEY = "STILLFAIL_PI_KEY";

/// Environment an access kind needs. `{route}` is expanded per session later.
export function accessEnv(runtime: Runtime, kind: AccessKind, key: string, model: string | undefined, via: Via): Record<string, string> {
  if (kind === "opencode-go" && runtime === "claude") {
    // Claude Code's own small model where the profile names none: one the gateway lists today (an id it no longer
    // has fails every background call with 400 "Model is unavailable": deepseek-flash, gone by 2026-11).
    const small = model ?? OPENCODE_SMALL;
    return {
      ANTHROPIC_BASE_URL: OPENCODE,
      ANTHROPIC_API_KEY: key,
      ANTHROPIC_CUSTOM_HEADERS: "x-opencode-session: {route}",
      // Claude Code's background calls use a small model; point it at one the provider has.
      ANTHROPIC_DEFAULT_HAIKU_MODEL: small,
      ANTHROPIC_SMALL_FAST_MODEL: small,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
  }
  if (kind === "opencode-go" && runtime === "codex") return { OPENCODE_GO_KEY: key, OPENCODE_SESSION: "stillfail-{route}" };
  if ((kind === "opencode-go" || kind === "anthropic-api") && runtime === "dsh") return { [DSH_KEY]: key };
  if ((kind === "opencode-go" || kind === "anthropic-api") && runtime === "pi") return { [PI_KEY]: key };
  // Grok Build on SuperGrok signs in in its own home (grok.ts); on an xAI key, it is given it.
  if (runtime === "grok") return kind === "api-provider" && via.provider === "xai" ? { XAI_API_KEY: key } : {};
  // The Antigravity CLI signed in to a Google account keeps it in its own home (agy.ts); on a Gemini key, it is given it.
  if (runtime === "agy") return kind === "api-provider" && via.provider === "google" ? { GEMINI_API_KEY: key } : {};
  if (kind === "anthropic-api") return { ANTHROPIC_API_KEY: key };
  if (kind === "api-provider") return apiEnv(runtime, key, model, via);
  return {};
}

/// A provider's key for a runtime, from where the provider speaks: Claude Code reads its Anthropic endpoint, Codex its
/// Responses endpoint (the provider's config is `codexOverrides`).
function apiEnv(runtime: Runtime, key: string, model: string | undefined, via: Via): Record<string, string> {
  const found = apiSource(via);
  if (!found) return {};
  const [source, at] = found;
  const keyOrNone = key === "" ? NO_KEY : key;
  if (runtime === "claude") {
    if (at.anthropic === undefined) return {};
    const env: Record<string, string> = { ANTHROPIC_BASE_URL: at.anthropic };
    if (source.auth === "apiKey") env.ANTHROPIC_API_KEY = keyOrNone;
    // The key is a bearer token; a key variable left unset is not asked about.
    else if (source.auth === "bearer") Object.assign(env, { ANTHROPIC_AUTH_TOKEN: keyOrNone, ANTHROPIC_API_KEY: "" });
    else Object.assign(env, { ANTHROPIC_AUTH_TOKEN: keyOrNone, ANTHROPIC_API_KEY: keyOrNone });
    if (source.sessionHeader) env.ANTHROPIC_CUSTOM_HEADERS = "x-opencode-session: {route}";
    // Claude Code's background calls use a small model; where the profile names one, it is that.
    if (model !== undefined) Object.assign(env, { ANTHROPIC_DEFAULT_HAIKU_MODEL: model, ANTHROPIC_SMALL_FAST_MODEL: model });
    env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    return { ...env, ...source.claudeEnv };
  }
  if (runtime === "dsh") {
    const route = dshRoute({ id: "", runtime: "dsh", home: "", access: { kind: "api-provider", ...via } });
    if (route === null) return {};
    return route.kind === "deepseek" ? { DEEPSEEK_API_KEY: keyOrNone } : { [DSH_KEY]: keyOrNone };
  }
  if (runtime === "pi") return piRoute({ id: "", runtime: "pi", home: "", access: { kind: "api-provider", ...via } }) === null ? {} : { [PI_KEY]: keyOrNone };
  if (at.responses === undefined) return {};
  const env: Record<string, string> = { [CODEX_KEY]: keyOrNone };
  if (source.sessionHeader) env.OPENCODE_SESSION = "stillfail-{route}";
  return env;
}

/// Codex features the station's agents have no use for, off for every profile: apps starts the ChatGPT connectors' MCP
/// server (about 1.5 s of a new thread's start); recommended_plugins lists plugins not installed (KBs of prompt).
const CODEX_FEATURES_OFF: [string, string][] = [
  ["features.apps", "false"],
  ["features.recommended_plugins", "false"],
];

/// Codex reads its model provider from config; the station passes it as `-c` overrides when it starts the app-server,
/// so config.toml stays the user's. Values are TOML. In key order (a BTreeMap in Rust).
/// When `keyFilePath` is given (a Kimi Code OAuth sign-in), Codex reads the rotating token via `model_providers.api.auth`
/// command-backed bearer auth (refreshed every 60 s and on 401) instead of a static `env_key`.
export function codexOverrides(
  kind: AccessKind,
  model: string | undefined,
  via: Via,
  keyFilePath?: string,
  readFileCmd: (path: string) => { command: string; args: string[] } = (p) => platform.readFileCommand(p),
): [string, string][] {
  const out = new Map<string, string>(CODEX_FEATURES_OFF);
  const sorted = () => [...out.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (kind === "api-provider") {
    // Codex keeps its own names for the providers it has built in (openai among them): this one is just `api`.
    const found = apiSource(via);
    if (!found || found[1].responses === undefined) return sorted();
    const [source, at] = found;
    out.set("model_provider", '"api"');
    if (model !== undefined) out.set("model", JSON.stringify(model));
    out.set("model_providers.api.name", JSON.stringify(source.name));
    out.set("model_providers.api.base_url", JSON.stringify(at.responses));
    if (keyFilePath !== undefined) {
      const reader = readFileCmd(keyFilePath);
      out.set("model_providers.api.auth.command", JSON.stringify(reader.command));
      out.set("model_providers.api.auth.args", JSON.stringify(reader.args));
      out.set("model_providers.api.auth.refresh_interval_ms", "60000");
    } else {
      out.set("model_providers.api.env_key", `"${CODEX_KEY}"`);
    }
    out.set("model_providers.api.wire_api", '"responses"');
    if (source.sessionHeader) out.set("model_providers.api.env_http_headers", '{"x-opencode-session"="OPENCODE_SESSION"}');
    return sorted();
  }
  if (kind !== "opencode-go") return sorted();
  out.set("model_provider", '"opencode-go"');
  if (model !== undefined) out.set("model", JSON.stringify(model));
  out.set("model_providers.opencode-go.name", '"OpenCode Go"');
  out.set("model_providers.opencode-go.base_url", `"${OPENCODE}/v1"`);
  out.set("model_providers.opencode-go.env_key", '"OPENCODE_GO_KEY"');
  out.set("model_providers.opencode-go.wire_api", '"responses"');
  out.set("model_providers.opencode-go.env_http_headers", '{"x-opencode-session"="OPENCODE_SESSION"}');
  return sorted();
}

/// Where a DeepSeek Harness session's model requests go: DeepSeek's own API through dsh's own DeepSeek route; any other
/// provider through dsh's pi-ai routes, on the protocol it speaks (chat completions first: every model of a gateway
/// answers there). `{route}` in a header is expanded per session. None: dsh as its home and variables set it up.
export type DshRoute =
  | { kind: "deepseek" }
  | { kind: "pi"; name: string; api: "openai-completions" | "anthropic-messages" | "openai-responses"; baseURL: string; headers?: Record<string, string> };

export function dshRoute(p: Profile): DshRoute | null {
  const kind = accessKind(p);
  const session = { "x-opencode-session": "stillfail-{route}" };
  if (kind === "opencode-go") return { kind: "pi", name: "OpenCode Go", api: "openai-completions", baseURL: `${OPENCODE}/v1`, headers: session };
  if (kind === "anthropic-api") return { kind: "pi", name: "Anthropic", api: "anthropic-messages", baseURL: "https://api.anthropic.com" };
  if (kind !== "api-provider") return null;
  const found = apiSource(profileVia(p));
  if (!found) return null;
  const [source, at] = found;
  if (source.id === "deepseek") return { kind: "deepseek" };
  const headers = source.sessionHeader ? session : undefined;
  const pi = (api: "openai-completions" | "anthropic-messages" | "openai-responses", baseURL: string): DshRoute => ({ kind: "pi", name: source.name, api, baseURL, ...(headers ? { headers } : {}) });
  if (at.chat !== undefined) return pi("openai-completions", at.chat);
  if (at.anthropic !== undefined) return pi("anthropic-messages", at.anthropic);
  if (at.responses !== undefined) return pi("openai-responses", at.responses);
  return null;
}

/// Where a Pi session's model requests go: the profile's provider on pi-ai, as DeepSeek Harness's routes go
/// (`dshRoute`), DeepSeek's own API too (its chat completions, where dsh has a route of its own). None: Pi as its home and
/// variables set it up.
export type PiRoute = Omit<Extract<DshRoute, { kind: "pi" }>, "kind">;

export function piRoute(p: Profile): PiRoute | null {
  const route = dshRoute(p);
  if (route?.kind === "pi") {
    const { kind: _, ...rest } = route;
    return rest;
  }
  if (route?.kind !== "deepseek") return null;
  const found = apiSource(profileVia(p));
  const chat = found?.[1].chat;
  return found && chat !== undefined ? { name: found[0].name, api: "openai-completions", baseURL: chat } : null;
}

/// The model server of this station's a profile is on (providers.ts `served`: its source's id), none for any other.
export const servedBy = (p: Profile): string | undefined => {
  if (accessKind(p) !== "api-provider") return undefined;
  const source = find(str(access(p).provider) ?? "");
  return source?.served ? source.id : undefined;
};

/// A served profile as a session opens on it: its server's address, which no config keeps (the server's port is the
/// station's to choose, model-servers.ts).
export const servedAt = <P extends Profile>(p: P, address: string): P => ({ ...p, access: { ...access(p), endpoint: address } });

/// The runtimes an account runs: an OpenCode Go key Claude Code, Codex, DeepSeek Harness and Pi, an Anthropic key
/// Claude Code, DeepSeek Harness and Pi, a provider's what it speaks; a subscription (and custom variables) the runtime
/// it was made for (Pi's: the Google AI Ultra plan).
export function profileRuntimes(p: Profile): Runtime[] {
  if (p.runtime === "mar") return []; // Execution target only.
  if (p.runtime === "acp") return acpLocal(p) ? ["acp"] : [];
  const kind = accessKind(p);
  if (kind === "service") return [];
  if (kind === "api-provider") {
    const found = apiSource(profileVia(p));
    if (!found) return [];
    // Claude Code (`apiKeyHelper`), Codex (`model_providers.api.auth`), and MAR (`key_file`) reload the Kimi sign-in token.
    if (kimiSignedIn(p)) return ["claude", "codex", "mar"];
    // Servers speaking just Anthropic run through Claude Code and MAR (Portato, Ollama, llama.cpp,
    // LM Studio); one speaking all protocols (Splash) runs every runtime its endpoints support.
    if (found[0].served && found[0].protocols.length === 1 && found[0].protocols[0] === "anthropic") return ["claude", "mar"];
    // A Google Vertex AI service account runs the Antigravity CLI alone; a Gemini key runs it too.
    if (found[0].id === "google-vertex") return ["agy"];
    return runtimesOf(found[1], found[0].id === "xai" ? ["grok"] : found[0].id === "google" ? ["agy"] : []);
  }
  if (kind === "opencode-go") return ["claude", "codex", "dsh", "pi", "mar"];
  if (kind === "anthropic-api") return ["claude", "dsh", "pi", "mar"];
  const own = runtimeKind(p.runtime);
  // DeepSeek Harness has no subscription to sign in to here: its own account is set up by variables. (Pi's is the
  // Google AI Ultra plan, its own sign-in: pi.ts.)
  if (own === "dsh" && kind === "subscription") return [];
  if (kind === "subscription" && own === "codex") return [own, "mar"];
  return own ? [own] : [];
}

/// A variable naming one machine's way out (its proxy, what bypasses it): the machine's own, set in config.json's
/// `agentEnv`, never carried to another station with a shared profile (`share/index.ts` `portable`).
export const machineProxy = (name: string) => /^(https?|all|no)_proxy$/i.test(name);

/// A profile's own variables: a borrowed one's without the proxy its host's machine went through, which this one may
/// not have (a borrowed profile that named 127.0.0.1:7890 of its host lost its tools here).
function customEnv(p: Profile): Record<string, string> {
  const custom = p.env && typeof p.env === "object" ? (p.env as Record<string, string>) : {};
  const share = p.share as { borrowed?: unknown } | undefined;
  if (!(share && typeof share === "object" && share.borrowed === true)) return custom;
  return Object.fromEntries(Object.entries(custom).filter(([k]) => !machineProxy(k)));
}

/// The environment for a profile's processes of `runtime` (config.rs `envs`, Profile::env): none for a runtime it does
/// not run. In values, `{route}` is still to be expanded.
export function profileEnv(p: Profile, runtime: Runtime): Record<string, string> {
  if (!profileRuntimes(p).includes(runtime)) return {};
  const key = (access(p).key ?? "").trim();
  const custom = customEnv(p);
  const via = profileVia(p);
  const env = accessEnv(runtime, accessKind(p), key, profileModel(p), via);
  if (runtime === "agy" && accessKind(p) === "api-provider" && via.provider === "google-vertex") {
    const account = vertexAccount(key);
    if (account !== null) {
      env.AGY_ADC_AUTH = "1";
      env.GOOGLE_CLOUD_PROJECT = account.project;
      env.GOOGLE_CLOUD_LOCATION = "global";
      env.GOOGLE_APPLICATION_CREDENTIALS = vertexKeyFile(p.home);
    }
  }
  // Its key read from a file instead (`keyFile`): none given, or Claude Code / Codex would take it over the file's.
  if (keyFile(p) !== undefined) {
    delete env.ANTHROPIC_AUTH_TOKEN;
    delete env.ANTHROPIC_API_KEY;
    delete env[CODEX_KEY];
  }
  return { ...env, ...custom };
}

export const expandRoute = (env: Record<string, string>, route: string): Record<string, string> =>
  Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replaceAll("{route}", route)]));

