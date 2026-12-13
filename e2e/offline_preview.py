"""Exercise the local Studio speech preview with the browser's normal file policy."""
import argparse
import json
from pathlib import Path

from playwright.sync_api import sync_playwright
from local_page import wait_local

EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")

PROBE = """
window.measured = {played: [], overlap: false, requests: 0, ended: 0, active: null, draws: 0};
const m = measured, Native = window.Audio;
window.Audio = class extends Native {
  constructor(...args) {
    super(...args);
    m.requests++;
    this.on('playing', () => {
      if (m.active && !m.active.paused && m.active !== this) m.overlap = true;
      m.active = this;
      m.played.push(this.currentSrc.split('/').pop());
    });
    this.on('ended', () => m.ended++);
  }
  on(event, cb) { this.addEventListener(event, cb, {once:true}); }
};
for (const key of ['drawArrays', 'drawElements']) {
  const draw = WebGL2RenderingContext.prototype[key];
  WebGL2RenderingContext.prototype[key] = function(...args) {
    m.draws++;
    return draw.apply(this, args);
  };
}
"""

MATRIX = """
() => {
  const data = JSON.parse(document.querySelector('#data').textContent);
  const opts = key => [...document.querySelectorAll('#'+key+' button')];
  const index = [];
  for (const s of opts('titles')) {
    s.click();
    for (const v of opts('voices')) {
      v.click();
      for (const p of opts('styles')) {
        p.click();
        for (const e of opts('moods')) {
          e.click();
          const id = [s,v,p,e].map(b=>b.value).join('/');
          const take = data.takes[id];
          if (!take || document.querySelector('#now').textContent !== [v,p,e].map(b=>b.textContent).join(' · ') ||
              !document.querySelector('#time').textContent.endsWith((take.ms/1000).toFixed(2)+' s') ||
              document.querySelector('#line').textContent !== data.scenes[s.value].line ||
              document.querySelectorAll('button[aria-pressed=true]').length !== 4) throw Error(id);
          index.push(take.sha);
        }
      }
    }
  }
  return {count:index.length, unique:new Set(index).size, requests:measured.requests};
}
"""


def check(page, folder, source):
    errors, external = [], []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("request", lambda req: external.append(req.url) if req.url.startswith(("http:", "https:")) else None)
    page.add_init_script(PROBE)
    page.goto(source.resolve().as_uri())
    wait_local(page, "measured.draws > 1 && document.querySelector('#message').hidden")
    assert page.evaluate("measured.requests") == 0
    page.screenshot(path=str(folder / "idle.png"), full_page=True)
    matrix = page.evaluate(MATRIX)
    assert matrix == {"count": 420, "unique": 420, "requests": 0}, matrix
    page.get_by_role("button", name="將所選設為參考").click()
    assert page.locator("#compare").is_disabled()

    def choose(section, value):
        page.locator(f'#{section} button[value="{value}"]').click()

    def play(button, key):
        name = page.evaluate("k=>JSON.parse(document.querySelector('#data').textContent).takes[k].sha+'.wav'", key)
        before = page.evaluate("measured.played.length")
        if button.startswith("#"):
            page.locator(button).click()
        else:
            page.keyboard.press(button)
        wait_local(page, "n=>measured.played.length===n+1 && measured.active.currentTime>.09", arg=before)
        assert page.evaluate("measured.played.at(-1)") == name, key

    choose("titles", "countdown")
    choose("voices", "female_lively")
    choose("styles", "lively")
    choose("moods", "excited")
    assert page.evaluate("measured.requests") == 0
    play("#play", "countdown/female_lively/lively/excited")
    wait_local(page, "document.querySelectorAll('#wave .heard').length>3")
    page.screenshot(path=str(folder / "countdown.png"), full_page=True)
    play("a", "countdown/male_host/formal/playful")
    page.keyboard.press("Escape")
    assert page.evaluate("measured.active.paused && !document.querySelector('#wave .heard')")
    # Seek reference after manual stop and changing the scene. No old file may resume.
    choose("titles", "congrats")
    play("#compare", "congrats/male_host/formal/playful")
    choose("moods", "happy")
    assert page.evaluate("measured.active.paused")
    page.locator("h1").click()
    play("Space", "congrats/female_lively/lively/happy")
    wait_local(page, "measured.ended===1 && document.querySelector('#status').textContent==='已播完'")
    assert page.evaluate("document.querySelectorAll('#wave .heard').length") == 76
    assert page.locator("#stop").is_disabled()
    page.emulate_media(reduced_motion="reduce")
    for index, scene in enumerate(("welcome", "void_redraw", "claim_remind", "bonus_hype")):
        choose("titles", scene)
        voice = "female_lively" if index % 2 == 0 else "male_host"
        choose("voices", voice)
        play("#play", f"{scene}/{voice}/lively/happy")
        wait_local(page, "measured.active.currentTime>.4")
        page.locator("#stop").click()
        assert page.evaluate("measured.active.paused")
    for w, h in ((1024, 768), (768, 1024), (375, 812)):
        page.set_viewport_size({"width": w, "height": h})
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
        assert page.evaluate("[...document.querySelectorAll('button')].every(b=>b.scrollWidth<=b.clientWidth+1)")
        page.screenshot(path=str(folder / f"layout-{w}.png"), full_page=True)
    stats = page.evaluate("""()=>({started:measured.played.length, overlap:measured.overlap,
                               ended:measured.ended, draws:measured.draws})""")
    assert not errors and not external, (errors, external)
    assert stats["started"] == 8 and stats["draws"] > 10 and not stats["overlap"], stats
    return {"matrix": matrix, "playback": stats, "external": len(external), "pageErrors": len(errors)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--page", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if not __debug__:
        parser.error("Normal Python checks must be enabled")
    args.out.mkdir(parents=True, exist_ok=False)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, executable_path=str(EDGE) if EDGE.is_file() else None)
        try:
            result = check(browser.new_page(viewport={"width": 1440, "height": 810}), args.out, args.page)
            result["version"] = browser.version
            report = json.dumps(result, indent=2)
            (args.out / "result.json").write_text(report + "\n", encoding="utf-8")
            print(report)
        finally:
            browser.close()
