/**
 * The RTMS capture: packets in, uploads and lifecycle out.
 *
 * It owns nothing it can borrow. The chunk uploader is the bot's `BotRecordingSink`, the activity
 * file is the bot's `SpeakerActivityWriter`, and the lifecycle is the bot's own sink — all three
 * reused as they are. What is left is the bookkeeping between them:
 *
 *   • per-speaker PCM with its silence restored, plus the summed master (`rtms-streams`, `rtms-mix`);
 *   • **chunks uploaded as they are produced**, because a kill used to lose the whole recording;
 *   • **a terminal event that always fires**, because the exporter only exports a meeting that
 *     reached `completed` — audio with no terminal event is never transcribed;
 *   • **an empty capture reported as FAILED**, because a meeting that recorded nothing did not
 *     succeed, however cleanly it ran.
 */
import { createChannelNumbering, channelIdentity, rmsOfInt16, type ChannelIdentity } from './rtms-channels.js';
import { createMix } from './rtms-mix.js';
import { createRoster } from './rtms-roster.js';
import { BYTES_PER_MS, createStreamSet, type StreamStat } from './rtms-streams.js';

/** The slice of `BotRecordingSink` used here. */
export interface RtmsSink {
  chunk(key: string, seq: number, isFinal: boolean, format: 'wav', bytes: Uint8Array): void;
  channelChunk(channel: number, seq: number, isFinal: boolean, format: 'wav', bytes: Uint8Array, identity?: ChannelIdentity): void;
}
/** The slice of `SpeakerActivityWriter` used here. */
export interface RtmsActivity {
  level(ch: number | undefined, rms: number, durMs: number, ts: number, name?: string, src?: 'channel'): void;
  close(): Promise<void>;
}
export interface RtmsLifecycle {
  emit(status: 'active' | 'completed' | 'failed', reason?: string): void;
}

const MASTER_KEY = 'audio';

export function createRtmsCapture(deps: { sink: RtmsSink; activity: RtmsActivity; lifecycle: RtmsLifecycle }): {
  start(): void;
  onAudio(userId: number, name: string, ts: number, pcm: Buffer): void;
  onJoined(participants: Parameters<ReturnType<typeof createRoster>['joined']>[0]): void;
  flush(): void;
  finish(reason: string): Promise<void>;
} {
  const roster = createRoster();
  const numbering = createChannelNumbering();
  const mix = createMix();
  /** Bytes written per channel but not yet uploaded. */
  const pending = new Map<number, Buffer[]>();
  const seqs = new Map<number, number>();
  let masterSent = 0;      // bytes of the master already uploaded
  let masterSeq = 0;
  let packets = 0;
  let finished = false;

  const streams = createStreamSet((userId, chunk) => {
    const b = pending.get(userId) ?? [];
    b.push(chunk);
    pending.set(userId, b);
  });

  const statFor = (userId: number): StreamStat | undefined =>
    streams.stats().find((s) => s.userId === userId);

  /** Upload every lane's new bytes. `isFinal` marks the last chunk of each. */
  const send = (isFinal: boolean): void => {
    for (const [userId, chunks] of pending) {
      const bytes = Buffer.concat(chunks);
      if (bytes.length === 0 && !isFinal) continue;
      pending.set(userId, []);
      const ch = numbering.numberFor(userId);
      const stat = statFor(userId);
      const seq = seqs.get(userId) ?? 0;
      seqs.set(userId, seq + 1);
      deps.sink.channelChunk(ch, seq, isFinal, 'wav', bytes,
        stat ? channelIdentity({ ...stat, name: roster.nameFor(userId) ?? stat.name }, roster.all().find((p) => p.userId === userId)?.participantId ?? null) : undefined);
    }
    const master = mix.master();
    if (master.length > masterSent || isFinal) {
      const bytes = master.subarray(masterSent);
      masterSent = master.length;
      deps.sink.chunk(MASTER_KEY, masterSeq++, isFinal, 'wav', bytes);
    }
  };

  return {
    start: () => deps.lifecycle.emit('active'),

    onAudio(userId, name, ts, pcm) {
      if (finished) return;              // a packet in flight when we stopped is not a new recording
      packets++;
      roster.heard(userId, name);
      streams.packet(userId, name, ts, pcm);
      mix.packet(ts, pcm);
      deps.activity.level(numbering.numberFor(userId), rmsOfInt16(pcm), pcm.length / BYTES_PER_MS, ts,
        roster.nameFor(userId) ?? name, 'channel');
    },

    onJoined: (participants) => roster.joined(participants),

    flush() {
      if (finished) return;
      send(false);
    },

    async finish(reason) {
      if (finished) return;              // SIGTERM and a socket close can both arrive
      finished = true;
      let failure: string | null = packets === 0 ? `no audio captured (${reason})` : null;
      try {
        send(true);
      } catch (e) {
        failure = `upload failed: ${String((e as Error).message ?? e)}`;
      }
      // The activity file is the exporter's only source of speaker names, so it closes before we
      // claim the meeting is done — but a writer fault must not cost us the terminal event.
      try {
        await deps.activity.close();
      } catch (e) {
        failure ??= `speaker-activity close failed: ${String((e as Error).message ?? e)}`;
      }
      if (failure) deps.lifecycle.emit('failed', failure);
      else deps.lifecycle.emit('completed', reason);
    },
  };
}
