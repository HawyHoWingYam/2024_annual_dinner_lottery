"""Optional Windows GPU Engine counters, restricted to the rehearsal's PIDs."""
import ctypes as c
from ctypes import wintypes as w
import math
import os
import re


ENGINE = re.compile(r"pid_(\d+)_(luid_.+?_phys_\d+_eng_\d+)_engtype_(\w+)", re.I)
MORE_DATA = 0x800007D2
DOUBLE = 0x200


class CounterItem(c.Structure):
    # PDH_FMT_COUNTERVALUE_ITEM_W with PDH_FMT_DOUBLE.
    _fields_ = [("name", w.LPWSTR), ("status", w.DWORD), ("percent", c.c_double)]


def usage(items, pids):
    # Processes can share a physical engine. Combine those contributions
    # before taking the busiest engine. Parallel engines are never added.
    engines, matched = {}, set()
    for item in items:
        match = ENGINE.fullmatch(item.name or "")
        if not match or int(match[1]) not in pids or item.status not in (0,1):
            continue
        if not math.isfinite(item.percent) or item.percent < 0:
            continue
        matched.add(int(match[1]))
        key = (match[2], match[3])
        engines[key] = engines.get(key, 0) + item.percent
    if not engines:
        return {}
    stats = {"gpuProcesses":len(matched), "gpuEngines":len(engines),
             "gpuPeakEnginePercent":round(max(engines.values()), 2)}
    for (_, kind), value in engines.items():
        field = "gpu"+kind+"Percent"
        stats[field] = max(stats.get(field, 0), round(value, 2))
    return stats


def require(code, operation):
    if code:
        raise OSError(f"{operation} returned 0x{code:08X}")


class Gpu:
    def __init__(self):
        self.error = None
        self.query = w.HANDLE()
        self.counter = w.HANDLE()
        self.buffer = None
        self.primed = False
        if os.name != "nt":
            self.error = "Windows PDH unavailable"
            return
        try:
            dll = c.WinDLL("pdh")

            def bind(name, *args):
                fn = getattr(dll, "Pdh"+name)
                fn.restype = w.DWORD
                fn.argtypes = args
                return fn

            handle_out = c.POINTER(w.HANDLE)
            size_out = c.POINTER(w.DWORD)
            self.release = bind("CloseQuery", w.HANDLE)
            self.collect = bind("CollectQueryData", w.HANDLE)
            self.read = bind("GetFormattedCounterArrayW", w.HANDLE, w.DWORD, size_out, size_out, c.c_void_p)
            open_query = bind("OpenQueryW", w.LPCWSTR, c.c_size_t, handle_out)
            add = bind("AddEnglishCounterW", w.HANDLE, w.LPCWSTR, c.c_size_t, handle_out)
            require(open_query(None, 0, c.byref(self.query)), "OpenQuery")
            require(add(self.query, r"\GPU Engine(*)\Utilization Percentage", 0, c.byref(self.counter)),
                    "GPU Engine")
        except (OSError, AttributeError) as exc:
            self.error = str(exc)
            self.close()

    def sample(self, pids):
        if not self.query:
            return {}
        try:
            require(self.collect(self.query), "CollectQueryData")
            if not self.primed:
                self.primed = True
                return {}
            count = w.DWORD()
            # The first call sizes the buffer. Reuse it on subsequent polls.
            for _ in range(3):
                size = w.DWORD(c.sizeof(self.buffer) if self.buffer is not None else 0)
                code = self.read(self.counter, DOUBLE, c.byref(size), c.byref(count), self.buffer)
                if code == MORE_DATA:
                    if not 0 < size.value <= 32*1024*1024:
                        raise OSError("Invalid GPU counter buffer size")
                    self.buffer = c.create_string_buffer(size.value+4096)
                    continue
                require(code, "GetFormattedCounterArray")
                if not count.value:
                    raise OSError("No GPU Engine instances")
                items = (CounterItem*count.value).from_buffer(self.buffer)
                stats = usage(items, pids)
                self.error = None if stats else "No valid GPU Engine counters for rehearsal PIDs"
                return stats
            raise OSError("GPU Engine instance list changed during sample")
        except (OSError, ValueError) as exc:
            self.error = str(exc)
            return {}

    def close(self):
        if self.query:
            self.release(self.query)
            self.query = w.HANDLE()
