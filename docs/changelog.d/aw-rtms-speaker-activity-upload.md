- **A Zoom RTMS recording now carries the speaker names it captured.** The capture wrote who was
  speaking and when to its activity file, but only the browser teardown ever uploaded that file, so
  an RTMS session wrote it, closed it cleanly and let it die with the pod. The exporter then had
  names in `channels/index.json` and no timing to attach them to, fell back to the mixed recording,
  and every transcript read `SPEAKER_00`. The upload now runs when the session ends, in a `finally`
  so a capture that died halfway still reports who spoke up to that point, and it never throws:
  losing the names is bad, turning that into a failed meeting would be worse.
