"""Verify the anonymous comparison UI with in-memory synthetic test cases only."""
import argparse
import json
from pathlib import Path
import tempfile
from playwright.sync_api import sync_playwright

import machine_report as reports
from machine_report_test import blank

EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")


def check(browser, page_file, out=None, synthetic=False):
    ctx=browser.new_context(viewport={"width":1440,"height":920}, offline=True, service_workers="block")
    page=ctx.new_page()
    page.set_default_timeout(7000)
    errors, opened=[],[]
    page.on("pageerror",lambda err: errors.append(str(err)))
    page.on("request",lambda req: opened.append(req.url))
    try:
        page.goto(page_file.resolve().as_uri(),wait_until="load")
        assert page.locator("#soak tbody tr").count()==6
        assert page.locator("#tracked tbody tr").count()==3
        assert page.locator("#cases li").count()==len(reports.LOCAL_SHOW)
        assert "undefined" not in page.locator("body").inner_text()
        assert not page.locator("script[src], iframe, video, audio, a, form").count()
        assert not page.locator("#clear").is_visible()
        if synthetic:
            assert page.locator("#soak tr[data-mode=full] .alert").count()==2
            assert "1" in page.locator("#cards .value").first.inner_text()
        def upload(data):
            page.locator("#open").set_input_files(dict(name="report.json",mimeType="application/json",
                                                        buffer=json.dumps(data).encode("utf-8")))

        # Try a complete reference, then a mismatched JSON. Only fixed data fields may render.
        old=blank()
        old["soak"]["upper"].update(stageFps=46.48,status="review",glitches=21,drops=13,gapMs=145.98)
        old["tracked"]["full"].update(status="review",glitches=3,drops=7)
        old["tracked"]["upper"].update(status="review",glitches=2,drops=None)
        old["cases"]["stage"]="review"
        upload(old)
        page.locator("#clear").wait_for()
        assert "46.48" in page.locator("#soak tr[data-mode=upper]").inner_text()
        upper=page.locator("#soak tr[data-mode=upper]")
        assert upper.locator("[data-field=gaps] .compare").inner_text()=="8"
        assert upper.locator("[data-field=drops] .compare").inner_text()=="13"
        assert upper.locator("[data-field=gapMs] .compare").inner_text()=="146"
        for name in ("upper","full"):
            bad_count=page.locator(f"#tracked tr[data-mode={name}] [data-field=gaps] .compare")
            assert bad_count.inner_text()=="—"
        for bad in ({"x":"forbidden text"}, {**old,"schema":8}, {**old,"motion":{"p95":"<article>bad</article>","missed":0}}):
            page.evaluate("document.getElementById('notice').textContent=''")
            upload(bad)
            page.locator("#notice").filter(has_text="未能讀取").wait_for(state="visible")
            assert "46.48" in page.locator("#soak tr[data-mode=upper]").inner_text()
            assert not page.locator("article").count()
        page.locator("#clear").click()
        assert not page.locator(".compare").count()
        for tab in ["review","missing","all"]:
            button=page.locator("[data-filter="+tab+"]")
            button.click()
            assert button.get_attribute("aria-pressed")=="true"
            total=page.locator("#cases li").count()
            if synthetic:
                expected={"review":3,"missing":len(reports.LOCAL_SHOW)-4,"all":len(reports.LOCAL_SHOW)}
                assert total==expected[tab],(tab,total)
        for width in [1440,960,390]:
            page.set_viewport_size({"width":width,"height":900})
            page.evaluate("document.scrollingElement.scrollTop=0")
            assert page.evaluate("document.documentElement.scrollWidth<=innerWidth+1"), width
            assert page.locator("#tracked").is_visible()
            if out:
                page.screenshot(path=str(out/f"report-{width}.png"),full_page=True)
        assert not errors and opened==[page_file.resolve().as_uri()], (len(errors),len(opened))
    finally:
        ctx.close()


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--metrics",type=Path,help="Optional anonymous numeric export for additional visual checks")
    parser.add_argument("--out",type=Path)
    args=parser.parse_args()
    if not __debug__ or bool(args.metrics)!=bool(args.out):
        parser.error("Enable Python checks and supply --metrics and --out together")
    with tempfile.TemporaryDirectory() as folder, sync_playwright() as api:
        browser=api.chromium.launch(headless=True,executable_path=str(EDGE) if EDGE.is_file() else None)
        try:
            data=blank()
            data["cases"].update(stage="passed",video="blocked",draw="failed",soak="review")
            data["soak"]["full"].update(status="review",p95=26.1,stageFps=58.4,glitches=0)
            check(browser,reports.write_report(Path(folder)/"test",data),synthetic=True)
            if args.metrics:
                report=reports.write_report(Path(folder)/"actual",reports.read_run(args.metrics))
                args.out.mkdir(exist_ok=False)
                check(browser,report,args.out)
        finally:
            browser.close()
    print("PASS: offline 41-case report, local comparison, invalid input, removal, filters, 1440/960/390")


if __name__=="__main__":
    main()
