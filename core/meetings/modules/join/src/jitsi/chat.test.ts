/**
 * Jitsi recording-notice chat post.
 *
 * jitsiChatSend and jitsiChatSeen run inside the page via page.evaluate; here they run against a
 * fake `APP` global whose server echo — our own message coming back into Jitsi's chat state as a
 * 'local' message — arrives only when time passes, as it does live. No browser.
 *
 * Run: npx tsx src/jitsi/chat.test.ts
 */

import { readFileSync } from "fs";
import { announceJitsiAdmission, jitsiChatSeen, jitsiChatSend, postJitsiRecordingNotice } from "./chat";
import { RECORDING_NOTICE } from "../shared/recording-notice";

let passed = 0, failed = 0;
function check(name: string, actual: unknown, expected: unknown) {
  if (actual === expected) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`); failed++; }
}

/** A fake Jitsi: a sent message reaches the chat state only on the next tick of time. */
function fakeJitsi(opts: { echo?: boolean } = {}) {
  const { echo = true } = opts;
  const sent: string[] = [];
  const pending: string[] = [];
  const messages: Array<{ message: string; messageType: string }> = [];
  (globalThis as any).APP = {
    conference: { _room: { sendTextMessage: (t: string) => { sent.push(t); if (echo) pending.push(t); } } },
    store: { getState: () => ({ "features/chat": { messages } }) },
  };
  const page = {
    evaluate: async (f: any, arg: string) => f(arg),
    waitForTimeout: async () => { for (const t of pending.splice(0)) messages.push({ message: t, messageType: "local" }); },
  } as any;
  return { sent, page };
}

(async () => {
  console.log("\n=== in the page: send through Jitsi's own API ===");
  {
    const { sent } = fakeJitsi();
    check("sent", jitsiChatSend(RECORDING_NOTICE), "sent");
    check("sent once, the shared notice", sent.length === 1 && sent[0] === RECORDING_NOTICE, true);
    check("not yet in the chat state at the moment of sending", jitsiChatSeen(RECORDING_NOTICE), false);
  }
  {
    (globalThis as any).APP = undefined;
    check("no Jitsi API -> not sent", jitsiChatSend(RECORDING_NOTICE), "no api");
  }
  {
    (globalThis as any).APP = { conference: { _room: { sendTextMessage: () => { throw new Error("not joined"); } } } };
    check("API throws -> not sent, no throw", jitsiChatSend(RECORDING_NOTICE), "no api");
  }
  {
    (globalThis as any).APP = undefined;
    check("no chat state -> not seen, no throw", jitsiChatSeen(RECORDING_NOTICE), false);
  }

  console.log("\n=== from the bot: confirm only after the echo has had time to arrive ===");
  {
    const { page } = fakeJitsi();
    const logs: string[] = [];
    const orig = console.log; console.log = (m: string) => { logs.push(String(m)); };
    const ok = await postJitsiRecordingNotice(page, RECORDING_NOTICE, 0);
    console.log = orig;
    check("posted", ok, true);
    check("logged as confirmed (echo arrived during the wait)", logs.some((l) => l.includes("posted Jitsi recording notice (confirmed)")), true);
  }
  {
    const { page } = fakeJitsi({ echo: false });
    check("never echoed -> still posted (sent), logged unconfirmed", await postJitsiRecordingNotice(page, RECORDING_NOTICE, 0), true);
  }
  {
    const { page } = fakeJitsi();
    (globalThis as any).APP = undefined;
    check("no API -> not posted", await postJitsiRecordingNotice(page, RECORDING_NOTICE, 0), false);
  }
  {
    const broken = { evaluate: async () => { throw new Error("page closed"); } } as any;
    let threw = false;
    try { await announceJitsiAdmission(broken); } catch { threw = true; }
    check("announceJitsiAdmission swallows a page error", threw, false);
  }

  console.log("\n=== wiring: index.ts starts the notice after a Jitsi admission, without waiting ===");
  {
    const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    check("starts announceJitsiAdmission, without waiting, when admitted on jitsi",
      /if \(admitted && platform === "jitsi"\) \{\s*void announceJitsiAdmission\(page\);/.test(src), true);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();
