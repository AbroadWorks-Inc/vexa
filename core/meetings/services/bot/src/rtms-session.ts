/**
 * One live Zoom RTMS session: read the config, run the sockets, finish cleanly.
 *
 * This is the only file the browser path's composition root calls into, so the branch in
 * `index.ts` stays two lines — which matters: `index.ts` is shared with every platform and with
 * upstream, whose own RTMS lane (issue #706) would land in the same file.
 */
import type { LifecycleEvent } from './contracts.js';
import type { LifecycleSink } from './ports.js';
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

export interface RtmsSessionDeps {
  connect(url: string): RtmsSocket;
  sink: RtmsSink;
  activity: RtmsActivity;
  emit: RtmsLifecycle['emit'] & ((status: 'joining' | 'active' | 'completed' | 'failed', reason?: string) => void);
  /** Register the graceful-stop handler (SIGTERM in production). */
  onStopSignal(handler: () => void): void;
  /** Upload cadence. 0 disables the timer — tests drive flushes themselves. */
  flushEveryMs?: number;
}

/** Resolves when the session has reached its terminal lifecycle event. */
export function runRtmsSession(cfg: RtmsConfig, deps: RtmsSessionDeps): Promise<void> {
  // `joining` FIRST: the FSM's only legal first edge is None → JOINING
  // (`lifecycle/machine.py:115`). RTMS has no lobby, so `active` follows as soon as Zoom accepts
  // the media handshake — which is legal (`:118-120`).
  deps.emit('joining');

  const capture = createRtmsCapture({ sink: deps.sink, activity: deps.activity, lifecycle: { emit: deps.emit } });
  let started = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  return new Promise<void>((resolve) => {
    const client = createRtmsClient({
      ...cfg,
      connect: deps.connect,
      onJoined: (ps) => capture.onJoined(ps),
      // Being admitted is not the same as somebody speaking: a meeting where nobody talks for a
      // minute is still a meeting we are in, so `active` rides the handshake, not the first packet.
      onReady: () => { if (!started) { started = true; capture.start(); } },
      onAudio: (userId, name, ts, pcm) => capture.onAudio(userId, name, ts, pcm),
      onEnd: (reason) => {
        if (timer) clearInterval(timer);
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
export async function startRtmsSession(
  cfg: RtmsConfig,
  bot: {
    inv: { connectionId?: string; recordingUploadUrl?: string };
    lifecycle: LifecycleSink;
    recording?: RtmsSink;
    //: The writer, not just the sink: `uploadSpeakerActivity` reads its `path`.
    speakerActivity: RtmsActivity & { path?: string };
    //: Test seams, mirroring `uploadSpeakerActivity`'s own `opts.upload`. Production uses neither.
    uploadActivity?: (writer: unknown, opts: { inv: unknown }) => Promise<unknown>;
    runSession?: typeof runRtmsSession;
  },
): Promise<number> {
  const connectionId = bot.inv.connectionId ?? '';
  let exitCode = 0;
  if (!bot.recording) {
    // Without a recording sink there is nowhere to put the audio, and a capture that runs with
    // nowhere to put it is the silent-success shape this whole design avoids.
    await bot.lifecycle.emit({
      connection_id: connectionId, status: 'failed', failure_stage: 'requested',
      completion_reason: 'validation_error', reason: 'RTMS requires recordingEnabled', exit_code: 1,
    });
    return 1;
  }
  const sink = bot.recording;

  const run = bot.runSession ?? runRtmsSession;
  try {
    await run(cfg, {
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
      void bot.lifecycle.emit(e);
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
