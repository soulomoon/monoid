#define _DEFAULT_SOURCE
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#ifdef __APPLE__
#include <util.h>
#else
#include <pty.h>
#endif
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>

int tui_tty_open(void);
int tui_tty_activate(int kitty, int grapheme);
int tui_tty_set_mouse(int enabled);
int tui_tty_wait(int64_t deadline);
int tui_tty_core_wake_fd(void);
int tui_tty_read(void);
int tui_tty_write(const char *s, int n);
int tui_tty_color_hint(void);
extern int tui_tty_last_timeout, tui_tty_poll_calls;

static const char reset[] =
    "\030\033]8;;\033\\\033[?2026l\033[0m\033[?1006l\033[?1000l\033[?1004l"
    "\033[<u\033[?2027l\033[?2004l\033[?1049l\033[?25h";

static void restored(int slave, const struct termios *before) {
    struct termios after;
    assert(tcgetattr(slave, &after) == 0);
    assert(before->c_iflag == after.c_iflag);
    assert(before->c_oflag == after.c_oflag);
    assert(before->c_cflag == after.c_cflag);
    assert(before->c_lflag == after.c_lflag);
#ifdef __linux__
    assert(before->c_line == after.c_line);
#endif
    assert(memcmp(before->c_cc, after.c_cc, NCCS) == 0);
    assert(cfgetispeed(before) == cfgetispeed(&after));
    assert(cfgetospeed(before) == cfgetospeed(&after));
}

static void read_through(int fd, const char *end) {
    char buffer[4096] = {0};
    size_t used = 0;
    size_t wanted = strlen(end);
    while (used < wanted || memcmp(buffer + used - wanted, end, wanted) != 0) {
        struct pollfd p = {fd, POLLIN, 0};
        assert(poll(&p, 1, 2000) == 1);
        assert(used < sizeof buffer);
        ssize_t n = read(fd, buffer + used, sizeof buffer - used);
        assert(n > 0);
        used += (size_t)n;
    }
}

static void child(int signo) {
    alarm(8);

    assert(tui_tty_open() == 0);
    assert(tui_tty_activate(1, 1) == 0);
    if (signo == 0) {
        assert(tui_tty_set_mouse(0) == 0);
        assert(tui_tty_write("MOUSEOFF", 8) == 0);
        assert(tui_tty_set_mouse(1) == 0);
    }

    // Both wake sources are ready before the call. A no-deadline wait must
    // still call poll exactly once, with an infinite timeout.
    assert(write(tui_tty_core_wake_fd(), "w", 1) == 1);
    assert(raise(SIGWINCH) == 0);
    assert(tui_tty_wait(-1) == 6);
    assert(tui_tty_poll_calls == 1);
    assert(tui_tty_last_timeout == -1);

    assert(tui_tty_write("READY", 5) == 0);
    int ready = tui_tty_wait(-1);
    if (signo == SIGTSTP) {
        assert(ready == (2 | 16));
        assert(tui_tty_write("RESUMED", 7) == 0);
        ready = tui_tty_wait(-1);
    }
    assert(ready == 1);
    assert(tui_tty_read() == 1);
    if (signo == SIGABRT) abort();
    if (signo == SIGSEGV) raise(SIGSEGV);
    exit(0); // Exercise the atexit path.
}

// Keep the session leader alive until the parent has read the restored attributes.
static void hold_terminal(int master, int slave, int channel, int signo) {
    assert(setsid() > 0);
    assert(ioctl(slave, TIOCSCTTY, 0) == 0);
    close(master);
    pid_t pid = fork();
    assert(pid >= 0);
    if (pid == 0) {
        close(channel);
        close(slave);
        child(signo);
    }
    assert(write(channel, &pid, sizeof pid) == sizeof pid);
    int status;
    do {
        assert(waitpid(pid, &status, WUNTRACED) == pid);
        assert(write(channel, &status, sizeof status) == sizeof status);
    } while (WIFSTOPPED(status));
    char ack;
    assert(read(channel, &ack, 1) == 1);
    _exit(0);
}

static int child_status(int fd) {
    struct pollfd p = {fd, POLLIN, 0};
    int status;
    assert(poll(&p, 1, 4000) == 1);
    assert(read(fd, &status, sizeof status) == sizeof status);
    return status;
}

static void scenario(int signo, const char *name) {
    int master, slave;
    struct termios before, during;
    assert(openpty(&master, &slave, NULL, NULL, NULL) == 0);
    assert(tcgetattr(slave, &before) == 0);
    assert(fflush(stdout) == 0);
    int channel[2];
    assert(socketpair(AF_UNIX, SOCK_STREAM, 0, channel) == 0);
    pid_t leader = fork();
    assert(leader >= 0);
    if (leader == 0) {
        close(channel[0]);
        hold_terminal(master, slave, channel[1], signo);
    }
    close(channel[1]);
    if (signo == 0) {
        read_through(master, "\033[?1006l\033[?1000lMOUSEOFF\033[?1000h\033[?1006hREADY");
    } else {
        read_through(master, "READY");
    }
    pid_t pid;
    assert(read(channel[0], &pid, sizeof pid) == sizeof pid && pid > 0);
    assert(tcgetattr(slave, &during) == 0);
    assert((during.c_lflag & (ICANON | ECHO | ISIG)) == 0);
    int status;
    if (signo == SIGTSTP) {
        assert(kill(pid, SIGTSTP) == 0);
        status = child_status(channel[0]);
        assert(WIFSTOPPED(status));
        restored(slave, &before);
        read_through(master, reset);
        assert(kill(pid, SIGCONT) == 0);
        read_through(master, "RESUMED");
        assert(tcgetattr(slave, &during) == 0 && (during.c_lflag & ICANON) == 0);
    }
    if (signo == 0 || signo == SIGABRT || signo == SIGSEGV || signo == SIGTSTP) {
        assert(write(master, "q", 1) == 1);
    } else {
        assert(kill(pid, signo) == 0);
    }
    read_through(master, reset);
    status = child_status(channel[0]);
    if (signo == 0 || signo == SIGTSTP) {
        assert(WIFEXITED(status) && WEXITSTATUS(status) == 0);
    } else {
        assert(WIFSIGNALED(status) && WTERMSIG(status) == signo);
    }
    restored(slave, &before);
    struct pollfd p = {master, POLLIN, 0};
    assert(poll(&p, 1, 0) == 0);
    assert(write(channel[0], "q", 1) == 1);
    close(channel[0]);
    assert(waitpid(leader, &status, 0) == leader && WIFEXITED(status) && WEXITSTATUS(status) == 0);
    close(master);
    close(slave);
    printf("%s: termios and reset suffix verified, poll(-1) verified\n", name);
}

int main(void) {
    struct rlimit no_core = {0, 0};
    assert(setrlimit(RLIMIT_CORE, &no_core) == 0);
    assert(unsetenv("COLORTERM") == 0);
    assert(setenv("TERM", "xterm-ghostty", 1) == 0);
    assert(tui_tty_color_hint() == 3);
    assert(setenv("TERM", "xterm-256color", 1) == 0);
    assert(tui_tty_color_hint() == 2);
    assert(setenv("TERM", "xterm", 1) == 0);
    assert(tui_tty_color_hint() == 1);
    assert(setenv("COLORTERM", "truecolor", 1) == 0);
    assert(tui_tty_color_hint() == 3);
    scenario(0, "atexit");
    scenario(SIGINT, "SIGINT");
    scenario(SIGTERM, "SIGTERM");
    scenario(SIGHUP, "SIGHUP");
    scenario(SIGABRT, "abort()");
    scenario(SIGSEGV, "SIGSEGV");
    scenario(SIGTSTP, "SIGTSTP / SIGCONT");
}
