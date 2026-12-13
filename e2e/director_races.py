"""Real console and projection keys against an isolated synthetic rehearsal."""
from pathlib import Path
import tempfile
from urllib.parse import urlsplit

from continuity import AUDIO, CONTROL, posted


def exercise(show):
    root = Path(show.temp).resolve(strict=True)
    if (not __debug__ or show.args.suite != "races" or root.parent != Path(tempfile.gettempdir()).resolve()
            or not root.name.startswith("mc-e2e-") or urlsplit(show.url).hostname != "127.0.0.1"
            or (root / "synthetic.only").read_text() != "isolated"):
        raise RuntimeError("Use the isolated races suite only.")
    initial = show.api()
    assert initial["datasetSummary"]["participants"] == 32 and not initial["records"]
    assert initial["director"]["pack"]["activeVersion"] == "synthetic-1"
    show.extra_pages()
    show.fake_mic()
    a, b, stage = show.admin, show.assistant, show.stage
    stats = show.measurements["directorRaces"] = dict(rejectedResumes=[], blockedPages=[], handbacks=[])
    first_event = len(show.get_log())

    def defer_key(page, key="Shift+R", action="resume"):
        # Keep the original browser request and its promise pending until
        # we explicitly release it. Avoid holding a Playwright Route over
        # other one-shot routes for the audio GET and response ACK.
        page.evaluate("""([path, action]) => {
          const fetch = window.fetch;
          window.deferredControl = null;
          window.fetch = function(url, options) {
            if (url !== path || options?.method !== 'POST' || JSON.parse(options.body).action !== action)
              return fetch.apply(this, arguments);
            window.fetch = fetch;
            return new Promise((resolve, reject) => {
              window.deferredControl = () => {
                window.deferredControl = null;
                fetch.call(window,url,options).then(resolve,reject);
              };
            });
          };
        }""", [CONTROL, action])
        show.spin(key, page)
        page.wait_for_function("typeof window.deferredControl==='function'", timeout=4000)

    def reject_key(page, action):
        cmd, reply = posted(page, CONTROL, lambda: page.evaluate("window.deferredControl()"), 400)
        assert cmd["action"] == action
        return cmd, reply["error"]

    def reject_resume(page, revision, index):
        cmd, error = reject_key(page, "resume")
        assert cmd["revision"] == revision and cmd["expectedPosition"] == index
        assert cmd["expectedFailure"] is None and "進度" in error
        stats["rejectedResumes"].append(dict(source="stage" if page == stage else "console", index=index))

    def wait_projection(index):
        # A live-ended SSE may precede the stage's state refresh. Observe the
        # actual public snapshot before pressing a key on that same window.
        for _ in range(3):
            with stage.expect_response(lambda r: r.url.endswith("/api/state?view=stage")) as poll:
                pass
            view = poll.value.json()
            if (view["awardRevision"] == revision and view["director"]["position"] == index
                    and view["director"]["live"] == "off"):
                return
        raise AssertionError("Stage did not receive the current name position")

    def block_page_changes(cue_id, manual=False):
        direction = "next" if manual else "prev"
        key = "ArrowRight" if manual else "ArrowLeft"
        for page, path, press in (
            (b, "/api/admin/awards/navigate",
             lambda: b.locator(f'[data-action="award-nav"][data-nav-action="{direction}"]:visible').first.click()),
            (stage, "/api/stage/awards/navigate", lambda: show.spin(key, stage))
        ):
            cmd, reply = posted(page, path, press, 409)
            assert cmd["expectedAwardRevision"] == revision
            assert ("手動聲卡" if manual else "接手") in reply["error"]
            d = show.api()["director"]
            assert d["active"]["id"] == cue_id and d["progress"]["revision"] == revision
            if manual:
                assert d["pendingMode"] == "manual"
            else:
                assert d["pendingLive"] or d["pendingMode"] == "live"
            stats["blockedPages"].append(path)

    def handback(live, old_request=None):
        # An operator request is delivered after the actual converted stream
        # closes but before its real acknowledgement reaches the server.
        # No fabricated report, sleep, timeout change or microphone bypass.
        intercepted = []

        def before_ack(route):
            try:
                event = route.request.post_data_json["event"]
                current = show.api()["director"]
                cmd = old_request or dict(action="takeover", expectedLive=current["live"],
                                          expectedLiveRevision=current["liveRevision"])
                rejected = show.api("/admin/avatar/control", cmd, 400)
                intercepted.append((event, current["live"], rejected["error"]))
            finally:
                route.continue_()

        stage.route("**/api/stage/mc", before_ack, times=1)
        b.wait_for_function("document.querySelector('#mc-controls .mc-bus').dataset.state==='live'")
        sent, _ = posted(b, CONTROL, lambda: show.spin("Shift+B", b))
        assert sent["expectedLiveRevision"] == live["liveRevision"]
        d = show.wait_idle()
        assert len(intercepted) == 1 and intercepted[0][:2] == ("live-ended", "returning"), intercepted
        assert ("狀態已改變" if old_request else "停聲後重試") in intercepted[0][2]
        assert d["paused"] == (old_request is None) and d["mode"] == "auto"
        assert not d["failed"] and not d["pendingMode"] and not d["pendingLive"]
        stage.wait_for_function("testTracks.every(t=>t.readyState==='ended')")
        stats["handbacks"].append(dict(stale=bool(old_request), paused=d["paused"], error=intercepted[0][2]))
        return d

    show.note("A03 A15 standby requests cannot release a later display-only page")
    show.control("pause")
    b.locator('#mc-controls [data-direct="resume"]:enabled').wait_for(state="visible")
    for source in (b, stage):
        defer_key(source)
    show.present(displayOnly=True)
    page = show.api("/admin/awards/navigate", {"action": "next", "displayOnly": True})["state"]
    progress = page["director"]["progress"]
    assert progress["total"] == 2 and progress["displayOnly"]
    revision = progress["revision"]
    for source in (b, stage):
        reject_resume(source, None, None)
    assert show.api()["director"]["progress"] == progress
    for console in (a, b):
        console.wait_for_function("document.querySelector('#mc-step').textContent.includes('已完成 0 / 2')")
    stage.wait_for_function("document.querySelectorAll('#awardGrid .winner-card').length===2")

    show.note("A05 same-page resume and microphone requests must not cross a panic and restore")
    wait_projection(0)
    defer_key(stage)
    defer_key(b, "Shift+M", "takeover")
    posted(a, CONTROL, lambda: show.spin("Shift+X", a))
    show.wait_mc(lambda d: d["mute"] == "confirmed" and d["panicRevision"])
    posted(a, CONTROL, lambda: a.locator("#mc-restore").click())
    restarted = show.wait_mc(lambda d: d["stage"]["rigReady"] and d["panicRevision"] is None, 25)
    assert restarted["paused"] and restarted["live"] == "off"
    assert restarted["progress"]["revision"] != revision
    assert dict(restarted["progress"], revision=revision) == progress
    reject_resume(stage, revision, 0)
    old_mic, error = reject_key(b, "takeover")
    assert "狀態已改變" in error and old_mic["expectedLive"] == "off"
    assert old_mic["expectedLiveRevision"] != restarted["liveRevision"]
    revision = restarted["progress"]["revision"]
    assert show.api()["director"]["progress"] == restarted["progress"]
    stats["oldMicAfterRestoreRejected"] = True
    show.fake_mic()

    for index, key, source in ((0, "Shift+M", a), (1, "Shift+4", stage)):
        show.note("A03 A13 pending takeover protects the current cue", index=index, key=key)
        wait_projection(index)
        if not index:
            defer_key(stage)
        # Keep the real media request in flight while both consoles navigate.
        # Playback starts only after the original, unmodified GET is released.
        media = []
        stage.route(AUDIO, lambda route: media.append(route), times=1)
        resume, start = posted(source, CONTROL, lambda: show.spin("Shift+R", source))
        assert resume["revision"] == revision and resume["expectedPosition"] == index
        assert resume["expectedFailure"] is None
        show.until(lambda _: bool(media), 4, "name audio request")
        request, waiting = posted(source, CONTROL, lambda: show.spin(key, source))
        assert request["expectedLive"] == "off" and request["expectedLiveRevision"]
        assert waiting["state"]["director"]["progress"]["next"] == index
        block_page_changes(start["state"]["director"]["active"]["id"])
        media[0].continue_()
        live = show.wait_mc(lambda d: d["live"] == "on", 12, "live after complete name")
        assert live["progress"]["completedIndexes"] == list(range(index + 1))
        assert live["progress"]["next"] == index + 1 and live["active"] is None
        if not index:
            a.wait_for_function("document.querySelector('#mc-controls .mc-bus').dataset.state==='live'")
            first_live = live["liveRevision"]
            defer_key(a, "Shift+B", "return")
        else:
            show.note("A03 a delayed handback must not shut the next microphone")
            old_return, error = reject_key(a, "return")
            assert old_return["expectedLiveRevision"] == first_live != live["liveRevision"]
            assert "狀態已改變" in error
            now = show.api()["director"]
            assert now["live"] == "on" and now["liveRevision"] == live["liveRevision"]
            stats["oldReturnRejected"] = True
        done = handback(live, request if index else None)
        if not index:
            reject_resume(stage, revision, 0)
            assert show.api()["director"]["progress"] == done["progress"]
            show.shot("races-manual-retry", b)

    events = show.get_log()[first_event:]
    cues = [e for e in events if e.get("type") == "play"]
    assert len(cues) == 2 and all(c["name"] for c in cues)
    for cue in cues:
        terminals = [e["event"] for e in events if e.get("event") and not e.get("retry")
                     and e.get("cueId") == cue["cueId"]]
        assert terminals == ["started", "ended"], terminals
    assert sum(e.get("type") == "live-start" for e in events) == 2
    assert "DRY BYPASS" not in show.get_log("media")
    show.note("A13 queued manual mode cannot be cancelled by either console changing pages")
    page = show.api("/admin/awards/navigate", {"action": "prev", "displayOnly": True})["state"]
    revision = page["director"]["progress"]["revision"]
    for console in (a, b):
        console.wait_for_function("document.querySelector('#mc-step').textContent.includes('已完成 0 / 10')")
    wait_projection(0)
    media = []
    stage.route(AUDIO, lambda route: media.append(route), times=1)
    _, start = posted(stage, CONTROL, lambda: show.spin("Shift+R", stage))
    show.until(lambda _: bool(media), 4, "held name before manual mode")
    _, waiting = posted(a, CONTROL, lambda: show.spin("Shift+5", a))
    assert waiting["state"]["director"]["pendingMode"] == "manual"
    block_page_changes(start["state"]["director"]["active"]["id"], manual=True)
    media[0].continue_()
    show.wait_mc(lambda d: d["mode"] == "manual" and not d["active"] and d["progress"]["next"] == 1)
    fresh = show.api("/admin/awards/navigate", {
        "action": "next", "displayOnly": False, "expectedAwardRevision": revision
    })["state"]["director"]
    assert fresh["mode"] == "manual" and not fresh["active"] and not fresh["progress"]["displayOnly"]
    assert fresh["progress"]["page"] == 1 and fresh["progress"]["next"] == 0
    stats["manualPageSilent"] = True
    final = show.clean_exit()
    assert final["records"] == initial["records"] and final["round"] == initial["round"]
    assert final["nextRoundId"] == initial["nextRoundId"]
    stats["completed"] = done["progress"]["completedIndexes"]
    show.note("A03 A13 A15 both positions acknowledged exactly once", **stats)
