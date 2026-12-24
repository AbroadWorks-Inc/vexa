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
import { awaitRtmsSession, rtmsWaitMs, isRtmsOnly, rtmsSessionFromStore, rtmsSessionKey, rtmsConfigFromEnv, runRtmsSession, startRtmsSession } from './rtms-session.js';
import { isLegalSequence, type BotStatus } from './contracts.js';

let failed = 0;
const CFG_FIXTURE = { meetingUuid: 'u', streamId: 's', serverUrl: 'wss://x', clientId: 'c', clientSecret: 'k' };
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
  const events: { status: BotStatus; reason?: string }[] = [];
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
  check('a refused handshake leaves a record the server ACCEPTS, ending failed',
    isLegalSequence(h.events.map((e) => e.status)) && last.status === 'failed',
    h.events.map((e) => e.status).join(','));
  check('and names data_opt, not just "no audio"', /23|data_opt/i.test(last.reason ?? ''), last.reason);
  check('active was never claimed', !h.events.some((e) => e.status === 'active'),
    h.events.map((e) => e.status).join(','));
}

console.log('\n=== which platforms are captured by RTMS, not by a browser ===');
// ONE source of truth with the control plane: meeting-api passes its own
// `BROWSER_BOT_DISABLED_PLATFORMS` down the spawn, so the two sides cannot disagree.
{
  const UNSET: Record<string, string | undefined> = {};
  const SET = { BROWSER_BOT_DISABLED_PLATFORMS: 'zoom' };

  check('zoom is captured by RTMS only', isRtmsOnly('zoom', SET));
  check('padding and case do not defeat it', isRtmsOnly('  Zoom  ', SET));
  for (const p of ['meet', 'teams', 'jitsi', 'livekit']) {
    check(`${p} still takes the browser path`, !isRtmsOnly(p, SET));
  }
  check('an absent platform takes the browser path', !isRtmsOnly(undefined, SET) && !isRtmsOnly(null, SET));
  check('more than one platform can be listed',
    isRtmsOnly('teams', { BROWSER_BOT_DISABLED_PLATFORMS: 'zoom, teams' }));

  // The two ends of the escape hatch. A pod must never open a browser in a Zoom call BY ACCIDENT,
  // so an absent variable still protects Zoom; turning it off has to be someone's explicit act.
  check('an ABSENT variable still protects zoom — a lost env var cannot put a bot in the call',
    isRtmsOnly('zoom', UNSET));
  check('an EMPTY variable hands zoom back to the browser — reversible with no new image',
    !isRtmsOnly('zoom', { BROWSER_BOT_DISABLED_PLATFORMS: '' }));
}

console.log('\n=== a zoom spawn carrying no session refuses, it does not capture ===');
{
  const events: Array<{ status: BotStatus; reason?: string }> = [];
  let ran = 0;
  const bot = {
    inv: { connectionId: 'c1' },
    lifecycle: { emit: async (e: { status: BotStatus; reason?: string }) => { events.push(e); } },
    recording: {},
    speakerActivity: { level: () => {}, close: async () => {} },
    runSession: () => { ran++; return Promise.resolve(); },
  } as unknown as Parameters<typeof startRtmsSession>[1];

  const code = await startRtmsSession(null, bot);
  check('no session is ever opened', ran === 0);
  check('it exits 1', code === 1, String(code));
  check('a spawn with no session leaves a record the server ACCEPTS, ending failed',
    isLegalSequence(events.map((e) => e.status)) && events[events.length - 1]?.status === 'failed',
    events.map((e) => e.status).join(','));
  check('and the reason names the missing session', /session/i.test(events[events.length - 1]?.reason ?? ''),
    events[events.length - 1]?.reason);
}

console.log('\n=== what the server ACCEPTS, not merely what we emitted ===');
// `LIFECYCLE_TRANSITIONS` describes every step EXCEPT the one that was wrong: it is keyed by
// `BotStatus`, so it says nothing about a record's FIRST event, which meeting-api pins to
// `joining` alone (`LEGAL_TRANSITIONS`, `None: frozenset({BotStatus.JOINING})`). A test that
// reads only the LAST event it emitted cannot tell an accepted ending from a `409`.
{
  check('a record that opens on anything but joining is refused',
    !isLegalSequence(['failed']) && !isLegalSequence(['active']) && !isLegalSequence(['awaiting_admission']));
  check('joining opens a record', isLegalSequence(['joining']));
  check('joining → active → completed is the capture path',
    isLegalSequence(['joining', 'active', 'completed']));
  check('joining → failed is a give-up the server accepts', isLegalSequence(['joining', 'failed']));
  check('nothing follows a terminal', !isLegalSequence(['joining', 'failed', 'active']));
  check('a pod that emitted nothing is not a refusal', isLegalSequence([]));
}

console.log('\n=== the zoom path refuses an event the server would answer 409 ===');
// `index.ts` hands the BROWSER path the orchestrator's guarded sink (`:331`) and this path the
// RAW one (`:220`), so until the guard below nothing here checked that an event was one the
// server accepts — which is exactly how a `failed`-from-nothing reached production.
{
  const events: Array<{ status: BotStatus }> = [];
  const bot = {
    inv: { connectionId: 'c1' },
    lifecycle: { emit: async (e: { status: BotStatus }) => { events.push(e); } },
    recording: {},
    speakerActivity: { level: () => {}, close: async () => {} },
    // A capture that opens on `active` — the shape the machine refuses.
    runSession: (_cfg: unknown, deps: { emit: (s: string) => void }) => { deps.emit('active'); return Promise.resolve(); },
  } as unknown as Parameters<typeof startRtmsSession>[1];

  await startRtmsSession(CFG_FIXTURE, bot);
  check('an opening active never reaches the server',
    !events.some((e) => e.status === 'active'), events.map((e) => e.status).join(','));
  check('and what did reach it is a record the server ACCEPTS',
    isLegalSequence(events.map((e) => e.status)), events.map((e) => e.status).join(','));
}

console.log('\n=== every give-up STARTS at joining, or the server refuses it ===');
// The server's state machine takes `joining` as a record's only legal first event
// (`lifecycle/machine.py`: `None: frozenset({BotStatus.JOINING})`). `runRtmsSession` honours that;
// the early exits here did not, so a pod that waited out its budget reported `failed` from
// nothing and was answered `HTTP 409` five times, exited 1, and was read as a CRASH — meeting
// 2065 on 2026-12-03 was given a second ten-minute pod for a meeting nobody ever started.
// Assert the FIRST event, not the last: the last one was already `failed` while this was broken.
{
  const firstEventOf = async (bot: unknown, cfg: Parameters<typeof startRtmsSession>[0] = null) => {
    const events: Array<{ status: BotStatus }> = [];
    const b = bot as { lifecycle: { emit: (e: { status: BotStatus }) => Promise<void> } };
    b.lifecycle = { emit: async (e: { status: BotStatus }) => { events.push(e); } };
    const code = await startRtmsSession(cfg, bot as Parameters<typeof startRtmsSession>[1]);
    return {
      last: events[events.length - 1]?.status, code, events,
      statuses: () => events.map((e) => e.status).join(',') || '(nothing emitted)',
    };
  };

  const noSession = await firstEventOf({
    inv: { connectionId: 'c1' },
    recording: {},
    speakerActivity: { level: () => {}, close: async () => {} },
    runSession: () => Promise.resolve(),
  });
  check('a budget that runs out leaves a record the server ACCEPTS',
    isLegalSequence(noSession.events.map((e) => e.status)), noSession.statuses());
  check('and still ends failed', noSession.last === 'failed', noSession.statuses());
  check('and still exits 1', noSession.code === 1, String(noSession.code));

  const noSink = await firstEventOf({
    inv: { connectionId: 'c1' },
    speakerActivity: { level: () => {}, close: async () => {} },
    runSession: () => Promise.resolve(),
  }, CFG_FIXTURE);
  check('a spawn with nowhere to put the audio leaves a record the server ACCEPTS',
    isLegalSequence(noSink.events.map((e) => e.status)), noSink.statuses());
  check('and still ends failed', noSink.last === 'failed', noSink.statuses());
  check('and still exits 1', noSink.code === 1, String(noSink.code));
}

console.log('\n=== a pod spawned early WAITS for the session Zoom has not issued yet ===');
// Polling, not pub/sub: a message published before the pod subscribed is gone for good, and the
// pod is spawned minutes early precisely so it is not listening yet. A poll cannot miss.
{
  let asked = 0;
  const found = await awaitRtmsSession(
    async () => (++asked < 3 ? null : CFG_FIXTURE),
    { deadlineMs: 60_000, everyMs: 10, sleep: async () => {} },
  );
  check('it keeps asking until the session appears', asked === 3, String(asked));
  check('it returns the session it found', found?.streamId === 's', JSON.stringify(found));
}
{
  let asked = 0;
  let clock = 0;
  const found = await awaitRtmsSession(
    async () => { asked++; return null; },
    { deadlineMs: 50, everyMs: 10, now: () => (clock += 20), sleep: async () => {} },
  );
  check('a meeting nobody starts gives up', found === null);
  check('and it stops asking — it does not poll for ever', asked > 0 && asked < 10, String(asked));
}

console.log('\n=== how long it waits is the LOBBY BUDGET the spawn already carries ===');
// Not a knob of its own. `automaticLeave.waitingRoomTimeout` is what every spawn is issued
// (meeting-api `lobby_budget_ms()`, VEXA_LOBBY_BUDGET_S, 900 s) and it means exactly this: how
// long this pod may wait to be let into the meeting before giving up. Waiting for Zoom's session
// IS this pod's lobby wait. A second number would drift from it — and worse, could outlive the
// reconcile sweep's pre-active grace (budget + 60 s), which would reap the pod mid-wait.
{
  check('it takes the budget from the invocation',
    rtmsWaitMs({ automaticLeave: { waitingRoomTimeout: 123_000 } }) === 123_000,
    String(rtmsWaitMs({ automaticLeave: { waitingRoomTimeout: 123_000 } })));
  check('no budget falls back to the server\u2019s own default, not a different one',
    rtmsWaitMs({}) === 900_000, String(rtmsWaitMs({})));
  check('a nonsense budget falls back rather than giving up instantly',
    rtmsWaitMs({ automaticLeave: { waitingRoomTimeout: 0 } }) === 900_000 &&
    rtmsWaitMs({ automaticLeave: { waitingRoomTimeout: -5 } }) === 900_000);
}

console.log('\n=== the waited-for session is captured, not refused ===');
{
  const events: Array<{ status: BotStatus; reason?: string }> = [];
  let ran = 0;
  const bot = {
    inv: { connectionId: 'c1' },
    lifecycle: { emit: async (e: { status: BotStatus; reason?: string }) => { events.push(e); } },
    recording: {},
    speakerActivity: { level: () => {}, close: async () => {} },
    runSession: () => { ran++; return Promise.resolve(); },
    awaitSession: async () => CFG_FIXTURE,
  } as unknown as Parameters<typeof startRtmsSession>[1];

  const code = await startRtmsSession(null, bot);
  check('the session that arrived is run', ran === 1, String(ran));
  check('it exits 0', code === 0, String(code));
  check('it is never refused', !events.some((e) => e.status === 'failed'), JSON.stringify(events));
}

console.log('\n=== the session meeting-api leaves in redis ===');
// The three values Zoom issues; the app id and secret are already in the pod's environment. The
// field names are `RTMS_ENV_BY_SESSION_KEY`'s own, so meeting-api writes the dict it already has.
{
  const env = { ZOOM_CLIENT_ID: 'cid', ZOOM_CLIENT_SECRET: 'secret' };
  const stored = JSON.stringify({ meeting_uuid: 'u', stream_id: 's', server_url: 'wss://x' });

  check('the key is per meeting', rtmsSessionKey(42) === 'rtms_session:meeting:42');
  check('nothing stored yet is not an error', rtmsSessionFromStore(null, env) === null);
  check('a complete session is read back', rtmsSessionFromStore(stored, env)?.streamId === 's');
  check('and it carries the app credentials from the environment',
    rtmsSessionFromStore(stored, env)?.clientId === 'cid');
  check('rubbish is refused, never half-used', rtmsSessionFromStore('{not json', env) === null);
  check('a partial session is refused — the same all-or-nothing rule as the environment',
    rtmsSessionFromStore(JSON.stringify({ meeting_uuid: 'u', stream_id: 's' }), env) === null);
  check('no app credentials means no session, however complete the store',
    rtmsSessionFromStore(stored, {}) === null);
}

// ── a connected session that goes on hearing nothing ─────────────────────────────────────────────

/** Collect warnings raised while `fn` runs, then settle the microtasks it queued. */
async function warned(fn: () => void): Promise<string[]> {
  const lines: string[] = [];
  const real = console.warn;
  console.warn = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  try { fn(); await new Promise((r) => setTimeout(r, 25)); } finally { console.warn = real; }
  return lines;
}

/** Like `harness`, but the silence watchdog fires almost at once. */
function quickWatchdog() {
  const made: FakeSocket[] = [];
  const events: { status: BotStatus; reason?: string }[] = [];
  const onSigterm: (() => void)[] = [];
  const run = runRtmsSession(CONFIG, {
    connect: (url) => { const s = new FakeSocket(url); made.push(s); return s; },
    sink: { chunk: () => {}, channelChunk: () => {} },
    activity: { level: () => {}, close: async () => {} },
    emit: (status, reason) => { events.push({ status, reason }); },
    onStopSignal: (fn) => onSigterm.push(fn),
    flushEveryMs: 0,
    silentAfterMs: 5,
  });
  return { run, made, events, onSigterm };
}

console.log('\n=== connected, but no audio is arriving ===');
{
  // Both handshakes accepted, `active` emitted, then nothing. Six meetings sat exactly here on
  // 2026-12-23 for between 5 and 36 minutes. Nothing said so until the upload was already empty.
  const h = quickWatchdog();
  const lines = await warned(() => { connect(h); });
  const warn = lines.find((l) => /zoom rtms/.test(l)) ?? '';
  check('the silence is reported while the meeting is still running', warn !== '', lines.join(' | '));
  check('it says no audio has arrived', /no audio/i.test(warn), warn);
  check('it is a warning, not an ordinary line', lines.length === 1, String(lines.length));
}

console.log('\n=== audio arriving keeps the watchdog quiet ===');
{
  const h = quickWatchdog();
  const lines = await warned(() => {
    const { media } = connect(h);
    media.push(audioFrame(1000));
  });
  check('a session that is capturing says nothing', lines.length === 0, lines.join(' | '));
}

console.log('\n=== a session that ends first leaves no stray warning ===');
{
  const h = quickWatchdog();
  const lines = await warned(() => {
    const { sig } = connect(h);
    sig.push({ msg_type: 8, state: 4, reason: 6 });
  });
  check('the watchdog is cleared when the session ends', lines.length === 0, lines.join(' | '));
}

console.log('\n=== the reason that reaches the DATABASE carries the evidence ===');
{
  // The pod is gone minutes after the meeting, and its logs with it. The ONLY diagnosis that
  // outlives it is this string: `finish` wraps it as `no audio captured (...)`, emits it as the
  // failed event, and it lands in the column the failure query already reads. On 2026-12-23 it
  // said `no audio captured (stream ended: reason 6)` -- true, and not enough to act on.
  const h = quickWatchdog();
  const { sig } = connect(h);
  sig.push({ msg_type: 8, state: 4, reason: 6 });
  await h.run;
  const failed = h.events.find((e) => e.status === 'failed');
  check('the meeting still fails as before', failed !== undefined, JSON.stringify(h.events));
  check('and still says why Zoom ended it', /reason 6/.test(failed?.reason ?? ''), failed?.reason);
  check('it now also says Zoom sent no audio frames',
    /media 4\u00d71/.test(failed?.reason ?? ''), failed?.reason);
  check('and that the signalling socket was alive the whole time',
    /signalling 2\u00d71/.test(failed?.reason ?? ''), failed?.reason);
}

console.log('\n=== a repeated handshake does not arm a second watchdog ===');
{
  // Nothing in `rtms-client.ts` stops Zoom sending DATA_HANDSHAKE_RES twice, and `onReady` fires
  // once per accept. Arming outside the once-only guard would leave the first timer orphaned:
  // `silence` points at the newest, so ending the session clears only one of them.
  const h = quickWatchdog();
  const lines = await warned(() => {
    const { media } = connect(h);
    media.push({ msg_type: 4, status_code: 0 });     // Zoom says ready a second time
  });
  check('still exactly one warning, not one per handshake', lines.length === 1, String(lines.length));
}

if (failed) { console.error(`\n❌ rtms-session: ${failed} check(s) FAILED.`); process.exit(1); }
console.log('\n✅ rtms-session: joining precedes active, SIGTERM finishes the recording, and every ending reaches a terminal event.');
