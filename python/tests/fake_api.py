import http.server
import json
import socket
import threading


class FakeApi(http.server.ThreadingHTTPServer):
    """Answers each POST with `answer(procedure, request)`, a (status, headers, body) triple."""

    daemon_threads = True

    def __init__(self, answer):
        super().__init__(("127.0.0.1", 0), _Handler)
        self.answer, self.calls, self.connections = answer, [], 0
        # "after" hangs up behind an answer, as a server does to an idle connection; "before" hangs up unanswered.
        self.hang_up = None
        self.closed = threading.Event()
        threading.Thread(target=self.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()

    def handle_error(self, request, client_address):
        pass

    def shutdown_request(self, request):
        super().shutdown_request(request)
        self.closed.set()

    @property
    def url(self):
        return f"http://127.0.0.1:{self.server_address[1]}/api/v1"


class _Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def setup(self):
        super().setup()
        self.server.connections += 1

    def _record(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        procedure = self.path.rsplit("/", 1)[-1]
        request = json.loads(body) if body else None
        self.server.calls.append({"method": self.command, "path": self.path, "authorization": self.headers.get("Authorization"), "content_type": self.headers.get("Content-Type"), "request": request})
        self.close_connection = self.server.hang_up is not None
        if self.server.hang_up == "before":
            return
        status, headers, payload = self.server.answer(procedure, request)
        data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name, value)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    # A followed redirect arrives as a GET, so both methods are recorded.
    do_POST = do_GET = _record


class FakeProxy:
    """Grants each tunnel, records the request and the first bytes sent through, then hangs up."""

    def __init__(self):
        self.listener = socket.create_server(("127.0.0.1", 0))
        self.asked, self.tunnelled = [], []
        threading.Thread(target=self._serve, daemon=True).start()

    @property
    def address(self):
        return f"127.0.0.1:{self.listener.getsockname()[1]}"

    def close(self):
        self.listener.close()

    def _serve(self):
        while True:
            try:
                conn, _ = self.listener.accept()
            except OSError:
                return
            with conn:
                conn.settimeout(2)
                data = b""
                try:
                    while b"\r\n\r\n" not in data:
                        chunk = conn.recv(4096)
                        if not chunk:
                            break
                        data += chunk
                    self.asked.append(data)
                    conn.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
                    self.tunnelled.append(conn.recv(4096))
                except OSError:
                    pass
