"""Render the optional 3B rehearsal clip from its offline vector source and three original notes."""
import argparse
from array import array
import base64
from hashlib import sha256
from math import exp, pi, sin
from pathlib import Path
import re
import shutil
import subprocess
import sys
import wave

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
STILL = Path(__file__).with_suffix(".html")
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")
RATE = 48000
LENGTH = 6
FPS = 30


def notes():
    # Keep marked silence before, between and after the three bells.
    samples = array("h", [0]) * (RATE * LENGTH)
    for n, hz in enumerate((523.251, 659.255, 783.991)):
        start = RATE * (1 + 2*n)
        for i in range(int(.85 * RATE)):
            t = i / RATE
            envelope = (1-exp(-t*240)) * exp(-5.25*t) * min(1, (.85-t)*30)
            angle = 2*pi*hz*t
            signal = sin(angle) + .26*sin(2*angle) + .13*sin(3.01*angle) * exp(-9*t)
            samples[start+i] = round(signal * envelope * 4400)
    if sys.byteorder == "big":
        samples.byteswap()
    return samples.tobytes()


def encode(folder, ffmpeg, still):
    with sync_playwright() as api:
        browser = api.chromium.launch(headless=True, executable_path=str(EDGE) if EDGE.exists() else None,
                                      args=["--mute-audio", "--disable-background-networking"])
        try:
            page = browser.new_page(offline=True, permissions=[], service_workers="block")
            page.goto(STILL.as_uri())
            assert page.evaluate("document.fonts.check('bold 52px \"Microsoft JhengHei\"')")
            def frame(at):
                data = page.evaluate("""t => {render(t);return document.querySelector('canvas')
                                           .toDataURL('image/png').split(',')[1]}""", at)
                return base64.b64decode(data, validate=True)
            (folder/"card.png").write_bytes(frame(1.0667))
            if still:
                return
            with wave.open(str(folder/"notes.wav"), "wb") as f:
                f.setparams((1, 2, RATE, 0, "NONE", ""))
                f.writeframes(notes())
            video = folder/"3B-practice.webm"
            args = [ffmpeg, "-v", "error", "-n", "-f", "image2pipe", "-framerate", str(FPS),
                    "-vcodec", "png", "-i", "pipe:0", "-i", str(folder/"notes.wav"),
                    "-c:v", "libvpx", "-threads", "2", "-quality", "good", "-speed", "2",
                    "-crf", "10", "-b:v", "1000k", "-g", "30", "-pix_fmt", "yuv420p",
                    "-c:a", "libopus", "-b:a", "64k", "-map_metadata", "-1", str(video)]
            with subprocess.Popen(args, stdin=subprocess.PIPE) as proc:
                for i in range(FPS*LENGTH):
                    proc.stdin.write(frame(i / FPS))
                proc.stdin.close()
                if proc.wait():
                    raise RuntimeError("VP8 or Opus encoder failed")
        finally:
            browser.close()
    verify(video, ffmpeg)


def verify(video, ffmpeg):
    # Decode every image and both edges of every marker, without playing it.
    args = [ffmpeg, "-v", "error", "-xerror", "-i", str(video)]
    frames = subprocess.check_output(args+["-map","0:v:0","-f","framemd5","-"]).splitlines()
    assert len([line for line in frames if not line.startswith(b"#")]) == FPS*LENGTH
    assert any(b"1280x720" in line for line in frames)
    samples = array("h", subprocess.check_output(args+["-map","0:a:0","-ar",str(RATE),"-ac","1","-f","s16le","-"]))
    if sys.byteorder == "big":
        samples.byteswap()
    assert len(samples) == RATE*LENGTH and max(map(abs,samples)) < 6500
    for second in (1,3,5):
        at = second*RATE
        assert max(map(abs, samples[at-RATE//10:at-480])) < 90
        assert max(map(abs, samples[at:at+4800])) > 2500
    raw = video.read_bytes()
    print(video.name, len(raw), sha256(raw).hexdigest(), "180 frames, three notes, 6 seconds")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--still", action="store_true")
    parser.add_argument("--check", action="store_true", help="Decode and check the committed rehearsal clip")
    args = parser.parse_args()
    if not __debug__ or args.check and (args.out or args.still):
        parser.error("Choose --out artifacts/backup-card-<run> or --check")
    sys.path.insert(0,str(ROOT/"artifacts/capture-deps"))
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg and not args.still:
        import imageio_ffmpeg
        ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    if args.check:
        verify(ROOT/"server/testing/fixtures/3B-practice.webm", ffmpeg)
        return
    dest = args.out.absolute() if args.out else None
    if not dest or dest.parent != ROOT/"artifacts" or dest.resolve() != dest or dest.exists() or not re.fullmatch(
            r"backup-card-[a-zA-Z0-9_-]+", dest.name):
        parser.error("Choose a new artifacts/backup-card-<run> folder")
    dest.mkdir()
    encode(dest, ffmpeg, args.still)


if __name__ == "__main__":
    main()
