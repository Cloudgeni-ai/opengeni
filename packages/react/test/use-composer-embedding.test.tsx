import { describe, expect, test } from "bun:test";
import type { SendMessageInput, SessionEvent } from "@opengeni/sdk";
import { OpenGeniApiError } from "@opengeni/sdk";
import { startTransition, useState } from "react";
import { flushSync } from "react-dom";

import { useComposer } from "../src/hooks/use-composer";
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

registerDom();

describe("useComposer embedding policy", () => {
  test("uncertain delivery keeps its bounded support reference across remount without storing diagnostics", async () =>
    // A dropped transport is held as an update for a while; this is the one
    // that outlasts it and is reported.
    await withVirtualClock(async () => {
      const sessionId = crypto.randomUUID();
      const error = new OpenGeniApiError(0, "private diagnostic body", {
        code: "network_error",
        retryable: true,
        outcomeUnknown: true,
        correlationId: "support-reference",
        displayMessage: "Opengeni private transport diagnostic",
      });
      const client = fakeClient({
        sendMessage: async () => {
          throw error;
        },
      });
      const render = () =>
        renderHook(
          () =>
            useComposer(sessionId, {
              client,
              workspaceId: WORKSPACE_ID,
              draftPersistence: "disabled",
              initialPolicy: {
                model: "host-default",
                reasoningEffort: "medium",
                latencyMode: "standard",
              },
            }),
          undefined,
        );
      const initial = await render();
      await actRun(() => initial.result.current.setValue("Keep this message"));
      await actRun(() => initial.result.current.send());
      await flush(40);
      expect(initial.result.current.optimisticMessages?.[0]).toMatchObject({
        state: "sending",
        outcomeUnknown: true,
      });
      expect(initial.result.current.reconnecting).toBe(true);
      await flush(SERVICE_UPDATING_CALM_WINDOW_MS + 10_000);
      expect(initial.result.current.reconnecting).toBe(false);
      expect(initial.result.current.optimisticMessages?.[0]).toMatchObject({
        state: "failed",
        outcomeUnknown: true,
        correlationId: "support-reference",
      });
      await initial.unmount();
      const remounted = await render();
      try {
        await flush(40);
        expect(remounted.result.current.optimisticMessages?.[0]?.error).toContain(
          "Reference: support-reference.",
        );
        expect(remounted.result.current.optimisticMessages?.[0]?.error).toContain(
          "Check its status before retrying",
        );
        const stored = Array.from({ length: sessionStorage.length }, (_, index) =>
          sessionStorage.getItem(sessionStorage.key(index)!),
        ).join("\n");
        expect(stored).not.toContain("private diagnostic body");
        expect(stored).not.toContain("Opengeni private transport diagnostic");
      } finally {
        await remounted.unmount();
      }
    }));
  test("refused-message Edit preserves attachments and annotations without overwriting a newer draft", async () => {
    const sessionId = crypto.randomUUID();
    const resource = { kind: "file" as const, fileId: crypto.randomUUID() };
    const annotation = {
      id: crypto.randomUUID(),
      source: {
        kind: "user_message" as const,
        eventId: crypto.randomUUID(),
        eventType: "user.message" as const,
        sequence: 2,
        turnId: null,
        startOffset: 0,
        endOffset: 5,
        contextBefore: "",
        contextAfter: " world",
      },
      quote: "hello",
      note: "Keep this exact source.",
    };
    let attempts = 0;
    const client = fakeClient({
      sendMessage: async () => {
        attempts += 1;
        throw new OpenGeniApiError(402, "", {
          code: "payment_required",
          displayMessage: "Insufficient credits",
          retryable: false,
          outcomeUnknown: false,
        });
      },
    });
    const render = () =>
      renderHook(
        () =>
          useComposer(sessionId, {
            client,
            workspaceId: WORKSPACE_ID,
            draftPersistence: "disabled",
            initialPolicy: {
              model: "paid-model",
              reasoningEffort: "medium",
              latencyMode: "standard",
            },
          }),
        undefined,
      );
    const hook = await render();
    await actRun(() => {
      hook.result.current.setValue("read my attachment");
      hook.result.current.applyDraft({
        revision: 0,
        text: "read my attachment",
        resources: [resource],
        annotations: [annotation],
        model: "paid-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sourceTurnId: null,
        sourceTurnVersion: null,
        updatedAt: new Date().toISOString(),
      });
    });
    await actRun(() => hook.result.current.send());
    await flush();
    const refused = hook.result.current.optimisticMessages![0]!;
    expect(refused).toMatchObject({ state: "failed", retryable: false, outcomeUnknown: false });
    const staleEdit = hook.result.current.restoreOptimisticMessage!;
    await actRun(() => hook.result.current.setValue("newer unsent draft"));
    expect(hook.result.current.restoreOptimisticMessage).toBeUndefined();
    await actRun(() => staleEdit(refused.clientEventId));
    expect(hook.result.current.value).toBe("newer unsent draft");
    expect(hook.result.current.optimisticMessages).toHaveLength(1);
    await actRun(() => hook.result.current.setValue(""));
    await actRun(() => hook.result.current.setModel("another-allowed-model"));
    await hook.unmount();

    const remounted = await render();
    expect(remounted.result.current.optimisticMessages![0]).toMatchObject({
      state: "failed",
      retryable: false,
      resources: [resource],
      annotations: [annotation],
    });
    await actRun(() => remounted.result.current.setModel("another-allowed-model"));
    await actRun(() => remounted.result.current.restoreOptimisticMessage?.(refused.clientEventId));
    expect(remounted.result.current.value).toBe("read my attachment");
    expect(remounted.result.current.restoredResources).toEqual([resource]);
    expect(remounted.result.current.annotations).toEqual([annotation]);
    expect(remounted.result.current.policy?.model).toBe("another-allowed-model");
    expect(remounted.result.current.optimisticMessages).toEqual([]);
    expect(attempts).toBe(1);
    await remounted.unmount();
  });

  test("a synchronous host render cannot project an older composer state lane", async () => {
    const projectedValues: string[] = [];
    let setComposerValue!: (value: string) => void;
    let forceHostRender!: () => void;

    function Harness() {
      const [, setHostRevision] = useState(0);
      const composer = useComposer(SESSION_ID, {
        client: fakeClient({}),
        workspaceId: WORKSPACE_ID,
        draftPersistence: "disabled",
        initialPolicy: {
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
        },
      });
      projectedValues.push(composer.value);
      setComposerValue = composer.setValue;
      forceHostRender = () => setHostRevision((revision) => revision + 1);
      return null;
    }

    const rendered = await renderComponent(<Harness />);
    projectedValues.length = 0;
    await actRun(() => {
      startTransition(() => setComposerValue("alpha Xbeta gamma"));
      flushSync(forceHostRender);
    });

    expect(projectedValues).not.toContain("");
    expect(projectedValues.at(-1)).toBe("alpha Xbeta gamma");
    await rendered.unmount();
  });

  test("ordinary Send clears the draft immediately and preserves rapid messages through handoff", async () => {
    const sessionId = crypto.randomUUID();
    const attempts: SendMessageInput[] = [];
    const acceptedEvents: SessionEvent[] = [];
    let releaseFirst!: () => void;
    const firstPending = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const client = fakeClient({
      sendMessage: async (_workspaceId, _sessionId, input) => {
        const submitted = typeof input === "string" ? { text: input } : input;
        attempts.push(submitted);
        if (attempts.length === 1) await firstPending;
        const accepted: SessionEvent = {
          id: crypto.randomUUID(),
          workspaceId: WORKSPACE_ID,
          sessionId,
          sequence: attempts.length,
          type: "user.message",
          clientEventId: submitted.clientEventId,
          payload: submitted,
          occurredAt: new Date().toISOString(),
        };
        acceptedEvents.push(accepted);
        return accepted;
      },
    });
    const hook = await renderHook(
      (events: SessionEvent[]) =>
        useComposer(sessionId, {
          client,
          workspaceId: WORKSPACE_ID,
          draftPersistence: "disabled",
          initialPolicy: {
            model: "scripted-model",
            reasoningEffort: "medium",
            latencyMode: "standard",
          },
          events,
        }),
      [] as SessionEvent[],
    );

    await actRun(() => hook.result.current.setValue("first"));
    expect(await actRun(() => hook.result.current.send())).toBe(true);
    expect(hook.result.current.value).toBe("");
    expect(hook.result.current.optimisticMessages).toMatchObject([
      { text: "first", state: "sending" },
    ]);

    await actRun(() => hook.result.current.setValue("second"));
    expect(await actRun(() => hook.result.current.send())).toBe(true);
    expect(hook.result.current.value).toBe("");
    const optimistic = hook.result.current.optimisticMessages ?? [];
    expect(optimistic.map((message) => message.text)).toEqual(["first", "second"]);
    expect(new Set(optimistic.map((message) => message.clientEventId)).size).toBe(2);
    expect(attempts.map((attempt) => attempt.text)).toEqual(["first"]);

    releaseFirst();
    await flush();
    expect(attempts.map((attempt) => attempt.text)).toEqual(["first", "second"]);

    expect(acceptedEvents).toHaveLength(2);
    const accepted = acceptedEvents;
    await hook.rerender([accepted[0]!]);
    expect(hook.result.current.optimisticMessages?.map((message) => message.text)).toEqual([
      "first",
      "second",
    ]);
    const started = accepted.map((event, index) => ({
      id: crypto.randomUUID(),
      workspaceId: WORKSPACE_ID,
      sessionId,
      sequence: accepted.length + index + 1,
      type: "turn.started" as const,
      turnId: crypto.randomUUID(),
      clientEventId: null,
      payload: { triggerEventId: event.id },
      occurredAt: new Date().toISOString(),
    }));
    await hook.rerender([accepted[0]!, started[0]!]);
    expect(hook.result.current.optimisticMessages?.map((message) => message.text)).toEqual([
      "second",
    ]);
    await hook.rerender([...accepted, started[0]!]);
    expect(hook.result.current.optimisticMessages?.map((message) => message.text)).toEqual([
      "second",
    ]);
    await hook.rerender([...accepted, ...started]);
    expect(hook.result.current.optimisticMessages).toEqual([]);
    await hook.unmount();
  });

  test("ordinary Send clears its local draft before the host submission callback", async () => {
    const draftVisibilityOnSubmitted: boolean[] = [];
    let readDraftContent = () => true;
    const client = fakeClient({
      sendMessage: async (_workspaceId, _sessionId, input) => ({
        id: crypto.randomUUID(),
        workspaceId: WORKSPACE_ID,
        sessionId: SESSION_ID,
        sequence: 1,
        type: "user.message",
        clientEventId: typeof input === "string" ? undefined : input.clientEventId,
        payload: input,
        occurredAt: new Date().toISOString(),
      }),
    });
    const hook = await renderHook(
      () =>
        useComposer(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          draftPersistence: "disabled",
          initialPolicy: {
            model: "scripted-model",
            reasoningEffort: "medium",
            latencyMode: "standard",
          },
          onSubmitted: () => {
            draftVisibilityOnSubmitted.push(readDraftContent());
          },
        }),
      undefined,
    );
    readDraftContent = () => hook.result.current.hasDraftContent();

    await actRun(() => hook.result.current.setValue("submitted once"));
    expect(await actRun(() => hook.result.current.send())).toBe(true);

    expect(draftVisibilityOnSubmitted).toEqual([false]);
    expect(hook.result.current.value).toBe("");
    await hook.unmount();
  });

  test("annotation-only send preserves structured source data and clears on acceptance", async () => {
    const sent: unknown[] = [];
    const client = fakeClient({
      sendMessage: async (_workspaceId, _sessionId, input) => {
        sent.push(input);
        return {
          id: crypto.randomUUID(),
          workspaceId: WORKSPACE_ID,
          sessionId: SESSION_ID,
          sequence: 1,
          type: "user.message",
          payload: input,
          occurredAt: new Date().toISOString(),
        };
      },
    });
    const hook = await renderHook(
      () =>
        useComposer(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          draftPersistence: "disabled",
          initialPolicy: {
            model: "scripted-model",
            reasoningEffort: "medium",
            latencyMode: "standard",
          },
        }),
      undefined,
    );
    await actRun(() =>
      hook.result.current.addAnnotation?.({
        id: "00000000-0000-4000-8000-000000000601",
        source: {
          kind: "user_message",
          eventId: "00000000-0000-4000-8000-000000000602",
          eventType: "user.message",
          sequence: 2,
          turnId: null,
          startOffset: 0,
          endOffset: 5,
          contextBefore: "",
          contextAfter: " world",
        },
        quote: "hello",
        note: "Use this exact source.",
      }),
    );
    expect(hook.result.current.canSend).toBe(true);
    expect(await actRun(() => hook.result.current.send())).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      text: "",
      annotations: [
        {
          quote: "hello",
          note: "Use this exact source.",
          source: { eventId: "00000000-0000-4000-8000-000000000602" },
        },
      ],
    });
    expect(hook.result.current.annotations).toEqual([]);
    await hook.unmount();
  });

  test("incomplete annotation notes keep Send disabled", async () => {
    const hook = await renderHook(
      () =>
        useComposer(SESSION_ID, {
          client: fakeClient({}),
          workspaceId: WORKSPACE_ID,
          draftPersistence: "disabled",
          initialPolicy: {
            model: "scripted-model",
            reasoningEffort: "medium",
            latencyMode: "standard",
          },
        }),
      undefined,
    );
    await actRun(() =>
      hook.result.current.addAnnotation?.({
        id: "00000000-0000-4000-8000-000000000611",
        source: {
          kind: "user_message",
          eventId: "00000000-0000-4000-8000-000000000612",
          eventType: "user.message",
          sequence: 2,
          turnId: null,
          startOffset: 0,
          endOffset: 5,
          contextBefore: "",
          contextAfter: "",
        },
        quote: "hello",
        note: "",
      }),
    );
    expect(hook.result.current.canSend).toBe(false);
    expect(hook.result.current.annotationReviewTargetId).toBe(
      "00000000-0000-4000-8000-000000000611",
    );
    await actRun(() => hook.result.current.clearAnnotationReviewTarget?.());
    await actRun(() => hook.result.current.requestAnnotationReview?.());
    expect(hook.result.current.annotationReviewTargetId).toBe(
      "00000000-0000-4000-8000-000000000611",
    );
    expect(await actRun(() => hook.result.current.send())).toBe(false);
    await hook.unmount();
  });

  test("a local draft steers without remote draft state or a picked policy", async () => {
    const steerCalls: SendMessageInput[] = [];
    const client = fakeClient({
      steerMessage: async (_workspaceId, _sessionId, input) => {
        if (typeof input === "string") throw new Error("Expected a structured input");
        steerCalls.push(input);
        const turn = fakeTurn();
        return {
          accepted: {
            id: crypto.randomUUID(),
            workspaceId: WORKSPACE_ID,
            sessionId: SESSION_ID,
            sequence: 1,
            type: "user.message",
            payload: { text: input.text },
            occurredAt: new Date().toISOString(),
            clientEventId: input.clientEventId ?? null,
          },
          turn,
          receipt: {
            id: crypto.randomUUID(),
            action: "session.steer",
            operationKey: input.clientEventId!,
            targetSessionId: SESSION_ID,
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
        };
      },
    });
    const hook = await renderHook(
      () =>
        useComposer(SESSION_ID, { client, workspaceId: WORKSPACE_ID, draftPersistence: "local" }),
      undefined,
    );
    try {
      await actRun(() => hook.result.current.setValue("Change direction"));
      expect(await actRun(() => hook.result.current.steer())).toBe(true);
      expect(steerCalls).toHaveLength(1);
      expect(steerCalls[0]).toMatchObject({ text: "Change direction" });
      expect(steerCalls[0]).not.toHaveProperty("expectedDraftRevision");
      expect(steerCalls[0]).not.toHaveProperty("model");
      expect(hook.result.current.value).toBe("");
    } finally {
      await hook.unmount();
    }
  });

  test("disabled draft persistence never reads or writes the remote draft", async () => {
    const calls: string[] = [];
    const sent: unknown[] = [];
    const client = fakeClient({
      getComposerDraft: async () => {
        calls.push("get-draft");
        throw new Error("draft route must be unreachable");
      },
      saveComposerDraft: async () => {
        calls.push("save-draft");
        throw new Error("draft route must be unreachable");
      },
      sendMessage: async (_workspaceId, _sessionId, input) => {
        sent.push(input);
        return {
          id: crypto.randomUUID(),
          workspaceId: WORKSPACE_ID,
          sessionId: SESSION_ID,
          sequence: 1,
          type: "user.message",
          payload: {},
          occurredAt: new Date().toISOString(),
        };
      },
    });
    const hook = await renderHook(
      () =>
        useComposer(SESSION_ID, {
          client,
          workspaceId: WORKSPACE_ID,
          draftPersistence: "disabled",
          initialPolicy: {
            model: "scripted-model",
            reasoningEffort: "medium",
            latencyMode: "standard",
          },
          sendExtras: {
            resources: [
              {
                kind: "file",
                fileId: "33333333-3333-4333-8333-333333333333",
              },
            ],
          },
        }),
      undefined,
    );
    await flush();
    expect(hook.result.current.draftLoading).toBe(false);
    expect(hook.result.current.draft).toBeNull();
    expect(hook.result.current.draftPersistence).toBe("disabled");
    await actRun(() => hook.result.current.setValue("host-controlled message"));
    await flush(600);
    expect(await actRun(() => hook.result.current.send())).toBe(true);

    expect(calls).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      text: "host-controlled message",
      resources: [
        {
          kind: "file",
          fileId: "33333333-3333-4333-8333-333333333333",
        },
      ],
    });
    expect(sent[0]).not.toHaveProperty("expectedDraftRevision");
    await hook.unmount();
  });
});
