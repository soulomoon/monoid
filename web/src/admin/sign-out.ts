// Signing out from a button (auth.ts signOut): busy while that account is signed out, what went wrong said in a toast.
import { useCallback, useState } from "preact/compat";
import { failure, useToast } from "@stillfail/ui/toast.tsx";
import { t } from "../i18n.ts";
import { signOut } from "./auth.ts";

/** `busy(sub)` while that account is signed out. */
export function useSignOut(): { signOut(sub: string): Promise<boolean>; busy(sub?: string): boolean } {
  const toast = useToast();
  const [going, setGoing] = useState<string[]>([]);
  const go = useCallback((sub: string) => {
    setGoing((g) => [...g, sub]);
    return signOut(sub).then(() => true, (e: unknown) => { toast(t("web-pages.accounts.signOutFailed", { error: failure(e) })); return false; })
      .finally(() => setGoing((g) => g.filter((s) => s !== sub)));
  }, [toast]);
  return { signOut: go, busy: (sub) => (sub === undefined ? going.length > 0 : going.includes(sub)) };
}
