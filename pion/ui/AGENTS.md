# Working in `pion/ui` (for agents)

App-agnostic pure-Pion UI component library workspace (`pion.toml`): still.fail's `sf` component library on top of `AFK-surf/invar`, hand-written Pion and first-class (first transpiled from the MoonBit libs/ui retired with apps/mbui; nothing makes it again).

Every app is built on it (`pion/app/AGENTS.md`): component and performance work lands here (or upstream in `AFK-surf/invar`).

## It knows no app

- `pion/ui` builds and tests independently of any app. Nothing in `pion/ui/` may import `pion/app`, `pion/client-core`, `pion/rules`, or name an app.
- What `sf` needs from a host (embedded native binaries vs Web lazy-loaded assets, brand drawables) is registered at startup via `sf::register_faces`, `sf::register_math_glyphs`, `sf::register_icons`, and `sf::register_palettes`.

## Packages

- `packages/sf`: the `sf` component library, with app-agnostic hand-maintained hooks (`assets.pion`, `palette.pion`, `style_css.pion`, `probe.pion`, `00_test_assets_test.pion`) and its white-box tests. It carries no large raw asset blobs, so its `wasm32` build stays small.
- `packages/sf_test`: blackbox tests of `packages/sf`'s public API from outside the package (with `00_test_assets_test.pion` and `zz_repr_test.pion`).
- `packages/sf_assets_data`: pure-Pion asset payload data.
- `packages/sf_assets_native`: native/headless embedded assets (JetBrains Mono TTF, gzipped math glyph outlines, the icon stroke table, light/dark palettes).
- `packages/sf_assets_web`: Web host-provider asset adapter: absent initial state, late-arrival registration with redraw callbacks, post-decompress cache release, graceful fallback on missing/corrupt/invalid-table payloads, and no embedded binaries on `wasm32`.

## Rules

- JSON is invar's `codec::Json` (`codec::parse_json`, `codec::to_json`), and `signals`/`collections`/`utf16`/`dmath` are used directly: the MoonBit-compat package `mbt_compat` is deleted and never comes back, nor does a bridge or copy of it (`pion/app/scripts/check-hygiene.sh` refuses it and the mbt2pion transpiler's file head). No file carries one of the transpiler's temporaries' names. What a test says of a value when it fails (`repr_*`, a type's `repr`) is test-only: it lives in `*_test.pion` files (a production type's in the package's `zz_repr_test.pion`), never in production files.
- `packages/sf_assets_data/src/math_glyphs.pion` is written by `client/core-ts/scripts/math-font.ts` (`--check` holds it to the core's math font); the other carried files are kept as they are.
- Single repo-wide `AFK-surf/invar` pin: every `pion/**/pion.toml` and `pion/**/pion.lock` pins the exact same 40-char `invar` commit SHA (`sh pion/app/scripts/check-invar-pin.sh`).
- Components follow the component theme, not the app's tint: in the dark palette only page grounds (`bg`, `list`, `sidebar`) and inks carry the slate, and every ground a component stands on stays neutral grey like the sheets' and panels' glass (a tinted one reads off-colour there).
- Verify with:
  - `sh pion/app/scripts/check-invar-pin.sh`
  - `pionc fmt --check pion/ui`
  - `pionc check --json pion/ui`
  - `pionc test --json pion/ui`
  - `pionc build --target wasm32 pion/ui`
