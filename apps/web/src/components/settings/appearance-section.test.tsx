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

  test("a custom accent is one of the accent choices, and arrow keys passing over it don't open the picker", async () => {
    await render(<AppearanceSection />);
    const custom = radio("Accent", "Custom color");
    const picker = host.querySelector<HTMLInputElement>('input[type="color"]')!;
    let opened = 0;
    picker.showPicker = () => {
      opened += 1;
    };
    // A keyboard-moved focus clicks with detail 0.
    await act(async () =>
      custom.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })),
    );
    expect(opened).toBe(0);
    await act(async () =>
      custom.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })),
    );
    expect(opened).toBe(1);
    // The browser's picker reports each colour as it moves (React onChange).
    const props = Object.entries(picker).find(([key]) => key.startsWith("__reactProps"))![1] as {
      onChange: (event: { currentTarget: { value: string } }) => void;
    };
    await act(async () => {
      props.onChange({ currentTarget: { value: "#1F2937" } });
      props.onChange({ currentTarget: { value: "#123456" } });
      await wait(50);
    });
    expect(radio("Accent", "Custom color").getAttribute("aria-checked")).toBe("true");
    expect(JSON.parse(localStorage.getItem("opengeni.appearanceSettings")!).accent).toBe("#123456");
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

const sage: AppearanceSettings = {
  ...DEFAULT_APPEARANCE_SETTINGS,
  palette: "sage",
  accent: "#16a34a",
};

describe("the same look on every device", () => {
  test("the account's look replaces this browser's when the app opens", async () => {
    const account = fakeAccount(sage);
    await renderSynced(account.client);
    expect(radio("Colors", "Sage").getAttribute("aria-checked")).toBe("true");
    expect(styleText()).toContain("--og-");
    expect(account.saves).toEqual([]);
  });

  test("a change here is saved to the account once, shortly after it is made", async () => {
    const account = fakeAccount(null);
    await renderSynced(account.client);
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
    expect(radio("Colors", "Default").getAttribute("aria-checked")).toBe("true");
    expect(styleText()).toBe("");
    expect(second.saves).toEqual([]);
  });

  test("a change survives a failed read and is saved when the account answers again", async () => {
    const account = fakeAccount({ ...DEFAULT_APPEARANCE_SETTINGS, palette: "slate" });
    account.failures.get = 1;
    await renderSynced(account.client);
    await act(async () => radio("Colors", "Sage").click());
    await act(async () => wait(800));
    await refocus();
    await act(async () => wait(800));
    expect(radio("Colors", "Sage").getAttribute("aria-checked")).toBe("true");
    expect(account.stored?.palette).toBe("sage");
  });

  test("a failed save is retried instead of being replaced by the account's older look", async () => {
    const account = fakeAccount({ ...DEFAULT_APPEARANCE_SETTINGS, palette: "slate" });
    await renderSynced(account.client);
    account.failures.put = 1;
    await act(async () => radio("Colors", "Sage").click());
    await act(async () => wait(800));
    expect(account.stored?.palette).toBe("slate");
    await refocus();
    await act(async () => wait(50));
    expect(radio("Colors", "Sage").getAttribute("aria-checked")).toBe("true");
    expect(account.stored?.palette).toBe("sage");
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
    await act(async () => radio("Accent", "Violet").click());
    await act(async () => wait(800));
    expect(styleText()).toContain("--og-");
  });
});
