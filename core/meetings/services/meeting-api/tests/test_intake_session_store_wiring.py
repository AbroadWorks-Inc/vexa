"""The PRODUCTION entry service can write the RTMS session; a fake in a harness does not prove it.

⚠ WHY THIS FILE EXISTS. `IntakeService` took `session_store` as an optional argument and
`_announce_rtms` returns early when it is `None`. Four tests proved the handoff works WHEN GIVEN A
STORE, because the test harness built the service with a fake one. `_build_intake` — the only place
that builds the real service — never passed one, so in production the store was `None`, the key was
never written, and every Zoom pod waited its full budget and died. Measured live 2026-12-03 on
meeting 2065: the portal logged `[zoom-rtms] ... sent`, and `redis --scan "rtms_session:*"` matched
nothing at all.

So these tests call the REAL builder. A test that constructs the service itself cannot catch this
class of bug, however many cases it has: the defect is in the composition root, not the unit.
"""

from __future__ import annotations

from typing import Any

import pytest

from meeting_api.intake.ports import RtmsSessionStore


class _Redis:
    """Stands in for the shared `redis.asyncio` client the process already owns. It is NOT a stub
    of the store: it carries the one method the real client carries, so a wiring that would fail
    against a real client fails here too."""

    def __init__(self) -> None:
        self.written: dict[str, str] = {}

    async def set(self, key: str, value: str) -> Any:
        self.written[key] = value
        return True


def _build(commands: Any):
    from meeting_api.__main__ import _build_intake

    return _build_intake(
        session_factory=object(),
        meeting_repo=object(),
        runtime=object(),
        service_authority=object(),
        commands=commands,
    )


def test_the_production_builder_gives_the_service_a_session_store():
    """THE REGRESSION. Without this, a Zoom pod waits for a key nobody writes."""
    intake = _build(_Redis())
    assert (
        intake.service._session_store is not None
    ), "_build_intake did not pass session_store: every RTMS handoff is silently dropped"


def test_what_it_passes_can_actually_write():
    """Not merely non-None. A value that cannot `set` would pass the check above and still drop
    every session -- the failure would just move from the guard to a swallowed AttributeError.
    """
    intake = _build(_Redis())
    assert isinstance(intake.service._session_store, RtmsSessionStore)


def test_it_is_the_redis_the_bot_reads__not_a_second_client():
    """One client, one connection pool, one Redis. A store built from a second URL could point at
    a different instance, and the key would land where no pod is looking."""
    redis = _Redis()
    intake = _build(redis)
    assert intake.service._session_store is redis


def test_the_service_still_refuses_to_run_without_the_service_authority():
    """The builder's existing guard must survive this change: `None` authority reads as allow-all
    at the spawn, so it has to raise rather than default."""
    with pytest.raises(ValueError):
        from meeting_api.__main__ import _build_intake

        _build_intake(
            session_factory=object(),
            meeting_repo=object(),
            runtime=object(),
            service_authority=None,
            commands=_Redis(),
        )
