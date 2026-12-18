"""Run directly for mobile browser smoke tests, or via unittest for offline checks."""

import argparse
import asyncio
import base64
import hashlib
import json
import os
from pathlib import Path
import struct
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit


ROOT = Path(__file__).resolve().parents[1]
PUBLIC_DIR = ROOT / "interaction/cloud/public"
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
TOKEN = "red.seat_mobile_01.1.0123456789abcdef"
VIEWPORTS = {
    "iPhone-SE": {"width": 375, "height": 667},
    "Android-360": {"width": 360, "height": 800},
}
ASSETS = {
    "/index.html": "text/html",
    "/app.js": "application/javascript",
    "/styles.css": "text/css",
}
DAMM = (
    "0317598642", "7092154863", "4206871359", "1750983426", "6123045978",
    "3674209581", "5869720134", "8945362017", "9438617205", "2581436790",
)


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--headed", action="store_true")
    return parser.parse_args(argv)


def _headers_absent_in_sparse_checkout(public_dir=None):
    directory = PUBLIC_DIR if public_dir is None else Path(public_dir)
    if (directory / "_headers").exists():
        return False
    return not directory.exists() or not any(directory.iterdir())


def parse_headers_file(path):
    headers = []
    active = False
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if not line[0].isspace():
            active = line.strip() == "/*"
        elif active:
            name, value = line.split(":", 1)
            headers.append((name.strip(), value.strip()))
    if not any(k.lower() == "content-security-policy" and v for k, v in headers):
        raise ValueError(f"Missing /* Content-Security-Policy in {path}")
    return headers


def _damm(digits):
    state = 0
    for digit in digits:
        state = int(DAMM[state][int(digit)])
    return state


def _card_digits(value, length):
    return (isinstance(value, str) and len(value) == length and value.isascii()
            and value.isdigit() and value[0] != "0")


def make_damm_code(prefix5):
    if not _card_digits(prefix5, 5):
        raise ValueError("Expected five ASCII digits with a nonzero first digit")
    return prefix5 + str(_damm(prefix5))


def valid_damm_code(code):
    return _card_digits(code, 6) and _damm(code) == 0


def ws_accept_key(key):
    data = (key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")
    return base64.b64encode(hashlib.sha1(data).digest()).decode("ascii")


def encode_ws_frame(opcode, payload: bytes):
    size = len(payload)
    if size < 126:
        length = bytes([size])
    elif size <= 65535:
        length = struct.pack("!BH", 126, size)
    else:
        length = struct.pack("!BQ", 127, size)
    return bytes([0x80 | opcode]) + length + payload


def encode_ws_close(code: int, reason: str = ""):
    payload = struct.pack("!H", code) + reason.encode("utf-8")
    if len(payload) > 125:
        raise ValueError("Close reason exceeds 123 bytes")
    return encode_ws_frame(8, payload)


async def read_ws_frame(reader):
    first, second = await reader.readexactly(2)
    size = second & 127
    if size in (126, 127):
        size = int.from_bytes(await reader.readexactly(2 if size == 126 else 8), "big")
    mask = await reader.readexactly(4) if second & 128 else None
    payload = await reader.readexactly(size)
    if mask:
        payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
    return first & 15, payload


def now_ms():
    return int(time.time() * 1000)


class MockCloudServer:
    """All mutable game state lives on the server event loop."""

    def __init__(self, token=TOKEN):
        self.token = token
        self.headers = parse_headers_file(PUBLIC_DIR / "_headers")
        self.clients = set()
        self.all_writers = set()
        self.tokens = []
        self.batches = []
        self.receipts = {}
        self.round = {}

    def __enter__(self):
        # Keep Windows loopback resets out of Proactor transport callbacks.
        self.loop = asyncio.SelectorEventLoop() if os.name == "nt" else asyncio.new_event_loop()
        self.thread = threading.Thread(target=self.loop.run_forever, daemon=True)
        self.thread.start()
        try:
            self.listener = self._run(asyncio.start_server(self._handle, "127.0.0.1", 0))
            port = self.listener.sockets[0].getsockname()[1]
            self.base_url = f"http://127.0.0.1:{port}"
            self.configure_round("initial", "LOBBY")
            return self
        except BaseException:
            self.__exit__(None, None, None)
            raise

    def _run(self, coro):
        return asyncio.run_coroutine_threadsafe(coro, self.loop).result(timeout=5)

    def __exit__(self, *exc):
        try:
            self._run(self._shutdown())
        finally:
            self.loop.call_soon_threadsafe(self.loop.stop)
            self.thread.join()
            self.loop.close()

    async def _shutdown(self):
        if hasattr(self, "listener"):
            self.listener.close()
        # Include speculative browser connections still waiting for HTTP headers.
        for writer in list(self.all_writers):
            writer.close()
            if writer.transport:
                writer.transport.abort()
        pending = asyncio.all_tasks() - {asyncio.current_task()}
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)
        if hasattr(self, "listener"):
            try:
                await asyncio.wait_for(self.listener.wait_closed(), timeout=1.0)
            except asyncio.TimeoutError:
                pass  # All tracked transports have already been aborted.

    def _receipt(self):
        return {"confirmedTaps": sum(self.acked_by_seq.values()),
                "ackedSeqs": sorted(self.acked_by_seq)}

    def stats(self):
        async def snapshot():
            receipt = self._receipt()
            return dict(connections=len(self.tokens), tokens=self.tokens.copy(),
                        batches=json.loads(json.dumps(self.batches)),
                        confirmed_taps=receipt["confirmedTaps"], acked_seqs=receipt["ackedSeqs"])
        return self._run(snapshot())

    @staticmethod
    def _send(writer, message):
        writer.write(encode_ws_frame(1, json.dumps(message).encode()))

    def configure_round(self, round_id, state, *, mode="race", start_at=None,
                        end_at=None, seal_at=None, batch_interval_ms=600,
                        batch_count=3, reset_receipt=False):
        async def update():
            if reset_receipt:
                self.receipts.pop(round_id, None)
            self.acked_by_seq = self.receipts.setdefault(round_id, {})
            self.round = dict(roundId=round_id, mode=mode, state=state, startAt=start_at,
                              endAt=end_at, sealAt=seal_at, batchIntervalMs=batch_interval_ms,
                              batchCount=batch_count, chargeTarget=50, coopTarget=1000)
            for writer in self.clients:
                self._send(writer, dict(type="state", serverNow=now_ms(), **self.round))
        self._run(update())

    def close_clients(self, code, reason=""):
        async def close():
            for writer in list(self.clients):
                self.clients.discard(writer)
                writer.write(encode_ws_close(code, reason))
                await writer.drain()
                writer.close()
        self._run(close())

    async def _http(self, writer, path, status="200 OK"):
        if path == "/":
            path = "/index.html"
        if status == "200 OK" and path in ASSETS:
            body = (PUBLIC_DIR / path[1:]).read_bytes()
            mime = ASSETS[path]
        else:
            if status == "200 OK":
                status = "404 Not Found"
            body, mime = status.encode(), "text/plain"
        lines = [f"HTTP/1.1 {status}", f"Content-Type: {mime}; charset=utf-8",
                 f"Content-Length: {len(body)}", "Connection: close"]
        lines.extend(f"{key}: {value}" for key, value in self.headers)
        writer.write(("\r\n".join(lines) + "\r\n\r\n").encode() + body)
        await writer.drain()

    async def _handle(self, reader, writer):
        self.all_writers.add(writer)
        try:
            raw = await reader.readuntil(b"\r\n\r\n")
            request, *lines = raw.decode("latin1").splitlines()
            method, target, _ = request.split()
            url = urlsplit(target)
            if method != "GET":
                return await self._http(writer, url.path, "405 Method Not Allowed")
            if url.path != "/ws/player":
                return await self._http(writer, url.path)
            headers = {}
            for line in lines:
                name, _, value = line.partition(":")
                headers[name.lower()] = value.strip()
            key = headers.get("sec-websocket-key", "")
            try:
                valid_key = len(base64.b64decode(key, validate=True)) == 16
            except ValueError:
                valid_key = False
            if headers.get("upgrade", "").lower() != "websocket" or not valid_key:
                return await self._http(writer, url.path, "400 Bad Request")
            tokens = parse_qs(url.query).get("token")
            if tokens != [self.token]:
                return await self._http(writer, url.path, "403 Forbidden")
            writer.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"
                          "Connection: Upgrade\r\n"
                          f"Sec-WebSocket-Accept: {ws_accept_key(key)}\r\n\r\n").encode())
            self.tokens.append(tokens[0])
            self.clients.add(writer)
            self._send(writer, dict(type="hello", serverNow=now_ms(), **self.round, **self._receipt()))
            await writer.drain()
            while writer in self.clients:
                opcode, payload = await read_ws_frame(reader)
                if opcode == 8:
                    writer.write(encode_ws_frame(8, payload))
                    await writer.drain()
                    break
                if opcode == 9:
                    writer.write(encode_ws_frame(10, payload))
                    await writer.drain()
                elif opcode == 1:
                    msg = json.loads(payload)
                    if msg["type"] == "batch" and msg["roundId"] == self.round["roundId"]:
                        self.batches.append(msg)
                        for item in [*msg.get("missedBatches", []), msg]:
                            self.acked_by_seq.setdefault(item["seq"], item["delta"])
                        self._send(writer, dict(type="ack", ok=True, roundId=msg["roundId"],
                                                seq=msg["seq"], **self._receipt()))
                        await writer.drain()
        except (asyncio.IncompleteReadError, ConnectionError):
            pass  # Navigation can drop a connection without a close frame.
        finally:
            self.clients.discard(writer)
            try:
                writer.close()
                await writer.wait_closed()
            except (ConnectionError, OSError, asyncio.CancelledError):
                pass
            finally:
                self.all_writers.discard(writer)


def exercise_viewport(page, server, base_url, viewport, expect):
    errors = []
    page.add_init_script("""
        window.cspViolations = [];
        document.addEventListener("securitypolicyviolation", e => {
            window.cspViolations.push({directive: e.violatedDirective, blocked: e.blockedURI});
        });
    """)
    page.on("pageerror", lambda error: errors.append(str(error)))

    def on_console(msg):
        url = msg.location.get("url", "")
        if msg.type == "error" and not (urlsplit(url).path == "/favicon.ico" and "404" in msg.text):
            errors.append(f"{url} {msg.text}")

    page.on("console", on_console)
    locate = page.locator
    tap = locate("#tap")

    def assert_no_overflow(label):
        widths = page.evaluate("""() => ({
            sw: document.documentElement.scrollWidth,
            bw: document.body.scrollWidth, iw: window.innerWidth
        })""")
        context = f"{viewport} {label}"
        assert max(widths["sw"], widths["bw"]) <= widths["iw"], (context, widths)
        violations = page.evaluate("window.cspViolations")
        assert violations == [], (context, violations)
        assert not errors, (context, errors)

    def check_card(label):
        expect(locate("#invalid")).to_be_hidden()
        expect(locate("#team")).to_have_text("紅隊")
        expect(locate("#mascot")).to_have_text("三文魚飯糰")
        expect(locate("#code")).to_have_text("123 459")
        expect(locate("#join")).to_be_enabled()
        assert page.evaluate("location.hash") == ""
        assert page.evaluate("JSON.parse(sessionStorage.getItem('onigiri.card.v1'))") == card
        assert_no_overflow(label)

    def check_phase(label, caption, status, timer=None, *, enabled=False):
        expect(locate("#status")).to_have_text(status)
        expect(locate("#tapLabel")).to_have_text(caption)
        if enabled:
            expect(tap).to_be_enabled()
        else:
            expect(tap).to_be_disabled()
        if timer is not None:
            expect(locate("#time")).to_have_text(timer)
        if label.startswith("sealed"):
            assert "成績已公布" not in locate("#status").inner_text()
            assert "成績已公布" not in locate("body").inner_text()
        assert_no_overflow(label)

    def join_lobby(label):
        locate("#join").click()
        expect(locate("#menti")).to_be_hidden()
        expect(locate("#race")).to_be_visible()
        expect(locate("#mode")).to_have_text("飯糰競速")
        check_phase(label, "等候倒數", "已入隊，請保持畫面開啟。")

    round_id = f"r-e2e-{viewport}-1"
    server.configure_round(round_id, "LOBBY", reset_receipt=True)
    card = dict(token=TOKEN, code=make_damm_code("12345"), menti="https://www.menti.com/test")
    response = page.goto(f"{base_url}/#t={TOKEN}&c={card['code']}&m={card['menti']}")
    csp = dict(parse_headers_file(PUBLIC_DIR / "_headers"))["Content-Security-Policy"]
    assert response.header_value("content-security-policy") == csp
    check_card("menti-card")
    join_lobby("lobby")

    start = now_ms() + 900
    timing = dict(start_at=start, end_at=start + 1800, seal_at=start + 2600)
    server.configure_round(round_id, "COUNTDOWN", **timing)
    check_phase("countdown", "準備好！", "倒數後，盡快連按大按鈕。")
    page.wait_for_timeout(max(0, start - now_ms()))
    server.configure_round(round_id, "RUNNING", **timing)
    check_phase("running", "按我！", "不停連按，為隊伍打氣！", enabled=True)
    for _ in range(5):
        tap.click()
    expect(locate("#local")).to_have_text("5")
    expect(locate("#confirmed")).to_have_text("5", timeout=5000)
    stats = server.stats()
    assert stats["confirmed_taps"] == 5 and 1 in stats["acked_seqs"], stats
    assert_no_overflow("ack")

    server.configure_round(round_id, "SEALED", **timing)
    check_phase("sealed", "多謝參與", "已封盤，請留意大屏幕。", "完場")
    assert page.url == base_url + "/"
    page.reload(wait_until="domcontentloaded")
    check_card("menti-reloaded")
    locate("#join").click()
    expect(locate("#confirmed")).to_have_text("5")
    expect(locate("#local")).to_have_text("5")
    check_phase("sealed-reloaded", "多謝參與", "已封盤，請留意大屏幕。", "完場")
    server.configure_round(round_id, "PUBLISHED", **timing)
    check_phase("published", "多謝參與", "成績已公布，請看大屏幕！", "完場")

    locate("#back").click()
    expect(locate("#menti")).to_be_visible()
    check_card("back")
    server.configure_round(f"r-e2e-{viewport}-2", "LOBBY", reset_receipt=True)
    join_lobby("second-lobby")
    expect(locate("#confirmed")).to_have_text("0")
    before = server.stats()["connections"]
    server.close_clients(4009, "SESSION_TAKEN_OVER")
    check_phase("taken-over-4009", "暫停", "此卡已在另一個瀏覽器入隊。", "—")
    expect(locate("#retry")).to_be_hidden()
    page.wait_for_timeout(800)
    assert server.stats()["connections"] == before
    expect(locate("#retry")).to_be_hidden()
    assert_no_overflow("after-4009")


def run_browser_smoke(args=None):
    from playwright.sync_api import expect, sync_playwright

    args = args or parse_args([])
    with sync_playwright() as pw, MockCloudServer() as server:
        browser = pw.chromium.launch(headless=not args.headed,
                                     executable_path=str(EDGE) if EDGE.is_file() else None)
        try:
            for name, viewport in VIEWPORTS.items():
                context = browser.new_context(viewport=viewport, is_mobile=True, has_touch=True)
                try:
                    exercise_viewport(context.new_page(), server, server.base_url, name, expect)
                    print(f"{name} passed")
                finally:
                    context.close()
        finally:
            browser.close()


class CloudPlayerUnitTest(unittest.TestCase):
    def test_configuration(self):
        self.assertEqual(ROOT, Path(__file__).resolve().parents[1])
        self.assertFalse(parse_args([]).headed)
        headers_path = PUBLIC_DIR / "_headers"
        if _headers_absent_in_sparse_checkout(PUBLIC_DIR):
            self.skipTest("sparse checkout omits interaction/cloud/public/_headers")
        headers = dict(parse_headers_file(headers_path))
        for name in ("Content-Security-Policy", "X-Content-Type-Options",
                     "X-Frame-Options", "Referrer-Policy"):
            self.assertTrue(headers[name])

    def test_sparse_checkout_headers_guard(self):
        with tempfile.TemporaryDirectory() as tmp:
            public_dir = Path(tmp) / "public"
            with patch(f"{__name__}.PUBLIC_DIR", public_dir):
                with self.assertRaises(unittest.SkipTest):
                    self.test_configuration()

                public_dir.mkdir()
                with self.assertRaises(unittest.SkipTest):
                    self.test_configuration()

                index = public_dir / "index.html"
                index.touch()
                with self.assertRaises(FileNotFoundError):
                    self.test_configuration()
                index.unlink()

                headers_path = public_dir / "_headers"
                headers = (
                    "/*\n"
                    "  X-Content-Type-Options: nosniff\n"
                    "  X-Frame-Options: DENY\n"
                    "  Referrer-Policy: no-referrer\n"
                )
                headers_path.write_text(headers, encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "Content-Security-Policy"):
                    self.test_configuration()

                headers_path.write_text(
                    headers + "  Content-Security-Policy: default-src 'self'\n",
                    encoding="utf-8",
                )
                self.test_configuration()

    def test_damm(self):
        # app.js validCode reaches state 9 after 12345, then 0 after the final 9.
        self.assertEqual(make_damm_code("12345"), "123459")
        self.assertTrue(valid_damm_code("123459"))
        for invalid in ("123458", "012345", "12345", "１２３４５９", None):
            self.assertFalse(valid_damm_code(invalid))

    def test_handshake(self):
        self.assertEqual(ws_accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
                         "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")

    def test_frames(self):
        for size, header in ((125, b"\x81\x7d"), (126, b"\x81\x7e\x00\x7e"),
                             (65535, b"\x81\x7e\xff\xff"),
                             (65536, b"\x81\x7f" + struct.pack("!Q", 65536))):
            payload = b"x" * size
            self.assertEqual(encode_ws_frame(1, payload), header + payload)
        self.assertEqual(encode_ws_close(4009, "停"), b"\x88\x05\x0f\xa9" + "停".encode())


if __name__ == "__main__":
    run_browser_smoke(parse_args())
