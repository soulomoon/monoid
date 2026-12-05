# Working on the web (for agents)

- The web runs the app: `mbui.html` and `src/mbui/` are the web host drawing the pure-Pion app (`pion/app`, built into
  public/mbui by `pion/app/scripts/web-app.sh`) on a canvas, over the
  core in the tab's worker (`src/core/worker.ts`). A page people use is made in the app, once for every screen, never
  here. What is left of the web's own is light and loads no app (`src/main.tsx`: signing in, Slack's way back, a
  service's way back to the vault, a console's request to add a machine's station, a station's web service on a page;
  `src/admin/` the operator's console), in Preact.
- No page makes a request of a station or the cloud: it names what it wants done (`src/core/operations.ts`, made
  from the core's `ops.ts`, not edited) and draws the topics the core keeps current.
- `ui/` (`@stillfail/ui`) is the design system and stands alone: nothing of `src/` (its core, station, cloud,
  preferences); the app gives it what it needs through its setters. `ui/src/palette.ts` is the web's colours and
  `ui/src/tokens.ts` its type scale, lines and corners, the app's (`pion/ui`'s `sf` palette and tokens) kept the same by
  hand; `scripts/tokens.ts` holds every ink on its grounds to a contrast floor.
- `scripts/check.sh` holds the styles' rules (type sizes, weights, corners, hovers, margins, motion reduced read from
  the root, colours mixed in sRGB, no hand-written prefixes); its message says the way to write it.
