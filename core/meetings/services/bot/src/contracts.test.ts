/**
 * The lifecycle machine's ONE rule, including the edge the table cannot hold.
 *
 * `LIFECYCLE_TRANSITIONS` is keyed by `BotStatus`, so it says nothing about the event that OPENS
 * a record — and meeting-api allows exactly one (`LEGAL_TRANSITIONS`, `None: {JOINING}`), 409ing
 * every other. That gap was invisible here because four separate test helpers re-implemented the
 * rule as `i === 0 || …`, each skipping the first event; a Zoom pod that reported `failed` from
 * nothing therefore passed every check we had and was refused only in production.
 *
 * Run: npx tsx src/contracts.test.ts
 */
import { assertLegalTransition, canFollow, isLegalSequence, FIRST_STATUS } from './contracts.js';

let failed = 0;
const check = (name: string, cond: boolean, detail?: string): void => {
  if (cond) { console.log(`  ✅ ${name}`); return; }
  failed++; console.error(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`);
};
const throws = (fn: () => void): boolean => {
  try { fn(); return false; } catch { return true; }
};

console.log('\n=== what may OPEN a record ===');
{
  check('joining opens a record', canFollow(undefined, FIRST_STATUS));
  check('failed does not', !canFollow(undefined, 'failed'));
  check('active does not', !canFollow(undefined, 'active'));
  check('awaiting_admission does not', !canFollow(undefined, 'awaiting_admission'));
}

console.log('\n=== what may FOLLOW ===');
{
  check('joining → active', canFollow('joining', 'active'));
  check('joining → failed', canFollow('joining', 'failed'));
  check('active → completed', canFollow('active', 'completed'));
  check('active → awaiting_admission is backwards', !canFollow('active', 'awaiting_admission'));
  check('nothing follows a terminal', !canFollow('failed', 'active') && !canFollow('completed', 'active'));
  // meeting-api answers a redelivery of the CURRENT status 200, not 409 (machine.py, the
  // LIFECYCLE-409 fix), so a repeat is not an illegal transition.
  check('a repeat is a redelivery, not a transition', canFollow('active', 'active'));
}

console.log('\n=== the refusal both emit paths use ===');
{
  check('an illegal opener throws', throws(() => assertLegalTransition(undefined, 'failed')));
  check('a legal opener does not', !throws(() => assertLegalTransition(undefined, 'joining')));
  check('an illegal step throws', throws(() => assertLegalTransition('completed', 'active')));
  check('the message names both ends', (() => {
    try { assertLegalTransition(undefined, 'active'); return false; }
    catch (e) { return /none/.test(String(e)) && /active/.test(String(e)); }
  })());
}

console.log('\n=== whole records ===');
{
  check('a capture', isLegalSequence(['joining', 'active', 'completed']));
  check('a lobby wait that fails', isLegalSequence(['joining', 'awaiting_admission', 'failed']));
  check('a give-up', isLegalSequence(['joining', 'failed']));
  check('a record that never opened', !isLegalSequence(['failed']));
  check('a pod that emitted nothing is not a refusal', isLegalSequence([]));
}

if (failed) { console.error(`\n❌ contracts: ${failed} check(s) FAILED.`); process.exit(1); }
console.log('\n✅ contracts: one rule, the opening edge included.');
