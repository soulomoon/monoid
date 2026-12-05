#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#define hd_inet_pton InetPtonA
#define hd_inet_ntop InetNtopA
#else
#define _POSIX_C_SOURCE 200809L
#include <arpa/inet.h>
#include <netdb.h>
#define hd_inet_pton inet_pton
#define hd_inet_ntop inet_ntop
#endif

#include <string.h>

// Return only the numeric address the caller will check and dial.
int hd_resolve_device_ip(const char *host, char *out, int cap) {
    if (cap < INET6_ADDRSTRLEN) return -1;
#ifdef _WIN32
    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return -1;
#endif
    struct addrinfo hints = {0};
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    struct addrinfo *result = NULL;
    int n = -1;
    if (getaddrinfo(host, NULL, &hints, &result) == 0 && result) {
        for (const struct addrinfo *a = result; a; a = a->ai_next) {
            const void *address;
            if (a->ai_family == AF_INET) {
                address = &((const struct sockaddr_in *)a->ai_addr)->sin_addr;
            } else if (a->ai_family == AF_INET6) {
                address = &((const struct sockaddr_in6 *)a->ai_addr)->sin6_addr;
            } else {
                continue;
            }
            if (hd_inet_ntop(a->ai_family, address, out, (unsigned int)cap)) {
                n = (int)strlen(out);
                break;
            }
        }
        freeaddrinfo(result);
    }
#ifdef _WIN32
    WSACleanup();
#endif
    return n;
}

int hd_link_local_device_ip(const char *ip) {
    struct in_addr v4;
    if (hd_inet_pton(AF_INET, ip, &v4) == 1) {
        return (ntohl(v4.s_addr) >> 16) == 0xa9fe;
    }
    struct in6_addr v6;
    if (hd_inet_pton(AF_INET6, ip, &v6) != 1) return 0;
    const unsigned char *b = v6.s6_addr;
    return (b[0] == 0xfe && (b[1] & 0xc0) == 0x80) ||
           (IN6_IS_ADDR_V4MAPPED(&v6) && b[12] == 169 && b[13] == 254);
}
