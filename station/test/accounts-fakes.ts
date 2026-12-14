// What the accounts' tests stand in for: providers (a local HTTP server answering as a test says, keeping what it was
// asked), command-line tools (shell scripts in a bin/ of a temp HOME, first on a PATH of only that and the system's),
// and a machine (a temp HOME with its own .claude and .codex). Nothing here reaches a real service, keychain or login.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { WINDOWS, platform } from "../src/platform/index.ts";
import { LoginPages, type OpenTabOptions, type PagesBrowser } from "../src/logins/pages.ts";

/// A stand-in's test that a variable names a path under its HOME: `sameAs("CODEX_HOME", "cx")`. Git's sh (Windows)
/// has HOME in a form of its own (/tmp/…, /c/…), so both are compared as Windows has them there.
export const sameAs = (variable: string, under: string) =>
  `p() { [ -x /usr/bin/cygpath ] && /usr/bin/cygpath -m "$1" || echo "$1"; }; [ "$(p "$${variable}")" = "$(p "$HOME/${under}")" ]`;

/// What runs a stand-in made by `script` at `path`: itself, on Windows its .cmd.
export const exe = (path: string) => (WINDOWS ? `${path}.cmd` : path);

/// `body`: parsed as JSON where it is; `form`: as a form (what an OAuth endpoint is sent).
export type Asked = { method: string; url: string; headers: Record<string, string>; body: any; form: Record<string, string> };
export type Reply = { status: number; body: unknown; delayMs?: number };

/// A provider at a local address: `answer` says what each request gets; `asked` keeps the requests in order.
export async function provider(answer: (asked: Asked) => Reply | Promise<Reply>) {
  const asked: Asked[] = [];
  const server = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    let body: any = null;
    try {
      body = text === "" ? null : JSON.parse(text);
    } catch {}
    const form = Object.fromEntries(new URLSearchParams(String(req.headers["content-type"] ?? "").startsWith("application/x-www-form-urlencoded") ? text : ""));
    const one: Asked = { method: req.method ?? "", url: req.url ?? "", headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])), body, form };
    asked.push(one);
    const reply = await answer(one);
    if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));
    const out = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
    res.writeHead(reply.status, { "content-type": "application/json", connection: "close" });
    res.end(out);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  return { base, asked, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

export const temp = (name: string) => mkdtempSync(join(tmpdir(), `accounts-${name}-`));

/// A machine: a HOME, and a bin/ with stand-ins for the CLIs (shell scripts) on a PATH of only that and the system's.
/// A `security` that finds nothing of Claude Code's unless one is given (never the real keychain).
export function machine(clis: Record<string, string> = {}): { home: string; bin: string; env: Record<string, string> } {
  const home = temp("machine");
  const bin = join(home, "bin");
  mkdirSync(bin);
  for (const [name, text] of Object.entries({ security: "exit 44", ...clis })) script(join(bin, name), text.startsWith("#!") ? text : `#!/bin/sh\n${text}\n`);
  return { home, bin, env: { HOME: home, PATH: WINDOWS ? `${bin};${process.env.SystemRoot ?? "C:\\Windows"}\\System32` : `${bin}:/usr/bin:/bin` } };
}

/// macOS looks at every new executable file the first time it runs (some 200 ms each, more on a busy machine), and the
/// stand-ins are new files in new temp homes. So a shell stand-in is a hard link to one launcher, made once per machine
/// (and looked at once), that runs the stand-in's text kept beside it: `<path>.sh`, or beside the file `<path>` links to.
/// Toward the code under test it is the same: an executable file at `path` that does what `text` says. Other
/// interpreters' scripts are written as they are.
const LAUNCHER = `#!/bin/sh
# A test's stand-in command (test/accounts-fakes.ts): runs the shell script beside it.
s="$0.sh"
[ -f "$s" ] || s="$(/bin/realpath "$0").sh"
exec /bin/sh "$s" "$@"
`;

/// The launcher shared by the stand-ins (made once, never written again: stand-ins are links to it).
export function launcher(): string {
  const path = join(tmpdir(), "station-test-launcher-1");
  if (existsSync(path)) return path;
  const made = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  writeFileSync(made, LAUNCHER, { mode: 0o755 });
  try {
    linkSync(made, path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  } finally {
    rmSync(made, { force: true });
  }
  return path;
}

/// An executable script at `path`: a shell script by the shared launcher, another as it is. On Windows, which runs
/// nothing by its #!, `<path>.cmd` (what a shell finds for `path`'s name) runs it: a shell script with Git's sh, another
/// with its interpreter (the last word of its #!).
export function script(path: string, text: string) {
  if (WINDOWS) {
    const name = basename(path);
    const first = text.startsWith("#!") ? text.slice(2, text.indexOf("\n")).trim().split(/\s+/) : ["/bin/sh"];
    const sh = first[0] === "/bin/sh" || first.at(-1) === "sh";
    writeFileSync(`${path}.sh`, sh ? text : "");
    if (!sh) writeFileSync(path, text);
    const run = sh ? `"${platform.posixShell()}" "%~dp0${name}.sh"` : `"${first.at(-1)}" "%~dp0${name}"`;
    writeFileSync(`${path}.cmd`, `@${run} %*\r\n`);
    return;
  }
  // Never written through: an earlier stand-in at `path` is the launcher's link.
  rmSync(path, { force: true });
  if (text.startsWith("#!") && !text.startsWith("#!/bin/sh\n")) {
    writeFileSync(path, text);
    chmodSync(path, 0o755);
    return;
  }
  writeFileSync(`${path}.sh`, text);
  try {
    linkSync(launcher(), path);
  } catch {
    // Another file system than the launcher's: a copy (looked at the first time it runs).
    writeFileSync(path, LAUNCHER);
    chmodSync(path, 0o755);
  }
}

/// An approval a stand-in waits for (a fifo it reads a line from): `approve` lets it go on.
export function approval(dir: string): { path: string; approve: () => Promise<void> } {
  const path = join(dir, `approval-${Math.random().toString(36).slice(2)}`);
  // Windows has no fifos: the stand-in waits for the file instead (fakeLogin).
  if (!WINDOWS) execFileSync("/usr/bin/mkfifo", [path]);
  return { path, approve: () => writeFile(path, "approved\n") };
}

/// The stand-in login command: Claude's prints a link and reads a code; Codex's prints a device
/// link and a code, then finishes once the person approved (when an `approval` fifo is given, once it is written).
/// Claude's as `claude auth login` 2.1.321 takes one: one with no `#` (or nothing on a side of it) it says it would
/// not take and reads another, never ending; `good-code#y` signs in; `refused#y` it says it would not take either;
/// `silent#y` it says nothing of and reads on; any other it fails on.
export const fakeLogin = (approval?: string) => `#!/bin/sh
if [ "$1" = "auth" ]; then
  echo "Opening browser to sign in…"
  echo "If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=y"
  printf "Paste code here if prompted > "
  while read code; do
    left="\${code%%#*}"; right="\${code#*#}"
    if [ "$left" = "$code" ] || [ -z "$left" ] || [ -z "$right" ] || [ "$code" = "refused#y" ]; then
      echo "Invalid code. Please make sure the full code was copied"; continue
    fi
    [ "$code" = "silent#y" ] && continue
    [ "$code" = "good-code#y" ] && { echo "Login successful"; exit 0; }
    echo "OAuth error: invalid code"; exit 1
  done
  exit 1
fi
printf "1. Open this link\\n   \\033[94mhttps://auth.openai.com/codex/device\\033[0m\\n2. Enter this one-time code\\n   \\033[94mABCD-12345\\033[0m\\n"
${approval === undefined ? "" : `while [ ! -e '${approval}' ]; do sleep 0.05; done; read approved < '${approval}'`}
echo "Successfully logged in"
`;

/// The stand-in `kiro-cli login --use-device-flow` (2.25.0's words): in a terminal it asks how to sign in and reads
/// the arrows and Enter key by key, says which way it took, prints that way's link and code, and signs in (writing
/// its data.sqlite3) once `approval` is written. Signed in already (a data.sqlite3 there), it says so and fails, as
/// the real one. `takes`: the way it says it took and links to whatever was chosen; `menu: false`: it asks nothing and
/// goes to AWS Builder ID, as with no terminal.
export const fakeKiro = (approval: string, o: { takes?: string; menu?: boolean; email?: string } = {}) => `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const db = path.join(process.env.KIRO_DATA_DIR, "data.sqlite3");
if (process.argv[2] === "whoami") {
  const email = ${JSON.stringify(o.email ?? null)};
  if (!fs.existsSync(db) || email === null) { console.log(JSON.stringify({ account: null })); process.exit(0); }
  const took = fs.readFileSync(db, "utf8");
  const accountType = took.includes("Google") ? "SocialGoogle" : took.includes("GitHub") ? "SocialGitHub" : "BuilderId";
  console.log(JSON.stringify({ accountType, email }));
  process.exit(0);
}
if (fs.existsSync(db)) { console.error("error: Already logged in, please logout with kiro-cli logout first"); process.exit(1); }
const WAYS = ["Builder ID", "Google", "GitHub", "Your Organization"];
let at = 0, keys = "";
const draw = () => process.stdout.write("? Select login method ›\\r\\n" + WAYS.map((w, i) => (i === at ? "❯ " : "  ") + "Use with " + w).join("\\r\\n") + "\\r\\n");
const chosen = (said) => {
  const took = ${JSON.stringify(o.takes ?? null)} ?? WAYS[at];
  if (said) process.stdout.write("\\u2714 Select login method \\u00b7 Use with " + took + "\\r\\n\\r\\n");
  if (took === "Builder ID") process.stdout.write("Confirm the following code in the browser\\r\\nCode: ABCD-EFGH\\r\\n\\r\\nOpen this URL: https://view.awsapps.com/start/#/device?user_code=ABCD-EFGH\\r\\n");
  else process.stdout.write("To sign in with " + took + ", visit:\\r\\n  https://app.kiro.dev/account/device?user_code=ABCD-EFGH&login_provider=" + took + "\\r\\n\\r\\nAnd confirm the code: ABCD-EFGH\\r\\n\\r\\nWaiting for authorization...\\r\\n");
  fs.readFile(${JSON.stringify(approval)}, () => { fs.mkdirSync(path.dirname(db), { recursive: true }); fs.writeFileSync(db, "signed in with " + took); process.exit(0); });
};
if (${o.menu === false}) chosen(false);
else {
  process.stdin.setRawMode(true);
  process.stdin.on("data", (d) => {
    keys += d;
    for (;;) {
      if (keys.startsWith("\\u001b[B")) { keys = keys.slice(3); at = Math.min(at + 1, WAYS.length - 1); draw(); continue; }
      if (keys.startsWith("\\r")) { process.stdin.pause(); return chosen(true); }
      return;
    }
  });
  draw();
}
`;

/// Waits until `f` gives something, looking again each time `changes` says something changed. No deadline: what is
/// waited for happens or the test hangs (and node --test's own timeout ends it), whatever the machine's speed.
export function upon<T>(changes: (wake: () => void) => () => void, f: () => T | undefined | null | false | Promise<T | undefined | null | false>, _what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let over = false;
    let looking = false;
    let again = false;
    const finish = (then: () => void) => {
      if (over) return;
      over = true;
      stop();
      then();
    };
    const look = async () => {
      if (over) return;
      if (looking) return void (again = true);
      looking = true;
      try {
        do {
          again = false;
          const got = await f();
          if (got) return finish(() => resolve(got));
        } while (again && !over);
      } catch (e) {
        finish(() => reject(e));
      } finally {
        looking = false;
      }
    };
    const stop = changes(() => void look());
    void look();
  });
}

/// Waits until `f` gives something, looking every 20 ms. No deadline, as `upon`.
export async function until<T>(f: () => T | undefined | null | false, _what: string): Promise<T> {
  for (;;) {
    const got = f();
    if (got) return got;
    await new Promise((r) => setTimeout(r, 20));
  }
}

export const idToken = (claims: unknown) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;

/// The station's browser as the logins see it (logins/pages.ts): its tabs in memory (`T1`, `T2`…, each at the page it
/// opened), each page visited by `visit` as Chrome would load it; `gone` closes one as a
/// person would, `went` moves one to another page.
export function fakeBrowser(visit: (url: string) => void = () => {}, available = true) {
  const tabs = new Map<string, string>();
  const options = new Map<string, OpenTabOptions | undefined>();
  const askedFor = new Map<string, string>();
  let next = 0;
  let changed = () => {};
  const browser: PagesBrowser = {
    available: () => available,
    async openTab(url, opts) {
      const id = `T${++next}`;
      tabs.set(id, url);
      options.set(id, opts);
      changed();
      visit(url);
      return id;
    },
    hasTab: (id) => tabs.has(id),
    async closeTab(id) {
      if (tabs.delete(id)) changed();
    },
    tabUrl: (id) => tabs.get(id) ?? null,
    askedUrl: (id) => askedFor.get(id) ?? null,
  };
  const pages = new LoginPages(browser, (c) => {
    changed = c;
    return () => {};
  });
  return {
    pages,
    tabs,
    options,
    /// A tab asks for a page of this machine, not (yet) having moved there.
    asks: (id: string, url: string) => askedFor.set(id, url),
    gone: (id: string) => {
      tabs.delete(id);
      changed();
    },
    /// The page in tab `id` gone on to `url` (a redirect, a link followed), as Chrome tells it.
    went: (id: string, url: string) => {
      tabs.set(id, url);
      changed();
    },
  };
}
