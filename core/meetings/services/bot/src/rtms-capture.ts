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

//: Zoom RTMS audio: 16 kHz, mono, signed 16-bit little-endian (§5.3). Getting these wrong does
//: not fail an upload — it makes the recording play slow or fast, which is far harder to notice
//: than a refusal.
const SAMPLE_RATE = 16_000;
const CHANNELS = 1;
const BITS = 16;
const WAV_HEADER_BYTES = 44;

/**
 * One chunk of PCM as a SELF-CONTAINED WAV file.
 *
 * recording.v1 requires it: "WAV chunks: each self-contained with a RIFF header (server strips
 * headers from 1+ when concatenating)". meeting-api's `recording_codec.py` reads 'RIFF' at 0,
 * 'WAVE' at 8 and 'data' at EXACTLY offset 36, and refuses the whole recording otherwise — so
 * this is the canonical 44-byte form with no extra chunks, not merely a valid WAV.
 *
 * Every chunk, not just the first: the server strips a header from each one in turn, and a later
 * chunk without one would have 44 bytes of its own audio eaten instead.
 */
function wav(pcm: Uint8Array): Buffer {
  const byteRate = (SAMPLE_RATE * CHANNELS * BITS) / 8;
  const out = Buffer.alloc(WAV_HEADER_BYTES + pcm.length);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + pcm.length, 4);      // RIFF size = header(36) + data
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);                  // fmt body is 16 bytes (PCM)
  out.writeUInt16LE(1, 20);                   // 1 = PCM, uncompressed
  out.writeUInt16LE(CHANNELS, 22);
  out.writeUInt32LE(SAMPLE_RATE, 24);
  out.writeUInt32LE(byteRate, 28);
  out.writeUInt16LE((CHANNELS * BITS) / 8, 32);  // block align
  out.writeUInt16LE(BITS, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(pcm.length, 40);
  Buffer.from(pcm).copy(out, WAV_HEADER_BYTES);
  return out;
}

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
      deps.sink.channelChunk(ch, seq, isFinal, 'wav', wav(bytes),
        stat ? channelIdentity({ ...stat, name: roster.nameFor(userId) ?? stat.name }, roster.all().find((p) => p.userId === userId)?.participantId ?? null) : undefined);
    }
    const master = mix.master();
    if (master.length > masterSent || isFinal) {
      const bytes = master.subarray(masterSent);
      masterSent = master.length;
      deps.sink.chunk(MASTER_KEY, masterSeq++, isFinal, 'wav', wav(bytes));
    }
  };

  return {
    start: () => deps.lifecycle.emit('active'),

    onAudio(userId, name, ts, pcm) {
      if (finished) return;              // a packet in flight when we stopped is not a new recording
      packets++;
      roster.heard(userId, name);
      // The mix follows the channel: same audio, same place. Its own reading of the timestamp
      // would drift from the channel's, and mixing a packet the channel refused would sum a
      // speaker onto himself.
      const placedAt = streams.packet(userId, name, ts, pcm);
      if (placedAt !== null) mix.packet(placedAt, pcm);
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
      // The only place these numbers are ever seen. A channel quietly losing packets or being
      // padded with silence sounds wrong long before anything fails.
      for (const st of streams.stats()) {
        console.log(`[bot] zoom rtms: ${st.name} ch${numbering.numberFor(st.userId)} — ${st.durationMs} ms written, `
          + `${st.gapsMs.length} gaps restored, ${st.dropped} stale packets dropped`);
      }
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
