;; i64.add in unreachable code with 0, 1 and 2 operands left on the stack.
(module
  (func (export "zero") (result i64) (unreachable) (i64.add))
  (func (export "one") (result i64) (unreachable) (i64.const 1) (i64.add))
  (func (export "two") (result i64) (unreachable) (i64.const 1) (i64.const 2) (i64.add))
  (func (export "sext") (result i64) (unreachable) (i32.const 1) (i64.extend_i32_s) (i64.add)))
