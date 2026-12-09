#if defined(__linux__)
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif
#include <errno.h>
#include <signal.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

int hc_has_linux_uinput(void) {
#if defined(__linux__)
    return access("/dev/uinput", W_OK) == 0;
#else
    return 0;
#endif
}

int hc_is_executable(const char *path) {
#if defined(__linux__)
    struct stat st;
    if (!path || path[0] == '\0') return 0;
    if (access(path, X_OK) != 0) return 0;
    if (stat(path, &st) != 0) return 0;
    return S_ISREG(st.st_mode) ? 1 : 0;
#else
    (void)path;
    return 0;
#endif
}

int hc_pgrp_gone(int pgid) {
#if defined(__linux__)
    if (pgid <= 1) return 1;
    return (kill(-(pid_t)pgid, 0) != 0 && errno == ESRCH) ? 1 : 0;
#else
    (void)pgid;
    return 1;
#endif
}
