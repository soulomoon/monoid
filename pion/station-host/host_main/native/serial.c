#ifdef _WIN32
int host_serial_open(const char *path) {
    (void)path;
    return -1;
}
#else
#define _POSIX_C_SOURCE 200809L
#include <fcntl.h>
#include <unistd.h>

int host_serial_open(const char *path) {
    int fd = open(path, O_RDWR | O_NOCTTY | O_NONBLOCK | O_CLOEXEC);
    if (fd >= 0 && !isatty(fd)) {
        close(fd);
        return -1;
    }
    return fd;
}
#endif
