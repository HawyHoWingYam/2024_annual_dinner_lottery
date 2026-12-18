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
    a, b, stage = show.admin, show.assistant, show.stage
    stats = show.measurements["directorRaces"] = dict(
        rejectedResumes=[], blockedPages=[], blockedDraws=[])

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
        # Wait for the public snapshot before sending another stage key.
        for _ in range(3):
            with stage.expect_response(lambda r: r.url.endswith("/api/state?view=stage")) as poll:
                pass
            view = poll.value.json()
            if (view["awardRevision"] == revision and view["director"]["position"] == index
                    and (mode is None or view["director"]["mode"] == mode)):
                return
        raise AssertionError("Stage did not receive the current name position")

    def block_page_changes(cue_id, target):
        direction = "next" if target == "manual" else "prev"
        key = "ArrowRight" if direction == "next" else "ArrowLeft"
        for page, path, press in (
            (b, "/api/admin/awards/navigate",
             lambda: b.locator(f'[data-action="award-nav"][data-nav-action="{direction}"]:visible').first.click()),
            (stage, "/api/stage/awards/navigate", lambda: show.spin(key, stage))
        ):
            cmd, reply = posted(page, path, press, 409)
            assert cmd["expectedAwardRevision"] == revision
            assert {"manual": "手動聲卡", "auto": "切換演出模式"}[target] in reply["error"]
            d = show.api()["director"]
            assert d["active"]["id"] == cue_id and d["progress"]["revision"] == revision
            assert d["pendingMode"] == target
            stats["blockedPages"].append(path)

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

    def blocked_draw(card, key, pending, cancel=False):
        show.note("A03 A13 pending mode change protects the current cue from a new draw", key=key)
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
            assert d["mode"] == "auto" and not d["failed"]
            assert d["pendingMode"] == pending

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
                "requestId": "races-draw-" + pending + "-" + card[-1]
            }, 409)
            assert not rejected["ok"] and rejected["code"] == "HANDOFF_PENDING", (key, rejected.get("code"))
            waiting(show.api())
            if cancel:
                _, returned = posted(b, CONTROL, lambda: show.spin("Shift+5", b))
                cancelled = returned["state"]
                unchanged(cancelled)
                assert not cancelled["drawBlocked"] and cancelled["director"]["active"]["id"] == cue
                assert not cancelled["director"]["pendingMode"]
        finally:
            media[0].continue_()
        done = show.wait_idle()
        assert done["mode"] == ("auto" if cancel else pending)
        assert not done["failed"] and not done["pendingMode"]
        wait_draw_controls(False)
        released = show.api()
        unchanged(released)
        assert not released["drawBlocked"] and not draw_posts, (key, draw_posts)
        events = show.get_log()[mark:]
        assert [e.get("cueId") for e in events if e.get("type") == "play"] == [cue]
        assert [e["event"] for e in events if e.get("event") and e.get("cueId") == cue
                and not e.get("retry")] == ["started", "ended"]
        stats["blockedDraws"].append(dict(
            key=key, pending=pending, sources=list(sources), code=rejected["code"],
            released="cancelled" if cancel else "completed"))

    draw_posts = []

    def observe_draw(request):
        if request.method == "POST" and urlsplit(request.url).path == "/api/draw":
            draw_posts.append(request.post_data_json.get("requestId"))

    show.ctx.on("request", observe_draw)
    try:
        wait_draw_controls(False)
        blocked_draw("Shift+W", "Shift+4", "manual", cancel=True)
        blocked_draw("Shift+H", "Shift+4", "manual")
    finally:
        show.ctx.remove_listener("request", observe_draw)
    show.change_mode("auto")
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

    show.note("A05 same-page resume, sound cards and mode changes cannot cross panic and restore")
    wait_projection(0)
    defer_key(stage)
    defer_key(b, "Shift+4", "set-mode")
    for source in (b, stage):
        defer_key(source, "Shift+W", "speak")
    posted(a, CONTROL, lambda: show.spin("Shift+X", a))
    show.wait_mc(lambda d: d["mute"] == "confirmed" and d["panicRevision"])
    posted(a, CONTROL, lambda: a.locator("#mc-restore").click())
    restarted = show.wait_mc(lambda d: d["stage"]["rigReady"] and d["panicRevision"] is None, 25)
    assert restarted["paused"]
    assert restarted["progress"]["revision"] != revision
    assert dict(restarted["progress"], revision=revision) == progress
    reject_resume(stage, revision, 0)
    old_mode, error = reject_key(b, "set-mode")
    assert "狀態已改變" in error and old_mode["mode"] == "manual"
    assert old_mode["expectedPlaybackRevision"] != restarted["playbackRevision"]
    revision = restarted["progress"]["revision"]
    assert show.api()["director"]["progress"] == restarted["progress"]
    stats["oldModeAfterRestoreRejected"] = True
    stats["staleSoundCards"] = []
    for source in (b, stage):
        card, result = posted(source, SPEAK, lambda: source.evaluate("window.deferredSpeech()"), 409)
        assert card["presetId"] == "welcome" and result["code"] == "STALE_SPEECH"
        assert card["expectedPlaybackRevision"] == old_mode["expectedPlaybackRevision"]
        stats["staleSoundCards"].append("console" if source == b else "stage")
    silent = show.api()["director"]
    assert silent["paused"] and not silent["queued"] and not silent["active"]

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
    _, waiting = posted(a, CONTROL, lambda: show.spin("Shift+4", a))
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
    stage.keyboard.down("Shift")
    try:
        stage.keyboard.press("Digit9")
    finally:
        stage.keyboard.up("Shift")
    b.locator('[data-direct="set-mode"][data-mode="audio"][aria-pressed="true"]').wait_for()
    _, duplicate = posted(b, CONTROL, lambda: show.spin("Shift+6", b))
    now = duplicate["state"]["director"]
    assert now["active"]["id"] == cue and not now["paused"] and not now["pendingMode"]
    media[0].continue_()
    show.until(lambda _: len(media) == 2, 9, "automatic continuation to second backup name")
    second = show.api()["director"]
    assert second["progress"]["next"] == 1 and second["progress"]["completedIndexes"] == [0]
    assert second["mode"] == "audio" and not second["paused"]
    for console in (a, b):
        console.wait_for_function("document.querySelector('#mc-step').textContent.includes('已完成 1 / 2')")
    _, queued = posted(a, CONTROL, lambda: show.spin("Shift+5", a))
    assert queued["state"]["director"]["pendingMode"] == "auto"
    block_page_changes(second["active"]["id"], "auto")
    media[1].continue_()
    back = show.wait_mc(lambda d: d["mode"] == "auto" and not d["active"] and not d["pendingMode"]
                        and d["progress"]["completedIndexes"] == [0, 1], 15, "return after both 3A names")
    assert back["progress"]["revision"] == revision and back["paused"]
    backup = show.get_log()[first_backup_event:]
    assert [e["cueId"] for e in backup if e.get("type") == "play"] == [cue, second["active"]["id"]]
    for name in (cue, second["active"]["id"]):
        assert [e["event"] for e in backup if e.get("event") and not e.get("retry")
                and e.get("cueId") == name] == ["started", "ended"]
    stats["backupNames"] = back["progress"]["completedIndexes"]

    show.note("A17 an older Shift+4 cannot select manual mode after a fallback choice")
    mark = len(show.get_log())
    devices = show.get_log("media")
    stats["staleModeBackups"] = []
    previous = "auto"
    for key, mode, sender in (("Shift+6", "audio", b), ("Shift+7", "video", stage), ("Shift+8", "human", b)):
        wait_projection(2, previous)
        for panel in (a, b):
            panel.locator(f'[data-direct="set-mode"][data-mode="{previous}"][aria-pressed="true"]').wait_for()
        before = show.api()["director"]
        assert not before["active"]
        defer_key(sender, "Shift+4", "set-mode")
        cmd, changed = posted(a, CONTROL, lambda: show.spin(key, a))
        assert cmd["mode"] == mode and cmd["expectedPlaybackRevision"] == before["playbackRevision"]
        stale, reason = reject_key(sender, "set-mode")
        now = show.api()["director"]
        assert stale["mode"] == "manual" and "播報狀態已改變" in reason
        assert stale["expectedPlaybackRevision"] == before["playbackRevision"] != now["playbackRevision"]
        assert changed["state"]["director"]["playbackRevision"] == now["playbackRevision"]
        assert now["mode"] == mode and not now["pendingMode"]
        assert not now["active"] and now["progress"] == back["progress"]
        stats["staleModeBackups"].append(mode)
        previous = mode
    assert show.get_log("media") == devices
    assert not any(e.get("type") == "play" for e in show.get_log()[mark:])

    show.note("A03 A15 an old name or resume request must not outlive a fallback round trip")
    a.locator('[data-direct="set-mode"][data-mode="human"][aria-pressed="true"]').wait_for()
    posted(a, CONTROL, lambda: show.spin("Shift+5", a))
    show.wait_mc(lambda d: d["mode"] == "auto" and d["stage"]["rigReady"], 25, "restored rig")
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
    fresh, _ = posted(a, CONTROL, lambda: show.spin("Shift+6", a))
    assert fresh["mode"] == "audio" and fresh["expectedPlaybackRevision"] == held["playbackRevision"]
    a.locator('[data-direct="set-mode"][data-mode="audio"][aria-pressed="true"]').wait_for()
    posted(a, CONTROL, lambda: show.spin("Shift+5", a))
    show.wait_mc(lambda d: d["mode"] == "auto" and d["stage"]["rigReady"], 25)
    stopped = show.wait_idle()
    assert stopped["mode"] == "auto" and stopped["paused"] and stopped["progress"] == progress
    stats["staleReadsAfterFallback"] = []
    for sender, action in ((b, "read-from"), (stage, "resume")):
        stale, reason = reject_key(sender, action)
        assert "播報狀態已改變" in reason
        assert stale["expectedPlaybackRevision"] == held["playbackRevision"] != stopped["playbackRevision"]
        assert stale["revision"] == revision and stale["expectedPosition"] == 0 and stale["expectedFailure"] is None
        now = show.api()["director"]
        assert now["paused"] and not now["active"] and now["progress"] == progress
        stats["staleReadsAfterFallback"].append(action)
    log = show.get_log()[mark:]
    assert not any(e.get("type") == "play" for e in log)
    a.locator('#mc-controls [data-direct="resume"]:enabled').wait_for()
    cmd, _ = posted(a, CONTROL, lambda: show.spin("Shift+R", a))
    assert cmd["expectedPlaybackRevision"] == stopped["playbackRevision"]
    show.wait_mc(lambda d: not d["active"] and d["progress"]["completedIndexes"] == [0], 12, "fresh name")
    names = [e for e in show.get_log()[mark:] if e.get("type") == "play"]
    assert len(names) == 1 and names[0]["name"]
    final = show.clean_exit()
    assert final["records"] == initial["records"] and final["round"] == initial["round"]
    assert final["nextRoundId"] == initial["nextRoundId"]
    stats["completed"] = back["progress"]["completedIndexes"]
    show.note("A03 A13 A15 both positions acknowledged exactly once", **stats)
