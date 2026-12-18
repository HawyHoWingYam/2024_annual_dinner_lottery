"""Exercise camera preview, live voice guidance and draw locking on a synthetic show."""

import argparse
from contextlib import ExitStack
from pathlib import Path
import sys
import tempfile
import time
import unittest
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[1]
ADMIN_STATE = "**/api/state?view=admin"


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=Path, default=ROOT / "artifacts/e2e-static")
    parser.add_argument("--out", type=Path, help="New directory under artifacts for retained reports")
    return parser.parse_args(argv)


class FeatureHardeningCliTest(unittest.TestCase):
    def test_defaults(self):
        self.assertEqual(ROOT, Path(__file__).resolve().parents[1])
        self.assertEqual(parse_args([]).dist, ROOT / "artifacts/e2e-static")
        args = parse_args(["--dist", "build"])
        self.assertEqual(args.dist, Path("build"))
        self.assertIsNone(args.out)


PREVIEW_OBSERVER = """async () => {
    const channel = new BroadcastChannel("onigiri.admin.camera-preview.v1");
    const beats = [];
    channel.onmessage = ({data}) => {
        if (data.type === "preview-heartbeat")
            beats.push({enabled: data.enabled, token: data.token, at: performance.now()});
    };
    const source = document.createElement("canvas");
    source.width = source.height = 16;
    source.getContext("2d").fillRect(0, 0, 16, 16);
    const jpeg = await new Promise(resolve => source.toBlob(resolve, "image/jpeg"));
    const bytes = await jpeg.arrayBuffer();
    window.previewProbe = {
        channel, beats,
        frame(token, fps) {
            channel.postMessage({type: "preview-frame", token, bytes,
                tracking: {mode: "face", face: true, fps, delegates: {face: "GPU"}}});
        },
        stop(token) {
            channel.postMessage({type: "preview-stopped", token, reason: "stopped"});
        }
    };
}"""


def panic(show, *, stage=False):
    if stage:
        show.spin("Shift+X")
    else:
        cmd, _ = post_control(show.admin, lambda: show.spin("Shift+X", show.admin))
        assert cmd["action"] == "panic-hide", cmd
    return show.until(lambda s: not s["avatar"]["enabled"] and s["director"]["mute"] == "confirmed",
                      what="confirmed panic mute")


def exercise_camera_preview(show):
    show.note("Camera preview subscription and panic")
    admin = show.admin
    admin.bring_to_front()
    toggle = admin.locator("#mc-camera-preview-toggle")
    body = admin.locator("#mc-camera-monitor-body")
    hint = admin.locator("#mc-camera-hint")
    meta = admin.locator("#mc-camera-meta")
    canvas = admin.locator("#mc-camera-canvas")
    waiting = "等候主投影傳送鏡頭畫面…"

    def active_camera(route):
        response = route.fetch(max_redirects=0)
        data = response.json()
        data["director"]["stage"]["cameraActive"] = True
        route.fulfill(response=response, json=data)

    def closed(token=None):
        expect(toggle).to_have_attribute("aria-expanded", "false")
        expect(toggle).to_have_text("開啟鏡頭預覽")
        expect(body).to_be_hidden()
        if token:
            admin.wait_for_function("""token => previewProbe.beats.some(
                b => b.enabled === false && b.token === token)""", arg=token)

    def opened():
        expect(toggle).to_have_attribute("aria-expanded", "true")
        expect(toggle).to_have_text("關閉鏡頭預覽")
        expect(body).to_be_visible()
        expect(hint).to_have_text(waiting)
        expect(meta).to_have_text("")

    show.control("set-mode", mode="face")
    expect(admin.locator("#mc-camera-monitor")).to_be_visible()
    expect(toggle).to_be_enabled()
    closed()
    admin.route(ADMIN_STATE, active_camera)
    try:
        with admin.expect_response(ADMIN_STATE) as poll:
            show.control("set-mode", mode="face")
        assert poll.value.json()["director"]["stage"]["cameraActive"] is True
        admin.evaluate(PREVIEW_OBSERVER)
        toggle.click()
        opened()
        admin.wait_for_function("previewProbe.beats.length >= 2")
        first, second = admin.evaluate("previewProbe.beats.slice(0, 2)")
        token = first["token"]
        assert isinstance(token, str) and token and second["token"] == token
        assert first["enabled"] is True and second["enabled"] is True
        assert second["at"] - first["at"] >= 800, (first, second)

        admin.evaluate("""token => {
            previewProbe.frame(token, 30);
            previewProbe.stop(token);
        }""", "wrong-token-" + token)
        admin.wait_for_timeout(250)
        opened()
        admin.evaluate("token => previewProbe.frame(token, 29.4)", token)
        expect(hint).to_contain_text("追蹤正常")
        expect(admin.locator('#mc-camera-regions [data-state="ok"]')).to_have_text("面部 · 正常")
        expect(meta).to_contain_text("29.4 fps")
        expect(meta).to_contain_text("面部 GPU")
        assert canvas.evaluate("c => c.getContext('2d').getImageData(0,0,1,1).data[3] > 0")

        toggle.click()
        closed(token)
        assert canvas.evaluate("""c => c.getContext('2d').getImageData(
            0, 0, c.width, c.height).data.every(value => value === 0)""")
        admin.evaluate("previewProbe.beats.length = 0")
        toggle.click()
        opened()
        admin.wait_for_function("previewProbe.beats[0]?.enabled === true")
        token2 = admin.evaluate("previewProbe.beats[0].token")
        assert isinstance(token2, str) and token2 and token2 != token
        panic(show)
        closed(token2)
        show.control("restore")
    finally:
        admin.unroute(ADMIN_STATE, active_camera)
        admin.evaluate("window.previewProbe?.channel.close(); delete window.previewProbe")
        show.control("set-mode", mode="auto")


def exercise_live_voice_guide(show):
    show.note("Live voice guide and failed device apply")
    admin = show.admin
    step = admin.locator("#mc-live-guide-step")
    button = admin.locator("#mc-live-guide-btn")
    active = admin.locator("#mc-guide-voice-active")
    pending = admin.locator("#mc-guide-voice-next")
    toasts = admin.locator("#toast-stack")

    def step_one():
        expect(admin.locator("#mc-live-guide")).to_have_attribute("data-tone", "setup")
        expect(step).to_have_text("步驟 1 / 3")
        expect(button).to_have_attribute("data-guide-action", "refresh-devices")
        expect(button).to_be_enabled()

    step_one()
    expect(active).to_contain_text("女聲 · 曉佳")
    expect(pending).to_be_hidden()
    show.present("A1", displayOnly=True)
    show.wait_mc(lambda d: d["progress"] and d["progress"]["displayOnly"])
    post_control(admin, lambda: admin.select_option("#aimc-voice-select", "male_host"))
    expect(pending).to_be_visible()
    expect(pending).to_contain_text("男聲 · 雲龍")
    expect(active).to_contain_text("女聲 · 曉佳")
    post_control(admin, lambda: admin.click("#mc-cancel-role"))
    expect(pending).to_be_hidden()
    show.clean_exit()
    step_one()

    admin.locator("#mc-setup").evaluate("el => el.open = true")
    admin.select_option("#mc-input", "default")
    expect(step).to_have_text("步驟 2 / 3")
    expect(button).to_have_attribute("data-guide-action", "apply-and-check")
    expect(button).to_have_text("套用並自檢")
    expect(button).to_be_enabled()
    toasts.evaluate("el => el.replaceChildren()")

    def fail_apply(route):
        route.fulfill(status=500, json={"ok": False, "error": "Synthetic device apply error"})

    admin.route("**/api/admin/avatar/control", fail_apply, times=1)
    started = time.monotonic()
    cmd, _ = post_control(admin, button.click, status=500)
    assert cmd["action"] == "set-devices", cmd
    expect(toasts).to_contain_text("未能套用裝置，請核對後再試")
    expect(button).to_be_enabled()
    expect(button).to_have_text("套用並自檢")
    elapsed_ms = (time.monotonic() - started) * 1000
    show.note("Device apply failure", elapsed_ms=round(elapsed_ms))
    assert elapsed_ms < 2000, elapsed_ms
    assert "主投影未確認裝置" not in toasts.text_content()
    admin.select_option("#mc-input", "")
    admin.locator("#mc-setup").evaluate("el => el.open = false")
    step_one()


def exercise_draw_key_lock(show):
    show.note("Draw key lock, reload and panic from both consoles")
    admin, stage = show.admin, show.stage
    badge = stage.locator("#stageKeyLockBadge")
    lock = admin.locator("#mc-key-lock")
    status = admin.locator("#mc-key-lock-status")
    draw = admin.locator("#mc-draw")

    def check_lock(locked):
        assert show.api()["drawKeyLocked"] is locked
        expect(lock).to_have_attribute("aria-pressed", str(locked).lower())
        if locked:
            expect(badge).to_be_visible()
            expect(badge).to_have_text("舞台鍵盤已鎖")
            expect(lock).to_have_text("解除舞台鍵盤鎖")
            expect(status).to_be_visible()
            expect(status).to_have_text("鍵盤已鎖 · 防誤抽")
            expect(draw).to_be_disabled()
        else:
            expect(badge).to_be_hidden()
            expect(status).to_be_hidden()
            expect(draw).to_be_enabled()
        admin.wait_for_function("""locked => {
            const buttons = Array.from(document.querySelectorAll('[data-action="select-prize"]'));
            return buttons.length > 0 && buttons.every(b =>
                b.disabled === locked && b.title.includes("舞台鍵盤已鎖") === locked);
        }""", arg=locked)

    def toggle(locked):
        cmd, reply = post_control(admin, lock.click)
        assert cmd == {"action": "set-draw-key-lock", "locked": locked}, cmd
        assert reply["drawKeyLocked"] is locked
        check_lock(locked)

    def restored():
        state = show.until(lambda s: s["avatar"]["enabled"] is True, what="restored avatar")
        assert state["drawKeyLocked"] is True
        expect(badge).to_be_visible()

    check_lock(False)
    toggle(True)
    selected_before = show.api()["selectedPrizeId"]
    stage.bring_to_front()
    attempts = []

    def observe(request):
        path = urlsplit(request.url).path
        if request.method == "POST" and path in ("/api/draw", "/api/stage/select-prize"):
            attempts.append(path)

    stage.on("request", observe)
    try:
        for key in ("Space", "Enter", "ArrowRight", "ArrowLeft", "Shift+D"):
            show.spin(key)
        stage.click("#stagePrizeBoard")
        stage.wait_for_timeout(250)
        assert not attempts, attempts
    finally:
        stage.remove_listener("request", observe)
    state = show.api()
    assert state["records"] == [] and state["selectedPrizeId"] == selected_before
    for path, body in (("/draw", {}), ("/admin/select-prize", {"prizeId": "P2"})):
        reply = show.api(path, body, expected=409)
        assert reply["code"] == "DRAW_KEY_LOCKED", reply

    show.reload_stage()
    check_lock(True)
    admin.bring_to_front()
    assert panic(show)["drawKeyLocked"] is True
    expect(badge).to_be_visible()
    show.click("restore", admin)
    restored()

    stage.bring_to_front()
    stage.evaluate("""() => {
        const slot = document.querySelector("#avatarStageSlot");
        slot.classList.remove("is-hidden");
        slot.dataset.slot = "standby";
        slot.setAttribute("aria-hidden", "false");
        const pill = document.querySelector("#avatarSpeechPill");
        pill.hidden = false;
        pill.textContent = "Synthetic speech";
    }""")
    assert panic(show, stage=True)["drawKeyLocked"] is True
    expect(stage.locator("#avatarStageSlot.is-hidden")).to_have_count(1)
    pill = stage.locator("#avatarSpeechPill")
    expect(pill).to_be_hidden()
    expect(pill).to_have_text("")
    expect(badge).to_be_visible()
    show.control("restore")
    restored()
    admin.bring_to_front()
    toggle(False)
    assert not show.api()["records"]
    assert not show.errors, show.errors


def main():
    args = parse_args()
    if (not __debug__ or args.dist.drive.startswith("\\\\") or args.dist.resolve() != args.dist.absolute()
            or not (args.dist / "mc-voice-worklet.js").is_file()):
        raise SystemExit("Run with assertions enabled and a local built --dist containing mc-voice-worklet.js")
    if args.out and (args.out.drive.startswith("\\\\") or args.out.resolve() != args.out.absolute()
                     or ROOT / "artifacts" not in args.out.resolve().parents or args.out.exists()):
        raise SystemExit("--out must be a new directory under artifacts")

    # Keep unittest discovery independent of browser dependencies.
    global expect, post_control
    directory = str(Path(__file__).resolve().parent)
    if directory not in sys.path:
        sys.path.insert(0, directory)
    from playwright.sync_api import expect, sync_playwright
    from continuity import CONTROL, posted
    from rehearsal import Show

    def post_control(page, perform, status=200):
        return posted(page, CONTROL, perform, status)

    args.suite, args.normal, args.gpu, args.inference, args.mic_wav = "stage", True, "default", "cpu", None
    with ExitStack() as stack:
        if args.out is None:
            args.out = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="mc-e2e-feature-out-")))
        else:
            args.out.mkdir(parents=True, exist_ok=False)
        temp = stack.enter_context(tempfile.TemporaryDirectory(prefix="mc-e2e-"))
        pw = stack.enter_context(sync_playwright())
        show = Show(args, temp)
        stack.callback(show.close)
        ok = False
        try:
            show.launch(pw, with_rig=False, voice=False)
            assert show.temp.resolve(strict=True) == Path(temp).resolve()
            assert (show.temp / "synthetic.only").read_text() == "isolated"
            assert urlsplit(show.url).hostname == "127.0.0.1"
            assert show.api()["records"] == []
            exercise_camera_preview(show)
            exercise_live_voice_guide(show)
            exercise_draw_key_lock(show)
            ok = True
        finally:
            if hasattr(show, "browser"):
                stack.callback(show.browser.close)
            show.report(ok)


if __name__ == "__main__":
    main()
