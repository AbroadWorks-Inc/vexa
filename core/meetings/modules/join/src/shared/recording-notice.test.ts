/**
 * The recording notice comes from BOT_RECORDING_NOTICE when it is set, else the built-in
 * text, and every platform that posts it reads that one function.
 *
 * Run: npx tsx src/shared/recording-notice.test.ts
 */

import { readFileSync } from "fs";
import { RECORDING_NOTICE, recordingNotice } from "./recording-notice";

let passed = 0, failed = 0;
function check(name: string, actual: unknown, expected: unknown) {
  if (actual === expected) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`); failed++; }
}

console.log("\n=== the wording comes from one setting ===");
check("set -> the setting, trimmed", recordingNotice({ BOT_RECORDING_NOTICE: "  New wording, with commas.  " }), "New wording, with commas.");
check("unset -> built-in text", recordingNotice({}), RECORDING_NOTICE);
check("blank -> built-in text, never an empty message", recordingNotice({ BOT_RECORDING_NOTICE: "   " }), RECORDING_NOTICE);
check("built-in text is the agreed disclosure",
  RECORDING_NOTICE.startsWith("Olanote by Olamee Corp is recording this meeting for transcription."), true);

console.log("\n=== every platform posts recordingNotice(), none a fixed copy ===");
for (const file of ["../googlemeet/chat.ts", "../msteams/chat.ts", "../jitsi/chat.ts", "../livekit/join.ts"]) {
  const src = readFileSync(new URL(file, import.meta.url), "utf8");
  check(`${file} uses recordingNotice()`, src.includes("recordingNotice()"), true);
  check(`${file} has no fixed RECORDING_NOTICE`, /\bRECORDING_NOTICE\b/.test(src), false);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
