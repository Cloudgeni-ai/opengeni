import { describe, expect, test } from "bun:test";
import type {
  GovernedLearningActivationUndoReceipt,
  MemorySlackPublicationConfiguration,
} from "@opengeni/contracts";
import type { Database } from "@opengeni/db";
import {
  governedLearningSlackProjection,
  publishGovernedLearningEventToSlack,
} from "../src/domain/governed-learning-slack-publication";

const ACCOUNT_ID = "22222222-2222-4222-8222-222222222222";
const WORKSPACE_ID = "33333333-3333-4333-8333-333333333333";
const HASH = "a".repeat(64);
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function undo(): GovernedLearningActivationUndoReceipt {
  return {
    id: uuid(21),
    operationId: uuid(22),
    inputHash: HASH,
    accountId: ACCOUNT_ID,
    workspaceId: WORKSPACE_ID,
    activationReceiptId: uuid(1),
    initiatingHumanSubjectId: "user:human-1",
    serviceActorSubjectId: `service:governed-learning-activation:${HASH}`,
    destination: "preference",
    knowledgeApprovalReviewId: uuid(10),
    knowledgeRevocationReviewId: uuid(23),
    knowledgeRevocationReviewRevision: 3,
    knowledgeRevocationInputHash: HASH,
    destinationActivatedRevisionId: uuid(12),
    destinationRestoredRevisionId: null,
    destinationActivatedContentHash: HASH,
    destinationRestoredContentHash: null,
    destinationOldVersion: 1,
    destinationNewVersion: 2,
    destinationEventId: uuid(24),
    outcome: "undone",
    superseded: false,
    effectiveAt: "2026-08-17T11:00:00.000Z",
    createdAt: "2026-08-17T11:00:00.000Z",
  };
}

function configuration(
  overrides: Partial<MemorySlackPublicationConfiguration> = {},
): MemorySlackPublicationConfiguration {
  return {
    id: uuid(31),
    workspaceId: WORKSPACE_ID,
    revision: 1,
    enabled: true,
    connectionId: uuid(32),
    slackTeamId: "T123",
    slackChannelId: "C123",
    slackChannelName: "learning",
    autoImportances: ["major"],
    reviewImportances: ["normal"],
    createdBySubjectId: "user:admin",
    createdAt: "2026-08-17T09:00:00.000Z",
    ...overrides,
  };
}

describe("governed-learning Slack publication adapter", () => {
  test("projects only content-free facts and identifiers", () => {
    const projection = governedLearningSlackProjection({ kind: "undone", receipt: undo() });
    expect(projection).toEqual({
      summary: "Undid an automatic workspace preference activation (revision 1 → 2).",
      outcome: "undone",
      destination: "preference",
      sourceKind: null,
      destinationRevisionId: uuid(12),
      destinationVersion: 2,
      activationReceiptId: uuid(1),
      undoReceiptId: uuid(21),
      occurredAt: "2026-08-17T11:00:00.000Z",
    });
    expect(JSON.stringify(projection)).not.toContain("human-1");
  });

  test("stays quiet without an enabled destination or matching importance policy", async () => {
    for (const config of [
      null,
      configuration({ enabled: false }),
      configuration({ autoImportances: ["normal"], reviewImportances: ["minor"] }),
    ]) {
      const result = await publishGovernedLearningEventToSlack(
        {} as Database,
        { kind: "undone", receipt: undo() },
        {
          configuration: async () => config,
          enqueue: async () => {
            throw new Error("must not enqueue");
          },
        },
      );
      expect(result).toEqual({ kind: "policy_quiet", enqueue: null });
    }
  });

  test("enqueues an idempotent, service-attributed durable_learning publication", async () => {
    for (const [config, deliveryMode] of [
      [configuration(), "auto"],
      [configuration({ autoImportances: [], reviewImportances: ["major"] }), "review"],
    ] as const) {
      const enqueued: unknown[] = [];
      const result = await publishGovernedLearningEventToSlack(
        {} as Database,
        { kind: "undone", receipt: undo() },
        {
          configuration: async () => config,
          enqueue: async (_db, input) => {
            enqueued.push(input);
            return { kind: "enqueued", publication: {} as never };
          },
        },
      );
      expect(result.kind).toBe("enqueued");
      expect(enqueued).toHaveLength(1);
      expect(enqueued[0]).toMatchObject({
        accountId: ACCOUNT_ID,
        workspaceId: WORKSPACE_ID,
        sourceType: "durable_learning",
        sourceId: uuid(21),
        sourceVersion: "2",
        sourceIdempotencyKey: `governed-learning:undone:${uuid(21)}`,
        importance: "major",
        deliveryMode,
        actor: {
          kind: "service",
          subjectId: `service:governed-learning-activation:${HASH}`,
          initiatingHumanSubjectId: "user:human-1",
          sessionId: null,
          attemptId: null,
        },
      });
    }
  });
});
