import {
  UNATTRIBUTED_LEGACY_INITIATOR_SUBJECT_ID,
  readTurnExecutionPolicyV1,
  readFrozenHostSupportOrigins,
  type HostSupportOrigin,
  type TurnInitiator,
  type TurnInitiatorContext,
} from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import type { Database } from "./database";
import type { SessionCommandActor } from "./session-control";
import * as schema from "./schema";

export const UNATTRIBUTED_LEGACY_INITIATOR: TurnInitiator = {
  kind: "service",
  subjectId: UNATTRIBUTED_LEGACY_INITIATOR_SUBJECT_ID,
};

export type FrozenTurnInitiator = {
  initiator: TurnInitiator;
  context: TurnInitiatorContext;
  /** Exact causal human frozen only after the caller/attempt authority is validated. */
  initiatingHumanSubjectId?: string | null;
};

/** The scheduler label is frozen authority proof shared with migrations 0275/0414,
 * not presentation copy. Preserve its exact historical bytes.
 * A legacy task has no asserted service identity. Its occurrence is still
 * initiated by the scheduler, not by the missing-attribution sentinel. */
export function frozenScheduledOccurrenceInitiator(
  task: { createdBy: TurnInitiator; createdByContext: TurnInitiatorContext },
  scheduler: FrozenTurnInitiator,
): FrozenTurnInitiator {
  if (
    task.createdBy.kind !== "service" ||
    task.createdBy.subjectId === UNATTRIBUTED_LEGACY_INITIATOR_SUBJECT_ID
  ) {
    return scheduler;
  }
  const { label: _label, ...serviceContext } = task.createdByContext;
  return {
    initiator:
      task.createdBy.subjectId === "scheduler" && !task.createdBy.label
        ? { ...task.createdBy, label: "OpenGeni scheduler" }
        : task.createdBy,
    context: { ...serviceContext, ...scheduler.context },
    initiatingHumanSubjectId: null,
  };
}

const MAX_AGENT_PROVENANCE_HOPS = 32;

/** Read only private, server-frozen lineage/context, never request JSON. */
export function frozenCredentialRestriction(
  context: Readonly<Record<string, unknown>> | null | undefined,
): "developer_setup" | undefined {
  if (!context || !Object.hasOwn(context, "credentialRestriction")) return undefined;
  if (context.credentialRestriction !== "developer_setup") {
    throw new Error("Malformed frozen credential restriction");
  }
  return "developer_setup";
}

/** Every coalesced causal source retains its ceiling, not only the first one. */
export function contextWithFrozenCredentialRestrictions(
  context: TurnInitiatorContext,
  sources: readonly (Readonly<Record<string, unknown>> | null | undefined)[],
): TurnInitiatorContext {
  const restrictions = [context, ...sources].map(frozenCredentialRestriction);
  const support = contextWithFrozenHostSupport(context, sources);
  return restrictions.includes("developer_setup") &&
    support.credentialRestriction !== "developer_setup"
    ? { ...support, credentialRestriction: "developer_setup" }
    : support;
}

/** For an existing turn, leave its original identity and other provenance immutable. */
export function contextWithFrozenHostSupport(
  context: TurnInitiatorContext,
  sources: readonly (Readonly<Record<string, unknown>> | null | undefined)[],
): TurnInitiatorContext {
  const existing = readFrozenHostSupportOrigins(context);
  const origins = new Map(
    [...existing, ...sources.flatMap(readFrozenHostSupportOrigins)].map((origin) => [
      origin.id,
      origin,
    ]),
  );
  return origins.size > new Set(existing.map(({ id }) => id)).size
    ? { ...context, hostSupportOrigins: [...origins.values()] }
    : context;
}

export function hostSupportOriginContext(
  origin: HostSupportOrigin | undefined,
): TurnInitiatorContext {
  return origin ? { hostSupportOrigins: [origin] } : {};
}

/**
 * Bound agent provenance without discarding its causal authority. Once the
 * chain exceeds the cap, retain the first hop and the newest hops in order;
 * consumers can still identify the root attempt while recent diagnostics stay
 * useful. The omitted middle is signalled separately by `viaTruncated`.
 */
export function clipAgentProvenanceHops(
  hops: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  if (hops.length <= MAX_AGENT_PROVENANCE_HOPS) return hops;
  return [hops[0]!, ...hops.slice(-(MAX_AGENT_PROVENANCE_HOPS - 1))];
}

export function initiatorContextForStorage(
  initiator: TurnInitiator,
  context: TurnInitiatorContext = {},
): TurnInitiatorContext {
  return initiator.label ? { ...context, label: initiator.label } : { ...context };
}

export function initiatorFromStorage(
  kind: string,
  subjectId: string,
  context: TurnInitiatorContext,
): TurnInitiator {
  const label =
    typeof context.label === "string" && context.label.length > 0 ? context.label : null;
  return {
    kind: kind === "subject" ? "subject" : "service",
    subjectId,
    ...(label ? { label } : {}),
  };
}

/**
 * Who sent a person's message, for the model: the label frozen with the turn
 * at acceptance (never re-read). Service, key, agent and scheduler turns have
 * no person behind the prompt, so they get none.
 */
export function humanTurnSenderLabel(row: {
  initiatorKind: string;
  initiatorContext: unknown;
}): string | null {
  if (row.initiatorKind !== "subject") return null;
  const context = row.initiatorContext;
  if (typeof context !== "object" || context === null || Array.isArray(context)) return null;
  const label = (context as Record<string, unknown>).label;
  return typeof label === "string" && label.trim() ? label : null;
}

/**
 * Whether two messages come from the same sender: the same person, or for a
 * message without a person behind it (a workspace key, a service), the same
 * exact sender. A queue edit keeps its message's authority, including the
 * sender's own (Only me) accounts, only when its own sender resubmits it;
 * anyone else's edit is their own new message.
 */
export function sameTurnSender(
  left: Pick<FrozenTurnInitiator, "initiator" | "initiatingHumanSubjectId">,
  right: Pick<FrozenTurnInitiator, "initiator" | "initiatingHumanSubjectId">,
): boolean {
  const person = (value: typeof left) =>
    value.initiatingHumanSubjectId?.trim() ||
    (value.initiator.kind === "subject" ? value.initiator.subjectId.trim() : "") ||
    null;
  const leftPerson = person(left);
  const rightPerson = person(right);
  if (leftPerson !== null || rightPerson !== null) return leftPerson === rightPerson;
  return (
    left.initiator.kind === right.initiator.kind &&
    left.initiator.subjectId === right.initiator.subjectId
  );
}

export function initiatorColumns(value: FrozenTurnInitiator): {
  initiatorKind: TurnInitiator["kind"];
  initiatorSubjectId: string;
  initiatorContext: TurnInitiatorContext;
} {
  return {
    initiatorKind: value.initiator.kind,
    initiatorSubjectId: value.initiator.subjectId,
    initiatorContext: initiatorContextForStorage(value.initiator, value.context),
  };
}

export function creatorColumns(value: FrozenTurnInitiator): {
  createdByKind: TurnInitiator["kind"];
  createdBySubjectId: string;
  createdByContext: TurnInitiatorContext;
} {
  return {
    createdByKind: value.initiator.kind,
    createdBySubjectId: value.initiator.subjectId,
    createdByContext: initiatorContextForStorage(value.initiator, value.context),
  };
}

function validAgentHops(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (hop): hop is Record<string, unknown> =>
      typeof hop === "object" && hop !== null && !Array.isArray(hop),
  );
}

/** Freeze the exact target turn's provenance without changing the new service principal. */
export function contextForCausalTurn(
  current: TurnInitiatorContext,
  causal: FrozenTurnInitiator,
  reference: { sessionId: string; turnId: string },
): TurnInitiatorContext {
  const { via, viaTruncated, hostSupportOrigins: _private, ...context } = causal.context;
  const hops = [
    ...validAgentHops(via),
    {
      kind: causal.initiator.kind === "subject" ? "human" : "service",
      ...reference,
      initiator: causal.initiator,
      context,
    },
  ];
  const clipped = clipAgentProvenanceHops(hops);
  return {
    ...contextWithFrozenCredentialRestrictions(current, [causal.context]),
    via: clipped,
    ...(viaTruncated === true || hops.length > clipped.length ? { viaTruncated: true } : {}),
  };
}

export async function frozenInitiatorForCommandActor(
  db: Database,
  workspaceId: string,
  actor: SessionCommandActor,
  subjectLabel?: string,
): Promise<FrozenTurnInitiator> {
  if (actor.type === "service") {
    return {
      initiator: {
        kind: "service",
        subjectId: actor.subjectId,
        ...(actor.subjectLabel ? { label: actor.subjectLabel } : {}),
      },
      context: { ...(actor.context ?? {}) },
      initiatingHumanSubjectId: null,
    };
  }
  if (actor.type !== "agent_attempt") {
    return {
      initiator: {
        kind: "subject",
        subjectId: actor.subjectId,
        ...(subjectLabel ? { label: subjectLabel } : {}),
      },
      context: hostSupportOriginContext(actor.hostSupportOrigin),
      initiatingHumanSubjectId: actor.subjectId,
    };
  }

  const [turn] = await db
    .select({
      initiatorKind: schema.sessionTurns.initiatorKind,
      initiatorSubjectId: schema.sessionTurns.initiatorSubjectId,
      initiatorContext: schema.sessionTurns.initiatorContext,
      initiatingHumanSubjectId: schema.sessionTurns.initiatingHumanSubjectId,
      metadata: schema.sessionTurns.metadata,
      sessionMetadata: schema.sessions.metadata,
    })
    .from(schema.sessionTurns)
    .innerJoin(
      schema.sessions,
      and(
        eq(schema.sessions.workspaceId, schema.sessionTurns.workspaceId),
        eq(schema.sessions.id, schema.sessionTurns.sessionId),
      ),
    )
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, workspaceId),
        eq(schema.sessionTurns.sessionId, actor.sessionId),
        eq(schema.sessionTurns.id, actor.turnId),
      ),
    )
    .limit(1);
  if (!turn) {
    throw new Error(`Agent initiator turn not found: ${actor.turnId}`);
  }
  const storedContext = turn.initiatorContext ?? {};
  const executionPolicy = readTurnExecutionPolicyV1(turn.metadata);
  const initialPolicy = readTurnExecutionPolicyV1(turn.sessionMetadata);
  const restricted =
    frozenCredentialRestriction(storedContext) === "developer_setup" ||
    (executionPolicy.kind === "valid" &&
      executionPolicy.policy.credentialRestriction === "developer_setup");
  const inheritedRestriction =
    restricted ||
    (initialPolicy.kind === "valid" &&
      initialPolicy.policy.credentialRestriction === "developer_setup");
  const inheritedHops = validAgentHops(storedContext.via);
  const hops = [
    ...inheritedHops,
    {
      kind: "agent",
      sessionId: actor.sessionId,
      turnId: actor.turnId,
      attemptId: actor.attemptId,
      executionGeneration: actor.executionGeneration,
    },
  ];
  const clipped = clipAgentProvenanceHops(hops);
  return {
    initiator: initiatorFromStorage(turn.initiatorKind, turn.initiatorSubjectId, storedContext),
    context: {
      ...storedContext,
      ...(inheritedRestriction ? { credentialRestriction: "developer_setup" } : {}),
      via: clipped,
      ...(hops.length > clipped.length ? { viaTruncated: true } : {}),
    },
    initiatingHumanSubjectId:
      turn.initiatingHumanSubjectId ??
      (turn.initiatorKind === "subject" ? turn.initiatorSubjectId : null),
  };
}
