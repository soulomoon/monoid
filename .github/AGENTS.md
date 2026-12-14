# Working on CI (for agents)

- `workflows/pipeline.yml` targets `main`. Ready same-repo PRs run Linux checks (incl. ARM64 shell for portable tests); forks use `contributions`; drafts skip. Queue (`merge_group`) tests the combined tree on Linux/Mac/Windows + release smoke. Both require `gate`. Main pushes deploy beta: `pipeline.yml` (`deployed/beta`, clients/cloud/TUI) and `workflows/beta-station.yml` (`deployed/beta-station`, bootstrapping from `deployed/beta`, station). Use `workflow_dispatch` for manual checks; `scripts/plan.sh` selects parts/checks.
- `scripts/wait-shell.sh` and `scripts/acquire-*` find runs by head SHA (`event=push` on main, `event=merge_group` in queue, else PR/push); verify receipts by artifact suffix (PR merge SHA) and keep checkout/OIDC/uploads on `github.sha`.
- `workflows/preview.yml` is `main` push/dispatch only. Standalone workflows (`pion-updater`, `rules`, `apptools`, `pion-plugin-registry`, `pion-plugin-sdk`, `station-docker`, `pion-ui`, `pion-station-main`, `pion-station`) use `push: [main]` + `pull_request: [main]` (matching `paths` except `pion-ui.yml` omits `pull_request.paths` for Ruleset `pion-ui-gate`, PR concurrency, draft/fork guards; L4ES excludes `pull_request`; `pion-station*` pass `PIPELINE_HEAD_SHA`). `pion-ui.yml` adds `merge_group`, 4h cache-warm `schedule`, PR tiering, `main` `tree_id`/skip reuse, and `pion-ui-gate`; `pion-station-main.yml` adds `main` PR `tree_id`/diff reuse and 5d idle-skip `schedule`. `workflows/cache-prune.yml` uses schedule/dispatch. Stay under `GITHUB_TOKEN`'s 1,000 req/hr REST limit: prefer git/GraphQL, poll 15 s (skip `/artifacts` while queued), save caches on change only.
- Every job sets `timeout-minutes` <= 5 except `scripts/ci-timeouts.py`'s `LONGER` (10m; 15m: `prebuild.yml` `build`,
  `security-checks.yml` `codeql`). Pion workflows (`pion-*.yml`, `PION_WORKFLOWS`) cap jobs at 3m (`PION_LIMIT`),
  total slots at `MAX_PION_WORKFLOW_SLOTS` (`DYNAMIC_SLOTS` for dynamic matrices; caps only fall), and warn `> 60s`
  (`if: always()`). Speed up slow jobs instead of spanning pushes/reruns (on `main`/`workflow_dispatch` only, a cut Windows Pion build or `pion-client-core-test` may save partial CAS as `<prefix>-<run_id>-<attempt>` (`chk cache-prune`'s `kind_of` of the full key) against cold-cache starvation, leaving `main` red; branches never save). Minutes are whole (the runner cuts 3.8 to 3): steps needing trailing cache saves run under `scripts/with-timeout.sh`
  `@$((JOB_END - 35))` (by what follows it), `JOB_END` set by the first step minus 5 s setup (preview ios/windows 8). Linux and iOS (`xcode-27`) unit stores
  key on compiler (`IMG`: `cc`, 12 hex of clang `--version`, preprocessed C standard headers, plus iOS SDK build — not
  `linux-libc-dev` or `ImageVersion`) to avoid mixed-compiler overwrites and same-compiler store splits.
- Pion station jobs use `actions/pion-cas` before builds (one CAS slot `pion-cas-v2-*` per writer; all `station-host-e2e` shards read one slot, only `faults-0` writes it). Share `pion.lock` checkouts (`pion-station-git-v2-*` for station/station-main/harness, `pion-station-git-host-v2-*` for `pion/station-host` and `station-pion`); drop bare mirrors before saving; save only on main with `reserve` seconds before `JOB_END`; skip caches on persistent self-hosted runners. `station/side/pion-station-sessions-host-e2e.test.ts` runs in `check-base` (`scripts/check.sh` part station, `g3_paths`; `test/g3-gate-plan.test.ts`), not as its own job.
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
  `natives-build-linux` (+ `natives-readers-linux`), bypassing cross-builds and `natives` (a status for
  other workflows and `gate`; main's jobs need its four builds); queue runs scope `win32-*` to `station`/`station_windows_test`
  and skip `android-arm64`. On main, `workflows/main-natives-linux.yml` publishes
  missing `--linux`/`--mac` archives behind blocked `pipeline.yml` (push + 15m schedule, <=2 fails/SHA; skips active
  `plan`). Main publishes by source key; branches stage in R2 with per-slot receipt artifacts.
  `natives-readers-linux`, `natives-linux-readers`, `natives-win-reader`, and `natives-harness` take their static shell
  from stage 1 when rebuilt, keeping pionc's CAS via `actions/pion-cas`. Each Rust check shard uses its own runner
  and Cargo target; `plan.sh` selects Rust checks when inputs change.
- Keep Apple natives, Xcode, and simulators on Mac pools. `check-mac`, `station-host-macos*`, and `desktop-build`
  use `macos-26` in the queue (`macos-ci` on main unless `vars.MINI1 = 'off'`). `desktop-build` uses R2 `--hand`.
  `workflows/macos-pion-cache.yml` warms hosted CAS and toolchains. Keep the four `natives-mac*` builds separate
  so readers and the station shell can finish within five minutes. On main's self-hosted Macs these jobs and
  `workflows/stable.yml`'s `station-natives-*` use `native.ts ensure --publish-store` (Cloudflare token, `production`
  env), never `--publish` (Shanghai's uploads cut at 5m; native-artifacts keeps main's newest 10); `macos-26` or no
  token use `--publish`. Android builds and `station-update` use Mini1; Mac app/station signing use `macos-26`.
- A job that needs another job's output says that job's result in its `if:` (`contains(fromJSON('["success","skipped"]'),
  needs.natives.result)`): one cut at its `timeout-minutes` is `cancelled`, not `failure`, so `!cancelled() && !failure()`
  alone runs downstream jobs without the readers. A `skipped` upstream with `needs:` of its own may be skipped by their
  failure: distinguish planned vs cascading skips via the planner output (`pion-station.yml`'s gates).
- A check that failed and passed on the same commit is never rerun green (the root AGENTS.md): a branch's `gate`, in a
  run attempted again, fails unless every job that failed or was cancelled before failed for GitHub's or the network's
  sake, was cancelled by GitHub idle after all its steps passed, timed out as the runner got its action, or stopped
  only at `native.ts`'s exact missing-prebuild diagnostic (`scripts/gate-rerun-check.mjs`). Do not rerun an old
  commit's main pipeline: it deploys that commit's beta over the newer one.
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
- In `workflows/rules.yml`, `built` runs independently (restoring or preparing Pion itself). `tools` caches upstream Lean
  only on main (passing misses by run artifact; `proved` fails on eviction) and proves fresh code; Tamarin stays independent.
- Stable builds the Pion apps with the release's own scripts in `pion/app/scripts`. Windows reads the beta's CAS
  slots without saving; a release whose checkout still has the Hermes core's `win_core.c` (from before the native apps
  dropped Hermes) still gets the engine and `core.hbc` it builds with. Validate both toolchain pins bytewise as `check-toolchain.sh --read` does.
  Promote the beta web artifact (`cloud-web-pion-<sha>`, prefixed with `monoid-` for monoid) unchanged when present.
  Use main's `scripts/promote-web.py` with `STILLFAIL_REPO_ROOT` set to the release checkout. Otherwise build it there.
- Every beta and preview ships the pure-Pion app: `pipeline.yml`'s `mbui-web` (sparse checkout, `actions/node`,
  `pion/app/scripts/web-app.sh` with no MoonBit or pnpm), `desktop-build` (links it in its bundling step), `desktop-win`
  and `desktop-win-arm64` (no MoonBit installed; `setup-bare.exe` cached by exact source hash and shared with
  `preview.yml`'s `windows`/`windows-arm64`) and `android`,
  `mbui-testflight.yml` (its `tests` `pion-ui.yml`'s jobs, called) and `preview.yml`'s Linux, Windows and iOS apps (the
  unsigned iOS app's CAS slot `preview-ios` seeds the TestFlight's `testflight-ios`). Their pionc, the lockfiles'
  checkouts and each job's CAS slot come from `actions/pion-ui` (a slot falls back to `pion-ui.yml`'s job building the
  same library; main saves).
- `desktop-build` waits on `natives-mac` alone (Apple parts); `desktop` waits on it alone and signs its unsigned
  bundle (R2 `--hand` on Mini1, `mac-unsigned-<sha>` on `macos-26`) as still.fail's and monoid's at once on one Mac
  (`release-desktop-both.sh`, monoid's failing warns; `monoid-desktop-put` deltas on `ubuntu-24.04`),
  never waiting on Linux `natives` or readers. On main, `api`, `static`, `monoid-*`, `put-*`, and `changelog` deploy
  directly after their builds without waiting on `check*` (`done` still waits on them: `deployed/beta` never
  passes red checks). Upload jobs (`deltas-*`, `desktop`, `monoid-desktop-put`,
  `monoid-android`, `monoid-desktop-win*`, `put-*`, `changelog`) take `.github/actions/node` alone (no pnpm; Cloudflare
  API with token, wrangler only without). `release-prune` and `timing` run after the run ends
  (`workflows/pipeline-after.yml`).
- Each part's `put-*` needs its own chain alone (`pipeline.yml` clients, `beta-station.yml` station); failed/cancelled
  parts leave feeds unchanged, stay red, and hold `done` (`deployed/beta`) or `done-station` (`deployed/beta-station`).
  Only each workflow's concurrency group (`pipeline-refs/heads/main`, `beta-station-refs/heads/main`) serializes puts:
  no `put-*` takes its own group or moves to `workflows/pipeline-after.yml` (which runs after both).
- The Monoid TUI publishes three content-addressed archives to the shared releases bucket before `tui-put` publishes
  either signed feed. Its beta jobs wait only for their native inputs, and the stable jobs build the revision selected
  in `plan`. The deploy marker waits for a requested TUI feed. Keep each of these jobs within five minutes.
- The Android delta's deflater is part of the format: JZlib's version (`pion/app/android/jzlib`) and the level and settings
  `Delta.java` deflates with must be what every installed app carries, or what it makes no longer is the release's APK
  (each delta is checked by the Java applier before it is published, so such a change only stops Android's deltas).
- `pion-ui.yml`'s `pion-app-host-build` runs `pion/app/scripts/check-android-java.py` (`ANDROID_PION_STAGE_ONLY=1
  android-pion.sh` staging of the Pion core's app on variant `beta`, `aapt2` + `javac 17`, no Hermes Java) beside the
  Android arm64 link gate, so `invar` Java or `apk.lock` drift fails on PRs, not `main`'s Android release. Its pruned Maven/AAR cache (`~/.cache/stillfail-android-java-gate`,
  `pion-ui-android-java-v1-<hashFiles('pion/app/android/apk.lock')>`, saved on `main`/`workflow_dispatch` only) avoids
  network fetches on warm hits; on a cache miss or `apk.lock` change it intentionally fetches from Google Maven and
  Maven Central fail-closed (`check-android-java.py: failed to fetch ...` on a Maven outage).
- Keep `fetch-depth: 0` and a complete checkout on persistent `macos-ci` workspaces. A shallow job leaves
  `.git/shallow` and sends the next full-depth job through an expensive unshallow. Dedicated shallow pools
  (`quick` and `mbui-render`) use shallow checkouts. On ephemeral hosted runners that need commit history, use a
  shallow actions/checkout@v7 followed by `bash scripts/git-history.sh [--tags] [branch...]` instead of
  `filter: "blob:none"` on actions/checkout (checkout's lazy promisor blob fetch has no retries). Quote `'0'` in
  GitHub Actions expressions because numeric `0` is falsy in `&&` and `||`.
- Windows on ARM64's app (`preview.yml` `windows-arm64`, `pipeline.yml` and `stable.yml` `desktop-win-arm64`) is
  cross-built on `windows-2025` (`MBUI_WIN_ARCH=arm64`, `pion/app/scripts/win.sh`, Visual Studio's x64 clang named
  `aarch64-pc-windows-msvc-clang`); its native shell (`shell`:
  `win32-arm64`) is built natively on `windows-11-arm` by `prebuild.yml`, whose shell tests run there in `windows-natives`.
  Windows on ARM64's station parts (`launcher`, `mesh`, `runner`, `rescue`, `screen`, `shell-station`, `pion-reader`,
  `station-pion`) are cross-built on Linux in `natives-build` as x64's are (`aarch64-pc-windows-gnullvm`, zig's
  `aarch64-windows-gnu`), and the queue runs changed station parts on `windows-11-arm` in `station-win-arm64` (its tests in `station-win-arm64-tests` and `station-win-arm64-installer`: a PowerShell takes 20-30 s to start there). A
  new target needs initial shell-station and mesh archives in `native-artifacts` by key before CI can meet 5m.
  Give it its own pionc CAS slot
  (`desktop-win-arm64`, `preview-win-arm64`): an x64 object never passes for an ARM64 one.
- GitHub's Windows images fill C: lazily from remote storage: a file's first read runs at 2-3 MB/s across small
  headers on most runners (clang.exe alone 8-14 s to start), 200 MB/s once read, so a Windows build's time is mostly
  its first reads of Visual Studio, the SDK and their libraries, not its CPU. Jobs that build the app on Windows
  (`pion-ui.yml`'s two, and `actions/pion-ui`'s users) read those ahead in the background with `.github/win-warm.py`
  (LLVM's programs, the headers the restored CAS's `cstub_dep_*.deps` name, the libraries' heads), at background I/O
  priority and only after a cache's restore has begun, as reads beside its writes to C: slowed it several times over.
  Read what a build reads, never whole directories: the SDK's headers alone take minutes cold.
