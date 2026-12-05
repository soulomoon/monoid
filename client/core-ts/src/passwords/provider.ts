// Core-resident external password provider interface.
//
// External credential sources split cleanly into three paths that share one
// station wire protocol (`PasswordGrant` sealed to `request.box`):
// 1. `typed` (base path): one-time masked input on the approval card, never persisted.
// 2. `1password` (app-resident on macOS/Windows): mbui runs `op` via `hostapi/passwords.mbt`
//    and passes the read secret through the same `password.approve` seal+sign pipeline.
// 3. Core-resident providers implementing `CorePasswordProvider` (Bitwarden today;
//    extensible to additional providers without changing the card or station protocol).
import type { PasswordKind, PasswordMode, PasswordSecret } from "./crypto.ts";

export type PasswordProviderId = "typed" | "bitwarden" | "1password";
export const PASSWORD_PROVIDERS: readonly PasswordProviderId[] = ["typed", "bitwarden", "1password"];

export function isPasswordProvider(v: unknown): v is PasswordProviderId {
  return typeof v === "string" && (PASSWORD_PROVIDERS as readonly string[]).includes(v);
}

export type ProviderItemSummary = {
  id: string;
  name: string;
  kind: PasswordKind;
};

export type ProviderMatchQuery = {
  name?: string;
  uri?: string;
  kind?: PasswordKind;
  sshMode?: boolean;
};

export type CorePasswordProvider = {
  readonly id: Exclude<PasswordProviderId, "typed" | "1password">;
  isConnected(): boolean;
  isUnlocked(): boolean;
  match(query: ProviderMatchQuery): ProviderItemSummary[];
  read(
    itemId: string | null,
    query: ProviderMatchQuery,
    mode?: PasswordMode,
  ): { item: ProviderItemSummary; secret: PasswordSecret } | { error: "no_match" | "kind_mismatch"; name?: string; kind?: string };
};
