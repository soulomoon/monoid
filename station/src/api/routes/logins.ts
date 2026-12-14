// The station's logins to command-line tools (接口): under /machine-logins (/logins/<id> is a new
// profile's sign-in). Whoever may make things run on the station may start, cancel and finish one, in any workspace it is
// in (a joined workspace's members too: their agents could run `gh auth login` all the same); a read-only member sees
// how they stand only (the admin API refuses their writes; their reads lose the pages, codes and callbacks).
import { type Answer, type Request, error, ok, input, refusedAnswer } from "../request.ts";
import type { Route } from "../admin.ts";
import { Logins, Refused, type Login } from "../../logins/index.ts";
import type { Accounts } from "../../accounts/index.ts";
import { readOnly } from "../../mesh/credential.ts";
import { tr } from "../../ops/i18n.ts";



export const routes = (logins: () => Logins | undefined): Route[] => {
  const answer = async (f: (l: Logins) => Promise<Answer> | Answer): Promise<Answer> => {
    const l = logins();
    if (l === undefined) return error(503, "station starting");
    try {
      return await f(l);
    } catch (e) {
      if (e instanceof Refused) return refusedAnswer(e);
      return error(500, (e as Error)?.message ?? String(e));
    }
  };
  /// A login as the viewer may see it.
  const seen = (r: Request, login: Login) => (readOnly(r.viewer) ? Logins.limited(login) : login);
  const id = (s: string) => decodeURIComponent(s);
  return [
    {
      method: "GET",
      pattern: /^\/machine-logins\/*$/,
      handle: (r) =>
        answer(async (l) => {
          return ok({ logins: l.logins().map((x) => seen(r, x)) });
        }),
    },
    {
      method: "GET",
      pattern: /^\/machine-logins\/+([^/]+)\/*$/,
      handle: (r, [login]) =>
        answer((l) => {
          const found = l.get(id(login!));
          return found === null ? error(404, "no such login") : ok(seen(r, found));
        }),
    },
    {
      method: "DELETE",
      pattern: /^\/machine-logins\/+([^/]+)\/*$/,
      handle: (r, [login]) => answer((l) => ok(l.cancel(id(login!), { email: r.viewer.email, name: r.viewer.name }))),
    },
    {
      // What the login's page gave (a code), entered by the person: `{text}` → the login.
      method: "POST",
      pattern: /^\/machine-logins\/+([^/]+)\/+answer\/*$/,
      handle: (r, [login]) =>
        answer((l) => {
          if (readOnly(r.viewer)) throw new Refused(403, "read-only");
          return ok(seen(r, l.answer(id(login!), input(r).text, { email: r.viewer.email, name: r.viewer.name })));
        }),
    },
    {
      // Started again from its card by the person, once it failed (ran out of time, say) → the new login.
      method: "POST",
      pattern: /^\/machine-logins\/+([^/]+)\/+again\/*$/,
      handle: (r, [login]) =>
        answer(async (l) => {
          if (readOnly(r.viewer)) throw new Refused(403, "read-only");
          return ok(seen(r, await l.again(id(login!), { email: r.viewer.email, name: r.viewer.name })));
        }),
    },
    {
      // Switched from its card to the same tool's code-pasting login (its agent's `byCode`), the person's device unable to
      // take its loopback callback → the new login.
      method: "POST",
      pattern: /^\/machine-logins\/+([^/]+)\/+code\/*$/,
      handle: (r, [login]) =>
        answer(async (l) => {
          if (readOnly(r.viewer)) throw new Refused(403, "read-only");
          return ok(seen(r, await l.toCode(id(login!), { email: r.viewer.email, name: r.viewer.name })));
        }),
    },
    {
      // The browser's callback, from the client it came back to: `{method, path, headers, body?}` (the body base64) →
      // the command's answer `{status, headers, body}` (base64).
      method: "POST",
      pattern: /^\/machine-logins\/+([^/]+)\/+callback\/*$/,
      handle: (r, [login]) =>
        answer(async (l) => {
          const body = input(r);
          const headers = body.headers && typeof body.headers === "object" && !Array.isArray(body.headers) ? Object.fromEntries(Object.entries(body.headers as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string")) : {};
          if (typeof body.method !== "string" || typeof body.path !== "string") throw new Refused(400, "method and path");
          return ok(await l.callback(id(login!), { method: body.method, path: body.path, headers, ...(typeof body.body === "string" ? { body: body.body } : {}) }, { email: r.viewer.email, name: r.viewer.name }));
        }),
    },
  ];
};

/// A login's page opened in the station's own browser (logins/pages.ts) for the person asking, who finishes it there:
/// `{screen}`, the screen of its tab. A login to a command-line tool; a profile's sign-in; a
/// sign-in for a new profile (`/logins/<id>`, accounts.ts). Not for a read-only member.
export const pageRoutes = (logins: () => Logins | undefined, accounts: () => Accounts | undefined): Route[] => {
  const answer = async (r: Request, f: () => Promise<string>): Promise<Answer> => {
    if (readOnly(r.viewer)) return error(403, "read-only");
    try {
      return ok({ screen: await f() });
    } catch (e) {
      if (e instanceof Refused) return error(e.status, e.message);
      return error(409, (e as Error)?.message ?? String(e));
    }
  };
  const segment = (s: string) => decodeURIComponent(s);
  const wsOf = (r: Request): string | null => (r.viewer.home !== false ? null : r.viewer.workspace);
  return [
    {
      method: "POST",
      pattern: /^\/machine-logins\/+([^/]+)\/+browser\/*$/,
      handle: (r, [login]) =>
        answer(r, async () => {
          const l = logins();
          if (l === undefined) throw new Refused(503, "station starting");
          return l.openPage(segment(login!), { email: r.viewer.email, name: r.viewer.name }, r.viewer);
        }),
    },
    {
      method: "POST",
      pattern: /^\/*profiles\/+([^/]+)\/+login-browser\/*$/,
      handle: (r, [id]) =>
        answer(r, async () => {
          const a = accounts();
          if (a === undefined) throw new Refused(503, "station starting");
          const profile = segment(id!);
          if (!a.profiles().some((p) => p.id === profile)) throw new Refused(404, `unknown profile ${profile}`);
          if (a.memberJob(profile) === null) throw new Refused(409, tr(r.lang, "station.loginPage.nothing"));
          return a.logins.openPage(profile, r.lang, wsOf(r));
        }),
    },
    {
      method: "POST",
      pattern: /^\/*logins\/+([^/]+)\/+browser\/*$/,
      handle: (r, [id]) =>
        answer(r, async () => {
          const a = accounts();
          if (a === undefined) throw new Refused(503, "station starting");
          const login = segment(id!);
          if (!a.hasPending(login) || a.memberJob(login) === null) throw new Refused(404, `no route ${r.method} ${r.path}`);
          return a.logins.openPage(login, r.lang, wsOf(r));
        }),
    },
  ];
};
