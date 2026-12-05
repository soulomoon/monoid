# Working on CI (for agents)

- `workflows/pipeline.yml` is the one for pushes: its plan (`scripts/plan.sh`) decides from the paths changed which
  checks run and, on main, what is deployed (the beta of each part); `scripts/plan-covers.ts` checks that every file a
  deployed part is built from deploys it. `contributions` runs forks' pull requests on GitHub's runners with no
  secrets; never give pipeline a fork's trigger.
- A pull request merges once its own checks passed (`gh pr merge --squash`), no queue before it. Red on main holds no
  one back and is mended forward by whoever brought it, never rolled back.
- Push-triggered workflows use `branches: ["**"]` (or an explicit branch list) so force-pushing the `deployed/beta` tag never re-runs CI. `workflows/cache-prune.yml` runs on its 15-minute schedule and manual dispatch (no `workflow_run` fan-out). To stay under `GITHUB_TOKEN`'s 1,000 req/hr REST limit, CI lookups prefer git or the separate GraphQL quota over REST, REST wait loops poll at a deadline-clamped 15 s cadence and skip `/artifacts` while queued, and rolling check caches save only when their contents change.
- Every job says `timeout-minutes`, 5 at most, except the limits listed in `scripts/ci-timeouts.py`'s `LONGER`.
  Those allow 10 minutes, except `prebuild.yml`'s `build` job, which allows 15. Cold Windows shell builds take around
  540 seconds and can exceed 10 minutes with setup and packaging. Pion workflows (`pion-station.yml`,
  `pion-station-main.yml`, `pion-ui.yml`, `pion-updater.yml`) are capped at 3 minutes (`PION_LIMIT` in
  `scripts/ci-timeouts.py`) and emit a `::warning title=CI duration > 60s::` summary step (`if: always()`). Other jobs that need longer are made faster,
  never finished over several pushes or reruns (on `main`/`workflow_dispatch` only, a cut Windows Pion build may still save partial CAS under `<prefix>-<run_id>-<attempt>` — sharing `cache_prune.mbt`'s `kind_of` with the full key — to break cold-cache starvation while leaving `main` red; branches never save). Minutes are whole (the runner cut a
  step's 3.8 at 3): a step that
  must end some seconds before its job, for the caches saved after it, runs under `scripts/with-timeout.sh`
  `@$((JOB_END - 35))` (by what follows it), JOB_END written by the
  job's first step, less its 5 s of setting up (preview's ios and windows 8). The units' stores of GitHub's Linux and iOS (`xcode-27`)
  images are keyed by their compiler (`IMG`, `cc` and 12 hex digits of clang, its `--version` and the C standard headers it
  preprocesses — plus the SDK build version on iOS — not `linux-libc-dev`'s version or `ImageVersion`): two compilers in
  turn kept only the last run's units in one, while multiple runner images carrying the same clang and headers tore main's
  store apart and left a push's image's units hours behind main's.
- Jobs that build or test the Pion station keep pionc's CAS (`~/.cache/pion/cas`) per job slot (`pion-cas-v2-*`) and
  share station `pion.lock` checkouts (`~/.cache/pion/git`) once across slots (`pion-station-git-v1-*`) through
  `actions/pion-cas`: restored before the build, saved after it on main alone (the
  repository's Actions cache is full, and a branch's entries were evicted within minutes) with its `reserve` seconds left
  before `JOB_END`, one CAS slot per job (two jobs saving one key keep only the first's), skipped on
  self-hosted runners, whose disk keeps it. The full Pion station's real-process closed loop
  (`station/side/pion-station-sessions-host-e2e.test.ts`) is a step of `check-base` (`scripts/check.sh` part station,
  `g3_paths`; `test/g3-gate-plan.test.ts`), not a job of its own.
- Use GitHub's standard `ubuntu-24.04` runners for Linux CI; do not use paid runners. The pipeline plans only
  missing native parts. `natives-build` splits heavy independent Rust builds (`shell-station` and `mesh`) onto separate
  VMs with per-target Cargo target and Zig caches (kept warm on main by `workflows/native-cargo-cache.yml`), and defers Linux readers to `natives-linux-readers` when
  `shell-station` is rebuilt so cold builds stay under 5 minutes. On main, `workflows/main-natives-linux.yml` publishes missing Linux `shell-station` and `mesh` archives immediately whenever `pipeline.yml` is queued behind an earlier deploy (skipping when `pipeline.yml`'s `plan` is already active), so the 3-minute `pion-station*` workflows do not fail behind the deploy lock. Main publishes the archives by source key. A branch
  stages them in company R2 and uploads per-slot receipt artifacts for the rest of that run. `natives` combines the
  status for the pipeline and Windows preview. `natives-linux-readers`, `natives-win-reader`, and `natives-harness`
  take their static shell from that run when it changed. The reader jobs build the Pion reader (`pion-reader`), the
  opt-in Pion station (`station-pion`) and the core tests' harness (`pion-harness` for check-core), keeping pionc's CAS through
  `actions/pion-cas`. Each Rust check shard uses its own GitHub runner and Cargo target. `plan.sh` selects Rust checks when their inputs changed.
- Keep the Apple native jobs and Xcode or simulator tasks on their existing Mac pools. A branch's `check-mac`
  runs on GitHub's `macos-26` (main's too with `vars.MINI1 = 'off'`). A branch plans `natives-mac` only when a
  job uses those parts, `natives-mac-reader` only for `check-mac` and `mac-build`, and `natives-mac-shell-station` /
  `natives-mac-station-pion` only when `station=true` or `mac-build` runs (`mac_build_macos=true` or `release_smoke=true`). On main, those four jobs — and
  `workflows/stable.yml`'s `station-natives-mac` — on the self-hosted Macs put what the store lacks in the store (`native.ts ensure --publish-store`, the `production`
  environment's Cloudflare token), never in the release: `gh release upload` from Shanghai timed out at the job's 5
  minutes. GitHub's `macos-26`, or a run without the token, still uses `--publish`. Android release builds
  and `station-update` use Mini1; Mac app and station release signing use GitHub's `macos-26`.
- A job that needs another job's output says that job's result in its `if:` (`contains(fromJSON('["success","skipped"]'),
  needs.natives.result)`): one cut at its `timeout-minutes` is `cancelled`, not `failure`, and the run is not
  cancelled, so `!cancelled() && !failure()` alone ran nine jobs without the readers (main 44466921858).
- A check that failed and passed on the same commit is never rerun green (the root AGENTS.md): a branch's `gate`, in a
  run attempted again, fails unless every job that failed or was cancelled before failed for GitHub's or the network's
  sake (`scripts/gate-rerun-check.mjs`). The gate also allows a job stopped only by `native.ts`'s exact missing-prebuild
  diagnostic, with no other failure: its build or test never started. Supplying the artifact lets that work start.
  Do not rerun an old commit's main pipeline: it deploys that commit's beta over
  the newer one.
- An artifact uploaded for people to look at (pictures, logs, what moved) says `continue-on-error: true`: a runner's
  connection to GitHub's artifact service reset fails a check that had passed (main acb00686, 2026-11-01; #5157's
  `offscreen`, 2026-11-10). One a later job downloads does not: there the upload's failure is the job's, unless that
  job is skipped without it (monoid's betas, `monoid-upload`'s outcome in the job's outputs). `.github/actions/natives`
  downloads branch native receipts by `scripts/download-artifact.sh --merge --allow-empty`, avoiding
  actions/download-artifact, which once ended 0 with half a zip on the disk (43955196994, 2026-11-16) and can hang
  180 s after completing on Node 24's retried `@actions/http-client` socket (46631707989, 46726962650, 2026-12-01): each zip is
  checked by its size and digest, a cut one taken on by Range, and the directory is there only when all matched zips came whole.
- A release's deltas (`scripts/release-deltas.ts`: the `deltas-<part>` jobs, each waiting for its own part's build
  alone, `put_feed` in `scripts/release.sh`) never fail or hold back a release: what goes wrong is a warning and that
  delta is left out, the feed whole without it. Their time is bounded by `--deadline` inside the job's own 5 minutes;
  a part that needs more is made faster, split (the station's, a job a platform: `--platform`, put's `--merge`) or gets
  fewer bases, not longer (10 bases: the owner, 2026-11-11). All `deltas-*` jobs (`deltas-android`, its `javac`
  `ubuntu-24.04`'s JDK, `deltas-desktop`, `deltas-desktop-win`, `deltas-desktop-win-arm64`, and the station's five platforms) run on `ubuntu-24.04`:
  fast R2 transfers keep them around 53–77 s, whereas running `deltas-station` on `ci-1` stalled 200–304 s downloading
  staged archives over Shanghai international egress.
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
- `desktop-build` waits for `natives-mac` alone (it uses only the Apple parts, not the Mac's reader, which
  `natives-mac-reader` builds beside it); `desktop` and `monoid-desktop` both wait for `desktop-build` alone and sign
  `mac-unsigned-<sha>` in parallel (with `monoid-desktop-put` offloading monoid Mac deltas to `ubuntu-24.04`), never
  waiting for `natives`' slower Linux build nor the reader's. On main, `api`, `static`, `monoid-*`, `put`, and
  `changelog` deploy directly after their builds without waiting synchronously on `check*` (which already passed in the
  PR `gate` and still run in parallel on main; `done` still waits for `check*` so `deployed/beta` never advances past a
  red main check). The release's upload jobs (`deltas-*`, `desktop`,
  `monoid-desktop`, `monoid-desktop-put`, `monoid-android`, `monoid-desktop-win*`, `put`, `changelog`) take Node
  alone (`.github/actions/node`), no pnpm: `release-put.sh` and `changelog-put.sh` go through Cloudflare's API with the
  token (wrangler only without it). `release-prune` deletes old files after `put` in a job of its own, which neither
  `done` nor `station-update` waits for.
- The Mac's beta never holds back the others' (`put` runs whatever `desktop` and its build, `desktop-build`, came to): its signing waits on Apple's
  notary service, which can take a job's five minutes (2026-11-12, four runs in a row). Nor does Windows' (`desktop-win`, `desktop-win-arm64`): a new MoonBit's cold
  build was cut at its five minutes run after run and held every part's beta back (the user, 2026-11-17). Nor do the
  station's and Android's (`station`, `android`): each hands `put` only what it finished, and one cut at its upload held
  the signed Mac and Windows betas back (main 44147606865, 2026-11-17). A failed or cancelled part leaves its feed as
  it was; it is main's red, and `done` waits for it, so the next run plans it again.
- The Android delta's deflater is part of the format: JZlib's version (`pion/app/android/jzlib`) and the level and settings
  `Delta.java` deflates with must be what every installed app carries, or what it makes no longer is the release's APK
  (each delta is checked by the Java applier before it is published, so such a change only stops Android's deltas).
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
