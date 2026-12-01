/**
 * Zoom RTMS protocol primitives — the two pure functions the handshake rests on.
 *
 * Both are small and both are load-bearing:
 *
 *  1. **The signature.** Zoom refuses the connection without it. The expected hex here was
 *     computed INDEPENDENTLY in Python (`hmac.new(secret, f"{cid},{uuid},{sid}", sha256)`), so a
 *     passing test means two implementations agree — not that one agrees with itself. The second
 *     vector proves the three fields are not interchangeable: change one and the digest moves.
 *  2. **Picking the media URL.** Measured against real Zoom on 2026-11-30: `server_urls` is a
 *     COMMA-SEPARATED list of transports (`wss://…:443,srt://…:8801`), not a single URL. A client
 *     that passes the whole string to `new WebSocket()` throws. And because Zoom hands us a URL we
 *     then dial, an unchecked host is an SSRF: a redirect would send meeting audio to an attacker.
 *     Only `wss:` on a `*.zoom.us` host is accepted.
 *
 * Run: npx tsx src/rtms-protocol.test.ts
 */
import { pickMediaUrl, rtmsSignature } from './rtms-protocol.js';

let failed = 0;
const check = (name: string, cond: boolean, detail?: string): void => {
  if (!cond) failed++;
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
};
const throws = (fn: () => unknown): string | null => {
  try { fn(); return null; } catch (e) { return String((e as Error).message ?? e); }
};

// ── 1. the signature ────────────────────────────────────────────────────────
console.log('\n=== signature: agrees with an independently computed vector ===');

const CID = 'test_client_id';
const UUID = 'RyaMb4zLRbq3+1eOUQ9TJg==';          // a real meeting_uuid shape: base64, with '=' padding
const SID = '9d1f355bc4ce42f6845012dd4dadc353';
const SECRET = 'test_client_secret';

// Computed in Python, not by this code:
//   hmac.new(b'test_client_secret', b'test_client_id,RyaMb4zLRbq3+1eOUQ9TJg==,9d1f...c353', sha256)
const PY_VECTOR = '985ad0e8d3c195b8bdb561a22fa236d983572ec544de2205a699d9022d7fa43f';
const PY_ALTERED = '6e21ef514725fb3af6aa812d795b7dba9cb63b608b2a56ba0b64641fe1027797';

const sig = rtmsSignature(CID, UUID, SID, SECRET);
check('matches the Python vector', sig === PY_VECTOR, sig);
check('is lowercase hex, 64 chars', /^[0-9a-f]{64}$/.test(sig), sig);

// The fields are joined with commas in a fixed order. If the implementation reordered them or used
// a different separator, this still-valid-looking digest would differ from Python's.
const altered = rtmsSignature(CID, UUID, 'DIFFERENT', SECRET);
check('a changed stream id changes the digest', altered === PY_ALTERED, altered);
check('a changed secret changes the digest', rtmsSignature(CID, UUID, SID, 'other') !== PY_VECTOR);

// ── 2. picking the media URL ────────────────────────────────────────────────
console.log('\n=== media URL: the comma-joined transport list, and the host guard ===');

// Exactly what Zoom sent on 2026-11-30.
const REAL = 'wss://zoomiad206-247-50-62zssgw.iad.zoom.us:443,srt://zoomiad206-247-50-62zssgw.iad.zoom.us:8801';
check('picks the wss transport out of the list',
  pickMediaUrl(REAL) === 'wss://zoomiad206-247-50-62zssgw.iad.zoom.us:443', pickMediaUrl(REAL));
check('a single wss url is returned unchanged',
  pickMediaUrl('wss://x.zoom.us:443') === 'wss://x.zoom.us:443');
check('order in the list does not matter',
  pickMediaUrl('srt://a.zoom.us:8801,wss://b.zoom.us:443') === 'wss://b.zoom.us:443');
check('surrounding whitespace is tolerated',
  pickMediaUrl(' wss://x.zoom.us:443 , srt://x.zoom.us:8801 ') === 'wss://x.zoom.us:443');

console.log('\n=== media URL: refusals (R4 — SSRF; Zoom hands us the URL we dial) ===');
check('refuses a non-Zoom host', throws(() => pickMediaUrl('wss://evil.example.com:443')) !== null);
check('refuses a host that merely ENDS with the string zoom.us',
  throws(() => pickMediaUrl('wss://notzoom.us:443')) !== null);
check('refuses a host that only CONTAINS zoom.us',
  throws(() => pickMediaUrl('wss://zoom.us.evil.com:443')) !== null);
check('refuses plain ws (no TLS)', throws(() => pickMediaUrl('ws://x.zoom.us:443')) !== null);
check('refuses when the list holds no wss transport',
  throws(() => pickMediaUrl('srt://x.zoom.us:8801')) !== null);
check('refuses an empty string', throws(() => pickMediaUrl('')) !== null);
check('the refusal names the offending value', (throws(() => pickMediaUrl('wss://evil.example.com:443')) ?? '')
  .includes('evil.example.com'));

if (failed) { console.error(`\n❌ rtms-protocol: ${failed} check(s) FAILED.`); process.exit(1); }
console.log('\n✅ rtms-protocol: the signature agrees with an independent vector, and only wss on a zoom.us host is dialled.');
