;; Calls a host function that tries to reset or release the instance mid-call.
(module
  (import "host" "poke" (func $poke))
  (func (export "run") (result i32) (call $poke) (i32.const 1)))
