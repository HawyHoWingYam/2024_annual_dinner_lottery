"""Verify a private rehearsal ZIP against the local build and play it after relocation.

Never load files from an arbitrary archive. The current templates and the
fixed public demo players determine the allowlist independently of the ZIP.
Only synthetic local assets, never a seat response, camera or host recording.
"""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import sys
import tempfile
from urllib.parse import urlparse
from urllib.request import url2pathname
from zipfile import ZipFile

from playwright.sync_api import sync_playwright

if __package__:
    from .local_page import wait_local
else:
    from local_page import wait_local

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/"scripts"))
try:
    import rehearsal_preview as preview
finally:
    sys.path.pop(0)

room = preview.room
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")


def extract(source, dest, showcase, opening):
    """Check each digest and byte count before copying to an empty test directory."""
    root = room.OUTPUT
    extra = room.opening_page(opening)
    assert re.fullmatch(r"run-whole[1-9][0-9]*", showcase)
    menu, count = room.render({**room.EXTRA, "showcase":showcase}, extra=True, opening=opening)
    links = room.LocalLinks()
    links.feed(menu)
    links.close()
    assert count == 23 + bool(extra)
    assert {preview.SPEECH, preview.WHOLE, room.REPORT, room.DELIVERY, *room.FILMS} <= links.files
    if extra:
        assert extra in links.files
    audio = set()
    for player, whole in ((preview.SPEECH, False),(preview.WHOLE, True)):
        html = preview.source(root, player).decode("utf-8")
        audio.update(preview.take_files(html, whole).values())
    assert len(audio) == 430
    expected = links.files | audio | {room.EXTRA_NAME, "README.txt"}
    manifest = "SHA256SUMS.txt"
    with ZipFile(source) as z:
        assert len(z.namelist()) == len(expected)+1 and set(z.namelist()) == expected|{manifest}
        assert z.getinfo(manifest).file_size < 256*1024
        items = [line.split("  ") for line in z.read(manifest).decode("utf-8").splitlines()]
        entries = {name:digest for digest,name in items}
        assert set(entries) == expected and len(items) == len(entries)
        for name in sorted(expected):
            if name == room.EXTRA_NAME:
                content = menu.encode()
            elif name == "README.txt":
                content = preview.note_for(extra).encode("utf-8-sig")
            else:
                content = preview.source(root, name)
            asserted = entries[name]
            assert sha256(content).hexdigest() == asserted and z.getinfo(name).file_size == len(content), name
            if name in audio:
                assert Path(name).stem == asserted
            if name == room.DELIVERY:
                preview.check_delivery(content)
            target = dest/room.check_relative(name)
            assert target.resolve() == target and dest in target.parents
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as out:
                out.write(z.read(name))
            assert sha256(target.read_bytes()).hexdigest() == asserted
    return entries, sorted(audio)


PROBE = r"""
window.attempted=[];
for (const name of ['getUserMedia','getDisplayMedia','selectAudioOutput','enumerateDevices']) {
  if (navigator.mediaDevices && name in navigator.mediaDevices) {
    navigator.mediaDevices[name]=()=>{ attempted.push(name); throw Error('Device request'); };
  }
}
window.auditions=[];
const Original=Audio;
window.Audio=class extends Original {
  constructor(...source) {
    super(...source);
    this.addEventListener('playing',()=>{
      const entry={path:decodeURI(this.currentSrc).split('/').slice(-3).join('/'),seconds:this.duration,ended:false};
      auditions.push(entry);
      this.addEventListener('ended',()=>entry.ended=true,{once:true});
    },{once:true});
  }
};
"""


def playback(page, dest, entries, paths, opening):
    report = dict(verified=len(entries), offline=True, players=[], movies=[])
    menu = (dest/room.EXTRA_NAME).as_uri()

    def verify_link(name):
        link = page.locator(f'a[href="{name}"]')
        assert link.count() == 1
        assert not page.evaluate("attempted")
        page.goto((dest/link.get_attribute("href")).as_uri())

    def back():
        assert not page.evaluate("attempted")
        page.go_back()
        page.wait_for_selector("video")
        assert page.url == menu

    page.goto(menu)
    video = page.locator("video")
    for i in range(1 + len(room.FILMS)):
        if i:
            page.locator(".films a").nth(i).click()
            assert video.evaluate("v=>v.paused")
        movie = page.locator(".films a[aria-current]").get_attribute("href")
        assert movie in entries and movie not in [item["file"] for item in report["movies"]]
        video.evaluate("v=>v.play()")
        wait_local(page, "()=>document.querySelector('video').currentTime > 1")
        width, height, length = video.evaluate("v=>{v.pause();return [v.videoWidth,v.videoHeight,v.duration]}")
        assert [width,height] == [1440,810] and 10 < length < 85
        report["movies"].append(dict(file=movie, seconds=length))
    for name, count in ((preview.WHOLE,2),(preview.SPEECH,1)):
        verify_link(name)
        page.locator("#pair" if count==2 else "#play").click()
        wait_local(page, "n=>auditions.length===n && auditions.every(r=>r.ended)", arg=count,timeout=45000)
        played = page.evaluate("auditions")
        assert all(t["path"] in paths and t["seconds"]>.4 for t in played)
        assert [t["path"].split("/")[0] for t in played] == ["demo-speech-v1","demo-whole-v2"][:count]
        report["players"].append(name)
        back()
    for name, button in ((room.DELIVERY,"#pair"),(room.opening_page(opening),"#playAB")):
        if not name:
            continue
        verify_link(name)
        assert page.locator("#reveal").is_disabled()
        page.locator(button).click()
        wait_local(page, "()=>!document.getElementById('reveal').disabled", timeout=50000)
        page.locator("#reveal").click()
        if name == room.DELIVERY:
            assert page.locator("#reveal").get_attribute("aria-expanded") == "true"
        else:
            assert page.locator("#reveal").is_disabled()
        report["players"].append(name)
        back()
    for i in range(0,len(paths),25):
        assert page.evaluate("""async paths=>{
          for(const path of paths) {
            const time=await new Promise((resolve,reject)=>{
              const el=document.createElement('audio');
              el.onloadedmetadata=()=>resolve(el.duration);
              el.onerror=()=>reject(new Error('unreadable '+path));
              el.preload='metadata'; el.src=path;
            });
            if(!Number.isFinite(time)||time<=.1) return false;
          }
          return true;
        }""", paths[i:i+25])
    report["readableAudio"] = len(paths)
    assert not page.evaluate("attempted")
    return report


def rehearse(browser, dest, entries, paths, opening):
    errors, seen = [], set()
    allow = {room.EXTRA_NAME, preview.WHOLE, preview.SPEECH, room.DELIVERY, *paths}
    allow.update(n for n in entries if n.endswith((".mp4",".jpg")))
    if opening:
        allow.add(room.opening_page(opening))

    def permitted(request):
        u = urlparse(request.url)
        if u.scheme in ("data", "blob"):
            return True
        if u.scheme == "file" and not u.netloc:
            file = Path(url2pathname(u.path)).resolve()
            if dest in file.parents and file.relative_to(dest).as_posix() in allow:
                seen.add(file.relative_to(dest).as_posix())
                return True
        errors.append("Unexpected URL")
        return False

    context = browser.new_context(offline=True, permissions=[], accept_downloads=False,
        service_workers="block", viewport=dict(width=1440,height=950))
    try:
        context.route("**/*", lambda route:route.continue_() if permitted(route.request) else route.abort())
        context.on("request", permitted)
        page = context.new_page()
        page.add_init_script(PROBE)
        page.on("pageerror",lambda exc:errors.append(str(exc)[:150]))
        for event in ("popup", "download", "websocket"):
            page.on(event,lambda _,k=event:errors.append(k))
        report = playback(page, dest, entries, paths, opening)
        assert not errors and context.pages == [page], errors[:3]
        assert set(paths) <= seen
        report.update(filesOpened=len(seen), seatsOpened=0)
        return report
    finally:
        context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__,allow_abbrev=False)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--showcase", required=True)
    parser.add_argument("--opening")
    args = parser.parse_args()
    archive, out = args.source.absolute(), args.out.absolute()
    if not __debug__ or not all(p.parent==room.OUTPUT and p.resolve()==p for p in (archive,out)):
        parser.error("Use local artifacts with assertions enabled")
    if (not archive.is_file() or not re.fullmatch(r"onigiri-preview-[\w-]+\.zip",archive.name) or
            not re.fullmatch(r"preview-check-[\w-]+",out.name) or out.exists()):
        parser.error("Use an onigiri-preview-*.zip and a new preview-check-*")
    with tempfile.TemporaryDirectory(dir=room.OUTPUT, prefix="preview-copy-") as tmp:
        dest = Path(tmp).resolve()/"移機 綵排"
        dest.mkdir()
        entries, paths = extract(archive, dest, args.showcase, args.opening)
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True, executable_path=str(EDGE) if EDGE.is_file() else None,
                                         args=["--mute-audio","--disable-background-networking"])
            try:
                result = rehearse(browser, dest, entries, paths, args.opening)
            finally:
                browser.close()
    out.mkdir(exist_ok=False)
    with (out/"result.json").open("x", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    print("TEST ONLY",json.dumps(result,ensure_ascii=False))


if __name__=="__main__":
    main()
