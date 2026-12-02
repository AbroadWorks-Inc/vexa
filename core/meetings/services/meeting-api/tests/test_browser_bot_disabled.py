"""§8d — a platform whose browser bot is disabled refuses the spawn instead of silently sending one.

ONE SWITCH, TWO HALVES. ``BROWSER_BOT_DISABLED_PLATFORMS`` names the platforms for which a browser
bot is the wrong way to capture a meeting — Zoom, once RTMS streams the audio to us server-side. The
calendar sweep reads it and never marks such a row due (``due_rows``); this guard reads the SAME
value and refuses a spawn that arrives by any other door.

WHY BOTH HALVES ARE NEEDED. The sweep's gate covers the calendar and `join_now`, because both reach
``spawn_exact`` only through ``due_rows``. It does NOT cover ``POST /bots``, which goes straight to
``request_bot`` — and ``POST /bots`` is exactly how an RTMS capture arrives. Without this guard, a
``POST /bots`` for a Zoom meeting that carries no RTMS session is accepted, the pod starts, finds no
RTMS settings, and falls through to the browser path: a bot walks into a customer's call while the
RTMS stream Zoom opened times out unused after 60 seconds. Nothing logs an error, because nothing
considers it one.

THE EXEMPTION IS THE POINT. A spawn that DOES carry an RTMS session is not a browser bot, so it is
allowed. That is what makes one switch able to say "no browser bots here" without also blocking the
capture that replaces them.
"""

from __future__ import annotations

import pytest

from meeting_api.bot_spawn.env_flags import browser_bot_disabled_platforms
from meeting_api.bot_spawn.ports import BrowserBotDisabled
from meeting_api.bot_spawn.service import refuse_browser_bot

#: Zoom requires a join link on the spawn body; without one the route refuses earlier, for an
#: unrelated reason, and the test below would pass while proving nothing.
ZOOM_URL = "https://us02web.zoom.us/j/85265152551"

RTMS_ENV = {
    "ZOOM_RTMS_MEETING_UUID": "cYYt0W4vSACiKPwOua2MPg==",
    "ZOOM_RTMS_STREAM_ID": "20f5f07e4e434e028692006cd88387fc",
    "ZOOM_RTMS_SERVER_URL": "wss://zoomiad206-247-10-121zssgw.iad.zoom.us:443",
}


# ── the value ───────────────────────────────────────────────────────────────────────────────────
def test_unset_disables_nothing():
    """Every existing deployment must behave exactly as before."""
    assert browser_bot_disabled_platforms(raw=None, env={}) == frozenset()
    assert browser_bot_disabled_platforms(raw="") == frozenset()


def test_one_platform():
    assert browser_bot_disabled_platforms(raw="zoom") == frozenset({"zoom"})


def test_several_platforms():
    assert browser_bot_disabled_platforms(raw="zoom,teams") == frozenset({"zoom", "teams"})


def test_case_and_whitespace_do_not_change_the_meaning():
    """A Helm value is typed by a person; `Zoom` must not silently keep sending bots."""
    assert browser_bot_disabled_platforms(raw=" Zoom , TEAMS ") == frozenset({"zoom", "teams"})


def test_empty_items_are_dropped_rather_than_disabling_a_nameless_platform():
    assert browser_bot_disabled_platforms(raw="zoom,,") == frozenset({"zoom"})
    assert browser_bot_disabled_platforms(raw=",") == frozenset()


def test_it_reads_the_environment_when_no_raw_value_is_given():
    assert browser_bot_disabled_platforms(
        env={"BROWSER_BOT_DISABLED_PLATFORMS": "zoom"}
    ) == frozenset({"zoom"})


# ── the guard ───────────────────────────────────────────────────────────────────────────────────
def test_nothing_is_refused_while_the_switch_is_unset():
    """The control. Without this, every assertion below could pass for the wrong reason."""
    refuse_browser_bot(platform="zoom", extra_env=None, raw="")
    refuse_browser_bot(platform="meet", extra_env=None, raw="")


def test_a_disabled_platform_without_an_rtms_session_is_refused():
    with pytest.raises(BrowserBotDisabled) as e:
        refuse_browser_bot(platform="zoom", extra_env=None, raw="zoom")
    assert "zoom" in str(e.value)


def test_an_empty_extra_env_is_the_same_as_none():
    with pytest.raises(BrowserBotDisabled):
        refuse_browser_bot(platform="zoom", extra_env={}, raw="zoom")


def test_a_disabled_platform_WITH_an_rtms_session_is_allowed():
    """The exemption: this spawn is a capture, not a browser bot."""
    refuse_browser_bot(platform="zoom", extra_env=dict(RTMS_ENV), raw="zoom")


def test_a_platform_that_is_not_disabled_is_never_refused():
    refuse_browser_bot(platform="meet", extra_env=None, raw="zoom")
    refuse_browser_bot(platform="teams", extra_env=None, raw="zoom")
    refuse_browser_bot(platform="jitsi", extra_env=None, raw="zoom")
    refuse_browser_bot(platform="livekit", extra_env=None, raw="zoom")


def test_a_partial_rtms_session_does_not_buy_the_exemption():
    """All three or none. A partial set cannot capture, so it must not pass as a capture.

    `POST /bots` already 422s a partial set before this point; this keeps the guard honest if that
    check is ever moved, reordered or relaxed.
    """
    for missing in RTMS_ENV:
        partial = {k: v for k, v in RTMS_ENV.items() if k != missing}
        with pytest.raises(BrowserBotDisabled):
            refuse_browser_bot(platform="zoom", extra_env=partial, raw="zoom")


def test_a_blank_rtms_value_does_not_buy_the_exemption():
    """A blank credential would reach Zoom and fail as a signature mismatch — worse than a refusal."""
    blank = dict(RTMS_ENV, ZOOM_RTMS_STREAM_ID="   ")
    with pytest.raises(BrowserBotDisabled):
        refuse_browser_bot(platform="zoom", extra_env=blank, raw="zoom")


def test_unrelated_extra_env_does_not_buy_the_exemption():
    """Only an RTMS session exempts a spawn — not merely having some environment."""
    with pytest.raises(BrowserBotDisabled):
        refuse_browser_bot(platform="zoom", extra_env={"SOMETHING_ELSE": "1"}, raw="zoom")


def test_the_platform_name_is_matched_case_insensitively():
    with pytest.raises(BrowserBotDisabled):
        refuse_browser_bot(platform="Zoom", extra_env=None, raw="zoom")


def test_the_refusal_names_what_to_do():
    """A refusal nobody can act on is a worse outage than the bot it prevented."""
    with pytest.raises(BrowserBotDisabled) as e:
        refuse_browser_bot(platform="zoom", extra_env=None, raw="zoom")
    message = str(e.value)
    assert "BROWSER_BOT_DISABLED_PLATFORMS" in message
    assert "RTMS" in message


# ── the route: the refusal reaches the caller as a 422, not a 500 ───────────────────────────────
def test_post_bots_refuses_a_disabled_platform_with_422(monkeypatch):
    """End to end: the guard fires inside `request_bot` and the router turns it into a 422.

    Proves the exception actually travels — the unit tests above call `refuse_browser_bot`
    directly and would still pass if nothing in the spawn flow called it.
    """
    from test_bot_spawn import HEADERS, SECRET, _client

    monkeypatch.setenv("ADMIN_TOKEN", SECRET)
    monkeypatch.setenv("TRANSCRIPTION_SERVICE_URL", "https://stt.vexa.ai")
    monkeypatch.setenv("TRANSCRIPTION_SERVICE_TOKEN", "tok-test")
    monkeypatch.setenv("BROWSER_BOT_DISABLED_PLATFORMS", "zoom")

    r = _client().post("/bots", headers=HEADERS,
                       json={"platform": "zoom", "native_meeting_id": "85265152551",
                             "meeting_url": ZOOM_URL})
    assert r.status_code == 422, r.text
    assert "BROWSER_BOT_DISABLED_PLATFORMS" in r.text


def test_post_bots_still_accepts_a_platform_that_is_not_disabled(monkeypatch):
    """The control: the 422 above is the guard, not the harness refusing everything."""
    from test_bot_spawn import HEADERS, SECRET, _client

    monkeypatch.setenv("ADMIN_TOKEN", SECRET)
    monkeypatch.setenv("TRANSCRIPTION_SERVICE_URL", "https://stt.vexa.ai")
    monkeypatch.setenv("TRANSCRIPTION_SERVICE_TOKEN", "tok-test")
    monkeypatch.setenv("BROWSER_BOT_DISABLED_PLATFORMS", "zoom")

    r = _client().post("/bots", headers=HEADERS,
                       json={"platform": "google_meet", "native_meeting_id": "abc-defg-hij"})
    assert r.status_code == 201, r.text


def test_post_bots_accepts_zoom_when_it_carries_an_rtms_session(monkeypatch):
    """The whole point: RTMS still gets through the switch that stops browser bots."""
    from test_bot_spawn import HEADERS, SECRET, _client

    monkeypatch.setenv("ADMIN_TOKEN", SECRET)
    monkeypatch.setenv("TRANSCRIPTION_SERVICE_URL", "https://stt.vexa.ai")
    monkeypatch.setenv("TRANSCRIPTION_SERVICE_TOKEN", "tok-test")
    monkeypatch.setenv("BROWSER_BOT_DISABLED_PLATFORMS", "zoom")

    r = _client().post("/bots", headers=HEADERS, json={
        "platform": "zoom",
        "native_meeting_id": "85265152551",
        "meeting_url": ZOOM_URL,
        "rtms_meeting_uuid": RTMS_ENV["ZOOM_RTMS_MEETING_UUID"],
        "rtms_stream_id": RTMS_ENV["ZOOM_RTMS_STREAM_ID"],
        "rtms_server_url": RTMS_ENV["ZOOM_RTMS_SERVER_URL"],
    })
    assert r.status_code == 201, r.text
