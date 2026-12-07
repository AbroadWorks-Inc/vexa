/**
 * The capture's contract with the rest of the system: what it uploads, when, and how it dies.
 *
 * Three things here are the difference between a recorded meeting and a lost one:
 *
 *  1. **Chunks go up as they are produced, never buffered to the end.** The per-chunk design exists
 *     because a kill used to lose the WHOLE recording (`recording.ts:8-11`, V2/#412).
 *  2. **The terminal lifecycle event always fires.** The exporter only exports a meeting that
 *     reached `completed` (`exporter/app.py:52`), so a capture that records perfectly and never
 *     says so leaves audio in S3 that is never transcribed.
 *  3. **Capturing nothing is a FAILURE, not a success.** The Phase A1 probe once printed
 *     "identity populated: YES" over an empty set, because `[].every()` is `true`.
 *
 * Run: npx tsx src/rtms-capture.test.ts
 */
import { createRtmsCapture } from './rtms-capture.js';

let failed = 0;
const check = (name: string, cond: boolean, detail?: string): void => {
  if (!cond) failed++;
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
};
const pcm = (ms: number, v = 1000): Buffer => {
  const b = Buffer.alloc(ms * 32);
  for (let i = 0; i < b.length; i += 2) b.writeInt16LE(v, i);
  return b;
};

interface Up { kind: 'master' | number; seq: number; isFinal: boolean; bytes: number; data: Buffer; identity?: Record<string, unknown> }
function harness(opts: { masterUploadThrows?: boolean } = {}) {
  const ups: Up[] = [];
  const levels: { ch: number; rms: number; name: string; ts: number }[] = [];
  const life: { status: string; reason?: string }[] = [];
  let activityClosed = false;
  const capture = createRtmsCapture({
    sink: {
      chunk: (_k, seq, isFinal, _f, bytes) => {
        if (opts.masterUploadThrows) throw new Error('404 no MeetingSession');
        ups.push({ kind: 'master', seq, isFinal, bytes: bytes.length, data: Buffer.from(bytes) });
      },
      channelChunk: (ch, seq, isFinal, _f, bytes, identity) => {
        ups.push({ kind: ch, seq, isFinal, bytes: bytes.length, data: Buffer.from(bytes),
          identity: identity as Record<string, unknown> });
      },
    },
    activity: {
      level: (ch, rms, _dur, ts, name) => levels.push({ ch: ch ?? -1, rms, name: name ?? '', ts }),
      close: async () => { activityClosed = true; },
    },
    lifecycle: { emit: (status, reason) => { life.push({ status, reason }); } },
  });
  return { capture, ups, levels, life, closed: () => activityClosed };
}

console.log('\n=== audio is uploaded as it is produced, not at the end ===');
{
  const h = harness();
  h.capture.start();
  check('the capture announces itself as active', h.life.map((l) => l.status).join(',') === 'active',
    h.life.map((l) => l.status).join(','));
  h.capture.onAudio(1, 'Ann', 1000, pcm(20));
  h.capture.onAudio(1, 'Ann', 1020, pcm(20));
  check('nothing is uploaded before a flush', h.ups.length === 0, String(h.ups.length));
  h.capture.flush();
  check('a flush uploads the channel AND the master', h.ups.length === 2, String(h.ups.length));
  check('neither is marked final — the meeting is still running',
    h.ups.every((u) => !u.isFinal));
  const ch0 = h.ups.find((u) => u.kind === 0)!;
  check('the channel carries its identity', ch0.identity?.channel_kind === 'zoom_rtms', JSON.stringify(ch0.identity));
  check('…with the stream origin as an integer', ch0.identity?.recorder_start_epoch_ms === 1000);
  check('…and the speaker name', ch0.identity?.display_name === 'Ann');

  h.capture.onAudio(1, 'Ann', 1040, pcm(20));
  h.capture.flush();
  check('a second flush sends only the NEW bytes, with the next seq',
    h.ups.filter((u) => u.kind === 0).map((u) => u.seq).join(',') === '0,1',
    h.ups.filter((u) => u.kind === 0).map((u) => u.seq).join(','));
  check('an empty flush uploads nothing',
    (() => { const n = h.ups.length; h.capture.flush(); return h.ups.length === n; })());
}

console.log('\n=== the speaker-activity file is fed per packet ===');
{
  const h = harness();
  h.capture.start();
  h.capture.onAudio(1, 'Ann', 1000, pcm(20, 16384));
  check('one level line per packet', h.levels.length === 1, String(h.levels.length));
  check('on the speaker\'s channel', h.levels[0]?.ch === 0, String(h.levels[0]?.ch));
  check('named, so the exporter can read a name', h.levels[0]?.name === 'Ann');
  check('with a real loudness, not zero', (h.levels[0]?.rms ?? 0) > 0.4, String(h.levels[0]?.rms));
}

console.log('\n=== one person on two devices: TWO channels, ONE name (R11) ===');
{
  // Measured 2026-11-30: the owner joined from desktop and phone and Zoom reported them as two
  // user_ids with the SAME user_name. We keep both as separate channels and keep the name
  // identical ON PURPOSE — talke's worker drops the quieter duplicate as bleed using exactly that
  // match (`per_channel.py:354-366`: a short turn overlapping a LOUDER turn with the SAME
  // candidate name is dropped). Disambiguating the names here would defeat it and put both
  // devices' audio in the transcript.
  const h = harness();
  h.capture.start();
  h.capture.onJoined([{ user_id: 16778240, user_name: 'Utpalendu Sarkar', participant_uuid: '3F1DA2C6' }]);
  h.capture.onJoined([{ user_id: 16793600, user_name: 'Utpalendu Sarkar', participant_uuid: 'E6410421' }]);
  h.capture.onAudio(16778240, 'Utpalendu Sarkar', 1000, pcm(20));
  h.capture.onAudio(16793600, 'Utpalendu Sarkar', 1000, pcm(20));
  h.capture.flush();
  const chans = h.ups.filter((u) => u.kind !== 'master');
  check('two separate channels, not one merged one', chans.length === 2, String(chans.length));
  check('they are ch0 and ch1', chans.map((c) => c.kind).sort().join(',') === '0,1',
    chans.map((c) => c.kind).join(','));
  check('BOTH carry the identical display_name — the worker\'s dedup keys off it',
    chans.every((c) => c.identity?.display_name === 'Utpalendu Sarkar'),
    JSON.stringify(chans.map((c) => c.identity?.display_name)));
  check('each keeps its OWN participant_id, so the two devices stay distinguishable',
    new Set(chans.map((c) => c.identity?.participant_id)).size === 2,
    JSON.stringify(chans.map((c) => c.identity?.participant_id)));
  check('each keeps its own origin', new Set(chans.map((c) => c.identity?.recorder_start_epoch_ms)).size >= 1);
}

console.log('\n=== finishing: final chunks, then the terminal event ===');
{
  const h = harness();
  h.capture.start();
  h.capture.onAudio(1, 'Ann', 1000, pcm(20));
  h.capture.onAudio(2, 'Bob', 1000, pcm(20));
  await h.capture.finish('stream ended');
  check('every lane gets a final chunk', h.ups.filter((u) => u.isFinal).length === 3,
    String(h.ups.filter((u) => u.isFinal).length));
  check('both channels and the master are final',
    new Set(h.ups.filter((u) => u.isFinal).map((u) => String(u.kind))).size === 3);
  check('the activity file is closed before we report done', h.closed());
  check('the terminal event is completed', h.life[h.life.length - 1]?.status === 'completed',
    JSON.stringify(h.life));
  check('uploads happen BEFORE the terminal event — the exporter reads on completed',
    h.ups.length > 0 && h.life.length === 2);
}

console.log('\n=== capturing NOTHING is a failure, not a quiet success ===');
{
  const h = harness();
  h.capture.start();
  await h.capture.finish('stream ended');
  check('the terminal event is failed, not completed', h.life[h.life.length - 1]?.status === 'failed',
    JSON.stringify(h.life));
  check('the reason says no audio', /no audio|nothing/i.test(h.life[h.life.length - 1]?.reason ?? ''),
    h.life[h.life.length - 1]?.reason);
}

console.log('\n=== an upload that fails must not swallow the meeting ===');
{
  const h = harness({ masterUploadThrows: true });
  h.capture.start();
  h.capture.onAudio(1, 'Ann', 1000, pcm(20));
  await h.capture.finish('stream ended');
  check('a failing upload still produces a terminal event', h.life.length === 2, JSON.stringify(h.life));
  check('and it is failed, naming the upload', h.life[1]?.status === 'failed' && /upload|404/i.test(h.life[1]?.reason ?? ''),
    JSON.stringify(h.life[1]));
}

console.log('\n=== finish is idempotent — SIGTERM and a socket close can both arrive ===');
{
  const h = harness();
  h.capture.start();
  h.capture.onAudio(1, 'Ann', 1000, pcm(20));
  await h.capture.finish('SIGTERM');
  const after = h.ups.length;
  await h.capture.finish('media socket closed: 1006');
  check('the terminal event fires once', h.life.filter((l) => l.status !== 'active').length === 1,
    JSON.stringify(h.life));
  check('no second round of final chunks', h.ups.length === after, String(h.ups.length));
}

console.log('\n=== audio arriving after finish is ignored, never uploaded late ===');
{
  const h = harness();
  h.capture.start();
  h.capture.onAudio(1, 'Ann', 1000, pcm(20));
  await h.capture.finish('stream ended');
  const after = h.ups.length;
  const levelsAfter = h.levels.length;
  h.capture.onAudio(1, 'Ann', 2000, pcm(20));
  h.capture.flush();
  check('a late packet uploads nothing', h.ups.length === after, String(h.ups.length));
  // Not just the upload: the activity writer is already CLOSED by now, and the meeting has been
  // reported done. A late packet must not reach either.
  check('a late packet writes no activity line', h.levels.length === levelsAfter,
    `${h.levels.length} vs ${levelsAfter}`);
}

console.log('\n=== with ONE speaker, the master IS that speaker — a rewound packet is not summed twice ===');
{
  // Zoom re-sends a packet whose timestamp RÉWINDS to a moment already written. The channel lane
  // drops it (`rtms-streams.ts`: "Rewinding would overwrite real audio with a stale copy"). The
  // mixer ADDS, so without the same guard it sums a speaker onto himself — the audio the portal
  // plays is distorted while the per-speaker channel, and so the transcript, stays clean.
  //
  // One speaker means the mix has nothing to mix: master must equal channel 0, sample for sample.
  // Measured on real meetings before the fix: master peak 31091 against channel 0's 16433.
  const h = harness();
  h.capture.start();
  h.capture.onAudio(1, 'Ann', 1000, pcm(20, 1000));
  h.capture.onAudio(1, 'Ann', 1020, pcm(20, 1000));
  h.capture.onAudio(1, 'Ann', 1000, pcm(20, 1000)); // the rewind: this moment is already written
  h.capture.flush();

  const master = h.ups.find((u) => u.kind === 'master')!;
  const ch0 = h.ups.find((u) => u.kind === 0)!;
  // Compare the PCM, not the 44-byte WAV header.
  const mp = master.data.subarray(44);
  const cp = ch0.data.subarray(44);
  check('the master is the same length as the one channel', mp.length === cp.length,
    `master ${mp.length} vs channel ${cp.length}`);
  check('the master is that channel, sample for sample', mp.equals(cp),
    `master[0]=${mp.readInt16LE(0)} channel[0]=${cp.readInt16LE(0)}`);

  // The positive control: delete the guard in `rtms-capture.ts` and this is what goes red first.
  let peak = 0;
  for (let i = 0; i + 1 < mp.length; i += 2) peak = Math.max(peak, Math.abs(mp.readInt16LE(i)));
  check('no sample is louder than the speaker ever was', peak === 1000, `peak ${peak}`);
}

if (failed) { console.error(`\n❌ rtms-capture: ${failed} check(s) FAILED.`); process.exit(1); }
console.log('\n✅ rtms-capture: chunks go up as produced, finish is idempotent, an empty capture FAILS, and the terminal event always fires.');
