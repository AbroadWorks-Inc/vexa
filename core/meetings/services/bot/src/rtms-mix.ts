/**
 * The session master — every speaker summed onto one timeline.
 *
 * `data_opt: 2` gives per-participant audio only, so the mixed track is ours to build. The exporter
 * copies the session master and transcodes it into `audio.wav` (`job.py:289-301`), and a meeting
 * folder without `audio.wav` fails the worker.
 *
 * shortcut: the whole mix is held in memory until the meeting ends — ~115 MB per hour at 16 kHz
 * mono s16le, so ~345 MB for a 3-hour meeting inside the bot's 2560 MiB. Upgrade to a windowed
 * flush (drop everything older than the newest timestamp minus a couple of seconds) if meetings
 * beyond ~4 hours become normal or the pod's memory is cut.
 */
import { BYTES_PER_MS } from './rtms-streams.js';

const GROW_MS = 60_000;

export function createMix(): {
  packet(ts: number, pcm: Buffer): void;
  master(): Buffer;
  readonly originTs: number | null;
} {
  let origin: number | null = null;
  let buf = Buffer.alloc(0);
  let usedBytes = 0;

  const packet = (ts: number, pcm: Buffer): void => {
    if (origin === null) origin = ts;
    const at = (ts - origin) * BYTES_PER_MS;
    const end = at + pcm.length;
    if (end > buf.length) {
      const grown = Buffer.alloc(Math.max(end, buf.length + GROW_MS * BYTES_PER_MS));
      buf.copy(grown);
      buf = grown;
    }
    // Sum, clamped. Two loud int16 samples overflow, and `writeInt16LE` THROWS ERR_OUT_OF_RANGE
    // rather than wrapping — so without the clamp the capture dies on the first loud overlap,
    // which is the moment two people talk over each other. Clamping is what keeps it recording.
    for (let i = 0; i < pcm.length; i += 2) {
      const sum = buf.readInt16LE(at + i) + pcm.readInt16LE(i);
      buf.writeInt16LE(sum > 32767 ? 32767 : sum < -32768 ? -32768 : sum, at + i);
    }
    if (end > usedBytes) usedBytes = end;
  };

  return {
    packet,
    master: () => buf.subarray(0, usedBytes),
    get originTs() { return origin; },
  };
}
