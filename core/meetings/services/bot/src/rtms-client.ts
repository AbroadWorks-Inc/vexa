/**
 * The Zoom RTMS conversation: two WebSockets, one handshake each, then audio.
 *
 * Signalling (`msg_type 1` → `2`) hands back the media endpoint; the media socket handshakes
 * (`3` → `4`) asking for **`data_opt: 2`** — per-participant audio, which is the whole design —
 * and then `msg_type 7` on the SIGNALLING socket starts the flow. Keep-alives (`12` → `13`) run on
 * each socket independently, every 10 s as measured.
 *
 * Frames arrive BINARY carrying UTF-8 JSON. A handler that tests for a string drops every reply.
 *
 * The socket is injected so this is testable without a network, and so the only thing the module
 * needs from the platform is `send`/`close`/the four handlers.
 */
import { pickMediaUrl, rtmsSignature } from './rtms-protocol.js';

/** The slice of WebSocket this module uses. Node's global `WebSocket` satisfies it. */
export interface RtmsSocket {
  binaryType: string;
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((e: unknown) => void) | null;
}

export interface RtmsClientOptions {
  clientId: string;
  clientSecret: string;
  meetingUuid: string;
  streamId: string;
  /** `server_urls` from the `meeting.rtms_started` webhook. */
  serverUrl: string;
  connect(url: string): RtmsSocket;
  /** The media handshake was accepted and CLIENT_READY_ACK sent — we are in the meeting. */
  onReady?(): void;
  onAudio(userId: number, name: string, ts: number, pcm: Buffer): void;
  onJoined(participants: { user_id: number; user_name: string; participant_uuid?: string }[]): void;
  onEnd(reason: string): void;
}

/** Zoom's `msg_type` values, named where this module acts on them. */
const SIGNAL_HANDSHAKE_REQ = 1;
const SIGNAL_HANDSHAKE_RES = 2;
const DATA_HANDSHAKE_REQ = 3;
const DATA_HANDSHAKE_RES = 4;
const EVENT_UPDATE = 6;
const CLIENT_READY_ACK = 7;
const STREAM_STATE = 8;
const KEEP_ALIVE_REQ = 12;
const KEEP_ALIVE_RES = 13;
const MEDIA_DATA_AUDIO = 14;

/** `event_code` inside EVENT_UPDATE: 4 is a participant arriving. 1 is media starting. */
const EVENT_PARTICIPANT_JOINED = 4;
/** `state` inside STREAM_STATE: 4 is the stream ending. */
const STREAM_STATE_ENDED = 4;

/** Zoom's frames are binary; decode to text whatever shape the platform hands us. */
function asJson(data: unknown): Record<string, unknown> | null {
  let text: string;
  if (typeof data === 'string') text = data;
  else if (data instanceof ArrayBuffer) text = Buffer.from(data).toString('utf8');
  else if (ArrayBuffer.isView(data)) text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  else if (Buffer.isBuffer(data)) text = data.toString('utf8');
  else return null;
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function createRtmsClient(opts: RtmsClientOptions): { start(): void; stop(reason?: string): void } {
  const signature = rtmsSignature(opts.clientId, opts.meetingUuid, opts.streamId, opts.clientSecret);
  const handshake = { meeting_uuid: opts.meetingUuid, rtms_stream_id: opts.streamId, signature };

  let sig: RtmsSocket | null = null;
  let media: RtmsSocket | null = null;
  let done = false;

  // What each socket actually delivered, by `msg_type`. A session can hold for 35 minutes, report
  // no error, and write a 44-byte WAV; six did on 2026-12-23. Nothing here logged a single line, so
  // "Zoom sent us nothing" and "Zoom sent audio we dropped" looked identical afterwards.
  const seen = { signalling: new Map<number, number>(), media: new Map<number, number>() };
  const count = (where: Map<number, number>, type: unknown): void => {
    const k = Number(type);
    if (Number.isFinite(k)) where.set(k, (where.get(k) ?? 0) + 1);
  };
  const tally = (where: Map<number, number>): string =>
    [...where].sort((a, b) => a[0] - b[0]).map(([k, n]) => `${k}\u00d7${n}`).join(' ') || 'nothing';

  const stop = (reason = 'stopped'): void => {
    if (done) return;                       // onEnd fires exactly once, whichever socket notices first
    done = true;
    // Carried into `onEnd`, not just logged: the pod and its logs are gone minutes after the
    // meeting, while this string is wrapped as the failed event's reason and STORED. It is the
    // only account of the session that outlives it, and the failure query already reads it.
    reason = `${reason}; signalling ${tally(seen.signalling)}, media ${tally(seen.media)}`;
    console.log(`[bot] zoom rtms: ${reason} (msg_type\u00d7count; ${String(MEDIA_DATA_AUDIO)} is audio)`);
    try { media?.close(); } catch { /* closing a dead socket is not a failure */ }
    try { sig?.close(); } catch { /* same */ }
    opts.onEnd(reason);
  };

  /** Keep-alives are answered on the socket they arrived on, echoing that socket's timestamp. */
  const keepAlive = (sock: RtmsSocket, m: Record<string, unknown>): void => {
    sock.send(JSON.stringify({ msg_type: KEEP_ALIVE_RES, timestamp: m.timestamp }));
  };

  const onMediaMessage = (m: Record<string, unknown>): void => {
    count(seen.media, m.msg_type);
    if (m.msg_type === KEEP_ALIVE_REQ) return keepAlive(media!, m);
    if (m.msg_type === DATA_HANDSHAKE_RES) {
      if (m.status_code !== 0) {
        return stop(`media handshake refused: status ${String(m.status_code)} ${String(m.reason ?? '')}`.trim());
      }
      sig!.send(JSON.stringify({ msg_type: CLIENT_READY_ACK, ...handshake }));
      opts.onReady?.();
      return;
    }
    if (m.msg_type === MEDIA_DATA_AUDIO) {
      const c = m.content as { user_id?: number; user_name?: string; timestamp?: number; data?: string } | undefined;
      if (!c?.data || typeof c.user_id !== 'number' || typeof c.timestamp !== 'number') return;
      opts.onAudio(c.user_id, c.user_name ?? '', c.timestamp, Buffer.from(c.data, 'base64'));
    }
  };

  const onSignalMessage = (m: Record<string, unknown>): void => {
    count(seen.signalling, m.msg_type);
    if (m.msg_type === KEEP_ALIVE_REQ) return keepAlive(sig!, m);
    if (m.msg_type === SIGNAL_HANDSHAKE_RES) {
      if (m.status_code !== 0) {
        return stop(`signalling handshake refused: status ${String(m.status_code)} ${String(m.reason ?? '')}`.trim());
      }
      const urls = (m.media_server as { server_urls?: { audio?: string } } | undefined)?.server_urls?.audio;
      let mediaUrl: string;
      try {
        mediaUrl = pickMediaUrl(String(urls ?? ''));
      } catch (e) {
        return stop(String((e as Error).message ?? e));
      }
      // Zoom offers a comma-joined transport list and we take the first `wss:`. If the one we pick
      // is ever the wrong one, nothing else would say which it was.
      console.log(`[bot] zoom rtms: media socket \u2192 ${mediaUrl} `
        + `(${String(String(urls ?? '').split(',').filter((u) => u.trim()).length)} offered)`);
      media = opts.connect(mediaUrl);
      media.binaryType = 'arraybuffer';
      media.onopen = () => media!.send(JSON.stringify({
        msg_type: DATA_HANDSHAKE_REQ, protocol_version: 2, sequence: 0, ...handshake,
        media_type: 1,
        media_params: { audio: { content_type: 2, codec: 1, sample_rate: 1, channel: 1, data_opt: 2, send_rate: 20 } },
      }));
      media.onmessage = (ev) => { const x = asJson(ev.data); if (x) onMediaMessage(x); };
      media.onclose = (ev) => stop(`media socket closed: ${ev.code} ${ev.reason}`.trim());
      media.onerror = () => stop('media socket error');
      return;
    }
    if (m.msg_type === EVENT_UPDATE) {
      const ev = m.event as { event_code?: number; participants?: unknown } | undefined;
      // The CODE, never the participants: that array holds people's names, which do not belong
      // in a log. The code alone separates a media start from a participant joining.
      console.log(`[bot] zoom rtms: event_update code ${String(ev?.event_code ?? '')}`);
      if (ev?.event_code === EVENT_PARTICIPANT_JOINED && Array.isArray(ev.participants)) {
        opts.onJoined(ev.participants as Parameters<RtmsClientOptions['onJoined']>[0]);
      }
      return;
    }
    if (m.msg_type === STREAM_STATE) {
      // EVERY state, not only the end. On 2026-12-24 a session that captured nothing received
      // THREE of these where a working one received two, and the extra one's value was counted
      // into the failure tally and then dropped -- so nothing said what Zoom reported before it
      // ended.
      console.log(`[bot] zoom rtms: stream state ${String(m.state ?? '')} reason ${String(m.reason ?? '')}`);
      if (m.state === STREAM_STATE_ENDED) {
        stop(`stream ended: reason ${String(m.reason ?? '')}`.trim());
      }
    }
  };

  const start = (): void => {
    sig = opts.connect(opts.serverUrl);
    sig.binaryType = 'arraybuffer';
    sig.onopen = () => sig!.send(JSON.stringify({
      msg_type: SIGNAL_HANDSHAKE_REQ, protocol_version: 2, sequence: 0, ...handshake,
    }));
    sig.onmessage = (ev) => { const x = asJson(ev.data); if (x) onSignalMessage(x); };
    sig.onclose = (ev) => stop(`signalling socket closed: ${ev.code} ${ev.reason}`.trim());
    sig.onerror = () => stop('signalling socket error');
  };

  return { start, stop };
}
