"""A13/A15/A17. Both operator configurations run all nine modes with synthetic speech."""
import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

from demo import AUDIO, VOICES, load_demo, select_role
from rehearsal import ROOT, Show


BACKUP = "demo-backup-v1"
MODES = {"face", "upper", "full", "live", "manual", "auto", "audio", "video", "human"}


def index(show):
    load_demo(show.temp)
    show_root = show.temp.resolve(strict=True)
    assert show_root.parent == Path(tempfile.gettempdir()).resolve() and show_root.name.startswith("mc-e2e-")
    parent = show_root / "data/audio_cache/packs"
    root = parent / ("edge-" + BACKUP)
    assert root.resolve(strict=True) == root
    manifest = json.loads((root/"manifest.json").read_bytes())
    assert manifest["version"] == BACKUP and manifest["synthetic"] is True
    assert manifest["channel"] == "edge" and len(manifest["entries"]) == 84
    assert not (parent/"edge-synthetic-1").exists()
    unique = {}
    for entry in manifest["entries"]:
        path = root/"audio"/(entry["sha256"]+".mp3")
        assert entry["voiceId"] in VOICES and entry["ext"] == "mp3"
        assert path.resolve(strict=True) == path and sha256(path.read_bytes()).hexdigest() == entry["sha256"]
        unique.setdefault(entry["sha256"],entry)
    assert len(unique) == 72
    labels = Counter(row["voiceId"] for row in unique.values())
    assert set(labels.values()) == {36} and len(labels)==2
    # Decode the actual files through the projection's endpoint. Do not
    # connect a second audio output or a speaker. Reject silence or the
    # single-frequency fixture tone even if the manifest looks correct.
    paths = [AUDIO+"packs/edge-"+BACKUP+"/audio/"+digest+".mp3" for digest in unique]
    checks = show.stage.evaluate("""async paths=>{
      const ctx=new OfflineAudioContext(1, 4800, 24000), output=[];
      for(const p of paths) {
        const r=await fetch(p);
        if(!r.ok) throw Error('Missing isolated backup audio');
        const clip=await ctx.decodeAudioData(await r.arrayBuffer());
        const y=clip.getChannelData(0);
        let energy=0,peak=0,bin=0;
        const k=2*Math.cos(2*Math.PI*440/clip.sampleRate);
        for(let j=0;j+1200<=y.length;j+=1200) {
          let a=0,b=0;
          for(let i=j;i<j+1200;i++) {
            const next=k*a-b+y[i]; b=a; a=next;
            energy+=y[i]*y[i]; peak=Math.max(peak,Math.abs(y[i]));
          }
          bin+=2*(a*a+b*b-k*a*b)/1200;
        }
        if(!(clip.duration>.28 && energy>0 && peak>.003 && bin/energy<.8))
          throw Error('Empty clip or fixture tone');
        output.push(Math.round(clip.duration*1000));
      }
      return output;
    }""",paths)
    assert len(checks)==72
    show.note("72 speech MP3 files decoded for 84 fictional backup cues",
              shortestMs=min(checks),longestMs=max(checks))
    return unique


def crew(show):
    d = show.api()["director"]
    assert d["rehearsal"] == dict(demoVoices=True,demoBackup=True,enableDevices=True)
    assert not show.api()["records"] and not show.api()["round"]
    assert "備援為測試音" not in show.admin.locator("#mc-controls").inner_text()
    assert "粵語備播" in show.admin.locator("#mc-controls").inner_text()
    recordings = index(show)
    show.preload_tracking()
    show.fake_mic()
    show.prepare_video()
    sessions = show.measurements["crew"] = []
    stage = show.stage
    active = []
    def receive(response):
        path = urlsplit(response.url).path
        if path.startswith(AUDIO):
            active.append((response.status,path))
    stage.on("response",receive)

    for n,voice in enumerate(("female_lively","male_host"),1):
        if n == 2:
            show.extra_pages()
        operator = show.admin if n==1 else show.assistant
        source = "admin" if n==1 else "second"
        show.note("Full operator walk-through", consoles=n, voice=voice)
        select_role(show,(voice,"warm","happy"))
        summary=dict(consoles=n,voice=voice,switches=[],reads=0,backup=0,panic=0)
        sessions.append(summary)

        def key(letter):
            show.spin("Shift+"+letter,operator)

        def mode(name):
            result = show.change_mode(name,source)
            assert show.api()["avatar"]["voiceId"] == voice
            summary["switches"].append(result)

        def award(backup):
            start = len(active)
            event_start = len(show.get_log())
            show.present("B2")
            show.wait_playing("name",12,0)
            stage.wait_for_function("document.querySelector('#awardGrid .is-speaking-highlight .winner-name')?.textContent==='小青'")
            if not backup:
                key("M")
                queued=show.wait_mc(lambda d:d["pendingLive"], 2,"takeover while reading first name")
                assert queued["progress"]["next"]==0
                speaking=show.wait_mc(lambda d:d["live"]=="on",12,"live after first name")
                assert speaking["progress"]["next"]==1 and not speaking["active"]
                assert show.api()["avatar"]["activeAwardHighlightIndex"]==-1
                stage.wait_for_function("measurements.levels.at(-1)?.audible===true")
                key("B")
            show.wait_playing("name",14,1)
            stage.wait_for_function("document.querySelector('#awardGrid .is-speaking-highlight .winner-name')?.textContent==='天天'")
            if backup:
                stage.wait_for_function("document.querySelector('#avatarStageSlot').classList.contains('is-hidden')")
                show.shot(f"spoken-backup-{n}")
            show.wait_mc(lambda d:d["progress"]["next"]==2 and not d["active"],14,"two names complete")
            events = show.get_log()[event_start:]
            plays=[e for e in events if e.get("type")=="play" and e.get("name")]
            assert len(plays)==2 and all(e["voiceId"]==voice for e in plays)
            assert len({e["cueId"] for e in plays})==2
            assert sum(e.get("event")=="ended" and not e.get("retry") for e in events)==2
            assert len(active)-start==2, active[start:]
            for status,path in active[start:]:
                assert status==200
                if backup:
                    assert path.startswith(AUDIO+"packs/edge-"+BACKUP+"/audio/") and path.endswith(".mp3")
                    item = recordings[Path(path).stem]
                    assert item["voiceId"] == voice and item["category"]=="award-winner"
                    summary["backup"]+=1
                else:
                    assert "/packs/roles-demo-speech-v1/audio/" in path and path.endswith(".wav")
                    summary["reads"]+=1
            show.clean_exit()
            show.until(lambda s:s["stageMode"]=="lottery")

        show.wait_mc(lambda d:d["stage"]["rigReady"], 20, "visible portrait")
        before=show.rig().evaluate("captureLog.length")
        mode("live")
        stage.wait_for_function("measurements.levels.at(-1)?.audible===true")
        for area in ("face","upper","full"):
            mode(area)
            assert show.rig().evaluate("cameraTracks.filter(t=>t.readyState==='live').length")==1
            state=show.api()["director"]
            assert state["live"]=="on" and state["stage"]["cameraActive"]
        assert show.rig().evaluate("captureLog.length")==before+1
        mode("manual")
        stage.wait_for_function("testTracks.every(t=>t.readyState==='ended')")
        show.rig().wait_for_function("cameraTracks.every(t=>t.readyState==='ended')")
        key("C")
        show.wait_playing("insert")
        assert not show.wait_idle(15)["failed"]
        mode("auto")
        award(False)
        mode("audio")
        award(True)
        mode("video")
        show.video("load-play",filename="demo.webm",mode="fullscreen",loop=True,muted=False)
        show.wait_video()
        if n==2:
            show.preview.wait_for_function("document.querySelector('#stageVideo').muted")
        show.video("stop")
        show.until(lambda s:not s["videos"]["active"]["active"])
        mode("human")
        show.awards_still("B1",1)
        show.api("/admin/avatar/control",{"action":"takeover"},400)
        assert not show.get_log("levels")[-1]["audible"]
        show.clean_exit()
        mode("manual")
        show.wait_mc(lambda d:d["stage"]["rigReady"], 20,"remount")
        key("C")
        show.wait_playing("insert")
        stage.wait_for_function("measurements.levels.at(-1)?.audible===true")
        key("X")
        show.until(lambda s:not s["avatar"]["enabled"] and s["director"]["mute"]=="confirmed")
        stage.wait_for_function("measurements.levels.at(-1)?.audible===false")
        show.click("restore",operator)
        state=show.until(lambda s:s["avatar"]["enabled"] and s["director"]["paused"])
        assert not state["director"]["active"] and state["director"]["live"]=="off"
        summary["panic"]+=1
        mode("auto")
        show.wait_mc(lambda d:d["stage"]["rigReady"],20,"manual restoration")
        assert {r["mode"] for r in summary["switches"]}==MODES
        assert not show.api()["records"] and not show.api()["round"]
        for label, page in show.pages.items():
            if page!=stage:
                assert not show.get_log("media",page) and not show.get_log("levels",page)
                assert page.evaluate("!window.masterMonitor"),label
        assert "DRY BYPASS" not in show.get_log("media")
        show.note("Nine modes, one camera open, handover, spoken backup, movie, panic and restore",
                  consoles=n, actualVoice=voice, roleNames=summary["reads"], backupNames=summary["backup"])


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out",type=Path,required=True)
    parser.add_argument("--dist",type=Path,default=ROOT/"artifacts/e2e-static")
    parser.add_argument("--studio",type=Path,default=ROOT.parent/"langcore-live2d-studio")
    parser.add_argument("--voice-python",type=Path,default=ROOT/"artifacts/mc-onnx/Scripts/python.exe")
    args=parser.parse_args()
    if not __debug__ or (ROOT/"artifacts").resolve() not in args.out.resolve().parents or args.out.resolve()!=args.out.absolute():
        raise ValueError("Use a new folder under artifacts with checks enabled")
    args.out.mkdir(exist_ok=False)
    options=SimpleNamespace(**vars(args),suite="crew",gpu="default",normal=True,
                            mic_wav=None,inference="cpu",default_camera=False)
    with tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp,sync_playwright() as pw:
        show=Show(options,temp)
        ok=False
        try:
            show.launch(pw,with_rig=True,voice=True)
            crew(show)
            assert not show.errors,show.errors[:3]
            ok=True
            show.note("ok")
        finally:
            try:
                show.report(ok)
                if hasattr(show,"browser"):
                    show.browser.close()
            finally:
                show.close()


if __name__=="__main__":
    main()
