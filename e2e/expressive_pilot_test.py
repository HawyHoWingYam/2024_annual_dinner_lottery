"""Isolated fake llama-tts subprocesses only. No model, show data, device or browser."""
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
added_path = str(ROOT) not in sys.path
if added_path:
    sys.path.insert(0, str(ROOT))
try:
    from server.scripts import expressive_pilot as pilot
finally:
    if added_path:
        sys.path.remove(str(ROOT))

FAKE = r'''
import os, struct, sys, threading
from pathlib import Path

args = sys.argv[1:]
def value(name):
    return args[args.index(name) + 1]

assert not any(key.startswith(("LLAMA_ARG_", "MTMD_")) for key in os.environ)
assert "--offline" in args and "--no-mmproj-offload" in args and "--no-escape" in args
assert value("-ngl") == "0"
assert value("-t") == value("-tb") and value("-t") in ["3", "4"]
assert 4 <= int(value("-n")) <= 256
assert Path(value("-m")).read_bytes() == b"tiny model"
assert Path(value("-mm")).read_bytes() == b"tiny projector"
prompt = Path(value("-f")).read_bytes().decode("utf-8")
assert prompt.startswith("(") and ")" in prompt and "\n" not in prompt
out = Path(value("-o"))
assert out.name == "raw.wav" and not out.exists()
if "--tts-speaker-file" in args:
    assert Path(value("--tts-speaker-file")).read_bytes().startswith(b"RIFF")
print("fake", flush=True)
if Path(__file__).with_suffix(".fail").exists():
    out.write_bytes(b"incomplete")
    sys.exit(9)
if prompt.startswith("(timeout)"):
    threading.Event().wait(30)
if prompt.startswith("(broken)"):
    out.write_bytes(b"RIFF")
    sys.exit(0)
floating = int(value("-s")) % 2
width = 4 if floating else 2
samples = (struct.pack("<f", 0.2) if floating else struct.pack("<h", 10)) * 4800
fmt = struct.pack("<HHIIHH", 3 if floating else 1, 1, 48000, 48000 * width, width, 8 * width)
payload = (b"WAVEfmt " + struct.pack("<I", len(fmt)) + fmt + b"JUNK\x01\x00\x00\x00x\x00"
           + b"data" + struct.pack("<I", len(samples)) + samples)
out.write_bytes(b"RIFF" + struct.pack("<I", len(payload)) + payload)
'''

SINGLE = ("--voice", "female_lively", "--scene", "countdown")


class ExpressivePilotTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.artifacts = Path(temp.name).resolve() / "假資料 only"
        self.cpu = self.artifacts / "expressive-cpu"
        self.cpu.mkdir(parents=True)
        self.out = self.artifacts / "試音 only"
        self.fake = self.cpu / "mock.py"
        self.fake.write_text(FAKE, encoding="utf-8")
        pins = {}
        for name, data in [(pilot.MODEL, b"tiny model"), (pilot.PROJECTOR, b"tiny projector")]:
            (self.cpu / name).write_bytes(data)
            pins[name] = (len(data), hashlib.sha256(data).hexdigest())
        patches = mock.patch.multiple(pilot, CLI=(sys.executable, "-B", str(self.fake)), CPU=self.cpu,
                                      PINS=pins, ARTIFACTS=self.artifacts)
        patches.start()
        self.addCleanup(patches.stop)

    def invoke(self, *args, expected=0):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = pilot.main(["--out", str(self.out), *map(str, args)])
        if code != expected:
            logs = [log.read_text(encoding="utf-8", errors="replace") for log in self.out.glob("*/cli.log")]
            self.fail(f"Unexpected return code {code}, expected {expected}\n{err.getvalue()}\n{logs}")
        return [json.loads(line) for line in out.getvalue().splitlines()]

    def record(self, row):
        return json.loads((self.out / row["take"] / "run.json").read_bytes())

    def test_dry_run_public_text_and_no_assets(self):
        self.fake.unlink()
        (self.cpu / pilot.MODEL).unlink()
        plans = self.invoke("--dry-run")
        self.assertEqual(len(plans), 6)
        self.assertEqual({p["voiceId"] for p in plans}, {"female_lively", "male_host"})
        self.assertEqual({p["scene"]: p["text"] for p in plans}, {
            "countdown": "大家準備好未？三、二、一，開獎！",
            "congrats": "恭喜晒！掌聲鼓勵一下各位得獎同事！",
            "bonus_hype": "嘩！多謝特別加碼！全場掌聲同歡呼聲喺邊度呀？",
        })
        for p in plans:
            self.assertEqual(p["prompt"], f"({p['instruction']}){p['text']}")
            self.assertNotIn("--tts-speaker-file", p["flags"])
            self.assertEqual((p["seed"], p["threads"]), (42, 3))
        self.assertFalse(self.out.exists())

    def test_only_requested_extra_scenes_and_anchor_requirement(self):
        requested = ("--voice", "male_host", "--scene", "claim_remind", "--scene", "void_redraw")
        plans = self.invoke("--dry-run", *requested, "--scene", "claim_remind")
        self.assertEqual([r["scene"] for r in plans], ["claim_remind", "void_redraw"])
        self.assertIn("影張靚相", plans[0]["text"])
        self.assertIn("親切", plans[0]["instruction"])
        self.assertIn("惋惜", plans[1]["instruction"])
        self.assertIn("振奮", plans[1]["instruction"])
        self.assertEqual(tuple(pilot.SCENES), ("countdown","congrats","bonus_hype"))
        self.assertEqual(set(pilot.public_lines()), set(pilot.SCENES))
        self.assertFalse(self.out.exists())
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            pilot.parse_args(requested)

    def test_both_extra_scenes_share_the_verified_same_role_anchor(self):
        first = self.invoke(*SINGLE)[-1]
        source = self.out / first["take"] / "raw.wav"
        args = ("--scene", "claim_remind", "--scene", "void_redraw", "--anchor", source)
        self.invoke("--voice","male_host",*args,expected=1)
        records = self.invoke("--voice","female_lively",*args)
        takes = [self.record(row) for row in records if row["status"]=="ok"]
        self.assertEqual(len(takes), 2)
        for take in takes:
            self.assertEqual(take["anchorSha256"], first["sha256"])
            self.assertIn("--tts-speaker-file",take["flags"])

    def test_seed_batch_utf8_pins_and_no_overwrite(self):
        args = (*SINGLE, "--seed", 2, "--seed", 3, "--seed", 3, "--instruction", "（香港粵語，女聲）",
                "--threads", 4, "--max-tokens", 72)
        with mock.patch.dict(os.environ, {"LLAMA_ARG_MODEL": "other", "MTMD_BACKEND_DEVICE": "other"}), \
                mock.patch.object(pilot, "file_sha", wraps=pilot.file_sha) as hashed:
            results = self.invoke(*args)
            self.assertCountEqual([c.args[0] for c in hashed.call_args_list],
                                  [self.fake, self.cpu / pilot.MODEL, self.cpu / pilot.PROJECTOR])
        rows = [self.record(r) for r in results if r["status"] == "ok"]
        self.assertEqual([r["codec"] for r in rows], ["pcm", "float"])
        self.assertEqual([r["seed"] for r in rows], [2, 3])
        for r in results[1::2]:
            folder = self.out / r["take"]
            record = self.record(r)
            self.assertEqual((record["threads"], record["maxTokens"]), (4, 72))
            for key, value in {"-t": "4", "-tb": "4", "-s": str(record["seed"]), "-n": "72"}.items():
                self.assertEqual(record["flags"][record["flags"].index(key) + 1], value)
            self.assertEqual(record["returnCode"], 0)
            self.assertGreater(record["elapsedSec"], 0)
            self.assertEqual((record["durationSec"], record["sampleRate"]), (0.1, 48000))
            self.assertEqual(record["sha256"], hashlib.sha256((folder / "raw.wav").read_bytes()).hexdigest())
            self.assertEqual((folder / "prompt.txt").read_bytes(),
                             "(香港粵語，女聲)大家準備好未？三、二、一，開獎！".encode("utf-8"))
            self.assertIn(b"fake", (folder / "cli.log").read_bytes())
        self.assertEqual([r["status"] for r in self.invoke(*args)], ["reused", "reused"])
        first = self.out / results[1]["take"] / "raw.wav"
        first.write_bytes(first.read_bytes()[:-1] + b"\x7f")
        retry = self.invoke(*args)
        self.assertEqual([r["status"] for r in retry], ["running", "ok", "reused"])
        self.assertNotEqual(results[1]["take"], retry[1]["take"])
        self.assertEqual(first.read_bytes()[-1], 127)
        self.assertEqual(self.invoke(*SINGLE, "--seed", 2)[-1]["status"], "ok")

    def test_anchor_checks_before_reading_unknown_audio(self):
        first = self.invoke(*SINGLE)[-1]
        source = self.out / first["take"] / "raw.wav"
        other = self.artifacts / "unrelated" / "raw.wav"
        other.parent.mkdir()
        other.write_bytes(b"unrelated dummy")
        with mock.patch.object(pilot, "audio_info", side_effect=AssertionError("unexpected WAV read")):
            self.invoke(*SINGLE, "--anchor", other, expected=1)
            self.invoke("--voice", "male_host", "--anchor", source, expected=1)
        result = self.invoke("--voice", "female_lively", "--scene", "congrats", "--anchor", source)[-1]
        record = self.record(result)
        self.assertEqual(record["anchorSha256"], first["sha256"])
        self.assertIn("--tts-speaker-file", record["flags"])
        self.invoke(*SINGLE, "--anchor", self.out / result["take"] / "raw.wav", expected=1)
        source.write_bytes(b"bad")
        self.invoke(*SINGLE, "--anchor", source, expected=1)
        self.assertEqual(len(list(self.out.glob("*/run.json"))), 2)

    def test_failure_keeps_original_then_retries(self):
        failure = self.fake.with_suffix(".fail")
        failure.touch()
        bad = self.invoke(*SINGLE, expected=1)[-1]
        self.assertEqual((bad["status"], bad["returnCode"]), ("failed", 9))
        failure.unlink()
        good = self.invoke(*SINGLE)[-1]
        self.assertNotEqual(bad["take"], good["take"])
        self.assertEqual((self.out / bad["take"] / "raw.wav").read_bytes(), b"incomplete")
        self.assertEqual(self.record(bad)["sha256"], hashlib.sha256(b"incomplete").hexdigest())
        self.assertEqual(self.record(bad)["status"], "failed")
        self.assertEqual(self.record(good)["status"], "ok")
        broken = self.invoke(*SINGLE, "--instruction", "broken", expected=1)[-1]
        self.assertEqual((broken["status"], broken["returnCode"]), ("failed", 0))
        timeout = self.invoke(*SINGLE, "--instruction", "timeout", "--timeout", 1, expected=1)[-1]
        self.assertEqual(self.record(timeout)["status"], "timeout")

    def test_interrupt_stale_record_and_altered_prompt_retry_in_fresh_folders(self):
        lines = pilot.public_lines()
        with mock.patch.object(pilot, "public_lines", return_value=lines), \
                mock.patch.object(pilot.subprocess, "run", side_effect=KeyboardInterrupt):
            row = self.invoke(*SINGLE, expected=130)[-1]
        self.assertEqual(self.record(row)["status"], "interrupted")
        old = self.out / row["take"] / "run.json"
        old.write_bytes(b'{"status": "running"')
        first = self.invoke(*SINGLE)[-1]
        self.assertEqual(first["status"], "ok")
        prompt = self.out / first["take"] / "prompt.txt"
        prompt.write_bytes(b"changed")
        retry = self.invoke(*SINGLE)[-1]
        self.assertEqual(retry["status"], "ok")
        self.assertEqual(len({row["take"], first["take"], retry["take"]}), 3)
        self.assertEqual(prompt.read_bytes(), b"changed")
        self.assertEqual(old.read_bytes(), b'{"status": "running"')

    def test_invalid_cli_paths_and_changed_model_refused(self):
        for args in [("--voice", "unknown"), ("--scene", "welcome"), ("--seed", "-1"),
                     ("--threads", "5"), ("--max-tokens", "0"), ("--anchor", "other.wav"),
                     ("--instruction", "no role"), (*SINGLE, "--instruction", "a)b"),
                     (*SINGLE, "--instruction", "a\nb"), ("--text", "new line")]:
            with self.subTest(args=args), contextlib.redirect_stderr(io.StringIO()), \
                    self.assertRaises(SystemExit) as exc:
                pilot.main(list(args))
            self.assertEqual(exc.exception.code, 2)
        self.invoke("--out", self.artifacts.parent / "outside", expected=1)
        self.invoke("--out", self.cpu, expected=1)
        (self.cpu / pilot.MODEL).write_bytes(b"tiny MODEL")
        self.invoke(*SINGLE, expected=1)
        self.assertFalse(self.out.exists())


if __name__ == "__main__":
    unittest.main()
