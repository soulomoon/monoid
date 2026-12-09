;; A start function that never ends.
(module (func $s (loop $l (br $l))) (start $s))
