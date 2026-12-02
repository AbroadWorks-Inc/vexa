- **A platform can be captured without a browser bot, and asking for one is now refused rather than
  silently sent.** `BROWSER_BOT_DISABLED_PLATFORMS` (comma-separated, case-insensitive, empty by
  default) names the platforms for which a browser bot is the wrong way to capture a meeting —
  Zoom, once RTMS streams the audio to us server-side. One value governs both halves: the auto-join
  sweep never marks such a meeting due, so the calendar and `join_now` send nothing; and
  `POST /bots` answers **422** naming the setting, unless the spawn carries a Zoom RTMS session,
  which is a capture rather than a browser bot. Unset changes nothing, so an existing deployment is
  unaffected until the value is set. Without this, a Zoom spawn with no RTMS session was accepted,
  the pod found no RTMS settings and fell through to the browser path — a bot joined the call while
  the RTMS stream timed out unused, and nothing logged an error.
- **A Zoom RTMS capture cannot open a browser, and a test now says so.** The guarantee rested on one
  line in the bot's entry point with nothing pinning it; `rtms-no-browser.test.ts` checks that the
  branch returns before the only browser launch, and that nothing reachable from the RTMS modules
  imports the browser module at all.
