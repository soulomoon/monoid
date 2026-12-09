;; Owns a table, puts its own function in slot 0 and exports both.
(module
  (func $a (result i32) (i32.const 1))
  (table (export "tab") 4 funcref)
  (elem (i32.const 0) $a))
