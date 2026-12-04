/**
 * Jitsi recording-notice chat post.
 *
 * Drives jitsiChatSend — the function page.evaluate serializes into the page — against a
 * fake `APP` global, and postJitsiRecordingNotice against a fake page. No browser.
 *
 * Run: npx tsx src/jitsi/chat.test.ts
 */

import { readFileSync } from "fs";
import { announceJitsiAdmission, jitsiChatSend, postJitsiRecordingNotice } from "./chat";
import { RECORDING_NOTICE } from "../shared/recording-notice";

let passed = 0, failed = 0;
function check(name: string, actual: unknown, expected: unknown) {
  if (actual === expected) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`); failed++; }
}

/** A fake Jitsi app: sendTextMessage records the text and, like Jitsi, echoes it into the chat state. */
function fakeApp(opts: { echo?: boolean; store?: boolean } = {}) {
  const { echo = true, store = true } = opts;
  const sent: string[] = [];
  const messages: Array<{ message: string }> = [];
  (globalThis as any).APP = {
    conference: { _room: { sendTextMessage: (t: string) => { sent.push(t); if (echo) messages.push({ message: t }); } } },
    ...(store ? { store: { getState: () => ({ "features/chat": { messages } }) } } : {}),
  };
  return { sent };
}

const pageRunning = (fn: (t: string) => unknown) => ({ evaluate: async (f: any, arg: string) => f(arg), waitForTimeout: async () => {} }) as any;

(async () => {
  console.log("\n=== in the page: send through Jitsi's own API, confirm from its chat state ===");
  {
    const { sent } = fakeApp();
    const r = jitsiChatSend(RECORDING_NOTICE);
    check("sent once, the shared notice", sent.length === 1 && sent[0] === RECORDING_NOTICE, true);
    check("confirmed in the chat state", r, "confirmed");
  }
  {
    fakeApp({ echo: false });
    check("sent but not seen in the chat state -> unconfirmed", jitsiChatSend(RECORDING_NOTICE), "unconfirmed");
  }
  {
    fakeApp({ store: false });
    check("no chat state to read -> unconfirmed, still sent", jitsiChatSend(RECORDING_NOTICE), "unconfirmed");
  }
  {
    (globalThis as any).APP = undefined;
    check("no Jitsi API -> not sent", jitsiChatSend(RECORDING_NOTICE), "no api");
  }
  {
    (globalThis as any).APP = { conference: { _room: { sendTextMessage: () => { throw new Error("not joined"); } } } };
    check("API throws -> not sent, no throw", jitsiChatSend(RECORDING_NOTICE), "no api");
  }

  console.log("\n=== from the bot: report the outcome, never throw ===");
  {
    fakeApp();
    check("confirmed -> posted", await postJitsiRecordingNotice(pageRunning(jitsiChatSend)), true);
  }
  {
    fakeApp({ echo: false });
    check("unconfirmed -> still reported as sent", await postJitsiRecordingNotice(pageRunning(jitsiChatSend)), true);
  }
  {
    (globalThis as any).APP = undefined;
    check("no API -> not posted", await postJitsiRecordingNotice(pageRunning(jitsiChatSend)), false);
  }
  {
    const broken = { evaluate: async () => { throw new Error("page closed"); } } as any;
    let threw = false;
    try { await announceJitsiAdmission(broken); } catch { threw = true; }
    check("announceJitsiAdmission swallows a page error", threw, false);
  }

  console.log("\n=== wiring: index.ts posts the notice after a Jitsi admission ===");
  {
    const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    check("calls announceJitsiAdmission when admitted on jitsi",
      /if \(admitted && platform === "jitsi"\) \{\s*await announceJitsiAdmission\(page\);/.test(src), true);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();
