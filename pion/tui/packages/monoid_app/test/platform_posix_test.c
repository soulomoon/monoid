#define _POSIX_C_SOURCE 200809L
#include <assert.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int monoid_tui_file_create(const char *path, int length);
int monoid_tui_file_write(int fd, const char *bytes, int length);
int monoid_tui_file_finish(int fd, int keep);
int monoid_tui_open_link(const char *text, int length);

int main(void) {
    assert(setenv("SSH_CONNECTION", "10.0.0.1 50000 10.0.0.2 22", 1) == 0);
    assert(setenv("DISPLAY", ":0", 1) == 0);
    const char *url = "https://example.com/auth";
    assert(monoid_tui_open_link(url, (int)strlen(url)) == -2);
    assert(unsetenv("SSH_CONNECTION") == 0);
    assert(unsetenv("SSH_TTY") == 0);
    assert(unsetenv("SSH_CLIENT") == 0);
    assert(unsetenv("DISPLAY") == 0);
    assert(unsetenv("WAYLAND_DISPLAY") == 0);
#ifndef __APPLE__
    assert(monoid_tui_open_link(url, (int)strlen(url)) == -1);
#endif

    char path[] = "/tmp/monoid-tui-download.XXXXXX";
    int seed = mkstemp(path);
    assert(seed >= 0);
    assert(close(seed) == 0);
    int n = (int)strlen(path);
    assert(monoid_tui_file_create(path, n) == -1);
    assert(unlink(path) == 0);

    int active = monoid_tui_file_create(path, n);
    assert(active >= 0);
    assert(monoid_tui_file_create(path, n) == -2);
    assert(monoid_tui_file_write(active, "part", 4) == 0);
    assert(monoid_tui_file_finish(active, 0) == 0);
    assert(access(path, F_OK) != 0);

    int next = monoid_tui_file_create(path, n);
    assert(next >= 0);
    assert(monoid_tui_file_finish(next, 1) == 0);
    assert(access(path, F_OK) == 0);
    assert(unlink(path) == 0);
    return 0;
}
