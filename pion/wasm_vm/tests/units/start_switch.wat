;; A start function that traps once the host turns its switch on.
(module
  (import "host" "fail" (func $fail (result i32)))
  (func $s (if (call $fail) (then (unreachable))))
  (func (export "ok") (result i32) (i32.const 1))
  (start $s))
