;; Exports a loop (n iterations) and a table holding it, for cross-instance calls.
(module
  (func $spin (export "spin") (param i32) (result i32)
    (local i32)
    (block $done
      (loop $l
        (br_if $done (i32.ge_u (local.get 1) (local.get 0)))
        (local.set 1 (i32.add (local.get 1) (i32.const 1)))
        (br $l)))
    (local.get 1))
  (table (export "tab") 1 funcref)
  (elem (i32.const 0) $spin))
