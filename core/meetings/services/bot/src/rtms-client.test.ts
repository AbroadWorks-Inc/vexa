/**
 * The two-socket RTMS conversation, driven offline against a fake Zoom.
 *
 * PROVENANCE OF THE FIXTURES, stated because it matters: these message shapes were captured from
 * real Zoom on 2026-11-30 and written into `docs-utpal/PLANS/Zoom_RTMS_Implementation_Plan.md`
 * (§5.2, §5.4, §5.4a). The raw capture itself lived in a session scratchpad and HAS SINCE BEEN
 * DELETED, so what follows is transcribed from those notes — one degree removed from the wire.
 * Anything here that a live meeting contradicts, the live meeting wins (B8.5).
 *
 * Three of these checks exist because the Phase A1 probe got them wrong first:
 *   • frames arrive BINARY carrying UTF-8 JSON — a `typeof data === 'string'` test drops every reply;
 *   • `server_urls` is a comma-joined transport list, not a URL;
 *   • a refusal must end the session instead of hanging, in particular status 23 (`data_opt`).
 *
 * Run: npx tsx src/rtms-client.test.ts
 */
import { createRtmsClient, type RtmsSocket } from './rtms-client.js';

let failed = 0;
const check = (name: string, cond: boolean, detail?: string): void => {
  if (!cond) failed++;
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
};

/** A WebSocket-shaped fake. `push` delivers a frame the way Zoom does: BINARY, holding JSON. */
class FakeSocket implements RtmsSocket {
  binaryType = '';
  sent: Record<string, unknown>[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: string): void { this.sent.push(JSON.parse(data)); }
  close(): void { this.closed = true; }
  open(): void { this.onopen?.(); }
  push(obj: unknown): void {
    // Binary, as Zoom sends — an ArrayBuffer whose bytes are UTF-8 JSON.
    const b = Buffer.from(JSON.stringify(obj), 'utf8');
    this.onmessage?.({ data: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) });
  }
  last(): Record<string, unknown> | undefined { return this.sent[this.sent.length - 1]; }
}

const SIG_URL = 'wss://zoomiad206-247-50-62zssgw.iad.zoom.us:443';
const MEDIA_LIST = 'wss://zoomiad206-247-50-62zssgw.iad.zoom.us:443,srt://zoomiad206-247-50-62zssgw.iad.zoom.us:8801';

/** Build a client wired to fakes; returns the sockets as they are created. */
function harness(serverUrl = SIG_URL) {
  const made: FakeSocket[] = [];
  const audio: { userId: number; name: string; ts: number; pcm: Buffer }[] = [];
  const joined: unknown[] = [];
  const ended: string[] = [];
  const client = createRtmsClient({
    clientId: 'cid',
    clientSecret: 'secret',
    meetingUuid: 'RyaMb4zLRbq3+1eOUQ9TJg==',
    streamId: '9d1f355bc4ce42f6845012dd4dadc353',
    serverUrl,
    connect: (url) => { const s = new FakeSocket(url); made.push(s); return s; },
    onAudio: (userId, name, ts, pcm) => audio.push({ userId, name, ts, pcm }),
    onJoined: (ps) => joined.push(ps),
    onEnd: (reason) => ended.push(reason),
  });
  return { client, made, audio, joined, ended, sig: () => made[0]!, media: () => made[1]! };
}

/** Drive a harness to the point where audio is flowing. */
function connected(h: ReturnType<typeof harness>) {
  h.client.start();
  h.sig().open();
  h.sig().push({ msg_type: 2, status_code: 0, reason: 'OK', media_server: { server_urls: { audio: MEDIA_LIST } } });
  h.media().open();
  h.media().push({ msg_type: 4, status_code: 0, reason: 'OK' });
}

console.log('\n=== the handshake, in order ===');
{
  const h = harness();
  h.client.start();
  check('one socket so far — the signalling one', h.made.length === 1, String(h.made.length));
  check('it dials the url the webhook gave us', h.sig().url === SIG_URL);
  check('nothing is sent before the socket opens', h.sig().sent.length === 0);
  h.sig().open();
  const one = h.sig().last() ?? {};   // never `!`: a missing reply must REPORT, not throw
  check('msg_type 1 on open', one.msg_type === 1, JSON.stringify(one.msg_type));
  check('it carries the meeting, the stream and a 64-char signature',
    one.meeting_uuid === 'RyaMb4zLRbq3+1eOUQ9TJg==' &&
    one.rtms_stream_id === '9d1f355bc4ce42f6845012dd4dadc353' &&
    /^[0-9a-f]{64}$/.test(String(one.signature)), JSON.stringify(one));

  h.sig().push({ msg_type: 2, status_code: 0, reason: 'OK', media_server: { server_urls: { audio: MEDIA_LIST } } });
  check('the media socket is opened next', h.made.length === 2, String(h.made.length));
  check('it dials the wss transport, not the whole comma-joined string',
    h.media().url === 'wss://zoomiad206-247-50-62zssgw.iad.zoom.us:443', h.media()?.url);

  h.media().open();
  const three = h.media()?.last() ?? {};
  const params = ((three.media_params as { audio?: Record<string, unknown> } | undefined)?.audio) ?? {};
  check('msg_type 3 on the media socket', three.msg_type === 3);
  check('media_type 1 (audio)', three.media_type === 1);
  check('data_opt 2 — AUDIO_MULTI_STREAMS, the whole design', params.data_opt === 2, String(params.data_opt));
  check('16 kHz mono (sample_rate 1, channel 1)', params.sample_rate === 1 && params.channel === 1);
  check('the same signature is sent in both handshakes', three.signature === one.signature);

  h.media().push({ msg_type: 4, status_code: 0, reason: 'OK' });
  check('msg_type 7 CLIENT_READY_ACK goes on the SIGNALLING socket',
    h.sig().last()?.msg_type === 7, JSON.stringify(h.sig().last()?.msg_type));
}

console.log('\n=== binary frames carrying JSON parse (the probe\'s first bug) ===');
{
  const h = harness();
  connected(h);
  // 20 ms of 16 kHz mono s16le = 640 bytes, the size Zoom actually sent.
  const pcm = Buffer.alloc(640, 7);
  h.media().push({ msg_type: 14, content: { user_id: 16778240, user_name: 'Utpalendu Sarkar', source: 1, timestamp: 1796050440276, data: pcm.toString('base64') } });
  check('one audio callback', h.audio.length === 1, String(h.audio.length));
  check('the speaker id and name come through', h.audio[0]?.userId === 16778240 && h.audio[0]?.name === 'Utpalendu Sarkar');
  check('the timestamp is the packet\'s', h.audio[0]?.ts === 1796050440276);
  check('base64 is decoded to the exact 640 bytes', h.audio[0]?.pcm.length === 640 && h.audio[0]!.pcm.every((b) => b === 7));
}

console.log('\n=== the roster event ===');
{
  const h = harness();
  connected(h);
  h.sig().push({ msg_type: 6, event: { event_code: 4, timestamp: 1796050440276, participants: [{ participant_uuid: '3F1DA2C6', user_id: 16778240, user_name: 'Utpalendu Sarkar' }] } });
  check('a join event is handed on', h.joined.length === 1);
  check('event_code 1 (media started) is NOT a join',
    (h.sig().push({ msg_type: 6, event: { event_code: 1, media_type: 1, timestamp: 1 } }), h.joined.length === 1),
    String(h.joined.length));
}

console.log('\n=== keep-alive is answered on the socket it arrived on ===');
{
  const h = harness();
  connected(h);
  const sigBefore = h.sig().sent.length;
  const mediaBefore = h.media().sent.length;
  h.sig().push({ msg_type: 12, timestamp: 111 });
  h.media().push({ msg_type: 12, timestamp: 222 });
  const sigReply = h.sig().last()!;
  const mediaReply = h.media().last()!;
  check('the signalling keep-alive is answered on signalling',
    h.sig().sent.length === sigBefore + 1 && sigReply.msg_type === 13 && sigReply.timestamp === 111, JSON.stringify(sigReply));
  check('the media keep-alive is answered on media, with ITS timestamp',
    h.media().sent.length === mediaBefore + 1 && mediaReply.msg_type === 13 && mediaReply.timestamp === 222, JSON.stringify(mediaReply));
}

console.log('\n=== refusals end the session instead of hanging ===');
{
  const h = harness();
  h.client.start();
  h.sig().open();
  h.sig().push({ msg_type: 2, status_code: 0, reason: 'OK', media_server: { server_urls: { audio: MEDIA_LIST } } });
  h.media().open();
  h.media().push({ msg_type: 4, status_code: 23, reason: 'STATUS_INVALID_MEDIA_AUDIO_DATA_OPT' });
  check('status 23 ends the session', h.ended.length === 1, String(h.ended.length));
  check('the reason names data_opt, so the cause is not guesswork',
    /23|data_opt/i.test(h.ended[0] ?? ''), h.ended[0]);
  check('both sockets are closed', h.sig().closed && h.media().closed);
}
{
  const h = harness();
  h.client.start();
  h.sig().open();
  h.sig().push({ msg_type: 2, status_code: 7, reason: 'STATUS_INVALID_MEETING_OR_STREAM' });
  check('a failed signalling handshake ends it, with no media socket opened',
    h.ended.length === 1 && h.made.length === 1, `${h.ended.length}/${h.made.length}`);
}

console.log('\n=== a non-Zoom media host is refused (R4 — SSRF) ===');
{
  const h = harness();
  h.client.start();
  h.sig().open();
  h.sig().push({ msg_type: 2, status_code: 0, reason: 'OK', media_server: { server_urls: { audio: 'wss://evil.example.com:443' } } });
  check('no media socket is opened', h.made.length === 1, String(h.made.length));
  check('the session ends naming the host', /evil\.example\.com/.test(h.ended[0] ?? ''), h.ended[0]);
}

console.log('\n=== the meeting ending ===');
{
  const h = harness();
  connected(h);
  h.sig().push({ msg_type: 8, state: 4, reason: 6, rtms_stream_id: 'x', timestamp: 1 });
  check('STREAM_STATE state 4 ends the session', h.ended.length === 1, String(h.ended.length));
  check('both sockets are closed', h.sig().closed && h.media().closed);
  check('state 1 (started) does NOT end it',
    (() => { const g = harness(); connected(g); g.sig().push({ msg_type: 8, state: 1, timestamp: 1 }); return g.ended.length === 0; })());
}

console.log('\n=== onEnd fires exactly once ===');
{
  const h = harness();
  connected(h);
  h.sig().push({ msg_type: 8, state: 4, reason: 6, timestamp: 1 });
  h.media().onclose?.({ code: 1000, reason: 'Normal close' });
  h.sig().onclose?.({ code: 1000, reason: 'Normal close' });
  check('a close after a stop does not end it twice', h.ended.length === 1, String(h.ended.length));
}

console.log('\n=== a socket dying on its own still ends the session ===');
{
  const h = harness();
  connected(h);
  h.media().onclose?.({ code: 1006, reason: '' });
  check('an unexpected media close ends it', h.ended.length === 1, String(h.ended.length));
  check('the reason carries the close code', /1006/.test(h.ended[0] ?? ''), h.ended[0]);
}

/** Collect what the client logs while `fn` runs. */
function logged(fn: () => void): string[] {
  const lines: string[] = [];
  const real = console.log;
  console.log = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  try { fn(); } finally { console.log = real; }
  return lines;
}

console.log('\n=== a session that captured NOTHING says what Zoom did send ===');
{
  // The 2026-12-23 shape: both handshakes accepted, the stream held for the whole meeting, not one
  // audio frame, then Zoom ends it because the MEETING ended (reason 6). Six meetings failed like
  // this and left no evidence at all, because this client logged nothing whatsoever.
  const h = harness();
  const lines = logged(() => {
    connected(h);
    h.sig().push({ msg_type: 12, timestamp: 1 });                       // a keep-alive
    h.sig().push({ msg_type: 8, state: 4, reason: 6, timestamp: 2 });   // the meeting ended
  });
  const end = lines.find((l) => /stream ended/.test(l)) ?? '';
  check('the ending is logged at all', end !== '', lines.join(' | '));
  // `14\u00d7`, not `14`: the line carries a legend saying which number is audio, so a bare "14"
  // appears even when none arrived. The COUNT is the thing that differs.
  check('it names the media socket and that NO audio arrived',
    /media/.test(end) && /14\u00d7/.test(end) === false, end);
  // Keep-alives are the whole diagnosis in a silent session: `12\u00d7n` says Zoom was talking to us
  // the entire time and simply never sent audio, which is a different fault from Zoom going quiet.
  check('it shows the signalling traffic that did arrive',
    /2\u00d71/.test(end) && /12\u00d71/.test(end) && /8\u00d71/.test(end), end);
  check('it carries the reason, so one line explains the whole session', /reason 6/.test(end), end);
}

console.log('\n=== a session WITH audio logs the same line, so the shape is comparable ===');
{
  const h = harness();
  const lines = logged(() => {
    connected(h);
    h.media().push({ msg_type: 14, content: { user_id: 7, user_name: 'A', timestamp: 3, data: Buffer.from([1, 2]).toString('base64') } });
    h.sig().push({ msg_type: 8, state: 4, reason: 6, timestamp: 4 });
  });
  const end = lines.find((l) => /stream ended/.test(l)) ?? '';
  check('audio messages are counted', /14\u00d71/.test(end), end);
  check('and the two cases differ in that count', /14/.test(end), end);
}

console.log('\n=== the media endpoint we dialled is named, with how many we were offered ===');
{
  // `server_urls` is a comma-joined transport list and we take the first `wss:`. If Zoom ever
  // offers two and the first is the wrong one, nothing today would say which we used.
  const h = harness();
  const lines = logged(() => { connected(h); });
  const dial = lines.find((l) => /media socket/.test(l)) ?? '';
  check('the chosen URL is logged', /zoomiad206-247-50-62zssgw/.test(dial), dial);
  check('and how many transports were offered', /2 offered/.test(dial), dial);
}

console.log('\n=== what Zoom reported BEFORE the end is kept, not just the end ===');
{
  // 2026-12-24: three meetings hosted by ONE person streamed nothing while five others that day
  // worked. The failing session received THREE stream-state messages where the working one got
  // two -- and the extra one's value was counted and dropped, so nothing said what Zoom reported
  // before it ended.
  const h = harness();
  const lines = logged(() => {
    connected(h);
    h.sig().push({ msg_type: 8, state: 1, reason: 0, timestamp: 1 });   // a state that is NOT the end
    h.sig().push({ msg_type: 6, event: { event_code: 1 }, timestamp: 2 });  // media starting
    h.sig().push({ msg_type: 8, state: 4, reason: 6, timestamp: 3 });   // the meeting ended
  });
  const all = lines.join(' | ');
  check('a stream state that is not the end is logged', /stream state 1/.test(all), all);
  check('its reason comes with it', /stream state 1 reason 0/.test(all), all);
  check('an event_update carries its CODE, not just its arrival', /event_update code 1/.test(all), all);
  check('the ending still stops the session', /stream ended/.test(all), all);
}

console.log('\n=== a participant name NEVER reaches the log ===');
{
  // The event that names people is the one we act on (code 4 -> onJoined). Logging the code is
  // the point; logging the array would put candidates' names and addresses in the cluster log.
  const h = harness();
  const lines = logged(() => {
    connected(h);
    h.sig().push({
      msg_type: 6,
      event: { event_code: 4, participants: [{ user_id: 9, user_name: 'Ismael Covarrubias' }] },
      timestamp: 1,
    });
  });
  const all = lines.join(' | ');
  check('the code is logged', /event_update code 4/.test(all), all);
  check('the NAME is not', /Ismael/.test(all) === false, all);
}

if (failed) { console.error(`\n❌ rtms-client: ${failed} check(s) FAILED.`); process.exit(1); }
console.log('\n✅ rtms-client: the handshake runs in order, binary JSON parses, data_opt 2 is asked for, keep-alives answer per socket, and every refusal ends the session once.');
