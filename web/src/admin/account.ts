// Which signed-in account is the console's operator. One signed in: shown at once, its pages read beside the one ask
// of `/v1/admin/me` (a refusal of theirs not said meanwhile: store.ts viewOf), the console put away for 没有权限 if it
// answers no, nothing of the cloud's shown to anyone else (it answers them 404). Several: each asked, the first that is
// the operator shown. What each answered is read from the store as it is now on every draw (`useStoreVersion`), so an
// answer that came between a draw and its effects is never missed.
import { useEffect, useState } from "preact/hooks";
import { useAccounts, type Account } from "./auth.ts";
import { operator, probe, useStoreVersion } from "./store.ts";

/**
 * The signed-in account the console shows: undefined until known, null when none is the operator; `error` what asking
 * failed with where none is known to be one (the network, the cloud's 5xx; `retry` asks again).
 */
export function useAdminAccount(): { account: Account | null | undefined; error: Error | null; retry(): void } {
  const list = useAccounts();
  useStoreVersion();
  const [error, setError] = useState<Error | null>(null);
  const [round, setRound] = useState(0);
  useEffect(() => {
    let current = true;
    setError(null);
    for (const { sub } of list ?? []) probe(sub).catch((e: unknown) => { if (current) setError(e instanceof Error ? e : new Error(String(e))); });
    return () => { current = false; };
  }, [list, round]);
  const retry = () => { setError(null); setRound((n) => n + 1); };
  return { ...chosen(list, operator, error), retry };
}

/** Which account the console shows (`account`: undefined while not known, null where none is the operator), from the
 * signed-in `list`, what each answered (`known`) and what asking last failed with (`error`). */
export function chosen(list: readonly Account[] | undefined, known: (sub: string) => "yes" | "no" | undefined, error: Error | null): { account: Account | null | undefined; error: Error | null } {
  if (!list) return { account: undefined, error: null };
  const found = list.find((a) => known(a.sub) === "yes");
  if (found) return { account: found, error: null };
  if (list.length > 0 && list.every((a) => known(a.sub) === "no")) return { account: null, error: null };
  // (one account, not refused yet and reachable: its console shown while it is asked)
  if (list.length === 1 && known(list[0]!.sub) === undefined && !error) return { account: list[0]!, error: null };
  return { account: undefined, error };
}
