# Working in `client/hermes-host` (for agents)

The client core (`client/core-ts`) as the native apps run it: in Hermes, on the Rust shell (`client/shell`), behind one C
interface the UI links (`core_api.h`). It knows no UI: `pion/app` links it through
`pion/app/scripts/link-stillfail-ts.sh` (`STILLFAIL_CORE=ts`, the default), and `pion/client-core`'s `core_runtime`
answers the same header for `STILLFAIL_CORE=pion`.

## Its parts

- `core_api.h`: the one contract between a UI and a core (`mb_core_start`, `mb_core_send`, `mb_core_stop`, screen
  acks and media). A change to it changes every core that answers it (here, `pion/client-core/packages/core_abi`) and
  `pion/app/packages/stillfail_host_ts` in the same change.
- `apple_core.mm` (macOS, iOS), `win_core.c`, `linux_core.c`, `android_core.c`: each platform's core host over the
  engine, with `apple_collate.h` / `win_collate.h` (the system's collation, the core's `collate`), `core_client.h`
  and `listen_api.h`. `android_core.c` built `-DSTILLFAIL_CORE_DUAL` answers `core_api.h` as `hermes_mb_core_*` and
  exports no JNI natives of its own (`hermes_android_*`), beside the Pion core in one library.
- `engine/`: Hermes and the core's loop (`engine.h`), prebuilt for every target by `scripts/native.ts` part `engine`
  (its inputs: this directory). Any edit here, a comment too, changes the engine's key: run `prebuild.yml` for the
  branch before CI can fetch it.
- `core/`: the entry the core is bundled from (`hermes.ts`, `clock.ts`) and the programs that check or time it on a
  machine (`smoke.m`, `chatopen.m`, `wsswitch.m`, `*_test*.{m,c,js}`).

## Building and checking

- `pion/app/scripts/core.sh` bundles the core and compiles its bytecode (`hermes`, `hermes-kept`), builds the engine
  where no prebuilt one is used, and runs the programs in `core/` (`smoke`, `listen`, `exit`, `collate`, `chat-open`,
  `ws-switch`, `mermaid-smoke`, …); `pion/app/scripts/win.sh` runs Windows' (`collate`, `sealed`, `hello`,
  `engine-sync`), as `preview.yml`'s `windows` job does.
- No C++ exception leaves a core into C, Rust or the UI: every C entry and callback runs its body under `sf_guard`
  (`engine/fatal.h`), and a fatal said where memory ran out is `fatalNoThrow`'s fixed buffer, never a `std::string`
  built inside a `catch` (a second `std::bad_alloc` there is `std::terminate`, a crash with nothing reported).
- Nothing here is MoonBit or Pion: C, C++ and Objective-C on the system's headers, `core_api.h` and `engine.h`, and the
  headers the UI's native code shares (`pion/app/native`).
