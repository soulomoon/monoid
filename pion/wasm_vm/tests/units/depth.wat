;; Recursion n deep.
(module
  (func $d (export "d") (param i32) (result i32)
    (if (result i32) (i32.eqz (local.get 0))
      (then (i32.const 0))
      (else (i32.add (call $d (i32.sub (local.get 0) (i32.const 1))) (i32.const 1))))))
