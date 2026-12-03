"""Route local verified tool data to the approved release pinned to its session."""
import argparse
import atexit
import http.client
import json
import os
from pathlib import Path
import re
import select
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(os.environ.get("STUDIO_SAVER_ROOT", Path.home() / ".9router/token-savers")).resolve()
LIMIT = 16 * 1024 * 1024
ROUTES = re.compile(r"^/(?:bundles/([0-9a-f]{64})/)?(health|(?:(?:rtk|caveman-data)/)?v1/compress)$")
workers = {}
guard = threading.Lock()


def stop_workers():
    with guard:
        for child, _, _ in workers.values():
            if child.poll() is None:
                child.terminate()


def worker(revision):
    directory = (ROOT / "releases" / revision) if revision else (ROOT / "current").resolve()
    if not re.fullmatch("[0-9a-f]{64}", directory.name) or directory.parent != ROOT / "releases":
        raise ValueError("Unknown release")
    if not (directory / "quality.json").is_file():
        raise ValueError("Release has no quality decision")
    with guard:
        now = time.monotonic()
        for key, (proc, port, used) in list(workers.items()):
            if proc.poll() is not None or (key != directory.name and now - used > 300):
                if proc.poll() is None:
                    proc.terminate()
                del workers[key]
        if directory.name in workers:
            child, port, _ = workers[directory.name]
        else:
            quality = json.loads((directory / "quality.json").read_text())
            env = {**os.environ, "STUDIO_RTK_BINARY": str(directory / "rtk"), "STUDIO_SAVER_CODEC": quality["headroomCodec"],
                   "STUDIO_CAVEMAN_ENGINE": str(directory / "caveman-engine")}
            child = subprocess.Popen([str(directory / "runtime/bin/python"), "-u", str(directory / "worker.py"), "--port", "0"],
                                     stdout=subprocess.PIPE, env=env)
            try:
                if not select.select([child.stdout], [], [], 15)[0]:
                    raise TimeoutError("Worker did not become ready")
                port = int(json.loads(child.stdout.readline())["port"])
            except Exception:
                child.terminate()
                raise
        workers[directory.name] = (child, port, now)
        return directory.name, port


class Handler(BaseHTTPRequestHandler):
    def forward(self):
        route = ROUTES.fullmatch(self.path)
        if not route or (self.command == "GET") != (route[2] == "health"):
            self.send_error(404)
            return
        conn = None
        try:
            self.connection.settimeout(8)
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 <= size <= LIMIT:
                self.send_error(413)
                return
            body = self.rfile.read(size) if size else None
            release, port = worker(route[1])
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=12)
            conn.request(self.command, "/" + route[2], body, {"Content-Type": "application/json"})
            response = conn.getresponse()
            data = response.read(LIMIT * 4 + 1)
            if len(data) > LIMIT * 4:
                raise ValueError("Oversized response")
            self.send_response(response.status)
            self.send_header("Content-Type", "application/json")
            self.send_header("X-9Router-Saver-Service", "managed")
            self.send_header("X-9Router-Saver-Release", release)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except (ValueError, KeyError, OSError, http.client.HTTPException):
            self.send_error(503)
        finally:
            if conn:
                conn.close()

    do_GET = forward
    do_POST = forward

    def log_message(self, *_args):
        pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8787)
    args = parser.parse_args()
    atexit.register(stop_workers)
    worker(None)
    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()
