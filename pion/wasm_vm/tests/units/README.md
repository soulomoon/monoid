# Unit fixtures

Small modules for `packages/wasm_vm/src/units_test.pion`. Each `.wasm` is its `.wat`
through `wasm-tools parse` (1.264.0): `for f in *.wat; do wasm-tools parse $f -o ${f%.wat}.wasm; done`.
