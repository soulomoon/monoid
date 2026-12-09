// Pion initializes core_runtime before the host starts it.
#define PION_CORE_IN_PION_APP 1
#include "../../../../client-core/packages/core_runtime/native/core_runtime_bridge.c"

#ifdef __APPLE__
// The TUI has no host performance recorder. Supply the hooks the shared bridge uses on macOS.
int mb_perf_on(void) { return 0; }
void mb_perf_note(const char *text) { (void)text; }
#endif
