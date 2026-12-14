// A write from a button (api.ts `admin.*`): busy while it runs (once at a time), its answer kept, what went wrong kept
// and said in a toast (action-core.ts); what follows it is done only while its page (or, `outlive`, its console) is.
import { failure, useToast } from "@stillfail/ui/toast.tsx";
import { useActionSaid, type Action } from "./action-core.ts";

export type { Action };

export function useAction<A = void, T = unknown>(fn: (arg: A) => Promise<T>, onDone?: (result: T, arg: A) => void, opts?: { outlive?: boolean }): Action<A, T> {
  const toast = useToast();
  return useActionSaid<A, T>((error) => toast(failure(error)), fn, onDone, opts);
}
