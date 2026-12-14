"""Anonymous, level-matched listening material for the pinned public whole-line batch."""
import io
import json
from pathlib import Path
import sys
from typing import NamedTuple

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server/scripts"))
try:
    import whole_handoff as handoff
finally:
    sys.path.pop(0)

ORIGINALS = ROOT / "artifacts/voice-pilot-v1/matched"
PREVIEW = ROOT / "artifacts/whole-handoff-02"
DEMO_SHA = "a7fb328d09a527bc9529ffff51ab85cc99c4c1206cb4768106feae1f8731c01c"
LLVC_SHA = "d15a5fc37023710f4aeae9548e65bf1ddcb670823d80daa8d98a4842840cac36"


class Pins(NamedTuple):
    take: str
    baseline: str
    prepared48: str
    converted16: str


# File pins for the fixed public baseline, the stage decode of each whole
# sentence, and the same-input/same-target LLVC output. No activity job list
# or arbitrary source locations are consulted when a round is built.
PINS = {
    "female_lively-countdown": Pins(
        "54d9c25034d071977bb400092a611b25ad84f0c517a4748acf5a52a4c6348e9d",
        "fad0f3edb0d9388685b899d83cdd4738455afa54f2b8efa360f374f2faef7840",
        "735d64403444dde8c8f285788d4d39c7e7489028e9abb5bb4b1ae146dfee8e45",
        "5ee28ea6c9aa68b4fac3c056153f056f13182b1f5d8539ff4bf32683795a3803"),
    "female_lively-congrats": Pins(
        "def8593c0503c865080901a9cea15d97206f420d1f851e7979d8099c247b0087",
        "0659b6e61f4a48a02fb14dbed1f6051164134812a51b6dc5d0b1f0808abfed6c",
        "d499cd47ae2e7a66fdf989b6a41602f78bbc291b68d6c0678f866cc91d79b50f",
        "a323e88fc998606c70dc18fc505217dad161525405a99eeb22597512ec49f0a5"),
    "female_lively-bonus_hype": Pins(
        "84c667b4d8c75abdce187c934a07c6999da33794572cbae57823dfafe8fe8a45",
        "1dbd0a1e65c11d74fc8ef37eca4fafda66df8a7348b32d9c24c726f7a783160a",
        "2f9dc9716187dc711a29516ee370001767873dc8d9af1c7af5b0a98ef1587d27",
        "d4b0847946ad6b9c27f1fb34db5aeadf6fd79d238e33e3c43d2ee825f6058a17"),
    "male_host-countdown": Pins(
        "cd08fd693ea6aa7199866a50aa2c0d00010a1b25327f494383ed4c105d3299b5",
        "2583296bc44516ee7d491e7ce9fbaa0dc741b4435e2a34b03b98efbcf583285d",
        "bd232092f4fbf29f7722519c3206de5d1efd4755587550b922726f60972ff9de",
        "e98734952098ab4d5ac51914012e9d008b56b2fb87cc346715cedcf7bf4a5f29"),
    "male_host-congrats": Pins(
        "ccb30190378fa75f89029d248ae204f22c495f30a11770057200cdac6065777c",
        "dde04330f9c6007c40650c978d3f83c0dff865ca2f69a5fb4bc394520985885e",
        "94eabd657eae492355407ef819a49c539084c311b189e5c7530513d46596601b",
        "20980ae3035553e57d0cb8fc1c364d6ab22ea666a966b188f3eaa2a24c917ecc"),
    "male_host-bonus_hype": Pins(
        "d620231afdb635cbd7bca231ba2e01e46c1cea1c289cc8470d3e707604f28efa",
        "a8af95929637ff6a77d8699009fea15d7c6fbde7f2a4f236a21b13442df15131",
        "1df4e7e5f89f5a84f5f9fdc95dc9b5f196d31f20a8ad0fc5c64225db9d6ed1a0",
        "dc0b7e655f04f6e8822b45af9fd2eb9954c81e0afbcbbc4bf60ad4d4129dfd92"),
}


def check(ok):
    if not ok:
        raise ValueError("整句盲聽只接受指定的六組公開合成錄音。請核對原有檔案及版本。")


def validate(report):
    """Check all identities before opening any WAV. Paths never come from JSON."""
    check(report["format"] == "whole-handoff-v1" and report["synthetic"] is True and
          report["source"] == "demo-whole-v1" and report["manifestSha256"] == DEMO_SHA and
          report["lines"] == handoff.LINES)
    llvc = report["llvc"]
    check(llvc["rate"] == 16000 and llvc["block"] == 416 and llvc["graphSha256"] == LLVC_SHA)
    clips, sources = report["clips"], report["sources"]
    check(len(sources) == 6 and len(clips) == 18)
    for (role, scene), original in handoff.PINS.items():
        pins = PINS[role+"-"+scene]
        dry_id = handoff.key_for(role, scene)
        dry, wet = clips[dry_id], clips[handoff.key_for(role, scene, role)]
        check(sources[dry_id]["sha256"] == original and sources[dry_id]["durationMs"] == dry["durationMs"])
        check(dry["source"] is None and wet["source"] == role and dry["target"] == wet["target"] == role and
              dry["scene"] == wet["scene"] == scene)
        check(dry["sha256"] == pins.prepared48 and wet["wet16Sha256"] == pins.converted16)


def paths(role, scene):
    pins = PINS[role+"-"+scene]
    return ((ORIGINALS / (pins.take+".wav"), pins.baseline, 24000),
            (PREVIEW / "stage48" / (handoff.key_for(role,scene)+".wav"), pins.prepared48, 48000),
            (PREVIEW / "wet16" / (handoff.key_for(role,scene,role)+".wav"), pins.converted16, 16000))


def pairs(report, make_clips):
    validate(report)
    result = []
    for role, scene in handoff.PINS:
        old, whole, dry, wet = make_clips(paths(role, scene))
        for kind, clips in (("delivery", [old, whole]), ("character", [dry, wet])):
            result.append(dict(voice=role, cue="soundboard_"+scene, kind=kind, clips=clips))
    return result


def build():
    # Delay all optional packages until invoked by listening.cjs. Unit tests
    # require only the standard library and never read any existing recordings.
    if __package__:
        from . import listening_audio as audio
    else:
        import listening_audio as audio
    report = json.loads(handoff.bounded(PREVIEW / "metrics.json", 1024*1024))

    def matched(signal, rate):
        level = audio.loudness.Meter(rate).integrated_loudness(signal)
        check(audio.np.isfinite(level))
        normalized = signal * 10**((-23-level)/20)
        check(audio.np.isfinite(normalized).all() and audio.np.max(audio.np.abs(normalized)) < 1)
        wav = io.BytesIO()
        audio.sf.write(wav, normalized, rate, format="WAV", subtype="PCM_16")
        # Repeat the original panel's LUFS and true-peak gates on final bytes.
        return audio.encode(wav.getvalue(), rate)

    def prepare(files):
        for path, _, _ in files:
            handoff.physical(path)
            check(path.is_file() and 0 < path.stat().st_size <= 3*1024*1024)
        (_, old), (_, stage), (_, wet) = [audio.source(*spec) for spec in files]
        check(len(stage)%3 == 0)
        # A06 uses 24 kHz for both versions. A07 uses the exact three-sample
        # average from voiceWorklet.js and the corresponding 16 kHz wet WAV.
        # Never mix in the dry samples or apply role compensation to LLVC.
        whole = audio.resample_poly(stage, 1, 2)
        dry = stage.reshape(-1,3).mean(axis=1).astype("float32").astype("float64")
        return matched(old,24000), matched(whole,24000), matched(dry,16000), matched(wet,16000)

    return pairs(report, prepare)


if __name__ == "__main__":
    print(json.dumps(build(), allow_nan=False))
