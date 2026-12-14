# Working in `pion/tools/apptools` (for agents)

Standalone Pion workspace for the scripts' own tools: `apk` (the Android APK packer, without Gradle) and `chk`
(`logwait`, `cache-prune`). `pion/app/scripts/platform/{apk,chk}` build them with the pionc of `pion/app/TOOLCHAIN`
(`apptool.sh`) where none is built from these very sources, and run them; CI's `apptools.yml` checks them.

## Rules

- Reuse `pion/app/TOOLCHAIN` and `pion/station/scripts/ensure-pionc.sh`. Never add a toolchain pin of its own.
- Formats, hashes and patterns come from `AFK-surf/pion-packages` (official release tags) and the `std/*` of the
  compiler's own revision. Never write a JSON, regex or SHA-256 of their own here.
- `apk` makes an APK with the bytes the packer before it made for the same inputs: the archives are made by the same
  commands (zip, unzip, the SDK's tools, `dev.mbui.Delta repack`) in the same order, with the same arguments. A change
  that moves any byte of a release's APK changes what installed apps' deltas make (`.github/AGENTS.md`); compare a
  real build's APK before and after it.
- Keep each command's IO at its edge: what decides (manifests, the tools' words, signing, which caches go) is pure
  and tested in `*_test.pion` with no `World`; `pionc check` does not read tests, so run `pionc test` too.
- Tests check with a `panic` of the file's own (`<file>_must`), never `debug_assert`: `pionc test --release` leaves
  that out whole, and CI runs the tests so.
- `chk logwait` waits on the system's events (`packages/chk/native/events.c`: kqueue, inotify, a pidfd), never on a timer.
- `chk cache-prune` deletes nothing when a GitHub answer is missing or uncertain.

## Verification

- `pionc fmt --check pion/tools/apptools`
- `pionc check --locked --json pion/tools/apptools`
- `pionc test --release --locked pion/tools/apptools`
- `sh pion/app/scripts/platform/chk cache-prune --dry-run` (GH_REPO, gh logged in)
