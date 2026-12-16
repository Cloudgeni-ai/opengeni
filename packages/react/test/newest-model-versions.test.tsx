import { afterEach, describe, expect, test } from "bun:test";
import type { WorkspaceModelCatalogModel } from "@opengeni/sdk";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ModelPicker } from "../src/components/model-picker";
import { useKeptPickerModels } from "../src/components/model-policy-picker";
import { ModelPolicyPickerMenu } from "../src/components/model-policy-picker-menu";
import { createOpenGeniText } from "../src/messages/runtime";
import { modelPickerMenuView } from "../src/model-picker-model";
import { newestVersionRows, projectPickerRows } from "../src/model-policy";
import { registerDom, renderHook } from "./render-hook";

const t = createOpenGeniText();

registerDom();

window.matchMedia = ((query: string) =>
  ({
    matches: query.includes("prefers-reduced-motion"),
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false;
    },
  }) as MediaQueryList) as typeof window.matchMedia;

let mounted: { root: Root; container: HTMLElement } | null = null;

afterEach(async () => {
  if (!mounted) return;
  const current = mounted;
  mounted = null;
  await act(async () => current.root.unmount());
  current.container.remove();
});

function model(
  id: string,
  label: string,
  overrides: Partial<WorkspaceModelCatalogModel> = {},
): WorkspaceModelCatalogModel {
  const provider = id.split("/")[0]!;
  return {
    id,
    label,
    provider,
    providerLabel: provider === "codex" ? "Codex" : provider,
    api: "responses",
    cost: provider === "codex" ? "subscription" : "credits",
    credentialReadiness: { status: "ready", reason: null, basis: "configuration", checkedAt: null },
    policyAllowed: true,
    availability: { status: "available", selectable: true, reason: null, checkedAt: null },
    newerVersionOf: [],
    ...overrides,
  };
}

function unavailable(): Partial<WorkspaceModelCatalogModel> {
  return {
    policyAllowed: false,
    availability: {
      status: "unavailable",
      selectable: false,
      reason: "policy_blocked",
      checkedAt: null,
    },
  };
}

// Mirrors production: 6.2 Sol replaces 6.1 Sol, 6.3 Astra replaces 6.2 and 6 Astra.
const CATALOG: WorkspaceModelCatalogModel[] = [
  model("codex/gpt-6.2-sol", "GPT-6.2 Sol", {
    newerVersionOf: ["codex/gpt-6.1-sol", "codex/gpt-6-sol", "codex/gpt-5.6-sol"],
  }),
  model("codex/gpt-6.1-sol", "GPT-6.1 Sol"),
  model("codex/gpt-6.3-astra", "GPT-6.3 Astra", {
    newerVersionOf: ["codex/gpt-6.2-astra", "codex/gpt-6-astra"],
  }),
  model("codex/gpt-6.2-astra", "GPT-6.2 Astra", { newerVersionOf: ["codex/gpt-6-astra"] }),
  model("codex/gpt-6-astra", "GPT-6 Astra"),
  model("codex/gpt-6-terra", "GPT-6 Terra"),
  model("codex/gpt-6-luna", "GPT-6 Luna"),
  model("azure-sol/gpt-6.1-sol", "GPT-6.1 Sol"),
];

function listed(
  catalog: WorkspaceModelCatalogModel[],
  current: string | undefined,
  newestModelVersionsOnly = true,
): string[] {
  const rows = projectPickerRows(t, catalog, { newestModelVersionsOnly });
  return newestVersionRows(rows, current).map((row) => row.id);
}

describe("newest model versions only", () => {
  test("off by default: every model stays listed and no row is marked", () => {
    const rows = projectPickerRows(t, CATALOG);
    expect(rows.some((row) => row.newerVersions !== undefined)).toBe(false);
    expect(newestVersionRows(rows, undefined).map((row) => row.id)).toEqual(
      CATALOG.map((entry) => entry.id),
    );
    expect(listed(CATALOG, undefined, false)).toEqual(CATALOG.map((entry) => entry.id));
  });

  test("on: hides older versions whose newer version can be chosen", () => {
    expect(listed(CATALOG, "codex/gpt-6.3-astra")).toEqual([
      "codex/gpt-6.2-sol",
      "codex/gpt-6.3-astra",
      "codex/gpt-6-terra",
      "codex/gpt-6-luna",
      // Another route's 6.1 Sol has no newer version on its own route.
      "azure-sol/gpt-6.1-sol",
    ]);
  });

  test("keeps the current choice visible even when a newer version exists", () => {
    expect(listed(CATALOG, "codex/gpt-6.1-sol")).toContain("codex/gpt-6.1-sol");
    expect(listed(CATALOG, "codex/gpt-6-astra")).toEqual(
      expect.arrayContaining(["codex/gpt-6-astra", "codex/gpt-6.3-astra"]),
    );
    expect(listed(CATALOG, "codex/gpt-6-astra")).not.toContain("codex/gpt-6.2-astra");
  });

  test("never hides a model whose newer versions can't be chosen", () => {
    const blocked = CATALOG.map((entry) =>
      entry.id === "codex/gpt-6.2-sol" || entry.id === "codex/gpt-6.3-astra"
        ? { ...entry, ...unavailable() }
        : entry,
    );
    const ids = listed(blocked, undefined);
    expect(ids).toContain("codex/gpt-6.1-sol");
    // 6.2 Astra is still selectable and replaces 6 Astra.
    expect(ids).toContain("codex/gpt-6.2-astra");
    expect(ids).not.toContain("codex/gpt-6-astra");
  });

  test("a newer version whose credential isn't ready hides nothing", () => {
    const notReady = CATALOG.map((entry) =>
      entry.id === "codex/gpt-6.2-sol"
        ? {
            ...entry,
            credentialReadiness: {
              status: "not_ready" as const,
              reason: "missing_credential" as const,
              basis: "configuration" as const,
              checkedAt: null,
            },
          }
        : entry,
    );
    expect(listed(notReady, undefined)).toContain("codex/gpt-6.1-sol");
  });

  test("a newer version that isn't in the catalog hides nothing", () => {
    const without = CATALOG.filter((entry) => entry.id !== "codex/gpt-6.3-astra");
    expect(listed(without, undefined)).toContain("codex/gpt-6.2-astra");
    expect(listed(without, undefined)).not.toContain("codex/gpt-6-astra");
  });

  test("keeps a saved value while the choice is an unsaved draft", () => {
    const rows = projectPickerRows(t, CATALOG, { newestModelVersionsOnly: true });
    const ids = newestVersionRows(rows, "codex/gpt-6.2-sol", ["codex/gpt-6.1-sol"]).map(
      (row) => row.id,
    );
    expect(ids).toContain("codex/gpt-6.1-sol");
    expect(ids).not.toContain("codex/gpt-6-astra");
    const view = modelPickerMenuView(
      t,
      {
        rows,
        model: "codex/gpt-6.2-sol",
        keepVisible: ["codex/gpt-6.1-sol"],
        effort: "medium",
        latencyMode: "standard",
      },
      "",
    );
    expect(view.groups.flatMap((group) => group.rows.map((row) => row.id))).toContain(
      "codex/gpt-6.1-sol",
    );
  });

  test("keeps a saved alias visible as its model while the choice is an unsaved draft", () => {
    const rows = projectPickerRows(
      t,
      [
        model("codex/gpt-6.2-sol", "GPT-6.2 Sol", { aliases: ["codex/gpt-6.1-sol"] }),
        model("codex/gpt-6.3-sol", "GPT-6.3 Sol", { newerVersionOf: ["codex/gpt-6.2-sol"] }),
      ],
      { newestModelVersionsOnly: true },
    );
    const view = modelPickerMenuView(
      t,
      {
        rows,
        model: "codex/gpt-6.3-sol",
        keepVisible: ["codex/gpt-6.1-sol"],
        effort: "medium",
        latencyMode: "standard",
      },
      "",
    );
    expect(view.groups.flatMap((group) => group.rows.map((row) => row.id))).toContain(
      "codex/gpt-6.2-sol",
    );
  });

  test("a model never hides itself", () => {
    const selfListed = [
      model("codex/gpt-6-terra", "GPT-6 Terra", { newerVersionOf: ["codex/gpt-6-terra"] }),
    ];
    expect(listed(selfListed, undefined)).toEqual(["codex/gpt-6-terra"]);
  });

  test("the menu view keeps hidden rows for lookups and the current selection", () => {
    const rows = projectPickerRows(t, CATALOG, { newestModelVersionsOnly: true });
    const view = modelPickerMenuView(
      t,
      { rows, model: "codex/gpt-6.1-sol", effort: "medium", latencyMode: "standard" },
      "6",
    );
    expect(view.selected?.id).toBe("codex/gpt-6.1-sol");
    expect(view.rows.map((row) => row.id)).toContain("codex/gpt-6.2-astra");
    const shown = view.groups.flatMap((group) => group.rows.map((row) => row.id));
    expect(shown).not.toContain("codex/gpt-6.2-astra");
    expect(shown).not.toContain("codex/gpt-6-astra");
    expect(shown).toContain("codex/gpt-6.1-sol");
  });

  test("codex-only surfaces judge replacements by what they can choose", () => {
    const catalog = [
      model("azure-sol/gpt-6.2-sol", "GPT-6.2 Sol", { newerVersionOf: ["azure-sol/gpt-6.1-sol"] }),
      model("azure-sol/gpt-6.1-sol", "GPT-6.1 Sol"),
    ];
    const rows = projectPickerRows(t, catalog, { newestModelVersionsOnly: true });
    const view = modelPickerMenuView(
      t,
      {
        rows,
        model: "codex/gpt-6.2-sol",
        effort: "medium",
        latencyMode: "standard",
        codexOnly: true,
      },
      "",
    );
    const shown = view.groups.flatMap((group) => group.rows.map((row) => row.id));
    expect(shown).toContain("azure-sol/gpt-6.1-sol");
  });

  async function mount(node: React.ReactNode) {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(node));
    mounted = { root, container };
    return container;
  }

  test.each([false, true])(
    "the picker menu lists only the newest versions when on (%s), checking the current model",
    async (newestModelVersionsOnly) => {
      const container = await mount(
        <ModelPolicyPickerMenu
          rows={projectPickerRows(t, CATALOG, { newestModelVersionsOnly })}
          model="codex/gpt-6.1-sol"
          effort="medium"
          latencyMode="standard"
          onModelChange={() => {}}
          onEffortChange={() => {}}
          onLatencyModeChange={() => {}}
        />,
      );
      const choices = [
        ...container.querySelectorAll<HTMLElement>('[data-testid^="model-picker-choice-"]'),
      ].map((choice) => choice.getAttribute("data-testid")!.replace("model-picker-choice-", ""));
      if (newestModelVersionsOnly) {
        expect(choices.sort()).toEqual(
          [
            "codex/gpt-6.1-sol",
            "codex/gpt-6.2-sol",
            "codex/gpt-6.3-astra",
            "codex/gpt-6-terra",
            "codex/gpt-6-luna",
            "azure-sol/gpt-6.1-sol",
          ].sort(),
        );
      } else {
        expect(choices.sort()).toEqual(CATALOG.map((entry) => entry.id).sort());
      }
      const current = container.querySelector(
        '[data-testid="model-picker-choice-codex/gpt-6.1-sol"]',
      );
      expect(current?.querySelector('[aria-label="Selected"]')).not.toBeNull();
    },
  );

  test("the picker keeps the model it started with after the choice moves to a newer one", async () => {
    type Props = { model: string; sessionKey: string; keepVisible?: readonly string[] };
    const hook = await renderHook((props: Props) => useKeptPickerModels(props), {
      model: "codex/gpt-6.1-sol",
      sessionKey: "chat-1",
    } as Props);
    try {
      await hook.rerender({ model: "codex/gpt-6.2-sol", sessionKey: "chat-1" });
      expect(hook.result.current).toEqual(["codex/gpt-6.1-sol"]);
      // Another chat starts again from its own value.
      await hook.rerender({ model: "codex/gpt-6.3-astra", sessionKey: "chat-2" });
      expect(hook.result.current).toEqual(["codex/gpt-6.3-astra"]);
      // A saved value the caller names replaces the start, so after saving a
      // replacement the old default leaves the list.
      await hook.rerender({
        model: "codex/gpt-6.2-sol",
        sessionKey: "chat-2",
        keepVisible: ["codex/gpt-6.2-sol"],
      });
      expect(hook.result.current).toEqual(["codex/gpt-6.2-sol"]);
    } finally {
      await hook.unmount();
    }
  });

  test("an autosaving picker drops the replaced model once the newer one is saved", async () => {
    type Props = { model: string; sessionKey: string; keepVisible?: readonly string[] };
    const hook = await renderHook((props: Props) => useKeptPickerModels(props), {
      model: "codex/gpt-6.1-sol",
      sessionKey: "agent-1",
      keepVisible: [],
    } as Props);
    try {
      // Choosing the newer version saves it at once; reopening shows only it.
      await hook.rerender({ model: "codex/gpt-6.2-sol", sessionKey: "agent-1", keepVisible: [] });
      const rows = projectPickerRows(t, CATALOG, { newestModelVersionsOnly: true });
      const ids = newestVersionRows(rows, "codex/gpt-6.2-sol", hook.result.current).map(
        (row) => row.id,
      );
      expect(ids).toContain("codex/gpt-6.2-sol");
      expect(ids).not.toContain("codex/gpt-6.1-sol");
    } finally {
      await hook.unmount();
    }
  });

  test("a saved default that loads after the picker mounts stays listed after a draft change", async () => {
    const hook = await renderHook(
      (props: { model: string; loading: boolean }) =>
        useKeptPickerModels({ ...props, sessionKey: "settings" }),
      { model: "codex/gpt-6.3-astra", loading: true },
    );
    try {
      // The saved older default arrives, then the person picks its newer version.
      await hook.rerender({ model: "codex/gpt-6.1-sol", loading: false });
      await hook.rerender({ model: "codex/gpt-6.2-sol", loading: false });
      expect(hook.result.current).toEqual(["codex/gpt-6.1-sol"]);
      const rows = projectPickerRows(t, CATALOG, { newestModelVersionsOnly: true });
      expect(
        newestVersionRows(rows, "codex/gpt-6.2-sol", hook.result.current).map((row) => row.id),
      ).toContain("codex/gpt-6.1-sol");
    } finally {
      await hook.unmount();
    }
  });

  test("the select picker follows it too", async () => {
    const container = await mount(
      <ModelPicker
        rows={projectPickerRows(t, CATALOG, { newestModelVersionsOnly: true })}
        value="codex/gpt-6.1-sol"
        onChange={() => {}}
      />,
    );
    const options = [...container.querySelectorAll("option")].map((option) => option.value);
    expect(options).toContain("codex/gpt-6.1-sol");
    expect(options).toContain("codex/gpt-6.3-astra");
    expect(options).not.toContain("codex/gpt-6.2-astra");
    expect(options).not.toContain("codex/gpt-6-astra");
  });
});
