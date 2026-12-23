import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { PlatformKeyboardShortcuts } from "@opengeni/contracts/keyboard-shortcut-settings";
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

let root: Root | undefined;
let Shell: typeof import("./react-18-session-shell-fixture").EmbeddedSessionShell;
let actionsModule: typeof import("../src/app/lib/actions/actions-provider");
let context: typeof import("../src/app/lib/custom-shortcuts-context");
let saved: PlatformKeyboardShortcuts;
let openSheet: (() => void) | undefined;

/** Everything that shows New chat's key reads it from here. */
function Tooltip() {
  const sheet = actionsModule.useShortcutSheet();
  openSheet = sheet?.open;
  return (
    <>
      <p data-tooltip="">{actionsModule.useActionShortcut("chat.new")?.label ?? "no key"}</p>
      <p data-help="">{sheet ? (sheet.label ?? "no key") : "no sheet"}</p>
    </>
  );
}

function Person(props: { children: ReactNode; keptIn?: "account" | "browser" | undefined }) {
  const [changes, setChanges] = useState<PlatformKeyboardShortcuts>(saved);
  return (
    <context.CustomShortcutsProvider
      value={{
        changes,
        save: (next) => {
          saved = next;
          setChanges(next);
        },
        keptIn: props.keptIn ?? "account",
        saveFailed: false,
      }}
    >
      {props.children}
    </context.CustomShortcutsProvider>
  );
}

beforeAll(async () => {
  // Narrow, so the chat list stays in its closed drawer and asks for no data.
  GlobalRegistrator.register({ url: "https://app.example.com/", width: 440, height: 800 });
  Object.defineProperty(navigator, "platform", { value: "Win32", configurable: true });
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  ({ EmbeddedSessionShell: Shell } = await import("./react-18-session-shell-fixture"));
  actionsModule = await import("../src/app/lib/actions/actions-provider");
  context = await import("../src/app/lib/custom-shortcuts-context");
  await import("../src/app/components/command-menu/shortcut-sheet");
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

afterAll(() => GlobalRegistrator.unregister());

async function show(
  changes: PlatformKeyboardShortcuts = {},
  options: { person?: boolean; keptIn?: "account" | "browser" } = {},
) {
  saved = changes;
  const shell = (
    <Shell container={document.body} keyboardShortcuts>
      <Tooltip />
    </Shell>
  );
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root!.render(
      options.person === false ? shell : <Person keptIn={options.keptIn}>{shell}</Person>,
    ),
  );
  await act(async () => {
    openSheet!();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function press(init: KeyboardEventInit, target: EventTarget = document.activeElement!) {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, composed: true, ...init }),
    );
    target.dispatchEvent(
      new KeyboardEvent("keyup", { bubbles: true, cancelable: true, composed: true, ...init }),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
}

const sheet = () =>
  document.querySelector<HTMLElement>('[data-og-shortcut-sheet][data-state="open"]');
const button = (name: string | RegExp) => {
  const found = [...document.querySelectorAll<HTMLElement>("[data-og-shortcut-sheet] button")].find(
    (each) => {
      const label = each.getAttribute("aria-label") ?? each.textContent ?? "";
      return typeof name === "string" ? label === name : name.test(label);
    },
  );
  if (!found) throw new Error(`No button ${name}`);
  return found;
};
const hasButton = (name: string | RegExp) => {
  try {
    return Boolean(button(name));
  } catch {
    return false;
  }
};
const click = (name: string | RegExp) => act(async () => button(name).click());
const panel = () => document.querySelector("[data-shortcut-panel]")?.textContent ?? null;
const text = (selector: string) => document.querySelector(selector)?.textContent;

const CTRL_J = { key: "j", code: "KeyJ", ctrlKey: true };
const CTRL_K = { key: "k", code: "KeyK", ctrlKey: true };

describe("choosing your own shortcuts", () => {
  test("a new key is saved, shown everywhere and used at once", async () => {
    await show();
    expect(text("[data-tooltip]")).toBe("Ctrl+Shift+O");
    await click("Customize");
    await click(/^Change shortcut for New chat/);
    expect(panel()).toContain("Press the new keys");
    await press(CTRL_J);
    expect(saved).toEqual({ "chat.new": [{ code: "KeyJ", mod: true }] });
    expect(panel()).toBeNull();
    expect(text("[data-tooltip]")).toBe("Ctrl+J");
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Change shortcut for New chat, now Ctrl+J",
    );
    expect(sheet()?.textContent).toContain("New chat is now Ctrl+J.");
  });

  test("the overview's own key moves with it", async () => {
    await show();
    await click("Customize");
    await click(/^Change shortcut for Keyboard shortcuts/);
    await press(CTRL_J);
    await press({ key: "/", code: "Slash", ctrlKey: true });
    expect(sheet()).not.toBeNull();
    await press(CTRL_J);
    expect(sheet()).toBeNull();
  });

  test("a key someone else owns is not saved, and the next press is another try", async () => {
    await show();
    await click("Customize");
    await click(/^Change shortcut for New chat/);
    await press({ key: "t", code: "KeyT", ctrlKey: true });
    expect(panel()).toContain("Ctrl+T opens a new tab in your browser. Try another.");
    await press({ key: "j", code: "KeyJ" });
    expect(panel()).toContain("needs Ctrl with it");
    expect(saved).toEqual({});
    await press(CTRL_J);
    expect(saved).toEqual({ "chat.new": [{ code: "KeyJ", mod: true }] });
  });

  test("a key in use says by what, and moves only when asked to", async () => {
    await show();
    await click("Customize");
    await click(/^Change shortcut for New chat/);
    await press(CTRL_K);
    expect(panel()).toContain("is used by Search chats, apps and actions.");
    expect(saved).toEqual({});
    // The menu the key opens stays closed while it is being recorded.
    expect(document.querySelector("[data-og-command-menu]")).toBeNull();
    await click("Use it here instead");
    expect(saved).toEqual({ "chat.new": [{ code: "KeyK", mod: true }] });
    expect(hasButton("Add shortcut for Search chats, apps and actions")).toBe(true);
    await click("Reset New chat");
    expect(saved).toEqual({});
    expect(text("[data-tooltip]")).toBe("Ctrl+Shift+O");
  });

  test("resetting an action whose key was given away asks first", async () => {
    await show({
      "chat.new": [{ code: "KeyK", mod: true }],
      "commandMenu.open": [{ code: "KeyJ", mod: true }],
    });
    await click("Customize");
    await click("Reset Search chats, apps and actions");
    expect(panel()).toContain("is now used by New chat.");
    expect(saved["chat.new"]).toBeDefined();
    await click("Take it back");
    expect(saved).toEqual({});
  });

  test("Esc leaves the key as it was and the sheet open", async () => {
    await show();
    await click("Customize");
    await click(/^Change shortcut for New chat/);
    await press({ key: "Escape", code: "Escape" });
    expect(panel()).toBeNull();
    expect(sheet()).not.toBeNull();
    expect(saved).toEqual({});
    await press(CTRL_J);
    expect(saved).toEqual({});
  });

  test("moving on to another row ends the first", async () => {
    await show();
    await click("Customize");
    await click(/^Change shortcut for New chat/);
    await click(/^Add shortcut for Fork chat/);
    expect(document.querySelectorAll("[data-shortcut-panel]")).toHaveLength(1);
    await press(CTRL_J);
    expect(saved).toEqual({ "chat.fork": [{ code: "KeyJ", mod: true }] });
  });

  test("a removed key is gone, also from the Help menu, which still opens the overview", async () => {
    await show();
    await click("Customize");
    await click(/^Change shortcut for Keyboard shortcuts/);
    await click("Remove shortcut");
    expect(saved).toEqual({ "help.shortcuts": [] });
    expect(text("[data-help]")).toBe("no key");
  });

  test("Reset all asks, then brings every standard key back", async () => {
    await show({ "chat.new": [{ code: "KeyJ", mod: true }], "chat.pin": [] });
    await click("Customize");
    await click("Reset all");
    expect(Object.keys(saved)).toHaveLength(2);
    await click("Reset all");
    expect(saved).toEqual({});
    expect(hasButton("Reset all")).toBe(false);
  });

  test("a key only the desktop app can use is named on its row, beside the one that works here", async () => {
    await show({ "chat.pin": [{ code: "KeyP", mod: true, shift: true }] });
    await click("Customize");
    expect(text('[data-shortcut-row="chat.pin"]')).toContain("in the desktop app");
    expect(text('[data-shortcut-row="chat.archive"]')).not.toContain("in the desktop app");
  });

  test("it says where the changes are kept", async () => {
    await show({}, { keptIn: "browser" });
    await click("Customize");
    expect(sheet()?.textContent).toContain("in this browser");
  });

  test("pinned chats keep their row of numbers", async () => {
    await show();
    await click("Customize");
    expect(sheet()?.textContent).toContain("Pinned chats 1 to 9");
    expect(hasButton(/Pinned chats/)).toBe(false);
  });

  test("an embedded app only shows the keys", async () => {
    await show({}, { person: false });
    expect(sheet()).not.toBeNull();
    expect(hasButton("Customize")).toBe(false);
    expect(sheet()?.textContent).not.toContain("Fork chat");
  });
});
