// A sign-in asked of a person on its card (vault/signin.ts 登录态 "Signing in from a card"), answered from
// their app: POST browser/sign-ins/<id>/fill `{username?, password?, code?, keep?}` (what their password manager gave,
// or the code the page asks; typed into the chat's tab by the station, never kept), POST browser/sign-ins/<id>/fill-for
// `{…, site, rule: {uri, match: 0 | 1}}` (a password manager's login for the card's site, with its single matched URI
// rule: the page it is typed into decided by it just before typing; refused on Farview), POST browser/sign-ins/<id>/self
// `{done?}` (they sign in themselves on the tab's screen, or say they did), POST browser/sign-ins/<id>/deny. Only the
// person the chat's agent works for, in its workspace; how it goes is said on the card.
import { FARVIEW_UNSUPPORTED, type SignIns } from "../../vault/signin.ts";
import { loginRuleOf } from "../../browser/login-match.ts";
import type { Route } from "../admin.ts";
import { type Answer, type Request, json, refusalFields } from "../request.ts";
import { signinRefusalCode } from "../../vault/refusal-codes.ts";

function body(r: Request): any {
  try {
    const o = JSON.parse(r.body.toString("utf8") || "{}");
    return o !== null && typeof o === "object" ? o : {};
  } catch {
    return {};
  }
}

const answered = (why: string | null): Answer =>
  why === null
    ? json(200, JSON.stringify({ ok: true }))
    : json(409, JSON.stringify(refusalFields(why, signinRefusalCode(why), { code: why === FARVIEW_UNSUPPORTED ? "signin_farview_unsupported" : "signin_refused" })));

export const routes = (signIns: SignIns): Route[] => {
  const id = (r: Request) => decodeURIComponent(r.path.split("/")[3] ?? "");
  return [
    {
      method: "POST",
      pattern: /^\/browser\/sign-ins\/[^/]+\/fill$/,
      handle: async (r) => {
        const o = body(r);
        const str = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : undefined);
        return answered(signIns.fill(r.viewer.email, r.viewer.workspace, id(r), {
          ...(str("username") !== undefined ? { username: str("username")! } : {}),
          ...(str("password") !== undefined ? { password: str("password")! } : {}),
          ...(str("code") !== undefined ? { code: str("code")! } : {}),
          ...(typeof o.keep === "boolean" ? { keep: o.keep } : {}),
        }));
      },
    },
    {
      method: "POST",
      pattern: /^\/browser\/sign-ins\/[^/]+\/fill-for$/,
      handle: async (r) => {
        const o = body(r);
        const rule = loginRuleOf(o.rule);
        if (rule === null || typeof o.site !== "string") return answered("give site and rule: {uri, match: 0 or 1}");
        const str = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : undefined);
        return answered(signIns.fill(r.viewer.email, r.viewer.workspace, id(r), {
          ...(str("username") !== undefined ? { username: str("username")! } : {}),
          ...(str("password") !== undefined ? { password: str("password")! } : {}),
          ...(str("code") !== undefined ? { code: str("code")! } : {}),
          ...(typeof o.keep === "boolean" ? { keep: o.keep } : {}),
        }, { site: o.site, rule }));
      },
    },
    {
      method: "POST",
      pattern: /^\/browser\/sign-ins\/[^/]+\/self$/,
      handle: async (r) => answered(signIns.self(r.viewer.email, r.viewer.workspace, id(r), body(r).done === true)),
    },
    {
      method: "POST",
      pattern: /^\/browser\/sign-ins\/[^/]+\/deny$/,
      handle: async (r) => answered(signIns.deny(r.viewer.email, r.viewer.workspace, id(r))),
    },
  ];
};
