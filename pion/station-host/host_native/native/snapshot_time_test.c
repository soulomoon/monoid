#include "snapshot_time.h"
#include <assert.h>

int main(void) {
    // A 20 ms boundary that crosses a second. Either timestamp can rule out a hit.
    assert(host_snapshot_stable(11, 10000000, 10, 989999999, 10, 0));
    assert(host_snapshot_stable(11, 10000000, 10, 0, 10, 989999999));
    assert(!host_snapshot_stable(11, 10000000, 10, 990000000, 10, 1));
    assert(!host_snapshot_stable(11, 10000000, 10, 1, 10, 990000000));
    assert(!host_snapshot_stable(11, 10000000, 11, 9999999, 10, 1));
    assert(!host_snapshot_stable(11, 10000000, 10, 1, 12, 0));
    assert(!host_snapshot_stable(11, 10000000, 8, 0, 9, 0));
    assert(!host_snapshot_stable(11, 10000000, 8, 1, 0, 0));

    const uint64_t t = UINT64_C(134000000000000000);
    assert(host_snapshot_filetime_stable(t, t - 200001, t - 200001));
    assert(!host_snapshot_filetime_stable(t, t - 200000, t - 200001));
    assert(!host_snapshot_filetime_stable(t, t - 200001, t - 199999));
    assert(!host_snapshot_filetime_stable(t, t + 1, t - 200001));
    assert(!host_snapshot_filetime_stable(t, t - 10000000, t - 20000000));
    assert(!host_snapshot_filetime_stable(t, t - 200001, 0));
    return 0;
}
