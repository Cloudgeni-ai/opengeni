import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { OpenGeniApiError, type EffectiveSessionControl, type OpenGeniClient } from "@opengeni/sdk";

import { ChatComposer } from "../src/components/chat-composer";
import { useComposer } from "../src/hooks/use-composer";
import { type ComposerState } from "../src/hooks/use-composer/types";
import { fakeClient, SESSION_ID, WORKSPACE_ID } from "./fake-client";
import {
  flush,
  registerDom,
  renderComponent,
  renderHook,
  type RenderedComponent,
} from "./render-hook";

registerDom();

/*
  Stop asks before it ends more than the chat's own reply, but only where
  the host opts in (`confirmStopBeyondReply`). Everywhere else Stop stops
  everything at once, as it always did.
*/

let mounted: RenderedComponent | null = null;

afterEach(async () => {
  if (mounted) {
    const current = mounted;
    mounted = null;
    await current.unmount();
  }
});

const active: EffectiveSessionControl = {
  state: "active",
  controlVersion: 0,
  controlEtag: "active",
  directState: "active",
  primaryBlocker: null,
  additionalBlockerCount: 0,
  blockers: [],
  resumeOptions: [],
  override: null,
  settlement: null,
};

function stopped() {
  return {
    receipt: {
      id: crypto.randomUUID(),
      action: "session.stop",
      operationKey: crypto.randomUUID(),
      targetSessionId: SESSION_ID,
      targetTurnId: null,
      appliedControlRevision: 1,
      appliedQueueVersion: null,
      appliedTurnVersion: null,
      appliedDraftRevision: null,
      createdAt: new Date().toISOString(),
    },
    effectiveControl: active,
    interruptionCount: 1,
    wakeCount: 0,
    cancelledSessionCount: 0,
    cancelledTurnCount: 0,
  };
}

/** The server's answer to a reply-only Stop in a chat with 6 working agents and 2 commands. */
function needsConfirmation(): OpenGeniApiError {
  return new OpenGeniApiError(
    409,
    JSON.stringify({
      code: "stop_needs_confirmation",
      message: "Stop would also end 6 working sub-chats and 2 running background commands.",
      details: { subSessionCount: 6, backgroundCommandCount: 2 },
    }),
    { mutation: true },
  );
}

/** A server holding a working tree, or only the chat's own reply. */
function server(tree: boolean) {
  const requests: Array<{ expectOnlyReply?: boolean | undefined }> = [];
  const stopSession: OpenGeniClient["stopSession"] = async (_workspaceId, _sessionId, request) => {
    requests.push({ ...(request?.expectOnlyReply ? { expectOnlyReply: true } : {}) });
    if (tree && request?.expectOnlyReply) throw needsConfirmation();
    return stopped() as never;
  };
  const client = Object.assign(fakeClient({}), { stopSession });
  return { client, requests };
}

async function inAct(run: () => Promise<unknown> | unknown): Promise<void> {
  await act(async () => {
    await run();
  });
}

describe("the composer's Stop", () => {
  test("by default stops everything in one request and never asks", async () => {
    const { client, requests } = server(true);
    const hook = await renderHook(
      () => useComposer(SESSION_ID, { client, workspaceId: WORKSPACE_ID }),
      undefined,
    );
    await flush();
    await inAct(() => hook.result.current.stop?.());
    expect(requests).toEqual([{}]);
    expect(hook.result.current.stopConfirmation ?? null).toBeNull();
    expect(hook.result.current.error).toBeNull();
    await hook.unmount();
  });

  test("opted in, a lone reply still stops in one request with no confirmation", async () => {
    const { client, requests } = server(false);
    const hook = await renderHook(
      () =>
        useComposer(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          confirmStopBeyondReply: true,
        }),
      undefined,
    );
    await flush();
    let accepted: unknown;
    await inAct(async () => {
      accepted = await hook.result.current.stop?.();
    });
    expect(accepted).toBe(true);
    expect(requests).toEqual([{ expectOnlyReply: true }]);
    expect(hook.result.current.stopConfirmation ?? null).toBeNull();
    await hook.unmount();
  });

  test("opted in, a working tree asks with its counts; Cancel stops nothing, Confirm stops it all", async () => {
    const { client, requests } = server(true);
    const hook = await renderHook(
      () =>
        useComposer(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          confirmStopBeyondReply: true,
        }),
      undefined,
    );
    await flush();
    let accepted: unknown;
    await inAct(async () => {
      accepted = await hook.result.current.stop?.();
    });
    // Nothing stopped: the server refused the reply-only Stop.
    expect(accepted).toBe(false);
    expect(hook.result.current.stopConfirmation).toEqual({ agentCount: 6, commandCount: 2 });
    expect(hook.result.current.error).toBeNull();

    await inAct(() => hook.result.current.cancelStopConfirmation?.());
    expect(hook.result.current.stopConfirmation ?? null).toBeNull();
    expect(requests).toEqual([{ expectOnlyReply: true }]);

    await inAct(() => hook.result.current.stop?.());
    expect(hook.result.current.stopConfirmation).toEqual({ agentCount: 6, commandCount: 2 });
    await inAct(async () => {
      accepted = await hook.result.current.confirmStop?.();
    });
    expect(accepted).toBe(true);
    // Confirming is a plain Stop: everything the chat started ends.
    expect(requests).toEqual([{ expectOnlyReply: true }, { expectOnlyReply: true }, {}]);
    expect(hook.result.current.stopConfirmation ?? null).toBeNull();
    await hook.unmount();
  });
});

function composer(
  spy: { stops: number; confirms: number; cancels: number },
  confirmation: { agentCount: number; commandCount: number } | null,
): ComposerState {
  return {
    value: "",
    setValue: () => {},
    hasDraftContent: () => false,
    send: async () => true,
    steer: async () => true,
    sending: false,
    canSend: false,
    working: true,
    pause: async () => {},
    pausing: false,
    stop: async () => {
      spy.stops += 1;
      return true;
    },
    stopping: false,
    stopConfirmation: confirmation,
    confirmStop: async () => {
      spy.confirms += 1;
      return true;
    },
    cancelStopConfirmation: () => {
      spy.cancels += 1;
    },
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
  };
}

function dialog(): HTMLElement | null {
  return mounted!.container.querySelector<HTMLElement>('[data-testid="stop-confirm"]');
}

function plain(text: string | null | undefined): string {
  return (text ?? "").replace(/\u00a0/g, " ");
}

describe("the Stop confirmation in the composer", () => {
  test("is not shown for a plain Stop, which stops at once", async () => {
    const spy = { stops: 0, confirms: 0, cancels: 0 };
    mounted = await renderComponent(
      <ChatComposer composer={composer(spy, null)} effectiveControl={active} />,
    );
    expect(dialog()).toBeNull();
    await act(async () =>
      mounted!.container
        .querySelector<HTMLButtonElement>('button[data-analytics-action="stop"]')
        ?.click(),
    );
    expect(spy.stops).toBe(1);
    expect(dialog()).toBeNull();
  });

  test("names what Stop would end; Escape and Cancel keep it, Stop ends it", async () => {
    const spy = { stops: 0, confirms: 0, cancels: 0 };
    mounted = await renderComponent(
      <ChatComposer
        composer={composer(spy, { agentCount: 6, commandCount: 2 })}
        effectiveControl={active}
      />,
    );
    const bar = dialog();
    expect(bar?.getAttribute("role")).toBe("alertdialog");
    expect(bar?.getAttribute("aria-label")).toBe("Confirm stop");
    // Counts keep a no-break space before their noun so they never wrap apart.
    expect(plain(bar?.textContent)).toContain("Stop this chat, 6 agents and 2 commands?");

    await act(async () => {
      bar?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(spy.cancels).toBe(1);
    expect(spy.stops + spy.confirms).toBe(0);

    const buttons = [...(bar?.querySelectorAll("button") ?? [])];
    const cancel = buttons.find((button) => button.textContent === "Cancel");
    const confirm = buttons.find((button) => button.textContent === "Stop");
    await act(async () => cancel?.click());
    expect(spy.cancels).toBe(2);
    expect(spy.stops + spy.confirms).toBe(0);

    // A click landing just as the question appears (a double press) is ignored.
    await new Promise((resolve) => setTimeout(resolve, 400));
    await act(async () => confirm?.click());
    expect(spy.confirms).toBe(1);
    expect(spy.stops).toBe(0);
  });

  test("one agent or one command reads in the singular", async () => {
    const spy = { stops: 0, confirms: 0, cancels: 0 };
    mounted = await renderComponent(
      <ChatComposer
        composer={composer(spy, { agentCount: 1, commandCount: 0 })}
        effectiveControl={active}
      />,
    );
    expect(plain(dialog()?.textContent)).toContain("Stop this chat and 1 agent?");
  });
});

describe("Stop during a voice call", () => {
  function stopButton(): HTMLButtonElement | null {
    return mounted!.container.querySelector<HTMLButtonElement>(
      'button[data-analytics-action="stop"]',
    );
  }

  test("hides while the call is on and comes back when it ends, with work still running", async () => {
    const spy = { stops: 0, confirms: 0, cancels: 0 };
    const render = (callActive: boolean) => (
      <ChatComposer
        composer={composer(spy, null)}
        effectiveControl={active}
        running
        callActive={callActive}
      />
    );
    // Work runs, no call yet: Stop is there.
    mounted = await renderComponent(render(false));
    expect(stopButton()).not.toBeNull();
    // A call starts (or reconnects) while work runs: no Stop at all.
    await mounted.rerender(render(true));
    expect(stopButton()).toBeNull();
    expect(mounted.container.querySelector("[data-og-composer-stop]")).toBeNull();
    // The call ends or fails while work runs: Stop is back and still stops.
    await mounted.rerender(render(false));
    await act(async () => stopButton()?.click());
    expect(spy.stops).toBe(1);
  });

  test("a call going live dismisses a waiting Stop question without stopping", async () => {
    const spy = { stops: 0, confirms: 0, cancels: 0 };
    const render = (callActive: boolean) => (
      <ChatComposer
        composer={composer(spy, { agentCount: 6, commandCount: 2 })}
        effectiveControl={active}
        running
        callActive={callActive}
      />
    );
    mounted = await renderComponent(render(false));
    expect(dialog()).not.toBeNull();
    await mounted.rerender(render(true));
    expect(spy.cancels).toBe(1);
    expect(spy.stops + spy.confirms).toBe(0);
  });
});
