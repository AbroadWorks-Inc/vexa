/**
 * Post the recording notice into Jitsi chat once the bot is admitted.
 *
 * Sent through the conference's own `sendTextMessage` (lib-jitsi-meet), the same call
 * jitsi-capture's sendJitsiChatMessage makes: no chat panel or selectors are involved.
 * The bot's own message comes back from the server into Jitsi's chat state (messageType
 * 'local', see jitsi-capture/jitsi-chat.ts), so it is looked for there after a short wait.
 * A missing API is reported and does not fail the join.
 */
import type { Page } from "playwright";
import { log } from "../_host";
import { recordingNotice } from "../shared/recording-notice";

// Runs INSIDE the page via page.evaluate. Self-contained: `APP` and `text` only.
export function jitsiChatSend(text: string): "sent" | "no api" {
  try {
    const room = (globalThis as any).APP?.conference?._room;
    if (!room?.sendTextMessage) return "no api";
    room.sendTextMessage(text);
    return "sent";
  } catch {
    return "no api";
  }
}

// Runs INSIDE the page via page.evaluate. True once the message is in Jitsi's chat state.
export function jitsiChatSeen(text: string): boolean {
  try {
    const msgs = (globalThis as any).APP?.store?.getState?.()?.["features/chat"]?.messages;
    return Array.isArray(msgs) && msgs.some((m: any) => m?.message === text);
  } catch {
    return false;
  }
}

export async function postJitsiRecordingNotice(
  page: Page,
  text: string = recordingNotice(),
  confirmWaitMs = 1500,
): Promise<boolean> {
  if ((await page.evaluate(jitsiChatSend, text)) !== "sent") {
    log("[chat] Jitsi recording notice was not posted: no conference chat API");
    return false;
  }
  await page.waitForTimeout(confirmWaitMs);
  const seen = await page.evaluate(jitsiChatSeen, text);
  log(`[chat] posted Jitsi recording notice (${seen ? "confirmed" : "unconfirmed"})`);
  return true;
}

// Called only after Jitsi admission. Never throws: the bot is already in the meeting,
// and a chat miss must not turn that into a failed join.
export async function announceJitsiAdmission(page: Page): Promise<void> {
  try {
    await postJitsiRecordingNotice(page);
  } catch (err: any) {
    log(`[chat] Jitsi recording notice failed: ${err?.message ?? err}`);
  }
}
