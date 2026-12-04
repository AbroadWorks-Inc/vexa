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

// Runs inside the page. Toolbar buttons only, so no participant name is ever logged.
export function teamsToolbarLabels(): string[] {
  return Array.from(document.querySelectorAll('[role="toolbar"] button'))
    .slice(0, 15)
    .map((b) => {
      const label = (b.getAttribute("aria-label") || b.textContent || "").trim().slice(0, 40);
      const id = b.getAttribute("data-tid") || b.id;
      return id ? `${label} (${id})` : label;
    });
}

export async function postTeamsRecordingNotice(
  page: Page,
  text: string = recordingNotice(),
  // Teams counts the bot admitted when the Leave button shows; Chat is drawn seconds later.
  { findWaitMs = 30_000, openWaitMs = 5_000, pollMs = 1_000 } = {},
): Promise<boolean> {
  let box: { el: Locator; sel: string } | null = null;
  let button: { el: Locator; sel: string } | null = null;
  for (let left = Math.max(1, Math.ceil(findWaitMs / pollMs)); ; ) {
    box = await firstVisible(page, teamsChatComposerSelectors);
    if (!box) button = await firstVisible(page, teamsChatOpenButtonSelectors);
    if (box || button || --left <= 0) break;
    await page.waitForTimeout(pollMs);
  }
  if (!box && !button) {
    const toolbar = await page.evaluate(teamsToolbarLabels).catch(() => [] as string[]);
    log(`[chat] Teams recording notice was not posted: no chat control after ${findWaitMs / 1000}s (toolbar: ${toolbar.join(" | ") || "none"})`);
    return false;
  }
  let opened: Locator | null = null;
  try {
    if (!box) {
      const control = button!; // set: the check above returned when both were missing
      await control.el.click();
      opened = control.el;
      for (const end = Date.now() + openWaitMs; ;) {
        box = await firstVisible(page, teamsChatComposerSelectors);
        if (box || Date.now() >= end) break;
        await page.waitForTimeout(250);
      }
      if (!box) {
        log(`[chat] Teams recording notice was not posted: chat panel did not open (button ${control.sel})`);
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
    return true;
  } finally {
    // Close the panel only if we opened it, posted or not, so the bot's view is left as it was.
    if (opened) await opened.click().catch(() => {});
  }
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
