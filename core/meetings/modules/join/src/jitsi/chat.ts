/**
 * Post the recording notice into Jitsi chat once the bot is admitted.
 *
 * Sent through the conference's own `sendTextMessage` (lib-jitsi-meet), the same call
 * jitsi-capture's sendJitsiChatMessage makes: no chat panel or selectors are involved.
 * Jitsi echoes a sent message into its chat state, so finding it there confirms the send.
 * A missing API is reported and does not fail the join.
 */
import type { Page } from "playwright";
import { log } from "../_host";
import { recordingNotice } from "../shared/recording-notice";

export type JitsiChatSendResult = "confirmed" | "unconfirmed" | "no api";

// Runs INSIDE the page via page.evaluate. Self-contained: `APP` and `text` only.
export function jitsiChatSend(text: string): JitsiChatSendResult {
  try {
    const app = (globalThis as any).APP;
    const room = app?.conference?._room;
    if (!room?.sendTextMessage) return "no api";
    room.sendTextMessage(text);
    const msgs = app?.store?.getState?.()?.["features/chat"]?.messages;
    return Array.isArray(msgs) && msgs.some((m: any) => m?.message === text) ? "confirmed" : "unconfirmed";
  } catch {
    return "no api";
  }
}

export async function postJitsiRecordingNotice(page: Page, text: string = recordingNotice()): Promise<boolean> {
  const result = (await page.evaluate(jitsiChatSend, text)) as JitsiChatSendResult;
  if (result === "no api") {
    log("[chat] Jitsi recording notice was not posted: no conference chat API");
    return false;
  }
  log(`[chat] posted Jitsi recording notice (${result})`);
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
