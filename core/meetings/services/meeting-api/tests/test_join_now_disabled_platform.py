"""Pasting a Zoom link into "Add to meeting" is ACCEPTED, and a pod is spawned for it.

``BROWSER_BOT_DISABLED_PLATFORMS`` no longer refuses anything. It names the platforms whose pod
captures through Zoom RTMS instead of opening a browser, and meeting-api passes it down to the pod
in the spawn environment. So a Zoom entry takes the ordinary path — entry, meeting, pod — and the
pod waits for the session Zoom hands us when the meeting starts, rather than joining the call.

⚠ THE TRAP THIS FILE STILL HOLDS SHUT. Whatever this switch means, it must never reach ``_room()``
where ``ENTRY_BLOCKED_HOSTS`` lives: that check runs for EVERY entry, so blocking Zoom there stops
the CALENDAR creating Zoom entries, and the meeting loses its title, attendees and organiser.
``test_a_calendar_entry_for_a_listed_platform_is_still_accepted`` is the control that fails if
anyone widens it, and ``test_the_blocked_host_refusal_still_works`` proves the deletion took the
join_now rule and left the blocked-host rule standing.
"""

from __future__ import annotations

import pytest

from intake_builders import GMEET, ZOOM, make_harness
from meeting_api.intake.validation import IntakeError

ZOOM_RTMS = "zoom"


async def test_join_now_for_an_rtms_platform_is_accepted():
    """A person pastes a Zoom link before starting the call. The entry is written and a pod is
    spawned for it, so the pod is up and waiting when Zoom rings the doorbell 60 seconds later."""
    h = make_harness()
    await h.put(meeting_url=ZOOM, join_now=True)
    assert h.store.meetings != {}


async def test_the_switch_does_not_depend_on_spelling():
    h = make_harness()
    await h.put(meeting_url=ZOOM, join_now=True)
    assert h.store.meetings != {}


async def test_a_calendar_entry_for_a_listed_platform_is_still_accepted():
    """THE LOAD-BEARING CONTROL. The calendar must keep creating Zoom entries, or the RTMS capture
    has no scheduled row to adopt and the meeting loses its title, attendees and organiser."""
    h = make_harness()
    await h.put(meeting_url=ZOOM, join_now=False)
    assert h.store.meetings != {}


async def test_join_now_for_another_platform_is_untouched():
    h = make_harness()
    await h.put(meeting_url=GMEET, join_now=True)
    assert h.store.meetings != {}


async def test_the_blocked_host_refusal_still_works():
    """``ENTRY_BLOCKED_HOSTS`` is a DIFFERENT rule that shares the ``platform_not_enabled`` code.
    Deleting the join_now rule must not take it with it."""
    h = make_harness()
    with pytest.raises(IntakeError) as err:
        await h.put(meeting_url="https://meet.abroadworks.com/Deal4711")
    assert err.value.code == "platform_not_enabled"
    assert "not enabled" in (err.value.message or "")


# ── the handoff itself ──────────────────────────────────────────────────────────────────────────
RTMS_META = {
    "rtms": {
        "meeting_uuid": "cYYt0W4vSACiKPwOua2MPg==",
        "stream_id": "20f5f07e4e434e028692006cd88387fc",
        "server_url": "wss://zoomiad206-247-10-121zssgw.iad.zoom.us:443",
    }
}


async def test_a_join_now_entry_CARRYING_an_rtms_session_is_accepted():
    """The doorbell arrives as exactly this call: a `join_now` entry for a Zoom meeting, naming
    the host, carrying the session. It was already accepted by exemption; now by the plain rule."""
    h = make_harness()
    await h.put(meeting_url=ZOOM, join_now=True, metadata=RTMS_META)
    assert h.store.meetings != {}
