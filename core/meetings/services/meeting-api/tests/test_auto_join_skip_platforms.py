"""§8d — the calendar stops auto-joining a platform, per deployment, with no build.

Zoom RTMS makes the browser bot the WRONG way to capture a Zoom meeting: Zoom streams the audio to
us server-side instead. Once the RTMS path is live, exactly one Zoom path may exist, or a scheduled
Zoom meeting gets both — a browser bot walking into the call AND an RTMS capture of the same room.

The switch is one ``continue`` in the pure due filter, reading a deployment env list
(``BROWSER_BOT_DISABLED_PLATFORMS``), so the decision is a Helm value and is reversible without an image.

WHY NOT THE OBVIOUS SHORTCUT. Writing ``metadata.olanote.auto_join = false`` onto Zoom entries in
the calendar module would also stop the spawn — and it would be visibly wrong. The portal reads that
flag as THE HOST'S OWN OPT-OUT (``isOlanoteOff`` → the meeting is shown under "past"), so every
skipped Zoom meeting would appear as something the host switched off. A platform gate sets no such
flag, and the orphaned row stays hidden. This test exists partly to keep the switch HERE.

What skipping leaves behind is deliberate and already handled: the row stays ``scheduled``, which is
NOT in the dedup's blocking set (``bot_spawn/ports.py``), so it never blocks the RTMS spawn; the
not-sent sweep later ends it ``meeting.not_sent``; and the portal hides a ``not_sent`` meeting.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from meeting_api.bot_spawn.auto_join import due_rows, retry_rows_due

NOW = datetime(2026, 12, 2, 10, 0, 0, tzinfo=timezone.utc)


def row(platform: str, *, native: str = "85265152551") -> dict:
    """A row that is due on every other rule, so only the platform gate can exclude it."""
    return {
        "id": 1,
        "platform": platform,
        "native_meeting_id": native,
        "status": "scheduled",
        "has_entries": True,
        "scheduled_end_at": None,
        "data": {"scheduled_at": NOW.isoformat()},
    }


def test_the_row_is_due_with_no_skip_list__the_control():
    """Without this, every assertion below could pass because the row was never due."""
    zoom = row("zoom")
    assert due_rows([zoom], now=NOW, lead_s=300, grace_s=600) == [zoom]


def test_a_skipped_platform_is_not_due():
    zoom = row("zoom")
    assert due_rows([zoom], now=NOW, lead_s=300, grace_s=600,
                    skip_platforms=frozenset({"zoom"})) == []


def test_every_other_platform_is_untouched():
    """The gate is per-platform. Meet, Teams, Jitsi and LiveKit keep auto-joining."""
    others = [row(p) for p in ("meet", "teams", "jitsi", "livekit")]
    assert due_rows(others, now=NOW, lead_s=300, grace_s=600,
                    skip_platforms=frozenset({"zoom"})) == others


def test_the_default_skips_nothing():
    """An unset env must not change behaviour for any existing deployment."""
    rows = [row(p) for p in ("zoom", "meet")]
    assert due_rows(rows, now=NOW, lead_s=300, grace_s=600) == rows


def test_several_platforms_can_be_skipped_at_once():
    rows = [row("zoom"), row("teams"), row("meet")]
    kept = due_rows(rows, now=NOW, lead_s=300, grace_s=600,
                    skip_platforms=frozenset({"zoom", "teams"}))
    assert [r["platform"] for r in kept] == ["meet"]


def test_the_gate_is_case_insensitive():
    """A Helm value is typed by a person. ``Zoom`` must not silently keep sending bots."""
    zoom = row("zoom")
    assert due_rows([zoom], now=NOW, lead_s=300, grace_s=600,
                    skip_platforms=frozenset({"Zoom"})) == []


def test_a_skipped_row_is_excluded_even_when_everything_else_says_go():
    """The row is inside the window, has a link, carries no backoff and no stop — still skipped.

    This is the one that proves the gate does the work, rather than some other rule happening to
    exclude the row in the cases above.
    """
    zoom = row("zoom")
    zoom["data"]["auto_join"] = True
    assert due_rows([zoom], now=NOW, lead_s=300, grace_s=600) == [zoom]
    assert due_rows([zoom], now=NOW, lead_s=300, grace_s=600,
                    skip_platforms=frozenset({"zoom"})) == []


def test_a_stopped_row_is_still_stopped__the_gate_does_not_reorder_the_rules():
    """``stop_requested`` wins regardless; the new gate must not shadow it."""
    zoom = row("zoom")
    zoom["data"]["stop_requested"] = True
    assert due_rows([zoom], now=NOW, lead_s=300, grace_s=600) == []
    assert due_rows([zoom], now=NOW, lead_s=300, grace_s=600,
                    skip_platforms=frozenset({"zoom"})) == []


def test_an_unknown_platform_is_still_excluded_without_a_skip_list():
    """The pre-existing guard stays: no native id, or an unknown platform, is never due."""
    assert due_rows([row("unknown")], now=NOW, lead_s=300, grace_s=600) == []
    assert due_rows([row("zoom", native="")], now=NOW, lead_s=300, grace_s=600) == []


def test_the_window_still_applies_to_a_platform_that_is_not_skipped():
    """A meet row past its grace is excluded by the window, not rescued by the gate.

    ``has_entries`` is False on purpose: a row entries MANAGE is due from start - lead until its
    ``scheduled_end_at``, and with none that is open-ended — so a managed row an hour late is still
    due, correctly. The grace window only governs an entry-less row.
    """
    late = row("meet")
    late["has_entries"] = False
    assert due_rows([late], now=NOW + timedelta(seconds=3600), lead_s=300, grace_s=600,
                    skip_platforms=frozenset({"zoom"})) == []


# ── the RETRY loop is gated too ─────────────────────────────────────────────────────────────────
def test_the_retry_path_is_gated_by_the_same_switch():
    """THE SWEEP HAS TWO LOOPS, and only one was gated.

        action=_one,  select=_due    # due meetings -> due_rows(skip_platforms=...)   gated
        action=_retry_one            # retries      -> spawn_exact, no filter          NOT gated

    `_retry_one` calls `spawn_exact` directly, so a retry could send a browser bot for a platform
    where browser bots are disabled. On 2026-12-02 two retries spawned for a Zoom meeting after its
    RTMS capture ended; nothing stopped them here, and what saved the call was a stale session
    making each pod look like a capture — luck, not a guard.

    `retry.in_scope` now refuses an RTMS meeting outright, which closes that case at the source.
    This keeps the second layer honest: a disabled platform must not spawn from the retry loop
    either, whatever reason brought it there.
    """
    zoom = row("zoom")
    assert retry_rows_due([zoom], skip_platforms=frozenset({"zoom"})) == []


def test_the_retry_path_still_runs_for_other_platforms():
    """The control: gating the retry loop must not stop a Meet bot being replaced."""
    meet = row("meet")
    assert retry_rows_due([meet], skip_platforms=frozenset({"zoom"})) == [meet]


def test_the_retry_path_is_unchanged_when_nothing_is_disabled():
    rows = [row("zoom"), row("meet")]
    assert retry_rows_due(rows) == rows
