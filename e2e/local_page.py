"""Wait for a page condition without weakening the offline player's CSP."""
from time import monotonic


def wait_local(page, check, *, arg=None, timeout=20000):
    # wait_for_function internally uses eval in page context. Keep the
    # file's normal script restrictions and drive polling from the test.
    deadline = monotonic() + timeout / 1000
    while monotonic() <= deadline:
        if page.evaluate(check, arg):
            return
        page.wait_for_timeout(45)
    raise AssertionError("Timed out observing the offline page: " + check)
