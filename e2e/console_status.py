"""A15/A22. Check the operation header and the three views of the current draw."""

import re


def header(page, expected):
    label = {"unknown":"場次待核對", "event":"正式活動", "rehearsal":"隔離綵排"}[expected]
    page.wait_for_function("""([kind,label]) => {
        const el = document.querySelector("#show-context");
        if (!el || el.dataset.kind !== kind || el.textContent !== label) return false;
        const box = el.getBoundingClientRect();
        return box.width > 0 && box.left >= 0 && box.right <= innerWidth && box.top >= 0 &&
            box.bottom <= innerHeight && el.contains(document.elementFromPoint(
                box.x + box.width / 2, box.y + box.height / 2));
    }""", arg=[expected, label], timeout=7500)


def check_lost_sync(show):
    """Simulate a failed status request on just one of the two isolated consoles."""
    one, two = show.admin, show.assistant
    assert not show.api()["director"].get("rehearsal")
    for page in (one, two):
        header(page, "event")
    view = re.compile(r"/api/state\?view=admin$")
    def unavailable(route):
        route.fulfill(status=503, json={"error":"TEST ONLY"})
    two.route(view, unavailable)
    try:
        two.locator("#btn-refresh").click()
        header(two, "unknown")
        header(one, "event")
    finally:
        two.unroute(view, unavailable)
    two.locator("#btn-refresh").click()
    header(two, "event")
    show.note("A15 offline and live labels follow this console's sync, never the other one")


def verify_round(show, state, prize_id, title):
    """Every summary uses the held draw, even when no future prize remains."""
    current = state["round"]
    prize = next(p["itemName"] for p in state["stats"]["prizes"] if p["prizeId"] == prize_id)
    assert state["currentRoundPrizeId"] == prize_id and current["status"] != "completed"
    for page in [show.admin] + ([show.assistant] if hasattr(show, "assistant") else []):
        page.wait_for_function("""([status, prize, code, attempt]) => {
            const get = selector => document.querySelector(selector)?.textContent || "";
            const banner = get("#live-stage-banner .live-banner-main");
            const dock = get("#live-dock .dock-stage-cluster");
            const speaker = get("#mc-round-text") + get("#mc-round-detail");
            const card = get("#next-draw-spotlight");
            return [banner, dock, speaker, card].every(t => t.includes(status) && t.includes(code)
                    && !t.includes("抽獎待機中") && !t.includes("全部獎項已完成")) &&
                [banner, speaker, card].every(t => t.includes(prize) && t.includes(attempt)) &&
                !!document.querySelector('#live-stage-banner [href="#mc-round"]');
        }""", arg=[title, prize, current["roundId"][:8], f'第 {current["attempt"]} 次顯示'], timeout=7500)
    show.measurements.setdefault("roundLabels", []).append(dict(
        status=title, attempt=current["attempt"], prize=prize_id, nextPrize=state["selectedPrizeId"]))


def verify_idle(show, state):
    assert state["round"]["status"] == "completed" and state["currentRoundPrizeId"] is None
    for page in [show.admin] + ([show.assistant] if hasattr(show, "assistant") else []):
        page.wait_for_function("""() => ["#live-stage-banner .live-banner-main",
             "#live-dock .dock-stage-cluster"].every(s=>document.querySelector(s)?.textContent.includes("抽獎待機中")) &&
             !document.querySelector('#live-stage-banner [href="#mc-round"]')""", timeout=7500)
