import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { SessionGoalReportRequirements } from "../session-goal-reports";

export const SessionGoalCreatedBy = /* @__PURE__ */ defineSchema(() =>
  z.enum(["api", "agent", "scheduled_task"]),
);

export type SessionGoalCreatedBy = z.infer<typeof SessionGoalCreatedBy>;

export const SessionGoalMutationPolicy = /* @__PURE__ */ defineSchema(() =>
  z.enum(["review_changes", "preserve_intent", "autonomous_adaptation"]),
);

export type SessionGoalMutationPolicy = z.infer<typeof SessionGoalMutationPolicy>;

export const SessionGoalChangeKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["refinement", "adaptation", "replacement"]),
);

export type SessionGoalChangeKind = z.infer<typeof SessionGoalChangeKind>;

export const SESSION_GOAL_TEXT_MAX_BYTES = 8 * 1024;

export const SESSION_GOAL_SUCCESS_CRITERIA_MAX_BYTES = 8 * 1024;

export const SESSION_GOAL_RATIONALE_MAX_BYTES = 2 * 1024;

export const SESSION_GOAL_PROGRESS_MAX_BYTES = 8 * 1024;

export const SESSION_GOAL_ROOT_CONSTRAINT_MAX_BYTES = 512;

export const SESSION_GOAL_ROOT_CONSTRAINTS_MAX_BYTES = 4 * 1024;

export const SESSION_GOAL_ROOT_CONSTRAINTS_MAX_ITEMS = 16;

export function sessionGoalUtf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function boundedSessionGoalString(maxBytes: number, field: string) {
  return primitives.nonEmptyString
    .max(maxBytes)
    .describe(
      `${field}: at most ${maxBytes} UTF-8 bytes. Write concise, human-readable text with normal spacing; summarize instead of compressing words.`,
    )
    .refine((value) => sessionGoalUtf8Bytes(value) <= maxBytes, {
      message: `${field} exceeds ${maxBytes} UTF-8 bytes`,
    });
}

function compareUtf8(left: string, right: string): number {
  const encoder = new TextEncoder();
  const leftBytes = encoder.encode(left);
  const rightBytes = encoder.encode(right);
  const length = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < length; index += 1) {
    const difference = leftBytes[index]! - rightBytes[index]!;
    if (difference !== 0) return difference;
  }
  return leftBytes.length - rightBytes.length;
}

export function normalizeSessionGoalRootConstraints(values: readonly string[]): string[] {
  // PostgreSQL btrim(text) removes U+0020 at both ends. Keep the public
  // projector byte-equivalent with the storage trigger instead of using
  // JavaScript trim(), whose Unicode whitespace set is broader.
  return [...new Set(values.map((value) => value.replace(/^ +| +$/g, "")))].sort(compareUtf8);
}

export const SessionGoalRootConstraintsWrite = /* @__PURE__ */ defineSchema(() =>
  z
    .array(boundedSessionGoalString(SESSION_GOAL_ROOT_CONSTRAINT_MAX_BYTES, "goal root constraint"))
    .transform(normalizeSessionGoalRootConstraints)
    .pipe(
      z
        .array(primitives.nonEmptyString)
        .max(SESSION_GOAL_ROOT_CONSTRAINTS_MAX_ITEMS)
        .refine(
          (values) =>
            values.reduce((total, value) => total + sessionGoalUtf8Bytes(value), 0) <=
            SESSION_GOAL_ROOT_CONSTRAINTS_MAX_BYTES,
          {
            message: `goal root constraints exceed ${SESSION_GOAL_ROOT_CONSTRAINTS_MAX_BYTES} aggregate UTF-8 bytes`,
          },
        ),
    ),
);

export type SessionGoalRootConstraintsWrite = z.infer<typeof SessionGoalRootConstraintsWrite>;

export const SessionGoalTextWrite = boundedSessionGoalString(
  SESSION_GOAL_TEXT_MAX_BYTES,
  "goal text",
);

export const SessionGoalSuccessCriteriaWrite = boundedSessionGoalString(
  SESSION_GOAL_SUCCESS_CRITERIA_MAX_BYTES,
  "goal success criteria",
);

export const SessionGoalRationaleWrite = boundedSessionGoalString(
  SESSION_GOAL_RATIONALE_MAX_BYTES,
  "goal rationale",
);

export const SessionGoalSnapshot = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("state", [
    z.object({ state: z.literal("none"), capturedAt: primitives.string }),
    z.object({
      state: z.enum(["active", "paused", "completed"]),
      goalId: primitives.uuid,
      objectiveRevision: primitives.positiveInteger,
      text: SessionGoalTextWrite,
      successCriteria: SessionGoalSuccessCriteriaWrite.nullable(),
      rootConstraints: SessionGoalRootConstraintsWrite.default([]),
      reportRequirements: SessionGoalReportRequirements.optional(),
      mutationPolicy: SessionGoalMutationPolicy,
      capturedAt: primitives.string,
    }),
  ]),
);

export type SessionGoalSnapshot = z.infer<typeof SessionGoalSnapshot>;

export const SessionGoalRevision = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    accountId: primitives.uuid,
    workspaceId: primitives.uuid,
    sessionId: primitives.uuid,
    goalId: primitives.uuid,
    disposition: z.enum(["applied", "proposed", "rejected"]),
    changeKind: SessionGoalChangeKind,
    baseObjectiveRevision: primitives.nonnegativeInteger,
    resultObjectiveRevision: z.number().int().positive().nullable(),
    text: primitives.nonEmptyString,
    successCriteria: primitives.nullableString,
    rootConstraints: z.array(primitives.nonEmptyString).default([]),
    mutationPolicy: SessionGoalMutationPolicy,
    rationale: primitives.nonEmptyString,
    actor: z.enum(["agent", "api", "scheduled_task"]),
    actorTurnId: primitives.nullableUuid,
    actorAttemptId: primitives.nullableUuid,
    proposalId: primitives.nullableUuid,
    rollbackOfRevisionId: primitives.nullableUuid,
    createdAt: primitives.string,
  }),
);

export type SessionGoalRevision = z.infer<typeof SessionGoalRevision>;

export const SESSION_GOAL_REVISION_LIST_DEFAULT_LIMIT = 50;

export const SESSION_GOAL_REVISION_LIST_MAX_LIMIT = 100;

export const ListSessionGoalRevisionsQuery = /* @__PURE__ */ defineSchema(() =>
  z.object({
    limit: z.coerce
      .number()
      .int()
      .positive()
      .max(SESSION_GOAL_REVISION_LIST_MAX_LIMIT)
      .default(SESSION_GOAL_REVISION_LIST_DEFAULT_LIMIT),
    before: primitives.optionalUuid,
  }),
);

export type ListSessionGoalRevisionsQuery = z.infer<typeof ListSessionGoalRevisionsQuery>;

export const ListSessionGoalRevisionsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    revisions: z.array(SessionGoalRevision),
    hasMore: primitives.boolean,
    nextCursor: primitives.nullableUuid,
  }),
);

export type ListSessionGoalRevisionsResponse = z.infer<typeof ListSessionGoalRevisionsResponse>;

export const ApplySessionGoalRevisionRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    expectedObjectiveRevision: primitives.positiveInteger,
    rationale: SessionGoalRationaleWrite.optional(),
  }),
);

export type ApplySessionGoalRevisionRequest = z.infer<typeof ApplySessionGoalRevisionRequest>;

export const RejectSessionGoalRevisionRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    expectedObjectiveRevision: primitives.positiveInteger,
    rationale: SessionGoalRationaleWrite,
  }),
);

export type RejectSessionGoalRevisionRequest = z.infer<typeof RejectSessionGoalRevisionRequest>;

export const RollbackSessionGoalRevisionRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    expectedObjectiveRevision: primitives.positiveInteger,
    rationale: SessionGoalRationaleWrite,
  }),
);

export type RollbackSessionGoalRevisionRequest = z.infer<typeof RollbackSessionGoalRevisionRequest>;
