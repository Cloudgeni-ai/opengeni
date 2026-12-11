import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { WorkspaceModelCatalogModel } from "@opengeni/sdk";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { t } from "../console-text";
import { projectPickerRows } from "../../../model-policy";
import {
  applicableChords,
  chordAccelerator,
  chordAriaKeys,
  chordLabel,
  matchesChord,
} from "./chords";
import { appActions, type ActionEnv } from "./registry";

let platformDescriptor: PropertyDescriptor | undefined;

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  // The trigger names the Mac key.
  platformDescriptor = Object.getOwnPropertyDescriptor(navigator, "platform");
  Object.defineProperty(navigator, "platform", { value: "MacIntel", configurable: true });
});

afterAll(() => {
  if (platformDescriptor) Object.defineProperty(navigator, "platform", platformDescriptor);
  else delete (navigator as { platform?: string }).platform;
  GlobalRegistrator.unregister();
});

const chooseModel = () => appActions().find((action) => action.id === "composer.chooseModel")!;

function key(
  code: string,
  modifiers: Partial<{ meta: boolean; ctrl: boolean; shift: boolean; alt: boolean }> = {},
) {
  return {
    code,
    key: "",
    metaKey: Boolean(modifiers.meta),
    ctrlKey: Boolean(modifiers.ctrl),
    shiftKey: Boolean(modifiers.shift),
    altKey: Boolean(modifiers.alt),
    repeat: false,
    isComposing: false,
  };
}

describe("Choose model key", () => {
  test("⌃⇧M on Mac, on the web and in the desktop app", () => {
    for (const surface of ["web", "desktop"] as const) {
      const mac = applicableChords(chooseModel().chords, surface, "mac");
      expect(mac.map((chord) => chordLabel(chord, "mac"))).toEqual(["⌃⇧M"]);
      expect(chordAriaKeys(mac[0]!, "mac")).toBe("Control+Shift+M");
      expect(matchesChord(key("KeyM", { ctrl: true, shift: true }), mac[0]!, "mac")).toBe(true);
      // Typing M, ⇧⌘M (Chrome's profile menu), ⌃M and ⌃⌥⇧M are not the key.
      expect(matchesChord(key("KeyM"), mac[0]!, "mac")).toBe(false);
      expect(matchesChord(key("KeyM", { shift: true }), mac[0]!, "mac")).toBe(false);
      expect(matchesChord(key("KeyM", { meta: true, shift: true }), mac[0]!, "mac")).toBe(false);
      expect(matchesChord(key("KeyM", { ctrl: true }), mac[0]!, "mac")).toBe(false);
      expect(
        matchesChord(key("KeyM", { ctrl: true, shift: true, alt: true }), mac[0]!, "mac"),
      ).toBe(false);
      expect(
        matchesChord(key("KeyM", { ctrl: true, shift: true, meta: true }), mac[0]!, "mac"),
      ).toBe(false);
    }
    // Electron's Ctrl is the Control key on Mac.
    expect(chordAccelerator(applicableChords(chooseModel().chords, "desktop", "mac")[0]!)).toBe(
      "Ctrl+Shift+M",
    );
  });

  test("Ctrl+Shift+M on Windows and Linux in the desktop app; browsers there keep it", () => {
    const desktop = applicableChords(chooseModel().chords, "desktop", "other");
    expect(desktop.map((chord) => chordLabel(chord, "other"))).toEqual(["Ctrl+Shift+M"]);
    expect(matchesChord(key("KeyM", { ctrl: true, shift: true }), desktop[0]!, "other")).toBe(true);
    expect(matchesChord(key("KeyM", { ctrl: true }), desktop[0]!, "other")).toBe(false);
    expect(matchesChord(key("KeyM", { shift: true }), desktop[0]!, "other")).toBe(false);
    expect(chordAccelerator(desktop[0]!)).toBe("CmdOrCtrl+Shift+M");
    // Chrome's profile menu and Firefox's responsive design mode.
    expect(applicableChords(chooseModel().chords, "web", "other")).toEqual([]);
  });

  test("offered only while a composer's picker can open, and toggles it", () => {
    let toggles = 0;
    const action = chooseModel();
    expect(action.group).toBe("chat");
    expect(action.desktopMenu).toBe("chat");
    expect(action.keywords).toContain("reasoning");
    expect(action.available({ toggleModelPicker: null } as unknown as ActionEnv, null)).toBe(false);
    const env = { toggleModelPicker: () => toggles++ } as unknown as ActionEnv;
    expect(action.available(env, null)).toBe(true);
    void action.run(env, null);
    expect(toggles).toBe(1);
  });

  test("works while typing in the composer and inside the open picker, not in other overlays", async () => {
    const { chordAppliesAt } = await import("./actions-provider");
    const action = chooseModel();
    const [mac] = applicableChords(action.chords, "web", "mac");
    const composer = document.createElement("textarea");
    composer.value = "Draft a reply";
    const picker = document.createElement("div");
    picker.setAttribute("role", "dialog");
    picker.setAttribute("data-og-model-picker", "");
    const search = document.createElement("input");
    search.value = "son";
    picker.append(search);
    const otherDialog = document.createElement("div");
    otherDialog.setAttribute("role", "dialog");
    const field = document.createElement("input");
    otherDialog.append(field);
    document.body.append(composer, picker, otherDialog);
    try {
      expect(chordAppliesAt(action, mac!, composer)).toBe(true);
      expect(chordAppliesAt(action, mac!, search)).toBe(true);
      expect(chordAppliesAt(action, mac!, field)).toBe(false);
      // A plain Shift chord still leaves typed text alone.
      expect(chordAppliesAt(action, { code: "KeyM", shift: true }, composer)).toBe(false);
      // Other actions' keys stay out of the picker.
      const inbox = appActions().find((candidate) => candidate.id === "go.inbox")!;
      expect(chordAppliesAt(inbox, inbox.chords![0]!, search)).toBe(false);
    } finally {
      composer.remove();
      picker.remove();
      otherDialog.remove();
    }
  });
});

describe("the composer's model picker", () => {
  test("the key opens it with focus inside, closes it again, and gives focus back to the composer", async () => {
    const { ModelPicker } = await import("../../components/pickers");
    const { useComposerModelPicker } = await import("./composer-model-picker");
    const rows = projectPickerRows(t, [catalogModel({ id: "model-a", label: "Sol" })]);
    let toggle: (() => void) | null = null;
    function Probe() {
      toggle = useComposerModelPicker(document);
      return null;
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const composer = document.createElement("textarea");
    document.body.appendChild(composer);
    const root = createRoot(container);
    const render = (disabled: boolean) =>
      act(async () =>
        root.render(
          <>
            <ModelPicker
              composer
              disabled={disabled}
              rows={rows}
              model="model-a"
              effort="low"
              latencyMode="standard"
              onModelChange={() => {}}
              onEffortChange={() => {}}
              onLatencyModeChange={() => {}}
            />
            <Probe />
          </>,
        ),
      );
    const content = () => document.querySelector('[data-testid="model-picker-content"]');
    // Radix hands focus back a tick after the menu closes.
    const close = async () => {
      await act(async () => toggle!());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    try {
      await render(false);
      const trigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Model and effort"]',
      )!;
      expect(trigger.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+M");
      expect(trigger.title).toBe("Model and effort (⌃⇧M)");
      expect(toggle).not.toBeNull();

      composer.focus();
      await act(async () => toggle!());
      // The menu loads on first open.
      await act(async () => {
        await import("../../../components/model-policy-picker-menu");
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(content()).not.toBeNull();
      expect(content()!.hasAttribute("data-og-model-picker")).toBe(true);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      expect(content()!.contains(document.activeElement)).toBe(true);

      await close();
      expect(content()).toBeNull();
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(composer);

      // Opened from its own trigger, it closes back to the trigger.
      await act(async () => trigger.click());
      expect(content()).not.toBeNull();
      await close();
      expect(content()).toBeNull();
      expect(document.activeElement).toBe(trigger);

      // A picker that can't open offers no key.
      await render(true);
      expect(toggle).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      composer.remove();
    }
    expect(toggle).toBeNull();
  });
});

function catalogModel(
  overrides: Partial<WorkspaceModelCatalogModel> & Pick<WorkspaceModelCatalogModel, "id" | "label">,
): WorkspaceModelCatalogModel {
  return {
    provider: "openai",
    providerLabel: "OpenAI",
    api: "responses",
    credentialReadiness: { status: "ready", reason: null, basis: "configuration", checkedAt: null },
    policyAllowed: true,
    availability: { status: "available", selectable: true, reason: null, checkedAt: null },
    capabilities: {
      reasoning: {
        upstream: "supported",
        runnable: true,
        efforts: ["low", "high"],
        defaultEffort: "low",
        required: false,
      },
      functionCalling: { upstream: "supported", runnable: true },
      structuredOutput: { upstream: "supported", runnable: true },
      hostedTools: {
        webSearch: { upstream: "unsupported", runnable: false },
        xSearch: { upstream: "unsupported", runnable: false },
        codeExecution: { upstream: "unsupported", runnable: false },
      },
      inputModalities: ["text"],
      outputModalities: ["text"],
      transports: {
        sse: { upstream: "supported", runnable: true },
        responsesWebSocket: { upstream: "unsupported", runnable: false },
        realtimeAudio: { upstream: "unsupported", runnable: false },
      },
      latencyModes: [{ id: "standard", upstream: "supported", runnable: true }],
    },
    billing: { upstreamPayer: "deployment", metering: "opengeni_credits" },
    ...overrides,
  };
}
