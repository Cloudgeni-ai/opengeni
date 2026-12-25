import { describe, expect, mock, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { electronStub, FakeBrowserWindow, FakeWebContents } from "./electron-stub";

mock.module("electron", () => electronStub);

import {
  DESKTOP_IPC,
  type DesktopDictationAudio,
  type DesktopDictationHistoryEntry,
  type DesktopDictationRequest,
  type DesktopDictationSettings,
} from "../src/contract";
import {
  DICTATION_HISTORY_MAX,
  Dictation,
  DictationPasteError,
  DictationSettingsStore,
  defaultDictationSettings,
  mergeDictationSettings,
  parseDictationShortcut,
  type DictationHudAction,
  type DictationHudState,
  type DictationModifierEvents,
  type DictationPlatform,
  type DictationTarget,
} from "../src/main/dictation";
import { handleDictationIpc, parseDictationReport } from "../src/main/dictation/ipc";
import { DICTATION_HUD_HTML } from "../src/main/dictation/hud-page";
import { linuxPasteArguments, linuxPasteTool } from "../src/main/dictation/linux";
import { macKeyWatchArgument, parseKeyLine } from "../src/main/dictation/mac";
import { ENGLISH_DICTATION_WORDS, type DictationWords } from "../src/main/dictation/words";

// Imports are hoisted: the window module loads Electron, so it waits for the mock.
const { DictationHud, hudAction } = await import("../src/main/dictation/hud");

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/**
 * Only the owner may read the file. Windows has no such file mode: there the
 * app's data folder in the person's own profile is what keeps it private.
 */
function expectOnlyThePersonCanRead(path: string) {
  if (process.platform === "win32") return;
  expect(statSync(path).mode & 0o777).toBe(0o600);
}

function harness(
  options: {
    settings?: Partial<DesktopDictationSettings>;
    wake?: boolean;
    platform?: Partial<DictationPlatform>;
    words?: DictationWords;
  } = {},
) {
  let settings: DesktopDictationSettings = {
    ...defaultDictationSettings("darwin"),
    enabled: true,
    ...options.settings,
  };
  const history: DesktopDictationHistoryEntry[] = [];
  const audio = new Map<string, DesktopDictationAudio>();
  const store = {
    read: () => settings,
    write: (next: DesktopDictationSettings) => {
      settings = next;
    },
    history: () => history,
    remember: (entry: DesktopDictationHistoryEntry, speech?: DesktopDictationAudio | null) => {
      if (speech) audio.set(entry.id, speech);
      history.unshift({
        ...entry,
        audio: speech
          ? { mimeType: speech.mimeType, durationMilliseconds: speech.durationMilliseconds }
          : null,
      });
    },
    replaceText: (id: string, text: string) => {
      const entry = history.find((item) => item.id === id);
      if (entry) {
        entry.text = text;
        delete entry.cancelled;
      }
    },
    audio: (id: string) => audio.get(id) ?? null,
    clearHistory: () => {
      history.splice(0);
      audio.clear();
    },
  };
  const shortcuts = new Map<string, () => void>();
  const globalShortcut = {
    register: (accelerator: string, callback: () => void) => {
      if (accelerator === "Control+Alt+T" || shortcuts.has(accelerator)) return false;
      shortcuts.set(accelerator, callback);
      return true;
    },
    unregister: (accelerator: string) => {
      shortcuts.delete(accelerator);
    },
  };
  const board = { text: "before", restored: [] as unknown[] };
  const clipboard = {
    readText: async () => board.text,
    writeText: async (text: string) => {
      board.text = text;
    },
    snapshot: async () => ({ text: board.text }),
    restore: async (snapshot: unknown) => {
      board.restored.push(snapshot);
      board.text = (snapshot as { text: string }).text;
    },
  };
  const shown: DictationHudState[] = [];
  let hudListener: (action: DictationHudAction) => void = () => undefined;
  const hud = {
    show: (state: DictationHudState) => {
      shown.push(state);
    },
    onAction: (listener: (action: DictationHudAction) => void) => {
      hudListener = listener;
    },
  };
  const paste = { prepared: 0, pasted: 0, cancelled: 0, fail: null as Error | null };
  let keys: DictationModifierEvents | null = null;
  const platform: DictationPlatform = {
    platform: "macos",
    modifierPairs: ["command", "option", "control", "shift"],
    modifierChords: true,
    permissions: async () => [{ id: "accessibility", granted: true }],
    requestPermission: async () => undefined,
    pasteSupport: async () => ({ available: true, blocker: null }),
    preparePaste: () => {
      paste.prepared += 1;
      return {
        paste: async () => {
          if (paste.fail) throw paste.fail;
          paste.pasted += 1;
        },
        cancel: () => {
          paste.cancelled += 1;
        },
      };
    },
    watchModifiers: async (_watches, events) => {
      keys = events;
      return () => {
        keys = null;
      };
    },
    ...options.platform,
  };
  const sent: DesktopDictationRequest[] = [];
  let destroyed = false;
  const target: DictationTarget = {
    id: 1,
    isDestroyed: () => destroyed,
    send: (channel, request) => {
      expect(channel).toBe(DESKTOP_IPC.dictationRequest);
      sent.push(request as DesktopDictationRequest);
    },
  };
  let woken = 0;
  let revealed = 0;
  let ids = 0;
  const dictation = new Dictation({
    platform,
    store,
    globalShortcut,
    clipboard,
    hud,
    productName: "Opengeni",
    reveal: () => {
      revealed += 1;
    },
    ...(options.wake ? { wake: () => void (woken += 1) } : {}),
    ...(options.words ? { words: () => options.words! } : {}),
    createId: () => `d${++ids}`,
  });
  return {
    dictation,
    target,
    sent,
    shown,
    store,
    history,
    board,
    paste,
    shortcuts,
    get keys() {
      if (!keys) throw new Error("not watching");
      return keys;
    },
    get watching() {
      return keys !== null;
    },
    get woken() {
      return woken;
    },
    get revealed() {
      return revealed;
    },
    hudAction: (action: DictationHudAction) => hudListener(action),
    last: () => shown.at(-1),
    destroy: () => {
      destroyed = true;
    },
  };
}

/** A clean press and release of the profile's modifier keys. */
function tap(keys: DictationModifierEvents, id = "default") {
  keys.onDown(id);
  keys.onUp(id, true);
}

describe("dictation", () => {
  test("a clean tap starts, the next finishes, and the text is typed with the clipboard put back", async () => {
    const h = harness();
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    tap(h.keys);
    expect(h.sent).toEqual([
      {
        kind: "start",
        dictationId: "d1",
        profileId: "default",
        language: null,
        model: null,
        vocabulary: [],
      },
    ]);
    expect(h.last()).toEqual({ kind: "starting", label: null });
    // Escape stays with the app the person is typing in.
    expect(h.shortcuts.has("Escape")).toBe(false);

    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "recording",
      startedAt: 1_000,
      level: 0.4,
    });
    expect(h.last()).toEqual({
      kind: "recording",
      startedAt: 1_000,
      level: 0.4,
      label: null,
      warning: null,
      hold: false,
    });
    // The page warns while the microphone sends no sound, and stops once it does.
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "recording",
      startedAt: 1_000,
      level: 0,
      warning: "No sound from the microphone",
    });
    expect(h.last()).toMatchObject({ kind: "recording", warning: "No sound from the microphone" });
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "recording",
      startedAt: 1_000,
      level: 0.4,
    });
    expect(h.last()).toMatchObject({ kind: "recording", warning: null });

    tap(h.keys);
    expect(h.sent.at(-1)).toEqual({ kind: "stop", dictationId: "d1" });
    expect(h.last()).toEqual({ kind: "transcribing", label: null });
    expect(h.paste.prepared).toBe(1);

    h.dictation.report(h.target, { dictationId: "d1", phase: "done", text: " Hello there " });
    await wait(10);
    expect(h.paste.pasted).toBe(1);
    expect(h.board.text).toBe("Hello there");
    expect(h.history[0]).toMatchObject({ id: "d1", text: "Hello there", profileName: "Dictate" });
    expect(h.last()).toEqual({ kind: "hidden" });
    expect(h.shortcuts.has("Escape")).toBe(false);
    await wait(1_100);
    expect(h.board.restored).toEqual([{ text: "before" }]);
    expect(h.board.text).toBe("before");
    h.dictation.stop();
  });

  test("a release after another key is a key combination, not the shortcut", async () => {
    const h = harness();
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    h.keys.onDown("default");
    h.keys.onUp("default", false);
    expect(h.sent).toEqual([]);
    h.dictation.stop();
  });

  test("the text is still typed when it can't be kept in the recent dictations", async () => {
    const h = harness();
    h.store.remember = () => {
      throw new Error("ENOSPC: no space left on device");
    };
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    tap(h.keys);
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "recording",
      startedAt: 1_000,
      level: 0.4,
    });
    tap(h.keys);
    h.dictation.report(h.target, { dictationId: "d1", phase: "done", text: "Hello there" });
    await wait(10);
    expect(h.paste.pasted).toBe(1);
    expect(h.board.text).toBe("Hello there");
    expect(h.last()).toEqual({ kind: "hidden" });
    h.dictation.stop();
  });

  test("held: a hold that lasts starts, letting go finishes, another key cancels", async () => {
    const h = harness({ settings: { mode: "hold" } });
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);

    // A quick tap is not a dictation.
    h.keys.onDown("default");
    h.keys.onUp("default", true);
    await wait(200);
    expect(h.sent).toEqual([]);

    h.keys.onDown("default");
    await wait(200);
    expect(h.sent).toEqual([
      {
        kind: "start",
        dictationId: "d1",
        profileId: "default",
        language: null,
        model: null,
        vocabulary: [],
      },
    ]);
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "recording",
      startedAt: 1,
      level: null,
    });
    expect(h.last()).toMatchObject({ kind: "recording", hold: true });
    h.keys.onUp("default", true);
    expect(h.sent.at(-1)).toEqual({ kind: "stop", dictationId: "d1" });
    h.dictation.report(h.target, { dictationId: "d1", phase: "cancelled" });

    h.keys.onDown("default");
    await wait(200);
    h.keys.onUp("default", false);
    expect(h.sent.at(-1)).toEqual({ kind: "cancel", dictationId: "d2" });
    expect(h.last()).toEqual({ kind: "hidden" });
    h.dictation.stop();
  });

  test("letting go while the page starts finishes as soon as it records", async () => {
    const h = harness();
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    tap(h.keys);
    tap(h.keys);
    expect(h.sent).toHaveLength(1);
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "recording",
      startedAt: 1,
      level: null,
    });
    expect(h.sent.at(-1)).toEqual({ kind: "stop", dictationId: "d1" });
    h.dictation.stop();
  });

  test("with no page open, the app opens one and starts once it listens", async () => {
    const h = harness({ wake: true });
    h.dictation.start();
    await tick();
    tap(h.keys);
    expect(h.woken).toBe(1);
    expect(h.last()).toEqual({ kind: "starting", label: null });
    expect(h.sent).toEqual([]);
    h.dictation.listen(h.target, true);
    expect(h.sent).toEqual([
      {
        kind: "start",
        dictationId: "d1",
        profileId: "default",
        language: null,
        model: null,
        vocabulary: [],
      },
    ]);
    h.dictation.stop();
  });

  test("without a way to open a page, it says to open the app", async () => {
    const h = harness();
    h.dictation.start();
    await tick();
    tap(h.keys);
    expect(h.last()).toEqual({
      kind: "notice",
      tone: "info",
      message: "Open Opengeni and sign in to dictate.",
      actions: ["open", "dismiss"],
    });
    h.hudAction("open");
    expect(h.revealed).toBe(1);
    h.dictation.stop();
  });

  test("an app in another language gives its own words", async () => {
    const words: DictationWords = {
      ...ENGLISH_DICTATION_WORDS,
      signIn: "Åpne {product} og logg inn for å diktere.",
      copied: "Kopiert. {reason}",
      pasteBlocked: {
        ...ENGLISH_DICTATION_WORDS.pasteBlocked,
        accessibility: "Slå på Tilgjengelighet.",
      },
    };
    const h = harness({ words });
    h.dictation.start();
    await tick();
    tap(h.keys);
    expect(h.last()).toMatchObject({ message: "Åpne Opengeni og logg inn for å diktere." });
    h.hudAction("dismiss");
    h.paste.fail = new DictationPasteError("accessibility");
    h.dictation.listen(h.target, true);
    tap(h.keys);
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "recording",
      startedAt: 1,
      level: 0.5,
    });
    tap(h.keys);
    h.dictation.report(h.target, { dictationId: "d1", phase: "done", text: "Hei" });
    await wait(10);
    expect(h.last()).toMatchObject({
      tone: "error",
      message: "Kopiert. Slå på Tilgjengelighet.",
      actions: ["allow", "dismiss"],
    });
    h.dictation.stop();
  });

  test("a failure that kept the speech offers Retry; Dismiss keeps it for the composer", async () => {
    const h = harness();
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    tap(h.keys);
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "recording",
      startedAt: 1,
      level: null,
    });
    tap(h.keys);
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "failed",
      message: "Transcription failed. Your speech is saved.",
      retryable: true,
    });
    expect(h.last()).toEqual({
      kind: "notice",
      tone: "error",
      message: "Transcription failed. Your speech is saved.",
      actions: ["retry", "dismiss"],
    });
    expect(h.paste.cancelled).toBe(1);
    h.hudAction("retry");
    expect(h.sent.at(-1)).toEqual({ kind: "retry", dictationId: "d1" });
    expect(h.last()).toEqual({ kind: "transcribing", label: null });
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "failed",
      message: "Again.",
      retryable: true,
    });
    h.hudAction("dismiss");
    expect(h.sent.at(-1)).toEqual({ kind: "dismiss", dictationId: "d1" });
    expect(h.last()).toEqual({ kind: "hidden" });
    h.dictation.stop();
  });

  test("a failure fixed in the settings offers Open settings, which shows them", async () => {
    const h = harness();
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    tap(h.keys);
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "failed",
      message: "You're no longer in Acme. Choose a workspace in Settings.",
      retryable: false,
      fix: "settings",
    });
    expect(h.last()).toEqual({
      kind: "notice",
      tone: "error",
      message: "You're no longer in Acme. Choose a workspace in Settings.",
      actions: ["settings", "dismiss"],
    });
    h.hudAction("settings");
    expect(h.sent.slice(-2)).toEqual([
      { kind: "settings" },
      { kind: "dismiss", dictationId: "d1" },
    ]);
    expect(h.revealed).toBe(1);
    expect(h.last()).toEqual({ kind: "hidden" });
    h.dictation.stop();
  });

  test("only the Cancel button and the cancel shortcut cancel; Escape never does", async () => {
    const h = harness({
      settings: { cancelShortcut: { kind: "accelerator", accelerator: "Control+Shift+3" } },
    });
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    tap(h.keys);
    h.dictation.report(h.target, { dictationId: "d1", phase: "recording", startedAt: 1, level: 0 });
    expect(h.shortcuts.has("Escape")).toBe(false);
    expect(h.sent.some((request) => request.kind === "cancel")).toBe(false);
    h.shortcuts.get("Control+Shift+3")!();
    expect(h.sent.at(-1)).toEqual({ kind: "cancel", dictationId: "d1" });
    expect(h.last()).toEqual({ kind: "hidden" });
    tap(h.keys);
    h.dictation.report(h.target, { dictationId: "d2", phase: "recording", startedAt: 2, level: 0 });
    h.hudAction("cancel");
    expect(h.sent.at(-1)).toEqual({ kind: "cancel", dictationId: "d2" });
    expect(h.shortcuts.has("Escape")).toBe(false);
    h.dictation.stop();
  });

  test("each shortcut's dictations are heard by its own model", async () => {
    const english = { providerId: "openai", model: "gpt-4o-transcribe" };
    const h = harness({
      settings: {
        profiles: [
          {
            id: "en",
            name: "English",
            shortcut: { kind: "accelerator", accelerator: "Control+Shift+E" },
            language: "en",
            model: english,
          },
          {
            id: "nb",
            name: "Norwegian",
            shortcut: { kind: "accelerator", accelerator: "Control+Shift+N" },
            language: "nb",
          },
        ],
      },
    });
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    h.shortcuts.get("Control+Shift+E")!();
    expect(h.sent.at(-1)).toMatchObject({ kind: "start", language: "en", model: english });
    h.hudAction("cancel");
    h.shortcuts.get("Control+Shift+N")!();
    expect(h.sent.at(-1)).toMatchObject({ kind: "start", language: "nb", model: null });
    h.dictation.stop();
  });

  test("a cancelled dictation's speech is kept in recent dictations, and the retry shortcut types it", async () => {
    const h = harness({
      settings: { retryShortcut: { kind: "accelerator", accelerator: "Control+Shift+2" } },
    });
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    tap(h.keys);
    h.dictation.report(h.target, { dictationId: "d1", phase: "recording", startedAt: 1, level: 0 });
    h.hudAction("cancel");
    expect(h.sent.at(-1)).toEqual({ kind: "cancel", dictationId: "d1" });
    expect(h.last()).toEqual({ kind: "hidden" });
    const speech = {
      mimeType: "audio/webm",
      bytes: new Uint8Array([1, 2, 3]),
      durationMilliseconds: 6_000,
    };
    // Only the page that recorded it can send its speech back, once.
    const stranger: DictationTarget = { ...h.target, id: 2 };
    h.dictation.report(stranger, { dictationId: "d1", phase: "cancelled", audio: speech });
    expect(h.history).toHaveLength(0);
    h.dictation.report(h.target, { dictationId: "d1", phase: "cancelled", audio: speech });
    h.dictation.report(h.target, { dictationId: "d1", phase: "cancelled", audio: speech });
    expect(h.history).toHaveLength(1);
    expect(h.history[0]).toMatchObject({
      id: "d1",
      text: "",
      cancelled: true,
      audio: { mimeType: "audio/webm", durationMilliseconds: 6_000 },
    });
    expect(h.dictation.historyAudio("d1")).toEqual(speech);
    expect(h.paste.pasted).toBe(0);

    h.shortcuts.get("Control+Shift+2")!();
    expect(h.sent.at(-1)).toMatchObject({ kind: "transcribe", dictationId: "d2", audio: speech });
    h.dictation.report(h.target, { dictationId: "d2", phase: "done", text: "said after all" });
    await wait(10);
    expect(h.history).toHaveLength(1);
    expect(h.history[0]).toMatchObject({ id: "d1", text: "said after all" });
    expect(h.history[0]?.cancelled).toBeUndefined();
    expect(h.board.text).toBe("said after all");
    h.dictation.stop();
  });

  test("a dictation held up says so while transcribing, and its kept speech is named on cancel", async () => {
    const h = harness();
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    const speech = {
      mimeType: "audio/webm",
      bytes: new Uint8Array([1, 2, 3]),
      durationMilliseconds: 6_000,
    };
    const held = "Can't reach file storage. Kept on this computer.";
    const kept = "Cancelled. Your speech is kept in Recent dictations.";

    // Cancelled with the window's button: the page sends the speech back afterwards.
    tap(h.keys);
    h.dictation.report(h.target, { dictationId: "d1", phase: "recording", startedAt: 1, level: 0 });
    tap(h.keys);
    h.dictation.report(h.target, { dictationId: "d1", phase: "transcribing" });
    expect(h.last()).toMatchObject({ kind: "transcribing", warning: null });
    h.dictation.report(h.target, { dictationId: "d1", phase: "transcribing", warning: held });
    expect(h.last()).toMatchObject({ kind: "transcribing", warning: held });
    h.hudAction("cancel");
    expect(h.last()).toEqual({ kind: "hidden" });
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "cancelled",
      audio: speech,
      notice: kept,
    });
    expect(h.last()).toMatchObject({ kind: "notice", tone: "info", message: kept });
    expect(h.history[0]).toMatchObject({ id: "d1", cancelled: true });

    // Cancelled on the page itself.
    tap(h.keys);
    h.dictation.report(h.target, { dictationId: "d2", phase: "recording", startedAt: 2, level: 0 });
    tap(h.keys);
    h.dictation.report(h.target, { dictationId: "d2", phase: "transcribing", warning: held });
    h.dictation.report(h.target, {
      dictationId: "d2",
      phase: "cancelled",
      audio: speech,
      notice: kept,
    });
    expect(h.last()).toMatchObject({ kind: "notice", tone: "info", message: kept });
    expect(h.history[0]).toMatchObject({ id: "d2", cancelled: true });
    h.dictation.stop();
  });

  test("a paste the system refused leaves the text copied and offers to allow it", async () => {
    const h = harness();
    h.paste.fail = new DictationPasteError("accessibility");
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    tap(h.keys);
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "recording",
      startedAt: 1,
      level: null,
    });
    tap(h.keys);
    h.dictation.report(h.target, { dictationId: "d1", phase: "done", text: "Hei" });
    await wait(10);
    expect(h.board.text).toBe("Hei");
    expect(h.last()).toEqual({
      kind: "notice",
      tone: "error",
      message: "Copied. Allow Accessibility so dictation can type into other apps.",
      actions: ["allow", "dismiss"],
    });
    h.dictation.stop();
  });

  test("copy only: the text stays on the clipboard", async () => {
    const h = harness({ settings: { output: "copy" } });
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    tap(h.keys);
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "recording",
      startedAt: 1,
      level: null,
    });
    tap(h.keys);
    expect(h.paste.prepared).toBe(0);
    h.dictation.report(h.target, { dictationId: "d1", phase: "done", text: "Kept" });
    await wait(10);
    expect(h.board.text).toBe("Kept");
    expect(h.last()).toMatchObject({ kind: "notice", tone: "success", message: "Copied." });
    h.dictation.stop();
  });

  test("a recording that stopped early says so once its text is typed or copied", async () => {
    const notice = "Recording stopped early.";
    for (const output of ["paste", "copy"] as const) {
      const h = harness({ settings: { output } });
      h.dictation.start();
      await tick();
      h.dictation.listen(h.target, true);
      tap(h.keys);
      h.dictation.report(h.target, { dictationId: "d1", phase: "transcribing" });
      h.dictation.report(h.target, { dictationId: "d1", phase: "done", text: "Hei", notice });
      await wait(10);
      expect(h.board.text).toBe("Hei");
      expect(h.paste.pasted).toBe(output === "paste" ? 1 : 0);
      const message = output === "copy" ? `Copied. ${notice}` : notice;
      expect(h.last()).toMatchObject({ kind: "notice", tone: "info", message });
      h.dictation.stop();
    }
  });

  test("a recording that stopped early doesn't cover the next dictation, or why typing failed", async () => {
    const notice = "Recording stopped early.";
    for (const [output, said] of [
      ["paste", notice],
      ["paste", undefined],
      ["copy", notice],
      ["copy", undefined],
    ] as const) {
      const newer = harness({ settings: { output } });
      newer.dictation.start();
      await tick();
      newer.dictation.listen(newer.target, true);
      tap(newer.keys);
      newer.dictation.report(newer.target, { dictationId: "d1", phase: "transcribing" });
      newer.dictation.report(newer.target, {
        dictationId: "d1",
        phase: "done",
        text: "Hei",
        ...(said ? { notice: said } : {}),
      });
      tap(newer.keys);
      await wait(10);
      expect(newer.shown.filter((state) => state.kind === "notice")).toEqual([]);
      expect(newer.last()?.kind).not.toBe("hidden");
      newer.dictation.stop();
    }

    const refused = harness();
    refused.paste.fail = new Error("no");
    refused.dictation.start();
    await tick();
    refused.dictation.listen(refused.target, true);
    tap(refused.keys);
    refused.dictation.report(refused.target, { dictationId: "d1", phase: "transcribing" });
    refused.dictation.report(refused.target, {
      dictationId: "d1",
      phase: "done",
      text: "Hei",
      notice,
    });
    await wait(10);
    expect(refused.last()).toMatchObject({ kind: "notice", tone: "error" });
    refused.dictation.stop();
  });

  test("nothing heard says so, and types nothing", async () => {
    const h = harness();
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    tap(h.keys);
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "recording",
      startedAt: 1,
      level: null,
    });
    tap(h.keys);
    h.dictation.report(h.target, { dictationId: "d1", phase: "done", text: "  " });
    await wait(10);
    expect(h.paste.pasted).toBe(0);
    expect(h.board.text).toBe("before");
    expect(h.history).toEqual([]);
    expect(h.last()).toMatchObject({ kind: "notice", message: "Didn't catch any speech." });
    h.dictation.stop();
  });

  test("the page closing while recording fails the dictation", async () => {
    const h = harness();
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    tap(h.keys);
    h.dictation.listen(h.target, false);
    expect(h.last()).toMatchObject({
      kind: "notice",
      tone: "error",
      message: "Dictation stopped because the page closed. Try again.",
    });
    h.dictation.stop();
  });

  test("reports for another dictation or page are ignored", async () => {
    const h = harness();
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    tap(h.keys);
    const before = h.shown.length;
    h.dictation.report(h.target, { dictationId: "other", phase: "cancelled" });
    const stranger: DictationTarget = { id: 2, isDestroyed: () => false, send: () => undefined };
    h.dictation.report(stranger, { dictationId: "d1", phase: "cancelled" });
    expect(h.shown.length).toBe(before);
    h.dictation.stop();
  });

  test("each profile records in its language, named in the window when there are several", async () => {
    const h = harness({
      settings: {
        profiles: [
          {
            id: "en",
            name: "English",
            shortcut: { kind: "modifierChord", modifiers: ["control", "fn"] },
            language: "en",
          },
          {
            id: "nb",
            name: "Norwegian",
            shortcut: { kind: "accelerator", accelerator: "Control+Shift+Space" },
            language: "nb",
          },
        ],
      },
    });
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    h.shortcuts.get("Control+Shift+Space")!();
    expect(h.sent).toEqual([
      {
        kind: "start",
        dictationId: "d1",
        profileId: "nb",
        language: "nb",
        model: null,
        vocabulary: [],
      },
    ]);
    expect(h.last()).toEqual({ kind: "starting", label: "Norwegian" });
    h.dictation.stop();
  });

  test("a key combination another app holds is reported for its profile", async () => {
    const h = harness({
      settings: {
        profiles: [
          {
            id: "default",
            name: "Dictate",
            shortcut: { kind: "accelerator", accelerator: "Control+Alt+T" },
            language: null,
          },
        ],
      },
    });
    h.dictation.start();
    await tick();
    const status = await h.dictation.status();
    expect(status.shortcutErrors).toEqual([{ profileId: "default", problem: "taken" }]);
    h.dictation.stop();
  });

  test("turning it off releases the shortcuts and ends a dictation", async () => {
    const h = harness();
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    tap(h.keys);
    await h.dictation.update({ enabled: false });
    expect(h.sent.at(-1)).toEqual({ kind: "cancel", dictationId: "d1" });
    expect(h.watching).toBe(false);
    const status = await h.dictation.status();
    expect(status.settings.enabled).toBe(false);
    expect(status.ready).toBe(true);
  });

  test("a finished dictation keeps its speech, and the retry shortcut transcribes it again and types it", async () => {
    const h = harness({
      settings: {
        vocabulary: ["Kubernetes"],
        retryShortcut: { kind: "accelerator", accelerator: "Control+Shift+2" },
      },
    });
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    tap(h.keys);
    expect(h.sent[0]).toMatchObject({ kind: "start", vocabulary: ["Kubernetes"] });
    h.dictation.report(h.target, { dictationId: "d1", phase: "recording", startedAt: 1, level: 0 });
    tap(h.keys);
    const speech = {
      mimeType: "audio/webm",
      bytes: new Uint8Array([1, 2, 3]),
      durationMilliseconds: 900,
    };
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "done",
      text: "Cubernetis",
      audio: speech,
    });
    await wait(10);
    expect(h.history[0]).toMatchObject({ id: "d1", audio: { mimeType: "audio/webm" } });
    expect(h.dictation.historyAudio("d1")).toEqual(speech);

    h.shortcuts.get("Control+Shift+2")!();
    expect(h.sent.at(-1)).toEqual({
      kind: "transcribe",
      dictationId: "d2",
      profileId: "default",
      language: null,
      model: null,
      vocabulary: ["Kubernetes"],
      audio: speech,
    });
    expect(h.last()).toEqual({ kind: "transcribing", label: null });
    expect(h.paste.prepared).toBe(2);
    h.dictation.report(h.target, { dictationId: "d2", phase: "transcribing" });
    h.dictation.report(h.target, { dictationId: "d2", phase: "done", text: "Kubernetes" });
    await wait(10);
    // The kept dictation's text is replaced, not added again, and typed.
    expect(h.history).toHaveLength(1);
    expect(h.history[0]).toMatchObject({ id: "d1", text: "Kubernetes" });
    expect(h.paste.pasted).toBe(2);
    expect(h.board.text).toBe("Kubernetes");
  });

  test("transcribing again from the settings replaces the kept text without typing it", async () => {
    const h = harness();
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    tap(h.keys);
    h.dictation.report(h.target, { dictationId: "d1", phase: "recording", startedAt: 1, level: 0 });
    tap(h.keys);
    const speech = { mimeType: "audio/webm", bytes: new Uint8Array([1]), durationMilliseconds: 1 };
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "done",
      text: "first",
      audio: speech,
    });
    await wait(10);
    const pasted = h.paste.pasted;

    h.dictation.transcribeAgain("d1");
    expect(h.sent.at(-1)).toMatchObject({ kind: "transcribe", dictationId: "d2" });
    h.dictation.report(h.target, { dictationId: "d2", phase: "done", text: "second" });
    await wait(10);
    expect(h.history[0]).toMatchObject({ id: "d1", text: "second" });
    expect(h.paste.pasted).toBe(pasted);
    expect(h.last()).toEqual({ kind: "hidden" });
  });

  test("the retry shortcut retries a failed dictation, says when there's nothing, and cancel throws one away", async () => {
    const h = harness({
      settings: {
        retryShortcut: { kind: "accelerator", accelerator: "Control+Shift+2" },
        cancelShortcut: { kind: "accelerator", accelerator: "Control+Shift+3" },
      },
    });
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    h.shortcuts.get("Control+Shift+2")!();
    expect(h.last()).toMatchObject({
      kind: "notice",
      message: ENGLISH_DICTATION_WORDS.nothingToRetry,
    });

    tap(h.keys);
    h.dictation.report(h.target, { dictationId: "d1", phase: "recording", startedAt: 1, level: 0 });
    tap(h.keys);
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "failed",
      message: "Transcription failed.",
      retryable: true,
    });
    h.shortcuts.get("Control+Shift+2")!();
    expect(h.sent.at(-1)).toEqual({ kind: "retry", dictationId: "d1" });
    expect(h.last()).toEqual({ kind: "transcribing", label: null });

    h.shortcuts.get("Control+Shift+3")!();
    expect(h.sent.at(-1)).toEqual({ kind: "cancel", dictationId: "d1" });
    expect(h.last()).toEqual({ kind: "hidden" });
  });

  test("a retry or cancel shortcut another app holds is reported", async () => {
    const h = harness({
      settings: { cancelShortcut: { kind: "accelerator", accelerator: "Control+Alt+T" } },
    });
    h.dictation.start();
    await tick();
    const status = await h.dictation.status();
    expect(status.actionShortcutErrors).toEqual([{ action: "cancel", problem: "taken" }]);
    await h.dictation.update({ enabled: false });
    expect(h.shortcuts.size).toBe(0);
  });
});

describe("dictation in the menu bar", () => {
  test("tells each phase once, and done when the text is typed", async () => {
    const h = harness();
    const told: string[] = [];
    h.dictation.onActivity((activity) => told.push(activity.phase));
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    expect(h.dictation.menu()?.activity).toEqual({ phase: "idle" });

    h.dictation.menuAction({ kind: "start", profileId: "default" });
    expect(h.sent.at(-1)).toMatchObject({ kind: "start", profileId: "default" });
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "recording",
      startedAt: 1,
      level: 0.2,
    });
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "recording",
      startedAt: 1,
      level: 0.6,
    });
    expect(h.dictation.menu()?.activity).toEqual({ phase: "recording" });
    h.dictation.menuAction({ kind: "finish" });
    expect(h.sent.at(-1)).toEqual({ kind: "stop", dictationId: "d1" });
    h.dictation.report(h.target, { dictationId: "d1", phase: "done", text: "Hello" });
    await wait(10);

    expect(told).toEqual(["starting", "recording", "transcribing", "idle", "done"]);
    expect(h.dictation.menu()).toMatchObject({ activity: { phase: "idle" }, canCopyLast: true });
    h.dictation.stop();
  });

  test("a failure says why and whether it can be retried; retry and dismiss act on it", async () => {
    const h = harness();
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    h.dictation.menuAction({ kind: "start", profileId: "default" });
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "recording",
      startedAt: 1,
      level: null,
    });
    h.dictation.menuAction({ kind: "finish" });
    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "failed",
      message: "Transcription failed.",
      retryable: true,
    });
    expect(h.dictation.activity()).toEqual({
      phase: "failed",
      message: "Transcription failed.",
      retryable: true,
    });

    h.dictation.menuAction({ kind: "retry" });
    expect(h.sent.at(-1)).toEqual({ kind: "retry", dictationId: "d1" });
    expect(h.dictation.activity()).toEqual({ phase: "transcribing" });

    h.dictation.report(h.target, {
      dictationId: "d1",
      phase: "failed",
      message: "Still failing.",
      retryable: false,
    });
    h.dictation.menuAction({ kind: "dismiss" });
    expect(h.sent.at(-1)).toEqual({ kind: "dismiss", dictationId: "d1" });
    expect(h.dictation.activity()).toEqual({ phase: "idle" });
    h.dictation.stop();
  });

  test("cancel throws a dictation away; copy puts the last text on the clipboard again", async () => {
    const h = harness();
    h.dictation.start();
    await tick();
    h.dictation.listen(h.target, true);
    expect(h.dictation.menu()?.canCopyLast).toBe(false);
    h.dictation.menuAction({ kind: "start", profileId: "default" });
    h.dictation.menuAction({ kind: "cancel" });
    expect(h.sent.at(-1)).toEqual({ kind: "cancel", dictationId: "d1" });
    expect(h.dictation.activity()).toEqual({ phase: "idle" });

    h.history.unshift({
      id: "old",
      text: "Kept text",
      at: "",
      profileName: "Dictate",
      language: null,
    });
    h.board.text = "something else";
    h.dictation.menuAction({ kind: "copyLast" });
    await tick();
    expect(h.board.text).toBe("Kept text");
    expect(h.last()).toMatchObject({ kind: "notice", tone: "success" });
    h.dictation.stop();
  });

  test("is not in the menu while dictation is off", () => {
    expect(harness({ settings: { enabled: false } }).dictation.menu()).toBeNull();
  });
});

describe("dictation settings", () => {
  test("are off by default: Control and Fn on a Mac, a key combination elsewhere", () => {
    expect(defaultDictationSettings("darwin")).toEqual({
      enabled: false,
      profiles: [
        {
          id: "default",
          name: "Dictate",
          shortcut: { kind: "modifierChord", modifiers: ["control", "fn"] },
          language: null,
        },
      ],
      output: "paste",
      mode: "toggle",
      vocabulary: [],
      retryShortcut: null,
      cancelShortcut: null,
      workspace: null,
    });
    expect(defaultDictationSettings("win32").profiles[0]!.shortcut.kind).toBe("accelerator");
  });

  test("an app may give the first shortcut its language; anything else detects", () => {
    expect(defaultDictationSettings("darwin", "nb").profiles[0]!.language).toBe("nb");
    expect(defaultDictationSettings("linux", "not a code").profiles[0]!.language).toBeNull();
    const dir = mkdtempSync(join(tmpdir(), "dictation-test-"));
    try {
      const store = new DictationSettingsStore(dir, "darwin", "nb");
      expect(store.read().profiles[0]!.language).toBe("nb");
      // The person's choice wins once saved.
      const chosen = store.read();
      store.write({ ...chosen, profiles: [{ ...chosen.profiles[0]!, language: null }] });
      expect(new DictationSettingsStore(dir, "darwin", "nb").read().profiles[0]!.language).toBe(
        null,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an app that learns its language later gives the first shortcut that language", () => {
    const dir = mkdtempSync(join(tmpdir(), "dictation-test-"));
    try {
      let appLanguage: string | null = null;
      const store = new DictationSettingsStore(dir, "darwin", () => appLanguage);
      expect(store.read().profiles[0]!.language).toBeNull();
      // Signing in tells the app its language; nothing was saved yet, so the default follows.
      appLanguage = "nb";
      expect(store.read().profiles[0]!.language).toBe("nb");
      // Once saved, the language stays, whatever the app says next.
      store.write({ ...store.read(), enabled: true });
      appLanguage = "en";
      expect(store.read().profiles[0]!.language).toBe("nb");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("shortcuts: chords need two known keys", () => {
    expect(parseDictationShortcut({ kind: "modifierChord", modifiers: ["fn", "control"] })).toEqual(
      {
        kind: "modifierChord",
        modifiers: ["control", "fn"],
      },
    );
    expect(parseDictationShortcut({ kind: "modifierChord", modifiers: ["fn"] })).toBeNull();
    expect(
      parseDictationShortcut({ kind: "modifierChord", modifiers: ["fn", "hyper"] }),
    ).toBeNull();
    expect(parseDictationShortcut({ kind: "modifierPair", modifier: "option" })).toEqual({
      kind: "modifierPair",
      modifier: "option",
    });
  });

  test("a change with two profiles on the same keys, or none, keeps the profiles", () => {
    const current = defaultDictationSettings("darwin");
    const profile = current.profiles[0]!;
    expect(
      mergeDictationSettings(current, { profiles: [profile, { ...profile, id: "second" }] }),
    ).toEqual(current);
    expect(mergeDictationSettings(current, { profiles: [] })).toEqual(current);
    expect(mergeDictationSettings(current, { output: "fax", mode: "hold" })).toEqual({
      ...current,
      mode: "hold",
    });
    const english = {
      id: "en",
      name: "English",
      shortcut: { kind: "accelerator" as const, accelerator: "Control+Alt+Space" },
      language: "en",
    };
    expect(mergeDictationSettings(current, { profiles: [profile, english] }).profiles).toHaveLength(
      2,
    );
    expect(
      mergeDictationSettings(current, { profiles: [{ ...english, language: "not a code" }] }),
    ).toEqual(current);
    // A shortcut keeps its own model; a malformed one means the workspace's.
    const model = { providerId: "azure-speech", model: "MAI-Transcribe-2" };
    expect(
      mergeDictationSettings(current, { profiles: [profile, { ...english, model }] }).profiles[1],
    ).toEqual({ ...english, model });
    expect(
      mergeDictationSettings(current, {
        profiles: [profile, { ...english, model: { providerId: "x y", model: 3 } }],
      }).profiles[1],
    ).toEqual(english);
    // Its name, as shown when it was picked, is kept to name it later; a bad one is dropped.
    const named = { ...model, name: " Azure Speech · MAI-Transcribe-2 " };
    expect(
      mergeDictationSettings(current, { profiles: [profile, { ...english, model: named }] })
        .profiles[1]?.model,
    ).toEqual({ ...model, name: "Azure Speech · MAI-Transcribe-2" });
    expect(
      mergeDictationSettings(current, {
        profiles: [profile, { ...english, model: { ...model, name: "x".repeat(201) } }],
      }).profiles[1]?.model,
    ).toEqual(model);
  });

  test("dictations keep the workspace saved for them, with its name", () => {
    const current = defaultDictationSettings("darwin");
    expect(current.workspace).toBeNull();
    const acme = { id: "3e7157ca-9d54-4c0d-b5fb-135454e3cb35", name: "Acme" };
    const chosen = mergeDictationSettings(current, { workspace: { ...acme, name: "  Acme " } });
    expect(chosen.workspace).toEqual(acme);
    // Another change keeps it, and so does a malformed one; null clears it.
    expect(mergeDictationSettings(chosen, { mode: "hold" }).workspace).toEqual(acme);
    for (const workspace of [
      { id: "../etc", name: "Acme" },
      { id: acme.id, name: "  " },
      { id: acme.id },
      "3e7157ca",
      7,
    ]) {
      expect(
        mergeDictationSettings(chosen, {
          workspace,
        } as unknown as Partial<DesktopDictationSettings>).workspace,
      ).toEqual(acme);
    }
    expect(mergeDictationSettings(chosen, { workspace: null }).workspace).toBeNull();
    expect(
      mergeDictationSettings(current, { workspace: { id: acme.id, name: "x".repeat(300) } })
        .workspace?.name,
    ).toHaveLength(200);
  });

  test("vocabulary is trimmed, without repeats, and within the limits", () => {
    const current = defaultDictationSettings("darwin");
    const merged = mergeDictationSettings(current, {
      vocabulary: [" Ada  Lovelace ", "ada lovelace", "", 7, "x".repeat(51), "Kubernetes"],
    });
    expect(merged.vocabulary).toEqual(["Ada Lovelace", "Kubernetes"]);
    const many = Array.from({ length: 150 }, (_, index) => `term ${index}`);
    expect(mergeDictationSettings(current, { vocabulary: many }).vocabulary).toHaveLength(100);
    expect(mergeDictationSettings(merged, { vocabulary: "nope" }).vocabulary).toEqual(
      merged.vocabulary,
    );
  });

  test("retry and cancel take key combinations no other shortcut uses", () => {
    const current = {
      ...defaultDictationSettings("win32"),
      retryShortcut: { kind: "accelerator" as const, accelerator: "Control+Shift+2" },
    };
    // Not the dictation shortcut's keys, nor each other's, nor modifier keys alone.
    expect(
      mergeDictationSettings(current, {
        cancelShortcut: { kind: "accelerator", accelerator: "Control+Shift+Space" },
      }).cancelShortcut,
    ).toBeNull();
    expect(
      mergeDictationSettings(current, {
        cancelShortcut: { kind: "accelerator", accelerator: "Control+Shift+2" },
      }).cancelShortcut,
    ).toBeNull();
    expect(
      mergeDictationSettings(current, {
        cancelShortcut: { kind: "modifierPair", modifier: "option" },
      }).cancelShortcut,
    ).toBeNull();
    const both = mergeDictationSettings(current, {
      cancelShortcut: { kind: "accelerator", accelerator: "Control+Shift+3" },
    });
    expect(both.cancelShortcut).toEqual({ kind: "accelerator", accelerator: "Control+Shift+3" });
    expect(mergeDictationSettings(both, { retryShortcut: null }).retryShortcut).toBeNull();
    // A dictation shortcut moved onto retry's keys wins.
    const moved = mergeDictationSettings(both, {
      profiles: [
        {
          ...both.profiles[0]!,
          shortcut: { kind: "accelerator", accelerator: "Control+Shift+2" },
        },
      ],
    });
    expect(moved.retryShortcut).toBeNull();
    expect(moved.cancelShortcut).toEqual(both.cancelShortcut);
  });

  test("keeps each recent dictation's speech beside it, and deletes it with it", () => {
    const dir = mkdtempSync(join(tmpdir(), "dictation-test-"));
    try {
      const store = new DictationSettingsStore(dir, "darwin");
      const speech = (byte: number) => ({
        mimeType: "audio/webm;codecs=opus",
        bytes: new Uint8Array([byte, byte]),
        durationMilliseconds: 1_200,
      });
      for (let index = 0; index < DICTATION_HISTORY_MAX + 2; index += 1) {
        store.remember(
          {
            id: `d${index}`,
            text: `text ${index}`,
            at: new Date(index).toISOString(),
            profileName: "Dictate",
            language: null,
          },
          speech(index),
        );
      }
      const newest = `d${DICTATION_HISTORY_MAX + 1}`;
      expect(store.history()[0]).toMatchObject({
        id: newest,
        audio: { mimeType: "audio/webm;codecs=opus", durationMilliseconds: 1_200 },
      });
      expect(store.audio(newest)).toEqual({
        ...speech(DICTATION_HISTORY_MAX + 1),
        bytes: new Uint8Array([DICTATION_HISTORY_MAX + 1, DICTATION_HISTORY_MAX + 1]),
      });
      // Speech goes when its dictation is no longer kept.
      expect(store.audio("d0")).toBeNull();
      expect(readdirSync(join(dir, "dictation-audio"))).toHaveLength(DICTATION_HISTORY_MAX);
      expectOnlyThePersonCanRead(join(dir, "dictation-audio", `${newest}.audio`));

      store.replaceText(newest, "better text");
      expect(store.history()[0]).toMatchObject({ id: newest, text: "better text" });

      // A cancelled dictation is kept for its speech only, until it is transcribed again.
      const cancelled = {
        id: "c1",
        text: "",
        at: new Date().toISOString(),
        profileName: "Dictate",
        language: null,
        cancelled: true,
      };
      store.remember({ ...cancelled, id: "c0" });
      expect(store.history()[0]?.id).toBe(newest);
      store.remember(cancelled, speech(7));
      expect(store.history()[0]).toMatchObject({ id: "c1", text: "", cancelled: true });
      store.replaceText("c1", "said after all");
      expect(store.history()[0]).toMatchObject({ id: "c1", text: "said after all" });
      expect(store.history()[0]?.cancelled).toBeUndefined();
      store.clearHistory();
      expect(readdirSync(join(dir, "dictation-audio"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("are kept in the app's data folder, readable only by the person, with recent dictations", () => {
    const dir = mkdtempSync(join(tmpdir(), "dictation-test-"));
    try {
      const store = new DictationSettingsStore(dir, "darwin");
      expect(store.read()).toEqual(defaultDictationSettings("darwin"));
      store.write({ ...defaultDictationSettings("darwin"), enabled: true });
      for (let index = 0; index < DICTATION_HISTORY_MAX + 5; index += 1) {
        store.remember({
          id: `d${index}`,
          text: `text ${index}`,
          at: new Date(index).toISOString(),
          profileName: "Dictate",
          language: null,
        });
      }
      const again = new DictationSettingsStore(dir, "darwin");
      expect(again.read().enabled).toBe(true);
      expect(again.history()).toHaveLength(DICTATION_HISTORY_MAX);
      expect(again.history()[0]!.id).toBe(`d${DICTATION_HISTORY_MAX + 4}`);
      expectOnlyThePersonCanRead(join(dir, "dictation.json"));
      again.clearHistory();
      expect(again.history()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("dictation platforms", () => {
  test("the Mac key watcher gets each shortcut's flag masks and reports clean and dirty releases", () => {
    expect(
      JSON.parse(
        macKeyWatchArgument([
          { id: "a", shortcut: { kind: "modifierChord", modifiers: ["control", "fn"] } },
          { id: "b", shortcut: { kind: "modifierPair", modifier: "option" } },
        ]),
      ),
    ).toEqual([
      { id: "a", chord: 0x40000 | 0x800000 },
      { id: "b", pair: [0x20, 0x40] },
    ]);
    expect(parseKeyLine("ready")).toEqual({ kind: "ready" });
    expect(parseKeyLine("down a\n")).toEqual({ kind: "down", id: "a" });
    expect(parseKeyLine("up a clean")).toEqual({ kind: "up", id: "a", clean: true });
    expect(parseKeyLine("up a dirty")).toEqual({ kind: "up", id: "a", clean: false });
    expect(parseKeyLine("noise")).toBeNull();
  });

  test("Linux types with xdotool on X11 and wtype or ydotool on Wayland, or only copies", () => {
    const found = (names: string[]) => (name: string) =>
      names.includes(name) ? `/usr/bin/${name}` : null;
    expect(linuxPasteTool({ XDG_SESSION_TYPE: "x11" }, found(["xdotool"]))).toEqual({
      tool: "xdotool",
      path: "/usr/bin/xdotool",
    });
    expect(linuxPasteTool({ WAYLAND_DISPLAY: "wayland-0" }, found(["ydotool"]))).toEqual({
      tool: "ydotool",
      path: "/usr/bin/ydotool",
    });
    expect(linuxPasteTool({ XDG_SESSION_TYPE: "x11" }, found([]))).toEqual({
      tool: null,
      blocker: "xdotool",
    });
    expect(linuxPasteTool({ WAYLAND_DISPLAY: "wayland-0" }, found([]))).toEqual({
      tool: null,
      blocker: "wtype",
    });
    expect(linuxPasteArguments("xdotool")).toEqual(["key", "--clearmodifiers", "ctrl+v"]);
  });

  test("a page's report is checked before the app acts on it", () => {
    expect(
      parseDictationReport({ dictationId: "d1", phase: "recording", startedAt: 5, level: 3 }),
    ).toEqual({ dictationId: "d1", phase: "recording", startedAt: 5, level: 1 });
    expect(
      parseDictationReport({
        dictationId: "d1",
        phase: "recording",
        startedAt: 5,
        level: 0,
        warning: "x".repeat(400),
      }),
    ).toEqual({
      dictationId: "d1",
      phase: "recording",
      startedAt: 5,
      level: 0,
      warning: "x".repeat(300),
    });
    expect(
      parseDictationReport({
        dictationId: "d1",
        phase: "recording",
        startedAt: 5,
        level: 0,
        warning: 7,
      }),
    ).toEqual({ dictationId: "d1", phase: "recording", startedAt: 5, level: 0 });
    expect(parseDictationReport({ dictationId: "d1", phase: "done", text: 4 })).toBeNull();
    expect(parseDictationReport({ dictationId: "d1", phase: "failed", message: " " })).toEqual({
      dictationId: "d1",
      phase: "failed",
      message: "Dictation failed.",
      retryable: false,
    });
    expect(parseDictationReport({ phase: "cancelled" })).toBeNull();
    expect(
      parseDictationReport({
        dictationId: "d1",
        phase: "cancelled",
        audio: { mimeType: "audio/webm", bytes: new Uint8Array([4]), durationMilliseconds: 3_000 },
      }),
    ).toEqual({
      dictationId: "d1",
      phase: "cancelled",
      audio: { mimeType: "audio/webm", bytes: new Uint8Array([4]), durationMilliseconds: 3_000 },
    });
    expect(parseDictationReport({ dictationId: "d1", phase: "cancelled", audio: "x" })).toEqual({
      dictationId: "d1",
      phase: "cancelled",
    });
    // A held-up dictation's warning, and what a cancel kept, are short sentences, or dropped.
    expect(
      parseDictationReport({ dictationId: "d1", phase: "transcribing", warning: "y".repeat(400) }),
    ).toEqual({ dictationId: "d1", phase: "transcribing", warning: "y".repeat(300) });
    expect(parseDictationReport({ dictationId: "d1", phase: "transcribing", warning: 3 })).toEqual({
      dictationId: "d1",
      phase: "transcribing",
    });
    expect(
      parseDictationReport({
        dictationId: "d1",
        phase: "cancelled",
        audio: { mimeType: "audio/webm", bytes: new Uint8Array([4]), durationMilliseconds: 3_000 },
        notice: "Kept.",
      }),
    ).toMatchObject({ phase: "cancelled", notice: "Kept." });
    // Without speech there is nothing kept to name.
    expect(
      parseDictationReport({ dictationId: "d1", phase: "cancelled", notice: "Kept." }),
    ).toEqual({ dictationId: "d1", phase: "cancelled" });
    expect(parseDictationReport({ dictationId: "d1", phase: "elsewhere" })).toBeNull();
    // Speech comes with the text when it is audio; anything else is dropped, not the text.
    const bytes = new Uint8Array([1, 2]);
    expect(
      parseDictationReport({
        dictationId: "d1",
        phase: "done",
        text: "hi",
        audio: { mimeType: "audio/webm;codecs=opus", bytes, durationMilliseconds: 12.4 },
      }),
    ).toEqual({
      dictationId: "d1",
      phase: "done",
      text: "hi",
      audio: { mimeType: "audio/webm;codecs=opus", bytes, durationMilliseconds: 12 },
    });
    expect(
      parseDictationReport({
        dictationId: "d1",
        phase: "done",
        text: "hi",
        audio: { mimeType: "text/html", bytes, durationMilliseconds: 1 },
      }),
    ).toEqual({ dictationId: "d1", phase: "done", text: "hi" });
    expect(
      parseDictationReport({
        dictationId: "d1",
        phase: "done",
        text: "hi",
        notice: "z".repeat(400),
      }),
    ).toEqual({ dictationId: "d1", phase: "done", text: "hi", notice: "z".repeat(300) });
    expect(
      parseDictationReport({ dictationId: "d1", phase: "done", text: "hi", notice: 3 }),
    ).toEqual({ dictationId: "d1", phase: "done", text: "hi" });
  });

  test("the window's buttons name an action", () => {
    expect(hudAction("retry")).toBe("retry");
    expect(hudAction("nothing")).toBeNull();
    expect(hudAction(200)).toBeNull();
  });
});

describe("the dictation pill's window", () => {
  test("lets its hidden page be throttled on Windows only, where it otherwise takes no press when shown again", () => {
    for (const platform of ["win32", "darwin", "linux"] as const) {
      FakeBrowserWindow.made = [];
      const hud = new DictationHud(platform);
      hud.show({ kind: "transcribing", label: null });
      expect(FakeBrowserWindow.made[0]!.options).toMatchObject({
        focusable: false,
        webPreferences: { backgroundThrottling: platform === "win32" },
      });
      hud.destroy();
    }
  });
});

describe("the dictation pill's buttons", () => {
  /** The pill's page script, run against just enough of a document to press its buttons. */
  function hudPage() {
    const script = /<script>([\s\S]*)<\/script>/u.exec(DICTATION_HUD_HTML)![1]!;
    class Element extends EventTarget {
      className = "";
      innerHTML = "";
      title = "";
      style = {};
      children: Element[] = [];
      private text = "";
      get textContent() {
        return this.text;
      }
      set textContent(text: string) {
        this.text = text;
        this.children = [];
      }
      get childElementCount() {
        return this.children.length;
      }
      append(...nodes: Element[]) {
        this.children.push(...nodes);
      }
      setAttribute() {}
      querySelectorAll() {
        return [];
      }
      getBoundingClientRect() {
        return { width: 200 };
      }
    }
    const pill = new Element();
    const run = new Function("document", `${script}\nreturn (code) => eval(code);`)({
      getElementById: () => pill,
      createElement: () => new Element(),
    }) as (code: string) => unknown;
    const find = (node: Element, name: string): Element | undefined =>
      node.title === name || node.textContent === name
        ? node
        : node.children.map((child) => find(child, name)).find(Boolean);
    return {
      run,
      press: (name: string) => find(pill, name)!.dispatchEvent(new Event("click")),
    };
  }

  test("tell what they do on every press, in the first show and later ones", async () => {
    FakeBrowserWindow.made = [];
    const page = hudPage();
    FakeWebContents.answer = async (code) => page.run(code);
    const logged: string[] = [];
    const hud = new DictationHud("linux", () => ENGLISH_DICTATION_WORDS, {
      log: (message) => logged.push(message),
    });
    const told: DictationHudAction[] = [];
    hud.onAction((action) => {
      told.push(action);
      if (action === "retry") throw new Error("no");
    });
    const words = ENGLISH_DICTATION_WORDS;
    const press = async (name: string) => {
      page.press(name);
      await wait(5);
    };
    try {
      for (const _show of [1, 2]) {
        told.length = 0;
        hud.show({ kind: "transcribing", label: null });
        await wait(5);
        await press(words.cancel);
        hud.show({
          kind: "notice",
          tone: "error",
          message: "It failed",
          actions: ["retry", "settings", "dismiss"],
        });
        await wait(5);
        // A button whose action fails leaves the others working.
        await press(words.retry);
        await press(words.settings ?? "");
        await press(words.close);
        expect(told).toEqual(["cancel", "retry", "settings", "dismiss"]);
        hud.show({ kind: "hidden" });
        await wait(5);
      }
      expect(FakeBrowserWindow.made).toHaveLength(1);
      expect(logged).toHaveLength(2);
    } finally {
      hud.destroy();
      FakeWebContents.answer = async () => 200;
    }
  });
});

describe("the dictation pill outlives its page", () => {
  const recording: DictationHudState = {
    kind: "recording",
    startedAt: 1,
    level: null,
    label: null,
    warning: null,
    hold: false,
  };
  const transcribing: DictationHudState = { kind: "transcribing", label: null };
  const never = () => new Promise<unknown>(() => undefined);

  function pill() {
    FakeBrowserWindow.made = [];
    FakeWebContents.answer = async () => 200;
    const logged: string[] = [];
    const hud = new DictationHud("darwin", () => ENGLISH_DICTATION_WORDS, {
      log: (message) => logged.push(message),
      answerMs: 20,
    });
    const windows = () => FakeBrowserWindow.made;
    const showing = () => windows().filter((window) => window.visible && !window.destroyed);
    return { hud, logged, windows, showing };
  }

  test("a page that died while hidden: the next show builds a fresh window and shows it", async () => {
    const p = pill();
    p.hud.show(recording);
    await wait(5);
    p.hud.show({ kind: "hidden" });
    await wait(5);
    const first = p.windows()[0]!;
    expect(first.visible).toBe(false);

    first.webContents.emit("render-process-gone", {}, { reason: "killed", exitCode: 9 });
    expect(first.destroyed).toBe(true);
    p.hud.show(transcribing);
    await wait(5);

    expect(p.windows()).toHaveLength(2);
    expect(p.showing()).toEqual([p.windows()[1]!]);
    expect(p.windows()[1]!.webContents.scripts.at(-1)).toContain('"transcribing"');
    // Still a panel that never takes the keyboard.
    expect(p.windows()[1]!.options).toMatchObject({ type: "panel", focusable: false });
    expect(p.logged.join("\n")).toContain("killed");
    p.hud.destroy();
  });

  test("a page that dies while showing comes back with what it showed", async () => {
    const p = pill();
    p.hud.show(recording);
    await wait(5);
    p.windows()[0]!.webContents.emit("unresponsive");
    await wait(5);

    expect(p.windows()).toHaveLength(2);
    expect(p.showing()).toEqual([p.windows()[1]!]);
    expect(p.windows()[1]!.webContents.scripts.at(-1)).toContain('"recording"');
    p.hud.destroy();
  });

  for (const [how, answer] of [
    ["fails", () => Promise.reject(new Error("Render frame was disposed"))],
    ["never answers", never],
  ] as const) {
    test(`a page that ${how}: its window is thrown away and the state shows in a fresh one`, async () => {
      const p = pill();
      p.hud.show(recording);
      await wait(5);
      p.hud.show({ kind: "hidden" });
      await wait(5);
      const first = p.windows()[0]!;
      first.webContents.answer = answer;

      p.hud.show(transcribing);
      await wait(60);

      expect(first.destroyed).toBe(true);
      expect(p.windows()).toHaveLength(2);
      expect(p.showing()).toEqual([p.windows()[1]!]);
      expect(p.windows()[1]!.webContents.scripts.at(-1)).toContain('"transcribing"');
      expect(p.logged.some((message) => message.includes("failed"))).toBe(true);
      p.hud.destroy();
    });
  }

  test("builds it again once, not in a loop", async () => {
    const p = pill();
    FakeWebContents.answer = () => Promise.reject(new Error("gone"));
    p.hud.show(recording);
    await wait(60);

    expect(p.windows()).toHaveLength(2);
    expect(p.windows().every((window) => window.destroyed)).toBe(true);
    expect(p.logged).toHaveLength(2);
    FakeWebContents.answer = async () => 200;
  });
});

describe("handleDictationIpc", () => {
  test("a cancelled navigation keeps the page listening; leaving its document doesn't", () => {
    const listening: boolean[] = [];
    const handlers = new Map<string, (event: unknown, arg?: unknown) => unknown>();
    handleDictationIpc({
      ipcMain: {
        handle: (channel: string, run: (event: unknown, arg?: unknown) => unknown) =>
          handlers.set(channel, run),
        on: (channel: string, run: (event: unknown, arg?: unknown) => unknown) =>
          handlers.set(channel, run),
      } as never,
      dictation: {
        onChange: () => () => {},
        listen: (_page: unknown, value: boolean) => listening.push(value),
      } as never,
      allow: () => {},
    });
    const page = new FakeWebContents();
    handlers.get(DESKTOP_IPC.dictationListen)!({ sender: page }, true);
    // A link the app opens in the browser starts a navigation, then cancels it.
    page.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    page.emit("did-fail-provisional-load", {}, -3, "ERR_ABORTED", "https://example.com/", true);
    expect(listening).toEqual([true]);
    page.emit(
      "did-fail-provisional-load",
      {},
      -106,
      "ERR_INTERNET_DISCONNECTED",
      "https://x/",
      true,
    );
    expect(listening).toEqual([true, false]);
  });
});
