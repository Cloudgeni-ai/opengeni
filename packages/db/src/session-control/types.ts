import type { TurnInitiatorContext } from "@opengeni/contracts";
import type * as schema from "../schema";
import { canonicalSessionCommandHash } from "./command-receipts";
import { SessionControlInvariantError } from "./errors";

export type SessionEventInsertWithPayload = typeof schema.sessionEvents.$inferInsert & {
  payload: unknown;
};

export const SESSION_ANCESTRY_LIMIT = 10_000;

export type WorkspaceControlLockMode = "none" | "share" | "update";

export type EffectiveControlState = "active" | "paused";

export type SessionCommandActor =
  | { type: "human" | "operator"; subjectId: string }
  | {
      type: "service";
      subjectId: string;
      subjectLabel?: string;
      context?: TurnInitiatorContext;
    }
  | {
      type: "agent_attempt";
      attemptId: string;
      sessionId: string;
      turnId: string;
      executionGeneration: number;
    };

export type EffectiveControlBlocker = {
  kind: "session" | "workspace";
  sessionId?: string;
  displayName: string;
  actor: string | null;
  reason: string | null;
  changedAt: Date | null;
  revision: number;
};

export type EffectiveControlResumeOption = {
  scope: "selected" | "session" | "workspace";
  targetId?: string;
  selectedStateAfter: EffectiveControlState;
  remainingPrimaryBlocker?: EffectiveControlBlocker;
  impactCopy: string;
};

export type EffectiveSessionControl = {
  state: EffectiveControlState;
  controlVersion: number;
  controlEtag: string;
  directState: EffectiveControlState;
  primaryBlocker: EffectiveControlBlocker | null;
  additionalBlockerCount: number;
  blockers: EffectiveControlBlocker[];
  resumeOptions: EffectiveControlResumeOption[];
  override: { rootSessionId: string; revision: number } | null;
  settlement: {
    state: "stopping";
    attemptCount: number;
    interruptionPendingCount: number;
    quiescencePendingCount: number;
  } | null;
  backgroundCommandSettlement: {
    state: "stopping";
    commandCount: number;
  } | null;
};

export type SettlementAttemptCounts = {
  attemptCount: number;
  interruptionPendingCount: number;
  quiescencePendingCount: number;
};

export const NO_SETTLEMENT_ATTEMPTS: SettlementAttemptCounts = {
  attemptCount: 0,
  interruptionPendingCount: 0,
  quiescencePendingCount: 0,
};

export type WorkspaceControlRow = {
  workspaceId: string;
  accountId: string;
  revision: number | string;
  workspaceState: string;
  workspacePauseRevision: number | string | null;
  timerId: string | null;
  timerAction: string | null;
  timerDueAt: Date | string | null;
  timerPauseForSeconds: number | null;
  timerPauseRevision: number | string | null;
  reason: string | null;
  changedBy: string | null;
  changedAt: Date | string | null;
};

export type AncestryRow = {
  targetId: string;
  sessionId: string;
  parentSessionId: string | null;
  title: string | null;
  directState: string;
  directPauseRevision: number | string | null;
  subtreeRunOverrideRevision: number | string | null;
  controlVersion: number | string;
  directControlChangedBy: string | null;
  directControlReason: string | null;
  directControlChangedAt: Date | string | null;
  depth: number | string;
  cycle: boolean;
};

export type SessionCommandReceiptRow = typeof schema.sessionCommandReceipts.$inferSelect;

export function asSafeRevision(value: number | string | null, label: string): number | null {
  if (value === null) return null;
  const revision = Number(value);
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new SessionControlInvariantError(`${label} is not a safe non-negative revision`);
  }
  return revision;
}

export function asDate(value: Date | string | null): Date | null {
  if (value === null) return null;
  return value instanceof Date ? value : new Date(value);
}

export function controlEtag(value: unknown): string {
  return `sc1:${canonicalSessionCommandHash(value)}`;
}

export type SessionControlWorkflowWake = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  temporalWorkflowId: string;
  wakeRevision: number;
};
