# Working on the web (for agents)

- The web runs the app: `mbui.html` and `src/mbui/` are the web host drawing the pure-Pion app (`pion/app`, built into
  public/mbui by `pion/app/scripts/web-app.sh`) on a canvas, over the
  core in the tab's worker (`src/core/worker.ts`). A page people use is made in the app, once for every screen, never
  here. What is left of the web's own is light and loads no app (`src/main.tsx`: signing in, Slack's way back, a
  service's way back to the vault, a console's request to add a machine's station, a station's web service on a page;
  `src/admin/` the operator's console), in Preact.
- No page makes a request of a station or the cloud: it names what it wants done (`src/core/operations.ts`, made
  from the core's `ops.ts`, not edited) and draws the topics the core keeps current. The operator's console
  (`src/admin/`) is the one exception: it calls its origin's `/v1/admin/*` and `/v1/events` itself and shares the account
  store format. Keep its build free of the core, SQLite, iroh and the full catalog. Keep its views
  (`src/admin/views/admin.ts`) usable in Node without Preact. Where the cloud serves them it reads the first page's counts, the lists a
  page at a time and an item alone (`src/admin/pages.ts`), which `cloud/src/directory/admin-pages.ts` filters, sorts and
  searches as those views do: a change to them is made in both, held by `cloud/test/admin-scale.test.ts`.
- `ui/` (`@stillfail/ui`) is the design system and stands alone: nothing of `src/` (its core, station, cloud,
  preferences); the app gives it what it needs through its setters. `ui/src/palette.ts` is the web's colours and
  `ui/src/tokens.ts` its type scale, lines and corners, the app's (`pion/ui`'s `sf` palette and tokens) kept the same by
  hand; `scripts/tokens.ts` holds every ink on its grounds to a contrast floor.
- `scripts/check.sh` holds the styles' rules (type sizes, weights, corners, hovers, margins, motion reduced read from
  the root, colours mixed in sRGB, no hand-written prefixes); its message says the way to write it.
- The page never goes to the desktop app's URL scheme by itself (`src/mbui/link-handoff.ts`): a browser cannot tell
  whether that app is installed, and a scheme nothing takes shows the person an error. The app offers it (or, signed
  out, the page's own handoff card does), and only a browser whose person took the offer hands later links over at once.
- `mbui.html` decides before it fetches the app (`src/mbui/boot-gate.ts`): a link handed to the desktop app, and the
  sign-in page for a browser nobody is signed in on, load no worker, wasm, font or app script. Its sign-in probe
  (`src/mbui/auth-probe.ts`) only reads, never makes the core's database, and fails open to the app, so a signed-in
  person is never sent to sign in again.
- Whatever opens a database of the core's OPFS pool sets `locking_mode = EXCLUSIVE` before anything reads the file
  (`src/core/wasm-sql.ts` `WASM_PRAGMAS`): the pool has no shared memory, so a database left in WAL opens only so, and
  a build of TRUNCATE alone must still open what a WAL build left. Room for a database's log is made before SQLite
  makes it (`src/core/sqlite.ts`), or its first write fails `SQLITE_CANTOPEN`.
