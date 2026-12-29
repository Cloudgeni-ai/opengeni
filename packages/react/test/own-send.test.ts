import { expect, test } from "bun:test";

import {
  ACCEPTED_CREATE_MESSAGE_ID,
  OPTIMISTIC_MESSAGE_ID_PREFIX,
  PENDING_FIRST_MESSAGE_ID,
  PENDING_PROMPT_MESSAGE_ID,
  isOwnSendItem,
} from "../src/timeline/own-send";
import type { TimelineItem } from "../src/timeline/types";

function userMessage(id: string): TimelineItem {
  return {
    kind: "user-message",
    id,
    text: "hi",
    resources: [],
    tools: [],
    occurredAt: "2026-01-01T00:00:00.000Z",
  };
}

test("rows drawn for a message just sent here count as an own send", () => {
  for (const id of [
    ACCEPTED_CREATE_MESSAGE_ID,
    PENDING_PROMPT_MESSAGE_ID,
    PENDING_FIRST_MESSAGE_ID,
    `${OPTIMISTIC_MESSAGE_ID_PREFIX}event-1`,
  ]) {
    expect(isOwnSendItem(userMessage(id))).toBe(true);
  }
});

test("loaded history rows and other kinds are not own sends", () => {
  expect(isOwnSendItem(undefined)).toBe(false);
  expect(isOwnSendItem(userMessage("event-42"))).toBe(false);
  expect(isOwnSendItem(userMessage("cursor"))).toBe(false);
  expect(
    isOwnSendItem({
      kind: "agent-message",
      id: ACCEPTED_CREATE_MESSAGE_ID,
      turnId: "t",
      text: "hi",
      streaming: false,
      occurredAt: "2026-01-01T00:00:00.000Z",
    }),
  ).toBe(false);
});
