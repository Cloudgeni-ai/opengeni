// The desktop app's menu bar and the page's keyboard shortcuts share one
// keyboard. The page handles its keys first and calls preventDefault, so a page
// chord equal to a menu accelerator silently kills that menu item (⌥⌘1 – ⌥⌘9,
// the account switcher, went dead this way). Every key belongs to one owner.
import { describe, expect, mock, test } from "bun:test";
import type { MenuItemConstructorOptions } from "electron";

import { electronStub } from "../../../packages/desktop/test/electron-stub";
import {
  applicableChords,
  chordAccelerator,
} from "../../../packages/react/src/app/lib/actions/chords";
import {
  canChangeShortcut,
  removeShortcut,
  resolveShortcuts,
  setShortcut,
  shortcutsFor,
} from "../../../packages/react/src/app/lib/actions/custom-shortcuts";
import { shortcutRefusal } from "../../../packages/react/src/app/lib/actions/key-owners";
import {
  appActions,
  menuChord,
  menuOwnedChord,
} from "../../../packages/react/src/app/lib/actions/registry";

mock.module("electron", () => ({ ...electronStub, app: { isPackaged: false } }));
const { applicationMenuTemplate, readMenuActions } =
  await import("../../../packages/desktop/src/main/menu");

type Platform = "darwin" | "linux" | "win32";

/**
 * The keys Electron gives a standard role, per platform (null: no key). A role
 * missing here fails the test, so a new built-in menu item gets its key checked.
 */
function roleAccelerators(role: string, platform: Platform): (string | null)[] | undefined {
  const mac = platform === "darwin";
  const keys: Record<string, (string | null)[]> = {
    about: [null],
    services: [null],
    hide: [mac ? "Cmd+H" : null],
    hideothers: [mac ? "Alt+Cmd+H" : null],
    unhide: [null],
    quit: [platform === "win32" ? null : "CmdOrCtrl+Q"],
    close: ["CmdOrCtrl+W"],
    minimize: ["CmdOrCtrl+M"],
    zoom: [null],
    front: [null],
    togglefullscreen: [mac ? "Ctrl+Cmd+F" : "F11"],
    undo: ["CmdOrCtrl+Z"],
    redo: [platform === "win32" ? "Ctrl+Y" : "Shift+CmdOrCtrl+Z"],
    cut: ["CmdOrCtrl+X"],
    copy: ["CmdOrCtrl+C"],
    paste: ["CmdOrCtrl+V"],
    pasteandmatchstyle: [mac ? "Alt+Shift+Cmd+V" : null],
    delete: [null],
    selectall: ["CmdOrCtrl+A"],
    help: [null],
    window: [null],
  };
  // Menus a role fills in itself, as Electron builds them.
  const expands: Record<string, string[]> = {
    editmenu: mac
      ? ["undo", "redo", "cut", "copy", "paste", "pasteandmatchstyle", "delete", "selectall"]
      : ["undo", "redo", "cut", "copy", "paste", "delete", "selectall"],
    windowmenu: mac ? ["minimize", "zoom", "front"] : ["minimize", "zoom", "close"],
  };
  const name = role.toLowerCase();
  const roles = expands[name] ?? [name];
  if (roles.some((each) => !keys[each])) return undefined;
  return roles.flatMap((each) => keys[each]!);
}

/** One spelling per key, so "CmdOrCtrl+Alt+1" and "Alt+Cmd+1" compare equal. */
function normalize(accelerator: string, platform: Platform): string {
  const parts = accelerator.split("+");
  const key = parts.pop()!.toUpperCase();
  const modifiers = new Set(
    parts.map((part) => {
      switch (part) {
        case "CmdOrCtrl":
        case "CommandOrControl":
          return platform === "darwin" ? "Cmd" : "Ctrl";
        case "Command":
          return "Cmd";
        case "Control":
          return "Ctrl";
        case "Option":
          return "Alt";
        default:
          return part;
      }
    }),
  );
  return [...[...modifiers].sort(), key].join("+");
}

function menuAccelerators(
  items: readonly MenuItemConstructorOptions[],
  platform: Platform,
): string[] {
  return items.flatMap((item) => {
    let own: (string | null)[] = [];
    if (typeof item.accelerator === "string") own = [item.accelerator];
    else if (item.role) {
      const keys = roleAccelerators(item.role, platform);
      // A role this test doesn't know: add its keys to roleAccelerators.
      expect(keys === undefined ? `unknown role ${item.role}` : "known").toBe("known");
      own = keys ?? [];
    }
    return [
      ...own.filter((key): key is string => key !== null),
      ...(Array.isArray(item.submenu) ? menuAccelerators(item.submenu, platform) : []),
    ];
  });
}

function menuKeys(
  platform: Platform,
  /** False: the menu bar's own items only, without the page's keys. */
  pageKeys = true,
): Map<string, string> {
  const chordPlatform = platform === "darwin" ? "mac" : "other";
  const template = applicationMenuTemplate({
    productName: "Opengeni",
    // Nine accounts: every one of ⌥⌘1 – ⌥⌘9 is taken.
    accounts: Array.from({ length: 9 }, (_, index) => ({
      id: `account-${index + 1}`,
      label: `Account ${index + 1}`,
      active: index === 0,
    })),
    switchTo: () => undefined,
    addAccount: () => undefined,
    signOut: () => undefined,
    openSettings: () => undefined,
    command: () => undefined,
    // The page's actions with the keys the page hands the menu bar.
    pageActions: appActions()
      .filter((action) => action.desktopMenu)
      .map((action) => ({
        id: action.id,
        label: action.id,
        section: action.desktopMenu!,
        accelerator: pageKeys ? menuChord(action, chordPlatform) : null,
        enabled: true,
      })),
    updates: { state: { kind: "idle" }, run: () => undefined },
    contents: () => null,
  });
  const keys = new Map<string, string>();
  // macOS adds Enter Full Screen to the View menu and Emoji & Symbols to the
  // Edit menu itself, with these keys.
  const systemKeys = platform === "darwin" ? ["Ctrl+Cmd+F", "Ctrl+Cmd+Space"] : [];
  for (const accelerator of [...menuAccelerators(template, platform), ...systemKeys]) {
    const key = normalize(accelerator, platform);
    // Two menu items on one key: only one of them would ever run.
    expect(keys.has(key) ? `${accelerator} twice` : key).toBe(key);
    keys.set(key, accelerator);
  }
  return keys;
}

/** Every key a keyboard has that could be part of a shortcut. */
const CODES = [
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map((letter) => `Key${letter}`),
  ..."0123456789".split("").map((digit) => `Digit${digit}`),
  ...Array.from({ length: 24 }, (_, index) => `F${index + 1}`),
  ..."Up Down Left Right".split(" ").map((side) => `Arrow${side}`),
  ..."PageUp PageDown Home End Space Enter Delete Comma Period Slash Backslash".split(" "),
  ..."BracketLeft BracketRight Semicolon Quote Minus Equal Backquote IntlBackslash".split(" "),
];

const realPlatform = process.platform;
function onPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { value: platform });
}

describe("desktop menu bar and page shortcuts", () => {
  for (const platform of ["darwin", "linux", "win32"] as const) {
    test(`on ${platform}, no page shortcut takes a menu bar key`, () => {
      onPlatform(platform);
      try {
        const chordPlatform = platform === "darwin" ? "mac" : "other";
        const keys = menuKeys(platform);
        // The account switcher keeps its keys.
        expect(keys.has(normalize("CmdOrCtrl+Alt+2", platform))).toBe(true);
        // The standard roles' keys count too (Copy comes from the Edit menu role).
        expect(keys.has(normalize("CmdOrCtrl+C", platform))).toBe(true);
        const collisions: string[] = [];
        for (const action of appActions()) {
          const owned = menuOwnedChord(action, chordPlatform);
          for (const chord of applicableChords(action.chords, "desktop", chordPlatform)) {
            // The menu bar runs the key it shows for the page's own action.
            if (chord === owned) continue;
            const key = normalize(chordAccelerator(chord), platform);
            if (keys.has(key)) collisions.push(`${action.id} takes ${keys.get(key)}`);
          }
        }
        expect(collisions).toEqual([]);
      } finally {
        onPlatform(realPlatform);
      }
    });
  }

  for (const platform of ["darwin", "linux", "win32"] as const) {
    test(`on ${platform}, nobody can choose a menu bar key, and the menu bar takes every key they can`, () => {
      onPlatform(platform);
      try {
        const chordPlatform = platform === "darwin" ? "mac" : "other";
        const keys = menuKeys(platform, false);
        // Only development builds have it.
        keys.delete(normalize("Alt+Cmd+I", platform));
        const newChat = appActions().find((action) => action.id === "chat.new")!;
        const wrong: string[] = [];
        let chosen = 0;
        for (const code of CODES) {
          for (let bits = 0; bits < 16; bits++) {
            const key = {
              code,
              ...(bits & 1 ? { mod: true } : {}),
              ...(bits & 2 ? { shift: true } : {}),
              ...(bits & 4 ? { alt: true } : {}),
              ...(bits & 8 ? { control: true } : {}),
            };
            if (key.control && chordPlatform !== "mac") continue;
            if (shortcutRefusal(key, "desktop", chordPlatform)) continue;
            chosen++;
            const owner = keys.get(normalize(chordAccelerator(key), platform));
            if (owner) wrong.push(`can choose ${owner}`);
            const changes = setShortcut({}, newChat, key, chordPlatform);
            const chords = shortcutsFor(
              resolveShortcuts(changes, "desktop", chordPlatform),
              newChat.id,
            );
            const accelerator = menuChord(newChat, chordPlatform, chords);
            // The menu bar drops every item over one key it can't read.
            const item = { id: newChat.id, label: "New chat", section: "file", accelerator };
            if (!readMenuActions([{ ...item, enabled: true }])) wrong.push(`menu: ${accelerator}`);
          }
        }
        expect(chosen).toBeGreaterThan(100);
        expect(wrong).toEqual([]);
      } finally {
        onPlatform(realPlatform);
      }
    });
  }

  test("an action without its key has none in the menu bar", () => {
    for (const action of appActions()) {
      if (!action.desktopMenu || !canChangeShortcut(action)) continue;
      const shortcuts = resolveShortcuts(removeShortcut({}, action), "desktop", "mac");
      expect(menuChord(action, "mac", shortcutsFor(shortcuts, action.id))).toBeNull();
    }
  });
});
