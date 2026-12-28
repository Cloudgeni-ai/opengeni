/* ----------------------------------------------------------------------------
   What people see while Opengeni can't be reached: the composer shows one
   calm line (no red error, no Reference) that names only the cause the app
   knows: "updating" only for the maintenance marker, "offline" when the
   device says so, otherwise a neutral "Reconnecting…". The queue chip does
   not ask for attention, and both surface a real problem only when the
   failure is definitive or outlasts a normal update.
   -------------------------------------------------------------------------- */
import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { OpenGeniApiError } from "@opengeni/sdk";

import { ChatComposer } from "../src/components/chat-composer";
import { SessionChrome } from "../src/components/session-chrome";
import type { ComposerState } from "../src/hooks/use-composer/types";
import type { UseTurnQueueResult } from "../src/hooks/use-turn-queue";
import {
  connectionActionNotice,
  connectionNotice,
  connectionNoticeCause,
  markActionFailure,
  SERVICE_UPDATING_CALM_WINDOW_MS,
} from "../src/lib/transient-retry";
import {
  connectionWaitState,
  STREAM_RECONNECTING_NOTICE_DELAY_MS,
  useComposerWithStreamState,
  useStreamReconnecting,
  withConnectionWait,
} from "../src/lib/use-calm-service-failure";
import { createOpenGeniText } from "../src/messages/runtime";
import { fakeTurn } from "./fake-client";
import {
  flush,
  registerDom,
  renderComponent,
  renderHook,
  type RenderedComponent,
} from "./render-hook";

registerDom({ clock: "virtual" });

const UPDATING = "Opengeni is updating. We'll reconnect automatically.";
const RECONNECTING = "Reconnecting…";
const OFFLINE = "You're offline. We'll reconnect when you're back online.";
const parked = () =>
  new OpenGeniApiError(503, JSON.stringify({ error: "maintenance" }), {
    mutation: true,
    correlationId: "ingress-1",
  });
const unavailable = () =>
  new OpenGeniApiError(503, "", { mutation: false, correlationId: "edge-1" });

let mounted: RenderedComponent | null = null;

afterEach(async () => {
  await setDeviceOnline(true);
  if (mounted) {
    const current = mounted;
    mounted = null;
    await current.unmount();
  }
});

/** What the browser reports about its network, with the event it fires. */
async function setDeviceOnline(online: boolean): Promise<void> {
  if (typeof navigator === "undefined") return;
  if (navigator.onLine === online) return;
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => online });
  await act(async () => {
    window.dispatchEvent(new Event(online ? "online" : "offline"));
  });
}

function composer(overrides: Partial<ComposerState> = {}): ComposerState {
  return {
    value: "",
    setValue: () => {},
    hasDraftContent: () => false,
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

function queue(overrides: Partial<UseTurnQueueResult> = {}): UseTurnQueueResult {
  return {
    snapshot: null,
    queue: [fakeTurn({ id: "11111111-1111-4111-8111-111111111111", prompt: "queued prompt" })],
    pendingInputs: [],
    pendingInputAttachment: null,
    effectiveControl: null,
    stoppingPreviousAttempt: false,
    loading: false,
    error: null,
    refresh: async () => {},
    moveTurn: async () => true,
    editTurn: async () => null,
    steerTurn: async () => true,
    removeTurn: async () => true,
    pendingByTurn: {},
    mutationFor: () => null,
    mutating: false,
    mutationError: null,
    clearMutationError: () => {},
    activePersonalConnections: [],
    ...overrides,
  } as UseTurnQueueResult;
}

function updatingLine(root: HTMLElement): HTMLElement | null {
  return root.querySelector('[data-og-composer-status="updating"]');
}

/** Every visible connection line (there must never be more than one). */
function connectionLines(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>("[data-og-composer-status]")];
}

/** Live-region text (not animated, unlike the visible line's exit). */
function announced(root: HTMLElement): string[] {
  return [...root.querySelectorAll(".sr-only p")].map((node) => node.textContent ?? "");
}

function failedLines(root: HTMLElement): string[] {
  return [...root.querySelectorAll(".text-og-status-failed")].map((node) => node.textContent ?? "");
}

describe("composer while Opengeni is updating", () => {
  test("the maintenance marker shows one calm line, never a red error or Reference", async () => {
    mounted = await renderComponent(<ChatComposer composer={composer({ error: parked() })} />);
    await flush(10);
    const root = mounted.container;
    expect(updatingLine(root)?.textContent).toBe(UPDATING);
    expect(updatingLine(root)?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(failedLines(root)).toEqual([]);
    expect(root.textContent).not.toContain("Reference");
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect([...root.querySelectorAll('[role="status"]')].map((node) => node.textContent)).toContain(
      UPDATING,
    );
    // However long the update lasts.
    await flush(30 * 60_000);
    expect(updatingLine(root)?.textContent).toBe(UPDATING);
    expect(failedLines(root)).toEqual([]);
  });

  test("a reconnecting send or stream says Reconnecting, not updating, and clears on recovery", async () => {
    mounted = await renderComponent(<ChatComposer composer={composer({ reconnecting: true })} />);
    await flush(10);
    expect(connectionLines(mounted.container).map((line) => line.textContent)).toEqual([
      RECONNECTING,
    ]);
    expect(updatingLine(mounted.container)).toBeNull();
    expect(mounted.container.textContent).not.toContain("updating");
    expect(announced(mounted.container)).toEqual([RECONNECTING]);
    await mounted.rerender(<ChatComposer composer={composer({ reconnecting: false })} />);
    await flush(1_000);
    expect(announced(mounted.container)).toEqual([]);
  });

  test("a reconnect Opengeni answered with the maintenance marker says updating", async () => {
    mounted = await renderComponent(
      <ChatComposer composer={composer({ reconnecting: true, serviceMaintenance: true })} />,
    );
    await flush(10);
    expect(connectionLines(mounted.container).map((line) => line.textContent)).toEqual([UPDATING]);
    expect(announced(mounted.container)).toEqual([UPDATING]);
  });

  test("an offline device says so once, without a spinner, and clears when back online", async () => {
    mounted = await renderComponent(<ChatComposer composer={composer({ reconnecting: true })} />);
    await flush(10);
    await setDeviceOnline(false);
    await flush(10);
    const lines = connectionLines(mounted.container);
    expect(lines.map((line) => line.textContent)).toEqual([OFFLINE]);
    expect(lines[0]?.getAttribute("data-og-composer-status")).toBe("offline");
    expect(lines[0]?.querySelector(".animate-og-spin")).toBeNull();
    expect(announced(mounted.container)).toEqual([OFFLINE]);
    // Even a stale maintenance answer can't make an offline device "updating".
    await mounted.rerender(
      <ChatComposer composer={composer({ reconnecting: true, serviceMaintenance: true })} />,
    );
    await flush(10);
    expect(announced(mounted.container)).toEqual([OFFLINE]);
    // Back online and reconnected: nothing is left.
    await setDeviceOnline(true);
    await mounted.rerender(<ChatComposer composer={composer({ reconnecting: false })} />);
    await flush(1_000);
    expect(announced(mounted.container)).toEqual([]);
  });

  test("a brief network switch never flashes offline; a lasting one shows it", async () => {
    mounted = await renderComponent(<ChatComposer composer={composer()} />);
    await flush(10);
    await setDeviceOnline(false);
    await flush(STREAM_RECONNECTING_NOTICE_DELAY_MS - 500);
    expect(connectionLines(mounted.container)).toEqual([]);
    await setDeviceOnline(true);
    await flush(STREAM_RECONNECTING_NOTICE_DELAY_MS * 2);
    expect(connectionLines(mounted.container)).toEqual([]);
    await setDeviceOnline(false);
    await flush(STREAM_RECONNECTING_NOTICE_DELAY_MS + 100);
    expect(connectionLines(mounted.container).map((line) => line.textContent)).toEqual([OFFLINE]);
  });

  test("a plain transient failure stays calm as Reconnecting for an update window, then shows its error", async () => {
    const error = unavailable();
    mounted = await renderComponent(<ChatComposer composer={composer({ error })} />);
    await flush(10);
    expect(connectionLines(mounted.container).map((line) => line.textContent)).toEqual([
      RECONNECTING,
    ]);
    expect(failedLines(mounted.container)).toEqual([]);
    await flush(SERVICE_UPDATING_CALM_WINDOW_MS);
    expect(announced(mounted.container)).not.toContain(RECONNECTING);
    const [line] = failedLines(mounted.container);
    expect(line).toContain("temporarily unavailable");
    expect(line).toContain("Reference: edge-1");
  });

  test("a Stop or Steer that failed during an update says so calmly, not that it will reconnect", async () => {
    const action =
      "Opengeni is updating, so that may not have gone through. Try again in a moment.";
    mounted = await renderComponent(
      <ChatComposer composer={composer({ error: markActionFailure(parked()) })} />,
    );
    await flush(10);
    const root = mounted.container;
    expect(updatingLine(root)).toBeNull();
    expect(failedLines(root)).toEqual([]);
    expect(root.textContent).not.toContain("Reference");
    expect(root.querySelector('[role="alert"]')).toBeNull();
    expect(announced(root)).toEqual([action]);
    // It stays until the person acts, however long the update lasts.
    await flush(30 * 60_000);
    expect(announced(root)).toEqual([action]);
  });

  test("a Stop or Steer that failed on a plain outage doesn't blame an update", async () => {
    mounted = await renderComponent(
      <ChatComposer composer={composer({ error: markActionFailure(unavailable()) })} />,
    );
    await flush(10);
    expect(connectionLines(mounted.container)).toEqual([]);
    expect(announced(mounted.container)).toEqual([
      "Couldn't reach Opengeni, so that may not have gone through. Try again in a moment.",
    ]);
  });

  test("a definitive error stays red at once", async () => {
    const error = new OpenGeniApiError(
      400,
      JSON.stringify({ error: { code: "invalid_request", message: "That model is not allowed" } }),
      { mutation: true },
    );
    mounted = await renderComponent(<ChatComposer composer={composer({ error })} />);
    await flush(10);
    expect(updatingLine(mounted.container)).toBeNull();
    expect(failedLines(mounted.container)).toHaveLength(1);
    expect(mounted.container.querySelector('[role="alert"]')).not.toBeNull();
  });
});

describe("queue chip while Opengeni is updating", () => {
  test("a transient queue read failure does not ask for attention until it lasts", async () => {
    mounted = await renderComponent(<SessionChrome queue={queue({ error: unavailable() })} />);
    await flush(10);
    expect(mounted.container.textContent).toContain("1\u00a0queued");
    expect(mounted.container.textContent).not.toContain("needs attention");
    await flush(SERVICE_UPDATING_CALM_WINDOW_MS);
    expect(mounted.container.textContent).toContain("needs attention");
  });

  test("the maintenance marker never asks for attention", async () => {
    const error = new OpenGeniApiError(503, JSON.stringify({ error: "maintenance" }), {
      mutation: false,
    });
    mounted = await renderComponent(<SessionChrome queue={queue({ error })} />);
    await flush(30 * 60_000);
    expect(mounted.container.textContent).toContain("1\u00a0queued");
    expect(mounted.container.textContent).not.toContain("needs attention");
  });

  test("a definitive queue failure asks for attention at once", async () => {
    const error = new OpenGeniApiError(403, "", { mutation: false });
    mounted = await renderComponent(<SessionChrome queue={queue({ error })} />);
    await flush(10);
    expect(mounted.container.textContent).toContain("needs attention");
  });
});

describe("connection notice cause", () => {
  const t = createOpenGeniText();

  test("reads waiting on Opengeni reconnect the composer, and only a maintenance answer says updating", () => {
    const answered = { unavailable: false, maintenance: false };
    const outage = { unavailable: true, maintenance: false };
    const update = { unavailable: true, maintenance: true };
    expect(connectionWaitState([answered, answered])).toEqual({
      reconnecting: false,
      serviceMaintenance: false,
    });
    expect(connectionWaitState([outage, answered])).toEqual({
      reconnecting: true,
      serviceMaintenance: false,
    });
    expect(connectionWaitState([answered, update])).toEqual({
      reconnecting: true,
      serviceMaintenance: true,
    });
    // A maintenance flag on a read that answered says nothing.
    expect(connectionWaitState([{ unavailable: false, maintenance: true }])).toEqual({
      reconnecting: false,
      serviceMaintenance: false,
    });

    const state = { reconnecting: false, serviceMaintenance: false, value: "draft" };
    expect(withConnectionWait(state, [answered])).toBe(state);
    expect(withConnectionWait(state, [outage])).toEqual({
      reconnecting: true,
      serviceMaintenance: false,
      value: "draft",
    });
    // A held send that already saw the maintenance marker keeps saying so.
    expect(withConnectionWait({ ...state, serviceMaintenance: true }, [outage])).toMatchObject({
      serviceMaintenance: true,
    });
  });

  test("names only the cause the app knows: offline first, updating only on maintenance", () => {
    expect(connectionNoticeCause({ online: false, maintenance: true })).toBe("offline");
    expect(connectionNoticeCause({ online: false, maintenance: false })).toBe("offline");
    expect(connectionNoticeCause({ online: true, maintenance: true })).toBe("updating");
    expect(connectionNoticeCause({ online: true, maintenance: false })).toBe("reconnecting");
  });

  test("each cause has its own short line and action notice", () => {
    expect(connectionNotice(t, "updating")).toBe(UPDATING);
    expect(connectionNotice(t, "offline")).toBe(OFFLINE);
    expect(connectionNotice(t, "reconnecting")).toBe(RECONNECTING);
    const actions = (["updating", "offline", "reconnecting"] as const).map((cause) =>
      connectionActionNotice(t, cause),
    );
    expect(new Set(actions).size).toBe(3);
    expect(connectionActionNotice(t, "reconnecting")).not.toMatch(/updating/i);
    expect(connectionActionNotice(t, "offline")).not.toMatch(/updating/i);
  });
});

describe("event stream reconnecting notice", () => {
  type StreamProps = { state: string; initialLoading: boolean };
  const past = STREAM_RECONNECTING_NOTICE_DELAY_MS + 1;

  test("a dropped stream reconnects neutrally, and says updating only on the maintenance marker", async () => {
    type ComposerProps = StreamProps & { serviceUpdating: boolean };
    const idle = { reconnecting: false, serviceMaintenance: false };
    const hook = await renderHook(
      (props: ComposerProps) =>
        useComposerWithStreamState(idle, props.state, props.initialLoading, props.serviceUpdating),
      { state: "live", initialLoading: false, serviceUpdating: false },
    );
    expect(hook.result.current).toBe(idle);
    await hook.rerender({ state: "reconnecting", initialLoading: false, serviceUpdating: false });
    await flush(past);
    expect(hook.result.current).toEqual({ reconnecting: true, serviceMaintenance: false });
    await hook.rerender({ state: "reconnecting", initialLoading: false, serviceUpdating: true });
    expect(hook.result.current).toEqual({ reconnecting: true, serviceMaintenance: true });
    await hook.rerender({ state: "live", initialLoading: false, serviceUpdating: false });
    expect(hook.result.current).toBe(idle);
    await hook.unmount();
  });

  test("a first connection that has not reported live never reads as an update", async () => {
    // A slow open, or a host client that never reports its stream state: the
    // conversation is loaded and nothing has dropped, so nothing is updating.
    const hook = await renderHook(
      (props: StreamProps) => useStreamReconnecting(props.state, props.initialLoading),
      {
        state: "connecting",
        initialLoading: true,
      },
    );
    await hook.rerender({ state: "connecting", initialLoading: false });
    await flush(10 * 60_000);
    expect(hook.result.current).toBe(false);
    await hook.unmount();
  });

  test("a live stream that drops and keeps reconnecting shows the notice, and it clears on recovery", async () => {
    const hook = await renderHook(
      (props: StreamProps) => useStreamReconnecting(props.state, props.initialLoading),
      {
        state: "connecting",
        initialLoading: false,
      },
    );
    await hook.rerender({ state: "live", initialLoading: false });
    // The quiet transient retry restarts the stream as "connecting".
    await hook.rerender({ state: "connecting", initialLoading: false });
    await flush(STREAM_RECONNECTING_NOTICE_DELAY_MS - 100);
    expect(hook.result.current).toBe(false);
    await flush(200);
    expect(hook.result.current).toBe(true);
    await hook.rerender({ state: "live", initialLoading: false });
    expect(hook.result.current).toBe(false);
    await hook.unmount();
  });

  test("a stream the SDK reports as reconnecting shows the notice after the delay", async () => {
    const hook = await renderHook(
      (props: StreamProps) => useStreamReconnecting(props.state, props.initialLoading),
      {
        state: "reconnecting",
        initialLoading: false,
      },
    );
    await flush(past);
    expect(hook.result.current).toBe(true);
    await hook.unmount();
  });

  test("a new initial load forgets the earlier live stream", async () => {
    const hook = await renderHook(
      (props: StreamProps) => useStreamReconnecting(props.state, props.initialLoading),
      {
        state: "live",
        initialLoading: false,
      },
    );
    await hook.rerender({ state: "connecting", initialLoading: true });
    await hook.rerender({ state: "connecting", initialLoading: false });
    await flush(10 * 60_000);
    expect(hook.result.current).toBe(false);
    await hook.unmount();
  });
});
