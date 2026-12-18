"""Two consoles, one projection and one view-only page on isolated loopback ports.

Only synthetic data and Chromium's fake microphone/camera are used. Microsoft
Edge is used on Windows when present. No user profile or physical device opens.
"""
import argparse
import contextlib
import json
import os
from pathlib import Path
import queue
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from urllib.error import HTTPError

from stage_cases import StageCases

ROOT = Path(__file__).resolve().parents[1]
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
# Load the actual Studio bridge on a distinct port. Do not start unrelated
# presence, device or tray plugins for a performance test.
STUDIO = """
import {createServer, loadConfigFromFile} from 'vite';
const loaded = await loadConfigFromFile({command:'serve',mode:'development'},'config/vite.config.ts');
const plugins = loaded.config.plugins.filter(p => Array.isArray(p) ||
 ['favicon-no-content','langcore-agent-driver-bridge'].includes(p?.name));
const server=await createServer({configFile:false,base:'./',plugins,logLevel:'error',
 server:{host:'127.0.0.1',port:Number(process.argv[1]),strictPort:true,open:false,hmr:false,watch:null}});
await server.listen();
console.log('READY '+server.httpServer.address().port);
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  setTimeout(() => process.exit(0), 4000).unref();
  try { await server.close(); } catch (error) { console.error(error); }
  process.exit(0);
}
process.stdin.once("data", shutdown);
process.stdin.once("end", shutdown);
process.stdin.once("close", shutdown);
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
process.stdin.resume();
"""
PROBE = """
if (location.protocol === "about:") {
  // A fresh noopener popup starts with an opaque about:blank document.
  // It has no mediaDevices. The probe runs again on the actual stage.
} else if (window.parent === window) {
  window.measurements = {events:[], media:[], visuals:[], levels:[], muted:[], frames:[], iframeCaptures:[]};
  const log = window.measurements;
  window.addEventListener("message", ({data:m}) => {
    if (m?.type === "__E2E_IFRAME_CAMERA__") log.iframeCaptures.push({at:m.at, width:m.width});
  });
  addEventListener("pointerdown", e=>{
    if (e.target.closest?.('[data-direct="set-mode"]')) log.events.push({ms:Date.now(), modePress:true});
  },true);
  addEventListener("keydown", e=>{ if(e.shiftKey) log.events.push({ms:Date.now(),key:e.code}); },true);
  const nativeFetch = window.fetch.bind(window);
  window.fetch = function(url, opts) {
    if (url === '/api/stage/presence' && opts?.body) {
      try {
        const body = JSON.parse(opts.body);
        if (body.stageId) window.__stageId = body.stageId;
      } catch {}
    }
    if (url==='/api/stage/mc' || url==='/api/admin/avatar/control' || url==='/api/draw' ||
        (String(url).includes('/rounds/') && String(url).endsWith('/ack'))) {
      log.events.push({ms:Date.now(),url,...JSON.parse(opts.body)});
    }
    return nativeFetch(url, opts);
  };
  const events = EventSource.prototype.addEventListener;
  EventSource.prototype.addEventListener = function(type, fn, opts) {
    if (type !== 'mc') return events.call(this,type,fn,opts);
    return events.call(this,type,function(event) {
      const d=JSON.parse(event.data);
      log.events.push({ms:Date.now(),sse:true,type:d.type,seq:d.seq,stageId:d.stageId,cueId:d.cueId,
        text:d.text,panic:d.panic,voiceId:d.voiceId,live:d.live,name:d.nameReading});
      if(log.events.length>15000) log.events.splice(0,3000);
      return fn.call(this,event);
    },opts);
  };
  const masters = new WeakSet();
  const emergencyMasters = new WeakSet();
  const gainByAnalyser = new WeakMap();
  const param = Object.getOwnPropertyDescriptor(AudioParam.prototype,'value');
  Object.defineProperty(AudioParam.prototype, 'value', {...param, set(v) {
    param.set.call(this,v);
    if (v===0 && masters.has(this)) log.muted.push({ms:Date.now(), emergency:emergencyMasters.has(this)});
  }});
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function(dest, ...more) {
    if(this instanceof MediaStreamAudioSourceNode && !(dest instanceof AudioWorkletNode)) {
      log.media.push("DRY BYPASS");
      throw Error("Raw microphone connected to an unconverted output");
    }
    if (this instanceof GainNode && dest instanceof AnalyserNode) {
      masters.add(this.gain);
      gainByAnalyser.set(dest, this.gain);
    }
    if (this instanceof AnalyserNode && this.stageMonitor === "speech") {
      window.speechAnalyser = window.masterMonitor = this;
    }
    if (this instanceof AnalyserNode && this.stageMonitor === "mixed" && dest instanceof AudioDestinationNode) {
      const emergencyGain = gainByAnalyser.get(this);
      if (emergencyGain) emergencyMasters.add(emergencyGain);
      const bins = new Float32Array(this.fftSize || 512);
      let positive = false;
      const node = this;
      window.outputMonitor = window.mixedMonitor = node;
      const timer=setInterval(() => {
        if(node.context.state==='closed') return clearInterval(timer);
        node.getFloatTimeDomainData(bins);
        const audible=bins.some(x=>Math.abs(x)>0.001);
        if (!audible) {
          const now = Date.now();
          for (let i = log.muted.length - 1; i >= 0 && !log.muted[i].zero; i--) {
            log.muted[i].zero = now;
          }
        }
        if(audible !== positive) {log.levels.push({ms:Date.now(),audible});positive=audible;}
        if(log.levels.length>5000) log.levels.splice(0,500);
      },8);
    }
    return connect.call(this,dest,...more);
  };
  window.addEventListener("message",e => {
    const m=e.data;
    if (!m?.type?.startsWith?.("AVATAR_") || ["render","tracking"].includes(m.status)) return;
    log.visuals.push({ms:Date.now(),type:m.type,status:m.status,detail:m.detail,mode:m.mode,id:m.cueId,seq:m.seq});
  });
  const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async opts => {
    const stream=await original(opts);
    log.media.push(opts.audio ? 'audio' : 'video');
    window.testTracks = stream.getTracks();
    return stream;
  };
} else if (navigator.mediaDevices) {
  window.captureLog = [];
  window.cameraTracks = [];
  const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async opts => {
    if (opts.audio || !opts.video) throw Error('Unexpected non-camera request in iframe');
    const stream = await original(opts);
    const at = Date.now(), width = stream.getVideoTracks()[0].getSettings().width;
    captureLog.push({at, width});
    try { window.top.postMessage({type:"__E2E_IFRAME_CAMERA__", at, width}, "*"); } catch {}
    cameraTracks.push(...stream.getVideoTracks());
    stream.getVideoTracks().forEach(t=>t.addEventListener("ended",()=>console.warn("Synthetic track ended",t.readyState)));
    console.info("Opened synthetic track");
    return stream;
  };
}
"""


def camera_pattern(folder):
    """One looping second of non-human YUV input. Never open a real camera."""
    path = folder / "moving-bar.y4m"
    # Both scenarios use the real browser capture stack and driver ended event.
    # Create the moving card after boot, outside both data and results.
    with path.open("xb") as f:
        f.write(b"YUV4MPEG2 W1280 H720 F30:1 Ip A1:1 C420jpeg\n")
        chroma = bytes([120, 136] * (640 * 180))
        for i in range(30):
            x = 40 * i
            line = bytes([64])*x + bytes([192])*80 + bytes([64])*(1200-x)
            f.write(b"FRAME\n")
            f.write(line*720)
            f.write(chroma)
            f.write(chroma[::-1])
    return path.resolve()


def free_ports(count):
    with contextlib.ExitStack() as stack:
        ports = []
        for _ in range(count):
            sock = stack.enter_context(socket.socket())
            sock.bind(("127.0.0.1", 0))
            ports.append(sock.getsockname()[1])
        return ports


def free_port():
    return free_ports(1)[0]


def _kill_tree(proc):
    if os.name == "nt" and proc.poll() is None:
        with contextlib.suppress(OSError, subprocess.TimeoutExpired):
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                           capture_output=True, timeout=5)
    if proc.poll() is None:
        proc.kill()


def _close_stream(stream):
    if stream is not None:
        with contextlib.suppress(OSError, ValueError):
            stream.close()


def _reap_process(proc, timeout=5):
    try:
        if proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout)
            except (OSError, ValueError, subprocess.TimeoutExpired):
                _kill_tree(proc)
                proc.wait(5)
    finally:
        _close_stream(proc.stdin)
        _close_stream(proc.stdout)


def studio_env(port, base_env=None):
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        raise ValueError("invalid stage port")
    source = os.environ if base_env is None else base_env
    env = {key: value for key, value in source.items() if not key.upper().startswith("VITE_STAGE_")}
    env["VITE_STAGE_ALLOWED_ORIGINS"] = f"http://127.0.0.1:{port},http://localhost:{port}"
    env["VITE_STAGE_ALLOWED_PORTS"] = str(port)
    env["VITE_STAGE_PARENT_PORT"] = str(port)
    return env


def start(cmd, cwd, log, ready="READY ", timeout=50, env=None):
    proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace",
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    started = queue.Queue()

    def read():
        fd = None
        signaled = False

        def signal(status, detail=None):
            nonlocal signaled
            if status == "error":
                # Preserve failures that arrive after start() returned the process.
                proc.log_error = detail
            if not signaled:
                started.put((status, detail))
                signaled = True

        try:
            try:
                fd = open(log, "a", encoding="utf-8")
            except OSError as exc:
                signal("error", exc)
            for line in proc.stdout:
                if fd is not None:
                    try:
                        fd.write(line)
                        fd.flush()
                    except OSError as exc:
                        signal("error", exc)
                        _close_stream(fd)
                        fd = None
                # Keep draining even after a post-ready log failure.
                if ready in line:
                    signal("ready")
        except Exception as exc:
            signal("reader", exc)
        finally:
            _close_stream(fd)
            signal("eof")

    reader = threading.Thread(target=read, daemon=True)
    try:
        reader.start()
        status, detail = started.get(timeout=timeout)
        if status == "ready":
            return proc
        if status == "error":
            raise RuntimeError(f"log write failed for {log}: {detail}")
        raise RuntimeError(f"child stopped before readiness ({status}): {detail}")
    except BaseException as exc:
        try:
            _reap_process(proc)
        finally:
            if reader.ident is not None:
                reader.join(2)
        if not isinstance(exc, Exception):
            raise
        tail = ""
        with contextlib.suppress(OSError, ValueError):
            tail = Path(log).read_text(encoding="utf-8", errors="replace")[-1800:]
        reason = "startup timeout" if isinstance(exc, queue.Empty) else str(exc)
        raise RuntimeError(f"{reason}\n{tail}") from exc


def stop(proc, graceful=True):
    if proc is None:
        return
    try:
        if graceful and proc.poll() is None and proc.stdin is not None:
            with contextlib.suppress(OSError, ValueError, subprocess.TimeoutExpired):
                proc.stdin.write("stop\n")
                proc.stdin.flush()
                _close_stream(proc.stdin)
                proc.wait(5)
    finally:
        _reap_process(proc, timeout=8)


class Show(StageCases):
    def __init__(self, args, temp):
        self.args = args
        self.temp = Path(temp)
        self.out = Path(args.out).resolve()
        self.out.mkdir(parents=True, exist_ok=True)
        self.port, self.studio_port, self.vc_port = free_ports(3)
        self.url = "http://127.0.0.1:" + str(self.port)
        self.studio = self.vc = self.show = None
        self.step = "init"
        self.events = []
        self.errors = []
        self.pages = {}
        self.base = time.monotonic()
        self.measurements = {}

    def service(self, which, enabled):
        stop(getattr(self, which), which != "vc")
        setattr(self, which, None)
        if not enabled:
            return
        log = self.out / (which + ".log")
        if which == "studio":
            self.studio = start(["node", "--input-type=module", "-e", STUDIO, str(self.studio_port)],
                                self.args.studio, log, env=studio_env(self.port))
        elif which == "show":
            self.show = start(["node", "e2e/show-server.cjs", str(self.temp), str(self.args.dist.resolve()),
                               str(self.port), str(self.studio_port), str(self.vc_port), self.args.inference,
                               self.args.suite], ROOT, log)
        elif which == "vc":
            script = "e2e/voice_timing.py" if getattr(self.args, "trace_converter", False) else "server/scripts/live_voice.py"
            self.vc = start([str(self.args.voice_python), "-B", "-X", "utf8", script,
                             "--port", str(self.vc_port), "--stage-port", str(self.port)], ROOT, log,
                            ready='"ready": true')

    def close(self):
        first = None
        for name in ("show", "studio", "vc"):
            try:
                self.service(name, False)
            except Exception as exc:
                if first is None:
                    first = exc
            finally:
                setattr(self, name, None)
        if first is not None:
            raise first

    def api(self, path="/state?view=admin", body=None, expected=200):
        req = Request(self.url + "/api" + path, data=None if body is None else json.dumps(body).encode(),
                      headers={"Content-Type": "application/json"})
        try:
            with urlopen(req, timeout=8) as r:
                status = r.getcode()
                data = json.load(r)
        except HTTPError as e:
            status = e.getcode()
            data = json.load(e)
        assert status == expected, (path, status, data.get("error"))
        return data

    def control(self, action, **props):
        if action == "restore" and "panicRevision" not in props:
            props["panicRevision"] = self.api()["director"]["panicRevision"]
        if action == "return" and "expectedPlaybackRevision" not in props:
            props["expectedPlaybackRevision"] = self.api()["director"]["playbackRevision"]
        return self.api("/admin/avatar/control", {"action": action, **props})["state"]

    def note(self, step, **data):
        self.step = step
        event = dict(t=round(time.monotonic() - self.base, 2), step=step, **data)
        print(json.dumps(event, ensure_ascii=False), flush=True)
        self.events.append(event)

    def until(self, pred, timeout=8, what="state"):
        deadline = time.monotonic() + timeout
        while True:
            state = self.api()
            if pred(state):
                return state
            if time.monotonic() > deadline:
                raise AssertionError((self.step, "Timeout", what, str(state["director"])[:1500], state["round"]))
            self.stage.wait_for_timeout(60)

    def wait_mc(self, pred, timeout=8, what="MC"):
        return self.until(lambda s: pred(s["director"]), timeout, what)["director"]

    def shot(self, label, page=None, full=False):
        (page or self.stage).screenshot(path=self.out / (label + ".png"), full_page=full, timeout=15000)

    def get_log(self, key="events", page=None):
        return (page or self.stage).evaluate("key=>measurements[key]", key)

    def open_stage(self):
        return self.page("stage", "/", 1440, 810)

    def page(self, name, path, width=1440, height=940, *, opened=None):
        p = opened if opened is not None else self.ctx.new_page()
        self.pages[name] = p
        p.set_default_timeout(6500)
        p.on("pageerror", lambda e: self.errors.append([name, str(e)[:320]]))
        p.on("console", lambda m: self.browser_log(name, m))
        navigate = p.wait_for_url if opened is not None else p.goto
        navigate(self.url + path, wait_until="domcontentloaded", timeout=18000)
        p.set_viewport_size({"width": width, "height": height})
        return p

    def browser_log(self, name, msg):
        if msg.type in ("error", "warning"):
            with (self.out / "browser.log").open("a", encoding="utf-8") as log:
                log.write(name + " " + msg.type + " " + msg.text[:400] + "\n")

    def launch(self, pw, with_rig=True, voice=True):
        if not __debug__:
            raise RuntimeError("Run E2E suites without Python -O / PYTHONOPTIMIZE so assertions stay enabled")
        attempts = 1 if getattr(self.args, "suite", None) == "console-load" else 3
        for attempt in range(attempts):
            try:
                self.service("studio", with_rig)
                self.service("vc", voice)
                self.service("show", True)
                break
            except RuntimeError as exc:
                conflicts = ("eaddrinuse", "address already in use", "is already in use", "cannot bind")
                if attempt + 1 == attempts or not any(msg in str(exc).lower() for msg in conflicts):
                    raise
                self.close()
                self.port, self.studio_port, self.vc_port = free_ports(3)
                self.url = "http://127.0.0.1:" + str(self.port)
        state = self.api()
        assert state["health"]["ok"] and state["avatar"]["cacheCoverage"]["allReady"], state["avatar"]["cacheCoverage"]
        angular = ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] if self.args.gpu == "software" else (
            ["--enable-gpu", "--use-angle=d3d11"] if self.args.gpu == "d3d11" else ["--enable-gpu"])
        camera = []
        if self.args.suite == "landmarks":
            sample = self.args.camera_fixture.resolve(strict=True)
            assert sample.name == "detector.y4m" and sample.parent.name.startswith("mc-fixture-")
            assert sample.parent.parent == Path(tempfile.gettempdir()).resolve()
            camera = ["--use-file-for-fake-video-capture=" + str(sample)]
        elif self.args.suite in ("modes", "soak", "dress", "crew") and not self.args.default_camera:
            camera = ["--use-file-for-fake-video-capture=" + str(camera_pattern(self.temp))]
        visible = self.args.suite == "console-load" and getattr(self.args, "headed", False)
        background = ["--disable-background-timer-throttling", "--disable-renderer-backgrounding",
                      "--disable-backgrounding-occluded-windows"]
        self.browser = pw.chromium.launch(headless=not visible,
            ignore_default_args=background if visible else None,
            executable_path=str(EDGE) if EDGE.exists() else None,
            # The window comparison needs Chromium's real window manager.
            channel="chromium" if not EDGE.exists() and self.args.suite == "console-load" else None,
            args=[*angular, "--mute-audio",
                  *(["--use-file-for-fake-audio-capture=" + str(self.args.mic_wav.resolve())] if self.args.mic_wav else []),
                  "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", *camera,
                  *([] if visible else background), "--autoplay-policy=user-gesture-required"])
        self.ctx = self.browser.new_context(viewport={"width": 1440, "height": 900},
                 reduced_motion="no-preference" if self.args.normal else "reduce", service_workers="block")
        self.ctx.add_init_script(PROBE)
        if self.args.suite == "resync":
            from resync import INTERRUPT_FEED
            self.ctx.add_init_script(INTERRUPT_FEED)
        def local_only(route):
            url = urlsplit(route.request.url)
            if url.hostname not in ("localhost", "127.0.0.1"):
                route.abort()
                return
            if self.args.suite == "rig" and url.path == "/api/stage/mc":
                body = route.request.post_data_json
                self.measurements.setdefault("routedReports", []).append({
                    "ms": time.time_ns() // 1_000_000, "event": body.get("event"),
                    "cueId": body.get("cueId"), "seq": body.get("seq")})
            route.continue_()
        self.ctx.route("**/*", local_only)
        delayed = []
        if self.args.suite == "stage":
            # Hold the very first lease response. The gesture is outside the
            # draw area and must not be lost or turned into a draw command.
            def delay(route):
                delayed.append((route, route.fetch()))
            self.ctx.route("**/api/stage/presence", delay, times=1)
        self.stage = self.open_stage()
        self.wait_mc(lambda d: d["stage"]["connected"])
        if self.args.suite == "stage":
            until = time.monotonic() + 1.2
            while not delayed and time.monotonic() < until:
                self.stage.wait_for_timeout(10)
            assert len(delayed) == 1
            self.stage.mouse.click(18,18)
            assert not self.api()["director"]["stage"]["audioReady"]
            delayed[0][0].fulfill(response=delayed[0][1])
        self.stage.wait_for_function("document.documentElement.dataset.stagePrimary==='true'")
        if self.args.suite != "stage":
            self.stage.mouse.click(18, 18)
        self.wait_mc(lambda d: d["stage"]["audioReady"], what="projection unlock")
        self.admin = self.pages.get("admin") or self.page("admin", "/admin.html#aimc")
        self.admin.locator("#mc-controls").wait_for(state="visible")
        self.admin.evaluate("document.querySelector('#aimc').scrollIntoView({behavior:'instant'})")
        if with_rig:
            self.wait_mc(lambda d: d["stage"]["rigReady"], 22, "first rendered character")
        self.stage.bring_to_front()
        self.admin.wait_for_timeout(900)
        self.shot("console", self.admin)
        self.shot("projection")
        self.note("paired", browser=self.browser.version, with_rig=with_rig, voice=voice,
                  hidden=self.stage.evaluate("document.hidden"), fps=self.api()["director"]["stage"].get("stageFps"))

    def smoke(self):
        self.note("synthetic microphone and CPU conversion")
        self.admin.locator("#mc-setup summary").click()
        self.admin.locator('[data-direct="refresh-devices"]').click()
        self.wait_mc(lambda d: any(k["kind"] == "audioinput" for k in d["stage"].get("devices", [])))
        self.admin.select_option("#mc-input", "default")
        self.admin.locator('[data-direct="set-devices"]').click()
        self.wait_mc(lambda d: d["stage"]["selected"]["input"] == "default")
        self.admin.locator('[data-direct="sound-check"]').click()
        self.wait_mc(lambda d: d["stage"]["liveReady"], 7, "check")
        self.admin.locator('#mc-controls [data-direct="takeover"]').click()
        self.wait_mc(lambda d: d["live"] == "on", 10, "converted audio")
        self.stage.bring_to_front()
        self.stage.wait_for_timeout(1850)
        assert self.api()["director"]["live"] == "on", self.api()["director"]["stage"].get("warning")
        assert "DRY BYPASS" not in self.get_log("media")
        self.admin.locator('#mc-controls [data-direct="return"]').click()
        self.wait_mc(lambda d: d["live"] == "off")
        self.note("converted mic handback")


    def extra_pages(self):
        self.note("second console and silent preview")
        old = self.api()
        self.assistant = self.page("second", "/admin.html#mc-round")
        self.assistant.locator("#mc-draw").wait_for(state="visible")
        self.preview = self.page("preview", "/?preview=1", 960, 540)
        self.preview.wait_for_function("document.querySelector('#stagePrizeTitle')?.textContent.length > 0")
        self.preview.keyboard.press("Space")
        self.stage.wait_for_timeout(250)
        current = self.api()
        assert current["round"] == old["round"]
        assert current["nextRoundId"] == old["nextRoundId"]
        assert current["records"] == old["records"]
        assert not self.preview.locator("#avatarIframe").get_attribute("src")
        self.stage.bring_to_front()

    def wait_idle(self, timeout=8):
        return self.wait_mc(lambda d: d["active"] is None and d["live"] == "off", timeout, "idle")

    def wait_playing(self, kind=None, timeout=8, next_index=None):
        return self.wait_mc(lambda d: d["active"] and d["active"]["status"] == "playing"
                            and (kind is None or d["active"]["kind"] == kind)
                            and (next_index is None or d["progress"]["next"] == next_index), timeout, "playing " + str(kind))

    def spin(self, key, page=None):
        p = page or self.stage
        p.evaluate("document.activeElement?.blur()")
        p.keyboard.press(key)

    def draw_case(self, voice=True):
        self.note("A19 A20 A21 draw and reveal with ten cards")
        before = self.api()
        assert not before["records"] and before["health"]["ok"]
        self.admin.locator("#aimc-adhoc-input").fill("操作中")
        self.admin.keyboard.press("Shift+D")
        self.admin.keyboard.press("Shift+X")
        self.admin.locator("#aimc-adhoc-input").fill("")
        self.admin.wait_for_timeout(200)
        assert self.api()["avatar"]["enabled"] and not self.api()["records"]
        self.assistant.locator("#mc-draw").click()
        self.stage.bring_to_front()
        opened = self.until(lambda s: s["round"] and s["round"]["status"] == "started", 12, "started")
        assert len(opened["records"]) == 10
        rid = opened["round"]["roundId"]
        self.note("ten results saved", voice=voice)
        if voice:
            self.wait_playing("opening")
            self.control("set-voice", voiceId="male_host")
            self.control("set-role", personality="warm")
            pending = self.control("set-emotion", emotion="happy")
            assert pending["avatar"]["voiceId"] == "female_lively"
            assert pending["director"]["pendingRole"] == {"voiceId":"male_host","personality":"warm"}
        self.api("/admin/awards/present", {"sectionId":"B1"}, 409)
        self.spin("Space")
        self.preview.keyboard.press("Space")
        visible = self.until(lambda s: bool(s["round"]["revealedAt"]), 16, "cards")
        assert len(visible["records"]) == 10 and visible["round"]["roundId"] == rid
        self.stage.wait_for_function("document.querySelectorAll('#winnerGrid .winner-card').length === 10")
        self.layout("#winnerGrid", 10)
        if voice:
            self.wait_playing("congrats", 8)
            self.wait_idle()
            now = self.api()
            assert now["avatar"]["voiceId"] == "female_lively"
        self.until(lambda s: s["director"]["stage"]["phase"] == "holding", 12, "hold")
        self.geometry(10, "#winnerGrid", label="ten drawing results")
        self.shot("ten-cards")
        if self.args.suite == "stage":
            # A short transition on every property left the original 700px
            # card's font size active during synchronous fitting. Exercise
            # shrinking and enlarging within the same reveal as well.
            original = self.stage.viewport_size
            for viewport in ({"width": 1024, "height": 768},
                             {"width": 1920, "height": 1080}, original):
                self.stage.set_viewport_size(viewport)
                self.stage.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")
                self.geometry(10, "#winnerGrid", label="resized draw")
            assert self.api()["round"]["roundId"] == rid
        self.note("A02 reveal acknowledged")
        # The next command comes from the other window. Observe the full
        # round on that console, including its return to the draw controls.
        # A completed API response alone does not update its show sequence.
        self.admin.locator("#mc-dismiss").wait_for(state="visible", timeout=10000)
        self.assistant.locator("#mc-dismiss").click()
        end = self.until(lambda s: s["round"]["status"] == "completed", 10, "dismiss")
        self.admin.locator("#mc-draw").wait_for(state="visible", timeout=10000)
        assert len(end["records"]) == 10
        if voice:
            assert end["avatar"]["voiceId"] == "male_host" and not end["director"]["pendingRole"]
            assert end["director"]["personality"] == "warm"
            log = self.get_log()
            plays = [e for e in log if e.get("type") == "play"]
            assert len(plays) == 2, plays
            started, ended = [[e for e in log if e.get("event") == action] for action in ("started", "ended")]
            assert len(started) == len(ended) == 2
            revealed = next(e for e in log if e.get("status") == "revealed")
            assert started[1]["ms"] >= max(ended[0]["ms"], revealed["ms"])
            for cue in plays:
                assert all(r["name"] not in cue["text"] for r in opened["records"])
            assert not [e for e in self.get_log(page=self.preview) if e.get("event")]
            assert not self.get_log("media", self.preview) and not self.get_log("levels", self.preview)
        self.note("A02 A04 cue order and delayed role")

    def layout(self, selector, count):
        positions = self.stage.evaluate("""sel => [...document.querySelectorAll(sel+' .winner-card')].map(el=>{
          const bounds=el.getBoundingClientRect();
          const title=el.querySelector('.winner-name').getBoundingClientRect();
          return [bounds.left,bounds.top,bounds.right,bounds.bottom,title.left,title.right];
        })""", selector)
        assert len(positions) == count, (selector, positions)
        w, h = self.stage.viewport_size.values()
        assert all(-1 <= a < c <= w+1 and -1 <= b < d <= h+1 and x >= 0 and y <= w+1
                   for a,b,c,d,x,y in positions), positions

    def redraw(self):
        self.note("A19 void and redraw from stage keyboard")
        before = self.api()
        prior = before["records"][2]
        self.api("/admin/void", {"recordId":prior["recordId"],"selectForRedraw":True,
                                  "expectedVersion":before["version"]})
        self.until(lambda s: s["selectedPrizeId"] == "P3")
        self.wait_idle()
        self.stage.wait_for_timeout(250)
        self.spin("Space")
        redraw = self.until(lambda s: s["round"] and s["round"]["status"] == "started", 8, "redraw")
        assert len(redraw["records"]) == 11
        data = self.api("/rounds/" + redraw["round"]["roundId"])
        assert data["prize"]["isRedraw"] and len(data["winners"]) == 1
        assert data["winners"][0]["recordId"] != prior["recordId"]
        self.wait_playing("congrats", 18)
        self.wait_idle()
        self.until(lambda s: s["director"]["stage"]["phase"] == "holding", 10)
        self.geometry(1, "#winnerGrid", label="redraw")
        self.shot("redraw")
        self.spin("Enter")
        self.until(lambda s: s["round"]["status"] == "completed", 8)
        self.control("set-role", voiceId="female_lively", personality="lively")
        self.control("set-emotion", emotion="neutral")

    def present(self, section="A1", **data):
        return self.api("/admin/awards/present", {"sectionId":section,"skipCover":True,**data})["state"]

    def clean_exit(self):
        return self.api("/admin/awards/exit", {"stopVideo": True})["state"]

    def click(self, action, page=None):
        (page or self.admin).locator('#mc-controls [data-direct="' + action + '"]').click()

    def awards(self, voice=True):
        self.note("A03 A04 A15 12-person award and handback")
        button = self.admin.locator(
            '[data-action=award-present][data-section-id=A1][data-skip-cover=true]:not([data-display-only])')
        with self.admin.expect_response(lambda r: r.request.method == "POST" and
                urlsplit(r.url).path == "/api/admin/awards/present", timeout=10000) as request:
            button.click()
        response = request.value
        reply = response.json()
        assert response.status == 200 and reply.get("ok"), (response.status, reply.get("error"))
        self.stage.bring_to_front()
        if not voice:
            self.until(lambda s: s["stageMode"] == "award")
            self.stage.wait_for_timeout(750)
            self.layout("#awardGrid", 10)
            self.spin("ArrowRight")
            self.until(lambda s: s["awards"]["active"]["page"] == 1)
            self.clean_exit()
            return
        self.wait_playing("name", next_index=0)
        self.control("set-voice", voiceId="male_host")
        self.control("set-role", personality="warm")
        self.control("set-emotion", emotion="happy")
        self.wait_playing("name", next_index=2, timeout=10)
        self.spin("Shift+M", self.assistant)
        pending = self.wait_mc(lambda d: d["pendingLive"], 1.8)
        assert pending["progress"]["next"] == 2
        self.stage.wait_for_function("document.querySelectorAll('#awardGrid .is-speaking-highlight').length === 1")
        assert self.stage.locator("#awardGrid .is-speaking-highlight .winner-name").inner_text() == "阿星"
        self.layout("#awardGrid", 10)
        self.geometry(10, label="ten names with caption")
        self.shot("award-ten")
        live = self.wait_mc(lambda d: d["live"] == "on", 8, "third name fully acknowledged")
        assert live["progress"]["next"] == 3
        assert self.api()["avatar"]["activeAwardHighlightIndex"] == -1
        self.stage.wait_for_timeout(250)
        self.spin("Shift+B", self.assistant)
        self.wait_playing("name", next_index=3)
        self.control("pause")
        self.wait_idle()
        self.stage.wait_for_function("!document.querySelector('#awardGrid .is-speaking-highlight')")
        self.spin("ArrowRight")
        self.wait_playing("name", next_index=0)
        current = self.api()
        assert current["avatar"]["voiceId"] == "female_lively" and current["awards"]["active"]["page"] == 1
        assert "夏田" not in json.dumps(self.api("/state?view=stage"), ensure_ascii=False)
        self.wait_playing("name", next_index=1)
        self.control("takeover")
        end = self.wait_mc(lambda d: d["live"] == "on")
        assert end["progress"]["next"] == 2
        self.control("return")
        end = self.wait_idle()
        assert end["progress"]["next"] == 2
        self.stage.wait_for_timeout(550)
        self.layout("#awardGrid", 2)
        self.geometry(2, label="two names with portrait")
        self.shot("award-two")
        switched = self.clean_exit()
        assert switched["avatar"]["voiceId"] == "male_host"
        self.control("set-role", voiceId="female_lively", personality="lively")
        self.control("set-emotion", emotion="neutral")
        self.note("A03 position verified after 3rd and last handback")

    def report(self, success):
        self.out.mkdir(parents=True, exist_ok=True)
        for name, page in self.pages.items():
            if not page.is_closed():
                with contextlib.suppress(Exception):
                    log = page.evaluate("window.measurements")
                    (self.out / (name + "-events.json")).write_text(json.dumps(log, ensure_ascii=False), encoding="utf-8")
                if not success and name in ("stage", "admin", "second"):
                    with contextlib.suppress(Exception):
                        self.shot("fail-" + name, page)
        with contextlib.suppress(Exception):
            self.measurements["final"] = self.api()["director"]["stage"]
        data = dict(success=success, events=self.events, errors=self.errors, metrics=self.measurements)
        (self.out / "summary.json").write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--studio", type=Path, default=ROOT.parent / "langcore-live2d-studio")
    parser.add_argument("--voice-python", type=Path, default=ROOT / "artifacts/mc-onnx/Scripts/python.exe")
    parser.add_argument("--dist", type=Path, default=ROOT / "artifacts/e2e-static")
    parser.add_argument("--out", type=Path, default=ROOT / "artifacts/show-check")
    parser.add_argument("--normal", action="store_true")
    parser.add_argument("--seconds", type=int, default=300, help="Duration per mode for the soak suite")
    parser.add_argument("--default-camera", action="store_true", help="Use the browser's synthetic device instead of 720p30 Y4M")
    parser.add_argument("--samples", type=int, default=20)
    parser.add_argument("--mic-wav", type=Path, help="Optional synthetic WAV for Chromium fake input")
    parser.add_argument("--suite", choices=["smoke", "stage", "voice", "show", "draw", "awards", "video",
                        "safety", "outage", "modes", "recovery", "soak", "handoffs", "lipsync",
                        "consistency", "latency", "concurrency", "demo", "dress", "rig", "shortcuts",
                        "continuity", "resync", "introduce", "races"], default="smoke")
    parser.add_argument("--gpu", choices=["software", "default", "d3d11"], default="default")
    parser.add_argument("--inference", choices=["cpu", "auto"], default="cpu",
                        help="CPU projection detectors or Studio's standard WebGL preference")
    args = parser.parse_args()
    if not __debug__:
        parser.error("Run rehearsal.py without Python -O / PYTHONOPTIMIZE so assertions stay enabled")
    if args.samples < 1:
        parser.error("--samples must be >= 1")
    from playwright.sync_api import sync_playwright
    with tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp, sync_playwright() as pw:
        show = Show(args, temp)
        success = False
        try:
            offline = args.suite in ("stage", "video", "recovery", "concurrency")
            show.launch(pw, with_rig=not offline and args.suite not in ("voice", "outage", "consistency"),
                        voice=not offline and args.suite not in ("demo", "rig", "shortcuts", "introduce"))
            if args.suite == "demo":
                from demo import run_demo
                run_demo(show)
            if args.suite == "dress":
                from dress import run_dress
                run_dress(show)
            if args.suite == "shortcuts":
                from shortcuts import run_shortcuts
                run_shortcuts(show)
            if args.suite == "races":
                from director_races import exercise
                exercise(show)
            if args.suite not in ("smoke", "voice", "demo", "dress", "shortcuts", "races"):
                show.extra_pages()
            if args.suite == "rig":
                from rig_recovery import run_rig_recovery
                run_rig_recovery(show)
            if args.suite == "continuity":
                from continuity import run_continuity
                run_continuity(show)
            if args.suite == "resync":
                from resync import run_resync
                run_resync(show)
            if args.suite == "introduce":
                from introduce import run_introduce
                run_introduce(show)
            if args.suite == "outage":
                show.outage()
            if args.suite == "modes":
                show.modes_case()
            if args.suite == "recovery":
                show.recovery()
            if args.suite == "soak":
                from soak import run_soak
                run_soak(show)
            if args.suite == "handoffs":
                from handoffs import run_handoffs
                run_handoffs(show)
            if args.suite == "lipsync":
                from lipsync import run_lipsync
                run_lipsync(show)
            if args.suite == "latency":
                from vc_latency import run_latency
                run_latency(show)
            if args.suite == "concurrency":
                from concurrency import run_concurrency
                run_concurrency(show)
            if args.suite == "consistency":
                show.consistency()
            if args.suite == "safety":
                show.panic_case()
            if args.suite == "video":
                show.video_case()
            if args.suite == "stage":
                show.control("set-mode", mode="human")
            if args.suite in ("smoke", "voice", "awards"):
                show.smoke()
            if args.suite in ("draw", "show", "stage"):
                show.draw_case(args.suite != "stage")
            if args.suite in ("show", "draw"):
                show.redraw()
            if args.suite == "show":
                show.smoke()
            if args.suite in ("show", "stage", "awards"):
                show.awards(args.suite != "stage")
            assert not show.errors, show.errors[:4]
            success = True
            show.note("ok")
        finally:
            try:
                show.report(success)
                if hasattr(show, "browser"):
                    show.browser.close()
            finally:
                show.close()


if __name__ == "__main__":
    main()
