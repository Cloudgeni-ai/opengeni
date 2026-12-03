import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { AppearanceResponse } from "@opengeni/contracts/appearance";
import {
  DEFAULT_APPEARANCE_SETTINGS,
  DEFAULT_APPEARANCE_THEME,
  type AppearanceColor,
  type AppearancePreset,
  type AppearanceSettings,
} from "@opengeni/contracts/appearance-settings";

if (!globalThis.document) GlobalRegistrator.register();
const { AppearanceProvider, APPEARANCE_STYLE_ELEMENT_ID, APPEARANCE_STYLE_KEY } =
  await import("@opengeni/react/app/lib/appearance");
const { AppearanceSection } = await import("./appearance-section");
const { AppearanceAccountSync } = await import("@/lib/appearance-account-sync");
afterAll(() => GlobalRegistrator.unregister());
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  localStorage.clear();
  document.getElementById(APPEARANCE_STYLE_ELEMENT_ID)?.remove();
});
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  host?.remove();
});

async function render(node: ReactNode) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<AppearanceProvider>{node}</AppearanceProvider>));
}

const styleText = () => document.getElementById(APPEARANCE_STYLE_ELEMENT_ID)?.textContent ?? "";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Opens a menu by its name and picks an option by its label. */
async function choose(menu: string, option: string) {
  const trigger = host.querySelector<HTMLElement>(`[aria-label="${menu}"]`);
  if (!trigger) throw new Error(`No ${menu} menu`);
  await act(async () => trigger.click());
  const found = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((element) =>
    element.textContent?.replace(/^Aa/u, "").trim().startsWith(option),
  );
  if (!found) throw new Error(`No ${menu} option ${option}`);
  await act(async () => found.click());
}

/**
 * Types into a field in a popover. Happy DOM doesn't deliver input events
 * from portalled content to React, so this calls the field's change handler
 * as React would.
 */
async function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const props = Object.entries(field).find(([key]) => key.startsWith("__reactProps"))![1] as {
    onChange: (event: { currentTarget: { value: string } }) => void;
  };
  await act(async () => props.onChange({ currentTarget: { value } }));
}

const menuValue = (menu: string) =>
  host.querySelector(`[aria-label="${menu}"]`)?.textContent?.trim() ?? "";
const local = () => JSON.parse(localStorage.getItem("opengeni.appearanceSettings")!);

describe("Settings → Preferences → Appearance", () => {
  test("today's look adds nothing; a choice applies to the whole page at once and Reset brings it back", async () => {
    await render(<AppearanceSection />);
    expect(styleText()).toBe("");
    expect(host.textContent).not.toContain("Reset to default");
    expect(menuValue("Theme")).toContain("Opengeni");

    await choose("Theme", "Slate");
    await choose("Accent", "Blue");
    const css = styleText();
    expect(css).toContain("--og-");
    expect(localStorage.getItem(APPEARANCE_STYLE_KEY)).toBe(css);
    // The theme on screen changes; the other mode keeps its own.
    // The test page shows the light theme; the dark one keeps its own.
    expect(local().light).toMatchObject({ preset: "slate", accent: "#3b82f6" });
    expect(local().dark).toMatchObject({ preset: "default", accent: "default" });
    // A color of their own makes it a custom variant of the preset.
    expect(menuValue("Theme")).toContain("Custom");

    const reset = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Reset to default",
    )!;
    await act(async () => reset.click());
    expect(styleText()).toBe("");
    expect(localStorage.getItem(APPEARANCE_STYLE_KEY)).toBeNull();
  });

  test("picking a preset starts from its own colors", async () => {
    await render(<AppearanceSection />);
    await choose("Accent", "Violet");
    await choose("Theme", "Sage");
    expect(local().light).toEqual({
      preset: "sage",
      accent: "default",
      background: "default",
      foreground: "default",
    });
  });

  test("a background typed in the picker applies, and an unreadable one says how it is shown", async () => {
    await render(<AppearanceSection />);
    const chip = host.querySelector<HTMLElement>('[aria-label^="Background"]')!;
    expect(chip.textContent).toBe("#ffffff");
    await act(async () => chip.click());
    const hex = document.querySelector<HTMLInputElement>('input[aria-label="Background hex"]')!;
    await type(hex, "#000000");
    expect(local().light.background).toBe("#000000");
    expect(menuValue("Theme")).toContain("Custom");
    expect(host.textContent).toMatch(/Shown as #[0-9a-f]{6} so text stays readable\./u);
  });

  test("choosing a custom accent opens the color picker for it", async () => {
    await render(<AppearanceSection />);
    await choose("Accent", "Custom");
    await act(async () => wait(10));
    const hex = document.querySelector<HTMLInputElement>('input[aria-label="Accent hex"]');
    expect(hex).not.toBeNull();
    await type(hex!, "#0f766e");
    expect(local().light.accent).toBe("#0f766e");
  });

  test("in System mode both the light and the dark theme can be edited", async () => {
    await render(<AppearanceSection />);
    const other = document.documentElement.classList.contains("dark") ? "Light" : "Dark";
    const segment = [...host.querySelectorAll<HTMLElement>('[role="radio"]')].find(
      (element) => element.textContent?.trim() === other,
    );
    if (!segment) throw new Error(`No ${other} segment`);
    await act(async () => segment.click());
    await choose("Theme", "Sand");
    const edited = other === "Dark" ? "dark" : "light";
    const shown = other === "Dark" ? "light" : "dark";
    expect(local()[edited].preset).toBe("sand");
    expect(local()[shown].preset).toBe("default");
  });

  test("the code font and text size are under Advanced", async () => {
    await render(<AppearanceSection />);
    expect(host.querySelector('[aria-label="Code font"]')).toBeNull();
    const advanced = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Advanced",
    )!;
    expect(advanced.getAttribute("aria-expanded")).toBe("false");
    await act(async () => advanced.click());
    expect(advanced.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector('[aria-label="Code font"]')).not.toBeNull();
    expect(host.textContent).toContain("Text size");
  });

  test("a theme copied from one person imports for another", async () => {
    await render(<AppearanceSection />);
    const importButton = host.querySelector<HTMLElement>('[aria-label="Import theme"]')!;
    await act(async () => importButton.click());
    const field = document.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Theme to import"]',
    )!;
    await type(field, "not a theme");
    await act(async () => field.form!.requestSubmit());
    expect(document.body.textContent).toContain("That isn't a theme.");
    await type(
      field,
      'opengeni-theme-v1:{"preset":"sand","accent":"#ea580c","background":"default","foreground":"default"}',
    );
    await act(async () => field.form!.requestSubmit());
    expect(local().light).toMatchObject({ preset: "sand", accent: "#ea580c" });
  });
});

function fakeAccount(initial: AppearanceSettings | null) {
  let stored = initial;
  const saves: AppearanceSettings[] = [];
  const failures = { get: 0, put: 0 };
  const reply = (): AppearanceResponse => ({
    settings: stored,
    updatedAt: stored ? new Date().toISOString() : null,
  });
  return {
    saves,
    failures,
    get stored() {
      return stored;
    },
    /** Another device saves a look. */
    set stored(next: AppearanceSettings | null) {
      stored = next;
    },
    client: {
      getAppearance: async () => {
        if (failures.get > 0) {
          failures.get -= 1;
          throw Object.assign(new Error("unavailable"), { status: 503 });
        }
        return reply();
      },
      updateAppearance: async ({ settings }: { settings: AppearanceSettings }) => {
        if (failures.put > 0) {
          failures.put -= 1;
          throw Object.assign(new Error("unavailable"), { status: 503 });
        }
        saves.push(settings);
        stored = settings;
        return reply();
      },
    },
  };
}

async function renderSynced(
  client: ReturnType<typeof fakeAccount>["client"],
  accountId = "user-a",
) {
  await render(
    <>
      <AppearanceAccountSync client={client} accountId={accountId} />
      <AppearanceSection synced />
    </>,
  );
  await act(async () => wait(10));
}

async function refocus() {
  const now = Date.now;
  Date.now = () => now() + 120_000;
  try {
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await act(async () => wait(10));
  } finally {
    Date.now = now;
  }
}

const themed = (
  preset: AppearancePreset,
  accent: AppearanceColor = "default",
): AppearanceSettings => {
  const theme = { ...DEFAULT_APPEARANCE_THEME, preset, accent };
  return { ...DEFAULT_APPEARANCE_SETTINGS, light: theme, dark: theme };
};
const sage = themed("sage", "#16a34a");
const preset = () => local().light.preset;

describe("the same look on every device", () => {
  test("the account's look replaces this browser's when the app opens", async () => {
    const account = fakeAccount(sage);
    await renderSynced(account.client);
    expect(preset()).toBe("sage");
    expect(menuValue("Theme")).toContain("Custom");
    expect(styleText()).toContain("--og-");
    expect(account.saves).toEqual([]);
  });

  test("a change here is saved to the account once, shortly after it is made", async () => {
    const account = fakeAccount(null);
    await renderSynced(account.client);
    await choose("Theme", "Sand");
    await choose("Accent", "Orange");
    expect(account.saves).toEqual([]);
    await act(async () => wait(800));
    expect(account.saves).toEqual([
      {
        ...DEFAULT_APPEARANCE_SETTINGS,
        mode: account.saves[0]!.mode,
        light: { ...DEFAULT_APPEARANCE_THEME, preset: "sand", accent: "#ea580c" },
      },
    ]);
  });

  test("a light or dark mode this browser already had is not uploaded on its own", async () => {
    localStorage.setItem("opengeni.appearance", "dark");
    const account = fakeAccount(null);
    await renderSynced(account.client);
    await act(async () => wait(800));
    expect(account.saves).toEqual([]);
  });

  test("another account's look is not carried over to the next account", async () => {
    const first = fakeAccount(sage);
    await renderSynced(first.client, "user-a");
    expect(styleText()).toContain("--og-");
    await act(async () => root.unmount());
    host.remove();
    const second = fakeAccount(null);
    await renderSynced(second.client, "user-b");
    await act(async () => wait(800));
    expect(menuValue("Theme")).toContain("Opengeni");
    expect(styleText()).toBe("");
    expect(second.saves).toEqual([]);
  });

  test("a newer look saved on another device replaces this device's saved one", async () => {
    const account = fakeAccount(themed("slate"));
    await renderSynced(account.client);
    await choose("Theme", "Sage");
    await act(async () => wait(800));
    expect(account.stored?.light.preset).toBe("sage");
    account.stored = themed("sand");
    await refocus();
    await act(async () => wait(800));
    expect(preset()).toBe("sand");
    expect(account.stored?.light.preset).toBe("sand");
  });

  test("a device that took the account's look doesn't push it back over a newer one", async () => {
    const account = fakeAccount(themed("slate"));
    await renderSynced(account.client);
    expect(preset()).toBe("slate");
    account.stored = themed("sand");
    await refocus();
    await act(async () => wait(800));
    expect(account.saves).toEqual([]);
    expect(preset()).toBe("sand");
  });

  test("a change made before the account answered survives a reload", async () => {
    const account = fakeAccount(themed("slate"));
    await renderSynced(account.client);
    await act(async () => root.unmount());
    host.remove();

    let answer: () => void = () => {};
    const slow = {
      ...account.client,
      getAppearance: () =>
        new Promise<AppearanceResponse>((resolve) => {
          answer = () => void account.client.getAppearance().then(resolve);
        }),
    };
    await renderSynced(slow);
    await choose("Theme", "Sage");
    // Reloaded before the account answered.
    await act(async () => root.unmount());
    host.remove();
    answer();

    await renderSynced(account.client);
    await act(async () => wait(50));
    expect(preset()).toBe("sage");
    expect(account.stored?.light.preset).toBe("sage");
  });

  test("a change undone before it was saved leaves nothing to push over a newer look", async () => {
    const account = fakeAccount(themed("slate"));
    await renderSynced(account.client);
    await choose("Theme", "Sage");
    await choose("Theme", "Slate");
    await act(async () => wait(800));
    account.stored = themed("sand");
    await refocus();
    await act(async () => wait(800));
    expect(account.saves).toEqual([]);
    expect(preset()).toBe("sand");

    // And after a reload.
    await act(async () => root.unmount());
    host.remove();
    account.stored = themed("sage");
    await renderSynced(account.client);
    await act(async () => wait(800));
    expect(account.saves).toEqual([]);
    expect(preset()).toBe("sage");
  });

  test("after a failed read, the next change is saved without waiting for a refocus", async () => {
    const account = fakeAccount(themed("slate"));
    account.failures.get = 1;
    await renderSynced(account.client);
    await choose("Theme", "Sage");
    await act(async () => wait(800));
    expect(account.stored?.light.preset).toBe("sage");
  });

  test("a baseline written by another release still counts as in step with the account", async () => {
    const slate = themed("slate");
    localStorage.setItem("opengeni.appearanceSettings", JSON.stringify(slate));
    localStorage.setItem(
      "opengeni.appearanceBaseline",
      JSON.stringify({
        accountId: "user-a",
        settings: JSON.stringify({ futureField: true, ...slate }),
      }),
    );
    const account = fakeAccount(themed("sand"));
    await renderSynced(account.client);
    await act(async () => wait(800));
    expect(account.saves).toEqual([]);
    expect(preset()).toBe("sand");
  });

  test("a change survives a failed read and is saved when the account answers again", async () => {
    const account = fakeAccount(themed("slate"));
    account.failures.get = 1;
    await renderSynced(account.client);
    await choose("Theme", "Sage");
    await act(async () => wait(800));
    await refocus();
    await act(async () => wait(800));
    expect(preset()).toBe("sage");
    expect(account.stored?.light.preset).toBe("sage");
  });

  test("a failed save is retried instead of being replaced by the account's older look", async () => {
    const account = fakeAccount(themed("slate"));
    await renderSynced(account.client);
    account.failures.put = 1;
    await choose("Theme", "Sage");
    await act(async () => wait(800));
    expect(account.stored?.light.preset).toBe("slate");
    await refocus();
    await act(async () => wait(50));
    expect(preset()).toBe("sage");
    expect(account.stored?.light.preset).toBe("sage");
  });

  test("without an account to sync to, choices stay in this browser and keep working", async () => {
    const failing = {
      getAppearance: async (): Promise<AppearanceResponse> => {
        throw Object.assign(new Error("Not found"), { status: 404 });
      },
      updateAppearance: async (): Promise<AppearanceResponse> => {
        throw new Error("unexpected save");
      },
    };
    await renderSynced(failing);
    await choose("Accent", "Violet");
    await act(async () => wait(800));
    expect(styleText()).toContain("--og-");
  });
});
