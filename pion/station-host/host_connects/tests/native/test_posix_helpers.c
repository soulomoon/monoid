#if defined(__linux__)
#ifndef _POSIX_C_SOURCE
#define _POSIX_C_SOURCE 200809L
#endif
#include <errno.h>
#include <fcntl.h>
#include <unistd.h>
#endif
#include <stdlib.h>

void hc_disable_adb_if_unset(void) {
    const char *cur = getenv("STILLFAIL_ADB");
    if (cur != NULL && cur[0] != '\0') return;
#if defined(_WIN32)
    _putenv_s("STILLFAIL_ADB", "C:\\nonexistent-stillfail-adb.exe");
#else
    setenv("STILLFAIL_ADB", "/nonexistent-stillfail-adb", 1);
#endif
}

int hc_open_wronly_retry(const char *path) {
#if defined(__linux__)
    int fd;
    do {
        fd = open(path, O_WRONLY);
    } while (fd < 0 && errno == EINTR);
    if (fd >= 0) return fd;
    return -errno;
#else
    (void)path;
    return -1;
#endif
}

int hc_signal_fifo(const char *path, const char *buf, int len) {
#if defined(__linux__)
    int fd = hc_open_wronly_retry(path);
    if (fd < 0) return fd;
    int off = 0;
    while (off < len) {
        ssize_t n;
        do {
            n = write(fd, buf + off, (size_t)(len - off));
        } while (n < 0 && errno == EINTR);
        if (n < 0) {
            int err = errno;
            close(fd);
            return -err;
        }
        off += (int)n;
    }
    int crc = close(fd);
    if (crc < 0 && errno != EINTR) return -errno;
    return 0;
#else
    (void)path;
    (void)buf;
    (void)len;
    return -1;
#endif
}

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
