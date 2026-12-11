import { expect, test } from "bun:test";
import type { SessionEvent } from "@opengeni/sdk";
import {
  personalInstructionChangeText,
  sessionPersonalInstructionReceipts,
} from "./session-personal-instructions";

const receipt = {
  target: "personal",
  operationId: "11111111-1111-4111-8111-111111111111",
  revisionId: "22222222-2222-4222-8222-222222222222",
  outcome: "published",
  replayed: false,
};
const output = (value: unknown) =>
  ({ type: "agent.toolCall.output", payload: { output: value } }) as SessionEvent;
const turn = { type: "turn.started", payload: {} } as SessionEvent;

test("finds personal instruction receipts in MCP output and marks the latest turn's", () => {
  const earlier = { ...receipt, revisionId: "33333333-3333-4333-8333-333333333333" };
  expect(
    sessionPersonalInstructionReceipts([
      turn,
      output({ content: [{ type: "text", text: JSON.stringify(earlier) }] }),
      turn,
      output(JSON.stringify(receipt)),
    ]),
  ).toEqual([
    { revisionId: earlier.revisionId, latestTurn: false },
    { revisionId: receipt.revisionId, latestTurn: true },
  ]);
});

test("ignores errors, workspace receipts and malformed output", () => {
  expect(
    sessionPersonalInstructionReceipts([
      output({ isError: true, structuredContent: receipt }),
      output({ ...receipt, target: undefined }),
      output("not json"),
    ]),
  ).toEqual([]);
});

test("describes an append and an edit by what they add and remove", () => {
  expect(personalInstructionChangeText("A", "A\n\nKeep it short.")).toEqual({
    added: "Keep it short.",
    removed: "",
  });
  expect(personalInstructionChangeText("Be brief.\nNo emoji.", "Be brief.\nUse emoji.")).toEqual({
    added: "Use emoji.",
    removed: "No emoji.",
  });
});
