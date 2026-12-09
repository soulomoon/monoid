"""A stand-in for the station's agents door in `test.sh`: `/jobs/notify` and `/jobs/screen` as `station/src/jobs/jobs.ts`
answers them. Every request is appended to LOG as one line (`<path> <auth> <content-type> <body hex>`); `/jobs/screen`
answers `take` with the next of SCREEN's answers (`;`-separated, the last one kept), `give` with `given`. `/fail`
answers 400. The port is written to PORT_FILE once it listens."""
import http.server
import os
import sys

log_path, port_file, screen = sys.argv[1], sys.argv[2], sys.argv[3]
answers = screen.split(";")


class Door(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("content-length", "0")))
        with open(log_path, "a") as f:
            f.write("%s %s %s %s\n" % (self.path, self.headers.get("authorization", "-").replace(" ", "_"),
                                        (self.headers.get("content-type") or "-").replace(" ", "_"), body.hex()))
        status, out = 200, b'{"ok":true}'
        if self.path == "/fail":
            status, out = 400, b'{"error":"unknown job"}'
        elif self.path == "/jobs/screen":
            if body.startswith(b"take "):
                out = (answers.pop(0) if len(answers) > 1 else answers[0]).encode()
            else:
                out = b'{"screen":"given"}'
        self.send_response(status)
        self.send_header("content-type", "application/json")
        # (chunked, as Node's server sends a body it was not told the length of)
        self.send_header("transfer-encoding", "chunked")
        self.end_headers()
        self.wfile.write(b"%x\r\n%s\r\n0\r\n\r\n" % (len(out), out))

    def log_message(self, *args):
        pass


server = http.server.HTTPServer(("127.0.0.1", 0), Door)
with open(port_file + ".tmp", "w") as f:
    f.write(str(server.server_address[1]))
os.replace(port_file + ".tmp", port_file)
server.serve_forever()
