#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include <stddef.h>
#include <stdint.h>
#include <string.h>

int hc_lan_interface(const char *name) {
    if (!name || !name[0]) return 0;
    const char *excluded[] = {
        "bridge", "utun", "vmnet", "vboxnet", "docker", "veth", "br-", "llw", "awdl", "anpi", "gif", "stf", "lo",
    };
    for (size_t i = 0; i < sizeof(excluded) / sizeof(*excluded); ++i) {
        if (strncmp(name, excluded[i], strlen(excluded[i])) == 0) return 0;
    }
    return !(name[0] == 'a' && name[1] == 'p' && name[2] >= '0' && name[2] <= '9');
}

/* Returns host-order IPv4 neighbour for an active private LAN interface, or 0 if skipped. */
int64_t hc_lan_neighbour(int64_t ip_in, int64_t mask_in, const char *name, int is_loopback, int is_active) {
    uint32_t ip = (uint32_t)(ip_in & 0xFFFFFFFFLL);
    uint32_t mask = (uint32_t)(mask_in & 0xFFFFFFFFLL);
    if (!is_active || is_loopback || !mask || !hc_lan_interface(name)) return 0;
    if ((ip >> 24) != 10 && (ip >> 20) != 0xac1 && (ip >> 16) != 0xc0a8) return 0;
    uint32_t neighbour = (ip & mask) + 1;
    if (neighbour == ip) ++neighbour;
    return (int64_t)neighbour;
}

/* Classifies UDP discard-port probe counts into granted (1), denied (-1), or unknown (0). */
int hc_lan_classify(int seen, int denied, int allowed) {
    if (allowed) return 1;
    return seen != 0 && seen == denied ? -1 : 0;
}

#ifdef __APPLE__
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

int hc_helper_dial(const char *path) {
    struct sockaddr_un address = {0};
    size_t length = strlen(path);
    if (!length || length >= sizeof(address.sun_path)) return -1;
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    int yes = 1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0 || fcntl(fd, F_SETFL, O_NONBLOCK) < 0 ||
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes)) < 0) {
        close(fd);
        return -1;
    }
    address.sun_len = (unsigned char)(offsetof(struct sockaddr_un, sun_path) + length + 1);
    address.sun_family = AF_UNIX;
    memcpy(address.sun_path, path, length + 1);
    if (connect(fd, (struct sockaddr *)&address, address.sun_len) != 0) {
        close(fd);
        return -1;
    }
    uid_t uid;
    gid_t gid;
    if (getpeereid(fd, &uid, &gid) != 0 || uid != geteuid()) {
        close(fd);
        return -1;
    }
    return fd;
}

/* A successful UDP send means at least one directly connected LAN is allowed. */
int hc_helper_lan(void) {
    struct ifaddrs *first = NULL;
    if (getifaddrs(&first) != 0) return 0;
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) { freeifaddrs(first); return 0; }
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0 || fcntl(fd, F_SETFL, O_NONBLOCK) < 0) {
        close(fd);
        freeifaddrs(first);
        return 0;
    }
    int seen = 0, denied = 0, allowed = 0;
    for (struct ifaddrs *item = first; item; item = item->ifa_next) {
        if (!item->ifa_addr || !item->ifa_netmask || item->ifa_addr->sa_family != AF_INET) continue;
        uint32_t ip = ntohl(((struct sockaddr_in *)item->ifa_addr)->sin_addr.s_addr);
        uint32_t mask = ntohl(((struct sockaddr_in *)item->ifa_netmask)->sin_addr.s_addr);
        int active = (item->ifa_flags & (IFF_UP | IFF_RUNNING)) == (IFF_UP | IFF_RUNNING);
        uint32_t neighbour = (uint32_t)hc_lan_neighbour((int64_t)ip, (int64_t)mask, item->ifa_name, (item->ifa_flags & IFF_LOOPBACK) != 0, active);
        if (!neighbour) continue;
        struct sockaddr_in destination = {0};
        destination.sin_len = sizeof(destination);
        destination.sin_family = AF_INET;
        destination.sin_port = htons(9);
        destination.sin_addr.s_addr = htonl(neighbour);
        char byte = 0;
        ++seen;
        if (sendto(fd, &byte, 1, 0, (struct sockaddr *)&destination, sizeof(destination)) == 1) {
            allowed = 1;
            break;
        }
        if (errno == EHOSTUNREACH) ++denied;
    }
    close(fd);
    freeifaddrs(first);
    return hc_lan_classify(seen, denied, allowed);
}
#elif defined(__linux__)
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

int hc_helper_dial(const char *path) {
    struct sockaddr_un address = {0};
    size_t length = strlen(path);
    if (!length || length >= sizeof(address.sun_path)) return -1;
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -1;
    address.sun_family = AF_UNIX;
    memcpy(address.sun_path, path, length + 1);
    socklen_t addrlen = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + length + 1);
    if (connect(fd, (struct sockaddr *)&address, addrlen) != 0 && errno != EINPROGRESS) {
        close(fd);
        return -1;
    }
    struct ucred cred = {0};
    socklen_t cred_len = sizeof(cred);
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &cred_len) != 0 || cred.uid != geteuid()) {
        close(fd);
        return -1;
    }
    return fd;
}

int hc_helper_lan(void) { return 0; }
#else
int hc_helper_dial(const char *path) { (void)path; return -1; }
int hc_helper_lan(void) { return 0; }
#endif

#ifndef _WIN32
#include <limits.h>
#include <poll.h>
#include <sys/stat.h>

int hc_helper_copy_symlink(const char *src, const char *dst) {
    char target[PATH_MAX];
    ssize_t n = readlink(src, target, sizeof(target) - 1);
    if (n < 0) return -1;
    target[n] = '\0';
    return symlink(target, dst) == 0 ? 0 : -1;
}

int hc_helper_symlink(const char *target, const char *link_path) {
    return symlink(target, link_path) == 0 ? 0 : -1;
}

int hc_helper_file_mode(const char *path) {
    struct stat st;
    if (lstat(path, &st) != 0) return -1;
    return (int)(st.st_mode & 0777);
}

#include <dirent.h>
#include <poll.h>
#include <signal.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <time.h>

static int64_t hc_mono_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
}

static const char *hc_errno_state(int err) {
    if (err == ENOENT || err == ENOTDIR) return "gone";
    if (err == EPERM || err == EACCES) return "denied";
    return "error";
}

static void hc_write_all_fd(int fd, const char *s, size_t n) {
    size_t off = 0;
    while (off < n) {
        ssize_t w = write(fd, s + off, n - off);
        if (w <= 0) break;
        off += (size_t)w;
    }
}

static int hc_wait_probe_pipe(pid_t pid, int rfd, int64_t timeout_ms, char *out, int out_cap) {
    int64_t deadline = hc_mono_ms() + (timeout_ms > 0 ? timeout_ms : 1);
    int total = 0;
    int flags = fcntl(rfd, F_GETFL, 0);
    if (flags >= 0) fcntl(rfd, F_SETFL, flags | O_NONBLOCK);
    for (;;) {
        int64_t rem = deadline - hc_mono_ms();
        if (rem <= 0) {
            kill(-pid, SIGKILL);
            kill(pid, SIGKILL);
            close(rfd);
            int st = 0;
            while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
            return -2; // timeout
        }
        struct pollfd pfd;
        pfd.fd = rfd;
        pfd.events = POLLIN;
        pfd.revents = 0;
        int pr = poll(&pfd, 1, rem > 60000 ? 60000 : (int)rem);
        if (pr < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (pr == 0) continue;
        char buf[512];
        ssize_t n = read(rfd, buf, sizeof(buf));
        if (n > 0) {
            int take = (int)n;
            if (total + take > out_cap - 1) take = out_cap - 1 - total;
            if (take > 0) {
                memcpy(out + total, buf, (size_t)take);
                total += take;
            }
        } else if (n == 0) {
            break;
        } else if (errno != EAGAIN && errno != EINTR) {
            break;
        }
    }
    close(rfd);
    int st = 0;
    while (waitpid(pid, &st, 0) < 0 && errno == EINTR) {}
    if (out_cap > 0) out[total] = '\0';
    return total;
}

int hc_places_probe_dir(const char *path, int64_t timeout_ms, char *out, int out_cap, int *out_pid) {
    int fds[2];
    if (pipe(fds) != 0) return -1;
    pid_t pid = fork();
    if (pid < 0) { close(fds[0]); close(fds[1]); return -1; }
    if (pid == 0) {
        setpgid(0, 0);
        close(fds[0]);
        struct stat st;
        if (stat(path, &st) != 0) {
            const char *s = hc_errno_state(errno);
            hc_write_all_fd(fds[1], s, strlen(s));
        } else if (!S_ISDIR(st.st_mode)) {
            hc_write_all_fd(fds[1], "not_a_directory", 15);
        } else {
            DIR *d = opendir(path);
            if (!d) {
                const char *s = hc_errno_state(errno);
                hc_write_all_fd(fds[1], s, strlen(s));
            } else {
                closedir(d);
                char real[PATH_MAX];
                const char *r = realpath(path, real) ? real : path;
                hc_write_all_fd(fds[1], "ok\n", 3);
                hc_write_all_fd(fds[1], r, strlen(r));
            }
        }
        close(fds[1]);
        _exit(0);
    }
    close(fds[1]);
    if (out_pid) *out_pid = (int)pid;
    return hc_wait_probe_pipe(pid, fds[0], timeout_ms, out, out_cap);
}

int hc_places_probe_copy(const char *from, const char *to, int64_t most, int64_t timeout_ms, char *out, int out_cap, int *out_pid) {
    int fds[2];
    if (pipe(fds) != 0) return -1;
    pid_t pid = fork();
    if (pid < 0) { close(fds[0]); close(fds[1]); return -1; }
    if (pid == 0) {
        setpgid(0, 0);
        close(fds[0]);
        struct stat st;
        if (stat(from, &st) != 0) {
            const char *s = hc_errno_state(errno);
            hc_write_all_fd(fds[1], s, strlen(s));
        } else if (!S_ISREG(st.st_mode)) {
            hc_write_all_fd(fds[1], "not_a_file", 10);
        } else if ((int64_t)st.st_size > most) {
            hc_write_all_fd(fds[1], "too_large", 9);
        } else {
            int in_fd = open(from, O_RDONLY);
            if (in_fd < 0) {
                const char *s = hc_errno_state(errno);
                hc_write_all_fd(fds[1], s, strlen(s));
            } else {
                int out_fd = open(to, O_WRONLY | O_CREAT | O_EXCL, 0644);
                if (out_fd < 0) {
                    const char *s = hc_errno_state(errno);
                    hc_write_all_fd(fds[1], s, strlen(s));
                    close(in_fd);
                } else {
                    char buf[16384];
                    int ok = 1;
                    int too_large = 0;
                    int64_t copied = 0;
                    for (;;) {
                        ssize_t n = read(in_fd, buf, sizeof(buf));
                        if (n == 0) break;
                        if (n < 0) { if (errno == EINTR) continue; ok = 0; break; }
                        if (most < 0 || copied > most || (int64_t)n > most - copied) {
                            too_large = 1;
                            ok = 0;
                            break;
                        }
                        copied += (int64_t)n;
                        ssize_t off = 0;
                        while (off < n) {
                            ssize_t w = write(out_fd, buf + off, (size_t)(n - off));
                            if (w <= 0) { if (errno == EINTR) continue; ok = 0; break; }
                            off += w;
                        }
                        if (!ok) break;
                    }
                    close(out_fd);
                    close(in_fd);
                    if (too_large) {
                        unlink(to);
                        hc_write_all_fd(fds[1], "too_large", 9);
                    } else if (ok) {
                        hc_write_all_fd(fds[1], "ok", 2);
                    } else {
                        unlink(to);
                        hc_write_all_fd(fds[1], "error", 5);
                    }
                }
            }
        }
        close(fds[1]);
        _exit(0);
    }
    close(fds[1]);
    if (out_pid) *out_pid = (int)pid;
    return hc_wait_probe_pipe(pid, fds[0], timeout_ms, out, out_cap);
}

int hc_places_probe_exec(const char *cmd, const char *arg1, const char *arg2, int64_t timeout_ms, char *out, int out_cap, int *out_pid) {
    int fds[2];
    if (pipe(fds) != 0) return -1;
    pid_t pid = fork();
    if (pid < 0) { close(fds[0]); close(fds[1]); return -1; }
    if (pid == 0) {
        setpgid(0, 0);
        close(fds[0]);
        dup2(fds[1], STDOUT_FILENO);
        close(fds[1]);
        char *argv[4];
        argv[0] = (char *)cmd;
        argv[1] = arg1 && arg1[0] ? (char *)arg1 : NULL;
        argv[2] = (argv[1] && arg2 && arg2[0]) ? (char *)arg2 : NULL;
        argv[3] = NULL;
        execv(cmd, argv);
        _exit(127);
    }
    close(fds[1]);
    if (out_pid) *out_pid = (int)pid;
    return hc_wait_probe_pipe(pid, fds[0], timeout_ms, out, out_cap);
}
#else
int hc_helper_copy_symlink(const char *src, const char *dst) { (void)src; (void)dst; return -1; }
int hc_helper_symlink(const char *target, const char *link_path) { (void)target; (void)link_path; return -1; }
int hc_helper_file_mode(const char *path) { (void)path; return -1; }
int hc_places_probe_dir(const char *path, int64_t timeout_ms, char *out, int out_cap, int *out_pid) { (void)path; (void)timeout_ms; (void)out; (void)out_cap; (void)out_pid; return -1; }
int hc_places_probe_copy(const char *from, const char *to, int64_t most, int64_t timeout_ms, char *out, int out_cap, int *out_pid) { (void)from; (void)to; (void)most; (void)timeout_ms; (void)out; (void)out_cap; (void)out_pid; return -1; }
int hc_places_probe_exec(const char *cmd, const char *arg1, const char *arg2, int64_t timeout_ms, char *out, int out_cap, int *out_pid) { (void)cmd; (void)arg1; (void)arg2; (void)timeout_ms; (void)out; (void)out_cap; (void)out_pid; return -1; }
#endif
