"""Check exact dependency pins and isolation between Python environments."""

import re
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
VOICE_DIR = ROOT / "server" / "scripts"
TORCH_PACKAGES = {"torch", "torchaudio", "torchvision"}
PIN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*==[A-Za-z0-9][A-Za-z0-9._+-]*")
LOCAL_PATH = re.compile(r"""file://|(?:^|[\s"'=])[a-z]:[\\/]|\\\\\S""", re.IGNORECASE)


def validate_lockfile_bytes(raw: bytes, label: str) -> dict[str, str]:
    """Return normalized pins or raise ValueError for invalid lockfile content."""
    if raw.startswith(b"\xef\xbb\xbf"):
        raise ValueError(f"{label} contains a UTF-8 BOM")
    if b"\x00" in raw:
        raise ValueError(f"{label} contains a NUL byte")
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError(f"{label} contains invalid UTF-8 at byte {exc.start}") from exc

    pins = {}
    for number, line in enumerate(text.splitlines(), 1):
        location = f"{label}:{number}"
        if LOCAL_PATH.search(line):
            raise ValueError(f"{location} contains a local path")
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if not PIN.fullmatch(line):
            raise ValueError(f"{location} expected an exact name==version pin")
        name, version = line.split("==")
        name = re.sub(r"[-_.]+", "-", name).lower()
        if name in pins:
            raise ValueError(f"{location} duplicate package {name}")
        pins[name] = version

    if not pins:
        raise ValueError(f"{label} contains no pinned packages")
    return pins


def parse_lockfile(path: Path) -> dict[str, str]:
    return validate_lockfile_bytes(path.read_bytes(), path.name)


class RequirementsPinsTests(unittest.TestCase):
    def voice_pins(self, filename: str) -> dict[str, str]:
        path = VOICE_DIR / filename
        if not path.exists():
            self.skipTest(f"{filename} absent from checkout")
        return parse_lockfile(path)

    def assert_no_nvidia(self, pins: dict[str, str]) -> None:
        self.assertFalse([name for name in pins if name.startswith("nvidia-")])

    def test_rig(self):
        pins = parse_lockfile(ROOT / "scripts" / "requirements-rig.txt")
        self.assertFalse({"numpy", "pillow"} - pins.keys())
        self.assertFalse((TORCH_PACKAGES | {"onnxruntime", "onnxruntime-gpu"}) & pins.keys())
        self.assert_no_nvidia(pins)

    def test_voice_cpu(self):
        pins = self.voice_pins("requirements-voice.txt")
        self.assertFalse({"onnxruntime", "numpy"} - pins.keys())
        self.assertFalse((TORCH_PACKAGES | {"onnxruntime-gpu"}) & pins.keys())
        self.assert_no_nvidia(pins)

    def test_voice_gpu(self):
        pins = self.voice_pins("requirements-voice-gpu.txt")
        required = {
            "onnxruntime-gpu",
            "nvidia-cudnn-cu12",
            "nvidia-cublas-cu12",
            "nvidia-cuda-runtime-cu12",
        }
        self.assertFalse(required - pins.keys())
        self.assertFalse(TORCH_PACKAGES & pins.keys())
        for name, version in pins.items():
            self.assertFalse(version.endswith("+cu128"), name)

    def test_voice_blackwell_cu128(self):
        pins = self.voice_pins("requirements-voice-blackwell-cu128.txt")
        required = TORCH_PACKAGES | {"transformers", "pycantonese"}
        self.assertFalse(required - pins.keys())
        for name in TORCH_PACKAGES:
            self.assertTrue(pins[name].endswith("+cu128"), f"{name}=={pins[name]}")
        self.assertFalse({"onnxruntime", "onnxruntime-gpu"} & pins.keys())
        self.assert_no_nvidia(pins)


class ValidatorTests(unittest.TestCase):
    def test_normalized_pins(self):
        raw = b"# Example\r\nMy._-Package==1.0+cu128\r\n"
        self.assertEqual(validate_lockfile_bytes(raw, "fixture"), {"my-package": "1.0+cu128"})

    def test_invalid_bytes_and_paths(self):
        for prefix in (
            b"\xef\xbb\xbf# comment",
            b"# \xff",
            b"# \x00",
            b"# file:///tmp/a.whl",
            rb"# X:\wheels\pkg.whl",
            b"# path='X:/wheels/pkg.whl'",
            rb"# \\host\share\pkg.whl",
            rb"pkg @ X:\wheels\pkg.whl",
        ):
            with self.subTest(prefix=prefix), self.assertRaises(ValueError):
                validate_lockfile_bytes(prefix + b"\nnumpy==2.0", "fixture")

    def test_invalid_requirements(self):
        for line in (
            b"numpy==2.*",
            b"numpy>=2.0",
            b"numpy",
            b'numpy; python_version >= "3.11"',
            b"--find-links ./wheels",
            b"-r requirements.txt",
            b"git+https://example.invalid/pkg.git",
            b"pkg @ https://example.invalid/a.whl",
        ):
            with self.subTest(line=line), self.assertRaises(ValueError):
                validate_lockfile_bytes(b"other==1\n" + line, "fixture")

    def test_duplicate_packages(self):
        for raw in (b"Pillow==12.0.0\npillow==12.0.0", b"My._Pkg==1\nmy-pkg==2"):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                validate_lockfile_bytes(raw, "fixture")

    def test_empty_lockfiles(self):
        for raw in (b"", b" \n# comment only\n"):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                validate_lockfile_bytes(raw, "fixture")


if __name__ == "__main__":
    unittest.main()
