/**
 * The small pieces between captured PCM and what the exporter reads.
 *
 * The speaker-activity FILE is the bot's own `speaker-activity.ts` writer, reused as-is — its
 * header, ceiling and never-throw discipline are already proven. Only three things are owed here.
 */
import type { StreamStat } from './rtms-streams.js';

/**
 * NOT `"zoom"` — that is the browser bot. In talke's `per_channel.py` the `kind` decides where a
 * speaker's name comes from, so one value per capture path keeps the two from being confused.
 */
export const CHANNEL_KIND = 'zoom_rtms';

/** One `channels/index.json` row's identity, as `recordings/jsonb.py` keeps it. */
export interface ChannelIdentity {
  channel_kind: string;
  /** This channel's first packet. Must be an int: `exporter/job.py:406` raises otherwise. */
  recorder_start_epoch_ms: number;
  display_name: string;
  participant_id?: string;
}

/** `ch<N>` media types, numbered in the order speakers were first heard. */
export function createChannelNumbering(): { numberFor(userId: number): number } {
  const n = new Map<number, number>();
  return {
    numberFor(userId: number): number {
      let v = n.get(userId);
      if (v === undefined) {
        v = n.size;
        n.set(userId, v);
      }
      return v;
    },
  };
}

export function channelIdentity(stat: StreamStat, participantId: string | null): ChannelIdentity {
  return {
    channel_kind: CHANNEL_KIND,
    recorder_start_epoch_ms: stat.firstTs,
    display_name: stat.name,
    ...(participantId !== null ? { participant_id: participantId } : {}),
  };
}

/**
 * Loudness of int16 PCM, on the same 0..1 scale as the bot's `rmsOf` (which takes Float32), so the
 * speaker-activity file reads identically whichever capture path wrote it.
 */
export function rmsOfInt16(pcm: Buffer): number {
  const n = pcm.length >> 1;
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const s = pcm.readInt16LE(i * 2) / 32768;
    sum += s * s;
  }
  return Math.sqrt(sum / n);
}
