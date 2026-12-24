"""`ZOOM_RTMS_HOSTS` names the Zoom accounts whose meetings RTMS can actually stream.

RTMS only streams from accounts where OUR Zoom app is installed. A client's meeting on their own
Zoom — `https://metadata-io.zoom.us/j/...` — is not one of those, and no setting on our side can
make it one. Sent down the RTMS path anyway it waits out the whole lobby budget for a doorbell
that cannot ring, then reports `system_fault` for something that was never a fault. Measured
2026-12-23: 607 seconds of a node, and a meeting nobody recorded.

So the choice is per MEETING, not per platform. The browser bot can join an outside Zoom call —
that is how these were recorded before RTMS existed.

UNSET OR EMPTY CHANGES NOTHING. The list starts unset and every Zoom meeting keeps today's
behaviour, so turning this on is one value in one place and turning it off is deleting it. An
allow-list that defaults to allowing everything cannot break a meeting that works today.
"""

from __future__ import annotations

from meeting_api.bot_spawn.env_flags import (
    BROWSER_BOT_DISABLED_PLATFORMS,
    spawn_env_with_rtms_platforms,
)
from meeting_api.bot_spawn.invocation import build_invocation, build_workload_spec

OURS = "abroadworks.zoom.us"


def test_a_meeting_on_our_own_zoom_account_still_captures_through_rtms():
    env = spawn_env_with_rtms_platforms(
        None, raw="zoom", meeting_url=f"https://{OURS}/j/889", hosts=OURS,
    )
    assert env == {BROWSER_BOT_DISABLED_PLATFORMS: "zoom"}


def test_a_meeting_on_someone_elses_zoom_goes_back_to_the_browser_bot():
    """The case from 2026-12-23: `metadata-io.zoom.us`, 607 seconds wasted, nothing recorded."""
    env = spawn_env_with_rtms_platforms(
        None, raw="zoom", meeting_url="https://metadata-io.zoom.us/j/99412645239", hosts=OURS,
    )
    assert env == {BROWSER_BOT_DISABLED_PLATFORMS: ""}


def test_the_pod_gets_the_browser_IMAGE_too__not_just_the_instruction():
    """The whole point of deciding here: `invocation.py` reads the same string for the profile, so
    a pod told to open a browser cannot be handed the browser-free image."""
    env = spawn_env_with_rtms_platforms(
        None, raw="zoom", meeting_url="https://metadata-io.zoom.us/j/99412645239", hosts=OURS,
    )
    spec = build_workload_spec(
        workload_id="mtg-1-conn",
        invocation={"platform": "zoom", "meeting_url": "https://metadata-io.zoom.us/j/99412645239"},
        extra_env=env,
    )
    assert spec["profile"] == "meeting-bot"


def test_an_unset_list_changes_nothing__every_zoom_meeting_behaves_as_today():
    """THE SAFE DEFAULT. Until an operator names our accounts, an outside host is treated exactly
    as it is treated today — wrongly, but not differently."""
    env = spawn_env_with_rtms_platforms(
        None, raw="zoom", meeting_url="https://metadata-io.zoom.us/j/99412645239", hosts=None,
    )
    assert env == {BROWSER_BOT_DISABLED_PLATFORMS: "zoom"}


def test_an_empty_list_changes_nothing_either():
    env = spawn_env_with_rtms_platforms(
        None, raw="zoom", meeting_url="https://metadata-io.zoom.us/j/99412645239", hosts="",
    )
    assert env == {BROWSER_BOT_DISABLED_PLATFORMS: "zoom"}


def test_a_meeting_with_no_url_is_left_alone():
    env = spawn_env_with_rtms_platforms(None, raw="zoom", meeting_url=None, hosts=OURS)
    assert env == {BROWSER_BOT_DISABLED_PLATFORMS: "zoom"}


def test_a_non_zoom_url_is_never_touched_by_a_zoom_setting():
    """The blast radius: Meet, Jitsi and LiveKit must not notice this setting exists."""
    env = spawn_env_with_rtms_platforms(
        None, raw="zoom", meeting_url="https://meet.google.com/abc-defg-hij", hosts=OURS,
    )
    assert env == {BROWSER_BOT_DISABLED_PLATFORMS: "zoom"}


def test_the_list_takes_several_accounts_and_ignores_spacing_and_case():
    env = spawn_env_with_rtms_platforms(
        None, raw="zoom", meeting_url="https://Second.ZOOM.us/j/1",
        hosts=f" {OURS} , second.zoom.us ",
    )
    assert env == {BROWSER_BOT_DISABLED_PLATFORMS: "zoom"}


def test_another_companys_vanity_domain_is_not_ours__membership_is_exact():
    """`metadata-io.zoom.us` and `evil.zoom.us` are both real Zoom hosts and neither is ours.
    Membership is an exact match on the host, never "ends with"."""
    env = spawn_env_with_rtms_platforms(
        None, raw="zoom", meeting_url="https://evil.zoom.us/j/1", hosts=OURS,
    )
    assert env == {BROWSER_BOT_DISABLED_PLATFORMS: ""}


def test_a_host_that_merely_ENDS_WITH_ours_is_not_ours():
    """`evil-abroadworks.zoom.us` is a real Zoom host and ends with our account's name, but it is
    somebody else's account. Membership compares the whole host; a suffix test would hand another
    company's meeting to RTMS as though it were ours, and it would silently capture nothing."""
    env = spawn_env_with_rtms_platforms(
        None, raw="zoom", meeting_url=f"https://evil-{OURS}/j/1", hosts=OURS,
    )
    assert env == {BROWSER_BOT_DISABLED_PLATFORMS: ""}


def test_a_lookalike_domain_is_never_mistaken_for_a_zoom_host():
    """`abroadworks.zoom.us.evil.com` ends with our account's name but is not on `zoom.us` at all.
    The suffix test is anchored on the dot, so it is not read as a Zoom host and this setting does
    not act on it. It cannot be captured either way -- RTMS has no session for it -- but no list
    entry may ever let a domain like this pass as ours."""
    env = spawn_env_with_rtms_platforms(
        None, raw="zoom", meeting_url=f"https://{OURS}.evil.com/j/1", hosts=OURS,
    )
    assert env == {BROWSER_BOT_DISABLED_PLATFORMS: "zoom"}


# ── the wiring, pinned by the key name it actually reads ─────────────────────────────────────────


def _invocation_for(url: str) -> dict:
    return build_invocation(
        meeting_id=1, platform="zoom", meeting_url=url, bot_name="VexaBot", token="t",
        native_meeting_id="1", connection_id="conn-1", redis_url="redis://redis:6379/0",
    )


def test_the_url_is_read_under_the_name_the_invocation_actually_uses():
    """THE KEY IS `meetingUrl`, NOT `meeting_url`. Reading the snake_case spelling returns None for
    every meeting, the host is never checked, and this whole fix does nothing -- silently, because
    "no url" is a legitimate thing to skip. This test fails if the name ever moves."""
    assert "meetingUrl" in _invocation_for("https://metadata-io.zoom.us/j/1")


def test_an_outside_zoom_meeting_reaches_the_browser_profile_through_the_real_invocation():
    """End to end at the seam the service uses: a real invocation in, the browser image out."""
    inv = _invocation_for("https://metadata-io.zoom.us/j/99412645239")
    env = spawn_env_with_rtms_platforms(None, raw="zoom", meeting_url=inv.get("meetingUrl"),
                                        hosts=OURS)
    assert build_workload_spec(workload_id="mtg-1-conn", invocation=inv,
                               extra_env=env)["profile"] == "meeting-bot"


def test_our_own_meeting_still_reaches_the_rtms_profile_through_the_real_invocation():
    inv = _invocation_for(f"https://{OURS}/j/889")
    env = spawn_env_with_rtms_platforms(None, raw="zoom", meeting_url=inv.get("meetingUrl"),
                                        hosts=OURS)
    assert build_workload_spec(workload_id="mtg-1-conn", invocation=inv,
                               extra_env=env)["profile"] == "rtms-bot"


def test_the_spawn_actually_passes_the_url__the_one_line_that_turns_this_on():
    """Without this, the whole feature is one deletable keyword argument. Every test above calls
    `spawn_env_with_rtms_platforms` directly, so removing `meeting_url=` at the call site leaves
    them all green while no meeting is ever checked. Read as source, because testing it through
    the live spawn needs a database, a runtime and a callback server."""
    from pathlib import Path

    service = Path(__file__).resolve().parents[1] / "src/meeting_api/bot_spawn/service.py"
    body = service.read_text(encoding="utf-8")
    assert "spawn_env_with_rtms_platforms(" in body, "the call moved; this guard reads nothing"
    assert 'meeting_url=invocation.get("meetingUrl")' in body


# ── the name the pod is given must be the name the code reads ────────────────────────────────────


def test_the_value_is_read_from_the_environment_when_not_passed():
    """The production path: nothing passes `hosts=`, so it comes from the process environment."""
    import os

    from meeting_api.bot_spawn.env_flags import ZOOM_RTMS_HOSTS

    before = os.environ.get(ZOOM_RTMS_HOSTS)
    os.environ[ZOOM_RTMS_HOSTS] = OURS
    try:
        env = spawn_env_with_rtms_platforms(
            None, raw="zoom", meeting_url="https://metadata-io.zoom.us/j/1",
        )
        assert env == {BROWSER_BOT_DISABLED_PLATFORMS: ""}
    finally:
        if before is None:
            del os.environ[ZOOM_RTMS_HOSTS]
        else:
            os.environ[ZOOM_RTMS_HOSTS] = before


def test_the_helm_chart_sets_the_very_name_this_module_reads():
    """Two files, one string. If they drift, `os.getenv` returns None for every meeting and the
    whole check is skipped -- silently, because "no list" legitimately means "allow everything".
    The chart is the only way this value ever reaches a pod, so it is the only name that counts."""
    from pathlib import Path

    from meeting_api.bot_spawn.env_flags import ZOOM_RTMS_HOSTS

    chart = (Path(__file__).resolve().parents[5]
             / "deploy/helm/charts/vexa/templates/deployment-meeting-api.yaml")
    assert chart.is_file(), f"chart moved; this guard reads nothing: {chart}"
    body = chart.read_text(encoding="utf-8")
    assert f"- name: {ZOOM_RTMS_HOSTS}" in body, f"{ZOOM_RTMS_HOSTS} is not set by the chart"
    assert ".Values.meetingApi.zoomRtmsHosts" in body
