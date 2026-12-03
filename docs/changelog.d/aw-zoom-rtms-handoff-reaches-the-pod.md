- **The Zoom RTMS session now reaches the pod that is waiting for it.** The entry service was built
  without its session store, so `PUT /v2/entries` accepted a `join_now` entry carrying
  `metadata.rtms` and wrote no key at all: the handoff was dropped in silence, and the pod waited
  its whole lobby budget for a key nobody wrote. Measured 2026-12-03 — the handoff was accepted,
  `rtms_session:*` matched nothing in redis, and the pod gave up at exactly 600 s. The production
  builder now passes the shared redis client, and a test drives that builder instead of
  constructing the service by hand, which is why the gap was invisible: every test built the
  service itself and handed it a fake.
- **A meeting captured through RTMS is remembered as one, so its recording is never retried.**
  `data.rtms` was written only by the plan, and a live meeting is never re-planned (R1) — which is
  every scheduled Zoom meeting by the time Zoom issues the session, because its pod is spawned on
  the calendar's lead time. The guard that refuses to retry an RTMS capture therefore never fired
  on the only path such a meeting takes, and a clean capture was read as a dead bot and retried
  against a stream Zoom had already closed.
- **A Zoom pod that waits out its budget now reports an ending the server accepts.** It reported
  `failed` without ever reporting `joining`, and a record's first event may only be `joining`, so
  the ending was refused `409`, the pod exited non-zero, the runtime read a crash, and a
  replacement pod was sent to wait out another whole budget — two ten-minute pods for a meeting
  nobody ever started.
- **One rule for what the lifecycle accepts, the opening edge included.** `LIFECYCLE_TRANSITIONS`
  is keyed by status and so cannot describe the event that OPENS a record. Four separate test
  helpers filled that gap with `i === 0 || …`, each skipping the first event, and the browser
  path's own guard assumed the record had already opened — so nothing we had could catch an
  illegal opener. `canFollow` is now the single rule, `assertLegalTransition` the refusal both
  emit paths share, and the RTMS path — handed the raw sink and checking nothing — goes through it.
