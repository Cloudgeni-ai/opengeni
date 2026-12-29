/* ----------------------------------------------------------------------------
   Dictations a message was spoken as: the composer's microphone takes a
   dictation into the chat and puts its text in the box; the next Send of the
   box names it (`dictationRecordingIds`), and no later message does. Text
   cleared away, or a message sent with its own text, names nothing.
   -------------------------------------------------------------------------- */
import { beforeEach, describe, expect, test } from "bun:test";
import type { SendMessageInput, SessionEvent } from "@opengeni/sdk";

import { useComposer } from "../src/hooks/use-composer";
import { fakeClient, WORKSPACE_ID } from "./fake-client";
import { actRun, flush, registerDom, renderHook } from "./render-hook";

registerDom({ clock: "real" });

let sessionId = crypto.randomUUID();
beforeEach(() => {
  sessionId = crypto.randomUUID();
});

const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";

function recordingServer() {
  const sent: SendMessageInput[] = [];
  const client = fakeClient({
    sendMessage: async (_workspaceId, _sessionId, input) => {
      const request = typeof input === "string" ? { text: input } : input;
      sent.push(structuredClone(request));
      return {
        id: crypto.randomUUID(),
        workspaceId: WORKSPACE_ID,
        sessionId,
        sequence: sent.length,
        type: "user.message",
        payload: { text: request.text },
        clientEventId: request.clientEventId ?? null,
        occurredAt: new Date().toISOString(),
      } as SessionEvent;
    },
  });
  return { client, sent };
}

async function mount(server: ReturnType<typeof recordingServer>) {
  const hook = await renderHook(
    () =>
      useComposer(sessionId, {
        client: server.client,
        workspaceId: WORKSPACE_ID,
        draftPersistence: "disabled",
        initialPolicy: { model: "model-x", reasoningEffort: "medium", latencyMode: "standard" },
      }),
    undefined,
  );
  await flush(20);
  return hook;
}

describe("dictations named by a message", () => {
  test("the next Send of the box names what was dictated into it, once", async () => {
    const server = recordingServer();
    const hook = await mount(server);
    try {
      await actRun(() => hook.result.current.setValue("first part"));
      await actRun(() => hook.result.current.addDictation?.(FIRST));
      await actRun(() => hook.result.current.setValue("first part, second part"));
      await actRun(() => hook.result.current.addDictation?.(SECOND));
      // The same dictation twice is named once.
      await actRun(() => hook.result.current.addDictation?.(FIRST));
      expect(await actRun(() => hook.result.current.send())).toBe(true);
      await flush(50);
      await actRun(() => hook.result.current.setValue("typed afterwards"));
      expect(await actRun(() => hook.result.current.send())).toBe(true);
      await flush(50);
      expect(server.sent.map((input) => [input.text, input.dictationRecordingIds])).toEqual([
        ["first part, second part", [FIRST, SECOND]],
        ["typed afterwards", undefined],
      ]);
      expect(server.sent[1] && "dictationRecordingIds" in server.sent[1]).toBe(false);
    } finally {
      await hook.unmount();
    }
  });

  test("text cleared away, or a message with its own text, names nothing", async () => {
    const server = recordingServer();
    const hook = await mount(server);
    try {
      await actRun(() => hook.result.current.setValue("dictated, then thrown away"));
      await actRun(() => hook.result.current.addDictation?.(FIRST));
      await actRun(() => hook.result.current.setValue(""));
      await actRun(() => hook.result.current.setValue("typed instead"));
      expect(await actRun(() => hook.result.current.send())).toBe(true);
      await flush(50);
      // A host's own text is not what the box holds: it names nothing, and
      // the box's dictation waits for the box's own Send.
      await actRun(() => hook.result.current.setValue("dictated"));
      await actRun(() => hook.result.current.addDictation?.(SECOND));
      expect(await actRun(() => hook.result.current.send("Thanks"))).toBe(true);
      await flush(50);
      expect(await actRun(() => hook.result.current.send())).toBe(true);
      await flush(50);
      expect(server.sent.map((input) => [input.text, input.dictationRecordingIds])).toEqual([
        ["typed instead", undefined],
        ["Thanks", undefined],
        ["dictated", [SECOND]],
      ]);
    } finally {
      await hook.unmount();
    }
  });
});
