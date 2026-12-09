#define _XOPEN_SOURCE 700
#include <errno.h>
#include <ftw.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static char directory[] = "/tmp/monoid-tui-core-test-XXXXXX";

const char *tui_test_data_dir(void) {
    return mkdtemp(directory);
}

static int remove_entry(const char *path, const struct stat *info, int type, struct FTW *tree) {
    (void)info;
    (void)type;
    (void)tree;
    return remove(path);
}

int64_t tui_test_remove_data_dir(void) {
    return nftw(directory, remove_entry, 8, FTW_DEPTH | FTW_PHYS);
}

int64_t tui_test_wait(int64_t fd, int64_t timeout) {
    struct pollfd item = {.fd = (int)fd, .events = POLLIN};
    int n;
    do {
        n = poll(&item, 1, (int)timeout);
    } while (n < 0 && errno == EINTR);
    return n == 1 && (item.revents & POLLIN);
}
