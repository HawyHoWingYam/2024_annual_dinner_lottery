"""Additional synthetic Playwright exercises for the production projection."""
import contextlib
import json
import math
import statistics
import time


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
  const recorder = new MediaRecorder(stream, {mimeType:'video/webm;codecs=vp8,opus',videoBitsPerSecond:420000});
  const chunks=[];
  const end = new Promise((ok, fail) => {
    recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    recorder.onstop = ok;
    recorder.onerror = () => fail(Error('WebM recording failed'));
  });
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
  stream.getTracks().forEach(t=>t.stop()); await bus.close();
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
  const names = labels.map(x=>({box:rect(x),parent:rect(x.closest('.winner-card')),
    px:parseFloat(getComputedStyle(x).fontSize),overflow:x.scrollWidth-x.clientWidth}));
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
        assert not g["subtitle"] or g["subtitle"] >= 14, g["subtitle"]
        self.measurements.setdefault("layouts", []).append(dict(label=label, n=count, resolution=[w,h],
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
        self.video("config", mode="fullscreen", loop=True)
        self.stage.wait_for_function("document.querySelector('#videoStage.is-fullscreen')")
        self.stage.wait_for_timeout(650)
        self.spin("Shift+X", self.assistant)
        self.wait_mc(lambda d: d["mute"] == "confirmed")
        self.wait_video()
        self.shot("fullscreen-emergency")
        self.control("restore")
        self.control("set-mode", mode="video")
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

    def fake_mic(self):
        self.control("set-devices", input="default")
        self.wait_mc(lambda d: d["stage"]["selected"]["input"] == "default")
        self.control("sound-check")
        self.wait_mc(lambda d: d["stage"]["liveReady"], 8, "mic and LLVC")

    def panic_case(self):
        self.fake_mic()
        repeats = self.args.samples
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
                  const route=muted.filter(e=>e.ms>=press).at(0);
                  const lastBurst=levels.filter(e=>e.audible && e.ms<=press).at(-1);
                  return {receive:stop.ms-press,confirm:ack.ms-press,gain:route?.ms-press,
                          observed:route?.zero-press,lastBurst:press-lastBurst?.ms,seq:stop.seq};
                }""", press)
                assert detail["observed"] is not None and detail["observed"] >= detail["gain"] >= 0, detail
                points.append(detail)
                times[path] = {"samples":points, **{k:dist([p[k] for p in points if p[k] is not None])
                                    for k in ["receive","confirm","gain","observed"]}}
                if i == 0:
                    # A second stop is idempotent. The old acknowledgment is ignored.
                    self.control("panic-hide")
                    self.wait_mc(lambda d: d["mute"]=="confirmed")
                    stale = self.stage.evaluate("measurements.events.filter(e=>e.event==='muted').at(-2)")
                    assert not self.api("/stage/mc", stale)["accepted"]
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
        if cold:
            self.present("B1")
            self.wait_playing("name",next_index=0)
            assert self.wait_idle()["progress"]["next"]==1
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
