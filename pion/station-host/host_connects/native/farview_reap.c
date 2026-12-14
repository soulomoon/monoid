#define _GNU_SOURCE
#include <stdint.h>

#if defined(__linux__) || defined(__APPLE__)
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#if defined(__APPLE__)
#include <libproc.h>
#include <mach/vm_prot.h>
#include <sys/event.h>
#include <sys/proc.h>
#include <time.h>
#else
#include <sys/syscall.h>
#endif

enum { HOST_UNCERTAIN = -1, HOST_GONE = 0, HOST_VERIFIED = 1 };

// station_sys owns the wait and holds the PID until its handle is closed.
int32_t hc_farview_child_exited(int32_t pid, int32_t block) {
    siginfo_t info = {0};
    int rc;
    do { rc = waitid(P_PID, (id_t)pid, &info, WEXITED | WNOWAIT | (block ? 0 : WNOHANG)); }
    while (rc < 0 && errno == EINTR);
    return rc < 0 || info.si_pid != 0;
}

int32_t hc_farview_child_is_zombie(int32_t pid, int32_t block) {
    siginfo_t info = {0};
    int rc;
    do { rc = waitid(P_PID, (id_t)pid, &info, WEXITED | WNOWAIT | (block ? 0 : WNOHANG)); }
    while (rc < 0 && errno == EINTR);
    return rc == 0 && info.si_pid == (pid_t)pid;
}

static int same_inode(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}

#if defined(__APPLE__)
static int same_vnode(const struct vinfo_stat *actual, const struct stat *expected) {
    return actual->vst_dev == (uint32_t)expected->st_dev && actual->vst_ino == expected->st_ino;
}

// proc_pidpath can name a replacement file. Confirm the vnode of the running
// executable's text mappings before trusting the current installation.
static int maps_executable(pid_t pid, const struct stat *exe) {
    uint64_t address = 0;
    for (unsigned i = 0; i < 1024; ++i) {
        struct proc_regionwithpathinfo region;
        if (proc_pidinfo(pid, PROC_PIDREGIONPATHINFO, address, &region, sizeof region) != (int)sizeof region) break;
        if ((region.prp_prinfo.pri_protection & VM_PROT_EXECUTE) && same_vnode(&region.prp_vip.vip_vi.vi_stat, exe)) return 1;
        uint64_t next = region.prp_prinfo.pri_address + region.prp_prinfo.pri_size;
        if (next <= address) break;
        address = next;
    }
    return 0;
}

static int is_exited_or_zombie(pid_t pid) {
    if (kill(pid, 0) < 0) return errno == ESRCH;
    struct proc_bsdinfo bsd;
    int rc = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsd, sizeof bsd);
    if (rc <= 0) return errno == ESRCH || (kill(pid, 0) < 0 && errno == ESRCH);
    return rc == (int)sizeof bsd &&
           (bsd.pbi_status == SZOMB || (bsd.pbi_flags & PROC_FLAG_INEXIT) != 0);
}

static int wait_kqueue_exit(int fd, pid_t pid, int timeout_ms) {
    struct timespec start, now;
    if (clock_gettime(CLOCK_MONOTONIC, &start) < 0) {
        struct kevent ev;
        const struct timespec budget = { timeout_ms / 1000, (timeout_ms % 1000) * 1000000L };
        int ready = kevent(fd, NULL, 0, &ev, 1, &budget);
        if (ready <= 0 && is_exited_or_zombie(pid)) return 1;
        return ready;
    }
    int64_t deadline_ns = (int64_t)start.tv_sec * 1000000000LL + start.tv_nsec + (int64_t)timeout_ms * 1000000LL;
    for (;;) {
        if (is_exited_or_zombie(pid)) return 1;
        if (clock_gettime(CLOCK_MONOTONIC, &now) < 0) return -1;
        int64_t rem_ns = deadline_ns - ((int64_t)now.tv_sec * 1000000000LL + now.tv_nsec);
        if (rem_ns <= 0) return is_exited_or_zombie(pid) ? 1 : 0;
        struct timespec budget = { (time_t)(rem_ns / 1000000000LL), (long)(rem_ns % 1000000000LL) };
        struct kevent ev;
        int ready = kevent(fd, NULL, 0, &ev, 1, &budget);
        if (ready > 0) return 1;
        if (ready == 0) return is_exited_or_zombie(pid) ? 1 : 0;
        if (errno != EINTR) return is_exited_or_zombie(pid) ? 1 : -1;
    }
}
#endif

// HOST_GONE allows the caller to remove a stale record. A running process in
// the tab directory remains an obstacle until its executable is verified.
int32_t hc_farview_host_state(int32_t pid, const char *cwd, const char *exe) {
    if (pid <= 1) return HOST_GONE;
    if (kill(pid, 0) < 0) return errno == ESRCH ? HOST_GONE : HOST_UNCERTAIN;
#if defined(__APPLE__)
    if (is_exited_or_zombie((pid_t)pid)) return HOST_GONE;
#endif
    struct stat directory, expected, actual;
    if (stat(cwd, &directory) < 0) return HOST_UNCERTAIN;
#if defined(__APPLE__)
    struct proc_vnodepathinfo paths;
    char binary[PROC_PIDPATHINFO_MAXSIZE];
    if (proc_pidinfo(pid, PROC_PIDVNODEPATHINFO, 0, &paths, sizeof paths) != (int)sizeof paths) {
        return is_exited_or_zombie((pid_t)pid) ? HOST_GONE : HOST_UNCERTAIN;
    }
    if (!same_vnode(&paths.pvi_cdir.vip_vi.vi_stat, &directory)) return HOST_GONE;
    // Node starts a new session. Pion starts a new process group in its own session.
    if (getpgid(pid) != pid || stat(exe, &expected) < 0 || proc_pidpath(pid, binary, sizeof binary) <= 0 ||
        stat(binary, &actual) < 0 || !same_inode(&actual, &expected) || !maps_executable(pid, &expected)) {
        return is_exited_or_zombie((pid_t)pid) ? HOST_GONE : HOST_UNCERTAIN;
    }
#else
    char path[64];
    snprintf(path, sizeof path, "/proc/%d/cwd", pid);
    if (stat(path, &actual) < 0) return errno == ENOENT || errno == ESRCH ? HOST_GONE : HOST_UNCERTAIN;
    if (!same_inode(&actual, &directory)) return HOST_GONE;
    snprintf(path, sizeof path, "/proc/%d/exe", pid);
    if (getpgid(pid) != pid || stat(exe, &expected) < 0 || stat(path, &actual) < 0 || !same_inode(&actual, &expected)) return HOST_UNCERTAIN;
#endif
    return HOST_VERIFIED;
}

extern int host_proc_said(int pid, int what, char *buf, int cap);

// Read only the Farview window ID after the caller has verified the host.
int32_t hc_farview_window_id(int32_t pid, char *id, int32_t cap) {
    const int env_cap = 1024 * 1024;
    char *env = malloc(env_cap);
    if (env == NULL) return 0;
    int size = host_proc_said(pid, 0, env, env_cap);
    int length = 0;
    static const char key[] = "FV_TAB_ID=";
    for (int at = 0; at < size;) {
        const char *entry = env + at;
        const char *end = memchr(entry, '\0', size - at);
        if (end == NULL) break;
        int value_length = (int)(end - entry) - (int)(sizeof key - 1);
        if (value_length > 0 && value_length <= cap && memcmp(entry, key, sizeof key - 1) == 0) {
            memcpy(id, entry + sizeof key - 1, value_length);
            length = value_length;
            break;
        }
        at = (int)(end - env) + 1;
    }
    free(env);
    return length;
}

int32_t hc_end_inherited_farview(int32_t pid, const char *cwd, const char *exe) {
    int state = hc_farview_host_state(pid, cwd, exe);
    if (state != HOST_VERIFIED) return state;
#if defined(__APPLE__)
    int fd = kqueue();
    if (fd < 0) return -1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0) { close(fd); return -1; }
    struct kevent ev;
    EV_SET(&ev, (uintptr_t)pid, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
    if (kevent(fd, &ev, 1, NULL, 0, NULL) < 0) {
        int result = (errno == ESRCH || is_exited_or_zombie((pid_t)pid)) ? 0 : -1;
        close(fd);
        return result;
    }
#else
    int fd = (int)syscall(SYS_pidfd_open, pid, 0);
    if (fd < 0) return errno == ESRCH ? 0 : -1;
#endif
    int result = -1;
    const int signals[] = { SIGTERM, SIGKILL };
    for (unsigned i = 0; i < sizeof signals / sizeof signals[0]; ++i) {
        state = hc_farview_host_state(pid, cwd, exe);
        if (state != HOST_VERIFIED) { result = state; break; }
#if defined(__APPLE__)
        const struct timespec no_wait = { 0, 0 };
        int gone;
        do { gone = kevent(fd, NULL, 0, &ev, 1, &no_wait); }
        while (gone < 0 && errno == EINTR);
        if (gone > 0) { result = 0; break; }
        if (gone < 0) { close(fd); return -1; }
        if (kill(pid, signals[i]) < 0) { result = errno == ESRCH ? 0 : -1; break; }
        int ready = wait_kqueue_exit(fd, (pid_t)pid, 1000);
#else
        if (syscall(SYS_pidfd_send_signal, fd, signals[i], NULL, 0) < 0) {
            result = errno == ESRCH ? 0 : -1;
            break;
        }
        struct pollfd exit_event = { .fd = fd, .events = POLLIN };
        int ready = poll(&exit_event, 1, 1000);
#endif
        if (ready > 0) { result = 0; break; }
        if (ready < 0 && errno != EINTR) break;
    }
#if defined(__APPLE__)
    if (result < 0 && is_exited_or_zombie((pid_t)pid)) result = 0;
#endif
    close(fd);
    return result;
}
#else
int32_t hc_farview_child_exited(int32_t pid, int32_t block) {
    (void)pid;
    (void)block;
    return 1;
}

int32_t hc_farview_child_is_zombie(int32_t pid, int32_t block) {
    (void)pid;
    (void)block;
    return 0;
}

int32_t hc_farview_window_id(int32_t pid, char *id, int32_t cap) {
    (void)pid;
    (void)id;
    (void)cap;
    return 0;
}

int32_t hc_farview_host_state(int32_t pid, const char *cwd, const char *exe) {
    (void)pid;
    (void)cwd;
    (void)exe;
    return 0;
}

int32_t hc_end_inherited_farview(int32_t pid, const char *cwd, const char *exe) {
    (void)pid;
    (void)cwd;
    (void)exe;
    return 0;
}
#endif
