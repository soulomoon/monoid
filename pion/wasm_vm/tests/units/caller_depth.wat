;; Calls the callee's recursion (an import) n deep.
(module
  (import "callee" "d" (func $d (param i32) (result i32)))
  (func (export "via") (param i32) (result i32) (call $d (local.get 0))))
