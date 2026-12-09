;; Imports a function whose module name contains NUL.
(module (import "a\00b" "c" (func)))
