;; i32.wrap_i64 of 2^32 is 0: both the constant and the register path must not branch.
(module
  (func (export "if_const") (result i32)
    (if (result i32) (i32.wrap_i64 (i64.const 4294967296)) (then (i32.const 1)) (else (i32.const 0))))
  (func (export "br_if_const") (result i32)
    (block (result i32) (drop (br_if 0 (i32.const 7) (i32.wrap_i64 (i64.const 4294967296)))) (i32.const 0)))
  (func (export "if_reg") (param i64) (result i32)
    (if (result i32) (i32.wrap_i64 (local.get 0)) (then (i32.const 1)) (else (i32.const 0))))
  (func (export "br_if_reg") (param i64) (result i32)
    (block (result i32) (drop (br_if 0 (i32.const 7) (i32.wrap_i64 (local.get 0)))) (i32.const 0)))
  (func (export "select_reg") (param i64) (result i32)
    (select (i32.const 1) (i32.const 0) (i32.wrap_i64 (local.get 0)))))
