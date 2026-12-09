;; B of the ping-pong: g(n) = A.f(n), placed in A's table.
(module
  (import "a" "f" (func $f (param i32) (result i32)))
  (import "a" "tab" (table 1 funcref))
  (func $g (param i32) (result i32) (call $f (local.get 0)))
  (elem (i32.const 0) $g))
