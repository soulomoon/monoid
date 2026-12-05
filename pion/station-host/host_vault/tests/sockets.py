import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import socket
import ssl
import struct
import subprocess


def listener(unix=None):
    sock = socket.socket(socket.AF_UNIX if unix else socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(str(unix) if unix else ("127.0.0.1", 0))
    sock.listen()
    sock.settimeout(8)
    return sock


@contextmanager
def host(binary, db, root, mode, name, control=None):
    with listener(root / name if mode == "ssh" else None) as door:
        door.setblocking(True)
        ca = root / (name + ".pem")
        fds = [door.fileno()]
        args = [binary, db, mode, str(door.fileno()), name, ca, root / "origin.pem"]
        if control:
            fds.append(control.fileno())
            args.append(str(control.fileno()))
        proc = subprocess.Popen(args, stdout=subprocess.PIPE, pass_fds=fds)
        try:
            # A deadlocked startup must never block the test.
            import select
            assert select.select([proc.stdout], [], [], 15)[0], "vault did not start"
            password = proc.stdout.readline().decode().strip()
            assert password, "vault exited before readiness"
            with socket.socket(door.family, socket.SOCK_STREAM) as client:
                client.settimeout(8)
                client.connect(door.getsockname())
                yield client, password, ca
            assert proc.wait(timeout=10) == 0, name
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            proc.stdout.close()


def read_head(sock):
    data = bytearray()
    while not data.endswith(b"\r\n\r\n"):
        chunk = sock.recv(1)
        assert chunk and len(data) < 32768, "short or oversized HTTP header"
        data.extend(chunk)
    return bytes(data)


def read_all(sock):
    buf = bytearray()
    while chunk := sock.recv(4096):
        buf.extend(chunk)
    return bytes(buf)


def connect(sock, host, port, password):
    auth = base64.b64encode(("run:" + password).encode()).decode()
    sock.sendall(f"CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\nProxy-Authorization: Basic {auth}\r\n\r\n".encode())
    return read_head(sock)


def origin(door, context, accepted, chunked):
    sock, _ = door.accept()
    with sock:
        sock.settimeout(8)
        with context.wrap_socket(sock, server_side=True) as tls:
            header = read_head(tls)
            assert accepted in header and b"Proxy-Authorization:" not in header, "wrong upstream credentials"
            if chunked:
                with tls.makefile("rb") as req:
                    data = bytearray()
                    while size := int(req.readline(), 16):
                        data.extend(req.read(size))
                        assert req.read(2) == b"\r\n"
                    assert req.readline() == b"\r\n" and data == b"onetwo"
            tls.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
            # Send close_notify. The proxy closes its upstream session after EOF.
            tls.unwrap().close()


def https(binary, db, root):
    subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
                    "-noenc", "-days", "1", "-subj", "/CN=unused", "-addext", "subjectAltName=IP:127.0.0.1",
                    # (a server certificate, not a CA: WebPKI refuses a CA as the end entity)
                    "-addext", "basicConstraints=critical,CA:FALSE",
                    "-keyout", root / "origin.key", "-out", root / "origin.pem"],
                   check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(root / "origin.pem", root / "origin.key")
    for name in ["bearer", "basic", "chunks"]:
        with listener() as door, ThreadPoolExecutor(1) as pool:
            placeholder = "stillfail-secret:" + name
            if name == "basic":
                auth = "Basic " + base64.b64encode(("user:" + placeholder).encode()).decode()
                expected = b"Basic " + base64.b64encode(b"user:synthetic-fixture-value")
            else:
                auth, expected = "Bearer " + placeholder, b"Bearer synthetic-fixture-value"
            upstream = pool.submit(origin, door, ctx, expected, name == "chunks")
            with host(binary, db, root, "proxy", name) as (sock, password, ca):
                assert b"200 Connection Established" in connect(sock, "127.0.0.1", door.getsockname()[1], password)
                client = ssl.create_default_context(cafile=str(ca))
                with client.wrap_socket(sock, server_hostname="127.0.0.1") as tls:
                    if name == "chunks":
                        tls.sendall(f"POST / HTTP/1.1\r\nHost: local\r\nAuthorization: {auth}\r\nTransfer-Encoding: chunked\r\nExpect: 100-continue\r\n\r\n".encode())
                        assert b"100 Continue" in read_head(tls)
                        tls.sendall(b"3\r\none\r\n3\r\ntwo\r\n0\r\n\r\n")
                    else:
                        tls.sendall(f"GET / HTTP/1.1\r\nHost: local\r\nAuthorization: {auth}\r\n\r\n".encode())
                    assert read_all(tls).endswith(b"\r\n\r\nok")
            upstream.result(timeout=8)
    with host(binary, db, root, "proxy", "clear") as (sock, _, ca):
        sock.sendall(b"GET http://127.0.0.1/ HTTP/1.1\r\nHost: localhost\r\n\r\n")
        assert b"405" in read_head(sock)
    with host(binary, db, root, "proxy", "auth") as (sock, _, ca):
        assert b"407" in connect(sock, "127.0.0.1", 443, "invalid")


def tunnels(binary, db, root):
    # A hostname outside the grant gets an opaque tunnel. Delay reading until
    # the writer starts and force many queue drains through small buffers.
    payload = bytes(range(256)) * 8192
    with listener() as door, host(binary, db, root, "proxy", "slow") as (client, password, _):
        assert b"200" in connect(client, "localhost", door.getsockname()[1], password)
        peer, _ = door.accept()
        with peer, ThreadPoolExecutor(1) as pool:
            peer.settimeout(8)
            client.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4096)

            def upload():
                client.sendall(payload)
                client.shutdown(socket.SHUT_WR)
                assert read_all(client) == b"done"

            writer = pool.submit(upload)
            assert read_all(peer) == payload
            peer.sendall(b"done")
            peer.shutdown(socket.SHUT_WR)
            writer.result(timeout=8)
    signal, recv = socket.socketpair()
    with signal, recv, listener() as door, host(binary, db, root, "cancel", "cancel", recv) as (client, password, _):
        assert b"200" in connect(client, "localhost", door.getsockname()[1], password)
        peer, _ = door.accept()
        with peer:
            signal.sendall(b"x")
            assert client.recv(1) == b""


def field(data):
    return struct.pack(">I", len(data)) + data


def get_field(data):
    n, = struct.unpack(">I", data[:4])
    assert len(data) >= n + 4
    return data[4:4+n], data[4+n:]


def message(sock, payload):
    sock.sendall(field(payload))
    header = sock.recv(4, socket.MSG_WAITALL)
    size, = struct.unpack(">I", header)
    assert 0 < size < 16384
    return sock.recv(size, socket.MSG_WAITALL)


def ssh(binary, db, root):
    with host(binary, db, root, "ssh", "agent") as (client, _, ca):
        identities = message(client, b"\x0b")
        assert identities[:5] == b"\x0c\0\0\0\1"
        blob, _ = get_field(identities[5:])
        pkey = base64.b64decode((root / "test-key.pub").read_bytes().split()[1])
        assert blob == pkey
        data = b"vault contract"
        answer = message(client, b"\x0d" + field(blob) + field(data) + b"\0"*4)
        assert answer[0] == 14
        signed, _ = get_field(answer[1:])
        algorithm, rest = get_field(signed)
        sig, _ = get_field(rest)
        assert algorithm == b"ssh-ed25519"
        public, _ = get_field(get_field(blob)[1])
        (root / "ed.der").write_bytes(bytes.fromhex("302a300506032b6570032100") + public)
        (root / "sig").write_bytes(sig)
        (root / "data").write_bytes(data)
        subprocess.run(["openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-keyform", "DER",
                        "-inkey", root / "ed.der", "-in", root / "data", "-sigfile", root / "sig"], check=True)


def rsa_agent(binary, db, root):
    data = b"vault RSA contract"
    with host(binary, db, root, "ssh", "rsa") as (client, _, _):
        identities = message(client, b"\x0b")
        assert identities[:5] == b"\x0c\0\0\0\1"
        blob, _ = get_field(identities[5:])
        assert get_field(blob)[0] == b"ssh-rsa"
        response = message(client, b"\x0d" + field(blob) + field(data) + struct.pack(">I", 2))
        assert response[0] == 14
        signed, _ = get_field(response[1:])
        algorithm, rest = get_field(signed)
        signature, _ = get_field(rest)
        assert algorithm == b"rsa-sha2-256"
        (root / "sig").write_bytes(signature)
        subprocess.run(["openssl", "pkey", "-in", root / "rsa.pem", "-pubout", "-out", root / "rsa.pub"], check=True)
        subprocess.run(["openssl", "dgst", "-sha256", "-verify", root / "rsa.pub", "-signature", root / "sig"],
                       input=data, check=True)
