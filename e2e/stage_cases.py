"""Additional synthetic Playwright exercises for the production projection."""
import contextlib
import json
import math
import statistics
import time
from urllib.parse import urlsplit


# Device-independent video with its own test tone. The tone routes only to
# MediaRecorder. The entire browser is launched muted and no media is retained.
WEBM = """async () => {
  const canvas = document.createElement("canvas");
  canvas.width = 640; canvas.height = 360;
  const c = canvas.getContext('2d');
  const bus = new AudioContext();
  const stream = canvas.captureStream(25);
  const dest = bus.createMediaStreamDestination();
  const tone = bus.createOscillator(), attenuate = bus.createGain();
  tone.frequency.value=250; attenuate.gain.value=.015;
  tone.connect(attenuate).connect(dest); tone.start();
  stream.addTrack(dest.stream.getAudioTracks()[0]);
  const mimeType = 'video/webm';
  const recorder = new MediaRecorder(stream, {mimeType, videoBitsPerSecond:420000});
  const chunks=[];
  const end = new Promise((ok, fail) => {
    recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    recorder.onstop = ok;
    recorder.onerror = () => fail(Error('WebM recording failed'));
  });
  try {
    recorder.start();
    for (let i=0; i<65; ++i) {
      c.fillStyle='#143a35'; c.fillRect(0,0,640,360);
      c.font='bold 44px sans-serif'; c.fillStyle='#fff8ed'; c.textAlign='center';
      c.fillText('頒獎影片',320,174);
      c.font='22px sans-serif'; c.fillText('綵排  /  '+String(i).padStart(2,'0'),320,222);
      c.fillStyle='#e5ac56'; c.fillRect(0,340,640*i/64,20);
      await new Promise(r=>setTimeout(r,40));
    }
    recorder.stop(); await end;
  } finally {
    stream.getTracks().forEach(t=>t.stop());
    await bus.close();
  }
  const file = new Blob(chunks,{type:'video/webm'});
  const response = await fetch('/api/admin/videos/upload', {
    method:'POST',headers:{'X-File-Name':'demo.webm','Content-Type':'application/octet-stream'},body:file
  });
  const data=await response.json();
  return {status:response.status,bytes:file.size,ok:data.ok,error:data.error};
}"""

GEOMETRY = """sel => {
  const rect = el => {
    const {x,y,right,bottom} = el.getBoundingClientRect();
    return [x,y,right,bottom].map(n=>Math.round(n*10)/10);
  };
  const el = s=> document.querySelector(s);
  const visible = x=>!!x && !x.hidden && getComputedStyle(x).visibility!=='hidden' && x.getBoundingClientRect().width>0;
  const cards = Array.from(document.querySelectorAll(sel+' .winner-card'));
  const media = ['#avatarStageSlot','#avatarSpeechPill','#videoStage.is-corner #videoFrame'].map(el).filter(visible);
  const labels = cards.flatMap(c=>Array.from(c.querySelectorAll('.winner-name,.winner-dept,.winner-prize-box')));
  const names = labels.map(x=>{
    const row = {box:rect(x),parent:rect(x.closest('.winner-card')),
      px:parseFloat(getComputedStyle(x).fontSize),overflow:x.scrollWidth-x.clientWidth};
    const rice = x.closest('.winner-ball');
    if (!rice) return row;
    // Check the rendered lines inside the sloped 120 x 104 SVG, not only
    // the enclosing rectangular card. Retain dimensions, never names.
    const b = rice.getBoundingClientRect(), box = x.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(x);
    const spans = Array.from(range.getClientRects()).filter(r=>r.width);
    const top = (box.top-b.top)*104/b.height, bottom = (box.bottom-b.top)*104/b.height;
    const radius = Math.max(...spans.map(r=>Math.max(b.left+b.width/2-r.left, r.right-b.left-b.width/2)))*120/b.width;
    // Conservative inner boundary of the diagonal and rounded bottom corners.
    row.clearance = Math.min(top-40, 92-bottom, Math.min(.56*top+5, 41)-radius);
    row.kind = x.classList.contains('winner-name') ? 'name' : 'dept';
    if (row.kind==='name' && /^[一-鿿]{2}$/.test(x.textContent))
      row.shortNameTarget = Math.min(160, rice.offsetWidth*.165);
    if (row.kind==='dept' && /^[一-鿿]{14}$/.test(x.textContent)) {
      const lines = new Map();
      for (let i=0; i<x.textContent.length; i++) {
        range.setStart(x.firstChild, i);
        range.setEnd(x.firstChild, i+1);
        const y = Math.round(range.getBoundingClientRect().top);
        lines.set(y,(lines.get(y)||0)+1);
      }
      row.lineLengths = [...lines.values()];
    }
    return row;
  });
  return {cards:cards.map(rect),labels:names,media:media.map(rect),viewport:[innerWidth,innerHeight],
    subtitle:visible(el('#avatarSpeechPill')) ? parseFloat(getComputedStyle(el('#avatarSpeechPill')).fontSize) : null};
}"""


def dist(numbers):
    values = sorted(numbers)
    return {"n": len(values), "p50": round(statistics.median(values), 2),
            "p95": round(values[math.ceil(len(values) * .95) - 1], 2),
            "max": round(values[-1], 2)} if values else {"n": 0}


def overlap(a, b, tol=1):
    return min(a[2], b[2]) - max(a[0], b[0]) > tol and min(a[3], b[3]) - max(a[1], b[1]) > tol


class StageCases:
    def geometry(self, count, selector="#awardGrid", label=""):
        g = self.stage.evaluate(GEOMETRY, selector)
        w, h = g["viewport"]
        assert len(g["cards"]) == count, (label, g)
        for i, card in enumerate(g["cards"]):
            assert -1 <= card[0] < card[2] <= w+1 and -1 <= card[1] < card[3] <= h+1, (label, g)
            assert not any(overlap(card, m) for m in g["media"]), (label, card, g["media"])
            assert not any(overlap(card, b) for b in g["cards"][i+1:]), (label, card)
        for info in g["labels"]:
            x, y, r, b = info["box"]
            a, top, end, bottom = info["parent"]
            assert x >= a-1 and r <= end+1 and y >= top-1 and b <= bottom+1, (label, info)
            assert info["overflow"] <= 1, (label, info)
            if "clearance" in info:
                assert info["clearance"] >= 0, (label, info)
            if "shortNameTarget" in info:
                assert info["px"] >= info["shortNameTarget"] - .2, (label, info)
            if "lineLengths" in info:
                assert info["lineLengths"] == [7, 7], (label, info)
        assert not g["subtitle"] or g["subtitle"] >= 14, g["subtitle"]
        self.measurements.setdefault("layouts", []).append(dict(label=label, n=count, resolution=[w,h],
            name_px=round(min(row["px"] for row in g["labels"] if row.get("kind")=="name"), 1),
            rice_clearance=round(min(row["clearance"] for row in g["labels"] if "clearance" in row), 2),
            long_department=[row["lineLengths"] for row in g["labels"] if "lineLengths" in row],
            min_font=round(min(row["px"] for row in g["labels"]), 1), subtitle=g["subtitle"], obstacles=g["media"]))
        return g

    def prepare_video(self):
        if getattr(self, "video_ready", False):
            return
        self.note("A23 creating a temporary WebM with audio")
        self.stage.bring_to_front()
        result = self.stage.evaluate(WEBM)
        assert result["ok"] and result["bytes"] > 1000, result
        self.video_ready = True
        self.stage.wait_for_timeout(300)

    def video(self, action, **kwargs):
        return self.api("/admin/videos/control", {"action":action, **kwargs})["state"]

    def wait_video(self, playing=True):
        self.stage.wait_for_function("""play=>{
           const v=document.querySelector('#stageVideo');
           return v && !v.error && v.readyState>=2 && v.paused!==play && (!play || v.currentTime>0);
        }""", arg=playing, timeout=9000)

    def corner(self, corner, size="md"):
        self.video("config", mode="corner", corner=corner, cornerSize=size, loop=True)
        self.stage.wait_for_function("""([corner,size])=>{
           const el=document.querySelector('#videoStage.is-corner #videoFrame');
           return el && el.dataset.corner===corner && el.dataset.size===size;
        }""", arg=[corner,size])
        self.stage.wait_for_timeout(620 if self.args.normal else 200)

    def awards_still(self, section, n):
        data = self.present(section, displayOnly=True)
        assert not data["director"]["active"] and data["director"]["paused"]
        self.stage.wait_for_function("n=>document.querySelectorAll('#awardGrid .winner-card').length===n", arg=n)
        self.stage.wait_for_timeout(1160 if self.args.normal else 650)
        return data

    def video_case(self):
        self.prepare_video()
        self.note("A17 A23 missing link, follow preset, display-only and hot video controls")
        self.control("set-mode", mode="video")
        self.control("set-award-presenter", presenterMode="video")
        for sec in ("B1", "B2"):
            warning = self.api("/admin/awards/present", {"sectionId":sec, "skipCover":True}, 400)
            assert warning["error"] and self.api()["stageMode"] == "lottery"
        only = self.present(playLinkedVideo=False)
        assert not only["videos"]["active"]["active"] and only["director"]["paused"]
        other = self.api("/admin/awards/navigate", {"action":"next",
                  "expectedAwardRevision":only["director"]["progress"]["revision"]})["state"]
        assert other["awards"]["active"]["page"] == 1 and other["director"]["paused"]
        self.api("/admin/awards/navigate", {"action":"prev",
                  "expectedAwardRevision":only["director"]["progress"]["revision"]}, 409)
        self.clean_exit()
        self.video("config", loop=True, muted=False, volume=.18)
        original = self.present()
        assert original["videos"]["active"]["active"] and original["director"]["paused"]
        self.wait_video()
        self.preview.wait_for_function("document.querySelector('#stageVideo').muted")
        self.video("pause")
        self.wait_video(False)
        self.video("seek", seekTargetSec=.6)
        self.stage.wait_for_function("Math.abs(document.querySelector('#stageVideo').currentTime-.6)<.12")
        self.video("play")
        self.wait_video()
        self.award_video_panic_race()
        self.video("config", mode="fullscreen", loop=True)
        self.stage.wait_for_function("document.querySelector('#videoStage.is-fullscreen')")
        self.stage.wait_for_timeout(650)
        self.stage.wait_for_function("!document.querySelector('#stageVideo').muted")
        self.local_video_panic_race()
        self.spin("Shift+X", self.assistant)
        self.wait_mc(lambda d: d["mute"] == "confirmed")
        self.wait_video(False)
        assert self.stage.locator("#stageVideo").evaluate("v => v.muted")
        self.shot("fullscreen-emergency")
        self.control("restore")
        self.control("set-mode", mode="video")
        assert self.api()["videos"]["active"]["status"] == "paused"
        self.wait_video(False)
        self.video("play")
        self.wait_video()
        self.note("A23 four corners, small/medium/large, 1/2/5/10 names")
        cases = [("A1",10),("B1",1),("B2",2),("B5",5)]
        corners = ["bottom-right", "top-right", "top-left", "bottom-left"]
        for j, (sec, n) in enumerate(cases):
            self.awards_still(sec,n)
            for i,corner in enumerate(corners):
                size = ["md","lg","sm"][(i+j)%3]
                self.corner(corner, size)
                self.geometry(n, label=f"{corner}-{size}-{n}")
                if (i+j)%4==0:
                    self.shot(f"video-{n}-{corner}")
            assert self.api()["director"]["active"] is None
            assert self.api()["videos"]["active"]["active"]
        self.stage.set_viewport_size({"width":1024,"height":768})
        self.awards_still("A1",10)
        self.corner("top-right", "lg")
        self.geometry(10, label="4:3 large corner")
        self.shot("video-standard")
        self.stage.set_viewport_size({"width":1920,"height":1080})
        self.corner("bottom-left", "sm")
        self.geometry(10, label="full HD small corner")
        self.shot("video-full-hd")
        self.stage.set_viewport_size({"width":1440,"height":810})
        self.video("config", loop=False, endBehavior="auto-hide")
        self.until(lambda s: not s["videos"]["active"]["active"], timeout=9, what="end of movie")
        assert self.api()["director"]["paused"]
        assert self.api()["awards"]["active"]["page"] == 0
        self.clean_exit()
        self.control("set-award-presenter", presenterMode="aimc")
        self.control("set-mode", mode="human")
        assert not self.get_log("media")
        self.note("A23 playback and 18 layouts verified")
        self.video_unlock_case()

    def award_video_panic_race(self):
        self.video("config", mode="corner")
        self.stage.wait_for_function("videoStage.classList.contains('is-corner') && !stageVideo.muted")
        # Deliver the pre-panic award reply before any fresh stage poll can correct it.
        replies = []
        self.stage.evaluate("""() => {
          const fetch = window.fetch;
          window.__awardNavSettled = window.__awardNavApplied = false;
          const gate = new Promise(resolve => {
            window.resumePolls = () => { window.fetch = fetch; resolve(); };
          });
          window.fetch = async (url, opts) => {
            if (url === '/api/state?view=stage') await gate;
            if (url !== '/api/stage/awards/navigate') return fetch(url, opts);
            const settled = () => {
              window.__awardNavSettled = true;
              queueMicrotask(() => requestAnimationFrame(() => { window.__awardNavApplied = true; }));
            };
            const response = await fetch(url, opts).catch(error => {
              settled();
              throw error;
            });
            const json = response.json.bind(response);
            response.json = async () => {
              try { return await json(); }
              finally { settled(); }
            };
            return response;
          };
        }""")
        self.stage.route("**/api/stage/awards/navigate",
                         lambda route: replies.append((route, route.fetch())), times=1)
        self.spin("ArrowRight")
        self.until(lambda _: replies, what="delayed award navigation")
        route, response = replies[0]
        stale = response.json()["state"]
        assert stale["avatar"]["enabled"] and stale["video"]["status"] == "playing"
        self.spin("Shift+X", self.assistant)
        self.wait_mc(lambda d: d["mute"] == "confirmed")
        route.fulfill(response=response)
        try:
            self.stage.wait_for_function("window.__awardNavApplied === true")
            assert self.stage.evaluate("stageVideo.paused && stageVideo.muted")
        finally:
            self.stage.evaluate("resumePolls()")
        self.control("restore")
        self.video("play")
        self.wait_video()
        self.note("Stale award response after Admin panic kept video silent")

    def local_video_panic_race(self):
        # Hold the local POST while a fresh poll returns the still-playing deck.
        held = []
        self.stage.route("**/api/admin/avatar/control", lambda route: held.append(route), times=1)
        hidden = """() => {
            const slot = document.querySelector('#avatarStageSlot');
            const pill = document.querySelector('#avatarSpeechPill');
            return slot.classList.contains('is-hidden') && slot.dataset.slot === 'hidden' &&
                slot.getAttribute('aria-hidden') === 'true' && pill.hidden && pill.textContent === '';
        }"""
        # Offline Stage starts without Studio, so give panic an active layer to clear.
        self.stage.evaluate("""() => {
            const slot = document.querySelector('#avatarStageSlot');
            const pill = document.querySelector('#avatarSpeechPill');
            slot.classList.remove('is-hidden');
            slot.dataset.slot = 'standby';
            slot.setAttribute('aria-hidden', 'false');
            pill.hidden = false;
            pill.textContent = '離線測試字幕';
        }""")
        self.spin("Shift+X")
        self.until(lambda _: held, what="local panic POST")
        self.wait_video(False)
        assert self.stage.evaluate(hidden)
        self.stage.evaluate("""() => {
          const fetch = window.fetch;
          window.__restoreStageFetch = () => { window.fetch = fetch; delete window.__restoreStageFetch; };
          window.__stagePollAppliedSeq = 0;
          window.fetch = async (url, opts) => {
            const response = await fetch(url, opts);
            const u = new URL(response.url);
            if (u.pathname === '/api/state' && u.searchParams.get('view') === 'stage') {
              const json = response.json.bind(response);
              response.json = async () => {
                const body = await json();
                requestAnimationFrame(() => {
                  if (body.showSeq >= window.__stagePollAppliedSeq) {
                    window.__stagePollAppliedSeq = body.showSeq;
                    window.__stagePollApplied = {showSeq:body.showSeq, volume:body.video?.volume};
                  }
                });
                return body;
              };
            }
            return response;
          };
        }""")
        try:
            for failed in (False, True):
                if failed:
                    held[0].fulfill(status=503, json={"ok": False})
                target_volume = .19 if failed else .20
                prev_seq = self.api()["showSeq"]

                def matches(response):
                    url = urlsplit(response.url)
                    if url.path != "/api/state" or "view=stage" not in url.query.split("&") or not response.ok:
                        return False
                    try:
                        body = response.json()
                        return (body.get("showSeq", -1) > prev_seq and
                                abs((body.get("video") or {}).get("volume", -1) - target_volume) < 1e-6)
                    except Exception:
                        return False

                with self.stage.expect_response(matches) as poll:
                    updated = self.video("config", volume=target_volume)
                stale = poll.value.json()
                assert stale["showSeq"] >= updated["showSeq"]
                assert stale["avatar"]["enabled"] and stale["video"]["status"] == "playing"
                self.stage.wait_for_function("seq => (window.__stagePollAppliedSeq || 0) >= seq",
                                             arg=stale["showSeq"])
                assert self.stage.locator("#stageVideo").evaluate("v => v.paused && v.muted")
                assert self.stage.evaluate(hidden)
        finally:
            self.stage.evaluate("window.__restoreStageFetch()")
        self.note("Enabled polls during and after a failed local panic stayed silent")

    def shift_panic_muted(self):
        self.stage.locator("#stageUnlockBtn").wait_for(state="visible")
        self.until(lambda s: s["videos"]["telemetry"]["status"] == "autoplay-muted", what="muted fallback")
        self.stage.evaluate("""() => {
          window.__unmutedDuringShiftPanic = !stageVideo.muted;
          window.__watchMute = () => {
            if (!stageVideo.muted) window.__unmutedDuringShiftPanic = true;
          };
          stageVideo.addEventListener("volumechange", window.__watchMute);
        }""")
        try:
            self.stage.keyboard.down("Shift")
            try:
                self.stage.wait_for_timeout(120)
                assert self.stage.evaluate("stageVideo.muted && !stageUnlockBtn.hidden && !window.__unmutedDuringShiftPanic")
                assert self.api()["videos"]["telemetry"]["status"] == "autoplay-muted"
                self.stage.keyboard.press("KeyX")
            finally:
                self.stage.keyboard.up("Shift")
            self.until(lambda s: not s["avatar"]["enabled"] and s["director"]["mute"] == "confirmed",
                       4, "Shift+X panic while autoplay-muted")
            self.wait_video(False)
            assert self.stage.evaluate("stageVideo.muted && !window.__unmutedDuringShiftPanic")
        finally:
            self.stage.evaluate("""() => {
              stageVideo.removeEventListener("volumechange", window.__watchMute);
              delete window.__watchMute;
            }""")

    def video_unlock_case(self):
        self.stage.goto("about:blank")
        self.wait_mc(lambda d: not d["stage"]["connected"])
        self.stage = self.open_stage()
        self.stage.wait_for_function("document.documentElement.dataset.stagePrimary==='true'")
        # Force the browser denial deterministically. An initial muted attempt is a failure.
        self.stage.evaluate("""() => {
          window.playAttempts = [];
          const video = document.querySelector('#stageVideo');
          const play = video.play.bind(video);
          video.play = () => {
            playAttempts.push(video.muted);
            if (playAttempts.length === 1 && !video.muted)
              return Promise.reject(new DOMException('Test autoplay denial', 'NotAllowedError'));
            return play();
          };
        }""")
        self.video("load-play", filename="demo.webm", mode="fullscreen", muted=False, loop=True)
        self.wait_video()
        assert self.stage.evaluate("playAttempts[0] === false && playAttempts[1] === true")

        self.shift_panic_muted()
        self.control("restore")
        self.stage.evaluate("window.playAttempts = []")
        self.video("load-play", filename="demo.webm", mode="fullscreen", muted=False, loop=True)
        self.wait_video()
        assert self.stage.evaluate("playAttempts[0] === false && playAttempts[1] === true")

        def check_unlock():
            self.stage.locator("#stageUnlockBtn").wait_for(state="visible")
            self.until(lambda s: s["videos"]["telemetry"]["status"] == "autoplay-muted"
                       and s["videos"]["telemetry"]["autoplayMuted"], what="Admin unlock banner")
            banner = self.admin.get_by_text("大螢幕尚未解鎖聲音")
            banner.wait_for(state="visible")
            self.stage.evaluate("window.dispatchEvent(new KeyboardEvent('keydown',{key:'a'}))")
            self.stage.wait_for_timeout(1200)
            assert self.stage.evaluate("stageVideo.muted && !stageUnlockBtn.hidden && !window.masterMonitor")
            assert self.api()["videos"]["telemetry"]["status"] == "autoplay-muted"
            self.stage.locator("#stageUnlockBtn").click()
            self.stage.wait_for_function("!stageVideo.muted && stageUnlockBtn.hidden")
            self.until(lambda s: s["director"]["stage"]["audioReady"]
                       and not s["videos"]["telemetry"]["autoplayMuted"], what="trusted unlock")
            banner.wait_for(state="hidden")

        check_unlock()
        previous = self.stage
        self.stage = self.page("standby", "/")
        self.stage.wait_for_function("!stageVideo.paused && stageVideo.muted && !stageTakeoverBtn.hidden")
        previous.close()
        self.stage.locator("#stageTakeoverBtn").click()
        self.stage.wait_for_function("document.documentElement.dataset.stagePrimary==='true'")
        check_unlock()
        self.video("stop")
        self.note("Initial autoplay fallback and takeover unlock telemetry verified")

    def preload_tracking(self):
        """Exercise the visible, manual warm-up button without requesting media."""
        d = self.wait_mc(lambda x: x["stage"]["rigReady"] and not x["active"] and x["live"] == "off", 24)
        assert not d["stage"]["cameraActive"] and d["mode"] not in ("face", "upper", "full")
        assert not d["stage"].get("trackerPreload")
        rig = self.rig()
        before = rig.evaluate("captureLog.length"), self.get_log("media")
        setup = self.admin.locator("#mc-setup")
        was_open = setup.evaluate("d=>d.open")
        if not was_open:
            setup.locator("summary").click()
        start = self.stage.evaluate("Date.now()")
        self.click("preload-tracking")
        done = self.wait_mc(lambda x: x["stage"].get("trackerPreload") in ("ready", "unavailable", "cancelled"),
                            23, "tracking model preload without opening devices")
        duration = self.stage.evaluate("Date.now()") - start
        assert done["stage"]["trackerPreload"] == "ready", done["stage"].get("trackerPreload")
        assert d["mode"] == done["mode"] and done["live"] == "off" and not done["stage"]["cameraActive"]
        assert before == (rig.evaluate("captureLog.length"), self.get_log("media"))
        self.admin.wait_for_function("document.querySelector('#mc-preload').textContent.includes('已預載')")
        if not was_open:
            setup.locator("summary").click()
        self.measurements["preloadMs"] = duration
        self.note("preloaded tracker without capture", ms=duration)
        return duration

    def fake_mic(self):
        self.control("set-devices", input="default")
        self.wait_mc(lambda d: d["stage"]["selected"]["input"] == "default")
        self.control("sound-check")
        self.wait_mc(lambda d: d["stage"]["liveReady"], 8, "mic and LLVC")

    def panic_case(self):
        repeats = self.args.samples
        if not isinstance(repeats, int) or repeats < 1:
            raise ValueError("--samples must be >= 1")
        self.fake_mic()
        times = self.measurements["panic"] = {}
        for path in ["audio", "auto", "converted"]:
            self.note("A05 measuring post-gain mute", path=path, n=repeats)
            points = []
            self.control("set-mode", mode="audio" if path == "audio" else "auto")
            for i in range(repeats):
                if path != "audio":
                    self.wait_mc(lambda d: d["stage"]["rigReady"], 24, "character between panic and resume")
                voice = ["female_lively","male_host"][i%2]
                self.control("set-voice", voiceId=voice)
                assert self.api()["avatar"]["voiceId"] == voice
                if path == "converted":
                    self.control("takeover")
                    self.wait_mc(lambda d:d["live"]=="on", 9, "converted stream")
                else:
                    self.present()
                    self.wait_playing("name", next_index=0)
                self.stage.wait_for_function("measurements.levels.at(-1)?.audible===true", timeout=5000)
                admin = self.assistant if i%2 else self.admin
                self.spin("Shift+X", admin)
                state = self.until(lambda s: not s["avatar"]["enabled"] and s["director"]["mute"]=="confirmed", 4,"panic")
                actor = state["director"]
                assert not actor["active"] and actor["live"]=="off" and actor["paused"]
                assert state["avatar"]["activeAwardHighlightIndex"] == -1
                self.stage.wait_for_function("measurements.levels.at(-1)?.audible===false && !!measurements.muted.at(-1)?.zero")
                if path == "converted":
                    self.stage.wait_for_function("window.testTracks.every(t=>t.readyState==='ended')")
                press = admin.evaluate("measurements.events.filter(e=>e.key==='KeyX').at(-1).ms")
                detail = self.stage.evaluate("""press=>{
                  const {events,muted,levels}=measurements;
                  const stop=events.filter(e=>e.panic).at(-1);
                  const ack=events.filter(e=>e.event==='muted' && e.seq===stop.seq).at(-1);
                  const route=muted.filter(e=>e.ms>=press && e.emergency===true).at(0) || muted.filter(e=>e.ms>=press).at(0);
                  const lastBurst=levels.filter(e=>e.audible && e.ms<=press).at(-1);
                  return {receive:stop.ms-press,confirm:ack.ms-press,gain:route?.ms-press,
                          observed:route?.zero-press,lastBurst:press-lastBurst?.ms,seq:stop.seq,
                          emergency:Boolean(route?.emergency)};
                }""", press)
                assert detail["emergency"] is True and detail["observed"] is not None and detail["observed"] >= detail["gain"] >= 0, detail
                points.append(detail)
                times[path] = {"samples":points, **{k:dist([p[k] for p in points if p[k] is not None])
                                    for k in ["receive","confirm","gain","observed"]}}
                if i == 0:
                    # A second stop is idempotent. The old acknowledgment is ignored.
                    self.control("panic-hide")
                    self.wait_mc(lambda d: d["mute"]=="confirmed")
                    stale = self.stage.evaluate("measurements.events.filter(e=>e.event==='muted').at(-2)")
                    stale_reply = self.api("/stage/mc", stale)
                    assert not stale_reply["accepted"]
                    assert not self.api()["avatar"]["enabled"]
                    self.stage.wait_for_timeout(280)
                    self.shot("panic-"+path, admin)
                if path != "converted":
                    self.clean_exit()
                state = self.control("restore")
                assert state["director"]["paused"] and not state["director"]["active"]
                self.stage.wait_for_timeout(170)
                assert not self.get_log("levels")[-1]["audible"]
                if (i+1)%5==0:
                    self.note("quiet", path=path, measured=i+1, gain=times[path]["gain"], seen=times[path]["observed"])
            assert len(points) == repeats and len(points) > 0
        assert "DRY BYPASS" not in self.get_log("media") and not self.get_log("media", self.preview)
        self.note("A05 double panic and stale mute acknowledgments rejected")

    def stage_online(self, online):
        info = self.api("/admin/avatar/status?force=1")["live2dHealth"]
        assert info["online"] is online, (online, info.get("lastError"))
        if online:
            self.wait_mc(lambda d:d["stage"]["rigReady"], 24, "rendered after reconnect")
        else:
            self.wait_mc(lambda d:not d["stage"]["rigReady"], 12, "offline acknowledged")

    def wrong_endpoint(self):
        import http.server
        import threading

        class Landing(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type","text/html")
                self.end_headers()
                self.wfile.write(b"<html><title>unrelated page</title></html>")

            def log_message(self, *args):
                pass

        with http.server.ThreadingHTTPServer(("127.0.0.1", self.studio_port), Landing) as server:
            worker = threading.Thread(target=server.serve_forever, daemon=True)
            worker.start()
            try:
                self.stage_online(False)
                self.stage.wait_for_timeout(350)
                assert not self.api()["avatar"]["online"]
            finally:
                server.shutdown()
                worker.join(3)
        self.note("A22 unrelated HTML 200 correctly rejected")

    def no_rig(self, cold=True):
        origin = "cold" if cold else "mid-phrase"
        self.note("A17 Plan 3", origin=origin)
        if cold:
            self.prepare_video()
            self.stage_online(False)
            self.wrong_endpoint()
        else:
            self.control("set-mode",mode="auto")
            self.stage_online(True)
            self.present()
            self.wait_playing("name",next_index=0)
            self.service("studio", False)
            self.stage_online(False)
            assert self.api()["director"]["mode"] == "auto"
            self.control("pause")
        self.control("set-mode",mode="audio")
        audio_mark = self.stage.evaluate("Date.now()")
        if cold:
            self.present("B1")
            self.wait_playing("name",next_index=0)
            idle = self.wait_idle()
            assert idle["progress"]["next"] == 1
            self.clean_exit()
            self.control("set-voice",voiceId="male_host")
            self.present()
            self.wait_playing("name",next_index=0)
        else:
            current = self.api()["director"]
            start = current["progress"]["next"]
            assert current["paused"] and start < 10
            self.control("resume")
            self.wait_playing("name",next_index=start)
        self.stage.wait_for_function("document.querySelector('#avatarStageSlot').classList.contains('is-hidden')")
        self.stage.wait_for_function("document.querySelectorAll('#awardGrid .is-speaking-highlight').length===1")
        self.stage.wait_for_timeout(310)
        self.stage.wait_for_function("since => measurements.levels.some(v => v.audible === true && v.ms >= since)",
                                     arg=audio_mark, timeout=5000)
        self.shot("audio-only-"+origin)
        self.control("pause")
        self.control("set-mode",mode="video")
        self.api("/admin/videos/control", {"action":"load-play","filename":"absent.mp4"},400)
        assert not self.api()["videos"]["active"]["active"]
        self.video("load-play", filename="demo.webm", mode="corner", loop=True)
        self.wait_video()
        assert self.api()["director"]["active"] is None
        self.video("stop")
        self.wait_mc(lambda d:d["paused"] and not d["active"])
        self.control("set-mode",mode="human")
        self.api("/admin/avatar/control", {"action":"takeover"},400)
        self.spin("ArrowRight")
        self.until(lambda s:s["awards"]["active"]["page"]==1)
        self.stage.wait_for_timeout(550)
        assert self.api()["director"]["active"] is None
        assert not self.get_log("media")
        assert not self.get_log("levels")[-1]["audible"]
        self.clean_exit()
        self.control("set-voice",voiceId="female_lively")
        self.note("A17 audio-only, video-only, independent presenter verified",origin=origin)

    def outage(self):
        self.no_rig()
        self.service("studio", True)
        self.api("/admin/avatar/status?force=1")
        self.stage.wait_for_timeout(850)
        assert self.api()["director"]["mode"] == "human" and not self.api()["director"]["stage"]["rigReady"]
        self.no_rig(False)
        self.service("studio", True)
        self.stage.wait_for_timeout(800)
        assert self.api()["director"]["mode"]=="human"
        self.control("set-mode",mode="auto")
        self.stage_online(True)
        assert self.api()["director"]["active"] is None
        self.fake_mic()
        self.control("takeover")
        self.wait_mc(lambda d:d["live"]=="on")
        self.service("vc", False)
        failed=self.wait_mc(lambda d:d["live"]=="off" and d["paused"] and d["message"])
        assert failed["mode"]=="auto" and not failed["active"]
        self.stage.wait_for_function("window.testTracks.every(t=>t.readyState==='ended')")
        self.service("vc", True)
        self.stage.wait_for_timeout(1100)
        assert self.api()["director"]["live"]=="off"
        self.fake_mic()
        self.control("takeover")
        self.wait_mc(lambda d:d["live"]=="on")
        self.stage.evaluate("testTracks[0].dispatchEvent(new Event('ended'))")
        self.wait_mc(lambda d:d["paused"] and d["live"]=="off")
        self.stage.wait_for_function("testTracks.every(t=>t.readyState==='ended')")
        assert "DRY BYPASS" not in self.get_log("media")
        self.note("A07 VC process loss, restart and simulated unplug, no automatic reactivation")

    def rig(self):
        return next(f for f in self.stage.frames if str(self.studio_port) in f.url and "stage=1" in f.url)

    def change_mode(self, mode, source=None, wait_image=True):
        names = ["face","upper","full","live","manual","auto","audio","video","human"]
        start = time.perf_counter()
        origin = self.stage if source == "stage" else self.admin if source == "admin" else getattr(self, "assistant", None)
        if source:
            offset = origin.evaluate("measurements.events.length")
        if source is None:
            self.control("set-mode", mode=mode)
        elif source == "stage":
            self.spin("Shift+"+str(names.index(mode)+1))
        elif source == "admin":
            self.spin("Shift+"+str(names.index(mode)+1), self.admin)
        else:
            button = self.assistant.locator('[data-direct="set-mode"][data-mode="'+mode+'"]')
            button.evaluate("el=>el.scrollIntoView({behavior:'instant',block:'center'})")
            # This is a form-free SPA control. Its acknowledgement is the
            # matching POST and live state, never an unrelated navigation
            # in a background frame. Keep the normal actionability checks.
            button.click(no_wait_after=True)
        camera = mode in names[:3]
        goal = self.wait_mc(lambda d:d["mode"]==mode and not d["pendingMode"] and
                ((d["live"]=="on") if mode=="live" else (camera or d["live"]=="off")), 12, "mode "+mode)
        switch = (time.perf_counter()-start)*1000
        timing = {}
        pressed = sent = None
        if source:
            # Playwright waits for stable geometry before clicking a background
            # button. Separate that interval from the operator's actual request.
            inputs, requests = origin.evaluate("""offset => {
                const log=measurements.events.slice(offset);
                return [log.filter(e=>e.modePress || e.key?.startsWith('Digit')).map(e=>e.ms),
                  log.filter(e=>e.action==='set-mode' && e.url==='/api/admin/avatar/control')];
            }""", offset)
            assert len(inputs) == len(requests) == 1 and requests[0]["mode"] == mode, (source, mode, inputs, requests)
            pressed, sent = inputs[0], requests[0]["ms"]
            assert sent >= pressed, (source, mode, pressed, sent)
            if sent:
                timing["afterDispatchMs"] = max(0, int(time.time()*1000)-sent)
            if pressed and sent:
                timing["inputToDispatchMs"] = sent-pressed
        if camera and wait_image:
            goal = self.wait_mc(lambda d:d["stage"].get("cameraMode")==mode and (d["stage"]["cameraState"]=="camera-error" or
                                (d["stage"]["cameraActive"] and d["stage"].get("frameAgeMs") is not None)),
                                25,"camera frames for "+mode)
            assert goal["stage"]["cameraActive"], (goal["stage"]["cameraWarning"], self.get_log("visuals")[-3:])
        elif not camera:
            self.wait_mc(lambda d:not d["stage"]["cameraActive"],6,"camera release")
        if pressed:
            timing["inputToReadyMs"] = max(0, int(time.time()*1000)-pressed)
        if sent:
            timing["dispatchedAt"] = sent
            timing["dispatchToReadyMs"] = max(0, int(time.time()*1000)-sent)
        return {"mode":mode,"control":source or "api","ms":round(switch,2),
                "ready":round((time.perf_counter()-start)*1000,2),"live":goal["live"],**timing}

    def modes_case(self):
        self.note("A12 A13 A14 A15 six modes, two operators and one camera")
        self.fake_mic()
        names = ["face","upper","full","live","manual","auto"]
        cam = set(names[:3])
        seq = ["auto"]
        graph = {a:[b for b in names if a!=b] for a in names}
        order = []
        while seq:
            here=seq[-1]
            if graph[here]:
                seq.append(graph[here].pop())
            else:
                order.append(seq.pop())
        order.reverse()
        assert len(order)==31 and len(set(zip(order,order[1:])))==30
        assert self.rig().evaluate("window.captureLog.length")==0
        transitions = self.measurements["switches"] = []
        for i, (a,b) in enumerate(zip(order,order[1:])):
            start = self.rig().evaluate("captureLog.length")
            record = self.change_mode(b, ["admin","stage","second"][i%3])
            self.stage.wait_for_timeout(350)
            log = self.rig().evaluate("captureLog")
            assert len(log)==start+(1 if b in cam and a not in cam else 0), (i,a,b,log)
            if a in cam and b in cam:
                assert self.rig().evaluate("cameraTracks.filter(t=>t.readyState==='live').length")==1
            if b not in cam:
                self.rig().wait_for_function("cameraTracks.every(t=>t.readyState==='ended')")
            if b in cam and record["live"]=="on":
                self.control("return")
                self.wait_mc(lambda d:d["mode"]==b and d["live"]=="off")
            state = self.api()
            assert state["director"]["mode"]==b and state["avatar"]["voiceId"]=="female_lively"
            assert state["records"]==[] and not state["director"]["active"]
            transitions.append(dict(source=a,**record))
            if i%5==4:
                self.note("mode pairs", n=i+1, last=b, camera_opens=len(log))
        self.note("A13 ten full/auto round trips")
        for i in range(10):
            self.change_mode("full")
            self.stage.wait_for_timeout(360)
            self.change_mode("auto")
            self.rig().wait_for_function("cameraTracks.every(t=>t.readyState==='ended')")
        self.note("A14 low signal warning, synthetic camera unplug, manual Plan 2")
        self.change_mode("full")
        warning = self.wait_mc(lambda d:d["stage"]["cameraWarning"],12,"no tracked person")
        assert warning["mode"]=="full" and warning["stage"]["cameraActive"]
        self.admin.locator("#mc-setup summary").click()
        self.stage.wait_for_timeout(550)
        self.shot("empty-camera-console",self.admin)
        self.shot("empty-camera-audience")
        assert warning["stage"]["cameraWarning"] not in self.stage.locator("body").inner_text()
        self.rig().evaluate("cameraTracks.at(-1).dispatchEvent(new Event('ended'))")
        after = self.wait_mc(lambda d:d["stage"]["cameraState"]=="camera-error" and not d["stage"]["cameraActive"])
        assert after["mode"]=="full" and after["live"]=="off"
        length = self.rig().evaluate("captureLog.length")
        await_time = 3700
        self.stage.wait_for_timeout(await_time)
        assert self.rig().evaluate("captureLog.length")==length
        self.change_mode("manual","stage")
        self.rig().evaluate("navigator.mediaDevices.dispatchEvent(new Event('devicechange'))")
        self.api("/admin/avatar/speak",{"presetId":"countdown"})
        self.wait_playing("insert")
        self.wait_idle()
        assert self.rig().evaluate("captureLog.length")==length
        assert self.api()["director"]["mode"]=="manual"
        assert "DRY BYPASS" not in self.get_log("media") and not self.get_log("media",self.preview)
        self.note("reload the active camera iframe only, no automatic reopening")
        self.change_mode("face","second")
        old = self.stage.evaluate("measurements.visuals.length")
        self.rig().evaluate("setTimeout(()=>location.reload(), 0)")
        self.stage.wait_for_function("""n=>measurements.visuals.slice(n).some(
            m=>m.type==='AVATAR_STAGE_STATUS' && m.status==='configured' && m.mode==='face')""", arg=old, timeout=18000)
        self.wait_mc(lambda d:d["mode"]=="face" and d["stage"]["rigReady"] and not d["stage"]["cameraActive"])
        self.stage.wait_for_timeout(2500)
        assert not self.rig().evaluate("captureLog.length")
        assert self.api()["director"]["mode"]=="face"
        self.control("reconnect-camera")
        self.wait_mc(lambda d:d["stage"]["cameraActive"] and d["stage"]["cameraMode"]=="face", 15)
        assert self.rig().evaluate("captureLog.length")==1
        self.change_mode("manual","stage")
        self.rig().wait_for_function("cameraTracks.every(t=>t.readyState==='ended')")
        self.measurements["manualCameraAfterReload"] = True
        assert all("inputToReadyMs" in r for r in transitions), "Missing operator input timestamp"
        self.note("all directions passed, no automatic mode or camera changes",
                  cameraReadyAfterInput=dist([r["inputToReadyMs"] for r in transitions if r["mode"] in cam]),
                  planTwoReadyAfterInput=dist([r["inputToReadyMs"] for r in transitions if r["mode"] not in cam]),
                  inputToDispatch=dist([r["inputToDispatchMs"] for r in transitions]),
                  switch=dist([r["ms"] for r in transitions]),ready=dist([r["ready"] for r in transitions]),
                  dispatched=dist([r["afterDispatchMs"] for r in transitions if "afterDispatchMs" in r]))

    def sound_faults(self):
        self.note("A02 response, decode, start, cancellation, late reports")
        self.control("set-mode",mode="audio")
        self.present(displayOnly=True)
        req = "**/api/avatar/audio/**"
        for fault in ["network","decode","start","suspend","timeout","cancel"]:
            progress = self.api()["director"]["progress"]
            delayed = []
            def fault_handler(route):
                if fault == "network":
                    route.abort()
                elif fault == "decode":
                    route.fulfill(status=200, content_type="audio/wav", body=b"RIFFbad")
                else:
                    delayed.append(route)

            if fault == "start":
                self.stage.evaluate("""()=>{
                    const proto=AudioBufferSourceNode.prototype;
                    const original=proto.start;
                    proto.start=function(){proto.start=original;throw Error("synthetic start failure")};
                }""")
            elif fault != "suspend":
                self.stage.route(req,fault_handler,times=1)
            self.control("read-from", revision=progress["revision"],index=0,expectedPosition=0)
            if fault == "suspend":
                self.wait_playing("name",next_index=0)
                self.stage.evaluate("window.masterMonitor.context.suspend()")
            if fault == "cancel":
                self.until(lambda s:len(delayed)==1,what="blocked audio request")
                self.spin("Shift+X", self.assistant)
                self.wait_mc(lambda d:d["mute"]=="confirmed")
                self.control("restore")
            else:
                failed = self.wait_mc(lambda d:d["failed"] and d["paused"] and not d["active"],11,"failed "+fault)
                assert failed["progress"]["next"]==0 and failed["message"]
            if delayed:
                with contextlib.suppress(Exception):
                    delayed[0].continue_()
            if fault == "suspend":
                self.stage.mouse.click(19,19)
                self.wait_mc(lambda d:d["stage"]["audioReady"],what="re-unlock")
            self.stage.wait_for_timeout(270)
            now = self.api()
            assert now["avatar"]["activeAwardHighlightIndex"]==-1
            assert now["director"]["progress"]["next"]==0 and not now["director"]["active"]
            assert not self.stage.locator("#awardGrid .is-speaking-highlight").count()
            self.note("no false completion",fault=fault)
        self.control("resume")
        self.wait_playing("name",next_index=0)
        self.api("/admin/avatar/speak", {"presetId":"countdown"})
        self.wait_playing("insert")
        self.wait_playing("name",next_index=1)
        self.control("pause")
        self.wait_idle()
        expected=self.api()["director"]["progress"]
        old = self.stage.evaluate("measurements.events.filter(v=>v.event==='started').at(-1)")
        ended_reply = self.api("/stage/mc", {**old, "event":"ended"})
        assert not ended_reply["accepted"]
        assert self.api()["director"]["progress"]==expected
        self.clean_exit()
        assert not self.get_log("media")
        self.note("A02 A03 queue advances on completion only, stale end ignored")

    def edit_awards(self):
        self.note("A03 A16 edit during names, duplicate watcher, wrong version, missing audio")
        self.control("set-mode",mode="audio")
        path = self.temp / "data" / "awards.csv"
        base = path.read_text(encoding="utf-8-sig")
        self.present()
        prior = self.wait_playing("name",next_index=0)
        changed = base.replace("小青,測試1組","小青,新測試部")
        assert changed != base
        revision = self.api("/admin/csv/validate", {"kind":"awards","csvText":changed})["csvRevision"]
        state = self.api("/admin/csv/apply", {"kind":"awards","csvText":changed,"csvRevision":revision})["state"]
        after = state["director"]
        assert after["progress"]["needsReview"] and after["paused"] and not after["active"]
        assert "新測試部" in after["progress"]["titles"][0]
        assert state["avatar"]["activeAwardHighlightIndex"]==-1
        self.api("/admin/avatar/control", {"action":"read-from", "index":0,
                                          "revision":prior["progress"]["revision"]},400)
        self.control("read-from",revision=after["progress"]["revision"],index=0)
        failed = self.wait_mc(lambda d:d["paused"] and d["failed"])
        assert failed["progress"]["next"]==0 and not failed["active"]
        self.stage.wait_for_timeout(720)
        assert self.api()["director"]["progress"]["revision"] == after["progress"]["revision"]
        self.note("no duplicate reread after the atomic CSV write")
        path.write_text(base,encoding="utf-8-sig")
        accepted = self.wait_mc(lambda d:d["progress"]["needsReview"] and "新測試部" not in d["progress"]["titles"][0])
        self.control("read-from",revision=accepted["progress"]["revision"],index=2)
        self.wait_playing("name",next_index=2)
        rows = base.splitlines()
        rows[1], rows[2] = rows[2], rows[1]
        path.write_text("\n".join(rows)+"\n",encoding="utf-8-sig")
        reordered = self.wait_mc(lambda d:d["progress"]["revision"]!=accepted["progress"]["revision"])
        assert reordered["progress"]["needsReview"] and "天天" in reordered["progress"]["titles"][0]
        assert not reordered["active"]
        self.control("read-from",revision=reordered["progress"]["revision"],index=0)
        self.wait_playing("name",next_index=0)
        path.write_text("section_id,name\nbroken\n",encoding="utf-8-sig")
        bad = self.until(lambda s:s["awards"]["errors"],what="bad external file")
        assert bad["director"]["paused"] and not bad["director"]["active"]
        self.api("/admin/avatar/control",{"action":"read-from","index":0,
                  "revision":bad["director"]["progress"]["revision"]},409)
        self.api("/admin/awards/navigate",{"action":"next"},409)
        self.stage.wait_for_timeout(250)
        assert "broken" not in self.stage.locator("body").inner_text()
        path.write_text(base,encoding="utf-8-sig")
        good = self.until(lambda s:not s["awards"]["errors"],what="repair")
        assert good["director"]["progress"]["needsReview"]
        self.control("read-from", revision=good["director"]["progress"]["revision"], index=1)
        self.wait_playing("name",next_index=1)
        self.control("pause")
        self.clean_exit()
        self.note("A03 A16 external repair, reorder and user confirmation")

    def reload_stage(self):
        self.stage.reload(wait_until="domcontentloaded", timeout=16000)
        self.stage.wait_for_function("document.documentElement.dataset.stagePrimary==='true'", timeout=11000)
        self.stage.mouse.click(18,18)
        self.wait_mc(lambda d:d["stage"]["audioReady"])

    def recovery(self):
        from console_status import verify_idle, verify_round
        self.sound_faults()
        self.edit_awards()
        self.note("A19 A21 A22 lost response, primary reload, manual redisplay, process restart")
        self.control("set-mode",mode="audio")
        state = self.api()
        request = {"prizeId":"P3","expectedVersion":state["version"],"expectedShowSeq":state["showSeq"],
                   "requestId":"rehearsal-ignored-reply","roundId":state["nextRoundId"]}
        first = self.api("/draw",request)
        rid = first["roundId"]
        waiting = self.until(lambda s:s["round"] and s["round"]["status"]=="started")
        self.wait_playing("opening")
        self.reload_stage()
        self.stage.wait_for_timeout(700)
        loaded = self.api()
        assert loaded["round"]["status"]=="started" and loaded["round"]["attempt"]==1
        assert loaded["records"]==waiting["records"] and len(loaded["records"])==10
        verify_round(self, loaded, "P3", "揭曉中")
        assert not self.stage.locator("#winnerGrid .winner-card").count()
        assert not [v for v in self.get_log() if v.get("event")=="started"]
        self.api("/stage/video-telemetry", {"stageId":"preview", "ended":True},409)
        self.assistant.locator("#mc-replay").click()
        self.assistant.locator('#confirm-modal[data-confirm-kind="redisplay"]').wait_for()
        self.assistant.locator("#confirm-modal-confirm").click()
        self.assistant.locator("#confirm-modal").wait_for(state="hidden")
        replayed = self.until(lambda s:s["round"]["attempt"]==2 and s["round"]["revealedAt"],
                              18, "redisplay after interruption")
        verify_round(self, replayed, "P3", "已揭曉")
        self.stage.wait_for_function("document.querySelectorAll('#winnerGrid .winner-card').length===10")
        assert not [v for v in self.get_log() if v.get("event")=="started"]
        self.note("saved results reappeared without a repeat draw or audio")
        self.control("set-mode",mode="human")
        self.control("panic-hide")
        self.wait_mc(lambda d:d["mute"]=="confirmed")
        self.service("show",True)
        loaded = self.api()
        assert not loaded["avatar"]["enabled"] and loaded["director"]["mode"]=="human"
        assert loaded["director"]["live"]=="off" and not loaded["director"]["active"]
        assert loaded["round"]["status"]=="interrupted"
        replay = self.api("/draw",request)
        assert replay["replayed"] and replay["winners"]==first["winners"] and replay["roundId"]==rid
        self.api("/draw",{**request,"prizeId":"P1"},409)
        self.wait_mc(lambda d:d["stage"]["connected"], 16,"SSE reconnect")
        self.stage.wait_for_timeout(850)
        assert not self.stage.locator("#winnerGrid .winner-card").count()
        verify_round(self, loaded, "P3", "揭曉中斷")
        self.shot("operator-interrupted", self.assistant)
        self.api("/admin/rounds/"+rid+"/redisplay",{"expectedVersion":loaded["version"],"attempt":2})
        final = self.until(lambda s:s["round"]["attempt"]==3 and s["round"]["revealedAt"] and
                           s["director"]["stage"]["phase"]=="holding",20,"second redisplay under panic")
        assert final["records"]==loaded["records"]==waiting["records"]
        verify_round(self, final, "P3", "已揭曉")
        self.assistant.locator("#mc-dismiss").click()
        passed = self.until(lambda s:s["round"]["status"]=="completed",10,"dismiss while MC muted")
        assert not passed["avatar"]["enabled"] and passed["records"]==waiting["records"]
        verify_idle(self, passed)
        self.reload_stage()
        self.stage.wait_for_timeout(900)
        assert not self.stage.locator("#winnerGrid .winner-card").count()
        assert not self.get_log("levels") and not self.get_log("media")
        reset = self.control("restore")
        assert reset["director"]["mode"]=="human" and reset["director"]["paused"]
        assert len(self.api()["records"])==10
        self.note("A19 A22 same ten rows after reload and restart, manual restore stayed silent")

    def consistency(self):
        self.note("A05 A07 A22 lost ACKs, invalidated device checks and independent emergency keys")
        assert self.api()["director"]["studioDisabled"]
        assert self.admin.locator('[data-mode="face"][data-direct]').is_disabled()
        for key, mode in (("7","audio"), ("8","video"), ("9","human"), ("6","auto")):
            with self.admin.expect_response(lambda r: r.request.method == "POST" and
                                            r.url.endswith("/api/admin/avatar/control")) as res:
                self.spin("Shift+" + key, self.admin)
            assert res.value.status == 200 and res.value.json()["ok"]
            self.wait_mc(lambda d: d["mode"] == mode)
            # The next shortcut uses the live revision from Admin's applied state.
            self.admin.wait_for_function("""m => document.querySelector(
                '[data-direct="set-mode"][data-mode="'+m+'"]')?.getAttribute('aria-pressed') === 'true'
            """, arg=mode)
        self.fake_mic()
        self.control("set-role",voiceId="male_host")
        self.wait_mc(lambda d:not d["stage"]["liveReady"])
        self.fake_mic()
        self.control("set-devices",input="")
        self.wait_mc(lambda d:not d["stage"]["liveReady"] and not d["stage"]["selected"]["input"])
        self.stage.wait_for_timeout(1350)
        assert not self.api()["director"]["stage"]["liveReady"]
        self.fake_mic()
        self.note("sound check invalidated by changing role, then by changing device")
        route_pattern = "**/api/stage/mc"
        lost = []
        def drop(route):
            data = route.request.post_data_json
            event = data.get("event")
            lost.append(event)
            if event == "live-started" and lost.count(event) == 1:
                # The server saw the report. Only the acknowledgement is lost.
                reply = route.fetch().json()
                assert reply["accepted"]
                route.abort()
            elif event == "live-error":
                route.abort()
            else:
                route.continue_()
        self.stage.route(route_pattern, drop)
        self.control("takeover")
        self.wait_mc(lambda d:d["live"]=="on")
        self.until(lambda s:lost.count("live-started")==2)
        self.stage.wait_for_timeout(1700)
        assert self.api()["director"]["live"]=="on" and self.stage.evaluate("testTracks[0].readyState==='live'")
        self.stage.evaluate("testTracks[0].dispatchEvent(new Event('ended'))")
        stopped = self.wait_mc(lambda d:d["live"]=="off" and d["paused"], 5, "heartbeat after two lost errors")
        self.stage.wait_for_function("testTracks.every(t=>t.readyState==='ended')")
        assert "中斷" in stopped["message"] and lost.count("live-error")==2
        self.admin.wait_for_function("document.querySelector('#mc-controls .mc-bus').dataset.state!=='live'")
        self.stage.unroute(route_pattern,drop)
        self.note("recovered live acknowledgement, missing error caught by heartbeat")
        def lose_started(route):
            if route.request.post_data_json["event"]=="live-started":
                route.fetch()
                route.abort()
            else:
                route.continue_()
        self.stage.route(route_pattern,lose_started)
        self.control("takeover")
        self.wait_mc(lambda d:d["paused"] and d["live"]=="off" and d["message"],6,"unacknowledged start closed")
        self.stage.unroute(route_pattern, lose_started)
        self.stage.wait_for_function("testTracks.every(t=>t.readyState==='ended')")
        self.control("takeover")
        self.wait_mc(lambda d:d["live"]=="on")
        self.control("return")
        self.wait_idle()
        assert "DRY BYPASS" not in self.get_log("media") and not self.api()["records"]
        self.note("twice-lost live-start response closed route, manual restart successful")
