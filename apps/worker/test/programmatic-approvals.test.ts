import { describe, expect, test } from "bun:test";
import {
  CODEMODE_OPERATION_VERSION,
  CodemodeOperation,
  type SessionEvent,
} from "@opengeni/contracts";
import { CODEMODE_CALL_DECLINED } from "@opengeni/db";
import { codemodeToolCallCreatedClientEventId } from "../src/activities/codemode-dispatcher";
import {
  CODEMODE_APPROVAL_INLINE_ARGUMENTS_MAX_BYTES,
  programmaticApproval,
  programmaticApprovalRequests,
  programmaticContinuationNote,
} from "../src/activities/programmatic-approvals";

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";
const SESSION_ID = "00000000-0000-4000-8000-000000000002";
const TURN_ID = "00000000-0000-4000-8000-000000000003";
const ATTEMPT_ID = "00000000-0000-4000-8000-000000000004";

function operation(
  operationId: string,
  overrides: Partial<CodemodeOperation> = {},
): CodemodeOperation {
  return CodemodeOperation.parse({
    version: CODEMODE_OPERATION_VERSION,
    operationId,
    accountId: "00000000-0000-4000-8000-000000000005",
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    attemptId: ATTEMPT_ID,
    executionGeneration: 1,
    catalogDigest: "a".repeat(64),
    requestDigest: "b".repeat(64),
    identity: { serverId: "linear", toolName: "save_issue" },
    arguments: { title: "Fix the login page", teamId: "team_1" },
    caller: { kind: "codemode", subjectId: "user:subject" },
    state: "waiting_for_approval",
    durableApproval: true,
    approvalRequestId: "00000000-0000-4000-8000-0000000000aa",
    result: null,
    errorCode: null,
    errorMessage: null,
    createdAt: "2026-12-09T10:00:00.000Z",
    claimedAt: null,
    executionStartedAt: null,
    completedAt: null,
    updatedAt: "2026-12-09T10:00:00.000Z",
    ...overrides,
  });
}

function createdEvent(
  stored: CodemodeOperation,
  payload: Record<string, unknown> = {},
): SessionEvent {
  return {
    id: "00000000-0000-4000-8000-0000000000ee",
    workspaceId: WORKSPACE_ID,
    sessionId: SESSION_ID,
    sequence: 7,
    type: "agent.toolCall.created",
    clientEventId: codemodeToolCallCreatedClientEventId(stored.operationId),
    turnId: TURN_ID,
    payload: {
      id: stored.operationId,
      name: "linear__save_issue",
      display: {
        toolName: "save_issue",
        title: "Create or update issue",
        connector: "Linear",
        providerDomain: "linear.app",
      },
      arguments: stored.arguments,
      origin: "codemode",
      raw: { type: "codemode_call", serverId: "linear", toolName: "save_issue" },
      ...payload,
    },
    createdAt: "2026-12-09T10:00:00.000Z",
  } as unknown as SessionEvent;
}

describe("Code Mode approval requests", () => {
  test("carry the stored call's arguments and the display its tool row was created with", async () => {
    const waiting = operation("00000000-0000-4000-8000-000000000010");
    const reads: string[] = [];
    const approvals = await programmaticApprovalRequests([waiting], async (stored) => {
      reads.push(stored.operationId);
      return createdEvent(stored);
    });

    expect(reads).toEqual([waiting.operationId]);
    expect(approvals).toEqual([
      {
        id: waiting.operationId,
        name: "save_issue",
        display: {
          toolName: "save_issue",
          title: "Create or update issue",
          connector: "Linear",
          providerDomain: "linear.app",
        },
        arguments: { title: "Fix the login page", teamId: "team_1" },
        source: "codemode",
        operationId: waiting.operationId,
        requestId: waiting.approvalRequestId,
      },
    ]);
  });

  test("the run state's entry stays compact, without the call's arguments", () => {
    const waiting = operation("00000000-0000-4000-8000-000000000011");
    expect(programmaticApproval(waiting)).toEqual({
      id: waiting.operationId,
      name: "save_issue",
      source: "codemode",
      operationId: waiting.operationId,
      requestId: waiting.approvalRequestId,
    });
  });

  test("only calls waiting for a decision are asked about", async () => {
    const waiting = operation("00000000-0000-4000-8000-000000000012");
    const running = operation("00000000-0000-4000-8000-000000000013", { state: "running" });
    const approvals = await programmaticApprovalRequests([running, waiting], async (stored) =>
      createdEvent(stored),
    );
    expect(approvals.map((approval) => (approval as { id: string }).id)).toEqual([
      waiting.operationId,
    ]);
  });

  test("an unreadable or unrelated created event still names the tool and keeps the arguments", async () => {
    const unreadable = operation("00000000-0000-4000-8000-000000000014");
    const unrelated = operation("00000000-0000-4000-8000-000000000015");
    const approvals = (await programmaticApprovalRequests(
      [unreadable, unrelated],
      async (stored) => {
        if (stored.operationId === unreadable.operationId) throw new Error("read failed");
        return createdEvent(stored, { id: "00000000-0000-4000-8000-0000000000ff" });
      },
    )) as Array<{ display: { toolName: string }; arguments: unknown }>;
    for (const approval of approvals) {
      expect(approval.display.toolName).toBe("save_issue");
      expect(approval.arguments).toEqual({ title: "Fix the login page", teamId: "team_1" });
    }
  });

  test("arguments past the pause's inline budget are left to the saved review", async () => {
    const half = "x".repeat(Math.floor(CODEMODE_APPROVAL_INLINE_ARGUMENTS_MAX_BYTES * 0.6));
    const first = operation("00000000-0000-4000-8000-000000000016", {
      arguments: { body: half },
    });
    const second = operation("00000000-0000-4000-8000-000000000017", {
      arguments: { body: half },
    });
    const small = operation("00000000-0000-4000-8000-000000000018");
    const approvals = (await programmaticApprovalRequests([first, second, small], async (stored) =>
      createdEvent(stored),
    )) as Array<{ arguments: unknown; display: { title?: string } }>;
    expect(approvals[0]!.arguments).toEqual({ body: half });
    expect(approvals[1]!.arguments).toBeNull();
    expect(approvals[1]!.display.title).toBe("Create or update issue");
    expect(approvals[2]!.arguments).toEqual({ title: "Fix the login page", teamId: "team_1" });
  });
});

const noteLine = (over: Partial<CodemodeOperation>) =>
  programmaticContinuationNote([
    {
      operationId: "op-1",
      state: "cancelled",
      errorCode: "approval_rejected",
      errorMessage: CODEMODE_CALL_DECLINED,
      ...over,
    } as CodemodeOperation,
  ])?.split("\n")[1];

test("a declined program call says what the person wrote, and only then more than its state", () => {
  expect(noteLine({})).toBe("op-1: cancelled (approval_rejected)");
  expect(noteLine({ errorMessage: "The person declined it and said: Ask Kari first." })).toBe(
    "op-1: cancelled (approval_rejected). The person declined it and said: Ask Kari first.",
  );
  expect(noteLine({ errorCode: "approval_stale", errorMessage: "The tool changed." })).toBe(
    "op-1: cancelled (approval_stale)",
  );
});
