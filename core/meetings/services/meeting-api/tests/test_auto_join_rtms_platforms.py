"""The calendar sends a bot for EVERY platform, Zoom included — §8d.

Zoom issues the RTMS session when the host STARTS the meeting, so a capture that begins then
starts from an empty node pool: about 90 seconds to get a node and pull the image, against the 60
seconds Zoom keeps the audio. Measured, not assumed — nine deliveries ended at 59.8-59.9 s. The
pod has to be running BEFORE Zoom rings, which means the calendar spawns it on the same lead time
as every other platform, carrying no session at all.

What stops that pod opening a browser is not a filter here. It is the bot itself: `index.ts`
returns above the only `launchBrowser(` call there is, for any platform named by
`BROWSER_BOT_DISABLED_PLATFORMS`, which meeting-api passes down the spawn. That guarantee is
structural and mutation-tested (`rtms-no-browser.test.ts`); a filter here could only be advisory.
"""

from __future__ import annotations

from datetime import datetime, timezone

from meeting_api.bot_spawn.auto_join import due_rows

NOW = datetime(2026, 12, 2, 10, 0, 0, tzinfo=timezone.utc)


def row(platform: str, *, native: str = "85265152551") -> dict:
    return {
        "id": 1,
        "platform": platform,
        "native_meeting_id": native,
        "status": "scheduled",
        "has_entries": True,
        "scheduled_end_at": None,
        "data": {"scheduled_at": NOW.isoformat()},
    }


def test_a_zoom_row_is_due__the_pod_must_exist_before_zoom_rings():
    zoom = row("zoom")
    assert due_rows([zoom], now=NOW, lead_s=300, grace_s=600) == [zoom]


def test_every_platform_is_due_on_the_same_rule():
    rows = [row(p) for p in ("zoom", "meet", "teams", "jitsi", "livekit")]
    assert due_rows(rows, now=NOW, lead_s=300, grace_s=600) == rows


def test_the_other_rules_still_decide__zoom_is_not_exempt_from_them():
    """THE LOAD-BEARING CONTROL. Removing the platform filter must not have removed the rest: a
    Zoom row the host switched off, or one that is stopped, is still not due."""
    off = row("zoom")
    off["data"]["auto_join"] = False
    stopped = row("zoom")
    stopped["data"]["stop_requested"] = True
    assert due_rows([off, stopped], now=NOW, lead_s=300, grace_s=600) == []


def test_a_row_outside_the_window_is_still_not_due():
    late = row("zoom")
    late["data"]["scheduled_at"] = "2026-12-02T08:00:00+00:00"
    late["has_entries"] = False
    assert due_rows([late], now=NOW, lead_s=300, grace_s=600) == []
