/**
 * One live Zoom RTMS session: read the config, run the sockets, finish cleanly.
 *
 * This is the only file the browser path's composition root calls into, so the branch in
 * `index.ts` stays two lines — which matters: `index.ts` is shared with every platform and with
 * upstream, whose own RTMS lane (issue #706) would land in the same file.
 */
import { assertLegalTransition, type BotStatus, type LifecycleEvent } from './contracts.js';
import type { LifecycleSink } from './ports.js';
import { redisSessionStoreFrom } from './adapters/rtms-session-store.js';
import { createRtmsCapture, type RtmsActivity, type RtmsLifecycle, type RtmsSink } from './rtms-capture.js';
import { createRtmsClient, type RtmsSocket } from './rtms-client.js';
import { uploadSpeakerActivity } from './signal-upload.js';

export interface RtmsConfig {
  meetingUuid: string;
  streamId: string;
  serverUrl: string;
  clientId: string;
  clientSecret: string;
}

/**
 * The session Zoom's webhook described, as meeting-api passed it down the spawn's environment.
 *
 * All five or nothing: a half-configured session would dial Zoom and fail an unreadable way, and
 * absence is the normal case — every non-RTMS bot has none of these.
 */
export function rtmsConfigFromEnv(env: Record<string, string | undefined>): RtmsConfig | null {
  const v = (k: string): string => (env[k] ?? '').trim();
  const cfg: RtmsConfig = {
    meetingUuid: v('ZOOM_RTMS_MEETING_UUID'),
    streamId: v('ZOOM_RTMS_STREAM_ID'),
    serverUrl: v('ZOOM_RTMS_SERVER_URL'),
    clientId: v('ZOOM_CLIENT_ID'),
    clientSecret: v('ZOOM_CLIENT_SECRET'),
  };
  return Object.values(cfg).every((x) => x.length > 0) ? cfg : null;
}

/**
 * Platforms this deployment captures server-side, through RTMS, instead of with a browser in the
 * room — `BROWSER_BOT_DISABLED_PLATFORMS`, the control plane's own value, passed down the spawn.
 *
 * ONE source of truth: meeting-api decides which platforms these are, and the pod is told rather
 * than guessing, so the two ends cannot drift apart.
 *
 * ABSENT means `zoom`. A pod that lost the variable must never open a browser in a Zoom call by
 * accident. PRESENT AND EMPTY hands Zoom back to the browser path — the deliberate way back, with
 * no new image, which is the whole point of the value being configuration.
 */
const RTMS_ONLY_WHEN_UNSET = 'zoom';

export function isRtmsOnly(
  platform: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.BROWSER_BOT_DISABLED_PLATFORMS ?? RTMS_ONLY_WHEN_UNSET;
  const listed = raw.split(',').map((p) => p.trim().toLowerCase()).filter((p) => p !== '');
  const name = (platform ?? '').trim().toLowerCase();
  return name !== '' && listed.includes(name);
}

/** Where meeting-api leaves the session for a pod that started before the meeting. */
export function rtmsSessionKey(meetingId: string | number): string {
  return `rtms_session:meeting:${meetingId}`;
}

/**
 * The stored session, merged with the app credentials the pod already has in its environment.
 *
 * Only the three values Zoom issues are stored; the client id and secret ride the spawn as before.
 * Validation is `rtmsConfigFromEnv`'s, deliberately — one all-or-nothing rule for both doors, so a
 * half-written store cannot produce a session the environment would have refused.
 */
export function rtmsSessionFromStore(
  raw: string | null | undefined,
  env: Record<string, string | undefined>,
): RtmsConfig | null {
  if (!raw) return null;
  let stored: Record<string, unknown>;
  try {
    stored = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;                       // a torn or truncated write is absence, never a half session
  }
  const str = (k: string): string => (typeof stored[k] === 'string' ? (stored[k] as string) : '');
  return rtmsConfigFromEnv({
    ...env,
    ZOOM_RTMS_MEETING_UUID: str('meeting_uuid'),
    ZOOM_RTMS_STREAM_ID: str('stream_id'),
    ZOOM_RTMS_SERVER_URL: str('server_url'),
  });
}

/**
 * Wait for the session Zoom has not issued yet.
 *
 * A POLL, not a subscription. The pod is started minutes before the meeting so that it is already
 * running when Zoom rings — which is exactly why a message published at that instant can arrive
 * before the pod is listening, and redis pub/sub keeps nothing for a late subscriber. Asking
 * cannot miss what has already happened.
 */
export async function awaitRtmsSession(
  fetchSession: () => Promise<RtmsConfig | null>,
  opts: { deadlineMs: number; everyMs: number; now?: () => number; sleep?: (ms: number) => Promise<void> },
): Promise<RtmsConfig | null> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const giveUpAt = now() + opts.deadlineMs;
  for (;;) {
    const found = await fetchSession();
    if (found) return found;
    if (now() >= giveUpAt) return null;
    await sleep(opts.everyMs);
  }
}

export interface RtmsSessionDeps {
  connect(url: string): RtmsSocket;
  sink: RtmsSink;
  activity: RtmsActivity;
  emit: RtmsLifecycle['emit'] & ((status: 'joining' | 'active' | 'completed' | 'failed', reason?: string) => void);
  /** Register the graceful-stop handler (SIGTERM in production). */
  onStopSignal(handler: () => void): void;
  /** Upload cadence. 0 disables the timer — tests drive flushes themselves. */
  flushEveryMs?: number;
  /** How long a connected session may hear nothing before it says so. 0 disables the warning. */
  silentAfterMs?: number;
}

/**
 * How long a CONNECTED session may hear nothing before it complains, in milliseconds.
 *
 * Both handshakes accepted and `active` emitted mean only that Zoom let us in. On 2026-12-23 six
 * meetings sat in exactly that state for 5 to 36 minutes, uploaded a 44-byte WAV and reported a
 * `join_failure` for a session that had joined perfectly well. This warning is the first moment
 * anyone could know while the meeting is still running.
 *
 * Log only, on purpose. A meeting where nobody speaks for three minutes may trip it, and a false
 * warning costs nothing — whereas ending a real session on this guess would lose the recording.
 */
const SILENT_AFTER_MS = 180_000;

/** Resolves when the session has reached its terminal lifecycle event. */
export function runRtmsSession(cfg: RtmsConfig, deps: RtmsSessionDeps): Promise<void> {
  // `joining` FIRST: the FSM's only legal first edge is None → JOINING
  // (`lifecycle/machine.py:115`). RTMS has no lobby, so `active` follows as soon as Zoom accepts
  // the media handshake — which is legal (`:118-120`).
  deps.emit('joining');

  const capture = createRtmsCapture({ sink: deps.sink, activity: deps.activity, lifecycle: { emit: deps.emit } });
  let started = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  let heard = false;
  let silence: ReturnType<typeof setTimeout> | null = null;

  return new Promise<void>((resolve) => {
    const client = createRtmsClient({
      ...cfg,
      connect: deps.connect,
      onJoined: (ps) => capture.onJoined(ps),
      // Being admitted is not the same as somebody speaking: a meeting where nobody talks for a
      // minute is still a meeting we are in, so `active` rides the handshake, not the first packet.
      // Inside the once-only guard: Zoom may accept the data handshake more than once, and a second
      // timer would orphan the first -- `silence` holds the newest, so `onEnd` clears only that one.
      onReady: () => {
        if (started) return;
        started = true;
        capture.start();
        const after = deps.silentAfterMs ?? SILENT_AFTER_MS;
        if (after > 0) {
          silence = setTimeout(() => {
            if (heard) return;
            console.warn(`[bot] zoom rtms: NO AUDIO ${Math.round(after / 1000)}s after both handshakes `
              + 'were accepted. Zoom let us in and is sending nothing; this meeting will upload an '
              + 'empty recording unless audio starts. Check the end-of-session message tally.');
          }, after);
          silence.unref?.();
        }
      },
      onAudio: (userId, name, ts, pcm) => { heard = true; capture.onAudio(userId, name, ts, pcm); },
      onEnd: (reason) => {
        if (timer) clearInterval(timer);
        if (silence) clearTimeout(silence);
        // A session that never reached audio has nothing to finalise, but still owes a terminal
        // event — `finish` reports `failed` when no packet ever arrived, naming this reason.
        void capture.finish(reason).then(resolve, () => resolve());
      },
    });

    deps.onStopSignal(() => client.stop('SIGTERM'));
    client.start();

    // Flush on a cadence so finished chunks stay durable against a SIGKILL (V2/#412).
    const every = deps.flushEveryMs ?? 15_000;
    if (every > 0) {
      timer = setInterval(() => capture.flush(), every);
      timer.unref?.();
    }
  });
}

/**
 * The adapter the composition root calls: the bot's real objects in, an exit code out.
 *
 * It exists so `index.ts` stays two lines. That file is shared with every platform AND with
 * upstream, whose own RTMS lane (issue #706) would land in it — so the smaller our footprint
 * there, the cheaper every future port.
 */
const POLL_EVERY_MS = 2_000;
//: meeting-api's own `DEFAULT_LOBBY_BUDGET_S`, for a spawn that carries no budget at all. The two
//: defaults must stay equal: a pod that outwaits the reconcile sweep's pre-active grace (budget +
//: 60 s) is reaped mid-wait and reported as a death it did not have.
const LOBBY_BUDGET_FALLBACK_MS = 900_000;

/**
 * How long this pod may wait for Zoom to ring: the LOBBY BUDGET the spawn already carries.
 *
 * Not a setting of its own. `automaticLeave.waitingRoomTimeout` means "how long you may wait to be
 * let into the meeting before giving up", issued to every spawn alike from `VEXA_LOBBY_BUDGET_S`.
 * Waiting for the session Zoom issues when the host starts IS this pod's lobby wait, so it is the
 * same number — and a second one could drift past the watchdog that is derived from this one.
 */
export function rtmsWaitMs(inv: { automaticLeave?: { waitingRoomTimeout?: number } }): number {
  const budget = inv.automaticLeave?.waitingRoomTimeout;
  return typeof budget === 'number' && budget > 0 ? budget : LOBBY_BUDGET_FALLBACK_MS;
}

/** Production wiring of the wait: poll the store until the session appears or the pod gives up. */
async function waitForStoredSession(
  inv: { redisUrl?: string; automaticLeave?: { waitingRoomTimeout?: number } },
  meetingId: string | number | undefined,
  env: Record<string, string | undefined>,
): Promise<RtmsConfig | null> {
  if (!inv.redisUrl || meetingId === undefined) return null;
  const deadlineMs = rtmsWaitMs(inv);
  const store = redisSessionStoreFrom(inv.redisUrl);
  const key = rtmsSessionKey(meetingId);
  console.log(`[bot] zoom rtms: no session in this spawn; waiting up to ${deadlineMs / 1000}s for ${key}`);
  try {
    return await awaitRtmsSession(
      async () => rtmsSessionFromStore(await store.get(key), env),
      { deadlineMs, everyMs: POLL_EVERY_MS },
    );
  } finally {
    await store.quit();
  }
}

export async function startRtmsSession(
  cfg: RtmsConfig | null,
  bot: {
    inv: { connectionId?: string; recordingUploadUrl?: string; redisUrl?: string;
           automaticLeave?: { waitingRoomTimeout?: number } };
    //: The acts/session channel id (`meetingChannelId(inv)`), so a pod that started
    //: before its meeting knows which stored session is its own.
    meetingId?: string | number;
    lifecycle: LifecycleSink;
    recording?: RtmsSink;
    //: The writer, not just the sink: `uploadSpeakerActivity` reads its `path`.
    speakerActivity: RtmsActivity & { path?: string };
    //: Test seams, mirroring `uploadSpeakerActivity`'s own `opts.upload`. Production uses neither.
    uploadActivity?: (writer: unknown, opts: { inv: unknown }) => Promise<unknown>;
    runSession?: typeof runRtmsSession;
    //: How a pod started before the meeting gets the session Zoom issues later.
    awaitSession?: () => Promise<RtmsConfig | null>;
  },
): Promise<number> {
  const connectionId = bot.inv.connectionId ?? '';
  let exitCode = 0;
  // `index.ts` hands the browser path the orchestrator's guarded sink (`:331`) and this path the
  // RAW one (`:220`), so this is the only thing standing between a Zoom pod and an event the
  // server answers `409`. Logged, never thrown: an illegal event is OUR bug, and losing a
  // recorded meeting to it would be the worse of the two outcomes.
  let sent: BotStatus | undefined;
  const emit = async (e: LifecycleEvent): Promise<void> => {
    assertLegalTransition(sent, e.status);
    sent = e.status;
    await bot.lifecycle.emit(e);
  };
  // `joining` FIRST, even to give up: the server's machine takes it as a record's ONLY legal
  // first event (`lifecycle/machine.py`, `None: frozenset({BotStatus.JOINING})`). Reporting
  // `failed` from nothing is answered `409`, so the pod exits 1 with its ending unrecorded, the
  // runtime reads a crash, and a replacement pod is spawned to wait out another whole budget.
  const refuse = async (reason: string): Promise<number> => {
    await emit({ connection_id: connectionId, status: 'joining' });
    await emit({
      connection_id: connectionId, status: 'failed', failure_stage: 'requested',
      completion_reason: 'validation_error', reason, exit_code: 1,
    });
    return 1;
  };
  const session = cfg ?? (bot.awaitSession
    ? await bot.awaitSession()
    : await waitForStoredSession(bot.inv, bot.meetingId, process.env));
  if (!session) {
    // The session never came: the meeting was never started, or Zoom never rang. END here, never
    // fall back to the browser path — Zoom streams this meeting to us already, and a browser bot
    // in the room would be a second recording Zoom refuses anyway.
    return refuse('no Zoom RTMS session for this spawn');
  }
  if (!bot.recording) {
    // Without a recording sink there is nowhere to put the audio, and a capture that runs with
    // nowhere to put it is the silent-success shape this whole design avoids.
    return refuse('RTMS requires recordingEnabled');
  }
  const sink = bot.recording;

  const run = bot.runSession ?? runRtmsSession;
  try {
    await run(session, {
    connect: (url) => new WebSocket(url) as unknown as RtmsSocket,
    sink,
    activity: bot.speakerActivity,
    emit: (status, reason) => {
      // `completion_reason` is a sealed enum with no RTMS-shaped member; `join_failure` is the
      // least-wrong for a capture that never delivered, and `reason` carries the detail.
      const e: LifecycleEvent = { connection_id: connectionId, status };
      if (status === 'completed') Object.assign(e, { completion_reason: 'stopped', reason, exit_code: 0 });
      if (status === 'failed') {
        exitCode = 1;
        Object.assign(e, { completion_reason: 'join_failure', failure_stage: 'active', reason, exit_code: 1 });
      }
      void emit(e).catch((err) => console.error(`[bot] lifecycle.v1 not sent: ${String(err)}`));
    },
    onStopSignal: (handler) => {
      process.once('SIGTERM', handler);
      process.once('SIGINT', handler);
    },
    });
  } finally {
    // WHO SPOKE WHEN. Without this file the worker's per-channel pass has names (from
    // `channels/index.json`) but no timing to attach them to, so it falls back to the mixed
    // recording and WhisperX's own diarisation — and the transcript says SPEAKER_00. Measured
    // 2026-12-03 on the first complete RTMS meeting: `speaker_activity_frames.json` arrived as
    // 2 bytes, `[]`, while the pod's own file held 400+ named frames.
    //
    // In a `finally` because a capture that died halfway still recorded who was speaking up to
    // that point, and that is exactly the meeting someone will be trying to understand.
    //
    // Never throws: the recording and the transcript are already safe by here. Losing the NAMES
    // is bad; turning that into a failed meeting would be worse.
    const upload = bot.uploadActivity ?? uploadSpeakerActivity;
    await Promise.resolve(upload(bot.speakerActivity as never, { inv: bot.inv as never }))
      .catch(() => { /* best-effort, by design */ });
  }
  return exitCode;
}
