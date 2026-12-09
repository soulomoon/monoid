;; Pending lazy reads of a local keep the value they read when the local is set.
(module
  (func (export "two_reads") (param i32) (result i32)
    ;; x + x read before x := 5, then + x: 2x + 5
    (local.get 0) (local.get 0)
    (local.set 0 (i32.const 5))
    (i32.add) (local.get 0) (i32.add))
  (func (export "dropped") (param i32) (result i32)
    ;; a dropped read leaves nothing pending; the next set needs no flush: x + 2
    (local.get 0) (drop)
    (local.get 0)
    (local.set 0 (i32.const 2))
    (local.get 0) (i32.add))
  (func (export "sext") (param i32) (result i64)
    ;; extend_i32_s of x read before x := -1: x - 1
    (i64.extend_i32_s (local.get 0))
    (local.set 0 (i32.const -1))
    (i64.add (i64.extend_i32_s (local.get 0)))))
