# Working in `pion/plugin_registry` (for agents)

Standalone pure-Pion workspace for a workspace's installed plugins: the registry model and its canonical text, the
owner approval (safe mode's Ed25519 signature) and the check before a module loads, and the four mesh requests
stations keep their registries level with. Clients and stations both link it; it does no I/O.

## Boundaries

- Reuse `pion/station/TOOLCHAIN` and `pion/station/scripts/ensure-pionc.sh`; never pin a second toolchain.
- Depend only on `pion/plugin_sdk/packages/plugin_proto`, `pion/base/packages/base_codec` and `pion-packages`'
  `crypto`. Manifest parsing, tiers, permissions, module audit and JSON limits are `plugin_proto`'s: call them,
  never copy a rule here. No platform, file, clock or network code: hosts bring their own (`host_plugins`).
- Nothing about plugins goes to `cloud/`: registries and modules travel between stations over the mesh only.

## Rules

- A registry has one text. `parse_registry` takes only `canonical_json`'s output, so a hash is of the bytes on disk
  and on the wire; never add a field without a schema bump, and never accept a second spelling.
- The registry holds only what the workspace decides. What one station sees of a plugin as it runs (traps, a
  quarantine) is `local.pion`'s, never synced and never an epoch: one station's environment must never switch a
  plugin off for the whole workspace or race a concurrent install.
- What an installed plugin may do is its manifest cut to its grants (`plugin_proto`'s `effective_manifest`, beside
  `grants_within`, so a client cuts by them without linking this package); a host checks effects against that alone.
- Copies settle by `(epoch, body_sha256)` alone; a lower epoch is a rollback and refused. Never decide by a clock.
- Signed payloads are NUL-separated fields under a tag (`INSTALL_TAG`, `REGISTRY_TAG`; as `host_mesh`'s
  `lock_crypto.pion` tags lock entries). Every field must stay NUL-free by construction; a new field is a new tag.
- In safe mode a copy is taken only under a current owner device's head signature (`verify_registry`), whose
  `signer_sub` must be the member the lock names for that key. An entry's own approval is checked as it loads
  (`entry_state`, `verify_install`), never as the copy syncs: an approval gone stale makes that entry
  `NeedsReapproval`, never stops the registry syncing; a registry whose own head the policy does not take runs nothing.
- An offered copy is weighed before any module is asked for, a pulled module checked against every entry naming it
  (`verify_blob_for`, never the approval) before it is kept, and the copy committed only by `commit_offer`. A copy
  synced from another station holds a module to its hash and size alone, so an entry this station cannot read (a
  newer manifest or import) never stops the plugins beside it syncing and is `Invalid` as it loads; one whose manifest
  names points this build does not know loads for the surfaces it knows, a newer host's grants of those points passed
  over and its tier said no lower than this build reads (`entry_static`); a member's own
  install (`strict`) is checked whole (`entry_module`: the manifest and `audit_wasm`). The same body under a head the policy takes replaces one it no longer takes. Pieces are exactly `MAX_CHUNK` but the last, `MAX_PIECES`
  at most. Every hash on the wire is checked as 64 lowercase hex before it names anything.

## Tests

- `debug_assert` is stripped by `pionc test --release`: tests assert with `ck`, which panics.
- `scripts/ci.sh` (what `.github/workflows/pion-plugin-registry.yml` runs) also runs `registry_e2e` on the real
  `sched_vn_affinity` example built by the pinned toolchain; its committed manifest must keep matching the build.
