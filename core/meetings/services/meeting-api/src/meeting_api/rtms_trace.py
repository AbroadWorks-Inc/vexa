"""One-line tracing for the Zoom RTMS path, off unless ``RTMS_TRACE`` is on.

Every line carries the marker ``[RTMSTRACE]``, so the whole trace can be found — and later removed —
with one grep across both repositories, whatever line numbers have drifted to by then::

    grep -rn RTMSTRACE .

SECRETS NEVER REACH A LOG LINE. A field whose name looks like a credential is replaced with its
length, which is what debugging actually needs: it separates "missing" from "wrong" without printing
the value. This is a backstop, not permission — call sites still pass names and lengths, not secrets.
"""

from __future__ import annotations

import os
import sys
from typing import Any

#: The marker every traced line carries. Grep for this to find or remove the trace.
MARKER = "[RTMSTRACE]"

#: ``RTMS_TRACE`` values that mean on. Anything else — including unset — means off.
_ON = frozenset({"1", "true", "yes", "on"})

#: A field whose name contains one of these is logged as a length, never as a value.
_SECRET_HINTS = ("secret", "password", "token", "signature", "api_key", "apikey", "credential")


def enabled(env: Any = None) -> bool:
    """Whether tracing is on. Read per call so a test can flip it without reimporting."""
    source = env if env is not None else os.environ
    return str(source.get("RTMS_TRACE", "")).strip().lower() in _ON


def safe(name: str, value: Any) -> str:
    """One ``key=value`` pair, with anything credential-shaped reduced to its length."""
    if any(hint in name.lower() for hint in _SECRET_HINTS):
        text = "" if value is None else str(value)
        return f"{name}=<{len(text)} chars>" if text else f"{name}=<unset>"
    return f"{name}={value}"


def trace(event: str, **fields: Any) -> None:
    """Record one step of the RTMS path. A no-op unless ``RTMS_TRACE`` is on.

    PRINTS, rather than going through ``logging``. meeting-api configures no logging at all — no
    ``basicConfig``, no handler, no ``dictConfig`` — and its own structured lines are
    ``print(..., file=sys.stdout)`` (``obs.py``). A custom logger therefore has no handler, Python
    falls back to ``logging.lastResort``, and that emits only at WARNING and above: an INFO record
    is discarded in silence. The first version of this did exactly that, and every trace point in
    production emitted nothing while its tests stayed green, because ``caplog`` attaches its own
    handler and captures records nothing would ever print.

    stdout, not stderr: the container collects them together, but stderr reads as a fault.
    ``flush`` because the pod may be killed between a meeting ending and the buffer draining.
    """
    if not enabled():
        return
    body = " ".join(safe(k, v) for k, v in fields.items())
    print(f"{MARKER} {event}{f' {body}' if body else ''}", file=sys.stdout, flush=True)
