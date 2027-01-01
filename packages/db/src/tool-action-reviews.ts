import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { parseVerifiedAttemptToolCatalog } from "@opengeni/codemode";
import {
  approvalIdentifier,
  editableReviewEmail,
  editedReviewEmail,
  McpConnectionAccountBindings,
  ToolActionReview,
  toolReviewContextForViewer,
  toolReviewIdempotencyKeys,
  resolveWorkspaceDecisionCardsEnabled,
  type ToolReviewAccessNeeded,
  toolReviewContextFromSchema,
  type ToolReviewContext,
  type ToolReviewReasonCode,
  ToolReviewAgentRule,
  toolReviewAction,
  toolReviewDetails,
  toolReviewArgumentTimes,
  toolReviewFields,
  type ToolReviewStatus,
  type ToolReviewTime,
  decodeReviewArguments,
  toolReviewChanges,
  toolReviewChangedSinceRequested,
  toolReviewOtherFields,
  toolReviewChangeSummary,
  toolReviewAddressChange,
  TOOL_REVIEW_CHANGED,
  type ToolReviewChange,
} from "@opengeni/contracts";
import { toolKnownToReachNobody } from "@opengeni/contracts/approvable-unseen";
import { approvalNeedsCard } from "@opengeni/contracts/tool-review-reach";
import {
  appActionCallPathIds,
  appActionChangeKind,
  appActionKnownHarmless,
  appActionTargetParameter,
  findAppAction,
} from "@opengeni/contracts/app-actions";
import { resolveAppActionTargets } from "./app-action-targets";
import { getConnectionMetadata } from "./connection-metadata";
import { missingRequestedScopes } from "./connection-token-resolver/binding";
import { type Database, withRlsContext, withWorkspaceSubjectRls } from "./database";
import { hasEncodedNames, withReadableNames } from "./connections/readable-email-names";
import * as schema from "./schema";
import { hydrateStoredAttemptToolCatalog } from "./session-content-blobs";
import { connectorActionFingerprint } from "./connector-action-fingerprint";
import { fromPostgresLosslessJson } from "./lossless-json";
import { isGitHubGatewayApprovalId } from "./github-gateway";
import { PERSONAL_WORKSPACE_EXTERNAL_SOURCE } from "./personal-workspace-membership";
import {
  accountOwnerLabelForTurn,
  personalConnectionOwnerForTurn,
} from "./personal-connection-approval";

type ReviewScope = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  approvalId: string;
};

/** Live turn states in which a sibling decision is resuming the pause. */
const RESUMING_TURN_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "recovering",
  "waiting_capacity",
]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Whether the decision endpoint takes a decision for this approval while its
 * turn resumes from a sibling decision. Mirrors `acceptSessionApprovalDecision`:
 * the turn is still the session's active one, the approval is in the turn's
 * latest pause, its call has not settled, and the next resume can still apply
 * it (a model tool call held for approval, or a programmatic call waiting on
 * review).
 */
async function decidableWhileResuming(
  db: Database,
  input: ReviewScope,
  turnId: string,
): Promise<boolean> {
  return await withRlsContext(db, input, async (scoped) => {
    const [session] = await scoped
      .select({ activeTurnId: schema.sessions.activeTurnId })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.id, input.sessionId),
        ),
      )
      .limit(1);
    if (session?.activeTurnId !== turnId) return false;
    const [runState] = await scoped
      .select({
        pendingApprovals: schema.agentRunStates.pendingApprovals,
        pendingApprovalsCodecVersion: schema.agentRunStates.pendingApprovalsCodecVersion,
      })
      .from(schema.agentRunStates)
      .where(
        and(
          eq(schema.agentRunStates.workspaceId, input.workspaceId),
          eq(schema.agentRunStates.sessionId, input.sessionId),
          eq(schema.agentRunStates.turnId, turnId),
        ),
      )
      .orderBy(desc(schema.agentRunStates.stateVersion))
      .limit(1);
    if (!runState) return false;
    let pending: unknown;
    try {
      pending = fromPostgresLosslessJson(
        runState.pendingApprovals,
        runState.pendingApprovalsCodecVersion,
      );
    } catch {
      return false;
    }
    if (
      !Array.isArray(pending) ||
      !pending.some((item) => approvalIdentifier(item) === input.approvalId)
    )
      return false;
    const [call] = await scoped
      .select({
        interruptionKind: schema.sessionPendingToolCalls.interruptionKind,
        hasResult: sql<boolean>`${schema.sessionPendingToolCalls.resultItem} is not null`,
      })
      .from(schema.sessionPendingToolCalls)
      .where(
        and(
          eq(schema.sessionPendingToolCalls.workspaceId, input.workspaceId),
          eq(schema.sessionPendingToolCalls.turnId, turnId),
          eq(schema.sessionPendingToolCalls.callId, input.approvalId),
        ),
      )
      .limit(1);
    if (call)
      return (
        !call.hasResult &&
        (call.interruptionKind === "approval" ||
          call.interruptionKind === "interaction_intervention")
      );
    if (isGitHubGatewayApprovalId(input.approvalId)) {
      const [request] = await scoped
        .select({ id: schema.connectorActionRequests.id })
        .from(schema.connectorActionRequests)
        .where(
          and(
            eq(schema.connectorActionRequests.workspaceId, input.workspaceId),
            eq(schema.connectorActionRequests.sessionId, input.sessionId),
            eq(schema.connectorActionRequests.turnId, turnId),
            eq(schema.connectorActionRequests.approvalId, input.approvalId),
            eq(schema.connectorActionRequests.status, "pending"),
          ),
        )
        .limit(1);
      return request !== undefined;
    }
    if (!UUID_PATTERN.test(input.approvalId)) return false;
    const [operation] = await scoped
      .select({ operationId: schema.sessionAttemptCodemodeCalls.operationId })
      .from(schema.sessionAttemptCodemodeCalls)
      .where(
        and(
          eq(schema.sessionAttemptCodemodeCalls.workspaceId, input.workspaceId),
          eq(schema.sessionAttemptCodemodeCalls.sessionId, input.sessionId),
          eq(schema.sessionAttemptCodemodeCalls.turnId, turnId),
          eq(schema.sessionAttemptCodemodeCalls.operationId, input.approvalId),
          eq(schema.sessionAttemptCodemodeCalls.state, "waiting_for_approval"),
        ),
      )
      .limit(1);
    return operation !== undefined;
  });
}

async function reviewSnapshot(db: Database, input: ReviewScope) {
  return await withRlsContext(db, input, async (scoped) => {
    const [record] = await scoped
      .select({
        request: schema.connectorActionRequests,
        turn: schema.sessionTurns,
        operation: schema.sessionAttemptCodemodeCalls,
        wait: schema.connectorActionWaits,
        archivedAt: schema.sessions.archivedAt,
      })
      .from(schema.connectorActionRequests)
      .innerJoin(
        schema.sessionTurns,
        and(
          eq(schema.sessionTurns.id, schema.connectorActionRequests.turnId),
          eq(schema.sessionTurns.workspaceId, input.workspaceId),
        ),
      )
      .innerJoin(
        schema.sessions,
        and(
          eq(schema.sessions.id, schema.connectorActionRequests.sessionId),
          eq(schema.sessions.workspaceId, input.workspaceId),
        ),
      )
      .leftJoin(
        schema.sessionAttemptCodemodeCalls,
        eq(schema.sessionAttemptCodemodeCalls.approvalRequestId, schema.connectorActionRequests.id),
      )
      .leftJoin(
        schema.connectorActionWaits,
        eq(schema.connectorActionWaits.requestId, schema.connectorActionRequests.id),
      )
      .where(
        and(
          eq(schema.connectorActionRequests.accountId, input.accountId),
          eq(schema.connectorActionRequests.workspaceId, input.workspaceId),
          eq(schema.connectorActionRequests.sessionId, input.sessionId),
          eq(schema.connectorActionRequests.approvalId, input.approvalId),
        ),
      )
      .orderBy(desc(schema.connectorActionRequests.createdAt))
      .limit(1);
    if (!record) return null;
    if (record.request.reviewArguments === null) {
      // Compatibility for existing reviews. Recover only bytes matching the original digest.
      const states = await scoped
        .select()
        .from(schema.agentRunStates)
        .where(
          and(
            eq(schema.agentRunStates.workspaceId, input.workspaceId),
            eq(schema.agentRunStates.sessionId, input.sessionId),
            eq(schema.agentRunStates.turnId, record.request.turnId),
          ),
        )
        .orderBy(desc(schema.agentRunStates.stateVersion))
        .limit(32);
      for (const state of states) {
        // Recovery is best effort: one unreadable state must not hide the
        // decision. Unrecovered arguments leave decline as the only response.
        let pending: unknown;
        try {
          pending = fromPostgresLosslessJson(
            state.pendingApprovals,
            state.pendingApprovalsCodecVersion,
          );
        } catch {
          continue;
        }
        if (!Array.isArray(pending)) continue;
        for (const value of pending) {
          if (!value || typeof value !== "object") continue;
          const item = value as Record<string, unknown>;
          const raw =
            item.rawItem && typeof item.rawItem === "object"
              ? (item.rawItem as Record<string, unknown>)
              : {};
          if ((raw.callId ?? raw.id ?? item.id ?? item.callId) !== input.approvalId) continue;
          let args = item.arguments ?? raw.arguments;
          if (typeof args === "string") {
            try {
              args = JSON.parse(args);
            } catch {
              continue;
            }
          }
          let fingerprint: string;
          try {
            fingerprint = connectorActionFingerprint({ ...record.request, arguments: args });
          } catch {
            continue;
          }
          if (fingerprint !== record.request.actionFingerprint) continue;
          record.request.reviewArguments = JSON.stringify(args);
          break;
        }
        if (record.request.reviewArguments !== null) break;
      }
      // Recovered bytes predate the saved review context, so the context that
      // hides schema-protected fields must be proven from the immutable catalog of
      // the attempt that created the request. Without that proof the arguments
      // stay hidden and decline remains the only response.
      if (record.request.reviewArguments !== null && record.request.reviewContext === null) {
        const context = await catalogReviewContext(scoped, input, record);
        if (context) record.request.reviewContext = context;
        else record.request.reviewArguments = null;
      }
    }
    return record;
  });
}

async function catalogReviewContext(
  scoped: Database,
  input: ReviewScope,
  record: {
    request: typeof schema.connectorActionRequests.$inferSelect;
    turn: typeof schema.sessionTurns.$inferSelect;
  },
): Promise<ToolReviewContext | null> {
  try {
    const { request, turn } = record;
    const [stored] = await scoped
      .select({
        catalog: schema.sessionAttemptToolCatalogs.catalog,
        contentRefs: schema.sessionAttemptToolCatalogs.contentRefs,
      })
      .from(schema.sessionAttemptToolCatalogs)
      .where(
        and(
          eq(schema.sessionAttemptToolCatalogs.accountId, input.accountId),
          eq(schema.sessionAttemptToolCatalogs.workspaceId, input.workspaceId),
          eq(schema.sessionAttemptToolCatalogs.sessionId, input.sessionId),
          eq(schema.sessionAttemptToolCatalogs.turnId, request.turnId),
          eq(schema.sessionAttemptToolCatalogs.attemptId, request.creationAttemptId),
          eq(
            schema.sessionAttemptToolCatalogs.executionGeneration,
            request.creationExecutionGeneration,
          ),
        ),
      )
      .limit(1);
    if (!stored) return null;
    const entries = parseVerifiedAttemptToolCatalog(
      await hydrateStoredAttemptToolCatalog(scoped, stored),
    ).entries.filter(
      (item) =>
        item.identity.serverId === request.serverId && item.identity.toolName === request.toolName,
    );
    if (entries.length !== 1) return null;
    const entry = entries[0]!;
    const bindings = McpConnectionAccountBindings.safeParse(turn.mcpAccountBindings);
    const binding = bindings.success
      ? bindings.data.find((item) => item.serverId === request.serverId)
      : undefined;
    return toolReviewContextFromSchema(entry.inputSchema, {
      kind:
        entry.source === "mcp" && binding?.providerDomain === "gmailmcp.googleapis.com"
          ? "gmail"
          : "generic",
      ...(entry.title ? { title: entry.title } : {}),
      ...(binding?.accountLabel ? { accountLabel: binding.accountLabel } : {}),
    });
  } catch {
    return null;
  }
}

/**
 * Whose own (Only me) login an action runs on, with their frozen name, or
 * null for workspace logins. It never changes once the action exists, so a
 * card rendered from it is the same on every retry.
 *
 * The caller must independently authorize this session. RLS remains active here.
 */
export async function getToolActionAccountOwner(
  db: Database,
  input: ReviewScope,
): Promise<{ subjectId: string; label: string | null } | null> {
  const record = await reviewSnapshot(db, input);
  if (!record) return null;
  const owner = personalConnectionOwnerForTurn({
    connectionId: record.request.connectionId,
    mcpAccountBindings: record.turn.mcpAccountBindings,
    personalConnectionDelegations: record.turn.personalConnectionDelegations,
  });
  return owner ? { subjectId: owner, label: accountOwnerLabelForTurn(owner, record.turn) } : null;
}

/**
 * What the card describes: the email as the person changed it, once they
 * approved that. Encoded names are read out only where the workspace has
 * decision cards; elsewhere the lines stay as they were saved.
 */
async function shownReviewContext(
  db: Database,
  scope: ReviewScope,
  request: typeof schema.connectorActionRequests.$inferSelect,
): Promise<ToolReviewContext | undefined> {
  const saved = request.reviewContext ?? undefined;
  const context =
    saved?.email && hasEncodedNames(saved.email) && (await decisionCardsOn(db, scope))
      ? withReadableNames(saved)
      : saved;
  return context?.email && request.approvedEdits
    ? { ...context, email: editedReviewEmail(context.email, request.approvedEdits) }
    : context;
}

/**
 * The card leaves out a call's idempotency keys where the workspace has
 * decision cards; elsewhere it lists them as it did. Details keeps them.
 */
async function withoutIdempotencyKeys(
  context: ToolReviewContext | undefined,
  keys: readonly string[],
  cardsOn: () => Promise<boolean>,
): Promise<ToolReviewContext | undefined> {
  if (keys.length === 0 || !(await cardsOn())) return context;
  return {
    ...(context ?? { kind: "generic" }),
    detailsOnly: [...(context?.detailsOnly ?? []), ...keys],
  };
}

async function decisionCardsOn(db: Database, scope: ReviewScope): Promise<boolean> {
  return await withRlsContext(db, scope, async (scoped) => {
    const [workspace] = await scoped
      .select({ settings: schema.workspaces.settings })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, scope.workspaceId))
      .limit(1);
    return resolveWorkspaceDecisionCardsEnabled(workspace?.settings);
  });
}

/**
 * The approvals a pause asks for, read as the person its push goes to. Null
 * when they can't all be named.
 */
export async function listPauseApprovals(
  db: Database,
  input: { workspaceId: string; subjectId: string; sessionId: string; sequence: number },
): Promise<{ accountId: string; approvalIds: string[] } | null> {
  const [event] = await withWorkspaceSubjectRls(
    db,
    input.workspaceId,
    input.subjectId,
    async (tx) =>
      await tx
        .select({
          accountId: schema.sessionEvents.accountId,
          payload: schema.sessionEvents.payload,
          payloadCodecVersion: schema.sessionEvents.payloadCodecVersion,
        })
        .from(schema.sessionEvents)
        .where(
          and(
            eq(schema.sessionEvents.workspaceId, input.workspaceId),
            eq(schema.sessionEvents.sessionId, input.sessionId),
            eq(schema.sessionEvents.sequence, input.sequence),
            inArray(schema.sessionEvents.type, [
              "session.requiresAction",
              "session.approval.waiting",
            ]),
          ),
        )
        .limit(1),
    undefined,
    "none",
  );
  if (!event) return null;
  const payload = fromPostgresLosslessJson(event.payload, event.payloadCodecVersion) as {
    approvals?: unknown;
  } | null;
  if (!Array.isArray(payload?.approvals) || payload.approvals.length === 0) return null;
  const approvalIds: string[] = [];
  for (const approval of payload.approvals) {
    const id = approvalIdentifier(approval);
    if (id === null) return null;
    approvalIds.push(id);
  }
  return { accountId: event.accountId, approvalIds };
}

/** The HTTP/core caller must independently authorize this session. RLS remains active here. */
export async function getToolActionReview(
  db: Database,
  input: ReviewScope & {
    /** A replayed approval must not inherit the decision of a later turn with the same call id. */
    expectedTurnId?: string | undefined;
    /**
     * Who is looking. An action that runs on another person's own account
     * offers this viewer only Decline; omitted, the review is unpersonalized.
     */
    viewerSubjectId?: string;
    /** They are signed in to the app, so they may change the action before approving it. */
    viewerIsSignedInPerson?: boolean;
  },
): Promise<ToolActionReview | null> {
  const { viewerSubjectId, viewerIsSignedInPerson, expectedTurnId, ...scope } = input;
  const record = await reviewSnapshot(db, scope);
  if (!record || (expectedTurnId !== undefined && record.turn.id !== expectedTurnId)) return null;
  const { request, operation, turn, wait, archivedAt } = record;
  let status: ToolReviewStatus =
    request.status === "uncertain"
      ? "unknown"
      : request.status === "blocked"
        ? "blocked"
        : request.status;
  if (operation?.state === "outcome_unknown") status = "unknown";
  else if (operation?.state === "cancelled")
    status =
      operation.errorCode === "approval_stale"
        ? "stale"
        : operation.errorCode === "approval_rejected"
          ? "rejected"
          : "cancelled";
  else if (operation?.state === "completed") status = "completed";
  else if (operation?.state === "failed") status = "failed";
  else if (operation?.executionStartedAt) status = "executing";
  // An email that waits without its turn closes with its chat, not with that turn.
  else if (wait) {
    if (wait.closedAt && ["pending", "approved"].includes(status)) status = "cancelled";
  } else if (
    ["completed", "failed", "cancelled", "superseded"].includes(turn.status) &&
    ["pending", "approved"].includes(status)
  )
    status = "cancelled";
  // A person can always decline a waiting action. Approving needs the exact saved
  // arguments; when an older request's arguments cannot be recovered, decline is
  // the only safe decision and keeps the session from staying stuck.
  // Deciding one of a pause's approvals resumes the turn (queued, running,
  // ...); the others stay waiting meanwhile wherever the decision endpoint
  // still takes their decision. A turn that ended already made its pending
  // actions "cancelled" above.
  const waiting =
    status === "pending" &&
    // An archived chat refuses the decision until it is restored.
    ((wait !== null && archivedAt === null) ||
      turn.status === "requires_action" ||
      (RESUMING_TURN_STATUSES.has(turn.status) &&
        (await decidableWhileResuming(db, scope, turn.id))));
  const args = request.reviewArguments;
  const context = await shownReviewContext(db, scope, request);
  const parsed = decodeReviewArguments(args);
  const accountOwner = personalConnectionOwnerForTurn({
    connectionId: request.connectionId,
    mcpAccountBindings: turn.mcpAccountBindings,
    personalConnectionDelegations: turn.personalConnectionDelegations,
  });
  const ownerOnly =
    waiting &&
    viewerSubjectId !== undefined &&
    accountOwner !== null &&
    accountOwner !== viewerSubjectId;
  const ownerLabel = ownerOnly ? accountOwnerLabelForTurn(accountOwner!, turn) : null;
  // Whether or not the action still waits: another person's account details
  // never reach this viewer.
  const viewerIsNotAccountOwner =
    viewerSubjectId !== undefined && accountOwner !== null && accountOwner !== viewerSubjectId;
  // In a chat shared with the workspace, the owner is told the decision is
  // theirs alone; in their own chats that goes without saying.
  const approvedByViewer =
    waiting &&
    accountOwner !== null &&
    accountOwner === viewerSubjectId &&
    request.reviewArguments !== null &&
    (await sessionSharedWithWorkspace(db, scope));
  // What an update changes, against the values read when it was requested
  // (as the person who asked), and whether the record moved on since. The
  // person it was read as always sees it again as it was; another person
  // only while they can see the record themselves, and never values a
  // paired read fetched, which may be the asker's own (a draft).
  const appAction = request.serverId === "opengeni" && request.toolName === "admin_action_call";
  const changeKind = appAction ? appActionChangeKind(parsed) : undefined;
  const before = context?.before;
  const after = before ? context?.after : undefined;
  // What the call sets: an app action's request body, any other tool's arguments.
  const body = appAction ? parsed?.body : parsed;
  const computed = before ? toolReviewChanges(body, before, after) : [];
  const readAsViewer = viewerSubjectId !== undefined && before?.subjectId === viewerSubjectId;
  const pairedRead = before?.source === "paired_read";
  // Already stale by its own snapshot: no read changes that.
  const staleWhenAsked = toolReviewChangedSinceRequested(body, before);
  const live =
    appAction &&
    computed.length > 0 &&
    viewerSubjectId !== undefined &&
    (readAsViewer || !pairedRead) &&
    (!readAsViewer || (waiting && before?.revision !== undefined && !staleWhenAsked))
      ? await appActionTargetForViewer(db, scope, viewerSubjectId, parsed)
      : undefined;
  // Another server's values were read through the chat's connection: its
  // own login's owner sees them, else the person whose message started the
  // turn; nobody else, since their access to that service isn't known.
  const readsAsConnection =
    !appAction &&
    viewerSubjectId !== undefined &&
    viewerSubjectId === (accountOwner ?? turn.initiatingHumanSubjectId ?? undefined);
  // Without a person looking (a Slack thread, an API key), nobody's access
  // is known: the card's saved counts and "Changed" are all it says.
  const visible =
    computed.length > 0 &&
    (appAction ? readAsViewer || (!pairedRead && live?.visible === true) : readsAsConnection);
  const checked = visible ? ToolActionReview.shape.changes.safeParse(computed) : undefined;
  const changes = checked?.success ? (checked.data ?? []) : [];
  const otherFields = changes.length > 0 ? toolReviewOtherFields(body, before, after) : [];
  const changedSinceRequested =
    changes.length > 0 &&
    toolReviewChangedSinceRequested(body, before, waiting ? live?.revision : undefined);
  // Names of affected people and events follow the same rule: anyone else, and
  // a view without a person, gets the shared wording ("3 guests").
  const viewerContext = await withoutIdempotencyKeys(
    toolReviewContextForViewer(context, readsAsConnection),
    toolReviewIdempotencyKeys(parsed),
    () => decisionCardsOn(db, scope),
  );
  const reviewFields = toolReviewFields(args, viewerContext, request.toolName);
  // The card's saved lines say only "Changed" for a short value; this
  // viewer may see what it changes from and to.
  const shownFields =
    changes.length > 0
      ? withChangeValues(
          reviewFields,
          changes,
          // An event's card already has its own rows for guests who leave.
          context?.event
            ? []
            : changes.filter(
                (change) => change.after === null && !Object.hasOwn(Object(body), change.key),
              ),
        )
      : reviewFields;
  const unreadSamples = new Set(context?.unreadSamples);
  const samples = context?.samples
    // An API call's samples come from its own path; Gmail's from its arguments.
    ?.filter(({ id }) => context.kind === "api" || (parsed && selectsMessage(parsed, id)))
    .map((sample) => ({
      ...sample,
      ...(unreadSamples.has(sample.id)
        ? { unread: parsed?.threadId === sample.id ? "conversation" : "message" }
        : {}),
    }));
  const times = shownTimes(
    [
      ...(viewerContext?.times ?? []),
      ...(context?.kind === "api" ? toolReviewArgumentTimes(parsed) : []),
    ],
    [
      ...shownFields.fields.map((field) => field.preview),
      ...(samples ?? []).map((sample) => sample.subtitle),
      ...changes.flatMap((change) => [change.before, change.after]),
    ],
  );
  // Opengeni's own server ID is reserved; any other may be chosen by a person,
  // so there the address counts.
  const knownHarmless =
    waiting &&
    (appAction
      ? appActionKnownHarmless(parsed)
      : toolKnownToReachNobody(
          request.serverId === "opengeni" ? "opengeni" : context?.server,
          request.toolName,
        ));
  // Read from the whole call: the inbox and a notification see only its rows.
  const approveOnCard =
    waiting &&
    // Nobody approves an email they can't tell from a list.
    (unreadSamples.size > 0 ||
      (appAction
        ? !knownHarmless
        : approvalNeedsCard({
            toolName: request.toolName,
            args: parsed,
            shown: reviewFields.fields,
            all:
              reviewFields.moreFields > 0
                ? toolReviewFields(args, viewerContext, request.toolName, Infinity).fields
                : reviewFields.fields,
            email: context?.email !== undefined,
            event: context?.event !== undefined,
            gmail: context?.kind === "gmail",
            ...(readsAsConnection && before
              ? { changes: computed, current: Object.keys(before.values) }
              : {}),
          })));
  // Only a viewer who could approve is asked for the provider's access. Access
  // allowed since the action was saved is not asked for again while it waits.
  // It stays after the decision, and always without a viewer, so a surface
  // that renders this review once (a Slack message, retried under one id)
  // shows the same content again.
  const accessNeeded =
    !viewerIsNotAccountOwner &&
    request.reviewArguments !== null &&
    context?.accessNeeded &&
    !(
      waiting &&
      viewerSubjectId !== undefined &&
      (await accessAllowedSince(db, scope, turn, context.accessNeeded, viewerSubjectId))
    )
      ? context.accessNeeded
      : undefined;
  // Only a person who may approve it, and only where the workspace has
  // decision cards; the setting is read only for an email that could be edited.
  const editableEmail =
    waiting && !ownerOnly && viewerIsSignedInPerson && request.inputRound === 0
      ? editableReviewEmail(request.toolName, args, context)
      : undefined;
  const editable = editableEmail && (await decisionCardsOn(db, scope)) ? editableEmail : undefined;
  return ToolActionReview.parse({
    version: 1,
    id: request.approvalId,
    actionDigest: request.actionFingerprint,
    revision: `${request.updatedAt.toISOString()}:${operation?.updatedAt.toISOString() ?? turn.updatedAt.toISOString()}`,
    status,
    ...toolReviewAction(request.toolName, args, context),
    toolName: request.toolName.slice(0, 256),
    ...(context?.accountLabel ? { accountLabel: context.accountLabel } : {}),
    ...(samples ? { samples } : {}),
    ...shownFields,
    ...(times.length > 0 ? { times } : {}),
    ...toolReviewReason(status, request.policySource, request.agentRule),
    createdAt: request.createdAt.toISOString(),
    updatedAt: (operation?.updatedAt ?? request.updatedAt).toISOString(),
    availableActions: waiting
      ? request.reviewArguments !== null && !ownerOnly
        ? ["approve", "reject"]
        : ["reject"]
      : [],
    ...(ownerOnly
      ? { approvedBy: "account_owner", ...(ownerLabel ? { accountOwnerLabel: ownerLabel } : {}) }
      : approvedByViewer
        ? { approvedBy: "you" }
        : {}),
    ...(accessNeeded ? { accessNeeded } : {}),
    ...(changes.length > 0 ? { changes } : {}),
    ...(otherFields.length > 0 ? { otherFields } : {}),
    ...(changedSinceRequested ? { changedSinceRequested: true } : {}),
    ...(changeKind ? { changeKind } : {}),
    detailsAvailable: args !== null,
    ...(editable ? { editable } : {}),
    ...(request.approvedEdits ? { edited: true } : {}),
    ...(approveOnCard ? { approveOnCard: true } : {}),
    ...(knownHarmless ? { knownHarmless: true } : {}),
  });
}

/**
 * Whether the action's account now holds the access its saved review asked
 * for. Read as the viewer in the workspace the account lives in, which the
 * turn froze; an account that can't be read, or has to sign in again, still
 * asks.
 */
async function accessAllowedSince(
  db: Database,
  scope: ReviewScope,
  turn: typeof schema.sessionTurns.$inferSelect,
  needed: ToolReviewAccessNeeded,
  viewerSubjectId: string,
): Promise<boolean> {
  if (!UUID_PATTERN.test(needed.connectionId)) return false;
  const bindings = McpConnectionAccountBindings.safeParse(turn.mcpAccountBindings);
  const binding = bindings.success
    ? bindings.data.find((item) => item.connectionId === needed.connectionId)
    : undefined;
  const connection = await getConnectionMetadata(
    db,
    binding?.originWorkspaceId ?? scope.workspaceId,
    needed.connectionId,
    viewerSubjectId,
  );
  return (
    connection?.status === "active" &&
    missingRequestedScopes(needed.scopes, connection.grantedScopes, connection.providerDomain)
      .length === 0
  );
}

/** Whether a Gmail call names this message or conversation. */
function selectsMessage(args: Record<string, unknown>, id: string): boolean {
  return (
    args.messageId === id ||
    args.threadId === id ||
    (Array.isArray(args.messageIds) && args.messageIds.includes(id))
  );
}

/** The moments this viewer's card names; one it leaves out isn't told on the side. */
function shownTimes(
  times: readonly ToolReviewTime[],
  texts: readonly (string | null | undefined)[],
): ToolReviewTime[] {
  return times
    .filter(({ text }, index) => {
      const first = times.findIndex((time) => time.text === text) === index;
      return first && texts.some((shown) => shown?.includes(text));
    })
    .slice(0, 16);
}

/** At most this many rows, as `toolReviewFields` returns. */
const REVIEW_ROWS_MAX = 16;

/**
 * Card lines that say only "Changed", with the change's old and new value, and
 * whom a list of addresses gains and loses. `leftOut` are the changes made by
 * leaving an argument out (a draft written without its Cc): no row stands for
 * them, so removed addresses get one.
 */
function withChangeValues(
  { fields, moreFields }: Pick<ToolActionReview, "fields" | "moreFields">,
  changes: readonly ToolReviewChange[],
  leftOut: readonly ToolReviewChange[],
): Pick<ToolActionReview, "fields" | "moreFields"> {
  const rows = fields.map((field) => {
    // An app action's saved line says "Changed"; another tool's argument
    // row is the field the change is keyed by.
    const change =
      field.preview === TOOL_REVIEW_CHANGED
        ? changes.find((entry) => entry.format === "value" && entry.label === field.label)
        : field.key !== undefined
          ? changes.find((entry) => entry.key === field.key)
          : undefined;
    if (!change) return field;
    const named = toolReviewAddressChange(change);
    if (named === undefined)
      return { ...field, preview: toolReviewChangeSummary(change), truncated: false };
    // The count is of the addresses sent, not of the lines shown.
    const { count: _count, ...row } = field;
    return { ...row, preview: named, truncated: false };
  });
  const left = leftOut.flatMap((change) => {
    if (fields.some((field) => field.key === change.key)) return [];
    const preview = toolReviewAddressChange(change);
    return preview === undefined
      ? []
      : [
          {
            path: `/${change.key}`,
            key: change.key,
            label: change.label,
            preview,
            truncated: false,
          },
        ];
  });
  // Beside the other recipients, or first: the card may show only the first rows.
  // On a full card they are counted instead: a row that names whom the action
  // reaches must stay, or the action could be approved without showing them.
  const at = rows
    .map((row) =>
      changes.some(
        (change) => change.key === row.key && toolReviewAddressChange(change) !== undefined,
      ),
    )
    .lastIndexOf(true);
  const shown = left.slice(0, Math.max(0, REVIEW_ROWS_MAX - rows.length));
  return {
    fields: [...rows.slice(0, at + 1), ...shown, ...rows.slice(at + 1)],
    moreFields: moreFields + left.length - shown.length,
  };
}

/**
 * Whether the viewer can see an app action's target now, and its version,
 * read with their own access and without the values an approval compares;
 * undefined when it can't be read, so nothing is shown or claimed.
 */
async function appActionTargetForViewer(
  db: Database,
  scope: ReviewScope,
  viewerSubjectId: string,
  args: Record<string, unknown> | null,
): Promise<{ visible: boolean; revision: string | undefined } | undefined> {
  const call = appActionCallPathIds(args, scope.workspaceId);
  const parameter = call ? appActionTargetParameter(call.entry) : undefined;
  if (!parameter) return undefined;
  const targets = await resolveAppActionTargets(
    db,
    {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      subjectId: viewerSubjectId,
      timeoutMs: 1_500,
      values: false,
      only: parameter,
    },
    args,
  ).catch(() => undefined);
  if (!targets) return undefined;
  const target = targets[parameter];
  return { visible: Boolean(target?.name), revision: target?.current?.revision };
}

/**
 * Why an action waits or is blocked: a code a host words in its own language,
 * and the English sentence for everyone else.
 */
function toolReviewReason(
  status: ToolReviewStatus,
  policySource: string,
  agentRule?: ToolReviewAgentRule | null,
): { reason: string; reasonCode: ToolReviewReasonCode; agentRule?: ToolReviewAgentRule } {
  // An agent's Can use rule decided: name the agent; the code stays the
  // default one for hosts that don't read `agentRule`.
  if (agentRule && policySource === "default") {
    const parsed = ToolReviewAgentRule.safeParse(agentRule);
    if (parsed.success) {
      const blocked = status === "blocked";
      return {
        reason: blocked
          ? `The agent ${parsed.data.agentName} blocks this action.`
          : `The agent ${parsed.data.agentName} asks first for this action.`,
        reasonCode: blocked ? "blocked_by_default" : "asks_by_default",
        agentRule: parsed.data,
      };
    }
  }
  if (status === "blocked")
    return policySource === "explicit"
      ? { reason: "Your permission settings block this action.", reasonCode: "blocked_by_setting" }
      : policySource === "ambiguous"
        ? {
            reason: "Two permission settings conflict, so this action is blocked.",
            reasonCode: "blocked_by_conflict",
          }
        : { reason: "This action is blocked by default.", reasonCode: "blocked_by_default" };
  return policySource === "explicit"
    ? { reason: "This action is set to Ask first.", reasonCode: "asks_by_setting" }
    : { reason: "This action asks first by default.", reasonCode: "asks_by_default" };
}

/** A chat other people can see: shared with a workspace that isn't someone's Personal one. */
async function sessionSharedWithWorkspace(db: Database, scope: ReviewScope): Promise<boolean> {
  return await withRlsContext(db, scope, async (scoped) => {
    const [session] = await scoped
      .select({
        visibility: schema.sessions.visibility,
        workspaceSource: schema.workspaces.externalSource,
      })
      .from(schema.sessions)
      .innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.sessions.workspaceId))
      .where(
        and(
          eq(schema.sessions.accountId, scope.accountId),
          eq(schema.sessions.workspaceId, scope.workspaceId),
          eq(schema.sessions.id, scope.sessionId),
        ),
      )
      .limit(1);
    return (
      session?.visibility === "workspace_shared" &&
      session.workspaceSource !== PERSONAL_WORKSPACE_EXTERNAL_SOURCE
    );
  });
}

export async function getToolReviewDetailsPage(
  db: Database,
  input: ReviewScope & { actionDigest: string; path: string; offset: number },
) {
  const record = await reviewSnapshot(db, input);
  if (
    !record ||
    record.request.actionFingerprint !== input.actionDigest ||
    record.request.reviewArguments === null
  )
    return null;
  const context = await shownReviewContext(db, input, record.request);
  // Only invalid saved-field navigation is a missing detail. Database failures
  // above remain failures, so clients can distinguish a retryable outage.
  let details;
  try {
    details = toolReviewDetails(
      record.request.reviewArguments,
      context,
      input.path,
      input.offset,
      25,
      record.request.toolName,
      // Only Opengeni's own app actions are named from its catalog.
      record.request.serverId === "opengeni" ? (id) => findAppAction(id) !== undefined : undefined,
    );
  } catch {
    return null;
  }
  return {
    version: 1 as const,
    id: record.request.approvalId,
    actionDigest: record.request.actionFingerprint,
    ...details,
  };
}
