// The Google AI Ultra plan's allowance for third-party coding agents, by harness: how each runtime that can run on it
// signs in to it, says whether it is signed in, and names its models. A profile on it is a subscription of that runtime
// whose `plan` is the plan's (`access: { kind: "subscription", plan: "google-ai-ultra" }`). Everything that treats such a
// profile apart (the access kinds a runtime takes, its login command, the sign-in, the check, its allowance, sharing,
// moving, its name, a session's model) asks this table, so another harness is one entry here and its runtime's driver.
// The Pion station keeps the same table.
import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Runtime } from "../agents/profiles.ts";
import { piHome } from "../agents/pi.ts";
import { fxHome } from "../agents/fx.ts";
import { profileFetch } from "../ops/agent-env.ts";
import { writePrivateSoon } from "../ops/files.ts";

/// The plan, as a profile's `access.plan` and `login.new`'s `plan` name it.
export const ULTRA_PLAN = "google-ai-ultra";
/// Google's third-party OAuth grant for personal Google AI Ultra accounts expires after 7 days.
export const ULTRA_REAUTH_MS = 7 * 86_400_000;
/// Google OIDC UserInfo endpoint used to read the signed-in Google account's email.
export const ULTRA_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";

/// What a harness's check said: signed in (`ok`), to sign in (again) (`login`), too old to know the plan (`too_old`),
/// its sign-in not renewed for a reason it does not tell (`renew_failed`: the network, the provider, or the grant over),
/// anything else (`failed`: the check fails with what it said).
export type UltraCheck = "ok" | "login" | "too_old" | "renew_failed" | "failed";

/// How one harness does the plan.
export type UltraHarness = {
  /// The harness's own provider id for the plan.
  provider: string;
  /// The plan's models as the harness names them (the plan lists none to ask), and the one a session runs where none
  /// is named.
  models: readonly string[];
  defaultModel: string;
  /// The first version that knows the plan (said where an older one refuses it).
  minVersion: string;
  /// Whether a subscription of this runtime that names no plan is the plan's: the runtime has no other subscription
  /// here (a profile made before `plan` was kept).
  planless: boolean;
  /// Its command, by name on the PATH (a test's stand-in where the station is given one: LoginCommands).
  command: string;
  /// Its directory in a profile's home, made before signing in, and the variable that points it there.
  dir: (home: string) => string;
  dirEnv: string;
  /// Files under a profile's home that hold its sign-in, handed over when the profile moves to another station
  /// (share/index.ts `signInFiles`), with `/` separators so Node and Pion stations agree across OSes.
  signInFiles: readonly string[];
  /// Variables its sign-in and check run with, and those taken away (another directory, a key).
  env: Readonly<Record<string, string>>;
  scrub: readonly string[];
  login: {
    args: readonly string[];
    /// Whether it reads what is pasted only from a terminal (one of its own, as Devin's: accounts/login.ts).
    terminal: boolean;
    /// Its sign-in link among the URLs it printed.
    link: (url: string) => boolean;
    /// What it says (lower case) once it waits for the code or URL pasted back.
    waiting: string;
    /// Whether what it said on failing is a version from before `minVersion`'s.
    tooOld: (output: string) => boolean;
  };
  check: {
    args: readonly string[];
    read: (out: { code: number | null; stdout: string; stderr: string }) => UltraCheck;
  };
  /// The model a session's harness is given for one of `models`.
  sessionModel: (model: string) => string;
};

/// Whether Pi said, failing, that it is from before 1.9.0: it knows no such provider (1.6 to 1.8), no `auth login`
/// or `auth check` (0.87 to 1.5: `Unknown auth command "login"`), or no `auth` subcommand at all (before 0.87: treats
/// `auth login` as a prompt with no API key, or refuses `--json` on `auth check`).
const piTooOld = (output: string) => {
  const lower = output.toLowerCase();
  return (
    lower.includes("unknown provider") ||
    lower.includes("unknown auth command") ||
    lower.includes("unknown option: --json") ||
    (lower.includes("no api key found") && lower.includes("/login")) ||
    (lower.includes("google-ai-ultra") && lower.includes("not found"))
  );
};

/// The harnesses, by runtime.
export const ULTRA: Partial<Record<Runtime, UltraHarness>> = {
  // Pi 1.9.0: `pi auth login google-ai-ultra` prints Google's link (back to its own loopback port, the plan's scope
  // `generative-language.peruserquota`), then asks, from a terminal only, for the final URL; `pi auth check` answers in
  // JSON (exit 0 ready, 1 not_ready, 2 invalid), renewing a sign-in run out. `invalid` with `invalid_state` is any
  // failure to renew it: the network, Google answering 5xx, or its grant over (7 days, revoked), which Pi's commands
  // do not tell apart (1.9.0 prints none of the renewal's own words). One from before knows no such provider, or no
  // such command.
  pi: {
    provider: "google-ai-ultra",
    models: ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite"],
    defaultModel: "gemini-4-hydrogen",
    minVersion: "1.9.0",
    planless: true,
    command: "pi",
    dir: (home) => piHome(home),
    dirEnv: "PI_CODING_AGENT_DIR",
    signInFiles: ["pi/auth.json", "pi/account.json"],
    env: { PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1" },
    scrub: ["PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "GEMINI_API_KEY", "GOOGLE_API_KEY"],
    login: {
      args: ["auth", "login", "google-ai-ultra"],
      terminal: true,
      link: (url) => url.startsWith("https://accounts.google.com/o/oauth2/") && url.includes("generative-language.peruserquota"),
      waiting: "paste the final url",
      tooOld: piTooOld,
    },
    check: {
      args: ["auth", "check", "--provider", "google-ai-ultra", "--json"],
      read: ({ stdout, stderr }) => {
        let said: any = null;
        try {
          said = JSON.parse(stdout);
        } catch {}
        if (said?.reason === "provider_not_found" || (said === null && piTooOld(`${stdout}${stderr}`))) return "too_old";
        if (said?.status === "ready") return "ok";
        if (said?.status === "invalid" && said?.reason === "invalid_state") return "renew_failed";
        if (said?.status === "not_ready" || said?.status === "invalid") return "login";
        return "failed";
      },
    },
    sessionModel: (model) => `google-ai-ultra/${model}`,
  },
  // fx 0.0.20: `fx login google` prints Google's link (back to its own loopback port, the plan's scope too), then waits
  // for the callback URL pasted on its input, a pipe as well as a terminal; its sign-in is kept in `FX_HOME`
  // (`google-auth.json`, a file with `FX_DISABLE_KEYCHAIN=1` on macOS too) and runs out after 7 days. `fx status --json`
  // says whether Google is signed in without asking it (`auth` "missing" when not). fx has other subscriptions
  // (ChatGPT's, Grok's): a subscription naming no plan is none of the plan's. Signed in, its status says `auth`
  // "Google AI Ultra plan" (`auth_refreshable` true) and `connected_providers` ["google"]. One from before knows no `google`: its
  // login's usage line says so, and its status refuses the provider (its sessions are refused by their version too:
  // fx.ts `initialized`).
  fx: {
    provider: "google",
    models: ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite"],
    defaultModel: "gemini-4-hydrogen",
    minVersion: "0.0.20",
    planless: false,
    command: "fx",
    dir: (home) => fxHome(home),
    dirEnv: "FX_HOME",
    // (its sign-in alone: its settings are preferences, its provider the station's to say; one moved with that file alone
    // says `Google AI Ultra plan` and opens a session)
    signInFiles: ["fx/home/google-auth.json", "fx/home/account.json"],
    env: { FX_PROVIDER: "google", FX_DISABLE_KEYCHAIN: "1", FX_AUTO_UPGRADE: "0", FX_NO_OPEN_BROWSER: "1" },
    scrub: ["FX_HOME", "FX_PROVIDER", "FX_MODEL", "GEMINI_API_KEY", "GOOGLE_API_KEY", "AI_GATEWAY_API_KEY", "VERCEL_OIDC_TOKEN"],
    login: {
      args: ["login", "google"],
      terminal: false,
      link: (url) => url.startsWith("https://accounts.google.com/o/oauth2/") && url.includes("generative-language.peruserquota"),
      waiting: "paste the full callback url",
      tooOld: (output) => {
        const lower = output.toLowerCase();
        return lower.includes("usage: fx login") && !lower.includes("google");
      },
    },
    check: {
      args: ["status", "--json"],
      read: ({ stdout, stderr }) => {
        if (stderr.toLowerCase().includes("unknown configured provider")) return "too_old";
        let said: any = null;
        try {
          said = JSON.parse(stdout);
        } catch {}
        if (said?.kind !== "status" || typeof said.auth !== "string") return "failed";
        // (signed in to the plan, as fx 0.0.20 says it; anything else, a key or none, is not on the plan)
        return said.auth === "Google AI Ultra plan" ? "ok" : "login";
      },
    },
    sessionModel: (model) => model,
  },
};

/// The harness of a runtime that can run on the plan, whatever a profile of it is on.
export const ultraHarness = (runtime: unknown): UltraHarness | undefined => (typeof runtime === "string" ? ULTRA[runtime as Runtime] : undefined);

/// The harness a profile (its runtime and access as config.json has them) signs in to the plan with; none where it is
/// not on the plan.
export function ultraOf(runtime: unknown, access: unknown): UltraHarness | undefined {
  const harness = ultraHarness(runtime);
  const a = access !== null && typeof access === "object" ? (access as { kind?: unknown; plan?: unknown }) : {};
  if (harness === undefined || a.kind !== "subscription") return undefined;
  return a.plan === ULTRA_PLAN || ((a.plan === undefined || a.plan === null) && harness.planless) ? harness : undefined;
}

/// What its sign-in and check run with, from `env`.
export function ultraEnv<E extends Record<string, string | undefined>>(harness: UltraHarness, home: string, env: E): E {
  const out: Record<string, string | undefined> = { ...env };
  for (const name of harness.scrub) delete out[name];
  Object.assign(out, harness.env, { [harness.dirEnv]: harness.dir(home) });
  return out as E;
}

/// The command a person runs to sign a profile in to the plan on the station's machine.
export const ultraCommand = (harness: UltraHarness, home: string) => [`${harness.dirEnv}=${harness.dir(home)}`, harness.command, ...harness.login.args].join(" ");

/// The model a session on the plan is given: the one named, else the plan's default.
export const ultraModel = (harness: UltraHarness, model: string | undefined) => harness.sessionModel(model ?? harness.defaultModel);

/// Where the station notes the signed-in account metadata (`email`, `signedInAt`) for a Google AI Ultra profile.
export const ultraAccountFile = (harness: UltraHarness, home: string): string => join(harness.dir(home), "account.json");

/// Primary sign-in credential file written by `harness` under `home`.
export const ultraSignInFile = (harness: UltraHarness, home: string): string => join(home, harness.signInFiles[0]!);

export type UltraAccountInfo = { email: string | null; signedInAt: number | null };

/// Reads noted metadata (`email`, `signedInAt`) from `<harness-dir>/account.json`.
export async function readUltraAccount(harness: UltraHarness, home: string): Promise<UltraAccountInfo> {
  try {
    const raw = JSON.parse(await readFile(ultraAccountFile(harness, home), "utf8"));
    const email = typeof raw?.email === "string" && raw.email.trim() !== "" ? raw.email.trim() : null;
    const signedInAt = typeof raw?.signedInAt === "number" && Number.isFinite(raw.signedInAt) && raw.signedInAt > 0 ? Math.floor(raw.signedInAt) : null;
    return { email, signedInAt };
  } catch {
    return { email: null, signedInAt: null };
  }
}

/// Merges `patch` into `<harness-dir>/account.json` (0600, atomic).
export async function noteUltraAccount(harness: UltraHarness, home: string, patch: { email?: string | null; signedInAt?: number | null }): Promise<UltraAccountInfo> {
  const cur = await readUltraAccount(harness, home);
  const email = patch.email !== undefined ? (typeof patch.email === "string" && patch.email.trim() !== "" ? patch.email.trim() : null) : cur.email;
  const signedInAt =
    patch.signedInAt !== undefined
      ? typeof patch.signedInAt === "number" && Number.isFinite(patch.signedInAt) && patch.signedInAt > 0
        ? Math.floor(patch.signedInAt)
        : null
      : cur.signedInAt;
  const file = ultraAccountFile(harness, home);
  await mkdir(dirname(file), { recursive: true });
  const body: Record<string, unknown> = {};
  if (email !== null) body.email = email;
  if (signedInAt !== null) body.signedInAt = signedInAt;
  await writePrivateSoon(file, `${JSON.stringify(body)}\n`);
  return { email, signedInAt };
}

/// Extracts the Bearer access token (and optional inline email) from a harness's sign-in file JSON.
export function ultraTokenIn(harness: UltraHarness, text: string): { access: string | null; email: string | null } {
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { access: null, email: null };
    const entry = parsed[harness.provider];
    const src = entry && typeof entry === "object" && !Array.isArray(entry) ? entry : parsed;
    const accessRaw = typeof src.access === "string" ? src.access : typeof src.access_token === "string" ? src.access_token : "";
    const emailRaw = typeof src.email === "string" ? src.email : typeof parsed.email === "string" ? parsed.email : "";
    return {
      access: accessRaw.trim() !== "" ? accessRaw.trim() : null,
      email: emailRaw.trim() !== "" ? emailRaw.trim() : null,
    };
  } catch {
    return { access: null, email: null };
  }
}

/// Queries Google OIDC UserInfo for the signed-in account's email; returns null on any error.
export async function fetchUltraEmail(accessToken: string, userinfoUrl = process.env.STILLFAIL_GOOGLE_USERINFO || ULTRA_USERINFO_URL): Promise<string | null> {
  try {
    const res = await profileFetch(userinfoUrl, {
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { email?: unknown };
    return typeof body?.email === "string" && body.email.trim() !== "" ? body.email.trim() : null;
  } catch {
    return null;
  }
}

/// Resolves and persists `email` and `signedInAt` (plus `reauthAt = signedInAt + 7d`) for a signed-in Ultra profile.
/// Existing profiles without `account.json` seed `signedInAt` once from the sign-in file's creation time (`birthtimeMs`,
/// falling back to `mtimeMs`). Email fetch failures are non-fatal and keep any previously noted email.
export async function resolveUltraAccount(
  harness: UltraHarness,
  home: string,
  opts: { signedInAt?: number; userinfoUrl?: string } = {},
): Promise<{ email: string | null; signedInAt: number | null; reauthAt: number | null }> {
  const existing = await readUltraAccount(harness, home);
  let signedInAt =
    typeof opts.signedInAt === "number" && Number.isFinite(opts.signedInAt) && opts.signedInAt > 0
      ? Math.floor(opts.signedInAt)
      : existing.signedInAt;
  const authPath = ultraSignInFile(harness, home);
  if (signedInAt === null) {
    try {
      const st = await stat(authPath);
      const ms = st.birthtimeMs > 0 && Number.isFinite(st.birthtimeMs) && st.birthtimeMs <= st.mtimeMs ? st.birthtimeMs : st.mtimeMs;
      if (Number.isFinite(ms) && ms > 0) signedInAt = Math.floor(ms);
    } catch {}
  }
  let email = existing.email;
  try {
    const token = ultraTokenIn(harness, await readFile(authPath, "utf8"));
    if (token.email !== null) email = token.email;
    else if (token.access !== null) {
      const fetched = await fetchUltraEmail(token.access, opts.userinfoUrl);
      if (fetched !== null) email = fetched;
    }
  } catch {}
  if (email !== existing.email || signedInAt !== existing.signedInAt) {
    if (email !== null || signedInAt !== null) {
      await noteUltraAccount(harness, home, { email, signedInAt }).catch(() => {});
    }
  }
  return { email, signedInAt, reauthAt: signedInAt !== null ? signedInAt + ULTRA_REAUTH_MS : null };
}
