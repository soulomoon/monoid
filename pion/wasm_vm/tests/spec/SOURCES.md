# Spec-test sources

Bundles made by `tests/gen/wast2bundle.py` with `wasm-tools` 1.264.0 (`json-from-wast`):

| bundles | upstream | commit |
|---|---|---|
| every file not listed below | `WebAssembly/spec` `test/core` | tag `wg-1.0` |
| `i32`, `i64` | `WebAssembly/sign-extension-ops` `test/core` | `a09a028` |
| `conversions`, `f32`, `f64`, `float_exprs`, `float_misc`, `data`, `elem`, `linking`, `bulk`, `memory_copy`, `memory_fill`, `memory_init`, `table_copy`, `table_init` | `WebAssembly/bulk-memory-operations` `test/core` | `dcaa1b6` |

The bulk-memory versions replace the 1.0 ones where the proposal changed behaviour
(segments applied in order, out-of-bounds instantiation keeps earlier writes) or where
the 1.0 text (`assert_return_canonical_nan`, `(data 0 …)`) no longer parses; the
`trunc_sat` conversions come with them. Text-format-only commands (`module quote`,
text `assert_malformed`) are recorded as skipped: the VM reads binaries only.

Regenerate: `python3 tests/gen/wast2bundle.py <wasm-tools> tests/spec name=path.wast ...`.
