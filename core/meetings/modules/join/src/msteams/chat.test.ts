/**
 * MS Teams recording-notice chat post.
 *
 * Drives postTeamsRecordingNotice against a small fake Playwright page: the Teams
 * composer is a rich-text editor, so the notice is typed through the keyboard and
 * the box is read back before and after Enter. No browser.
 *
 * Run: npx tsx src/msteams/chat.test.ts
 */

import { readFileSync } from "fs";
import { announceTeamsAdmission, postTeamsRecordingNotice } from "./chat";
import { RECORDING_NOTICE } from "../shared/recording-notice";
import { teamsChatComposerSelectors, teamsChatOpenButtonSelectors } from "./selectors";

let passed = 0, failed = 0;
function check(name: string, actual: unknown, expected: unknown) {
  if (actual === expected) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`); failed++; }
}

/** A fake page: one chat button and one composer, found by the first selector of each list. */
function fakePage(opts: { hasButton?: boolean; boxOpen?: boolean; acceptsText?: boolean; sends?: boolean } = {}) {
  const { hasButton = true, acceptsText = true, sends = true } = opts;
  const s = { boxVisible: opts.boxOpen ?? false, text: "", buttonClicks: 0, typed: [] as string[], pressed: [] as string[] };
  const button = {
    isVisible: async () => hasButton,
    click: async () => { s.buttonClicks++; s.boxVisible = !s.boxVisible; },
  };
  const box = {
    isVisible: async () => s.boxVisible,
    click: async () => {},
    innerText: async () => s.text,
  };
  const none = { isVisible: async () => false, click: async () => {}, innerText: async () => "" };
  const page = {
    locator: (sel: string) => ({
      first: () => (sel === teamsChatOpenButtonSelectors[0] ? button : sel === teamsChatComposerSelectors[0] ? box : none),
    }),
    keyboard: {
      insertText: async (t: string) => { s.typed.push(t); if (acceptsText) s.text += t; },
      press: async (k: string) => { s.pressed.push(k); if (k === "Enter" && sends) s.text = ""; },
    },
    waitForTimeout: async () => {},
  };
  return { page: page as any, s };
}

(async () => {
  console.log("\n=== the notice is the shared recording disclosure ===");
  check("same text as Google Meet and LiveKit", RECORDING_NOTICE.startsWith("Olanote by Olamee Corp is recording this meeting for transcription."), true);

  console.log("\n=== chat closed: open it, type the notice, send, close it again ===");
  {
    const { page, s } = fakePage();
    const ok = await postTeamsRecordingNotice(page, RECORDING_NOTICE, 0);
    check("reports posted", ok, true);
    check("typed the notice once", s.typed.length === 1 && s.typed[0] === RECORDING_NOTICE, true);
    check("sent with Enter", s.pressed.join(","), "Enter");
    check("opened, then closed the panel it opened", s.buttonClicks, 2);
  }

  console.log("\n=== chat already open: post without touching the button ===");
  {
    const { page, s } = fakePage({ boxOpen: true });
    check("reports posted", await postTeamsRecordingNotice(page, RECORDING_NOTICE, 0), true);
    check("chat button not clicked", s.buttonClicks, 0);
  }

  console.log("\n=== failures are reported, never thrown, and never claimed as posted ===");
  {
    const { page, s } = fakePage({ hasButton: false });
    check("no chat control -> not posted", await postTeamsRecordingNotice(page, RECORDING_NOTICE, 0), false);
    check("nothing typed", s.typed.length, 0);
  }
  {
    const { page, s } = fakePage({ acceptsText: false });
    check("box ignored the typing -> not posted", await postTeamsRecordingNotice(page, RECORDING_NOTICE, 0), false);
    check("Enter not pressed into an empty box", s.pressed.length, 0);
  }
  {
    const { page } = fakePage({ sends: false });
    check("Enter did not send (box still full) -> not posted", await postTeamsRecordingNotice(page, RECORDING_NOTICE, 0), false);
  }
  {
    const throwing = { locator: () => { throw new Error("page closed"); } } as any;
    let threw = false;
    try { await announceTeamsAdmission(throwing); } catch { threw = true; }
    check("announceTeamsAdmission swallows a page error", threw, false);
  }

  console.log("\n=== wiring: index.ts posts the notice after a Teams admission ===");
  {
    const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    // Started without waiting: audio capture begins only after joinMeeting returns.
    check("starts announceTeamsAdmission, without waiting, when admitted on teams",
      /if \(admitted && platform === "teams"\) \{\s*void announceTeamsAdmission\(page\);/.test(src), true);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();
