#ifdef _WIN32
// Windows: the runtime's descriptors are Winsock SOCKETs (pion_rt.c `pion_to_sock`), polled with WSAPoll and closed
// with closesocket, so every descriptor made here is one too.
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <mswsock.h>
#include <windows.h>
#include <sddl.h>
#include <wchar.h>
#include <errno.h>
#include <stdint.h>
#include <string.h>

static INIT_ONCE host_wsa_once = INIT_ONCE_STATIC_INIT;
static BOOL CALLBACK host_wsa_start(PINIT_ONCE once, PVOID param, PVOID *ctx) {
    (void)once; (void)param; (void)ctx;
    WSADATA wsa;
    return WSAStartup(MAKEWORD(2, 2), &wsa) == 0;
}

// Half-closes the write side of a stream socket; a peer already gone (WSAENOTCONN) is no failure, as on Unix.
int host_shutdown_write(int fd) {
    if (fd < 0) return -1;
    if (shutdown((SOCKET)(uintptr_t)(unsigned)fd, SD_SEND) == 0) return 0;
    return WSAGetLastError() == WSAENOTCONN ? 0 : -1;
}

// A socket no child process can inherit from the moment it exists (std/proc starts children inheriting, on any thread).
static SOCKET host_tcp_socket(void) {
    return WSASocketW(AF_INET, SOCK_STREAM, IPPROTO_TCP, NULL, 0, WSA_FLAG_OVERLAPPED | WSA_FLAG_NO_HANDLE_INHERIT);
}

// accept() makes its socket inheritable or not as Windows pleases: AcceptEx takes the connection on `b`, made here
// uninheritable first. 0, or -1 with `b` left to the caller.
static int host_accept_into(SOCKET l, SOCKET b) {
    LPFN_ACCEPTEX accept_ex = NULL;
    GUID id = WSAID_ACCEPTEX;
    DWORD got = 0;
    if (WSAIoctl(l, SIO_GET_EXTENSION_FUNCTION_POINTER, &id, (DWORD)sizeof id, &accept_ex, (DWORD)sizeof accept_ex, &got,
                 NULL, NULL) != 0 || !accept_ex) return -1;
    char addrs[2 * (sizeof(struct sockaddr_in) + 16)];
    OVERLAPPED ov;
    memset(&ov, 0, sizeof ov);
    ov.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!ov.hEvent) return -1;
    DWORD n = 0, flags = 0;
    BOOL ok = accept_ex(l, b, addrs, 0, sizeof(struct sockaddr_in) + 16, sizeof(struct sockaddr_in) + 16, &n, &ov);
    if (!ok && WSAGetLastError() == ERROR_IO_PENDING) {
        // The dial already completed, so the connection waits in the backlog; a bound wait all the same.
        if (WaitForSingleObject(ov.hEvent, 5000) == WAIT_OBJECT_0) ok = WSAGetOverlappedResult(l, &ov, &n, FALSE, &flags);
        else {
            (void)CancelIoEx((HANDLE)l, &ov);
            (void)WSAGetOverlappedResult(l, &ov, &n, TRUE, &flags);
        }
    }
    CloseHandle(ov.hEvent);
    if (!ok) return -1;
    return setsockopt(b, SOL_SOCKET, SO_UPDATE_ACCEPT_CONTEXT, (const char *)&l, (int)sizeof l) == 0 ? 0 : -1;
}

static int host_inheritable(SOCKET s) {
    DWORD f = 0;
    return !GetHandleInformation((HANDLE)s, &f) || (f & HANDLE_FLAG_INHERIT) != 0;
}

// Windows has no socketpair: a connected pair of loopback TCP sockets (as pion_rt.c's wakeup pair), the accepted end
// checked to be the one this process dialed (another local process connecting to the short-lived listener first is
// refused), TCP_NODELAY, and non-blocking when asked. The listener and both ends are made uninheritable as they are
// made (`host_tcp_socket`, `host_accept_into`), never cleared after: a child started meanwhile on another thread
// would keep its copy. 0, or a negative errno.
int host_socketpair(int *out_a, int *out_b, int nonblock) {
    if (!InitOnceExecuteOnce(&host_wsa_once, host_wsa_start, NULL, NULL)) return -EIO;
    SOCKET l = host_tcp_socket();
    if (l == INVALID_SOCKET) return -EMFILE;
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof addr);
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    int alen = (int)sizeof addr;
    int yes = 1;
    (void)setsockopt(l, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, (const char *)&yes, (int)sizeof yes);
    if (bind(l, (struct sockaddr *)&addr, alen) != 0 || listen(l, 1) != 0 ||
        getsockname(l, (struct sockaddr *)&addr, &alen) != 0) {
        closesocket(l);
        return -EIO;
    }
    SOCKET a = host_tcp_socket();
    SOCKET b = host_tcp_socket();
    if (a == INVALID_SOCKET || b == INVALID_SOCKET || connect(a, (struct sockaddr *)&addr, alen) != 0) {
        if (a != INVALID_SOCKET) closesocket(a);
        if (b != INVALID_SOCKET) closesocket(b);
        closesocket(l);
        return -ECONNREFUSED;
    }
    int took = host_accept_into(l, b);
    closesocket(l);
    struct sockaddr_in mine, theirs;
    int mlen = (int)sizeof mine, tlen = (int)sizeof theirs;
    if (took != 0 || host_inheritable(a) || host_inheritable(b) || (uint64_t)a > 0x7FFFFFFFULL || (uint64_t)b > 0x7FFFFFFFULL ||
        getsockname(a, (struct sockaddr *)&mine, &mlen) != 0 || getpeername(b, (struct sockaddr *)&theirs, &tlen) != 0 ||
        mine.sin_family != AF_INET || theirs.sin_family != AF_INET || mine.sin_addr.s_addr != theirs.sin_addr.s_addr ||
        mine.sin_port != theirs.sin_port) {
        closesocket(b);
        closesocket(a);
        return -ECONNREFUSED;
    }
    SOCKET both[2] = { a, b };
    for (int i = 0; i < 2; ++i) {
        u_long mode = nonblock ? 1UL : 0UL;
        (void)setsockopt(both[i], IPPROTO_TCP, TCP_NODELAY, (const char *)&yes, (int)sizeof yes);
        if (ioctlsocket(both[i], FIONBIO, &mode) != 0) {
            closesocket(a);
            closesocket(b);
            return -EIO;
        }
    }
    if (out_a) *out_a = (int)a;
    if (out_b) *out_b = (int)b;
    return 0;
}

// Wake::open's pair, as pion_rt.c's `pion_poll_wakeup_open` gives it (the accepted end, the reader, in the high 32
// bits; the dialed end, the writer, in the low; both non-blocking), but uninheritable from the start. -1 when not made.
int64_t host_wake_open(void) {
    int dialed = -1, accepted = -1;
    if (host_socketpair(&dialed, &accepted, 1) != 0) return -1;
    return ((int64_t)(uint32_t)accepted << 32) | (int64_t)(uint32_t)dialed;
}

// Keeps a socket from every process this one starts (its handle not inheritable).
int host_keep_from_children(int fd) {
    if (fd < 0) return -1;
    return SetHandleInformation((HANDLE)(uintptr_t)(unsigned)fd, HANDLE_FLAG_INHERIT, 0) ? 0 : -1;
}

// A security descriptor (LocalFree'd by the caller) whose DACL lets only this process's user in, inherited by nothing
// above it: Windows' 0600/0700 for the station's private sockets, pipes and directories. NULL when it cannot be made.
void *host_owner_only_security(void) {
    HANDLE token = NULL;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return NULL;
    DWORD need = 0;
    (void)GetTokenInformation(token, TokenUser, NULL, 0, &need);
    TOKEN_USER *user = need ? (TOKEN_USER *)LocalAlloc(LPTR, need) : NULL;
    wchar_t *sid = NULL;
    PSECURITY_DESCRIPTOR sd = NULL;
    if (user && GetTokenInformation(token, TokenUser, user, need, &need) && ConvertSidToStringSidW(user->User.Sid, &sid)) {
        static const wchar_t head[] = L"D:P(A;OICI;FA;;;";
        wchar_t sddl[256];
        size_t h = wcslen(head), n = wcslen(sid);
        if (h + n + 2 <= sizeof sddl / sizeof sddl[0]) {
            wmemcpy(sddl, head, h);
            wmemcpy(sddl + h, sid, n);
            sddl[h + n] = L')';
            sddl[h + n + 1] = L'\0';
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, &sd, NULL)) sd = NULL;
        }
    }
    if (sid) LocalFree(sid);
    if (user) LocalFree(user);
    CloseHandle(token);
    return sd;
}

// Process groups are macOS's question alone (child.pion): never empty here.
/* A child's whole tree, to end from any thread: std/proc's handle of it (a slot taken by generation, so one closed
   since is none), whose Job Object std/proc made and put the child in before it ran: what the child started is in it,
   whichever of them exited since. */
int32_t pion_proc_signal_tree(void *h, int32_t force, char *err_buf, int32_t err_cap);

int64_t host_tree_open(void *proc, int pid) {
    (void)pid;
    return (int64_t)(intptr_t)proc;
}

/* Ends it: TerminateJobObject (std/proc's, the child not reaped yet: its owner reaps it after). */
int host_tree_kill(int64_t tree, int pid) {
    (void)pid;
    char error[128];
    return pion_proc_signal_tree((void *)(intptr_t)tree, 1, error, (int32_t)sizeof error) == 0 ? 0 : -1;
}

/* (std/proc's to let go, with the child) */
void host_tree_close(int64_t tree) {
    (void)tree;
}

int host_macos_pgrp_list_is_empty(int count, int err) {
    return (count == 0 && err == 0) ? 1 : 0;
}

int host_macos_pgrp_is_empty(int pgid) {
    (void)pgid;
    return 0;
}
#else
#include <errno.h>
#include <fcntl.h>
#ifdef __APPLE__
#include <libproc.h>
#endif
#include <signal.h>
#include <stdint.h>
#include <stddef.h>
#include <sys/socket.h>
#include <unistd.h>

// Half-closes the write side of a stream socket. On BSD/macOS, shutdown(SHUT_WR)
// returns ENOTCONN if the peer has already closed; treat only ENOTCONN as benign.
int host_shutdown_write(int fd) {
    if (shutdown(fd, SHUT_WR) == 0) return 0;
    return errno == ENOTCONN ? 0 : -1;
}

// Creates a private connected AF_UNIX SOCK_STREAM pair with FD_CLOEXEC (and SO_NOSIGPIPE on macOS).
// When nonblock != 0, sets O_NONBLOCK on both descriptors.
int host_socketpair(int *out_a, int *out_b, int nonblock) {
    int fds[2];
#ifdef __APPLE__
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, fds) < 0) return -errno;
    int yes = 1;
    for (int i = 0; i < 2; ++i) {
        if (fcntl(fds[i], F_SETFD, FD_CLOEXEC) < 0) {
            int e = -errno;
            close(fds[0]);
            close(fds[1]);
            return e;
        }
        if (nonblock) {
            int fl = fcntl(fds[i], F_GETFL, 0);
            if (fl < 0 || fcntl(fds[i], F_SETFL, fl | O_NONBLOCK) < 0) {
                int e = -errno;
                close(fds[0]);
                close(fds[1]);
                return e;
            }
        }
        (void)setsockopt(fds[i], SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
    }
#else
    int flags = SOCK_STREAM | SOCK_CLOEXEC | (nonblock ? SOCK_NONBLOCK : 0);
    if (socketpair(AF_UNIX, flags, 0, fds) < 0) return -errno;
#endif
    if (out_a) *out_a = fds[0];
    if (out_b) *out_b = fds[1];
    return 0;
}

// Wake::open's pair: the runtime's own (FD_CLOEXEC set after, as Unix's children take only what exec leaves them).
int64_t pion_poll_wakeup_open(void *w_ptr);
int64_t host_wake_open(void) {
    return pion_poll_wakeup_open(NULL);
}

// Keeps a descriptor from every process this one starts (FD_CLOEXEC). The runtime makes its sockets without it, and
// an agent that inherited the station's listener kept its port taking connections no one answered once the station
// had gone.
int host_keep_from_children(int fd) {
    int flags = fcntl(fd, F_GETFD);
    if (flags < 0) return -1;
    return fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
}

/* (Windows' Job Object above) The child's process group, SIGKILLed: what it started is in it. */
int64_t host_tree_open(void *proc, int pid) {
    (void)proc;
    return pid;
}

int host_tree_kill(int64_t tree, int pid) {
    (void)tree;
    return pid > 0 && kill(-(pid_t)pid, SIGKILL) == 0 ? 0 : -1;
}

void host_tree_close(int64_t tree) {
    (void)tree;
}

// Apple's proc_listpids() folds kernel errors (such as sandbox EPERM) to a 0
// return while setting errno; only count == 0 with errno == 0 proves emptiness.
int host_macos_pgrp_list_is_empty(int count, int err) {
    return (count == 0 && err == 0) ? 1 : 0;
}

// Returns 1 ONLY on macOS when process group `pgid` has no remaining members:
// either `kill(-pgid, 0)` already reports `ESRCH`, or it reports `EPERM` while
// `proc_listpgrppids` confirms zero live members with `errno == 0` (XNU can
// keep an emptied pgrp hashed briefly after `waitpid` reaps the leader and
// still answer `EPERM`). Returns 0 on non-macOS platforms, for live foreign
// pgrps (including when a sandbox denies process enumeration), or whenever any
// member remains or the probe fails.
int host_macos_pgrp_is_empty(int pgid) {
#ifdef __APPLE__
    if (pgid <= 1) return 0;
    if (kill(-pgid, 0) != 0) {
        if (errno == ESRCH) return 1;
        if (errno == EPERM) {
            pid_t member = 0;
            errno = 0;
            int count = proc_listpgrppids((pid_t)pgid, &member, (int)sizeof(member));
            return host_macos_pgrp_list_is_empty(count, errno);
        }
    }
    return 0;
#else
    (void)pgid;
    return 0;
#endif
}
#endif
