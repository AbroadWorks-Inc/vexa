/**
 * The live RTMS session — the only two things this module owns that nothing else tests.
 *
 *  1. **`joining` must come first.** `lifecycle/machine.py:115` allows exactly one first edge:
 *     `None → JOINING`. A session that opened with `active` would be rejected 409 and the meeting
 *     would never leave `requested`. RTMS has no lobby, so `joining → active` follows at once —
 *     which is legal (`:118-120`).
 *  2. **SIGTERM finishes the recording.** The kernel gives a workload 30 s before SIGKILL
 *     (`k8s_backend.py:97-105`) and the terminal callback must be inside it. A capture that
 *     ignores the signal leaves audio in S3 that the exporter never looks at, because the exporter
 *     only reads a meeting that reached `completed` (`exporter/app.py:52`).
 *
 * Run: npx tsx src/rtms-session.test.ts
 */
import { rtmsConfigFromEnv, runRtmsSession } from './rtms-session.js';

let failed = 0;
const check = (name: string, cond: boolean, detail?: string): void => {
  if (!cond) failed++;
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
};

console.log('\n=== reading the session off the environment ===');
{
  const full = {
    ZOOM_RTMS_MEETING_UUID: 'RyaMb4zLRbq3+1eOUQ9TJg==',
    ZOOM_RTMS_STREAM_ID: '9d1f355bc4ce42f6845012dd4dadc353',
    ZOOM_RTMS_SERVER_URL: 'wss://x.zoom.us:443',
    ZOOM_CLIENT_ID: 'cid',
    ZOOM_CLIENT_SECRET: 'secret',
  };
  check('a complete environment yields a config', rtmsConfigFromEnv(full) !== null);
  check('…carrying the meeting and the stream',
    rtmsConfigFromEnv(full)?.meetingUuid === full.ZOOM_RTMS_MEETING_UUID &&
    rtmsConfigFromEnv(full)?.streamId === full.ZOOM_RTMS_STREAM_ID);
  check('an empty environment yields null — the browser path is untouched',
    rtmsConfigFromEnv({}) === null);
  for (const k of Object.keys(full)) {
    const partial = { ...full } as Record<string, string | undefined>;
    delete partial[k];
    check(`missing ${k} yields null, never a half-configured session`, rtmsConfigFromEnv(partial) === null);
  }
  check('a blank value counts as missing',
    rtmsConfigFromEnv({ ...full, ZOOM_CLIENT_SECRET: '   ' }) === null);
}

/** A socket that records what it was sent and lets the test drive replies. */
class FakeSocket {
  binaryType = '';
  sent: Record<string, unknown>[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  constructor(readonly url: string) {}
  send(d: string): void { this.sent.push(JSON.parse(d)); }
  close(): void { this.closed = true; }
  push(o: unknown): void {
    const b = Buffer.from(JSON.stringify(o), 'utf8');
    this.onmessage?.({ data: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) });
  }
}

const CONFIG = {
  meetingUuid: 'RyaMb4zLRbq3+1eOUQ9TJg==',
  streamId: '9d1f355bc4ce42f6845012dd4dadc353',
  serverUrl: 'wss://x.zoom.us:443',
  clientId: 'cid',
  clientSecret: 'secret',
};
const MEDIA = 'wss://x.zoom.us:443,srt://x.zoom.us:8801';

function harness() {
  const made: FakeSocket[] = [];
  const events: { status: string; reason?: string }[] = [];
  const ups: { final: boolean }[] = [];
  let activityClosed = false;
  const onSigterm: (() => void)[] = [];
  const run = runRtmsSession(CONFIG, {
    connect: (url) => { const s = new FakeSocket(url); made.push(s); return s; },
    sink: {
      chunk: (_k, _s, isFinal) => ups.push({ final: isFinal }),
      channelChunk: (_c, _s, isFinal) => ups.push({ final: isFinal }),
    },
    activity: { level: () => {}, close: async () => { activityClosed = true; } },
    emit: (status, reason) => { events.push({ status, reason }); },
    onStopSignal: (fn) => onSigterm.push(fn),
    flushEveryMs: 0,                       // no timer in tests; flushes are driven explicitly
  });
  return { run, made, events, ups, onSigterm, closed: () => activityClosed };
}

/** Walk a harness to the point where audio flows. */
function connect(h: ReturnType<typeof harness>) {
  const sig = h.made[0]!;
  sig.onopen?.();
  sig.push({ msg_type: 2, status_code: 0, media_server: { server_urls: { audio: MEDIA } } });
  const media = h.made[1]!;
  media.onopen?.();
  media.push({ msg_type: 4, status_code: 0 });
  return { sig, media };
}
const pcm = (ms: number): Buffer => Buffer.alloc(ms * 32, 3);
const audioFrame = (ts: number) => ({
  msg_type: 14,
  content: { user_id: 1, user_name: 'Ann', source: 1, timestamp: ts, data: pcm(20).toString('base64') },
});

console.log('\n=== joining comes first, then active ===');
{
  const h = harness();
  check('the very first event is joining', h.events[0]?.status === 'joining', JSON.stringify(h.events));
  check('nothing else yet — active waits for the handshake', h.events.length === 1, JSON.stringify(h.events));
  const { media } = connect(h);
  check('active once the media handshake is accepted',
    h.events.map((e) => e.status).join(',') === 'joining,active', h.events.map((e) => e.status).join(','));
  media.push(audioFrame(1000));
  check('audio does not emit another event', h.events.length === 2, String(h.events.length));
}

console.log('\n=== SIGTERM finishes the recording ===');
{
  const h = harness();
  const { media } = connect(h);
  media.push(audioFrame(1000));
  check('a stop handler was registered', h.onSigterm.length === 1, String(h.onSigterm.length));
  h.onSigterm[0]!();                       // the signal arrives
  await h.run;
  check('final chunks were uploaded', h.ups.some((u) => u.final), JSON.stringify(h.ups));
  check('the activity file was closed', h.closed());
  check('the terminal event is completed', h.events[h.events.length - 1]?.status === 'completed',
    JSON.stringify(h.events));
  check('both sockets were closed', h.made.every((s) => s.closed));
}

console.log('\n=== the meeting ending on its own ===');
{
  const h = harness();
  const { sig, media } = connect(h);
  media.push(audioFrame(1000));
  sig.push({ msg_type: 8, state: 4, reason: 6 });
  await h.run;
  check('it completes', h.events[h.events.length - 1]?.status === 'completed', JSON.stringify(h.events));
  check('the reason carries the stream\'s own', /stream ended/.test(h.events[h.events.length - 1]?.reason ?? ''),
    h.events[h.events.length - 1]?.reason);
}

console.log('\n=== a refused handshake fails, and still terminates ===');
{
  const h = harness();
  const sig = h.made[0]!;
  sig.onopen?.();
  sig.push({ msg_type: 2, status_code: 0, media_server: { server_urls: { audio: MEDIA } } });
  h.made[1]!.onopen?.();
  h.made[1]!.push({ msg_type: 4, status_code: 23, reason: 'STATUS_INVALID_MEDIA_AUDIO_DATA_OPT' });
  await h.run;
  const last = h.events[h.events.length - 1]!;
  check('the terminal event is failed', last.status === 'failed', JSON.stringify(last));
  check('and names data_opt, not just "no audio"', /23|data_opt/i.test(last.reason ?? ''), last.reason);
  check('active was never claimed', !h.events.some((e) => e.status === 'active'),
    h.events.map((e) => e.status).join(','));
}

if (failed) { console.error(`\n❌ rtms-session: ${failed} check(s) FAILED.`); process.exit(1); }
console.log('\n✅ rtms-session: joining precedes active, SIGTERM finishes the recording, and every ending reaches a terminal event.');
