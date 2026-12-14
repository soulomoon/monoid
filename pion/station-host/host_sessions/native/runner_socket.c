#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static INIT_ONCE g_wsa_once = INIT_ONCE_STATIC_INIT;
static BOOL CALLBACK win_wsa_init_cb(PINIT_ONCE once, PVOID param, PVOID *ctx) {
    (void)once;
    (void)param;
    (void)ctx;
    WSADATA wsa;
    return WSAStartup(MAKEWORD(2, 2), &wsa) == 0;
}
static int win_wsa_init(void) {
    return InitOnceExecuteOnce(&g_wsa_once, win_wsa_init_cb, NULL, NULL) ? 0 : -1;
}

static wchar_t *win_utf8_to_wide(const char *s) {
    if (!s) return NULL;
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, NULL, 0);
    if (n <= 0) return NULL;
    wchar_t *w = (wchar_t *)malloc((size_t)n * sizeof(wchar_t));
    if (!w) return NULL;
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, s, -1, w, n) <= 0) {
        free(w);
        return NULL;
    }
    return w;
}

static int win_set_nonblock(SOCKET s) {
    u_long mode = 1;
    return ioctlsocket(s, FIONBIO, &mode) == 0 ? 0 : -1;
}

/* Loopback TCP socketpair usable with Pion's Winsock poller/tcp_read_nb/tcp_close. */
static int win_make_socketpair(SOCKET out[2], int nb_a, int nb_b) {
    if (win_wsa_init() < 0) return -1;
    SOCKET lfd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (lfd == INVALID_SOCKET) return -1;
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = 0;
    int slen = (int)sizeof(addr);
    if (bind(lfd, (struct sockaddr *)&addr, slen) != 0 ||
        listen(lfd, 1) != 0 ||
        getsockname(lfd, (struct sockaddr *)&addr, &slen) != 0) {
        closesocket(lfd);
        return -1;
    }
    SOCKET cfd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (cfd == INVALID_SOCKET || connect(cfd, (struct sockaddr *)&addr, slen) != 0) {
        if (cfd != INVALID_SOCKET) closesocket(cfd);
        closesocket(lfd);
        return -1;
    }
    struct sockaddr_in clocal, rpeer;
    int clen = (int)sizeof(clocal), rlen = (int)sizeof(rpeer);
    SOCKET afd = accept(lfd, (struct sockaddr *)&rpeer, &rlen);
    closesocket(lfd);
    if (afd == INVALID_SOCKET ||
        getsockname(cfd, (struct sockaddr *)&clocal, &clen) != 0 ||
        rpeer.sin_addr.s_addr != htonl(INADDR_LOOPBACK) ||
        rpeer.sin_port != clocal.sin_port) {
        if (afd != INVALID_SOCKET) closesocket(afd);
        closesocket(cfd);
        return -1;
    }
    int yes = 1;
    (void)setsockopt(cfd, IPPROTO_TCP, TCP_NODELAY, (const char *)&yes, sizeof(yes));
    (void)setsockopt(afd, IPPROTO_TCP, TCP_NODELAY, (const char *)&yes, sizeof(yes));
    (void)SetHandleInformation((HANDLE)(uintptr_t)cfd, HANDLE_FLAG_INHERIT, 0);
    (void)SetHandleInformation((HANDLE)(uintptr_t)afd, HANDLE_FLAG_INHERIT, 0);
    if ((nb_a && win_set_nonblock(cfd) < 0) || (nb_b && win_set_nonblock(afd) < 0)) {
        closesocket(cfd);
        closesocket(afd);
        return -1;
    }
    out[0] = cfd;
    out[1] = afd;
    return 0;
}

typedef struct win_runner_conn {
    SOCKET client_sock;
    SOCKET bridge_sock;
    HANDLE pipe;
    DWORD runner_pid;
    LONG refcount;
    SRWLOCK write_lock;
    struct win_runner_conn *next;
} win_runner_conn_t;

static SRWLOCK g_runner_lock = SRWLOCK_INIT;
static win_runner_conn_t *g_runner_list = NULL;

static void win_runner_release(win_runner_conn_t *c) {
    if (InterlockedDecrement(&c->refcount) == 0) {
        if (c->pipe != INVALID_HANDLE_VALUE) CloseHandle(c->pipe);
        free(c);
    }
}

static win_runner_conn_t *win_runner_find_ref(int fd) {
    if (fd < 0) return NULL;
    SOCKET key = (SOCKET)(uintptr_t)fd;
    AcquireSRWLockShared(&g_runner_lock);
    win_runner_conn_t *c = g_runner_list;
    while (c) {
        if (c->client_sock == key) {
            InterlockedIncrement(&c->refcount);
            break;
        }
        c = c->next;
    }
    ReleaseSRWLockShared(&g_runner_lock);
    return c;
}

static void win_runner_unlink(win_runner_conn_t *target) {
    int removed = 0;
    AcquireSRWLockExclusive(&g_runner_lock);
    win_runner_conn_t **pp = &g_runner_list;
    while (*pp) {
        if (*pp == target) {
            *pp = target->next;
            target->next = NULL;
            removed = 1;
            break;
        }
        pp = &(*pp)->next;
    }
    ReleaseSRWLockExclusive(&g_runner_lock);
    if (removed) win_runner_release(target);
}

static int win_pipe_write_all(HANDLE pipe, const char *buf, size_t len, DWORD timeout_ms) {
    HANDLE ev = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!ev) return -1;
    int rc = 0;
    size_t off = 0;
    ULONGLONG deadline = GetTickCount64() + (ULONGLONG)timeout_ms;
    while (off < len) {
        OVERLAPPED ov;
        memset(&ov, 0, sizeof(ov));
        ov.hEvent = ev;
        ResetEvent(ev);
        DWORD chunk = (len - off > 65536U) ? 65536U : (DWORD)(len - off);
        DWORD written = 0;
        if (!WriteFile(pipe, buf + off, chunk, &written, &ov)) {
            DWORD err = GetLastError();
            if (err != ERROR_IO_PENDING) { rc = -1; break; }
            ULONGLONG now = GetTickCount64();
            DWORD wait_ms = now >= deadline ? 0 : (DWORD)(deadline - now);
            DWORD wr = WaitForSingleObject(ev, wait_ms);
            if (wr != WAIT_OBJECT_0) {
                CancelIoEx(pipe, &ov);
                (void)GetOverlappedResult(pipe, &ov, &written, TRUE);
                rc = -1;
                break;
            }
            if (!GetOverlappedResult(pipe, &ov, &written, FALSE)) { rc = -1; break; }
        }
        if (written == 0) { rc = -1; break; }
        off += written;
    }
    CloseHandle(ev);
    return rc;
}

static int win_sock_send_all(SOCKET s, WSAEVENT sock_ev, const char *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        int chunk = (len - off > 65536U) ? 65536 : (int)(len - off);
        int n = send(s, buf + off, chunk, 0);
        if (n == SOCKET_ERROR) {
            int e = WSAGetLastError();
            if (e == WSAEINTR) continue;
            if (e == WSAEWOULDBLOCK) {
                DWORD wr = WaitForSingleObject(sock_ev, INFINITE);
                if (wr != WAIT_OBJECT_0) return -1;
                WSANETWORKEVENTS ne;
                memset(&ne, 0, sizeof(ne));
                if (WSAEnumNetworkEvents(s, sock_ev, &ne) != 0) return -1;
                if ((ne.lNetworkEvents & FD_CLOSE) != 0) return -1;
                continue;
            }
            return -1;
        }
        if (n <= 0) return -1;
        off += (size_t)n;
    }
    return 0;
}

static DWORD WINAPI win_runner_pump_thread(LPVOID arg) {
    win_runner_conn_t *c = (win_runner_conn_t *)arg;
    WSAEVENT sock_ev = WSACreateEvent();
    HANDLE read_ev = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (sock_ev != WSA_INVALID_EVENT && read_ev != NULL) {
        (void)WSAEventSelect(c->bridge_sock, sock_ev, FD_WRITE | FD_CLOSE);
        char buf[16384];
        for (;;) {
            OVERLAPPED ov;
            memset(&ov, 0, sizeof(ov));
            ov.hEvent = read_ev;
            ResetEvent(read_ev);
            DWORD got = 0;
            BOOL ok = ReadFile(c->pipe, buf, (DWORD)sizeof(buf), &got, &ov);
            if (!ok) {
                DWORD err = GetLastError();
                if (err == ERROR_IO_PENDING) {
                    int closed = 0;
                    for (;;) {
                        HANDLE waits[2] = { read_ev, sock_ev };
                        DWORD wr = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
                        if (wr == WAIT_OBJECT_0) {
                            if (!GetOverlappedResult(c->pipe, &ov, &got, FALSE)) closed = 1;
                            break;
                        } else if (wr == WAIT_OBJECT_0 + 1) {
                            WSANETWORKEVENTS ne;
                            memset(&ne, 0, sizeof(ne));
                            if (WSAEnumNetworkEvents(c->bridge_sock, sock_ev, &ne) != 0 ||
                                (ne.lNetworkEvents & FD_CLOSE) != 0) {
                                CancelIoEx(c->pipe, &ov);
                                (void)GetOverlappedResult(c->pipe, &ov, &got, TRUE);
                                closed = 1;
                                break;
                            }
                            /* Spurious FD_WRITE while waiting for pipe input; keep waiting. */
                        } else {
                            CancelIoEx(c->pipe, &ov);
                            (void)GetOverlappedResult(c->pipe, &ov, &got, TRUE);
                            closed = 1;
                            break;
                        }
                    }
                    if (closed) break;
                } else {
                    break;
                }
            }
            if (got == 0) break;
            if (win_sock_send_all(c->bridge_sock, sock_ev, buf, (size_t)got) < 0) break;
        }
    }
    win_runner_unlink(c);
    CancelIoEx(c->pipe, NULL);
    if (sock_ev != WSA_INVALID_EVENT) WSACloseEvent(sock_ev);
    if (read_ev != NULL) CloseHandle(read_ev);
    closesocket(c->bridge_sock);
    win_runner_release(c);
    return 0;
}

/* Only the runner named in the ready message may accept this connection. */
int host_runner_connect(const char *path, int runner) {
    if (!path || !path[0] || runner <= 0) return -1;
    wchar_t *wpath = win_utf8_to_wide(path);
    if (!wpath) return -1;
    HANDLE pipe = INVALID_HANDLE_VALUE;
    ULONGLONG deadline = GetTickCount64() + 2000ULL;
    for (;;) {
        pipe = CreateFileW(
            wpath,
            GENERIC_READ | GENERIC_WRITE,
            0,
            NULL,
            OPEN_EXISTING,
            FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
            NULL);
        if (pipe != INVALID_HANDLE_VALUE) break;
        if (GetLastError() != ERROR_PIPE_BUSY) break;
        ULONGLONG now = GetTickCount64();
        if (now >= deadline) break;
        DWORD rem = (DWORD)(deadline - now);
        if (!WaitNamedPipeW(wpath, rem)) {
            if (GetLastError() != ERROR_SEM_TIMEOUT) break;
        }
    }
    free(wpath);
    if (pipe == INVALID_HANDLE_VALUE) return -1;

    ULONG server_pid = 0;
    if (!GetNamedPipeServerProcessId(pipe, &server_pid) || (int)server_pid != runner) {
        CloseHandle(pipe);
        return -1;
    }
    HANDLE hproc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, server_pid);
    if (!hproc) {
        CloseHandle(pipe);
        return -1;
    }
    CloseHandle(hproc);
    (void)SetHandleInformation(pipe, HANDLE_FLAG_INHERIT, 0);

    SOCKET sp[2];
    if (win_make_socketpair(sp, 1, 0) < 0) {
        CloseHandle(pipe);
        return -1;
    }

    win_runner_conn_t *c = (win_runner_conn_t *)calloc(1, sizeof(*c));
    if (!c) {
        closesocket(sp[0]);
        closesocket(sp[1]);
        CloseHandle(pipe);
        return -1;
    }
    c->client_sock = sp[0];
    c->bridge_sock = sp[1];
    c->pipe = pipe;
    c->runner_pid = (DWORD)runner;
    c->refcount = 2; /* 1 for table, 1 for pump thread */
    InitializeSRWLock(&c->write_lock);

    AcquireSRWLockExclusive(&g_runner_lock);
    c->next = g_runner_list;
    g_runner_list = c;
    ReleaseSRWLockExclusive(&g_runner_lock);

    HANDLE th = CreateThread(NULL, 0, win_runner_pump_thread, c, 0, NULL);
    if (!th) {
        win_runner_unlink(c);
        closesocket(sp[0]);
        closesocket(sp[1]);
        win_runner_release(c);
        return -1;
    }
    CloseHandle(th);
    return (int)sp[0];
}

int host_runner_write(int fd, const char *line, long length) {
    if (fd < 0 || length < 0 || (length > 0 && !line)) return -1;
    if (length == 0) return 0;
    win_runner_conn_t *c = win_runner_find_ref(fd);
    if (!c) return -1;
    AcquireSRWLockExclusive(&c->write_lock);
    int rc = win_pipe_write_all(c->pipe, line, (size_t)length, 2000);
    ReleaseSRWLockExclusive(&c->write_lock);
    win_runner_release(c);
    return rc;
}

long host_runner_read_timeout(int fd, char *buf, long cap, long timeout_ms) {
    if (fd < 0 || !buf || cap <= 0) return -2;
    SOCKET s = (SOCKET)(uintptr_t)fd;
    fd_set rfds;
    FD_ZERO(&rfds);
    FD_SET(s, &rfds);
    struct timeval tv;
    if (timeout_ms < 0) timeout_ms = 0;
    tv.tv_sec = (long)(timeout_ms / 1000);
    tv.tv_usec = (long)((timeout_ms % 1000) * 1000);
    int ready = select(0, &rfds, NULL, NULL, &tv);
    if (ready == 0) return -1;
    if (ready < 0) return -2;
    int n = recv(s, buf, (int)(cap > 65536 ? 65536 : cap), 0);
    if (n > 0) return (long)n;
    if (n == 0) return 0;
    int err = WSAGetLastError();
    if (err == WSAEWOULDBLOCK) return -1;
    return -2;
}

typedef struct {
    HANDLE hproc;
    SOCKET wsock;
} win_exit_watch_t;

static DWORD WINAPI win_exit_watch_thread(LPVOID arg) {
    win_exit_watch_t *w = (win_exit_watch_t *)arg;
    WSAEVENT close_ev = WSACreateEvent();
    if (close_ev != WSA_INVALID_EVENT) {
        (void)WSAEventSelect(w->wsock, close_ev, FD_CLOSE);
        HANDLE waits[2] = { w->hproc, close_ev };
        DWORD wr = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
        if (wr == WAIT_OBJECT_0) {
            char byte = 1;
            (void)send(w->wsock, &byte, 1, 0);
        }
        WSACloseEvent(close_ev);
    } else {
        if (WaitForSingleObject(w->hproc, INFINITE) == WAIT_OBJECT_0) {
            char byte = 1;
            (void)send(w->wsock, &byte, 1, 0);
        }
    }
    CloseHandle(w->hproc);
    closesocket(w->wsock);
    free(w);
    return 0;
}

int host_agent_exit_handle(int pid) {
    if (pid <= 0) return -1;
    SOCKET sp[2];
    if (win_make_socketpair(sp, 1, 1) < 0) return -1;
    HANDLE hproc = OpenProcess(SYNCHRONIZE, FALSE, (DWORD)pid);
    if (!hproc) {
        DWORD err = GetLastError();
        if (err == ERROR_INVALID_PARAMETER) {
            char byte = 1;
            (void)send(sp[1], &byte, 1, 0);
            closesocket(sp[1]);
            return (int)sp[0];
        }
        closesocket(sp[0]);
        closesocket(sp[1]);
        return -1;
    }
    win_exit_watch_t *w = (win_exit_watch_t *)malloc(sizeof(*w));
    if (!w) {
        CloseHandle(hproc);
        closesocket(sp[0]);
        closesocket(sp[1]);
        return -1;
    }
    w->hproc = hproc;
    w->wsock = sp[1];
    HANDLE th = CreateThread(NULL, 0, win_exit_watch_thread, w, 0, NULL);
    if (!th) {
        CloseHandle(hproc);
        closesocket(sp[0]);
        closesocket(sp[1]);
        free(w);
        return -1;
    }
    CloseHandle(th);
    return (int)sp[0];
}

int host_runner_exit_handle(int fd) {
    win_runner_conn_t *c = win_runner_find_ref(fd);
    if (!c) return -1;
    DWORD pid = c->runner_pid;
    win_runner_release(c);
    return host_agent_exit_handle((int)pid);
}

void host_runner_wait_exit(int fd) {
    if (fd < 0) return;
    SOCKET s = (SOCKET)(uintptr_t)fd;
    WSAPOLLFD pfd;
    pfd.fd = s;
    pfd.events = POLLRDNORM;
    pfd.revents = 0;
    (void)WSAPoll(&pfd, 1, 3000);
    closesocket(s);
}

typedef struct {
    HANDLE hdir;
    SOCKET wsock;
} win_dir_watch_t;

static DWORD WINAPI win_dir_watch_thread(LPVOID arg) {
    win_dir_watch_t *w = (win_dir_watch_t *)arg;
    WSAEVENT close_ev = WSACreateEvent();
    HANDLE rdc_ev = CreateEventW(NULL, TRUE, FALSE, NULL);
    DWORD buf[2048];
    if (close_ev != WSA_INVALID_EVENT && rdc_ev != NULL) {
        (void)WSAEventSelect(w->wsock, close_ev, FD_CLOSE);
        for (;;) {
            OVERLAPPED ov;
            memset(&ov, 0, sizeof(ov));
            ov.hEvent = rdc_ev;
            ResetEvent(rdc_ev);
            DWORD bytes = 0;
            BOOL ok = ReadDirectoryChangesW(
                w->hdir,
                buf,
                (DWORD)sizeof(buf),
                FALSE,
                FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME |
                    FILE_NOTIFY_CHANGE_LAST_WRITE | FILE_NOTIFY_CHANGE_SIZE,
                &bytes,
                &ov,
                NULL);
            if (!ok) {
                DWORD err = GetLastError();
                if (err != ERROR_IO_PENDING) break;
            }
            HANDLE waits[2] = { rdc_ev, close_ev };
            DWORD wr = WaitForMultipleObjects(2, waits, FALSE, INFINITE);
            if (wr == WAIT_OBJECT_0) {
                if (!GetOverlappedResult(w->hdir, &ov, &bytes, FALSE)) break;
                char byte = 1;
                (void)send(w->wsock, &byte, 1, 0);
            } else {
                CancelIoEx(w->hdir, &ov);
                (void)GetOverlappedResult(w->hdir, &ov, &bytes, TRUE);
                break;
            }
        }
    }
    if (close_ev != WSA_INVALID_EVENT) WSACloseEvent(close_ev);
    if (rdc_ev != NULL) CloseHandle(rdc_ev);
    CloseHandle(w->hdir);
    closesocket(w->wsock);
    free(w);
    return 0;
}

int host_agy_watch(const char *dir) {
    if (!dir || !dir[0]) return -1;
    wchar_t *wdir = win_utf8_to_wide(dir);
    if (!wdir) return -1;
    HANDLE hdir = CreateFileW(
        wdir,
        FILE_LIST_DIRECTORY,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
        NULL);
    free(wdir);
    if (hdir == INVALID_HANDLE_VALUE) return -1;
    (void)SetHandleInformation(hdir, HANDLE_FLAG_INHERIT, 0);
    SOCKET sp[2];
    if (win_make_socketpair(sp, 1, 1) < 0) {
        CloseHandle(hdir);
        return -1;
    }
    win_dir_watch_t *w = (win_dir_watch_t *)malloc(sizeof(*w));
    if (!w) {
        CloseHandle(hdir);
        closesocket(sp[0]);
        closesocket(sp[1]);
        return -1;
    }
    w->hdir = hdir;
    w->wsock = sp[1];
    HANDLE th = CreateThread(NULL, 0, win_dir_watch_thread, w, 0, NULL);
    if (!th) {
        CloseHandle(hdir);
        closesocket(sp[0]);
        closesocket(sp[1]);
        free(w);
        return -1;
    }
    CloseHandle(th);
    return (int)sp[0];
}

int host_agy_changed(int fd) {
    if (fd < 0) return 0;
    SOCKET s = (SOCKET)(uintptr_t)fd;
    char events[4096];
    int changed = 0;
    for (;;) {
        int n = recv(s, events, (int)sizeof(events), 0);
        if (n > 0) {
            changed = 1;
            continue;
        }
        break;
    }
    return changed;
}

typedef struct win_awake_entry {
    int id;
    HANDLE req;
    struct win_awake_entry *next;
} win_awake_entry_t;

static SRWLOCK g_awake_lock = SRWLOCK_INIT;
static win_awake_entry_t *g_awake_list = NULL;
static int g_awake_next_id = 1;

int host_awake_spawn(int use_systemd) {
    (void)use_systemd;
    REASON_CONTEXT ctx;
    memset(&ctx, 0, sizeof(ctx));
    ctx.Version = POWER_REQUEST_CONTEXT_VERSION;
    ctx.Flags = POWER_REQUEST_CONTEXT_SIMPLE_STRING;
    ctx.Reason.SimpleReasonString = (LPWSTR)L"still.fail agents active";
    HANDLE req = PowerCreateRequest(&ctx);
    if (req == INVALID_HANDLE_VALUE || req == NULL) return -1;
    if (!PowerSetRequest(req, PowerRequestSystemRequired)) {
        CloseHandle(req);
        return -1;
    }
    win_awake_entry_t *e = (win_awake_entry_t *)malloc(sizeof(*e));
    if (!e) {
        (void)PowerClearRequest(req, PowerRequestSystemRequired);
        CloseHandle(req);
        return -1;
    }
    AcquireSRWLockExclusive(&g_awake_lock);
    int id = g_awake_next_id++;
    if (g_awake_next_id <= 0) g_awake_next_id = 1;
    e->id = id;
    e->req = req;
    e->next = g_awake_list;
    g_awake_list = e;
    ReleaseSRWLockExclusive(&g_awake_lock);
    return id;
}

void host_awake_release(int pid) {
    if (pid <= 0) return;
    HANDLE req = NULL;
    AcquireSRWLockExclusive(&g_awake_lock);
    win_awake_entry_t **pp = &g_awake_list;
    while (*pp) {
        if ((*pp)->id == pid) {
            win_awake_entry_t *dead = *pp;
            *pp = dead->next;
            req = dead->req;
            free(dead);
            break;
        }
        pp = &(*pp)->next;
    }
    ReleaseSRWLockExclusive(&g_awake_lock);
    if (req != NULL) {
        (void)PowerClearRequest(req, PowerRequestSystemRequired);
        CloseHandle(req);
    }
}

int host_unix_socket_listening(const char *path) {
    (void)path;
    return 0;
}

int host_unix_listen_0600(const char *path) {
    (void)path;
    return -1;
}

void host_tcp_reset_close(int fd) {
    if (fd >= 0) closesocket((SOCKET)(uintptr_t)fd);
}

int host_tcp_dial_ip_nb(const char *ip, int port) {
    (void)ip;
    (void)port;
    return -1;
}

int host_tcp_so_error(int fd) {
    (void)fd;
    return -1;
}

int host_tcp_peer_ip(int fd, char *out, int cap) {
    (void)fd;
    (void)out;
    (void)cap;
    return -1;
}

int host_tcp_listen_v6_loopback(int *out_port) {
    if (out_port) *out_port = 0;
    return -1;
}

int host_self_exe_path(char *out, int cap) {
    if (!out || cap <= 1) return -1;
    wchar_t wbuf[4096];
    DWORD n = GetModuleFileNameW(NULL, wbuf, (DWORD)(sizeof(wbuf) / sizeof(wbuf[0])));
    if (n == 0 || n >= (DWORD)(sizeof(wbuf) / sizeof(wbuf[0]))) return -1;
    int ulen = WideCharToMultiByte(CP_UTF8, 0, wbuf, (int)n, out, cap - 1, NULL, NULL);
    if (ulen <= 0 || ulen >= cap) return -1;
    out[ulen] = '\0';
    return ulen;
}

#else
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <unistd.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#include <pthread.h>
#include <sys/event.h>
#else
#include <sys/inotify.h>
#include <sys/syscall.h>
#endif

#ifdef __APPLE__
static int make_nb_socketpair(int sp[2]) {
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sp) < 0) return -1;
    int yes = 1;
    for (int i = 0; i < 2; ++i) {
        int fl = fcntl(sp[i], F_GETFL, 0);
        if (fcntl(sp[i], F_SETFD, FD_CLOEXEC) < 0 || fl < 0 || fcntl(sp[i], F_SETFL, fl | O_NONBLOCK) < 0) {
            close(sp[0]);
            close(sp[1]);
            return -1;
        }
        (void)setsockopt(sp[i], SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
    }
    return 0;
}

typedef struct {
    int kq;
    int wfd;
    int extra_fd;
    int oneshot;
} kq_bridge_t;

static void *kq_bridge_thread(void *arg) {
    kq_bridge_t *b = (kq_bridge_t *)arg;
    struct kevent evs[8];
    for (;;) {
        int n = kevent(b->kq, NULL, 0, evs, 8, NULL);
        if (n < 0) {
            if (errno == EINTR) continue;
            break;
        }
        int closed = 0, triggered = 0;
        for (int i = 0; i < n; ++i) {
            if (evs[i].filter == EVFILT_READ && (int)evs[i].ident == b->wfd) {
                if (evs[i].flags & (EV_EOF | EV_ERROR)) closed = 1;
            } else {
                triggered = 1;
            }
        }
        if (closed) break;
        if (triggered) {
            unsigned char byte = 1;
            ssize_t r = send(b->wfd, &byte, 1, 0);
            (void)r;
            if (b->oneshot) break;
        }
    }
    if (b->extra_fd >= 0) close(b->extra_fd);
    close(b->wfd);
    close(b->kq);
    free(b);
    return NULL;
}

static int start_kq_bridge(int kq, int extra_fd, int oneshot) {
    int sp[2];
    if (make_nb_socketpair(sp) < 0) {
        if (extra_fd >= 0) close(extra_fd);
        close(kq);
        return -1;
    }
    struct kevent ev;
    EV_SET(&ev, (uintptr_t)sp[1], EVFILT_READ, EV_ADD | EV_ENABLE, 0, 0, NULL);
    if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) {
        close(sp[0]); close(sp[1]);
        if (extra_fd >= 0) close(extra_fd);
        close(kq);
        return -1;
    }
    kq_bridge_t *b = (kq_bridge_t *)malloc(sizeof(*b));
    if (!b) {
        close(sp[0]); close(sp[1]);
        if (extra_fd >= 0) close(extra_fd);
        close(kq);
        return -1;
    }
    b->kq = kq;
    b->wfd = sp[1];
    b->extra_fd = extra_fd;
    b->oneshot = oneshot;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    pthread_t th;
    int rc = pthread_create(&th, &attr, kq_bridge_thread, b);
    pthread_attr_destroy(&attr);
    if (rc != 0) {
        free(b);
        close(sp[0]); close(sp[1]);
        if (extra_fd >= 0) close(extra_fd);
        close(kq);
        return -1;
    }
    return sp[0];
}
#endif

/* Only the runner named in the ready message may accept this connection. */
int host_runner_connect(const char *path, int runner) {
    struct sockaddr_un addr = { .sun_family = AF_UNIX };
    if (!path || strlen(path) >= sizeof addr.sun_path) return -1;
    strcpy(addr.sun_path, path);
#ifdef __APPLE__
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    int yes = 1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0) { close(fd); return -1; }
    (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
    struct timeval timeout = { .tv_sec = 2 };
    pid_t peer_pid = 0;
    socklen_t pid_len = sizeof peer_pid;
    uid_t peer_uid = (uid_t)-1;
    gid_t peer_gid = (gid_t)-1;
    if (setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof timeout) < 0 ||
        connect(fd, (struct sockaddr *)&addr, sizeof addr) < 0 ||
        getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &peer_pid, &pid_len) < 0 ||
        getpeereid(fd, &peer_uid, &peer_gid) < 0 ||
        (int)peer_pid != runner || peer_uid != geteuid()) {
        close(fd);
        return -1;
    }
#else
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return -1;
    struct timeval timeout = { .tv_sec = 2 };
    struct ucred peer;
    socklen_t len = sizeof peer;
    if (setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, sizeof timeout) < 0 ||
        connect(fd, (struct sockaddr *)&addr, sizeof addr) < 0 ||
        getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &len) < 0 ||
        peer.pid != runner || peer.uid != geteuid()) {
        close(fd);
        return -1;
    }
#endif
    return fd;
}

int host_runner_write(int fd, const char *line, long length) {
    while (length > 0) {
#ifdef MSG_NOSIGNAL
        ssize_t n = send(fd, line, length, MSG_NOSIGNAL);
#else
        ssize_t n = send(fd, line, length, 0);
#endif
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return -1;
        line += n;
        length -= n;
    }
    return 0;
}

long host_runner_read_timeout(int fd, char *buf, long cap, long timeout_ms) {
    if (fd < 0 || !buf || cap <= 0) return -2;
    if (timeout_ms < 0) timeout_ms = 0;
    struct pollfd pfd;
    pfd.fd = fd;
    pfd.events = POLLIN;
    pfd.revents = 0;
    int rc;
    do {
        rc = poll(&pfd, 1, (int)(timeout_ms > 60000 ? 60000 : timeout_ms));
    } while (rc < 0 && errno == EINTR);
    if (rc == 0) return -1;
    if (rc < 0) return -2;
    ssize_t n;
    do {
        n = recv(fd, buf, (size_t)(cap > 65536 ? 65536 : cap), 0);
    } while (n < 0 && errno == EINTR);
    if (n > 0) return (long)n;
    if (n == 0) return 0;
    if (errno == EAGAIN || errno == EWOULDBLOCK) return -1;
    return -2;
}

/* Wait for the authenticated runner to drop its manifest before another
 * runner with the same session ID can be started. The protocol's "done"
 * request is asynchronous while the CLI still has pipes to drain. */
int host_agent_exit_handle(int pid) {
    if (pid <= 0) return -1;
#ifdef __APPLE__
    int kq = kqueue();
    if (kq < 0) return -1;
    if (fcntl(kq, F_SETFD, FD_CLOEXEC) < 0) { close(kq); return -1; }
    struct kevent ev;
    EV_SET(&ev, (uintptr_t)pid, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
    if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) {
        int gone = errno == ESRCH;
        close(kq);
        if (!gone) return -1;
        int sp[2];
        if (make_nb_socketpair(sp) < 0) return -1;
        unsigned char byte = 1;
        ssize_t r = send(sp[1], &byte, 1, 0);
        (void)r;
        close(sp[1]);
        return sp[0];
    }
    return start_kq_bridge(kq, -1, 1);
#else
    return syscall(SYS_pidfd_open, pid, 0);
#endif
}

int host_runner_exit_handle(int fd) {
#ifdef __APPLE__
    pid_t peer_pid = 0;
    socklen_t len = sizeof peer_pid;
    if (getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &peer_pid, &len) < 0 || peer_pid <= 0)
        return -1;
    return host_agent_exit_handle((int)peer_pid);
#else
    struct ucred peer;
    socklen_t len = sizeof peer;
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &len) < 0)
        return -1;
    return host_agent_exit_handle(peer.pid);
#endif
}

void host_runner_wait_exit(int fd) {
    if (fd < 0) return;
    struct pollfd done = { .fd = fd, .events = POLLIN };
    int n;
    do { n = poll(&done, 1, 3000); } while (n < 0 && errno == EINTR);
    close(fd);
}

int host_agy_watch(const char *dir) {
#ifdef __APPLE__
    int dfd = open(dir, O_EVTONLY | O_CLOEXEC);
    if (dfd < 0) return -1;
    int kq = kqueue();
    if (kq < 0) { close(dfd); return -1; }
    if (fcntl(kq, F_SETFD, FD_CLOEXEC) < 0) { close(dfd); close(kq); return -1; }
    struct kevent ev;
    unsigned int fflags = NOTE_WRITE | NOTE_EXTEND | NOTE_ATTRIB | NOTE_LINK | NOTE_RENAME | NOTE_DELETE | NOTE_REVOKE;
    EV_SET(&ev, (uintptr_t)dfd, EVFILT_VNODE, EV_ADD | EV_CLEAR, fflags, 0, NULL);
    if (kevent(kq, &ev, 1, NULL, 0, NULL) < 0) {
        close(dfd);
        close(kq);
        return -1;
    }
    return start_kq_bridge(kq, dfd, 0);
#else
    int fd = inotify_init1(IN_CLOEXEC | IN_NONBLOCK);
    if (fd < 0) return -1;
    if (inotify_add_watch(fd, dir, IN_MOVED_TO | IN_CLOSE_WRITE | IN_DELETE_SELF) < 0) {
        close(fd);
        return -1;
    }
    return fd;
#endif
}

int host_agy_changed(int fd) {
    char events[4096];
    int changed = 0;
    while (read(fd, events, sizeof events) > 0) changed = 1;
    return changed;
}

#include <dirent.h>
#include <fcntl.h>
#include <signal.h>
#include <stdlib.h>
#include <sys/wait.h>
#ifdef __APPLE__
#include <spawn.h>
extern char **environ;
#else
#include <pthread.h>
static void close_inherited_fds_from_3(void) {
    DIR *d = opendir("/proc/self/fd");
    if (d != NULL) {
        int dfd = dirfd(d);
        struct dirent *ent;
        while ((ent = readdir(d)) != NULL) {
            if (ent->d_name[0] < '0' || ent->d_name[0] > '9') continue;
            char *end = NULL;
            long fd = strtol(ent->d_name, &end, 10);
            if (end && *end == '\0' && fd >= 3 && fd != dfd && fd <= 2147483647L) {
                close((int)fd);
            }
        }
        closedir(d);
        return;
    }
    long maxfd = sysconf(_SC_OPEN_MAX);
    if (maxfd < 0) maxfd = 4096;
    if (maxfd > 65536) maxfd = 65536;
    for (int fd = 3; fd < (int)maxfd; fd++) close(fd);
}
#endif

/* The machine held awake for as long as this process lives, never longer (platform/unix.ts `holdAwake`): on Linux
 * systemd-inhibit around a `cat` of a pipe whose one writer is this process, so however it ends (stopped, a crash, a
 * SIGKILL, the actor watch ending it) the pipe closes, `cat` ends and the inhibitor with it; on macOS caffeinate
 * waiting on this process (-w). Before, a station that ended without its stop left a `sleep 86400` (Linux) or a
 * caffeinate with no end (macOS) holding the machine, one more for each such end. */
#ifndef __APPLE__
#define AWAKE_PIPES_MOST 8
static pthread_mutex_t awake_pipes_lock = PTHREAD_MUTEX_INITIALIZER;
static int awake_pipe_pid[AWAKE_PIPES_MOST];
static int awake_pipe_fd[AWAKE_PIPES_MOST];

static int awake_pipe_keep(int pid, int fd) {
    int kept = 0;
    pthread_mutex_lock(&awake_pipes_lock);
    for (int i = 0; i < AWAKE_PIPES_MOST; i++) {
        if (awake_pipe_pid[i] <= 0) { awake_pipe_pid[i] = pid; awake_pipe_fd[i] = fd; kept = 1; break; }
    }
    pthread_mutex_unlock(&awake_pipes_lock);
    return kept;
}

static void awake_pipe_close(int pid) {
    int fd = -1;
    pthread_mutex_lock(&awake_pipes_lock);
    for (int i = 0; i < AWAKE_PIPES_MOST; i++) {
        if (awake_pipe_pid[i] == pid) { fd = awake_pipe_fd[i]; awake_pipe_pid[i] = 0; awake_pipe_fd[i] = -1; break; }
    }
    pthread_mutex_unlock(&awake_pipes_lock);
    if (fd >= 0) close(fd);
}
#endif

int host_awake_spawn(int use_systemd) {
#ifdef __APPLE__
    posix_spawn_file_actions_t fa;
    posix_spawnattr_t attr;
    if (posix_spawn_file_actions_init(&fa) != 0) return -1;
    if (posix_spawnattr_init(&attr) != 0) {
        posix_spawn_file_actions_destroy(&fa);
        return -1;
    }
    sigset_t empty;
    sigemptyset(&empty);
    int rc = posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDWR, 0) ||
             posix_spawn_file_actions_addopen(&fa, 1, "/dev/null", O_RDWR, 0) ||
             posix_spawn_file_actions_addopen(&fa, 2, "/dev/null", O_RDWR, 0) ||
             posix_spawnattr_setsigmask(&attr, &empty) ||
             posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSID | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_CLOEXEC_DEFAULT);
    pid_t pid = -1;
    if (rc == 0) {
        if (use_systemd) {
            /* (no systemd on macOS: a pipe is Linux's way, kept to one place) */
            rc = -1;
        } else {
            char self[24];
            snprintf(self, sizeof self, "%d", (int)getpid());
            char *argv[] = { "caffeinate", "-i", "-w", self, NULL };
            rc = posix_spawnp(&pid, "caffeinate", &fa, &attr, argv, environ);
        }
    }
    posix_spawnattr_destroy(&attr);
    posix_spawn_file_actions_destroy(&fa);
    return rc == 0 ? (int)pid : -1;
#else
    if (!use_systemd) return -1;
    int fds[2];
    if (pipe2(fds, O_CLOEXEC) != 0) return -1;
    pid_t pid = fork();
    if (pid < 0) {
        close(fds[0]);
        close(fds[1]);
        return -1;
    }
    if (pid == 0) {
        setsid();
        sigset_t empty;
        sigemptyset(&empty);
        sigprocmask(SIG_SETMASK, &empty, NULL);
        /* (the pipe's reader as stdin, kept over exec: dup2 onto itself would leave it close-on-exec) */
        if (fds[0] == 0 ? fcntl(0, F_SETFD, 0) != 0 : dup2(fds[0], 0) != 0) _exit(127);
        int devnull = open("/dev/null", O_RDWR);
        if (devnull >= 0) {
            dup2(devnull, 1);
            dup2(devnull, 2);
            if (devnull > 2) close(devnull);
        }
        close_inherited_fds_from_3();
        char *argv[] = { "systemd-inhibit", "--what=idle:sleep", "--who=still.fail", "--why=still.fail agents are working", "--mode=block", "cat", NULL };
        execvp("systemd-inhibit", argv);
        _exit(127);
    }
    close(fds[0]);
    if (!awake_pipe_keep((int)pid, fds[1])) {
        /* (more holders than kept: this one ends at once rather than outlive the process) */
        close(fds[1]);
    }
    return (int)pid;
#endif
}

void host_awake_release(int pid) {
    if (pid <= 0) return;
#ifndef __APPLE__
    awake_pipe_close(pid);
#endif
    kill(-pid, SIGTERM);
    kill(pid, SIGTERM);
    for (int i = 0; i < 40; i++) {
        int st = 0;
        pid_t r = waitpid(pid, &st, WNOHANG);
        if (r == pid || r < 0) return;
        usleep(25000);
    }
    kill(-pid, SIGKILL);
    kill(pid, SIGKILL);
    int st = 0;
    waitpid(pid, &st, 0);
}

/* Verifies that `path` is a live, owner-only (0600), non-symlink AF_UNIX socket actively accepting connections
 * from a listener owned by the same effective UID (used to gate the Agy CONNECT proxy on `<data>/run/mcp.sock`). */
int host_unix_socket_listening(const char *path) {
    if (!path || !path[0]) return 0;
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(path) >= sizeof(addr.sun_path)) return 0;
    struct stat st;
    if (lstat(path, &st) != 0) return 0;
    if (!S_ISSOCK(st.st_mode)) return 0;
    if (st.st_uid != geteuid()) return 0;
    if ((st.st_mode & 0077) != 0) return 0;
    strcpy(addr.sun_path, path);
#ifdef __APPLE__
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return 0;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0) { close(fd); return 0; }
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl < 0 || fcntl(fd, F_SETFL, fl | O_NONBLOCK) < 0) { close(fd); return 0; }
#else
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return 0;
#endif
    int rc = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
    int ok = 0;
    if (rc == 0) {
        ok = 1;
    } else if (errno == EINPROGRESS) {
        struct pollfd pfd = { .fd = fd, .events = POLLOUT };
        int pr;
        do { pr = poll(&pfd, 1, 500); } while (pr < 0 && errno == EINTR);
        if (pr > 0) {
            int err = 0;
            socklen_t elen = sizeof(err);
            if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &elen) == 0 && err == 0) ok = 1;
        }
    }
    if (ok) {
#ifdef __APPLE__
        uid_t peer_uid = (uid_t)-1;
        gid_t peer_gid = (gid_t)-1;
        if (getpeereid(fd, &peer_uid, &peer_gid) < 0 || peer_uid != geteuid()) ok = 0;
#else
        struct ucred peer;
        socklen_t plen = sizeof(peer);
        if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &plen) < 0 || peer.uid != geteuid()) ok = 0;
#endif
    }
    close(fd);
    return ok;
}

/* Binds a non-blocking, FD_CLOEXEC, owner-only (0600) AF_UNIX listener at `path` (POSIX). */
int host_unix_listen_0600(const char *path) {
    if (!path || !path[0]) return -1;
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    if (strlen(path) >= sizeof(addr.sun_path)) return -1;
    strcpy(addr.sun_path, path);
    (void)unlink(path);
#ifdef __APPLE__
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0) { close(fd); return -1; }
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl < 0 || fcntl(fd, F_SETFL, fl | O_NONBLOCK) < 0) { close(fd); return -1; }
#else
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -1;
#endif
    mode_t prev = umask(0177);
    int brc = bind(fd, (struct sockaddr *)&addr, (socklen_t)sizeof(addr));
    (void)umask(prev);
    if (brc != 0 || chmod(path, 0600) != 0 || listen(fd, 8) != 0) {
        close(fd);
        (void)unlink(path);
        return -1;
    }
    return fd;
}

void host_tcp_reset_close(int fd) {
    if (fd < 0) return;
    struct linger lg;
    lg.l_onoff = 1;
    lg.l_linger = 0;
    (void)setsockopt(fd, SOL_SOCKET, SO_LINGER, &lg, (socklen_t)sizeof(lg));
    close(fd);
}

/* Non-blocking dual-stack TCP connect to a resolved numeric IPv4 or IPv6 literal.
 * Returns >= 0 connected or EINPROGRESS socket fd (FD_CLOEXEC, O_NONBLOCK, TCP_NODELAY), or -1 on error. */
int host_tcp_dial_ip_nb(const char *ip, int port) {
    if (!ip || !ip[0] || port < 1 || port > 65535) return -1;
    struct sockaddr_storage ss;
    memset(&ss, 0, sizeof(ss));
    socklen_t slen = 0;
    int family = -1;
    struct in_addr v4;
    struct in6_addr v6;
    if (inet_pton(AF_INET, ip, &v4) == 1) {
        struct sockaddr_in *in = (struct sockaddr_in *)&ss;
        in->sin_family = AF_INET;
        in->sin_port = htons((uint16_t)port);
        in->sin_addr = v4;
        slen = (socklen_t)sizeof(*in);
        family = AF_INET;
    } else if (inet_pton(AF_INET6, ip, &v6) == 1) {
        struct sockaddr_in6 *in6 = (struct sockaddr_in6 *)&ss;
        in6->sin6_family = AF_INET6;
        in6->sin6_port = htons((uint16_t)port);
        in6->sin6_addr = v6;
        slen = (socklen_t)sizeof(*in6);
        family = AF_INET6;
    } else {
        return -1;
    }
#ifdef __APPLE__
    int fd = socket(family, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0) { close(fd); return -1; }
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl < 0 || fcntl(fd, F_SETFL, fl | O_NONBLOCK) < 0) { close(fd); return -1; }
    int yes = 1;
    (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes));
#else
    int fd = socket(family, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -1;
    int yes = 1;
#endif
    (void)setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &yes, sizeof(yes));
    int rc = connect(fd, (struct sockaddr *)&ss, slen);
    if (rc == 0 || errno == EINPROGRESS) return fd;
    close(fd);
    return -1;
}

int host_tcp_so_error(int fd) {
    if (fd < 0) return -1;
    int err = 0;
    socklen_t len = (socklen_t)sizeof(err);
    if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) != 0) return -1;
    return err;
}

int host_tcp_peer_ip(int fd, char *out, int cap) {
    if (fd < 0 || !out || cap < 2) return -1;
    struct sockaddr_storage ss;
    socklen_t slen = (socklen_t)sizeof(ss);
    if (getpeername(fd, (struct sockaddr *)&ss, &slen) != 0) return -1;
    const void *addr = NULL;
    if (ss.ss_family == AF_INET) addr = &((struct sockaddr_in *)&ss)->sin_addr;
    else if (ss.ss_family == AF_INET6) addr = &((struct sockaddr_in6 *)&ss)->sin6_addr;
    else return -1;
    if (!inet_ntop(ss.ss_family, addr, out, (socklen_t)cap)) return -1;
    return (int)strlen(out);
}

int host_tcp_listen_v6_loopback(int *out_port) {
    if (out_port) *out_port = 0;
#ifdef __APPLE__
    int fd = socket(AF_INET6, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0) { close(fd); return -1; }
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl < 0 || fcntl(fd, F_SETFL, fl | O_NONBLOCK) < 0) { close(fd); return -1; }
#else
    int fd = socket(AF_INET6, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -1;
#endif
    int yes = 1;
    (void)setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &yes, sizeof(yes));
    (void)setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
    struct sockaddr_in6 addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin6_family = AF_INET6;
    addr.sin6_addr = in6addr_loopback;
    addr.sin6_port = 0;
    if (bind(fd, (struct sockaddr *)&addr, (socklen_t)sizeof(addr)) != 0 || listen(fd, 16) != 0) {
        close(fd);
        return -1;
    }
    socklen_t alen = (socklen_t)sizeof(addr);
    if (getsockname(fd, (struct sockaddr *)&addr, &alen) != 0) {
        close(fd);
        return -1;
    }
    if (out_port) *out_port = (int)ntohs(addr.sin6_port);
    return fd;
}

int host_self_exe_path(char *out, int cap) {
    if (!out || cap <= 1) return -1;
#ifdef __APPLE__
    char raw[PATH_MAX];
    uint32_t sz = (uint32_t)sizeof(raw);
    if (_NSGetExecutablePath(raw, &sz) != 0) return -1;
    char resolved[PATH_MAX];
    const char *src = realpath(raw, resolved) ? resolved : raw;
    size_t len = strlen(src);
    if (len == 0 || (int)len >= cap) return -1;
    memcpy(out, src, len + 1);
    return (int)len;
#else
    ssize_t n = readlink("/proc/self/exe", out, (size_t)(cap - 1));
    if (n <= 0 || n >= (ssize_t)(cap - 1)) return -1;
    out[n] = '\0';
    return (int)n;
#endif
}

#endif

// A child's exit taken without waiting (rig_downgrade.pion) and a file linked under a second name (agent_transcripts.pion).
#ifdef _WIN32
// Windows keeps no zombie to take: a process's object goes with its last handle.
int host_reap_nohang(int pid) { (void)pid; return 0; }

int host_hard_link(const char *from, const char *to) {
    wchar_t *wfrom = win_utf8_to_wide(from), *wto = win_utf8_to_wide(to);
    int rc = wfrom && wto && CreateHardLinkW(wto, wfrom, NULL) ? 0 : -1;
    free(wfrom);
    free(wto);
    return rc;
}
#else
#include <sys/wait.h>
#include <unistd.h>
int host_reap_nohang(int pid) { return waitpid(pid, NULL, WNOHANG); }
int host_hard_link(const char *from, const char *to) { return link(from, to); }
#endif


typedef struct sqlite3 sqlite3;
typedef struct sqlite3_api_routines sqlite3_api_routines;
extern int sqlite3_open(const char *filename, sqlite3 **ppDb);
extern int sqlite3_close(sqlite3 *db);
extern int sqlite3_exec(sqlite3 *db, const char *sql, int (*callback)(void *, int, char **, char **), void *arg, char **errmsg);
extern int sqlite3_busy_handler(sqlite3 *db, int (*handler)(void *, int), void *arg);
extern int sqlite3_auto_extension(void (*xEntryPoint)(void));
extern int sqlite3_cancel_auto_extension(void (*xEntryPoint)(void));
static sqlite3 *r3reader, *r3writer;
static int r3committed;
static int r3capture(sqlite3 *db, char **err, const sqlite3_api_routines *api) { (void)err; (void)api; r3reader = db; return 0; }
int r3capture_next(void) { return sqlite3_auto_extension((void (*)(void))r3capture); }
static int r3release(void *arg, int retry) {
  (void)arg;
  if (retry || r3committed) return 0;
  r3committed = (sqlite3_exec(r3writer, "COMMIT", 0, 0, 0) == 0);
  return r3committed;
}
int r3arm(const char *path) {
  sqlite3_cancel_auto_extension((void (*)(void))r3capture);
  r3committed = 0;
  if (!r3reader || sqlite3_open(path, &r3writer) != 0) return 7;
  if (sqlite3_exec(r3writer, "BEGIN IMMEDIATE;INSERT INTO pins VALUES('person','eligible',1)", 0, 0, 0) != 0) return 8;
  return sqlite3_busy_handler(r3reader, r3release, 0);
}
int r3finish(void) { sqlite3_close(r3writer); r3writer = 0; r3reader = 0; return r3committed; }
