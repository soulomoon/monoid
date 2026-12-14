# Working in `pion/tools/codecgen` (for agents)

Deterministic pure-Pion JSON codec generator driven by `pionc query defs --json` over `base_codec::Json`.

## Packages

- `packages/codecgen`: CLI (`generate` / `check`) parsing `pionc query defs --json` + source `// @json(...)` annotations (`rename_all`, `rename`, `omit_none`, `tag`, `content`) and emitting `pionc fmt`-clean `*_codec_gen.pion` files with `to_json_value`, `to_json`, `from_json_value`, and `from_json` (field-path-annotated validation errors, sorted map keys, lossless `Int64`/`UInt64` numeric repr).
- `packages/codecgen_rt`: the helpers every generated file calls (kind checks with field paths, lossless `Int64`/`UInt64`, sorted map keys); a package with generated codecs depends on it. Change a helper here, never by emitting a copy into generated files.
- `packages/station_proto_sample`: End-to-end sample schema (`Overview`, `SessionSummary`, `ArchivePolicy`, `VaultUse`, `ShareGrant`, `ErrorPayload`, `EventEnvelope`, `EventPayload`, `WireNotice`, `SessionStatus`, `ShareScope`) with generated `packages/station_proto_sample/src/schema_codec_gen.pion` and roundtrip/validation tests.

## Verification

- `PIONC=$(sh pion/station/scripts/ensure-pionc.sh --print-path)`
- `PIONC="$PIONC" "$PIONC" run -p codecgen pion/tools/codecgen -- check --pkg pion/tools/codecgen/packages/station_proto_sample --out pion/tools/codecgen/packages/station_proto_sample/src/schema_codec_gen.pion`
- `"$PIONC" fmt --check pion/tools/codecgen`
- `"$PIONC" check --json pion/tools/codecgen`
- `"$PIONC" test --json pion/tools/codecgen`
