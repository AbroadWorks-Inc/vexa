/**
 * Per-speaker PCM assembly — the file where a bug produces a transcript that LOOKS fine.
 *
 * Zoom sends one stream per speaker, and a muted speaker sends NOTHING AT ALL: measured on
 * 2026-11-30, gaps of 193.7 s and 116.2 s with zero packets, not zeroed samples. So the gaps are
 * ours to put back. Get it wrong and every word after a mute sits at the wrong moment — the audio
 * still plays, the transcript still reads, and the words land on the wrong person.
 *
 * Every assertion here is a BYTE COUNT, because "sounds about right" is how this bug survives.
 * At 16 kHz mono s16le, 1 ms = 32 bytes and a 20 ms packet = 640 bytes (the size Zoom actually
 * sent).
 *
 * Run: npx tsx src/rtms-streams.test.ts
 */
import { BYTES_PER_MS, createStreamSet } from './rtms-streams.js';

let failed = 0;
const check = (name: string, cond: boolean, detail?: string): void => {
  if (!cond) failed++;
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
};

/** A packet of `ms` milliseconds, every sample set to `fill` so silence is distinguishable. */
const pcm = (ms: number, fill = 1): Buffer => Buffer.alloc(ms * BYTES_PER_MS, fill);
/** Collect what the set writes, per user, so byte counts can be asserted exactly. */
const collector = () => {
  const out = new Map<number, Buffer[]>();
  const write = (userId: number, chunk: Buffer): void => {
    const b = out.get(userId) ?? [];
    b.push(chunk);
    out.set(userId, b);
  };
  const bytes = (userId: number): number => (out.get(userId) ?? []).reduce((n, b) => n + b.length, 0);
  const joined = (userId: number): Buffer => Buffer.concat(out.get(userId) ?? []);
  return { write, bytes, joined };
};

console.log('\n=== the arithmetic ===');
check('1 ms is 32 bytes at 16 kHz mono s16le', BYTES_PER_MS === 32, String(BYTES_PER_MS));
check('a 20 ms packet is 640 bytes, the size Zoom sent', pcm(20).length === 640);

console.log('\n=== a gap is filled to the exact sample count (R2) ===');
{
  const c = collector();
  const s = createStreamSet(c.write);
  s.packet(1, 'Ann', 1000, pcm(20));        // 1000..1020
  s.packet(1, 'Ann', 1500, pcm(20));        // 480 ms of silence owed, then 20 ms of audio
  check('bytes = 20 ms audio + 480 ms silence + 20 ms audio',
    c.bytes(1) === (20 + 480 + 20) * BYTES_PER_MS, String(c.bytes(1)));
  const b = c.joined(1);
  check('the filled region really is silence (zeros), not repeated audio',
    b.subarray(20 * BYTES_PER_MS, 500 * BYTES_PER_MS).every((x) => x === 0));
  check('the audio either side is NOT zeroed',
    b[0] === 1 && b[b.length - 1] === 1);
  check('the gap is reported, so a mute is visible rather than inferred',
    JSON.stringify(s.stats()[0]?.gapsMs) === JSON.stringify([480]), JSON.stringify(s.stats()[0]?.gapsMs));
}

console.log('\n=== a stream that stops and never resumes (the stub-caught bug) ===');
{
  const c = collector();
  const s = createStreamSet(c.write);
  s.packet(1, 'Ann', 1000, pcm(20));
  s.packet(2, 'Bob', 1000, pcm(20));
  s.packet(2, 'Bob', 1020, pcm(20));        // Bob keeps talking; Ann never comes back
  const ann = s.stats().find((x) => x.userId === 1)!;
  check('Ann ends at her last packet — no trailing pad', c.bytes(1) === 20 * BYTES_PER_MS, String(c.bytes(1)));
  check('Ann duration is 20 ms, not the meeting length', ann.durationMs === 20, String(ann.durationMs));
  check('Bob is unaffected by Ann going quiet', c.bytes(2) === 40 * BYTES_PER_MS, String(c.bytes(2)));
}

console.log('\n=== streams are independent ===');
{
  const c = collector();
  const s = createStreamSet(c.write);
  s.packet(1, 'Ann', 1000, pcm(20));
  s.packet(2, 'Bob', 5000, pcm(20));        // Bob joins 4 s later — that is an OFFSET, not a gap
  s.packet(1, 'Ann', 1020, pcm(20));
  check("Bob's late join is not filled with 4 s of silence", c.bytes(2) === 20 * BYTES_PER_MS, String(c.bytes(2)));
  check("Bob's origin is his own first packet",
    s.stats().find((x) => x.userId === 2)!.firstTs === 5000);
  check('a gap in one stream does not reach the other',
    c.bytes(1) === 40 * BYTES_PER_MS, String(c.bytes(1)));
}

console.log('\n=== the origin is the first packet — it feeds offset_s and must be an int ===');
{
  const s = createStreamSet(() => {});
  s.packet(7, 'Ann', 1796050440276, pcm(20));
  s.packet(7, 'Ann', 1796050440296, pcm(20));
  const st = s.stats()[0]!;
  check('firstTs is the FIRST packet, never a later one', st.firstTs === 1796050440276, String(st.firstTs));
  check('firstTs is an integer (exporter job.py:406 raises on any other type)',
    Number.isInteger(st.firstTs));
  check('the name rides along, for channels/index.json', st.name === 'Ann', st.name);
}

console.log('\n=== a stale copy never rewinds the clock ===');
{
  const c = collector();
  const s = createStreamSet(c.write);
  s.packet(1, 'Ann', 1000, pcm(20));
  s.packet(1, 'Ann', 1020, pcm(20));
  check('a placed packet says where it landed, so the mix can follow',
    s.packet(1, 'Ann', 1040, pcm(20)) === 1040, String(s.packet(1, 'Ann', 1060, pcm(20))));
  const stale = s.packet(1, 'Ann', 500, pcm(20));   // far behind: a copy of a moment already written
  check('a stale packet is dropped, not written', c.bytes(1) === 80 * BYTES_PER_MS, String(c.bytes(1)));
  check('and it tells the mix nothing was placed', stale === null, String(stale));
  check('the drop is counted, not swallowed', s.stats()[0]!.dropped === 1, String(s.stats()[0]!.dropped));
  s.packet(1, 'Ann', 1080, pcm(20));
  check('the stream carries on correctly afterwards', c.bytes(1) === 100 * BYTES_PER_MS, String(c.bytes(1)));
}

console.log('\n=== the line between a wobbling clock and a mute ===');
{
  const a = collector(); const sa = createStreamSet(a.write);
  sa.packet(1, 'Ann', 1000, pcm(20));
  sa.packet(1, 'Ann', 1119, pcm(20));       // 99 ms past the clock: still inside the wobble
  check('a 99 ms step adds no silence', a.bytes(1) === 40 * BYTES_PER_MS, String(a.bytes(1)));
  const b = collector(); const sb = createStreamSet(b.write);
  sb.packet(1, 'Ann', 1000, pcm(20));
  sb.packet(1, 'Ann', 1120, pcm(20));       // 100 ms: a mute, and the silence is owed
  check('a 100 ms step is restored as silence', b.bytes(1) === (20 + 100 + 20) * BYTES_PER_MS,
    String(b.bytes(1)));
}

console.log('\n=== a millisecond clock that wobbles is not a mute ===');
{
  // Measured on meeting 2171 (2026-12-07, 4 minutes, one speaker): Zoom stamps every packet in
  // whole milliseconds, and those stamps wobble 1-4 ms either side of the true 20 ms cadence.
  // Acting on the wobble inserted silence 9,809 times and threw away 1,487 packets of real
  // speech - 44 silence holes per second, heard as a buzz over the voice.
  const c = collector();
  const s = createStreamSet(c.write);
  const wobble = [0, 1, 2, -1, -2, 3, -3, 1, -1, 4, -4, 2];
  for (let i = 0; i < 100; i++) s.packet(1, 'Ann', 1000 + i * 20 + wobble[i % wobble.length]!, pcm(20));
  const st = s.stats()[0]!;
  check('nothing is thrown away - every packet is real speech', st.dropped === 0, String(st.dropped));
  check('no silence is inserted for a wobble', JSON.stringify(st.gapsMs) === '[]', JSON.stringify(st.gapsMs));
  check('exactly the audio sent is written, no padding', c.bytes(1) === 100 * 20 * BYTES_PER_MS,
    String(c.bytes(1)));
  check('not one zero sample in the whole stream', c.joined(1).every((x) => x !== 0));
  check('the clock still follows Zoom, so it cannot drift over an hour',
    st.durationMs === 2000, String(st.durationMs));
}

console.log('\n=== an empty capture must be distinguishable from a good one ===');
{
  const s = createStreamSet(() => {});
  // The probe once printed "identity populated: YES" over an empty set, because [].every() is true.
  // The guard belongs where the verdict is made (the capture's terminal path); what streams.ts owes
  // is an empty answer that cannot be mistaken for a full one.
  check('no packets means no streams at all', s.stats().length === 0);
  check('[].every() is true — which is exactly why a caller must check length first',
    s.stats().every((x) => x.name !== '') === true);
}

if (failed) { console.error(`\n❌ rtms-streams: ${failed} check(s) FAILED.`); process.exit(1); }
console.log('\n✅ rtms-streams: gaps are filled to the exact sample, streams stay independent, the origin is the first packet, and a late packet never rewinds the clock.');
