// Vault adapter over `station/src/secret-run/run.ts` (generic secret-run layer).
import { type Held, accountOf, valueOf } from "./keeper.ts";
import type { Proxy } from "../secret-run/proxy.ts";
import { ACCOUNT_VAR, type Captured, type Ran, type RunAsk, type RunMode, SECRET_VAR, capture, runWithGrant } from "../secret-run/run.ts";

export { ACCOUNT_VAR, type Captured, type Ran, type RunAsk, SECRET_VAR, capture };

/// Runs `ask.command` (by sh -c) with vault grant `held`; `env`: the environment it starts from; `used` is told each
/// use of the secret (a host the proxy put it in, an SSH signature, the start of a command given it in its environment).
export async function runWith(held: Held, ask: RunAsk, proxy: Proxy, env: Record<string, string>, used: (detail: string) => void, allowed: () => boolean = () => true): Promise<Ran> {
  return runWithGrant(
    {
      id: held.request.id,
      mode: held.grant.mode as RunMode,
      hosts: held.grant.hosts,
      value: valueOf(held.secret)!,
      account: accountOf(held.secret),
      ...(held.secret.fields?.filename !== undefined ? { filename: held.secret.fields.filename } : {}),
    },
    ask,
    proxy,
    env,
    used,
    allowed,
  );
}
