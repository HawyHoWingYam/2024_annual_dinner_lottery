"""Small fabricated workloads only. No installed model, browser or show data."""
import contextlib
import hashlib
import io
import json
from pathlib import Path
import re
import tempfile
import unittest
from unittest.mock import patch

if __package__:
    from . import compare_inputs as tool
else:
    import compare_inputs as tool


def sha(value):
    return hashlib.sha256(value).hexdigest()


def put(path, value=b"placeholder"):
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(value, dict):
        value = json.dumps(value).encode()
    path.write_bytes(value)
    return path


class RealTreeTests(unittest.TestCase):
    def test_allowlisted_files(self):
        for folder, names in [(tool.ROOT, tool.CORE + tool.TEMPLATES), (tool.ROOT / "e2e", tool.SUITE),
                              (tool.ROOT / "server/scripts", tool.VOICE)]:
            for name in names:
                self.assertTrue((folder / name).is_file(), name)
        studio = tool.ROOT.parent / "langcore-live2d-studio"
        if studio.exists():
            self.check_studio(studio)

    def check_studio(self, studio):
        for name in tool.STUDIO:
            self.assertTrue((studio / name).is_file(), name)
        for source in ("src/StageApp.tsx", "src/engine/stageCamera.ts", "src/PetApp.tsx"):
            path = studio / source
            imports = re.findall(r"""\b(?:from\s*|import\s*\(?\s*)['"](\.\.?/[^'"]+)['"]""",
                                 path.read_text(encoding="utf-8"))
            self.assertTrue(imports, source)
            for spec in imports:
                target = (path.parent / spec).resolve().relative_to(studio).as_posix()
                if not target.endswith(".ts"):
                    target += ".ts"
                if not re.fullmatch(r"src/(engine|types|characters)/[^/]+\.ts", target):
                    continue
                # PetApp's audio analyzer and agent driver are pet-only.
                if source == "src/PetApp.tsx" and target in ("src/engine/faceTracker.ts", "src/engine/agentDriver.ts"):
                    continue
                self.assertIn(target, tool.STUDIO, source)


class CompareInputsTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        temp = Path(self.stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        small = {k: (*spec[:3], 1, 1) for k, spec in tool.PACKS.items()}
        for key, value in {
            "PACKS": small, "MODELS": {"weight.onnx": sha(b"model")},
            "FIXTURES": {"pose.jpg": sha(b"sample")}, "PILOT_SHA": {sha(b"auto"), sha(b"explicit")},
        }.items():
            self.stack.enter_context(patch.object(tool, key, value))
        self.a = self.fixture(temp / "PRIVATE first" / "checkout")
        self.b = self.fixture(temp / "PRIVATE second" / "different")
        self.reference = Path("artifacts/inputs-TEST.json")
        self.options = ["--studio", "../studio", "--dist", "artifacts/test-build",
                        "--mic-wav", "artifacts/voice-pilot-v1/matched/" + "2"*64 + ".wav",
                        "--standing-sha", sha(b"synthetic")]

    def fixture(self, root):
        assets, studio = root / "artifacts", root.parent / "studio"
        for folder, names in [(root, tool.CORE), (root / "e2e", tool.SUITE), (root, tool.TEMPLATES),
                              (root / "server/scripts", tool.VOICE), (assets / "test-build", tool.DIST),
                              (studio, tool.STUDIO), (studio / "public/mediapipe", tool.TASKS)]:
            for name in names:
                put(folder / name, b"PRIVATE\r\n")
        put(studio / "package.json", {"name": "langcore-live2d-studio"})
        for ext in ("js", "wasm"):
            put(studio / "public/mediapipe/wasm" / ("vision_wasm_internal." + ext))
        character = studio / "public/characters/onigiri_mc"
        put(character / "rig.json", {"schema": 2, "version": "2.0", "modelName": "onigiri-mc",
                                    "parts": [{"src": "./characters/onigiri_mc/parts/a.png"}]})
        put(character / "parts/a.png")
        put(assets / "llvc/weight.onnx", b"model")
        put(assets / "detector-fixtures/pose.jpg", b"sample")
        put(assets / "detector-fixtures/standing.png", b"synthetic")
        for c, sample in [("1", b"auto"), ("2", b"explicit")]:
            put(assets / "voice-pilot-v1/matched" / (c*64 + ".wav"), sample)
        for version, channel, ext, _, _ in tool.PACKS.values():
            put(assets / version / "manifest.json", {
                "synthetic": True, "version": version, "demoModel": version, "roles": [],
                "channel": channel, "planHash": "b"*64, "createdAt": str(root),
                "entries": [{"ext": ext, "sha256": sha(b"take"), "key": "PRIVATE"}],
            })
            put(assets / version / "audio" / (sha(b"take") + "." + ext), b"take")
        for name in ("demo-speech-v1/demo-listening.html", "voice-picks-01.json", "onigiri-voice.html", "onigiri-voice-v2.html",
                     "onigiri-whole.html", "rehearsal-room-02.html", "whole-handoff-02/review.html"):
            put(assets / name)
        folder = assets / "pose-capture-admin-01/clips"
        clips = {}
        for layout in ("single", "ten", "next"):
            for motion in ("listening", "look", "congrats"):
                key = layout + "-" + motion
                clips[key] = {"sha256": sha(key.encode())}
                put(folder / (key + ".mp4"), key.encode())
        put(folder / "pose-capture.json", {"format": "admin-no-props-v2", "synthetic": True,
                                          "run": str(root), "clips": clips})
        folder = assets / "whole-handoff-02"
        put(folder / "metrics.json", {"synthetic": True, "format": "whole-handoff-v1", "source": "demo-whole-v1"})
        for role in ("female_lively", "male_host"):
            for scene in ("countdown", "congrats", "bonus_hype"):
                put(folder / "stage48" / f"{role}-{scene}-whole.wav")
                for source in ("female_lively", "male_host"):
                    for rate in ("wet16", "stage48"):
                        put(folder / rate / f"{role}-{scene}-wet-{source}.wav")
        return root

    def run_tool(self, root, status, mode="--against", extra=()):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            result = tool.main([*self.options, *extra, mode, str(self.reference)], root=root)
        self.assertEqual(result, status, out.getvalue())
        self.assertNotIn("PRIVATE", out.getvalue())
        return json.loads(out.getvalue())

    def test_runtime_provenance(self):
        self.reference_copy()
        for group, folder, allowlist, names in (
            ("studio", self.b.parent / "studio", tool.STUDIO,
             ["src/engine/stageOrigin.ts", "src/engine/stageRegistration.ts",
              "src/engine/stageCameraPreview.ts", "src/engine/petEmbedGuard.ts"]),
            ("voice", self.b / "server/scripts", tool.VOICE,
             ["meanvc_engine.py", "rvc_engine.py", "requirements-voice-gpu.txt"]),
            ("suite", self.b / "e2e", tool.SUITE, ["handoff_video.py", "showcase.py"]),
        ):
            for name in names:
                with self.subTest(name=name):
                    self.assertIn(name, allowlist)
                    path = folder / name
                    original = path.read_bytes()
                    try:
                        put(path, b"changed")
                        self.assertEqual(self.run_tool(self.b, 1)["changed"], [group])
                    finally:
                        put(path, original)

    def reference_copy(self):
        self.run_tool(self.a, 0, "--out")
        text = (self.a / self.reference).read_bytes()
        self.assertNotIn(b"PRIVATE", text)
        self.assertNotIn(b"/", text)
        self.assertNotIn(b"\\", text)
        put(self.b / self.reference, text)
        return text

    def test_portable_no_paths_or_timestamps_exclusive_output(self):
        text = self.reference_copy()
        self.assertEqual(set(json.loads(text)["groups"]), set(tool.GROUPS))
        put(self.b / "server/server.js", b"PRIVATE\n")
        put(self.b / "artifacts/session-logs.json", b"ignored")
        self.assertTrue(self.run_tool(self.b, 0)["ok"])
        self.run_tool(self.a, 2, "--out")
        self.assertEqual((self.a / self.reference).read_bytes(), text)

    def test_detects_input_substitution_and_distinct_auto_microphone(self):
        self.reference_copy()
        put(self.b / "artifacts/test-build/admin.js", b"another build")
        put(self.b.parent / "studio/public/characters/onigiri_mc/parts/a.png", b"another pose")
        (self.b / "artifacts/voice-pilot-v1/matched" / ("1"*64 + ".wav")).unlink()
        path = self.b / "artifacts/demo-whole-v1/manifest.json"
        manifest = json.loads(path.read_bytes())
        manifest["entries"][0]["key"] = "different line, same bytes"
        put(path, manifest)
        self.assertEqual(self.run_tool(self.b, 1)["changed"], ["dist", "rig", "auto_mic", "whole"])

    def test_default_voice_page_matches_programme_and_explicit_v2_selects_only_v2(self):
        self.reference_copy()
        v2 = "artifacts/onigiri-voice-v2.html"
        put(self.b / v2, b"different generation")
        self.assertTrue(self.run_tool(self.b, 0)["ok"])
        self.assertEqual(self.run_tool(self.b, 1, extra=["--voice-preview", v2])["changed"], ["pages"])
        put(self.b / v2)
        put(self.b / "artifacts/onigiri-voice.html", b"default changed")
        self.assertEqual(self.run_tool(self.b, 1)["changed"], ["pages"])
        self.assertTrue(self.run_tool(self.b, 0, extra=["--voice-preview", v2])["ok"])

    def test_same_pages_do_not_mask_renderer_source_changes(self):
        self.reference_copy()
        for stem in ("scripts/rehearsal_room", "scripts/pose_panel", "server/scripts/whole_handoff"):
            for extension in ("py", "html"):
                file = self.b / f"{stem}.{extension}"
                original = file.read_bytes()
                put(file, b"updated renderer")
                self.assertEqual(self.run_tool(self.b, 1)["changed"], ["templates"])
                put(file, original)
        put(self.b / "server/localVoiceReview.js", b"changed review")
        self.assertEqual(self.run_tool(self.b, 1)["changed"], ["core"])

    def test_rejects_old_extra_missing_duplicate_and_invalid_reference_fields(self):
        text = self.reference_copy()
        ref = self.b / self.reference
        previous = json.loads(text)
        del previous["groups"]["templates"]
        put(ref, previous)
        self.assertEqual(self.run_tool(self.b, 2)["invalid"], "reference")
        for key, value in [("schema", 0), ("schema", True), ("new", "PRIVATE"), ("groups", {})]:
            put(ref, {**json.loads(text), key: value})
            self.assertEqual(self.run_tool(self.b, 2)["invalid"], "reference")
        for key, value in [("count", True), ("sha256", "bad"), ("folder", "PRIVATE")]:
            doc = json.loads(text)
            doc["groups"]["rig"][key] = value
            put(ref, doc)
            self.assertEqual(self.run_tool(self.b, 2)["invalid"], "reference")
        put(ref, b'{"schema":1,' + text[1:])
        self.assertEqual(self.run_tool(self.b, 2)["invalid"], "reference")

    def test_missing_changed_or_unapproved_inputs_never_create_output(self):
        for name, value, expected in [
            ("artifacts/llvc/weight.onnx", b"other", "weights"),
            ("artifacts/detector-fixtures/standing.png", b"other", "pictures"),
            ("artifacts/demo-speech-v1/audio/" + sha(b"take") + ".wav", b"bad", "speech"),
            ("artifacts/demo-backup-v1/manifest.json", {"synthetic": False}, "backup"),
            ("artifacts/voice-pilot-v1/matched/" + "2"*64 + ".wav", b"unknown", "mic"),
            ("server/server.js", None, "core")
        ]:
            target = self.a / name
            before = target.read_bytes()
            if value is None:
                target.unlink()
            else:
                put(target, value)
            self.assertEqual(self.run_tool(self.a, 2, "--out")["invalid"], expected)
            self.assertFalse((self.a / self.reference).exists())
            put(target, before)

    def test_unlisted_locations_and_rig_references_are_not_followed(self):
        for switch in ["--mic-wav", "--room-page", "--pose-clips", "--dist", "--studio"]:
            self.run_tool(self.a, 2, "--out", [switch, "server/PRIVATE"])
        path = self.a.parent / "studio/public/characters/onigiri_mc/rig.json"
        model = json.loads(path.read_bytes())
        model["parts"][0]["src"] = "../PRIVATE.png"
        put(path, model)
        self.assertEqual(self.run_tool(self.a, 2, "--out")["invalid"], "rig")
        self.assertFalse((self.a / self.reference).exists())


if __name__ == "__main__":
    unittest.main()
