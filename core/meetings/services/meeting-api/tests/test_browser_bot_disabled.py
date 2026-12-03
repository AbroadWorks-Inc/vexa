"""§8d — `BROWSER_BOT_DISABLED_PLATFORMS` names the platforms captured WITHOUT a browser bot.

It means: "spawn these as normal; their pod captures through Zoom RTMS and never opens a browser."
The pod is spawned on the calendar's ordinary lead time, BEFORE there is a session to carry, because
Zoom issues the session only when the host starts the meeting and discards the audio 60 seconds
later — while a cold start takes about 90. A pod that is not already running has lost the meeting
before it hears about it.

The guarantee lives in the bot, where it is structural rather than advisory: `index.ts` returns
above the only `launchBrowser(` call there is, pinned by `rtms-no-browser.test.ts`.

THE VALUE IS PASSED TO THE POD, NOT RE-DERIVED THERE. One source of truth; the two ends cannot
drift apart. It is passed RAW, unset included, because absent means `zoom` in the bot — a fail-safe
so a lost variable can never put a browser bot in a Zoom call, while an empty one is the
deliberate, image-free way back to browser bots.
"""

from __future__ import annotations

from meeting_api.bot_spawn.env_flags import (
    BROWSER_BOT_DISABLED_PLATFORMS,
    spawn_env_with_rtms_platforms,
)


# ── the pod is TOLD, it does not guess ───────────────────────────────────────────────────────────


def test_the_spawn_carries_the_value_to_the_pod():
    env = spawn_env_with_rtms_platforms(None, raw="zoom")
    assert env == {BROWSER_BOT_DISABLED_PLATFORMS: "zoom"}


def test_it_is_carried_beside_an_rtms_session__neither_replaces_the_other():
    session = {"ZOOM_RTMS_MEETING_UUID": "u", "ZOOM_RTMS_STREAM_ID": "s"}
    env = spawn_env_with_rtms_platforms(session, raw="zoom")
    assert env == {**session, BROWSER_BOT_DISABLED_PLATFORMS: "zoom"}


def test_an_unset_value_is_not_sent__absent_means_zoom_in_the_pod():
    """THE FAIL-SAFE. Sending "" would hand Zoom back to the browser path; sending nothing leaves
    the bot's own default, which protects Zoom."""
    assert spawn_env_with_rtms_platforms(None, raw=None) is None


def test_an_empty_value_IS_sent__that_is_the_way_back_to_browser_bots():
    """Someone set it to empty on purpose. The pod must hear that, or the switch is one-way."""
    assert spawn_env_with_rtms_platforms(None, raw="") == {BROWSER_BOT_DISABLED_PLATFORMS: ""}


def test_an_unset_value_leaves_an_rtms_session_untouched():
    session = {"ZOOM_RTMS_MEETING_UUID": "u"}
    assert spawn_env_with_rtms_platforms(session, raw=None) == session
