// The admin's console as an app of its own, on its own host (admin.still.fail). Its origin gives it its own signed-in
// accounts: signing in here signs in nowhere else. It signs in on the web's sign-in pages (login/, no core:
// /auth/callback the web's, /login its own, signin.tsx), which hand the account on to the console (auth.ts). The
// console (app.tsx) is in this file's own bundle, light without a core: past the sign-in pages it starts at once, with
// no second script to wait for.
import "../styles/index.ts";
import "@fontsource-variable/inter";
import { NAME } from "../channel.ts";
import { t } from "@stillfail/ui/i18n.ts";
import { show as showConsole } from "./app.tsx";
import { render } from "preact";
import { Button } from "@stillfail/ui/button.tsx";
import * as shellCss from "../styles/shell.css.ts";

const root = document.getElementById("app")!;
const path = location.pathname.replace(/\/+$/, "");
// (login/page.tsx isSignIn: the sign-in pages, loaded only there)
if (path === "/login" || path === "/auth/callback") signIn();
else void showConsole(root);

/** The sign-in pages, their files fetched first: what failed said as it is (no words are here yet), tried again (↻) or
 * the page loaded again (⟳: a build since replaced, whose files are gone), never by itself. */
function signIn(): void {
  void Promise.all([import("../login/page.tsx"), import("./signin.tsx")]).then(([page, own]) => {
    // (the sign-in page's words are given as show() loads them: its title said once they are)
    page.show(root, path, <own.AdminSignIn />);
    document.title = t("web-login.adminTitle", { name: NAME });
  }, (e: unknown) => {
    render(<div className={shellCss.gate}><p>{e instanceof Error ? e.message : String(e)}</p>
      <Button variant="primary" onClick={() => { render(null, root); signIn(); }}>↻</Button>
      <Button variant="ghost" onClick={() => location.reload()}>⟳</Button></div>, root);
  });
}
