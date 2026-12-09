#if defined(__linux__)
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif
#include <errno.h>
#include <unistd.h>
#endif

int hc_write_fd_errno(int fd, const char *buf, int len) {
#if defined(__linux__)
    ssize_t n = write(fd, buf, (size_t)len);
    if (n >= 0) return (int)n;
    return -errno;
#else
    (void)fd;
    (void)buf;
    (void)len;
    return -1;
#endif
}

int hc_errno_epipe(void) {
#if defined(__linux__)
    return EPIPE;
#else
    return 32;
#endif
}
