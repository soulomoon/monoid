// procfs files report zero length. Read them as streams.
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
#include <netioapi.h>
#include <iphlpapi.h>
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static FILE *win_open_ro(const char *path) {
    if (!path || !path[0]) return NULL;
    int wn = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, NULL, 0);
    if (wn <= 0) return NULL;
    wchar_t *wpath = (wchar_t *)malloc((size_t)wn * sizeof(wchar_t));
    if (!wpath) return NULL;
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, wpath, wn) <= 0) {
        free(wpath);
        return NULL;
    }
    FILE *f = _wfopen(wpath, L"r");
    free(wpath);
    return f;
}

void upkeep_read_memory(const char *meminfo, const char *psi, int64_t *avail,
                        int64_t *total, double *full, double *some, double *anon_share) {
    char line[512];
    *avail = *total = -1;
    *full = *some = *anon_share = -1;
    int64_t anon = -1, shmem = 0, swap = -1;
    FILE *f = (meminfo && strcmp(meminfo, "/proc/meminfo") != 0) ? win_open_ro(meminfo) : NULL;
    if (f) {
        while (fgets(line, sizeof line, f)) {
            long long n;
            if (sscanf(line, "MemAvailable: %lld kB", &n) == 1) *avail = n;
            if (sscanf(line, "AnonPages: %lld kB", &n) == 1) anon = n;
            if (sscanf(line, "Shmem: %lld kB", &n) == 1) shmem = n;
            if (sscanf(line, "SwapTotal: %lld kB", &n) == 1) swap = n;
            if (sscanf(line, "MemTotal: %lld kB", &n) == 1) *total = n;
        }
        fclose(f);
    } else {
        MEMORYSTATUSEX ms;
        memset(&ms, 0, sizeof(ms));
        ms.dwLength = (DWORD)sizeof(ms);
        if (GlobalMemoryStatusEx(&ms) && ms.ullTotalPhys > 0) {
            *total = (int64_t)(ms.ullTotalPhys / 1024ULL);
            *avail = (int64_t)(ms.ullAvailPhys / 1024ULL);
        }
    }
    if (swap == 0 && *total > 0 && anon >= 0) {
        *anon_share = ((double)anon + (shmem > 0 ? shmem : 0)) / (double)(*total);
    }
    f = (psi && strcmp(psi, "/proc/pressure/memory") != 0) ? win_open_ro(psi) : NULL;
    if (f) {
        while (fgets(line, sizeof line, f)) {
            if (sscanf(line, "full avg10=%lf", full) == 1) continue;
            (void)sscanf(line, "some avg10=%lf", some);
        }
        fclose(f);
    }
}

int upkeep_net_bytes(double *in, double *out) {
    if (!in || !out) return -1;
    PMIB_IF_TABLE2 table = NULL;
    if (GetIfTable2(&table) != NO_ERROR || !table) return -1;
    double rx = 0.0, tx = 0.0;
    for (ULONG i = 0; i < table->NumEntries; ++i) {
        const MIB_IF_ROW2 *row = &table->Table[i];
        if (row->Type == IF_TYPE_SOFTWARE_LOOPBACK) continue;
        if (row->InterfaceAndOperStatusFlags.FilterInterface) continue;
        rx += (double)row->InOctets;
        tx += (double)row->OutOctets;
    }
    FreeMibTable(table);
    *in = rx;
    *out = tx;
    return 0;
}

int upkeep_kmsg_open(void) { return -1; }
int upkeep_kmsg_read(int fd, char *buf, int cap) { (void)fd; (void)buf; (void)cap; return -1; }
void upkeep_kmsg_close(int fd) { (void)fd; }
#else
#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>
#ifdef __APPLE__
#include <mach/mach.h>
#include <net/if.h>
#include <net/if_mib.h>
#include <sys/socket.h>
#include <sys/sysctl.h>
#endif

static FILE *open_ro_cloexec(const char *path) {
    if (!path || !path[0]) return NULL;
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return NULL;
    FILE *f = fdopen(fd, "r");
    if (!f) close(fd);
    return f;
}

void upkeep_read_memory(const char *meminfo, const char *psi, int64_t *avail,
                        int64_t *total, double *full, double *some, double *anon_share) {
    char line[512];
    *avail = *total = -1;
    *full = *some = *anon_share = -1;
    int64_t anon = -1, shmem = 0, swap = -1;
    FILE *f = open_ro_cloexec(meminfo);
    if (f) {
        while (fgets(line, sizeof line, f)) {
            long long n;
            if (sscanf(line, "MemAvailable: %lld kB", &n) == 1) *avail = n;
            if (sscanf(line, "AnonPages: %lld kB", &n) == 1) anon = n;
            if (sscanf(line, "Shmem: %lld kB", &n) == 1) shmem = n;
            if (sscanf(line, "SwapTotal: %lld kB", &n) == 1) swap = n;
            if (sscanf(line, "MemTotal: %lld kB", &n) == 1) *total = n;
        }
        fclose(f);
    }
#ifdef __APPLE__
    else if (meminfo && strcmp(meminfo, "/proc/meminfo") == 0) {
        uint64_t hw_total = 0;
        size_t sz = sizeof(hw_total);
        vm_statistics64_data_t vm;
        mach_msg_type_number_t count = HOST_VM_INFO64_COUNT;
        if (sysctlbyname("hw.memsize", &hw_total, &sz, NULL, 0) == 0 && hw_total > 0) {
            mach_port_t host = mach_host_self();
            kern_return_t kr = host_statistics64(host, HOST_VM_INFO64, (host_info64_t)&vm, &count);
            mach_port_deallocate(mach_task_self(), host);
            if (kr == KERN_SUCCESS) {
                int64_t used_pages = (int64_t)vm.internal_page_count - (int64_t)vm.purgeable_count
                                   + (int64_t)vm.wire_count + (int64_t)vm.compressor_page_count;
                if (used_pages < 0) used_pages = 0;
                uint64_t used_b = (uint64_t)used_pages * (uint64_t)vm_page_size;
                if (used_b > hw_total) used_b = hw_total;
                *total = (int64_t)(hw_total / 1024ULL);
                *avail = (int64_t)((hw_total - used_b) / 1024ULL);
            }
        }
    }
#endif
    if (swap == 0 && *total > 0 && anon >= 0)
        *anon_share = ((double)anon + (shmem > 0 ? shmem : 0)) / *total;
    f = open_ro_cloexec(psi);
    if (f) {
        while (fgets(line, sizeof line, f)) {
            if (sscanf(line, "full avg10=%lf", full) == 1) continue;
            (void)sscanf(line, "some avg10=%lf", some);
        }
        fclose(f);
    }
}

// The bytes this machine took in and sent out on its networks so far, every interface but its loopback summed (the
// resources' looks, process_watch.pion): macOS's 64-bit counts of each interface's MIB (IFDATA_GENERAL: getifaddrs'
// `if_data` holds 32 bits, and NET_RT_IFLIST2's `if_msghdr2` is cut to them too for a process without entitlements,
// both wrapped at 4 GiB), Linux's /proc/net/dev. 0 where read, -1 not.
int upkeep_net_bytes(double *in, double *out) {
    double rx = 0, tx = 0;
#ifdef __APPLE__
    int count = 0;
    size_t size = sizeof count;
    int cm[5] = {CTL_NET, PF_LINK, NETLINK_GENERIC, IFMIB_SYSTEM, IFMIB_IFCOUNT};
    if (sysctl(cm, 5, &count, &size, NULL, 0) != 0) return -1;
    // (interfaces by index, 1 to the highest; one gone meanwhile is left out)
    for (int i = 1; i <= count; i++) {
        struct ifmibdata d;
        size_t dl = sizeof d;
        int m[6] = {CTL_NET, PF_LINK, NETLINK_GENERIC, IFMIB_IFDATA, i, IFDATA_GENERAL};
        if (sysctl(m, 6, &d, &dl, NULL, 0) != 0) continue;
        if ((d.ifmd_flags & IFF_LOOPBACK) != 0) continue;
        rx += (double)d.ifmd_data.ifi_ibytes;
        tx += (double)d.ifmd_data.ifi_obytes;
    }
#else
    FILE *f = open_ro_cloexec("/proc/net/dev");
    if (!f) return -1;
    char line[512];
    int n = 0;
    while (fgets(line, sizeof line, f)) {
        // (two lines of heads, then `name: rx_bytes packets errs drop fifo frame compressed multicast tx_bytes ...`)
        if (++n <= 2) continue;
        char *colon = strchr(line, ':');
        if (!colon) continue;
        *colon = '\0';
        char *name = line;
        while (*name == ' ') name++;
        if (strcmp(name, "lo") == 0) continue;
        unsigned long long r = 0, t = 0, skip = 0;
        if (sscanf(colon + 1, "%llu %llu %llu %llu %llu %llu %llu %llu %llu", &r, &skip, &skip, &skip, &skip, &skip, &skip, &skip, &t) == 9) {
            rx += (double)r;
            tx += (double)t;
        }
    }
    fclose(f);
#endif
    *in = rx;
    *out = tx;
    return 0;
}

int upkeep_kmsg_open(void) {
#if defined(__linux__)
    return open("/dev/kmsg", O_RDONLY | O_NONBLOCK | O_CLOEXEC);
#else
    return -1;
#endif
}

int upkeep_kmsg_read(int fd, char *buf, int cap) {
#if defined(__linux__)
    if (fd < 0 || !buf || cap <= 0) return -1;
    ssize_t n = read(fd, buf, (size_t)cap);
    if (n >= 0) return (int)n;
    if (errno == EAGAIN || errno == EWOULDBLOCK) return 0;
    if (errno == EPIPE) return -2;
    if (errno == EINTR) return -3;
    return -1;
#else
    (void)fd; (void)buf; (void)cap;
    return -1;
#endif
}

void upkeep_kmsg_close(int fd) {
#if defined(__linux__)
    if (fd >= 0) close(fd);
#else
    (void)fd;
#endif
}
#endif
