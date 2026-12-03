- **A platform can be captured without a browser bot, and its pod no longer has to be started at the
  last moment.** `BROWSER_BOT_DISABLED_PLATFORMS` (comma-separated, case-insensitive) names the
  platforms whose pod captures through Zoom RTMS instead of opening a browser. Such a meeting is now
  spawned exactly like any other — on the calendar's lead time, by a pasted link, or by
  `POST /bots` — and nothing is refused anywhere. The pod opens no browser and joins nothing: it
  waits for the session Zoom issues when the host starts the meeting, then records. This matters
  because Zoom discards a meeting's audio 60 s after it rings, while a cold start takes about 90 s,
  so a pod created on the doorbell has already lost the meeting; one started on the ordinary lead
  time is sitting ready. meeting-api passes the value down the spawn rather than the pod deriving
  it, so the two ends cannot disagree. Unset means `zoom` in the pod — a fail-safe, so a lost
  variable can never put a browser bot in a Zoom call — while an empty value is the deliberate way
  back to browser bots, with no image build.
- **A pod that waits for RTMS waits exactly as long as any bot waits for a lobby.** It uses the
  `automatic_leave.waitingRoomTimeout` its spawn already carries (`VEXA_LOBBY_BUDGET_S`), not a
  timeout of its own, so it can never outlive the reconcile sweep's pre-active grace — which is
  derived from that same budget — and be reaped mid-wait as a death it did not have.
- **A Zoom RTMS capture cannot open a browser, and a test now says so.** The guarantee rested on one
  line in the bot's entry point with nothing pinning it; `rtms-no-browser.test.ts` checks that the
  branch returns before the only browser launch, and that nothing reachable from the RTMS modules
  calls a browser launcher. It is now the only thing standing between a Zoom pod and the call, so
  the test also pins that the branch is taken for the platform, not merely when a session is present.
