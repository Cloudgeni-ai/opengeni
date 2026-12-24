import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

let root: Root | undefined;
let Shell: typeof import("./react-18-session-shell-fixture").EmbeddedSessionShell;
let useShortcutSheet: typeof import("../src/app/lib/actions/actions-provider").useShortcutSheet;
let openSheet: (() => void) | undefined;

function SheetOpener() {
  openSheet = useShortcutSheet()?.open;
  return null;
}

beforeAll(async () => {
  // Narrow, so the chat list stays in its closed drawer and asks for no data.
  GlobalRegistrator.register({ url: "https://app.example.com/", width: 440, height: 800 });
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  ({ EmbeddedSessionShell: Shell } = await import("./react-18-session-shell-fixture"));
  ({ useShortcutSheet } = await import("../src/app/lib/actions/actions-provider"));
  // The sheet loads on first use; have it ready.
  await import("../src/app/components/command-menu/shortcut-sheet");
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

afterAll(() => GlobalRegistrator.unregister());

async function show(children: ReactNode) {
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <Shell container={document.body} keyboardShortcuts>
        <SheetOpener />
        {children}
      </Shell>,
    ),
  );
}

/** Presses a key; true when the page left it to be typed. */
async function press(target: EventTarget, init: KeyboardEventInit): Promise<boolean> {
  let typed = true;
  await act(async () => {
    typed = target.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, composed: true, ...init }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  return typed;
}

const sheet = () =>
  document.querySelector('[data-og-shortcut-sheet][data-state="open"]') as HTMLElement | null;

const US = { key: "?", code: "Slash", shiftKey: true };
const NORWEGIAN = { key: "?", code: "Minus", shiftKey: true };

describe("? opens the shortcut sheet", () => {
  for (const [layout, question] of [
    ["US", US],
    ["Norwegian", NORWEGIAN],
  ] as const) {
    test(`on a ${layout} keyboard, and closes it again`, async () => {
      await show(<p>Page</p>);
      expect(await press(document.body, question)).toBe(false);
      expect(sheet()).not.toBeNull();
      expect(await press(sheet()!, question)).toBe(false);
      expect(sheet()).toBeNull();
    });
  }

  test("⌘/ or Ctrl+/ closes a sheet ? opened", async () => {
    await show(<p>Page</p>);
    await press(document.body, US);
    expect(sheet()).not.toBeNull();
    const mac = /Mac/.test(navigator.platform);
    await press(sheet()!, { key: "/", code: "Slash", metaKey: mac, ctrlKey: !mac });
    expect(sheet()).toBeNull();
  });

  test("the same keys without the character, or with ⌘ or Ctrl, do nothing", async () => {
    await show(<p>Page</p>);
    // The US key on a Norwegian keyboard types "_".
    expect(await press(document.body, { key: "_", code: "Slash", shiftKey: true })).toBe(true);
    expect(await press(document.body, { ...US, metaKey: true })).toBe(true);
    expect(await press(document.body, { ...US, ctrlKey: true })).toBe(true);
    expect(sheet()).toBeNull();
  });

  test("where typing goes somewhere, it is typed", async () => {
    await show(<p>Page</p>);
    document.body.appendChild(document.createElement("div")).innerHTML = `
      <textarea data-types="empty composer"></textarea>
      <input data-types="text field" />
      <select data-types="select"></select>
      <div contenteditable="true"><p data-types="rich text">Text</p></div>
      <div role="grid"><div data-types="spreadsheet cell" tabindex="0"></div></div>
      <div data-opengeni-desktop=""><canvas data-types="remote screen" tabindex="-1"></canvas></div>
      <div class="xterm"><div data-types="terminal" tabindex="0"></div></div>`;
    const places = [...document.querySelectorAll<HTMLElement>("[data-types]")];
    expect(places).toHaveLength(7);
    for (const place of places) {
      expect(`${place.dataset.types}: ${await press(place, NORWEGIAN)}`).toBe(
        `${place.dataset.types}: true`,
      );
      expect(sheet()).toBeNull();
    }
  });

  test("a text field inside a shadow root keeps it", async () => {
    await show(<div data-host="" />);
    const field = document.createElement("input");
    document.querySelector("[data-host]")!.attachShadow({ mode: "open" }).append(field);
    expect(await press(field, US)).toBe(true);
    expect(sheet()).toBeNull();
  });

  test("another open dialog keeps it", async () => {
    await show(
      <div role="dialog">
        <button type="button">Save</button>
      </div>,
    );
    expect(await press(document.querySelector('[role="dialog"] button')!, US)).toBe(true);
    expect(sheet()).toBeNull();
  });

  test("opened from a menu, it gives focus back to the button that opened the menu", async () => {
    await show(<p>Page</p>);
    // A row in a submenu, as the account menu's Help has; both menus close with the choice.
    const menus = document.body.appendChild(document.createElement("div"));
    menus.innerHTML = `
      <button id="account" type="button">Account</button>
      <div role="menu" aria-labelledby="account"><button id="help" role="menuitem">Help</button></div>
      <div role="menu" aria-labelledby="help"><button data-row="" role="menuitem">Keyboard shortcuts</button></div>`;
    menus.querySelector<HTMLElement>("[data-row]")!.focus();
    await act(async () => openSheet!());
    for (const menu of menus.querySelectorAll('[role="menu"]')) menu.remove();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(sheet()).not.toBeNull();
    await press(sheet()!, US);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 300)));
    expect(document.activeElement?.id).toBe("account");
  });
});
