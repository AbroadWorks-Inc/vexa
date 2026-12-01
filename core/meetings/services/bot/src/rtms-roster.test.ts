/**
 * Who was in the meeting — built from Zoom's join events, which are NOT a roster snapshot.
 *
 * Measured 2026-11-30: `msg_type 6` / `event_code 4` arrives once PER JOIN, carrying only the
 * person who just arrived — two participants produced two separate events, each listing one name.
 * And no leave event is ever sent, not even when the host ends the meeting. So the roster only
 * grows, and it has to be ACCUMULATED; an implementation that treats each event as the current
 * room would show one participant for the whole meeting.
 *
 * The other half is defensive: audio can arrive for a `user_id` no join event mentioned. Every
 * packet carries `user_name`, so a channel is never nameless just because an event was missed.
 *
 * Run: npx tsx src/rtms-roster.test.ts
 */
import { createRoster } from './rtms-roster.js';

let failed = 0;
const check = (name: string, cond: boolean, detail?: string): void => {
  if (!cond) failed++;
  console.log(`  ${cond ? '✅' : '❌'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
};

console.log('\n=== join events ACCUMULATE — they are not snapshots ===');
{
  const r = createRoster();
  // Exactly the two events Zoom sent on 2026-11-30, three and a half minutes apart.
  r.joined([{ user_id: 16778240, user_name: 'Utpalendu Sarkar', participant_uuid: '3F1DA2C6' }]);
  r.joined([{ user_id: 16793600, user_name: 'Utpalendu Sarkar', participant_uuid: 'E6410421' }]);
  check('both people are present, not just the last event', r.all().length === 2, String(r.all().length));
  check('the first person was not overwritten',
    r.all().some((p) => p.userId === 16778240) && r.all().some((p) => p.userId === 16793600));
  check('participant_uuid is kept — it is the index row\'s participant_id',
    r.all().find((p) => p.userId === 16778240)?.participantId === '3F1DA2C6');
}

console.log('\n=== one event may carry several people (shape allows it) ===');
{
  const r = createRoster();
  r.joined([
    { user_id: 1, user_name: 'Ann', participant_uuid: 'A' },
    { user_id: 2, user_name: 'Bob', participant_uuid: 'B' },
  ]);
  check('both are recorded', r.all().length === 2);
}

console.log('\n=== a repeated join does not duplicate the person ===');
{
  const r = createRoster();
  r.joined([{ user_id: 1, user_name: 'Ann', participant_uuid: 'A' }]);
  r.joined([{ user_id: 1, user_name: 'Ann', participant_uuid: 'A' }]);
  check('one entry, not two', r.all().length === 1, String(r.all().length));
}

console.log('\n=== audio for an unannounced user_id still gets a name ===');
{
  const r = createRoster();
  r.heard(99, 'Carla');                       // a packet arrived; no join event ever mentioned 99
  check('the speaker is in the roster', r.all().length === 1);
  check('named from the packet', r.all()[0]?.name === 'Carla', r.all()[0]?.name);
  check('no participant_id, because no join event carried one', r.all()[0]?.participantId === null);
  check('nameFor() answers for a channel index row', r.nameFor(99) === 'Carla');
}

console.log('\n=== the join event is the better source when both exist ===');
{
  const r = createRoster();
  r.heard(1, 'Ann');
  r.joined([{ user_id: 1, user_name: 'Ann Smith', participant_uuid: 'A' }]);
  check('the join event name wins over the packet name', r.nameFor(1) === 'Ann Smith', r.nameFor(1) ?? '');
  check('and it gains the participant_id', r.all()[0]?.participantId === 'A');
  // The reverse order must not undo it: packets keep arriving after the join event.
  r.heard(1, 'Ann');
  check('a later packet does not overwrite the join-event name', r.nameFor(1) === 'Ann Smith', r.nameFor(1) ?? '');
}

console.log('\n=== nothing heard, nothing joined ===');
{
  const r = createRoster();
  check('the roster is empty, not a phantom entry', r.all().length === 0);
  check('nameFor an unknown id is null, never an empty string that reads as a name',
    r.nameFor(5) === null);
}

if (failed) { console.error(`\n❌ rtms-roster: ${failed} check(s) FAILED.`); process.exit(1); }
console.log('\n✅ rtms-roster: joins accumulate, a repeat is not a duplicate, an unannounced speaker is still named, and the join event wins.');
