;; Work whose cost does not show in the instruction count.
(module
  (memory 256)
  (func (export "grow_loop") (result i32)
    (local i32)
    (loop $l
      (if (i32.ne (memory.grow (i32.const 1)) (i32.const -1))
        (then (local.set 0 (i32.add (local.get 0) (i32.const 1))) (br $l))))
    (local.get 0))
  (func (export "fill") (param i32) (memory.fill (i32.const 0) (i32.const 255) (local.get 0)))
  (func (export "copy") (param i32) (memory.copy (i32.const 0) (i32.const 1) (local.get 0)))
  (func (export "byte") (param i32) (result i32) (i32.load8_u (local.get 0))))
