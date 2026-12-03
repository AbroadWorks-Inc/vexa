"""`_announce_rtms` writes through a REAL redis client, not only through a fake with a `set`.

⚠ WHY. The wiring test proves production hands the service the shared redis client. This proves
the other half: that what the service then DOES to that client works on the real thing. A fake
with `async def set(key, value)` passes whatever the real signature turns out to be, so on its own
it cannot tell a working call from a `TypeError` swallowed by the handoff's own except clause --
and the handoff swallows, by design, so that a redis fault never costs us the meeting.

Runs against a disposable local redis (never a live one). Skipped when none is reachable, and the
skip says so rather than passing quietly.
"""

from __future__ import annotations

import json
import os

import pytest

from intake_builders import ZOOM, make_harness
from meeting_api.bot_spawn.env_flags import rtms_session_key

REDIS_URL = os.getenv("TEST_REDIS_URL", "redis://127.0.0.1:16399/0")

SESSION = {
    "meeting_uuid": "cYYt0W4vSACiKPwOua2MPg==",
    "stream_id": "20f5f07e4e434e028692006cd88387fc",
    "server_url": "wss://zoomiad206-247-10-121zssgw.iad.zoom.us:443",
}


def _client():
    redis = pytest.importorskip("redis.asyncio")
    return redis.from_url(REDIS_URL, decode_responses=True)


async def _reachable(c) -> bool:
    try:
        await c.ping()
        return True
    except Exception:
        return False


@pytest.fixture
async def live_redis():
    c = _client()
    if not await _reachable(c):
        await c.aclose()
        pytest.skip(
            f"no redis at {REDIS_URL}: start one with "
            f"`docker run -d -p 16399:6379 redis:7-alpine`"
        )
    await c.flushdb()
    yield c
    await c.aclose()


async def test_the_session_lands_in_redis_under_the_key_the_pod_polls(live_redis):
    """THE WHOLE HANDOFF. The pod polls `rtms_session:meeting:{id}`; this is what has to appear
    there, in the shape `rtmsSessionFromStore` parses."""
    h = make_harness()
    h.service._session_store = live_redis  # the production object, not a stand-in
    done = await h.put(
        meeting_url=ZOOM, join_now=True, metadata={"rtms": dict(SESSION)}
    )
    assert done is not None

    keys = [k async for k in live_redis.scan_iter(match="rtms_session:*")]
    assert keys, "nothing was written: the pod would wait its whole budget for this key"
    assert len(keys) == 1, keys

    stored = json.loads(await live_redis.get(keys[0]))
    assert (
        stored == SESSION
    ), "the pod reads these three names; anything else is no session"
    assert keys[0] == rtms_session_key(keys[0].rsplit(":", 1)[1]), keys[0]


async def test_a_calendar_entry_with_no_session_writes_nothing(live_redis):
    """THE CONTROL. If every entry wrote a key, the test above would pass on a bug that floods
    redis -- and a pod could pick up a session that was never issued for it."""
    h = make_harness()
    h.service._session_store = live_redis
    await h.put(meeting_url=ZOOM, join_now=False)
    keys = [k async for k in live_redis.scan_iter(match="rtms_session:*")]
    assert keys == [], keys


async def test_a_redis_that_refuses_does_not_cost_the_meeting():
    """The handoff swallows a store fault on purpose: losing the capture is bad, losing the
    MEETING is worse.

    Against a client pointed at a CLOSED PORT, not a closed client: `redis.asyncio` reconnects
    transparently, so a client you called `aclose()` on happily writes again — an earlier version
    of this test "passed" while exercising the success path, and survived a mutation that made the
    handoff re-raise. A refused connection is the real outage shape.
    """
    redis = pytest.importorskip("redis.asyncio")
    h = make_harness()
    h.service._session_store = redis.from_url(
        "redis://127.0.0.1:1/0",
        decode_responses=True,
        socket_connect_timeout=0.25,
        socket_timeout=0.25,
    )
    done = await h.put(
        meeting_url=ZOOM, join_now=True, metadata={"rtms": dict(SESSION)}
    )
    assert done is not None, "a redis fault must not refuse the entry"
