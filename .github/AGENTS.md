# Working on CI (for agents)

- `workflows/pipeline.yml` is the one for pushes: its plan (`scripts/plan.sh`) decides from the paths changed which
  checks run and, on main, what is deployed (the beta of each part); `scripts/plan-covers.ts` checks that every file a
  deployed part is built from deploys it. `contributions` runs forks' pull requests on GitHub's runners with no
  secrets; never give pipeline a fork's trigger.
- A pull request merges once its own checks passed (`gh pr merge --squash`), no queue before it. Red on main holds no
  one back and is mended forward by whoever brought it, never rolled back.
- Push-triggered workflows use `branches: ["**"]` (or an explicit branch list) so force-pushing the `deployed/beta` tag never re-runs CI. `workflows/cache-prune.yml` runs on its 15-minute schedule and manual dispatch (no `workflow_run` fan-out). To stay under `GITHUB_TOKEN`'s 1,000 req/hr REST limit, CI lookups prefer git or the separate GraphQL quota over REST, REST wait loops poll at a deadline-clamped 15 s cadence and skip `/artifacts` while queued, and rolling check caches save only when their contents change.
- Every job declares `timeout-minutes` <= 5 except `scripts/ci-timeouts.py`'s `LONGER` (10m; `prebuild.yml` `build`
  15m for cold Windows shell ~540s). Pion workflows (`pion-*.yml`, `PION_WORKFLOWS`) cap jobs at 3m (`PION_LIMIT`),
  total slots at `MAX_PION_WORKFLOW_SLOTS` (`DYNAMIC_SLOTS` for dynamic matrices; caps only fall), and warn `> 60s`
  (`if: always()`). Jobs needing longer are made faster,
  never finished over several pushes or reruns (on `main`/`workflow_dispatch` only, a cut Windows Pion build may still save partial CAS under `<prefix>-<run_id>-<attempt>` — sharing `cache_prune.mbt`'s `kind_of` with the full key — to break cold-cache starvation while leaving `main` red; branches never save). Minutes are whole (the runner cut a
  step's 3.8 at 3): a step that
  must end some seconds before its job, for the caches saved after it, runs under `scripts/with-timeout.sh`
  `@$((JOB_END - 35))` (by what follows it), JOB_END written by the
  job's first step, less its 5 s of setting up (preview's ios and windows 8). Linux and iOS (`xcode-27`) unit stores
  key on compiler (`IMG`: `cc`, 12 hex of clang `--version`, preprocessed C standard headers, plus iOS SDK build — not
  `linux-libc-dev` or `ImageVersion`) to avoid mixed-compiler overwrites and same-compiler store splits.
- Jobs that build or test the Pion station keep pionc's CAS (`~/.cache/pion/cas`) per job slot (`pion-cas-v2-*`) and
  share `pion.lock` checkouts (`~/.cache/pion/git`, bare `repos/` mirrors pruned before save because pionc never reads
  `repos/` on checkout hits; lockfile bumps re-clone once on main) once per scope across slots
  (`pion-station-git-v1-*` for station/station-main/harness, `pion-station-git-host-v1-*` for `pion/station-host` and
  `station-pion`) through `actions/pion-cas`: restored before the build, saved after it on main alone (the
  repository's Actions cache is full, and a branch's entries were evicted within minutes) with its `reserve` seconds left
  before `JOB_END`, one CAS slot per job (two jobs saving one key keep only the first's), skipped on
  self-hosted runners, whose disk keeps it. The full Pion station's real-process closed loop
  (`station/side/pion-station-sessions-host-e2e.test.ts`) is a step of `check-base` (`scripts/check.sh` part station,
  `g3_paths`; `test/g3-gate-plan.test.ts`), not a job of its own.
- Use GitHub's standard `ubuntu-24.04` runners for Linux CI; do not use paid runners. Exception: `workflows/pion-ui.yml`
  (Linux jobs except JDK/Android-SDK `pion-ui-check`, `pion-app-host-build`, `pion-client-core-test`) and
  `workflows/pion-station-main.yml` (Linux jobs; `actions/ensure-sqlite-dev` installs `libsqlite3-dev` when absent)
  route via `vars.L4ES_PION_UI_RUNNER` / `vars.L4ES_PION_STATION_RUNNER` / `vars.L4ES_LINUX_RUNNER` (empty or `off`
  falls back to `ubuntu-24.04` for new runs only; cancel queued runs to roll back; stalled pools do not auto-failover).
  Before enabling any `L4ES_*` var: provision a `>=4 vCPU` high-CPU/low-RAM `runner-ubuntu24` pool (`max_runners >= 30`),
  restrict its org Runner Group to `AFK-surf/monoid` and only those two workflows + require external fork PR approval
  (workflow expressions are not a fork boundary), and pass a `workflow_dispatch` canary (incl. `pion-main-unit` TSan).
  The pipeline plans only
  missing native parts. `natives-build-linux` (`linux-x64`, `wasm32`) and `natives-build` (cross targets) split
  heavy Rust builds (`shell-station`, `mesh`) onto separate VMs with per-target Cargo/Zig caches (warmed on main by
  `workflows/native-cargo-cache.yml`), deferring readers to `natives-readers-linux` / `natives-linux-readers` when
  `shell-station` rebuilds so cold builds stay under 5m. Linux check/bundle/web jobs depend on
  `natives-build-linux` (+ `natives-readers-linux`), bypassing cross-builds and `natives` (kept for
  `station`, `natives-store`, `done`, Windows preview); branches scope `win32-*` to `station`/`station_windows_test`,
  `pdf-wasm` to `release_smoke`, and skip `android-arm64`. On main, `workflows/main-natives-linux.yml` publishes
  missing `--linux`/`--mac` archives behind blocked `pipeline.yml` (push + 15m schedule, <=2 fails/SHA; skips active
  `plan`). Main publishes by source key; branches stage in R2 with per-slot receipt artifacts.
  `natives-readers-linux`, `natives-linux-readers`, `natives-win-reader`, and `natives-harness` take their static shell
  from stage 1 when rebuilt, keeping pionc's CAS via `actions/pion-cas`. Each Rust check shard uses its own runner
  and Cargo target; `plan.sh` selects Rust checks when inputs change.
- Keep Apple natives, Xcode, and simulators on Mac pools. `check-mac`, `station-host-macos*`, and `desktop-build`
  use `macos-26` on branches (`macos-ci` on main unless `vars.MINI1 = 'off'`, `desktop-build` via R2 `--hand`). A
  branch plans `natives-mac` only when used, `natives-mac-reader` for `check-mac`/`mac-build`,
  `natives-mac-shell-station` for `station`/`mac_build_macos`/`release_smoke`/`station_host_macos`, and
  `natives-mac-station-pion` for `station`/`mac_build_macos`/`release_smoke`. On main, those four jobs — and
  `workflows/stable.yml`'s `station-natives-mac` — on self-hosted Macs use `native.ts ensure --publish-store`
  (Cloudflare token, `production` env), never `--publish` (Shanghai `gh release upload` timed out at 5m); `macos-26`
  or runs without the token use `--publish`. Android builds and `station-update` use Mini1; Mac app/station signing
  use `macos-26`.
- A job that needs another job's output says that job's result in its `if:` (`contains(fromJSON('["success","skipped"]'),
  needs.natives.result)`): one cut at its `timeout-minutes` is `cancelled`, not `failure`, so `!cancelled() && !failure()`
  alone runs downstream jobs without the readers. A `skipped` upstream with `needs:` of its own may be skipped by their
  failure: distinguish planned vs cascading skips via the planner output (`pion-station.yml`'s gates).
- A check that failed and passed on the same commit is never rerun green (the root AGENTS.md): a branch's `gate`, in a
  run attempted again, fails unless every job that failed or was cancelled before failed for GitHub's or the network's
  sake (`scripts/gate-rerun-check.mjs`). The gate also allows a job stopped only by `native.ts`'s exact missing-prebuild
  diagnostic, with no other failure: its build or test never started. Supplying the artifact lets that work start.
  Do not rerun an old commit's main pipeline: it deploys that commit's beta over
  the newer one.
- An artifact uploaded for people to look at (pictures, logs, what moved) says `continue-on-error: true` so a transient
  upload reset does not fail a passed check. One a later job downloads does not, unless that job is skipped without it
  (monoid's betas, `monoid-upload`'s outcome in the job's outputs). `.github/actions/natives` downloads branch native
  receipts via `scripts/download-artifact.sh --merge --allow-empty` instead of actions/download-artifact (which can
  leave truncated zips or hang 180 s on retried sockets): each zip is verified by size and digest, resumed by Range,
  and exposed only when every matched zip completes.
- A release's deltas (`scripts/release-deltas.ts`: `deltas-<part>`, `put_feed` in `scripts/release.sh`) never fail or
  hold back a release: errors warn and omit that delta, keeping the feed whole. Bound them with `--deadline` inside 5m;
  speed up, split (station: 3 platform shards via `--platform` + put's `--merge`), or trim bases (max 10), never lengthen.
  All `deltas-*` jobs (`deltas-android` using `ubuntu-24.04`'s JDK `javac`, desktop, and station shards) run on
  `ubuntu-24.04` for fast R2 transfers (avoid `ci-1` Shanghai egress).
- Stable (`workflows/stable.yml`) runs from main's head against the release's older checkout: a step that needs newer
  scripts takes them from `$GITHUB_SHA` (`git show`, a sparse checkout). Its station is built into a directory and
  staged; only `station-put` puts it, packages then `station.json` seconds apart, so a run cut before leaves the channel
  as it was. Its native parts come from `station-natives-*`, which build only what neither the release
  `native-artifacts` (10 of a part, hours of main's) nor the store (`natives/`: main's `natives-store`, after its natives
  jobs; readers kept 14 days, `scripts/release-prune.ts`) has.
- Stable's apps and web are the pure-Pion app's (`stable.yml`'s `STILLFAIL_UI: pion`), as `.github/stable-plan.py`'s
  `ui` resolves it for the release: a release with apps/mbui gone builds only it; one from before builds mbui's where
  its checkout cannot build the pure-Pion one with no MoonBit (no `.github/actions/pion-ui`, #10057, or before #10130's
  Node fallbacks), each job taking `needs.plan.outputs.ui`, never the top-level line. Every app is built from the
  release's checkout with that checkout's own scripts (pion/app/scripts' where it has them, else apps/mbui/scripts'; a
  release from before mbui's keeps `uses: ./.github/actions/mbui-moonbit`, which resolves in its own checkout: never
  renamed in `stable.yml`) (Android and the Mac on Mini1 with `ensure-pionc.sh`'s pionc, Windows with
  `actions/pion-ui`'s, whose CAS slots stable reads and never saves). Its web is the beta's own build, promoted byte for
  byte: `.github/stable-plan.py` and `scripts/promote-web.py` (this workflow's, run over the release's checkout:
  `STILLFAIL_REPO_ROOT`) take main's artifact of that UI (`cloud-web-pion-<sha>` for the pure-Pion one,
  `cloud-web-<sha>` for mbui's; monoid's `monoid-` before it) when there is one, else stable builds its own
  (`stable.yml`'s `mbui-web`, `web=build`). A pin read of the release's `pion/app/TOOLCHAIN` / `TOOLCHAIN_SEED` is held
  inline as `check-toolchain.sh --read` holds it (exactly 40 bytes, or 41 ending in a single LF, bytewise); only a
  release's old `manifest.toml` fallback may lack a seed commit.
- Every beta and preview ships the pure-Pion app: `pipeline.yml`'s `mbui-web` (sparse checkout, `actions/node`,
  `pion/app/scripts/web-app.sh` with no MoonBit or pnpm), `desktop-build` (links it in its bundling step), `desktop-win`
  and `desktop-win-arm64` (no MoonBit installed; `setup-bare.exe` cached by exact source hash and shared with
  `preview.yml`'s `windows`/`windows-arm64`, the posthog core.hbc saved, which `stable.yml` restores) and `android`,
  `mbui-testflight.yml` (its `tests` `pion-ui.yml`'s jobs, called) and `preview.yml`'s Linux, Windows and iOS apps (the
  unsigned iOS app's CAS slot `preview-ios` seeds the TestFlight's `testflight-ios`). Their pionc, the lockfiles'
  checkouts and each job's CAS slot come from `actions/pion-ui` (a slot falls back to `pion-ui.yml`'s job building the
  same library; main saves).
- `desktop-build` waits on `natives-mac` alone (Apple parts, not `natives-mac-reader`); `desktop` and
  `monoid-desktop` wait on `desktop-build` alone and sign its unsigned bundle (R2 `--hand` on Mini1,
  `mac-unsigned-<sha>` on `macos-26`) in parallel (`monoid-desktop-put` runs monoid Mac deltas on `ubuntu-24.04`),
  never waiting on Linux `natives` or readers. On main, `api`, `static`, `monoid-*`, `put`, and `changelog` deploy
  directly after their builds without waiting on `check*` (`done` still waits on `check*` so `deployed/beta` never
  advances past red main checks). Upload jobs (`deltas-*`, `desktop`, `monoid-desktop`, `monoid-desktop-put`,
  `monoid-android`, `monoid-desktop-win*`, `put`, `changelog`) take `.github/actions/node` alone (no pnpm; Cloudflare
  API with token, wrangler only without). `release-prune` runs after `put`/`tui-put` without blocking `done` or
  `station-update`.
- No platform's beta holds back the others' (`put` publishes whatever `desktop`/`desktop-build`, `desktop-win`,
  `desktop-win-arm64`, `station`, and `android` finished): Apple notary, cold Windows builds, or cut uploads must not
  block sibling feeds. A failed or cancelled part leaves its feed unchanged, stays red on main, and `done` waits for it
  so the next run plans it again.
- The Monoid TUI publishes three content-addressed archives to the shared releases bucket before `tui-put` publishes
  either signed feed. Its beta jobs wait only for their native inputs, and the stable jobs build the revision selected
  in `plan`. The deploy marker waits for a requested TUI feed. Keep each of these jobs within five minutes.
- The Android delta's deflater is part of the format: JZlib's version (`pion/app/android/jzlib`) and the level and settings
  `Delta.java` deflates with must be what every installed app carries, or what it makes no longer is the release's APK
  (each delta is checked by the Java applier before it is published, so such a change only stops Android's deltas).
- `pion-ui.yml`'s `pion-app-host-build` runs `pion/app/scripts/check-android-java.py` (`ANDROID_PION_STAGE_ONLY=1
  android-pion.sh` staging of the `ts`, `pion` and `dual` cores on variant `beta`, `aapt2` + `javac 17`) beside the
  Android arm64 link gate, so `invar` Java or `apk.lock` drift fails on PRs, not `main`'s Android release. Its pruned Maven/AAR cache (`~/.cache/stillfail-android-java-gate`,
  `pion-ui-android-java-v1-<hashFiles('pion/app/android/apk.lock')>`, saved on `main`/`workflow_dispatch` only) avoids
  network fetches on warm hits; on a cache miss or `apk.lock` change it intentionally fetches from Google Maven and
  Maven Central fail-closed (`check-android-java.py: failed to fetch ...` on a Maven outage).
- Keep `fetch-depth: 0` and a complete checkout on persistent `macos-ci` workspaces. A shallow job leaves
  `.git/shallow` and sends the next full-depth job through an expensive unshallow. Dedicated shallow pools
  (`quick` and `mbui-render`) use shallow checkouts. On ephemeral hosted runners that need commit history, use a
  shallow actions/checkout@v5 followed by `bash scripts/git-history.sh [--tags] [branch...]` instead of
  `filter: "blob:none"` on actions/checkout (checkout's lazy promisor blob fetch has no retries). Quote `'0'` in
  GitHub Actions expressions because numeric `0` is falsy in `&&` and `||`.
- Windows on ARM64's app (`preview.yml` `windows-arm64`, `pipeline.yml` and `stable.yml` `desktop-win-arm64`) is
  cross-built on `windows-2025` (`MBUI_WIN_ARCH=arm64`, `pion/app/scripts/win.sh`, Visual Studio's x64 clang named
  `aarch64-pc-windows-msvc-clang`); its natives (`shell`, `engine`:
  `win32-arm64`) are built natively on `windows-11-arm` by `prebuild.yml`, whose shell tests run there in `windows-natives`.
  Windows on ARM64's station parts (`launcher`, `mesh`, `runner`, `rescue`, `screen`, `shell-station`, `pion-reader`,
  `station-pion`) are cross-built on Linux in `natives-build` as x64's are (`aarch64-pc-windows-gnullvm`, zig's
  `aarch64-windows-gnu`), and a branch that changes the station runs them on `windows-11-arm` in `station-win-arm64` (its tests in `station-win-arm64-tests` and `station-win-arm64-installer`: a PowerShell takes 20-30 s to start there). A
  new target's first shell-station and mesh, cold, take longer than a branch job's 5 minutes, and a branch's warmed
  Cargo cache is evicted within minutes: its archives were built once elsewhere and put in `native-artifacts` by key, as
  main's `--publish` puts them, so natives-build plans only what changes after. Its pionc CAS slot is its own
  (`desktop-win-arm64`, `preview-win-arm64`): an x64 object never passes for an ARM64 one.
- GitHub's Windows images fill C: lazily from remote storage: a file's first read runs at 2-3 MB/s across small
  headers on most runners (clang.exe alone 8-14 s to start), 200 MB/s once read, so a Windows build's time is mostly
  its first reads of Visual Studio, the SDK and their libraries, not its CPU. Jobs that build the app on Windows
  (`pion-ui.yml`'s three, and `actions/pion-ui`'s users) read those ahead in the background with `.github/win-warm.py`
  (LLVM's programs, the headers the restored CAS's `cstub_dep_*.deps` name, the libraries' heads), at background I/O
  priority and only after a cache's restore has begun, as reads beside its writes to C: slowed it several times over.
  Read what a build reads, never whole directories: the SDK's headers alone take minutes cold.
