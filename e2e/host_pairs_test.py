"""A07 routing and validation on disposable TEST ONLY byte patterns. No devices or user files."""
import base64
import contextlib
import copy
from collections import Counter
import hashlib
import io
import json
import os
from pathlib import Path
import struct
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
import wave

SCRIPTS = Path(__file__).resolve().parents[1]/"server/scripts"
sys.path.insert(0, str(SCRIPTS))
try:
    import host_pairs as host
finally:
    sys.path.pop(0)


def fixture(i, frames=16000):
    # Vary the sample pattern (not just amplitude) for each route.
    run = 8+i
    period = struct.pack("<h",4200)*run + struct.pack("<h",-4200)*run
    with io.BytesIO() as stream:
        with wave.open(stream,"wb") as wav:
            wav.setparams((1,2,16000,0,"NONE",""))
            wav.writeframes((period*(1+frames//(run*2)))[:2*frames])
        return stream.getvalue()


def encoded(raw):
    return dict(sha256=hashlib.sha256(raw).hexdigest(), audio=base64.b64encode(raw).decode("ascii"))


def export():
    rows = [dict(voiceId=v,scene=s,**encoded(fixture(i*4+j)))
            for i,v in enumerate(host.VOICES) for j,s in enumerate(host.SCENES)]
    return dict(format="onigiri-host-takes-1", testOnly=True, processedOnly=True, engine="LLVC",
                sampleRate=16000, clips=list(reversed(rows)))


def dummy_match(replies):
    for (v,s), samples in replies.items():
        raw = fixture(host.VOICES.index(v)*4+host.SCENES.index(s))
        if samples != raw[44:]:
            raise AssertionError("Wrong reply or PCM header")
        yield (v,s,"reply"), raw
    for i,v in enumerate(host.VOICES):
        for j,s in enumerate(host.CUES):
            for r,route in enumerate(host.ROUTES):
                yield (v,s,route), fixture(8+i*6+j*2+r)


class HostPairs(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory(prefix="host-pairs-TEST-ONLY-"))
        self.root = Path(tmp).resolve()
        self.enterContext(patch.object(host, "ARTIFACTS", self.root))
        self.path = self.root/"host-takes-TEST.json"
        self.doc = export()
        self.write(self.doc)

    def write(self, doc):
        self.path.write_text(json.dumps(doc),encoding="utf-8")

    def test_stdout_and_every_pair(self):
        output = io.StringIO()
        with patch.object(host,"matched",dummy_match), patch.dict(os.environ), contextlib.redirect_stdout(output):
            self.assertEqual(host.main([str(self.path)]),0)
        result = json.loads(output.getvalue())
        self.assertEqual(set(result),{"format","testOnly","media","pairs"})
        self.assertEqual(result["format"],"onigiri-host-pairs-1")
        self.assertIs(result["testOnly"],True)
        self.assertNotIn(self.path.name,output.getvalue())
        self.assertEqual(list(self.root.iterdir()),[self.path])
        self.assertEqual(len(result["media"]),20)
        for sha, data in result["media"].items():
            self.assertEqual(hashlib.sha256(base64.b64decode(data,validate=True)).hexdigest(),sha)
        pairs = result["pairs"]
        self.assertEqual(len(pairs),16)
        self.assertEqual(Counter(p["route"] for p in pairs),{"direct":8,"converted":8})
        self.assertEqual(set(result["media"]),{p[k] for p in pairs for k in ("ref","reply")})
        self.assertEqual(len({(p["voiceId"],p["scene"],p["route"]) for p in pairs}),16)
        for pair in pairs:
            self.assertEqual(set(pair),{"voiceId","scene","route","ref","reply"})
            voice = host.VOICES.index(pair["voiceId"])
            scene = host.SCENES.index(pair["scene"])
            ref = 8+voice*6+(1 if pair["scene"]=="improv" else scene)*2+host.ROUTES.index(pair["route"])
            self.assertEqual(pair["ref"],host.digest(fixture(ref)))
            self.assertEqual(pair["reply"],host.digest(fixture(voice*4+scene)))

    def test_metadata_immutability_and_duplicate_rejection_before_optional_imports(self):
        with patch.object(host,"tools") as tools:
            for change in (dict(format="other"), dict(testOnly=0), dict(testOnly=False), dict(processedOnly=1),
                           dict(processedOnly=False), dict(engine="other"), dict(sampleRate=16000.0),
                           dict(sampleRate=24000), dict(clips=self.doc["clips"][1:]), dict(metadata="private")):
                self.write({**self.doc,**change})
                with self.assertRaises(ValueError):
                    host.build(self.path)
            first, second = self.doc["clips"][:2]
            for change in (dict(voiceId="other"),dict(scene="name"),dict(path="not-allowed"),
                           dict(scene=second["scene"]),dict(audio="*"),dict(audio=first["audio"]+"="),
                           dict(sha256=first["sha256"].upper()),dict(sha256="a"*64),
                           dict(audio=second["audio"],sha256=second["sha256"])):
                data = copy.deepcopy(self.doc)
                data["clips"][0].update(change)
                self.write(data)
                with self.assertRaises(ValueError):
                    host.build(self.path)
            self.path.write_text('{"testOnly":false,'+json.dumps(self.doc)[1:],encoding="utf-8")
            with self.assertRaises(ValueError):
                host.build(self.path)
            tools.assert_not_called()
        other = self.root/"host-takes-alternate.json"
        self.write(self.doc)
        self.path.rename(other)
        with patch.object(host,"matched",dummy_match):
            self.assertIs(host.build(other)["testOnly"],True)

    def test_wav_boundaries_and_headers(self):
        self.assertEqual(len(host.pcm(fixture(1,320000))),640000)
        raw = fixture(0)
        for data in (fixture(0,15999), fixture(0,320001), raw[:-1], raw+b"private", raw[:44]+bytes(32000),
                     raw[:20]+b"\x03\x00"+raw[22:], raw[:22]+b"\x02\x00"+raw[24:],
                     raw[:24]+struct.pack("<I",48000)+raw[28:], raw[:34]+b"\x08\x00"+raw[36:],
                     raw[:36]+b"LIST"+raw[40:], raw[:40]+b"\0"*4+raw[44:]):
            with self.assertRaises(ValueError):
                host.pcm(data)
        self.doc["clips"][0].update(encoded(raw[:-2]))
        self.write(self.doc)
        with self.assertRaises(ValueError):
            host.read_export(self.path)

    def test_only_flat_original_files_and_no_private_error_output(self):
        for target in (self.root/"private.json", self.root/"host-takes-.json",
                       self.root/"sub"/self.path.name, self.root/"host-takes-private.txt"):
            target.parent.mkdir(exist_ok=True)
            target.write_bytes(self.path.read_bytes())
            with self.assertRaises(ValueError):
                host.read_export(target)
        with patch.object(Path,"is_symlink",return_value=True), self.assertRaises(ValueError):
            host.read_export(self.path)
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr), patch.dict(os.environ):
            self.assertEqual(host.main([str(self.root/"host-takes-private.json")]),1)
        self.assertFalse(stdout.getvalue())
        self.assertNotIn("private",stderr.getvalue())
        self.assertNotIn(str(self.root),stderr.getvalue())

    def test_global_level_and_duplicate_after_matching(self):
        self.assertEqual(host.target_level([(-27,-7),(-18,-3)]),-23.0)
        self.assertAlmostEqual(host.target_level([(-27,-7),(-29,-1)]),-29.02)
        with patch.object(host,"matched",return_value=[("first",fixture(1)),("second",fixture(1))]):
            with self.assertRaisesRegex(ValueError,"重複"):
                host.build(self.path)

    def test_public_reference_identity_precedes_pcm_and_uses_only_the_two_pinned_routes(self):
        whole, audio = Mock(), Mock()
        whole.PREVIEW = self.root
        whole.handoff.bounded.return_value = b'{"fixture":true}'
        whole.validate.side_effect = ValueError("wrong role")
        with self.assertRaises(ValueError):
            host.references(whole,audio)
        audio.source.assert_not_called()
        whole.validate.side_effect = None
        def paths(voice, scene):
            # The unused A06 baseline path is deliberately not a file.
            return (None, (self.path,voice+scene+"A",48000), (self.path,voice+scene+"B",16000))
        whole.paths.side_effect = paths
        stage = Mock()
        stage.__len__ = Mock(return_value=48000)
        audio.source.side_effect = lambda path,sha,rate:(None,stage if rate==48000 else sha)
        refs = host.references(whole,audio)
        self.assertEqual(len(refs),12)
        self.assertEqual(audio.source.call_count,12)
        self.assertEqual(stage.reshape.call_count,6)
        stage.reshape.assert_called_with(-1,3)
        for voice in host.VOICES:
            for cue in host.CUES:
                self.assertEqual(refs[voice,cue,"converted"],voice+cue+"B")
                self.assertIn(((self.path,voice+cue+"A",48000),{}),audio.source.call_args_list)

    @unittest.skipUnless(os.environ.get("ONIGIRI_HOST_PAIRS_DSP")=="1","Optional local voice-tools check")
    def test_dsp_on_fictional_inputs_only(self):
        # Opt-in: use the installed voice-tools with no access to A07 or exported audio.
        _, audio = host.tools()
        reference = {}
        for (v,s,r), data in dummy_match({}):
            reference[v,s,r] = audio.np.frombuffer(data[44:],dtype="<i2").astype("float64")/32768
        # Force extra headroom on one file to exercise the common target fallback.
        x = reference["male_host","countdown","direct"]
        x *= .05
        x[8000] = .90
        with patch.object(host,"references",return_value=reference):
            doc = host.build(self.path)
        self.assertIs(doc["testOnly"],True)
        self.assertEqual(len(doc["media"]),20)
        levels = []
        for data in doc["media"].values():
            y, sr = audio.sf.read(io.BytesIO(base64.b64decode(data)))
            self.assertEqual((sr,y.ndim),(16000,1))
            levels.append(audio.loudness.Meter(sr).integrated_loudness(y))
            peak = audio.np.max(audio.np.abs(audio.resample_poly(y,4,1)))
            self.assertLessEqual(peak,10**(-1/20))
        self.assertLess(max(levels),-23)
        self.assertLess(max(levels)-min(levels),.2)


if __name__ == "__main__":
    unittest.main()
