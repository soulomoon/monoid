# Working in `pion/plugin_sdk` (for agents)

Standalone pure-Pion workspace for the `monoid-plugin-v1` plugin protocol: the shared protocol and
policy core, the guest SDK, the deterministic test host, the `monoid-plugin` CLI and example plugins.

## Boundaries

- Reuse `pion/station/TOOLCHAIN` and `pion/station/scripts/ensure-pionc.sh`; never pin a second toolchain.
- Depend on no other part of the repository (`pion/app`, `pion/station`, `pion/client-core`, `cloud/`, any Wasm engine). Hosts depend on
  this workspace, not the other way round.
- No Node, no JIT, no C: every package is pure Pion. Plugins are written in Pion and built with
  `pionc build --release --target wasm32 --wasm-plugin`.

## Guest code (`packages/plugin_proto`, `packages/plugin_sdk`, `examples/`)

- Anything a guest can reach must compile to a module with zero `pion_rt.*` imports. Never use `Double`/`Float`
  formatting or parsing there (it imports `pion_rt.pion_double_to_str`), nor std/json or base_codec's `Json`, which
  carry `Double`; `plugin_proto`'s float-free `Json` is the one to use.
- Pion's `Ptr` is 64-bit even on wasm32. Exports and `#wasm_import` declarations take and return addresses as `Int`
  (Wasm i32) and convert with the SDK's `ptr_at` / `addr_of`, or the canonical signatures break.
- Host functions are `#wasm_import("monoid", …)` and must match `plugin_proto`'s `HOST_IMPORTS` exactly. Network,
  timers, connect messages, schedule signals and UI are effects, never imports.
- Handlers take the clock from `Ctx.now_ms`, never from `host_now_ms`: native tests cannot link the imports, and
  schedule hooks get no clock at all.
- What `parse_json_memo` hands out is shared with later parses: the SDK gives plugin code only strings and numbers
  read from it or a `json_copy`, never the value itself (copying every hit costs more than parsing again).

## Policy

- Validation fails closed: unknown manifest keys, ambiguous URLs, unreadable addresses and malformed modules are
  refusals, never normalised into something else. Report every manifest problem, not only the first. The one
  exception is an extension point this build does not know (a `contributes` key, a view's slot, a hook's event, a
  provider's kind, each spelled as a name): kept by name in `unknown_points` and nothing else of it read, so it asks
  for and is granted nothing (`grants_within` passes a newer host's grants of it over; every host reads grants through
  `granted_keys`, so no such grant passes for a key this build composes) and runs nowhere, while the surfaces beside it run;
  every host says each as `api_unsupported_point`, and `monoid-plugin verify` refuses only a package none of whose
  surfaces would run, warning of the rest, as a station runs it.
- Each extension point has its own API version (`surface_api.pion`, the one table of what a host speaks): Ga
  `v<major>.<minor>` (a minor only adds), `v<major>alpha<n>`/`beta<n>` taken exactly and only with experiments allowed.
  `parse_manifest` reads `apiVersions` for its shape alone, never against a host (a newer version or point never stops a
  registry syncing the plugins beside it); whatever runs or verifies a surface refuses it through `check_surface_api`
  (schedule hooks through `sched_protocol_refusal`), for that surface alone, never a check of its own. A manifest naming
  no version is its point's first (`api_default_of`, frozen apart from what hosts speak). Changing a point's wire
  changes its version and `surface_api_test.pion`'s frozen table in the same change; a host speaks an old major beside
  a new one until no plugin needs it. A point no host of this build runs speaks nothing (`UnsupportedPoint`).
- Each operation's top-level request and answer keys, op ids and every effect's wire are `wire.pion`'s one table,
  frozen by `wire_contract_test.pion`: a key renamed or taken away is a new version of its point. The op that begins a
  surface's work tells it `hostApi` and `capabilities` (`handshake_fields`), fields a plugin built before ignores.
- `surface_api.pion` and `wire.pion` sort after `json.pion` on purpose: a guest's string literals are laid out by file, so code added
  in a file before it moves every example module's hash.
- A change to what a host enforces lands in `plugin_proto` (`net_policy`, `effect_policy`, `wasm_audit`) with
  adversarial tests, and the harness enforces it through the same functions; never a second copy of a rule.
- A host hands a plugin nothing that `echoes_secret` (results through `withhold_secret_echoes`, every request text
  at the last gate), and parses what a plugin hands it with `parse_json_limited`; guests use `parse_json`.
- A host serving a `monoid` import calls `import_allowed_in` with the class of the op being served: the static audit
  can refuse impure imports only for plugins that schedule and do nothing else.

## Tests and examples

- `debug_assert` is stripped by `pionc test --release`: tests assert with a local `ck` that panics.
- Example plugins are reproducible: their committed `manifest.json` carries the SHA-256 of the module built by the
  pinned toolchain and the pinned `wasm-opt` (`scripts/wasm-opt.sh`; pionc otherwise takes any it finds, or none). After changing the
  SDK, `plugin_proto`'s guest code (`json.pion` included), an example or the toolchain pin, run
  `scripts/examples.sh --stamp <out>`, commit the manifests and copy `<out>/sched_vn_affinity.wasm` over
  `pion/sched/packages/sched_plugin/testdata/sched_vn_affinity.wasm` and `<out>/tool_linear_demo.wasm` and
  `<out>/kv_counter.wasm`, `<out>/hook_audit.wasm`, `<out>/connect_echo_demo.wasm`, `<out>/provider_cred_demo.wasm`, `<out>/provider_stt_stream_demo.wasm` and `<out>/provider_stt_batch_demo.wasm` into `pion/station-host/host_plugins/testdata/` (the hosts' fixtures, held to the manifests'
  hashes), and write the app's copy of `view_counter_demo` again (`scripts/check-app-fixture.py <out> --write`; `ci.sh` checks it). Each example's test keeps a copy of its manifest; change both together (the copy keeps a zero hash).
- Bytes on the wire (a `base64` HTTP body, a `binary` WebSocket message, a speech-to-text session's audio) are
  `wire_b64.pion`'s one strict spelling; a host checks them with `check_effect` before it decodes anything, and holds
  the decoded bytes, never their spelling, to `MAX_HTTP_BODY` / `MAX_WS_PAYLOAD`.
- The loopback is out of every plugin's reach on a station (`NetOpts::station()`, whatever a manifest says); only an
  app running a speech-to-text provider for its own person passes `NetOpts::local` with the ports that person named,
  and a name resolving to the loopback stays refused there too (`check_resolved_for`).
- A view's tree (`UiSetTree`) is an `.mbui` widget's `root` (the app draws it with the mini-programs' renderer), and a
  view keeps nothing of its own between calls: the host hands its whole state with `OP_UI_INIT` and every `OP_UI_EVENT`
  (`event.state`), and may begin its instance again between them.

## Verification

- `bash pion/plugin_sdk/scripts/ci.sh [<out>]` (what `.github/workflows/pion-plugin-sdk.yml` runs)
- `pionc test --release --filter <case> pion/plugin_sdk`
