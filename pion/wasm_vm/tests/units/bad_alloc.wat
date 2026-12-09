;; Exports the plugin allocator names with the wrong types.
(module
  (memory (export "memory") 1)
  (func (export "pion_plugin_alloc") (param i64) (result i64) (local.get 0))
  (func (export "pion_plugin_free") (param i32) (result i32) (local.get 0))
  (global (export "g32") i32 (i32.const -1))
  (global (export "f32") f32 (f32.const -1)))
