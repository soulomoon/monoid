// Service profile adapters: non-agent-runtime accounts (e.g., compute pools) that share the profile lifecycle
// (config validation, health checks, quota reads, sign-in, single-holder migration) without binding to a coding-agent
// runtime. Passed explicitly via ServiceRegistry (no mutable global singleton).
import type { Env } from "../agents/machine-logins.ts";
import type { Lang } from "../ops/i18n.ts";
import { type NoticeCode, code, quote } from "../ops/notice-code.ts";
import type { Profile } from "../sessions/config.ts";
import { type ColabUrls, makeColabServiceAdapter } from "./colab.ts";
import type { LoginJob, LoginManager } from "./login.ts";
import type { ProfileCheck, ProfileQuota } from "./profiles.ts";

export interface ServiceProfileAdapter {
  readonly id: string;
  readonly name: string;
  capabilities(): readonly string[];
  signInFiles(): string[];
  shareRefusal(): string | null;
  identity(home: string): Promise<string | null>;
  check(profile: Profile, ctx: { env: Env; lang: Lang }): Promise<ProfileCheck>;
  /// `data`: the station's data directory, where its own records of the account's use are (none: not read).
  quota(profile: Profile, ctx: { env: Env; lang: Lang; data?: string }): Promise<ProfileQuota>;
  login?(
    profile: { id: string; home: string; email?: string | null },
    ctx: { env: Env; lang: Lang; logins: Pick<LoginManager, "startOAuthCode"> },
  ): Promise<LoginJob>;
}

export type ServiceRegistry = ReadonlyMap<string, ServiceProfileAdapter>;

export function builtInServices(urls?: { colab?: ColabUrls }): ServiceRegistry {
  const colab = makeColabServiceAdapter(urls?.colab);
  return new Map([[colab.id, colab]]);
}

export const DEFAULT_SERVICES: ServiceRegistry = builtInServices();

export function serviceOf(p: { access?: unknown; service?: unknown } | null | undefined): string | undefined {
  if (!p || typeof p !== "object") return undefined;
  const a = p.access;
  if (a && typeof a === "object" && !Array.isArray(a)) {
    const rec = a as Record<string, unknown>;
    if (rec.kind === "service" && typeof rec.service === "string" && rec.service !== "") return rec.service;
  }
  return undefined;
}

/// The code of `defaultServiceShareRefusal`'s words: with a service, the named one (`name`: what the adapter calls it,
/// else its id), else the unnamed one.
export function defaultServiceShareRefusalCode(service?: string, name?: string): NoticeCode {
  return service ? code("station.refused.share.serviceNamedStays", { service: quote(name ?? service) }) : code("station.refused.share.serviceStays");
}

export function defaultServiceShareRefusal(service?: string): string {
  return service
    ? `a ${service} service account stays on its host station and cannot be shared with other stations`
    : "a service account stays on its host station and cannot be shared with other stations";
}
