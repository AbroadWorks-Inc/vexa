/**
 * Zoom RTMS protocol primitives — the two pure functions the handshake rests on.
 *
 * Everything else about RTMS is I/O; these are the parts worth testing on their own.
 */
import { createHmac } from 'node:crypto';

/**
 * The handshake signature, sent identically in BOTH handshakes (signalling and media).
 *
 * `HMAC-SHA256(client_secret, "<client_id>,<meeting_uuid>,<rtms_stream_id>")`, hex.
 */
export function rtmsSignature(
  clientId: string,
  meetingUuid: string,
  streamId: string,
  clientSecret: string,
): string {
  return createHmac('sha256', clientSecret)
    .update(`${clientId},${meetingUuid},${streamId}`)
    .digest('hex');
}

/**
 * The `wss://` media endpoint out of `media_server.server_urls.audio`.
 *
 * Two things the documentation does not say, both measured against real Zoom on 2026-11-30:
 * the value is a COMMA-SEPARATED list of transports (`wss://…:443,srt://…:8801`), and it is a URL
 * Zoom gives us that we then dial — so an unchecked host is an SSRF that would send meeting audio
 * wherever the string points. Only `wss:` on a `*.zoom.us` host is accepted.
 */
export function pickMediaUrl(serverUrls: string): string {
  const wss = serverUrls.split(',').map((u) => u.trim()).filter((u) => u.startsWith('wss://'));
  if (wss.length === 0) {
    throw new Error(`RTMS: no wss transport in server_urls: ${JSON.stringify(serverUrls)}`);
  }
  const url = wss[0]!;
  const { hostname } = new URL(url);
  if (hostname !== 'zoom.us' && !hostname.endsWith('.zoom.us')) {
    throw new Error(`RTMS: refusing to dial a non-Zoom media host: ${hostname}`);
  }
  return url;
}
