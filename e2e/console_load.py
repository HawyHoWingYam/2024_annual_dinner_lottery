"""A09 single and dual console measurements. Isolated synthetic fixture only."""
import argparse
from collections import Counter, defaultdict
import contextlib
from functools import lru_cache
import hashlib
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
from urllib.parse import urlsplit

from continuity import CONTROL, posted
from soak_metrics import dist, frames

ROOT = Path(__file__).resolve().parents[1]


WATCH = """stage => {
  const data = window.consoleLoad = {focus:[], controls:[], requests:[], frames:[], slow:[], tracing:[]};
  const note = event => data.focus.push({ms:Date.now(), event,
    focused:document.hasFocus(), hidden:document.hidden});
  note("begin");
  for (const event of ["blur", "focus"]) addEventListener(event, () => note(event));
  document.addEventListener("visibilitychange", () => note("visibility"));
  addEventListener("change", e => {
    if (e.target.id === "mc-emotion")
      data.controls.push({at:performance.timeOrigin+performance.now(), ms:Date.now(), emotion:e.target.value});
  }, true);
  const observer = new PerformanceObserver(list => {
    for (const r of list.getEntries()) {
      const path = new URL(r.name).pathname;
      if (path === "/api/state" || path === "/api/admin/avatar/control")
        data.requests.push({path, at:performance.timeOrigin+r.startTime,
          end:performance.timeOrigin+r.responseEnd, duration:r.duration});
    }
  });
  observer.observe({type:"resource"});
  for (const type of ["longtask", "long-animation-frame"]) {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) continue;
    data.tracing.push(type);
    new PerformanceObserver(entries => {
      for (const e of entries.getEntries()) {
        data.slow.push({type, at:performance.timeOrigin + e.startTime, duration:e.duration,
          blocking:e.blockingDuration, js:e.scripts?.reduce((s,t)=>s+t.duration,0),
          layout:e.styleAndLayoutStart ? e.startTime + e.duration - e.styleAndLayoutStart : null});
      }
    }).observe({type});
  }
  if (stage) requestAnimationFrame(function tick(t) {
    data.frames.push(performance.timeOrigin + t);
    requestAnimationFrame(tick);
  });
}"""


@lru_cache(maxsize=1)
def _console_show_class():
    from rehearsal import Show, start

    class ConsoleShow(Show):
        def open_stage(self):
            self.displays, self.window_ids = {}, {}
            if self.args.tabs:
                return super().open_stage()
            admin = self.page("admin", "/admin.html#aimc")
            admin.locator("#mc-controls").wait_for(state="visible")
            link = admin.locator("a.stage-link")
            assert link.get_attribute("href") == "/" and link.get_attribute("target") == "_blank"
            with self.ctx.expect_page(timeout=8000) as popup:
                link.click()
            stage = self.page("stage", "/", 1440, 810, opened=popup.value)
            assert stage.evaluate("window.opener === null && document.referrer === ''")
            assert len(self.ctx.pages) == 2
            return stage

        def page(self, name, path, width=1440, height=940, *, opened=None):
            # One test context preserves local routing, storage and startup probes.
            # Exercise the real projection link. Use a separate third window only
            # when adding the second operator, still in the same browser context.
            if name == "second" and not self.args.tabs:
                stage_session, ctx_id, _ = self.displays["stage"]
                with self.ctx.expect_page(timeout=8000) as created:
                    stage_session.send("Target.createTarget", dict(
                        url=self.url + path, browserContextId=ctx_id, newWindow=True, background=False))
                opened = created.value
            page = super().page(name, path, width, height, opened=opened)
            session = self.ctx.new_cdp_session(page)
            session.send("Emulation.setFocusEmulationEnabled", dict(enabled=False))
            info = session.send("Target.getTargetInfo")["targetInfo"]
            wid = session.send("Browser.getWindowForTarget", {"targetId": info["targetId"]})["windowId"]
            if self.args.tabs and self.window_ids:
                assert wid == self.window_ids["stage"]
            elif not self.args.tabs:
                assert wid not in self.window_ids.values(), "Projection and consoles must have independent windows"
            self.displays[name] = (session, info["browserContextId"], wid)
            self.window_ids[name] = wid
            return page

        def window_state(self, state):
            assert not self.args.tabs
            result = {}
            for name, (session, _, wid) in self.displays.items():
                if name == "stage":
                    continue
                session.send("Browser.setWindowBounds", dict(windowId=wid, bounds=dict(windowState=state)))
                result[name] = session.send("Browser.getWindowBounds", {"windowId": wid})["bounds"]["windowState"]
                assert result[name] == state
            return result

        def service(self, which, enabled):
            if which == "show" and enabled:
                assert self.show is None
                self.show = start(["node", "e2e/console_load_server.cjs", str(self.temp),
                                   str(self.args.dist.resolve()), str(self.port), str(self.studio_port),
                                   "stage" if self.args.stage_only else "studio"], ROOT, self.out / "show.log")
            else:
                assert which != "vc" or not enabled
                super().service(which, enabled)

    return ConsoleShow


def __getattr__(name):
    if name == "ConsoleShow":
        return _console_show_class()
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


def fixture(show):
    root = show.temp.resolve(strict=True)
    assert root.parent == Path(tempfile.gettempdir()).resolve() and root.name.startswith("mc-e2e-")
    assert urlsplit(show.url).hostname == "127.0.0.1"
    assert (root / "synthetic.only").read_text() == "isolated"
    cache = root / "data/audio_cache"
    assert (cache / ".synthetic-testing").read_text() == "synthetic"
    folder = cache / "packs/edge-console-tones"
    assert folder.resolve(strict=True) == folder
    manifest = json.loads((folder / "manifest.json").read_bytes())
    assert manifest["synthetic"] and manifest["channel"] == "edge"
    state = show.api()
    d = state["director"]
    assert d["voiceDisabled"] and d["offline"] and not d["rehearsal"]["enableDevices"]
    assert d["pack"]["edgeVersion"] == "console-tones" and d["pack"]["activeVersion"] == "synthetic-1"
    assert not state["records"] and state["datasetSummary"]["participants"] == 32
    files = {e["sha256"] + ".mp3" for e in manifest["entries"]}
    assert len(files) == 12
    for name in files:
        p = folder / "audio" / name
        assert p.resolve(strict=True) == p and hashlib.sha256(p.read_bytes()).hexdigest() == p.stem
    return cache, sorted("packs/edge-console-tones/audio/" + f for f in files)


@contextlib.contextmanager
def withheld(path, substitute=None):
    # The original is moved aside, never opened for writing. Refuse to
    # overwrite any unexpected file, including during error recovery.
    assert path.is_file() and path.resolve(strict=True) == path and path.stat().st_nlink == 1
    saved = path.with_name(path.name + ".isolated")
    assert not saved.exists() and not saved.is_symlink()
    fingerprint = hashlib.sha256(path.read_bytes()).digest()
    path.rename(saved)
    try:
        if substitute is not None:
            assert hashlib.sha256(substitute).digest() != fingerprint
            with path.open("xb") as stream:
                stream.write(substitute)
        yield
    finally:
        if substitute is not None and path.exists():
            assert not path.is_symlink() and path.read_bytes() == substitute
            path.unlink()
        assert not path.exists() and not path.is_symlink()
        assert hashlib.sha256(saved.read_bytes()).digest() == fingerprint
        saved.rename(path)


def panic(show, operator):
    operator.bring_to_front()
    with show.stage.expect_response(lambda r: "/api/avatar/audio/" in r.url) as sound:
        show.present("B1")
    response = sound.value
    assert response.status == 200
    show.wait_playing("name", next_index=0)
    show.stage.wait_for_function("measurements.levels.at(-1)?.audible===true")
    posted(operator, CONTROL, lambda: show.spin("Shift+X", operator))
    state = show.until(lambda s: not s["avatar"]["enabled"] and s["director"]["mute"] == "confirmed", 4, "mute")
    assert not state["director"]["active"] and state["director"]["live"] == "off"
    press = operator.evaluate("measurements.events.filter(e=>e.key==='KeyX').at(-1).ms")
    show.stage.wait_for_function("""t=>measurements.levels.at(-1)?.audible===false &&
        measurements.muted.some(e=>e.ms>=t && e.zero)""", arg=press)
    result = show.stage.evaluate("""t=>{
      const {events, levels, muted} = measurements;
      const stop=events.find(e=>e.panic && e.ms>=t);
      const ack=events.find(e=>e.event==="muted" && e.seq===stop.seq);
      const cut=muted.find(e=>e.ms>=t && e.zero);
      const active=levels.filter(e=>e.ms<t).at(-1);
      return {press:t, receive:stop.ms-t, ackSent:ack.ms-t, gain:cut.ms-t,
              observed:cut.zero-t, activeAtPress:!!active?.audible};
    }""", press)
    assert result["observed"] >= result["gain"] >= 0 and result["receive"] >= 0
    result["asset"] = urlsplit(response.url).path.removeprefix("/api/avatar/audio/")

    def restored_poll(response):
        if response.status != 200 or urlsplit(response.url).path != "/api/state":
            return False
        snapshot = response.json()
        return snapshot["avatar"]["enabled"] is True and snapshot["director"].get("panicked") is not True

    show.clean_exit()
    with show.stage.expect_response(restored_poll):
        restored = show.control("restore")["director"]
    assert restored["paused"] and not restored["active"] and restored["mode"] == "audio"
    # Give projection.sync() time to clear local panic even when Stage is backgrounded.
    show.stage.evaluate("() => new Promise(r => setTimeout(r, 25))")
    return result


def change_assets(show, cache, files, asset):
    assert asset in files
    # Test the real file watcher, then the independent use-time checksum.
    with withheld(cache / "packs/edge.json"):
        bad = show.until(lambda s: s["director"]["pack"]["error"] and
                         not s["director"]["pack"]["edgeVersion"], what="index unavailable")
        assert not bad["avatar"]["cacheCoverage"]["allReady"]
    show.until(lambda s: s["director"]["pack"]["edgeVersion"] == "console-tones"
               and s["avatar"]["cacheCoverage"]["allReady"], what="index restored")
    other = next(file for file in files if file != asset)
    with withheld(cache / asset, (cache / other).read_bytes()):
        state = show.present("B1")
        d = state["director"]
        assert d["paused"] and not d["active"] and d["failed"]["kind"] == "name"
        assert d["progress"]["next"] == d["progress"]["completed"] == 0
        assert d["pack"]["error"] and not state["avatar"]["cacheCoverage"]["allReady"]
    show.clean_exit()
    current = show.control("refresh-pack")
    assert current["avatar"]["cacheCoverage"]["allReady"] and not current["director"]["active"]
    assert not current["director"]["pack"]["error"]
    show.present("B1")
    show.wait_playing("name", next_index=0)
    done = show.wait_mc(lambda d: not d["active"] and d["progress"]["completed"] == 1)
    assert done["progress"]["next"] == 1 and not done["failed"]
    show.clean_exit()
    return dict(missingPointer=bad["director"]["pack"]["error"], changedAudio=d["pack"]["error"],
                restored=True, completed=1)


FOCUS = """() => {
  const active = document.activeElement;
  const events = window.consoleLoad.focus;
  return {focused:document.hasFocus(), hidden:document.hidden,
    active:active?.id || active?.tagName || "", seen:events.length,
    focusCount:events.filter(e=>e.event==="focus").length,
    blurCount:events.filter(e=>e.event==="blur").length};
}"""


def snapshot_focus(show, target):
    # Observe actual activation after bring_to_front. Neither focus() nor
    # a keyboard event sent to a specific page can prove a window changed.
    pages = show.pages
    for retry in range(4):
        snapshot = {name:p.evaluate(FOCUS) for name,p in pages.items()}
        ready = [k for k,v in snapshot.items() if v["focused"]] == [target]
        if ready and not snapshot[target]["hidden"]:
            break
        if retry < 3:
            pages[target].wait_for_timeout(40)
    return snapshot


def focus_checks(attempts, consoles):
    verified, failures = [], []
    names = {"stage", "admin"} | ({"second"} if consoles == 2 else set())
    for index, item in enumerate(attempts, 1):
        operator = "admin" if item["operator"] == 1 else "second"
        before, after = item["before"], item["after"]
        problems = []
        if set(before) != names or set(after) != names or operator not in names:
            problems.append("incomplete page observations")
        else:
            for sample, wanted in ((before,"stage"), (after,operator)):
                if {k for k,v in sample.items() if v["focused"]} != {wanted} or sample[wanted]["hidden"]:
                    problems.append(wanted+" not exclusively focused and visible")
            if after["stage"]["blurCount"] <= before["stage"]["blurCount"]:
                problems.append("no projection blur")
            if after[operator]["focusCount"] <= before[operator]["focusCount"]:
                problems.append("no console focus")
        if problems:
            failures.append(dict(attempt=index, page=operator, reasons=problems))
        else:
            verified.append(index)
    return {"focusAttempts":len(attempts), "focusVerified":len(verified), "unconfirmed":failures}


def compare(show, windows, cache, files):
    stage = show.stage
    consoles = [show.admin]
    for name, page in show.pages.items():
        page.evaluate(WATCH, name == "stage")

    @contextlib.contextmanager
    def phase(name):
        show.note("A09 " + name, consoles=len(consoles))
        window = dict(phase=name, consoles=len(consoles), start=stage.evaluate("Date.now()"))
        window["state"] = {n: p.evaluate("[document.hasFocus(), document.hidden]") for n,p in show.pages.items()}
        windows.append(window)
        try:
            yield window
        finally:
            window["end"] = stage.evaluate("Date.now()")

    for count in (1, 2):
        if count == 2:
            # A preview would add another renderer only to the dual condition.
            second = show.page("second", "/admin.html#aimc")
            second.locator("#mc-controls").wait_for(state="visible")
            second.evaluate(WATCH, False)
            consoles.append(second)
        show.control("set-mode", mode="auto")
        show.present("A1", displayOnly=True)
        stage.wait_for_function("document.querySelectorAll('#awardGrid .winner-card').length===10")
        if not show.args.stage_only:
            show.wait_mc(lambda d: d["stage"]["rigReady"], 25, "renderer ready")
        stage.bring_to_front()
        stage.wait_for_timeout(1300)
        with phase("poll"):
            stage.wait_for_timeout(6200)
        if not show.args.tabs:
            try:
                minimized = show.window_state("minimized")
                stage.bring_to_front()
                stage.wait_for_timeout(750)
                with phase("minimized") as sample:
                    sample["consoleBounds"] = minimized
                    stage.wait_for_timeout(6200)
            finally:
                show.window_state("normal")
        for switch in (False, True):
            consoles[0].bring_to_front()
            with phase("switch" if switch else "fixed") as sample:
                sample["switches"] = []
                for i in range(12):
                    number = i % count if switch else 0
                    operator = consoles[number]
                    if switch:
                        stage.bring_to_front()
                        stage.wait_for_timeout(160)
                        target = "admin" if number == 0 else "second"
                        before = snapshot_focus(show, "stage")
                        operator.bring_to_front()
                        sample["switches"].append(dict(operator=number + 1, before=before,
                                                       after=snapshot_focus(show, target)))
                    emotion = "neutral" if i % 2 else "happy"
                    body, reply = posted(operator, CONTROL, lambda: operator.select_option("#mc-emotion", emotion))
                    d = reply["state"]["director"]
                    selected_emotion = (d["pendingRole"] or d).get("emotion", d["emotion"])
                    assert body["action"] in ("set-emotion", "set-preset") and body["emotion"] == emotion
                    assert selected_emotion == emotion
                    assert d["progress"]["displayOnly"]
                    stage.wait_for_timeout(390 if switch else 550)
        show.clean_exit()
        show.control("set-mode", mode="audio")
        with phase("panic") as sample:
            sample["stops"] = []
            for i in range(6):
                sample["stops"].append(panic(show, consoles[i % count]))
            assets = {s["asset"] for s in sample["stops"]}
            assert len(assets) == 1 and assets.issubset(files)
        with phase("assets") as sample:
            sample["asset"] = next(iter(assets))
            sample["assetChecks"] = change_assets(show, cache, files, sample["asset"])

    assert not show.get_log("media") and not show.api()["records"]
    stage.wait_for_timeout(500)


def io_summary(window, server, files):
    ops = [e for e in server["operations"] if window["start"] <= e["at"] < window["end"]]
    reads = [e for e in ops if e["name"] == "readFileSync"]
    audio = [e for e in reads if e["file"].endswith((".mp3", ".wav"))]
    per_request = defaultdict(list)
    for e in audio:
        per_request[e["request"]].append(e["file"])
    permitted = window.get("asset") or (window.get("stops") or [{}])[0].get("asset")
    matched = 0
    for req, paths in per_request.items():
        if req is not None and server["requests"][req]["route"] == "/api/admin/awards/present":
            matched += int(paths == [permitted])
    return dict(syncAudioReads=len(audio), expectedSingleClipReads=matched,
                otherSyncAudioReads=len(audio) - matched,
                uniqueAudioFiles=len({e["file"] for e in audio}),
                fullEdgeReadsInRequest=sum(set(files).issubset(paths) for req, paths in per_request.items()
                                           if req is not None),
                fullEdgeSetInWindow=set(files).issubset(e["file"] for e in audio),
                syncAudioBytes=sum(e.get("bytes", 0) for e in audio),
                metadataReads=len(reads) - len(audio), syncReadMs=dist(e["ms"] for e in reads),
                calls=dict(Counter(e["name"] for e in ops)))


def summarize(raw):
    summary, review = [], []
    for w in raw["windows"]:
        start_ms, end_ms = w["start"], w["end"]
        label = str(w["consoles"]) + "/" + w["phase"]
        pages = ["stage", "admin"] + (["second"] if w["consoles"] == 2 else [])
        ticks = [t for t in raw["pages"]["stage"]["frames"] if start_ms <= t < end_ms]
        fps = frames([{"frames": [b-a for a, b in zip(ticks, ticks[1:])]}])
        fps["wallFps"] = round(1000 * len(ticks) / max(1, end_ms - start_ms), 2)
        fps["firstMs"] = round(ticks[0] - start_ms, 2) if ticks else None
        fps["tailMs"] = round(end_ms - ticks[-1], 2) if ticks else None
        if not fps["n"] or fps["p95"] > 20 or fps["over100ms"] or max(fps["firstMs"], fps["tailMs"]) > 100:
            review.append(label + " check frames or sampling gaps")
        io = io_summary(w, raw["server"], raw["files"])
        if io["otherSyncAudioReads"] or io["fullEdgeSetInWindow"]:
            review.append(label + " inspect synchronous audio reads")
        row = dict(consoles=w["consoles"], phase=w["phase"], durationMs=end_ms-start_ms,
                   stage=fps, io=io, stateResponseMs={}, focus={}, state=w["state"])
        row["longFrames"] = {}
        for key in pages:
            row["longFrames"][key] = {kind: dist(e["duration"] for e in raw["pages"][key]["slow"]
                           if e["type"] == kind and start_ms <= e["at"] < end_ms)
                           for kind in raw["pages"][key]["tracing"]}
        if w["phase"] == "minimized":
            row["consoleBounds"] = w["consoleBounds"]
        summary.append(row)
        responses, http, changes = [], [], []
        for page in pages:
            data = raw["pages"][page]
            req = [r for r in data["requests"] if start_ms <= r["at"] < end_ms]
            state = dist(r["duration"] for r in req if r["path"] == "/api/state")
            row["stateResponseMs"][page] = state
            if not state["n"] and w["phase"] == "poll":
                review.append(label + " no observed state request from " + page)
            row["focus"][page] = dict(Counter(f["event"] for f in data["focus"] if start_ms <= f["ms"] < end_ms))
            if w["phase"] not in ("fixed", "switch") or page == "stage":
                continue
            actions = [c for c in data["controls"] if start_ms <= c["at"] < end_ms]
            requests = [r for r in req if r["path"] == CONTROL]
            changes.extend(c["ms"] for c in actions)
            if len(actions) != len(requests):
                review.append(label + " control/request mismatch on " + page)
                continue
            for c, response in zip(actions, requests):
                if response["at"] < c["at"] - 1 or response["end"] < c["at"]:
                    continue
                http.append(response["duration"])
                responses.append(response["end"] - c["at"])
        if w["phase"] in ("fixed", "switch"):
            configs = [ms for ms in raw["configs"] if start_ms <= ms < end_ms]
            received = []
            if len(configs) == len(changes):
                received = [ms - t for t, ms in zip(sorted(changes), configs) if ms >= t]
            row.update(changeToResponseMs=dist(responses), controlHttpMs=dist(http),
                       changeToStageConfigMs=dist(received))
            if len(responses) != 12 or len(received) != 12:
                review.append(label + " incomplete control timing")
            if w["phase"] == "switch":
                row["observedStageFocusLosses"] = sum(
                    t["before"]["stage"]["focused"] and not t["after"]["stage"]["focused"]
                    for t in w["switches"])
                row.update(focus_checks(w["switches"], w["consoles"]))
                if row["focusVerified"] != 12 or row["focusAttempts"] != 12:
                    review.append(f"{label} confirmed {row['focusVerified']}/12 focus changes")
        if w["phase"] == "panic":
            stops = w["stops"]
            row["panicMs"] = {key: dist(s[key] for s in stops) for key in ("receive", "gain", "ackSent", "observed")}
            row["activeAtPress"] = sum(s["activeAtPress"] for s in stops)
            if row["activeAtPress"] != len(stops):
                review.append(label + " confirm that each press coincided with sound")
        if w["phase"] == "assets":
            row["assetChecks"] = w["assetChecks"]
    return dict(rows=summary, review=review)


def collect(show, windows, files):
    raw = dict(files=files, windows=windows, pages={}, browser=show.browser.version,
               withStudio=not show.args.stage_only, server=show.api("/_console-load"),
               layout="tabs" if show.args.tabs else "windows", windowsByPage=show.window_ids,
               headed=show.args.headed)
    for name, page in show.pages.items():
        raw["pages"][name] = page.evaluate("window.consoleLoad")
    raw["configs"] = [e["ms"] for e in show.get_log() if e.get("type") == "config"]
    with (show.out / "console-load.json").open("x", encoding="utf-8") as stream:
        json.dump(raw, stream, ensure_ascii=False)
    return raw


def main():
    from playwright.sync_api import sync_playwright

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--dist", type=Path, default=ROOT / "artifacts/e2e-static")
    parser.add_argument("--studio", type=Path, default=ROOT.parent / "langcore-live2d-studio")
    parser.add_argument("--stage-only", action="store_true")
    parser.add_argument("--headed", action="store_true", help="Open visible rehearsal windows on a dedicated display")
    parser.add_argument("--tabs", action="store_true", help="Compare only within one tabbed browser window")
    parser.add_argument("--gpu", choices=["default", "d3d11", "software"], default="default")
    args = parser.parse_args()
    if (not __debug__ or (ROOT / "artifacts").resolve() not in args.out.resolve().parents
            or args.out.resolve() != args.out.absolute()):
        raise ValueError("Use a new folder under artifacts with checks enabled")
    if not (args.dist / "mc-voice-worklet.js").is_file():
        raise ValueError("Pass the built projection and console directory using --dist")
    args.out.mkdir(exist_ok=False)
    options = SimpleNamespace(**vars(args), suite="console-load", normal=True, mic_wav=None, inference="cpu")
    with tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp, sync_playwright() as pw:
        show = _console_show_class()(options, temp)
        ok, windows, files = False, [], []
        try:
            show.launch(pw, with_rig=not args.stage_only, voice=False)
            cache, files = fixture(show)
            compare(show, windows, cache, files)
            raw = collect(show, windows, files)
            result = summarize(raw)
            show.measurements["consoleLoad"] = dict(**result, withStudio=raw["withStudio"], browser=raw["browser"])
            show.measurements["consoleLoad"].update(layout=raw["layout"], windowsByPage=raw["windowsByPage"],
                                                    headed=raw["headed"])
            assert len(result["rows"]) == (10 if args.tabs else 12)
            for row in result["rows"]:
                if row["phase"] in ("panic", "assets"):
                    # A blind probe must not be mistaken for evidence of zero I/O.
                    assert row["io"]["syncAudioReads"] >= (6 if row["phase"] == "panic" else 2), row["io"]
            assert not show.errors, show.errors[:3]
            show.note("A09 measurement complete", review=result["review"])
            ok = True
        finally:
            try:
                if windows and not (show.out / "console-load.json").exists():
                    with contextlib.suppress(Exception):
                        collect(show, windows, files)
                show.report(ok)
                if hasattr(show, "browser"):
                    show.browser.close()
            finally:
                show.close()


if __name__ == "__main__":
    main()
