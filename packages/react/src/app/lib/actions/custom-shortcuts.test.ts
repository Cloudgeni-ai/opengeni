import { describe, expect, test } from "bun:test";
import type { PlatformKeyboardShortcuts } from "@opengeni/contracts/keyboard-shortcut-settings";
import {
  applicableChords,
  chordLabel,
  matchesChord,
  type ActionSurface,
  type ChordPlatform,
} from "./chords";
import {
  canChangeShortcut,
  customChord,
  removeShortcut,
  resetShortcut,
  resetTakesFrom,
  resolveShortcuts,
  setShortcut,
  shortcutHolder,
  shortcutsFor,
} from "./custom-shortcuts";
import { refusalText, shortcutRefusal } from "./key-owners";
import { appActions, findAction, menuChord } from "./registry";
import { readPress } from "./shortcut-recorder";

const SURFACES: ActionSurface[] = ["web", "desktop"];
const PLATFORMS: ChordPlatform[] = ["mac", "other"];
const action = (id: string) => findAction(id)!;

function labels(
  changes: PlatformKeyboardShortcuts | null,
  id: string,
  surface: ActionSurface = "web",
  platform: ChordPlatform = "other",
): string[] {
  return shortcutsFor(resolveShortcuts(changes, surface, platform), id).map((chord) =>
    chordLabel(chord, platform),
  );
}

describe("a person's own shortcuts", () => {
  for (const surface of SURFACES) {
    for (const platform of PLATFORMS) {
      test(`someone who changed nothing has the standard keys (${surface}, ${platform})`, () => {
        for (const changes of [null, undefined, {}]) {
          const shortcuts = resolveShortcuts(changes, surface, platform);
          for (const each of appActions()) {
            expect([...shortcutsFor(shortcuts, each.id)]).toEqual(
              applicableChords(each.chords, surface, platform),
            );
          }
        }
      });

      test(`every standard key could be chosen again (${surface}, ${platform})`, () => {
        const refused = appActions()
          .filter(canChangeShortcut)
          .flatMap((each) =>
            applicableChords(each.chords, surface, platform)
              .filter((chord) => !chord.character)
              .flatMap((chord) => {
                const refusal = shortcutRefusal(chord, surface, platform);
                return refusal ? [`${each.id}: ${refusalText(refusal, chord, platform)}`] : [];
              }),
          );
        expect(refused).toEqual([]);
      });
    }
  }

  test("a chosen key replaces the action's own", () => {
    const changes = setShortcut({}, action("chat.new"), { code: "KeyJ", mod: true }, "other");
    expect(changes).toEqual({ "chat.new": [{ code: "KeyJ", mod: true }] });
    expect(labels(changes, "chat.new")).toEqual(["Ctrl+J"]);
    expect(labels(changes, "chat.new", "desktop")).toEqual(["Ctrl+J"]);
    expect(menuChord(action("chat.new"), "other", resolveKeys(changes, "chat.new"))).toBe(
      "CmdOrCtrl+J",
    );
  });

  test("a key belongs to one action: a standard one gives way and comes back", () => {
    const key = { code: "KeyK", mod: true };
    expect(shortcutHolder(customChord(key), "chat.new", {}, "web", "other")?.id).toBe(
      "commandMenu.open",
    );
    const changes = setShortcut({}, action("chat.new"), key, "other");
    expect(labels(changes, "chat.new")).toEqual(["Ctrl+K"]);
    expect(labels(changes, "commandMenu.open")).toEqual([]);
    expect(resetTakesFrom(changes, action("commandMenu.open"), "other")?.holder.id).toBe(
      "chat.new",
    );
    const back = resetShortcut(changes, action("commandMenu.open"), "other");
    expect(back).toEqual({});
    expect(labels(back, "commandMenu.open")).toEqual(["Ctrl+K"]);
    expect(labels(back, "chat.new")).toEqual(["Ctrl+Shift+O"]);
  });

  test("who chose a key loses it to who chooses it next, and has the standard one again", () => {
    const key = { code: "KeyJ", mod: true };
    const first = setShortcut({}, action("chat.new"), key, "other");
    const second = setShortcut(first, action("chat.pin"), key, "other");
    expect(labels(second, "chat.pin")).toEqual(["Ctrl+J"]);
    expect(labels(second, "chat.new")).toEqual(["Ctrl+Shift+O"]);
  });

  test("choosing the standard key again changes nothing", () => {
    const changed = setShortcut({}, action("chat.pin"), { code: "KeyJ", mod: true }, "other");
    expect(
      setShortcut(changed, action("chat.pin"), { code: "KeyP", mod: true, alt: true }, "other"),
    ).toEqual({});
  });

  test("a removed key is gone, and the question mark goes with it", () => {
    expect(labels({}, "help.shortcuts")).toEqual(["Ctrl+/", "?"]);
    const moved = setShortcut({}, action("help.shortcuts"), { code: "KeyJ", mod: true }, "other");
    expect(labels(moved, "help.shortcuts")).toEqual(["Ctrl+J", "?"]);
    expect(labels(removeShortcut({}, action("help.shortcuts")), "help.shortcuts")).toEqual([]);
  });

  test("a key the browser keeps works in the desktop app; the browser goes on with the standard one", () => {
    const changes = setShortcut({}, action("chat.pin"), { code: "KeyT", mod: true }, "other");
    expect(labels(changes, "chat.pin", "desktop")).toEqual(["Ctrl+T"]);
    expect(labels(changes, "chat.pin", "web")).toEqual(["Ctrl+Alt+P"]);
  });

  test("saved keys for actions this release doesn't know, or can't move, change nothing", () => {
    const changes = {
      "go.somewhereNew": [{ code: "KeyK", mod: true }],
      "go.pinnedChat": [{ code: "KeyJ", mod: true }],
    };
    expect(labels(changes, "commandMenu.open")).toEqual(["Ctrl+K"]);
    expect(labels(changes, "go.pinnedChat", "desktop")).toHaveLength(9);
  });

  test("keys the desktop menu bar can't take stay out of it, so it keeps its other items", () => {
    const oslash = setShortcut(
      {},
      action("chat.new"),
      { code: "Semicolon", mod: true, label: "Ø" },
      "mac",
    );
    expect(labels(oslash, "chat.new", "desktop", "mac")).toEqual(["⌘Ø"]);
    expect(menuChord(action("chat.new"), "mac", resolveKeys(oslash, "chat.new", "mac"))).toBeNull();
  });
});

function resolveKeys(
  changes: PlatformKeyboardShortcuts,
  id: string,
  platform: ChordPlatform = "other",
) {
  return shortcutsFor(resolveShortcuts(changes, "desktop", platform), id);
}

describe("keys that belong to someone else", () => {
  const said = (
    chord: Parameters<typeof shortcutRefusal>[0],
    surface: ActionSurface,
    platform: ChordPlatform,
  ) => {
    const refusal = shortcutRefusal(chord, surface, platform);
    return refusal ? refusalText(refusal, chord, platform) : null;
  };

  test("the browser's keys are refused on the web and free in the desktop app", () => {
    const newTab = { code: "KeyT", mod: true };
    expect(said(newTab, "web", "mac")).toBe("⌘T opens a new tab in your browser.");
    expect(said(newTab, "web", "other")).toBe("Ctrl+T opens a new tab in your browser.");
    expect(said(newTab, "desktop", "mac")).toBeNull();
  });

  test("typing, editing and system keys are refused everywhere", () => {
    for (const surface of SURFACES) {
      expect(said({ code: "KeyJ" }, surface, "mac")).toContain("needs ⌘ or ⌃");
      expect(said({ code: "KeyJ", shift: true }, surface, "other")).toContain("needs Ctrl");
      // A key that types nothing isn't said to.
      expect(said({ code: "F12" }, surface, "other")).toBe("F12 needs Ctrl or Alt with it.");
      expect(said({ code: "F12" }, surface, "mac")).toBe("F12 needs ⌘, ⌃ or ⌥ with it.");
      // Option types characters, and AltGr does on Windows.
      expect(said({ code: "KeyJ", alt: true }, surface, "mac")).not.toBeNull();
      expect(said({ code: "KeyC", mod: true }, surface, "other")).toBe("Ctrl+C copies.");
      expect(said({ code: "KeyQ", mod: true }, surface, "mac")).toBe("⌘Q quits the app.");
      expect(said({ code: "Enter", mod: true }, surface, "mac")).toContain("sends messages");
      expect(said({ code: "Digit3", mod: true }, surface, "mac")).not.toBeNull();
    }
  });

  test("on AZERTY the key labelled A selects all, wherever it sits", () => {
    expect(said({ code: "KeyQ", mod: true, label: "A" }, "web", "other")).toBe(
      "Ctrl+A selects all text.",
    );
    expect(said({ code: "KeyA", mod: true, label: "Q" }, "desktop", "other")).toBe(
      "Ctrl+Q quits the app.",
    );
  });
});

describe("reading the keys someone presses", () => {
  const press = (code: string, key: string, modifiers = "", altGraph = false) => ({
    code,
    key,
    metaKey: modifiers.includes("meta"),
    ctrlKey: modifiers.includes("ctrl"),
    altKey: modifiers.includes("alt"),
    shiftKey: modifiers.includes("shift"),
    getModifierState: (name: string) => altGraph && name === "AltGraph",
  });
  const NORWEGIAN = new Map([
    ["Semicolon", "ø"],
    ["KeyJ", "j"],
  ]);

  /** What was recorded must be what the same press then runs. */
  function recorded(event: ReturnType<typeof press>, platform: ChordPlatform, layout = NORWEGIAN) {
    const result = readPress(event, platform, layout);
    if (result.kind !== "key") return result;
    const chord = customChord(result.key);
    expect(matchesChord({ ...event, repeat: false, isComposing: false }, chord, platform)).toBe(
      true,
    );
    return chordLabel(chord, platform);
  }

  test("letters, digits and arrows, in the platform's notation", () => {
    expect(recorded(press("KeyJ", "j", "meta"), "mac")).toBe("⌘J");
    expect(recorded(press("KeyJ", "J", "ctrl shift"), "other")).toBe("Ctrl+Shift+J");
    expect(recorded(press("KeyJ", "∆", "meta alt"), "mac")).toBe("⌥⌘J");
    expect(recorded(press("Digit7", "/", "ctrl alt"), "other")).toBe("Ctrl+Alt+7");
    expect(recorded(press("ArrowUp", "ArrowUp", "alt shift ctrl"), "other")).toBe(
      "Ctrl+Alt+Shift+↑",
    );
  });

  test("/ is one shortcut on every layout", () => {
    expect(readPress(press("Digit7", "/", "meta shift"), "mac", NORWEGIAN)).toEqual({
      kind: "key",
      key: { code: "Slash", mod: true },
    });
    expect(readPress(press("Slash", "/", "meta"), "mac", null)).toEqual({
      kind: "key",
      key: { code: "Slash", mod: true },
    });
  });

  test("a letter only this layout has keeps its own name", () => {
    expect(recorded(press("Semicolon", "ø", "meta"), "mac")).toBe("⌘Ø");
    expect(recorded(press("Semicolon", "Ø", "ctrl shift"), "other", new Map())).toBe(
      "Ctrl+Shift+Ø",
    );
    // The same shortcut is not US ⌘;, which sits on another key there.
    expect(
      matchesChord(
        { ...press("Comma", ";", "meta"), repeat: false, isComposing: false },
        { code: "Semicolon", mod: true, label: "Ø" },
        "mac",
      ),
    ).toBe(false);
  });

  test("modifiers alone are not a key yet", () => {
    expect(readPress(press("MetaLeft", "Meta", "meta shift"), "mac", null)).toEqual({
      kind: "held",
      keys: ["⇧", "⌘"],
    });
  });

  test("AltGr and the Windows key say why not", () => {
    expect(readPress(press("KeyJ", "j", "meta"), "other", null).kind).toBe("refused");
    expect(readPress(press("Digit2", "@", "ctrl alt", true), "other", null).kind).toBe("refused");
  });
});
