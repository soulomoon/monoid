;; A of a two-instance ping-pong: f(n) calls slot 0 of its exported table (B puts its
;; function there), which calls back A's f: every step crosses instances.
(module
  (type $t (func (param i32) (result i32)))
  (table (export "tab") 1 funcref)
  (func (export "f") (param i32) (result i32)
    (if (result i32) (i32.eqz (local.get 0))
      (then (i32.const 0))
      (else (i32.add (call_indirect (type $t) (i32.sub (local.get 0) (i32.const 1)) (i32.const 0)) (i32.const 1))))))
