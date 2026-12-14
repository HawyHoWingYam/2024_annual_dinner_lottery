"""Synthetic fixture tests only. No model files, event data, or hardware needed."""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy as np

if __package__:
    from . import meanvc_engine as vc, meanvc_trial as trial
else:
    import meanvc_engine as vc
    import meanvc_trial as trial


class ModelFixture:
    def __init__(self):
        self.steps = []
        self.positions = []
        self.windows = []
        self.synth = self.encoder = self.flow = self

    def run(self, outputs, feeds):
        if "wave" in feeds:
            return [np.ones((1, 256), np.float32)]
        if "fbank" in feeds:
            assert feeds["fbank"].shape == (1,11,80)
            self.positions.append(int(feeds["offset"]))
            begin = len(self.positions)
            bn = np.repeat(np.array([[[begin],[begin+1]]], np.float32), 256, axis=2)
            return bn, feeds["att_cache"], feeds["cnn_cache"]
        if "cond" in feeds:
            k,v = feeds["k_cache"], feeds["v_cache"]
            assert feeds["x"].shape == (1,8,80)
            assert feeds["cond"].shape == (1,8,256)
            assert k.shape == v.shape
            self.steps.append((int(feeds["offset"]), k.shape[-2], feeds["t"].item()))
            self.windows.append(feeds["x"].copy())
            more = np.zeros((4,1,2,4,64), np.float32)
            return np.zeros_like(feeds["x"]), np.concatenate((k,more), 3), np.concatenate((v,more),3)
        assert feeds["mel"].shape == (1,80,6)
        a = np.zeros((1,321,6), np.float32)
        a[:,4,:] = 22
        return a, np.zeros_like(a)


class VoiceCases(unittest.TestCase):
    def test_dual_lane_clock_and_cache(self):
        graphs=ModelFixture()
        stream=vc.Voice(graphs,np.ones((1,256),np.float32),history=32)
        for n in range(12):
            out=stream.convert(np.zeros(640,np.float32))
            self.assertEqual(out.shape,(640,))
            self.assertTrue(0 < np.abs(out).max() <= .971)
            self.assertEqual(out.dtype,np.float32)
            self.assertEqual(graphs.steps[-2:], [(4*n,min(n*4,32),t) for t in (1., .5)])
        self.assertEqual(graphs.positions,[4,4,6,6,8,8,10,10,12,12,14,14])
        for n in range(0,20,2):
            # Future frames are carried forward without resampling the noise.
            np.testing.assert_array_equal(graphs.windows[n][:,4:],graphs.windows[n+2][:,:4])

    def test_one_lane_and_bounded_history(self):
        graphs=ModelFixture()
        stream=vc.Voice(graphs,np.ones((1,256),np.float32),steps=1,dual=False)
        stream.lanes[0].pos=3998
        stream.offset=3996
        for _ in range(4):
            stream.convert(np.zeros(640,np.float32))
        self.assertEqual(graphs.positions,[3998,4])
        self.assertEqual(graphs.steps,[(3996,0,1.),(0,0,1.),(4,4,1.),(8,8,1.)])

    def test_failures_do_not_pass_original_input(self):
        stream=vc.Voice(ModelFixture(),np.ones((1,256),np.float32))
        for bad in (np.zeros(500),np.full(640,np.nan)):
            with self.assertRaises(ValueError):
                stream.convert(bad)
        x=np.linspace(-.3,.3,640,dtype=np.float32)
        for y in (x, np.full(640,np.nan)):
            with patch.object(stream,"_wave",return_value=y), self.assertRaises(RuntimeError):
                stream.convert(x)
        with patch.object(stream,"_mel",side_effect=ValueError), self.assertRaises(RuntimeError):
            stream.convert(x)

    def test_fixed_synthetic_timbre_records(self):
        with tempfile.TemporaryDirectory() as t:
            root=Path(t)
            voices={}
            for i,role in enumerate(vc.ROLES):
                data = np.full(256,i+1,dtype="<f4").tobytes()
                (root/(role+".f32")).write_bytes(data)
                voices[role]=dict(origin="expressive-pilot-v1", scene="countdown",
                                  sourceSha256=str(i)*64,vectorSha256=hashlib.sha256(data).hexdigest())
            record=root/"anchors.json"
            spec=dict(format=vc.VOICE_FORMAT,synthetic=True,voices=voices,revision=vc.REVISION)
            record.write_text(json.dumps(spec))
            found=vc.load_anchors(root)
            self.assertEqual(tuple(found),vc.ROLES)
            self.assertEqual(found[vc.ROLES[1]].shape,(1,256))
            for flag in (False,1,"true"):
                record.write_text(json.dumps(dict(spec,synthetic=flag)))
                with self.assertRaises(ValueError):
                    vc.load_anchors(root)
            record.write_text(json.dumps(spec))
            (root/(vc.ROLES[0]+".f32")).write_bytes(b"x"*1024)
            with self.assertRaises(ValueError):
                vc.load_anchors(root)

    def test_resample_and_reference(self):
        for rate in (16000,24000,32000,44100,48000):
            original=.2*np.sin(2*np.pi*440*np.arange(rate//3)/rate)
            y=trial.resample(original,rate)
            self.assertAlmostEqual(y.size,16000/3,delta=1)
            self.assertLess(np.max(np.abs(y[64:-64]-.2*np.sin(2*np.pi*440*np.arange(64,len(y)-64)/16000))), .001)
        with self.assertRaises(ValueError):
            vc.encode_reference(ModelFixture(),np.zeros(32000,np.float32))
        with self.assertRaises(ValueError):
            vc.encode_reference(ModelFixture(),np.ones(1600,np.float32))
        self.assertEqual(vc.encode_reference(ModelFixture(),np.tile(y,7)).shape,(1,256))
        self.assertIsNone(trial.envelope_ms(np.zeros(640)))
        self.assertEqual(trial.envelope_ms(np.r_[np.zeros(160),np.ones(320)]),10)

    def test_invalid_or_truncated_model_stays_local(self):
        with tempfile.TemporaryDirectory() as t:
            f=Path(t)/vc.ENCODER
            with self.assertRaises(ValueError):
                vc.check_file(f)
            f.write_bytes(b"small")
            with self.assertRaises(ValueError):
                vc.check_file(f)


if __name__ == "__main__":
    unittest.main()
