"""The Zoom RTMS session is left where a pod that started BEFORE its meeting can read it.

A Zoom pod is spawned on the calendar's lead time, minutes before Zoom issues the session, so it
starts with nothing to dial. It then polls `rtms_session:meeting:{id}` until the session appears.

WHY A KEY AND NOT A PUBLISH. The obvious implementation is to publish on the command channel the
bot already listens to (`bot_commands:meeting:{id}`). Redis pub/sub keeps NOTHING for a late
subscriber: a pod still booting when Zoom rings would miss the message, and Zoom discards the
meeting's audio 60 seconds later. A key cannot be missed by a reader that arrives late.
"""

from __future__ import annotations

import json

from intake_builders import ZOOM, make_harness

SESSION = {"meeting_uuid": "u1", "stream_id": "s1", "server_url": "wss://rtms.zoom.us"}
#: The doorbell rings while the meeting is running, so the entry adopts it (R1 `join_now`).
NOW = "2026-09-29T09:05:00Z"
NOW_END = "2026-09-29T09:30:00Z"


async def test_the_session_is_left_where_a_waiting_pod_will_find_it():
    h = make_harness()
    await h.put(meeting_url=ZOOM, metadata={"rtms": SESSION})
    meeting_id = next(iter(h.store.meetings))
    assert h.sessions.written == {
        f"rtms_session:meeting:{meeting_id}": json.dumps(SESSION)
    }, h.sessions.written


async def test_an_entry_with_no_session_writes_nothing__the_control():
    """Without this, every assertion above could pass because we write on every entry."""
    h = make_harness()
    await h.put(meeting_url=ZOOM)
    assert h.sessions.written == {}


async def test_a_partial_session_writes_nothing():
    """The same all-or-nothing rule the spawn env uses: a half session starts a pod that cannot
    sign its handshake, and it would sit polling a key that never completes."""
    h = make_harness()
    await h.put(
        meeting_url=ZOOM, metadata={"rtms": {"meeting_uuid": "u1", "stream_id": "s1"}}
    )
    assert h.sessions.written == {}


async def test_a_store_that_fails_does_not_fail_the_request():
    """Mirrors the leave command: the entry is recorded whatever redis does. The pod keeps
    polling, and a later entry for the same meeting writes the key again."""
    h = make_harness()
    h.sessions.fail = True
    await h.put(meeting_url=ZOOM, metadata={"rtms": SESSION})
    assert h.store.meetings != {}, "the entry must still be written"


async def test_a_live_meeting_keeps_the_session__or_its_capture_is_retried():
    """The session must land on the MEETING too, not only in redis.

    A Zoom pod is now started on the calendar's lead time, so by the time Zoom rings the meeting
    is already live and `_join` skips `_replan` (R1: a live meeting's time is never recomputed).
    `recompute` is the only writer of `data.rtms`, so on this — the ONLY path a scheduled Zoom
    meeting takes — the session was never stored.

    `retry.in_scope` reads `data.rtms` to know a capture must never be retried: an RTMS pod
    exiting normally looks exactly like a dead bot, and a replacement can only dial a stream Zoom
    has already closed. Measured 2026-12-02: a clean 29-minute capture retried twice and left
    `failed`. Measured again 2026-12-03 on meeting 2065 (`auto_join_retry_spawned`), which proves
    the guard is not firing on this path.
    """
    from meeting_api.intake.retry import in_scope

    h = make_harness(now=NOW)
    await h.put(
        "google:zoom-1", meeting_url=ZOOM, start="2026-09-29T09:00:00Z", end=NOW_END
    )
    meeting_id = next(iter(h.store.meetings))
    h.store.meetings[meeting_id]["status"] = "active"  # the pod is in the call, waiting

    await h.put(
        "zoom-rtms:s1", meeting_url=ZOOM, join_now=True, metadata={"rtms": SESSION}
    )

    assert (
        len(h.store.meetings) == 1
    ), "the doorbell must adopt the meeting, not open a second"
    meeting = h.store.view(meeting_id)
    assert meeting.data.get("rtms") == SESSION, meeting.data
    assert not in_scope(meeting), "an RTMS capture must never be retried"


async def test_a_live_meeting_without_a_session_is_still_retryable__the_control():
    """Without this, the assertion above could pass because nothing live is ever retried."""
    from meeting_api.intake.retry import in_scope

    h = make_harness(now=NOW)
    await h.put(
        "google:zoom-1", meeting_url=ZOOM, start="2026-09-29T09:00:00Z", end=NOW_END
    )
    meeting_id = next(iter(h.store.meetings))
    h.store.meetings[meeting_id]["status"] = "active"

    await h.put("zoom-rtms:s1", meeting_url=ZOOM, join_now=True)

    meeting = h.store.view(meeting_id)
    assert meeting.data.get("rtms") is None, meeting.data
    assert in_scope(
        meeting
    ), "a browser bot's meeting IS retryable — the guard must be the rtms key"
