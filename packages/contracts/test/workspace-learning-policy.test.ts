import { describe, expect, test } from "bun:test";
import { canonicalizeWorkspaceLearningSourceOverrides } from "../src/workspace-learning-policy";
import {
  CreateWorkspaceLearningPolicyRevisionRequest,
  UndoGovernedLearningActivationHttpRequest,
  WorkspaceLearningPolicyHistoryQuery,
} from "../src/workspace-learning-administration";

describe("workspace learning-policy contracts", () => {
  test("bounds public history and keeps path-owned undo identity out of the body", () => {
    expect(WorkspaceLearningPolicyHistoryQuery.parse({ limit: "100" })).toEqual({ limit: 100 });
    expect(WorkspaceLearningPolicyHistoryQuery.safeParse({ limit: "101" }).success).toBe(false);
    expect(UndoGovernedLearningActivationHttpRequest.parse({})).toEqual({});
    expect(
      UndoGovernedLearningActivationHttpRequest.safeParse({
        activationReceiptId: crypto.randomUUID(),
      }).success,
    ).toBe(false);
  });

  test("accepts sparse request-only inherit overrides", () => {
    expect(
      CreateWorkspaceLearningPolicyRevisionRequest.parse({
        workspaceMode: "suggest",
        sourceOverrides: [{ kind: "task-note", id: "note:1", mode: "inherit" }],
      }),
    ).toMatchObject({ workspaceMode: "suggest", supersedesRevisionId: null });
  });
  test("canonicalizes sparse overrides and never persists inherit", () => {
    expect(
      canonicalizeWorkspaceLearningSourceOverrides([
        { kind: " Slack Channel ", id: "C02", mode: "automatic" },
        { kind: "google-drive", id: "folder:1", mode: "inherit" },
        { kind: "slack-channel", id: "C01", mode: "off" },
      ]),
    ).toEqual([
      { kind: "slack-channel", id: "C01", mode: "off" },
      { kind: "slack-channel", id: "C02", mode: "automatic" },
    ]);
  });

  test("rejects duplicate source identities instead of applying order-dependent overrides", () => {
    expect(() =>
      canonicalizeWorkspaceLearningSourceOverrides([
        { kind: "slack-channel", id: "C01", mode: "off" },
        { kind: "Slack Channel", id: "C01", mode: "automatic" },
      ]),
    ).toThrow(/duplicate workspace learning source override/i);
  });
});
