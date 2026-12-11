import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { WorkspaceModelAccessPolicy, WorkspaceModelCatalogModel } from "@opengeni/sdk";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { actRun, renderHook } from "../../../../packages/react/test/render-hook";
import {
  clearSharedQueries,
  invalidateSharedQueries,
  retainSharedQueries,
} from "@opengeni/react/app/lib/shared-query";

const getWorkspaceModelAccessPolicy = mock(
  async (_workspaceId: string): Promise<WorkspaceModelAccessPolicy> => ({
    allowedProviders: ["private-provider-id"],
    allowedModels: null,
  }),
);
const getWorkspaceModelCatalog = mock(async (_workspaceId: string) => ({
  models,
}));
const updateWorkspaceModelAccessPolicy = mock(
  async (
    _workspaceId: string,
    _policy: WorkspaceModelAccessPolicy,
  ): Promise<WorkspaceModelAccessPolicy> => ({
    allowedProviders: null,
    allowedModels: ["codex/gpt-5.6-sol"],
  }),
);
const updateWorkspaceSettings = mock(
  async (_workspaceId: string, _patch: { allowCreditModels?: boolean }) => ({}),
);
const refreshWorkspace = mock(async (_workspaceId: string) => undefined);
const context = {
  refreshWorkspace,
  client: {
    getWorkspaceModelAccessPolicy,
    getWorkspaceModelCatalog,
    updateWorkspaceModelAccessPolicy,
    updateWorkspaceSettings,
  },
};

mock.module("@opengeni/react/app/app-context", () => ({
  useAppContext: () => context,
}));

mock.module("@opengeni/react/ui/confirm-dialog", () => ({
  ConfirmDialog: ({
    open,
    title,
    onConfirm,
  }: {
    open: boolean;
    title: ReactNode;
    onConfirm: () => boolean | Promise<boolean>;
  }) =>
    open ? (
      <div data-testid="confirm-dialog">
        {title}
        <button type="button" onClick={() => void onConfirm()}>
          Confirm replacement
        </button>
      </div>
    ) : null,
}));

const {
  AllowedModelsFormPage,
  AllowedModelsRow,
  allowedAsNewerVersion,
  OpengeniCreditsSwitchRow,
  allowedModelsSummary,
  modelAccessPolicyDraft,
  modelAccessPolicyRequest,
  usableModelCount,
  useModelAccessPolicy,
} = await import("./model-access-policy");
const { useWorkspaceModelCatalog } =
  await import("@opengeni/react/app/lib/use-workspace-model-catalog");

/** The Defaults rows of the Models page that read the policy. */
function DefaultsRows({ canManage = true }: { canManage?: boolean }) {
  const state = useModelAccessPolicy("workspace-a");
  return (
    <>
      <AllowedModelsRow state={state} onEdit={() => undefined} />
      <OpengeniCreditsSwitchRow state={state} canManage={canManage} />
    </>
  );
}

function ModelAccessPolicySection(props: { workspaceId: string; canManage: boolean }) {
  return <AllowedModelsFormPage {...props} onClose={() => undefined} />;
}

function model(
  id: string,
  provider: string,
  providerLabel: string,
  policyAllowed = true,
  cost?: WorkspaceModelCatalogModel["cost"],
): WorkspaceModelCatalogModel {
  return {
    id,
    label: id,
    provider,
    providerLabel,
    ...(cost ? { cost } : {}),
    api: "responses",
    credentialReadiness: {
      status: "ready",
      reason: null,
      basis: "connection",
      checkedAt: null,
    },
    policyAllowed,
    availability: {
      status: "unknown",
      selectable: true,
      reason: null,
      checkedAt: null,
    },
  };
}

const models = [
  model("codex/gpt-5.6-sol", "codex", "Codex"),
  model("supergrok/grok-4.6", "supergrok", "SuperGrok"),
  model("managed/model", "opengeni", "Opengeni"),
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

/** A model's checkbox; Radix switches add a hidden one of their own inside a form. */
const MODEL_BOX = 'input[type="checkbox"]:not([aria-hidden="true"])';

function everyModelSwitch(container: HTMLElement) {
  return container.querySelector<HTMLButtonElement>('button[role="switch"]');
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

beforeEach(() => {
  clearSharedQueries(context.client);
  getWorkspaceModelAccessPolicy.mockClear();
  getWorkspaceModelCatalog.mockClear();
  updateWorkspaceModelAccessPolicy.mockClear();
  updateWorkspaceSettings.mockClear();
  updateWorkspaceSettings.mockImplementation(async () => ({}));
  getWorkspaceModelAccessPolicy.mockImplementation(async (_workspaceId: string) => ({
    allowedProviders: ["private-provider-id"],
    allowedModels: null,
  }));
  getWorkspaceModelCatalog.mockImplementation(async (_workspaceId: string) => ({
    models,
  }));
  updateWorkspaceModelAccessPolicy.mockImplementation(
    async (_workspaceId: string, _policy: WorkspaceModelAccessPolicy) => ({
      allowedProviders: null,
      allowedModels: ["codex/gpt-5.6-sol"],
    }),
  );
});

describe("workspace model access policy editor", () => {
  test("retains policy reads on revisits, shares the catalog, and responds to global Refresh", async () => {
    const release = retainSharedQueries(context.client);
    const first = await renderHook(() => useModelAccessPolicy("workspace-a"), {});
    await first.unmount();
    const second = await renderHook(
      () => ({
        policy: useModelAccessPolicy("workspace-a"),
        catalog: useWorkspaceModelCatalog("workspace-a"),
      }),
      {},
    );
    try {
      expect(second.result.current.policy.loading).toBe(false);
      expect(second.result.current.policy.saved?.mode).toBe("provider");
      expect(getWorkspaceModelAccessPolicy).toHaveBeenCalledTimes(1);
      expect(getWorkspaceModelCatalog).toHaveBeenCalledTimes(1);
      await actRun(() => invalidateSharedQueries(context.client, ["model-settings"]));
      expect(getWorkspaceModelAccessPolicy).toHaveBeenCalledTimes(2);
      expect(getWorkspaceModelCatalog).toHaveBeenCalledTimes(2);
    } finally {
      await second.unmount();
      release();
    }
  });

  test("a save finishing after navigation evicts the retained old policy before a revisit", async () => {
    const release = retainSharedQueries(context.client);
    const pending = deferred<WorkspaceModelAccessPolicy>();
    updateWorkspaceModelAccessPolicy.mockImplementationOnce(() => pending.promise);
    const first = await renderHook(() => useModelAccessPolicy("workspace-a"), {});
    let saved!: Promise<boolean>;
    await actRun(() => {
      saved = first.result.current.save(first.result.current.saved!);
    });
    await first.unmount();
    const changed = { allowedProviders: null, allowedModels: ["codex/gpt-5.6-sol"] };
    getWorkspaceModelAccessPolicy.mockResolvedValue(changed);
    await actRun(async () => {
      pending.resolve(changed);
      expect(await saved).toBe(false);
    });
    const second = await renderHook(() => useModelAccessPolicy("workspace-a"), {});
    try {
      expect(getWorkspaceModelAccessPolicy).toHaveBeenCalledTimes(2);
      expect(second.result.current.saved?.mode).toBe("selected");
      expect([...second.result.current.saved!.selectedModelIds]).toEqual(changed.allowedModels);
    } finally {
      await second.unmount();
      release();
    }
  });

  test("turning Allow every model off lists models to pick, and Save shows once something changed", async () => {
    getWorkspaceModelAccessPolicy.mockImplementation(async () => ({
      allowedProviders: null,
      allowedModels: null,
    }));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<ModelAccessPolicySection workspaceId="workspace-a" canManage />);
        await flush();
      });
      const footer = () => container.querySelector("footer")!;
      expect(footer().closest("[data-slot=form-frame]")?.className).toContain(
        "[&>form>footer]:hidden",
      );
      expect(container.querySelector(MODEL_BOX)).toBeNull();
      await act(async () => everyModelSwitch(container)!.click());
      const boxes = [...container.querySelectorAll<HTMLInputElement>(MODEL_BOX)];
      expect(boxes).toHaveLength(3);
      expect(boxes.every((box) => box.checked)).toBe(true);
      expect(container.textContent).toContain("Codex");
      expect(footer().closest("[data-slot=form-frame]")?.className ?? "").not.toContain(
        "[&>form>footer]:hidden",
      );
      // Add a model by ID is a quiet button that reveals one field.
      expect(container.querySelector("#allowed-models-add")).toBeNull();
      const addById = [...container.querySelectorAll("button")].find(
        (candidate) => candidate.textContent?.trim() === "Add a model by ID",
      );
      await act(async () => addById?.click());
      expect(container.querySelector("#allowed-models-add")).not.toBeNull();
      expect(updateWorkspaceModelAccessPolicy).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("projects unrestricted policy to every visible model", () => {
    const draft = modelAccessPolicyDraft({ allowedProviders: null, allowedModels: null }, models);
    expect(draft.mode).toBe("unrestricted");
    expect([...draft.selectedModelIds]).toEqual(models.map((candidate) => candidate.id));
    expect(modelAccessPolicyRequest(draft)).toEqual({
      allowedProviders: null,
      allowedModels: null,
    });
  });

  test("keeps provider allowlists opaque until an explicit exact-model replacement", () => {
    const draft = modelAccessPolicyDraft(
      { allowedProviders: ["codex-subscription"], allowedModels: null },
      [
        models[0]!,
        { ...models[1]!, policyAllowed: false },
        { ...models[2]!, policyAllowed: false },
      ],
    );
    expect(draft.mode).toBe("provider");
    expect([...draft.selectedModelIds]).toEqual(["codex/gpt-5.6-sol"]);
    expect(modelAccessPolicyRequest(draft)).toEqual({
      allowedProviders: ["codex-subscription"],
      allowedModels: null,
    });

    draft.mode = "selected";
    draft.selectedModelIds.add("supergrok/grok-4.6");
    expect(modelAccessPolicyRequest(draft)).toEqual({
      allowedProviders: null,
      allowedModels: ["codex/gpt-5.6-sol", "supergrok/grok-4.6"],
    });
  });

  test("preserves provider policy when a rolling API upgrade omits policy verdicts", async () => {
    const legacyModels = models.map(({ policyAllowed: _policyAllowed, ...candidate }) => candidate);
    const policy = {
      allowedProviders: ["private-provider-id"],
      allowedModels: null,
    };
    const draft = modelAccessPolicyDraft(policy, legacyModels);

    expect(draft.mode).toBe("provider");
    expect(draft.policyVerdictComplete).toBe(false);
    expect(modelAccessPolicyRequest(draft)).toEqual(policy);

    getWorkspaceModelCatalog.mockImplementation(async () => ({
      models: legacyModels,
    }));
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<ModelAccessPolicySection workspaceId="workspace-a" canManage />);
        await flush();
      });

      expect(container.textContent).toContain("Refresh after the update finishes");
      expect(container.textContent).not.toContain("Choose exact models");
      expect(container.textContent).not.toContain("private-provider-id");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("preserves future exact model IDs and empty lists remain a total block", () => {
    const draft = modelAccessPolicyDraft(
      { allowedProviders: null, allowedModels: ["future/model-v2"] },
      models,
    );
    expect([...draft.selectedModelIds]).toEqual(["future/model-v2"]);
    expect(modelAccessPolicyRequest(draft)).toEqual({
      allowedProviders: null,
      allowedModels: ["future/model-v2"],
    });

    draft.selectedModelIds.clear();
    expect(modelAccessPolicyRequest(draft)).toEqual({
      allowedProviders: null,
      allowedModels: [],
    });
  });

  test("keeps provider identities private and confirms before exact-model conversion", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<ModelAccessPolicySection workspaceId="workspace-a" canManage />);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(container.textContent).toContain("Limited to whole providers");
      expect(container.textContent).not.toContain("private-provider-id");

      const chooseExact = [...container.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Choose exact models"),
      );
      expect(chooseExact).toBeDefined();
      await act(async () => chooseExact?.click());
      expect(container.textContent).toContain("Replace the provider limit?");
      expect(container.querySelector('[role="radiogroup"]')).toBeNull();

      const confirm = [...container.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Confirm replacement"),
      );
      await act(async () => confirm?.click());
      expect(container.textContent).toContain("This replaces the provider limit");
      expect(everyModelSwitch(container)?.getAttribute("aria-checked")).toBe("false");
      // Models show by name; the ID only in the tooltip.
      expect(container.querySelector('[title="codex/gpt-5.6-sol"]')).not.toBeNull();
      expect(container.textContent).not.toContain("private-provider-id");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  test("ignores a completed save after navigation to another workspace", async () => {
    const workspaceA = "workspace-a";
    const workspaceB = "workspace-b";
    const pendingSave = deferred<WorkspaceModelAccessPolicy>();
    getWorkspaceModelAccessPolicy.mockImplementation(async (workspaceId: string) =>
      workspaceId === workspaceA
        ? { allowedProviders: ["private-provider-id"], allowedModels: null }
        : { allowedProviders: null, allowedModels: null },
    );
    updateWorkspaceModelAccessPolicy.mockImplementation(
      async (workspaceId: string, _policy: WorkspaceModelAccessPolicy) =>
        workspaceId === workspaceA
          ? await pendingSave.promise
          : { allowedProviders: null, allowedModels: null },
    );

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <ModelAccessPolicySection key={workspaceA} workspaceId={workspaceA} canManage />,
        );
        await flush();
      });

      const chooseExact = [...container.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Choose exact models"),
      );
      await act(async () => chooseExact?.click());
      const confirm = [...container.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Confirm replacement"),
      );
      await act(async () => confirm?.click());
      const save = [...container.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Save",
      );
      expect(save?.disabled).toBe(false);
      await act(async () => save?.click());
      expect(updateWorkspaceModelAccessPolicy).toHaveBeenCalledTimes(1);

      await act(async () => {
        root.render(
          <ModelAccessPolicySection key={workspaceB} workspaceId={workspaceB} canManage />,
        );
        await flush();
      });
      expect(everyModelSwitch(container)?.getAttribute("aria-checked")).toBe("true");
      expect(container.textContent).not.toContain("Limited to whole providers");

      await act(async () => {
        pendingSave.resolve({
          allowedProviders: null,
          allowedModels: ["codex/gpt-5.6-sol"],
        });
        await pendingSave.promise;
        await flush();
      });

      expect(everyModelSwitch(container)?.getAttribute("aria-checked")).toBe("true");
      expect(container.textContent).not.toContain("Limited to whole providers");
      expect(
        getWorkspaceModelAccessPolicy.mock.calls.filter(([workspaceId]) =>
          Object.is(workspaceId, workspaceA),
        ),
      ).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});

describe("Use Opengeni credits", () => {
  const creditCatalog = [
    model("codex/gpt-5.6-sol", "codex", "Codex", true, "subscription"),
    model("gpt-6-sol", "openai", "Opengeni", true, "credits"),
    model("gpt-6-luna", "openai", "Opengeni", true, "credits"),
    model("opper/aws/claude-opus-5-5", "opper", "Opper", true, "credits"),
  ];

  async function render(node: ReactNode) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(node);
      await flush();
    });
    return {
      container,
      async cleanup() {
        await act(async () => root.unmount());
        container.remove();
      },
    };
  }

  /** The Defaults rows hold one switch: Use Opengeni credits. */
  function creditSwitch(container: HTMLElement) {
    return container.querySelector<HTMLButtonElement>('button[role="switch"]');
  }

  test("one switch turns every credit model off and leaves the allowlists alone", async () => {
    let allowCreditModels = true;
    getWorkspaceModelAccessPolicy.mockImplementation(async () => ({
      allowedProviders: null,
      allowedModels: ["codex/gpt-5.6-sol", "gpt-6-sol"],
      allowCreditModels,
    }));
    getWorkspaceModelCatalog.mockImplementation(async () => ({ models: creditCatalog }));
    updateWorkspaceSettings.mockImplementation(async (_workspaceId, patch) => {
      allowCreditModels = patch.allowCreditModels ?? allowCreditModels;
      return {};
    });
    const view = await render(<DefaultsRows />);
    try {
      expect(view.container.textContent).toContain("Use Opengeni credits");
      const toggle = creditSwitch(view.container)!;
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      // Codex is still allowed, so nothing to confirm: it saves at once.
      await act(async () => {
        toggle.click();
        await flush();
      });
      expect(view.container.querySelector('[data-testid="confirm-dialog"]')).toBeNull();
      // The switch is a workspace setting; the allowlist is never rewritten.
      expect(updateWorkspaceSettings).toHaveBeenCalledTimes(1);
      // The cached workspace (read by other pages) follows the switch.
      expect(refreshWorkspace).toHaveBeenCalledWith("workspace-a");
      expect(updateWorkspaceSettings.mock.calls[0]).toEqual([
        "workspace-a",
        { allowCreditModels: false },
      ]);
      expect(updateWorkspaceModelAccessPolicy).not.toHaveBeenCalled();
      expect(creditSwitch(view.container)!.getAttribute("aria-checked")).toBe("false");
      // The listed credit model no longer counts toward the allowlist summary.
      expect(view.container.textContent).toContain("1 model");
    } finally {
      await view.cleanup();
    }
  });

  test("asks first when turning credits off would leave no model new work can run on", async () => {
    getWorkspaceModelAccessPolicy.mockImplementation(async () => ({
      allowedProviders: null,
      allowedModels: ["gpt-6-sol", "gpt-6-luna"],
      allowCreditModels: true,
    }));
    getWorkspaceModelCatalog.mockImplementation(async () => ({ models: creditCatalog }));
    const view = await render(<DefaultsRows />);
    try {
      await act(async () => {
        creditSwitch(view.container)!.click();
        await flush();
      });
      expect(view.container.textContent).toContain("Turn off Opengeni credits?");
      expect(updateWorkspaceSettings).not.toHaveBeenCalled();
      const confirm = [...view.container.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Confirm replacement"),
      );
      getWorkspaceModelAccessPolicy.mockImplementation(async () => ({
        allowedProviders: null,
        allowedModels: ["gpt-6-sol", "gpt-6-luna"],
        allowCreditModels: false,
      }));
      await act(async () => {
        confirm!.click();
        await flush();
      });
      expect(updateWorkspaceSettings.mock.calls[0]![1]).toEqual({ allowCreditModels: false });
      expect(updateWorkspaceModelAccessPolicy).not.toHaveBeenCalled();
      expect(view.container.textContent).toContain(
        "Opengeni credits are off and no other model can run, so new work can't start.",
      );
    } finally {
      await view.cleanup();
    }
  });

  test("hidden when no model here is paid with credits, shown again whenever it is off", async () => {
    getWorkspaceModelAccessPolicy.mockImplementation(async () => ({
      allowedProviders: null,
      allowedModels: null,
    }));
    getWorkspaceModelCatalog.mockImplementation(async () => ({
      models: [model("codex/gpt-5.6-sol", "codex", "Codex", true, "subscription")],
    }));
    let view = await render(<DefaultsRows />);
    try {
      expect(view.container.textContent).not.toContain("Use Opengeni credits");
    } finally {
      await view.cleanup();
    }
    getWorkspaceModelAccessPolicy.mockImplementation(async () => ({
      allowedProviders: null,
      allowedModels: null,
      allowCreditModels: false,
    }));
    view = await render(<DefaultsRows />);
    try {
      expect(view.container.textContent).toContain("Use Opengeni credits");
      expect(view.container.textContent).toContain("All except credits");
    } finally {
      await view.cleanup();
    }
  });

  test("hidden on a server that doesn't report the switch, so nothing is saved it can't enforce", async () => {
    getWorkspaceModelAccessPolicy.mockImplementation(async () => ({
      allowedProviders: null,
      allowedModels: null,
    }));
    getWorkspaceModelCatalog.mockImplementation(async () => ({ models: creditCatalog }));
    const view = await render(<DefaultsRows />);
    try {
      expect(view.container.textContent).toContain("All models");
      expect(view.container.textContent).not.toContain("Use Opengeni credits");
      expect(updateWorkspaceSettings).not.toHaveBeenCalled();
    } finally {
      await view.cleanup();
    }
  });

  test("hidden and ignored where the deployment bills no credits, even when saved off", async () => {
    getWorkspaceModelAccessPolicy.mockImplementation(async () => ({
      allowedProviders: null,
      allowedModels: null,
      allowCreditModels: false,
      creditBilling: false,
    }));
    getWorkspaceModelCatalog.mockImplementation(async () => ({ models: creditCatalog }));
    const view = await render(<DefaultsRows />);
    try {
      expect(view.container.textContent).toContain("All models");
      expect(view.container.textContent).not.toContain("Use Opengeni credits");
      expect(view.container.textContent).not.toContain("All except credits");
    } finally {
      await view.cleanup();
    }
  });

  test("the organization's provider list can't be turned into an exact list from a workspace with credits off", async () => {
    // The hosting workspace has credits off, so its catalog verdicts block credit models.
    getWorkspaceModelAccessPolicy.mockImplementation(async () => ({
      allowedProviders: null,
      allowedModels: null,
      allowCreditModels: false,
    }));
    getWorkspaceModelCatalog.mockImplementation(async () => ({
      models: creditCatalog.map((candidate) => ({
        ...candidate,
        policyAllowed: candidate.cost !== "credits",
      })),
    }));
    const organizationDefaults = {
      defaults: { allowedProviders: ["private-provider-id"], allowedModels: null },
      loading: false,
      error: null,
      reload: async () => undefined,
      update: async () => {
        throw new Error("unexpected save");
      },
    } as never;
    const view = await render(
      <AllowedModelsFormPage
        workspaceId="workspace-a"
        canManage
        onClose={() => undefined}
        organizationDefaults={organizationDefaults}
      />,
    );
    try {
      expect(view.container.textContent).toContain("Limited to whole providers");
      expect(view.container.textContent).toContain("Allow all instead");
      expect(view.container.textContent).not.toContain("Choose exact models");
      expect(view.container.textContent).toContain("Opengeni credits are off in this workspace");
    } finally {
      await view.cleanup();
    }
  });

  test("Allowed models mutes credit models while credits are off and never sends the switch", async () => {
    getWorkspaceModelAccessPolicy.mockImplementation(async () => ({
      allowedProviders: null,
      allowedModels: null,
      allowCreditModels: false,
    }));
    getWorkspaceModelCatalog.mockImplementation(async () => ({ models: creditCatalog }));
    const view = await render(<ModelAccessPolicySection workspaceId="workspace-a" canManage />);
    try {
      expect(view.container.textContent).toContain("Opengeni credits are off");
      await act(async () => everyModelSwitch(view.container)!.click());
      const box = (label: string) =>
        view.container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
      expect(box("gpt-6-sol").disabled).toBe(true);
      expect(box("codex/gpt-5.6-sol").disabled).toBe(false);
      expect(view.container.textContent).toContain("Credits off");
      // No group checkbox when credits lock every model in the group.
      expect(view.container.querySelector('input[aria-label="All Opengeni models"]')).toBeNull();
      // Unchecking the only usable model warns that nothing can run.
      await act(async () => box("codex/gpt-5.6-sol").click());
      expect(view.container.textContent).toContain("No model can run here");
      const save = [...view.container.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Save",
      );
      await act(async () => {
        save!.click();
        await flush();
      });
      const request = updateWorkspaceModelAccessPolicy.mock.calls[0]![1];
      expect(request).not.toHaveProperty("allowCreditModels");
      expect(request.allowedModels).toEqual(
        ["gpt-6-luna", "gpt-6-sol", "opper/aws/claude-opus-5-5"].sort(),
      );
    } finally {
      await view.cleanup();
    }
  });

  test("a group checkbox picks or clears every model of that provider at once", async () => {
    getWorkspaceModelAccessPolicy.mockImplementation(async () => ({
      allowedProviders: null,
      allowedModels: ["gpt-6-sol"],
      allowCreditModels: true,
    }));
    getWorkspaceModelCatalog.mockImplementation(async () => ({ models: creditCatalog }));
    const view = await render(<ModelAccessPolicySection workspaceId="workspace-a" canManage />);
    try {
      const group = () =>
        view.container.querySelector<HTMLInputElement>('input[aria-label="All Opengeni models"]')!;
      const box = (label: string) =>
        view.container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
      expect(group().indeterminate).toBe(true);
      await act(async () => group().click());
      expect(box("gpt-6-sol").checked).toBe(true);
      expect(box("gpt-6-luna").checked).toBe(true);
      expect(group().checked).toBe(true);
      await act(async () => group().click());
      expect(box("gpt-6-sol").checked).toBe(false);
      expect(box("gpt-6-luna").checked).toBe(false);
      // Other groups are untouched; the group shows who pays.
      expect(box("codex/gpt-5.6-sol").checked).toBe(false);
      expect(view.container.textContent).toContain("Opengeni · Opengeni credits");
    } finally {
      await view.cleanup();
    }
  });

  /** A workspace allowing every model, under an organization that allows only Codex. */
  const ceilingPolicy: WorkspaceModelAccessPolicy = {
    allowedProviders: null,
    allowedModels: null,
    source: "workspace",
    organization: { allowedProviders: null, allowedModels: ["codex/gpt-5.6-sol"] },
    allowCreditModels: true,
  };
  const ceilingCatalog: WorkspaceModelCatalogModel[] = [
    { ...model("codex/gpt-5.6-sol", "codex", "Codex"), organizationAllowed: true },
    { ...model("gpt-6-sol", "openai", "Opengeni", false, "credits"), organizationAllowed: false },
  ];

  test("a workspace's own list stays within its organization's", async () => {
    getWorkspaceModelAccessPolicy.mockImplementation(async () => ceilingPolicy);
    getWorkspaceModelCatalog.mockImplementation(async () => ({ models: ceilingCatalog }));
    const view = await render(
      <AllowedModelsFormPage
        workspaceId="workspace-a"
        canManage
        onClose={() => undefined}
        organizationName="Acme"
      />,
    );
    try {
      const text = () => view.container.textContent ?? "";
      expect(text()).toContain("within what Acme allows");
      expect(text()).toContain("This workspace has its own list, within Acme’s.");
      expect(text()).toContain("Every model Acme allows, including models from accounts");
      // The first switch is "Use Acme’s allowed models"; the second, "Allow every model".
      const switches = view.container.querySelectorAll<HTMLButtonElement>('button[role="switch"]');
      await act(async () => switches[1]!.click());
      const box = (label: string) =>
        view.container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
      // Only what the organization allows is picked; the rest is locked.
      expect(box("codex/gpt-5.6-sol").checked).toBe(true);
      expect(box("gpt-6-sol").checked).toBe(false);
      expect(box("gpt-6-sol").disabled).toBe(true);
      expect(text()).toContain("Not allowed by organization");
      expect(text()).toContain("1 model allowed");
    } finally {
      await view.cleanup();
    }
  });

  test("counts only what the organization allows", () => {
    const unrestricted = modelAccessPolicyDraft(ceilingPolicy, ceilingCatalog);
    expect(allowedModelsSummary({ saved: unrestricted, models: ceilingCatalog })).toBe(
      "1 of 2 models",
    );
    expect(usableModelCount(ceilingCatalog, unrestricted, true)).toBe(1);
    // A list saved before the organization narrowed counts only what can run.
    const wider = modelAccessPolicyDraft(
      { ...ceilingPolicy, allowedModels: ["codex/gpt-5.6-sol", "gpt-6-sol"] },
      ceilingCatalog,
    );
    expect(allowedModelsSummary({ saved: wider, models: ceilingCatalog })).toBe("1 model");
    // The organization's own page has no ceiling above it.
    const organizationOwn = modelAccessPolicyDraft(
      { allowedProviders: null, allowedModels: null },
      ceilingCatalog,
    );
    expect(allowedModelsSummary({ saved: organizationOwn, models: ceilingCatalog })).toBe(
      "All models",
    );
  });

  test("counts only ready, allowed models that credits don't block", () => {
    const draft = modelAccessPolicyDraft(
      { allowedProviders: null, allowedModels: null, allowCreditModels: false },
      creditCatalog,
    );
    expect(draft.allowCreditModels).toBe(false);
    expect(usableModelCount(creditCatalog, draft, false)).toBe(1);
    expect(usableModelCount(creditCatalog, draft, true)).toBe(4);
    // A saved credits-off policy marks credit models credits_disabled; turning
    // the switch back on in the draft makes them count again.
    const savedCreditsOff = creditCatalog.map((candidate) =>
      candidate.cost === "credits"
        ? {
            ...candidate,
            availability: {
              status: "unavailable" as const,
              selectable: false,
              reason: "credits_disabled" as const,
              checkedAt: null,
            },
          }
        : candidate,
    );
    expect(usableModelCount(savedCreditsOff, draft, false)).toBe(1);
    expect(usableModelCount(savedCreditsOff, draft, true)).toBe(4);
    expect(
      usableModelCount(
        creditCatalog.map((candidate) =>
          candidate.cost === "subscription"
            ? {
                ...candidate,
                credentialReadiness: { ...candidate.credentialReadiness, status: "not_ready" },
              }
            : candidate,
        ),
        draft,
        false,
      ),
    ).toBe(0);
  });

  const newerCatalog: WorkspaceModelCatalogModel[] = [
    model("codex/gpt-6.1-sol", "codex", "Codex"),
    {
      ...model("codex/gpt-6.2-sol", "codex", "Codex", false),
      newerVersionOf: ["codex/gpt-6.1-sol"],
    },
    model("codex/gpt-6-astra", "codex", "Codex"),
  ];

  test("Include newer versions shows only where the server reports it", () => {
    const older = modelAccessPolicyDraft(
      { allowedProviders: null, allowedModels: ["codex/gpt-6.1-sol"] },
      newerCatalog,
    );
    expect(older.includeNewerModels).toBeUndefined();
    expect(modelAccessPolicyRequest(older)).not.toHaveProperty("includeNewerModels");
    expect(allowedAsNewerVersion({ ...older, includeNewerModels: true }, newerCatalog[1])).toBe(
      true,
    );
    expect(allowedAsNewerVersion(older, newerCatalog[1])).toBe(false);
    const exact = modelAccessPolicyDraft(
      { allowedProviders: null, allowedModels: ["codex/gpt-6.1-sol"], includeNewerModels: false },
      newerCatalog,
    );
    expect(allowedModelsSummary({ saved: exact, models: newerCatalog })).toBe("1 model");
    const newer = modelAccessPolicyDraft(
      { allowedProviders: null, allowedModels: ["codex/gpt-6.1-sol"], includeNewerModels: true },
      newerCatalog,
    );
    expect(allowedModelsSummary({ saved: newer, models: newerCatalog })).toBe("2 models");
    expect(modelAccessPolicyRequest(newer)).toEqual({
      allowedProviders: null,
      allowedModels: ["codex/gpt-6.1-sol"],
      includeNewerModels: true,
    });
    // Allowing every model turns the choice off with it.
    expect(modelAccessPolicyRequest({ ...newer, mode: "unrestricted" })).toEqual({
      allowedProviders: null,
      allowedModels: null,
      includeNewerModels: false,
    });
  });

  test("choosing exact models in place of a provider limit saves an exact list", async () => {
    getWorkspaceModelAccessPolicy.mockImplementation(async () => ({
      allowedProviders: ["private-provider-id"],
      allowedModels: ["codex/gpt-6.1-sol"],
      includeNewerModels: true,
    }));
    getWorkspaceModelCatalog.mockImplementation(async () => ({ models: newerCatalog }));
    const view = await render(<ModelAccessPolicySection workspaceId="workspace-a" canManage />);
    try {
      const button = (text: string) =>
        [...view.container.querySelectorAll("button")].find(
          (candidate) => candidate.textContent?.trim() === text,
        );
      await act(async () => button("Choose exact models")!.click());
      await act(async () => button("Confirm replacement")!.click());
      await act(async () => {
        button("Save")!.click();
        await flush();
      });
      const saved = updateWorkspaceModelAccessPolicy.mock.calls[0]![1];
      expect(saved).toMatchObject({ allowedProviders: null, includeNewerModels: false });
    } finally {
      await view.cleanup();
    }
  });

  test("a list that includes newer versions shows them checked and locked, and saves the choice", async () => {
    getWorkspaceModelAccessPolicy.mockImplementation(async () => ({
      allowedProviders: null,
      allowedModels: ["codex/gpt-6.1-sol"],
      includeNewerModels: false,
    }));
    getWorkspaceModelCatalog.mockImplementation(async () => ({ models: newerCatalog }));
    const view = await render(<ModelAccessPolicySection workspaceId="workspace-a" canManage />);
    try {
      const box = (label: string) =>
        view.container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
      expect(view.container.textContent).toContain("Include newer versions");
      expect(box("codex/gpt-6.2-sol").checked).toBe(false);
      expect(box("codex/gpt-6.2-sol").disabled).toBe(false);
      const switches = view.container.querySelectorAll<HTMLButtonElement>('button[role="switch"]');
      // "Allow every model", then "Include newer versions".
      expect(switches).toHaveLength(2);
      await act(async () => switches[1]!.click());
      expect(box("codex/gpt-6.2-sol").checked).toBe(true);
      expect(box("codex/gpt-6.2-sol").disabled).toBe(true);
      expect(box("codex/gpt-6-astra").checked).toBe(false);
      expect(view.container.textContent).toContain("Newer version of codex/gpt-6.1-sol");
      expect(view.container.textContent).toContain("Also allow newer versions of checked models.");
      const save = [...view.container.querySelectorAll("button")].find(
        (button) => button.textContent?.trim() === "Save",
      );
      await act(async () => {
        save!.click();
        await flush();
      });
      expect(updateWorkspaceModelAccessPolicy.mock.calls[0]![1]).toEqual({
        allowedProviders: null,
        allowedModels: ["codex/gpt-6.1-sol"],
        includeNewerModels: true,
      });
    } finally {
      await view.cleanup();
    }
  });

  /** A workspace's own list that includes newer versions, with no organization list. */
  const optedInList: WorkspaceModelAccessPolicy = {
    allowedProviders: null,
    allowedModels: ["codex/gpt-6.1-sol"],
    includeNewerModels: true,
    source: "workspace",
    organization: null,
    allowCreditModels: true,
  };
  /** The same choice, with a provider filter on top. */
  const optedInProviders: WorkspaceModelAccessPolicy = {
    ...optedInList,
    allowedProviders: ["private-provider-id"],
  };

  type FormStep = (form: {
    click: (text: string) => Promise<void>;
    toggle: (label: string) => Promise<void>;
    reload: () => Promise<void>;
  }) => Promise<void>;

  const transitions: {
    name: string;
    policy: WorkspaceModelAccessPolicy;
    steps: FormStep[];
    /** The "Include newer versions" switch before saving; null when hidden (not a list). */
    switchChecked: boolean | null;
    saves: boolean;
  }[] = [
    {
      name: "inherit on, then off without saving, then a list",
      policy: optedInList,
      steps: [
        ({ toggle }) => toggle("Use your organization’s allowed models"),
        ({ toggle }) => toggle("Use your organization’s allowed models"),
        ({ toggle }) => toggle("Allow every model"),
      ],
      switchChecked: false,
      saves: false,
    },
    {
      name: "inherit on, then off without saving, allowing every model",
      policy: optedInList,
      steps: [
        ({ toggle }) => toggle("Use your organization’s allowed models"),
        ({ toggle }) => toggle("Use your organization’s allowed models"),
      ],
      switchChecked: null,
      saves: false,
    },
    {
      name: "every model, then back to a list",
      policy: optedInList,
      steps: [
        ({ toggle }) => toggle("Allow every model"),
        ({ toggle }) => toggle("Allow every model"),
      ],
      switchChecked: true,
      saves: true,
    },
    {
      name: "a provider limit, then exact models",
      policy: optedInProviders,
      steps: [
        ({ click }) => click("Choose exact models"),
        ({ click }) => click("Confirm replacement"),
      ],
      switchChecked: false,
      saves: false,
    },
    {
      name: "exact models, switch on, Undo, then exact models again",
      policy: optedInProviders,
      steps: [
        ({ click }) => click("Choose exact models"),
        ({ click }) => click("Confirm replacement"),
        ({ toggle }) => toggle("Include newer versions"),
        ({ click }) => click("Undo"),
        ({ click }) => click("Choose exact models"),
        ({ click }) => click("Confirm replacement"),
      ],
      switchChecked: false,
      saves: false,
    },
    {
      name: "switch off, on, off, then another model",
      policy: optedInList,
      steps: [
        ({ toggle }) => toggle("Include newer versions"),
        ({ toggle }) => toggle("Include newer versions"),
        ({ toggle }) => toggle("Include newer versions"),
        ({ toggle }) => toggle("codex/gpt-6-astra"),
      ],
      switchChecked: false,
      saves: false,
    },
    {
      name: "inherit on and off, a reload, then another model",
      policy: optedInList,
      steps: [
        ({ toggle }) => toggle("Use your organization’s allowed models"),
        ({ toggle }) => toggle("Use your organization’s allowed models"),
        ({ reload }) => reload(),
        ({ toggle }) => toggle("codex/gpt-6-astra"),
      ],
      switchChecked: true,
      saves: true,
    },
  ];

  for (const transition of transitions) {
    test(`every draft change keeps an explicit newer-versions choice: ${transition.name}`, async () => {
      getWorkspaceModelAccessPolicy.mockImplementation(async () => ({ ...transition.policy }));
      getWorkspaceModelCatalog.mockImplementation(async () => ({ models: newerCatalog }));
      const view = await render(<ModelAccessPolicySection workspaceId="workspace-a" canManage />);
      try {
        const button = (text: string) =>
          [...view.container.querySelectorAll("button")].find(
            (candidate) => candidate.textContent?.trim() === text,
          );
        /** The switch or checkbox in the row that names this label. */
        const control = (label: string) => {
          const box = view.container.querySelector<HTMLInputElement>(
            `input[aria-label="${label}"]`,
          );
          if (box) return box;
          return (
            [...view.container.querySelectorAll<HTMLButtonElement>('button[role="switch"]')].find(
              (candidate) => {
                let row: HTMLElement | null = candidate.parentElement;
                while (row && row.querySelectorAll('button[role="switch"]').length === 1) {
                  if (row.textContent?.includes(label)) return true;
                  row = row.parentElement;
                }
                return false;
              },
            ) ?? null
          );
        };
        const form = {
          click: async (text: string) => {
            const target = button(text);
            expect(target).toBeDefined();
            await act(async () => target!.click());
          },
          toggle: async (label: string) => {
            const target = control(label);
            expect(target).not.toBeNull();
            await act(async () => target!.click());
          },
          reload: async () => {
            await act(async () => {
              await invalidateSharedQueries(context.client, [
                "model-settings",
                "workspace-access-policy",
                "workspace-a",
              ]);
              await flush();
            });
          },
        };
        for (const step of transition.steps) await step(form);
        const newerSwitch = control("Include newer versions");
        if (transition.switchChecked === null) {
          expect(newerSwitch).toBeNull();
        } else {
          expect(newerSwitch).not.toBeNull();
          expect(newerSwitch!.getAttribute("aria-checked")).toBe(String(transition.switchChecked));
        }
        await act(async () => {
          button("Save")!.click();
          await flush();
        });
        expect(updateWorkspaceModelAccessPolicy).toHaveBeenCalledTimes(1);
        expect(updateWorkspaceModelAccessPolicy.mock.calls[0]![1].includeNewerModels).toBe(
          transition.saves,
        );
      } finally {
        await view.cleanup();
      }
    });
  }
});
