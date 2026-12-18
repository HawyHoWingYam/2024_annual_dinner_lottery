"""Offline parity check for the pinned 832 / 416 / 208 LLVC graphs.

    artifacts/mc-onnx/Scripts/python.exe -B e2e/test_llvc_blocks.py
    artifacts/mc-onnx/Scripts/python.exe -B e2e/test_llvc_blocks.py --benchmark

The benchmark streams the six local public pilot WAVs without resetting state.
It reports CPU inference and complete conversion separately. Never opens a mic.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
THREAD_ENV = ("OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "OMP_NUM_THREADS", "NUMEXPR_NUM_THREADS")
_saved_threads = {}


def setUpModule():
    for name in THREAD_ENV:
        _saved_threads[name] = os.environ.get(name)
        os.environ[name] = "1"


def tearDownModule():
    for name, value in _saved_threads.items():
        if value is None:
            os.environ.pop(name, None)
        else:
            os.environ[name] = value
    _saved_threads.clear()


setUpModule()
added_path = str(ROOT) not in sys.path
if added_path:
    sys.path.insert(0, str(ROOT))
try:
    from server.scripts import llvc_blocks as blocks
finally:
    if added_path:
        sys.path.remove(str(ROOT))
    tearDownModule()

SIZES = (832,416,208)
ROLES = ("female_lively","male_host")
PILOT_SHA = (
    "fad0f3edb0d9388685b899d83cdd4738455afa54f2b8efa360f374f2faef7840",
    "1dbd0a1e65c11d74fc8ef37eca4fafda66df8a7348b32d9c24c726f7a783160a",
    "dde04330f9c6007c40650c978d3f83c0dff865ca2f69a5fb4bc394520985885e",
    "2583296bc44516ee7d491e7ce9fbaa0dc741b4435e2a34b03b98efbcf583285d",
    "a8af95929637ff6a77d8699009fea15d7c6fbde7f2a4f236a21b13442df15131",
    "0659b6e61f4a48a02fb14dbed1f6051164134812a51b6dc5d0b1f0808abfed6c",
)


def dependencies():
    global np, ort, voice
    import numpy as np
    import onnxruntime as ort
    added_path = str(ROOT) not in sys.path
    if added_path:
        sys.path.insert(0, str(ROOT))
    try:
        from server.scripts import live_voice as voice
    finally:
        if added_path:
            sys.path.remove(str(ROOT))


def sessions(folder):
    result = {832:voice.load_session(blocks.SOURCE,blocks.SOURCE_SHA)}
    for n in SIZES[1:]:
        path = blocks.build(n,folder)
        result[n] = voice.load_session(path,blocks.BLOCK_SHA[n])
    for n, model in result.items():
        if model.get_outputs()[0].shape != [1,1,n] or model.get_inputs()[0].shape != [1,1,n+32]:
            raise ValueError("Runtime did not infer the expected frame size")
    return result


class Timed:
    def __init__(self, session):
        self.get_inputs = session.get_inputs
        self.get_outputs = session.get_outputs
        self.invoke = session.run
        self.raw, self.ms = [], []

    def run(self, outputs, inputs):
        t = time.perf_counter()
        result = self.invoke(outputs,inputs)
        self.ms.append((time.perf_counter()-t)*1000)
        self.raw.append(result[0].reshape(-1))
        return result


def compare(models, pcm, role):
    timed = {n:Timed(models[n]) for n in SIZES}
    streams = {n:voice.Stream(timed[n],voice.PITCH[role],role) for n in SIZES}
    converted = {n:[] for n in SIZES}
    cost = {n:[] for n in SIZES}
    state_peak = {n:{} for n in SIZES}
    # Each iteration ends at a common 832-sample boundary. Compare state there
    # but never copy the reference state back to a smaller graph.
    for i, window in enumerate(pcm.reshape(-1,832)):
        for n in SIZES[i%3:]+SIZES[:i%3]:
            for part in window.reshape(-1,n):
                t = time.perf_counter()
                out = streams[n].convert(part)
                cost[n].append((time.perf_counter()-t)*1000)
                converted[n].append(out)
        for n in SIZES[1:]:
            for key, state in streams[n].state.items():
                error = float(np.max(np.abs(state-streams[832].state[key])))
                if not np.isfinite(error):
                    raise ValueError(f"Invalid {key} state")
                state_peak[n][key] = max(state_peak[n].get(key,0),error)
    return {n:dict(neural=np.concatenate(timed[n].raw), output=np.concatenate(converted[n]),
                   stateMaxAbs=state_peak[n], inference=timed[n].ms, total=cost[n]) for n in SIZES}


def timings(ms, n):
    budget = n/16
    p50,p95,p99 = np.percentile(ms,[50,95,99],method="inverted_cdf")
    return dict(calls=len(ms), budgetMs=budget, p50=round(float(p50),3), p95=round(float(p95),3),
                p99=round(float(p99),3), max=round(max(ms),3), overBudget=sum(t>budget for t in ms),
                realTimeFactor=round(sum(ms)/(len(ms)*budget),4))


def residual(reference, other, n):
    a,b = (x.astype(np.float64) for x in (reference,other))
    if not np.isfinite(b).all() or b.shape!=a.shape:
        raise ValueError("Missing or invalid signal")
    d = b-a
    rms = float(np.sqrt(np.mean(d*d)))
    norm = np.linalg.norm(a)
    return dict(peak=float(np.max(np.abs(d))), rms=rms, samplesAbove0p001=int((np.abs(d)>.001).sum()),
                snrDb=round(float(20*np.log10(norm/np.linalg.norm(d))),2) if rms else None,
                correlation=float(np.dot(a,b)/(norm*np.linalg.norm(b))),
                maxBoundaryStepError=float(np.max(np.abs(np.diff(d)[n-1::n]))))


def benchmark(out, loops):
    from test_live_voice import describe, read_mono
    if out.exists() or loops<1:
        raise ValueError("Select a fresh output file and a positive loop count")
    files = sorted((ROOT / "artifacts/voice-pilot-v1/matched").glob("*.wav"))
    if (len(files)!=len(PILOT_SHA) or any(f.is_symlink() for f in files)
            or tuple(hashlib.sha256(f.read_bytes()).hexdigest() for f in files)!=PILOT_SHA):
        raise ValueError("Expected exactly the six public pilot files")
    pcm = np.tile(np.concatenate([read_mono(f) for f in files]),loops)
    padded = np.pad(pcm,(0,-len(pcm)%832))
    models = sessions(blocks.LAB)
    result = dict(seconds=len(pcm)/16000, samples=len(pcm), paddedSamples=len(padded),
                  pilotSha256=PILOT_SHA, inputPcmSha256=hashlib.sha256(pcm.tobytes()).hexdigest(),
                  liveVoiceSha256=hashlib.sha256(Path(voice.__file__).read_bytes()).hexdigest(),
                  sha256={832:blocks.SOURCE_SHA,**blocks.BLOCK_SHA},
                  runtime=ort.__version__, numpy=np.__version__, roles={})
    for role in ROLES:
        print("Comparing",role,len(padded)//832,"continuous blocks",flush=True)
        raw = compare(models,padded,role)
        summary = result["roles"][role] = {}
        for n,row in raw.items():
            item = summary[n] = dict(stateMaxAbs=row["stateMaxAbs"], voice=describe(row["output"]),
                    clipped=int((np.abs(row["output"])>=.97).sum()),
                    inferenceMs=timings(row["inference"],n), conversionMs=timings(row["total"],n))
            if n!=832:
                for key in ("neural","output"):
                    item[key] = residual(raw[832][key],row[key],n)
            print(n,json.dumps(item,allow_nan=False),flush=True)
    out.parent.mkdir(parents=True,exist_ok=True)
    with out.open("x",encoding="utf-8") as f:
        json.dump(result,f,indent=2,allow_nan=False)


@unittest.skipUnless(blocks.SOURCE.is_file(),"Local reference graph required")
class BuildTests(unittest.TestCase):
    def test_standalone_build_without_external_packages(self):
        with tempfile.TemporaryDirectory() as folder:
            subprocess.run([sys.executable,"-I","-S","-B",str(blocks.__file__),"--out",folder],
                           check=True, capture_output=True, timeout=30)
            for n,expected in blocks.BLOCK_SHA.items():
                data = blocks.candidate_path(n,folder).read_bytes()
                self.assertEqual(hashlib.sha256(data).hexdigest(),expected)

    def test_onnx_checker_and_byte_exact_recovery(self):
        tools_str = str(ROOT / "artifacts/graph-tools")
        added_tools = tools_str not in sys.path
        if added_tools:
            sys.path.insert(0, tools_str)
        try:
            import onnx
        except ModuleNotFoundError as exc:
            if (exc.name or "").split(".")[0] not in {"onnx", "google"}:
                raise
            raise unittest.SkipTest("ONNX optional full graph audit unavailable") from exc
        finally:
            if added_tools:
                sys.path.remove(tools_str)
        original = blocks.SOURCE.read_bytes()
        for n in SIZES[1:]:
            derived = onnx.load_from_string(blocks.derive(original,n))
            onnx.checker.check_model(derived,full_check=True)
            derived.graph.input[0].type.tensor_type.shape.dim[-1].dim_value = 864
            self.assertEqual(derived.SerializeToString(deterministic=True),original)


class BlockTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not blocks.SOURCE.is_file():
            raise unittest.SkipTest("Local reference graph required")
        try:
            dependencies()
        except ModuleNotFoundError as exc:
            if (exc.name or "").split(".")[0] not in {"numpy", "onnxruntime", "soundfile", "websockets"}:
                raise
            raise unittest.SkipTest("Local voice environment required") from exc
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        cls.folder = Path(temp.name)
        cls.models = sessions(cls.folder)

    def test_metadata_unchanged(self):
        for n in SIZES[1:]:
            self.assertEqual(self.models[n].get_modelmeta().custom_metadata_map,
                             self.models[832].get_modelmeta().custom_metadata_map)

    def test_unknown_graph_shape_and_overwrite_rejected(self):
        with self.assertRaises(ValueError):
            blocks.derive(b"wrong",416)
        with self.assertRaises(ValueError):
            blocks.derive(blocks.SOURCE.read_bytes(),320)
        with tempfile.TemporaryDirectory() as folder:
            dest = Path(folder)
            path = blocks.candidate_path(208,dest)
            path.write_bytes(b"existing")
            with self.assertRaises(FileExistsError):
                blocks.build(208,dest)
            self.assertEqual(path.read_bytes(),b"existing")

    def test_streaming_parity_across_recurrent_boundaries(self):
        t = np.arange(832*7)/16000
        x = (.17*np.sin(2*np.pi*218*t)+.03*np.sin(2*np.pi*541*t)).astype(np.float32)
        x[1800:2500] = 0
        for role in ROLES:
            rows = compare(self.models,x,role)
            for n in SIZES[1:]:
                with self.subTest(role=role,n=n):
                    self.assertEqual(set(rows[n]["stateMaxAbs"]),{"encoder","decoder","synthesis","prenet"})
                    self.assertLess(max(rows[n]["stateMaxAbs"].values()),.002)
                    np.testing.assert_allclose(rows[n]["neural"],rows[832]["neural"],atol=1e-4)
                    np.testing.assert_allclose(rows[n]["output"],rows[832]["output"],atol=1e-4)


if __name__ == "__main__":
    if "--benchmark" in sys.argv:
        parser = argparse.ArgumentParser(description=__doc__)
        parser.add_argument("--benchmark",action="store_true")
        parser.add_argument("--loops",type=int,default=1)
        parser.add_argument("--out",type=Path,default=blocks.LAB/"comparison.json")
        args = parser.parse_args()
        setUpModule()
        try:
            dependencies()
            benchmark(args.out,args.loops)
        finally:
            tearDownModule()
    else:
        unittest.main()
