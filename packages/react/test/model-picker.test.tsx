/* ----------------------------------------------------------------------------
   <ModelPicker> (the select still exported for embedders): its provider-grouped
   dropdown and controlled value/onChange. ChatComposer's opt-in `models` prop
   renders the app's model picker, and nothing when `models` is absent.
   -------------------------------------------------------------------------- */
import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import type { ClientModel } from "@opengeni/sdk";
import { createRoot, type Root } from "react-dom/client";
import * as Composer from "../src/composer";
import { ChatComposer } from "../src/components/chat-composer";
import { ModelPicker } from "../src/components/model-picker";
import type { ComposerState } from "../src/hooks/use-composer/types";
import { registerDom } from "./render-hook";

registerDom();

let mounted: { root: Root; container: HTMLElement } | null = null;

afterEach(async () => {
  if (mounted) {
    const current = mounted;
    mounted = null;
    await act(async () => {
      current.root.unmount();
    });
    current.container.remove();
  }
});

const MODELS: ClientModel[] = [
  {
    id: "gpt-5.6-sol",
    label: "gpt-5.6-sol",
    provider: "openai",
    providerLabel: "OpenAI",
    api: "responses",
  },
  {
    id: "gpt-5.4",
    label: "gpt-5.4",
    provider: "openai",
    providerLabel: "OpenAI",
    api: "responses",
  },
  {
    id: "accounts/fireworks/models/glm-5p2",
    label: "GLM 5.2",
    provider: "fireworks",
    providerLabel: "Fireworks AI",
    api: "chat",
  },
];

function makeComposer(overrides: Partial<ComposerState> = {}): ComposerState {
  return {
    value: "hello",
    setValue: () => {},
    hasDraftContent: () => true,
    send: async () => true,
    steer: async () => true,
    sending: false,
    canSend: true,
    pause: async () => {},
    pausing: false,
    resume: async () => {},
    resumeScope: async () => {},
    resuming: false,
    draft: null,
    draftRevision: 0,
    draftLoading: false,
    draftSaving: false,
    draftConflict: null,
    applyDraft: () => {},
    reloadDraft: async () => {},
    resolveDraftConflict: async () => {},
    restoredResources: [],
    removeRestoredResource: () => {},
    error: null,
    clearError: () => {},
    ...overrides,
  };
}

async function mount(node: React.ReactElement): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(node);
  });
  mounted = { root, container };
  return container;
}

function picker(container: HTMLElement): HTMLSelectElement | null {
  return container.querySelector<HTMLSelectElement>('select[aria-label="Model"]');
}

describe("ModelPicker", () => {
  test("renders one optgroup per provider, in first-seen order, with clean model names", async () => {
    const container = await mount(<ModelPicker models={MODELS} onChange={() => {}} />);
    const select = picker(container)!;
    const groups = [...select.querySelectorAll("optgroup")];
    expect(groups.map((group) => group.label)).toEqual(["OpenAI", "Fireworks AI"]);
    // OpenAI group holds its two models; Fireworks group holds GLM 5.2.
    expect([...groups[0]!.querySelectorAll("option")].map((option) => option.textContent)).toEqual([
      "GPT-5.6 Sol",
      "GPT-5.4",
    ]);
    expect([...groups[1]!.querySelectorAll("option")].map((option) => option.value)).toEqual([
      "accounts/fireworks/models/glm-5p2",
    ]);
  });

  test("reflects the controlled value", async () => {
    const container = await mount(
      <ModelPicker models={MODELS} value="gpt-5.4" onChange={() => {}} />,
    );
    expect(picker(container)!.value).toBe("gpt-5.4");
  });

  test("calls onChange with the chosen model id", async () => {
    const chosen: string[] = [];
    const container = await mount(
      <ModelPicker models={MODELS} value="gpt-5.6-sol" onChange={(id) => chosen.push(id)} />,
    );
    const select = picker(container)!;
    await act(async () => {
      select.value = "accounts/fireworks/models/glm-5p2";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(chosen).toEqual(["accounts/fireworks/models/glm-5p2"]);
  });

  test("renders nothing when no models are exposed", async () => {
    const container = await mount(<ModelPicker models={[]} onChange={() => {}} />);
    expect(picker(container)).toBeNull();
  });

  test("codexOnly keeps non-Codex options visible but disabled", async () => {
    const models: ClientModel[] = [
      ...MODELS,
      {
        id: "codex/gpt-5.6-luna",
        label: "gpt-5.6-luna",
        provider: "codex-subscription",
        providerLabel: "Codex (ChatGPT subscription)",
        api: "responses",
      },
    ];
    const container = await mount(
      <ModelPicker models={models} value="codex/gpt-5.6-luna" codexOnly onChange={() => {}} />,
    );
    const select = picker(container)!;
    expect(select.value).toBe("codex/gpt-5.6-luna");
    expect(select.querySelector("optgroup")?.label).toBe("Codex (ChatGPT subscription)");
    const options = [...select.querySelectorAll("option")];
    expect(options.map((option) => option.value)).toContain("gpt-5.6-sol");
    expect(options.find((option) => option.value === "gpt-5.6-sol")?.disabled).toBe(true);
    expect(options.find((option) => option.value === "codex/gpt-5.6-luna")?.disabled).toBe(false);
  });

  test("prefers catalog rows grouped by billing class and disables unavailable options", async () => {
    const rows = [
      {
        id: "gpt-5.6-sol",
        label: "Sol",
        billingClass: "opengeni_credits" as const,
        billingClassLabel: "Opengeni",
        selectable: true,
        unavailableReason: null,
        provider: "openai",
        providerLabel: "OpenAI",
        catalog: {
          id: "gpt-5.6-sol",
          label: "Sol",
          provider: "openai",
          providerLabel: "OpenAI",
          api: "responses" as const,
          credentialReadiness: {
            status: "ready" as const,
            reason: null,
            basis: "configuration" as const,
            checkedAt: null,
          },
          policyAllowed: true,
          availability: {
            status: "available" as const,
            selectable: true,
            reason: null,
            checkedAt: null,
          },
        },
      },
      {
        id: "blocked",
        label: "Blocked",
        billingClass: "byok" as const,
        billingClassLabel: "Bring your own key",
        selectable: false,
        unavailableReason: "Blocked by workspace policy",
        provider: "xai",
        providerLabel: "xAI",
        catalog: {
          id: "blocked",
          label: "Blocked",
          provider: "xai",
          providerLabel: "xAI",
          api: "responses" as const,
          credentialReadiness: {
            status: "not_ready" as const,
            reason: "missing_credential" as const,
            basis: "connection" as const,
            checkedAt: null,
          },
          policyAllowed: false,
          availability: {
            status: "unavailable" as const,
            selectable: false,
            reason: "policy_blocked" as const,
            checkedAt: null,
          },
        },
      },
    ];
    const container = await mount(
      <ModelPicker rows={rows} value="gpt-5.6-sol" onChange={() => {}} />,
    );
    const select = picker(container)!;
    const groups = [...select.querySelectorAll("optgroup")];
    expect(groups.map((group) => group.label)).toEqual(["Opengeni", "Bring your own key"]);
    const blocked = [...select.querySelectorAll("option")].find(
      (option) => option.value === "blocked",
    );
    expect(blocked?.disabled).toBe(true);
    expect(blocked?.textContent).toContain("Blocked by workspace policy");
  });
});

describe("ChatComposer model picker", () => {
  const trigger = (container: HTMLElement) =>
    container.querySelector<HTMLButtonElement>(
      'button.og-model-policy-trigger[aria-label="Model"]',
    );

  test("with no models prop, no picker renders (backward compatible)", async () => {
    const container = await mount(<ChatComposer composer={makeComposer()} />);
    expect(trigger(container)).toBeNull();
  });

  test("renders the app's model picker in the footer, model only", async () => {
    const container = await mount(
      <ChatComposer
        composer={makeComposer()}
        models={MODELS}
        selectedModel="gpt-5.6-sol"
        onSelectModel={() => {}}
      />,
    );
    // One model picker everywhere: the same pill as the app's composer, not a select.
    expect(picker(container)).toBeNull();
    const button = trigger(container)!;
    expect(button).toBeTruthy();
    expect(button.getAttribute("aria-description")).toBe("GPT-5.6 Sol");
    expect(button.querySelector(".og-model-policy-effort")).toBeNull();
  });

  test("follows the composer: disabled with it, and labelled by its messages", async () => {
    const container = await mount(
      <ChatComposer
        composer={makeComposer()}
        disabled
        models={MODELS}
        selectedModel="accounts/fireworks/models/glm-5p2"
        onSelectModel={() => {}}
      />,
    );
    const button = trigger(container)!;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-description")).toBe("GLM 5.2");
  });

  test("empty catalog rows fall back to the models list, as the select did", async () => {
    function Host() {
      const controller = Composer.useChatComposerController({ delivery: makeComposer() });
      return (
        <Composer.Root controller={controller}>
          <Composer.ModelPicker
            models={MODELS}
            rows={[]}
            value="accounts/fireworks/models/glm-5p2"
          />
        </Composer.Root>
      );
    }
    const container = await mount(<Host />);
    // The models list names it; without a row it would show the raw id.
    expect(trigger(container)!.getAttribute("aria-description")).toBe("GLM 5.2");
  });

  test("no models and no catalog rows: no picker, as the select did", async () => {
    function Host() {
      const controller = Composer.useChatComposerController({ delivery: makeComposer() });
      return (
        <Composer.Root controller={controller}>
          <Composer.ModelPicker models={[]} rows={[]} />
        </Composer.Root>
      );
    }
    const container = await mount(<Host />);
    expect(trigger(container)).toBeNull();
  });
});
