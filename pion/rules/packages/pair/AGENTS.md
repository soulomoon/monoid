# Working on `pion/rules/packages/pair` (for agents)

- Pure Pion port of `client/core-ts/src/pair.ts` (new-device approval by code: CPace on ristretto255, RFC 9496, with RFC 9380 `expand_message_xmd` SHA-512 hashing to the group). `pair.ts` and `@noble/curves` are the source of truth for every byte: the `stillfail-pair/1` tags, the session hash, the secret's reduction of 64 random bytes mod ℓ, the transcript and both MACs. Never diverge from them.
- `src/field.pion` is `crypto-v0.4.1`'s private Ref10 field and scalar code, copied with only `pub` and `#verify` dropped (and `sc_reduce_64` wiping its scratch). Take it again from that tag rather than editing it.
- Anything that depends on the secret scalar or on the generator made from the code is branch-free (`fe_cmov` masks, a fixed 256-step ladder). Branch only on public bytes, such as a peer's share and its length.
- `parity_vectors_test.pion` is generated. Run `node pion/rules/packages/pair/gen-vectors.ts && pionc fmt pion/rules/packages/pair` after `pnpm install` in `client/core-ts`. `rfc9496_test.pion` holds RFC 9496 Appendix A whole. Tests fail with `panic`, so they hold under `pionc test --release` too.
