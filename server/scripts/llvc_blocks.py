"""Build smaller copies of one pinned 16 kHz LLVC reference graph, offline.

    artifacts/mc-onnx/Scripts/python.exe -B server/scripts/llvc_blocks.py

Uses only Python's standard library. Only pcm.shape[2] changes.
The encoder advances 16 input samples per frame. Each decoder window advances
13 frames, so 208, 416 and 832 samples contain 1, 2 and 4 complete groups.
Keep the 16-sample contexts on BOTH sides and carry all four state tensors.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import tempfile

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "artifacts/llvc/KoeAI-LLVC.llvc.onnx"
LAB = ROOT / "artifacts/llvc-block-lab"
SOURCE_SHA = "4ae5246f25828e1dd8d2f44d1af690f6273573560bf2df9199f295d27fe6f656"
BLOCK_SHA = {
    416: "d15a5fc37023710f4aeae9548e65bf1ddcb670823d80daa8d98a4842840cac36",
    208: "c5c2bb06cf7c4b75e7963a22353afe11337ad5a3fb9878b133ec999dadd233ed",
}
# Exact ONNX ValueInfoProto prefix for pcm : float[1,1,...]. This is unique
# in the pinned source. The two-byte protobuf varint for the last dimension
# is the only field that differs in the ONNX 1.18 checker-verified exports.
PCM_PREFIX = bytes.fromhex("5a1a0a0370636d12130a110801120d0a0208010a0208010a0308")


DRIVE_REMOTE = 4
MODEL_LIMIT = 14_000_000


def _drive_type(root):
    if os.name == "nt":
        import ctypes
        drive_type = ctypes.WinDLL("kernel32", winmode=0x800).GetDriveTypeW
        drive_type.argtypes = [ctypes.c_wchar_p]
        drive_type.restype = ctypes.c_uint
        return drive_type(root)


def _is_link(path):
    return path.is_symlink() or getattr(path, "is_junction", lambda: False)()


def _check_local(path):
    if (path.drive.startswith("\\\\") or str(path).startswith(("//", "\\\\"))
            or (path.drive and _drive_type(path.anchor) == DRIVE_REMOTE)
            or _is_link(path) or _is_link(path.parent)):
        raise ValueError("Expected a local model path without links")


def _validate_samples(samples):
    if isinstance(samples, bool) or not isinstance(samples, int) or samples not in BLOCK_SHA:
        raise ValueError("Only 416 or 208 samples are supported")


def candidate_path(samples, directory=LAB):
    _validate_samples(samples)
    return Path(directory) / f"KoeAI-LLVC-{samples}.llvc.onnx"


def derive(raw, samples):
    _validate_samples(samples)
    if not isinstance(raw, (bytes, bytearray)):
        raise ValueError("Expected model bytes")
    if hashlib.sha256(raw).hexdigest() != SOURCE_SHA:
        raise ValueError("Expected the original, verified KoeAI-LLVC reference")
    original = PCM_PREFIX + b"\xe0\x06"  # 832 + 32
    if raw.count(original) != 1:
        raise ValueError("Expected exactly one pcm [1,1,864] input")
    length = samples + 32
    field = bytes((0x80 | (length & 127), length >> 7))
    graph = raw.replace(original, PCM_PREFIX + field, 1)
    if hashlib.sha256(graph).hexdigest() != BLOCK_SHA[samples]:
        raise ValueError("Unexpected block graph checksum")
    return graph


def write_verified(dest, graph, expected):
    """Publish a complete local file without replacing an existing copy."""
    if (not isinstance(graph, (bytes, bytearray)) or not 0 < len(graph) < MODEL_LIMIT
            or not isinstance(expected, str) or len(expected) != 64
            or any(c not in "0123456789abcdef" for c in expected)
            or hashlib.sha256(graph).hexdigest() != expected):
        raise ValueError("Invalid model data")
    dest = Path(dest).absolute()
    _check_local(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    if not dest.exists() and not dest.is_symlink():
        # Two launches can race. Windows rename and POSIX link both fail
        # rather than replacing a file published by the other launcher.
        tmp = tempfile.NamedTemporaryFile(dir=dest.parent, prefix=".llvc-", suffix=".part", delete=False)
        try:
            with tmp:
                tmp.write(graph)
                tmp.flush()
                os.fsync(tmp.fileno())
            try:
                if os.name == "nt":
                    os.rename(tmp.name, dest)
                else:
                    os.link(tmp.name, dest)
            except FileExistsError:
                pass
        finally:
            Path(tmp.name).unlink(missing_ok=True)
    _check_local(dest)
    if (not dest.is_file() or dest.stat().st_size != len(graph)
            or hashlib.sha256(dest.read_bytes()).hexdigest() != expected):
        raise FileExistsError(f"Model checksum mismatch. Refusing to overwrite {dest}")
    return dest


def build(samples, directory=LAB, *, source=SOURCE):
    _validate_samples(samples)
    source = Path(source).absolute()
    _check_local(source)
    if not source.is_file() or not 0 < source.stat().st_size < MODEL_LIMIT:
        raise ValueError("Missing original LLVC model. Install the verified reference first.")
    graph = derive(source.read_bytes(), samples)
    return write_verified(candidate_path(samples, directory), graph, BLOCK_SHA[samples])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--samples", type=int, nargs="+", choices=tuple(BLOCK_SHA), default=list(BLOCK_SHA))
    parser.add_argument("--out", type=Path, default=LAB)
    args = parser.parse_args()
    for samples in args.samples:
        path = build(samples, args.out)
        print(json.dumps(dict(samples=samples, path=str(path), sha256=BLOCK_SHA[samples])))


if __name__ == "__main__":
    main()
