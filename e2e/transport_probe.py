"""A02/A05/A11 software-only transport comparison. No Studio, live input or remote service."""
import argparse
import base64
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import math
from pathlib import Path
import socket
import statistics
import struct
import sys
import threading
from urllib.parse import urlsplit
import wave

ROOT = Path(__file__).resolve().parents[1]
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
AUDIO = ROOT / "product/src/lottery/mcAudio.js"
CUE_BEATS = ROOT / "product/src/lottery/cueBeats.cjs"
RATE = 48_000
SECONDS = 2

# Run the unmodified playback module in one page. The harness replaces the
# *transport* after the normal same-origin URL check. No data URL is passed to
# the product as a cue. The module's real gain, limiter, RAF and analyser run.
PROBE = r"""
import {createMcAudio} from "./mcAudio.js";
const nativeFetch = window.fetch.bind(window);
const now = () => performance.now();
const sleep = ms => new Promise(done => setTimeout(done, ms));
const inputs = ["/api/avatar/audio/tone.wav", "/api/avatar/audio/tone.json"];
const absolute = (i, cached) => location.origin + inputs[i] + (cached ? "?warm" : "?fresh");
const samples = new Float32Array(512);
const analysers = [];
const mixedMonitor = () => analysers.find(node => node.stageMonitor === "mixed") || analysers.at(-1);
let ctx, analyser, trial, player;
const invariant = (ok, msg) => { if (!ok) throw Error(msg); };
async function until(ready, label) {
  const limit = now() + 3000;
  while (!ready()) {
    invariant(now() < limit, label + " timed out");
    await sleep(3);
  }
}
function peak() {
  analyser.getFloatTimeDomainData(samples);
  let highest = 0;
  for (const value of samples) highest = Math.max(highest, Math.abs(value));
  return highest;
}
function readOutput() {
  const active = peak() > 0.001;
  if (active && trial.firstSignal == null) trial.firstSignal = now();
  return active;
}

window.fetch = async (url, init) => {
  const row = trial;
  invariant(String(url) === absolute(0, row.cached), "unexpected cue URL");
  invariant(init.cache === "no-store" && init.signal, "production fetch contract changed");
  const response = await nativeFetch(absolute(row.index, row.cached), {
    ...init, cache: row.cached ? "force-cache" : "no-store"
  });
  invariant(response.ok, "loopback payload failed");
  if (row.index === 0) return response;
  // Include reading/parsing the envelope and converting the URI back to bytes.
  const {audio} = await response.json();
  invariant(audio.startsWith("data:audio/wav;base64,"), "unexpected envelope");
  return nativeFetch(audio, {signal: init.signal, cache: "no-store"});
};
const NativeContext = window.AudioContext;
window.AudioContext = class extends NativeContext {
  constructor(options) { super(options); ctx = this; }
  createAnalyser() {
    const node = super.createAnalyser();
    analysers.push(node);
    return node;
  }
  async decodeAudioData(bytes) {
    const row = trial;
    invariant(bytes.byteLength === row.byteCount, "unexpected byte count");
    row.decodeCall = now();
    const pending = super.decodeAudioData(bytes);
    row.decodeDone = pending.then(decoded => {
      row.decoded = now();
      invariant(decoded.length === 96000 && decoded.sampleRate === 48000, "invalid decoded length");
      return decoded;
    });
    if (row.cancelDecode) {
      row.abort = now();
      player.cut();
    }
    return await row.decodeDone;
  }
};
const originalStart = AudioBufferSourceNode.prototype.start;
AudioBufferSourceNode.prototype.start = function(...args) {
  trial.scheduled = now();
  trial.starts++;
  return originalStart.apply(this, args);
};
player = createMcAudio({
  selected: () => ({}), isOutput: () => true, status: () => {},
  report: async (cue, state) => {
    trial.reports.push(state);
    return true;
  },
  frame: (cue, state, t, duration, level) => {
    if (state === "interrupted") trial.interrupted = now();
    if (state === "playing" && level >= 0.03 && trial.lip == null) {
      readOutput();
      trial.lip = now();
    }
  }
});
document.querySelector("#enable").onclick = () => player.unlock();

async function measure(index, cached, cancelDecode, n, byteCount) {
  invariant(peak() <= 0.001, "previous tone still present");
  const row = trial = {index, cached, cancelDecode, byteCount, starts:0, reports:[]};
  const cue = {cueId: String(n), audioUrl: absolute(0, cached)};
  row.begin = now();
  await player.play(cue);
  if (cancelDecode && row.decodeDone) await row.decodeDone;
  invariant(row.decoded != null, "WAV did not decode");
  if (cancelDecode) {
    await sleep(18);
    invariant(!row.starts && !row.reports.length && row.lip == null &&
      player.quiet() && !readOutput(), "stale decoded cue reached the output");
    return {decodeCancel:row.interrupted - row.abort, drain:row.decoded - row.abort};
  }

  invariant(row.starts === 1 && row.reports.join(",") === "started", "invalid start");
  await until(() => readOutput() && row.lip != null, "audible analyser and lip");
  await sleep(36 + (n % 4) * 7);
  invariant(readOutput(), "signal disappeared before cut");
  row.cut = now();
  player.cut();
  invariant(player.quiet() && row.interrupted != null, "cut did not clear local state");
  await until(() => !readOutput(), "downstream silence");
  row.quiet = now();
  for (let k = 0; k < 5; k++) {
    await sleep(5);
    invariant(!readOutput() && row.reports.join(",") === "started", "post-cut signal or report");
  }
  return {
    transport:row.decodeCall-row.begin, decode:row.decoded-row.decodeCall,
    schedule:row.scheduled-row.begin, first:row.firstSignal-row.begin,
    lip:row.lip-row.begin, lipAfterSignal:row.lip-row.firstSignal,
    localCut:row.interrupted-row.cut, quiet:row.quiet-row.cut
  };
}

window.runProbe = async ({iterations, byteCount}) => {
  await until(() => ctx?.state === "running", "context unlock");
  analyser = mixedMonitor();
  invariant(analysers.length >= 2 && analysers.every(node => node.fftSize === 512) &&
    analysers.some(node => node.stageMonitor === "speech") &&
    analyser.stageMonitor === "mixed" && ctx.sampleRate === 48000, "analysis settings changed");
  // Prime HTTP response caches. This is deliberately not an AudioBuffer cache.
  for (const index of [0,1]) {
    const response = await nativeFetch(absolute(index, true), {cache:"reload"});
    invariant(response.ok, "cache prime failed");
    await response.arrayBuffer();
  }
  const rows = {};
  const cases = [[0,false,"url_fresh"],[1,false,"base64_fresh"],[0,true,"url_warm"],[1,true,"base64_warm"]];
  for (const [, , key] of cases) rows[key] = [];
  for (let n = 0; n <= iterations; n++) {
    for (let j = 0; j < cases.length; j++) {
      const [index, cached, key] = cases[(j + n) % cases.length];
      const stopped = await measure(index, cached, false, n, byteCount);
      const aborted = await measure(index, cached, true, n, byteCount);
      if (n > 0) rows[key].push({...stopped, ...aborted});
    }
  }
  const sampleRate = ctx.sampleRate;
  await ctx.close();
  return {rows, sampleRate};
};
"""


def tone():
    output = io.BytesIO()
    with wave.open(output, "wb") as wav:
        wav.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        frames = (round(8000 * math.sin(2 * math.pi * 440 * i / RATE)) for i in range(RATE * SECONDS))
        wav.writeframes(struct.pack("<" + "h" * (RATE * SECONDS), *frames))
    return output.getvalue()


def cjs_shim_bytes(cue_beats_bytes=None):
    if cue_beats_bytes is None:
        cue_beats_bytes = CUE_BEATS.read_bytes()
    return b"""(() => {
  "use strict";
  const cache = Object.create(null);
  const factories = {
    "./cueBeats.cjs": (module, exports) => {
""" + cue_beats_bytes + b"""
    }
  };
  window.require = id => {
    if (!Object.prototype.hasOwnProperty.call(factories, id)) {
      throw new Error("Unsupported CommonJS require in transport probe: " + id);
    }
    if (!Object.prototype.hasOwnProperty.call(cache, id)) {
      const mod = { exports: {} };
      factories[id](mod, mod.exports);
      cache[id] = mod.exports;
    }
    return cache[id];
  };
})();
"""


def handler(wav, envelope, hits):
    js = "text/javascript; charset=utf-8"
    resources = {
        "/": ("text/html; charset=utf-8", b'<!doctype html><button id="enable">Start</button>'
              b'<script src="/cjs-shim.js"></script><script type="module" src="/probe.js"></script>'),
        "/cjs-shim.js": (js, cjs_shim_bytes()),
        "/probe.js": (js, PROBE.encode("utf-8")),
        "/mcAudio.js": (js, AUDIO.read_bytes()),
        "/voiceInput": (js, b'export function openConvertedInput(){throw Error("No live input");}'),
        "/api/avatar/audio/tone.wav": ("audio/wav", wav),
        "/api/avatar/audio/tone.json": ("application/json", envelope)
    }

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def setup(self):
            super().setup()
            self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)

        def log_message(self, *_):
            pass

        def do_GET(self):
            url = urlsplit(self.path)
            if url.path not in resources:
                self.send_response(204 if url.path == "/favicon.ico" else 404)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if url.path.startswith("/api/"):
                hits[self.path] = hits.get(self.path, 0) + 1
            kind, body = resources[url.path]
            self.send_response(200)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Content-Security-Policy", "default-src 'none'; script-src 'self'; connect-src 'self' data:")
            self.send_header("Permissions-Policy", "camera=(), microphone=()")
            self.send_header("Cache-Control", "private, max-age=3600" if url.query == "warm" else "no-store")
            self.end_headers()
            self.wfile.write(body)

    return Handler


def summarize(rows):
    def stats(key):
        values = sorted(row[key] for row in rows)
        if not all(math.isfinite(value) and value >= 0 for value in values):
            raise RuntimeError("invalid metric " + key)
        return [round(x, 2) for x in (statistics.median(values), values[math.ceil(0.95 * len(values)) - 1], max(values))]
    return {key: stats(key) for key in rows[0]}


def run(iterations):
    if not __debug__:
        raise RuntimeError("Run without -O")
    from playwright.sync_api import sync_playwright

    wav = tone()
    envelope = json.dumps({"audio": "data:audio/wav;base64," + base64.b64encode(wav).decode("utf-8")},
                          separators=(",", ":")).encode("utf-8")
    hits = {}
    with ThreadingHTTPServer(("127.0.0.1", 0), handler(wav, envelope, hits)) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            origin = "http://127.0.0.1:" + str(server.server_port)
            with sync_playwright() as pw:
                browser = pw.chromium.launch(headless=True, executable_path=str(EDGE) if EDGE.exists() else None,
                    args=["--mute-audio", "--disable-gpu", "--disable-background-networking",
                          "--disable-component-update", "--disable-sync", "--no-proxy-server",
                          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"])
                try:
                    page = browser.new_page(service_workers="block", viewport={"width": 360, "height": 180})
                    errors = []
                    page.on("pageerror", lambda exc: errors.append(str(exc)))
                    page.goto(origin)
                    # goto waits for deferred modules. Avoid eval-based polling under CSP.
                    if not page.evaluate("typeof window.runProbe === 'function'"):
                        raise RuntimeError(errors[0] if errors else "Probe module failed to load")
                    page.click("#enable")
                    result = page.evaluate("options => runProbe(options)", {"iterations": iterations, "byteCount": len(wav)})
                    if errors:
                        raise RuntimeError(errors[0])
                    version = browser.version
                finally:
                    browser.close()
        finally:
            server.shutdown()
            thread.join(timeout=5)
            if thread.is_alive():
                raise RuntimeError("Transport HTTP server did not stop")
    for route in ("tone.wav", "tone.json"):
        for query, expected in (("warm", 1), ("fresh", (iterations + 1) * 2)):
            received = hits.get("/api/avatar/audio/" + route + "?" + query)
            if received != expected:
                raise RuntimeError(f"HTTP cache check failed for {route} {query}: {received} vs {expected}")
    return {
        "browser": version, "sampleRate": result["sampleRate"], "perCase": iterations,
        "sourceSha256": hashlib.sha256(AUDIO.read_bytes()).hexdigest(),
        "cueBeatsSha256": hashlib.sha256(CUE_BEATS.read_bytes()).hexdigest(),
        "wavBytes": len(wav), "base64JsonBytes": len(envelope), "serverGets": hits,
        "milliseconds": "median, nearest-rank p95, max",
        "cases": {name: summarize(rows) for name, rows in result["rows"].items()}
    }


def main():
    if not __debug__:
        raise SystemExit("Run without -O")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--iterations", type=int, default=24)
    args = parser.parse_args()
    if not 20 <= args.iterations <= 100:
        parser.error("--iterations must be between 20 and 100")
    print(json.dumps(run(args.iterations), indent=2))


if __name__ == "__main__":
    main()
