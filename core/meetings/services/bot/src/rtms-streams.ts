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
  /** False when the packet rewound the clock and was dropped, so the mix can drop it too. */
  packet(userId: number, name: string, ts: number, pcm: Buffer): boolean;
  stats(): StreamStat[];
} {
  const streams = new Map<number, Stream>();

  const packet = (userId: number, name: string, ts: number, pcm: Buffer): boolean => {
    let s = streams.get(userId);
    if (!s) {
      s = { userId, name, firstTs: ts, durationMs: 0, gapsMs: [], dropped: 0, nextTs: ts };
      streams.set(userId, s);
    }

    const gapMs = ts - s.nextTs;
    if (gapMs < 0) {
      // This moment is already written. Rewinding would overwrite real audio with a stale copy.
      s.dropped++;
      return false;
    }
    if (gapMs > 0) {
      s.gapsMs.push(gapMs);
      write(userId, Buffer.alloc(gapMs * BYTES_PER_MS));
      s.durationMs += gapMs;
    }

    write(userId, pcm);
    s.durationMs += pcm.length / BYTES_PER_MS;
    s.nextTs = ts + pcm.length / BYTES_PER_MS;
    return true;
  };

  const stats = (): StreamStat[] =>
    [...streams.values()].map(({ nextTs: _nextTs, ...rest }) => ({ ...rest, gapsMs: [...rest.gapsMs] }));

  return { packet, stats };
}
