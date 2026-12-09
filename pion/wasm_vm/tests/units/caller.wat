;; Calls the callee's loop directly (import) and through its table.
(module
  (import "callee" "spin" (func $spin (param i32) (result i32)))
  (import "callee" "tab" (table 1 funcref))
  (type $t (func (param i32) (result i32)))
  (func (export "direct") (param i32) (result i32) (call $spin (local.get 0)))
  (func (export "indirect") (param i32) (result i32) (call_indirect (type $t) (local.get 0) (i32.const 0))))
