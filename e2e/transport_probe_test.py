"""Offline transport and browser helper contracts. Requires Node, no browser."""
import base64
from http.client import HTTPConnection, HTTPResponse
from http.server import ThreadingHTTPServer
import io
import json
import math
from pathlib import Path
import py_compile
import re
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import MagicMock, call, patch
import wave

if __package__:
    from . import host_capture_browser as host, transport_probe as probe
else:
    import host_capture_browser as host
    import transport_probe as probe

HERE = Path(__file__).resolve().parent
MODULES = ("transport_probe", "demo_listening_browser", "review_browser", "host_capture_browser")


def python(*args):
    return subprocess.run([sys.executable, "-B", "-X", "utf8", *args], cwd=HERE,
                          capture_output=True, encoding="utf-8", timeout=15)


def node(source):
    # Pass the product source via stdin to avoid Windows command length limits.
    result = subprocess.run(["node", "-e", 'require("vm").runInThisContext(require("fs").readFileSync(0,"utf8"))'],
                            input=source, encoding="utf-8", capture_output=True, timeout=10)
    if result.returncode:
        raise AssertionError(result.stderr)


class HelperTests(unittest.TestCase):
    def test_import_without_playwright(self):
        result = python("-c", "import sys; sys.modules['playwright'] = None; import " + ", ".join(MODULES))
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_compile(self):
        with tempfile.TemporaryDirectory() as tmp:
            for name in (*MODULES, "transport_probe_test"):
                py_compile.compile(str(HERE / (name + ".py")), cfile=str(Path(tmp) / (name + ".pyc")),
                                   doraise=True)

    def test_optimized_cli(self):
        for name in MODULES:
            with self.subTest(name=name):
                result = python("-O", name + ".py")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Run without -O", result.stderr)

    def test_iterations(self):
        for count in ("5", "101"):
            with self.subTest(count=count):
                result = python("transport_probe.py", "--iterations", count)
                self.assertEqual(result.returncode, 2)
                self.assertIn("--iterations must be between 20 and 100", result.stderr)

    def test_graceful_and_repeated_stop(self):
        child = MagicMock()
        child.poll.side_effect = [None, 0]
        host.stop(child)
        host.stop(child)
        child.stdin.close.assert_called()
        child.wait.assert_called_once_with(timeout=12)
        child.terminate.assert_not_called()
        child.kill.assert_not_called()

    def test_stubborn_child(self):
        child = MagicMock(pid=42)
        child.poll.return_value = None
        child.wait.side_effect = [subprocess.TimeoutExpired("desk", 12),
                                  subprocess.TimeoutExpired("desk", 5), 0]
        with patch.object(sys, "platform", "win32"), patch.object(subprocess, "run") as tree:
            host.stop(child)
        self.assertEqual(tree.call_args.args[0], ["taskkill", "/PID", "42", "/T", "/F"])
        child.terminate.assert_called_once_with()
        child.kill.assert_called_once_with()
        self.assertEqual(child.wait.call_args_list, [call(timeout=12), call(timeout=5), call(timeout=5)])

    def test_start_failure_stops_service(self):
        with (
            tempfile.TemporaryDirectory() as tmp, patch.object(host, "ART", Path(tmp)),
            patch.object(sys, "argv", ["host_capture_browser.py", "--run", "01"]),
            patch.dict(sys.modules, {"playwright.sync_api": MagicMock()}),
            patch.object(host, "fixtures"), patch.object(host, "free_port", side_effect=[1234, 1235]),
            patch.object(subprocess, "Popen") as launch, patch.object(host, "stop") as stop,
            patch.object(host, "wait_ready", side_effect=RuntimeError("failed")),
        ):
            with self.assertRaisesRegex(RuntimeError, "failed"):
                host.main()
            stop.assert_called_once_with(launch.return_value)


class TransportTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.wav = probe.tone()

    def test_pcm(self):
        self.assertEqual(len(self.wav), 192044)
        with wave.open(io.BytesIO(self.wav)) as wav:
            self.assertEqual(wav.getparams()[:5], (1, 2, 48000, 96000, "NONE"))
            samples = struct.unpack("<96000h", wav.readframes(96000))
        self.assertEqual((min(samples), max(samples)), (-8000, 8000))
        self.assertEqual(sum(a <= 0 < b for a, b in zip(samples, samples[1:])), 880)

    def test_commonjs(self):
        shim = probe.cjs_shim_bytes()
        self.assertIn(probe.CUE_BEATS.read_bytes(), shim)
        node("const window = {};\n" + shim.decode("utf-8") + """
const check = require("node:assert/strict");
const beats = window.require("./cueBeats.cjs");
check.equal(typeof beats.decodedMotion, "function");
check.equal(window.require("./cueBeats.cjs"), beats);
for (const id of ["./evil.cjs", "constructor", "__proto__"])
  check.throws(() => window.require(id), /Unsupported CommonJS require/);
""")

    def test_dependency_drift(self):
        args = re.findall(r"\brequire\s*\(([^)]*)\)", probe.AUDIO.read_text(encoding="utf-8"))
        self.assertEqual([arg.strip().strip("\"'") for arg in args], ["./cueBeats.cjs"])

    def test_monitor_selection_and_validation(self):
        # Stop at cache priming, after the real probe validates the graph.
        node("""
const check = require("node:assert/strict");
const window = {fetch: async () => { throw Error("priming"); },
  AudioContext: class { state = "running"; sampleRate = 48000; createAnalyser(){ return {}; } }};
const location = {origin: "http://127.0.0.1"};
const document = {querySelector: () => ({})};
class AudioBufferSourceNode {}
const createMcAudio = () => ({});
""" + probe.PROBE.replace('import {createMcAudio} from "./mcAudio.js";', '') + """
(async () => {
  const context = new window.AudioContext();
  const run = () => window.runProbe({});
  const mixed = Object.assign(context.createAnalyser(), {stageMonitor:"mixed", fftSize:512});
  await check.rejects(run, /analysis settings/);
  const speech = Object.assign(context.createAnalyser(), {stageMonitor:"speech", fftSize:512});
  await check.rejects(run, /priming/);
  check.equal(analyser, mixed);
  speech.fftSize = 256;
  await check.rejects(run, /analysis settings/);
  speech.fftSize = 512;
  mixed.stageMonitor = "unknown";
  await check.rejects(run, /analysis settings/);
  mixed.stageMonitor = "mixed";
  context.sampleRate = 44100;
  await check.rejects(run, /analysis settings/);
})().catch(error => { console.error(error); process.exitCode = 1; });
""")

    def test_statistics(self):
        rows = [{"ms": n + .126} for n in range(20, 0, -1)]
        self.assertEqual(probe.summarize(rows), {"ms": [10.63, 19.13, 20.13]})
        for invalid in (math.nan, math.inf, -1):
            with self.subTest(value=invalid), self.assertRaisesRegex(RuntimeError, "invalid metric ms"):
                probe.summarize([{"ms": 0}, {"ms": invalid}])

    def test_browser_failure_closes_server(self):
        api = MagicMock()
        browser = api.sync_playwright.return_value.__enter__.return_value.chromium.launch.return_value
        browser.new_page.side_effect = RuntimeError("page failure")
        with (
            patch.dict(sys.modules, {"playwright.sync_api": api}),
            patch.object(probe, "ThreadingHTTPServer") as factory, patch.object(threading, "Thread") as thread,
        ):
            thread.return_value.is_alive.return_value = False
            with self.assertRaisesRegex(RuntimeError, "page failure"):
                probe.run(20)
            browser.close.assert_called_once_with()
            factory.return_value.__enter__.return_value.shutdown.assert_called_once_with()
            thread.return_value.join.assert_called_once_with(timeout=5)
            factory.return_value.__exit__.assert_called_once()

    def setUp(self):
        self.hits = {}
        self.envelope = json.dumps({"audio": "data:audio/wav;base64," +
                                    base64.b64encode(self.wav).decode("ascii")}).encode("utf-8")
        self.handler = probe.handler(self.wav, self.envelope, self.hits)

    def test_loopback_http(self):
        with ThreadingHTTPServer(("127.0.0.1", 0), self.handler) as server:
            thread = threading.Thread(target=server.serve_forever, args=(.02,), daemon=True)
            thread.start()
            conn = HTTPConnection(*server.server_address, timeout=5)

            def get(path):
                conn.request("GET", path)
                return conn.getresponse()

            try:
                try:
                    conn.connect()
                except PermissionError as exc:
                    self.skipTest(f"Loopback connection denied: {exc}")
                self.check_routes(get)
            finally:
                conn.close()
                server.shutdown()
                thread.join(timeout=5)
                self.assertFalse(thread.is_alive())

    def test_in_memory_http(self):
        def get(path):
            sock = MagicMock()
            sock.makefile.return_value = io.BytesIO(
                f"GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n".encode("ascii"))
            self.handler(sock, ("127.0.0.1", 1234), None)
            sock.makefile.return_value = io.BytesIO(b"".join(bytes(c.args[0]) for c in sock.sendall.call_args_list))
            response = HTTPResponse(sock)
            response.begin()
            return response

        self.check_routes(get)

    def check_routes(self, get):
        js = "text/javascript; charset=utf-8"
        prefix = "/api/avatar/audio/tone."
        routes = {
            "/": ("text/html; charset=utf-8", None),
            "/cjs-shim.js": (js, probe.cjs_shim_bytes()),
            "/probe.js": (js, probe.PROBE.encode("utf-8")),
            "/mcAudio.js": (js, probe.AUDIO.read_bytes()),
            "/voiceInput": (js, None),
            prefix + "wav?fresh": ("audio/wav", self.wav),
            prefix + "wav?warm": ("audio/wav", self.wav),
            prefix + "json?fresh": ("application/json", self.envelope),
            prefix + "json?warm": ("application/json", self.envelope),
        }
        for path, (kind, expected) in routes.items():
            with self.subTest(path=path):
                response = get(path)
                body = response.read()
                self.assertEqual(response.status, 200)
                self.assertEqual(response.headers["Content-Type"], kind)
                self.assertEqual(response.headers["Content-Length"], str(len(body)))
                self.assertEqual(response.headers["Content-Security-Policy"],
                                 "default-src 'none'; script-src 'self'; connect-src 'self' data:")
                self.assertEqual(response.headers["Permissions-Policy"], "camera=(), microphone=()")
                cache = "private, max-age=3600" if path.endswith("?warm") else "no-store"
                self.assertEqual(response.headers["Cache-Control"], cache)
                if path == "/":
                    self.assertIn(b'<script src="/cjs-shim.js"></script>'
                                  b'<script type="module" src="/probe.js"></script>', body)
                elif path == "/voiceInput":
                    self.assertIn(b"export function openConvertedInput", body)
                else:
                    self.assertEqual(body, expected)
        for path, status in (("/favicon.ico", 204), ("/missing", 404)):
            response = get(path)
            self.assertEqual(response.status, status)
            self.assertEqual(response.read(), b"")
        self.assertEqual(self.hits, {path: 1 for path in routes if path.startswith(prefix)})


if __name__ == "__main__":
    unittest.main()
