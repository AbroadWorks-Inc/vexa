"""§8f — pasting a Zoom link into "Add to meeting" is refused, and the calendar is left alone.

Once Zoom RTMS is live, an instant join for a Zoom meeting is meaningless: RTMS starts by itself
when the host starts the meeting, and no browser bot is sent. Without this, a pasted Zoom link is
accepted, an entry is written, nothing ever joins, and the person who pasted it is told nothing.

⚠ THE TRAP THIS TEST EXISTS TO HOLD SHUT. The obvious implementation is to add `zoom.us` to
``ENTRY_BLOCKED_HOSTS``. That check lives in ``_room()``, which runs for EVERY entry — calendar and
``join_now`` alike. Blocking Zoom there means the calendar never creates a Zoom entry at all, so
there is no scheduled row for the RTMS capture to adopt, and every Zoom meeting loses its title,
attendees and organiser. That is the alternative §8d weighed and REJECTED.

So the rule is narrow by design: it refuses ``join_now`` only. ``test_a_calendar_entry_for_a
_disabled_platform_is_still_accepted`` is the one that fails if anyone widens it.

THE CODE IS REUSED, NOT INVENTED. ``platform_not_enabled`` is one of 17 codes in a SEALED enum
(``contracts/intake.v1/intake.schema.json``, hash-pinned by ``content-hash-vector.json``). A new
code would be a contract version bump. The reason this refusal is distinguishable is its MESSAGE,
which the portal renders instead of its own wording.
"""

from __future__ import annotations

import pytest

from intake_builders import GMEET, ZOOM, make_harness
from meeting_api.intake.validation import IntakeError

ZOOM_DISABLED = "zoom"


async def test_join_now_for_a_disabled_platform_is_refused():
    h = make_harness(browser_bot_disabled=frozenset({ZOOM_DISABLED}))
    with pytest.raises(IntakeError) as err:
        await h.put(meeting_url=ZOOM, join_now=True)
    assert err.value.code == "platform_not_enabled"
    assert h.store.meetings == {}, "nothing may be written for a refused instant join"


async def test_the_message_says_the_meeting_is_already_recorded__not_that_zoom_is_unsupported():
    """The portal shows this message. 'Zoom is not supported' would be FALSE and would send the
    person hunting for a problem that does not exist — Zoom IS recorded, automatically."""
    h = make_harness(browser_bot_disabled=frozenset({ZOOM_DISABLED}))
    with pytest.raises(IntakeError) as err:
        await h.put(meeting_url=ZOOM, join_now=True)
    message = (err.value.message or "").lower()
    assert "automatic" in message
    assert "not supported" not in message


async def test_a_calendar_entry_for_a_disabled_platform_is_still_accepted():
    """THE LOAD-BEARING CONTROL. The calendar must keep creating Zoom entries, or the RTMS capture
    has no scheduled row to adopt and the meeting loses its title, attendees and organiser."""
    h = make_harness(browser_bot_disabled=frozenset({ZOOM_DISABLED}))
    await h.put(meeting_url=ZOOM, join_now=False)
    assert h.store.meetings != {}, "a calendar entry for Zoom must still be created"


async def test_join_now_for_another_platform_is_untouched():
    h = make_harness(browser_bot_disabled=frozenset({ZOOM_DISABLED}))
    await h.put(meeting_url=GMEET, join_now=True)
    assert h.store.meetings != {}


async def test_join_now_for_zoom_is_accepted_while_the_switch_is_unset():
    """The control for the switch itself: today, pasting a Zoom link still works."""
    h = make_harness()
    await h.put(meeting_url=ZOOM, join_now=True)
    assert h.store.meetings != {}


async def test_the_switch_is_case_insensitive_here_too():
    h = make_harness(browser_bot_disabled=frozenset({"Zoom"}))
    with pytest.raises(IntakeError) as err:
        await h.put(meeting_url=ZOOM, join_now=True)
    assert err.value.code == "platform_not_enabled"


async def test_the_blocked_host_refusal_still_works_and_still_reads_differently():
    """``ENTRY_BLOCKED_HOSTS`` keeps its own message. Two refusals share one code; the message is
    what tells them apart, so neither may be reworded into the other."""
    h = make_harness()
    with pytest.raises(IntakeError) as err:
        await h.put(meeting_url="https://meet.abroadworks.com/Deal4711")
    assert err.value.code == "platform_not_enabled"
    assert "not enabled" in (err.value.message or "")
    assert "automatic" not in (err.value.message or "").lower()


# ── the exemption: an RTMS capture is not a browser bot ─────────────────────────────────────────
RTMS_META = {
    "rtms": {
        "meeting_uuid": "cYYt0W4vSACiKPwOua2MPg==",
        "stream_id": "20f5f07e4e434e028692006cd88387fc",
        "server_url": "wss://zoomiad206-247-10-121zssgw.iad.zoom.us:443",
    }
}


async def test_a_join_now_entry_CARRYING_an_rtms_session_is_accepted():
    """THE WHOLE POINT of Option A. The Zoom RTMS handoff arrives as exactly this call: a
    `join_now` entry for a Zoom meeting, naming the host, carrying the session. Without this
    exemption the guard built for §8f refuses the very capture it exists to make room for."""
    h = make_harness(browser_bot_disabled=frozenset({ZOOM_DISABLED}))
    await h.put(meeting_url=ZOOM, join_now=True, metadata=RTMS_META)
    assert h.store.meetings != {}


async def test_a_PARTIAL_rtms_session_does_not_buy_the_exemption():
    """All three or nothing. A partial set cannot sign a handshake, and the bot falls through to
    the BROWSER path for one — so letting it past here is how a bot joins a customer's call."""
    for missing in RTMS_META["rtms"]:
        partial = {"rtms": {k: v for k, v in RTMS_META["rtms"].items() if k != missing}}
        h = make_harness(browser_bot_disabled=frozenset({ZOOM_DISABLED}))
        with pytest.raises(IntakeError) as err:
            await h.put(meeting_url=ZOOM, join_now=True, metadata=partial)
        assert err.value.code == "platform_not_enabled", missing


async def test_unrelated_metadata_does_not_buy_the_exemption():
    """Only an RTMS session exempts an entry — not merely having some metadata."""
    h = make_harness(browser_bot_disabled=frozenset({ZOOM_DISABLED}))
    with pytest.raises(IntakeError):
        await h.put(meeting_url=ZOOM, join_now=True, metadata={"olanote": {"auto_join": True}})
