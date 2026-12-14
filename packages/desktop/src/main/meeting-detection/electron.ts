// Meeting detection wired to Electron: the card in the corner of the screen,
// the switch in the app's data folder, and a short record of what it asked.
// One call for any Electron app.

import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

import { nativeImage, Notification } from "electron";

import { systemAudioUsable } from "../system-audio";
import { MeetingPromptCard } from "./card";
import {
  MeetingDetection,
  MeetingDetectionStore,
  ownAppRoot,
  type MeetingDetectionOptions,
  type MeetingNotice,
  type ShownPrompt,
} from "./index";
import type { MeetingWords } from "./words";

/** The record of what detection asked, kept under this size (with one older file beside it). */
const LOG_MAX_BYTES = 256 * 1024;

/**
 * Lines appended to `meeting-detection.log` in `dir`, with the time. Lines
 * name the call app (its id) and what happened, nothing about the call.
 */
export function meetingDetectionFileLog(dir: string): (message: string, error?: unknown) => void {
  const path = join(dir, "meeting-detection.log");
  return (message, error) => {
    try {
      mkdirSync(dir, { recursive: true });
      try {
        if (statSync(path).size > LOG_MAX_BYTES) renameSync(path, `${path}.old`);
      } catch {
        // No file yet.
      }
      const detail =
        error === undefined ? "" : ` ${error instanceof Error ? error.message : String(error)}`;
      appendFileSync(path, `${new Date().toISOString()} ${message}${detail}\n`, { mode: 0o600 });
    } catch {
      // A full disk or a missing folder never stops detection.
    }
  };
}

/**
 * A notification in the system's list, or null where the system has none.
 * Kept until withdrawn, so its click still comes back to the app.
 */
export function postMeetingNotice(notice: MeetingNotice): ShownPrompt | null {
  if (!Notification.isSupported()) return null;
  const notification = new Notification({ title: notice.title, body: notice.body });
  notification.on("click", () => notice.click());
  notification.show();
  return { close: () => notification.close() };
}

export interface CreateMeetingDetectionOptions {
  /**
   * The bundled audio helper (named by `systemAudioHelperName()`), the same
   * one that records the computer's audio, or null when the app has none.
   */
  helperPath: string | null;
  /** The app's id (its macOS bundle id), which its own processes' ids start with. */
  appId: string;
  /** Where the switch is kept: `app.getPath("userData")`. */
  dataDir: string;
  /** Where the record of what detection asked goes: `app.getPath("logs")`. None by default. */
  logDir?: string;
  /** The app's icon on the card: a PNG. None by default. */
  iconPath?: string;
  /** The card's words, in the app's language; read each time a card shows. English by default. */
  words?: () => MeetingWords;
  /**
   * System notifications beside the card when the meeting seems over, and
   * when its recording stopped by itself. On by default.
   */
  notify?: boolean;
  /** The person chose to record or stop: bring the app's window up, opening it if it is closed. */
  reveal(): void;
  /**
   * Of the pages that take the person's choices, the one that records. None
   * waits for another page. The newest by default.
   */
  chooseTarget?: MeetingDetectionOptions["chooseTarget"];
  /**
   * Reminders before the active account's calendar meetings, with one click
   * to join and start recording. None by default.
   */
  calendar?: MeetingDetectionOptions["calendar"];
  /** A recording didn't stop when the person chose Stop: show the account whose page records. */
  revealPage?: MeetingDetectionOptions["revealPage"];
  /** The account a recording page belongs to, for the stop card; null when there is only one. */
  describePage?: MeetingDetectionOptions["describePage"];
  /** A page started or stopped recording. */
  recordingChanged?: MeetingDetectionOptions["recordingChanged"];
  /**
   * Since when the computer audio being recorded has been silent, or null
   * when none is: `SystemAudioCaptures.quietSince`. Without it, a call left
   * on the microphone after its calendar meeting is never asked about.
   */
  audioQuietSince?: MeetingDetectionOptions["audioQuietSince"];
  /** How long a recording page has to say it stopped. {@link STOP_CONFIRM_MS} by default. */
  stopConfirmMs?: number;
  log?: (message: string, error?: unknown) => void;
}

/**
 * Meeting detection for an Electron app. Answer the page with
 * `handleMeetingDetectionIpc`, call `start()` once the app is ready and
 * `shutdown()` as it quits.
 */
export function createMeetingDetection(options: CreateMeetingDetectionOptions): MeetingDetection {
  const file = options.logDir ? meetingDetectionFileLog(options.logDir) : null;
  const log = (message: string, error?: unknown) => {
    file?.(message, error);
    options.log?.(message, error);
  };
  let icon: string | null | undefined;
  const iconPath = options.iconPath;
  return new MeetingDetection({
    helperPath: options.helperPath,
    available: systemAudioUsable(options.helperPath),
    own: {
      pid: process.pid,
      bundlePrefix: options.appId,
      root: ownAppRoot(process.execPath, process.platform),
      platform: process.platform,
    },
    store: new MeetingDetectionStore(options.dataDir),
    ...(options.notify === false ? {} : { notify: postMeetingNotice }),
    ...(options.words ? { words: options.words } : {}),
    view: new MeetingPromptCard({
      platform: process.platform,
      log,
      ...(options.words ? { words: options.words } : {}),
      icon: () => {
        if (icon === undefined) {
          const image = iconPath ? nativeImage.createFromPath(iconPath) : null;
          icon = image && !image.isEmpty() ? image.resize({ width: 64 }).toDataURL() : null;
        }
        return icon;
      },
    }),
    reveal: options.reveal,
    ...(options.chooseTarget ? { chooseTarget: options.chooseTarget } : {}),
    ...(options.calendar ? { calendar: options.calendar } : {}),
    ...(options.revealPage ? { revealPage: options.revealPage } : {}),
    ...(options.describePage ? { describePage: options.describePage } : {}),
    ...(options.recordingChanged ? { recordingChanged: options.recordingChanged } : {}),
    ...(options.audioQuietSince ? { audioQuietSince: options.audioQuietSince } : {}),
    ...(options.stopConfirmMs !== undefined ? { stopConfirmMs: options.stopConfirmMs } : {}),
    log,
  });
}
