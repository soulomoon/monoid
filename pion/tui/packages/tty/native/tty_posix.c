#define _POSIX_C_SOURCE 200809L
#ifdef __APPLE__
#define _DARWIN_C_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <sys/stat.h>
#include <sys/sysctl.h>
#endif

#define ESC "\033"
#define ENTER_BASE ESC "[?25l" ESC "[?2004h" ESC "[?1004h"
#define MOUSE_ON ESC "[?1000h" ESC "[?1006h"
#define MOUSE_OFF ESC "[?1006l" ESC "[?1000l"
#define RESET_MODES "\030" ESC "]8;;" ESC "\\" ESC "[?2026l" ESC "[0m" ESC "[?1006l" ESC "[?1000l" ESC "[?1004l"
#define RESET_END ESC "[?2004l"
#define RESET_ALT ESC "[?1049l"
#define SHOW_CURSOR ESC "[?25h"
#define KITTY_PUSH ESC "[>1u"
#define KITTY_POP ESC "[<u"
#define GRAPHEME_ON ESC "[?2027h"
#define GRAPHEME_OFF ESC "[?2027l"

enum { INPUT = 1, RESIZE = 2, CORE = 4, AUX = 8, RESUMED = 16 };
enum { CLOSED, RAW, SCREEN };
static const int signals[] = {SIGINT, SIGTERM, SIGHUP, SIGABRT, SIGSEGV, SIGTSTP, SIGCONT, SIGWINCH};
#define SIGNAL_COUNT (sizeof signals / sizeof signals[0])

static struct sigaction previous[SIGNAL_COUNT];
static sigset_t guarded, stop_signal;
static int tty = -1, resize[2] = {-1, -1}, core[2] = {-1, -1};
static volatile sig_atomic_t phase, suspended, resume_pending;
static volatile sig_atomic_t kitty, grapheme, kitty_active, grapheme_active, inline_mode, mouse_enabled;
static struct termios saved, raw;
static unsigned char read_buffer[4096];

static int write_bytes(const char *s, size_t n, int block) {
    while (n) {
        ssize_t count;
        if (block) {
            // A suspended writer must not resume on the shell's screen.
            sigset_t mask;
            (void)sigprocmask(SIG_BLOCK, &stop_signal, &mask);
            int stopped = suspended;
            count = stopped ? 0 : write(tty, s, n);
            int error = errno;
            (void)sigprocmask(SIG_SETMASK, &mask, NULL);
            errno = error;
            if (stopped)
                return 0; // The resume event replaces the full frame.
        } else {
            count = write(tty, s, n);
        }
        if (count > 0) {
            s += count;
            n -= (size_t)count;
        } else if (count < 0 && errno == EINTR) {
            continue;
        } else if (count < 0 && block && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            struct pollfd p = {tty, POLLOUT, 0};
            int ready = poll(&p, 1, -1);
            if ((ready > 0 && (p.revents & POLLOUT)) || (ready < 0 && errno == EINTR))
                continue;
            return -1;
        } else {
            return -1;
        }
    }
    return 0;
}

static void reset_terminal(void) {
    static const char reset[][160] = {
        RESET_MODES RESET_END,
        RESET_MODES KITTY_POP RESET_END,
        RESET_MODES GRAPHEME_OFF RESET_END,
        RESET_MODES KITTY_POP GRAPHEME_OFF RESET_END,
    };
    if (phase == SCREEN && !suspended) {
        const char *s = reset[kitty_active + 2 * grapheme_active];
        // strlen, write, tcflush and tcsetattr are async-signal-safe.
        size_t n = strlen(s);
        ssize_t sent;
        do {
            sent = write(tty, s, n);
        } while (sent < 0 && errno == EINTR);
        if (sent < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) && tcflush(tty, TCOFLUSH) == 0)
            sent = 0;
        if (sent >= 0 && (size_t)sent < n)
            (void)write_bytes(s + sent, n - (size_t)sent, 0);
        if (!inline_mode) (void)write_bytes(RESET_ALT, sizeof RESET_ALT - 1, 0);
        (void)write_bytes(SHOW_CURSOR, sizeof SHOW_CURSOR - 1, 0);
        kitty_active = grapheme_active = 0;
    }
    if (phase != CLOSED && tcsetattr(tty, TCSANOW, &saved) == 0) {
#ifdef __APPLE__
        // Restoring ICANON sets PENDIN on Darwin. Discard queued TUI input.
        if (!(saved.c_lflag & PENDIN))
            (void)tcflush(tty, TCIFLUSH);
#endif
    }
}

static void notify(int fd) {
    const char byte = 1;
    (void)write(fd, &byte, 1);
}

static void tty_signal(int signo) {
    int saved_errno = errno;
    if (signo == SIGWINCH || signo == SIGCONT) {
        if (signo == SIGCONT && suspended)
            resume_pending = 1;
        notify(resize[1]);
    } else if (signo == SIGTSTP) {
        reset_terminal();
        suspended = 1;
        resume_pending = 0;
        (void)kill(getpid(), SIGSTOP);
    } else {
        reset_terminal();
        // SA_RESETHAND restored the default action before this handler ran.
        (void)kill(getpid(), signo);
    }
    errno = saved_errno;
}

static int open_pipe(int fds[2]) {
    if (pipe(fds) < 0)
        return -1;
    for (int i = 0; i < 2; i++)
        if (fcntl(fds[i], F_SETFD, FD_CLOEXEC) < 0 ||
            fcntl(fds[i], F_SETFL, O_NONBLOCK) < 0)
            return -1;
    return 0;
}

static void close_fd(int *fd) {
    if (*fd >= 0)
        (void)close(*fd);
    *fd = -1;
}

static void close_fds(void) {
    close_fd(&tty);
    for (int i = 0; i < 2; i++) {
        close_fd(&resize[i]);
        close_fd(&core[i]);
    }
}

void tui_tty_restore(void) {
    if (tty < 0)
        return;
    sigset_t mask;
    (void)sigprocmask(SIG_BLOCK, &guarded, &mask);
    reset_terminal();
    phase = CLOSED;
    for (size_t i = 0; i < SIGNAL_COUNT; i++)
        (void)sigaction(signals[i], &previous[i], NULL);
    close_fds();
    (void)sigprocmask(SIG_SETMASK, &mask, NULL);
}

static int open_controlling_terminal(void) {
    const int flags = O_RDWR | O_NOCTTY | O_CLOEXEC | O_NONBLOCK;
    int fd = open("/dev/tty", flags);
#ifdef __APPLE__
    // Darwin poll rejects the /dev/tty alias. Resolve the same terminal's
    // device number instead of looking at stdin, stdout, or stderr.
    if (fd >= 0) {
        struct kinfo_proc proc;
        size_t size = sizeof proc;
        int mib[] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()};
        char path[PATH_MAX] = "/dev/";
        (void)close(fd);
        if (sysctl(mib, 4, &proc, &size, NULL, 0) < 0 || size != sizeof proc ||
            !devname_r(proc.kp_eproc.e_tdev, S_IFCHR, path + 5, sizeof path - 5))
            return -1;
        fd = open(path, flags);
        struct stat st;
        if (fd >= 0 && (fstat(fd, &st) < 0 || !S_ISCHR(st.st_mode) || st.st_rdev != proc.kp_eproc.e_tdev))
            close_fd(&fd);
    }
#endif
    return fd;
}

int tui_tty_open(void) {
    static int registered;
    if (tty >= 0)
        return -1;
    sigemptyset(&stop_signal);
    sigaddset(&stop_signal, SIGTSTP);
    sigemptyset(&guarded);
    sigaddset(&guarded, SIGTTOU);
    for (size_t i = 0; i < SIGNAL_COUNT; i++)
        sigaddset(&guarded, signals[i]);

    sigset_t mask;
    if (sigprocmask(SIG_BLOCK, &guarded, &mask) < 0)
        return -1;
    size_t installed = 0;
    tty = open_controlling_terminal();
    if (tty < 0 || tcgetpgrp(tty) != getpgrp() || tcgetattr(tty, &saved) < 0 ||
        open_pipe(resize) < 0 || open_pipe(core) < 0)
        goto fail;
    if (!registered) {
        if (atexit(tui_tty_restore) != 0)
            goto fail;
        registered = 1;
    }

    struct sigaction action = {0};
    action.sa_handler = tty_signal;
    action.sa_mask = guarded;
    for (; installed < SIGNAL_COUNT; installed++) {
        action.sa_flags = installed < 5 ? SA_RESETHAND : 0;
        if (sigaction(signals[installed], &action, &previous[installed]) < 0)
            goto fail;
    }

    raw = saved;
    raw.c_iflag &= ~(IGNBRK | BRKINT | PARMRK | ISTRIP | INLCR | IGNCR | ICRNL | IXON | IXOFF);
    raw.c_oflag &= ~OPOST;
    raw.c_lflag &= ~(ECHO | ECHONL | ICANON | IEXTEN | ISIG);
    raw.c_cflag = (raw.c_cflag & ~(CSIZE | PARENB)) | CS8;
    raw.c_cc[VMIN] = 1;
    raw.c_cc[VTIME] = 0;
    if (tcsetattr(tty, TCSANOW, &raw) < 0)
        goto fail;
    phase = RAW;
    suspended = resume_pending = kitty = grapheme = kitty_active = grapheme_active = 0;
    mouse_enabled = 1;
    (void)sigprocmask(SIG_SETMASK, &mask, NULL);
    return 0;

fail:
    while (installed > 0) {
        installed--;
        (void)sigaction(signals[installed], &previous[installed], NULL);
    }
    close_fds();
    (void)sigprocmask(SIG_SETMASK, &mask, NULL);
    return -1;
}

static int enter_screen(void) {
    if ((!inline_mode && write_bytes(ESC "[?1049h", sizeof ESC "[?1049h" - 1, 0) < 0) ||
        write_bytes(ENTER_BASE, sizeof ENTER_BASE - 1, 0) < 0)
        return -1;
    if (mouse_enabled && write_bytes(MOUSE_ON, sizeof MOUSE_ON - 1, 0) < 0)
        return -1;
    if (kitty) {
        if (write_bytes(KITTY_PUSH, sizeof KITTY_PUSH - 1, 0) < 0)
            return -1;
        kitty_active = 1;
    }
    if (grapheme) {
        if (write_bytes(GRAPHEME_ON, sizeof GRAPHEME_ON - 1, 0) < 0)
            return -1;
        grapheme_active = 1;
    }
    return 0;
}

int tui_tty_activate_mode(int enable_kitty, int enable_grapheme, int inline_requested) {
    sigset_t mask;
    (void)sigprocmask(SIG_BLOCK, &guarded, &mask);
    int result = -1;
    if (phase == RAW && !suspended) {
        inline_mode = inline_requested != 0;
        kitty = enable_kitty != 0;
        grapheme = enable_grapheme != 0;
        phase = SCREEN;
        result = enter_screen();
    }
    (void)sigprocmask(SIG_SETMASK, &mask, NULL);
    return result;
}

int tui_tty_activate(int enable_kitty, int enable_grapheme) {
    return tui_tty_activate_mode(enable_kitty, enable_grapheme, 0);
}

int tui_tty_set_mouse(int enabled) {
    sigset_t mask;
    (void)sigprocmask(SIG_BLOCK, &guarded, &mask);
    int want = enabled != 0;
    int result = 0;
    if (mouse_enabled != want) {
        mouse_enabled = want;
        if (phase == SCREEN && !suspended) {
            const char *seq = want ? MOUSE_ON : MOUSE_OFF;
            result = write_bytes(seq, strlen(seq), 1);
        }
    }
    (void)sigprocmask(SIG_SETMASK, &mask, NULL);
    return result;
}

int64_t tui_tty_now(void) {
    struct timespec ts;
    (void)clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void drain(int fd) {
    char buffer[256];
    (void)read(fd, buffer, sizeof buffer);
}

#ifdef TUI_TEST
int tui_tty_last_timeout, tui_tty_poll_calls;
#endif

int tui_tty_wait_fds(int64_t deadline, int ext_core_fd, int aux_fd) {
    int watch_core = ext_core_fd >= 0 ? ext_core_fd : core[0];
    struct pollfd fds[4] = {
        {tty, POLLIN, 0},
        {resize[0], POLLIN, 0},
        {watch_core, POLLIN, 0},
        {aux_fd, aux_fd >= 0 ? POLLIN : 0, 0},
    };
    nfds_t nfds = aux_fd >= 0 ? 4 : 3;
    int resumed = 0;
    for (;;) {
        if (resume_pending && tcgetpgrp(tty) == getpgrp()) {
            sigset_t mask;
            (void)sigprocmask(SIG_BLOCK, &guarded, &mask);
            resume_pending = 0;
            int rc = tcsetattr(tty, TCSANOW, &raw);
            if (rc == 0) {
                suspended = 0;
                resumed = 1;
                if (phase == SCREEN)
                    rc = enter_screen();
            }
            (void)sigprocmask(SIG_SETMASK, &mask, NULL);
            if (rc < 0)
                return -1;
        }

        int timeout = -1;
        if (deadline >= 0) {
            int64_t remaining = deadline - tui_tty_now();
            timeout = remaining <= 0 ? 0 : remaining > INT_MAX ? INT_MAX : (int)remaining;
        }
#ifdef TUI_TEST
        tui_tty_last_timeout = timeout;
        tui_tty_poll_calls++;
#endif
        int ready = poll(fds, nfds, timeout);
        if (ready < 0 && errno == EINTR)
            continue;
        if (ready == 0)
            return resumed ? (RESIZE | RESUMED) : 0;
        if (ready < 0)
            return ready;
        int events = 0;
        if (fds[0].revents & POLLIN)
            events |= INPUT;
        else if (fds[0].revents & (POLLHUP | POLLERR | POLLNVAL))
            return -1;
        if (fds[1].revents & POLLIN) {
            drain(resize[0]);
            events |= RESIZE;
        }
        if (fds[2].revents & POLLIN) {
            if (ext_core_fd < 0)
                drain(core[0]);
            events |= CORE;
        }
        if (aux_fd >= 0 && (fds[3].revents & (POLLIN | POLLHUP | POLLERR))) {
            events |= AUX;
        }
        // A resume can arrive between the pre-poll flag check and the pipe read.
        if (resume_pending && tcgetpgrp(tty) == getpgrp()) {
            notify(resize[1]);
            continue;
        }
        return events | (resumed ? (RESIZE | RESUMED) : 0);
    }
}

int tui_tty_wait(int64_t deadline) {
    return tui_tty_wait_fds(deadline, -1, -1);
}

void tui_tty_suspend(void) { (void)raise(SIGTSTP); }
int tui_tty_core_wake_fd(void) { return core[1]; }
int tui_tty_write(const char *s, int n) { return write_bytes(s, (size_t)n, 1); }
const unsigned char *tui_tty_read_buffer(void) { return read_buffer; }

int tui_tty_read(void) {
    ssize_t n = read(tty, read_buffer, sizeof read_buffer);
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR))
        return 0;
    return n <= 0 ? -1 : (int)n;
}

int tui_tty_size(void) {
    struct winsize size = {0};
    if (ioctl(tty, TIOCGWINSZ, &size) < 0 || !size.ws_row || !size.ws_col)
        return 0;
    return (int)(((uint32_t)size.ws_row << 16) | size.ws_col);
}

int tui_tty_color_hint(void) {
    const char *term = getenv("TERM");
    const char *color = getenv("COLORTERM");
    if (color && (!strcmp(color, "truecolor") || !strcmp(color, "24bit")))
        return 3;
    if (term && (strstr(term, "direct") || strstr(term, "truecolor") ||
                 !strcmp(term, "xterm-ghostty") || !strcmp(term, "xterm-kitty") ||
                 !strcmp(term, "wezterm") || !strcmp(term, "alacritty") ||
                 !strcmp(term, "foot") || !strcmp(term, "foot-extra") ||
                 !strcmp(term, "rio") || !strcmp(term, "contour")))
        return 3;
    return term && strstr(term, "256color") ? 2 : 1;
}
