import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { moduleSource } from "../../testing/src/module-source";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { EffectiveSessionControl, OpenGeniClient, SessionEvent } from "@opengeni/sdk";
import type { SessionRealtimeControllerSnapshot } from "@opengeni/sdk/realtime";

import type {
  RealtimeModelOption,
  SessionRealtimeControllerFactory,
} from "../src/realtime/realtime-control";
import type { SessionRealtimeController } from "@opengeni/sdk/realtime";
import { createOpenGeniText, OpenGeniMessagesProvider } from "../src/messages/runtime";

const englishText = createOpenGeniText();

GlobalRegistrator.register({ url: "https://app.example.test" });
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const {
  NewSessionRealtimeControl,
  RealtimeVoiceControl,
  RealtimeModelPickerMenu,
  SessionRealtimeControl,
  codexRealtimeAdmissionAllowed,
  prestartSessionRealtime,
  realtimeConversationLanguage,
  realtimeCallLive,
  useRealtimeLanguagePreference,
  useRealtimeModelSelection,
  useSessionRealtime,
} = await import("../src/realtime/realtime-control");
const { TooltipProvider } = await import("../src/ui/tooltip");

afterAll(() => {
  GlobalRegistrator.unregister();
});

const idle: SessionRealtimeControllerSnapshot = {
  status: "idle",
  realtimeId: null,
  mode: null,
  bridge: null,
  microphone: "inactive",
  inputMuted: false,
  audibleOutput: "inactive",
  outputMuted: false,
  connectionGeneration: 0,
  reconnectAttempt: 0,
  diagnostic: null,
  error: null,
};

const activeMode: NonNullable<SessionRealtimeControllerSnapshot["mode"]> = {
  id: "33333333-3333-4333-8333-333333333333",
  sessionId: "22222222-2222-4222-8222-222222222222",
  operationId: "44444444-4444-4444-8444-444444444444",
  browserInstanceId: "55555555-5555-4555-8555-555555555555",
  model: "gpt-live-1-boulder-alpha",
  state: "active",
  version: 1,
  connectionEpoch: 1,
  leaseExpiresAt: "2026-07-29T07:00:30.000Z",
  lastHeartbeatAt: "2026-07-29T07:00:00.000Z",
  startedAt: "2026-07-29T07:00:00.000Z",
  endedAt: null,
  endReason: null,
};

const effectiveControl: EffectiveSessionControl = {
  state: "active",
  controlVersion: 0,
  controlEtag: "active-0",
  directState: "active",
  primaryBlocker: null,
  additionalBlockerCount: 0,
  blockers: [],
  resumeOptions: [],
  override: null,
  settlement: null,
};

describe("ordinary session Codex realtime control", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    sessionStorage.clear();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  const settingsModel: RealtimeModelOption = {
    id: "workspace-elevenlabs/eleven_realtime_v1_max",
    provider: "Your ElevenLabs",
    label: "Synthetic Voice Model",
    description: "Synthetic voice model description",
    available: true,
    unavailableReason: null,
    recommended: false,
    languages: ["en", "sv"],
  };

  test("settings-only never presents model or provider names in voice feedback or the menu", async () => {
    const secretDetail = `Reconnect ${settingsModel.provider} to use ${settingsModel.label}.`;
    const render = (
      snapshot: SessionRealtimeControllerSnapshot,
      modelMenu: "settings-only" | "split" | "split-desktop" | "none" = "settings-only",
      modelAvailable = true,
    ) =>
      act(async () =>
        root.render(
          <RealtimeVoiceControl
            modelMenu={modelMenu}
            showDiagnostics
            snapshot={snapshot}
            canStart={false}
            admissionBlocker={secretDetail}
            modelAvailable={modelAvailable}
            selectedModel={{ ...settingsModel, available: modelAvailable }}
            models={[settingsModel]}
            onStart={async () => undefined}
            onStop={async () => undefined}
            onRetry={async () => undefined}
            onRetryAudibleOutput={async () => undefined}
            onSetInputMuted={() => undefined}
            onSetOutputMuted={() => undefined}
          />,
        ),
      );
    const expectNoNames = () => {
      expect(document.body.innerHTML).not.toContain(settingsModel.label);
      expect(document.body.innerHTML).not.toContain(settingsModel.provider);
    };

    await render(idle);
    const trigger = container.querySelector('[aria-label="Voice settings"]');
    expect(trigger?.getAttribute("title")).toBe("Voice settings");
    const primary = container.querySelector('[data-testid="realtime-primary-action"]');
    expect(primary?.getAttribute("aria-label")).toContain("Voice unavailable");
    await act(async () => {
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const menu = () => document.body.querySelector('[data-slot="dropdown-menu-content"]');
    expect(menu()?.textContent).toContain("Voice unavailable");
    expectNoNames();

    await render(idle, "settings-only", false);
    expect(menu()?.textContent).toContain("Voice unavailable");
    expectNoNames();

    for (const failure of [
      { ...idle, status: "error" as const, error: secretDetail },
      {
        ...idle,
        status: "error" as const,
        error: secretDetail,
        refusal: { code: "credential_unavailable", message: secretDetail },
      },
    ]) {
      await render(failure);
      expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
      expectNoNames();
    }

    await render({
      ...idle,
      status: "recovering",
      mode: activeMode,
      error: secretDetail,
      audibleOutput: "blocked",
      diagnostic: {
        kind: "autoplay_blocked",
        message: secretDetail,
        recoverable: true,
        connectionGeneration: 1,
        attempt: 0,
      },
    });
    expect(menu()?.textContent).toContain("Resume audio");
    expect(menu()?.textContent).toContain("Retry connection");
    expect(menu()?.textContent).toContain("End call");
    expectNoNames();

    for (const mode of ["split", "split-desktop"] as const) {
      await render(idle, mode);
      expect(
        container
          .querySelector('[aria-label="Choose voice model and options"]')
          ?.getAttribute("title"),
      ).toContain(settingsModel.label);
      expect(primary?.getAttribute("aria-label")).toContain(secretDetail);
    }
    await render(idle, "none");
    expect(container.querySelector("[aria-haspopup=menu]")).toBeNull();
    expect(primary?.getAttribute("aria-label")).toContain(secretDetail);
  });

  test("settings-only lets users change the selected voice's language from the top-level menu", async () => {
    localStorage.removeItem("opengeni:realtime-language");
    await act(async () =>
      root.render(
        <OpenGeniMessagesProvider locale="en-US">
          <RealtimeVoiceControl
            modelMenu="settings-only"
            snapshot={idle}
            canStart
            modelAvailable
            selectedModel={settingsModel}
            onStart={async () => undefined}
            onStop={async () => undefined}
            onRetry={async () => undefined}
            onRetryAudibleOutput={async () => undefined}
            onSetInputMuted={() => undefined}
            onSetOutputMuted={() => undefined}
          />
        </OpenGeniMessagesProvider>,
      ),
    );
    const press = (element: Element, key: string) =>
      act(async () => {
        element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      });
    const trigger = container.querySelector('[aria-label="Voice settings"]')!;
    const openLanguage = async () => {
      await press(trigger, "ArrowDown");
      const row = document.body.querySelector('[role="menuitem"][aria-expanded="false"]')!;
      expect(row.textContent).toContain("Language");
      await press(row, "Enter");
    };
    const option = (label: string) =>
      [...document.body.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((item) =>
        item.textContent?.includes(label),
      );
    await openLanguage();
    expect(option("Automatic")?.getAttribute("aria-checked")).toBe("true");
    await act(async () => option("Swedish")?.click());
    expect(
      realtimeConversationLanguage(
        settingsModel,
        localStorage.getItem("opengeni:realtime-language"),
        "en-US",
      ),
    ).toBe("sv");

    await openLanguage();
    expect(option("Swedish")?.getAttribute("aria-checked")).toBe("true");
    await act(async () => option("Automatic")?.click());
    expect(localStorage.getItem("opengeni:realtime-language")).toBeNull();
  });

  test("the context voice menu opens from the keyboard too, with no back arrow at its root", async () => {
    await act(async () =>
      root.render(
        <OpenGeniMessagesProvider locale="en-US">
          <TooltipProvider>
            <RealtimeVoiceControl
              modelMenu="context"
              snapshot={idle}
              canStart
              modelAvailable
              selectedModel={settingsModel}
              onStart={async () => undefined}
              onStop={async () => undefined}
              onRetry={async () => undefined}
              onRetryAudibleOutput={async () => undefined}
              onSetInputMuted={() => undefined}
              onSetOutputMuted={() => undefined}
            />
          </TooltipProvider>
        </OpenGeniMessagesProvider>,
      ),
    );
    const button = container.querySelector<HTMLElement>('[data-testid="realtime-primary-action"]')!;
    // No caret beside it; the button itself says it has a menu.
    expect(container.querySelector('[aria-label="Choose voice model and options"]')).toBeNull();
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      button.dispatchEvent(
        new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true }),
      );
    });
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();
    expect(document.body.querySelector('[role="menu"] [aria-label="Back"]')).toBeNull();
  });

  test("keeps the shipped control independent of Vite runtime globals", async () => {
    const source = moduleSource("packages/react/src/realtime/realtime-control.tsx");
    expect(source).not.toContain("import.meta.env");
  });

  test("skips the internal catalog when the parent owns new-session selection", async () => {
    let catalogRequests = 0;
    const client = {
      getWorkspaceRealtimeModelCatalog: async () => {
        catalogRequests += 1;
        return { models: [] };
      },
    } as unknown as OpenGeniClient;
    const selectedModel: RealtimeModelOption = {
      id: "gpt-live-1-boulder-alpha",
      label: "Codex Live",
      provider: "Connected Codex",
      description: "Deep session integration",
      available: true,
      unavailableReason: null,
      recommended: true,
    };

    await act(async () =>
      root.render(
        <NewSessionRealtimeControl
          client={client}
          workspaceId="11111111-1111-4111-8111-111111111111"
          codexConnected={true}
          models={[selectedModel]}
          selectedModel={selectedModel}
          onSelectModel={() => undefined}
          onStart={async () => true}
        />,
      ),
    );
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

    expect(catalogRequests).toBe(0);
  });

  test("admits non-cancelled work states when control and Codex are ready", () => {
    for (const sessionStatus of ["idle", "queued", "running", "requires_action"] as const) {
      expect(
        codexRealtimeAdmissionAllowed(englishText, {
          sessionStatus,
          controlState: "active",
          settlement: null,
          codexConnected: true,
          lifecycleActive: false,
        }),
      ).toBe(true);
    }
    for (const blocked of [
      { sessionStatus: "cancelled" as const },
      { controlState: "paused" as const },
      { settlement: { state: "stopping" as const } },
      { codexConnected: false },
      { lifecycleActive: true },
    ]) {
      expect(
        codexRealtimeAdmissionAllowed(englishText, {
          sessionStatus: "idle",
          controlState: "active",
          settlement: null,
          codexConnected: true,
          lifecycleActive: false,
          ...blocked,
        }),
      ).toBe(false);
    }
  });

  test("catches up a durable active lifecycle that predates the lazy controller load", async () => {
    const started: SessionEvent = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      sessionId: "22222222-2222-4222-8222-222222222222",
      sequence: 10,
      type: "session.realtime.started",
      payload: {
        realtimeId: "33333333-3333-4333-8333-333333333333",
        operationId: "44444444-4444-4444-8444-444444444444",
        model: "gpt-live-1-boulder-alpha",
        version: 1,
        connectionEpoch: 1,
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      occurredAt: "2026-07-29T07:00:00.000Z",
    };
    const client = {
      beginSessionRealtime: async () => {
        throw new Error("must not begin without local owner proof");
      },
    } as unknown as OpenGeniClient;
    const events = [started];

    function Harness() {
      const realtime = useSessionRealtime({
        client,
        workspaceId: started.workspaceId,
        sessionId: started.sessionId,
        sessionStatus: "idle",
        effectiveControl,
        events,
        eventsReady: true,
        codexConnected: true,
      });
      return (
        <output data-status={realtime.snapshot.status} data-can-start={String(realtime.canStart)} />
      );
    }

    const consoleError = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await act(async () => root.render(<Harness />));
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
        if (container.querySelector("output")?.getAttribute("data-status") === "lost_owner") {
          break;
        }
      }
      const output = container.querySelector("output");
      expect(output?.getAttribute("data-status")).toBe("lost_owner");
      expect(output?.getAttribute("data-can-start")).toBe("false");
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  test("re-enables voice when the durable foreign-owner lease is already expired", async () => {
    const started: SessionEvent = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      sessionId: "22222222-2222-4222-8222-222222222222",
      sequence: 10,
      type: "session.realtime.started",
      payload: {
        realtimeId: "33333333-3333-4333-8333-333333333333",
        operationId: "44444444-4444-4444-8444-444444444444",
        model: "gpt-live-1-boulder-alpha",
        version: 1,
        connectionEpoch: 1,
        leaseExpiresAt: "2020-07-29T07:00:30.000Z",
      },
      occurredAt: "2020-07-29T07:00:00.000Z",
    };
    const client = {
      beginSessionRealtime: async () => {
        throw new Error("start was not requested");
      },
    } as unknown as OpenGeniClient;
    const events = [started];

    function Harness() {
      const realtime = useSessionRealtime({
        client,
        workspaceId: started.workspaceId,
        sessionId: started.sessionId,
        sessionStatus: "idle",
        effectiveControl,
        events,
        eventsReady: true,
        codexConnected: true,
      });
      return (
        <output data-status={realtime.snapshot.status} data-can-start={String(realtime.canStart)} />
      );
    }

    await act(async () => root.render(<Harness />));
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
      if (container.querySelector("output")?.getAttribute("data-can-start") === "true") break;
    }
    const output = container.querySelector("output");
    expect(output?.getAttribute("data-status")).toBe("idle");
    expect(output?.getAttribute("data-can-start")).toBe("true");
  });

  test("keeps one controller while exposing the latest host model-context callback", async () => {
    let factoryCalls = 0;
    let capturedContext: (() => string | undefined) | undefined;
    const factory: SessionRealtimeControllerFactory = (options) => {
      factoryCalls += 1;
      capturedContext = options.getModelContext;
      // A host with its own controls has not said that it shows a muted voice.
      expect(options.canShowVoiceQuiet).toBeUndefined();
      return {
        snapshot: () => idle,
        subscribe(listener) {
          listener(idle);
          return () => undefined;
        },
        start: async () => undefined,
        observeLifecycle: async () => undefined,
        heartbeat: async () => undefined,
        flush: async () => undefined,
        ingestProviderEvent: async () => undefined,
        retry: async () => undefined,
        retryAudibleOutput: async () => true,
        setInputMuted: () => undefined,
        setOutputMuted: () => undefined,
        stop: async () => undefined,
        close: () => undefined,
      };
    };
    const client = {} as OpenGeniClient;

    function Harness({ context }: { context: string }) {
      useSessionRealtime({
        client,
        workspaceId: "11111111-1111-4111-8111-111111111111",
        sessionId: "22222222-2222-4222-8222-222222222222",
        sessionStatus: "idle",
        effectiveControl,
        events: [],
        eventsReady: true,
        codexConnected: true,
        getModelContext: () => context,
        controllerFactory: factory,
      });
      return null;
    }

    await act(async () => root.render(<Harness context="first" />));
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (factoryCalls > 0) break;
      await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    }
    expect(factoryCalls).toBe(1);
    expect(capturedContext?.()).toBe("first");

    await act(async () => root.render(<Harness context="second" />));
    expect(factoryCalls).toBe(1);
    expect(capturedContext?.()).toBe("second");
  });

  test("a new call can start right after hanging up, before the server's end arrives", async () => {
    const realtimeId = "33333333-3333-4333-8333-333333333333";
    const started: SessionEvent = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      workspaceId: "11111111-1111-4111-8111-111111111111",
      sessionId: "22222222-2222-4222-8222-222222222222",
      sequence: 10,
      type: "session.realtime.started",
      payload: {
        realtimeId,
        operationId: "44444444-4444-4444-8444-444444444444",
        model: "gpt-live-1-boulder-alpha",
        version: 1,
        connectionEpoch: 1,
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      occurredAt: "2026-07-29T07:00:00.000Z",
    };
    const events = [started];
    const client = {} as OpenGeniClient;
    const factory: SessionRealtimeControllerFactory = () => {
      let current = { ...idle, status: "active" as const, realtimeId } as typeof idle;
      const listeners = new Set<(snapshot: typeof idle) => void>();
      return {
        snapshot: () => current,
        subscribe(listener) {
          listeners.add(listener);
          listener(current);
          return () => listeners.delete(listener);
        },
        start: async () => undefined,
        observeLifecycle: async () => undefined,
        heartbeat: async () => undefined,
        flush: async () => undefined,
        ingestProviderEvent: async () => undefined,
        retry: async () => undefined,
        retryAudibleOutput: async () => true,
        setInputMuted: () => undefined,
        setOutputMuted: () => undefined,
        // Ended for the person at once; the server is never told.
        stop: () => {
          current = idle;
          for (const listener of listeners) listener(current);
          return new Promise<void>(() => undefined);
        },
        close: () => undefined,
      };
    };
    let realtime!: ReturnType<typeof useSessionRealtime>;
    function Harness() {
      realtime = useSessionRealtime({
        client,
        workspaceId: "11111111-1111-4111-8111-111111111111",
        sessionId: "22222222-2222-4222-8222-222222222222",
        sessionStatus: "idle",
        effectiveControl,
        events,
        eventsReady: true,
        codexConnected: true,
        controllerFactory: factory,
      });
      return null;
    }
    await act(async () => root.render(<Harness />));
    for (let attempt = 0; attempt < 20 && realtime.snapshot.status !== "active"; attempt += 1) {
      await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    }
    expect(realtime.lifecycleActive).toBe(true);
    await act(async () => void realtime.stop());
    expect(realtime.lifecycleActive).toBe(false);
    expect(realtime.canStart).toBe(true);
  });

  test("a shared camera shows live in a floating tile whose X stops sharing like the call bar's button", async () => {
    const mediaDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => undefined },
    });
    const fakeTrack = (settings: MediaTrackSettings) =>
      ({
        id: `track-${settings.facingMode ?? "fixed"}`,
        kind: "video",
        getSettings: () => settings,
        stop: () => undefined,
      }) as unknown as MediaStreamTrack;
    const shared: Array<string | null> = [];
    let flips = 0;
    let refuse = false;
    const render = (video: {
      available: boolean;
      source: "camera" | "screen" | null;
      track: MediaStreamTrack | null;
    }) =>
      act(async () =>
        root.render(
          <RealtimeVoiceControl
            snapshot={{ ...idle, status: "active", mode: activeMode, microphone: "active" }}
            canStart={false}
            modelAvailable
            onStart={async () => undefined}
            onStop={async () => undefined}
            onRetry={async () => undefined}
            onRetryAudibleOutput={async () => undefined}
            onSetInputMuted={() => undefined}
            onSetOutputMuted={() => undefined}
            video={video}
            onShareVideo={async (kind) => {
              if (refuse) throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
              shared.push(kind);
            }}
            onFlipCamera={async () => {
              flips += 1;
            }}
          />,
        ),
      );
    try {
      const phoneCamera = fakeTrack({ facingMode: "environment", width: 720, height: 1280 });
      await render({ available: true, source: "camera", track: phoneCamera });
      const tile = document.body.querySelector<HTMLElement>('[data-testid="realtime-video-tile"]');
      expect(tile?.getAttribute("data-realtime-video-tile")).toBe("camera");
      // Portrait camera: a portrait tile, in the top-right corner.
      expect(tile?.getAttribute("data-corner")).toBe("top-right");
      expect(Number.parseFloat(tile!.style.height)).toBeGreaterThan(
        Number.parseFloat(tile!.style.width),
      );
      // A tap on the video does nothing.
      await act(async () => tile!.click());
      expect(shared).toEqual([]);
      await act(async () =>
        document.body
          .querySelector<HTMLButtonElement>('[data-testid="realtime-video-tile-stop"]')!
          .click(),
      );
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-realtime-video="camera"]')!.click(),
      );
      expect(shared).toEqual([null, null]);
      await act(async () =>
        document.body
          .querySelector<HTMLButtonElement>('[data-testid="realtime-video-tile-flip"]')!
          .click(),
      );
      expect(flips).toBe(1);

      // A camera that doesn't say which way it faces (a laptop's) has no switch.
      await render({
        available: true,
        source: "camera",
        track: fakeTrack({ width: 1280, height: 720 }),
      });
      expect(document.body.querySelector('[data-testid="realtime-video-tile-flip"]')).toBeNull();

      // Nothing shared: no tile. A refused camera says so and the call goes on.
      refuse = true;
      await render({ available: true, source: null, track: null });
      expect(document.body.querySelector('[data-testid="realtime-video-tile"]')).toBeNull();
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-realtime-video="camera"]')!.click(),
      );
      expect(container.querySelector('[data-testid="realtime-camera-denied"]')?.textContent).toBe(
        "Camera not allowed. The call continues by voice.",
      );
    } finally {
      if (mediaDevices) Object.defineProperty(navigator, "mediaDevices", mediaDevices);
      else Reflect.deleteProperty(navigator, "mediaDevices");
    }
  });

  test("a recorded call shows a quiet mark, and says plainly when recording is interrupted", async () => {
    const render = (recording: "starting" | "recording" | "interrupted" | null) =>
      act(async () =>
        root.render(
          <RealtimeVoiceControl
            snapshot={{
              ...idle,
              status: "active",
              mode: activeMode,
              microphone: "active",
              recording,
            }}
            canStart={false}
            modelAvailable
            onStart={async () => undefined}
            onStop={async () => undefined}
            onRetry={async () => undefined}
            onRetryAudibleOutput={async () => undefined}
            onSetInputMuted={() => undefined}
            onSetOutputMuted={() => undefined}
          />,
        ),
      );
    const mark = () => container.querySelector<HTMLElement>('[data-testid="realtime-recording"]');
    // Not recorded: nothing.
    await render(null);
    expect(mark()).toBeNull();
    // Starting: the caller's voice is already kept, so it shows as recording.
    await render("starting");
    expect(mark()?.getAttribute("data-recording-state")).toBe("starting");
    expect(mark()?.textContent).toBe("Recording");
    expect(mark()?.querySelector(".sr-only")?.textContent).toBe("Recording");
    // Recording: a small dot, named for screen readers and on hover.
    await render("recording");
    expect(mark()?.getAttribute("data-recording-state")).toBe("recording");
    expect(mark()?.getAttribute("role")).toBe("status");
    expect(mark()?.textContent).toBe("Recording");
    expect(mark()?.querySelector(".sr-only")?.textContent).toBe("Recording");
    expect(mark()?.title).toBe(
      "This call is recorded so the chat's agent can hear or see parts of it.",
    );
    // Interrupted: said in words.
    await render("interrupted");
    expect(mark()?.getAttribute("data-recording-state")).toBe("interrupted");
    expect(mark()?.querySelector(".sr-only")).toBeNull();
    expect(mark()?.textContent).toBe("Recording interrupted");
  });

  test("keeps a connection prepared while visible, refreshes when the conversation moves and releases when hidden", async () => {
    const calls: string[] = [];
    const factory: SessionRealtimeControllerFactory = () => ({
      snapshot: () => idle,
      subscribe(listener) {
        listener(idle);
        return () => undefined;
      },
      prepare: async () => {
        calls.push("prepare");
      },
      refreshPreparation: () => calls.push("refresh"),
      releasePreparation: () => calls.push("release"),
      start: async () => undefined,
      observeLifecycle: async () => undefined,
      heartbeat: async () => undefined,
      flush: async () => undefined,
      ingestProviderEvent: async () => undefined,
      retry: async () => undefined,
      retryAudibleOutput: async () => true,
      setInputMuted: () => undefined,
      setOutputMuted: () => undefined,
      stop: async () => undefined,
      close: () => calls.push("close"),
    });
    // The hook's own delays (release after 30 s hidden, refresh debounce
    // 1.5 s) are captured here and fired by hand; others run as usual.
    const held = new Map<number, { delay: number; run: () => void }>();
    let nextHeld = 1_000_000;
    const realSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      delay?: number,
      ...rest: unknown[]
    ) => {
      if (delay === 30_000 || delay === 1_500) {
        nextHeld += 1;
        held.set(nextHeld, { delay, run });
        return nextHeld;
      }
      return realSetTimeout(run, delay, ...rest);
    }) as typeof setTimeout);
    const realClearTimeout = globalThis.clearTimeout;
    const clearTimeoutSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((id?: number) => {
      if (id !== undefined && held.delete(id)) return;
      realClearTimeout(id);
    }) as typeof clearTimeout);
    const fire = (delay: number) => {
      for (const [id, entry] of held) {
        if (entry.delay !== delay) continue;
        held.delete(id);
        entry.run();
      }
    };
    const userMessage = (sequence: number) =>
      ({
        id: `77777777-7777-4777-8777-${String(sequence).padStart(12, "0")}`,
        workspaceId: "11111111-1111-4111-8111-111111111111",
        sessionId: "22222222-2222-4222-8222-222222222222",
        sequence,
        type: "user.message",
        payload: {},
        occurredAt: "2026-07-29T07:00:05.000Z",
      }) as SessionEvent;
    const client = {} as OpenGeniClient;
    function Harness({ visible, events }: { visible: boolean; events: SessionEvent[] }) {
      useSessionRealtime({
        client,
        workspaceId: "11111111-1111-4111-8111-111111111111",
        sessionId: "22222222-2222-4222-8222-222222222222",
        sessionStatus: "idle",
        effectiveControl,
        events,
        eventsReady: true,
        codexConnected: true,
        instantConnect: true,
        visible,
        controllerFactory: factory,
      });
      return null;
    }
    try {
      const first = [userMessage(3)];
      await act(async () => root.render(<Harness visible events={first} />));
      for (let attempt = 0; attempt < 20 && !calls.includes("prepare"); attempt += 1) {
        await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
      }
      expect(calls).toEqual(["prepare"]);

      // A new message refreshes once, after the debounce.
      await act(async () => root.render(<Harness visible events={[...first, userMessage(4)]} />));
      expect(calls).toEqual(["prepare"]);
      await act(async () => fire(1_500));
      expect(calls).toEqual(["prepare", "refresh"]);

      // Hidden for a moment keeps it; hidden for 30 s releases it.
      const second = [...first, userMessage(4)];
      await act(async () => root.render(<Harness visible={false} events={second} />));
      await act(async () => root.render(<Harness visible events={second} />));
      expect(calls).toEqual(["prepare", "refresh", "prepare"]);
      await act(async () => root.render(<Harness visible={false} events={second} />));
      await act(async () => fire(30_000));
      expect(calls).toEqual(["prepare", "refresh", "prepare", "release"]);
      // Visible again: prepared again.
      await act(async () => root.render(<Harness visible events={second} />));
      expect(calls).toEqual(["prepare", "refresh", "prepare", "release", "prepare"]);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });

  test("adopts a call the host started before the view mounted and flushes on turn outcomes", async () => {
    const calls: string[] = [];
    let current: SessionRealtimeControllerSnapshot = idle;
    const listeners = new Set<(snapshot: SessionRealtimeControllerSnapshot) => void>();
    const factory: SessionRealtimeControllerFactory = (options) => {
      calls.push(`create:${options.model}`);
      return {
        snapshot: () => current,
        subscribe(listener) {
          listeners.add(listener);
          listener(current);
          return () => listeners.delete(listener);
        },
        start: async () => {
          calls.push("start");
          current = { ...idle, status: "starting" };
          for (const listener of listeners) listener(current);
        },
        observeLifecycle: async () => undefined,
        heartbeat: async () => undefined,
        flush: async () => {
          calls.push("flush");
        },
        ingestProviderEvent: async () => undefined,
        retry: async () => undefined,
        retryAudibleOutput: async () => true,
        setInputMuted: () => undefined,
        setOutputMuted: () => undefined,
        stop: async () => {
          calls.push("stop");
        },
        close: () => {
          calls.push("close");
        },
      };
    };
    const client = {
      getWorkspaceRealtimeModelCatalog: undefined,
    } as unknown as OpenGeniClient;
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const sessionId = "66666666-6666-4666-8666-666666666666";
    prestartSessionRealtime({
      client,
      workspaceId,
      sessionId,
      model: "gpt-live-1-boulder-alpha",
      controllerFactory: factory,
    });
    let consumed = 0;
    const turnCompleted = {
      id: "77777777-7777-4777-8777-777777777777",
      workspaceId,
      sessionId,
      sequence: 5,
      type: "turn.completed",
      payload: {},
      occurredAt: "2026-07-29T07:00:05.000Z",
    } as SessionEvent;
    const render = (events: SessionEvent[]) =>
      root.render(
        <SessionRealtimeControl
          client={client}
          workspaceId={workspaceId}
          sessionId={sessionId}
          sessionStatus="idle"
          effectiveControl={effectiveControl}
          events={events}
          eventsReady={true}
          codexConnected={true}
          controllerFactory={factory}
          realtimeAutostartModel="gpt-live-1-boulder-alpha"
          onRealtimeAutostartConsumed={() => {
            consumed += 1;
          }}
        />,
      );

    await act(async () => render([]));
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
      if (consumed > 0) break;
    }
    // One controller, started once by the host; the view's autostart is consumed.
    expect(calls).toEqual(["create:gpt-live-1-boulder-alpha", "start"]);
    expect(consumed).toBe(1);

    await act(async () => render([turnCompleted]));
    await act(async () => render([turnCompleted]));
    expect(calls).toEqual(["create:gpt-live-1-boulder-alpha", "start", "flush"]);

    await act(async () => root.render(<></>));
    expect(calls.at(-1)).toBe("close");
  });

  test("ends an abandoned pre-started call instead of leaving it for a later view", async () => {
    const calls: string[] = [];
    const factory: SessionRealtimeControllerFactory = (options) => {
      calls.push(`create:${options.model}`);
      return {
        snapshot: () => idle,
        subscribe(listener) {
          listener(idle);
          return () => undefined;
        },
        start: async () => {
          calls.push("start");
        },
        observeLifecycle: async () => undefined,
        heartbeat: async () => undefined,
        flush: async () => undefined,
        ingestProviderEvent: async () => undefined,
        retry: async () => undefined,
        retryAudibleOutput: async () => true,
        setInputMuted: () => undefined,
        setOutputMuted: () => undefined,
        stop: async () => {
          calls.push("stop");
        },
        close: () => {
          calls.push("close");
        },
      };
    };
    const input = {
      client: {} as OpenGeniClient,
      workspaceId: "11111111-1111-4111-8111-111111111111",
      sessionId: "88888888-8888-4888-8888-888888888888",
      model: "gpt-live-1-boulder-alpha" as const,
      controllerFactory: factory,
    };
    const abandon = prestartSessionRealtime(input);
    // A retried handoff for the same model keeps the call that is starting.
    const abandonRetry = prestartSessionRealtime(input);
    abandonRetry();
    abandon();
    for (let attempt = 0; attempt < 20 && calls.at(-1) !== "close"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(calls).toEqual(["create:gpt-live-1-boulder-alpha", "start", "stop", "close"]);
  });

  test("renders the compact accessible voice action and switches from start to end", async () => {
    const calls: string[] = [];
    await act(async () => {
      root.render(
        <RealtimeVoiceControl
          snapshot={idle}
          canStart={true}
          modelAvailable={true}
          showDiagnostics={true}
          audioRef={createRef<HTMLAudioElement>()}
          onStart={async () => {
            calls.push("start");
          }}
          onStop={async () => {
            calls.push("stop");
          }}
          onRetry={async () => {
            calls.push("retry");
          }}
          onRetryAudibleOutput={async () => {
            calls.push("audio");
          }}
          onSetInputMuted={(muted) => calls.push(`input:${String(muted)}`)}
          onSetOutputMuted={(muted) => calls.push(`output:${String(muted)}`)}
        />,
      );
    });
    const region = container.querySelector('[role="group"][aria-label="Realtime voice"]');
    const start = container.querySelector<HTMLButtonElement>('button[aria-label="Start voice"]');
    expect(region).not.toBeNull();
    expect(region?.classList.contains("og-realtime-control")).toBe(true);
    expect(region?.getAttribute("data-model-menu")).toBe("split");
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Start voice");
    // Idle primary control is a ghost icon (no border/surface box).
    expect(start?.className).not.toMatch(/(?:^|\s)border(?:\s|$)/);
    expect(start?.className).not.toContain("bg-og-accent");
    expect(start?.className).not.toContain("bg-og-primary");
    expect(start?.className).toContain("text-og-fg-muted");
    const voiceOptions = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Choose voice model and options"]',
    );
    expect(voiceOptions).not.toBeNull();
    // Public default: 44px mobile target, compact 24px desktop split trigger.
    expect(voiceOptions?.classList.contains("w-11")).toBe(true);
    expect(voiceOptions?.classList.contains("sm:w-6")).toBe(true);
    expect(voiceOptions?.classList.contains("hidden")).toBe(false);
    expect(voiceOptions?.classList.contains("inline-flex")).toBe(true);
    expect(voiceOptions?.classList.contains("og-realtime-model-trigger")).toBe(true);
    expect(container.textContent).not.toContain("Realtime diagnostics");
    expect(start?.disabled).toBe(false);
    await act(async () => start?.click());
    expect(calls).toEqual(["start"]);
    expect(container.textContent).not.toContain("opengeni-realtime-owner");

    await act(async () => {
      root.render(
        <RealtimeVoiceControl
          snapshot={{
            ...idle,
            status: "active",
            realtimeId: "redacted-realtime-id",
            mode: activeMode,
          }}
          canStart={false}
          modelAvailable={true}
          showDiagnostics={true}
          audioRef={createRef<HTMLAudioElement>()}
          onStart={async () => {
            calls.push("start");
          }}
          onStop={async () => {
            calls.push("stop");
          }}
          onRetry={async () => {
            calls.push("retry");
          }}
          onRetryAudibleOutput={async () => {
            calls.push("audio");
          }}
          onSetInputMuted={(muted) => calls.push(`input:${String(muted)}`)}
          onSetOutputMuted={(muted) => calls.push(`output:${String(muted)}`)}
        />,
      );
    });
    const stop = container.querySelector<HTMLButtonElement>('button[aria-label="End call"]');
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Listening");
    // Hanging up is red and says so in words, with a phone, never the primary
    // fill and square that the composer's Stop uses.
    expect(stop?.className).toContain("bg-og-danger-fill");
    expect(stop?.className).not.toContain("bg-og-primary");
    expect(stop?.textContent).toBe("End call");
    expect(stop?.querySelector("svg.lucide-phone-off")).not.toBeNull();
    expect(stop?.querySelector("svg.lucide-square")).toBeNull();
    // The call's own controls sit together, apart from the composer's Stop.
    expect(region?.hasAttribute("data-call-open")).toBe(true);
    expect(region?.contains(stop ?? null)).toBe(true);
    const muteCluster = container.querySelector('[data-testid="realtime-mute-controls"]');
    expect(muteCluster).not.toBeNull();
    expect(muteCluster?.className).not.toContain("max-sm:hidden");
    const muteMicrophone = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Mute microphone"]',
    );
    const muteAudio = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Mute voice audio"]',
    );
    expect(muteMicrophone?.getAttribute("aria-pressed")).toBe("false");
    expect(muteAudio?.getAttribute("aria-pressed")).toBe("false");
    await act(async () => {
      muteMicrophone?.click();
      muteAudio?.click();
    });
    expect(stop?.disabled).toBe(false);
    await act(async () => stop?.click());
    expect(calls).toEqual(["start", "input:true", "output:true", "stop"]);
  });

  test("the call glow leaves the composer once the call ends", async () => {
    const control = (snapshot: SessionRealtimeControllerSnapshot) => (
      <RealtimeVoiceControl
        snapshot={snapshot}
        canStart={true}
        modelAvailable={true}
        audioRef={createRef<HTMLAudioElement>()}
        onStart={async () => {}}
        onStop={async () => {}}
        onRetry={async () => {}}
        onRetryAudibleOutput={async () => {}}
        onSetInputMuted={() => {}}
        onSetOutputMuted={() => {}}
      />
    );
    await act(async () => {
      root.render(control({ ...idle, status: "active", realtimeId: "call", mode: activeMode }));
    });
    expect(container.querySelector(".shadow-og-glow")).not.toBeNull();
    await act(async () => root.render(control(idle)));
    // The pulse repeats forever; its fade-out must not, or the glow stays.
    const deadline = Date.now() + 2_000;
    while (container.querySelector(".shadow-og-glow") && Date.now() < deadline) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    }
    expect(container.querySelector(".shadow-og-glow")).toBeNull();
  });

  test("a live call that is silent on one side says so next to the control", async () => {
    const render = async (kind: "no_input_audio" | "output_silent" | null, inputMuted = false) =>
      await act(async () => {
        root.render(
          <RealtimeVoiceControl
            snapshot={{
              ...idle,
              status: "active",
              realtimeId: "redacted-realtime-id",
              mode: activeMode,
              inputMuted,
              diagnostic: kind
                ? { kind, message: kind, recoverable: true, connectionGeneration: 1, attempt: 0 }
                : null,
            }}
            canStart={false}
            modelAvailable={true}
            audioRef={createRef<HTMLAudioElement>()}
            onStart={async () => undefined}
            onStop={async () => undefined}
            onRetry={async () => undefined}
            onRetryAudibleOutput={async () => undefined}
            onSetInputMuted={() => undefined}
            onSetOutputMuted={() => undefined}
          />,
        );
      });
    const note = () => container.querySelector('[data-testid="realtime-audio-flow-issue"]');
    const notice = () =>
      container.querySelector("[data-call-open]")?.getAttribute("data-live-notice");
    await render(null);
    expect(note()).toBeNull();
    expect(notice()).toBeNull();
    await render("no_input_audio");
    expect(note()?.textContent).toBe("No sound from your microphone");
    expect(notice()).toBe("sound");
    expect(
      container
        .querySelector('[data-testid="realtime-primary-action"]')
        ?.getAttribute("aria-label"),
    ).toBe("End call");
    await render("no_input_audio", true);
    expect(note()).toBeNull();
    await render("output_silent");
    expect(note()?.textContent).toBe("Reply not played");
  });

  test("a voice muted by a spoken stop says so, with a button that opens it", async () => {
    const calls: string[] = [];
    const render = async (patch: Partial<typeof idle>) =>
      await act(async () => {
        root.render(
          <RealtimeVoiceControl
            snapshot={{
              ...idle,
              status: "active",
              realtimeId: "redacted-realtime-id",
              mode: activeMode,
              ...patch,
            }}
            canStart={false}
            modelAvailable={true}
            onStart={async () => undefined}
            onStop={async () => undefined}
            onRetry={async () => undefined}
            onRetryAudibleOutput={async () => undefined}
            onSetInputMuted={() => undefined}
            onSetOutputMuted={() => undefined}
            onHearVoiceAgain={() => calls.push("hear")}
          />,
        );
      });
    const line = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="realtime-voice-quiet"]');
    const announced = () => container.querySelector('[role="status"][aria-live]')?.textContent;
    const muteVoice = () => container.querySelector('[aria-label="Mute voice audio"]');
    const attachedMenu = () => container.querySelector("[data-attached-voice-menu]");
    await render({});
    expect(line()).toBeNull();
    expect(muteVoice()).not.toBeNull();
    expect(attachedMenu()).not.toBeNull();
    await render({ voiceQuiet: true });
    // The line has the row's room: a cut "Turn on" would leave silence with no way out.
    expect(muteVoice()).toBeNull();
    expect(attachedMenu()).toBeNull();
    expect(line()?.innerHTML).not.toContain("line-clamp");
    expect(line()?.lastElementChild?.textContent).toBe("Turn on");
    expect(line()?.textContent).toBe("Voice muted, as you asked Turn on");
    expect(announced()).toContain("Voice muted, as you asked");
    expect(container.querySelector("[data-call-open]")?.getAttribute("data-live-notice")).toBe(
      "quiet",
    );
    await act(async () => line()?.click());
    expect(calls).toEqual(["hear"]);
    // Whatever else is wrong with the sound, the silence is explained and can be undone.
    await render({
      voiceQuiet: true,
      audibleOutput: "blocked",
      diagnostic: {
        kind: "output_silent",
        message: "silent",
        recoverable: true,
        connectionGeneration: 1,
        attempt: 0,
      },
    });
    expect(line()).not.toBeNull();
    expect(container.querySelector('[data-testid="realtime-audio-blocked"]')).toBeNull();
    // A lost connection hears nothing they say, which matters more.
    await render({ voiceQuiet: true, status: "recovering" });
    expect(line()).toBeNull();
    expect(announced()).not.toContain("Voice muted");
    await render({ voiceQuiet: true });
    expect(line()).not.toBeNull();
    await render({ voiceQuiet: false });
    expect(line()).toBeNull();
  });

  test("notifies the host when voice becomes active so dictate can soft-hide", async () => {
    const activeUpdates: boolean[] = [];
    let current = {
      ...idle,
      status: "active" as const,
      realtimeId: activeMode.id,
      mode: activeMode,
    };
    const listeners = new Set<(snapshot: typeof current) => void>();
    const factory: SessionRealtimeControllerFactory = (options) => {
      // The stock control has the line and the button.
      expect(options.canShowVoiceQuiet).toBe(true);
      const controller: SessionRealtimeController = {
        snapshot: () => current,
        subscribe(listener) {
          listeners.add(listener);
          listener(current);
          return () => listeners.delete(listener);
        },
        start: async () => undefined,
        observeLifecycle: async () => undefined,
        heartbeat: async () => undefined,
        flush: async () => undefined,
        ingestProviderEvent: async () => undefined,
        retry: async () => undefined,
        retryAudibleOutput: async () => true,
        setInputMuted(muted) {
          current = { ...current, inputMuted: muted };
          for (const listener of listeners) listener(current);
        },
        setOutputMuted(muted) {
          current = { ...current, outputMuted: muted };
          for (const listener of listeners) listener(current);
        },
        stop: async () => undefined,
        close() {
          listeners.clear();
        },
      };
      return controller;
    };

    await act(async () => {
      root.render(
        <SessionRealtimeControl
          client={
            {
              getWorkspaceRealtimeModelCatalog: undefined,
            } as unknown as OpenGeniClient
          }
          workspaceId="11111111-1111-4111-8111-111111111111"
          sessionId="22222222-2222-4222-8222-222222222222"
          sessionStatus="idle"
          effectiveControl={effectiveControl}
          events={[]}
          eventsReady={true}
          codexConnected={true}
          controllerFactory={factory}
          modelMenu="split-desktop"
          onVoiceActiveChange={(active) => {
            activeUpdates.push(active);
          }}
        />,
      );
    });
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
      if (activeUpdates.includes(true)) break;
    }
    expect(activeUpdates.includes(true)).toBe(true);
    expect(container.querySelector('[role="group"]')?.getAttribute("data-model-menu")).toBe(
      "split-desktop",
    );
    expect(container.querySelector('[data-testid="realtime-mute-controls"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="realtime-mute-controls"]')?.className,
    ).not.toContain("max-sm:hidden");
  });

  test.each(["split", "settings-only", "context", "none"] as const)(
    "a call a busy service makes wait says why, once, and its button cancels it (%s)",
    async (modelMenu) => {
      const pressed: string[] = [];
      const render = (snapshot: SessionRealtimeControllerSnapshot) =>
        act(async () =>
          root.render(
            <TooltipProvider>
              <RealtimeVoiceControl
                modelMenu={modelMenu}
                snapshot={snapshot}
                canStart={false}
                modelAvailable
                selectedModel={settingsModel}
                models={[settingsModel]}
                onStart={async () => void pressed.push("start")}
                onStop={async () => void pressed.push("stop")}
                onRetry={async () => void pressed.push("retry")}
                onRetryAudibleOutput={async () => undefined}
                onSetInputMuted={() => undefined}
                onSetOutputMuted={() => undefined}
              />
            </TooltipProvider>,
          ),
        );
      const busy = (
        reconnectAttempt: number,
        reconnecting: boolean,
        retryAt: number | null = null,
      ) => ({
        ...idle,
        status: "recovering" as const,
        realtimeId: activeMode.id,
        mode: activeMode,
        microphone: "active" as const,
        reconnectAttempt,
        error: "Hosted voice connection was rejected",
        failureCode: "rate_limited" as const,
        busyRetry: { reconnecting, retryAt },
        diagnostic: {
          kind: "negotiation_failure" as const,
          message: "Hosted voice connection was rejected",
          recoverable: true,
          connectionGeneration: 1,
          attempt: reconnectAttempt,
        },
      });
      const button = () =>
        container.querySelector<HTMLButtonElement>('[data-testid="realtime-primary-action"]')!;
      const reason = () =>
        container
          .querySelector('[data-testid="realtime-busy"]')
          ?.textContent?.replaceAll("\u00a0", " ");

      await render(busy(1, false));
      expect(reason()).toBe("Voice calls are busy. Trying again…");
      expect(button().getAttribute("aria-label")).toBe("Cancel call");
      // The button says only "Cancel", which a narrow row has room for.
      expect(button().querySelector(".og-realtime-end-label")?.textContent).toBe("Cancel");
      expect(container.querySelector("[data-long-end-label]")).toBeNull();
      const region = container.querySelector('[role="status"]')!;
      expect(region.textContent).toBe("Voice calls are busy. Trying again…");
      expect(container.querySelector('[role="alert"]')).toBeNull();
      const read: string[] = [];
      const observer = new MutationObserver(() => read.push(region.textContent ?? ""));
      observer.observe(region, { childList: true, characterData: true, subtree: true });
      await render(busy(2, false));
      // The time left shows, but changing it isn't read out.
      await render(busy(3, false, Date.now() + 58_000));
      expect(reason()).toBe("Voice calls are busy. Trying again in about 60 s");
      await render(busy(4, false, Date.now() + 5_050));
      expect(reason()).toBe("Voice calls are busy. Trying again in about 10 s");
      await act(async () => await new Promise((resolve) => setTimeout(resolve, 120)));
      expect(reason()).toBe("Voice calls are busy. Trying again in about 5 s");
      await render(busy(4, false, Date.now() - 1));
      expect(reason()).toBe("Voice calls are busy. Trying again…");
      expect(read).toEqual([]);
      observer.disconnect();
      expect(document.body.textContent).not.toContain("rejected");

      await act(async () => button().click());
      expect(pressed).toEqual(["stop"]);

      await render(busy(1, true));
      expect(reason()).toBe("Voice calls are busy. Reconnecting…");
      await render(busy(1, true, Date.now() + 29_000));
      expect(reason()).toBe("Voice calls are busy. Reconnecting in about 30 s");
      expect(button().getAttribute("aria-label")).toBe("End call");

      await render({ ...idle, status: "error", error: "x", failureCode: "rate_limited" });
      expect(reason()).toBeUndefined();
      expect(container.textContent).toContain(
        "Voice calls are busy right now. Try again in a minute.",
      );
    },
  );

  test("a call that is reconnecting says so in words after a moment, and stops when it is back", async () => {
    const render = async (snapshot: SessionRealtimeControllerSnapshot) =>
      await act(async () =>
        root.render(
          <TooltipProvider>
            <RealtimeVoiceControl
              snapshot={snapshot}
              canStart
              modelAvailable
              selectedModel={settingsModel}
              models={[settingsModel]}
              onStart={async () => undefined}
              onStop={async () => undefined}
              onRetry={async () => undefined}
              onRetryAudibleOutput={async () => undefined}
              onSetInputMuted={() => undefined}
              onSetOutputMuted={() => undefined}
            />
          </TooltipProvider>,
        ),
      );
    const wait = async (ms: number) =>
      await act(async () => await new Promise((resolve) => setTimeout(resolve, ms)));
    const text = () =>
      container.querySelector('[data-testid="realtime-reconnecting"]')?.textContent;
    const live = { ...idle, realtimeId: activeMode.id, mode: activeMode };
    await render({ ...live, status: "active" });
    expect(text()).toBeUndefined();
    await render({ ...live, status: "recovering" });
    await wait(500);
    expect(text()).toBeUndefined();
    await render({ ...live, status: "recovering", reconnectAttempt: 1 });
    await wait(1_700);
    expect(text()).toBe("Reconnecting…");
    // What the stylesheet needs to make room for it in a narrow composer.
    expect(
      container.querySelector('[data-live-notice="reconnecting"] .og-realtime-mutes'),
    ).not.toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toContain("Reconnecting…");
    await render({ ...live, status: "active" });
    expect(text()).toBeUndefined();
    // The next drop waits its moment again.
    await render({ ...live, status: "recovering" });
    expect(text()).toBeUndefined();
  });

  test.each(["split", "context", "settings-only", "none"] as const)(
    "while a call reconnects its button hangs up, and trying again is in the menu (%s)",
    async (modelMenu) => {
      const pressed: string[] = [];
      const render = async (microphone: SessionRealtimeControllerSnapshot["microphone"]) =>
        await act(async () =>
          root.render(
            <TooltipProvider>
              <RealtimeVoiceControl
                modelMenu={modelMenu}
                snapshot={{
                  ...idle,
                  status: "recovering",
                  realtimeId: activeMode.id,
                  mode: activeMode,
                  microphone,
                  reconnectAttempt: 1,
                  diagnostic: {
                    kind: "reconnect",
                    message: "The connection was lost",
                    recoverable: true,
                    connectionGeneration: 1,
                    attempt: 1,
                  },
                }}
                canStart
                modelAvailable
                selectedModel={settingsModel}
                models={[settingsModel]}
                onStart={async () => void pressed.push("start")}
                onStop={async () => void pressed.push("stop")}
                onRetry={async () => void pressed.push("retry")}
                onRetryAudibleOutput={async () => undefined}
                onSetInputMuted={() => undefined}
                onSetOutputMuted={() => undefined}
              />
            </TooltipProvider>,
          ),
        );
      const button = () =>
        container.querySelector<HTMLButtonElement>('[data-testid="realtime-primary-action"]')!;

      // `track_ended`: the call looks for another microphone by itself.
      for (const microphone of ["active", "acquiring", "track_ended"] as const) {
        await render(microphone);
        expect(button().getAttribute("aria-label")).toBe("End call");
        expect(button().hasAttribute("data-ends-call")).toBe(true);
        // A phone, not a spinner: it must look like what it does.
        expect(button().querySelector(".lucide-phone-off")).not.toBeNull();
        expect(button().querySelector(".animate-og-spin")).toBeNull();
        await act(async () => button().click());
        expect(pressed.splice(0)).toEqual(["stop"]);
      }

      // The call waits until the person allows or plugs in a microphone.
      for (const microphone of [
        "permission_denied",
        "device_not_found",
        "device_unavailable",
        "acquisition_failed",
      ] as const) {
        await render(microphone);
        expect(button().getAttribute("aria-label")).toBe("Retry voice connection");
        expect(button().hasAttribute("data-ends-call")).toBe(false);
        await act(async () => button().click());
        expect(pressed.splice(0)).toEqual(["retry"]);
      }

      if (modelMenu === "none") return;
      await render("active");
      await act(async () => {
        if (modelMenu === "context")
          button().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
        else
          container
            .querySelector('[aria-haspopup="menu"]')!
            .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      });
      const item = (label: string) =>
        [...document.body.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-item"]')].find(
          (node) => node.textContent === label,
        );
      expect(item("End call")).toBeDefined();
      await act(async () => item("Retry connection")!.click());
      expect(pressed).toEqual(["retry"]);
    },
  );

  test("a call counts as on (the host hides Stop) only while live or reconnecting", async () => {
    const live = { ...idle, realtimeId: activeMode.id, mode: activeMode };
    expect(realtimeCallLive(idle)).toBe(false);
    expect(realtimeCallLive({ ...idle, status: "starting" })).toBe(false);
    expect(realtimeCallLive({ ...live, status: "active" })).toBe(true);
    expect(realtimeCallLive({ ...live, status: "recovering" })).toBe(true);
    // Waiting for a busy service: a dropped call is still on, a first one never was.
    const waiting = { ...live, status: "recovering" as const };
    expect(realtimeCallLive({ ...waiting, busyRetry: { reconnecting: true, retryAt: null } })).toBe(
      true,
    );
    expect(
      realtimeCallLive({ ...waiting, busyRetry: { reconnecting: false, retryAt: null } }),
    ).toBe(false);
    expect(realtimeCallLive({ ...live, status: "stopping" })).toBe(false);
    expect(realtimeCallLive({ ...live, status: "lost_owner" })).toBe(false);
    expect(realtimeCallLive({ ...idle, status: "error" })).toBe(false);

    const updates: boolean[] = [];
    let current: SessionRealtimeControllerSnapshot = { ...live, status: "active" };
    const listeners = new Set<(snapshot: SessionRealtimeControllerSnapshot) => void>();
    const emit = async (next: SessionRealtimeControllerSnapshot) => {
      current = next;
      await act(async () => {
        for (const listener of listeners) listener(current);
      });
    };
    const factory: SessionRealtimeControllerFactory = () => ({
      snapshot: () => current,
      subscribe(listener) {
        listeners.add(listener);
        listener(current);
        return () => listeners.delete(listener);
      },
      start: async () => undefined,
      observeLifecycle: async () => undefined,
      heartbeat: async () => undefined,
      flush: async () => undefined,
      ingestProviderEvent: async () => undefined,
      retry: async () => undefined,
      retryAudibleOutput: async () => true,
      setInputMuted: () => undefined,
      setOutputMuted: () => undefined,
      stop: async () => undefined,
      close() {
        listeners.clear();
      },
    });
    await act(async () => {
      root.render(
        <SessionRealtimeControl
          client={{ getWorkspaceRealtimeModelCatalog: undefined } as unknown as OpenGeniClient}
          workspaceId="11111111-1111-4111-8111-111111111111"
          sessionId="22222222-2222-4222-8222-222222222222"
          sessionStatus="running"
          effectiveControl={effectiveControl}
          events={[]}
          eventsReady={true}
          codexConnected={true}
          controllerFactory={factory}
          onCallLiveChange={(next) => {
            updates.push(next);
          }}
        />,
      );
    });
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
      if (updates.includes(true)) break;
    }
    expect(updates.at(-1)).toBe(true);
    // A dropped connection keeps the call on.
    await emit({ ...live, status: "recovering" });
    expect(updates.at(-1)).toBe(true);
    // It fails: the host shows Stop again.
    await emit({ ...idle, status: "error", error: "Voice failed" });
    expect(updates.at(-1)).toBe(false);
    // A new call, then hanging up: on, then off.
    await emit({ ...live, status: "active" });
    expect(updates.at(-1)).toBe(true);
    await emit({ ...live, status: "stopping" });
    expect(updates.at(-1)).toBe(false);
    await emit(idle);
    expect(updates.at(-1)).toBe(false);
  });

  test("uses the shared provider-to-model drill-down with recognizable provider marks", async () => {
    const models: RealtimeModelOption[] = [
      {
        id: "opengeni-gateway/openai/gpt-realtime-2.1",
        label: "GPT Realtime 2.1",
        provider: "OpenGeni",
        description: "Best overall voice intelligence",
        available: true,
        unavailableReason: null,
        recommended: true,
      },
      {
        id: "gpt-live-1-boulder-alpha",
        label: "Codex Live",
        provider: "Connected Codex",
        description: "Deep session integration",
        available: true,
        unavailableReason: null,
        recommended: false,
      },
      {
        id: "workspace-gateway/openai/gpt-realtime-mini",
        label: "GPT Realtime Mini",
        provider: "Your Gateway",
        description: "Faster, lighter live voice",
        available: true,
        unavailableReason: null,
        recommended: false,
      },
      {
        id: "workspace-elevenlabs/eleven_realtime_v1_max",
        label: "Eleven Realtime v1 max",
        provider: "Your ElevenLabs",
        description: "Reasons before replying",
        available: true,
        unavailableReason: null,
        recommended: false,
      },
    ];

    function Harness() {
      const [provider, setProvider] = useState<RealtimeModelOption["provider"] | null>(null);
      return (
        <RealtimeModelPickerMenu
          models={models}
          selectedModel={models[1]!}
          provider={provider}
          direction={provider ? 1 : -1}
          disabled={false}
          onProviderChange={(next) => setProvider(next)}
          onSelect={() => undefined}
        />
      );
    }

    await act(async () => root.render(<Harness />));
    expect(
      container.querySelector('[data-testid="billing-class-icon-opengeni_credits"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="billing-class-icon-codex_subscription"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="billing-class-icon-byok"]')).not.toBeNull();
    expect(container.textContent).not.toContain("GPT Realtime 2.1");
    // Each provider has its own row id, even when two share a billing class.
    expect(
      [...container.querySelectorAll<HTMLElement>('[data-testid^="realtime-model-provider-"]')].map(
        (row) => row.dataset.testid,
      ),
    ).toEqual([
      "realtime-model-provider-opengeni",
      "realtime-model-provider-codex",
      "realtime-model-provider-gateway",
      "realtime-model-provider-elevenlabs",
    ]);

    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="realtime-model-provider-opengeni"]')
        ?.click(),
    );
    expect(container.textContent).toContain("GPT Realtime 2.1");
    expect(container.textContent).not.toContain("Codex Live");

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="model-picker-back"]')?.click(),
    );
    expect(container.textContent).toContain("Connected Codex");
    expect(container.textContent).not.toContain("GPT Realtime 2.1");
  });

  test("the voice model picker marks a model EU-only switched off and won't pick it", async () => {
    const models: RealtimeModelOption[] = [
      {
        id: "opengeni-gateway/openai/gpt-realtime-2.1",
        label: "GPT Realtime 2.1",
        provider: "OpenGeni",
        description: "Best overall voice intelligence",
        available: false,
        unavailableReason: "Off here",
        unavailableCode: "region_restricted",
        recommended: true,
      },
    ];
    const picked: string[] = [];
    await act(async () =>
      root.render(
        <RealtimeModelPickerMenu
          models={models}
          selectedModel={models[0]!}
          provider="OpenGeni"
          direction={1}
          disabled={false}
          onProviderChange={() => undefined}
          onSelect={(id) => void picked.push(id)}
        />,
      ),
    );
    expect(container.textContent).toContain("GPT Realtime 2.1");
    expect(container.textContent).toContain("Not supported in EU");
    expect(container.textContent).not.toContain("Off here");
    const row = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.includes("GPT Realtime 2.1"),
    );
    expect(row?.disabled).toBe(true);
    await act(async () => row?.click());
    expect(picked).toEqual([]);
  });

  test("sets the conversation language for models that need one, defaulting to the app language", async () => {
    localStorage.removeItem("opengeni:realtime-language");
    const eleven: RealtimeModelOption = {
      id: "workspace-elevenlabs/eleven_realtime_v1_max",
      label: "Eleven Realtime v1 max",
      provider: "Your ElevenLabs",
      description: "Reasons before replying; best at handing off work",
      available: true,
      unavailableReason: null,
      recommended: false,
      languages: ["en", "no", "sv"],
    };
    const gateway: RealtimeModelOption = {
      id: "workspace-gateway/openai/gpt-realtime-mini",
      label: "GPT Realtime Mini",
      provider: "Your Gateway",
      description: "Faster, lighter live voice",
      available: true,
      unavailableReason: null,
      recommended: false,
    };
    // Models that detect the spoken language themselves are sent none.
    expect(realtimeConversationLanguage(gateway, "sv", "nb-NO")).toBeUndefined();
    expect(realtimeConversationLanguage(eleven, null, "nb-NO")).toBe("nb-NO");
    expect(realtimeConversationLanguage(eleven, "sv", "nb-NO")).toBe("sv");

    function Harness(props: { provider: RealtimeModelOption["provider"] }) {
      return (
        <OpenGeniMessagesProvider locale="nb-NO">
          <RealtimeModelPickerMenu
            models={[eleven, gateway]}
            selectedModel={props.provider === eleven.provider ? eleven : gateway}
            provider={props.provider}
            direction={1}
            disabled={false}
            onProviderChange={() => undefined}
            onSelect={() => undefined}
          />
        </OpenGeniMessagesProvider>
      );
    }
    const languageRow = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="realtime-language-row"]');

    await act(async () => root.render(<Harness provider="Your Gateway" />));
    expect(languageRow()).toBeNull();

    await act(async () => root.render(<Harness provider="Your ElevenLabs" />));
    expect(languageRow()?.textContent).toContain("Automatic");
    await act(async () => languageRow()?.click());
    expect(
      container.querySelector('[data-testid="realtime-language-choice-automatic"]')?.textContent,
    ).toContain("norsk bokmål");
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="realtime-language-choice-sv"]')
        ?.click(),
    );
    expect(localStorage.getItem("opengeni:realtime-language")).toBe("sv");

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="model-picker-back"]')?.click(),
    );
    expect(languageRow()?.textContent).toContain("svensk");

    await act(async () => languageRow()?.click());
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="realtime-language-choice-automatic"]')
        ?.click(),
    );
    expect(localStorage.getItem("opengeni:realtime-language")).toBeNull();

    // Without a pick of their own, people talk in the workspace's language.
    const elevenWithWorkspaceLanguage = {
      ...eleven,
      workspaceVoiceSettings: { language: "no" },
    };
    await act(async () =>
      root.render(
        <OpenGeniMessagesProvider locale="en-US">
          <RealtimeModelPickerMenu
            models={[elevenWithWorkspaceLanguage, gateway]}
            selectedModel={elevenWithWorkspaceLanguage}
            provider="Your ElevenLabs"
            direction={1}
            disabled={false}
            onProviderChange={() => undefined}
            onSelect={() => undefined}
          />
        </OpenGeniMessagesProvider>,
      ),
    );
    expect(languageRow()?.textContent).toContain("Automatic · Norwegian");
    await act(async () => languageRow()?.click());
    expect(
      container.querySelector('[data-testid="realtime-language-choice-automatic"]')?.textContent,
    ).toContain("Set for this workspace, Norwegian");
  });

  test("sends the host's voice settings with the language the person picked on top", async () => {
    localStorage.removeItem("opengeni:realtime-language");
    const client = {
      getWorkspaceRealtimeModelCatalog: async () => ({
        models: [
          {
            id: "workspace-elevenlabs/eleven_realtime_v1_max",
            label: "Eleven Realtime v1 max",
            provider: "Your ElevenLabs",
            description: "Reasons before replying; best at handing off work",
            available: true,
            unavailableReason: null,
            recommended: true,
            languages: ["en", "no", "sv"],
            customVoice: true,
          },
          {
            id: "workspace-gateway/openai/gpt-realtime-mini",
            label: "GPT Realtime Mini",
            provider: "Your Gateway",
            description: "Faster, lighter live voice",
            available: true,
            unavailableReason: null,
            recommended: false,
          },
        ],
      }),
    } as unknown as OpenGeniClient;
    const hostSettings = { voice: "library-voice-id", language: "no" };
    let selection: ReturnType<typeof useRealtimeModelSelection> | null = null;
    let setLanguage: ((language: string | null) => void) | null = null;
    function Harness() {
      setLanguage = useRealtimeLanguagePreference().setLanguage;
      selection = useRealtimeModelSelection({
        client,
        workspaceId: "11111111-1111-4111-8111-111111111112",
        codexConnected: false,
      });
      return <output>{selection.models.length}</output>;
    }
    await act(async () =>
      root.render(
        <OpenGeniMessagesProvider locale="nb-NO">
          <Harness />
        </OpenGeniMessagesProvider>,
      ),
    );
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
      if (container.textContent === "2") break;
    }
    const eleven = "workspace-elevenlabs/eleven_realtime_v1_max" as const;
    const gateway = "workspace-gateway/openai/gpt-realtime-mini" as const;
    // The person's own language is the fallback under the host's and workspace's.
    expect(selection!.languageFor(eleven)).toBe("nb-NO");
    expect(selection!.languageFor(gateway)).toBeUndefined();
    expect(selection!.voiceSettingsFor(eleven, hostSettings)).toEqual(hostSettings);

    // The language the person picks in the voice menu wins over the host's.
    await act(async () => setLanguage!("sv"));
    expect(selection!.voiceSettingsFor(eleven, hostSettings)).toEqual({
      voice: "library-voice-id",
      language: "sv",
    });
    expect(selection!.languageFor(eleven)).toBe("nb-NO");
    // A model that detects the language itself keeps the host's settings as they are.
    expect(selection!.voiceSettingsFor(gateway, hostSettings)).toEqual(hostSettings);
    await act(async () => setLanguage!(null));
  });

  test("loads and selects a connected SuperGrok realtime model", async () => {
    const client = {
      getWorkspaceRealtimeModelCatalog: async () => ({
        models: [
          {
            id: "gpt-live-1-boulder-alpha",
            label: "Codex Live",
            provider: "Connected Codex",
            description: "Deep session integration",
            available: true,
            unavailableReason: null,
            recommended: false,
          },
          {
            id: "supergrok/grok-voice-think-fast-2.0",
            label: "Grok Voice",
            provider: "Connected SuperGrok",
            description: "Fast native Grok speech-to-speech",
            available: true,
            unavailableReason: null,
            recommended: true,
          },
        ],
      }),
    } as unknown as OpenGeniClient;

    function Harness() {
      const selection = useRealtimeModelSelection({
        client,
        workspaceId: "11111111-1111-4111-8111-111111111111",
        codexConnected: true,
      });
      return (
        <div>
          <output data-testid="selected-realtime-model">{selection.selectedModel.id}</output>
          {selection.models.map((model) => (
            <button key={model.id} type="button" onClick={() => selection.selectModel(model.id)}>
              {model.provider}: {model.label}
            </button>
          ))}
        </div>
      );
    }

    await act(async () => root.render(<Harness />));
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
      if (container.textContent?.includes("Connected SuperGrok")) break;
    }

    const grok = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Connected SuperGrok"),
    );
    expect(grok).not.toBeUndefined();
    await act(async () => grok?.click());
    expect(container.querySelector('[data-testid="selected-realtime-model"]')?.textContent).toBe(
      "supergrok/grok-voice-think-fast-2.0",
    );
    expect(
      localStorage.getItem("opengeni:realtime-model:11111111-1111-4111-8111-111111111111"),
    ).toBe("supergrok/grok-voice-think-fast-2.0");
  });

  test("defaults to the first available voice model, else the one the user can act on, never an unrelated Connect Codex", async () => {
    const codex = {
      id: "gpt-live-1-boulder-alpha" as const,
      label: "Codex Live",
      provider: "Connected Codex" as const,
      description: "Deep session integration",
      available: false,
      unavailableReason: "Connect Codex to use this voice model",
      recommended: false,
    };
    const gptLive = (available: boolean) => ({
      id: "opengeni-azure/gpt-live-1" as const,
      label: "GPT Live 1",
      provider: "OpenGeni" as const,
      description: "Realtime voice with session delegation",
      available,
      unavailableReason: available
        ? null
        : "Promotional credits don't cover live voice. Add credits to use it.",
      unavailableCode: available ? null : "insufficient_credits",
      recommended: true,
    });
    const cases = [
      {
        workspaceId: "88888888-8888-4888-8888-888888888881",
        models: [codex, gptLive(true)],
      },
      {
        workspaceId: "88888888-8888-4888-8888-888888888882",
        models: [codex, gptLive(false)],
      },
    ];
    for (const { workspaceId, models } of cases) {
      const client = {
        getWorkspaceRealtimeModelCatalog: async () => ({ models }),
      } as unknown as OpenGeniClient;
      function Selection() {
        const selection = useRealtimeModelSelection({
          client,
          workspaceId,
          codexConnected: false,
        });
        return (
          <output>
            {selection.selectedModel.id}|{String(selection.selectedModel.available)}|
            {selection.models.length}
          </output>
        );
      }
      await act(async () => root.render(<Selection key={workspaceId} />));
      await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
      const [id, available, count] = (container.querySelector("output")?.textContent ?? "").split(
        "|",
      );
      expect(id).toBe("opengeni-azure/gpt-live-1");
      expect(available).toBe(String(models[1]!.available));
      // Unavailable models stay listed with their reason.
      expect(count).toBe("2");
    }
  });

  test("starts with the workspace's or organization's default voice model until the person picks one", async () => {
    const model = (
      id:
        | "gpt-live-1-boulder-alpha"
        | "workspace-elevenlabs/eleven_realtime_v1_max"
        | "workspace-elevenlabs/eleven_realtime_v1_mini",
      flags: {
        available?: boolean;
        workspaceDefault?: boolean;
        organizationDefault?: boolean;
      } = {},
    ) => ({
      id,
      label: id,
      provider: id.startsWith("workspace-elevenlabs") ? "Your ElevenLabs" : "Connected Codex",
      description: "Voice",
      available: flags.available ?? true,
      unavailableReason: flags.available === false ? "Not available" : null,
      recommended: false,
      ...(flags.workspaceDefault ? { workspaceDefault: true } : {}),
      ...(flags.organizationDefault ? { organizationDefault: true } : {}),
    });
    const codex = "gpt-live-1-boulder-alpha";
    const max = "workspace-elevenlabs/eleven_realtime_v1_max";
    const mini = "workspace-elevenlabs/eleven_realtime_v1_mini";
    const cases = [
      // No default: Codex Live stays the automatic choice.
      { expected: codex, models: [model(codex), model(max)] },
      // The organization's choice wins over the automatic Codex Live.
      {
        expected: max,
        models: [model(codex), model(max, { organizationDefault: true })],
      },
      // The workspace's choice wins over the organization's.
      {
        expected: mini,
        models: [
          model(codex),
          model(max, { organizationDefault: true }),
          model(mini, { workspaceDefault: true }),
        ],
      },
      // A default the person can't use falls back to the automatic choice.
      {
        expected: codex,
        models: [model(codex), model(max, { organizationDefault: true, available: false })],
      },
      // The person's own earlier pick wins over every default.
      {
        expected: codex,
        picked: codex,
        models: [model(codex), model(max, { organizationDefault: true })],
      },
      // A pick the person can't use here doesn't: the workspace's choice starts.
      {
        expected: mini,
        picked: max,
        models: [
          model(codex),
          model(max, { available: false }),
          model(mini, { workspaceDefault: true }),
        ],
      },
    ];
    for (const [index, { expected, models, picked }] of cases.entries()) {
      const workspaceId = `77777777-7777-4777-8777-77777777777${index}`;
      if (picked) localStorage.setItem(`opengeni:realtime-model:${workspaceId}`, picked);
      const client = {
        getWorkspaceRealtimeModelCatalog: async () => ({ models }),
      } as unknown as OpenGeniClient;
      function Selection() {
        const selection = useRealtimeModelSelection({
          client,
          workspaceId,
          codexConnected: true,
        });
        return <output>{selection.catalogReady ? selection.selectedModel.id : "loading"}</output>;
      }
      await act(async () => root.render(<Selection key={workspaceId} />));
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
        if (container.querySelector("output")?.textContent !== "loading") break;
      }
      expect(container.querySelector("output")?.textContent).toBe(expected);
    }
  });

  test("keeps a running call's model when the catalog with a different default arrives later", async () => {
    const codex = "gpt-live-1-boulder-alpha";
    const max = "workspace-elevenlabs/eleven_realtime_v1_max";
    const mini = "workspace-elevenlabs/eleven_realtime_v1_mini";
    const model = (id: typeof codex | typeof max | typeof mini, workspaceDefault = false) => ({
      id,
      label: id,
      provider: id === codex ? "Connected Codex" : "Your ElevenLabs",
      description: "Voice",
      available: true,
      unavailableReason: null,
      recommended: false,
      ...(workspaceDefault ? { workspaceDefault: true } : {}),
    });
    const lateCatalog = () => {
      let resolve!: (value: { models: unknown[] }) => void;
      const promise = new Promise<{ models: unknown[] }>((settle) => (resolve = settle));
      const client = {
        getWorkspaceRealtimeModelCatalog: () => promise,
      } as unknown as OpenGeniClient;
      return {
        client,
        arrive: () => resolve({ models: [model(codex), model(max), model(mini, true)] }),
      };
    };
    const settle = async () => {
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
      }
    };

    // The selection keeps the running call's model.
    const selectionCatalog = lateCatalog();
    function Selection() {
      const selection = useRealtimeModelSelection({
        client: selectionCatalog.client,
        workspaceId: "81818181-8181-4181-8181-818181818181",
        codexConnected: true,
        activeModel: max,
      });
      return <output>{selection.selectedModel.id}</output>;
    }
    await act(async () => root.render(<Selection />));
    await settle();
    selectionCatalog.arrive();
    await settle();
    expect(container.querySelector("output")?.textContent).toBe(max);
    await act(async () => root.unmount());
    root = createRoot(container);

    // The packaged control does not replace the running call's controller.
    const workspaceId = "82828282-8282-4282-8282-828282828282";
    const sessionId = "83838383-8383-4383-8383-838383838383";
    const started: SessionEvent = {
      id: "84848484-8484-4484-8484-848484848484",
      workspaceId,
      sessionId,
      sequence: 10,
      type: "session.realtime.started",
      payload: {
        realtimeId: "85858585-8585-4585-8585-858585858585",
        operationId: "86868686-8686-4686-8686-868686868686",
        model: max,
        version: 1,
        connectionEpoch: 1,
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      occurredAt: new Date().toISOString(),
    };
    const created: string[] = [];
    const factory: SessionRealtimeControllerFactory = (options) => {
      created.push(options.model);
      return {
        snapshot: () => idle,
        subscribe(listener) {
          listener(idle);
          return () => undefined;
        },
        start: async () => undefined,
        observeLifecycle: async () => undefined,
        heartbeat: async () => undefined,
        flush: async () => undefined,
        ingestProviderEvent: async () => undefined,
        retry: async () => undefined,
        retryAudibleOutput: async () => true,
        setInputMuted: () => undefined,
        setOutputMuted: () => undefined,
        stop: async () => undefined,
        close: () => undefined,
      };
    };
    const controlCatalog = lateCatalog();
    await act(async () =>
      root.render(
        <SessionRealtimeControl
          client={controlCatalog.client}
          workspaceId={workspaceId}
          sessionId={sessionId}
          sessionStatus="idle"
          effectiveControl={effectiveControl}
          events={[started]}
          eventsReady={true}
          codexConnected={true}
          controllerFactory={factory}
        />,
      ),
    );
    await settle();
    controlCatalog.arrive();
    await settle();
    expect(created.at(-1)).toBe(max);
    expect(created).not.toContain(mini);
  });

  test("deduplicates catalog loads and reuses the settled catalog across remounts", async () => {
    const workspaceId = "66666666-6666-4666-8666-666666666666";
    let requests = 0;
    const now = spyOn(Date, "now").mockReturnValue(1_000_000);
    const client = {
      getWorkspaceRealtimeModelCatalog: async () => {
        requests += 1;
        return {
          models: [
            {
              id: "supergrok/grok-voice-think-fast-2.0" as const,
              label: "Grok Voice",
              provider: "Connected SuperGrok" as const,
              description: "Fast native Grok speech-to-speech",
              available: true,
              unavailableReason: null,
              recommended: true,
            },
          ],
        };
      },
    } as unknown as OpenGeniClient;

    function Selection() {
      const selection = useRealtimeModelSelection({
        client,
        workspaceId,
        codexConnected: false,
      });
      return <output>{selection.selectedModel.label}</output>;
    }

    try {
      for (let episode = 0; episode < 25; episode += 1) {
        await act(async () => root.render(<Selection key={episode} />));
        await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
        expect(container.querySelector("output")?.textContent).toBe("Grok Voice");
      }
      expect(requests).toBe(1);

      now.mockReturnValue(1_060_001);
      await act(async () => root.render(<Selection key="expired" />));
      await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
      expect(requests).toBe(2);
    } finally {
      now.mockRestore();
    }
  });

  test("shares an in-flight catalog load between concurrent controls", async () => {
    const workspaceId = "77777777-7777-4777-8777-777777777777";
    let requests = 0;
    let resolveCatalog!: (value: {
      models: Array<{
        id: "gpt-live-1-boulder-alpha";
        label: string;
        provider: "Connected Codex";
        description: string;
        available: boolean;
        unavailableReason: null;
        recommended: boolean;
      }>;
    }) => void;
    const response = new Promise<Parameters<typeof resolveCatalog>[0]>((resolve) => {
      resolveCatalog = resolve;
    });
    const client = {
      getWorkspaceRealtimeModelCatalog: async () => {
        requests += 1;
        return await response;
      },
    } as unknown as OpenGeniClient;

    function Selection() {
      const selection = useRealtimeModelSelection({
        client,
        workspaceId,
        codexConnected: true,
      });
      return <output>{selection.selectedModel.label}</output>;
    }

    await act(async () =>
      root.render(
        <>
          <Selection />
          <Selection />
        </>,
      ),
    );
    expect(requests).toBe(1);
    await act(async () => {
      resolveCatalog({
        models: [
          {
            id: "gpt-live-1-boulder-alpha",
            label: "Codex Live",
            provider: "Connected Codex",
            description: "Deep session integration",
            available: true,
            unavailableReason: null,
            recommended: false,
          },
        ],
      });
      await response;
    });
    expect(container.querySelectorAll("output")).toHaveLength(2);
    expect(requests).toBe(1);
  });

  test("reports the catalog ready only once the real catalog has loaded", async () => {
    const workspaceId = "88888888-8888-4888-8888-888888888888";
    let resolveCatalog!: (value: { models: unknown[] }) => void;
    const response = new Promise<{ models: unknown[] }>((resolve) => {
      resolveCatalog = resolve;
    });
    const client = {
      getWorkspaceRealtimeModelCatalog: async () => await response,
    } as unknown as OpenGeniClient;

    function Selection() {
      const selection = useRealtimeModelSelection({
        client,
        workspaceId,
        codexConnected: false,
      });
      return <output>{String(selection.catalogReady)}</output>;
    }

    await act(async () => root.render(<Selection />));
    expect(container.querySelector("output")?.textContent).toBe("false");
    await act(async () => {
      resolveCatalog({
        models: [
          {
            id: "gpt-live-1-boulder-alpha",
            label: "Codex Live",
            provider: "Connected Codex",
            description: "Deep session integration",
            available: false,
            unavailableReason: "Connect Codex",
            recommended: false,
          },
        ],
      });
      await response;
    });
    expect(container.querySelector("output")?.textContent).toBe("true");
  });

  test("treats the fallback as final when the catalog cannot load", async () => {
    const workspaceId = "66666666-6666-4666-8666-666666666666";
    const client = {
      getWorkspaceRealtimeModelCatalog: async () => {
        throw new Error("catalog unavailable");
      },
    } as unknown as OpenGeniClient;

    function Selection() {
      const selection = useRealtimeModelSelection({
        client,
        workspaceId,
        codexConnected: false,
      });
      return <output>{String(selection.catalogReady)}</output>;
    }

    await act(async () => root.render(<Selection />));
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    expect(container.querySelector("output")?.textContent).toBe("true");
  });

  test("aborts a shared catalog read only after its final mounted consumer leaves", async () => {
    const workspaceId = "99999999-9999-4999-8999-999999999999";
    const nativeSignals: AbortSignal[] = [];
    const client = {
      getWorkspaceRealtimeModelCatalog: async (
        _workspaceId: string,
        options?: { signal?: AbortSignal },
      ) => {
        const nativeSignal = options?.signal;
        if (nativeSignal) nativeSignals.push(nativeSignal);
        return await new Promise((_resolve, reject) => {
          nativeSignal?.addEventListener(
            "abort",
            () => reject(nativeSignal?.reason ?? new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      },
    } as unknown as OpenGeniClient;

    function Selection() {
      useRealtimeModelSelection({ client, workspaceId, codexConnected: true });
      return null;
    }

    await act(async () =>
      root.render(
        <>
          <Selection key="first" />
          <Selection key="second" />
        </>,
      ),
    );
    expect(nativeSignals).toHaveLength(1);
    expect(nativeSignals[0]?.aborted).toBe(false);

    await act(async () => root.render(<Selection key="second" />));
    expect(nativeSignals[0]?.aborted).toBe(false);

    await act(async () => root.render(null));
    expect(nativeSignals[0]?.aborted).toBe(true);

    await act(async () => root.render(<Selection key="retry" />));
    expect(nativeSignals).toHaveLength(2);
    expect(nativeSignals[1]?.aborted).toBe(false);
    await act(async () => root.render(null));
  });

  test("does not cache a failed catalog load", async () => {
    const workspaceId = "88888888-8888-4888-8888-888888888888";
    let requests = 0;
    const client = {
      getWorkspaceRealtimeModelCatalog: async () => {
        requests += 1;
        if (requests === 1) throw new Error("catalog temporarily unavailable");
        return {
          models: [
            {
              id: "gpt-live-1-boulder-alpha" as const,
              label: "Codex Live",
              provider: "Connected Codex" as const,
              description: "Deep session integration",
              available: true,
              unavailableReason: null,
              recommended: false,
            },
          ],
        };
      },
    } as unknown as OpenGeniClient;

    function Selection() {
      const selection = useRealtimeModelSelection({
        client,
        workspaceId,
        codexConnected: true,
      });
      return <output>{selection.selectedModel.label}</output>;
    }

    await act(async () => root.render(<Selection key="failed" />));
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    expect(requests).toBe(1);
    await act(async () => root.render(<Selection key="retry" />));
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    expect(requests).toBe(2);
    expect(container.querySelector("output")?.textContent).toBe("Codex Live");
  });

  test("configures the voice model picker below the new-session composer", async () => {
    await act(async () => {
      root.render(
        <RealtimeVoiceControl
          snapshot={idle}
          canStart={true}
          modelAvailable={true}
          menuSide="bottom"
          audioRef={createRef<HTMLAudioElement>()}
          onStart={async () => undefined}
          onStop={async () => undefined}
          onRetry={async () => undefined}
          onRetryAudibleOutput={async () => undefined}
          onSetInputMuted={() => undefined}
          onSetOutputMuted={() => undefined}
        />,
      );
    });

    expect(
      container
        .querySelector('[role="group"][aria-label="Realtime voice"]')
        ?.getAttribute("data-picker-side"),
    ).toBe("bottom");
    expect(container.textContent).not.toContain("Realtime diagnostics");
  });

  test("exposes an autoplay-blocked retry without starting another realtime call", async () => {
    const calls: string[] = [];
    await act(async () => {
      root.render(
        <RealtimeVoiceControl
          snapshot={{
            ...idle,
            status: "active",
            realtimeId: activeMode.id,
            mode: activeMode,
            audibleOutput: "blocked",
            connectionGeneration: 7,
            diagnostic: {
              kind: "autoplay_blocked",
              message: "Browser blocked audible realtime output",
              recoverable: true,
              connectionGeneration: 7,
              attempt: 0,
            },
          }}
          canStart={false}
          modelAvailable={true}
          audioRef={createRef<HTMLAudioElement>()}
          onStart={async () => {
            calls.push("start");
          }}
          onStop={async () => {
            calls.push("stop");
          }}
          onRetry={async () => {
            calls.push("retry");
          }}
          onRetryAudibleOutput={async () => {
            calls.push("audio");
          }}
          onSetInputMuted={() => undefined}
          onSetOutputMuted={() => undefined}
        />,
      );
    });

    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "Audio output blocked",
    );
    const resume = container.querySelector<HTMLButtonElement>(
      '[data-testid="realtime-audio-blocked"]',
    );
    expect(resume?.textContent).toBe("Tap to hear replies");
    await act(async () => resume?.click());
    expect(calls).toEqual(["audio"]);
    expect(container.querySelector('button[aria-label="Start voice"]')).toBeNull();
    // The call is live: the button beside the words still hangs up.
    const endCall = container.querySelector<HTMLButtonElement>('button[aria-label="End call"]');
    expect(endCall?.hasAttribute("data-ends-call")).toBe(true);
    await act(async () => endCall?.click());
    expect(calls).toEqual(["audio", "stop"]);
  });

  test("names the voice action without the model, and a host can name it", async () => {
    const render = async (messages?: Record<string, string>) =>
      await act(async () => {
        root.render(
          <OpenGeniMessagesProvider messages={messages}>
            <RealtimeVoiceControl
              snapshot={idle}
              canStart={true}
              modelAvailable={true}
              audioRef={createRef<HTMLAudioElement>()}
              onStart={async () => undefined}
              onStop={async () => undefined}
              onRetry={async () => undefined}
              onRetryAudibleOutput={async () => undefined}
              onSetInputMuted={() => undefined}
              onSetOutputMuted={() => undefined}
            />
          </OpenGeniMessagesProvider>,
        );
      });
    const primary = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="realtime-primary-action"]');
    const status = () => container.querySelector('[role="status"]')?.textContent ?? "";

    await render();
    expect(primary()?.getAttribute("aria-label")).toBe("Start voice");
    expect(status()).toContain("Talk live with the agent.");
    expect(status()).not.toContain("Codex Live");

    await render({
      "realtime.realtimeControl.startVoice": "Talk to Ava",
      "realtime.realtimeControl.talkLiveWithTheAgent": "Ava answers out loud.",
    });
    expect(primary()?.getAttribute("aria-label")).toBe("Talk to Ava");
    expect(status()).toContain("Talk to Ava");
    expect(status()).toContain("Ava answers out loud.");
  });

  test("shows why a voice start failed until the user dismisses or retries it", async () => {
    const calls: string[] = [];
    const failed: SessionRealtimeControllerSnapshot = {
      ...idle,
      status: "error",
      error: "Managed voice is not configured",
      failureCode: "credential_unavailable",
    };
    const render = async (snapshot: SessionRealtimeControllerSnapshot) =>
      await act(async () => {
        root.render(
          <RealtimeVoiceControl
            snapshot={snapshot}
            canStart={true}
            modelAvailable={true}
            audioRef={createRef<HTMLAudioElement>()}
            onStart={async () => {
              calls.push("start");
            }}
            onStop={async () => undefined}
            onRetry={async () => undefined}
            onRetryAudibleOutput={async () => undefined}
            onSetInputMuted={() => undefined}
            onSetOutputMuted={() => undefined}
          />,
        );
      });
    await render(failed);

    const reason = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="realtime-failure-reason"]');
    // Visible text, not only a tooltip or the model menu.
    expect(reason()?.textContent).toBe(
      "This voice model's account isn't available. Check the connection in settings, or choose another voice model.",
    );
    const start = container.querySelector<HTMLButtonElement>(
      '[data-testid="realtime-primary-action"]',
    );
    expect(start?.getAttribute("aria-label")).toBe("Try voice again");
    await act(async () => start?.click());
    expect(calls).toEqual(["start"]);

    await act(async () => reason()?.click());
    expect(reason()).toBeNull();

    // A new failure after another attempt is shown again.
    await render({ ...idle, status: "starting" });
    await render(failed);
    expect(reason()).not.toBeNull();
    await render(idle);
    expect(reason()).toBeNull();

    // An uncoded failure reads generically; the server's text stays out of view.
    await render({
      ...idle,
      status: "error",
      error: "API 422: Something new. Reference: r.",
      failureCode: null,
    });
    expect(reason()?.textContent).toBe("The call couldn't start. Try again.");
    expect(container.textContent).not.toContain("Something new");
  });

  test("a microphone start failure reads in the host's words, not the SDK's", async () => {
    const render = async (messages?: Record<string, string>) =>
      await act(async () => {
        root.render(
          <OpenGeniMessagesProvider messages={messages}>
            <RealtimeVoiceControl
              snapshot={{
                ...idle,
                status: "error",
                microphone: "acquisition_failed",
                error: "Microphone capture could not be started",
              }}
              canStart={true}
              modelAvailable={true}
              audioRef={createRef<HTMLAudioElement>()}
              onStart={async () => undefined}
              onStop={async () => undefined}
              onRetry={async () => undefined}
              onRetryAudibleOutput={async () => undefined}
              onSetInputMuted={() => undefined}
              onSetOutputMuted={() => undefined}
            />
          </OpenGeniMessagesProvider>,
        );
      });
    const reason = () =>
      container.querySelector('[data-testid="realtime-failure-reason"]')?.textContent ?? "";
    await render();
    expect(reason()).toBe("The microphone could not start. Try again.");
    expect(container.textContent).not.toContain("Microphone capture could not be started");
    await render({
      "realtime.microphoneFailure.acquisitionFailed": "Mikrofonen kunne ikke starte.",
    });
    expect(reason()).toBe("Mikrofonen kunne ikke starte.");
  });

  test("a coded refusal reads in the host's words, not the server's", async () => {
    await act(async () => {
      root.render(
        <RealtimeVoiceControl
          snapshot={{
            ...idle,
            status: "error",
            error: "Server says the monthly cap was hit.",
            refusal: {
              code: "monthly_model_cost_limit",
              message: "Server says the monthly cap was hit.",
            },
            failureCode: "monthly_model_cost_limit",
          }}
          canStart={true}
          modelAvailable={true}
          audioRef={createRef<HTMLAudioElement>()}
          onStart={async () => undefined}
          onStop={async () => undefined}
          onRetry={async () => undefined}
          onRetryAudibleOutput={async () => undefined}
          onSetInputMuted={() => undefined}
          onSetOutputMuted={() => undefined}
        />,
      );
    });
    expect(container.textContent).toContain("You've reached the usage limit for voice calls.");
    expect(container.textContent).not.toContain("Server says");
  });

  test("a refusal with a code nobody knows reads in the host's general words", async () => {
    const render = async (messages?: Record<string, string>) =>
      await act(async () => {
        root.render(
          <OpenGeniMessagesProvider messages={messages}>
            <RealtimeVoiceControl
              snapshot={{
                ...idle,
                status: "error",
                error: "Server says something new.",
                refusal: { code: "new_code", message: "Server says something new." },
                failureCode: null,
              }}
              canStart={true}
              modelAvailable={true}
              audioRef={createRef<HTMLAudioElement>()}
              onStart={async () => undefined}
              onStop={async () => undefined}
              onRetry={async () => undefined}
              onRetryAudibleOutput={async () => undefined}
              onSetInputMuted={() => undefined}
              onSetOutputMuted={() => undefined}
            />
          </OpenGeniMessagesProvider>,
        );
      });
    const reason = () => container.querySelector('[data-testid="realtime-failure-reason"]');
    await render();
    expect(reason()?.textContent).toBe("Server says something new.");
    // The row grows with the words, however long they are.
    expect(reason()?.innerHTML).not.toMatch(/line-clamp|truncate/);
    await render({ "realtime.startFailure.generic": "Samtalen kunne ikke starte." });
    expect(reason()?.textContent).toBe("Samtalen kunne ikke starte.");
    expect(container.innerHTML).not.toContain("Server says");
  });

  test("starting dictation in the same composer retires a stale start failure", async () => {
    await act(async () => {
      root.render(
        <div className="og-composer">
          <RealtimeVoiceControl
            snapshot={{
              ...idle,
              status: "error",
              error: "Microphone access is blocked.",
            }}
            canStart={true}
            modelAvailable={true}
            audioRef={createRef<HTMLAudioElement>()}
            onStart={async () => undefined}
            onStop={async () => undefined}
            onRetry={async () => undefined}
            onRetryAudibleOutput={async () => undefined}
            onSetInputMuted={() => undefined}
            onSetOutputMuted={() => undefined}
          />
        </div>,
      );
    });
    const reason = () => container.querySelector('[data-testid="realtime-failure-reason"]');
    expect(reason()).not.toBeNull();
    await act(async () => {
      container
        .querySelector(".og-composer")
        ?.dispatchEvent(new Event("opengeni:composer-voice-input-start"));
    });
    expect(reason()).toBeNull();
  });

  test("shows no voice control while no voice model can run", async () => {
    await act(async () => {
      root.render(
        <RealtimeVoiceControl
          snapshot={idle}
          canStart={false}
          admissionBlocker="Connect Codex to use this voice model."
          modelAvailable={false}
          audioRef={createRef<HTMLAudioElement>()}
          onStart={async () => undefined}
          onStop={async () => undefined}
          onRetry={async () => undefined}
          onRetryAudibleOutput={async () => undefined}
          onSetInputMuted={() => undefined}
          onSetOutputMuted={() => undefined}
        />,
      );
    });

    // A disabled button that explains a setup step greets people who never
    // asked for voice; the control appears once a voice model is available.
    expect(container.querySelector('[data-testid="realtime-primary-action"]')).toBeNull();
    expect(container.textContent).not.toContain("Voice model unavailable");
  });

  test("EU-only voice models switched off: shown, off, saying Not supported in EU once", async () => {
    const restricted = {
      id: "gpt-realtime-3",
      label: "GPT Realtime",
      provider: "openai",
      description: "",
      available: false,
      unavailableReason: "Not supported in EU",
      unavailableCode: "region_restricted",
      recommended: false,
    } as const;
    const allowed = {
      id: "eu-voice",
      label: "EU voice",
      provider: "openai",
      description: "",
      available: true,
      recommended: false,
    } as const;
    const alsoRestricted = { ...restricted, id: "gpt-realtime-mini", label: "Mini" } as const;
    // Every voice model restricted, and the saved one restricted beside an EU one.
    for (const models of [
      [restricted, alsoRestricted],
      [restricted, allowed],
    ]) {
      await act(async () => {
        root.render(
          <RealtimeVoiceControl
            key={models.map((model) => model.id).join()}
            snapshot={idle}
            canStart={false}
            admissionBlocker="Not supported in EU"
            modelAvailable={false}
            selectedModel={restricted as never}
            models={models as never}
            audioRef={createRef<HTMLAudioElement>()}
            onStart={async () => undefined}
            onStop={async () => undefined}
            onRetry={async () => undefined}
            onRetryAudibleOutput={async () => undefined}
            onSetInputMuted={() => undefined}
            onSetOutputMuted={() => undefined}
          />,
        );
      });

      const start = container.querySelector<HTMLButtonElement>(
        '[data-testid="realtime-primary-action"]',
      );
      expect(start?.disabled).toBe(true);
      expect(start?.getAttribute("aria-label")).toBe("Not supported in EU");
      const status = container.querySelector('[role="status"]')?.textContent ?? "";
      expect(status).toBe("Not supported in EU");
    }
  });

  test("no voice model configured and none restricted: still no control", async () => {
    const unconnected = {
      id: "gpt-realtime-3",
      label: "GPT Realtime",
      provider: "openai",
      description: "",
      available: false,
      unavailableReason: "Connect a workspace AI Gateway key",
      recommended: false,
    } as const;
    const restricted = {
      ...unconnected,
      id: "gpt-realtime-mini",
      unavailableReason: "Not supported in EU",
      unavailableCode: "region_restricted",
    } as const;
    // One restricted beside one that only needs connecting: not every model is off for the EU.
    for (const models of [[unconnected], [unconnected, restricted]]) {
      await act(async () => {
        root.render(
          <RealtimeVoiceControl
            key={models.length}
            snapshot={idle}
            canStart={false}
            admissionBlocker="Connect a workspace AI Gateway key"
            modelAvailable={false}
            selectedModel={unconnected as never}
            models={models as never}
            audioRef={createRef<HTMLAudioElement>()}
            onStart={async () => undefined}
            onStop={async () => undefined}
            onRetry={async () => undefined}
            onRetryAudibleOutput={async () => undefined}
            onSetInputMuted={() => undefined}
            onSetOutputMuted={() => undefined}
          />,
        );
      });
      expect(container.querySelector('[data-testid="realtime-primary-action"]')).toBeNull();
      expect(container.textContent).not.toContain("Not supported in EU");
    }
  });

  test("shows no voice control, and never Connect Codex, until the catalog arrives", async () => {
    let resolveCatalog!: (value: { models: unknown[] }) => void;
    const response = new Promise<{ models: unknown[] }>((resolve) => {
      resolveCatalog = resolve;
    });
    const client = {
      getWorkspaceRealtimeModelCatalog: async () => await response,
    } as unknown as OpenGeniClient;

    await act(async () =>
      root.render(
        <NewSessionRealtimeControl
          client={client}
          workspaceId="77777777-7777-4777-8777-777777777771"
          codexConnected={false}
          onStart={async () => true}
        />,
      ),
    );
    const start = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="realtime-primary-action"]');
    // Until a voice model is known to be usable there is nothing to offer, so
    // no control greets someone who never asked for voice.
    expect(start()).toBeNull();
    expect(container.textContent).not.toContain("Connect Codex");

    await act(async () => {
      resolveCatalog({
        models: [
          {
            id: "opengeni-azure/gpt-live-1",
            label: "GPT Live 1",
            provider: "OpenGeni",
            description: "Realtime voice with session delegation",
            available: true,
            unavailableReason: null,
            recommended: true,
          },
        ],
      });
      await response;
    });
    expect(start()?.disabled).toBe(false);
    expect(start()?.getAttribute("aria-label")).toBe("Start voice");
  });

  test("says voice couldn't load when the catalog fails, not Connect Codex", async () => {
    const client = {
      getWorkspaceRealtimeModelCatalog: async () => {
        throw new Error("catalog unavailable");
      },
    } as unknown as OpenGeniClient;

    await act(async () =>
      root.render(
        <NewSessionRealtimeControl
          client={client}
          workspaceId="77777777-7777-4777-8777-777777777772"
          codexConnected={false}
          onStart={async () => true}
        />,
      ),
    );
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    const start = container.querySelector<HTMLButtonElement>(
      '[data-testid="realtime-primary-action"]',
    );
    expect(start?.disabled).toBe(true);
    expect(start?.getAttribute("aria-label")).toBe(
      "Voice unavailable: Voice couldn't load. Try again later.",
    );
  });

  test("explains a page that may not use the microphone instead of offering voice", async () => {
    Object.defineProperty(document, "permissionsPolicy", {
      configurable: true,
      value: { allowsFeature: (feature: string) => feature !== "microphone" },
    });
    try {
      let starts = 0;
      await act(async () => {
        root.render(
          <RealtimeVoiceControl
            snapshot={idle}
            canStart
            modelAvailable
            audioRef={createRef<HTMLAudioElement>()}
            onStart={async () => {
              starts += 1;
            }}
            onStop={async () => undefined}
            onRetry={async () => undefined}
            onRetryAudibleOutput={async () => undefined}
            onSetInputMuted={() => undefined}
            onSetOutputMuted={() => undefined}
          />,
        );
      });
      const start = container.querySelector<HTMLButtonElement>(
        '[data-testid="realtime-primary-action"]',
      )!;
      expect(start.disabled).toBe(true);
      expect(start.getAttribute("aria-label")).toBe(
        "Voice unavailable: Your microphone can't be used here. Type your message instead.",
      );
      await act(async () => start.click());
      expect(starts).toBe(0);
    } finally {
      delete (document as { permissionsPolicy?: unknown }).permissionsPolicy;
    }
  });

  test("names a microphone the person blocked, and offers voice again once they allow it", async () => {
    const permission = new EventTarget() as EventTarget & { state: PermissionState };
    permission.state = "denied";
    const query = spyOn(navigator.permissions, "query").mockImplementation(
      async () => permission as unknown as PermissionStatus,
    );
    try {
      await act(async () => {
        root.render(
          <RealtimeVoiceControl
            snapshot={idle}
            canStart
            modelAvailable
            audioRef={createRef<HTMLAudioElement>()}
            onStart={async () => undefined}
            onStop={async () => undefined}
            onRetry={async () => undefined}
            onRetryAudibleOutput={async () => undefined}
            onSetInputMuted={() => undefined}
            onSetOutputMuted={() => undefined}
          />,
        );
      });
      const start = () =>
        container.querySelector<HTMLButtonElement>('[data-testid="realtime-primary-action"]')!;
      expect(query).toHaveBeenCalledWith({ name: "microphone" });
      expect(start().disabled).toBe(true);
      expect(start().getAttribute("aria-label")).toBe(
        "Voice unavailable: Microphone access is blocked. Allow it in site settings, then try again.",
      );

      await act(async () => {
        permission.state = "prompt";
        permission.dispatchEvent(new Event("change"));
      });
      expect(start().disabled).toBe(false);
      expect(start().getAttribute("aria-label")).toBe("Start voice");
    } finally {
      query.mockRestore();
    }
  });

  test("inside an embedded frame, a denied microphone reads as unusable here, not a site setting", async () => {
    const permission = new EventTarget() as EventTarget & { state: PermissionState };
    permission.state = "denied";
    const query = spyOn(navigator.permissions, "query").mockImplementation(
      async () => permission as unknown as PermissionStatus,
    );
    // Firefox has no permissions-policy API and reports a frame without
    // microphone permission (an Office on the web add-in) as denied.
    const top = Object.getOwnPropertyDescriptor(window, "top");
    Object.defineProperty(window, "top", { configurable: true, value: {} });
    try {
      await act(async () => {
        root.render(
          <RealtimeVoiceControl
            snapshot={idle}
            canStart
            modelAvailable
            audioRef={createRef<HTMLAudioElement>()}
            onStart={async () => undefined}
            onStop={async () => undefined}
            onRetry={async () => undefined}
            onRetryAudibleOutput={async () => undefined}
            onSetInputMuted={() => undefined}
            onSetOutputMuted={() => undefined}
          />,
        );
      });
      const start = container.querySelector<HTMLButtonElement>(
        '[data-testid="realtime-primary-action"]',
      )!;
      expect(start.disabled).toBe(true);
      expect(start.getAttribute("aria-label")).toBe(
        "Voice unavailable: Your microphone can't be used here. Type your message instead.",
      );
    } finally {
      if (top) Object.defineProperty(window, "top", top);
      else delete (window as { top?: unknown }).top;
      query.mockRestore();
    }
  });
});

describe("voice replies in an open chat", () => {
  const workspaceId = "88888888-8888-4888-8888-888888888881";
  const sessionId = "88888888-8888-4888-8888-888888888882";
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    sessionStorage.clear();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  /** A provider connection that answers, sends its reply track and opens its event channel. */
  function fakeVoiceProvider() {
    let channel: RTCDataChannel | null = null;
    const replyTrack = { kind: "audio" };
    const replyStream = new MediaStream();
    const createPeerConnection = (): RTCPeerConnection => {
      const peer = new EventTarget() as RTCPeerConnection;
      const events = new EventTarget() as RTCDataChannel;
      Object.defineProperties(events, {
        label: { value: "oai-events" },
        readyState: { value: "open" },
        send: { value: () => undefined },
        close: { value: () => undefined },
      });
      channel = events;
      let local: RTCSessionDescriptionInit | null = null;
      Object.defineProperties(peer, {
        localDescription: { get: () => local },
        connectionState: { value: "connected" },
        iceConnectionState: { value: "connected" },
        createDataChannel: { value: () => events },
        addTrack: { value: () => ({}) },
        createOffer: { value: async () => ({ type: "offer", sdp: "v=0\r\nm=audio 9 x 111\r\n" }) },
        setLocalDescription: {
          value: async (description: RTCSessionDescriptionInit) => {
            local = description;
          },
        },
        setRemoteDescription: {
          // Browsers fire the remote track while applying the answer.
          value: async () => {
            const event = new Event("track") as RTCTrackEvent;
            Object.defineProperties(event, {
              track: { value: replyTrack },
              streams: { value: [replyStream] },
            });
            peer.dispatchEvent(event);
          },
        },
        close: { value: () => undefined },
      });
      return peer;
    };
    const microphoneTrack = Object.assign(new EventTarget(), {
      kind: "audio",
      enabled: true,
      readyState: "live",
      stop: () => undefined,
    });
    const microphone = {
      getAudioTracks: () => [microphoneTrack],
      getTracks: () => [microphoneTrack],
    } as unknown as MediaStream;
    const say = (payload: unknown) =>
      channel?.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(payload) }));
    return {
      replyStream,
      createPeerConnection,
      getUserMedia: async () => microphone,
      reply(text: string) {
        say({ type: "session.started", session: { id: "provider-session" } });
        say({ type: "output_audio.delta", audio: "" });
        say({ type: "turn.done", turn: { id: "reply", role: "assistant", transcript: text } });
      },
    };
  }

  function voiceClient(resolveCatalog: Promise<{ models: unknown[] }>) {
    let current: SessionRealtimeControllerSnapshot["mode"] = null;
    const transcripts: string[] = [];
    const client = {
      getWorkspaceRealtimeModelCatalog: async () => await resolveCatalog,
      beginSessionRealtime: async (
        _workspaceId: string,
        _sessionId: string,
        request: { operationId: string; browserInstanceId: string },
      ) => {
        current = {
          ...activeMode,
          sessionId,
          operationId: request.operationId,
          browserInstanceId: request.browserInstanceId,
        };
        return { mode: current, replay: false };
      },
      negotiateCodexRealtimeWebrtc: async (
        _workspaceId: string,
        _sessionId: string,
        request: { expectedConnectionEpoch: number },
      ) => ({
        sdp: "v=0\r\nm=audio 9 x 111\r\n",
        version: "v3",
        model: "gpt-live-1-boulder-alpha",
        connectionId: "88888888-8888-4888-8888-888888888883",
        connectionEpoch: request.expectedConnectionEpoch,
        startupFenceSequence: 0,
        modeVersion: current!.version,
        replay: false,
      }),
      activateCodexRealtimeConnection: async () => ({ mode: current, replay: false }),
      heartbeatSessionRealtime: async () => ({ mode: current, replay: false }),
      syncSessionRealtimeLedger: async (
        _workspaceId: string,
        _sessionId: string,
        _realtimeId: string,
        request: { entries?: Array<{ kind: string; text?: string | null }> },
      ) => {
        for (const entry of request.entries ?? []) {
          if (entry.kind === "assistant_transcript" && entry.text) transcripts.push(entry.text);
        }
        return { accepted: [], outbound: [] };
      },
      endSessionRealtime: async () => ({
        mode: { ...current!, state: "ended" },
        replay: false,
      }),
    };
    return { client: client as unknown as OpenGeniClient, transcripts };
  }

  const codexLive = {
    id: "gpt-live-1-boulder-alpha",
    label: "Codex Live",
    provider: "Connected Codex",
    description: "Deep session integration",
    available: true,
    unavailableReason: null,
    recommended: true,
  };

  async function settle() {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    }
  }

  /**
   * The open chat's voice control stays hidden until the catalog says a voice
   * model can run, and the call then starts with the same model it was
   * prepared for. Its replies must still be heard.
   */
  async function startVoiceAfterCatalog(options: { blockFirstPlay?: boolean } = {}) {
    const provider = fakeVoiceProvider();
    let releaseCatalog!: (value: { models: unknown[] }) => void;
    const catalog = new Promise<{ models: unknown[] }>((resolve) => {
      releaseCatalog = resolve;
    });
    const { client, transcripts } = voiceClient(catalog);
    const playing: unknown[] = [];
    let blockPlay = options.blockFirstPlay === true;
    const play = spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (
      this: HTMLMediaElement,
    ) {
      if (blockPlay) {
        blockPlay = false;
        throw new DOMException("play() needs a user gesture", "NotAllowedError");
      }
      playing.push(this.srcObject);
    });
    const { createSessionRealtimeController } = await import("@opengeni/sdk/realtime");
    const controllerFactory: SessionRealtimeControllerFactory = (controllerOptions) =>
      createSessionRealtimeController({
        ...controllerOptions,
        createPeerConnection: provider.createPeerConnection,
        getUserMedia: provider.getUserMedia,
      });

    await act(async () =>
      root.render(
        <OpenGeniMessagesProvider>
          <SessionRealtimeControl
            client={client as never}
            workspaceId={workspaceId}
            sessionId={sessionId}
            sessionStatus="idle"
            effectiveControl={effectiveControl}
            events={[]}
            eventsReady={true}
            codexConnected={false}
            controllerFactory={controllerFactory}
          />
        </OpenGeniMessagesProvider>,
      ),
    );
    await settle();
    const primary = () =>
      container.querySelector<HTMLButtonElement>('[data-testid="realtime-primary-action"]');
    expect(primary()).toBeNull();

    await act(async () => {
      releaseCatalog({ models: [codexLive] });
      await catalog;
    });
    await settle();
    expect(primary()?.getAttribute("aria-label")).toBe("Start voice");
    await act(async () => primary()?.click());
    await settle();
    expect(primary()?.getAttribute("aria-label")).not.toBe("Start voice");

    await act(async () => provider.reply("Loud and clear."));
    await settle();
    return { provider, transcripts, playing, play, primary };
  }

  test("a reply that shows up as a transcript is also played", async () => {
    const { provider, transcripts, playing, play, primary } = await startVoiceAfterCatalog();
    try {
      expect(transcripts).toContain("Loud and clear.");
      expect(playing).toContain(provider.replyStream);
      expect(container.querySelector('[data-testid="realtime-audio-blocked"]')).toBeNull();
      expect(primary()?.getAttribute("aria-label")).toBe("End call");
    } finally {
      play.mockRestore();
    }
  });

  test("a reply the browser won't play asks the person to tap, and that tap plays it", async () => {
    const { provider, transcripts, playing, play, primary } = await startVoiceAfterCatalog({
      blockFirstPlay: true,
    });
    try {
      expect(transcripts).toContain("Loud and clear.");
      expect(playing).toEqual([]);
      const prompt = container.querySelector<HTMLButtonElement>(
        '[data-testid="realtime-audio-blocked"]',
      );
      expect(prompt?.textContent).toBe("Tap to hear replies");
      expect(primary()?.getAttribute("aria-label")).toBe("End call");

      await act(async () => prompt?.click());
      await settle();
      expect(playing).toContain(provider.replyStream);
      expect(container.querySelector('[data-testid="realtime-audio-blocked"]')).toBeNull();
    } finally {
      play.mockRestore();
    }
  });
});
