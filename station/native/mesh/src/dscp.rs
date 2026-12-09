//! The DSCP every iroh and Hub packet of the station is marked with (`STILLFAIL_MESH_DSCP`,
//! docs/station-lan-firewall.md), for a router that sends packets so marked their own way (a Monoid Machine's edge lets
//! them past its proxy).

#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos"))]
use std::time::Duration;

use napi_derive::napi;

/// Per-address connect timeout when DNS resolves to multiple addresses (aligned with `client/shell/src/net.rs` and
/// `station/src/main.ts`), preventing a single blackholed IPv6 address from consuming the connection budget.
#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos"))]
const TCP_MULTI_ADDR_ATTEMPT_TIMEOUT: Duration = Duration::from_secs(2);
#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos"))]
const DEFAULT_DIAL_TIMEOUT_MS: u32 = 15_000;

fn validate(dscp: u32) -> Result<u8, String> {
    let dscp = u8::try_from(dscp)
        .ok()
        .filter(|d| (1..=63).contains(d))
        .ok_or_else(|| format!("the DSCP to mark the mesh's packets with must be 1 to 63, not {dscp}"))?;
    if !cfg!(any(target_os = "linux", target_os = "android", target_os = "macos")) {
        return Err(format!("the mesh's packets cannot be marked with a DSCP ({dscp}) on this system"));
    }
    Ok(dscp)
}

/// Marks every iroh socket of this process with `dscp` (`Options::dscp`) before an endpoint binds: its datagrams
/// (noq-udp, vendor/README.md) and its relays' connections (iroh's `set_relay_dscp`), the main endpoint's and the
/// keepers' (keep.rs) alike, as it is a property of the machine's network. None leaves them as they are. A value
/// outside 1..=63, or one on a system where it cannot be set, fails the bind: never a station silently unmarked.
pub(crate) fn apply(dscp: Option<u32>) -> Result<(), String> {
    let Some(dscp) = dscp else { return Ok(()) };
    let dscp = validate(dscp)?;
    noq_udp::set_dscp(dscp);
    iroh::set_relay_dscp(dscp);
    Ok(())
}

#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos"))]
fn set_tcp_dscp(socket: &tokio::net::TcpSocket, dscp: u8, ipv4: bool) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;
    let value: libc::c_int = libc::c_int::from(dscp) << 2;
    let (level, option) = if ipv4 {
        (libc::IPPROTO_IP, libc::IP_TOS)
    } else {
        (libc::IPPROTO_IPV6, libc::IPV6_TCLASS)
    };
    // SAFETY: setsockopt on a live socket fd owned by `socket`, with one initialized `c_int`.
    let rc = unsafe {
        libc::setsockopt(
            socket.as_raw_fd(),
            level,
            option,
            (&value as *const libc::c_int).cast(),
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        )
    };
    if rc != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos"))]
fn keep_idle(socket: &tokio::net::TcpSocket) {
    use std::os::fd::AsRawFd;
    #[cfg(any(target_os = "linux", target_os = "android"))]
    let option = libc::TCP_KEEPIDLE;
    #[cfg(target_os = "macos")]
    let option = libc::TCP_KEEPALIVE;
    let idle: libc::c_int = 30;
    // SAFETY: setsockopt on a live socket fd owned by `socket`, with one initialized `c_int`.
    unsafe {
        libc::setsockopt(
            socket.as_raw_fd(),
            libc::IPPROTO_TCP,
            option,
            (&idle as *const libc::c_int).cast(),
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        );
    }
}

/// Dials a TCP connection to `(host, port)` with `dscp` applied to the socket before `connect(2)` so the initial SYN
/// and every subsequent packet carry the mark.
#[cfg(any(target_os = "linux", target_os = "android", target_os = "macos"))]
pub(crate) async fn dial_tcp_dscp_stream(
    host: &str,
    port: u16,
    dscp: u32,
    timeout_ms: Option<u32>,
) -> Result<tokio::net::TcpStream, String> {
    let dscp = validate(dscp)?;
    if port == 0 {
        return Err("port must be 1 to 65535".into());
    }
    let host = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')).unwrap_or(host);
    let within = Duration::from_millis(u64::from(timeout_ms.unwrap_or(DEFAULT_DIAL_TIMEOUT_MS).max(1)));
    let dial = async {
        let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host, port))
            .await
            .map_err(|e| e.to_string())?
            .collect();
        let mut failed: Option<String> = None;
        for (idx, addr) in addrs.iter().copied().enumerate() {
            let socket = if addr.is_ipv4() {
                tokio::net::TcpSocket::new_v4()
            } else {
                tokio::net::TcpSocket::new_v6()
            }
            .map_err(|e| e.to_string())?;
            set_tcp_dscp(&socket, dscp, addr.is_ipv4()).map_err(|e| format!("marking TCP socket with DSCP {dscp}: {e}"))?;
            socket.set_keepalive(true).map_err(|e| e.to_string())?;
            keep_idle(&socket);
            let is_last = idx + 1 == addrs.len();
            let connected = if !is_last {
                // timer: per-address connect deadline when multiple addresses exist, avoiding blackhole IPv6 exhaustion
                match tokio::time::timeout(TCP_MULTI_ADDR_ATTEMPT_TIMEOUT, socket.connect(addr)).await {
                    Ok(res) => res.map_err(|e| e.to_string()),
                    Err(_) => Err(format!("connect {addr} timed out within {} ms", TCP_MULTI_ADDR_ATTEMPT_TIMEOUT.as_millis())),
                }
            } else {
                socket.connect(addr).await.map_err(|e| e.to_string())
            };
            match connected {
                Ok(stream) => {
                    stream.set_nodelay(true).map_err(|e| e.to_string())?;
                    return Ok(stream);
                }
                Err(e) => failed = Some(e),
            }
        }
        Err(match failed {
            Some(e) => e,
            None => format!("{host} has no address"),
        })
    };
    // timer: overall dial deadline for a DSCP-marked TCP connection
    tokio::time::timeout(within, dial)
        .await
        .map_err(|_| format!("TCP dial to {host}:{port} timed out within {} ms", within.as_millis()))?
}

/// Opens a TCP connection to `(host, port)` with `dscp` set via `IP_TOS` / `IPV6_TCLASS` before `connect(2)` and
/// returns the connected non-blocking raw file descriptor for Node's `net.Socket({ fd })` to own.
#[napi]
pub async fn dial_tcp_dscp(host: String, port: u16, dscp: u32, timeout_ms: Option<u32>) -> napi::Result<i32> {
    #[cfg(any(target_os = "linux", target_os = "android", target_os = "macos"))]
    {
        use std::os::fd::IntoRawFd;
        let stream = dial_tcp_dscp_stream(&host, port, dscp, timeout_ms)
            .await
            .map_err(napi::Error::from_reason)?;
        // `into_std()` deregisters the socket from Tokio's reactor while keeping it non-blocking for libuv.
        let std_stream = stream.into_std().map_err(|e| napi::Error::from_reason(e.to_string()))?;
        Ok(std_stream.into_raw_fd())
    }
    #[cfg(not(any(target_os = "linux", target_os = "android", target_os = "macos")))]
    {
        let _ = (host, port, timeout_ms);
        Err(napi::Error::from_reason(validate(dscp).unwrap_err()))
    }
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod tests {
    use std::{
        mem,
        net::{IpAddr, Ipv4Addr, Ipv6Addr, UdpSocket},
        os::fd::AsRawFd,
        time::Duration,
    };

    use noq_udp::{EcnCodepoint, Transmit, UdpSocketState};

    use super::apply;

    /// A socket that is told the TOS byte (IPv4) or traffic class (IPv6) of each datagram it receives, whole.
    fn receiver(ip: IpAddr) -> UdpSocket {
        let socket = UdpSocket::bind((ip, 0)).unwrap(); // 127.0.0.1 or ::1
        // What fails the test, not one that waits: the datagram is on loopback before it is read.
        socket.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let on: libc::c_int = 1;
        let (level, name) = if ip.is_ipv4() {
            (libc::IPPROTO_IP, libc::IP_RECVTOS)
        } else {
            (libc::IPPROTO_IPV6, libc::IPV6_RECVTCLASS)
        };
        // SAFETY: one initialized c_int, its size said.
        let rc = unsafe {
            libc::setsockopt(socket.as_raw_fd(), level, name, (&on as *const libc::c_int).cast(), mem::size_of_val(&on) as libc::socklen_t)
        };
        assert_eq!(rc, 0, "{}", std::io::Error::last_os_error());
        socket
    }

    /// The whole TOS byte / traffic class the next datagram on `socket` came with.
    fn received_byte(socket: &UdpSocket) -> u8 {
        let mut buf = [0u8; 64];
        let mut ctrl = [0u64; 32];
        let mut iov = libc::iovec { iov_base: buf.as_mut_ptr().cast(), iov_len: buf.len() };
        // SAFETY: a zeroed msghdr is a valid empty one; it points at buffers that outlive the call.
        let mut hdr: libc::msghdr = unsafe { mem::zeroed() };
        hdr.msg_iov = &mut iov;
        hdr.msg_iovlen = 1;
        hdr.msg_control = ctrl.as_mut_ptr().cast();
        hdr.msg_controllen = mem::size_of_val(&ctrl) as _;
        // SAFETY: as above.
        let n = unsafe { libc::recvmsg(socket.as_raw_fd(), &mut hdr, 0) };
        assert!(n >= 0, "{}", std::io::Error::last_os_error());
        // SAFETY: walking the control messages the kernel wrote into `ctrl`, as CMSG_* say.
        unsafe {
            let mut cmsg = libc::CMSG_FIRSTHDR(&hdr);
            while !cmsg.is_null() {
                let data = libc::CMSG_DATA(cmsg);
                match ((*cmsg).cmsg_level, (*cmsg).cmsg_type) {
                    (libc::IPPROTO_IP, libc::IP_TOS) | (libc::IPPROTO_IP, libc::IP_RECVTOS) => return *data,
                    (libc::IPPROTO_IPV6, libc::IPV6_TCLASS) => return (data as *const libc::c_int).read_unaligned() as u8,
                    _ => {}
                }
                cmsg = libc::CMSG_NXTHDR(&hdr, cmsg);
            }
        }
        panic!("the datagram came with no TOS byte")
    }

    /// The byte a datagram sent by noq-udp with `dscp` (as `noq_udp::set_dscp` takes it) and ECT(0) arrives with.
    fn sent_with(ip: IpAddr, dscp: u8) -> u8 {
        let to = receiver(ip);
        let from = UdpSocket::bind((ip, 0)).unwrap(); // 127.0.0.1 or ::1
        let state = UdpSocketState::new((&from).into()).unwrap();
        let transmit = Transmit {
            destination: to.local_addr().unwrap(),
            ecn: Some(EcnCodepoint::Ect0),
            contents: b"marked?",
            segment_size: None,
            src_ip: None,
        };
        state.try_send_with_dscp((&from).into(), &transmit, dscp).unwrap();
        received_byte(&to)
    }

    /// The station's datagrams carry the DSCP above their ECN bits, the whole byte as it arrives (the cmsg each send
    /// carries is what sets it on Linux): IPv4 and IPv6.
    #[test]
    fn datagrams_arrive_marked_above_their_ecn() {
        for ip in [IpAddr::V4(Ipv4Addr::LOCALHOST), IpAddr::V6(Ipv6Addr::LOCALHOST)] {
            assert_eq!(sent_with(ip, 43), 43 << 2 | 0b10, "{ip}");
        }
    }

    /// With no DSCP the byte is the ECN bits alone, as noq-udp sent it before.
    #[test]
    fn unmarked_datagrams_carry_only_their_ecn() {
        for ip in [IpAddr::V4(Ipv4Addr::LOCALHOST), IpAddr::V6(Ipv6Addr::LOCALHOST)] {
            assert_eq!(sent_with(ip, 0), 0b10, "{ip}");
        }
    }

    /// An `EINVAL` caused by an invalid destination (such as port 0 or a route/source mismatch on a Mainline DHT
    /// socket) must not latch `sendmsg_einval` and drop `IP_TOS` DSCP marking on later datagrams from the same socket.
    #[cfg(target_os = "linux")]
    #[test]
    fn einval_from_bad_destination_does_not_drop_dscp() {
        let to = receiver(IpAddr::V4(Ipv4Addr::LOCALHOST));
        let from = UdpSocket::bind("127.0.0.1:0").unwrap();
        let state = UdpSocketState::new((&from).into()).unwrap();

        let bad_transmit = Transmit {
            destination: std::net::SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
            ecn: None,
            contents: b"bad",
            segment_size: None,
            src_ip: None,
        };
        let err = state
            .try_send_with_dscp((&from).into(), &bad_transmit, 43)
            .unwrap_err();
        assert_eq!(err.raw_os_error(), Some(libc::EINVAL));

        let good_transmit = Transmit {
            destination: to.local_addr().unwrap(),
            ecn: Some(EcnCodepoint::Ect0),
            contents: b"marked?",
            segment_size: None,
            src_ip: None,
        };
        state
            .try_send_with_dscp((&from).into(), &good_transmit, 43)
            .unwrap();
        assert_eq!(received_byte(&to), 43 << 2 | 0b10);
    }

    /// A value outside 1..=63 is refused, before anything is marked.
    #[test]
    fn a_dscp_out_of_range_is_refused() {
        for bad in [0, 64, 255, 256, u32::MAX] {
            let err = apply(Some(bad)).unwrap_err();
            assert!(err.contains("1 to 63") && err.contains(&bad.to_string()), "{bad}: {err}");
        }
        assert_eq!(apply(None), Ok(()));
    }

    fn socket_tos(fd: libc::c_int, ipv4: bool) -> u8 {
        let (level, option) = if ipv4 {
            (libc::IPPROTO_IP, libc::IP_TOS)
        } else {
            (libc::IPPROTO_IPV6, libc::IPV6_TCLASS)
        };
        let mut value: libc::c_int = 0;
        let mut len = mem::size_of::<libc::c_int>() as libc::socklen_t;
        // SAFETY: getsockopt reads one `c_int` from a live socket fd.
        let rc = unsafe { libc::getsockopt(fd, level, option, (&mut value as *mut libc::c_int).cast(), &mut len) };
        assert_eq!(rc, 0, "{}", std::io::Error::last_os_error());
        value as u8
    }

    #[tokio::test]
    async fn tcp_dial_marks_socket_before_connect() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        for (ip, dial_host) in [
            (IpAddr::V4(Ipv4Addr::LOCALHOST), "127.0.0.1"),
            (IpAddr::V6(Ipv6Addr::LOCALHOST), "::1"),
            (IpAddr::V6(Ipv6Addr::LOCALHOST), "[::1]"),
        ] {
            let listener = TcpListener::bind((ip, 0)).await.unwrap(); // 127.0.0.1 or ::1
            let port = listener.local_addr().unwrap().port();
            let server = tokio::spawn(async move {
                let (mut peer, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4];
                peer.read_exact(&mut buf).await.unwrap();
                assert_eq!(&buf, b"ping");
                peer.write_all(b"pong").await.unwrap();
            });
            let mut stream = super::dial_tcp_dscp_stream(dial_host, port, 43, Some(5_000)).await.unwrap();
            assert_eq!(socket_tos(stream.as_raw_fd(), ip.is_ipv4()) & !0b11, 43 << 2, "{dial_host}");
            stream.write_all(b"ping").await.unwrap();
            let mut reply = [0u8; 4];
            stream.read_exact(&mut reply).await.unwrap();
            assert_eq!(&reply, b"pong");
            server.await.unwrap();
        }
    }

    #[tokio::test]
    async fn tcp_dial_refuses_bad_dscp_before_dialing() {
        for bad in [0, 64, 255, u32::MAX] {
            let err = super::dial_tcp_dscp_stream("127.0.0.1", 1, bad, Some(1_000)).await.unwrap_err();
            assert!(err.contains("1 to 63"), "{bad}: {err}");
        }
    }
}
