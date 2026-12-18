"""Narrow, offline graph rewrite for the pinned 416-sample LLVC reference.

    python -B server/scripts/llvc_state.py
    artifacts/mc-onnx/Scripts/python.exe -B server/scripts/llvc_state.py --check --blocks 16
    artifacts/mc-onnx/Scripts/python.exe -B server/scripts/llvc_state.py --benchmark --blocks 120

Generation uses Python's standard library only. No microphone, downloads, or
production installation. Only explicit checks/benchmarks import the inference stack.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import struct
import time

if __package__:
    from . import llvc_blocks
else:
    import llvc_blocks


BLOCK = 416
SOURCE = llvc_blocks.candidate_path(BLOCK, llvc_blocks.SOURCE.parent)
SOURCE_SHA = llvc_blocks.BLOCK_SHA[BLOCK]
LAB = llvc_blocks.ROOT / "artifacts/llvc-state-lab"
NAME = "KoeAI-LLVC-416-state.llvc.onnx"
STATE_SHA = "2d65878cc7d31ff99edfc71aa5d5f7192fcf392597f63ab08eaaef7f235bca85"
INPUTS = (b"pcm", b"encoder", b"decoder", b"synthesis", b"prenet")
OUTPUTS = (b"audio", b"next_encoder", b"next_decoder", b"next_synthesis", b"next_prenet")
META = {b"avcrt_format": b"llvc-stream-v1", b"sample_rate": b"16000",
        b"left_samples": b"16", b"right_samples": b"16"}
EDGES = (0, 2, 6, 14, 30, 62, 126, 254, 510)


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def candidate_path(directory=LAB):
    return Path(directory) / NAME


def _varint(n):
    require(isinstance(n, int) and not isinstance(n, bool) and 0 <= n < 1 << 64, "Invalid LLVC integer")
    buf = bytearray()
    while n >= 128:
        buf.append(128 | (n & 127))
        n >>= 7
    buf.append(n)
    return bytes(buf)


def _entry(number, value):
    require(isinstance(number, int) and not isinstance(number, bool) and 1 <= number < 1 << 29,
            "Invalid field number")
    require(isinstance(value, (int, bytes, bytearray)) and not isinstance(value, bool),
            "Invalid field value")
    if isinstance(value, int):
        return _varint(number << 3) + _varint(value)
    return _varint(number << 3 | 2) + _varint(len(value)) + value


def _read_varint(data, pos):
    value = 0
    for shift in range(0, 70, 7):
        if pos >= len(data):
            break
        x = data[pos]
        value |= (x & 127) << shift
        pos += 1
        if x < 128:
            return value, pos
    raise ValueError("Malformed LLVC field")


def _fields(data):
    """The two protobuf wire types used by the pinned Model/Graph/Node fields.

    Retain complete encoded fields. Initializer and model contents are not
    deserialized or recomputed. Only derive() accepts external model bytes,
    after checking the exact 416 reference SHA-256.
    """
    pos = 0
    while pos < len(data):
        start = pos
        tag, pos = _read_varint(data, pos)
        require(tag >> 3 and (tag & 7) in (0, 2), "Unexpected LLVC wire type")
        value, pos = _read_varint(data, pos)
        if tag & 7:
            end = pos + value
            require(end <= len(data), "Truncated LLVC field")
            value, pos = data[pos:end], end
        yield tag >> 3, value, data[start:pos]


def _all(msg, key):
    return tuple(v for k, v, _ in _fields(msg) if k == key)


def _one(msg, key):
    values = _all(msg, key)
    require(len(values) == 1, "Missing or repeated LLVC field")
    return values[0]


def _slice(node, constants, expected):
    require(_one(node, 4) == b"Slice", "Expected state slice")
    inputs = _all(node, 1)
    require(len(inputs) == 5 and tuple(constants[x] for x in inputs[1:]) == expected,
            "Unexpected state bounds")
    return inputs[0]


def _concat(tails):
    # ONNX AttributeProto axis=2, type=INT. Inputs [1,512,width] cover
    # every original encoder element exactly once, in ascending time order.
    axis = _entry(1, b"axis") + _entry(3, 2) + _entry(20, 2)
    return (b"".join(_entry(1, x) for x in tails) + _entry(2, b"next_encoder") +
            _entry(3, b"/model/mask_gen/encoder/ConcatState") + _entry(4, b"Concat") + _entry(5, axis))


def _rewrite(nodes):
    require(len(nodes) == 2860, "Unexpected LLVC topology")
    edits, removed, tails = {}, set(), []
    previous = b"encoder"
    for i, (start, end) in enumerate(zip(EDGES, EDGES[1:])):
        # Zero-based NodeProto indices are specific to SOURCE_SHA.
        read = 1596 + 69*i
        join, tail, scatter = read + 1, read + 6, read + 53
        constants = {}
        for idx in (*range(read-4, read), *range(join+1, tail)):
            node = nodes[idx]
            require(_one(node, 4) == b"Constant", "Expected fixed LLVC bounds")
            tensor = _one(_one(node, 5), 5)
            require(_one(tensor, 2) == 7, "Expected INT64 bounds")
            constants[_one(node, 2)] = struct.unpack("<q", _one(tensor, 9))[0]
        require(_slice(nodes[read], constants, (start, end, 2, 1)) == previous,
                "Unexpected encoder state dependency")
        require(_one(nodes[join], 4) == b"Concat" and
                _all(nodes[join], 1)[0] == _one(nodes[read], 2) and
                _one(_one(nodes[join], 5), 3) == (1 << 64) - 1, "Expected time concatenation")
        require(_slice(nodes[tail], constants, (start-end, (1 << 63)-1, 2, 1)) == _one(nodes[join], 2),
                "Unexpected encoder history")
        require(_one(nodes[scatter], 4) == b"ScatterND" and
                _all(nodes[scatter], 1)[0] == previous, "Expected encoder update")
        # The preceding writes were all strictly before 'start'. Read this
        # untouched range from the input, preserving the feature dependency.
        if i:
            edits[read] = b"".join(_entry(1, b"encoder") if k == 1 and v == previous else raw
                                   for k, v, raw in _fields(nodes[read]))
        previous = _one(nodes[scatter], 2)
        tails.append(_one(nodes[tail], 2))
        removed.update(range(tail+1, scatter+1))
    require(previous == b"next_encoder" and len(removed) == 376, "Incomplete encoder replacement")
    # No other branch may read a deleted index expansion or partial result.
    missing = {v for i in removed for v in _all(nodes[i], 2)}
    keep = [edits.get(i, n) for i, n in enumerate(nodes) if i not in removed]
    require(not any(missing.intersection(_all(n, 1)) for n in keep), "Removed state still consumed")
    keep.append(_concat(tails))
    return keep


def _rewrite_graph(graph):
    fields = list(_fields(graph))
    for field, keys in ((11, INPUTS), (12, OUTPUTS)):
        require(tuple(_one(v, 1) for k, v, _ in fields if k == field) == keys, "Changed LLVC interface")
    new_nodes = _rewrite([v for k, v, _ in fields if k == 1])
    # All other protobuf fields, including tensors and public shapes, survive byte for byte.
    return (b"".join(_entry(1, n) for n in new_nodes) +
            b"".join(raw for k, _, raw in fields if k != 1))


def _transform(raw):
    require(digest(raw) == SOURCE_SHA, "Only the verified 416 reference can be transformed")
    model = list(_fields(raw))
    require([v for k, v, _ in model if k == 1] == [8] and
            [_one(v, 2) for k, v, _ in model if k == 8] == [17] and
            sum(k == 7 for k, _, _ in model) == 1, "Unexpected LLVC model version")
    require({_one(v, 1): _one(v, 2) for k, v, _ in model if k == 14} == META, "Changed LLVC metadata")
    return b"".join(_entry(7, _rewrite_graph(v)) if k == 7 else field for k, v, field in model)


def derive(raw):
    graph = _transform(raw)
    require(digest(graph) == STATE_SHA, "Unexpected transformed graph checksum")
    return graph


def _check_path(path):
    llvc_blocks._check_local(path)
    require(not any(llvc_blocks._is_link(parent) for parent in path.parents)
            and path.resolve() == path, "Expected a local LLVC graph path")


def _verified(path, expected):
    path = Path(path).absolute()
    _check_path(path)
    require(path.is_file() and 0 < path.stat().st_size < llvc_blocks.MODEL_LIMIT,
            "Expected an existing local LLVC graph")
    raw = path.read_bytes()
    require(0 < len(raw) < llvc_blocks.MODEL_LIMIT, "Invalid LLVC graph size")
    require(digest(raw) == expected, "LLVC checksum mismatch")
    return raw


def build(directory=LAB, *, source=SOURCE):
    dst = candidate_path(directory).absolute()
    _check_path(dst)
    if dst.exists():
        raise FileExistsError("State graph already exists. Use --check, or choose a fresh output directory.")
    graph = derive(_verified(source, SOURCE_SHA))
    return llvc_blocks.write_verified(dst, graph, STATE_SHA)


def _summary(ms):
    # Linear interpolation as in the existing LLVC block-size comparison.
    try:
        ms = list(ms)
        valid = bool(ms) and all(isinstance(x, (int, float)) and not isinstance(x, bool)
                                 and math.isfinite(x) and x >= 0 for x in ms)
    except (TypeError, OverflowError):
        valid = False
    require(valid, "Invalid inference timings")
    times = sorted(ms)

    def percentile(p):
        pos = p*(len(times)-1)
        i = int(pos)
        return round(times[i]+(times[min(i+1,len(times)-1)]-times[i])*(pos-i), 4)
    return dict(calls=len(times), mean=round(sum(times)/len(times), 4),
                p50=percentile(.50), p95=percentile(.95), p99=percentile(.99),
                max=round(times[-1], 4), budgetMs=26, overBudget=sum(x>26 for x in times))


def compare(path, blocks, benchmark):
    """Exercise every output, never feeding the candidate the reference's next state."""
    require(isinstance(benchmark, bool), "Expected boolean benchmark")
    require(isinstance(blocks, int) and not isinstance(blocks, bool) and 2 <= blocks <= 4096, "Choose 2 to 4096 blocks")
    _verified(SOURCE, SOURCE_SHA)
    _verified(path, STATE_SHA)
    import numpy as np
    import onnxruntime as ort
    if __package__:
        from . import live_voice
    else:
        import live_voice

    sessions = (live_voice.load_session(SOURCE, SOURCE_SHA), live_voice.load_session(path, STATE_SHA))
    names = [name.decode() for name in INPUTS]
    state_shapes = None
    for session in sessions:
        inputs = session.get_inputs()
        require([i.name for i in inputs] == names, "Unexpected LLVC input names")
        for i in inputs:
            require(isinstance(i.shape, (list, tuple)) and i.shape
                    and all(isinstance(d, int) and not isinstance(d, bool) and d > 0 for d in i.shape),
                    f"Invalid shape for {i.name}")
        require(tuple(inputs[0].shape) == (1, 1, BLOCK + 32), "Unexpected PCM shape")
        shapes = [tuple(i.shape) for i in inputs[1:]]
        require(state_shapes is None or shapes == state_shapes, "Mismatched recurrent shapes")
        state_shapes = shapes
        metadata = session.get_outputs()
        require(metadata and metadata[0].shape == [1, 1, BLOCK], "Unexpected output length")
    expected_shapes = [(1, 1, BLOCK), *state_shapes]
    rng = np.random.default_rng(416)
    states = [{name: np.zeros(shape, np.float32) for name, shape in zip(names[1:], state_shapes)}
              for _ in sessions]
    context = np.zeros(32, np.float32)
    times = ([], [])
    hashes = {name.decode(): hashlib.sha256() for name in OUTPUTS}
    warmup = 8 if benchmark else 0
    audible = False
    # Probe arbitrary nonzero histories, then reset both streams to the usual zeros.
    for frame in range(-1-warmup, blocks):
        if frame == -1-warmup:
            for k, tensor in states[0].items():
                tensor[:] = rng.uniform(-.1, .1, tensor.shape)
                states[1][k][:] = tensor
        if frame == 0:
            for state in states:
                for k, tensor in state.items():
                    state[k] = np.zeros_like(tensor)
            context.fill(0)
        t = (np.arange(BLOCK) + frame*BLOCK)/16000
        pcm = (.12*np.sin(2*np.pi*(163*t + 7*t*t)) + .06*np.cos(2*np.pi*601*t)
               + .02*rng.standard_normal(BLOCK)).astype(np.float32)
        if frame >= 0 and frame % 17 == 1:
            pcm.fill(0)
            pcm[0] = .35
            pcm[-1] = -.35
        elif frame >= 0 and frame % 17 in (6,7):
            pcm.fill(0)
        chunk = np.concatenate((context, pcm))[None, None, :]
        context[:] = pcm[-32:]
        outputs = [None, None]
        # AB / BA order reduces systematic bias from which graph ran first.
        for j in ((0, 1) if frame%2 == 0 else (1, 0)):
            inputs = dict(pcm=chunk, **states[j])
            begin = time.perf_counter_ns()
            outputs[j] = sessions[j].run(None, inputs)
            elapsed = (time.perf_counter_ns()-begin)/1e6
            if frame >= 0:
                times[j].append(elapsed)
            states[j] = dict(zip(states[j],outputs[j][1:]))
        require(len(outputs[0]) == len(outputs[1]) == len(OUTPUTS), "Missing LLVC outputs")
        for raw_name, shape, a, b in zip(OUTPUTS, expected_shapes, *outputs):
            name = raw_name.decode()
            require(a.dtype == b.dtype == np.float32 and tuple(a.shape) == tuple(b.shape) == shape and
                    np.isfinite(a).all() and np.isfinite(b).all() and
                    np.array_equal(a.view(np.uint32), b.view(np.uint32)),
                    f"LLVC output differs or nonfinite at block {frame}: {name}")
            hashes[name].update(a.tobytes())
        if frame >= 0 and np.max(np.abs(outputs[0][0])) > 1e-6:
            audible = True
    require(audible, "Both graphs unexpectedly returned silence")
    report = dict(sourceSha256=SOURCE_SHA, sha256=STATE_SHA, bitwiseEqual=True, blockSize=BLOCK,
                  blocks=blocks, probeBlocks=1, warmupBlocks=warmup, checkedBlocks=blocks+warmup+1,
                  outputSha256={k: h.hexdigest() for k,h in hashes.items()},
                  runtime=ort.__version__, numpy=np.__version__)
    if benchmark:
        report["inferenceMs"] = dict(reference=_summary(times[0]), optimized=_summary(times[1]))
        report["speedup"] = round(sum(times[0])/sum(times[1]), 4) if sum(times[1]) > 0 else None
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="Bitwise comparison of all five outputs")
    mode.add_argument("--benchmark", action="store_true", help="Compare and time CPU inference only")
    parser.add_argument("--blocks", type=int, help="Timed blocks per graph, 2 to 4096")
    parser.add_argument("--out", type=Path, default=LAB, help="New graph directory or existing check directory")
    args = parser.parse_args()
    folder = args.out.absolute()
    if (folder.parent != LAB.parent or not (folder.name == LAB.name or folder.name.startswith(LAB.name+"-"))
            or folder.resolve() != folder or folder.is_symlink()):
        parser.error("Choose a direct artifacts/llvc-state-lab[-ID] directory")
    if args.check or args.benchmark:
        for key in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
            os.environ[key] = "1"
        count = args.blocks if args.blocks is not None else (120 if args.benchmark else 16)
        result = compare(candidate_path(folder), count, args.benchmark)
    else:
        if args.blocks is not None:
            parser.error("--blocks requires --check or --benchmark")
        dest = build(folder)
        result = dict(file=dest.name, sourceSha256=SOURCE_SHA, sha256=STATE_SHA,
                      blockSize=BLOCK, bytes=dest.stat().st_size, removedScatterND=8)
    print(json.dumps(result, allow_nan=False))


if __name__ == "__main__":
    main()
