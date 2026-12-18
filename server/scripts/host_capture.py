"""Loopback-only, separate A07 recording desk. No event state, playback or microphones on startup."""
import argparse
from contextlib import suppress
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import os
import queue
import subprocess
import sys
import threading

SCRIPTS = Path(__file__).resolve().parent
LOTTERY = SCRIPTS.parents[1] / "product/src/lottery"
HOST = "127.0.0.1"
ASSETS = {
    "/": SCRIPTS/"host_capture.html",
    "/desk.js": SCRIPTS/"host_capture.js",
    "/voiceInput.js": LOTTERY/"voiceInput.js",
    "/mc-voice-worklet.js": LOTTERY/"voiceWorklet.js",
    "/mc-voice-worker.js": LOTTERY/"voiceWorker.js",
    "/take.js": SCRIPTS/"host_recorder.js",
}


def _configure_utf8_stdio():
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8")
            except (AttributeError, OSError, ValueError):
                pass


DRIVE_REMOTE = 4


def _win_drive_type(root: str):
    if os.name != "nt":
        return None
    try:
        import ctypes
        return int(ctypes.windll.kernel32.GetDriveTypeW(root))
    except (AttributeError, OSError, ValueError):
        return None


def _is_remote_path(path: Path) -> bool:
    raw = str(path)
    drive = path.drive
    if raw.startswith("\\\\") or raw.startswith("//") or drive.startswith("\\\\"):
        return True
    if not drive:
        return False
    root = drive if drive.endswith("\\") else drive + "\\"
    return _win_drive_type(root) == DRIVE_REMOTE


def _has_symlink_component(path: Path) -> bool:
    for candidate in (path, *path.parents):
        try:
            if candidate.is_symlink():
                return True
        except OSError:
            return True
    return False


def _require_local_file(path):
    raw = Path(path)
    if not _is_remote_path(raw):
        path = raw.absolute()
        if (not _is_remote_path(path) and not _has_symlink_component(path)
                and path.resolve() == path and path.is_file()):
            return path
    raise ValueError("Expected a local recording desk file")


def _valid_port(port):
    return type(port) is int and 1024 <= port <= 65535


def content(voice_port, test_only):
    if not _valid_port(voice_port):
        raise ValueError("Invalid voice port")
    assets = {url: _require_local_file(path).read_bytes() for url, path in ASSETS.items()}
    html = assets["/"].decode("utf-8")
    for key, value in (("{{PORT}}", str(voice_port)), ("{{TEST}}", "true" if test_only else "false"),
                       ("{{LABEL}}", "TEST ONLY · 合成測試" if test_only else "私人試咪 · 只限本機")):
        if html.count(key) != 1:
            raise ValueError("Incomplete recording desk")
        html = html.replace(key, value)
    assets["/"] = html.encode()
    return assets


class Desk(BaseHTTPRequestHandler):
    def __init__(self, *args, assets, port, test_only, **kw):
        self.assets, self.port, self.test_only = assets, port, test_only
        super().__init__(*args, **kw)

    def log_message(self, *args, **kwargs):
        pass

    def do_GET(self):
        if self.headers.get_all("Host") != [f"{HOST}:{self.server.server_port}"] or self.client_address[0] != HOST:
            return self.send_error(403)
        if self.path not in self.assets:
            return self.send_error(404)
        payload = self.assets[self.path]
        self.send_response(200)
        media = "text/html" if self.path == "/" else "text/javascript"
        self.send_header("Content-Type", media+"; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Permissions-Policy", "camera=(), microphone="+("()" if self.test_only else "(self)"))
        self.send_header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; "
                         "script-src 'self'; worker-src 'self'; style-src 'unsafe-inline'; media-src blob:; "
                         f"connect-src 'self' ws://{HOST}:{self.port}; form-action 'none'")
        self.end_headers()
        self.wfile.write(payload)


def run(port, voice_port, test_only):
    if not _valid_port(port) or not _valid_port(voice_port) or port == voice_port:
        raise ValueError("Choose two distinct ports")
    script = _require_local_file(SCRIPTS / "live_voice.py")
    page = content(voice_port, test_only)
    handler = partial(Desk, assets=page, port=voice_port, test_only=test_only)
    with ThreadingHTTPServer((HOST, port), handler) as server:
        # Start our own LLVC instance only. A rehearsal does not share the
        # converter's single active connection or audio output with a show.
        cmd = [sys.executable, "-B", "-u", "-X", "utf8", str(script),
               "--port",str(voice_port),"--stage-port",str(port)]
        proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                text=True, encoding="utf-8", creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        stop = threading.Event()
        ready = queue.Queue()

        def read_status():
            for line in proc.stdout:
                if line.startswith("{"):
                    try:
                        status = json.loads(line)
                    except ValueError:
                        continue
                    if (status.get("ready") is True and status.get("port") == voice_port
                            and status.get("engine") == "LLVC"
                            and {"female_lively","male_host"} <= set(status.get("voices",[]))):
                        ready.put(True)

        def read():
            with suppress(OSError, ValueError):
                read_status()
            ready.put(False)
            stop.set()

        def quit_on_stop():
            for line in sys.stdin:
                if line.strip().lower() == "stop":
                    break
            stop.set()

        try:
            threading.Thread(target=read,daemon=True).start()
            try:
                ok = ready.get(timeout=60)
            except queue.Empty:
                ok = False
            if not ok or proc.poll() is not None:
                raise RuntimeError("A07 LLVC did not start. Check local model files, CPU environment and ports.")
            threading.Thread(target=quit_on_stop,daemon=True).start()
            print(json.dumps(dict(ready=True,testOnly=test_only,desk=f"http://{HOST}:{port}/",
                                  voicePort=voice_port,close="stop")), flush=True)
            server.timeout = .25
            while not stop.is_set():
                server.handle_request()
            if proc.poll() is not None:
                raise RuntimeError("LLVC stopped. The recording desk has closed.")
        finally:
            try:
                if proc.poll() is None:
                    proc.terminate()
                    proc.wait(5)
            except (OSError, subprocess.TimeoutExpired):
                with suppress(OSError, subprocess.TimeoutExpired):
                    proc.kill()
                with suppress(OSError, subprocess.TimeoutExpired):
                    proc.wait(4)
            finally:
                with suppress(OSError, ValueError):
                    proc.stdout.close()


def main():
    _configure_utf8_stdio()
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--practice",action="store_true",help="Allow manual, local recording of converted responses")
    mode.add_argument("--test-only",action="store_true",help="Deny real microphone and mark synthetic browser tests")
    parser.add_argument("--port",type=int,default=18889)
    parser.add_argument("--voice-port",type=int,default=19983)
    args = parser.parse_args()
    if not all(1024 <= port <= 65535 for port in (args.port,args.voice_port)) or args.port == args.voice_port:
        parser.error("Choose two distinct ports")
    try:
        run(args.port,args.voice_port,args.test_only)
    except KeyboardInterrupt:
        return
    except (RuntimeError, OSError, ValueError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    _configure_utf8_stdio()
    main()
