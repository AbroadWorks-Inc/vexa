/**
 * Per-speaker PCM assembly for Zoom RTMS.
 *
 * Zoom sends one stream per speaker and a muted speaker sends NOTHING — measured 2026-11-30, gaps
 * of 193.7 s and 116.2 s with zero packets. Each stream's own silence has to be put back, or every
 * word after a mute sits at the wrong moment on that channel.
 *
 * A stream's silence is restored INSIDE the stream only. The distance between two speakers'
 * first packets is an offset, not a gap: the exporter aligns channels with `offset_s`, computed
 * from each one's `firstTs` (`exporter/job.py:423`).
 */

/** 16 kHz · mono · s16le — what the handshake asks for (`sample_rate: 1`). 1 ms = 32 bytes. */
export const BYTES_PER_MS = 32;

/**
 * How far a stamp may wander before it means a gap.
 *
 * Zoom stamps each packet in whole milliseconds, and those stamps wobble either side of the true
 * cadence — measured on a real meeting, never by more than 4 ms, and the wobble cancels out over
 * the call. A mute lasts seconds. Anything in between is the clock moving, not the audio: the
 * packets are contiguous and are written that way. Acting on the wobble instead punches a hole
 * into the voice tens of times a second and discards the packets that wobble backwards.
 */
const GAP_MS = 100;

export interface StreamStat {
  userId: number;
  name: string;
  /** The first packet's timestamp: this channel's `recorder_start_epoch_ms`. */
  firstTs: number;
  /** Audio written, in ms — silence included, trailing silence not. */
  durationMs: number;
  /** Each restored silence, for evidence that a mute was a mute. */
  gapsMs: number[];
  /** Packets that would have rewound the clock. */
  dropped: number;
}

interface Stream extends StreamStat {
  /** The timestamp the next sample belongs at. */
  nextTs: number;
}

export function createStreamSet(write: (userId: number, chunk: Buffer) => void): {
  /**
   * Where this audio landed, as a Zoom timestamp, so the mix can place it exactly where the
   * channel did. Null when the packet was a stale replay and was dropped.
   */
  packet(userId: number, name: string, ts: number, pcm: Buffer): number | null;
  stats(): StreamStat[];
} {
  const streams = new Map<number, Stream>();

  const packet = (userId: number, name: string, ts: number, pcm: Buffer): number | null => {
    let s = streams.get(userId);
    if (!s) {
      s = { userId, name, firstTs: ts, durationMs: 0, gapsMs: [], dropped: 0, nextTs: ts };
      streams.set(userId, s);
    }

    const gapMs = ts - s.nextTs;
    if (gapMs <= -GAP_MS) {
      // Far behind what is already written: a stale copy of a moment we have, not a wobbling clock.
      s.dropped++;
      return null;
    }
    if (gapMs >= GAP_MS) {
      s.gapsMs.push(gapMs);
      write(userId, Buffer.alloc(gapMs * BYTES_PER_MS));
      s.durationMs += gapMs;
    }

    const placedAt = s.firstTs + s.durationMs;
    write(userId, pcm);
    s.durationMs += pcm.length / BYTES_PER_MS;
    s.nextTs = ts + pcm.length / BYTES_PER_MS;
    return placedAt;
  };

  const stats = (): StreamStat[] =>
    [...streams.values()].map(({ nextTs: _nextTs, ...rest }) => ({ ...rest, gapsMs: [...rest.gapsMs] }));

  return { packet, stats };
}
