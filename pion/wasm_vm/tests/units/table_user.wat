;; Imports the table, puts its own function in slot 1, calls any slot.
(module
  (import "owner" "tab" (table 4 funcref))
  (type $t (func (result i32)))
  (func $b (result i32) (i32.const 2))
  (elem (i32.const 1) $b)
  (func (export "call") (param i32) (result i32) (call_indirect (type $t) (local.get 0))))
