"""Pure LLVC state-rewrite tests. Real graphs are only run by llvc_state.py --check."""
import struct
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

if __package__:
    from . import llvc_state as state
else:
    import llvc_state as state


field = state._entry


def node(op, inputs, out):
    return b"".join(field(1, name) for name in inputs) + field(2, out) + field(4, op)


def example():
    """Small dummy nodes in the same slots as the eight verified state updates."""
    nodes = [node(b"Identity", (b"x",), b"dummy")]*2860
    previous = b"encoder"
    for i, (a, b) in enumerate(zip(state.EDGES, state.EDGES[1:])):
        pos = 1596 + 69*i
        join = f"join{i}".encode()
        read = f"read{i}".encode()
        tail = f"tail{i}".encode()
        update = f"updated{i}".encode() if i<7 else b"next_encoder"
        for index, source, result, start, end in (
            (pos,previous,read,a,b), (pos+6,join,tail,a-b,(1 << 63)-1)
        ):
            keys = []
            for j, number in enumerate((start,end,2,1)):
                name = f"constant-{index}-{j}".encode()
                tensor = field(2,7) + field(9,struct.pack("<q", number))
                nodes[index-4+j] = node(b"Constant", (), name)+field(5, field(5,tensor))
                keys.append(name)
            nodes[index] = node(b"Slice", (source,*keys), result)
        nodes[pos+1] = node(b"Concat", (read,b"feature"), join) + field(5,field(3,(1<<64)-1))
        nodes[pos+53] = node(b"ScatterND", (previous,b"index",tail), update)
        previous = update
    return nodes


class StateRewriteTest(unittest.TestCase):
    def test_rewrite_histories_in_order(self):
        nodes = state._rewrite(example())
        self.assertEqual(len(nodes), 2860-376+1)
        reads = [n for n in nodes if state._one(n,2).startswith(b"read")]
        self.assertEqual(len(reads),8)
        self.assertTrue(all(state._all(n,1)[0] == b"encoder" for n in reads))
        last = nodes[-1]
        self.assertEqual(state._one(last,4), b"Concat")
        self.assertEqual(state._one(last,2), b"next_encoder")
        self.assertEqual(state._all(last,1), tuple(f"tail{i}".encode() for i in range(8)))
        axis = state._one(last,5)
        self.assertEqual((state._one(axis,1),state._one(axis,3),state._one(axis,20)), (b"axis",2,2))

    def test_unknown_structure_or_reader_is_rejected(self):
        nodes = example()
        nodes[1596] = nodes[1596].replace(b"encoder",b"decoder")
        with self.assertRaisesRegex(ValueError, "dependency"):
            state._rewrite(nodes)
        nodes = example()
        nodes[-1] = node(b"Identity", (b"updated2",), b"outside")
        with self.assertRaisesRegex(ValueError, "still consumed"):
            state._rewrite(nodes)

    def test_refuses_unknown_source_before_parsing(self):
        with patch.object(state, "_fields", side_effect=AssertionError("unexpected read")):
            with self.assertRaisesRegex(ValueError, "verified 416"):
                state.derive(b"not the pinned model")
        with patch.object(state, "_transform", return_value=b"different"):
            with self.assertRaisesRegex(ValueError, "checksum"):
                state.derive(b"placeholder")

    def test_existing_graph_is_not_overwritten(self):
        with tempfile.TemporaryDirectory() as root:
            path = state.candidate_path(Path(root).resolve())
            path.write_bytes(b"existing fixture")
            with self.assertRaises(FileExistsError):
                state.build(path.parent,source=path)
            self.assertEqual(path.read_bytes(), b"existing fixture")

    def test_fields_and_timing_summary(self):
        for invalid in (b"\x80",b"\x0a\x04x",b"\x00\x00"):
            with self.assertRaises(ValueError):
                list(state._fields(invalid))
        result = state._summary([1.,26.,27.])
        self.assertEqual((result["p50"],result["p95"],result["overBudget"]), (26.,26.9,1))


if __name__ == "__main__":
    unittest.main()
