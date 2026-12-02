/**
 * EVERY UPLOADED CHUNK IS A REAL WAV FILE — not raw audio wearing a 'wav' label.
 *
 * recording.v1's contract (`@vexa/recording` audio-pipeline): "WAV chunks: each self-contained
 * with a RIFF header (server strips headers from 1+ when concatenating)". meeting-api builds the
 * master by reading every chunk, taking its 44-byte header off and joining the sound; a chunk with
 * no header makes that fail for the WHOLE recording.
 *
 * WHY THIS FILE EXISTS. The first live Zoom RTMS capture recorded perfectly and was then
 * unusable. `rtms-capture.ts` declared `format: 'wav'` and passed raw PCM, so the server refused
 * the assembly:
 *
 *     ValueError: WAV chunk missing RIFF/WAVE magic: head=b'\x00\x00\x00\x00...'
 *
 * Twelve zero bytes: silence, where "RIFF....WAVE" should be. Every test passed, because
 * `rtms-capture.test.ts`'s harness records `bytes.length` and throws the bytes away — so it
 * checked the LABEL and never the content. This file checks the content.
 *
 * Run: npx tsx src/rtms-wav.test.ts
 */
import { createRtmsCapture } from './rtms-capture.js';

let failed = 0;
const check = (name: string, cond: boolean, detail?: string): void => {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
  if (!cond) failed++;
};

const pcm = (ms: number, v = 1000): Buffer => {
  const b = Buffer.alloc(ms * 32);
  for (let i = 0; i < b.length; i += 2) b.writeInt16LE(v, i);
  return b;
};

interface Up { kind: 'master' | number; bytes: Buffer }

function harness() {
  const ups: Up[] = [];
  const capture = createRtmsCapture({
    sink: {
      chunk: (_k, _seq, _f, _fmt, bytes) => { ups.push({ kind: 'master', bytes: Buffer.from(bytes) }); },
      channelChunk: (ch, _seq, _f, _fmt, bytes) => { ups.push({ kind: ch, bytes: Buffer.from(bytes) }); },
    },
    activity: { level: () => {}, close: async () => {} },
    lifecycle: { emit: () => {} },
  });
  return { capture, ups };
}

/** The 44-byte canonical header, as `meeting_api/recording_codec.py` requires it. */
function wavFacts(b: Buffer) {
  return {
    riff: b.toString('ascii', 0, 4),
    wave: b.toString('ascii', 8, 12),
    fmtTag: b.toString('ascii', 12, 16),
    audioFormat: b.readUInt16LE(20),
    channels: b.readUInt16LE(22),
    sampleRate: b.readUInt32LE(24),
    byteRate: b.readUInt32LE(28),
    blockAlign: b.readUInt16LE(32),
    bitsPerSample: b.readUInt16LE(34),
    dataTag: b.toString('ascii', 36, 40),
    dataSize: b.readUInt32LE(40),
    riffSize: b.readUInt32LE(4),
  };
}

console.log('\nrtms-wav — every chunk is a real WAV file\n');

const h = harness();
h.capture.start();
h.capture.onAudio(1, 'Ann', 1000, pcm(20));
h.capture.onAudio(2, 'Bob', 1000, pcm(20));
h.capture.flush();

check('a flush uploaded the two channels and the master', h.ups.length === 3, String(h.ups.length));

for (const up of h.ups) {
  const who = up.kind === 'master' ? 'master' : `channel ${up.kind}`;
  const f = wavFacts(up.bytes);

  // THE ONE THAT WOULD HAVE CAUGHT THE OUTAGE.
  check(`${who}: starts with RIFF`, f.riff === 'RIFF', JSON.stringify(up.bytes.subarray(0, 12)));
  check(`${who}: is a WAVE`, f.wave === 'WAVE', f.wave);
  check(`${who}: has a 'fmt ' chunk`, f.fmtTag === 'fmt ', JSON.stringify(f.fmtTag));

  // `recording_codec.py` reads 'data' at offset 36 EXACTLY and refuses anything else, so the
  // header must be the canonical 44-byte form with no extra chunks before it.
  check(`${who}: 'data' sits at offset 36`, f.dataTag === 'data', f.dataTag);

  // The format Zoom RTMS actually sends: 16 kHz, mono, 16-bit. Getting this wrong does not fail
  // the upload — it makes the transcript sound slowed down or sped up, which is far harder to spot.
  check(`${who}: PCM`, f.audioFormat === 1, String(f.audioFormat));
  check(`${who}: mono`, f.channels === 1, String(f.channels));
  check(`${who}: 16 kHz`, f.sampleRate === 16000, String(f.sampleRate));
  check(`${who}: 16-bit`, f.bitsPerSample === 16, String(f.bitsPerSample));
  check(`${who}: byte rate agrees (16000 x 1 x 2)`, f.byteRate === 32000, String(f.byteRate));
  check(`${who}: block align agrees (1 x 2)`, f.blockAlign === 2, String(f.blockAlign));

  // The sizes must describe THIS chunk, or the master's own header is computed wrong.
  check(`${who}: data size = payload length`, f.dataSize === up.bytes.length - 44,
    `${f.dataSize} vs ${up.bytes.length - 44}`);
  check(`${who}: RIFF size = 36 + data`, f.riffSize === 36 + f.dataSize,
    `${f.riffSize} vs ${36 + f.dataSize}`);
}

console.log('\n--- the sound survives the wrapping ---');
{
  const g = harness();
  g.capture.start();
  g.capture.onAudio(1, 'Ann', 1000, pcm(20, 1234));
  g.capture.flush();
  const ch = g.ups.find((u) => u.kind === 0)!;
  const payload = ch.bytes.subarray(44);
  check('the payload is 20 ms of 16 kHz mono 16-bit (640 bytes)', payload.length === 640,
    String(payload.length));
  check('the samples are the ones we put in, not zeroed by the wrapping',
    payload.readInt16LE(0) === 1234 && payload.readInt16LE(638) === 1234,
    `${payload.readInt16LE(0)}, ${payload.readInt16LE(638)}`);
}

console.log('\n--- every later chunk is self-contained too ---');
{
  // The server strips a header from chunk 1, 2, 3 ... as well as from chunk 0. A header on only
  // the first chunk assembles a master whose later pieces begin with 44 bytes of noise.
  const g = harness();
  g.capture.start();
  g.capture.onAudio(1, 'Ann', 1000, pcm(20));
  g.capture.flush();
  g.capture.onAudio(1, 'Ann', 1020, pcm(20));
  g.capture.flush();
  const chunks = g.ups.filter((u) => u.kind === 0);
  check('two chunks were uploaded for the channel', chunks.length === 2, String(chunks.length));
  check('BOTH carry their own RIFF header',
    chunks.every((c) => c.bytes.toString('ascii', 0, 4) === 'RIFF'),
    chunks.map((c) => c.bytes.toString('ascii', 0, 4)).join(','));
}

console.log('');
if (failed) {
  console.error(`❌ rtms-wav: ${failed} check(s) FAILED — the recording would not assemble.\n`);
  process.exit(1);
}
console.log('✅ rtms-wav: all checks passed.\n');
