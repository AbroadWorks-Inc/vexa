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
