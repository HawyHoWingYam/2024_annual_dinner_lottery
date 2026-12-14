"""A07 desk policy. No physical input device, LLVC service or local voice files."""
import contextlib
from http.client import HTTPConnection
from functools import partial
import io
from pathlib import Path
import sys
import threading
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/"server/scripts"))
try:
    import host_capture as desk
finally:
    sys.path.pop(0)


class DeskTest(unittest.TestCase):
    def test_explicit_mode_and_two_distinct_ports(self):
        with patch.object(desk, "run") as run:
            for flags in ("", "--pract", "--practice --test-only", "--practice --port 100",
                          "--test-only --voice-port 70000", "--practice --port 19983"):
                with self.subTest(flags=flags), patch.object(sys,"argv",["host_capture", *flags.split()]), \
                        contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as error:
                    desk.main()
                self.assertEqual(error.exception.code, 2)
            run.assert_not_called()
            with patch.object(sys,"argv",["host_capture","--test-only"]):
                desk.main()
                run.assert_called_once_with(18889,19983,True)
            with patch.object(sys,"argv",["host_capture","--practice","--port","19000","--voice-port","20000"]):
                desk.main()
                run.assert_called_with(19000,20000,False)

    def test_test_only_never_permits_devices(self):
        for test_only in (True, False):
            with self.subTest(test_only=test_only):
                assets = desk.content(19001, test_only)
                self.assertEqual(set(assets),{"/","/desk.js","/take.js","/voiceInput.js",
                                              "/mc-voice-worklet.js","/mc-voice-worker.js"})
                marker = 'data-test="'+str(test_only).lower()+'"'
                self.assertIn(marker.encode(), assets["/"])
                self.assertIn(b'data-voice-port="19001"', assets["/"])
                self.assertNotIn(b"{{", assets["/"])
                handler = partial(desk.Desk,assets=assets,port=19001,test_only=test_only)
                with desk.ThreadingHTTPServer(("127.0.0.1",0),handler) as server:
                    thread = threading.Thread(target=server.serve_forever, args=(.02,), daemon=True)
                    thread.start()
                    try:
                        for path, expected in assets.items():
                            with contextlib.closing(HTTPConnection("127.0.0.1",server.server_port,timeout=3)) as http:
                                http.request("GET",path)
                                result = http.getresponse()
                                self.assertEqual(result.status, 200)
                                self.assertEqual(result.getheader("Permissions-Policy"),"camera=(), microphone="+
                                                 ("()" if test_only else "(self)"))
                                self.assertEqual(result.getheader("Cache-Control"),"no-store")
                                self.assertIn("connect-src 'self' ws://127.0.0.1:19001;",
                                              result.getheader("Content-Security-Policy"))
                                self.assertEqual(result.read(), expected)
                    finally:
                        server.shutdown()
                        thread.join(3)
                        self.assertFalse(thread.is_alive())


if __name__ == "__main__":
    unittest.main()
