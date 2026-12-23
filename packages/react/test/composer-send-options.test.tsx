/* ----------------------------------------------------------------------------
   `send(text, { modelContext })`: one message's own hidden context, for
   example the rows a person picked in a host component. It goes with that
   message only and is frozen into it like the composer's extras, so a retry
   sends the same bytes. It never touches the box or the host's `sendExtras`,
   and a send without options is exactly what it was before.
   -------------------------------------------------------------------------- */
import { beforeEach, describe, expect, test } from "bun:test";
import { createElement, useState } from "react";
import {
  OpenGeniApiError,
  type SendMessageInput,
  type SessionEvent,
  type SteerMessageResult,
} from "@opengeni/sdk";

import { useComposer } from "../src/hooks/use-composer";
import { type UseComposerOptions } from "../src/hooks/use-composer/types";
import { ConversationSendProvider, useConversationSend } from "../src/lib/conversation-send";
import { SessionConversation } from "../src/components/session-conversation";
import { fakeClient, fakeTurn, SESSION_ID, WORKSPACE_ID } from "./fake-client";
import { SERVICE_UPDATING_CALM_WINDOW_MS } from "../src/lib/transient-retry";
import {
  actRun,
  flush,
  registerDom,
  renderComponent,
  renderHook,
  withVirtualClock,
} from "./render-hook";

registerDom({ clock: "real" });

let sessionId = crypto.randomUUID();
beforeEach(() => {
  sessionId = crypto.randomUUID();
});

const POLICY = {
  model: "model-x",
  reasoningEffort: "medium" as const,
  latencyMode: "standard" as const,
};

function accepted(input: SendMessageInput, sequence: number): SessionEvent {
  return {
    id: crypto.randomUUID(),
    workspaceId: WORKSPACE_ID,
    sessionId,
    sequence,
    type: "user.message",
    payload: { text: input.text },
    clientEventId: input.clientEventId ?? null,
    occurredAt: new Date().toISOString(),
  } as SessionEvent;
}

function lostReply(): OpenGeniApiError {
  return new OpenGeniApiError(0, "", {
    code: "network_error",
    retryable: true,
    outcomeUnknown: true,
    mutation: true,
  });
}

/** A server that records every send and steer it receives. */
function recordingServer(options: { loseFirstReply?: boolean } = {}) {
  const sent: SendMessageInput[] = [];
  const steered: SendMessageInput[] = [];
  let lose = options.loseFirstReply === true;
  const client = fakeClient({
    sendMessage: async (_workspaceId, _sessionId, input) => {
      const request = typeof input === "string" ? { text: input } : input;
      sent.push(structuredClone(request));
      if (lose) {
        lose = false;
        throw lostReply();
      }
      return accepted(request, sent.length);
    },
    steerMessage: async (_workspaceId, _sessionId, input) => {
      const request = typeof input === "string" ? { text: input } : input;
      steered.push(structuredClone(request));
      const turn = fakeTurn();
      return {
        accepted: accepted(request, 10 + steered.length),
        turn,
        receipt: {
          id: crypto.randomUUID(),
          action: "prompt.steer",
          operationKey: request.clientEventId ?? crypto.randomUUID(),
          targetSessionId: sessionId,
          targetTurnId: turn.id,
          appliedControlRevision: null,
          appliedQueueVersion: null,
          appliedTurnVersion: null,
          appliedDraftRevision: null,
          createdAt: new Date().toISOString(),
        },
        routing: "accepted_for_steering",
        interruptionCount: 0,
        replay: false,
      } as SteerMessageResult;
    },
  });
  return { client, sent, steered };
}

async function mount(
  server: ReturnType<typeof recordingServer>,
  options: Partial<UseComposerOptions> = {},
) {
  const hook = await renderHook(
    () =>
      useComposer(sessionId, {
        client: server.client,
        workspaceId: WORKSPACE_ID,
        draftPersistence: "disabled",
        initialPolicy: POLICY,
        ...options,
      }),
    undefined,
  );
  await flush(20);
  return hook;
}

/** A send's bytes without the per-message key every send gets. */
function withoutKey(input: SendMessageInput): Omit<SendMessageInput, "clientEventId"> {
  const { clientEventId: _key, ...rest } = input;
  return rest;
}

describe("send(text, { modelContext })", () => {
  test("applies to that message only and leaves the box and the host's extras alone", async () => {
    const server = recordingServer();
    const hook = await mount(server, { sendExtras: { modelContext: "host context" } });
    try {
      await actRun(() => hook.result.current.setValue("my own draft"));
      expect(
        await actRun(() =>
          hook.result.current.send("Ship the picked orders", { modelContext: "picked: A-1, A-2" }),
        ),
      ).toBe(true);
      await flush(50);
      // The person's own draft is untouched by a message sent with its own text.
      expect(hook.result.current.value).toBe("my own draft");
      expect(await actRun(() => hook.result.current.send("Thanks"))).toBe(true);
      await flush(50);
      expect(server.sent.map((input) => [input.text, input.modelContext])).toEqual([
        ["Ship the picked orders", "picked: A-1, A-2"],
        ["Thanks", "host context"],
      ]);
    } finally {
      await hook.unmount();
    }
  });

  test("a send without options sends exactly what it sent before", async () => {
    for (const sendExtras of [undefined, { modelContext: "host context" }]) {
      const server = recordingServer();
      const hook = await mount(server, sendExtras ? { sendExtras } : {});
      try {
        await actRun(() => hook.result.current.send("Hello"));
        await flush(50);
        await actRun(() => hook.result.current.send("Hello", {}));
        await flush(50);
        await actRun(() => hook.result.current.send("Hello", { modelContext: undefined }));
        await flush(50);
        expect(server.sent).toHaveLength(3);
        const [plain, empty, unset] = server.sent.map(withoutKey);
        expect(JSON.stringify(empty)).toBe(JSON.stringify(plain));
        expect(JSON.stringify(unset)).toBe(JSON.stringify(plain));
        if (sendExtras) {
          expect(plain?.modelContext).toBe("host context");
        } else {
          expect(plain && "modelContext" in plain).toBe(false);
        }
      } finally {
        await hook.unmount();
      }
    }
  });

  test("a retry sends the same bytes, even after the host's context changed", async () =>
    await withVirtualClock(async () => {
      const server = recordingServer({ loseFirstReply: true });
      let hostContext = "first record";
      const hook = await mount(server, { sendExtras: () => ({ modelContext: hostContext }) });
      try {
        await actRun(() => hook.result.current.send("Ship A-1", { modelContext: "picked: A-1" }));
        await flush(40);
        hostContext = "another record";
        // An unconfirmed send is retried on its own; once it gives up, the
        // person's Retry sends it again.
        await flush(SERVICE_UPDATING_CALM_WINDOW_MS + 10_000);
        const unconfirmed = (hook.result.current.optimisticMessages ?? []).find(
          (message) => message.text === "Ship A-1",
        );
        if (unconfirmed?.state === "failed") {
          await actRun(() =>
            hook.result.current.retryOptimisticMessage!(unconfirmed.clientEventId),
          );
          await flush(50);
        }
        expect(server.sent.length).toBeGreaterThanOrEqual(2);
        expect(server.sent[0]?.modelContext).toBe("picked: A-1");
        for (const retry of server.sent.slice(1)) {
          expect(JSON.stringify(retry)).toBe(JSON.stringify(server.sent[0]));
        }
      } finally {
        await hook.unmount();
      }
    }));

  test("Steer and the busy Send carry it too", async () => {
    const server = recordingServer();
    const hook = await mount(server, {
      busySend: "steer",
      // The agent is working: Send takes the busy path.
      sendDestination: () => "queue",
      sendExtras: { modelContext: "host context" },
    });
    try {
      await actRun(() => hook.result.current.steer("Use B instead", { modelContext: "picked: B" }));
      await flush(50);
      await actRun(() => hook.result.current.send("And C", { modelContext: "picked: C" }));
      await flush(50);
      await actRun(() => hook.result.current.send("Go on"));
      await flush(50);
      expect(server.steered.map((input) => [input.text, input.modelContext])).toEqual([
        ["Use B instead", "picked: B"],
        ["And C", "picked: C"],
        ["Go on", "host context"],
      ]);
    } finally {
      await hook.unmount();
    }
  });

  test("sendToQueue carries it", async () => {
    const server = recordingServer();
    const hook = await mount(server, { sendExtras: { modelContext: "host context" } });
    try {
      await actRun(() => hook.result.current.sendToQueue!("Later: A-3", { modelContext: "A-3" }));
      await flush(50);
      expect(server.sent.map((input) => [input.text, input.modelContext])).toEqual([
        ["Later: A-3", "A-3"],
      ]);
    } finally {
      await hook.unmount();
    }
  });

  test("the person's annotations in the box go with it, and an unfinished one blocks it", async () => {
    const server = recordingServer();
    const hook = await mount(server);
    const source = {
      kind: "user_message" as const,
      eventId: crypto.randomUUID(),
      eventType: "user.message" as const,
      sequence: 1,
      turnId: null,
      startOffset: 0,
      endOffset: 5,
      contextBefore: "",
      contextAfter: " world",
    };
    const finished = { id: crypto.randomUUID(), source, quote: "hello", note: "Check this." };
    const unfinished = { id: crypto.randomUUID(), source, quote: "world", note: "" };
    try {
      await actRun(() => hook.result.current.setValue("my own draft"));
      await actRun(() => hook.result.current.addAnnotation?.(finished));
      expect(
        await actRun(() => hook.result.current.send("Ship A-1", { modelContext: "picked: A-1" })),
      ).toBe(true);
      await flush(50);
      expect(server.sent.map((input) => [input.text, input.annotations])).toEqual([
        ["Ship A-1", [finished]],
      ]);
      // The box keeps its draft and its annotation.
      expect(hook.result.current.value).toBe("my own draft");
      expect(hook.result.current.annotations).toEqual([finished]);

      await actRun(() => hook.result.current.addAnnotation?.(unfinished));
      expect(
        await actRun(() => hook.result.current.send("Ship A-2", { modelContext: "picked: A-2" })),
      ).toBe(false);
      await flush(50);
      expect(server.sent).toHaveLength(1);
    } finally {
      await hook.unmount();
    }
  });
});

describe("useConversationSend", () => {
  function Probe() {
    const send = useConversationSend();
    const [result, setResult] = useState("idle");
    return createElement(
      "button",
      {
        type: "button",
        "data-probe": send ? "can-send" : "no-send",
        onClick: () => {
          void send?.("Ship 2 orders", { modelContext: "picked: A-1, A-2" }).then((ok) =>
            setResult(ok ? "sent" : "refused"),
          );
        },
      },
      result,
    );
  }

  test("is undefined outside a conversation and the provider's send inside it", async () => {
    const calls: unknown[][] = [];
    const outside = await renderComponent(createElement(Probe));
    const inside = await renderComponent(
      createElement(
        ConversationSendProvider,
        {
          send: async (...args: unknown[]) => {
            calls.push(args);
            return true;
          },
        },
        createElement(Probe),
      ),
    );
    try {
      expect(outside.container.querySelector("[data-probe]")?.getAttribute("data-probe")).toBe(
        "no-send",
      );
      const button = inside.container.querySelector<HTMLButtonElement>("[data-probe]")!;
      expect(button.getAttribute("data-probe")).toBe("can-send");
      await actRun(() => button.click());
      await flush(10);
      expect(calls).toEqual([["Ship 2 orders", { modelContext: "picked: A-1, A-2" }]]);
      expect(button.textContent).toBe("sent");
    } finally {
      await outside.unmount();
      await inside.unmount();
    }
  });

  for (const status of ["idle", "cancelled"] as const) {
    test(`SessionConversation gives a host component in the timeline its Send (${status} chat)`, async () => {
      const sent: SendMessageInput[] = [];
      const client = fakeClient({
        getSession: async () => ({ id: SESSION_ID, status }) as never,
        listEvents: async () =>
          [
            {
              id: crypto.randomUUID(),
              workspaceId: WORKSPACE_ID,
              sessionId: SESSION_ID,
              sequence: 1,
              type: "user.message",
              payload: { text: "Show my open orders" },
              occurredAt: "2026-12-01T08:00:00Z",
            },
          ] as never,
        sendMessage: async (_workspaceId, _sessionId, input) => {
          const request = typeof input === "string" ? { text: input } : input;
          sent.push(request);
          return accepted(request, 2);
        },
        streamEvents: async function* (_workspace, _session, options) {
          await new Promise<void>((resolve) =>
            options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          yield* [];
        },
      });
      const view = await renderComponent(
        createElement(SessionConversation, {
          sessionId: SESSION_ID,
          client,
          workspaceId: WORKSPACE_ID,
          renderMessageText: () => createElement(Probe),
        } as never),
      );
      try {
        await flush(80);
        const button = view.container.querySelector<HTMLButtonElement>("[data-probe]");
        expect(button).not.toBeNull();
        if (status === "cancelled") {
          expect(button!.getAttribute("data-probe")).toBe("no-send");
          return;
        }
        expect(button!.getAttribute("data-probe")).toBe("can-send");
        await actRun(() => button!.click());
        await flush(80);
        expect(sent.map((input) => [input.text, input.modelContext])).toEqual([
          ["Ship 2 orders", "picked: A-1, A-2"],
        ]);
      } finally {
        await view.unmount();
      }
    });
  }
});
