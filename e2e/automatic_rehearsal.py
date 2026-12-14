"""Run two isolated automatic shows, switching roles only between completed rounds."""

import argparse
from hashlib import sha256
from pathlib import Path
import shutil
import sys
import tempfile
import unicodedata
from types import SimpleNamespace
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

from console_status import header, verify_idle, verify_round
from demo import AUDIO, VOICES, ROLES, role, select_role
from dress import check_output, check_records
from rehearsal import ROOT, Show
from showcase import encode, record_projection
from whole import ACTOR, ARTIFACTS, BACKUP, OUTPUT, read_json, speech_spans, check_rhythm

V2, V3 = "demo-whole-v2", "demo-whole-v3"
AUTO = {
    "auto_open": "lottery_open_P3", "auto_multi": "lottery_congrats_multi_P3",
    "auto_redraw": "lottery_redraw_P3", "auto_single": "lottery_congrats_single_P3",
    "auto_cover": "award_cover_B1",
}


def check_library(show):
    """Compare every use, including other emotions, the 40 names and the backup."""
    root = show.temp.resolve(strict=True)
    assert root.parent == Path(tempfile.gettempdir()).resolve() and root.name.startswith("mc-e2e-")
    assert show.args.suite == "automatic" and urlsplit(show.url).hostname == "127.0.0.1"
    assert (root/"synthetic.only").read_text() == "isolated" and (root/"demo-voices").read_text() == V3
    cache = root/"data/audio_cache"
    assert (cache/".synthetic-testing").read_text() == "synthetic"
    assert read_json(cache/"packs"/("edge-"+BACKUP)/"manifest.json") == read_json(ARTIFACTS/BACKUP/"manifest.json")
    base_path = ARTIFACTS/V2/"manifest.json"
    base = read_json(base_path)
    pack = read_json(cache/"packs"/("roles-"+V3)/"manifest.json")
    assert pack == read_json(ARTIFACTS/V3/"manifest.json")
    assert pack["synthetic"] is True and pack["reviewStatus"] == "synthetic-unreviewed"
    assert pack["automatic"]["baseManifestSha256"] == sha256(base_path.read_bytes()).hexdigest()
    assert pack["whole"] == base["whole"]
    assert pack["planHash"] == base["planHash"]
    assert len(pack["roles"]) == 70 and {role(r) for r in pack["roles"]} == ROLES
    receipts = {(c["voiceId"],c["scene"]): c for c in pack["automatic"]["replacements"]}
    assert set(receipts) == {(v, s) for v in VOICES for s in AUTO}
    assert len({r["sha256"] for r in pack["entries"]}) == 802
    by_key, speakers = {}, {}
    modified = names = 0
    for old, row in zip(base["entries"], pack["entries"], strict=True):
        v, trait, mood = role(row)
        key = row["key"]
        if row["category"] == "award-winner":
            names += 1
            if row["text"] == "活動策劃部，小青！":
                speakers[v] = row
        if (trait,mood,key) == ("lively","excited","soundboard_void_redraw"):
            by_key[v,key] = row
        if (trait, mood) == ("lively","excited") and key.startswith(("lottery_","award_cover_")):
            assert old["sha256"] != row["sha256"] and row["timingSource"] == "estimated"
            assert all(old[k] == row[k] for k in old
                       if k not in ("sha256","timingSource","durationMs","approval","segments"))
            receipt, = [c for (voice,_),c in receipts.items() if v == voice and key in c["keys"]]
            assert receipt["sha256"] == row["sha256"] and receipt["previousSha256"] == old["sha256"]
            by_key[v,key] = row
            modified += 1
        else:
            assert old == row
    assert len(pack["entries"]) == 1580 and modified == 32 and names == 40
    for (voice,scene), receipt in receipts.items():
        assert receipt["sha256"] == by_key[voice,AUTO[scene]]["sha256"]
    assert set(speakers) == set(VOICES)
    return by_key, speakers


def play_sequence(show, first, second):
    stage, admin = show.stage, show.admin

    def draw(host, count, switch=False):
        show.note("Ten winners" if switch else "One redraw", voice=host)
        admin.wait_for_function("!document.querySelector('#mc-draw').disabled")
        show.spin("Shift+D",admin)
        show.wait_playing("opening",12)
        if switch:
            admin.select_option("#aimc-voice-select",second)
            show.wait_mc(lambda d:d["pendingRole"] and d["pendingRole"]["voiceId"]==second,6,"pending role")
        held = show.until(lambda s:s["round"] and s["round"]["revealedAt"] and
                          s["director"]["stage"]["phase"]=="holding",25,"reveal")
        assert held["avatar"]["voiceId"] == host
        assert bool(held["director"]["pendingRole"]) == switch
        result = show.api("/rounds/"+held["round"]["roundId"])
        assert result["prize"]["isRedraw"] == (not switch) and len(result["winners"]) == count
        check_records(held["records"],10,0 if switch else 1)
        show.wait_playing("congrats",12)
        assert not show.wait_idle(12)["failed"]
        verify_round(show,held,"P3","已揭曉")
        show.geometry(count,"#winnerGrid",label="automatic")
        shown = stage.locator("#winnerGrid .winner-name").all_text_contents()
        assert [s.strip() for s in shown] == [w["name"] for w in result["winners"]]
        show.spin("Shift+I",admin)
        stage.wait_for_timeout(1120)
        show.spin("Shift+G",admin)
        end = show.until(lambda s:s["round"]["status"]=="completed",12,"dismiss")
        assert end["avatar"]["voiceId"] == second and not end["director"]["pendingRole"]
        assert end["records"] == held["records"]
        verify_idle(show,end)
        return end

    stage.wait_for_timeout(880)
    first_end = draw(first, 10, switch=True)
    # This scratch server owns three synthetic prizes and 32 fake participants.
    # Never point this request at the event server.
    victim = first_end["records"][2]
    show.api("/admin/void", {"recordId":victim["recordId"],"selectForRedraw":True,
                              "expectedVersion":first_end["version"]})
    show.until(lambda s:s["selectedPrizeId"] == "P3")
    admin.wait_for_function("document.querySelector('#mc-round-text').textContent.includes('下午茶')")
    show.wait_playing("void",10)
    prompt = show.api()
    assert prompt["drawBlocked"] and prompt["avatar"]["voiceId"] == second
    assert prompt["voidPrompt"] == "auto" and prompt["selectPrizeBlocked"]
    admin.wait_for_function("""() => {
        const choices = [...document.querySelectorAll('[data-action="select-prize"]')];
        return choices.length && choices.every(b => b.disabled) &&
          document.querySelector('#mc-draw').disabled &&
          document.querySelector('#mc-callout').textContent.includes('補抽提示中');
    }""")
    switch = show.api("/admin/select-prize", dict(prizeId="P1", expectedVersion=prompt["version"],
                      expectedServerEpoch=prompt["serverEpoch"], expectedNextRoundId=prompt["nextRoundId"]), expected=409)
    assert switch["code"] == "VOID_PROMPT_ACTIVE" and show.api()["selectedPrizeId"] == "P3"
    # An impatient press on a stale client must not commit the next round,
    # stop the announcement or reserve a draw that will run on its own.
    early = show.api("/draw", dict(requestId="synthetic-early", prizeId="P3",
                                   roundId=prompt["nextRoundId"],expectedVersion=prompt["version"]),expected=409)
    assert early["code"] == "VOID_PROMPT_ACTIVE"
    assert not show.wait_idle(20)["failed"]
    admin.wait_for_function("""() => [...document.querySelectorAll('[data-action="select-prize"]')]
        .some(b => !b.disabled && !b.title)""")
    updated = show.api()
    assert not updated["drawBlocked"]
    for key in ("records","nextRoundId","round","version"):
        assert updated[key] == prompt[key]
    stage.wait_for_timeout(440)
    end = draw(second, 1)
    assert sum(r["status"]=="VOIDED" and r["recordId"]==victim["recordId"] for r in end["records"])==1

    show.note("Award cover then one clear name", voice=second)
    admin.locator('[data-action=award-present][data-section-id=B1][data-skip-cover=false]').click(no_wait_after=True)
    show.wait_playing("cover",10)
    state = show.wait_idle(18)
    assert not state["failed"] and state["progress"]["step"]=="cover"
    stage.wait_for_timeout(540)
    admin.locator('#live-dock [data-action="award-nav"][data-nav-action="reveal"]').click(no_wait_after=True)
    show.wait_playing("name",12)
    assert not show.wait_idle(15)["failed"]
    stage.wait_for_function("document.querySelector('#awardGrid .winner-name')?.textContent.trim()==='小青'")
    show.spin("Shift+O",admin)
    stage.wait_for_timeout(1300)
    assert show.api()["records"] == end["records"] and not show.get_log("media",admin)
    assert not show.get_log("media") and not show.rig().evaluate("captureLog.length")


def check_invitation(wav, row, actor):
    """Use the measured WAV gap and actual WebGL pose. Never infer success from a keyframe."""
    spans = speech_spans(wav)
    text = row["spokenText"]
    first = text.index("！")
    cover = row["key"].startswith("award_cover_")
    assert len(spans) >= 2, (row["key"], spans)
    start, end = spans[0][0], spans[-1][1]
    breaths = [(second[0]-one[1], second[0]) for one,second in zip(spans,spans[1:])
               if one[1]-start >= first*100 and second[0]-one[1]>=100 and
               530 <= second[0]-start <= min(first*370+630,(end-start)*(.50 if cover else .66))
               and end-second[0] >= (1600 if cover else 800)]
    assert breaths, (row["key"], spans)
    main = max(breaths, key=lambda gap:gap[0])[1]
    shapes = actor["vowels"]
    # 㗎 in "份禮物係你㗎喇" belongs to CJK Extension A (outside U+4E00–U+9FFF).
    syllables = sum(unicodedata.name(c,"").startswith("CJK UNIFIED IDEOGRAPH-") for c in text)
    assert len(shapes)==syllables, (row["key"], syllables, shapes)
    assert abs(shapes[first]["startMs"]-main) <= 40 and actor["keys"] == 11
    assert all(0 <= m["startMs"] < m["endMs"] <= row["durationMs"] and m["viseme"] in "AEIOU" for m in shapes)
    assert all(a["endMs"] <= b["startMs"] for a,b in zip(shapes,shapes[1:]))
    assert actor["rounded"] and actor["spread"], (row["key"],actor["rounded"],actor["spread"])
    samples = actor["positions"]
    # Held objects limit the wrist travel. In all cases the head must lift
    # and the free arm clear the midpoint of its own visible range.
    floor = actor["armMin"]+(actor["armMax"]-actor["armMin"])*.56
    assert actor["armMax"]-actor["armMin"]>.12
    assert any(t<main and pitch<0 for t,pitch,_ in samples)
    possible = [t for t,pitch,arm in samples if main-100<=t<=main+300 and pitch>4 and arm>floor]
    assert possible, (row["key"],spans,[(t,round(h,2),round(a,2)) for t,h,a in samples if abs(main-t)<180])
    delta = min(possible)-main
    assert -100<=delta<=150, (row["key"],delta)
    return dict(voiceMs=main, poseMs=min(possible), deltaMs=delta, drawings=len(shapes),
                rounded=actor["rounded"], spread=actor["spread"])


def confirm(show, responses, rows):
    """Verify the HTTP bytes, decoder, post-gain signal, frame ownership and body of each line."""
    assert len(responses) == len(rows) == 7, (len(responses),len(rows))
    audio = show.stage.evaluate("wholeAudio")
    assert len(audio["plays"]) == 7 and not audio["active"] and audio["peakActive"] == 1
    actor = show.rig().evaluate("wholeActor")
    assert not actor["overlap"] and len(actor["cues"]) == 7
    events = show.get_log()
    assert not any(e.get("type")=="live-start" or e.get("event") in ("failed","muted","live-error")
                   for e in events)
    plays = [e for e in events if e.get("type") == "play"]
    assert len(plays) == 7
    cut = events.index(plays[2])
    check_output(events[:cut],show.get_log("levels"),["clip","clip"],rows[0]["voiceId"])
    check_output(events[cut:],show.get_log("levels"),["clip","clip","clip","clip","name"],rows[-1]["voiceId"])
    reveals = [e["ms"] for e in events if e.get("status") == "revealed"]
    assert len(reveals) == 2
    starts, ends = [[e for e in events if e.get("event")==kind and not e.get("retry")] for kind in ("started","ended")]
    assert len(starts) == len(ends) == 7 and ends[2]["ms"] <= starts[3]["ms"]
    for start, reveal in zip((0,3),reveals):
        assert starts[start]["ms"] < reveal
        assert max(reveal, ends[start]["ms"]) <= starts[start+1]["ms"]
    proof = show.measurements["autoCues"] = []
    for i, (response, row, heard, body, cue) in enumerate(zip(responses, rows, audio["plays"], actor["cues"], plays)):
        digest = row["sha256"]
        assert response.status == 200 and urlsplit(response.url).path == AUDIO+"packs/roles-"+V3+"/audio/"+digest+".wav"
        assert digest == heard["sha256"] == sha256(response.body()).hexdigest()
        assert abs(heard["durationMs"]-row["durationMs"]) <= 2 and heard["audible"] >= 5 and heard["peak"] > .005
        assert cue["voiceId"] == row["voiceId"] and bool(cue["name"]) == (i == 6)
        assert cue["text"] == (row["text"] if i == 6 else row["spokenText"])
        assert cue["cueId"] == body["id"] and body["ended"] == "ended" and body["closed"]
        assert body["open"] >= 2 and body["jawMax"] > .12
        assert body["motion"] == ("name_read" if i == 6 else row["motionPreset"])
        if i == 6:
            assert not body["vowels"] and body["starsMax"] < .02 and body["browMax"] < .08
            accent = None
        elif i == 2:
            assert row["key"] == "soundboard_void_redraw"
            accent = check_rhythm("void_redraw",response.body(),body)
        else:
            accent = check_invitation(response.body(), row, body)
        proof.append(dict(voice=cue["voiceId"], key=row["key"], sha256=digest, durationMs=heard["durationMs"],
                          accent=accent,
                          motion=body["motion"],frames=body["frames"],open=body["open"],closed=body["closed"]))
    assert not show.errors, show.errors[:3]


def run(show, first, second, film):
    by_key, names = check_library(show)
    state = show.api()
    assert state["health"]["ok"] and state["datasetSummary"]["participants"] == 32 and not state["records"]
    assert state["director"]["mode"] == "auto"
    assert state["director"]["rehearsal"] == dict(demoVoices=True, demoWhole=True, demoExtra=True, demoAuto=True,
                                                 demoBackup=True, enableDevices=False)
    header(show.admin,"rehearsal")
    assert "自動主持" in show.admin.locator("#rehearsalNotice").inner_text()
    select_role(show, (first,"lively","excited"))
    if state["selectedPrizeId"]!="P3":
        show.admin.locator('[data-action="select-prize"][data-prize-id="P3"]').first.click()
        show.until(lambda s:s["selectedPrizeId"]=="P3")
    show.admin.wait_for_function("document.querySelector('#mc-round-text').textContent.includes('下午茶')")
    responses = []
    show.stage.on("response", lambda r: responses.append(r) if urlsplit(r.url).path.startswith(AUDIO) else None)
    show.stage.evaluate(OUTPUT)
    show.rig().evaluate(ACTOR)
    show.stage.bring_to_front()
    if film:
        record_projection(show, show.out, lambda s: play_sequence(s,first,second))
    else:
        play_sequence(show,first,second)
    expected = [by_key[first,AUTO[k]] for k in ("auto_open","auto_multi")]
    expected.append(by_key[second,"soundboard_void_redraw"])
    expected.extend(by_key[second,AUTO[k]] for k in ("auto_redraw","auto_single","auto_cover"))
    confirm(show, responses, expected+[names[second]])
    show.note("Automatic trial", changedUses=32, unmodifiedUses=1548, played=7, devices=0, filmed=film)


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=Path, default=ARTIFACTS/"e2e-static")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--film", action="store_true", help="Also record two reciprocal role changes")
    args=parser.parse_args()
    if not __debug__ or args.out.resolve().parent!=ARTIFACTS:
        parser.error("Use a new child of artifacts with Python checks enabled")
    out=args.out.resolve()
    out.mkdir(exist_ok=False)
    for first, second in (VOICES, VOICES[::-1]):
        options=SimpleNamespace(out=out/first, dist=args.dist.resolve(strict=True), suite="automatic",
                                studio=ROOT.parent/"langcore-live2d-studio", gpu="default", normal=True,
                                mic_wav=None, inference="cpu")
        with tempfile.TemporaryDirectory(prefix="mc-e2e-") as temp, sync_playwright() as pw:
            show = Show(options,temp)
            ok = False
            try:
                show.launch(pw,with_rig=True,voice=False)
                run(show, first, second, args.film)
                ok = True
            finally:
                try:
                    show.report(ok)
                    if hasattr(show,"browser"):
                        show.browser.close()
                finally:
                    show.close()
    if args.film:
        ffmpeg=shutil.which("ffmpeg")
        if not ffmpeg:
            sys.path.insert(0,str(ARTIFACTS/"capture-deps"))
            import imageio_ffmpeg
            ffmpeg=imageio_ffmpeg.get_ffmpeg_exe()
        for first in VOICES:
            encode(out/first,ffmpeg)


if __name__ == "__main__":
    main()
