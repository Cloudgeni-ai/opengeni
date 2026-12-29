import {
  LIMITED_CREDENTIAL_CONTEXT_KEY,
  UNATTRIBUTED_LEGACY_INITIATOR_SUBJECT_ID,
  readTurnExecutionPolicyV1,
  type ScheduledTaskRunAcceptedExecution,
  type TurnInitiator,
  type TurnInitiatorContext,
} from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import { type Database, withWorkspaceRls } from "./database";
import { type PrivateSubjectId, privateSubjectFromRow, privateSubjectSql } from "./private-subject";
import type { SessionCommandActor } from "./session-control/types";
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
  /** For an agent attempt read with `privateSubject`: whose Only me things it may read. */
  privateSubject?: PrivateSubjectId | null;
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

/**
 * Whether this work, or any work that led to it, was sent with a credential
 * limited to selected workspaces ({@link LIMITED_CREDENTIAL_CONTEXT_KEY}).
 * Only the key's presence counts, so an unexpected value still restricts.
 */
export function sentWithLimitedCredentialContext(
  context: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (!context) return false;
  return [context, ...validAgentHops(context.via).map((hop) => hop.context)].some(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      Object.hasOwn(value, LIMITED_CREDENTIAL_CONTEXT_KEY),
  );
}

/** Whether a run's schedule, or the caller who asked for this run, used a limited credential. */
export function scheduledRunHasLimitedCredential(
  accepted: ScheduledTaskRunAcceptedExecution,
): boolean {
  return (
    accepted.triggerInitiator.limitedCredential === true ||
    sentWithLimitedCredentialContext(accepted.task.createdByContext)
  );
}

/** The context, marked when any of the sources was sent with a limited credential. */
export function contextWithLimitedCredential(
  context: TurnInitiatorContext,
  sources: readonly (Readonly<Record<string, unknown>> | null | undefined)[],
): TurnInitiatorContext {
  return sources.some(sentWithLimitedCredentialContext)
    ? { ...context, [LIMITED_CREDENTIAL_CONTEXT_KEY]: true }
    : context;
}

/**
 * The context of a queued message its own sender resubmits: it follows the
 * credential they resubmit it with, so an edit neither drops nor keeps the
 * limit of the one they used before.
 */
export function contextForResubmission(
  context: TurnInitiatorContext,
  actor: SessionCommandActor,
): TurnInitiatorContext {
  if (actor.type !== "human") return context;
  const { [LIMITED_CREDENTIAL_CONTEXT_KEY]: _limited, ...own } = context;
  return actor.limitedCredential ? { ...own, [LIMITED_CREDENTIAL_CONTEXT_KEY]: true } : own;
}

/**
 * A goal's metadata after someone sets, changes or resumes it. A goal set with
 * a limited credential continues with that limit until a caller without it
 * sets or resumes the goal; undefined leaves it as it was.
 */
export function goalMetadataForCaller(
  metadata: Record<string, unknown>,
  limitedCredential: boolean | undefined,
): Record<string, unknown> {
  if (limitedCredential === undefined) return metadata;
  const { [LIMITED_CREDENTIAL_CONTEXT_KEY]: _limited, ...own } = metadata;
  return limitedCredential ? { ...own, [LIMITED_CREDENTIAL_CONTEXT_KEY]: true } : own;
}

/** Whether an exact turn was sent with, or follows from, a limited credential. */
export async function turnHasLimitedCredential(
  db: Database,
  workspaceId: string,
  turnId: string,
): Promise<boolean> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [turn] = await scopedDb
      .select({ context: schema.sessionTurns.initiatorContext })
      .from(schema.sessionTurns)
      .where(
        and(eq(schema.sessionTurns.workspaceId, workspaceId), eq(schema.sessionTurns.id, turnId)),
      )
      .limit(1);
    return sentWithLimitedCredentialContext(turn?.context);
  });
}

/**
 * Limits the rest of a running turn after a limited credential answered it.
 * The caller holds the turn's row lock; an already limited turn is unchanged.
 */
export async function markTurnLimitedInTransaction(
  tx: Database,
  turn: { id: string; workspaceId: string; initiatorContext: TurnInitiatorContext },
): Promise<void> {
  if (sentWithLimitedCredentialContext(turn.initiatorContext)) return;
  await tx
    .update(schema.sessionTurns)
    .set({
      initiatorContext: sql`coalesce(${schema.sessionTurns.initiatorContext}, '{}'::jsonb) || ${JSON.stringify({ [LIMITED_CREDENTIAL_CONTEXT_KEY]: true })}::jsonb`,
    })
    .where(
      and(
        eq(schema.sessionTurns.workspaceId, turn.workspaceId),
        eq(schema.sessionTurns.id, turn.id),
      ),
    );
}

/** Every coalesced causal source retains its ceiling, not only the first one. */
export function contextWithFrozenCredentialRestrictions(
  context: TurnInitiatorContext,
  sources: readonly (Readonly<Record<string, unknown>> | null | undefined)[],
): TurnInitiatorContext {
  const restrictions = [context, ...sources].map(frozenCredentialRestriction);
  return restrictions.includes("developer_setup")
    ? { ...context, credentialRestriction: "developer_setup" }
    : context;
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

/** `usage_events` refuses a context above this many bytes of `jsonb::text`. */
const MAX_USAGE_INITIATOR_CONTEXT_BYTES = 4096;

// Who acted: never dropped to make a usage record fit.
const REQUIRED_USAGE_CONTEXT_KEYS: ReadonlySet<string> = new Set([
  "label",
  "credentialRestriction",
  LIMITED_CREDENTIAL_CONTEXT_KEY,
]);

// What was charged. Opengeni's own values are small and always fit; an embedding
// host may send the same names at any size, so an oversized one is dropped last.
const BILLING_USAGE_CONTEXT_KEYS: ReadonlySet<string> = new Set([
  "creditDebitAttribution",
  "statelessUsage",
  "model",
]);

/**
 * Bytes of a value as PostgreSQL prints jsonb: a space after each `,` and `:`,
 * and every number in plain decimal. JavaScript writes 1e21 as `1e+21` and
 * 1e-7 as `1e-7`; jsonb keeps all the digits (`1000000000000000000000`,
 * `0.0000001`).
 */
function jsonbTextBytes(value: unknown): number {
  const json = JSON.stringify(value);
  const outsideStrings = json.replace(/"(?:[^"\\]|\\.)*"/g, "");
  const separators = outsideStrings.match(/[,:]/g)?.length ?? 0;
  let expanded = 0;
  for (const number of outsideStrings.matchAll(/-?(\d+)(?:\.(\d+))?e([+-]?\d+)/g)) {
    expanded += plainDecimalLength(number) - number[0].length;
  }
  return Buffer.byteLength(json) + separators + expanded;
}

/** Characters of `-?D[.F]eX` written without an exponent, as PostgreSQL's numeric prints it. */
function plainDecimalLength([text, whole, fraction = "", exponent]: RegExpMatchArray): number {
  const digits = whole!.length + fraction.length;
  const scale = fraction.length - Number(exponent);
  const sign = text.startsWith("-") ? 1 : 0;
  if (scale <= 0) return sign + digits - scale;
  return sign + Math.max(1, digits - scale) + 1 + scale;
}

/**
 * The initiator context a usage record keeps. A session's or turn's own context
 * can be larger than a usage record may store (a long agent chain, a large
 * batch of coalesced updates), and it stays complete there, on the row the
 * usage record names. The usage record then keeps who is responsible, the first
 * hop of the chain and as many of its nearest hops as fit. `contextTruncated`
 * marks such a shortened copy, and `viaTruncated` a chain with hops missing.
 */
export function usageInitiatorContext(context: TurnInitiatorContext): TurnInitiatorContext {
  const fits = (value: TurnInitiatorContext) =>
    jsonbTextBytes(value) <= MAX_USAGE_INITIATOR_CONTEXT_BYTES;
  if (fits(context)) return context;

  const { via, updateIds: _updateIds, ...rest } = context;
  const bounded: TurnInitiatorContext = { ...rest, contextTruncated: true };
  if (typeof bounded.label === "string") bounded.label = [...bounded.label].slice(0, 256).join("");
  const largestFirst = Object.keys(rest)
    .filter((key) => !REQUIRED_USAGE_CONTEXT_KEYS.has(key))
    .sort((left, right) => jsonbTextBytes([rest[right]]) - jsonbTextBytes([rest[left]]));
  const hops = validAgentHops(via).map(({ context: _context, ...hop }) => hop);
  const withHops = (kept: Array<Record<string, unknown>>): TurnInitiatorContext => ({
    ...bounded,
    ...(hops.length > 0 ? { via: kept } : {}),
    ...(kept.length < hops.length ? { viaTruncated: true } : {}),
  });
  // The first and the nearest hop come before keys only the embedding host reads.
  const ends = hops.length > 1 ? [hops[0]!, hops.at(-1)!] : hops;
  for (const key of largestFirst) {
    if (BILLING_USAGE_CONTEXT_KEYS.has(key)) continue;
    if (fits(withHops(ends))) break;
    delete bounded[key];
  }
  for (const key of largestFirst) {
    if (fits(withHops([]))) break;
    delete bounded[key];
  }
  if (!fits(withHops(ends))) return withHops([]);
  let kept = ends;
  for (let index = hops.length - 2; index > 0; index--) {
    const next = [hops[0]!, ...hops.slice(index)];
    if (!fits(withHops(next))) break;
    kept = next;
  }
  return withHops(kept);
}

/** The initiator columns of a `usage_events` row (see {@link usageInitiatorContext}). */
export function usageInitiatorColumns(
  value: FrozenTurnInitiator,
): ReturnType<typeof initiatorColumns> {
  const columns = initiatorColumns(value);
  return { ...columns, initiatorContext: usageInitiatorContext(columns.initiatorContext) };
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
  const { via, viaTruncated, ...context } = causal.context;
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
    ...contextWithLimitedCredential(current, [causal.context]),
    ...(frozenCredentialRestriction(causal.context)
      ? { credentialRestriction: "developer_setup" }
      : {}),
    via: clipped,
    ...(viaTruncated === true || hops.length > clipped.length ? { viaTruncated: true } : {}),
  };
}

export async function frozenInitiatorForCommandActor(
  db: Database,
  workspaceId: string,
  actor: SessionCommandActor,
  subjectLabel?: string,
  read: { privateSubject?: true } = {},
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
      context: actor.limitedCredential ? { [LIMITED_CREDENTIAL_CONTEXT_KEY]: true } : {},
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
      ...(read.privateSubject
        ? {
            privateSubject: sql<string | null>`${privateSubjectSql({
              accountId: sql`${schema.sessionTurns.accountId}`,
              workspaceId,
              subjectId: sql`coalesce(${schema.sessionTurns.initiatingHumanSubjectId},
                case when ${schema.sessionTurns.initiatorKind} = 'subject'
                  then ${schema.sessionTurns.initiatorSubjectId} end)`,
            })}`,
          }
        : {}),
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
      ...contextWithLimitedCredential(storedContext, [storedContext]),
      ...(inheritedRestriction ? { credentialRestriction: "developer_setup" } : {}),
      via: clipped,
      ...(hops.length > clipped.length ? { viaTruncated: true } : {}),
    },
    initiatingHumanSubjectId:
      turn.initiatingHumanSubjectId ??
      (turn.initiatorKind === "subject" ? turn.initiatorSubjectId : null),
    ...(read.privateSubject ? { privateSubject: privateSubjectFromRow(turn.privateSubject) } : {}),
  };
}
