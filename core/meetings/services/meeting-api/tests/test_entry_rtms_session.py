"""The Zoom RTMS session rides to the spawn inside an entry's ``metadata``.

Zoom's `meeting.rtms_started` webhook hands us three short-lived values — the meeting uuid, the
stream id and the media server url — and the capture pod needs all three to sign its handshake.
They reach it through an ENTRY rather than ``POST /bots``, because an entry names WHOSE meeting it
is (`user`, in the body) while `POST /bots` takes the person from the API key and would file the
recording under the portal's service account instead of the host's.

THE SHAPE MIRRORS ``auto_join`` ON PURPOSE. That decision already travels exactly this route —
``metadata`` → ``Plan`` → ``meetings.data`` → the spawn — under the key ``metadata.olanote``. This
uses ``metadata.rtms`` and the same totality rule: a malformed blob from one sender must never
raise, because several senders can point at one meeting and one bad payload cannot be allowed to
break intake for the others.

ALL THREE OR NOTHING. A partial session cannot sign a handshake. Worse, the bot's own
``rtmsConfigFromEnv`` returns null for a partial set and falls through to the BROWSER path — so a
half-carried session is not a degraded capture, it is a bot walking into a Zoom call. Every
"partial" case below therefore reads as no session at all.
"""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from meeting_api.intake.rules import RTMS_SESSION_KEYS, entry_rtms_session, recompute

UUID = "cYYt0W4vSACiKPwOua2MPg=="
STREAM = "20f5f07e4e434e028692006cd88387fc"
SERVER = "wss://zoomiad206-247-10-121zssgw.iad.zoom.us:443"
SESSION = {"meeting_uuid": UUID, "stream_id": STREAM, "server_url": SERVER}
META = {"rtms": dict(SESSION)}

NOW = datetime(2026, 12, 2, 10, 0, tzinfo=timezone.utc)


class FakeEntry:
    """An entry as ``recompute`` reads one (the ``Planned`` protocol)."""

    def __init__(self, metadata=None, *, title=None, url="https://us02web.zoom.us/j/85265152551"):
        self.start = NOW
        self.end = None
        self.title = title
        self.time_zone = None
        self.meeting_url = url
        self.metadata = metadata


# ── reading one entry's metadata ────────────────────────────────────────────────────────────────
def test_a_complete_session_is_read():
    assert entry_rtms_session(META) == SESSION


def test_no_metadata_means_no_session():
    assert entry_rtms_session(None) is None
    assert entry_rtms_session({}) is None


def test_metadata_that_is_not_an_object_never_raises():
    """The JSONB column holds any JSON value. One sender's blob cannot break intake for others."""
    for blob in ("a string", 7, [1, 2, 3], True, 0.5):
        assert entry_rtms_session(blob) is None, blob


def test_an_rtms_key_that_is_not_an_object_never_raises():
    for blob in ("x", 1, [], True):
        assert entry_rtms_session({"rtms": blob}) is None, blob


def test_the_olanote_key_is_left_alone():
    """``metadata.olanote`` is auto_join's. Reading it here would couple two unrelated decisions."""
    assert entry_rtms_session({"olanote": {"auto_join": False}}) is None


def test_a_partial_session_is_no_session():
    for missing in SESSION:
        partial = {k: v for k, v in SESSION.items() if k != missing}
        assert entry_rtms_session({"rtms": partial}) is None, missing


def test_a_blank_value_is_no_session():
    """A blank credential would reach Zoom and fail as a signature mismatch — which reads like a
    code bug rather than missing configuration."""
    for key in SESSION:
        blanked = dict(SESSION, **{key: "   "})
        assert entry_rtms_session({"rtms": blanked}) is None, key


def test_a_non_string_value_is_no_session():
    for key in SESSION:
        wrong = dict(SESSION, **{key: 12345})
        assert entry_rtms_session({"rtms": wrong}) is None, key


def test_values_are_trimmed():
    padded = {k: f"  {v}  " for k, v in SESSION.items()}
    assert entry_rtms_session({"rtms": padded}) == SESSION


def test_extra_keys_inside_rtms_are_ignored_rather_than_carried():
    """Only the three the bot reads travel. Anything else would ride into the pod's environment."""
    assert entry_rtms_session({"rtms": dict(SESSION, something_else="x")}) == SESSION


# ── onto the plan ───────────────────────────────────────────────────────────────────────────────
def test_the_plan_carries_the_session():
    assert recompute([FakeEntry(META)]).rtms == SESSION


def test_a_plan_with_no_rtms_entry_carries_none():
    assert recompute([FakeEntry(None)]).rtms is None


def test_the_first_entry_that_has_a_session_wins():
    """Several entries can point at one meeting — the calendar's carry none, the webhook's carries
    one. Mirrors how ``title`` and ``time_zone`` already pick the first entry that has a value."""
    plan = recompute([FakeEntry(None), FakeEntry(META), FakeEntry(None)])
    assert plan.rtms == SESSION


def test_a_calendar_entry_beside_an_rtms_entry_does_not_erase_it():
    """The control for the one above: order must not decide whether the capture happens."""
    assert recompute([FakeEntry(META), FakeEntry(None)]).rtms == SESSION


def test_auto_join_still_works_alongside_a_session():
    """The two decisions share one metadata bag and must not read each other's keys."""
    both = {"rtms": dict(SESSION), "olanote": {"auto_join": False}}
    plan = recompute([FakeEntry(both)])
    assert plan.rtms == SESSION
    assert plan.auto_join is False


# ── out of meetings.data, into the pod's environment ────────────────────────────────────────────
from meeting_api.bot_spawn.env_flags import RTMS_ENV_BY_SESSION_KEY, rtms_env_from_data  # noqa: E402

ENV = {
    "ZOOM_RTMS_MEETING_UUID": UUID,
    "ZOOM_RTMS_STREAM_ID": STREAM,
    "ZOOM_RTMS_SERVER_URL": SERVER,
}


def test_a_stored_session_becomes_the_pods_environment():
    assert rtms_env_from_data({"rtms": dict(SESSION)}) == ENV


def test_a_meeting_with_no_session_gets_no_extra_environment():
    """None, not {}: every non-Zoom spawn must take the browser path exactly as before."""
    assert rtms_env_from_data({}) is None
    assert rtms_env_from_data({"auto_join": True, "title": "Standup"}) is None
    assert rtms_env_from_data(None) is None


def test_a_malformed_stored_session_is_no_session():
    """`meetings.data` is JSONB and has outlived several schema shapes. A partial or malformed
    blob must read as 'no capture', never as a half-configured one."""
    assert rtms_env_from_data({"rtms": "nonsense"}) is None
    assert rtms_env_from_data({"rtms": {"stream_id": STREAM}}) is None
    assert rtms_env_from_data({"rtms": dict(SESSION, server_url="")}) is None


def test_the_mapping_is_the_single_definition_the_spawn_guard_also_uses():
    """Three places needed this mapping; a second copy drifts. The guard that refuses a browser
    bot checks for exactly these names, so they must come from one place."""
    from meeting_api.bot_spawn.service import _RTMS_ENV_KEYS

    assert set(_RTMS_ENV_KEYS) == set(RTMS_ENV_BY_SESSION_KEY.values())
    assert set(RTMS_ENV_BY_SESSION_KEY) == set(RTMS_SESSION_KEYS)


def test_the_environment_a_stored_session_produces_satisfies_the_spawn_guard():
    """End to end for the two halves: what the entries path produces is what the guard accepts,
    so an RTMS capture is never refused as if it were a browser bot."""
    from meeting_api.bot_spawn.service import refuse_browser_bot

    refuse_browser_bot(platform="zoom", extra_env=rtms_env_from_data({"rtms": dict(SESSION)}),
                       raw="zoom")


# ── a dead session must not survive a plan update ───────────────────────────────────────────────
from meeting_api.intake.adapters import _plan_data  # noqa: E402


def _plan(rtms=None):
    from meeting_api.intake.rules import Plan

    return Plan(
        start=NOW, end=None, title="Standup", time_zone=None,
        meeting_url="https://us02web.zoom.us/j/85265152551", auto_join=True, rtms=rtms,
    )


def test_a_plan_with_a_session_writes_it():
    assert _plan_data(_plan(dict(SESSION)))["rtms"] == SESSION


def test_a_plan_with_NO_session_still_writes_the_key():
    """THE FIX. ``apply_plan`` merges this over the stored data — ``{**data, **_plan_data(plan)}``
    — and a merge cannot remove a key that is absent. Omitting it leaves a DEAD session in the
    database after the calendar next touches the meeting."""
    assert "rtms" in _plan_data(_plan(None))
    assert _plan_data(_plan(None))["rtms"] is None


def test_the_merge_apply_plan_performs_CLEARS_a_stale_session():
    """The property that actually matters, asserted on the merge itself.

    Without this: a Zoom meeting is captured by RTMS, the stream dies, the calendar later updates
    the meeting (a new title is enough), and the old stream id survives. The next spawn hands the
    pod a stream Zoom closed hours ago. It does NOT fall back to the browser — it has all three
    values and believes them — so the meeting is silently not recorded.
    """
    stored = {"title": "Old", "rtms": dict(SESSION)}
    merged = {**stored, **_plan_data(_plan(None))}
    assert merged["rtms"] is None


def test_the_merge_REPLACES_one_session_with_the_next():
    """A second webhook for the same meeting carries a new stream; the new one must win."""
    newer = dict(SESSION, stream_id="a-newer-stream")
    merged = {**{"rtms": dict(SESSION)}, **_plan_data(_plan(newer))}
    assert merged["rtms"] == newer


def test_a_cleared_session_reads_as_no_capture_downstream():
    """And the cleared value must be understood by the reader, not merely stored."""
    from meeting_api.bot_spawn.env_flags import rtms_env_from_data

    assert rtms_env_from_data({"rtms": None}) is None
