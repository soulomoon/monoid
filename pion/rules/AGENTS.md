# Working on pion/rules (for agents)

- Keep the lock and vault rules pure. Native and wasm32 use the same Pion packages without `World`.
  The pairing code follows `client/core-ts/src/pair.ts` and uses the crypto dependency pinned in `pion.lock`.
- `packages/usage_summary` shares the pure usage rollup between Station and Client Core. Pass calendar functions in from the caller.
- Rebuild and commit the Wasm module and its runtime with `bash pion/rules/build.sh` when the rules change.
  Node preloads the compiled module at startup through `shared/rules-runtime.ts`. Workers pass a compiled module to
  `initWasm`. Keep file access and random calls out of Worker module evaluation. Instantiate only on first use.
- `wasm_entry`'s `rules_sha256_hex_into` writes directly into the freshly allocated, unshared linear-memory buffer of `Bytes::new(64).to_string()`; never pass a shared or immortal `String` to it.
- String ordering in `roster`, `chain`, and `supersedes` matches MoonBit's `String::compare` (UTF-16 length first, then UTF-16 code units); canonical JSON key ordering matches JS `Array.prototype.sort()` (lexicographical UTF-16 code units). Lone surrogates are preserved via WTF-8 in `form::Json`.
- Run `sh pion/rules/scripts/prove-lean.sh` from the repository root on x86-64 Linux with Bash, Python 3, Git,
  curl, GNU coreutils, tar, zstd and a C toolchain. It uses the station's pinned Pion compiler. To prepare just
  the upstream Lean dependencies, run `bash pion/rules/scripts/prepare-lean.sh`. Keep the same absolute
  `RULES_LEAN_CACHE` for both commands. The default is `.deps` under `proofs/`. The Lean toolchain, Lake manifest
  and preparation script determine the cache key. Keep local proofs and extracted modules out of this cache.
  To use Lake directly from `proofs/`, create `.deps/aeneas` as a link to the pinned Aeneas checkout's `backends/lean`.
  Use the revision in `scripts/prepare-lean.sh`. The proof script runs Lean directly and creates no such link.
- Extract the current `#verify` definitions in fork, history, role and the client Views package into a fresh
  directory on every run. Keep the workflow paths in sync with the verified Views sources. List each public
  rule theorem exactly once in `proofs/RulesProofs/CheckAxioms.lean`. Check Lean's report against that list.
  Allow only `propext`, `Classical.choice` and `Quot.sound`. Forbid `sorry`, `admit`, `axiom`, `bv_decide` and
  `native_decide`. Compare the named cases in `proofs/Eval.lean` with native Pion output byte for byte.
- Keep the negative checks in `scripts/planted.py` tied to the theorem they test. Change one Pion expression
  in a copy and extract it again, or remove one fork premise and replay the theorem. Require the expected
  first diagnostic within that theorem. Broken imports, syntax errors and timeouts must fail the check.
- No package calls `debug_assert`, which `pionc test --release` leaves out whole (`pion/client-core/scripts/check-structure.mjs` refuses it here too): tests check with a `panic` of the file's own (`<package>_must`), and `pion-ui.yml` runs them as `--release` builds alone.

- While the web's TypeScript reference uses `client/core-ts/src/rules-frozen.js`, keep all rule results identical.
  `pion/rules/test/paired.mjs` freezes rule semantics against `client/core-ts/src/rules-frozen.js` until Phase 2B deletes `client/core-ts/`.
  Compare every export and every fork world with that client as well as the independent TypeScript models.
  Keep the frozen JS comparison in tests only. Run the parity and handle GC suites together.
- Unlike `rules-frozen.js`, the Wasm runtime refuses any entry, body or record nested past 128 levels with
  `nesting too deep`, so hostile input cannot exhaust the Wasm stack. Count from the value itself, never the
  transport arrays around it, so every export accepts the same entries; Wasm's own 160 is only a stack guard.
- Cloud releases every temporary workspace lock state synchronously. Never release a state still used by a station.
  Only malformed stored JSON or an explicit rule error can invalidate a kept suffix. Propagate runtime failures.

## Wire format and trust

- Keep the rules in sync with the independent station models in `station/test/rules-fork-check.ts`.
  Update the Tamarin models in `protocol/` when signed messages change. Run `sh pion/rules/protocol/check.sh`,
  including the planted negative cases. Treat the cloud and other stations as untrusted.
- Hash the UTF-8 text `stillfail-lock/1` plus LF and canonical JSON of at, body, kind, prev, seq, v, ws.
  Exclude signatures and extra fields. Sign the domain tag, NUL and raw SHA-256 digest. Keep tags distinct
  (`stillfail-lock/1 sig`, `stillfail-lock-bind/1`, `stillfail-vault*/1`, `stillfail-rig-*/1`).
  Domain-separate every station signature from reset receipts (`stillfail-lock-reset-v1:<ws>:<station>:<genesis>:<at>`).
  Keep workspace statement bodies in the workspace. Personal logs contain only their commitments `ws {t,h}`.
- Choose forks by greater weight, then removal, then smaller signer tie (hash of parent, NUL, signer key),
  then smaller entry hash. Check every signature. Never let arrival order decide.
- A device's presence-protected key signs its personal log. Its current `sign_key` signs workspace records.
  Keep older signers for historical verification. Never substitute the personal key. Isolate collisions between
  members in `extra_devices`. Check every matching (sub, id) for admission, certificates, vaults and items.
- A linear chain follows each bound personal log. If missing, report its genesis in `needs` and grant that member
  no devices. Rebinding requires an app signer still live on the old log at replay or a valid recovery succession.
  Keep web removals effective across workspaces. Require all stations to support settings before writing them.
  Respect the build floors in `shared/moved-from.ts`.

## Handover and recovery

- D6 uses `state4_moved` and `roster_moved`. Carry chain facts the logs have yet to supply. A removal cancels
  the carried admit even without naming it. Readmission to the same log restores its carried facts.
- For a member with no binding, verify `bind` with their own carried app signer over the workspace, member,
  personal genesis and moved hash. A real admit takes precedence. A binding attacks another if it removed its signer.
  Use the grounded extension. Among accepted bindings choose the smallest signer key, then the smallest entry hash.
  Drop devices removed by any binding that is not out. Mutual removals leave the member unbound until readmitted.
- D7 (`rootOut`) treats the root person's membership as the implicit admit `~root`. Only an effective owner removal
  naming the root genesis cancels it. An undecided cycle cancels nothing. Require every station to serve `rootout`.
  The root log retains authority. Once out, carry nothing for its person. Real admits then bind them like any member.
  Follow the bound person's latest effective open, off and settings, falling back to the root log.
- The per-workspace tag is SHA-256 of `stillfail-person-recovery-ws/1:<sub>:<ws>`. Pin one immutable recovery key
  per tag (64 tags maximum). Verify `stillfail-person-recovery-pub/1` over canonical `{v:1,sub,t,genesis,pub}`.
  Both logs must pin the same key. Check `stillfail-person-succeed/1` over `{v:1,sub,t,root,genesis}`
  for the old root and new genesis. A key on the new log alone proves nothing about the old one.
- Gate genesis recovery and terminal `chain.retire` on `person-retire`. Device retirement requires one device
  and has weight zero. Only the immutable genesis key (`stillfail-person-recovery-genesis/1`) authorizes recovery
  retirement. It dominates the whole DAG. Prefer greatest seq then smallest hash. Preserve revocations exactly.
  Retired logs grant no devices. Preserve historical device rebinds and respect the signed recovery successor.

- Run fast checks after any edit:
  - `pionc fmt --check pion/rules`
  - `pionc check --json pion/rules`
  - `pionc test --json pion/rules`
  - `sh pion/rules/scripts/prove-lean.sh`
  - `bash pion/rules/build.sh`
  - `node --test pion/rules/test/parity.test.mjs pion/rules/test/handle-gc.test.mjs`
