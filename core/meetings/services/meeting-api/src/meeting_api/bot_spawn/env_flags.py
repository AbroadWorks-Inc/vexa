"""Boolean env flags that survive a set-but-empty value.

``os.getenv("TRANSCRIBE_ENABLED", "true")`` only falls back to the default when the key is
ABSENT. An env-file line with no value — ``TRANSCRIBE_ENABLED=``, which ``.env.example`` ships and
``docker run --env-file`` passes through verbatim — resolves to ``""``, and ``"" == "true"`` is
False. The default silently inverts.

That is not academic: it is the v0.12.5 release-witness failure. Lite's ``make up`` runs
``docker run --env-file $(ENV_FILE)`` and does not ``-e``-override these keys, so every Lite
self-host seeded from ``.env.example`` spawned capture-only bots — a bot that joins, behaves
normally, and transcribes nothing, with no error anywhere. Compose is accidentally immune because
``${TRANSCRIBE_ENABLED:-true}`` treats empty as unset; Lite has no such rescue.

config.v1 (``when_unconfigured``) states the contract these flags must keep: *bots must opt out
explicitly* to spawn capture-only. An empty string is not an explicit opt-out, and neither is a
typo — so only a recognized false value opts out. Anything unrecognized keeps the default and warns
rather than silently disabling the product's core value.
"""

import logging
import os
from typing import Optional

log = logging.getLogger(__name__)

_TRUE = ("true", "1", "yes", "on")
_FALSE = ("false", "0", "no", "off")


def env_flag(name: str, default: bool = True, raw: Optional[str] = None) -> bool:
    """Resolve ``name`` as a boolean, treating unset and set-but-empty alike.

    ``raw`` is an injection seam for tests; production passes ``None`` and reads the environment.
    Vocabulary matches the request-body parsers in ``router.py`` so ``TRANSCRIBE_ENABLED=1`` and
    ``transcribe_enabled: "1"`` cannot disagree.
    """
    value = os.getenv(name) if raw is None else raw
    if value is None or not value.strip():
        return default
    v = value.strip().lower()
    if v in _TRUE:
        return True
    if v in _FALSE:
        return False
    log.warning(
        "%s=%r is not a recognized boolean (%s / %s) — keeping the default %s. "
        "An unrecognized value is not an explicit opt-out.",
        name, value, "/".join(_TRUE), "/".join(_FALSE), default,
    )
    return default


class InvalidFlagValue(ValueError):
    """A caller-supplied flag value that is neither a bool nor a recognized boolean string."""

    def __init__(self, field: str):
        super().__init__(f"{field} must be a boolean")
        self.field = field


def resolve_spawn_flag(
    env_name: str,
    value: Optional[object] = None,
    *,
    default: bool = True,
    field: Optional[str] = None,
) -> bool:
    """THE single resolution for a spawn boolean, shared by every caller of ``request_bot``.

    An explicit caller value wins; otherwise the env decides (through ``env_flag``, so a
    set-but-empty value keeps the default rather than inverting it). The caller value is
    type-validated — a bool is honored, a recognized string is parsed, an empty string is an
    explicit False (a request body that says ``""`` asked for off), and anything else raises
    ``InvalidFlagValue`` rather than being ``bool()``-coerced (which turned ``"false"`` into True).

    It lives HERE, not in ``router.py``, because the HTTP route is not the only spawner: the
    auto-join sweep spawns the same bots and must resolve the same way. When the sweep read no
    default at all it inherited ``request_bot``'s ``recording_enabled=False`` and every
    calendar-joined bot silently skipped recording while every manual bot recorded (#1216, proven
    on stage rev 194 by meetings 26353/26354). One resolver is what makes that drift impossible.
    """
    if value is None:
        return env_flag(env_name, default)
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        v = value.strip().lower()
        if v in _TRUE:
            return True
        if v in _FALSE or v == "":
            return False
    raise InvalidFlagValue(field or env_name.lower())


#: §8d — platforms for which a BROWSER BOT is the wrong way to capture a meeting, because the
#: platform is captured another way. Set to ``zoom`` once Zoom RTMS is live: Zoom streams the
#: meeting's audio to us server-side, so a browser bot in the same room is both a second recording
#: and a thing Zoom refuses anyway.
#:
#: ONE value, read by BOTH halves of the decision — the calendar sweep's due filter
#: (``auto_join.due_rows``), which never marks such a row due, and the spawn guard
#: (``service.refuse_browser_bot``), which refuses one arriving by any other door. Two separate
#: switches could disagree; this one cannot disagree with itself.
BROWSER_BOT_DISABLED_PLATFORMS = "BROWSER_BOT_DISABLED_PLATFORMS"


def browser_bot_disabled_platforms(
    raw: Optional[str] = None, env: Optional[dict] = None
) -> frozenset[str]:
    """The platforms whose browser bot is disabled, lower-cased.

    Unset or empty ⇒ an empty set, which disables nothing: an existing deployment is unchanged
    until someone sets the value. ``raw`` and ``env`` are test seams; production reads the process
    environment. Case and surrounding spaces are ignored, because the value is typed by a person
    into a Helm file and ``Zoom`` silently continuing to send bots is the failure this prevents.
    """
    if raw is None:
        source = os.environ if env is None else env
        raw = source.get(BROWSER_BOT_DISABLED_PLATFORMS, "")
    return frozenset(p.strip().lower() for p in (raw or "").split(",") if p.strip())


#: THE definition of the Zoom RTMS session's shape: the key it carries in an entry's
#: ``metadata.rtms`` and in ``meetings.data``, mapped to the environment name the bot reads.
#:
#: It lives here because three places need it — the entries path that stores a session, the spawn
#: that hands it to the pod, and the guard that refuses a browser bot unless one is present. Three
#: copies of a mapping drift; the one that drifts silently is the guard, and a guard that checks
#: for the wrong names refuses nothing.
RTMS_ENV_BY_SESSION_KEY = {
    "meeting_uuid": "ZOOM_RTMS_MEETING_UUID",
    "stream_id": "ZOOM_RTMS_STREAM_ID",
    "server_url": "ZOOM_RTMS_SERVER_URL",
}


def rtms_env_from_data(data: Optional[dict]) -> Optional[dict[str, str]]:
    """A meeting's stored RTMS session as the pod's environment, or ``None``.

    ``None`` rather than ``{}`` for a meeting with no session: every other spawn must take the
    browser path exactly as before. ALL THREE OR NOTHING — ``meetings.data`` is JSONB that has
    outlived several schema shapes, and a partial set would start a pod that cannot sign its
    handshake, falls through to the browser path, and joins the call.
    """
    session = (data or {}).get("rtms") if isinstance(data, dict) else None
    if not isinstance(session, dict):
        return None
    env: dict[str, str] = {}
    for key, env_name in RTMS_ENV_BY_SESSION_KEY.items():
        value = session.get(key)
        if not isinstance(value, str) or not value.strip():
            return None
        env[env_name] = value.strip()
    return env
