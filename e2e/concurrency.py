"""Two real consoles share one synthetic show. Called only by rehearsal.py."""
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from console_status import check_lost_sync, verify_idle, verify_round


def run_concurrency(show):
    root = Path(show.temp).resolve()
    if (root.parent != Path(tempfile.gettempdir()).resolve() or not root.name.startswith("mc-e2e-")
            or (root / "synthetic.only").read_text(encoding="utf8") != "isolated"
            or urlsplit(show.url).hostname != "127.0.0.1"):
        raise RuntimeError("Use only the isolated rehearsal server.")
    a, b, stage = show.admin, show.assistant, show.stage
    initial = show.api()
    assert initial["datasetSummary"]["participants"] == 32 and not initial["records"]
    show.control("set-mode", mode="human")
    show.prepare_video()
    check_lost_sync(show)

    def posted(page, path, perform, status=200):
        page.bring_to_front()
        with page.expect_response(lambda r: r.request.method == "POST" and
                                  urlsplit(r.url).path == "/api/" + path, timeout=10000) as result:
            perform()
        response = result.value
        assert response.status == status, (path, response.status, status)
        reply = response.json()
        assert reply["ok"] == (status == 200), path
        return reply

    def click(page, path, selector, status=200):
        return posted(page, path, lambda: page.locator(selector).first.click(), status)

    def prize(page, prize_id):
        result = click(page, "admin/select-prize", f'[data-action="select-prize"][data-prize-id="{prize_id}"]')
        assert result["state"]["selectedPrizeId"] == prize_id
        sync_prize()

    def sync_prize():
        current = show.api("/state")
        title = current["nextPrize"]["itemName"]
        stage.wait_for_function("s=>document.querySelector('#stagePrizeTitle').textContent===s", arg=title)
        for page in (a, b):
            page.wait_for_function("s=>document.querySelector('#mc-round-text').textContent.includes(s)", arg=title)

    show.note("Concurrent CSV previews retain their own approval")
    sample = (root / "data" / "awards.csv").read_text(encoding="utf-8-sig")

    def preview(page, label):
        content = sample.replace("同行十二年", label)
        assert content != sample
        file = {"name": "awards.csv", "mimeType": "text/csv", "buffer": content.encode()}
        reply = posted(page, "admin/csv/validate",
                       lambda: page.locator('[data-csv-input="awards"]').set_input_files(file))
        assert len(reply["csvRevision"]) == 64
        page.locator('[data-action="apply-csv"]:enabled').wait_for()

    preview(a, "第一控台")
    preview(b, "第二控台")
    apply = '[data-action="apply-csv"]'
    click(b, "admin/csv/apply", apply)
    assert click(a, "admin/csv/apply", apply, 409)["code"] == "STALE_CSV"
    assert show.api()["awards"]["sections"][0]["title"] == "第二控台"
    preview(a, "重新核對")
    click(a, "admin/csv/apply", apply)
    assert show.api()["awards"]["sections"][0]["title"] == "重新核對"

    show.note("Select through admin and stage, keep a full-screen clip off the reveal")
    prize(a, "P2")
    switched = posted(stage, "stage/select-prize", lambda: show.spin("ArrowLeft"))
    assert switched["state"]["selectedPrizeId"] != "P2"
    sync_prize()
    if switched["state"]["selectedPrizeId"] != "P3":
        prize(a, "P3")
    click(b, "draw", "#mc-draw")
    stage.bring_to_front()
    current = show.until(lambda s: s["round"] and s["round"]["status"] == "started", 12, "started")
    assert len(current["records"]) == 10
    fullscreen = {"action": "load-play", "mode": "fullscreen", "filename": "demo.webm"}
    assert show.api("/admin/videos/control", fullscreen, 409)["code"] == "ROUND_ACTIVE"
    show.preview.keyboard.press("Space")
    held = show.until(lambda s: s["round"]["revealedAt"] and s["director"]["stage"]["phase"] == "holding", 18, "hold")
    verify_round(show, held, "P3", "已揭曉")
    show.shot("operator-holding", a)
    assert stage.locator("#winnerGrid .winner-card").count() == 10
    assert not show.api()["videos"]["active"]["active"]
    b.locator("#mc-dismiss").click()
    end = show.until(lambda s: s["round"]["status"] == "completed", 10, "completed")
    verify_idle(show, end)
    sync_prize()
    assert show.api("/admin/videos/control", fullscreen)["state"]["videos"]["active"]["active"]
    show.video("stop")

    show.note("Old void dialog rejected, fresh void applies to the intended record")
    valid = '[data-action="open-void"]'
    button = a.locator(valid).first
    record = button.get_attribute("data-record-id")
    button.click()
    a.locator("#void-modal").wait_for()
    other = "P1" if show.api()["selectedPrizeId"] == "P2" else "P2"
    prize(b, other)
    click(a, "admin/void", "#void-modal-confirm", 409)
    a.locator("#void-modal").wait_for(state="hidden")
    assert all(r["status"] == "VALID" for r in show.api()["records"])
    a.locator(f'[data-action="open-void"][data-record-id="{record}"]').click()
    result = click(a, "admin/void", "#void-modal-confirm")
    assert result["voidedRecord"]["recordId"] == record and result["voidedRecord"]["status"] == "VOIDED"
    a.locator("#void-modal").wait_for(state="hidden")
    sync_prize()

    def reset(conflict):
        a.bring_to_front()
        a.locator("#btn-reset").click()
        a.locator('#confirm-modal[data-confirm-kind="reset"][data-confirm-step="1"]').wait_for()
        a.locator("#confirm-modal-confirm").click()
        a.locator('#confirm-modal[data-confirm-kind="reset"][data-confirm-step="2"]').wait_for()
        # Change state on the server while the non-blocking second confirmation is open.
        if conflict:
            old = show.api()
            show.api("/admin/select-prize", {
                "prizeId": "P1" if old["selectedPrizeId"] != "P1" else "P2",
                "expectedVersion": old["version"], "expectedServerEpoch": old["serverEpoch"],
                "expectedNextRoundId": old["nextRoundId"]
            })
        result = click(a, "admin/reset", "#confirm-modal-confirm", 409 if conflict else 200)
        a.locator("#confirm-modal").wait_for(state="hidden")
        return result

    show.note("Stale reset rejected, fresh two-step reset succeeds")
    assert reset(True)["code"] == "STALE_REQUEST"
    assert len(show.api()["records"]) == 10
    sync_prize()
    assert not reset(False)["state"]["records"]
    final = show.api()
    assert not final["records"] and not final["round"] and not final["auditPending"]
    assert final["backupAvailable"] and not show.get_log("media", show.preview)
    assert not [e for e in show.get_log(page=show.preview) if e.get("event")]
    show.note("Two-console data changes completed without a stale write")
