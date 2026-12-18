"""Browser-free regression checks for the synthetic rehearsal harness."""
import ast
from contextlib import contextmanager
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, call, patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
try:
    import meter_continuity
    import rehearsal
    import shortcuts
    from stage_cases import StageCases
finally:
    sys.path.pop(0)


class HarnessTests(unittest.TestCase):
    def test_cli_guards(self):
        for flags, args, reason in [
            (["-O"], ["--suite", "smoke"], "PYTHONOPTIMIZE"),
            *[([], ["--suite", "safety", "--samples", n], "--samples must be >= 1") for n in ("0", "-1")]
        ]:
            result = subprocess.run([sys.executable, "-B", *flags, str(HERE / "rehearsal.py"), *args],
                                    capture_output=True, timeout=10)
            self.assertEqual(result.returncode, 2, result.stderr)
            self.assertIn(reason.encode(), result.stderr)
            self.assertNotIn(b'"success": true', result.stdout)
        with self.assertRaisesRegex(ValueError, "samples"):
            StageCases.panic_case(SimpleNamespace(args=SimpleNamespace(samples=0)))

    def test_assertions_do_not_drive_show(self):
        for module in ("stage_cases", "rehearsal", "shortcuts", "meter_continuity"):
            tree = ast.parse((HERE / (module + ".py")).read_text(encoding="utf8"))
            for assertion in (n for n in ast.walk(tree) if isinstance(n, ast.Assert)):
                for node in ast.walk(assertion):
                    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
                        name = node.func.attr
                        forbidden = (name.startswith("wait") or name in
                                     {"control", "video", "spin", "click", "press", "fetch", "until", "service"}
                                     or (name == "api" and (len(node.args) > 1 or node.keywords)))
                        self.assertFalse(forbidden, (module, node.lineno, name))

    def failed_child(self, script, reason, bad_log=False):
        popen = subprocess.Popen
        children = []

        def track(*args, **kwargs):
            children.append(popen(*args, **kwargs))
            return children[-1]

        with tempfile.TemporaryDirectory() as tmp, patch.object(subprocess, "Popen", track):
            log = Path(tmp) if bad_log else Path(tmp) / "child.log"
            with self.assertRaisesRegex(RuntimeError, reason):
                rehearsal.start([sys.executable, "-B", "-u", "-c", script], tmp, log,
                                timeout=3 if bad_log else .3)
            child, = children
            self.assertIsNotNone(child.poll())
            self.assertTrue(child.stdout.closed and child.stdin.closed)

    def test_start_timeout(self):
        self.failed_child("import time; time.sleep(60)", "startup timeout")

    def test_ignore_termination(self):
        self.failed_child("import signal,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); time.sleep(60)",
                          "startup timeout")

    def test_early_eof(self):
        self.failed_child("print('early exit')", "early exit")

    def test_bad_log(self):
        self.failed_child("while True: print('x'*65536)", "log write failed", True)

    def test_flush_failure_after_ready_keeps_draining(self):
        fd = MagicMock()
        fd.flush.side_effect = [None, OSError("disk full")]
        script = "print('READY 1'); print(('x'*4096+'\\n')*512)"
        with patch.object(rehearsal, "open", return_value=fd, create=True):
            proc = rehearsal.start([sys.executable, "-B", "-u", "-c", script], HERE, "unused", timeout=5)
            try:
                self.assertEqual(proc.wait(5), 0)
                self.assertEqual(str(proc.log_error), "disk full")
                fd.close.assert_called_once()
            finally:
                rehearsal.stop(proc)

    def test_studio_env(self):
        base = {"PATH": "keep", "VITE_STAGE_ALLOWED_ORIGINS": "old",
                "VITE_STAGE_PARENT_ORIGIN": "old", "VITE_STAGE_ALLOWED_PORTS": "18888",
                "VITE_STAGE_PARENT_PORT": "9999", "vite_stage_custom": "old"}
        for port in (1234, 18888, 49152):
            with self.subTest(port=port):
                self.assertEqual(rehearsal.studio_env(port, base), {
                    "PATH": "keep",
                    "VITE_STAGE_ALLOWED_ORIGINS": f"http://127.0.0.1:{port},http://localhost:{port}",
                    "VITE_STAGE_ALLOWED_PORTS": str(port),
                    "VITE_STAGE_PARENT_PORT": str(port),
                })
        for port in (0, -1, 65536, True, "1234"):
            with self.subTest(port=port), self.assertRaisesRegex(ValueError, "^invalid stage port$"):
                rehearsal.studio_env(port, base)

    def test_studio_env_on_retry(self):
        ports = [(1234, 1235), (49152, 49153)]
        launches = [None, RuntimeError("EADDRINUSE"), None, None]
        with tempfile.TemporaryDirectory() as tmp, patch.object(rehearsal, "free_ports", side_effect=ports), \
                patch.object(rehearsal, "start", side_effect=launches) as start, \
                patch.object(rehearsal.Show, "api", side_effect=LookupError("started")), \
                patch.object(rehearsal.os, "environ", {"VITE_STAGE_ALLOWED_PORTS": "18888", "PATH": "keep"}):
            args = SimpleNamespace(out=tmp, studio=HERE, dist=HERE,
                                   inference="cpu", suite="smoke")
            show = rehearsal.Show(args, tmp)
            with self.assertRaisesRegex(LookupError, "started"):
                show.launch(None)
        self.assertEqual(start.call_count, 4)
        for index, (port, studio_port) in enumerate(ports):
            studio, server = start.call_args_list[index * 2:index * 2 + 2]
            self.assertEqual(studio.args[0][-1], str(studio_port))
            self.assertEqual(studio.kwargs["env"], rehearsal.studio_env(port, {"PATH": "keep"}))
            self.assertEqual(server.args[0][-4:], [str(port), str(studio_port), "cpu", "smoke"])
            self.assertNotIn("env", server.kwargs)

    def test_studio_env_in_child(self):
        base = dict(rehearsal.os.environ, VITE_STAGE_ALLOWED_PORTS="18888",
                    VITE_STAGE_PARENT_ORIGIN="old", vite_stage_custom="old")
        script = """
import os
print("READY", os.getenv("VITE_STAGE_ALLOWED_ORIGINS"), os.getenv("VITE_STAGE_ALLOWED_PORTS"),
      os.getenv("VITE_STAGE_PARENT_PORT"), "VITE_STAGE_PARENT_ORIGIN" in os.environ,
      "vite_stage_custom" in os.environ, flush=True)
input()
"""
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "child.log"
            proc = rehearsal.start([sys.executable, "-B", "-c", script], tmp, log,
                                   env=rehearsal.studio_env(1234, base), timeout=10)
            rehearsal.stop(proc)
            self.assertEqual(log.read_text(encoding="utf8").strip(),
                             "READY http://127.0.0.1:1234,http://localhost:1234 1234 1234 False False")

    def test_studio_shutdown(self):
        for event in ("data", "end", "close"):
            self.assertIn(f'process.stdin.once("{event}", shutdown)', rehearsal.STUDIO)
        for event in ("SIGTERM", "SIGINT"):
            self.assertIn(f'process.once("{event}", shutdown)', rehearsal.STUDIO)
        self.assertIn("process.stdin.resume()", rehearsal.STUDIO)

    def test_close_all(self):
        show = MagicMock()
        show.service.side_effect = [RuntimeError("first"), RuntimeError("second"), None]
        with self.assertRaisesRegex(RuntimeError, "first"):
            rehearsal.Show.close(show)
        self.assertEqual(show.service.call_args_list, [call(name, False) for name in ("show", "studio")])
        self.assertEqual((show.show, show.studio), (None, None))

    def test_stop_force_kill(self):
        proc = MagicMock(pid=123)
        proc.poll.return_value = None
        proc.wait.side_effect = [subprocess.TimeoutExpired("test", 5), subprocess.TimeoutExpired("test", 8), 0]
        with patch.object(subprocess, "run"):
            rehearsal.stop(proc)
        proc.terminate.assert_called_once()
        proc.kill.assert_called_once()
        self.assertEqual(proc.wait.call_args_list, [call(5), call(8), call(5)])
        proc.stdout.close.assert_called_once()

    def test_ports(self):
        for _ in range(15):
            ports = rehearsal.free_ports(3)
            self.assertEqual(len(set(ports)), 3)
            self.assertTrue(all(0 < p <= 65535 for p in ports))

    def test_retry_launch(self):
        show = MagicMock()
        show.args.suite = "smoke"
        show.service.side_effect = [None, RuntimeError("EADDRINUSE"), None, None]
        show.api.side_effect = LookupError("started")
        with patch.object(rehearsal, "free_ports", return_value=[1001, 1002]) as ports:
            with self.assertRaisesRegex(LookupError, "started"):
                rehearsal.Show.launch(show, None)
        ports.assert_called_once_with(2)
        show.close.assert_called_once()
        self.assertEqual(show.url, "http://127.0.0.1:1001")
        self.assertEqual(show.service.call_count, 4)

    def test_shift_panic(self):
        for fail_at in (None, "held", "panic"):
            show = MagicMock()
            show.api.return_value = {"videos": {"telemetry": {"status": "autoplay-muted"}}}
            page = show.stage
            order = []
            page.keyboard.down.side_effect = lambda key: order.append(("down", key))
            page.keyboard.press.side_effect = lambda key: order.append(("press", key))
            page.keyboard.up.side_effect = lambda key: order.append(("up", key))

            def evaluate(js):
                if "!window.__unmutedDuringShiftPanic" in js:
                    phase = "held" if "stageUnlockBtn" in js else "panic"
                    order.append(phase)
                    return phase != fail_at

            page.evaluate.side_effect = evaluate
            if fail_at:
                with self.assertRaises(AssertionError):
                    StageCases.shift_panic_muted(show)
            else:
                StageCases.shift_panic_muted(show)
                self.assertEqual(order, [("down", "Shift"), "held", ("press", "KeyX"), ("up", "Shift"), "panic"])
            page.keyboard.up.assert_called_once_with("Shift")
            self.assertIn("removeEventListener", page.evaluate.call_args.args[0])

    def test_mode_shortcuts(self):
        modes = ("face", "upper", "full", "manual", "auto", "audio", "video", "human")
        for source in ("admin", "stage"):
            for digit, mode in enumerate(modes, 1):
                with self.subTest(source=source, mode=mode):
                    show = MagicMock()
                    show.wait_mc.return_value = {"stage": {"cameraActive": True}}
                    page = getattr(show, source)
                    page.evaluate.side_effect = [0, ([10], [{"ms": 12, "mode": mode}])]
                    StageCases.change_mode(show, mode, source)
                    args = (page,) if source == "admin" else ()
                    show.spin.assert_called_once_with(f"Shift+{digit}", *args)

    def test_control_playback_revision(self):
        show = MagicMock()
        show.api.side_effect = [{"director": {"playbackRevision": 7}}, {"state": {}}, {"state": {}}]
        rehearsal.Show.control(show, "set-mode", mode="video")
        rehearsal.Show.control(show, "set-mode", mode="auto", expectedPlaybackRevision=5)
        self.assertEqual(show.api.call_args_list, [
            call(),
            call("/admin/avatar/control", {"action": "set-mode", "mode": "video", "expectedPlaybackRevision": 7}),
            call("/admin/avatar/control", {"action": "set-mode", "mode": "auto", "expectedPlaybackRevision": 5}),
        ])

    def test_award_race(self):
        show, route = MagicMock(), MagicMock()
        route.fetch.return_value.json.return_value = {"state": {"avatar": {"enabled": True},
                                                                "video": {"status": "playing"}}}
        show.stage.route.side_effect = lambda url, handler, **kw: handler(route)
        StageCases.award_video_panic_race(show)
        route.fulfill.assert_called_once()
        wrapper = show.stage.evaluate.call_args_list[0].args[0]
        # Deliver headers, then hold the body across a full event-loop turn.
        script = """
const assert = require('node:assert/strict');
const body = Promise.withResolvers();
const frames = [];
global.window = {fetch: async () => ({json: () => body.promise})};
global.requestAnimationFrame = fn => frames.push(fn);
(""" + wrapper + """)();
(async () => {
  const response = await window.fetch('/api/stage/awards/navigate');
  const pending = response.json();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(window.__awardNavSettled, false);
  assert.equal(frames.length, 0);
  body.resolve({state: 42});
  assert.deepEqual(await pending, {state: 42});
  assert.equal(window.__awardNavSettled, true);
  assert.equal(window.__awardNavApplied, false);
  frames.shift()();
  assert.equal(window.__awardNavApplied, true);
})();
"""
        subprocess.run(["node", "-"], input=script, text=True, check=True, timeout=5)
        show.stage.wait_for_function.assert_called_with("window.__awardNavApplied === true")
        show.stage.wait_for_timeout.assert_not_called()

    def test_poll_race(self):
        show = MagicMock()
        page = show.stage
        page.route.side_effect = lambda url, handler, **kw: handler(MagicMock())
        show.api.side_effect = [{"showSeq": 6}, {"showSeq": 8}]
        show.video.side_effect = [{"showSeq": 7}, {"showSeq": 9}]

        @contextmanager
        def expect(predicate):
            index = page.expect_response.call_count - 1
            seq, volume = [(7, .20), (9, .19)][index]
            self.assertEqual(show.api.call_count, index + 1)
            self.assertEqual(show.video.call_count, index)
            response = MagicMock(url="http://localhost/api/state?view=stage", ok=True)
            yield SimpleNamespace(value=response)
            self.assertEqual(show.video.call_count, index + 1)
            show.video.assert_called_with("config", volume=volume)
            body = {"avatar": {"enabled": True}, "video": {"status": "playing", "volume": volume}}
            for old in (seq-2, seq-1):
                response.json.return_value = dict(body, showSeq=old)
                self.assertFalse(predicate(response))
            response.json.side_effect = ValueError("invalid JSON")
            self.assertFalse(predicate(response))
            response.json.side_effect = None
            response.json.return_value = dict(body, showSeq=seq, video={"volume": .9})
            self.assertFalse(predicate(response))
            response.json.return_value = dict(body, showSeq=seq+1)
            response.ok = False
            self.assertFalse(predicate(response))
            response.ok = True
            self.assertTrue(predicate(response))

        page.expect_response.side_effect = expect
        StageCases.local_video_panic_race(show)
        waits = page.wait_for_function.call_args_list
        self.assertEqual([w.kwargs["arg"] for w in waits], [8, 10])
        self.assertTrue(all("__stagePollAppliedSeq" in w.args[0] for w in waits))
        page.wait_for_timeout.assert_not_called()
        page.evaluate.assert_called_with("window.__restoreStageFetch()")

    def test_revoke(self):
        for delay in (4500, 5200, 7500):
            event = {"type": "revoke", "ms": delay + 100, "stageId": "A"}
            self.assertEqual(meter_continuity.revoke_delay([event], 100, "A"), delay)
        for events in ([], [event, event], [dict(event, stageId="B")],
                       [dict(event, ms=4599)], [dict(event, ms=7601)]):
            with self.assertRaises(AssertionError):
                meter_continuity.revoke_delay(events, 100, "A")

    def test_camera_before_remount(self):
        show = MagicMock()
        show.rig.return_value.evaluate.return_value = 0
        show.get_log.return_value = [{"at": 100, "width": 640}]
        with self.assertRaises(AssertionError):
            shortcuts.assert_no_camera(show, "remounted")
        show.get_log.assert_called_with("iframeCaptures")
        show.get_log.return_value = []
        shortcuts.assert_no_camera(show, "clean")
        show.rig.return_value.evaluate.return_value = 1
        with self.assertRaises(AssertionError):
            shortcuts.assert_no_camera(show, "current")

    def test_audio_fallback(self):
        show = MagicMock()
        show.stage.evaluate.return_value = 123
        show.wait_idle.return_value = {"progress": {"next": 1}}
        show.api.return_value = {"videos": {"active": {"active": False}}, "director": {"active": None}}
        show.get_log.side_effect = lambda key: [] if key == "media" else [{"audible": False}]
        StageCases.no_rig(show)
        calls = show.mock_calls
        wait, = [c for c in calls if c[0] == "stage.wait_for_function" and "measurements.levels" in c.args[0]]
        self.assertIn("audible === true", wait.args[0])
        self.assertEqual(wait.kwargs, {"arg": 123, "timeout": 5000})
        self.assertLess(calls.index(call.stage.evaluate("Date.now()")), calls.index(call.present("B1")))
        self.assertLess(calls.index(call.wait_playing("name", next_index=0)), calls.index(wait))
        self.assertLess(calls.index(wait), calls.index(call.control("pause")))

    def test_non_text_shortcuts(self):
        show, page = MagicMock(), MagicMock()
        response = MagicMock(url="http://localhost" + shortcuts.CONTROL, status=200)
        response.request.method = "POST"
        response.request.post_data_json = {"motionPreset": "listening"}

        def expect(predicate):
            response.request.post_data_json = None
            self.assertFalse(predicate(response))
            response.request.post_data_json = {"motionPreset": "listening"}
            self.assertTrue(predicate(response))
            context = MagicMock()
            context.__enter__.return_value.value = response
            return context

        page.expect_response.side_effect = expect
        self.assertEqual(shortcuts.check_non_text_inputs(show, page, "stage"), 3)
        page.bring_to_front.assert_called_once()
        inputs = [c.args[1] for c in page.evaluate.call_args_list if len(c.args) == 2]
        self.assertEqual(inputs, ["checkbox", "range", "radio"])
        self.assertEqual(page.keyboard.press.call_args_list, [call("Shift+L")] * 3)
        waits = show.rig.return_value.wait_for_function.call_args_list
        self.assertEqual(len(waits), 3)
        self.assertTrue(all("listening" in w.args[0] and "keyMotions" in w.args[0] for w in waits))
        for tag in ("input", "textarea", "select", "div"):
            self.assertIn("'" + tag + "'", shortcuts.IGNORED)


if __name__ == "__main__":
    unittest.main()
