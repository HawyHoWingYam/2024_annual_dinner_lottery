"""Public synthetic panel routing tests using only in-memory TEST ONLY descriptors."""
import copy
import unittest
from unittest.mock import Mock

if __package__:
    from . import listening_whole as whole
else:
    import listening_whole as whole


def example():
    report = dict(format="whole-handoff-v1", synthetic=True, source="demo-whole-v1",
                  manifestSha256=whole.DEMO_SHA, lines=whole.handoff.LINES.copy(),
                  llvc=dict(rate=16000, block=416, graphSha256=whole.LLVC_SHA),
                  clips={}, sources={})
    for (role,scene), sha in whole.handoff.PINS.items():
        prefix = role+"-"+scene
        data = whole.PINS[prefix]
        report["sources"][prefix+"-whole"] = dict(sha256=sha, durationMs=3200)
        report["clips"][prefix+"-whole"] = dict(scene=scene, source=None, target=role,
                                               sha256=data.prepared48, durationMs=3200)
        for source in whole.handoff.ROLES:
            sha = data.converted16 if source==role else "f"*64
            report["clips"][prefix+"-wet-"+source] = dict(scene=scene, source=source,
                                                         target=role, wet16Sha256=sha)
    return report


class WholeTest(unittest.TestCase):
    def test_exact_public_paths_and_fixed_checksums(self):
        self.assertEqual(len(whole.PINS),6)
        seen = set()
        for role,scene in whole.handoff.PINS:
            dry, new, wet = whole.paths(role,scene)
            self.assertEqual(dry[0].parent, whole.ORIGINALS)
            self.assertEqual(dry[0].name, whole.PINS[role+"-"+scene].take+".wav")
            self.assertEqual(new[0], whole.PREVIEW/"stage48"/f"{role}-{scene}-whole.wav")
            self.assertEqual(wet[0], whole.PREVIEW/"wet16"/f"{role}-{scene}-wet-{role}.wav")
            self.assertEqual([x[2] for x in (dry,new,wet)], [24000,48000,16000])
            for _,sha,_ in (dry,new,wet):
                self.assertRegex(sha, "^[a-f0-9]{64}$")
                seen.add(sha)
        self.assertEqual(len(seen),18)

    def test_two_distinct_questions_per_role_scene(self):
        seen = set()
        def prepare(paths):
            stem = paths[1][0].stem
            seen.add(stem)
            return [f"TEST ONLY {stem} {version}" for version in ("old","whole","dry","wet")]
        pairs = whole.pairs(example(),prepare)
        self.assertEqual(len(seen),6)
        self.assertEqual(len(pairs),12)
        self.assertEqual(len({v for p in pairs for v in p["clips"]}),24)
        for i,(r,s) in enumerate(whole.handoff.PINS):
            a,b = pairs[2*i:2*i+2]
            self.assertEqual([a["kind"],b["kind"]], ["delivery","character"])
            self.assertEqual([p["voice"] for p in (a,b)], [r,r])
            self.assertEqual([p["cue"] for p in (a,b)], ["soundboard_"+s]*2)
            self.assertEqual([v.split()[-1] for v in a["clips"]+b["clips"]], ["old","whole","dry","wet"])

    def test_validate_entire_batch_before_opening_any_file(self):
        report=example()
        k="male_host-bonus_hype"
        for change in (
            lambda x:x.update(synthetic=False), lambda x:x.update(source="wrong"),
            lambda x:x.update(manifestSha256="a"*64),
            lambda x:x["llvc"].update(block=832),lambda x:x["llvc"].update(graphSha256="b"*64),
            lambda x:x["lines"].update(bonus_hype="TEST ONLY"),
            lambda x:x["sources"][k+"-whole"].update(sha256="e"*64),
            lambda x:x["clips"][k+"-whole"].update(sha256="e"*64),
            lambda x:x["clips"][k+"-whole"].update(scene="countdown"),
            lambda x:x["clips"][k+"-wet-male_host"].update(source="female_lively"),
            lambda x:x["clips"][k+"-wet-male_host"].update(target="female_lively"),
            lambda x:x["clips"][k+"-wet-male_host"].update(wet16Sha256="d"*64),
            lambda x:x["clips"].pop(k+"-wet-male_host"),
        ):
            data=copy.deepcopy(report)
            change(data)
            prepare=Mock()
            with self.subTest(change=change), self.assertRaises(ValueError):
                whole.pairs(data,prepare)
            prepare.assert_not_called()


if __name__=="__main__":
    unittest.main()
