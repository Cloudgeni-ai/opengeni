import {
  checkSessionUsageLimitAdmission,
  checkWorkspaceAllowance,
  chargeBillingOrigin,
  getByokFeeSpendableBalance,
  getSpendableCreditBalance,
  SessionUsageLimitUnavailableError,
  sumUsageQuantity,
} from "@opengeni/db";
import { ACCOUNT_DENIED_MESSAGE, isAccountDenied } from "@opengeni/db/account-denial";
import {
  configuredStaticUsageLimits,
  resolveTurnExecutionPolicyV1,
  type Settings,
} from "@opengeni/config";
import { selectCodexCredentialId } from "@opengeni/codex";
import {
  byokPaidCreditRefusalMessage,
  byokPlatformFeeActive,
  directPersonalConnectionSubjectId,
  ownModelFunding,
  connectedSubscriptionsRefusedForOrigin,
  ownSubscriptionPlanAllows,
  type AgentRunAdmissionDenial,
} from "@opengeni/core";
import type { TurnActivityServices as ActivityServices } from "../types";
import {
  API_CREDITS_REQUIRED_MESSAGE,
  BYOK_UPGRADE_REQUIRED_MESSAGE,
  SUBSCRIPTION_PLAN_REQUIRED_MESSAGE,
  SUBSCRIPTION_API_UNAVAILABLE_MESSAGE,
  type AllowanceExhaustedRefusal,
  type BillingOrigin,
  type SessionEvent,
  type SessionUsageLimitReachedRefusal,
  type SessionTurn,
  type ToolAuthNeededPayload,
  type TurnExecutionPolicyV1,
} from "@opengeni/contracts";
import { SESSION_USAGE_LIMIT_SEGMENT } from "@opengeni/contracts/session-usage-limit-refusal";
import { createHash } from "node:crypto";
import { startOfUtcMonth } from "./model-usage/settlement";
import { flushHeldSessionUsageReceipts } from "./session-usage-custody";
import { errorMessage } from "@opengeni/contracts/values";

/**
 * A turn refused at admission with a fixed, secret-free message that tells the
 * person what to change (choose a credit-billed model, add credits, upgrade,
 * wait for a monthly limit). Its name reaches Temporal as the failure type, so
 * `turn.failed` can show the message instead of the generic activity failure.
 * `stopsAsBudgetLimit` marks the refusals that adding credit or a paid plan
 * fixes, which clients name from a `budget_exhausted` stop's detail: a claimed
 * turn stops on those like a mid-turn credit stop instead of failing.
 */
export class TurnAdmissionRefusedError extends Error {
  readonly stopsAsBudgetLimit: boolean;
  /** Stable `turn.failed` code; the same vocabulary as `AgentRunAdmissionDenial`. */
  readonly code: TurnAdmissionRefusalCode;

  constructor(
    message: string,
    options: { code: TurnAdmissionRefusalCode; stopsAsBudgetLimit?: boolean },
  ) {
    super(message);
    this.name = "TurnAdmissionRefusedError";
    this.code = options.code;
    this.stopsAsBudgetLimit = options.stopsAsBudgetLimit ?? false;
  }
}

/**
 * Why admission refused a claimed turn: the service admission vocabulary this
 * check can produce, plus the token cap only it enforces. Readers tolerate
 * new codes.
 */
export type TurnAdmissionRefusalCode =
  | Exclude<
      AgentRunAdmissionDenial,
      "subscription_unavailable" | "allowance_exhausted" | "monthly_model_cost_limit"
    >
  | "monthly_token_limit";

/**
 * The host's entitlements port refused the run. Its reason is the host's free
 * text, so it is not used as a `turn.failed` message. A claimed turn stops on
 * it like a credits stop, as it does between model calls, and the reason is
 * the stop's `detail` either way.
 */
export class HostEntitlementDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostEntitlementDeniedError";
  }
}

export class WorkspaceHumanInputDisabledError extends Error {
  constructor(kind: "resume" | "interruption") {
    super(`Workspace policy rejects structured human-input ${kind}`);
    this.name = "WorkspaceHumanInputDisabledError";
  }
}

export function assertWorkspaceHumanInputAllowed(
  enabled: boolean,
  kind: "resume" | "interruption",
  attempted: boolean,
): void {
  if (!enabled && attempted) throw new WorkspaceHumanInputDisabledError(kind);
}

/** Broad personal lookup is allowed only for a direct human/API command. */
export function credentialSubjectIdForTurnInitiator(
  turn: Pick<SessionTurn, "source" | "initiator" | "initiatorContext">,
): string | undefined {
  return directPersonalConnectionSubjectId(turn);
}

/**
 * Direct authenticated-human work is the persisted human source with subject
 * authority and no inherited agent or legacy provenance. Use this complete
 * immutable turn authority instead of inferring causality from a
 * `user.message` event shape or the root initiator alone.
 */
export function isDirectHumanTurnInitiation(
  turn: Pick<SessionTurn, "source" | "initiator" | "initiatorContext">,
): boolean {
  if ((turn.source !== "user" && turn.source !== "api") || turn.initiator.kind !== "subject") {
    return false;
  }
  return !["via", "viaTruncated", "provenanceError", "backfill"].some((key) =>
    Object.prototype.hasOwnProperty.call(turn.initiatorContext, key),
  );
}

/**
 * A disconnected personal Slack server is prepared best-effort before the model
 * runs. Its initialize/tools-list credential miss is setup state, not evidence
 * that an unrelated turn wants Slack. Keep concrete tool-call failures
 * actionable, but gate setup-time Slack prompts to a human message that names
 * Slack explicitly. Other providers retain the existing generic behavior.
 */
export function shouldPublishToolAuthNeededForTurn(
  payload: Pick<ToolAuthNeededPayload, "providerDomain" | "toolName">,
  trigger: Pick<SessionEvent, "type" | "payload">,
  turn: Pick<SessionTurn, "source" | "initiator" | "initiatorContext">,
): boolean {
  if (typeof payload.toolName === "string" && payload.toolName.trim().length > 0) {
    return true;
  }
  const providerDomain = payload.providerDomain.trim().toLowerCase();
  const isSlack = providerDomain === "slack.com" || providerDomain.endsWith(".slack.com");
  if (!isSlack) {
    return true;
  }
  if (!isDirectHumanTurnInitiation(turn) || trigger.type !== "user.message") {
    return false;
  }
  const text = (trigger.payload as { text?: unknown }).text;
  return typeof text === "string" && /\bslack\b/i.test(text);
}

/**
 * Remembers which connection cards a turn already posted. A tool that hits
 * the same missing or lapsed access again in the same turn (the agent
 * retried, or ran several calls that need it) reuses the card already in the
 * chat instead of posting an identical one. Agent capability requests and
 * host cards are never folded together. A repeat waits for the first card;
 * when that one failed to post, the repeat posts it.
 */
export function createToolAuthNeededCardLedger(): {
  post(payload: ToolAuthNeededPayload, publish: () => Promise<void>): Promise<void>;
} {
  const posted = new Map<string, Promise<void>>();
  return {
    async post(payload, publish) {
      // Agent requests are their own cards; a host's card carries a freshly
      // minted sign-in link, so each one is posted.
      if (payload.capability || payload.setupRequest || payload.authoritySource === "host") {
        return await publish();
      }
      const key = JSON.stringify([
        payload.serverId,
        payload.providerDomain.trim().toLowerCase(),
        payload.connectionId ?? null,
        payload.reason,
        [...new Set(payload.scopes ?? [])].sort(),
        payload.resource ?? null,
      ]);
      // After a failed post, a concurrent repeat may already be posting it
      // again: wait for that one rather than posting another copy.
      for (let earlier = posted.get(key); earlier; earlier = posted.get(key)) {
        try {
          await earlier;
          return;
        } catch {
          // That card never posted: unless another ask took over, this one posts it.
          if (posted.get(key) === earlier) posted.delete(key);
        }
      }
      const current = publish();
      posted.set(key, current);
      try {
        await current;
      } catch (error) {
        if (posted.get(key) === current) posted.delete(key);
        throw error;
      }
    },
  };
}

/**
 * Keep host-owned auth events inert in browsers from before authoritySource
 * existed. Those bundles treat unsupported_auth as unavailable and therefore
 * do not invoke native OAuth; upgraded clients read hostReason and the
 * host-minted authorizationUrl.
 */
export function rollingSafeToolAuthNeededPayload(
  payload: ToolAuthNeededPayload,
): ToolAuthNeededPayload {
  if (payload.authoritySource !== "host") {
    return payload;
  }
  return {
    ...payload,
    reason: "unsupported_auth",
    hostReason: payload.hostReason ?? payload.reason,
  };
}

export function turnExecutionPolicyBillingIdentity(policy: TurnExecutionPolicyV1): {
  externallyBilled: boolean;
  countsTowardTokenCap: boolean;
  codexSubscription: boolean;
  xaiSubscription: boolean;
} {
  return {
    externallyBilled: policy.billing.metering === "external",
    countsTowardTokenCap: policy.billing.upstreamPayer === "deployment",
    codexSubscription:
      policy.providerId === "codex-subscription" &&
      policy.credentialSource.kind === "connected_subscription" &&
      policy.credentialSource.provider === "codex",
    xaiSubscription:
      policy.providerId === "supergrok-subscription" &&
      policy.credentialSource.kind === "connected_subscription" &&
      policy.credentialSource.provider === "xai",
  };
}

/**
 * Who funds the turn's model when Opengeni does not: the person's own API key
 * pays the platform fee from paid credit; their own subscription pays none
 * and needs a paid plan instead. A credits-billed or deployment-funded turn is
 * neither. `providerKind` is the verified provider's kind, so an older frozen
 * Claude policy still counts as a subscription.
 */
export function turnExecutionPolicyOwnFunding(
  policy: TurnExecutionPolicyV1,
  input: { chargesOpenGeniCredits: boolean; providerKind?: string | null },
): { isByokTurn: boolean; isOwnSubscriptionTurn: boolean } {
  const funding = input.chargesOpenGeniCredits
    ? null
    : ownModelFunding(policy, input.providerKind ?? null);
  return { isByokTurn: funding === "api_key", isOwnSubscriptionTurn: funding === "subscription" };
}

export function legacyTurnExecutionPolicyInput(
  turn: Pick<SessionTurn, "source" | "model" | "reasoningEffort" | "latencyMode">,
): Parameters<typeof resolveTurnExecutionPolicyV1>[1] {
  const explicit = turn.source === "user" || turn.source === "api";
  return {
    modelId: turn.model,
    requestedModelId: explicit ? turn.model : null,
    modelSource: explicit ? "explicit" : "continuation",
    reasoningEffort: turn.reasoningEffort,
    reasoningSource: explicit ? "explicit" : "continuation",
    latencyMode: turn.latencyMode,
    latencyModeSource: explicit ? "explicit" : "continuation",
  };
}

/** A retryable provider fault recovers the accepted turn itself. Goal state is
 * irrelevant: autonomous continuation and infrastructure recovery are separate
 * concerns. */
export function selectCodexCredentialForTurn(args: {
  sessionPinnedCredentialId: string | null;
  activeCredentialId: string | null;
  connectedIds: Set<string>;
}): string | null {
  return selectCodexCredentialId(args);
}

export function stableHumanInputRequestId(
  sessionId: string,
  turnId: string,
  toolCallId: string,
): string {
  const hex = createHash("sha256")
    .update("opengeni-human-input-v1\0")
    .update(sessionId)
    .update("\0")
    .update(turnId)
    .update("\0")
    .update(toolCallId)
    .digest("hex")
    .slice(0, 32)
    .split("");
  hex[12] = "5";
  hex[16] = ["8", "9", "a", "b"][Number.parseInt(hex[16] ?? "0", 16) % 4] ?? "8";
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

export function stableInteractionInterventionId(
  sessionId: string,
  turnId: string,
  toolCallId: string,
): string {
  return stableInteractionInterventionUuid(
    "opengeni-interaction-intervention-v1",
    sessionId,
    turnId,
    toolCallId,
  );
}

export function stableInteractionInterventionOperationId(
  sessionId: string,
  turnId: string,
  toolCallId: string,
): string {
  return stableInteractionInterventionUuid(
    "opengeni-interaction-intervention-operation-v1",
    sessionId,
    turnId,
    toolCallId,
  );
}

export function stableInteractionInterventionUuid(
  namespace: string,
  sessionId: string,
  turnId: string,
  toolCallId: string,
): string {
  const hex = createHash("sha256")
    .update(namespace)
    .update("\0")
    .update(sessionId)
    .update("\0")
    .update(turnId)
    .update("\0")
    .update(toolCallId)
    .digest("hex")
    .slice(0, 32)
    .split("");
  hex[12] = "5";
  hex[16] = ["8", "9", "a", "b"][Number.parseInt(hex[16] ?? "0", 16) % 4] ?? "8";
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

/**
 * True when this activity attempt was cancelled because its hosting worker is
 * shutting down gracefully (SIGTERM during a deploy), as opposed to a
 * workflow-requested Pause/Steer cancellation or a server-side timeout.
 */
export class BudgetExhaustedError extends Error {
  constructor(
    message: string,
    readonly serializedRunState: string | null,
    readonly allowance: AllowanceRefusal | null = null,
    /** A reached per-task usage limit: its own stop marker, never credits. */
    readonly sessionUsageLimit: SessionUsageLimitReachedRefusal | null = null,
  ) {
    super(message);
    this.name = "BudgetExhaustedError";
  }
}

/** The task's root usage limit is reached: a recoverable non-failure stop. */
export class SessionUsageLimitReachedError extends Error {
  readonly code = "session_usage_limit_reached";

  constructor(readonly refusal: SessionUsageLimitReachedRefusal) {
    super(refusal.message);
    this.name = "SessionUsageLimitReachedError";
  }
}

/**
 * The terminal events of a usage-limit stop: a completed (non-failed) turn
 * with its own `segmentLimit` and the typed refusal, then an idle session.
 * Deliberately no `usage.exhausted` (an allowance/webhook contract) and no
 * `budget_exhausted` marker, so no client offers "Add credits".
 */
export function sessionUsageLimitStopEvents(
  refusal: SessionUsageLimitReachedRefusal,
  extra: { detail?: string } = {},
) {
  return [
    {
      type: "turn.completed" as const,
      payload: {
        output: "",
        segmentLimit: SESSION_USAGE_LIMIT_SEGMENT,
        ...(extra.detail ? { detail: extra.detail } : {}),
        sessionUsageLimit: refusal,
      },
    },
    { type: "session.status.changed" as const, payload: { status: "idle" } },
  ];
}

/**
 * Refuse a new model request once the task's root usage limit is reached.
 * Reads the latest durable counter; a read failure throws
 * `SessionUsageLimitUnavailableError` (never treated as unlimited).
 */
export async function ensureSessionUsageLimitAllows(
  db: ActivityServices["db"],
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<void> {
  await flushHeldSessionUsageReceiptsBeforeAdmission(db, input.sessionId);
  await checkSessionUsageLimitAllows(db, input);
}

async function flushHeldSessionUsageReceiptsBeforeAdmission(
  db: ActivityServices["db"],
  sessionId: string,
): Promise<void> {
  // Receipts this process holds (a settlement write failed) are made durable
  // before the next request is admitted; a still-failing write throws a
  // database error and blocks the request without replaying provider work.
  // It is an unreadable usage state (never a credit or limit stop); the
  // database cause keeps it in the attempt's DB-only recovery lane.
  try {
    await flushHeldSessionUsageReceipts(db, sessionId);
  } catch (error) {
    throw new SessionUsageLimitUnavailableError(
      "Recorded task usage could not be saved before the next model request",
      { cause: error },
    );
  }
}

async function checkSessionUsageLimitAllows(
  db: ActivityServices["db"],
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<void> {
  const admission = await checkSessionUsageLimitAdmission(db, { ...input, runtime: true });
  if (!admission.allowed) throw new SessionUsageLimitReachedError(admission.refusal);
}

/**
 * The task usage limit alone, for a paid request that has no allowance
 * boundary of its own (the Codex remote compaction request). A reached limit
 * becomes the same typed between-request stop as any other call; an
 * unreadable state still throws `SessionUsageLimitUnavailableError`.
 */
export async function ensureSessionUsageLimitAllowsBetweenModelCalls(
  db: ActivityServices["db"],
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<void> {
  try {
    await ensureSessionUsageLimitAllows(db, input);
  } catch (error) {
    if (!(error instanceof SessionUsageLimitReachedError)) throw error;
    throw new BudgetExhaustedError(error.message, null, null, error.refusal);
  }
}

export type AllowanceRefusal = AllowanceExhaustedRefusal;

/** Account allowance exhaustion is recoverable state, never a provider failure. */
export class AllowanceExhaustedError extends Error {
  readonly code = "allowance_exhausted";

  constructor(readonly refusal: AllowanceRefusal) {
    super(refusal.message);
    this.name = "AllowanceExhaustedError";
  }
}

/** Revalidate between paid calls without replaying provider work or reserving credits. */
export async function ensureRunAllowedBetweenModelCalls(input: {
  settings: Settings;
  db: ActivityServices["db"];
  accountId: string;
  workspaceId: string;
  isExternallyBilledTurn: boolean;
  entitlements?: ActivityServices["entitlements"];
  chargesOpenGeniCredits: boolean;
  countsTowardTokenCap: boolean;
  initiatingHumanSubjectId: string | null;
  modelId?: string;
  /** The session whose task root usage limit gates this request. */
  sessionId?: string;
  /** The turn's frozen funding origin; API work spends credits only. */
  billingOrigin?: BillingOrigin;
  /** Served by the person's own API key: needs paid credit for its fee. */
  byok?: boolean;
  /** Served by the person's own subscription: needs a paid plan, no fee. */
  ownSubscription?: boolean;
  serializedRunState?: () => string | null;
}): Promise<number | undefined> {
  try {
    return await ensureRunAllowed(
      input.settings,
      input.db,
      input.accountId,
      input.workspaceId,
      input.isExternallyBilledTurn,
      input.entitlements,
      input.chargesOpenGeniCredits,
      input.countsTowardTokenCap,
      input.initiatingHumanSubjectId,
      input.modelId,
      input.sessionId,
      input.billingOrigin,
      input.byok,
      input.ownSubscription,
    );
  } catch (limitError) {
    // Only an actual refusal is a budget stop. An unreadable usage state, a
    // lost database connection or any other failure of the checks themselves
    // is an infrastructure failure: it surfaces unchanged so the database
    // recovery lane retries the turn, and is never presented as a credit or
    // usage-limit stop that would settle the turn with no answer.
    if (!isAdmissionRefusal(limitError)) throw limitError;
    let serializedRunState: string | null = null;
    try {
      serializedRunState = input.serializedRunState?.() ?? null;
    } catch {
      // Durable history remains authoritative when the SDK state cannot serialize.
    }
    throw new BudgetExhaustedError(
      errorMessage(limitError),
      serializedRunState,
      limitError instanceof AllowanceExhaustedError ? limitError.refusal : null,
      limitError instanceof SessionUsageLimitReachedError ? limitError.refusal : null,
    );
  }
}

function isAdmissionRefusal(error: unknown): boolean {
  return (
    error instanceof AllowanceExhaustedError ||
    error instanceof SessionUsageLimitReachedError ||
    error instanceof TurnAdmissionRefusedError ||
    error instanceof HostEntitlementDeniedError
  );
}

// Exported for unit testing the external-billing bypass (codex-billing.test.ts); not
// part of the activity surface. Takes the accepted policy's billing attribution and
// the optional §7.5 P3 host `entitlements` port (when bound, its `admitRun` REPLACES
// the local credit read for an Opengeni-metered turn; unset → local ledger).
export async function ensureRunAllowed(
  settings: Settings,
  db: ActivityServices["db"],
  accountId: string,
  workspaceId: string,
  isExternallyBilledTurn: boolean,
  entitlements?: ActivityServices["entitlements"],
  chargesOpenGeniCredits = !isExternallyBilledTurn,
  countsTowardTokenCap = !isExternallyBilledTurn,
  initiatingHumanSubjectId: string | null = null,
  modelId?: string,
  sessionId?: string,
  billingOrigin: BillingOrigin = "app",
  byok = false,
  ownSubscription = false,
): Promise<number | undefined> {
  if (ownSubscription && connectedSubscriptionsRefusedForOrigin(settings, billingOrigin)) {
    throw new TurnAdmissionRefusedError(SUBSCRIPTION_API_UNAVAILABLE_MESSAGE, {
      code: "subscription_api_unavailable",
    });
  }
  // A denied organization runs no agent work, whatever started the turn and
  // whoever pays for it. The read fails open and is cached briefly.
  const denied = isAccountDenied(db, accountId);
  // Receipts this process still holds are written before any admission read.
  if (sessionId) await flushHeldSessionUsageReceiptsBeforeAdmission(db, sessionId);
  // The checks below are independent reads, each in its own transaction, and
  // this runs before every model request. They run together; all of them
  // settle before any outcome is reported, and a failure surfaces in the
  // original order (task usage limit, funding, allowance, static limits), so
  // a refusal is the same one the sequential checks would have produced.
  const [sessionLimit, funding, allowance, staticLimits] = await Promise.allSettled([
    sessionId
      ? checkSessionUsageLimitAllows(db, { accountId, workspaceId, sessionId })
      : Promise.resolve(),
    ensureRunFunding(settings, db, {
      accountId,
      workspaceId,
      entitlements,
      chargesOpenGeniCredits,
      modelId,
      billingOrigin,
      byok,
      ownSubscription,
    }),
    checkWorkspaceAllowance(db, {
      accountId,
      workspaceId,
      subjectId: initiatingHumanSubjectId,
      ...(chargesOpenGeniCredits ? {} : { fundedWithoutCredits: true }),
    }),
    ensureStaticUsageLimits(settings, db, workspaceId, countsTowardTokenCap),
  ]);
  if (await denied) {
    throw new TurnAdmissionRefusedError(ACCOUNT_DENIED_MESSAGE, { code: "account_denied" });
  }
  if (sessionLimit.status === "rejected") throw sessionLimit.reason;
  if (funding.status === "rejected") throw funding.reason;
  if (allowance.status === "rejected") throw allowance.reason;
  if (allowance.value) throw new AllowanceExhaustedError(allowance.value);
  if (staticLimits.status === "rejected") throw staticLimits.reason;
  return funding.value;
}

async function ensureRunFunding(
  settings: Settings,
  db: ActivityServices["db"],
  input: {
    accountId: string;
    workspaceId: string;
    entitlements: ActivityServices["entitlements"] | undefined;
    chargesOpenGeniCredits: boolean;
    modelId: string | undefined;
    billingOrigin: BillingOrigin;
    byok: boolean;
    ownSubscription: boolean;
  },
): Promise<number | undefined> {
  const {
    accountId,
    workspaceId,
    entitlements,
    chargesOpenGeniCredits,
    modelId,
    billingOrigin,
    byok,
    ownSubscription,
  } = input;
  let creditPolicyRevision: number | undefined;
  // Upstream settlement and workspace-facing cost are independent. External
  // metering skips the token cap; free/subscription/workspace cost skips the
  // Opengeni credit gate. The agent-run COUNT cap below is a volume/fairness
  // quota and is intentionally kept for every funding path.
  //
  // §7.5 P3 — host-entitlements DELEGATION (the worker half of the same seam the
  // API edge exposes). For a non-codex turn, when the host binds `entitlements`, its
  // `admitRun` decision REPLACES the local credit-balance read below: a host that owns
  // its ledger/meter is the funding authority. A deny throws an Error like the local
  // read does, so the mid-stream budget valve (`ensureRunAllowedBetweenModelCalls`)
  // wraps it in a `BudgetExhaustedError` and pauses identically — the valve never
  // learns whether the deny came from the local ledger or the host meter. The host's
  // reason is free text, so it is a `HostEntitlementDeniedError`, not used as a
  // `turn.failed` message (a claimed turn stops on it like a credits stop, with
  // the reason as `detail`); the local fixed refusals throw
  // `TurnAdmissionRefusedError`.
  //
  // This is an admission READ only; it records NO usage (metering stays the sole,
  // idempotency-keyed writer at recordModelUsageAndDebitCredits), so a PULL host meter
  // is consulted without ever double-charging.
  if (
    chargesOpenGeniCredits &&
    entitlements &&
    (settings.billingMode === "stripe" || settings.usageLimitsMode === "managed")
  ) {
    const decision = await entitlements.admitRun({
      accountId,
      workspaceId,
      action: "agent_run:create",
      quantity: 1,
    });
    if (!decision.allowed) {
      throw new HostEntitlementDeniedError(decision.reason || "insufficient workspace credits");
    }
  } else if (
    chargesOpenGeniCredits &&
    (settings.billingMode === "stripe" || settings.usageLimitsMode === "managed")
  ) {
    const balance = await getSpendableCreditBalance(
      db,
      accountId,
      modelId,
      undefined,
      undefined,
      billingOrigin,
    );
    creditPolicyRevision = balance.creditPolicyRevision;
    if (balance.balanceMicros <= 0) {
      // Plan credit never pays for API work: say which balance is empty.
      throw new TurnAdmissionRefusedError(
        billingOrigin === "api" ? API_CREDITS_REQUIRED_MESSAGE : "insufficient workspace credits",
        {
          code: billingOrigin === "api" ? "api_credits_required" : "insufficient_credits",
          stopsAsBudgetLimit: true,
        },
      );
    }
  } else if (!chargesOpenGeniCredits && ownSubscription) {
    // The person's own subscription pays no fee; it needs a paid plan.
    if (!(await ownSubscriptionPlanAllows(db, settings, accountId))) {
      throw new TurnAdmissionRefusedError(SUBSCRIPTION_PLAN_REQUIRED_MESSAGE, {
        code: "subscription_plan_required",
        stopsAsBudgetLimit: true,
      });
    }
  } else if (!chargesOpenGeniCredits && byok && byokPlatformFeeActive(settings, accountId)) {
    // The person's own API key pays a platform fee, payable only from paid credit.
    const balance = await getByokFeeSpendableBalance(db, accountId, billingOrigin);
    if (balance.balanceMicros <= 0) {
      const message = byokPaidCreditRefusalMessage(balance, chargeBillingOrigin(billingOrigin));
      throw new TurnAdmissionRefusedError(message, {
        code:
          message === BYOK_UPGRADE_REQUIRED_MESSAGE
            ? "byok_upgrade_required"
            : "byok_paid_credit_required",
        stopsAsBudgetLimit: true,
      });
    }
  }
  return creditPolicyRevision;
}

async function ensureStaticUsageLimits(
  settings: Settings,
  db: ActivityServices["db"],
  workspaceId: string,
  countsTowardTokenCap: boolean,
): Promise<void> {
  if (settings.usageLimitsMode === "static" || settings.usageLimitsMode === "managed") {
    const limits = configuredStaticUsageLimits(settings);
    if (limits.maxMonthlyAgentRunsPerWorkspace) {
      const used = await sumUsageQuantity(db, {
        workspaceId,
        eventType: "agent_run.created",
        since: startOfUtcMonth(),
      });
      // Agent turns are admitted and recorded before this worker activity starts.
      // Equality means this accepted turn is exactly at the cap; greater-than is
      // the race/backstop case where another admission already exceeded the cap.
      if (used > limits.maxMonthlyAgentRunsPerWorkspace) {
        throw new TurnAdmissionRefusedError(
          `Monthly agent run limit reached (${limits.maxMonthlyAgentRunsPerWorkspace})`,
          { code: "monthly_agent_run_limit" },
        );
      }
    }
    if (countsTowardTokenCap && limits.maxMonthlyTokensPerWorkspace) {
      const used = await sumUsageQuantity(db, {
        workspaceId,
        eventType: "model.tokens",
        since: startOfUtcMonth(),
      });
      if (used >= limits.maxMonthlyTokensPerWorkspace) {
        throw new TurnAdmissionRefusedError(
          `Monthly token limit reached (${limits.maxMonthlyTokensPerWorkspace})`,
          { code: "monthly_token_limit" },
        );
      }
    }
  }
}
