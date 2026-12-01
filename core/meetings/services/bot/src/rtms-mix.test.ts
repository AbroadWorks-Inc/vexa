/**
 * The session master — every speaker summed onto one timeline.
 *
 * `data_opt: 2` gives per-participant audio ONLY, so the mixed track is ours to make. The exporter
 * needs it: it copies the session master and transcodes that into `audio.wav` (`job.py:289-301`),
 * and a meeting folder without `audio.wav` fails the worker outright.
 *
 * The trap is arithmetic, not plumbing. Two speakers talking at once produce samples that must be
 * ADDED, and two loud int16 samples overflow: 20000 + 20000 is 40000. Node does NOT wrap that —
 * `writeInt16LE` throws ERR_OUT_OF_RANGE — so an unclamped mix does not crackle, it KILLS THE
 * CAPTURE, on the first loud overlap, which is the moment a transcript matters most. Every sum is
 * clamped, and the two checks below pin both ends of the range.
 *
 * Run: npx tsx src/rtms-mix.test.ts
 */
import { BYTES_PER_MS } from './rtms-streams.js';
import { createMix } from './rtms-mix.js';

let failed = 0;
const check = (name: string, cond: boolean, detail?: string): void => {
  if (!cond) failed++;
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
};
/** `ms` of audio whose every sample is `value`. */
const tone = (ms: number, value: number): Buffer => {
  const b = Buffer.alloc(ms * BYTES_PER_MS);
  for (let i = 0; i < b.length; i += 2) b.writeInt16LE(value, i);
  return b;
};
const samples = (b: Buffer): number[] => {
  const out: number[] = [];
  for (let i = 0; i < b.length; i += 2) out.push(b.readInt16LE(i));
  return out;
};

console.log('\n=== one speaker: the master is that audio ===');
{
  const m = createMix();
  m.packet(1000, tone(20, 100));
  const out = samples(m.master());
  check('length matches the audio', out.length === 20 * 16, String(out.length));
  check('every sample is the speaker\'s', out.every((x) => x === 100));
  check('the origin is the first packet', m.originTs === 1000, String(m.originTs));
}

console.log('\n=== two speakers at the same moment are ADDED ===');
{
  const m = createMix();
  m.packet(1000, tone(20, 100));
  m.packet(1000, tone(20, 30));           // same timestamp: they overlap
  const out = samples(m.master());
  check('the master is still 20 ms, not 40', out.length === 20 * 16, String(out.length));
  check('samples are summed, not replaced', out.every((x) => x === 130), String(out[0]));
}

console.log('\n=== overflow is clamped, never wrapped (the crackle bug) ===');
{
  const m = createMix();
  m.packet(0, tone(1, 20000));
  m.packet(0, tone(1, 20000));            // 40000 would wrap to -25536
  check('a loud sum clamps to +32767', samples(m.master())[0] === 32767, String(samples(m.master())[0]));
}
{
  const m = createMix();
  m.packet(0, tone(1, -20000));
  m.packet(0, tone(1, -20000));
  check('a loud negative sum clamps to -32768', samples(m.master())[0] === -32768, String(samples(m.master())[0]));
}

console.log('\n=== speakers at different moments land at the right offsets ===');
{
  const m = createMix();
  m.packet(1000, tone(20, 100));          // 0..20 ms
  m.packet(1100, tone(20, 50));           // 100..120 ms — 80 ms of gap between them
  const out = samples(m.master());
  check('the master spans origin..last packet', out.length === 120 * 16, String(out.length));
  check('the first speaker is at the start', out[0] === 100);
  check('the gap between them is silence', out.slice(20 * 16, 100 * 16).every((x) => x === 0));
  check('the second speaker is at 100 ms, not at 0', out[100 * 16] === 50, String(out[100 * 16]));
}

console.log('\n=== a late joiner is placed, not rebased ===');
{
  const m = createMix();
  m.packet(1000, tone(20, 100));
  m.packet(5000, tone(20, 60));           // joins 4 s later
  const out = samples(m.master());
  check('the master is 4020 ms long', out.length === 4020 * 16, String(out.length));
  check('their audio sits at 4000 ms', out[4000 * 16] === 60, String(out[4000 * 16]));
}

console.log('\n=== partial overlap sums only where it overlaps ===');
{
  const m = createMix();
  m.packet(0, tone(20, 100));             // 0..20
  m.packet(10, tone(20, 30));             // 10..30 — overlaps the second half
  const out = samples(m.master());
  check('the master is 30 ms', out.length === 30 * 16, String(out.length));
  check('0..10 ms is speaker one alone', out.slice(0, 10 * 16).every((x) => x === 100));
  check('10..20 ms is the sum', out.slice(10 * 16, 20 * 16).every((x) => x === 130));
  check('20..30 ms is speaker two alone', out.slice(20 * 16, 30 * 16).every((x) => x === 30));
}

console.log('\n=== nothing captured ===');
{
  const m = createMix();
  check('the master is empty, not a buffer of silence', m.master().length === 0);
  check('there is no origin to report', m.originTs === null);
}

if (failed) { console.error(`\n❌ rtms-mix: ${failed} check(s) FAILED.`); process.exit(1); }
console.log('\n✅ rtms-mix: speakers are summed on one timeline, overlaps add, loud sums clamp instead of wrapping, and a late joiner is placed at its offset.');
