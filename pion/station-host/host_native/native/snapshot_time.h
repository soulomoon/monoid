#ifndef HOST_SNAPSHOT_TIME_H
#define HOST_SNAPSHOT_TIME_H

#include <stdint.h>

// Sample before stat. Do not cache if the change time is missing or both
// stamps look second-granular. Otherwise both must be older than 20 ms.
static inline int host_snapshot_stable(int64_t now_sec, long now_ns,
                                      int64_t m_sec, long m_ns, int64_t c_sec, long c_ns) {
    if ((c_sec == 0 && c_ns == 0) || (m_ns == 0 && c_ns == 0)) return 0;
    if (c_ns < 0 || c_ns >= 1000000000L || m_ns < 0 || m_ns >= 1000000000L) return 0;
    now_ns -= 20000000L;
    if (now_ns < 0) {
        if (now_sec == INT64_MIN) return 0;
        now_sec--;
        now_ns += 1000000000L;
    }
    return (m_sec < now_sec || (m_sec == now_sec && m_ns < now_ns)) &&
           (c_sec < now_sec || (c_sec == now_sec && c_ns < now_ns));
}

// FILETIME counts 100 ns ticks. Split first to avoid overflowing nanoseconds.
static inline int host_snapshot_filetime_stable(uint64_t now, uint64_t m, uint64_t c) {
    const uint64_t second = 10000000;
    return host_snapshot_stable(now / second, (long)(now % second) * 100,
                                m / second, (long)(m % second) * 100,
                                c / second, (long)(c % second) * 100);
}

#endif
