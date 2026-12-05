# Working in `pion/client-core/packages/passwords` (for agents)

`passwords_core`: a third-party password manager's cryptography and protocol as pure steps, 1:1 with
`client/core-ts/src/passwords/` (`bitwarden-crypto.ts`, `bitwarden.ts`, `crypto.ts`, `site-match.ts`, `totp.ts`,
`provider.ts`), its calls and topic made of them by `sync`'s `cc_passwords.pion`. No IO, no clock, no state but the Public Suffix List read once; it builds for `wasm32`. The host's fetch
sits between a `*_request` and its `*_answer`.

- Every refusal is the TypeScript core's (its `CoreError` code and words, or its thrown message), so a page shows the
  same either way. `pion/client-core/scripts/gen-passwords-parity.mjs` writes `src/passwords_parity_data_test.pion` from the live
  TypeScript core (it needs `client/core-ts`'s `node_modules` and the Node of `.node-version`, whose ICU's case tables
  it writes down); rerun it after either side changes (`--check` says whether it is current). Never edit that file.
- An EncString's MAC is checked in constant time before anything of it is decrypted; its padding after, in constant
  time over the last block, one refusal for every way it is wrong. AES is `crypto-v0.4.1`'s bitsliced one (no table
  indexed by a secret), copied into `aes_cbc.pion` because that package keeps it private; take it from there once a
  `crypto` tag exposes it.
- Every key derived on the way (a PIN's master key, a stretched key, a seal's shared secret and key, Argon2's memory) is
  wiped once done with; what a caller hands in or gets back is the caller's to wipe. A host's PBKDF2 or Argon2id is
  handed copies of the password and salt, and what it hands back (its own buffer or one of those copies) is wiped once
  its key is copied (`runner_copy`), so no host can keep a key or wipe the caller's own salt.
- Argon2id never allocates past `ARGON2_MOST_KIB` (Bitwarden's 1,024 MiB); the KDF's own bounds (`kdf_ok`) are checked
  before any derivation.
- `site_match.pion` runs no expression a server gives (Regular expression URIs are skipped, as the TypeScript core skips
  them) and reads every input in linear time. `psl_data.pion` holds the Public Suffix List data
  (`tldts@7.5.4`'s list) as it is: refresh both together.
- Letters' case is folded as V8's `toLowerCase` folds it, by `vault_core`'s `js_lower` (never a copy of its own).
- A server's JSON is refused past `JSON_DEPTH_MOST` levels of nesting, looked at in one pass before `base_codec` parses
  it (its parser recurses).
- Verify with `pionc test pion/client-core/packages/passwords` (and `--release`) and
  `pionc build --target wasm32 pion/client-core/packages/passwords`.
