/**
 * Post the recording notice into MS Teams chat once the bot is admitted.
 *
 * Teams' composer is a rich-text editor that ignores text set on the element, so the
 * notice is typed through Playwright's keyboard. The box is read back twice: holding the
 * text proves Teams took the typing, and empty after Enter proves it was sent. A missing
 * chat control is reported and does not fail the join.
 */
import type { Locator, Page } from "playwright";
import { log } from "../_host";
import { recordingNotice } from "../shared/recording-notice";
import { teamsChatComposerSelectors, teamsChatOpenButtonSelectors } from "./selectors";

async function firstVisible(page: Page, selectors: string[]): Promise<{ el: Locator; sel: string } | null> {
  for (const sel of selectors) {
    try {
      const el = page.locator(sel).first();
      if (await el.isVisible()) return { el, sel };
    } catch { /* a selector this Teams build cannot parse or find */ }
  }
  return null;
}

export async function postTeamsRecordingNotice(
  page: Page,
  text: string = recordingNotice(),
  openWaitMs = 5000,
): Promise<boolean> {
  let box = await firstVisible(page, teamsChatComposerSelectors);
  let opened: Locator | null = null;
  if (!box) {
    const button = await firstVisible(page, teamsChatOpenButtonSelectors);
    if (!button) {
      log("[chat] Teams recording notice was not posted: no chat control");
      return false;
    }
    await button.el.click();
    opened = button.el;
    for (const end = Date.now() + openWaitMs; ;) {
      box = await firstVisible(page, teamsChatComposerSelectors);
      if (box || Date.now() >= end) break;
      await page.waitForTimeout(250);
    }
    if (!box) {
      log(`[chat] Teams recording notice was not posted: chat panel did not open (button ${button.sel})`);
      return false;
    }
  }

  await box.el.click();
  await page.keyboard.insertText(text);
  if (!(await box.el.innerText()).trim()) {
    log(`[chat] Teams recording notice was not posted: the chat box did not take the text (${box.sel})`);
    return false;
  }
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1000);
  if ((await box.el.innerText()).trim()) {
    log(`[chat] Teams recording notice was not posted: Enter did not send it (${box.sel})`);
    return false;
  }
  log(`[chat] posted Teams recording notice (${box.sel})`);
  // Close the panel only if we opened it, so the meeting view is left as it was.
  if (opened) await opened.click().catch(() => {});
  return true;
}

// Called only after Teams admission. Never throws: the bot is already in the meeting,
// and a chat miss must not turn that into a failed join.
export async function announceTeamsAdmission(page: Page): Promise<void> {
  try {
    await postTeamsRecordingNotice(page);
  } catch (err: any) {
    log(`[chat] Teams recording notice failed: ${err?.message ?? err}`);
  }
}
