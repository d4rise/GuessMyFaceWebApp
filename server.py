"""Serve the camera page and Python model API on the same loopback origin."""

import json
import logging
import socket
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlsplit

from face_model import nearest_profile


DIST = Path(__file__).resolve().parent / "dist"
MAX_BODY = 4 * 1024 * 1024


class FaceHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, models, **kwargs):
        self.models = models
        super().__init__(*args, directory=str(DIST), **kwargs)

    def log_message(self, format, *args):
        pass

    def send_json(self, status, data):
        data = json.dumps(data, ensure_ascii=False, allow_nan=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        url = urlsplit(self.path)
        expected_type = {"/api/analyze": "image/jpeg", "/api/match": "application/json"}.get(url.path)
        if expected_type is None:
            self.send_json(404, {"error": "Сұраныс жолы табылмады."})
            return
        origin = self.headers.get("Origin")
        if origin is not None and origin != self.server.origin:
            self.send_json(403, {"error": "Сайттың осы жергілікті мекенжайын ашыңыз."})
            return
        if self.headers.get_content_type() != expected_type:
            self.send_json(415, {"error": "Файл пішімі қолдау аясынан тыс."})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= MAX_BODY:
                self.send_json(413, {"error": "Жіберілген дерек көлемі жарамсыз."})
                return
            body = self.rfile.read(length)
            if url.path == "/api/analyze":
                result = self.models.analyze_bytes(body, parse_qs(url.query).get("descriptor") == ["1"])
            else:
                data = json.loads(body)
                result = nearest_profile(data["descriptor"], data["profiles"])
            self.send_json(200, result)
        except (ValueError, TypeError, KeyError, OverflowError):
            self.send_json(400, {"error": "Кадрды немесе бет үлгілерін оқу мүмкін болмады."})
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception:
            logging.exception("Python inference failed")
            self.send_json(500, {"error": "Python моделі сұранысты өңдей алмады. Jupyter ұяшығын тексеріңіз."})


class LocalServer(ThreadingHTTPServer):
    allow_reuse_address = not hasattr(socket, "SO_EXCLUSIVEADDRUSE")

    def server_bind(self):
        if not self.allow_reuse_address:
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def start_server(models, port=8765):
    handler = partial(FaceHandler, models=models)
    last_error = None
    for candidate in range(port, port + 10):
        try:
            server = LocalServer(("127.0.0.1", candidate), handler)
            break
        except OSError as exc:
            last_error = exc
    else:
        raise RuntimeError("8765–8774 аралығынан бос порт табылмады.") from last_error
    server.origin = f"http://127.0.0.1:{server.server_port}"
    Thread(target=server.serve_forever, daemon=True).start()
    return server, server.origin + "/"


def stop_server(server):
    server.shutdown()
    server.server_close()
