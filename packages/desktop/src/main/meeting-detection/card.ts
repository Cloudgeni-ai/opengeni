// The card that asks whether to record a call: a small window in the top
// right corner of the screen the person is on, above full-screen apps, that
// never takes the keyboard from the call. The app's own window, not a system
// notification, so Focus and Do Not Disturb don't hide it.

import { BrowserWindow, screen } from "electron";

import type { MeetingPrompt, MeetingPromptOutcome, MeetingPromptView, ShownPrompt } from "./index";
import { promptText } from "./index";
import { MEETING_CARD_HTML, MEETING_CARD_MARGIN } from "./card-page";
import { ENGLISH_MEETING_WORDS, type MeetingWords } from "./words";
import {
  FLOATING_PAGE_ANSWER_MS,
  floatingPageThrottled,
  pageAnswer,
  showOrRebuild,
  warnFloatingWindow,
  watchFloatingPage,
  type FloatingWindowLog,
} from "../floating-window";

/** The window's width, with room for the card's shadow. */
const WIDTH = 360 + MEETING_CARD_MARGIN * 2;
const MIN_HEIGHT = 96;
const MAX_HEIGHT = 320;

/** The window height for what the page measured. */
function cardHeight(measured: unknown): number {
  return Math.min(
    MAX_HEIGHT,
    Math.max(MIN_HEIGHT, typeof measured === "number" ? measured : MIN_HEIGHT),
  );
}
/**
 * How long a question to record, or the note that a call is being recorded,
 * stays up; hovering holds it. A question to stop stays until it is
 * answered, or the recording stops.
 */
export const MEETING_CARD_TIMEOUT_MS = 45_000;
/** How often the card looks whether the pointer is on it, which holds it. */
const POINTER_MS = 200;
/** How often a reminder that waits says again when its meeting started ("Started 2 min ago"). */
const RETELL_MS = 15_000;

const ACTIONS = { act: "chosen", dismiss: "dismissed", expire: "expired" } as const;

/** What the card's page answered (`action/token`): the outcome, and for which question. */
export function cardAnswer(
  answer: unknown,
): { outcome: MeetingPromptOutcome; token: number } | null {
  if (typeof answer !== "string") return null;
  const [name = "", token = ""] = answer.split("/");
  const outcome = ACTIONS[name as keyof typeof ACTIONS];
  const value = Number(token);
  return outcome && Number.isInteger(value) && value > 0 ? { outcome, token: value } : null;
}

/** Where the window goes: the top right of the work area, the card's edges clear of the screen's. */
export function cardBounds(
  area: { x: number; y: number; width: number; height: number },
  height: number,
): { x: number; y: number; width: number; height: number } {
  return {
    x: Math.round(area.x + area.width - WIDTH),
    y: Math.round(area.y),
    width: WIDTH,
    height,
  };
}

export interface MeetingPromptCardOptions {
  platform?: NodeJS.Platform;
  /** The card's words, in the app's language; read each time a card shows. English by default. */
  words?: () => MeetingWords;
  /** The app's icon on the card as a data: URL, or null for none. */
  icon?: () => string | null;
  /** How long a question to record stays up. */
  timeoutMs?: number;
  /** Where the card's failures go. The console by default. */
  log?: FloatingWindowLog;
  /** How long the card's page has to load or answer before its window is built again. */
  answerMs?: number;
  /** How often the card looks whether the pointer is on it. */
  pointerMs?: number;
  /** How often a waiting reminder's line is brought up to date. */
  retellMs?: number;
  /** The clock, for that line. */
  now?: () => number;
}

export class MeetingPromptCard implements MeetingPromptView {
  private window: BrowserWindow | null = null;
  private loaded: Promise<void> | null = null;
  private current: {
    token: number;
    prompt: MeetingPrompt;
    done: (outcome: MeetingPromptOutcome) => void;
  } | null = null;
  /** Whether the window is on screen. */
  private showing = false;
  /** Looks, while a card shows, whether the pointer is on it. */
  private pointer: ReturnType<typeof setInterval> | null = null;
  /** Keeps a waiting reminder's line current, while it shows. */
  private retell: ReturnType<typeof setInterval> | null = null;
  private tokens = 0;

  constructor(private readonly options: MeetingPromptCardOptions = {}) {}

  show(prompt: MeetingPrompt, done: (outcome: MeetingPromptOutcome) => void): ShownPrompt {
    const token = ++this.tokens;
    this.current = { token, prompt, done };
    void this.render(prompt, token);
    return {
      close: () => {
        if (this.current?.token !== token) return;
        this.current = null;
        this.hide();
      },
    };
  }

  destroy(): void {
    this.current = null;
    this.showing = false;
    this.stopPointer();
    this.stopRetell();
    if (this.window && !this.window.isDestroyed()) this.window.destroy();
    this.window = null;
    this.loaded = null;
  }

  private finish(token: number, outcome: MeetingPromptOutcome): void {
    const current = this.current;
    if (!current || current.token !== token) return;
    this.current = null;
    this.hide();
    current.done(outcome);
  }

  private hide(): void {
    this.showing = false;
    this.stopPointer();
    this.stopRetell();
    if (this.window && !this.window.isDestroyed()) this.window.hide();
  }

  private log(message: string, error?: unknown): void {
    (this.options.log ?? warnFloatingWindow)(message, error);
  }

  /** Throw the window away, so the next card shows in a fresh one. */
  private discard(window: BrowserWindow): void {
    if (this.window === window) {
      this.window = null;
      this.loaded = null;
      this.showing = false;
      this.stopPointer();
      this.stopRetell();
    }
    if (!window.isDestroyed()) window.destroy();
  }

  /** The page died or hung: build the card again, showing the question it showed. */
  private lost(window: BrowserWindow, why: string): void {
    if (this.window !== window) return;
    const showing = this.showing;
    this.discard(window);
    this.log(`The meeting card's window was thrown away: ${why}`);
    const current = this.current;
    if (showing && current) void this.render(current.prompt, current.token);
  }

  private ensure(): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) return this.window;
    const platform = this.options.platform ?? process.platform;
    const window = new BrowserWindow({
      width: WIDTH,
      height: MIN_HEIGHT,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      // The keyboard stays with the call.
      focusable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      acceptFirstMouse: true,
      ...(platform === "darwin" ? { type: "panel" as const } : {}),
      title: this.words().title,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: floatingPageThrottled(platform),
        spellcheck: false,
      },
    });
    window.setAlwaysOnTop(true, "screen-saver");
    // Kept out of screen shares and recordings: it can name the next meeting.
    window.setContentProtection(true);
    // skipTransformProcessType keeps the app's Dock icon on macOS.
    window.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    watchFloatingPage(window, (why) => this.lost(window, why));
    window.on("closed", () => {
      if (this.window !== window) return;
      const showing = this.showing;
      this.window = null;
      this.loaded = null;
      this.showing = false;
      // Closed from outside while asking: the person closed the question.
      const current = this.current;
      if (showing && current) this.finish(current.token, "dismissed");
    });
    this.window = window;
    this.loaded = window.loadURL(
      `data:text/html;charset=utf-8,${encodeURIComponent(MEETING_CARD_HTML)}`,
    );
    // A failed load is seen, and logged, by the render that waits for it.
    this.loaded.catch(() => undefined);
    return window;
  }

  private words(): MeetingWords {
    return this.options.words?.() ?? ENGLISH_MEETING_WORDS;
  }

  private async render(prompt: MeetingPrompt, token: number): Promise<void> {
    const shown: { window?: BrowserWindow } = {};
    await showOrRebuild({
      what: "The meeting card",
      ensure: () => this.ensure(),
      paint: async (window) => {
        if (await this.paint(window, prompt, token)) shown.window = window;
      },
      discard: (window) => this.discard(window),
      wanted: () => this.current?.token === token,
      log: (message, error) => this.log(message, error),
    });
    if (!shown.window) return;
    // Settles when a button is pressed or the time runs out, or with null when
    // a newer question replaces this one. A page that dies meanwhile shows the
    // question again in a fresh window, which answers instead.
    const answer = cardAnswer(
      await shown.window.webContents.executeJavaScript("answer()").catch(() => null),
    );
    if (answer) this.finish(answer.token, answer.outcome);
  }

  /** Put the question on the card and show it; false when it is no longer asked. */
  private async paint(
    window: BrowserWindow,
    prompt: MeetingPrompt,
    token: number,
  ): Promise<boolean> {
    const answerMs = this.options.answerMs ?? FLOATING_PAGE_ANSWER_MS;
    await pageAnswer(this.loaded ?? Promise.resolve(), answerMs);
    if (this.current?.token !== token) return false;
    if (window.isDestroyed()) throw new Error("The window was destroyed while its page loaded");
    const words = this.words();
    const text = promptText(prompt, words, this.now());
    const state = {
      token,
      title:
        prompt.kind === "join"
          ? (words.reminderTitle ?? ENGLISH_MEETING_WORDS.reminderTitle)
          : words.title,
      ...text,
      icon: this.options.icon?.() ?? null,
      timeoutMs:
        prompt.kind === "stop"
          ? 0
          : // A reminder waits until its meeting is well under way, or ends.
            prompt.kind === "join"
            ? prompt.reminder.timeoutMs
            : (this.options.timeoutMs ?? MEETING_CARD_TIMEOUT_MS),
    };
    const measured = (await pageAnswer(
      window.webContents.executeJavaScript(`render(${JSON.stringify(state)})`),
      answerMs,
    )) as unknown;
    if (this.current?.token !== token) return false;
    if (window.isDestroyed()) throw new Error("The window was destroyed while its page rendered");
    const height = cardHeight(measured);
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    window.setBounds(cardBounds(display.workArea, height));
    window.showInactive();
    this.showing = true;
    this.watchPointer(window, token);
    if (prompt.kind === "join") this.keepCurrent(window, prompt, token, text.reason);
    return true;
  }

  /**
   * A reminder waits while its meeting starts: its line goes from "Starting
   * now" to "Started 1 min ago" and on, in place, without showing the card
   * again.
   */
  private keepCurrent(
    window: BrowserWindow,
    prompt: MeetingPrompt,
    token: number,
    shown: string,
  ): void {
    this.stopRetell();
    let said = shown;
    const look = () => {
      if (this.current?.token !== token || this.window !== window || window.isDestroyed()) {
        this.stopRetell();
        return;
      }
      const reason = promptText(prompt, this.words(), this.now()).reason;
      if (reason === said) return;
      said = reason;
      window.webContents
        .executeJavaScript(`retell(${token}, ${JSON.stringify(reason)})`)
        .then((measured: unknown) => {
          // A longer line may wrap: the window grows with it, where it is.
          if (typeof measured !== "number" || this.current?.token !== token) return;
          if (window.isDestroyed()) return;
          const bounds = window.getBounds();
          const height = cardHeight(measured);
          if (height !== bounds.height) window.setBounds({ ...bounds, height });
        })
        .catch(() => undefined);
    };
    this.retell = setInterval(look, this.options.retellMs ?? RETELL_MS);
    this.retell.unref?.();
  }

  private stopRetell(): void {
    if (this.retell) clearInterval(this.retell);
    this.retell = null;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /**
   * Tell the page whether the pointer is on the card. The page's own mouse
   * events can't say: a window shown again gets the pointer replayed where it
   * last was, on the Not now pressed before. Where the system's cursor is
   * only known from the app's own windows (Linux), it is stale the same way,
   * so the card is held only while the pointer moves on it; the page lets go
   * itself when the pointer leaves it (a replay only ever fakes arriving).
   */
  private watchPointer(window: BrowserWindow, token: number): void {
    this.stopPointer();
    let inside = false;
    let last = screen.getCursorScreenPoint();
    const look = () => {
      if (this.current?.token !== token || this.window !== window || window.isDestroyed()) {
        this.stopPointer();
        return;
      }
      const point = screen.getCursorScreenPoint();
      const moved = point.x !== last.x || point.y !== last.y;
      last = point;
      const bounds = window.getBounds();
      const on =
        point.x >= bounds.x &&
        point.x < bounds.x + bounds.width &&
        point.y >= bounds.y &&
        point.y < bounds.y + bounds.height;
      // Moving on the card holds it (again, if the page let go); leaving lets go.
      if (on ? !moved : !inside) return;
      inside = on;
      window.webContents.executeJavaScript(`hold(${on})`).catch(() => undefined);
    };
    this.pointer = setInterval(look, this.options.pointerMs ?? POINTER_MS);
    this.pointer.unref?.();
  }

  private stopPointer(): void {
    if (this.pointer) clearInterval(this.pointer);
    this.pointer = null;
  }
}
