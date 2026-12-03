/**
 * THE SPEAKER ACTIVITY IS UPLOADED, or nobody ever learns who spoke.
 *
 * WHAT WENT WRONG, 2026-12-03. The first complete Zoom RTMS meeting produced a transcript that
 * said `SPEAKER_00` instead of the speaker's name — while `channels/index.json` carried
 * `"display_name": "Utpalendu Sarkar"` perfectly. The name was captured, stored and exported
 * correctly; what was missing was WHEN each person spoke.
 *
 * The chain:
 *
 *   the capture writes /tmp/<uid>.speaker-activity.jsonl   (400+ frames, named)
 *        -> NEVER UPLOADED
 *   S3: speaker_activity_frames.json = []                  (2 bytes)
 *        -> the worker's per-channel pass has no timing to attach names to
 *   it falls back to the mixed recording
 *        -> WhisperX diarisation knows only "a voice"
 *   transcript: SPEAKER_00
 *
 * `uploadSpeakerActivity` is called exactly once in the whole bot, at `index.ts`, in the BROWSER
 * teardown — far below the RTMS branch's early `return`. So every RTMS capture wrote that file,
 * closed it cleanly, and let it die with the pod.
 *
 * This is the third defect of the day that survived because nothing asserted the FAR end of a
 * handoff: the payload nesting, the WAV header, and now this. The test therefore asserts the
 * upload HAPPENS and is given the writer that holds the frames — not that a function exists.
 *
 * Run: npx tsx src/rtms-activity-upload.test.ts
 */
import { startRtmsSession } from './rtms-session.js';

let failed = 0;
const check = (name: string, cond: boolean, detail?: string): void => {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
  if (!cond) failed++;
};

/** The writer `createSpeakerActivityWriter` returns, as far as the upload path reads it. */
function fakeWriter(path = '/tmp/fake-session.speaker-activity.jsonl') {
  let closed = false;
  return {
    path,
    level: () => {},
    close: async () => { closed = true; },
    wasClosed: () => closed,
  };
}

function deps(writer: ReturnType<typeof fakeWriter>) {
  const uploads: { path: string | undefined }[] = [];
  const lifecycle: { status: string }[] = [];
  return {
    uploads,
    lifecycle,
    bot: {
      inv: { connectionId: 'c1', recordingUploadUrl: 'https://upload.example/x' },
      lifecycle: { emit: async (e: { status: string }) => { lifecycle.push(e); } },
      recording: { chunk: () => {}, channelChunk: () => {} },
      speakerActivity: writer,
      // injected so the test never touches the network
      uploadActivity: async (w: { path?: string } | null) => { uploads.push({ path: w?.path }); },
      // the session itself is not under test here; stub the run so this stays a wiring test
      runSession: async () => {},
    },
  };
}

console.log('\nrtms-activity-upload — the frames reach S3\n');

// ── the upload happens at all ───────────────────────────────────────────────────────────────────
{
  const w = fakeWriter();
  const d = deps(w);
  await startRtmsSession(
    { meetingUuid: 'u', streamId: 's', serverUrl: 'wss://x.zoom.us', clientId: 'i', clientSecret: 'k' },
    d.bot as never,
  );

  // THE ONE THAT WOULD HAVE CAUGHT THE OUTAGE.
  check('the speaker activity is uploaded', d.uploads.length === 1, `${d.uploads.length} uploads`);
  check('…and it is handed the writer holding the frames',
    d.uploads[0]?.path === w.path, String(d.uploads[0]?.path));
}

// ── it still happens when the capture fails ─────────────────────────────────────────────────────
{
  // A capture that died halfway still recorded WHO was speaking up to that point, and that is
  // exactly the meeting someone will be trying to understand afterwards.
  const w = fakeWriter();
  const d = deps(w);
  d.bot.runSession = async () => { throw new Error('zoom closed the socket'); };
  await startRtmsSession(
    { meetingUuid: 'u', streamId: 's', serverUrl: 'wss://x.zoom.us', clientId: 'i', clientSecret: 'k' },
    d.bot as never,
  ).catch(() => { /* the throw is not what this case is about */ });
  check('a failed capture still uploads what it heard', d.uploads.length === 1,
    `${d.uploads.length} uploads`);
}

// ── a failing upload never takes the meeting down ───────────────────────────────────────────────
{
  // The recording and the transcript are already safe by this point. Losing the NAMES is bad;
  // turning that into a failed meeting would be worse.
  const w = fakeWriter();
  const d = deps(w);
  d.bot.uploadActivity = async () => { throw new Error('S3 refused'); };
  let threw = false;
  await startRtmsSession(
    { meetingUuid: 'u', streamId: 's', serverUrl: 'wss://x.zoom.us', clientId: 'i', clientSecret: 'k' },
    d.bot as never,
  ).catch(() => { threw = true; });
  check('an upload failure does not throw out of the session', threw === false);
  check('…and the session still reports completed',
    !d.lifecycle.some((e) => e.status === 'failed'),
    JSON.stringify(d.lifecycle.map((e) => e.status)));
}

console.log('');
if (failed) {
  console.error(`❌ rtms-activity-upload: ${failed} check(s) FAILED — speaker names will not reach the transcript.\n`);
  process.exit(1);
}
console.log('✅ rtms-activity-upload: all checks passed.\n');
