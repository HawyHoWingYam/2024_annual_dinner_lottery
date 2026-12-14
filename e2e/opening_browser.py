"""Exercise the actual local opening player and stage cue analysis with synthetic WAVs only."""
import argparse
import json
from pathlib import Path
import sys

from playwright.sync_api import sync_playwright

if __package__:
    from .local_page import wait_local
else:
    from local_page import wait_local

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT/"server/scripts"))
try:
    import opening_compare as lab
finally:
    sys.path.pop(0)

EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
SIZES = ((1440, 960), (960, 900), (390, 844))
ANALYSIS = ROOT/"product/src/lottery/cueBeats.cjs"
SIDES = ("baseline", "whole")


def same_page(raw, data):
    """Recreate all code from the checked-in player template before loading a local file."""
    head, tail = lab.TEMPLATE.read_text(encoding="utf-8").split("__OPENING_DATA__")
    assert raw.startswith(head.encode()) and raw.endswith(tail.encode())
    blob = json.loads(raw[len(head.encode()):-len(tail.encode())])
    assert lab.page(data, blob["media"]) == raw
    assert len(data["rows"]) == len(lab.ROLE) == 70
    for row, public in zip(data["rows"], blob["rows"], strict=True):
        assert "adjustment" not in public["baseline"]
        edit = public["whole"]["adjustment"]
        assert edit == row["whole"]["adjustment"]
        assert edit is None or (type(edit["adjustmentMs"]) is int and
                                0 <= edit["breathMs"] < edit["answerMs"])
    original = {r["baseline"]["sha256"] for r in data["rows"]}
    whole = {r["whole"]["sha256"] for r in data["rows"]}
    assert len(whole) == 70 and original.isdisjoint(whole)
    assert set(blob["media"]) == original | whole
    return len(blob["media"])


def verify(source, out):
    if not __debug__:
        raise ValueError("Checks require Python without -O")
    source = lab.path_for(source, "opening-lab")
    out = lab.path_for(out, "opening-ui", create=True)
    raw = lab.compare.bounded(source/"index.html", lab.LIMIT)
    doc = lab.compare.read_json(source/"metrics.json")
    assert doc["format"] == lab.FORMAT and doc["synthetic"] is True
    assert doc["reviewStatus"] == "synthetic-unreviewed" and doc["group"] is None
    assert doc["pageSha256"] == lab.sha(raw) and doc["data"]["line"] == lab.LINE
    assert [lab.receipt(role) for role in lab.ROLE] == [
        {k:row[k] for k in ("voiceId", "personality", "emotion")} for row in doc["data"]["rows"]]
    total = same_page(raw, doc["data"])
    return source/"index.html", out, doc, total


# Exercise the real production audio-buffer parser in the browser's decoding
# environment. A missing boundary should keep the authored move intact.
CHECK = r"""async () => {
    const module = {exports: {}};
    __BEAT_ANALYSIS__
    const data=JSON.parse(document.getElementById('payload').textContent);
    const $ = id => document.getElementById(id);
    const ac=new OfflineAudioContext(1,1,24000);
    const check = (ok, what) => { if (!ok) throw Error(what) };
    const rows=[];
    for (const row of data.rows) {
      const named = [row.voiceId,row.personality,row.emotion];
      for (const [i,axis] of ['voice','personality','emotion'].entries()) {
        const pick = $(axis).querySelector('button[data-id="'+named[i]+'"]');
        pick.click();
        check(pick.getAttribute("aria-pressed")==='true', axis);
      }
      const seen=new Set();
      for (const button of ['playA','playB']) {
        $(button).click();
        const uri=$('player').getAttribute('src');
        check(typeof uri==='string' && uri.startsWith("data:audio/wav;base64,"),button);
        const match = ['baseline','whole'].find(kind => uri.split(",")[1] === data.media[row[kind].sha256]);
        check(match, 'wrong role');
        seen.add(match);
        $('stop').click();
        check($('reveal').disabled && $('player').paused && !$('player').hasAttribute('src'),'stop');
      }
      check(seen.size===2,'duplicate source');
      for (const side of ['baseline','whole']) {
        const take=row[side];
        const bytes=Uint8Array.from(atob(data.media[take.sha256]), x=>x.charCodeAt(0));
        const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
            b=>b.toString(16).padStart(2,'0')).join('');
        check(digest===take.sha256,'hash');
        const pcm=await ac.decodeAudioData(bytes.buffer);
        check(pcm.numberOfChannels===1 && pcm.sampleRate===24000 &&
              Math.abs(pcm.duration*1000-take.durationMs)<=1, 'duration');
        const cue={phrase:'auto_open',motionPreset:'roof_open_hype',text:data.line,
          segments:[{lang:'yue',text:data.line,startMs:0,endMs:take.durationMs}]};
        for (const field of ['nameReading','live','silent','noRig']) {
          check(!module.exports.decodedMotion({...cue,[field]:true},pcm),field);
        }
        const motion=module.exports.decodedMotion(cue,pcm);
        const lips=motion?.segments?.[0]?.visemes;
        if (lips) {
          check(lips.map(x=>x.viseme).join('')==='OOAIAAOOE' && lips[2].endMs===motion.marks.breath &&
            lips[3].startMs===motion.marks.answer && lips.every((v,i)=>v.startMs>=0 &&
            v.endMs<=take.durationMs && v.endMs-v.startMs>=40 && (!i || v.startMs>=lips[i-1].endMs)),
            'vowels');
        }
        if (motion) check(motion.frames.length>=4 && motion.frames.every((x,i)=>x.t>=0 &&
          x.t*1000<=take.durationMs+1 && (!i || x.t-motion.frames[i-1].t>=.089)), 'pose time');
        rows.push({role:named.join('/'),side,frames:motion?.frames.length||0,
          vowels:lips?.length||0,expected:[take.breathMs,take.answerMs],
          measured:motion?[motion.marks.breath,motion.marks.answer]:[null,null]});
      }
    }
    $('voice').firstElementChild.click();
    $('personality').firstElementChild.click();
    $('emotion').querySelector('[data-id="excited"]').click();
    $('shuffle').click();
    window.observed=[];
    // A cancelled player may be retired to isolate pending media events.
    document.addEventListener('playing',event=>{
      const player=event.target;
      if(player!==$('player')) return;
      const content=player.getAttribute("src")?.split(",")[1];
      const entry=Object.keys(data.media).find(key=>data.media[key]===content);
      window.observed.push({sha:entry,rate:player.playbackRate,status:$('status').textContent});
    },true);
    return rows;
}"""


def layouts(page, out, state):
    for width, height in SIZES:
        page.set_viewport_size(dict(width=width, height=height))
        page.evaluate("scrollTo(0,0)")
        assert page.evaluate("""() => {
          const w=document.documentElement.clientWidth;
          return document.documentElement.scrollWidth <= w && [...document.querySelectorAll('button')]
            .every(b=>{const r=b.getBoundingClientRect();
              return !r.width || r.width>=40 && r.height>=40 && r.left>=0 && r.right<=w+1 &&
                b.scrollWidth<=b.clientWidth+1;
            });
        }"""), (state, width)
        page.screenshot(path=out/f"{state}-{width}.png", full_page=True)
    page.set_viewport_size(dict(width=SIZES[0][0], height=SIZES[0][1]))


def exercise(page, out, data):
    def click(name):
        page.locator("#"+name).click()

    def locked():
        assert page.locator("#reveal").is_disabled() and page.locator("#revealGuess").is_disabled()
        assert not page.locator("#resultA strong,#resultB strong,#guessResult strong").count()
        assert not page.locator(".treatment").count()

    def treatment(clip):
        text = "已配平音量"
        if "adjustment" not in clip:
            return text
        if clip["adjustment"] is None:
            return text + "，重音同停頓未修整"
        ms = clip["adjustment"]["adjustmentMs"]
        delta = f"+{ms}" if ms > 0 else str(ms)
        return text + f"，已修整重音，停頓調整 {delta} 毫秒"

    def still():
        assert page.evaluate("""() => {
          const p=document.querySelector('audio');
          return p.paused && !p.hasAttribute('src') && document.getElementById('stop').disabled;
        }""")

    def playing(button):
        click(button)
        wait_local(page, """() => {
          const p=document.querySelector('audio');
          return !p.paused && p.currentTime>.08 && !document.getElementById('stop').disabled;
        }""")

    def skip_tail():
        page.evaluate("""() => {
          const p=document.getElementById('player');
          p.currentTime=p.duration-.05;
        }""")
        wait_local(page, "()=>document.getElementById('status').textContent.includes('由頭聽')")
        still()
        locked()

    def listen(button, count):
        page.evaluate("window.observed=[]")
        playing(button)
        locked()
        wait_local(page, """() => document.getElementById('progress').value===1 &&
          document.getElementById('status').textContent.startsWith('已聽完')""", timeout=10000*count+10000)
        still()
        observed = page.evaluate("window.observed")
        assert len(observed) == count and all(x["rate"] == 1 and x["sha"] for x in observed), count
        return [x["sha"] for x in observed]

    assert page.locator("#app").is_visible() and page.locator("#problem").is_hidden()
    script = CHECK.replace("__BEAT_ANALYSIS__", ANALYSIS.read_text(encoding="utf-8"))
    results = page.evaluate(script)
    assert len(results) == 140
    locked()
    layouts(page, out, "blind")
    playing("playAB")
    page.keyboard.press("Escape")
    still()
    locked()
    playing("playA")
    click('voice [data-id="male_host"]')
    still()
    locked()
    playing("playAB")
    page.evaluate("""() => {
      Object.defineProperty(document,'hidden',{value:true,configurable:true});
      document.dispatchEvent(new Event('visibilitychange'));
      delete document.hidden;
    }""")
    still()
    locked()
    playing("playA")
    page.evaluate("document.querySelector('audio').currentTime=.6")
    wait_local(page, "()=>document.getElementById('status').textContent.includes('由頭聽')")
    still()
    locked()
    playing("playAB")
    skip_tail()
    assert page.locator("#stateA").text_content() == page.locator("#stateB").text_content() == "未聽"
    playing("playA")
    page.evaluate("""() => {
      const cancelled=document.getElementById('player');
      cancelled.currentTime=cancelled.duration-.05;
      document.getElementById('playB').click();
      // Simulate a delayed seek notification from the interrupted A.
      cancelled.dispatchEvent(new Event('seeking'));
    }""")
    wait_local(page, """() => {
      const p=document.getElementById('player');
      return !p.paused && p.currentTime>.08 && document.getElementById('stateB').textContent==='播放中';
    }""")
    skip_tail()
    assert page.locator("#stateB").text_content() == "未聽"
    click('personality [data-id="calm"]')
    click('emotion [data-id="tense"]')
    bank = {x["emotion"]:x for x in data["rows"] if x["voiceId"]=="male_host" and x["personality"]=="calm"}
    clips = {row[side]["sha256"]:row[side] for row in bank.values() for side in SIDES}
    pair = {bank["tense"][side]["sha256"]:label for side,label in zip(SIDES,("原節奏版","AI 全句版"))}
    heard = listen("playAB", 2)
    assert set(heard) == set(pair)
    click("reveal")
    assert [page.locator("#result"+k+" strong").text_content() for k in "AB"] == [pair[sha] for sha in heard]
    assert [page.locator("#result"+k+" .treatment").text_content() for k in "AB"] == [
        treatment(clips[sha]) for sha in heard]
    layouts(page, out, "answers")
    click("shuffle")
    locked()
    assert listen("playB", 1)[0] in pair
    locked()
    assert page.locator("#stateB").text_content().startswith("已聽")
    playing("playA")
    skip_tail()
    assert page.locator("#stateA").text_content() == "未聽"
    assert page.locator("#stateB").text_content().startswith("已聽")
    click("mode-sequence")
    click('sequenceEmotion [data-id="neutral"]')
    assert page.locator("#playSelected").is_disabled()
    click('sequenceEmotion [data-id="tense"]')
    click('sequenceEmotion [data-id="touched"]')
    click('sequenceEmotion [data-id="neutral"]')
    assert page.locator("#sequenceOrder").text_content() == "興奮 → 緊張 → 感動"
    assert "三種" in page.locator("#status").text_content()
    layouts(page, out, "sequence")
    assert listen("playSelected", 3) == [bank[k]["whole"]["sha256"] for k in ("excited","tense","touched")]
    all_takes = {bank[x["id"]]["whole"]["sha256"]:x["label"] for x in data["emotions"]}
    assert listen("playSeven", 7) == list(all_takes)
    playing("playSeven")
    click("mode-guess")
    still()
    locked()
    playing("playGuess")
    skip_tail()
    assert page.locator("#guessResult").is_hidden()
    guesses = []
    for _ in range(2):
        guess = listen("playGuess", 1)[0]
        assert guess in all_takes and guess not in guesses
        guesses.append(guess)
        assert page.locator("#guessResult").is_hidden()
        click("revealGuess")
        assert page.locator("#guessResult strong").text_content() == all_takes[guess]
        assert page.locator("#guessResult .treatment").text_content() == treatment(clips[guess])
        click("newGuess")
        locked()
    layouts(page, out, "guess")
    click("mode-compare")
    still()
    locked()
    return results


def run(browser, source, out, data):
    errors = []
    context = browser.new_context(offline=True, permissions=[], accept_downloads=False,
                                  locale="zh-HK", service_workers="block", bypass_csp=False,
                                  viewport=dict(width=SIZES[0][0], height=SIZES[0][1]))

    def restrict(route):
        if route.request.url == source.as_uri():
            route.continue_()
        else:
            errors.append("unexpected request")
            route.abort()

    try:
        context.route("**/*", restrict)
        context.on("request", lambda r: None if r.url == source.as_uri() else errors.append("unexpected resource"))
        page = context.new_page()
        page.set_default_timeout(10000)
        page.on("pageerror", lambda exc: errors.append(str(exc)[:160]))
        for event in ("popup", "download", "websocket"):
            page.on(event, lambda _, name=event: errors.append(name))
        page.goto(source.as_uri(), wait_until="load", timeout=30000)
        assert not errors, errors
        result = exercise(page, out, data)
        assert page.url == source.as_uri() and context.pages == [page] and not errors, errors
        return result
    finally:
        context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    source, out, doc, unique = verify(args.source, args.out)
    out.mkdir(exist_ok=False)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, executable_path=str(EDGE) if EDGE.is_file() else None,
            args=["--mute-audio", "--disable-background-networking", "--disable-sync",
                  "--disable-component-update", "--use-fake-device-for-media-stream"])
        try:
            rows = run(browser, source, out, doc["data"])
        finally:
            browser.close()
    report = dict(pageSha256=doc["pageSha256"], parserSha256=lab.sha(ANALYSIS.read_bytes()),
                  readings=len(rows), uniqueWavs=unique, widths=[w for w,_ in SIZES],
                  normalSpeedPlaybacks=15, synthetic=True, votes=0, motion={})
    for side in SIDES:
        takes = [r for r in rows if r["side"]==side]
        measured = [r for r in takes if r["frames"]]
        mismatches = [r for r in measured if None not in r["expected"] and
                      abs(r["measured"][1]-r["expected"][1])>80]
        report["motion"][side] = dict(cues=len(takes), adaptive=len(measured),
            nineVowels=sum(r["vowels"]==9 for r in takes), answerDiffOver80Ms=len(mismatches))
    with (out/"result.json").open("x", encoding="utf-8") as stream:
        json.dump(dict(**report, rows=rows), stream, ensure_ascii=False, indent=2)
    print("TEST ONLY", json.dumps(report,ensure_ascii=False))


if __name__ == "__main__":
    main()
