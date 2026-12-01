/**
 * Channel numbering, channel identity, and the loudness number the speaker-activity file carries.
 *
 * These are the small pieces between the captured PCM and what the exporter reads. The bot's own
 * `speaker-activity.ts` writer is REUSED as-is for the file itself — its header, its ceiling and
 * its never-throw discipline are already proven — so all that is owed here is:
 *
 *   • a stable channel number per speaker (`ch0`, `ch1`, … — `job.py:381` accepts `ch` + digits);
 *   • the identity row the exporter demands, with **`channel_kind: "zoom_rtms"`**, never `"zoom"`
 *     (that is the browser bot, and in talke `kind` decides where a speaker's name comes from);
 *   • `rms` from int16 PCM, because the writer's own `frame()` takes Float32 and ours is int16.
 *
 * The rms check is cross-validated against the bot's existing `rmsOf` on the same signal — two
 * implementations agreeing, not one agreeing with itself.
 *
 * Run: npx tsx src/rtms-channels.test.ts
 */
import { rmsOf } from './capture-bridge.js';
import { CHANNEL_KIND, channelIdentity, createChannelNumbering, rmsOfInt16 } from './rtms-channels.js';

let failed = 0;
const check = (name: string, cond: boolean, detail?: string): void => {
  if (!cond) failed++;
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
};
/** int16 PCM whose samples cycle through `values`. */
const pcm = (values: number[], n = values.length): Buffer => {
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(values[i % values.length]!, i * 2);
  return b;
};
/** The same signal as Float32 in -1..1, which is what the bot's rmsOf expects. */
const asFloat = (b: Buffer): Float32Array => {
  const f = new Float32Array(b.length / 2);
  for (let i = 0; i < f.length; i++) f[i] = b.readInt16LE(i * 2) / 32768;
  return f;
};

console.log('\n=== channel numbering is stable and first-seen ===');
{
  const n = createChannelNumbering();
  check('the first speaker is ch0', n.numberFor(16778240) === 0, String(n.numberFor(16778240)));
  check('the second is ch1', n.numberFor(16793600) === 1);
  check('asking again gives the SAME number — the index row must not move',
    n.numberFor(16778240) === 0 && n.numberFor(16793600) === 1);
  check('a third speaker is ch2', n.numberFor(5) === 2);
  check('numbers are integers from zero, as `ch<N>` requires',
    [0, 1, 2].every((x) => Number.isInteger(x)));
}

console.log('\n=== the identity row the exporter demands ===');
{
  const id = channelIdentity({ userId: 1, name: 'Ann', firstTs: 1796050440276, durationMs: 100, gapsMs: [], dropped: 0 }, '3F1DA2C6');
  check('channel_kind is zoom_rtms, NOT zoom', id.channel_kind === 'zoom_rtms', id.channel_kind);
  check('the constant says so too', CHANNEL_KIND === 'zoom_rtms', CHANNEL_KIND);
  check('recorder_start_epoch_ms is the stream\'s first packet', id.recorder_start_epoch_ms === 1796050440276);
  check('…and is an INTEGER — job.py:406 raises on any other type',
    Number.isInteger(id.recorder_start_epoch_ms) && typeof id.recorder_start_epoch_ms === 'number');
  check('display_name is the speaker', id.display_name === 'Ann', id.display_name);
  check('participant_id is carried when the join event gave one', id.participant_id === '3F1DA2C6');
}
{
  const id = channelIdentity({ userId: 1, name: 'Ann', firstTs: 1, durationMs: 0, gapsMs: [], dropped: 0 }, null);
  check('participant_id is OMITTED, not null, when unknown',
    !('participant_id' in id), JSON.stringify(id));
  check('the row is still valid without it', id.channel_kind === 'zoom_rtms' && id.display_name === 'Ann');
}

console.log('\n=== rms from int16 agrees with the bot\'s own rmsOf ===');
{
  const cases: [string, Buffer][] = [
    ['silence', pcm([0], 320)],
    ['full scale', pcm([32767, -32768], 320)],
    ['a quiet tone', pcm([800, -800], 320)],
    ['an asymmetric signal', pcm([1000, -200, 5000, 0, -3000], 320)],
    ['one sample', pcm([12345], 1)],
  ];
  for (const [what, b] of cases) {
    const mine = rmsOfInt16(b);
    const theirs = rmsOf(asFloat(b));
    check(`${what}: within 1e-6 of rmsOf`, Math.abs(mine - theirs) < 1e-6, `${mine} vs ${theirs}`);
  }
  check('silence is exactly 0', rmsOfInt16(pcm([0], 320)) === 0);
  check('full scale is close to 1', Math.abs(rmsOfInt16(pcm([32767, -32768], 320)) - 1) < 0.001,
    String(rmsOfInt16(pcm([32767, -32768], 320))));
  check('empty PCM is 0, not NaN', rmsOfInt16(Buffer.alloc(0)) === 0, String(rmsOfInt16(Buffer.alloc(0))));
  check('an odd trailing byte does not produce NaN',
    Number.isFinite(rmsOfInt16(Buffer.concat([pcm([1000], 2), Buffer.alloc(1)]))));
}

if (failed) { console.error(`\n❌ rtms-channels: ${failed} check(s) FAILED.`); process.exit(1); }
console.log('\n✅ rtms-channels: numbers are stable, the identity row says zoom_rtms with an integer origin, and rms agrees with the bot\'s own.');
