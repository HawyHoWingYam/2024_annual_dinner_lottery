"""Smoke-test the A3 console and B3 projection against a disposable interaction server."""

import argparse
from contextlib import ExitStack
import json
import os
from pathlib import Path
import queue
import socket
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.request
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[1]
EDGE = Path("C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe")


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--interaction-node-modules", type=Path, help="External interaction/node_modules")
    parser.add_argument("--keep-temp", action="store_true", help="Retain the isolated data directory")
    return parser.parse_args(argv)


class InteractionBrowserCliTest(unittest.TestCase):
    def test_defaults(self):
        self.assertEqual(ROOT, Path(__file__).resolve().parents[1])
        args = parse_args([])
        self.assertIsNone(args.interaction_node_modules)
        self.assertFalse(args.keep_temp)

    def test_override(self):
        args = parse_args(["--interaction-node-modules", "external/node_modules"])
        self.assertEqual(args.interaction_node_modules, Path("external/node_modules"))
        self.assertTrue(parse_args(["--keep-temp"]).keep_temp)


def find_interaction_node_modules(explicit=None):
    if explicit is not None:
        return explicit.resolve()
    if (ROOT / "interaction/node_modules").is_dir():
        return None
    common = subprocess.check_output(
        ["git", "rev-parse", "--git-common-dir"], cwd=ROOT, text=True
    ).strip()
    modules = (ROOT / common).resolve().parent / "interaction/node_modules"
    if modules.is_dir():
        return modules
    raise FileNotFoundError("Install interaction dependencies or pass --interaction-node-modules")


WORKTREE_BOOT = """
import { createRequire, isBuiltin, registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [nm, indexPath] = process.argv.slice(1);
const external = createRequire(path.join(nm, '_placeholder.cjs'));
const source = new URL('../', pathToFileURL(indexPath)).href;
registerHooks({
    resolve(specifier, context, nextResolve) {
        if (context.parentURL?.startsWith(source) && !isBuiltin(specifier)
                && !/^[./#]/.test(specifier) && !specifier.includes(':')) {
            return { shortCircuit: true, url: pathToFileURL(external.resolve(specifier)).href };
        }
        return nextResolve(specifier, context);
    }
});
await import(pathToFileURL(indexPath).href);
"""


def stop_interaction_server(proc):
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(3)
    proc.stdout.close()


def start_interaction_server(data_dir, port, fallback_node_modules=None):
    index = ROOT / "interaction/server/index.mjs"
    command = ["node", str(index)]
    if fallback_node_modules is not None:
        command = ["node", "--input-type=module", "-e", WORKTREE_BOOT,
                   str(fallback_node_modules), str(index)]
    proc = subprocess.Popen(
        command, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        encoding="utf-8", errors="replace",
        env=dict(os.environ, INTERACTION_PORT=str(port), INTERACTION_DATA_DIR=str(data_dir)),
    )
    lines = queue.Queue()

    def drain():
        for line in proc.stdout:
            lines.put(line.rstrip())
        lines.put(None)

    base = f"http://127.0.0.1:{port}"
    try:
        threading.Thread(target=drain, daemon=True).start()
        deadline = time.monotonic() + 20
        log = []
        while True:
            try:
                line = lines.get(timeout=max(0, deadline - time.monotonic()))
            except queue.Empty:
                raise TimeoutError("Interaction startup timed out\n" + "\n".join(log)) from None
            if line is None:
                raise RuntimeError("Interaction exited during startup\n" + "\n".join(log))
            if line == "A3 " + base:
                break
            log.append(line)
        with urllib.request.urlopen(base + "/api/interaction/health", timeout=5) as response:
            if response.status != 200 or json.load(response).get("ok") is not True:
                raise RuntimeError("Interaction health check failed")
        return proc
    except BaseException:
        stop_interaction_server(proc)
        raise


OBSERVE_PHASES = """() => {
    const overlay = document.querySelector('#raceOverlay');
    const clock = document.querySelector('#clock');
    const phases = window.racePhases = [];
    const observer = new MutationObserver(() => {
        const phase = [overlay.querySelector('strong').textContent, overlay.className, clock.textContent];
        if (phase.some((value, i) => value !== phases.at(-1)?.[i])) phases.push(phase);
    });
    observer.observe(overlay, { attributes: true, childList: true, subtree: true });
    observer.observe(clock, { childList: true, subtree: true });
}"""


def exercise_interaction(a3, b3, base_url, api, *, expect):
    a, b = a3.locator, b3.locator
    b3.goto(base_url + "/projection.html")
    expect(b("#connection")).to_have_text("")
    expect(b("#standby")).to_be_visible()
    expect(b("#raceStage")).to_be_hidden()
    assert b3.evaluate("typeof window.gsap?.to === 'function'"), "GSAP did not load"

    a3.goto(base_url + "/")
    a('button[data-tab="race"]').click()
    expect(a("#race")).to_be_visible()
    expect(a("#sourceMode")).to_have_value("local-sim")
    expect(a("#raceState")).to_contain_text("待機")
    toggle = a("#audioToggle")
    expect(toggle).to_be_enabled()
    expect(toggle).to_have_attribute("aria-pressed", "false")
    expect(toggle).to_have_text("語音 Off")

    response = api.post(base_url + "/api/interaction/race/round", data={
        "opId": "e2e-race-1", "mode": "race", "countdownMs": 1200, "durationMs": 2400,
        "graceMs": 800, "allowEmptyTeams": False, "actor": "e2e",
    })
    expect(response).to_be_ok()
    expect(a("#raceState")).to_contain_text("飯糰競速 · 等候入隊")
    expect(a("#populate")).to_be_enabled()
    expect(a("#countdown")).to_be_disabled()
    expect(a("#guard")).to_contain_text("有隊伍尚未就緒")
    a("#populate").click()
    expect(a("#readiness .team:not(.empty)")).to_have_count(6)
    expect(a("#guard")).to_have_text("")
    expect(a("#countdown")).to_be_enabled()
    b3.evaluate(OBSERVE_PHASES)
    a("#countdown").click()
    expect(b("#standby")).to_be_hidden()
    expect(b("#raceStage")).to_be_visible()
    expect(b("#raceMode")).to_have_text("飯糰競速")
    expect(b("#lanes .lane")).to_have_count(6)
    overlay = b("#raceOverlay")
    expect(b("#raceOverlay strong")).to_have_text("結算中…", timeout=12000)
    expect(overlay).to_be_visible()
    expect(b("#raceOverlay span")).to_have_text("正在核對六隊成績")
    expect(b("#clock")).to_have_text("結算中…", timeout=12000)
    phases = b3.evaluate("window.racePhases")
    settling = next(i for i, (title, _, _) in enumerate(phases) if title == "結算中…")
    before = phases[:settling]
    assert any("count" in style.split() or title == "出發！" or clock == "準備出發"
               for title, style, clock in before), phases
    assert any(clock.startswith("餘下") for _, _, clock in before), phases
    expect(a("#raceState")).to_contain_text("已封盤，等待發布", timeout=12000)
    expect(a("#publish")).to_be_enabled(timeout=12000)
    a("#publish").click()
    expect(b("#clock")).to_have_text("最終結果")
    expect(overlay).to_be_hidden()
    celebration = b("#celebration").text_content()
    assert celebration in ("恭喜冠軍！", "全場彩蛋解鎖！", "多謝全場參與！"), celebration
    expect(b("#lanes .lane.champion .badge").first).to_contain_text("🥇")
    total = b("#coopCount").text_content().split("/")[0]
    assert int("".join(c for c in total if c.isdecimal())) > 0, total
    expect(a("#raceHistory li")).to_have_count(1)
    expect(a("#raceHistory li")).to_contain_text("飯糰競速 · 已發布")
    expect(a("#reset")).to_be_enabled()

    toggle.click()
    expect(toggle).to_have_attribute("aria-pressed", "true")
    expect(toggle).to_have_text("語音 On")
    expect(a("#soundcheck")).to_be_enabled()
    unlock = b("#audioUnlockBtn")
    expect(unlock).to_be_visible()
    unlock.click()
    expect(unlock).to_be_hidden()
    with a3.expect_response("**/api/interaction/audio/cue") as cue:
        a("#soundcheck").click()
    assert cue.value.ok, cue.value.status
    a3.wait_for_timeout(80)
    a("#audioStop").click()
    expect(toggle).to_have_attribute("aria-pressed", "false")
    expect(toggle).to_have_text("語音 Off")
    expect(a("#soundcheck")).to_be_disabled()
    expect(unlock).to_be_hidden()
    expect(b("#audioStatus")).to_have_text("")
    audio = b("#gameAudio")
    expect(audio).to_have_js_property("paused", True)
    expect(audio).to_have_js_property("currentTime", 0)
    expect(audio).to_have_js_property("srcObject", None)
    response = api.get(base_url + "/api/interaction/audio/state")
    expect(response).to_be_ok()
    state = response.json()
    assert state["enabled"] is False and state["stopSeq"] >= 1, state

    a('button[data-fallback="offline-easter-egg"]').click()
    expect(overlay).to_be_visible()
    expect(overlay).to_contain_text("🍙 飯糰彩蛋")
    a('button[data-fallback="none"]').click()
    expect(overlay).to_be_hidden()


def run_browser_smoke(base_url, fallback_node_modules):
    from playwright.sync_api import expect, sync_playwright

    errors = []

    def on_console(msg, label):
        if msg.type != "error":
            return
        url = (msg.location or {}).get("url", "")
        if urlsplit(url).path == "/favicon.ico" and "404" in msg.text:
            return
        errors.append(f"{label}: {msg.text} ({url})" if url else f"{label}: {msg.text}")

    with sync_playwright() as pw:
        executable = str(EDGE) if os.name == "nt" and EDGE.is_file() else None
        with pw.chromium.launch(executable_path=executable, args=["--mute-audio"]) as browser:
            context = browser.new_context()
            a3, b3 = context.new_page(), context.new_page()
            for page, name, height in ((a3, "A3", 900), (b3, "B3", 720)):
                page.set_viewport_size({"width": 1280, "height": height})
                page.on("pageerror", lambda error, label=name: errors.append(f"{label}: {error}"))
                page.on("console", lambda msg, label=name: on_console(msg, label))
            gsap = Path("gsap/dist/gsap.min.js")
            if fallback_node_modules and not (ROOT / "interaction/node_modules" / gsap).is_file():
                b3.route("**/vendor/gsap.min.js", lambda route: route.fulfill(
                    path=fallback_node_modules / gsap, content_type="application/javascript; charset=utf-8"))
            exercise_interaction(a3, b3, base_url, context.request, expect=expect)
            context.close()
            assert not errors, "\n".join(errors)


def main(argv=None):
    args = parse_args(argv)
    modules = find_interaction_node_modules(args.interaction_node_modules)
    with ExitStack() as stack:
        if args.keep_temp:
            data_dir = tempfile.mkdtemp(prefix="interaction-e2e-")
            print("Keeping interaction data in", data_dir)
        else:
            data_dir = stack.enter_context(tempfile.TemporaryDirectory(prefix="interaction-e2e-"))
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        proc = start_interaction_server(data_dir, port, modules)
        stack.callback(stop_interaction_server, proc)
        run_browser_smoke(f"http://127.0.0.1:{port}", modules)
    print("A3/B3 interaction smoke passed")


if __name__ == "__main__":
    main()
