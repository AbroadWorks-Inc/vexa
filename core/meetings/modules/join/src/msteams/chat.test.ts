/**
 * MS Teams recording-notice chat post.
 *
 * Drives postTeamsRecordingNotice against a small fake Playwright page. The fake follows what a
 * live Teams page did (meeting 2112, 2026-12-04): the bot counts itself admitted when the Leave
 * button appears, and the Chat button shows up only SECONDS later. So the fake's controls can
 * appear after a number of waits, and a single early look must not be the end of it.
 * teamsToolbarLabels, which runs inside the page, is driven against jsdom. No browser.
 *
 * Run: npx tsx src/msteams/chat.test.ts
 */

import { readFileSync } from "fs";
import { JSDOM } from "jsdom";
import { announceTeamsAdmission, postTeamsRecordingNotice, teamsToolbarLabels } from "./chat";
import { RECORDING_NOTICE } from "../shared/recording-notice";
import { teamsChatComposerSelectors, teamsChatOpenButtonSelectors } from "./selectors";

let passed = 0, failed = 0;
function check(name: string, actual: unknown, expected: unknown) {
  if (actual === expected) { console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); passed++; }
  else { console.log(`  \x1b[31mFAIL\x1b[0m  ${name} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`); failed++; }
}

/** A fake page: one Chat button and one composer, found by the first selector of each list.
 *  `buttonAfter` = how many waits pass before the Chat button is drawn (0 = already there). */
function fakePage(opts: {
  hasButton?: boolean; buttonAfter?: number; boxOpen?: boolean; opens?: boolean;
  acceptsText?: boolean; sends?: boolean; toolbar?: string[];
} = {}) {
  const { hasButton = true, buttonAfter = 0, opens = true, acceptsText = true, sends = true, toolbar = [] } = opts;
  const s = { waits: 0, boxVisible: opts.boxOpen ?? false, text: "", buttonClicks: 0, typed: [] as string[], pressed: [] as string[] };
  const button = {
    isVisible: async () => hasButton && s.waits >= buttonAfter,
    click: async () => { s.buttonClicks++; if (opens) s.boxVisible = !s.boxVisible; },
  };
  const box = { isVisible: async () => s.boxVisible, click: async () => {}, innerText: async () => s.text };
  const none = { isVisible: async () => false, click: async () => {}, innerText: async () => "" };
  const page = {
    locator: (sel: string) => ({
      first: () => (sel === teamsChatOpenButtonSelectors[0] ? button : sel === teamsChatComposerSelectors[0] ? box : none),
    }),
    keyboard: {
      insertText: async (t: string) => { s.typed.push(t); if (acceptsText) s.text += t; },
      press: async (k: string) => { s.pressed.push(k); if (k === "Enter" && sends) s.text = ""; },
    },
    waitForTimeout: async () => { s.waits++; },
    evaluate: async () => toolbar,
  };
  return { page: page as any, s };
}

const QUICK = { findWaitMs: 0, openWaitMs: 0 };

/** Run fn and collect what the bot logged. */
async function logsOf(fn: () => Promise<unknown>): Promise<string[]> {
  const logs: string[] = [];
  const orig = console.log; console.log = (m: unknown) => { logs.push(String(m)); };
  try { await fn(); } finally { console.log = orig; }
  return logs;
}

(async () => {
  console.log("\n=== the notice is the shared recording disclosure ===");
  check("same text as Google Meet and LiveKit", RECORDING_NOTICE.startsWith("Olanote by Olamee Corp is recording this meeting for transcription."), true);

  console.log("\n=== Teams draws the Chat button seconds after admission: keep looking ===");
  {
    const { page, s } = fakePage({ buttonAfter: 3 });
    const ok = await postTeamsRecordingNotice(page, RECORDING_NOTICE, { findWaitMs: 30_000, openWaitMs: 0 });
    check("posted once the button appeared (after 3 waits)", ok, true);
    check("typed the notice once", s.typed.length === 1 && s.typed[0] === RECORDING_NOTICE, true);
    check("sent with Enter", s.pressed.join(","), "Enter");
  }
  {
    const { page } = fakePage({ buttonAfter: 1_000 });
    check("gives up when the button never comes within the wait", await postTeamsRecordingNotice(page, RECORDING_NOTICE, { findWaitMs: 5_000, openWaitMs: 0, pollMs: 1_000 }), false);
  }

  console.log("\n=== chat closed: open it, type the notice, send, close it again ===");
  {
    const { page, s } = fakePage();
    check("reports posted", await postTeamsRecordingNotice(page, RECORDING_NOTICE, QUICK), true);
    check("opened, then closed the panel it opened", s.buttonClicks, 2);
  }

  console.log("\n=== chat already open: post without touching the button ===");
  {
    const { page, s } = fakePage({ boxOpen: true });
    check("reports posted", await postTeamsRecordingNotice(page, RECORDING_NOTICE, QUICK), true);
    check("chat button not clicked", s.buttonClicks, 0);
  }

  console.log("\n=== failures are reported, never thrown, and never claimed as posted ===");
  {
    const { page, s } = fakePage({ hasButton: false, toolbar: ["Chat (chat-button)", "Leave (hangup-button)"] });
    let ok: unknown;
    const logs = await logsOf(async () => { ok = await postTeamsRecordingNotice(page, RECORDING_NOTICE, QUICK); });
    check("no chat control -> not posted", ok, false);
    check("nothing typed", s.typed.length, 0);
    check("the log lists what the toolbar showed",
      logs.some((l) => l.includes("no chat control") && l.includes("Chat (chat-button)") && l.includes("Leave (hangup-button)")), true);
  }
  {
    const { page, s } = fakePage({ opens: false });
    check("panel never opened -> not posted", await postTeamsRecordingNotice(page, RECORDING_NOTICE, QUICK), false);
    check("panel never opened -> Chat clicked again to put it back", s.buttonClicks, 2);
  }
  {
    const { page, s } = fakePage({ acceptsText: false });
    check("box ignored the typing -> not posted", await postTeamsRecordingNotice(page, RECORDING_NOTICE, QUICK), false);
    check("Enter not pressed into an empty box", s.pressed.length, 0);
    check("box ignored the typing -> the panel it opened is closed", s.buttonClicks, 2);
  }
  {
    const { page, s } = fakePage({ sends: false });
    check("Enter did not send (box still full) -> not posted", await postTeamsRecordingNotice(page, RECORDING_NOTICE, QUICK), false);
    check("Enter did not send -> the panel it opened is closed", s.buttonClicks, 2);
  }
  {
    const throwing = { locator: () => { throw new Error("page closed"); }, waitForTimeout: async () => {}, evaluate: async () => { throw new Error("page closed"); } } as any;
    let threw = false;
    try { await announceTeamsAdmission(throwing); } catch { threw = true; }
    check("announceTeamsAdmission swallows a page error", threw, false);
  }

  console.log("\n=== teamsToolbarLabels (in the page): toolbar buttons only, never a participant's name ===");
  {
    const dom = new JSDOM(`<!doctype html><body>
      <div role="toolbar">
        <button aria-label="Chat" data-tid="chat-button">Chat</button>
        <button aria-label="People" id="people">People</button>
        <button id="hangup-button" aria-label="Leave"></button>
      </div>
      <div class="tile"><button aria-label="Utpalendu Sarkar, more options"></button></div>
    </body>`);
    (globalThis as any).document = dom.window.document;
    const labels = teamsToolbarLabels();
    check("lists the toolbar buttons with their ids", labels.join(" | "), "Chat (chat-button) | People (people) | Leave (hangup-button)");
    check("leaves out a button outside the toolbar (a participant tile)", labels.some((l) => l.includes("Utpalendu")), false);
    delete (globalThis as any).document;
  }

  console.log("\n=== wiring: index.ts starts the notice after a Teams admission, without waiting ===");
  {
    const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    check("starts announceTeamsAdmission, without waiting, when admitted on teams",
      /if \(admitted && platform === "teams"\) \{\s*void announceTeamsAdmission\(page\);/.test(src), true);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
})();
