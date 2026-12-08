import { expect, test } from "bun:test";

import { chatComposerPlaceholder } from "../../lib/failed-session-copy";
import {
  PENDING_FIRST_MESSAGE_PLACEHOLDER,
  pendingFirstMessageItems,
} from "./pending-first-message";

test("the pending composer says what the new chat's composer will say", () => {
  expect(PENDING_FIRST_MESSAGE_PLACEHOLDER).toBe(
    chatComposerPlaceholder({
      cancelled: false,
      creditStopped: false,
      stopRefusal: null,
      creditGap: null,
      canBuyCredits: false,
    }),
  );
});

test("the pending first message is one user message with its attachments", () => {
  const resources = [{ kind: "file" as const, fileId: "file-1" }];
  expect(
    pendingFirstMessageItems({ text: "hello", resources, sentAt: "2026-12-08T18:00:00.000Z" }),
  ).toEqual([
    {
      kind: "user-message",
      id: "pending-first-message",
      text: "hello",
      resources,
      tools: [],
      occurredAt: "2026-12-08T18:00:00.000Z",
    },
  ]);
});
