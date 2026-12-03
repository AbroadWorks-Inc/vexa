# 0018 — A Zoom pod is created like any other and waits for RTMS; it never joins

## Context

Zoom streams a meeting's audio to us server-side (RTMS) rather than letting a bot into the room.
Zoom rings a webhook, `meeting.rtms_started`, when the host starts the meeting, and then holds the
audio for **60 seconds** before discarding it — measured, not assumed: nine deliveries on
2026-11-30 and 2026-12-02 all ended at 59.8–59.9 s.

A pod created in answer to that webhook starts from whatever the node pool happens to have.
Measured cold start is about **90 seconds** — 29 s for a node, 59.7 s pulling the 1.77 GB image —
against a warm start of about 1 s. 90 > 60, so a capture that begins at the doorbell loses the
meeting whenever the pool is empty, and `consolidateAfter: 30m` on `aw-bots-meetings` only narrows
the window; it does not close it.

The session cannot be known any earlier: Zoom issues `stream_id` and `server_url` when the meeting
starts, not when it is scheduled.

## Decision

Spawn the pod on the ordinary path and let it wait for the session.

A Zoom meeting is created and spawned exactly like Meet, Teams or LiveKit — the calendar's lead
time, a pasted link, or `POST /bots`. Nothing is refused anywhere. `BROWSER_BOT_DISABLED_PLATFORMS`
no longer means "never spawn"; it means **"this platform's pod captures through RTMS instead of
opening a browser"**, and meeting-api passes the value down the spawn so the pod is told rather
than deriving it.

A pod that starts with no session reads one from Redis at `rtms_session:meeting:{id}`, which the
entries path writes when the doorbell arrives. A **key, polled**, not a publish: the pod is started
minutes early precisely so it is not listening yet, and Redis pub/sub keeps nothing for a late
subscriber.

It waits for `automatic_leave.waitingRoomTimeout` — the lobby budget every spawn already carries
([0012](0012-lobby-wait-ten-minutes.md)) — not a timeout of its own.

## Consequence

A scheduled Zoom meeting has a warm pod standing by when Zoom rings, so the 60-second window is
spent recording rather than pulling an image.

The guarantee that the pod does not join moved out of meeting-api and into the bot, where it is
structural: `bot/src/index.ts` returns above the only `launchBrowser(` call there is, for any
platform named by the switch, pinned by `rtms-no-browser.test.ts`. An unset variable means `zoom`
in the pod, so a lost setting can never put a browser bot in a Zoom call; an empty one is the
deliberate way back to browser bots with no image build.

Three refusals are gone with the old meaning: the auto-join sweep's platform filter, the
`join_now` refusal at intake, and `POST /bots`' 422.

A Zoom meeting nobody starts now holds a pod for the lobby budget and then ends `failed` —
the same ending, and the same cost, as any other platform's unanswered knock. Because the wait is
that one budget, it cannot outlive the reconcile sweep's pre-active grace (budget + 60 s) and be
reaped mid-wait as a death it did not have.

Current behavior: [meeting lifecycle](../meeting-lifecycle.md),
[recording and speakers](../recording-and-speakers.md).
