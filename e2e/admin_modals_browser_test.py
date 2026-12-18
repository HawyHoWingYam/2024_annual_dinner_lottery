"""Offline helper tests and opt-in browser smoke for the admin desk and stage."""
import argparse
import contextlib
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
VIEWPORTS = {
    "admin_laptop": {"width": 1366, "height": 768},
    "admin_fhd": {"width": 1920, "height": 1080},
    "stage": {"width": 1280, "height": 720},
}


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=Path)
    parser.add_argument("--headed", action="store_true")
    return parser.parse_args(argv)


def git_common_root(root):
    try:
        path = subprocess.check_output(
            ["git", "rev-parse", "--git-common-dir"], cwd=root,
            stderr=subprocess.DEVNULL, text=True).strip()
    except (OSError, subprocess.CalledProcessError):
        return None
    return (root / path).resolve().parent if path else None


def resolve_dist(cli_dist):
    def candidates():
        if cli_dist is not None:
            yield Path(cli_dist)
            return
        yield ROOT / "product/dist"
        yield ROOT / "artifacts/e2e-static"
        common = git_common_root(ROOT)
        if common and common != ROOT:
            yield common / "product/dist"
            yield common / "artifacts/e2e-static"

    for path in candidates():
        if str(path).startswith(("\\\\", "//")):
            raise ValueError("UNC paths are not allowed for --dist")
        if all((path / name).is_file() for name in ("index.html", "lottery.js", "admin.js")):
            return path.resolve()
    raise FileNotFoundError(f"Missing index.html, lottery.js or admin.js in {cli_dist or 'dist candidates'}. "
                            "Pass --dist pointing to a local build.")


def build_server_env(base_env=None, repo_root=ROOT, common_root=None):
    env = (os.environ if base_env is None else base_env).copy()
    if not env.get("NODE_PATH") and not (repo_root / "server/node_modules").is_dir():
        common = common_root or git_common_root(repo_root)
        if common and (common / "server/node_modules").is_dir():
            env["NODE_PATH"] = str(common / "server/node_modules")
    return env


class AdminModalsUnitTest(unittest.TestCase):
    def test_cli(self):
        self.assertEqual(vars(parse_args([])), {"dist": None, "headed": False})
        args = parse_args(["--dist", "build", "--headed"])
        self.assertEqual(args.dist, Path("build"))
        self.assertTrue(args.headed)

    def test_dist(self):
        root, common = ROOT, ROOT.parent
        markers = set()
        with patch(__name__ + ".git_common_root", return_value=common), \
                patch.object(Path, "is_file", lambda p: p in markers):
            with self.assertRaises(FileNotFoundError):
                resolve_dist(None)
            for base in (common, root):
                for suffix in ("artifacts/e2e-static", "product/dist"):
                    path = base / suffix
                    markers.add(path / "index.html")
                    with self.assertRaises(FileNotFoundError):
                        resolve_dist(path)
                    markers.update((path / "lottery.js", path / "admin.js"))
                    self.assertEqual(resolve_dist(None), path.resolve())
            explicit = common / "product/dist"
            self.assertEqual(resolve_dist(explicit), explicit.resolve())
            with self.assertRaises(FileNotFoundError):
                resolve_dist(root)
            with self.assertRaises(ValueError):
                resolve_dist(Path(r"\\host\share\dist"))

    def test_node_path(self):
        root, common = ROOT, ROOT.parent
        modules = common / "server/node_modules"
        directories = set()
        with patch.object(Path, "is_dir", lambda p: p in directories):
            self.assertEqual(build_server_env({}, root, common), {})
            directories.add(modules)
            base = {"KEEP": "yes"}
            self.assertEqual(build_server_env(base, root, common),
                             dict(base, NODE_PATH=str(modules)))
            self.assertNotIn("NODE_PATH", base)
            for value in ("", "custom"):
                env = build_server_env({"NODE_PATH": value}, root, common)
                self.assertEqual(env["NODE_PATH"], value or str(modules))
            directories.add(root / "server/node_modules")
            self.assertEqual(build_server_env({}, root, common), {})

    def test_viewports(self):
        self.assertEqual({k: (v["width"], v["height"]) for k, v in VIEWPORTS.items()},
                         {"admin_laptop": (1366, 768), "admin_fhd": (1920, 1080),
                          "stage": (1280, 720)})


class DisposableShowServer:
    def __init__(self, dist_dir):
        self.dist_dir = dist_dir
        self.wait_ms = lambda ms: time.sleep(ms / 1000)

    def __enter__(self):
        self.stack = contextlib.ExitStack()
        try:
            self.start()
            return self
        except BaseException:
            self.stack.close()
            raise

    def __exit__(self, *exc):
        self.stack.close()

    def start(self):
        folder = Path(self.stack.enter_context(
            tempfile.TemporaryDirectory(prefix="mc-e2e-admin-modals-")))
        with contextlib.ExitStack() as sockets:
            ports = []
            for _ in range(2):
                sock = sockets.enter_context(socket.socket())
                sock.bind(("127.0.0.1", 0))
                ports.append(str(sock.getsockname()[1]))
        self.url = "http://127.0.0.1:" + ports[0]
        proc = self.stack.enter_context(subprocess.Popen(
            ["node", "e2e/show-server.cjs", str(folder), str(self.dist_dir.resolve()),
             *ports, "cpu", "consistency"], cwd=ROOT, env=build_server_env(),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, encoding="utf-8", errors="replace",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)))
        ready = threading.Event()
        log = []

        def drain():
            for line in proc.stdout:
                if not ready.is_set():
                    log.append(line)
                    if "READY " in line:
                        ready.set()
            ready.set()  # Wake the waiter on early exit too.

        reader = threading.Thread(target=drain, daemon=True)
        reader.start()
        self.stack.callback(reader.join, 2)
        self.stack.callback(self.stop, proc)
        if not ready.wait(45) or not any("READY " in line for line in log):
            raise RuntimeError("Show server failed to start:\n" + "".join(log))
        assert (folder / "synthetic.only").read_text(encoding="utf-8") == "isolated"
        state = self.api()
        assert state["health"]["ok"] is True and state["records"] == []

    @staticmethod
    def stop(proc):
        with contextlib.suppress(OSError):
            proc.stdin.write("stop\n")
            proc.stdin.flush()
        try:
            proc.wait(5)
        except subprocess.TimeoutExpired:
            proc.terminate()
            try:
                proc.wait(2)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()

    def api(self, path="/state?view=admin", body=None, expected=200):
        req = Request(self.url + "/api" + path,
                      data=None if body is None else json.dumps(body).encode(),
                      headers={"Content-Type": "application/json"})
        try:
            response = urlopen(req, timeout=8)
        except HTTPError as error:
            response = error
        with response:
            data = json.load(response)
            assert response.status == expected, (path, response.status, data)
            return data

    def until(self, pred, timeout=12, what="state"):
        deadline = time.monotonic() + timeout
        while True:
            state = self.api()
            if pred(state):
                return state
            if time.monotonic() >= deadline:
                phase = state["director"]["stage"]["phase"]
                raise AssertionError(
                    f"Timeout waiting for {what}: round={state.get('round')!r}, stage phase={phase!r}")
            self.wait_ms(60)


def assert_no_overflow(page, label, errors):
    size = page.evaluate("""({sw: document.documentElement.scrollWidth,
                              bw: document.body.scrollWidth, iw: window.innerWidth})""")
    assert max(size["sw"], size["bw"]) <= size["iw"], (label, size)
    assert errors == [], (label, errors)


def run_browser_smoke(args):
    from playwright.sync_api import expect, sync_playwright

    errors, mutations = [], []

    def local_only(route):
        if urlsplit(route.request.url).hostname in ("127.0.0.1", "localhost"):
            route.continue_()
        else:
            route.abort()

    def track(request):
        path = urlsplit(request.url).path
        if request.method == "POST" and path in ("/api/admin/void", "/api/admin/reset"):
            mutations.append(path)

    def new_context():
        ctx = browser.new_context(reduced_motion="reduce", service_workers="block")
        stack.callback(ctx.close)
        ctx.route("**/*", local_only)
        return ctx

    def open_page(ctx, view, path):
        page = ctx.new_page()
        page.set_viewport_size(VIEWPORTS[view])
        page.on("pageerror", lambda error: errors.append((view, str(error))))
        page.on("console", lambda msg: errors.append((view, msg.text)) if msg.type == "error" else None)
        page.on("request", track)
        page.goto(server.url + path)
        return page

    with (DisposableShowServer(resolve_dist(args.dist)) as server,
          sync_playwright() as pw, contextlib.ExitStack() as stack):
        browser = pw.chromium.launch(
            executable_path=str(EDGE) if EDGE.is_file() else None, headless=not args.headed,
            args=["--mute-audio", "--disable-background-timer-throttling",
                  "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
                  "--autoplay-policy=user-gesture-required"])
        stack.callback(browser.close)
        # Separate windows keep Stage animation frames running while Admin has focus.
        stage_ctx = new_context()
        stage = open_page(stage_ctx, "stage", "/")
        # Pump Playwright's route callbacks while polling the HTTP state.
        server.wait_ms = stage.wait_for_timeout
        stage.wait_for_function("document.documentElement.dataset.stagePrimary === 'true'")
        stage.mouse.click(18, 18)
        server.until(lambda s: s["director"]["stage"]["audioReady"] is True, what="stage audio")
        assert_no_overflow(stage, "stage", errors)
        admin_ctx = new_context()
        admin = open_page(admin_ctx, "admin_laptop", "/admin.html")
        a, s = admin.locator, stage.locator
        expect(a("#admin-sections")).to_be_visible()
        expect(a("#mc-controls")).to_be_visible()
        expect(a("#stage-audio-unlock-banner")).to_be_hidden()

        def check(label):
            for page in (admin, stage):
                assert_no_overflow(page, f"{label} {page.viewport_size}", errors)
            assert mutations == [], mutations

        def enabled(button):
            expect(button).to_be_visible()
            expect(button).to_be_enabled()

        def lock_state(locked):
            button = a("#mc-key-lock")
            enabled(button)
            expect(button).to_have_attribute("aria-pressed", json.dumps(locked))
            expect(button).to_have_text("解除舞台鍵盤鎖" if locked else "鎖定舞台鍵盤")
            status, badge = a("#mc-key-lock-status"), s("#stageKeyLockBadge")
            expect(badge).to_have_attribute("role", "status")
            if locked:
                expect(status).to_be_visible()
                expect(a("#mc-draw")).to_be_disabled()
                expect(badge).to_be_visible()
                expect(badge).to_have_text("舞台鍵盤已鎖")
            else:
                expect(status).to_be_hidden()
                expect(badge).to_be_hidden()
            check(f"locked={locked}")

        def toggle(locked):
            admin.bring_to_front()
            with admin.expect_response(lambda r: r.request.method == "POST" and
                                       r.url == server.url + "/api/admin/avatar/control") as event:
                a("#mc-key-lock").click()
            response = event.value
            assert response.status == 200, response.status
            payload = response.request.post_data_json
            assert payload["action"] == "set-draw-key-lock" and payload["locked"] is locked, payload
            lock_state(locked)

        lock_state(False)
        toggle(True)
        stage.bring_to_front()
        stage.keyboard.press("Space")
        stage.wait_for_timeout(250)
        assert server.api()["records"] == []
        check("blocked Space")
        toggle(False)

        prize = a('#prizes-table-body [data-action="select-prize"][data-prize-id="P2"]')
        prize.scroll_into_view_if_needed()
        prize.click()
        server.until(lambda st: st["selectedPrizeId"] == "P2", what="P2")
        a("#mc-draw").click()
        stage.bring_to_front()
        server.until(lambda st: st.get("round") and st["round"]["status"] == "started"
                     and st["round"].get("revealedAt")
                     and st["director"]["stage"]["phase"] == "holding",
                     timeout=15, what="P2 reveal")
        admin.bring_to_front()
        enabled(a("#mc-dismiss"))
        a("#mc-dismiss").click()
        records = server.until(lambda st: st.get("round") and st["round"]["status"] == "completed"
                               and len(st["records"]) == 1 and st["records"][0]["status"] == "VALID",
                               what="completed draw")["records"]
        expect(a("#records-table-body tr")).to_have_count(1)
        opener = a('#records-table-body [data-action="open-void"]')
        enabled(opener)

        def dialog(selector, title):
            modal = a(selector)
            expect(modal).to_be_visible()
            expect(modal).to_have_attribute("role", "dialog")
            expect(modal).to_have_attribute("aria-modal", "true")
            expect(modal).to_have_attribute("aria-labelledby", selector[1:] + "-title")
            expect(a(selector + "-title")).to_have_text(title)

        def intact(label):
            assert server.api()["records"] == records
            check(label)

        expect(a("#void-modal")).to_be_hidden()
        for action in ("cancel", "Escape", "close"):
            opener.click()
            dialog("#void-modal", "確認作廢得獎紀錄")
            for field in ("ticketNo", "name"):
                expect(a("#void-modal-summary")).to_contain_text(str(records[0][field]))
            expect(a("#void-select-redraw")).to_be_checked()
            expect(a("#void-modal-cancel")).to_be_focused()
            enabled(a('#void-modal [data-direct="panic-hide"]'))
            check("void")
            if action == "Escape":
                admin.keyboard.press(action)
            else:
                a("#void-modal-" + action).click()
            expect(a("#void-modal")).to_be_hidden()
            intact("void " + action)

        reset, modal = a("#btn-reset"), a("#confirm-modal")
        cancel, confirm = a("#confirm-modal-cancel"), a("#confirm-modal-confirm")

        def reset_step(step):
            dialog("#confirm-modal", "重置所有抽獎紀錄（第一步）" if step == 1 else "最終確認：清空所有抽獎紀錄")
            expect(modal).to_have_attribute("data-confirm-kind", "reset")
            expect(modal).to_have_attribute("data-confirm-step", str(step))
            expect(a("#confirm-modal-step")).to_be_visible()
            expect(a("#confirm-modal-step")).to_have_text(f"步驟 {step} / 2")
            expect(confirm).to_have_text("繼續至最終確認" if step == 1 else "確定立即重置")
            expect(cancel).to_be_focused()
            enabled(a("#confirm-modal-panic"))
            check(f"reset {step}")

        def test_reset(action):
            expect(modal).to_be_hidden()
            reset.click()
            reset_step(1)
            if action == "proceed":
                confirm.click()
                reset_step(2)
            if action == "cancel":
                cancel.click()
            else:
                admin.keyboard.press("Escape")
            expect(modal).to_be_hidden()
            expect(reset).to_be_focused()
            intact("reset " + action)

        test_reset("cancel")
        test_reset("proceed")

        spotlight = a("#award-active-spotlight")
        moment, cover, reveal = s("#awardMoment"), s("#awardCover"), s("#awardReveal")

        def nav(action):
            return spotlight.locator(f'[data-action="award-nav"][data-nav-action="{action}"]')

        def award_cover():
            expect(spotlight).to_contain_text("標題封面頁")
            expect(spotlight).to_contain_text("同行十二年")
            enabled(nav("reveal"))
            expect(moment).to_contain_class("is-active")
            expect(moment).to_have_attribute("aria-hidden", "false")
            expect(cover).to_be_visible()
            expect(s("#awardCoverTitle")).to_have_text("同行十二年")
            expect(s("#awardCoverSubtitle")).to_have_text("一齊出發")
            expect(s("#awardCoverMeta")).to_have_text("得獎人數 12 位")
            expect(reveal).to_be_hidden()
            check("award cover")

        def award_page(action, number, count):
            nav(action).click()
            label = f"第 {number} / 2 頁"
            expect(spotlight).to_contain_text("名單" + label)
            expect(nav("prev")).to_be_enabled()
            expect(nav("next")).to_be_enabled(enabled=number == 1)
            expect(spotlight.locator(".award-winner-chip")).to_have_count(count)
            expect(cover).to_be_hidden()
            expect(reveal).to_be_visible()
            expect(s("#awardTitle")).to_have_text("同行十二年")
            expect(s("#awardSubtitle")).to_have_text("一齊出發")
            expect(s("#awardPagePill")).to_be_visible()
            expect(s("#awardPagePill")).to_have_text(label)
            expect(s("#awardGrid > *")).to_have_count(count)
            check(label)

        def awards(paginate):
            a('#awards-table-body [data-action="award-present"][data-section-id="A1"]'
              '[data-skip-cover="false"]').click()
            award_cover()
            award_page("reveal", 1, 10)
            if paginate:
                award_page("next", 2, 2)
                award_page("prev", 1, 10)
                nav("cover").click()
                award_cover()
            spotlight.locator('[data-action="award-exit"][data-stop-video="false"]').click()
            expect(spotlight).to_contain_text("STAGE STANDBY · 目前大屏幕位於抽獎舞台")
            expect(moment).to_have_attribute("aria-hidden", "true")
            expect(moment).not_to_contain_class("is-active")
            expect(cover).to_be_hidden()
            expect(reveal).to_be_hidden()
            expect(s("#stagePrizeBoard")).to_be_visible()
            check("standby")

        awards(paginate=True)
        admin.set_viewport_size(VIEWPORTS["admin_fhd"])
        for view in ("all", "show", "mc", "audit", "all"):
            button = a(f'#desk-view-switcher [data-desk-view="{view}"]')
            button.click()
            expect(button).to_have_attribute("aria-pressed", "true")
            check(view)
        toggle(True)
        toggle(False)
        test_reset("Escape")
        awards(paginate=False)
        intact("final")
    assert errors == [] and mutations == [], (errors, mutations)
    print("admin_modals_browser_test passed (admin 1366x768 & 1920x1080, stage 1280x720)")


if __name__ == "__main__":
    run_browser_smoke(parse_args())
