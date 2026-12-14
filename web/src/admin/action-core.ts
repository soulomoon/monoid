// A write from a button (api.ts `admin.*`), as action.ts gives it with the page's toasts: busy while it runs (once at a
// time), its answer kept, what went wrong kept and said (`say`).
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from "preact/compat";

export interface Action<A, T> {
  run(arg: A): void;
  busy: boolean;
  /** The last try's error, until the next try. */
  error: Error | null;
  /** What the running (or last) try was given. */
  arg: A | undefined;
  /** The last try's answer, once it succeeded. */
  result: T | undefined;
}

/** The console the action's page is in (console.tsx `Console`, one sign-in's): `current` while it is the one shown. */
export const ConsoleActive = createContext<{ current: boolean }>({ current: true });

/**
 * A write from a button: busy while it runs (once at a time), its answer kept, what went wrong kept and said (`say`).
 * What it draws changes only while its page is drawn; what follows (`onDone`) and what is said happen only while its
 * page is (a dialog closed meanwhile, another console in its place: nothing), or, `outlive`, while its console is the
 * one shown (a write that leaves its page as it is asked: a workspace deleted, an email taken back).
 */
export function useActionSaid<A = void, T = unknown>(say: (error: unknown) => void, fn: (arg: A) => Promise<T>, onDone?: (result: T, arg: A) => void, opts: { outlive?: boolean } = {}): Action<A, T> {
  const latest = useRef({ fn, onDone, say });
  latest.current = { fn, onDone, say };
  const running = useRef(false);
  const active = useContext(ConsoleActive);
  const outlive = opts.outlive === true;
  // (whether its page is still drawn)
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [state, setState] = useState<{ busy: boolean; error: Error | null; arg: A | undefined; result: T | undefined }>({ busy: false, error: null, arg: undefined, result: undefined });
  const run = useCallback((arg: A) => {
    if (running.current) return;
    running.current = true;
    setState((s) => ({ ...s, busy: true, error: null, arg }));
    const follows = () => (outlive ? active.current : mounted.current);
    void latest.current.fn(arg).then((result) => {
      if (mounted.current) setState((s) => ({ ...s, busy: false, error: null, arg, result }));
      if (follows()) latest.current.onDone?.(result, arg);
    }, (error: unknown) => {
      const e = error instanceof Error ? error : new Error(String(error));
      if (mounted.current) setState((s) => ({ ...s, busy: false, error: e, arg }));
      if (follows()) latest.current.say(error);
    }).finally(() => { running.current = false; });
  }, [active, outlive]);
  return { run, busy: state.busy, error: state.error, arg: state.arg, result: state.result };
}
