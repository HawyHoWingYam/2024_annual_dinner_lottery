"""Real console and projection keys against an isolated synthetic rehearsal."""
from pathlib import Path
import tempfile
from urllib.parse import urlsplit

from continuity import AUDIO, CONTROL, READ_FROM, SPEAK, posted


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
    stats = show.measurements["directorRaces"] = dict(
        rejectedResumes=[], blockedPages=[], blockedDraws=[], handbacks=[])

    def defer_key(page, key="Shift+R", action="resume", *, click=None):
        # Hold the original request and promise. Audio and control use
        # separate releases so both may be in flight at the same time.
        speech = action == "speak"
        slot = "deferredSpeech" if speech else "deferredControl"
        page.evaluate("""([path, action, slot]) => {
          const fetch = window.fetch;
          window[slot] = null;
          window.fetch = function(url, options) {
            if (url !== path || options?.method !== 'POST' ||
                (action !== 'speak' && JSON.parse(options.body).action !== action))
              return fetch.apply(this, arguments);
            window.fetch = fetch;
            return new Promise((resolve, reject) => {
              window[slot] = () => {
                window[slot] = null;
                fetch.call(window,url,options).then(resolve,reject);
              };
            });
          };
        }""", [SPEAK if speech else CONTROL, action, slot])
        if click:
            page.locator(click).click()
        else:
            show.spin(key, page)
        page.wait_for_function("slot => typeof window[slot] === 'function'", arg=slot, timeout=4000)

    def reject_key(page, action):
        cmd, reply = posted(page, CONTROL, lambda: page.evaluate("window.deferredControl()"), 400)
        assert cmd["action"] == action
        return cmd, reply["error"]

    def reject_resume(page, revision, index):
        cmd, error = reject_key(page, "resume")
        assert cmd["revision"] == revision and cmd["expectedPosition"] == index
        assert cmd["expectedFailure"] is None and "進度" in error
        stats["rejectedResumes"].append(dict(source="stage" if page == stage else "console", index=index))

    def wait_projection(index, mode=None):
        # A live-ended SSE may precede the stage's state refresh. Observe the
        # actual public snapshot before pressing a key on that same window.
        for _ in range(3):
            with stage.expect_response(lambda r: r.url.endswith("/api/state?view=stage")) as poll:
                pass
            view = poll.value.json()
            if (view["awardRevision"] == revision and view["director"]["position"] == index
                    and view["director"]["live"] == "off"
                    and (mode is None or view["director"]["mode"] == mode)):
                return
        raise AssertionError("Stage did not receive the current name position")

    def block_page_changes(cue_id, target="live"):
        direction = "next" if target == "manual" else "prev"
        key = "ArrowRight" if direction == "next" else "ArrowLeft"
        for page, path, press in (
            (b, "/api/admin/awards/navigate",
             lambda: b.locator(f'[data-action="award-nav"][data-nav-action="{direction}"]:visible').first.click()),
            (stage, "/api/stage/awards/navigate", lambda: show.spin(key, stage))
        ):
            cmd, reply = posted(page, path, press, 409)
            assert cmd["expectedAwardRevision"] == revision
            assert {"manual": "手動聲卡", "live": "接手", "auto": "切換演出模式"}[target] in reply["error"]
            d = show.api()["director"]
            assert d["active"]["id"] == cue_id and d["progress"]["revision"] == revision
            if target != "live":
                assert d["pendingMode"] == target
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
                                          expectedPlaybackRevision=current["playbackRevision"])
                rejected = show.api("/admin/avatar/control", cmd, 400)
                intercepted.append((event, current["live"], rejected["error"]))
            finally:
                route.continue_()

        stage.route("**/api/stage/mc", before_ack, times=1)
        b.wait_for_function("document.querySelector('#mc-controls .mc-bus').dataset.state==='live'")
        sent, _ = posted(b, CONTROL, lambda: show.spin("Shift+B", b))
        assert sent["expectedPlaybackRevision"] == live["playbackRevision"]
        d = show.wait_idle()
        assert len(intercepted) == 1 and intercepted[0][:2] == ("live-ended", "returning"), intercepted
        assert ("狀態已改變" if old_request else "停聲後重試") in intercepted[0][2]
        assert d["paused"] == (old_request is None) and d["mode"] == "auto"
        assert not d["failed"] and not d["pendingMode"] and not d["pendingLive"]
        stage.wait_for_function("testTracks.every(t=>t.readyState==='ended')")
        stats["handbacks"].append(dict(stale=bool(old_request), paused=d["paused"], error=intercepted[0][2]))
        return d

    def wait_draw_controls(blocked):
        for page in (a, b):
            page.locator("#mc-draw:" + ("disabled" if blocked else "enabled")).wait_for(state="visible")
        # Wait for a real poll by the projection, not a separate API call by
        # the runner. A response already in flight may precede the command.
        for _ in range(2):
            with stage.expect_response(lambda r: r.url.endswith("/api/state?view=stage")) as poll:
                pass
            view = poll.value.json()
            if view["drawBlocked"] is blocked and view["stageMode"] == "lottery":
                assert view["nextRoundId"] == initial["nextRoundId"] and view["round"] == initial["round"]
                return
        raise AssertionError(("Projection did not receive drawBlocked", blocked))

    def blocked_draw(card, key, pending):
        show.note("A03 A13 pending handoff protects the current cue from a new draw", key=key)
        before = show.api()
        assert not before["drawBlocked"] and before["selectedPrizeId"] and before["director"]["mode"] == "auto"
        mark = len(show.get_log())
        media = []
        stage.route(AUDIO, lambda route: media.append(route), times=1)
        _, start = posted(a, SPEAK, lambda: show.spin(card, a))
        cue = start["cueId"]
        show.until(lambda _: bool(media), 4, "held sound card before draw")
        sources = {"admin": a, "second": b, "stage": stage}

        def unchanged(state):
            for field in ("records", "round", "nextRoundId", "selectedPrizeId", "version"):
                assert state[field] == before[field], (key, field)

        def waiting(state):
            unchanged(state)
            d = state["director"]
            assert state["drawBlocked"] and d["active"]["id"] == cue and d["active"]["status"] == "sent"
            assert d["mode"] == "auto" and d["live"] == "off" and not d["failed"]
            assert d["pendingLive"] == (pending == "pendingLive")
            assert d["pendingMode"] == (None if pending == "pendingLive" else pending)

        try:
            _, response = posted(a, CONTROL, lambda: show.spin(key, a))
            waiting(response["state"])
            wait_draw_controls(True)
            for source, page in sources.items():
                index = len(show.get_log(page=page))
                show.spin("Shift+D", page)
                events = show.get_log(page=page)[index:]
                assert any(e.get("key") == "KeyD" for e in events), (key, source)
                assert not any(e.get("url") == "/api/draw" for e in events), (key, source)
            state = show.api()
            waiting(state)
            # Bypass only the disabled UI. The API gets the exact current
            # prize, round and versions, so a stale request cannot pass here.
            rejected = show.api("/draw", {
                "prizeId": state["selectedPrizeId"], "roundId": state["nextRoundId"],
                "expectedVersion": state["version"], "expectedShowSeq": state["showSeq"],
                "requestId": "races-draw-" + pending
            }, 409)
            assert not rejected["ok"] and rejected["code"] == "HANDOFF_PENDING", (key, rejected.get("code"))
            waiting(show.api())
            if pending != "manual":
                _, returned = posted(b, CONTROL, lambda: show.spin("Shift+B", b))
                cancelled = returned["state"]
                unchanged(cancelled)
                assert not cancelled["drawBlocked"] and cancelled["director"]["active"]["id"] == cue
                assert not cancelled["director"]["pendingLive"] and not cancelled["director"]["pendingMode"]
        finally:
            media[0].continue_()
        done = show.wait_idle()
        assert done["mode"] == ("manual" if pending == "manual" else "auto")
        assert not done["failed"] and not done["pendingLive"] and not done["pendingMode"]
        wait_draw_controls(False)
        released = show.api()
        unchanged(released)
        assert not released["drawBlocked"] and not draw_posts, (key, draw_posts)
        events = show.get_log()[mark:]
        assert [e.get("cueId") for e in events if e.get("type") in ("play", "live-start")] == [cue]
        assert [e["event"] for e in events if e.get("event") and e.get("cueId") == cue
                and not e.get("retry")] == ["started", "ended"]
        stats["blockedDraws"].append(dict(
            key=key, pending=pending, sources=list(sources), code=rejected["code"],
            released="completed" if pending == "manual" else "cancelled"))

    draw_posts = []

    def observe_draw(request):
        if request.method == "POST" and urlsplit(request.url).path == "/api/draw":
            draw_posts.append(request.post_data_json.get("requestId"))

    show.ctx.on("request", observe_draw)
    try:
        wait_draw_controls(False)
        blocked_draw("Shift+W", "Shift+M", "pendingLive")
        blocked_draw("Shift+C", "Shift+4", "live")
        blocked_draw("Shift+H", "Shift+5", "manual")
    finally:
        show.ctx.remove_listener("request", observe_draw)
    show.change_mode("auto")
    first_event = len(show.get_log())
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

    show.note("A04 a late cancellation cannot erase the other console's new role")
    _, first_role = posted(a, CONTROL, lambda: a.locator("#mc-personality").select_option("warm"))
    role_id = first_role["state"]["director"]["pendingRoleId"]
    assert role_id
    b.wait_for_function("document.getElementById('mc-personality').value==='warm'")
    defer_key(b, action="cancel-role", click="#mc-cancel-role")
    _, newer_role = posted(a, CONTROL, lambda: a.locator("#mc-emotion").select_option("happy"))
    current_id = newer_role["state"]["director"]["pendingRoleId"]
    cancelled, reason = reject_key(b, "cancel-role")
    assert cancelled["expectedRoleId"] == role_id != current_id and "待切角色" in reason
    held = show.api()["director"]
    assert held["pendingRoleId"] == current_id
    assert held["pendingRole"]["personality"] == "warm" and held["pendingRole"]["emotion"] == "happy"
    undo, reply = posted(a, CONTROL, lambda: a.locator("#mc-cancel-role").click())
    assert undo["expectedRoleId"] == current_id and reply["state"]["director"]["pendingRole"] is None
    stats["staleCancelRejected"] = True

    show.note("A05 same-page resume, sound cards and microphone requests cannot cross panic and restore")
    wait_projection(0)
    defer_key(stage)
    defer_key(b, "Shift+M", "takeover")
    for source in (b, stage):
        defer_key(source, "Shift+W", "speak")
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
    assert old_mic["expectedPlaybackRevision"] != restarted["playbackRevision"]
    revision = restarted["progress"]["revision"]
    assert show.api()["director"]["progress"] == restarted["progress"]
    stats["oldMicAfterRestoreRejected"] = True
    stats["staleSoundCards"] = []
    for source in (b, stage):
        card, result = posted(source, SPEAK, lambda: source.evaluate("window.deferredSpeech()"), 409)
        assert card["presetId"] == "welcome" and result["code"] == "STALE_SPEECH"
        assert card["expectedPlaybackRevision"] == old_mic["expectedPlaybackRevision"]
        stats["staleSoundCards"].append("console" if source == b else "stage")
    silent = show.api()["director"]
    assert silent["paused"] and not silent["queued"] and not silent["active"]
    show.fake_mic()
    stats["staleModeChanges"] = []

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
        delayed = b if not index else stage
        defer_key(delayed, "Shift+6", "set-mode")
        request, waiting = posted(source, CONTROL, lambda: show.spin(key, source))
        assert request["expectedLive"] == "off" and request["expectedPlaybackRevision"]
        if source == stage:
            # S02: Stage POSTs receive the ADR-0001 stage view without Admin-only
            # director progress/active fields or records; read those from the Admin API.
            assert "records" not in waiting["state"]
            assert "progress" not in waiting["state"]["director"]
            admin_director = show.api()["director"]
            assert admin_director["progress"]["next"] == index
            block_page_changes(admin_director["active"]["id"])
        else:
            assert waiting["state"]["director"]["progress"]["next"] == index
            block_page_changes(start["state"]["director"]["active"]["id"])
        media[0].continue_()
        live = show.wait_mc(lambda d: d["live"] == "on", 12, "live after complete name")
        mode, reason = reject_key(delayed, "set-mode")
        assert mode["mode"] == "auto" and "接手狀態已改變" in reason
        assert mode["expectedPlaybackRevision"] == request["expectedPlaybackRevision"] != live["playbackRevision"]
        assert show.api()["director"]["live"] == "on"
        stats["staleModeChanges"].append("console" if delayed == b else "stage")
        assert live["progress"]["completedIndexes"] == list(range(index + 1))
        assert live["progress"]["next"] == index + 1 and live["active"] is None
        if not index:
            a.wait_for_function("document.querySelector('#mc-controls .mc-bus').dataset.state==='live'")
            first_live = live["playbackRevision"]
            defer_key(a, "Shift+B", "return")
        else:
            show.note("A03 a delayed handback must not shut the next microphone")
            old_return, error = reject_key(a, "return")
            assert old_return["expectedPlaybackRevision"] == first_live != live["playbackRevision"]
            assert "狀態已改變" in error
            now = show.api()["director"]
            assert now["live"] == "on" and now["playbackRevision"] == live["playbackRevision"]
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
    # S02: the Stage POST returns the ADR-0001 stage view; read the active cue from Admin.
    assert "records" not in start["state"]
    block_page_changes(show.api()["director"]["active"]["id"], "manual")
    media[0].continue_()
    show.wait_mc(lambda d: d["mode"] == "manual" and not d["active"] and d["progress"]["next"] == 1)
    fresh = show.api("/admin/awards/navigate", {
        "action": "next", "displayOnly": False, "expectedAwardRevision": revision
    })["state"]["director"]
    assert fresh["mode"] == "manual" and not fresh["active"] and not fresh["progress"]["displayOnly"]
    assert fresh["progress"]["page"] == 1 and fresh["progress"]["next"] == 0
    stats["manualPageSilent"] = True

    show.note("A17 backup names survive a wrong key, a repeated backup key and a second console paging")
    revision = fresh["progress"]["revision"]
    show.change_mode("audio")
    wait_projection(0, "audio")
    first_backup_event = len(show.get_log())
    media = []
    stage.route(AUDIO, lambda route: media.append(route), times=2)
    _, start = posted(stage, CONTROL, lambda: show.spin("Shift+R", stage))
    show.until(lambda _: bool(media), 4, "first backup name")
    assert "records" not in start["state"]
    cue = show.api()["director"]["active"]["id"]
    takeovers = []

    def observe_backup(request):
        if request.method == "POST" and urlsplit(request.url).path == CONTROL:
            if request.post_data_json["action"] == "takeover":
                takeovers.append(True)

    stage.on("request", observe_backup)
    try:
        show.spin("Shift+M", stage)
        # Socket order is irrelevant. Wait for an acknowledged control after
        # the ignored key and separately exercise a late takeover over HTTP.
        b.locator('[data-direct="set-mode"][data-mode="audio"][aria-pressed="true"]').wait_for()
        _, duplicate = posted(b, CONTROL, lambda: show.spin("Shift+7", b))
        now = duplicate["state"]["director"]
        assert now["active"]["id"] == cue and not now["paused"] and not now["pendingMode"]
        rejected = show.api("/admin/avatar/control", {"action": "takeover"}, 400)
        assert "無角色" in rejected["error"]
        media[0].continue_()
        show.until(lambda _: len(media) == 2, 9, "automatic continuation to second backup name")
    finally:
        stage.remove_listener("request", observe_backup)
    assert not takeovers
    second = show.api()["director"]
    assert second["progress"]["next"] == 1 and second["progress"]["completedIndexes"] == [0]
    assert second["mode"] == "audio" and second["live"] == "off" and not second["paused"]
    for console in (a, b):
        console.wait_for_function("document.querySelector('#mc-step').textContent.includes('已完成 1 / 2')")
    _, queued = posted(a, CONTROL, lambda: show.spin("Shift+6", a))
    assert queued["state"]["director"]["pendingMode"] == "auto"
    block_page_changes(second["active"]["id"], "auto")
    media[1].continue_()
    back = show.wait_mc(lambda d: d["mode"] == "auto" and not d["active"] and not d["pendingMode"]
                        and d["progress"]["completedIndexes"] == [0, 1], 15, "return after both 3A names")
    assert back["progress"]["revision"] == revision and back["paused"] and back["live"] == "off"
    backup = show.get_log()[first_backup_event:]
    assert [e["cueId"] for e in backup if e.get("type") == "play"] == [cue, second["active"]["id"]]
    for name in (cue, second["active"]["id"]):
        assert [e["event"] for e in backup if e.get("event") and not e.get("retry")
                and e.get("cueId") == name] == ["started", "ended"]
    assert not any(e.get("type") == "live-start" for e in backup)
    stats["backupNames"] = back["progress"]["completedIndexes"]

    show.note("A17 an older Shift+4 cannot open a microphone after a fallback choice")
    mark = len(show.get_log())
    devices = show.get_log("media")
    stats["staleLiveBackups"] = []
    previous = "auto"
    for key, mode, sender in (("Shift+7", "audio", b), ("Shift+8", "video", stage), ("Shift+9", "human", b)):
        wait_projection(2, previous)
        for panel in (a, b):
            panel.locator(f'[data-direct="set-mode"][data-mode="{previous}"][aria-pressed="true"]').wait_for()
        before = show.api()["director"]
        assert before["live"] == "off" and not before["active"]
        defer_key(sender, "Shift+4", "set-mode")
        cmd, changed = posted(a, CONTROL, lambda: show.spin(key, a))
        assert cmd["mode"] == mode and cmd["expectedPlaybackRevision"] == before["playbackRevision"]
        stale, reason = reject_key(sender, "set-mode")
        now = show.api()["director"]
        assert stale["mode"] == "live" and stale["expectedLive"] == "off" and "接手狀態已改變" in reason
        assert stale["expectedPlaybackRevision"] == before["playbackRevision"] != now["playbackRevision"]
        assert changed["state"]["director"]["playbackRevision"] == now["playbackRevision"]
        assert now["mode"] == mode and now["live"] == "off" and not now["pendingMode"]
        assert not now["active"] and not now["pendingLive"] and now["progress"] == back["progress"]
        stats["staleLiveBackups"].append(mode)
        previous = mode
    assert show.get_log("media") == devices
    assert not any(e.get("type") in ("play", "live-start") for e in show.get_log()[mark:])

    show.note("A03 A15 an old name or resume request must not outlive the whole handoff")
    a.locator('[data-direct="set-mode"][data-mode="human"][aria-pressed="true"]').wait_for()
    posted(a, CONTROL, lambda: show.spin("Shift+6", a))
    show.wait_mc(lambda d: d["mode"] == "auto" and d["stage"]["rigReady"], 25, "restored rig")
    show.fake_mic()
    held = show.present("B1", displayOnly=True)["director"]
    progress = held["progress"]
    revision = progress["revision"]
    assert progress["total"] == 1 and progress["displayOnly"] and progress["next"] == 0
    wait_projection(0, "auto")
    for panel in (a, b):
        panel.wait_for_function("document.querySelector('#mc-step').textContent.includes('已完成 0 / 1')")
    b.select_option("#mc-position", "0")
    defer_key(b, action="read-from", click=READ_FROM)
    defer_key(stage)
    mark = len(show.get_log())
    fresh, _ = posted(a, CONTROL, lambda: show.spin("Shift+4", a))
    assert fresh["mode"] == "live" and fresh["expectedPlaybackRevision"] == held["playbackRevision"]
    live = show.wait_mc(lambda d: d["live"] == "on", 12, "fresh Shift+4")
    a.wait_for_function("document.querySelector('#mc-controls .mc-bus').dataset.state==='live'")
    returned, _ = posted(a, CONTROL, lambda: show.spin("Shift+B", a))
    assert returned["expectedPlaybackRevision"] == live["playbackRevision"]
    stopped = show.wait_idle()
    assert stopped["mode"] == "auto" and stopped["paused"] and stopped["progress"] == progress
    stats["staleReadsAfterReturn"] = []
    for sender, action in ((b, "read-from"), (stage, "resume")):
        stale, reason = reject_key(sender, action)
        assert "接手狀態已改變" in reason
        assert stale["expectedPlaybackRevision"] == held["playbackRevision"] != stopped["playbackRevision"]
        assert stale["revision"] == revision and stale["expectedPosition"] == 0 and stale["expectedFailure"] is None
        now = show.api()["director"]
        assert now["paused"] and not now["active"] and now["progress"] == progress
        stats["staleReadsAfterReturn"].append(action)
    log = show.get_log()[mark:]
    assert not any(e.get("type") == "play" for e in log)
    assert sum(e.get("type") == "live-start" for e in log) == 1
    a.locator('#mc-controls [data-direct="resume"]:enabled').wait_for()
    cmd, _ = posted(a, CONTROL, lambda: show.spin("Shift+R", a))
    assert cmd["expectedPlaybackRevision"] == stopped["playbackRevision"]
    show.wait_mc(lambda d: not d["active"] and d["progress"]["completedIndexes"] == [0], 12, "fresh name")
    names = [e for e in show.get_log()[mark:] if e.get("type") == "play"]
    assert len(names) == 1 and names[0]["name"]
    final = show.clean_exit()
    assert final["records"] == initial["records"] and final["round"] == initial["round"]
    assert final["nextRoundId"] == initial["nextRoundId"]
    stats["completed"] = done["progress"]["completedIndexes"]
    show.note("A03 A13 A15 both positions acknowledged exactly once", **stats)
