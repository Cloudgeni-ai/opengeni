// The desktop app's menu bar and the page's keyboard shortcuts share one
// keyboard. The page handles its keys first and calls preventDefault, so a page
// chord equal to a menu accelerator silently kills that menu item (⌥⌘1 – ⌥⌘9,
// the account switcher, went dead this way). Every key belongs to one owner.
import { describe, expect, mock, test } from "bun:test";
import type { MenuItemConstructorOptions } from "electron";

import { electronStub } from "../../desktop/test/electron-stub";
import { applicableChords, chordAccelerator } from "../src/app/lib/actions/chords";
import { appActions, menuChord, menuOwnedChord } from "../src/app/lib/actions/registry";

mock.module("electron", () => ({ ...electronStub, app: { isPackaged: false } }));
const { applicationMenuTemplate } = await import("../../desktop/src/main/menu");

type Platform = "darwin" | "linux" | "win32";

/** Keys Electron gives the menu's standard roles. */
function roleAccelerators(platform: Platform): string[] {
  return platform === "darwin"
    ? [
        "Cmd+H",
        "Alt+Cmd+H",
        "Cmd+Q",
        "Cmd+W",
        "Cmd+M",
        "Ctrl+Cmd+F",
        "Cmd+Z",
        "Shift+Cmd+Z",
        "Cmd+X",
        "Cmd+C",
        "Cmd+V",
        "Alt+Shift+Cmd+V",
        "Cmd+A",
      ]
    : [
        "Ctrl+Q",
        "Ctrl+W",
        "Ctrl+M",
        "F11",
        "Ctrl+Z",
        platform === "win32" ? "Ctrl+Y" : "Ctrl+Shift+Z",
        "Ctrl+X",
        "Ctrl+C",
        "Ctrl+V",
        "Ctrl+A",
      ];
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

function menuAccelerators(items: readonly MenuItemConstructorOptions[]): string[] {
  return items.flatMap((item) => [
    ...(typeof item.accelerator === "string" ? [item.accelerator] : []),
    ...(Array.isArray(item.submenu) ? menuAccelerators(item.submenu) : []),
  ]);
}

function menuKeys(platform: Platform): Map<string, string> {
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
        accelerator: menuChord(action, chordPlatform),
        enabled: true,
      })),
    updates: { state: { kind: "idle" }, run: () => undefined },
    contents: () => null,
  });
  const keys = new Map<string, string>();
  for (const accelerator of [...menuAccelerators(template), ...roleAccelerators(platform)]) {
    const key = normalize(accelerator, platform);
    // Two menu items on one key: only one of them would ever run.
    expect(keys.has(key) ? `${accelerator} twice` : key).toBe(key);
    keys.set(key, accelerator);
  }
  return keys;
}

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
});
