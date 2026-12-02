"""One-line tracing for the Zoom RTMS path, off unless ``RTMS_TRACE`` is on.

Every line carries the marker ``[RTMSTRACE]``, so the whole trace can be found — and later removed —
with one grep across both repositories, whatever line numbers have drifted to by then::

    grep -rn RTMSTRACE .

SECRETS NEVER REACH A LOG LINE. A field whose name looks like a credential is replaced with its
length, which is what debugging actually needs: it separates "missing" from "wrong" without printing
the value. This is a backstop, not permission — call sites still pass names and lengths, not secrets.
"""

from __future__ import annotations

import logging
import os
from typing import Any

log = logging.getLogger("rtms.trace")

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
    """Record one step of the RTMS path. A no-op unless ``RTMS_TRACE`` is on."""
    if not enabled():
        return
    body = " ".join(safe(k, v) for k, v in fields.items())
    log.info("%s %s%s", MARKER, event, f" {body}" if body else "")
