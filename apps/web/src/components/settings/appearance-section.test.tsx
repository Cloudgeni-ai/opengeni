import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { AppearanceResponse } from "@opengeni/contracts/appearance";
import {
  DEFAULT_APPEARANCE_SETTINGS,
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

function radio(group: string, name: string): HTMLElement {
  const radiogroup = [...host.querySelectorAll('[role="radiogroup"]')].find(
    (element) =>
      element.getAttribute("aria-label") === group ||
      document.getElementById(element.getAttribute("aria-labelledby") ?? "")?.textContent === group,
  );
  const found = [...(radiogroup?.querySelectorAll('[role="radio"]') ?? [])].find(
    (element) =>
      element.getAttribute("aria-label") === name || element.textContent?.trim() === name,
  );
  if (!found) throw new Error(`No ${group} choice ${name}`);
  return found as HTMLElement;
}

const styleText = () => document.getElementById(APPEARANCE_STYLE_ELEMENT_ID)?.textContent ?? "";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Settings → Preferences → Appearance", () => {
  test("today's look adds nothing; a choice applies to the whole page at once and Reset brings it back", async () => {
    await render(<AppearanceSection />);
    expect(styleText()).toBe("");
    expect(host.textContent).not.toContain("Reset");

    await act(async () => radio("Colors", "Slate").click());
    await act(async () => radio("Accent", "Blue").click());
    const css = styleText();
    expect(css).toContain("--og-");
    expect(localStorage.getItem(APPEARANCE_STYLE_KEY)).toBe(css);
    expect(JSON.parse(localStorage.getItem("opengeni.appearanceSettings")!)).toMatchObject({
      palette: "slate",
      accent: "#3b82f6",
    });

    const reset = [...host.querySelectorAll("button")].find((b) => b.textContent === "Reset")!;
    await act(async () => reset.click());
    expect(styleText()).toBe("");
    expect(localStorage.getItem(APPEARANCE_STYLE_KEY)).toBeNull();
  });

  test("the font choices have names a screen reader announces", async () => {
    await render(<AppearanceSection />);
    const customize = [...host.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Customize"),
    )!;
    await act(async () => customize.click());
    const labels = [...host.querySelectorAll('[aria-haspopup="listbox"]')].map((element) =>
      element.getAttribute("aria-label"),
    );
    expect(labels).toEqual(["Interface font", "Code font"]);
  });
});

function fakeAccount(initial: AppearanceSettings | null) {
  let stored = initial;
  const saves: AppearanceSettings[] = [];
  const reply = (): AppearanceResponse => ({
    settings: stored,
    updatedAt: stored ? new Date().toISOString() : null,
  });
  return {
    saves,
    client: {
      getAppearance: async () => reply(),
      updateAppearance: async ({ settings }: { settings: AppearanceSettings }) => {
        saves.push(settings);
        stored = settings;
        return reply();
      },
    },
  };
}

describe("the same look on every device", () => {
  test("the account's look replaces this browser's when the app opens", async () => {
    const account = fakeAccount({
      ...DEFAULT_APPEARANCE_SETTINGS,
      palette: "sage",
      accent: "#16a34a",
    });
    await render(
      <>
        <AppearanceAccountSync client={account.client} />
        <AppearanceSection />
      </>,
    );
    await act(async () => wait(10));
    expect(radio("Colors", "Sage").getAttribute("aria-checked")).toBe("true");
    expect(styleText()).toContain("--og-");
    expect(account.saves).toEqual([]);
  });

  test("a change here is saved to the account once, shortly after it is made", async () => {
    const account = fakeAccount(null);
    await render(
      <>
        <AppearanceAccountSync client={account.client} />
        <AppearanceSection />
      </>,
    );
    await act(async () => wait(10));
    await act(async () => radio("Colors", "Sand").click());
    await act(async () => radio("Accent", "Orange").click());
    expect(account.saves).toEqual([]);
    await act(async () => wait(800));
    expect(account.saves).toEqual([
      {
        ...DEFAULT_APPEARANCE_SETTINGS,
        mode: account.saves[0]!.mode,
        palette: "sand",
        accent: "#ea580c",
      },
    ]);
  });

  test("without an account to sync to, choices stay in this browser and keep working", async () => {
    const failing = {
      getAppearance: async (): Promise<AppearanceResponse> => {
        throw new Error("404");
      },
      updateAppearance: async (): Promise<AppearanceResponse> => {
        throw new Error("unexpected save");
      },
    };
    await render(
      <>
        <AppearanceAccountSync client={failing} />
        <AppearanceSection />
      </>,
    );
    await act(async () => wait(10));
    await act(async () => radio("Accent", "Violet").click());
    await act(async () => wait(800));
    expect(styleText()).toContain("--og-");
  });
});
