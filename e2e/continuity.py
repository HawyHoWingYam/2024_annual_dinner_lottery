"""Two real rehearsal consoles, delayed operator requests and synthetic audio failures."""
from pathlib import Path
import tempfile
from urllib.parse import urlsplit


CONTROL = "/api/admin/avatar/control"
SPEAK = "/api/admin/avatar/speak"
AUDIO = "**/api/avatar/audio/**"
READ_FROM = '#mc-pick [data-direct="read-from"]'


def posted(page, path, perform, status=200):
    with page.expect_response(lambda r: r.request.method == "POST" and
                              urlsplit(r.url).path == path, timeout=10000) as result:
        perform()
    response = result.value
    reply = response.json()
    assert response.status == status and reply["ok"] == (status == 200), (path, response.status, reply.get("error"))
    return response.request.post_data_json, reply


def run_continuity(show):
    root = Path(show.temp).resolve(strict=True)
    if (not __debug__ or show.args.suite != "continuity" or root.parent != Path(tempfile.gettempdir()).resolve()
            or not root.name.startswith("mc-e2e-") or urlsplit(show.url).hostname != "127.0.0.1"
            or (root / "synthetic.only").read_text() != "isolated"):
        raise RuntimeError("Use the isolated continuity suite only.")
    a, b, stage = show.admin, show.assistant, show.stage
    state = show.api()
    assert not state["records"] and state["datasetSummary"]["participants"] == 32
    assert state["director"]["pack"]["activeVersion"] == "synthetic-1"
    stats = show.measurements["continuity"] = dict(holds=[], rejected=[], faults=0, pages=[])
    positions = stats["readPosition"] = {}
    expected = []
    # Intercept the real browser GET for one media asset. No synthetic
    # playback events, sound acknowledgements or control responses are used.
    def fail_next_audio():
        def fail(route):
            stats["faults"] += 1
            route.fulfill(status=503, body="A18 synthetic clip unavailable")
        stage.route(AUDIO, fail, times=1)

    def present(section, only=False):
        suffix = "[data-display-only=true]" if only else ":not([data-display-only])"
        selector = f"[data-action=award-present][data-section-id={section}][data-skip-cover=true]" + suffix
        posted(a, "/api/admin/awards/present", lambda: a.locator(selector).click())
        show.until(lambda s: s["stageMode"] == "award" and s["director"]["progress"]["sectionId"] == section)

    def progress(total, index, completed, *, display=False):
        current = show.api()["director"]
        p = current["progress"]
        assert p["total"] == total and p["next"] == index
        assert p["completed"] == len(completed) and p["completedIndexes"] == completed
        assert p["displayOnly"] == display
        number = "頁末" if index == total else "位置 " + str(index + 1)
        for page in (a, b):
            page.wait_for_function("""([count, pos, only])=>{
                const s=document.querySelector('#mc-step')?.textContent || '';
                return s.includes(count) && s.includes(pos) && s.includes('只顯示')===only;
            }""", arg=[f"已完成 {len(completed)} / {total}", number, display])
        return current

    def picker(page, index, *, prompt=None, busy=False):
        # progress() waits for the corresponding status on both consoles first.
        # A live handback or sound card can finish without changing that status.
        if index is not None and not busy:
            page.locator(READ_FROM + ":enabled").wait_for(state="visible")
        actual = page.locator("#mc-position").evaluate("""(el,button) => ({
            value:el.value, disabled:document.querySelector(button).disabled,
            prompt:el.value === "" ? el.selectedOptions[0]?.textContent || "" : null
        })""", READ_FROM)
        expected_picker = dict(value="" if index is None else str(index),
                               disabled=busy or index is None, prompt=prompt)
        assert actual == expected_picker, ("read-from", "A" if page == a else "B", actual, expected_picker)

    def empty_choice(page, prompt):
        picker(page, None, prompt=prompt)
        requests = []

        def observe(request):
            if request.method == "POST" and urlsplit(request.url).path == CONTROL:
                requests.append(request.post_data_json["action"])

        page.on("request", observe)
        try:
            page.locator(READ_FROM).evaluate("button => button.click()")
            page.select_option("#mc-position", "1")
            picker(page, 1)
            # A stale enabled button must not convert a now-empty selection to index 0.
            page.locator(READ_FROM).evaluate("""button => {
                document.querySelector('#mc-position').value = '';
                button.click();
            }""")
            page.wait_for_timeout(200)
            assert not requests, requests
            picker(page, None, prompt=prompt)
        finally:
            page.remove_listener("request", observe)

    def finished(total, completed):
        show.wait_mc(lambda d: d["progress"]["next"] == total and not d["active"], 12, "last name")
        d = progress(total, total, completed)
        assert not d["failed"] and not d["queued"]
        stage.wait_for_function("!document.querySelector('#awardGrid .is-speaking-highlight')")
        for page in (a, b):
            picker(page, None, prompt="頁末 · 請選擇位置")
        stats["pages"].append(dict(total=total, completed=completed))

    def interject(page):
        return posted(page, SPEAK, lambda: show.spin("Shift+F", page))[1]

    def read_from(index):
        before = show.api()["director"]["progress"]
        a.select_option("#mc-position", str(index))
        picker(a, index)
        body, reply = posted(a, CONTROL, lambda: a.locator(READ_FROM).click())
        assert body["action"] == "read-from" and body["index"] == index and body["expectedFailure"] is None
        assert body["revision"] == before["revision"] and body["expectedPosition"] == before["next"]
        d = reply["state"]["director"]
        assert d["progress"]["next"] == index and d["active"]["kind"] == "name"
        return d

    def failure(kind, at_position):
        d = show.wait_mc(lambda d: d["failed"] and d["paused"] and not d["active"], 10, "fault on " + kind)
        assert d["failed"]["kind"] == kind and d["failed"]["atPosition"] == at_position
        for page in (a, b):
            page.locator("#mc-retry:enabled").wait_for(state="visible")
            page.wait_for_function("t=>document.querySelector('#mc-skip:enabled')?.textContent===t",
                                   arg="跳過第 1 句" if at_position else "略過失敗插播")
        return d["failed"]["id"]

    def delayed_button(selector, action):
        # Hold the second console's outgoing request, not its UI. Both pages
        # still receive real updates while the first operator changes state.
        held = []
        b.route("**" + CONTROL, lambda route: held.append(route), times=1)
        b.locator(selector).click()
        show.until(lambda _: bool(held), 4, "held " + action)
        assert held[0].request.post_data_json["action"] == action
        return held[0]

    def reject(route, field, original):
        before = show.api()["director"]
        body, reply = posted(b, CONTROL, route.continue_, 400)
        assert body[field] == original and reply["error"]
        after = show.api()["director"]
        assert all(before[k] == after[k] for k in ("active", "progress", "failed", "panicRevision", "paused", "live"))
        stats["rejected"].append(body["action"])

    def panic():
        body, reply = posted(a, CONTROL, lambda: show.spin("Shift+X", a))
        token = reply["state"]["director"]["panicRevision"]
        assert body["action"] == "panic-hide" and token
        show.wait_mc(lambda d: d["panicRevision"] == token and d["mute"] == "confirmed")
        for page in (a, b):
            page.locator("#mc-restore:enabled").wait_for(state="visible")
            page.wait_for_function("document.querySelector('#mc-callout').textContent.includes('已確認靜音')")
        return token

    show.note("A03 A13 A15 display-only stays quiet through explicit live mode and takeover")
    show.fake_mic()
    present("A1", True)
    assert progress(10, 0, [], display=True)["paused"]
    for page in (a, b):
        picker(page, 0)
    b.select_option("#mc-position", "3")
    # An award transition without an explicit exit must preserve this request,
    # even across a live handback, a console reload and a failed name.
    posted(a, CONTROL, lambda: a.select_option("#aimc-voice-select", "male_host"))
    queued = show.wait_mc(lambda d:d["pendingRole"] and d["pendingRole"]["voiceId"]=="male_host")
    queued_id = queued["pendingRoleId"]
    assert queued_id and show.api()["avatar"]["voiceId"] == "female_lively"
    for key in ("4", "M"):
        posted(a, CONTROL, lambda: show.spin("Shift+" + key, a))
        show.wait_mc(lambda d: d["live"] == "on", 12, "converted input")
        b.wait_for_function("document.querySelector('#mc-controls .mc-bus').dataset.state==='live'")
        stage.wait_for_function("measurements.levels.at(-1)?.audible===true")
        posted(b, CONTROL, lambda: show.spin("Shift+B", b))
        d = show.wait_idle()
        assert d["paused"] and d["mode"] == "auto" and not d["failed"]
        stage.wait_for_function("testTracks.every(t=>t.readyState==='ended')")
        b.wait_for_function("document.querySelector('#mc-callout').textContent==='已停聲'")
        card = interject(b)
        assert not card.get("waiting")
        show.wait_idle(10)
        d = progress(10, 0, [], display=True)
        assert d["paused"] and not d["active"] and not d["failed"]
        picker(a, 0)
        picker(b, 3)
        expected.append(("clip", "ended"))
        stats["holds"].append(key)
    positions["independentChoices"] = True

    show.note("A03 delayed second skip cannot target the next person at the same position")
    fail_next_audio()
    interject(a)
    failed = failure("insert", False)
    expected.append(("clip", "failed"))
    stale = delayed_button("#mc-skip", "skip")
    cmd, reply = posted(a, CONTROL, lambda: a.locator("#mc-skip").click())
    assert cmd["expectedFailure"] == failed and cmd["expectedPosition"] == 0
    assert not reply["state"]["director"]["failed"]
    reject(stale, "expectedFailure", failed)
    assert progress(10, 0, [], display=True)["paused"]

    show.note("A03 start at position 8, interrupt with failed card, read positions 9 and 10")
    # Reserve the first asset until the second operator has queued a card.
    # Timing of the click relative to the 1.728 s test tone is immaterial.
    held = []
    stage.route(AUDIO, lambda route: held.append(route), times=1)
    current = read_from(7)
    assert current["progress"]["completed"] == 0
    show.until(lambda _: bool(held), 4, "eighth clip request")
    progress(10, 7, [])
    for page in (a, b):
        picker(page, 7, busy=True)
    assert interject(b).get("waiting") is True
    fail_next_audio()
    held[0].continue_()
    failed = failure("insert", False)
    assert progress(10, 8, [7])["paused"]
    for page in (a, b):
        picker(page, 8)
    positions["followedNext"] = True
    show.shot("continuity-skip-card", b)
    cmd, _ = posted(b, CONTROL, lambda: b.locator("#mc-skip").click())
    assert cmd["expectedFailure"] == failed and cmd["expectedPosition"] == 8
    finished(10, [7, 8, 9])
    expected.extend([("name", "ended"), ("clip", "failed"), ("name", "ended"), ("name", "ended")])
    show.note("A03 a fresh console at page end requires an explicit replay position")
    assert not show.get_log("media", b) and not show.get_log("levels", b)
    b.reload(wait_until="domcontentloaded")
    progress(10, 10, [7, 8, 9])
    empty_choice(b, "頁末 · 請選擇位置")
    picker(a, None, prompt="頁末 · 請選擇位置")
    positions["pageEndReload"] = True
    read_from(9)
    finished(10, [7, 8, 9])
    expected.append(("name", "ended"))
    show.shot("continuity-distinct", a)
    assert show.api()["director"]["pendingRoleId"] == queued_id

    show.note("A03 A04 change awards before exit, skip exactly the failed name")
    fail_next_audio()
    present("B2")
    failed = failure("name", True)
    current = progress(2, 0, [])
    assert current["pendingRoleId"] == queued_id and current["personality"] == "lively"
    assert show.api()["avatar"]["voiceId"] == "female_lively"
    posted(b, CONTROL, lambda: b.select_option("#mc-personality", "warm"))
    latest = show.wait_mc(lambda d:d["pendingRole"] and d["pendingRole"]["personality"]=="warm")
    assert latest["pendingRole"]["voiceId"] == "male_host" and latest["pendingRoleId"] != queued_id
    cmd, _ = posted(a, CONTROL, lambda: a.locator("#mc-skip").click())
    assert cmd["expectedFailure"] == failed and cmd["expectedPosition"] == 0
    finished(2, [1])
    expected.extend([("name", "failed"), ("name", "ended")])
    assert show.api()["avatar"]["voiceId"] == "female_lively"
    assert all(e["voiceId"]=="female_lively" for e in show.get_log() if e.get("type")=="play")
    after = show.clean_exit()
    assert after["avatar"]["voiceId"] == "male_host" and after["director"]["personality"] == "warm"
    assert not after["director"]["pendingRole"]
    stats["roleHeldAcrossSections"] = True
    show.control("set-role", voiceId="female_lively", personality="lively")

    show.note("A05 delayed restore from second operator cannot clear the newer stop")
    first = panic()
    stale = delayed_button("#mc-restore", "restore")
    latest = panic()
    assert first != latest
    reject(stale, "panicRevision", first)
    assert not show.api()["avatar"]["enabled"]
    cmd, _ = posted(a, CONTROL, lambda: a.locator("#mc-restore").click())
    assert cmd["panicRevision"] == latest
    d = show.wait_mc(lambda d: d["stage"]["rigReady"] and d["panicRevision"] is None, 25, "restore to standby")
    assert d["paused"] and not d["active"] and d["live"] == "off"

    show.note("A03 reordered synthetic list rejects the old position and requires a fresh choice")
    present("A1", True)
    old = progress(10, 0, [], display=True)["progress"]
    a.select_option("#mc-position", "2")
    b.select_option("#mc-position", "4")
    stale = delayed_button(READ_FROM, "read-from")
    rows = (root / "data" / "awards.csv").read_text(encoding="utf-8-sig").splitlines()
    rows[1], rows[2] = rows[2], rows[1]
    change = dict(kind="awards", csvText="\r\n".join(rows) + "\r\n")
    revision = show.api("/admin/csv/validate", change)["csvRevision"]
    updated = show.api("/admin/csv/apply", dict(change, csvRevision=revision))["state"]["director"]
    new = updated["progress"]
    assert updated["paused"] and not updated["active"] and new["needsReview"]
    assert new["revision"] != old["revision"] and new["next"] == old["next"] == 0
    assert new["titles"][:2] == old["titles"][1::-1]
    body, _ = posted(b, CONTROL, stale.continue_, 400)
    assert body["index"] == 4 and body["revision"] == old["revision"] and body["expectedPosition"] == 0
    for page in (a, b):
        page.wait_for_function("""title => document.querySelector('#mc-position option[value="0"]')
            ?.textContent === '1 · ' + title""", arg=new["titles"][0])
        empty_choice(page, "待核對 · 請選擇位置")
    assert show.api()["director"]["progress"] == new
    positions["staleAndReview"] = True
    show.clean_exit()

    events = show.get_log()
    plays = [e for e in events if e.get("type") == "play"]
    assert len(plays) == len(expected) and stats["faults"] == 3
    for cue, (kind, terminal) in zip(plays, expected):
        assert bool(cue["name"]) == (kind == "name")
        acknowledgements = [e["event"] for e in events if e.get("event") and not e.get("retry")
                            and e.get("cueId") == cue["cueId"]]
        assert acknowledgements == (["started", "ended"] if terminal == "ended" else ["failed"]), acknowledgements
    assert [e["event"] for e in events if e.get("event", "").startswith("live-") and not e.get("retry")
            ] == ["live-started", "live-ended"] * 2
    assert not show.get_log("levels")[-1]["audible"] and "DRY BYPASS" not in show.get_log("media")
    for page in (a, b, show.preview):
        assert not show.get_log("media", page) and not show.get_log("levels", page)
    final = show.api()
    for key in ("records", "round", "nextRoundId"):
        assert final[key] == state[key]
    stats.update(plays=len(plays), emergencyStops=2)
    show.note("A03 A05 A13 A15 continuity checked", **stats)
