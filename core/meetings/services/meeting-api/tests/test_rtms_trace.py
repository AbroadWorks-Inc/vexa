"""The RTMS trace: off by default, marked for removal, and incapable of printing a secret.

This logging exists to find the root cause of an RTMS failure and will be deleted once the path is
proven. Two properties have to hold while it lives:

  * it is OFF unless ``RTMS_TRACE`` is set, so turning it off needs no image; and
  * a credential never reaches a log line, even if a call site passes one by mistake.

The second matters because this project has leaked a credential into logs before (a Redis URL with
its password). The redaction here is a backstop, not permission: call sites pass names and lengths.
"""

from __future__ import annotations

from meeting_api.rtms_trace import MARKER, enabled, safe, trace


def test_off_unless_the_flag_is_set(monkeypatch):
    monkeypatch.delenv("RTMS_TRACE", raising=False)
    assert enabled() is False


def test_the_accepted_on_values(monkeypatch):
    for value in ("1", "true", "TRUE", "yes", "on", " On "):
        monkeypatch.setenv("RTMS_TRACE", value)
        assert enabled() is True, value


def test_anything_else_means_off(monkeypatch):
    """Including the values a person reaches for when they mean off."""
    for value in ("", "0", "false", "no", "off", "disabled"):
        monkeypatch.setenv("RTMS_TRACE", value)
        assert enabled() is False, value


def test_an_ordinary_field_is_printed_as_it_is():
    assert safe("platform", "zoom") == "platform=zoom"
    assert safe("meeting_id", 1605) == "meeting_id=1605"


def test_a_credential_shaped_field_is_reduced_to_its_length():
    """Length separates 'missing' from 'wrong', which is the real debugging question."""
    assert safe("client_secret", "abcdefgh") == "client_secret=<8 chars>"
    assert safe("ZOOM_CLIENT_SECRET", "x" * 32) == "ZOOM_CLIENT_SECRET=<32 chars>"
    assert safe("x_api_key", "k" * 10) == "x_api_key=<10 chars>"
    assert safe("signature", "deadbeef") == "signature=<8 chars>"
    assert safe("password", "hunter2") == "password=<7 chars>"
    assert safe("refresh_token", "t" * 64) == "refresh_token=<64 chars>"


def test_an_unset_credential_says_so_rather_than_claiming_zero_length():
    assert safe("client_secret", "") == "client_secret=<unset>"
    assert safe("client_secret", None) == "client_secret=<unset>"


def test_no_secret_VALUE_survives_a_traced_line(monkeypatch, capsys):
    """The property that matters, asserted on the rendered line rather than on `safe`."""
    monkeypatch.setenv("RTMS_TRACE", "1")
    trace("handshake", platform="zoom", client_secret="SUPERSECRETVALUE")
    line = capsys.readouterr().out
    assert "SUPERSECRETVALUE" not in line
    assert "client_secret=<16 chars>" in line
    assert "platform=zoom" in line


def test_nothing_is_logged_while_the_flag_is_off(monkeypatch, capsys):
    monkeypatch.delenv("RTMS_TRACE", raising=False)
    trace("handshake", platform="zoom")
    assert capsys.readouterr().out == ""


def test_every_line_carries_the_removal_marker(monkeypatch, capsys):
    """The marker is how this logging is found and deleted later, whatever lines have moved to."""
    monkeypatch.setenv("RTMS_TRACE", "1")
    trace("webhook.received")
    out = capsys.readouterr().out
    assert MARKER in out
    assert "webhook.received" in out


def test_an_event_with_no_fields_has_no_trailing_space(monkeypatch, capsys):
    monkeypatch.setenv("RTMS_TRACE", "1")
    trace("spawn.requested")
    assert capsys.readouterr().out == f"{MARKER} spawn.requested\n"


def test_it_reaches_STDOUT__not_a_logger_nothing_listens_to(monkeypatch, capsys):
    """THE BUG THIS FILE MISSED, and the reason every assertion above now reads stdout.

    meeting-api configures NO logging: no basicConfig, no addHandler, no dictConfig. Its own
    structured lines are `print(..., file=sys.stdout)` (obs.py). So a custom logger has no handler,
    Python falls back to `logging.lastResort`, and that only emits at WARNING AND ABOVE — an
    INFO record is discarded in silence.

    The first version of this trace used `logging.getLogger("rtms.trace").info(...)`. Every test
    here passed, because `caplog` attaches its own handler and captures a record whether or not
    anything would ever print it. In production ten trace points emitted NOTHING, and the proof
    was visible in the pod's own log: `config_preflight` logs a WARNING and an INFO from one
    logger, lines apart — the WARNING appeared, the INFO did not.

    So this asserts the only thing that matters: the bytes land on stdout, where the container
    collects them.
    """
    monkeypatch.setenv("RTMS_TRACE", "1")
    trace("media.connected", platform="zoom", channels=3)
    captured = capsys.readouterr()
    assert captured.out == f"{MARKER} media.connected platform=zoom channels=3\n"
    assert captured.err == "", "stderr would be collected separately and read as an error"
