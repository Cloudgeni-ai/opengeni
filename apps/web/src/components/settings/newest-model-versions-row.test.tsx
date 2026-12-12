import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

const workspaceId = "22222222-2222-4222-8222-222222222222";
let effective = false;
let saved: unknown[] = [];
let invalidated: string[][] = [];
let failSave = false;
let own: boolean | null = null;

const client = {
  updateModelPickerPreferences: async (body: unknown) => {
    if (failSave) throw new Error("offline");
    saved.push(body);
    return body;
  },
};

mock.module("@opengeni/react/app/app-context", () => ({
  useAppContext: () => ({ client }),
}));
mock.module("@opengeni/react/app/lib/use-workspace-model-catalog", () => ({
  useWorkspaceModelCatalog: () => ({
    newestModelVersionsOnly: effective,
    loading: false,
    error: null,
  }),
}));
mock.module("@opengeni/react/app/lib/shared-query", () => ({
  invalidateSharedQueries: async (_client: unknown, keys: string[]) => {
    invalidated.push(keys);
  },
  useSharedQuery: () => ({ data: { newestModelVersionsOnly: own } }),
}));
const toasts: string[] = [];
mock.module("sonner", () => ({ toast: { error: (text: string) => toasts.push(text) } }));

GlobalRegistrator.register();
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const { NewestModelVersionsRow } = await import("./newest-model-versions-row");

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

beforeEach(() => {
  document.body.replaceChildren();
  effective = false;
  saved = [];
  invalidated = [];
  failSave = false;
  own = null;
  toasts.length = 0;
});

async function render() {
  const container = document.createElement("div");
  document.body.append(container);
  await act(async () => {
    createRoot(container).render(createElement(NewestModelVersionsRow, { workspaceId }));
  });
  const control = container.querySelector<HTMLButtonElement>(
    '[aria-label="Newest model versions only"]',
  );
  if (!control) throw new Error("the switch did not render");
  return control;
}

describe("NewestModelVersionsRow", () => {
  test("shows what the pickers do now and saves the person's own choice", async () => {
    effective = true;
    const control = await render();
    expect(control.getAttribute("aria-checked")).toBe("true");
    await act(async () => control.click());
    expect(saved).toEqual([{ newestModelVersionsOnly: false }]);
    expect(invalidated).toEqual([
      ["model-settings", "workspace-catalog"],
      ["model-settings", "model-picker-preferences"],
    ]);
    // Following the organization: no way back to offer.
    expect(document.body.textContent).not.toContain("Use organization default");
  });

  test("a person with their own choice can follow the organization again", async () => {
    own = false;
    await render();
    const reset = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Use organization default",
    );
    if (!reset) throw new Error("the reset link did not render");
    await act(async () => reset.click());
    expect(saved).toEqual([{ newestModelVersionsOnly: null }]);
  });

  test("a failed save says so and keeps the shown state", async () => {
    failSave = true;
    const control = await render();
    await act(async () => control.click());
    expect(toasts).toHaveLength(1);
    expect(control.getAttribute("aria-checked")).toBe("false");
  });
});
