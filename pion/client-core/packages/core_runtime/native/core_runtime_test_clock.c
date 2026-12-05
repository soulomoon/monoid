#include <stdint.h>

// The synchronous shell pump reads a monotonic clock for its bounded wait.
int64_t bsh_now(void) {
    static int64_t tick;
    return ++tick;
}

// The Pion test executable uses a stood-in Shell with no native handle.
void bsh_stop(void) {}
