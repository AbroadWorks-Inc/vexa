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
from urllib.parse import urlsplit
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
#: The platforms whose pod captures through Zoom RTMS instead of opening a browser. It is read
#: HERE only to hand it to the pod (``spawn_env_with_rtms_platforms``); the decision itself is the
#: pod's, in ``rtms-session.ts``. One value, one reader, so the two ends cannot drift apart.
BROWSER_BOT_DISABLED_PLATFORMS = "BROWSER_BOT_DISABLED_PLATFORMS"


#: THE definition of the Zoom RTMS session's shape: the key it carries in an entry's
#: ``metadata.rtms`` and in ``meetings.data``, mapped to the environment name the bot reads.
#:
#: It lives here because two places need it — the entries path that stores a session and the spawn
#: that hands it to the pod — and because the pod reads these exact names. Two copies of a mapping
#: drift, and a pod handed the wrong names waits for a session it has already been given.
RTMS_ENV_BY_SESSION_KEY = {
    "meeting_uuid": "ZOOM_RTMS_MEETING_UUID",
    "stream_id": "ZOOM_RTMS_STREAM_ID",
    "server_url": "ZOOM_RTMS_SERVER_URL",
}


#: What ``BROWSER_BOT_DISABLED_PLATFORMS`` means when it is NOT set — the pod's own
#: ``RTMS_ONLY_WHEN_UNSET`` in ``rtms-session.ts``, mirrored here. Pinned by
#: ``test_rtms_unset_default_matches_the_bot``.
RTMS_ONLY_WHEN_UNSET = "zoom"

#: The Zoom accounts whose meetings RTMS can actually stream, as a comma-separated host list
#: (``abroadworks.zoom.us``). RTMS streams only from accounts where our Zoom app is installed, so a
#: client's meeting on their own Zoom is not capturable this way and no setting of ours makes it
#: one. Those meetings take the browser bot instead, which is how they were recorded before RTMS.
#:
#: UNSET OR EMPTY ALLOWS EVERYTHING, which is today's behaviour exactly. An allow-list that starts
#: by allowing everything cannot break a meeting that works now.
ZOOM_RTMS_HOSTS = "ZOOM_RTMS_HOSTS"


def is_rtms_only(platform: Optional[str], spawn_env: Optional[dict]) -> bool:
    """Does THIS spawn capture through RTMS instead of opening a browser?

    Read from the spawn's OWN env — the very string the pod will read in ``rtms-session.ts`` — so
    the image a pod is given and the behaviour it chooses cannot drift apart. Absent means ``zoom``
    on both sides; EMPTY is the deliberate way back to browser bots, and has to bring the browser
    image back with it, or that escape hatch produces a pod with no browser in it.
    """
    raw = (spawn_env or {}).get(BROWSER_BOT_DISABLED_PLATFORMS)
    if raw is None:
        raw = RTMS_ONLY_WHEN_UNSET
    listed = {p.strip().lower() for p in str(raw).split(",") if p.strip()}
    name = (platform or "").strip().lower()
    return name != "" and name in listed


_READ_ENV = object()


def _is_zoom_we_cannot_stream(meeting_url: object, hosts_raw: object) -> bool:
    """A Zoom meeting on an account that is not ours, and therefore cannot reach us over RTMS."""
    allowed = {h.strip().lower() for h in str(hosts_raw or "").split(",") if h.strip()}
    if not allowed or not meeting_url:
        return False
    host = (urlsplit(str(meeting_url)).hostname or "").lower()
    # Anchored on the dot: `abroadworks.zoom.us.evil.com` is not a Zoom host, and this setting
    # does not act on anything that is not one -- Meet, Jitsi and LiveKit included.
    if host != "zoom.us" and not host.endswith(".zoom.us"):
        return False
    return host not in allowed


def spawn_env_with_rtms_platforms(
    extra_env: Optional[dict],
    *,
    raw: object = _READ_ENV,
    meeting_url: object = None,
    hosts: object = _READ_ENV,
) -> Optional[dict]:
    """``extra_env`` plus the RTMS platform list, so the POD IS TOLD rather than deriving it.

    One source of truth: meeting-api owns which platforms are captured without a browser, and the
    bot reads what it is given. Passed RAW, unset included, because the two cases differ in the
    bot: ABSENT means ``zoom`` there (a lost variable must never put a browser bot in a Zoom
    call), while EMPTY is the deliberate, image-free way back to browser bots.
    """
    value = os.getenv(BROWSER_BOT_DISABLED_PLATFORMS) if raw is _READ_ENV else raw
    hosts_raw = os.getenv(ZOOM_RTMS_HOSTS) if hosts is _READ_ENV else hosts
    if _is_zoom_we_cannot_stream(meeting_url, hosts_raw):
        # EMPTY, which `invocation.py` also reads for the profile -- so this pod is told to open a
        # browser AND handed the image that has one. Overrides an unset value too: absent protects
        # Zoom from a browser bot, which is the wrong protection for a stream that cannot arrive.
        value = ""
    if value is None:
        return extra_env
    return {**(extra_env or {}), BROWSER_BOT_DISABLED_PLATFORMS: str(value)}


def rtms_session_key(meeting_id: object) -> str:
    """Where a pod that started BEFORE its meeting reads the session Zoom issues later.

    A KEY, not the `bot_commands:meeting:{id}` channel the bot already listens on: redis pub/sub
    keeps nothing for a late subscriber, and a pod still booting when Zoom rings would miss the
    message — after which Zoom discards the meeting's audio 60 seconds later.
    """
    return f"rtms_session:meeting:{meeting_id}"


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
