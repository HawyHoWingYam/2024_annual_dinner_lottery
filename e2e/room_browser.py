"""Offline rehearsal room and public whole-line audition smoke test.

All browser state and legacy TEST ONLY notes live in a temporary directory.
The ten-line --extra run only listens, reveals and reopens, with no scores or exports.
Only the room and its public synthetic comparison are opened. Seat links are
checked as directory entries, never navigated to. No speech or votes are made.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import sys
import tempfile
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

if __package__:
    from .local_page import wait_local
    from .programme import programme_output
else:
    from local_page import wait_local
    from programme import programme_output

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))
try:
    import rehearsal_room as room
finally:
    sys.path.pop(0)

BASE = ROOT / "artifacts"
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
SCENES = {"countdown":"倒數", "congrats":"祝賀", "bonus_hype":"加碼"}
TITLES = {**SCENES, "claim_remind":"上台合照", "void_redraw":"補抽"}
DEMO_SHA = "e46a57bda9b84422a32c59af9216459834cc98672b468575d85ca2e0d74bc06a"
DEMO_LABELS = {"neutral":"節奏版 · 元氣／自然", "excited":"節奏版 · 元氣／興奮"}
VOICES = {"female_lively":"女聲", "male_host":"男聲"}
TEXT = {"countdown":"大家準備好未？三、二、一，開獎！", "congrats":"恭喜晒！掌聲鼓勵一下各位得獎同事！",
        "bonus_hype":"嘩！多謝特別加碼！全場掌聲同歡呼聲喺邊度呀？",
        "claim_remind":"請得獎嘅同事上台領獎，同我哋一齊影張靚相留念啦！",
        "void_redraw":"哎呀，得獎同事暫時唔喺現場？機會留俾下一位好運同事，準備補抽！"}
SIZES = ((1440, 960), (960, 900), (390, 844))
TEST_NOTE = "TEST ONLY · 自動核對，非真人試聽"
AXES = ("intonation", "emotion", "naturalness", "clarity")


def opening_folder(files):
    matches = [name.split("/")[0] for name in files if name.startswith("opening-lab-")]
    assert len(matches) <= 1
    return matches[0] if matches else None


def inputs(page, out, extended=False):
    page, out = page.absolute(), out.absolute()
    standalone = out.parent == BASE and re.fullmatch(r"room-check[\w-]*", out.name)
    if (not __debug__ or page.parent != BASE or page.resolve() != page
            or out.resolve() != out or not re.fullmatch(r"rehearsal-room[\w.-]*\.html", page.name)
            or out.exists() or not (standalone or programme_output(out, BASE, "room_browser"))):
        raise ValueError("Use an existing local rehearsal-room page and a new artifacts/room-check directory")
    # Refuse to launch an arbitrary HTML file. Use the builder's own link,
    # symlink and size checks before a browser is even created.
    html = page.read_text(encoding="utf-8-sig")
    links = room.LocalLinks()
    links.feed(html)
    links.close()
    # A custom filename must not cause the ten-line page to enter the
    # six-line TEST ONLY notes workflow. Still verify the entire template.
    extended = extended or "onigiri-whole-v2.html" in links.files
    showcase, = {name.rsplit("/", 1)[0] for name in links.files if name.endswith("/onigiri-rehearsal.mp4")}
    assert showcase in ("run-clip6", "showcase-01") or (extended and re.fullmatch(r"run-whole[1-9][0-9]*", showcase))
    folders = room.EXTRA if extended else room.DEFAULTS
    # Validate the version that was built. New optional materials should
    # never change the expected contents of an already self-contained menu.
    expected, count = room.render({**folders, "showcase":showcase}, extra=extended,
                                  hardware=room.REPORT in links.files, audition=room.MATCH in links.files,
                                  opening=opening_folder(links.files),
                                  delivery=room.DELIVERY in links.files, films=bool(links.files.intersection(room.FILMS)),
                                  guide=room.DELIVERY in links.files or 'id="practice-note"' in html)
    assert html == expected and count == len(links.files), "Rebuild this room with the current template"
    return page, out, links.files


def check_comparison(path, extended=False):
    folders = room.EXTRA if extended else room.DEFAULTS
    assert path == BASE / folders["comparison"] / "review.html" and path.resolve() == path
    metrics = path.with_name("metrics.json")
    assert metrics.resolve() == metrics and metrics.stat().st_size < 1024*1024
    record = json.loads(metrics.read_bytes())
    assert record["format"] == "cantonese-comparison-v1" and record["synthetic"] is True
    with path.open("rb") as f:
        assert hashlib.file_digest(f, "sha256").hexdigest() == record.pop("pageSha256")
    data = {k:v for k,v in record.items() if k != "id"}
    body = json.dumps(data, sort_keys=True, ensure_ascii=False, allow_nan=False).encode("utf-8")
    assert hashlib.sha256(body).hexdigest() == record["id"]
    expected = {(v,s) for v in VOICES for s in (TITLES if extended else SCENES)}
    seen = set()
    for group in record["groups"]:
        expected.remove((group["voiceId"],group["scene"]))
        assert group["text"] == TEXT[group["scene"]]
        kinds = [v["kind"] for v in group["versions"]]
        assert 3 <= len(kinds) <= 6 and kinds.count("whole") == len(kinds)-2
        if group["scene"] in SCENES:
            assert kinds.count("baseline") == kinds.count("rhythm") == 1
        else:
            controls = [v for v in group["versions"] if v["kind"] == "rhythm"]
            assert len(controls) == 2 and {v["emotion"] for v in controls} == set(DEMO_LABELS)
            for v in controls:
                assert v["personality"] == "lively" and v["label"] == DEMO_LABELS[v["emotion"]]
                assert v["demoVersion"] == "demo-speech-v1" and v["manifestSha256"] == DEMO_SHA
                assert re.fullmatch("[0-9a-f]{64}", v["takeId"])
            for v in group["versions"]:
                if v["kind"] == "whole":
                    assert re.fullmatch("[0-9a-f]{64}", v["anchorSha256"])
        for clip in group["versions"]:
            assert 450 <= clip["durationMs"] <= 20001
            assert abs(clip["lufs"] - group["matchedLufs"]) <= .101
            assert clip["estimatedTruePeakDb"] <= record["ceilingDbTP"]
            assert clip["sha256"] not in seen
            seen.add(clip["sha256"])
    assert not expected
    return record


GUARD = r"""
(() => {
  const state = window.roomProbe = {blocked:[], audio:[], active:0, peak:0};
  const reject = name => () => {
    state.blocked.push(name);
    throw Error("TEST ONLY blocked " + name);
  };
  document.addEventListener("securitypolicyviolation",e=>state.blocked.push("CSP "+e.violatedDirective));
  for(const name of ["getUserMedia","getDisplayMedia","enumerateDevices","selectAudioOutput"]){
    if(navigator.mediaDevices)navigator.mediaDevices[name]=reject(name);
  }
  Object.defineProperty(navigator,"clipboard",{get:reject("clipboard")});
  document.execCommand=reject("execCommand");
  window.WebSocket=reject("WebSocket");
  window.EventSource=reject("EventSource");
  window.fetch=reject("fetch");
  const digest=new WeakMap();
  // Keep the original clock, decoder, scheduled playback and onended events.
  // A silent sink and browser mute avoid selecting any output device.
  window.AudioContext = class extends AudioContext {
    constructor(opts) {
      super({...opts,sinkId:{type:"none"}});
      if(this.sinkId?.type!=="none")reject("missing silent Web Audio sink")();
    }
    async decodeAudioData(bytes,...args) {
      const hash=await crypto.subtle.digest("SHA-256",bytes);
      const audio=await super.decodeAudioData(bytes,...args);
      digest.set(audio,Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,"0")).join(""));
      return audio;
    }
    createBufferSource() {
      const src=super.createBufferSource(), begin=src.start.bind(src), stop=src.stop.bind(src);
      let item;
      src.start=(...args)=>{
        if(src.playbackRate.value!==1 || src.detune.value!==0)reject("changed rate")();
        item={sha256:digest.get(src.buffer),ms:Math.round(src.buffer.duration*1000),cut:false,ended:false};
        state.audio.push(item);
        state.peak=Math.max(state.peak,++state.active);
        return begin(...args);
      };
      src.stop=(...args)=>{if(item)item.cut=true;return stop(...args);};
      src.addEventListener("ended",()=>{item.ended=true;state.active--;},{once:true});
      return src;
    }
  };
})();
"""


def policy(page, *, video=False):
    content = page.locator("meta[http-equiv='Content-Security-Policy']").get_attribute("content")
    directives = {}
    for part in content.split(";"):
        if part.strip():
            name, *values = part.split()
            assert name not in directives
            directives[name] = set(values)
    assert directives["default-src"] == {"'none'"}
    for name in ("script-src","style-src"):
        assert directives[name] == {"'unsafe-inline'"}
    assert directives.get("connect-src", {"'none'"}) == {"'none'"}
    if video:
        for name in ("media-src","img-src"):
            assert directives[name] and directives[name] <= {"'self'","file:"}
    assert page.evaluate("!navigator.onLine && roomProbe.blocked.length===0")
    assert not page.locator("iframe,embed,object,form,script[src]").count()


def layouts(page, out, name):
    for width, height in SIZES:
        page.set_viewport_size({"width":width,"height":height})
        page.evaluate("window.scrollTo(0,0)")
        bad = page.evaluate("""() => {
           const w=document.documentElement.clientWidth;
           const nodes=[...document.querySelectorAll("a,button,video,summary,textarea,pre,input,fieldset")];
           const list=nodes.filter(n=>{
             const r=n.getBoundingClientRect();
             return r.width>0 && (r.left < -1 || r.right > w+1);
           }).map(n=>n.id||n.tagName);
           if(document.documentElement.scrollWidth>w+1)list.push("page");
           return list;
        }""")
        assert not bad,(name,width,bad)
        page.screenshot(path=out / f"{name}-{width}.png",full_page=True)
    page.set_viewport_size({"width":SIZES[0][0],"height":SIZES[0][1]})


def launch_text(page, extended=False):
    practice_video = extended and bool(page.locator("#practice-note").count())
    auto = page.locator("#auto")
    whole = page.locator("#whole")
    assert not whole.is_checked() and whole.is_enabled()
    devices = page.locator("#devices")
    bare = page.locator("#noRig")
    assert not devices.is_checked() and not bare.is_checked()
    if extended:
        standard = page.locator("#standard")
        ten = page.locator("#extra")
        assert standard.is_checked() and not ten.is_checked()
    else:
        assert not page.locator("#standard, #extra").count()

    def check(extra=""):
        launch = r".\start-show.ps1 -Rehearsal -DemoVoices -DemoBackup" + extra
        text = page.locator("#command").text_content()
        assert text == launch + " -CheckOnly\nif ($LASTEXITCODE -eq 0) { " + launch + " }"
        assert not page.locator("#result").text_content().strip()
        assert page.locator("#hint").text_content().strip()

    check()
    devices.check()
    check(" -EnableDevices")
    if practice_video:
        assert all(s in page.locator("#hint").inner_text() for s in ("要求開鏡", "直接要求接咪"))
    whole.check()
    check(" -DemoWhole -EnableDevices")
    devices.uncheck()
    check(" -DemoWhole")
    assert "元氣" in page.locator("#hint").text_content() and "興奮" in page.locator("#hint").text_content()
    if extended:
        ten.check()
        check(" -DemoWhole -DemoExtra")
        assert not standard.is_checked() and not whole.is_checked()
        hint = page.locator("#hint").text_content()
        assert "F 邀請合照" in hint and "V 補抽提示" in hint
        if auto.count():
            auto.check()
            check(" -DemoAuto")
            assert "Shift + 6" in page.locator("#hint").inner_text() and not ten.is_checked()
            devices.check()
            check(" -DemoAuto -EnableDevices")
            devices.uncheck()
        standard.check()
        check()
        assert not ten.is_checked() and not whole.is_checked()
        ten.check()
    devices.check()
    if extended:
        check(" -DemoWhole -DemoExtra -EnableDevices")
    if auto.count():
        auto.check()
        check(" -DemoAuto -EnableDevices")
    bare.check()
    if auto.count():
        assert auto.is_disabled() and not auto.is_checked()
    assert whole.is_disabled() and not whole.is_checked()
    assert devices.is_disabled() and not devices.is_checked()
    check(" -NoStudio -NoVoice" + (" -DemoVideo" if practice_video else ""))
    if extended:
        assert standard.is_disabled() and standard.is_checked()
        assert ten.is_disabled() and not ten.is_checked()
        assert all(k in page.locator("#hint").text_content() for k in ("3A", "3B", "3C"))
        if practice_video:
            assert all(s in page.locator("#hint").inner_text() for s in ("手動選播", "3B-practice.webm", "6 秒"))
    bare.uncheck()
    assert not whole.is_checked() and whole.is_enabled()
    assert devices.is_enabled() and not devices.is_checked()
    if extended:
        assert standard.is_checked() and standard.is_enabled() and ten.is_enabled() and not ten.is_checked()
    check()


def check_room(page, root, out, files, extended=False):
    page.goto(root.as_uri(),wait_until="load")
    policy(page,video=True)
    elements = page.evaluate("""() => {
      const files=new Set();
      for(const attr of ["href","src","poster"]){
        for(const el of document.querySelectorAll("["+attr+"]")){
          const raw=el.getAttribute(attr);
          if(raw.startsWith("#")){
            if(!document.getElementById(raw.slice(1)))throw Error("missing local section");
          }else files.add(raw);
        }
      }
      return [...files];
    }""")
    whole = "onigiri-whole-v2.html" if extended else "onigiri-whole.html"
    folders = room.EXTRA if extended else room.DEFAULTS
    assert set(elements)==files and {whole, "whole-handoff-02/review.html", folders["listening"]+"/index.html"} <= files
    films = files.intersection(room.FILMS)
    opening = room.opening_page(opening_folder(files))
    assert len(files)==21+len(films)+sum(int(extended and item in files) for item in (
        room.REPORT, room.MATCH, room.DELIVERY, opening))
    if opening:
        button = page.locator(f'a[href="{opening}"]')
        assert extended and button.count()==1 and "70 種開獎演繹" in button.inner_text()
    assert page.locator("#auto").count()==int(room.DELIVERY in files)
    assert page.locator(".films").count()==int(bool(films))
    assert page.locator(f'a[href="{room.MATCH}"]').count()==int(room.MATCH in files)
    assert page.locator("a.report").count()==int(room.REPORT in files)
    lab = page.locator(f'a[href="{room.DELIVERY}"]')
    assert lab.count()==int(room.DELIVERY in files)
    if room.DELIVERY in files:
        assert extended and "22 組" in lab.inner_text() and "唔計入五席投票" in lab.locator("..").inner_text()
    if page.locator("#practice-note").count():
        note = page.locator("#practice-note").inner_text()
        assert extended and "只練應急" in note and "一般綵排唔會加入示範片" in note
    # Only check existence and sizes. Never read seat contents or open a vote.
    for link in files:
        target = BASE / room.check_relative(link)
        assert target.resolve()==target and target.is_file() and target.stat().st_size>0
    panels = page.locator(".panel details")
    assert panels.count()==2
    for index,prefix in enumerate(("listen","seat")):
        folder = folders["listening" if index == 0 else "gestures"]
        panel=panels.nth(index)
        panel.locator("summary").click()
        anchors=panel.locator(".seats a")
        assert anchors.count()==5
        for i in range(5):
            item=anchors.nth(i)
            assert item.is_visible() and item.get_attribute("href")==f"{folder}/{prefix}-{i+1}.html"
    layouts(page,out,"room")
    launch_text(page,extended)
    link=page.get_by_role("link",name=re.compile("比較整句演繹"))
    path=BASE/room.check_relative(link.get_attribute("href"))
    report=check_comparison(path,extended)
    video=page.locator("#demo")
    assert video.evaluate("v=>v.paused && !v.autoplay && v.controls")
    assert video.evaluate("""async v=>{
      const poster=new Image();
      poster.src=v.poster;
      await poster.decode();
      v.muted=true;v.volume=0;
      await v.play();
      return poster.naturalWidth>0;
    }""")
    wait_local(page,"""()=>{const v=document.querySelector('#demo');
       return v.videoWidth>0 && v.videoHeight>0 && !v.paused && v.currentTime>.15;}""")
    dimensions=video.evaluate("v=>[v.videoWidth,v.videoHeight]")
    if films:
        assert extended and films==set(room.FILMS)
        first=video.get_attribute("src")
        switches=page.locator(".films a")
        assert switches.count()==4
        for i,wanted in zip((1,2,3,0),(*room.FILMS,first)):
            item=switches.nth(i)
            assert item.get_attribute("href")==wanted
            item.click()
            assert page.url==root.as_uri() and video.evaluate("v=>v.paused && !v.autoplay")
            assert page.locator(".films a[aria-current]").count()==1 and item.get_attribute("aria-current")=="true"
            assert item.get_attribute("data-label")==page.locator(".caption span").inner_text()
            assert item.inner_text() in page.locator("#film-note").inner_text()
            assert video.evaluate("v=>v.src===document.querySelector('.caption a').href")
            assert bool(video.get_attribute("poster")) == (i==0)
            video.evaluate("v=>v.play()")
            wait_local(page,"() => {const v=document.querySelector('#demo'); return v.currentTime>.25 && !v.paused}")
            assert video.evaluate("v=>[v.videoWidth,v.videoHeight]")==[1440,810]
            assert video.evaluate("v=>v.duration>10 && v.duration<86 && !v.error")
            if i==1:
                page.screenshot(path=out/"handoff.png")
    # Keep the first click on-page so the real listener can be observed
    # before navigation destroys the existing player. Do not call pause().
    link.evaluate("a=>a.addEventListener('click',e=>e.preventDefault(),{once:true})")
    link.click()
    assert video.evaluate("v=>v.paused && !v.ended && v.currentTime>0")
    assert page.url==root.as_uri() and page.evaluate("roomProbe.blocked.length===0")
    link.click()
    page.wait_for_url(path.as_uri(),wait_until="load")
    return report,dimensions


def select_group(page, group):
    page.locator("#voices").get_by_role("button",name=VOICES[group["voiceId"]],exact=True).click()
    page.locator("#scenes").get_by_role("button",name=TITLES[group["scene"]],exact=True).click()
    assert page.locator("#voices [aria-pressed=true]").inner_text()==VOICES[group["voiceId"]]
    assert page.locator("#scenes [aria-pressed=true]").inner_text()==TITLES[group["scene"]]
    assert page.locator("#script").text_content()==group["text"]


def fresh_group(page, group):
    n=len(group["versions"])
    assert page.locator("#cards article").count()==n
    assert page.locator("#cards fieldset:disabled").count()==n*4
    assert not page.locator("#cards [aria-pressed=true]").count()
    assert page.locator("#cards .name").all_text_contents()==["版本 "+chr(65+i) for i in range(n)]
    assert page.evaluate("Array.from(document.querySelectorAll('textarea')).every(t=>t.value==='')")
    assert page.locator("#info").inner_text()==f"本組已聽 0 / {n} 段"
    assert page.locator("#privacy").inner_text()=="版本次序已打亂"


def stopped_preview(page):
    page.click("#sequence")
    wait_local(page,"document.querySelector('#clip0')?.classList.contains('active')")
    page.click("#stop")
    wait_local(page,"roomProbe.active===0")
    record,=page.evaluate("roomProbe.audio")
    assert record["cut"] and record["ended"] and page.locator("#stop").is_disabled()
    assert page.locator("#save").is_disabled() and not page.locator("article.active").count()


def synthetic_scores(page, index):
    # Only two mock cards per group receive test values. The marker on every
    # listened card and the temporary profile keep them out of human results.
    scores={}
    fields=page.locator(f"#clip{index} fieldset")
    for axis_index,axis in enumerate(AXES):
        value=axis_index+1
        fields.nth(axis_index).get_by_role("button",name=str(value),exact=True).click()
        scores[axis]=value
    return scores


def export_notes(page, folder, report, phase):
    with page.expect_download() as pending:
        page.click("#save")
    download=pending.value
    assert download.suggested_filename.startswith("audition-"+report["id"][:10]+"-")
    path=folder/f"TEST-ONLY-{phase}.json"
    download.save_as(path)
    download.delete()
    notes=json.loads(path.read_bytes())
    assert notes["format"]=="cantonese-audition-notes-v1" and notes["comparisonId"]==report["id"]
    assert len(notes["groups"])==len(report["groups"])
    return notes


def play_group(page,group,*,notes):
    versions={v["sha256"]:v for v in group["versions"]}
    n=len(versions)
    rows=[]
    for i in range(n):
        card=page.locator(f"#clip{i}")
        assert card.locator("fieldset:disabled").count()==4
        card.locator(".play").click()
        wait_local(page,"""i=>document.querySelector('#clip'+i+' progress').value===1 &&
          !document.querySelector('#clip'+i+' fieldset:disabled') &&
          document.querySelector('#stop').disabled && roomProbe.active===0""",arg=i,timeout=27000)
        playback=page.evaluate("roomProbe.audio.at(-1)")
        assert playback["ended"] and not playback["cut"]
        version=versions.pop(playback["sha256"])
        assert abs(playback["ms"]-version["durationMs"])<=2
        assert card.locator(".detail").text_content()=="已播畢 1 次"
        assert page.locator("#info").inner_text()==f"本組已聽 {i+1} / {n} 段"
        if notes:
            card.locator("textarea").fill(TEST_NOTE)
        rows.append(dict(letter=chr(65+i),sha256=version["sha256"],label=version["label"],
                         completePlays=1,scores={},scoredAfterReveal=False,note=TEST_NOTE if notes else ""))
    assert not versions
    if notes:
        rows[0]["scores"]=synthetic_scores(page,0)
    return rows


def audition(page, report, out, scratch, extended=False):
    policy(page)
    layouts(page,out,"comparison")
    assert page.locator("#save").is_disabled()
    stopped_preview(page)
    expected=[]
    for i,group in enumerate(report["groups"]):
        select_group(page,group)
        fresh_group(page,group)
        clips=play_group(page,group,notes=not extended)
        if i==0 and not extended:
            blind=export_notes(page,scratch,report,"blind")
            assert all(not g["labelsSeen"] and all("label" not in c for c in g["clips"]) for g in blind["groups"])
            assert blind["groups"][0]["clips"]==[{k:v for k,v in c.items() if k!="label"} for c in clips]
        page.click("#reveal")
        assert page.locator("#privacy").inner_text()=="已顯示版本"
        assert page.locator("#cards .name").all_text_contents()==[r["label"] for r in clips]
        assert all(" LUFS" in s and " dBTP" in s for s in page.locator("#cards .detail").all_text_contents())
        if extended:
            assert not page.locator("#cards [aria-pressed=true]").count()
            assert page.evaluate("Array.from(document.querySelectorAll('textarea')).every(t=>!t.value)")
        else:
            clips[1]["scores"]=synthetic_scores(page,1)
            clips[1]["scoredAfterReveal"]=True
        page.click("#reveal")
        assert page.locator("#privacy").inner_text()=="本組曾顯示版本"
        assert page.locator("#cards .name").all_text_contents()==["版本 "+r["letter"] for r in clips]
        expected.append(dict(voiceId=group["voiceId"],scene=group["scene"],labelsSeen=True,clips=clips))
    total=sum(len(g["versions"]) for g in report["groups"])
    select_group(page,report["groups"][0])
    if extended:
        assert page.locator("#counter").inner_text()==f"已評 0 / {total} 段"
    else:
        assert page.locator("#clip0 textarea").input_value()==TEST_NOTE
        assert page.locator("#cards [aria-pressed=true]").count()==8
        assert page.locator("#counter").inner_text()==f"已評 {len(expected)*2} / {total} 段"
        final=export_notes(page,scratch,report,"revealed")
        assert final["groups"]==expected
    probe=page.evaluate("roomProbe")
    assert probe["peak"]==1 and probe["active"]==0 and not probe["blocked"]
    assert len(probe["audio"])==total+1 and all(r["ended"] for r in probe["audio"])
    # This viewer has no import control. Re-open the downloaded JSON ourselves,
    # and check the actual page starts fresh without persisting any test grades.
    page.reload(wait_until="load")
    policy(page)
    for group in report["groups"]:
        select_group(page,group)
        fresh_group(page,group)
    assert page.locator("#save").is_disabled()
    assert page.locator("#counter").inner_text()==f"已評 0 / {total} 段"
    assert page.evaluate("roomProbe.audio.length===0 && roomProbe.blocked.length===0")
    if not extended:
        assert json.loads((scratch/"TEST-ONLY-revealed.json").read_bytes())==final
    return {"groups":len(expected),"recordings":total,"cancelled":1,"notesChecked":not extended,
            "freshOnReopen":True,**({"scoresWritten":0,"downloads":0} if extended else {})}


def verify_documents(browser, context, page, extra):
    # On Edge a download creates a browser_ui target. Playwright exposes
    # this as a URL-less Page too. Verify its type and internal host without
    # allowing any popup, extra website, blank document or file navigation.
    if not extra:
        assert context.pages == [page]
        return False
    assert len(extra)==1 and not extra[0].url and extra[0].opener() is None
    assert set(context.pages)=={page,extra[0]}
    session = browser.new_browser_cdp_session()
    try:
        targets = session.send("Target.getTargets")["targetInfos"]
    finally:
        session.detach()
    docs = [t for t in targets if t["type"]=="page"]
    ui = [urlsplit(t["url"]) for t in targets if t["type"]=="browser_ui"]
    assert len(docs)==1 and docs[0]["url"]==page.url
    assert len(ui)==1 and (ui[0].scheme,ui[0].netloc)==("edge","downloads-hub")
    return True


def run(browser, root, out, files, scratch, extended=False):
    errors=[]
    # Even among local resources only this room, its poster/video and the
    # validated whole-line page may load. All other links stay unopened.
    folders = room.EXTRA if extended else room.DEFAULTS
    allowed={root.as_uri(),(BASE/folders["comparison"]/"review.html").as_uri()}
    allowed.update((BASE/item).as_uri() for item in files if item.endswith((".mp4",".jpg",".png",".webp")))

    def permit(url):
        return url in allowed or url.startswith(("blob:","data:"))

    def intercept(route):
        if permit(route.request.url):
            route.continue_()
        else:
            errors.append("unexpected request")
            route.abort()

    context=browser.new_context(offline=True,permissions=[],accept_downloads=not extended,
                                service_workers="block",bypass_csp=False,locale="zh-HK")
    try:
        context.route("**/*",intercept)
        context.on("request",lambda req: None if permit(req.url) else errors.append("unapproved URL"))
        context.add_init_script(GUARD)
        page=context.new_page()
        page.on("pageerror",lambda exc: errors.append(type(exc).__name__))
        page.on("popup",lambda _:errors.append("unexpected popup"))
        if extended:
            page.on("download",lambda _:errors.append("unexpected download"))
        extra=[]
        context.on("page",lambda opened:extra.append(opened))
        page.set_default_timeout(12000)
        report,dimensions=check_room(page,root,out,files,extended)
        assert not errors,errors
        result=audition(page,report,out,scratch,extended)
        if extended:
            assert not extra
        hub = verify_documents(browser,context,page,extra)
        assert not errors,errors
        return dict(testOnly=True,offline=True,edgeDownloadHub=hub,links=len(files),videoSize=dimensions,videoPause=True,
                    widths=[w for w,_ in SIZES],comparisonId=report["id"],**result)
    finally:
        context.close()


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--extra",action="store_true",help="Ten public groups, no scores or downloads")
    parser.add_argument("--page",type=Path)
    parser.add_argument("--out",type=Path,required=True)
    args=parser.parse_args()
    page = args.page or BASE/(room.EXTRA_NAME if args.extra else "rehearsal-room.html")
    root,out,files=inputs(page,args.out,args.extra)
    extended = "onigiri-whole-v2.html" in files
    out.mkdir(exist_ok=False)
    with tempfile.TemporaryDirectory(prefix="room-TEST-ONLY-") as folder, sync_playwright() as pw:
        scratch=Path(folder).resolve()
        browser=pw.chromium.launch(headless=True,executable_path=str(EDGE) if EDGE.exists() else None,
            downloads_path=scratch,args=["--mute-audio","--disable-background-networking","--disable-sync",
                                        "--disable-component-update","--use-fake-device-for-media-stream"])
        try:
            result=run(browser,root,out,files,scratch,extended)
        finally:
            browser.close()
    with (out/"result.json").open("x",encoding="utf-8") as f:
        json.dump(result,f,ensure_ascii=False,indent=2)
    print("TEST ONLY",json.dumps(result,ensure_ascii=False))


if __name__=="__main__":
    main()
