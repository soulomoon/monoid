/* What a test driver's run allocated from a moment on (`prof.reset`, `test/pc-scale-gate.test.mjs`): the profiling
 * runtime's own counters set back to none (`pion_prof_reset`, linked where `parity_cli` is built `--profile`), and
 * nothing in a build without it. */
__attribute__((weak)) void pion_prof_reset(void) {}
