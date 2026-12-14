"""Play the two-model comparison from local data only, with a muted browser sink."""
import argparse
import base64
import hashlib
import io
import json
from pathlib import Path
import re
import wave

from playwright.sync_api import sync_playwright

if __package__:
    from .local_page import wait_local
else:
    from local_page import wait_local

ROOT = Path(__file__).resolve().parents[1]
ART = ROOT / "artifacts"
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
VOICES = ("female_lively", "male_host")
SCENES = ("countdown", "congrats", "bonus_hype")
SOURCES = ("same", "other")


def regular(file, cap):
    assert file == file.resolve() and file.is_file() and 0 < file.stat().st_size < cap
    return file.read_bytes()


def verify(folder):
    page = folder/"index.html"
    text = regular(page, 16*1024**2).decode("utf-8")
    src = text.split('<script type="application/json" id="data">')[1].split("</script>")[0]
    data = json.loads(src)
    report = data["report"]
    assert report == json.loads(regular(folder/"metrics.json", 1024**2))
    assert report["format"] == "onigiri-match-v1" and report["source"] == "demo-whole-v1"
    assert report["synthetic"] is True and report["rate"] == 16000 and report["targetLufs"] <= -23
    assert set(report["lines"]) == set(SCENES)
    direct = {f"{v}-{s}-whole" for v in VOICES for s in SCENES}
    wet = {f"{e}-{v}-{s}-wet-{w}" for e in ("llvc","meanvc") for v in VOICES for w in VOICES for s in SCENES}
    assert set(report["timings"]) == wet and set(data["audio"]) == set(report["clips"]) == direct | wet
    assert len({c["sha256"] for c in report["clips"].values()}) == 30
    for key, clip in report["clips"].items():
        audio = base64.b64decode(data["audio"][key], validate=True)
        assert audio == regular(folder/"audio"/(key+".wav"), 1024**2)
        assert hashlib.sha256(audio).hexdigest() == clip["sha256"]
        assert abs(clip["matchedLufs"]-report["targetLufs"]) < .1 and clip["peakDb"] <= -1.4
        assert len(clip["waveform"]) == 84 and all(2 <= x <= 98 for x in clip["waveform"])
        with wave.open(io.BytesIO(audio), "rb") as f:
            assert (f.getframerate(), f.getsampwidth(), f.getnchannels()) == (16000, 2, 1)
            assert abs(f.getnframes()/16000-clip["seconds"]) < .0001 and 2 <= clip["seconds"] <= 12
        if key in wet:
            assert report["timings"][key]["blockMs"] == (26 if key.startswith("llvc-") else 40)
    return report


# Observe the actual media elements, without replacing play(), timers or playbackRate.
PROBE = """
(() => {
 const Native = window.Audio, used=[];
 const record=window.checkAudio={events:[],overlap:0,requests:0,devices:0};
 window.Audio = function(url){
   const el=new Native(url);
   record.requests++;
   if(!url.startsWith('data:audio/wav;base64,'))throw Error('unexpected media');
   const audio=JSON.parse(document.getElementById('data').textContent).audio;
   const key=Object.keys(audio).find(k=>url.endsWith(audio[k]));
   used.push(el);
   for(const e of ['playing','pause','ended','error'])el.addEventListener(e,()=>{
     if(e==='playing'&&used.some(x=>x!==el&&!x.paused&&!x.ended))record.overlap++;
     record.events.push({kind:e,key,time:el.currentTime,rate:el.playbackRate,ms:performance.now()});
   });
   return el;
 };
 window.Audio.prototype=Native.prototype;
 if(navigator.mediaDevices)navigator.mediaDevices.getUserMedia=async()=>{
   record.devices++;throw Error('devices disabled');
 };
})();
"""


def select(page, role, scene, source):
    page.locator('[data-role='+role+']').click()
    page.locator('[data-scene='+scene+']').click()
    page.locator("#source").select_option(source)
    assert page.locator('[data-role='+role+']').get_attribute("aria-pressed") == "true"
    assert page.locator('[data-scene='+scene+']').get_attribute("aria-pressed") == "true"
    assert page.locator("#metrics tr").count() == 2 and page.locator("#tracks i").count() == 252
    assert page.locator("#stop").is_disabled()


def exercise(page, out, report):
    for width in (1440, 960, 390):
        page.set_viewport_size({"width":width,"height":930})
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth+1")
        assert page.locator("#tracks button").count() == 3
        for b in page.locator("button").all():
            assert b.evaluate("b=>b.scrollWidth<=b.clientWidth+2"), b.inner_text()
        page.screenshot(path=str(out/f"audition-{width}.png"), full_page=True)
    page.set_viewport_size({"width":1440,"height":960})
    page.locator("summary").click()
    assert page.locator("#metrics").is_visible()
    page.screenshot(path=str(out/"metrics.png"), full_page=True)
    page.locator("summary").click()
    # Interrupt direct play, a changed selection and the inter-clip pause.
    page.locator("#trio").click()
    page.locator("#direct .done").first.wait_for()
    page.keyboard.press("Escape")
    assert page.locator("#stop").is_disabled()
    page.locator("#llvc button").click()
    page.locator("#llvc.on").wait_for()
    page.locator("#meanvc button").click()
    page.locator("#meanvc.on").wait_for()
    page.locator("[data-role=male_host]").click()
    assert page.locator("#stop").is_disabled()
    page.locator("#trio").click()
    # Playwright locator retries may back off past the 350 ms pause.
    # Observe the first transition, not a later occurrence of the same label.
    wait_local(page, "() => document.getElementById('status').textContent.startsWith('下一段')")
    assert page.evaluate("checkAudio.requests") == 4, page.evaluate("checkAudio.events")
    page.locator("#stop").click()
    page.wait_for_timeout(480)
    assert page.evaluate("checkAudio.requests") == 4, page.evaluate("checkAudio.events")
    assert not page.locator(".on").count()
    seen, completed = set(), 0
    for role in VOICES:
        for scene in SCENES:
            for source in SOURCES:
                select(page, role, scene, source)
                assert page.locator("#script").inner_text() == report["lines"][scene]
                voice = role if source == "same" else VOICES[1-VOICES.index(role)]
                focus = role+"-"+scene
                keys = [focus+"-whole", "llvc-"+focus+"-wet-"+voice, "meanvc-"+focus+"-wet-"+voice]
                start = page.evaluate("checkAudio.events.length")
                if source == "other":
                    page.locator("#input").click()
                    page.locator("#status").filter(has_text="已播完").wait_for()
                    keys.insert(0,voice+"-"+scene+"-whole")
                page.locator("#trio").click()
                wait_local(page,"() => document.getElementById('status').textContent==='三段已播完'",timeout=35000)
                events = page.evaluate("i=>checkAudio.events.slice(i)", start)
                played = [e for e in events if e["kind"]=="playing"]
                ended = [e for e in events if e["kind"]=="ended"]
                assert [e["key"] for e in played] == [e["key"] for e in ended] == keys
                for i, key in enumerate(keys):
                    expected = report["clips"][key]["seconds"]
                    assert abs(ended[i]["time"]-expected)<.09 and ended[i]["rate"]==1
                    assert ended[i]["ms"]-played[i]["ms"] > expected*900
                    if i:
                        assert ended[i-1]["ms"] <= played[i]["ms"]
                seen.update(keys)
                completed += len(keys)
                print(role, scene, source, completed, flush=True)
    state = page.evaluate("checkAudio")
    assert state["overlap"] == state["devices"] == 0 and not any(e["kind"]=="error" for e in state["events"])
    assert completed == 42 and len(seen)==30 and state["requests"] == completed + 4
    return dict(offline=True, synthetic=True, complete=completed, distinct=len(seen), groups=12,
                probes=4, requests=state["requests"], overlaps=0, devices=0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=ART/"voice-match-01")
    parser.add_argument("--out", type=Path, required=True)
    options = parser.parse_args()
    source, out = options.source.absolute(), options.out.absolute()
    if not __debug__ or out.exists() or any(p.parent != ART or p != p.resolve()
         or not re.fullmatch(r"voice-match-[A-Za-z0-9_-]+",p.name) for p in (source,out)):
        parser.error("Use separate voice-match-* folders under artifacts, with a fresh output")
    report = verify(source)
    uri = (source/"index.html").as_uri()
    out.mkdir()
    with sync_playwright() as pw:
        browser=pw.chromium.launch(headless=True, executable_path=str(EDGE) if EDGE.exists() else None,
            args=["--mute-audio","--disable-background-networking","--use-fake-device-for-media-stream"])
        ctx = browser.new_context(offline=True, permissions=[], accept_downloads=False, service_workers="block", locale="zh-HK")
        try:
            errors, requests = [], []
            ctx.route("**/*", lambda r:r.continue_() if r.request.url==uri else r.abort())
            ctx.on("request", lambda r: requests.append(r.url))
            ctx.add_init_script(PROBE)
            page = ctx.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("download", lambda _: errors.append("download"))
            page.on("popup", lambda _: errors.append("popup"))
            page.set_default_timeout(12000)
            page.goto(uri, wait_until="load")
            result = exercise(page, out, report)
            assert requests == [uri] and not errors and len(ctx.pages)==1, (len(requests), errors)
        finally:
            ctx.close()
            browser.close()
    (out/"result.json").write_text(json.dumps(result, indent=2),encoding="utf8")
    print(result)


if __name__ == "__main__":
    main()
