import type { SessionEvent, SessionStatus } from "@opengeni/sdk";
import { type OpenGeniText } from "../messages/runtime";

/**
 * Finite same-turn provider recovery, projected for people. Presentation only:
 * the worker owns retry authority, pacing and the recovery budget. The worker
 * (`apps/worker/src/activities/agent-turn/provider-recovery-copy.ts`) writes
 * the same exhausted sentence into `turn.failed.error`; keep the two in step.
 * Only `blocked` differs: the recorded sentence is the outage one, because
 * products that embed the chat show it, and `nameProviderBlocks` words it here.
 */
export type ProviderRecoveryCondition =
  | "overloaded"
  | "unavailable"
  | "unresponsive"
  | "rate_limited"
  /** OpenAI stopped its own answer part-way without saying why. */
  | "blocked";

export type ProviderRecoveryTextOptions = {
  /**
   * Say that OpenAI blocked the answer. Off by default, so a product that
   * embeds the chat never names a provider here: a blocked answer then reads
   * as the model being temporarily unavailable.
   */
  nameProviderBlocks?: boolean | undefined;
};

export type ProviderRecoveryFacts = {
  /** Recorded worker failure code (`provider_unavailable`, `mcp_transport_timeout`, ...). */
  code: string;
  condition: ProviderRecoveryCondition | null;
  /** Display label of the affected model, when the route was recorded. */
  modelLabel: string | null;
  /** Display label of the serving provider, when the route was recorded. */
  providerLabel: string | null;
  /** Automatic retries scheduled (live) or spent (exhausted). */
  attempt: number | null;
  /** Finite automatic retry budget. */
  maxAttempts: number | null;
  /** True when the model route itself is affected, so another model may help. */
  modelRoute: boolean;
  /** True while the turn waits for its sandbox to be saved and replaced. It
   * has no retry budget: it resumes as soon as the successor box is ready. */
  sandboxWait?: boolean;
  /** Recorded lifecycle fence of a sandbox wait (`capture_in_progress`,
   * `rotation_in_progress`, `provider_recovery_in_progress`), when known. */
  sandboxTransition?: string | null;
};

const MODEL_CODES: ReadonlySet<string> = new Set([
  "provider_unavailable",
  "provider_rate_limited",
  "provider_unknown_finish_reason",
  "post_compaction_continuation_empty",
]);

/** A recovering turn parked behind a sandbox lifecycle transition (worker
 * `failure-settlement.ts`). Before, this showed only "Recovering" with no
 * reason. A superseded lease
 * counts only when the worker recorded the pending transition it waits for. */
const SANDBOX_WAIT_CODES: ReadonlySet<string> = new Set([
  "sandbox_deadline_rotation",
  "sandbox_lifecycle_transition",
  "sandbox_lease_superseded",
]);

const RECOVERY_CODES: ReadonlySet<string> = new Set([
  ...MODEL_CODES,
  ...SANDBOX_WAIT_CODES,
  "upstream_connectivity_unavailable",
  "mcp_transport_timeout",
  "mcp_transport_unavailable",
  "first_party_mcp_setup_unavailable",
  "sandbox_command_start_unavailable",
  "sandbox_machine_restarting",
  "sandbox_capacity_unavailable",
  "sandbox_service_unavailable",
  "retained_attachment_unavailable",
  "object_storage_unavailable",
  "turn_execution_policy_definition_mismatch",
]);

/** Waits on Opengeni's own services: no retry budget, so no attempt count to show. */
const UNCOUNTED_WAIT_CODES: ReadonlySet<string> = new Set([
  "first_party_mcp_setup_unavailable",
  "object_storage_unavailable",
]);

/** Matches the worker's default budget for legacy events that omit it. */
const DEFAULT_MAX_ATTEMPTS = 5;

function text(value: unknown, max = 120): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized ? normalized.slice(0, max) : null;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function condition(
  payload: Record<string, unknown>,
  code: string,
): ProviderRecoveryCondition | null {
  const recorded = payload.providerCondition;
  if (
    recorded === "overloaded" ||
    recorded === "unavailable" ||
    recorded === "unresponsive" ||
    recorded === "rate_limited" ||
    recorded === "blocked"
  )
    return recorded;
  if (code === "provider_rate_limited") return "rate_limited";
  if (code !== "provider_unavailable") return null;
  // Older events predate the typed condition; their provider text still says so.
  return [payload.lastRetryableError, payload.detail, payload.error].some(
    (value) => typeof value === "string" && /\boverload(?:ed)?(?:_error)?\b/i.test(value),
  )
    ? "overloaded"
    : null;
}

/**
 * Read a retryable `turn.recovery.requested` payload or an exhausted
 * `turn.failed` payload. Returns null for every other recovery reason (human
 * Retry, worker shutdown, credential rotation, capacity waits, ...).
 */
export function parseProviderRecovery(payload: unknown): ProviderRecoveryFacts | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const code = text(record.code) ?? text(record.reason);
  if (!code || !RECOVERY_CODES.has(code)) return null;
  const rotation = text(record.rotationReason);
  const transition = text(record.transitionReason);
  if (code === "sandbox_lease_superseded" && !rotation && !transition) return null;
  // A live recovery request is retryable; a spent budget is explicitly marked.
  if (record.recoveryExhausted !== true && record.retryable === false) return null;
  const attempt = count(record.providerRecoveryCount);
  // A restarting machine is restarted once and the same turn continues when
  // it is back: a wait, with no retry budget to count.
  const machineRestart = code === "sandbox_machine_restarting";
  return {
    code,
    condition: condition(record, code),
    modelLabel: text(record.modelLabel),
    providerLabel: text(record.providerLabel),
    attempt: UNCOUNTED_WAIT_CODES.has(code) ? null : attempt,
    maxAttempts: UNCOUNTED_WAIT_CODES.has(code)
      ? null
      : (count(record.maxProviderRecoveryCount) ?? DEFAULT_MAX_ATTEMPTS),
    modelRoute: MODEL_CODES.has(code),
    ...(SANDBOX_WAIT_CODES.has(code)
      ? {
          sandboxWait: true,
          sandboxTransition: transition ?? (rotation ? "rotation_in_progress" : null),
        }
      : machineRestart
        ? { sandboxWait: true, sandboxTransition: null }
        : {}),
  };
}

/** One present-tense clause naming what is unavailable, without a trailing period. */
export function providerRecoverySubject(t: OpenGeniText, facts: ProviderRecoveryFacts): string {
  const model = facts.modelLabel ?? t("lib.providerRecovery.theModel");
  const at = facts.providerLabel
    ? ` ${t("lib.providerRecovery.atTheProviderProviderlabel", { providerLabel: facts.providerLabel })}`
    : ` ${t("lib.providerRecovery.atTheProvider")}`;
  switch (facts.code) {
    case "provider_rate_limited":
      return t("lib.providerRecovery.modelIsRateLimitedAt", { model, at });
    case "provider_unavailable":
      return facts.condition === "overloaded"
        ? t("lib.providerRecovery.modelIsOverloadedAt", { model, at })
        : facts.condition === "unresponsive"
          ? t("lib.providerRecovery.modelStoppedRespondingAt", { model, at })
          : t("lib.providerRecovery.modelIsTemporarilyUnavailableAt", { model, at });
    case "provider_unknown_finish_reason":
      return t("lib.providerRecovery.modelEndedItsResponseUnexpectedly", { model });
    case "post_compaction_continuation_empty":
      return t("lib.providerRecovery.modelStoppedRightAfterCompacting", { model });
    case "upstream_connectivity_unavailable":
      return t("lib.providerRecovery.opengeniCanTReachAn");
    case "mcp_transport_timeout":
      return t("lib.providerRecovery.aRequiredMcpServerIsn");
    case "first_party_mcp_setup_unavailable":
      return t("lib.providerRecovery.opengeniToolServiceUnavailable");
    case "object_storage_unavailable":
      return t("lib.providerRecovery.opengeniFileStorageUnavailable");
    case "mcp_transport_unavailable":
      return t("lib.providerRecovery.aRequiredMcpServerIs");
    case "sandbox_command_start_unavailable":
      return t("lib.providerRecovery.theSandboxIsnTReady");
    case "sandbox_machine_restarting":
      return t("lib.providerRecovery.theWorkspaceMachineWasRestarted");
    case "sandbox_capacity_unavailable":
      return t("lib.providerRecovery.noSandboxCapacityIsAvailable");
    case "sandbox_service_unavailable":
      return t("lib.providerRecovery.theSandboxServiceIsTemporarily");
    case "retained_attachment_unavailable":
      return t("lib.providerRecovery.anImageFromEarlierIn");
    case "turn_execution_policy_definition_mismatch":
      return t("lib.providerRecovery.opengeniIsApplyingAConfiguration");
    case "sandbox_deadline_rotation":
      return t("lib.providerRecovery.theSandboxReachedItsMaximum");
    case "sandbox_lifecycle_transition":
    case "sandbox_lease_superseded":
      return facts.sandboxTransition === "organization_sandbox_capacity"
        ? t("lib.providerRecovery.yourPlanSRunningComputerLimit")
        : facts.sandboxTransition === "capture_in_progress"
          ? t("lib.providerRecovery.opengeniIsSavingTheSandbox")
          : facts.sandboxTransition === "provider_recovery_in_progress"
            ? t("lib.providerRecovery.opengeniIsRecoveringTheSandbox")
            : facts.sandboxTransition === "rotation_in_progress"
              ? t("lib.providerRecovery.opengeniIsMovingTheWorkspace")
              : t("lib.providerRecovery.opengeniIsPreparingTheSandbox");
    default:
      return t("lib.providerRecovery.aServiceThisTurnDepends");
  }
}

/** Whether to say OpenAI blocked this answer, instead of the general outage text. */
function namesProviderBlock(
  facts: ProviderRecoveryFacts,
  options: ProviderRecoveryTextOptions | undefined,
): boolean {
  return (
    options?.nameProviderBlocks === true &&
    facts.code === "provider_unavailable" &&
    facts.condition === "blocked"
  );
}

/** Live status while the same turn waits for its next automatic retry. */
export function providerRecoveryRetryingText(
  t: OpenGeniText,
  facts: ProviderRecoveryFacts,
  options?: ProviderRecoveryTextOptions,
): string {
  if (namesProviderBlock(facts, options)) return t("lib.providerRecovery.openAiBlockedRetrying");
  if (facts.sandboxWait) return `${providerRecoverySubject(t, facts)}…`;
  const subject = providerRecoverySubject(t, facts);
  return facts.attempt !== null && facts.maxAttempts !== null
    ? t("lib.providerRecovery.subjectRetryingAttempt", {
        subject,
        attempt: Math.min(facts.attempt, facts.maxAttempts),
        maxAttempts: facts.maxAttempts,
      })
    : t("lib.providerRecovery.subjectRetryingAutomatically", { subject });
}

/** Terminal sentence once the automatic budget is spent. */
export function providerRecoveryExhaustedText(
  t: OpenGeniText,
  facts: ProviderRecoveryFacts,
  options?: ProviderRecoveryTextOptions,
): string {
  if (namesProviderBlock(facts, options)) return t("lib.providerRecovery.openAiBlockedEveryTry");
  const spent = facts.attempt ?? facts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const retried = t("lib.providerRecovery.opengeniRetriedTimesWithoutSuccess", { count: spent });
  const remedy = facts.modelRoute
    ? t("lib.providerRecovery.tryAgainInAFew")
    : t("lib.providerRecovery.tryAgainInAFew2");
  return `${providerRecoverySubject(t, facts)}. ${retried} ${remedy}`;
}

const BOUNDARY_TYPES: ReadonlySet<string> = new Set([
  "turn.recovery.requested",
  "turn.started",
  "turn.completed",
  "turn.failed",
  "turn.cancelled",
  "turn.superseded",
]);

/**
 * The active turn's current automatic provider retry, or null. Only a
 * `recovering`, unpaused session qualifies, and only the newest boundary of its
 * exact active turn counts, so merged or replayed pages never borrow another
 * turn's diagnosis.
 */
export function currentProviderRecovery(
  session: {
    id: string;
    status: SessionStatus | null | undefined;
    activeTurnId: string | null | undefined;
    effectiveControl?: { state: string } | null | undefined;
  },
  events: readonly SessionEvent[],
): ProviderRecoveryFacts | null {
  if (
    session.status !== "recovering" ||
    (session.effectiveControl && session.effectiveControl.state !== "active") ||
    !session.activeTurnId
  )
    return null;
  let latest: SessionEvent | undefined;
  for (const event of events) {
    if (
      event.sessionId !== session.id ||
      event.turnId !== session.activeTurnId ||
      event.duplicateOfEventId ||
      (event.turnAssociation && event.turnAssociation !== "current") ||
      !BOUNDARY_TYPES.has(event.type)
    )
      continue;
    if (!latest || event.sequence > latest.sequence) latest = event;
  }
  if (latest?.type !== "turn.recovery.requested") return null;
  const payload = latest.payload as Record<string, unknown> | null | undefined;
  return payload?.recoveryExhausted === true ? null : parseProviderRecovery(payload);
}
