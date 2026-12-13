"""Offline, two-window acceptance for the isolated Cantonese demonstration."""

from array import array
from collections import defaultdict
import hashlib
import io
import itertools
import json
import math
from pathlib import Path
import re
import sys
import tempfile
from urllib.parse import urlsplit
import wave

VERSION = "demo-speech-v1"
VOICES = ("female_lively", "male_host")
TRAITS = ("lively", "playful", "warm", "calm", "formal")
MOODS = ("neutral", "happy", "excited", "surprised", "tense", "touched", "playful")
ROLES = set(itertools.product(VOICES, TRAITS, MOODS))
AUDIO = "/api/avatar/audio/"
NOTICE = ("隔離綵排", "男女聲 70 組試聽", "備援為測試音", "咪及鏡頭已鎖定")


def role(row):
    return row["voiceId"], row["personality"], row["emotion"]


def check_index(entries):
    """Check the entire Cartesian product, including shared name readings."""
    by_role, by_voice = defaultdict(dict), defaultdict(dict)
    recordings = {}
    for item in entries:
        assert item["ext"] == "wav" and re.fullmatch("[0-9a-f]{64}", item["sha256"])
        assert recordings.setdefault(item["takeId"], item["sha256"]) == item["sha256"]
        if item["category"] == "award-winner":
            assert item["timingSource"] == "estimated"
            assert role(item)[1:] == ("lively", "neutral")
            bucket = by_voice[item["voiceId"]]
        else:
            assert item["timingSource"] == "measured"
            bucket = by_role[role(item)]
        assert item["key"] not in bucket
        bucket[item["key"]] = item
    assert set(by_role) == ROLES and set(by_voice) == set(VOICES)
    for groups, slots, files in ((by_role, 22, 11), (by_voice, 20, 16)):
        keys = set(next(iter(groups.values())))
        assert len(keys) == slots
        for bucket in groups.values():
            assert set(bucket) == keys
            assert len({r["sha256"] for r in bucket.values()}) == files
    assert len(recordings) == len(set(recordings.values())) == 802
    return by_role, by_voice


def load_demo(temp):
    """Read only the installed test layer, never a production or source pack."""
    root = Path(temp).resolve(strict=True)
    assert root.parent == Path(tempfile.gettempdir()).resolve() and re.fullmatch(r"mc-e2e-[\w-]+", root.name)
    cache = root / "data" / "audio_cache"
    pack = cache / "packs" / ("roles-" + VERSION)
    assert pack.resolve(strict=True) == pack
    assert (root / "synthetic.only").read_text() == "isolated"
    assert (cache / ".synthetic-testing").read_text() == "synthetic"
    manifest = json.loads((pack / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["synthetic"] is True and manifest["channel"] == "roles"
    assert manifest["version"] == manifest["demoModel"] == VERSION
    assert len(manifest["roles"]) == 70 and set(map(role, manifest["roles"])) == ROLES
    role_map, names = check_index(manifest["entries"])
    files = {r["sha256"]: r for r in manifest["entries"]}
    for sha, entry in files.items():
        file = pack / "audio" / (sha + ".wav")
        assert file.resolve(strict=True) == file
        body = file.read_bytes()
        assert hashlib.sha256(body).hexdigest() == sha
        with wave.open(io.BytesIO(body)) as wav:
            assert (wav.getframerate(), wav.getsampwidth(), wav.getnchannels()) == (24000, 2, 1)
            assert abs(wav.getnframes() / 24 - entry["durationMs"]) <= 1
    return role_map, names


def check_signal(body):
    """Reject silence or the fixture's 440 Hz test signal, even if rewrapped as PCM."""
    with wave.open(io.BytesIO(body)) as wav:
        assert (wav.getframerate(), wav.getsampwidth(), wav.getnchannels()) == (24000, 2, 1)
        samples = array("h", wav.readframes(wav.getnframes()))
    if sys.byteorder != "little":
        samples.byteswap()
    # Goertzel energy at exactly 22 cycles in each 50 ms window.
    n = 1200
    coeff = 2 * math.cos(2 * math.pi * 22 / n)
    total = tone = 0.0
    for start in range(0, len(samples) - n + 1, n):
        a = b = 0.0
        for value in samples[start:start+n]:
            total += value * value
            a, b = value + coeff * a - b, a
        tone += 2 * (a*a + b*b - coeff*a*b) / n
    assert len(samples) >= 24000 and total > len(samples) * 64**2, "Empty or silent playback"
    assert tone / total < 0.55, "Detected the 440 Hz test tone"
    return round(tone / total, 5)


def select_role(show, selection):
    for selector, value, read in (
        ("#aimc-voice-select", selection[0], lambda s: s["avatar"]["voiceId"]),
        ("#mc-personality", selection[1], lambda s: s["director"]["personality"]),
        ("#mc-emotion", selection[2], lambda s: s["director"]["emotion"]),
    ):
        show.admin.select_option(selector, value)
        show.until(lambda s: read(s) == value and not s["director"]["pendingRole"], 5, selector)
    labels = ["女聲" if selection[0] == "female_lively" else "男聲"]
    labels += [show.admin.locator(selector + " option:checked").inner_text()
               for selector in ("#mc-personality", "#mc-emotion")]
    show.admin.wait_for_function(
        "labels=>labels.every(t=>document.querySelector('#mc-voice-now').textContent.includes(t))",
        arg=labels, timeout=4500)


def play(show, row, label, button, reading=False):
    stage = show.stage
    before = len(show.get_log())
    with stage.expect_response(lambda res: urlsplit(res.url).path.startswith(AUDIO), timeout=9500) as loaded:
        show.admin.locator(button).click()
        stage.bring_to_front()
    response = loaded.value
    assert response.status == 200 and urlsplit(response.url).path == (
        AUDIO + "packs/roles-" + VERSION + "/audio/" + row["sha256"] + ".wav")
    active = show.wait_playing("name" if reading else "insert", timeout=7)
    cue = active["active"]["id"]
    stage.wait_for_function("""id=>{
        const play=measurements.events.find(e=>e.cueId===id && e.type==='play');
        return play && measurements.levels.some(l=>l.audible && l.ms>=play.ms) &&
            measurements.visuals.some(v=>v.id===id && v.status==='started');
    }""", arg=cue, timeout=4200)
    if reading:
        assert stage.locator("#awardMoment").evaluate("el => getComputedStyle(el).opacity === '1'")
        assert stage.locator(".award-wash").evaluate("""el => {
          const bg = getComputedStyle(el).backgroundImage;
          return bg.includes("radial-gradient") && !/rgba\\(|transparent/.test(bg);
        }"""), "previous prize must not bleed through an award"
        winner = stage.locator("#awardGrid .is-speaking-highlight .winner-name")
        assert winner.inner_text(timeout=2000).strip() == "小青"
        show.admin.locator(".award-winner-chip.is-speaking-chip").first.wait_for(timeout=2000)
    show.shot("demo-" + label)
    ended = show.wait_idle(timeout=row["durationMs"] / 1000 + 4)
    assert not ended.get("failed") and (not reading or ended["progress"]["next"] == 1)
    events = [e for e in show.get_log()[before:] if e.get("cueId") == cue and
              (e.get("type") == "play" or e.get("event") in ("started", "ended"))]
    assert [e.get("event") or e["type"] for e in events] == ["play", "started", "ended"]
    sent, start, finish = events
    assert sent["voiceId"] == row["voiceId"] and bool(sent.get("name")) == reading
    assert sent["text"] == row["text"] and abs(start["durationMs"] - row["durationMs"]) <= 2
    elapsed = finish["ms"] - start["ms"]
    assert row["durationMs"] - 75 <= elapsed <= row["durationMs"] + 3500
    body = response.body()
    assert hashlib.sha256(body).hexdigest() == row["sha256"]
    return dict(cue=label, voice=row["voiceId"], name=reading, durationMs=row["durationMs"],
                elapsedMs=elapsed, toneEnergyFraction=check_signal(body), sha256=row["sha256"])


def run_demo(show):
    show.note("isolated demo, two windows and 70 Cantonese role combinations")
    state = show.api()
    director = state["director"]
    flags = director["rehearsal"]
    assert flags["demoVoices"] is True and flags["enableDevices"] is False
    public = show.api("/state?view=stage")
    assert "rehearsal" not in public and "rehearsal" not in (public.get("director") or {})
    assert state["datasetSummary"]["participants"] == 32 and state["datasetSummary"]["prizes"] == 3
    assert state["awards"]["totalWinners"] == 20
    pack = director["pack"]
    assert pack["activeVersion"] == VERSION and pack["edgeVersion"] == "synthetic-1"
    assert len(pack["roles"]) == 70 and set(map(role, pack["roles"])) == ROLES
    role_map, names = load_demo(show.temp)
    notice = show.admin.locator("#rehearsalNotice")
    notice.wait_for(state="visible")
    notice.scroll_into_view_if_needed()
    banner = notice.inner_text()
    assert all(text in banner for text in NOTICE), banner
    for selector, choices in (("#aimc-voice-select", VOICES), ("#mc-personality", TRAITS), ("#mc-emotion", MOODS)):
        actual = show.admin.locator(selector + " option").evaluate_all("opts=>opts.map(o=>o.value)")
        assert sorted(actual) == sorted(choices), (selector, actual)
    assert show.admin.locator('#mc-controls [data-direct="takeover"]').is_disabled()
    assert not show.stage.locator("#rehearsalNotice:visible").count()
    assert show.admin.locator("#mc-offline").is_visible()
    assert not show.admin.locator('[data-action="avatar-prebake"]:visible').count()
    assert "只供綵排" in show.admin.locator("#mc-missing").text_content()
    show.shot("demo-console", show.admin)
    admin_audio = []
    show.admin.on("response", lambda r: admin_audio.append(r.url) if urlsplit(r.url).path.startswith(AUDIO) else None)
    results = show.measurements["demo"] = dict(roles=70, assets=802, slots=1580, played=[])
    preset = '[data-action="avatar-speak-preset"][data-preset-id="countdown"]'
    for selection in (("female_lively", "playful", "excited"), ("male_host", "formal", "touched")):
        select_role(show, selection)
        row = role_map[selection]["soundboard_countdown"]
        results["played"].append(play(show, row, selection[0], preset))
    # B1 is a single synthetic winner. The same reading recurs in two other
    # sections, with different winner IDs but the same voice and audio bytes.
    same = [row for row in names["male_host"].values() if row["text"] == "活動策劃部，小青！"]
    assert len(same) == 3 and len({r["sha256"] for r in same}) == 1
    button = '[data-action=award-present][data-section-id=B1][data-skip-cover=true]:not([data-display-only])'
    results["played"].append(play(show, same[0], "winner", button, reading=True))
    show.clean_exit()
    assert not show.api()["records"] and not admin_audio
    for page in (show.stage, show.admin):
        assert not show.get_log("media", page)
    assert not show.get_log("levels", show.admin)
    show.note("demo speech fully played and acknowledged on projection", **results)
