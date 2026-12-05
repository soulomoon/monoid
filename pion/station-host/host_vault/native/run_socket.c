#ifdef _WIN32
// Windows: a grant's private directory under the user's temporary directory, its DACL this user's alone (0700). An SSH
// grant's agent is what Windows' ssh finds by SSH_AUTH_SOCK (station/src/platform/windows.ts `sshAgentEndpoint`): a
// local-only named pipe `\\.\pipe\sf-ssh-…` (PIPE_REJECT_REMOTE_CLIENTS, FILE_FLAG_FIRST_PIPE_INSTANCE, this user's
// alone), each client carried to the grant's own AF_UNIX listener in the private directory, which run_socket.pion
// serves as it serves the Unix socket.
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <afunix.h>
#include <windows.h>
#include <bcrypt.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

extern void *host_owner_only_security(void);

static wchar_t *vault_wide(const char *utf8) {
    int n = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, -1, NULL, 0);
    if (n <= 0) return NULL;
    wchar_t *w = malloc((size_t)n * sizeof(wchar_t));
    if (w && MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, -1, w, n) != n) { free(w); w = NULL; }
    return w;
}

static char *vault_utf8(const wchar_t *w) {
    int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
    if (n <= 0) return NULL;
    char *s = malloc((size_t)n);
    if (s && WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, NULL, NULL) != n) { free(s); s = NULL; }
    return s;
}

static int vault_random_hex(wchar_t *out, size_t bytes) {
    unsigned char raw[16];
    if (bytes > sizeof raw || !BCRYPT_SUCCESS(BCryptGenRandom(NULL, raw, (ULONG)bytes, BCRYPT_USE_SYSTEM_PREFERRED_RNG)))
        return 0;
    static const wchar_t hex[] = L"0123456789abcdef";
    for (size_t i = 0; i < bytes; ++i) {
        out[2 * i] = hex[raw[i] >> 4];
        out[2 * i + 1] = hex[raw[i] & 15];
    }
    out[2 * bytes] = L'\0';
    return 1;
}

char *vault_private_directory(void) {
    wchar_t tmp[MAX_PATH + 1];
    DWORD n = GetTempPathW(MAX_PATH + 1, tmp);
    if (n == 0 || n > MAX_PATH) return NULL;
    wchar_t path[MAX_PATH + 32], tag[17];
    if (!vault_random_hex(tag, 6)) return NULL;
    if (_snwprintf(path, sizeof path / sizeof path[0], L"%lssf-vault-%ls", tmp, tag) < 0) return NULL;
    path[sizeof path / sizeof path[0] - 1] = L'\0';
    void *sd = host_owner_only_security();
    if (!sd) return NULL;
    SECURITY_ATTRIBUTES sa = { sizeof sa, sd, FALSE };
    BOOL made = CreateDirectoryW(path, &sa);
    LocalFree(sd);
    if (!made) return NULL;
    char *result = vault_utf8(path);
    if (!result) RemoveDirectoryW(path);
    return result;
}

// Removes the (emptied) private directory: 0, else -1.
int vault_remove_directory(const char *path) {
    wchar_t *w = vault_wide(path);
    int rc = w && RemoveDirectoryW(w) ? 0 : -1;
    free(w);
    return rc;
}

// One SSH grant's pipe and what carries its clients: `unix_path` the AF_UNIX listener's, `stop` set once its run ends.
typedef struct {
    int listener;
    wchar_t pipe_name[64];
    char unix_path[sizeof(((struct sockaddr_un *)0)->sun_path)];
    HANDLE first;   // the pipe's first instance, made before its name is told
    HANDLE stop;
    HANDLE thread;
    LONG live;      // the bridge's thread and each client's: the last to end sets `gone`
    HANDLE gone;
} vault_bridge;

typedef struct {
    HANDLE pipe;
    vault_bridge *bridge;  // (kept until its last client ended: vault_listener_done waits for `gone`)
} vault_client;

static void vault_bridge_leave(vault_bridge *b) {
    if (InterlockedDecrement(&b->live) == 0) SetEvent(b->gone);
}

#define VAULT_BRIDGES 16
static SRWLOCK vault_bridges_lock = SRWLOCK_INIT;
static vault_bridge *vault_bridges[VAULT_BRIDGES];

static HANDLE vault_pipe_instance(const wchar_t *name, int first) {
    void *sd = host_owner_only_security();
    if (!sd) return INVALID_HANDLE_VALUE;
    SECURITY_ATTRIBUTES sa = { sizeof sa, sd, FALSE };
    HANDLE p = CreateNamedPipeW(name, PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | (first ? FILE_FLAG_FIRST_PIPE_INSTANCE : 0),
                                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                                PIPE_UNLIMITED_INSTANCES, 64 * 1024, 64 * 1024, 0, &sa);
    LocalFree(sd);
    return p;
}

// Writes all of `n` bytes to the overlapped pipe, waiting for each write (or the stop).
static int vault_pipe_write(HANDLE pipe, HANDLE stop, const char *p, DWORD n) {
    OVERLAPPED ov;
    HANDLE done = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!done) return 0;
    int ok = 1;
    while (ok && n > 0) {
        memset(&ov, 0, sizeof ov);
        ov.hEvent = done;
        DWORD wrote = 0;
        if (!WriteFile(pipe, p, n, NULL, &ov) && GetLastError() != ERROR_IO_PENDING) { ok = 0; break; }
        HANDLE waits[2] = { stop, done };  // (the stop first: both set, it is the stop)
        if (WaitForMultipleObjects(2, waits, FALSE, INFINITE) != WAIT_OBJECT_0 + 1) {
            CancelIoEx(pipe, &ov);
            GetOverlappedResult(pipe, &ov, &wrote, TRUE);
            ok = 0;
            break;
        }
        if (!GetOverlappedResult(pipe, &ov, &wrote, FALSE) || wrote == 0) { ok = 0; break; }
        p += wrote;
        n -= wrote;
    }
    CloseHandle(done);
    return ok;
}

// Sends all of `n` bytes on the (non-blocking) socket, waiting (the stop first) for room on `ev`'s FD_WRITE; an
// FD_READ or FD_CLOSE taken meanwhile is left in `*told` for the carrying loop, which reads on its next turn.
static int vault_sock_send(SOCKET s, WSAEVENT ev, HANDLE stop, const char *p, int n, long *told) {
    while (n > 0) {
        int sent = send(s, p, n, 0);
        if (sent > 0) { p += sent; n -= sent; continue; }
        if (sent == SOCKET_ERROR && WSAGetLastError() == WSAEWOULDBLOCK) {
            HANDLE waits[2] = { stop, ev };
            if (WaitForMultipleObjects(2, waits, FALSE, 30000) != WAIT_OBJECT_0 + 1) return 0;
            WSANETWORKEVENTS what;
            if (WSAEnumNetworkEvents(s, ev, &what) != 0) return 0;
            *told |= what.lNetworkEvents & (FD_READ | FD_CLOSE);
            continue;
        }
        return 0;
    }
    return 1;
}

// One client: its pipe carried to a connection of the grant's AF_UNIX listener and back until either side ends.
static DWORD WINAPI vault_client_run(LPVOID arg) {
    vault_client *c = arg;
    HANDLE stop = c->bridge->stop;
    SOCKET s = WSASocketW(AF_UNIX, SOCK_STREAM, 0, NULL, 0, WSA_FLAG_NO_HANDLE_INHERIT);
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof addr);
    addr.sun_family = AF_UNIX;
    memcpy(addr.sun_path, c->bridge->unix_path, sizeof addr.sun_path);
    WSAEVENT sev = WSA_INVALID_EVENT;
    HANDLE rev = CreateEventW(NULL, TRUE, FALSE, NULL);
    char *buf = malloc(2 * 16384);
    if (s != INVALID_SOCKET && rev && buf && connect(s, (struct sockaddr *)&addr, (int)sizeof addr) == 0 &&
        (sev = WSACreateEvent()) != WSA_INVALID_EVENT && WSAEventSelect(s, sev, FD_READ | FD_WRITE | FD_CLOSE) == 0) {
        char *from_pipe = buf, *from_sock = buf + 16384;
        OVERLAPPED rov;
        int reading = 0, open = 1;
        long told = 0;  // (socket events a send took: read on the next turn without waiting)
        while (open) {
            if (!reading) {
                memset(&rov, 0, sizeof rov);
                rov.hEvent = rev;
                if (!ReadFile(c->pipe, from_pipe, 16384, NULL, &rov) && GetLastError() != ERROR_IO_PENDING) break;
                reading = 1;
            }
            HANDLE waits[3] = { stop, rev, sev };  // (the stop first: both set, it is the stop)
            DWORD got = told ? WAIT_OBJECT_0 + 2 : WaitForMultipleObjects(3, waits, FALSE, INFINITE);
            if (got == WAIT_OBJECT_0 + 1) {
                DWORD n = 0;
                reading = 0;
                if (!GetOverlappedResult(c->pipe, &rov, &n, FALSE) || n == 0) break;  // (the client went)
                if (!vault_sock_send(s, sev, stop, from_pipe, (int)n, &told)) break;
            } else if (got == WAIT_OBJECT_0 + 2) {
                if (WaitForSingleObject(stop, 0) == WAIT_OBJECT_0) break;
                WSANETWORKEVENTS what;
                if (!told && WSAEnumNetworkEvents(s, sev, &what) != 0) break;
                told = 0;
                for (;;) {
                    int n = recv(s, from_sock, 16384, 0);
                    if (n > 0) {
                        if (!vault_pipe_write(c->pipe, stop, from_sock, (DWORD)n)) { open = 0; break; }
                        continue;
                    }
                    if (n == 0 || WSAGetLastError() != WSAEWOULDBLOCK) open = 0;
                    break;
                }
            } else {
                break;
            }
        }
        if (reading) {
            DWORD n = 0;
            CancelIoEx(c->pipe, &rov);
            GetOverlappedResult(c->pipe, &rov, &n, TRUE);
        }
    }
    if (sev != WSA_INVALID_EVENT) { WSAEventSelect(s, NULL, 0); WSACloseEvent(sev); }
    if (s != INVALID_SOCKET) closesocket(s);
    if (rev) CloseHandle(rev);
    free(buf);
    // (closed, not disconnected or flushed: what was written stays for the client to read before its end, and no
    // client that reads nothing holds this thread, or the run's end, on a flush)
    CloseHandle(c->pipe);
    vault_bridge_leave(c->bridge);
    free(c);
    return 0;
}

// The pipe's clients taken one at a time (a new instance waiting before the last is handed on), until the stop.
static DWORD WINAPI vault_bridge_run(LPVOID arg) {
    vault_bridge *b = arg;
    HANDLE pipe = b->first;
    HANDLE connected = CreateEventW(NULL, TRUE, FALSE, NULL);
    while (connected && pipe != INVALID_HANDLE_VALUE) {
        OVERLAPPED ov;
        memset(&ov, 0, sizeof ov);
        ResetEvent(connected);
        ov.hEvent = connected;
        int ok = ConnectNamedPipe(pipe, &ov);
        DWORD why = ok ? 0 : GetLastError();
        if (why == ERROR_PIPE_CONNECTED) ok = 1;
        if (why == ERROR_IO_PENDING) {
            HANDLE waits[2] = { connected, b->stop };
            DWORD n = 0;
            if (WaitForMultipleObjects(2, waits, FALSE, INFINITE) != WAIT_OBJECT_0) {
                CancelIoEx(pipe, &ov);
                GetOverlappedResult(pipe, &ov, &n, TRUE);
                break;
            }
            ok = GetOverlappedResult(pipe, &ov, &n, FALSE);
            why = ok ? 0 : GetLastError();
        }
        if (WaitForSingleObject(b->stop, 0) == WAIT_OBJECT_0) break;
        if (!ok) {
            if (why != ERROR_NO_DATA) break;
            // (a client that went before it was taken: this instance is made ready again)
            DisconnectNamedPipe(pipe);
            continue;
        }
        // (the next instance made before this one is handed on: a client coming meanwhile finds one waiting, never
        // none, which Windows' ssh takes for no agent)
        HANDLE next = vault_pipe_instance(b->pipe_name, 0);
        vault_client *c = calloc(1, sizeof *c);
        HANDLE th = NULL;
        if (c) {
            c->pipe = pipe;
            c->bridge = b;
            InterlockedIncrement(&b->live);
            th = CreateThread(NULL, 64 * 1024, vault_client_run, c, STACK_SIZE_PARAM_IS_A_RESERVATION, NULL);
            if (!th) vault_bridge_leave(b);
        }
        if (th) {
            CloseHandle(th);
        } else {
            free(c);
            DisconnectNamedPipe(pipe);
            CloseHandle(pipe);
        }
        pipe = next;
    }
    if (pipe != INVALID_HANDLE_VALUE) CloseHandle(pipe);
    if (connected) CloseHandle(connected);
    vault_bridge_leave(b);
    return 0;
}

// Only called in a private, freshly created run directory: the AF_UNIX listener the grant's clients reach (never a
// path anyone else may open), and the named pipe Windows' ssh is told of (vault_ssh_endpoint).
int vault_ssh_listener(const char *path) {
    WSADATA wsa;  // (each listener's own start, cleaned up as it is done)
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return -1;
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof addr);
    addr.sun_family = AF_UNIX;
    if (strlen(path) >= sizeof(addr.sun_path)) { WSACleanup(); return -1; }
    strcpy(addr.sun_path, path);
    vault_bridge *b = calloc(1, sizeof *b);
    wchar_t tag[25];
    SOCKET s = WSASocketW(AF_UNIX, SOCK_STREAM, 0, NULL, 0, WSA_FLAG_NO_HANDLE_INHERIT);
    u_long on = 1;
    int ok = b && vault_random_hex(tag, 12) && s != INVALID_SOCKET && (uint64_t)s <= 0x7FFFFFFFULL &&
             ioctlsocket(s, FIONBIO, &on) == 0 && bind(s, (struct sockaddr *)&addr, (int)sizeof addr) == 0 &&
             listen(s, 16) == 0;
    if (ok) {
        _snwprintf(b->pipe_name, sizeof b->pipe_name / sizeof b->pipe_name[0], L"\\\\.\\pipe\\sf-ssh-%ls", tag);
        b->pipe_name[sizeof b->pipe_name / sizeof b->pipe_name[0] - 1] = L'\0';
        memcpy(b->unix_path, addr.sun_path, sizeof b->unix_path);
        b->listener = (int)s;
        b->first = vault_pipe_instance(b->pipe_name, 1);
        b->stop = CreateEventW(NULL, TRUE, FALSE, NULL);
        b->gone = CreateEventW(NULL, TRUE, FALSE, NULL);
        b->live = 1;
        ok = b->first != INVALID_HANDLE_VALUE && b->stop && b->gone;
    }
    if (ok) {
        AcquireSRWLockExclusive(&vault_bridges_lock);
        ok = 0;
        for (int i = 0; i < VAULT_BRIDGES && !ok; ++i) {
            if (!vault_bridges[i]) { vault_bridges[i] = b; ok = 1; }
        }
        ReleaseSRWLockExclusive(&vault_bridges_lock);
    }
    if (ok) {
        b->thread = CreateThread(NULL, 64 * 1024, vault_bridge_run, b, STACK_SIZE_PARAM_IS_A_RESERVATION, NULL);
        if (!b->thread) {
            AcquireSRWLockExclusive(&vault_bridges_lock);
            for (int i = 0; i < VAULT_BRIDGES; ++i) if (vault_bridges[i] == b) vault_bridges[i] = NULL;
            ReleaseSRWLockExclusive(&vault_bridges_lock);
            ok = 0;
        }
    }
    if (ok) return (int)s;
    if (b) {
        if (b->first && b->first != INVALID_HANDLE_VALUE) CloseHandle(b->first);
        if (b->stop) CloseHandle(b->stop);
        if (b->gone) CloseHandle(b->gone);
        free(b);
    }
    if (s != INVALID_SOCKET) closesocket(s);
    wchar_t *bound = vault_wide(path);
    if (bound) { DeleteFileW(bound); free(bound); }
    WSACleanup();
    return -1;
}

// What SSH_AUTH_SOCK names for the listener `fd` (malloc'd UTF-8): its pipe; NULL when it has none.
char *vault_ssh_endpoint(int fd) {
    char *name = NULL;
    AcquireSRWLockShared(&vault_bridges_lock);
    for (int i = 0; i < VAULT_BRIDGES; ++i) {
        if (vault_bridges[i] && vault_bridges[i]->listener == fd) name = vault_utf8(vault_bridges[i]->pipe_name);
    }
    ReleaseSRWLockShared(&vault_bridges_lock);
    return name;
}

// The run is over: the pipe takes no more clients and those it carries end (before the listener is closed).
void vault_listener_done(int fd) {
    vault_bridge *b = NULL;
    AcquireSRWLockExclusive(&vault_bridges_lock);
    for (int i = 0; i < VAULT_BRIDGES; ++i) {
        if (vault_bridges[i] && vault_bridges[i]->listener == fd) { b = vault_bridges[i]; vault_bridges[i] = NULL; }
    }
    ReleaseSRWLockExclusive(&vault_bridges_lock);
    if (!b) return;
    SetEvent(b->stop);
    // (the bridge's thread and every client's ended: none reads the bridge or uses Winsock after this)
    WaitForSingleObject(b->thread, INFINITE);
    WaitForSingleObject(b->gone, INFINITE);
    CloseHandle(b->thread);
    CloseHandle(b->stop);
    CloseHandle(b->gone);
    free(b);
    WSACleanup();
}
#else
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

char *vault_private_directory(void) {
    char path[] = "/tmp/sf-vault-XXXXXX";
    if (!mkdtemp(path)) return NULL;
    char *result = strdup(path);
    if (!result) rmdir(path);
    return result;
}

int vault_remove_directory(const char *path) { return rmdir(path); }

// Only called in a private, freshly created run directory.
int vault_ssh_listener(const char *path) {
    struct sockaddr_un addr = { .sun_family = AF_UNIX };
    if (strlen(path) >= sizeof(addr.sun_path)) return -1;
    strcpy(addr.sun_path, path);
#ifdef __APPLE__
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    int fl = fcntl(fd, F_GETFL, 0);
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0 || fl < 0 || fcntl(fd, F_SETFL, fl | O_NONBLOCK) < 0) {
        close(fd);
        return -1;
    }
#else
    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (fd < 0) return -1;
#endif
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0 || listen(fd, 16) != 0) {
        close(fd);
        return -1;
    }
    return fd;
}

// The Unix socket's own path is SSH_AUTH_SOCK here: no other endpoint.
char *vault_ssh_endpoint(int fd) {
    (void)fd;
    return NULL;
}

void vault_listener_done(int fd) { (void)fd; }
#endif
