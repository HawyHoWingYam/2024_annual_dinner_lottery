"""A09 operator keyboard and dual-console controls. Isolated tones, no device or model.

    python -B -X utf8 e2e/control_focus.py --dist artifacts/e2e-static --out artifacts/control-focus-01

This checks real DOM keyboard targets. It does not claim desktop focus routing.
"""

import argparse
from pathlib import Path
import tempfile
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

from continuity import CONTROL, posted
from rehearsal import ROOT, Show


NOTE = "#mc-keyboard-note"
PANIC = '#live-dock [data-direct="panic-hide"]'
EMOTION = "#mc-emotion"
VOICE = "#aimc-voice-select"
PERSONALITY = "#mc-personality"
STATE = "/api/state?view=admin"


def delay_response(page, path):
    # Keep Playwright's loopback-only router active for every request.
    # Store the full real response in the disposable page until released.
    # Returning from a Python route handler with an unresolved route can
    # otherwise let the context handler continue it a second time.
    page.evaluate("""path=>{
        if (window.pendingTestResponse) throw Error("Previous delayed request still active");
        const original = window.fetch;
        const pending = window.pendingTestResponse = {};
        window.fetch = async function(url, opts) {
            if (typeof url!=="string" || url!==path) return original.call(this,url,opts);
            window.fetch = original;
            const response = await original.call(this,url,opts);
            pending.request = opts?.body && JSON.parse(opts.body);
            pending.status = response.status;
            pending.data = await response.clone().json();
            await new Promise(resolve=>pending.resume=resolve);
            return response;
        };
    }""",path)


def held(page):
    page.wait_for_function("typeof window.pendingTestResponse?.resume==='function'",timeout=8000)
    return page.evaluate("""()=>{
        const {status,request,data}=window.pendingTestResponse;
        return {status,request,data};
    }""")


def release(page):
    page.evaluate("""async()=>{
        window.pendingTestResponse.resume();
        delete window.pendingTestResponse;
        await new Promise(requestAnimationFrame);
    }""")


def settled(page, selector, value):
    page.wait_for_function("""([selector,value])=>{
        const el=document.querySelector(selector);
        return el?.value===value && el.getAttribute('aria-busy')==='false';
    }""", arg=[selector, value])


def enter(page, selector):
    # A real click followed by Escape dismisses the menu, retaining its field.
    # No injected focus, key events, blur() or Show.spin() shortcuts.
    page.bring_to_front()
    page.locator(selector).evaluate("el=>el.scrollIntoView({block:'center', behavior:'instant'})")
    page.locator(selector).click()
    page.keyboard.press("Escape")
    page.wait_for_function("s=>document.activeElement===document.querySelector(s)", arg=selector)
    page.locator(NOTE).wait_for()
    assert "快捷鍵暫停" in page.inner_text(NOTE)
    for target in (NOTE, PANIC):
        assert page.locator(target).evaluate("""el=>{
            const r=el.getBoundingClientRect();
            return r.top>=0 && r.left>=0 && r.bottom<=innerHeight && r.right<=innerWidth &&
                el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
        }"""), target
    assert page.is_enabled(PANIC)


def select(page, selector, value, field):
    cmd, response = posted(page, CONTROL, lambda: page.select_option(selector, value))
    assert cmd["action"] == "set-preset" and cmd[field] == value, cmd
    settled(page, selector, value)
    return response["state"]


def exercise(show):
    root = Path(show.temp).resolve(strict=True)
    if (not __debug__ or show.args.suite != "stage" or root.parent != Path(tempfile.gettempdir()).resolve()
            or not root.name.startswith("mc-e2e-") or urlsplit(show.url).hostname != "127.0.0.1"
            or (root / "synthetic.only").read_text() != "isolated"):
        raise RuntimeError("Only the isolated synthetic stage is supported")
    before = show.api()
    assert not before["records"] and before["datasetSummary"]["participants"] == 32
    assert before["director"]["pack"]["activeVersion"] == "synthetic-1"
    a = show.admin
    record = show.measurements["controlFocus"] = dict(desktopFocus="not measured", panic=[], fields=[])
    actions = []

    def observe(req):
        if req.method == "POST" and urlsplit(req.url).path == CONTROL:
            actions.append(req.post_data_json["action"])

    a.on("request", observe)

    def confirm_panic(trigger):
        body, _ = posted(a, CONTROL, trigger)
        assert body["action"] == "panic-hide"
        show.until(lambda s: not s["avatar"]["enabled"] and s["director"]["mute"] == "confirmed")
        assert actions == ["panic-hide"], actions
        posted(a, CONTROL, lambda: show.click("restore", a))
        show.until(lambda s: s["avatar"]["enabled"] and s["director"]["live"] == "off")
        a.wait_for_function("!document.querySelector('#mc-emotion').disabled")
        actions.clear()

    show.note("Single console editing guard and dock panic")
    enter(a, EMOTION)
    with a.expect_response(lambda r: r.request.method == "POST" and urlsplit(r.url).path == CONTROL) as changed:
        a.keyboard.press("ArrowDown")
    response = changed.value
    assert response.status == 200 and response.request.post_data_json["action"] == "set-preset"
    settled(a, EMOTION, response.json()["state"]["director"]["emotion"])
    assert actions == ["set-preset"]
    actions.clear()
    assert a.evaluate("document.activeElement.id") == "mc-emotion"
    for key in ("Shift+M", "Shift+B", "Shift+X", "Shift+D"):
        a.keyboard.press(key)
    assert a.is_visible(NOTE)
    show.shot("selector-guard", a)
    confirm_panic(lambda: a.click(PANIC))
    record["panic"].append("dock while editing")

    enter(a, "#aimc-adhoc-input")
    a.keyboard.press("Shift+X")
    assert a.input_value("#aimc-adhoc-input").lower() == "x"
    assert a.is_visible(NOTE)
    # Tab normally leaves the text field for the submit button. Never force focus.
    a.keyboard.press("Tab")
    a.locator(NOTE).wait_for(state="hidden")
    assert a.evaluate("document.activeElement.tagName==='BUTTON'")
    confirm_panic(lambda: a.keyboard.press("Shift+X"))
    record["panic"].append("keyboard after Tab")
    assert not show.api()["records"]

    for selector, kind in (("#mc-sfx-volume", "range"), ("#mc-aec-ns", "checkbox")):
        if kind == "checkbox":
            a.click("#mc-setup summary")
        enter(a, "#aimc-adhoc-input")
        control = a.locator(selector)
        a.wait_for_function("s=>document.querySelector(s)?.disabled === false", arg=selector)
        control.scroll_into_view_if_needed()
        control.focus()
        assert control.evaluate("(el,type)=>document.activeElement===el && el.type===type", kind)
        a.locator(NOTE).wait_for(state="hidden")
        assert a.get_attribute(NOTE, "aria-hidden") == "true"
        confirm_panic(lambda: a.keyboard.press("Shift+X"))
        record["panic"].append("keyboard on " + kind)
    a.click("#mc-setup summary")
    assert not a.locator("#mc-setup").evaluate("d=>d.open")
    assert not show.api()["records"]

    show.note("A remote role change reaches a focused field without echo")
    b = show.page("second", "/admin.html#aimc")
    b.locator("#mc-controls").wait_for()
    for selector, field in ((EMOTION, "emotion"), (PERSONALITY, "personality"), (VOICE, "voiceId")):
        enter(a, selector)
        old = a.input_value(selector)
        value = next(x for x in a.locator(selector+" option").evaluate_all("opts=>opts.map(o=>o.value)")
                     if x and x != old and x != "female_warm")
        state = select(b, selector, value, field)
        source = state["avatar"] if field == "voiceId" else state["director"]
        assert source[field] == value
        settled(a, selector, value)
        assert a.evaluate("document.activeElement.id") == selector[1:]
        label = a.locator(selector+" option:checked").text_content()
        assert label in a.inner_text("#mc-voice-now")
        assert a.is_visible(NOTE) and not actions, actions
        # Selecting the previous value now really causes a change.
        select(a, selector, old, field)
        settled(b, selector, old)
        assert actions == ["set-preset"], actions
        actions.clear()
        record["fields"].append(selector)

    show.note("Delay a real poll, then reject an outstanding choice after other fields change")
    delay_response(a, STATE)
    poll = held(a)
    assert poll["status"] == 200
    stale = poll["data"]["director"]["emotion"]
    newer = "happy" if stale != "happy" else "neutral"
    select(a, EMOTION, newer, "emotion")
    release(a)
    settled(a, EMOTION, newer)
    settled(b, EMOTION, newer)
    record["stalePoll"] = True

    enter(a, VOICE)
    delay_response(a, CONTROL)
    a.route("**"+CONTROL, lambda route: route.fulfill(status=409, json={"ok":False,"error":"Synthetic rejection"}), times=1)
    a.select_option(VOICE, "female_warm")
    pending = held(a)
    assert pending["status"] == 409 and pending["request"]["action"] == "set-preset"
    assert pending["request"]["voiceId"] == "female_warm"
    select(b, VOICE, "male_host", "voiceId")
    # The next preset includes the accepted voice, even while the selector is busy.
    label = b.locator(VOICE+" option:checked").text_content()
    a.wait_for_function("label=>document.querySelector('#mc-voice-now').innerText.includes(label)", arg=label)
    other = "warm" if a.input_value(PERSONALITY) != "warm" else "lively"
    select(a, PERSONALITY, other, "personality")
    settled(b, PERSONALITY, other)
    assert a.input_value(VOICE) == "female_warm" and a.get_attribute(VOICE, "aria-busy") == "true"
    assert b.locator(VOICE+" option:checked").text_content() in a.inner_text("#mc-voice-now")
    release(a)
    settled(a, VOICE, "male_host")
    assert a.input_value(PERSONALITY) == other
    record["rejection"] = True

    # A genuine first response arriving *after* a second, newer response.
    delay_response(a, CONTROL)
    a.select_option(VOICE, "female_warm")
    late = held(a)
    assert late["status"] == 200 and late["data"]["state"]["avatar"]["voiceId"] == "female_warm"
    select(a, VOICE, "female_lively", "voiceId")
    release(a)
    settled(a, VOICE, "female_lively")
    settled(b, VOICE, "female_lively")
    record["lateAcknowledgement"] = True

    show.note("Keep local input, trim and name position drafts through remote emotion changes")
    show.control("set-mode", mode="auto")
    show.present("A1", displayOnly=True)
    show.wait_mc(lambda d: d["progress"] and d["progress"]["displayOnly"])
    a.locator("#mc-setup summary").click()
    a.select_option("#mc-input", "default")
    posted(a, CONTROL, lambda: show.click("set-devices", a))
    show.wait_mc(lambda d: d["stage"]["selected"]["input"] == "default")
    a.wait_for_function("!document.querySelector('#mc-trim').disabled")
    a.select_option("#mc-trim", "4")
    a.select_option("#mc-input", "")
    a.select_option("#mc-position", "2")
    next_emotion = "neutral" if b.input_value(EMOTION) != "neutral" else "happy"
    select(b, EMOTION, next_emotion, "emotion")
    settled(a, EMOTION, next_emotion)
    enter(a, VOICE)
    current = a.input_value(VOICE)
    pending_voice = "male_host" if current == "female_lively" else "female_lively"
    state = select(b, VOICE, pending_voice, "voiceId")
    assert state["avatar"]["voiceId"] == current and state["director"]["pendingRole"]["voiceId"] == pending_voice
    settled(a, VOICE, pending_voice)
    assert a.locator(VOICE+" option:checked").text_content() in a.inner_text("#mc-role-next")
    posted(b, CONTROL, lambda: b.click("#mc-cancel-role"))
    settled(a, VOICE, current)
    assert a.evaluate("document.activeElement.id") == VOICE[1:]
    record["pendingRole"] = True
    assert a.input_value("#mc-trim") == "4" and b.input_value("#mc-trim") == "0"
    assert a.input_value("#mc-input") == "" and b.input_value("#mc-input") == "default"
    assert a.input_value("#mc-position") == "2" and b.input_value("#mc-position") != "2"
    last = show.api()
    assert last["director"]["progress"]["next"] == 0 and last["director"]["live"] == "off"
    assert not last["records"] and last["nextRoundId"] == before["nextRoundId"]
    assert not show.errors, show.errors
    record["independentDrafts"] = True

    show.note("Lock Stage keys from one console and unlock from the other")
    show.clean_exit()
    show.control("set-mode", mode="human")

    def wait_lock(locked):
        visibility = "visible" if locked else "hidden"
        for page in (a, b):
            page.locator(f'#mc-key-lock[aria-pressed="{str(locked).lower()}"]').wait_for()
            page.locator("#mc-key-lock-status").wait_for(state=visibility)
            page.wait_for_function("""locked=>{
                const buttons = document.querySelectorAll('[data-action="select-prize"]');
                return document.querySelector('#mc-draw').disabled === locked &&
                    buttons.length > 0 && [...buttons].every(btn=>btn.disabled === locked);
            }""", arg=locked)
        show.stage.locator("#stageKeyLockBadge").wait_for(state=visibility)

    def toggle_lock(page, locked):
        page.bring_to_front()
        cmd, reply = posted(page, CONTROL, lambda: page.click("#mc-key-lock"))
        assert cmd == {"action": "set-draw-key-lock", "locked": locked}, cmd
        assert reply["drawKeyLocked"] is locked
        wait_lock(locked)

    def draw_request(state, request_id, prize):
        return dict(requestId=request_id, prizeId=prize, roundId=state["nextRoundId"],
                    expectedVersion=state["version"], expectedShowSeq=state["showSeq"])

    assert not show.api()["drawKeyLocked"]
    wait_lock(False)
    toggle_lock(a, True)
    selected_before = show.api()["selectedPrizeId"]
    show.stage.bring_to_front()
    for key in ("Space", "Shift+D", "ArrowRight"):
        show.spin(key)
    show.stage.wait_for_timeout(250)
    locked_state = show.api()
    assert locked_state["drawKeyLocked"] is True and locked_state["records"] == []
    assert locked_state["selectedPrizeId"] == selected_before
    blocked = draw_request(locked_state, "control-focus-locked", selected_before)
    assert show.api("/draw", blocked, 409)["code"] == "DRAW_KEY_LOCKED"
    toggle_lock(b, False)
    record["drawKeyLocked"] = True

    show.note("Both consoles list the newest winner first")

    def draw(number):
        show.stage.bring_to_front()
        request = draw_request(show.api(), f"control-focus-order-{number}", f"P{number}")
        result = show.api("/draw", request)
        assert len(result["winners"]) == 1
        return result["roundId"], result["winners"][0]

    def dismiss(round_id):
        show.until(lambda s: s["round"] and s["round"]["roundId"] == round_id
                   and s["round"]["revealedAt"] and s["director"]["stage"]["phase"] == "holding",
                   timeout=20, what="holding results")
        a.locator("#mc-dismiss").wait_for()
        a.click("#mc-dismiss")
        show.stage.bring_to_front()
        show.until(lambda s: s["round"]["roundId"] == round_id and s["round"]["status"] == "completed",
                   timeout=12, what="round completed")

    first, w1 = draw(1)
    dismiss(first)
    second, w2 = draw(2)
    for page in (a, b):
        page.wait_for_function("""document.querySelectorAll('#records-table-body tr [data-action="open-void"]').length === 2""")
        rows = page.locator("#records-table-body tr").evaluate_all("""rows=>rows.map(row=>({
            seq: row.cells[0].textContent.trim(),
            recordId: row.querySelector('[data-action="open-void"]').dataset.recordId,
            text: row.textContent
        }))""")
        assert len(rows) == 2, rows
        for row, number, winner in ((rows[0], 2, w2), (rows[1], 1, w1)):
            assert row["seq"] == f"#{number}" and row["recordId"] == winner["recordId"], row
            assert f"P{number}" in row["text"] and winner["name"] in row["text"], row
    assert [r["recordId"] for r in show.api()["records"]] == [w2["recordId"], w1["recordId"]]
    dismiss(second)
    record["recordsOrder"] = ["#2", "#1"]
    assert not show.errors, show.errors


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=Path, default=ROOT / "artifacts/e2e-static")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if (not __debug__ or args.dist.drive.startswith("\\\\") or args.out.drive.startswith("\\\\")
            or args.dist.resolve() != args.dist.absolute() or not (args.dist/"mc-voice-worklet.js").is_file()
            or ROOT/"artifacts" not in args.out.absolute().parents or args.out.resolve() != args.out.absolute()
            or args.out.exists()):
        parser.error("Use a local built --dist and a new directory under artifacts for --out")
    args.out.mkdir(exist_ok=False)
    args.suite, args.gpu, args.normal, args.inference, args.mic_wav = "stage", "default", True, "cpu", None
    with tempfile.TemporaryDirectory(prefix="mc-e2e-") as tmp, sync_playwright() as pw:
        show = Show(args, tmp)
        ok = False
        try:
            show.launch(pw, with_rig=False, voice=False)
            exercise(show)
            ok = True
        finally:
            try:
                show.report(ok)
            finally:
                try:
                    if hasattr(show, "browser"):
                        show.browser.close()
                finally:
                    show.close()


if __name__ == "__main__":
    main()
