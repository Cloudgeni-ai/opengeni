import {
  type SessionEventPersistenceError,
  isDatabasePersistenceFailure,
  isPersonalMachineAccessRefusal,
  isSessionEventPersistenceError,
  nestedPostgresMessage,
  refusedSystemUpdate,
} from "@opengeni/db";
import { ApplicationFailure } from "@temporalio/activity";
import {
  PRE_CLAIM_FAILURE_MESSAGE,
  PRE_CLAIM_FAILURE_TYPE,
  type PreClaimFailureDetail,
} from "../../types";
import { structuredRecoveryCauseGraph } from "./causes";
import { retryableDatabaseFailureCode } from "./database";

const MEMBERSHIP_CLAIM_REFUSALS = new Set(["initiating human lacks target-workspace membership"]);

/**
 * Name the condition that blocked a claim, so the chat can say what fixes it
 * and start the saved message by itself once it is fixed. A personal machine
 * refused for lack of approval is machine access whatever SQLSTATE carried it.
 */
function preClaimBlockReason(
  failure: SessionEventPersistenceError,
):
  | "initiator_membership_required"
  | "personal_resource_grant_required"
  | "database_claim_rejected" {
  const sqlState = failure.details.sqlState;
  if (sqlState === "OG001") return "initiator_membership_required";
  if (sqlState === "OG002" || isPersonalMachineAccessRefusal(failure)) {
    return "personal_resource_grant_required";
  }
  if (sqlState === "42501") {
    const message = nestedPostgresMessage(failure);
    if (message && MEMBERSHIP_CLAIM_REFUSALS.has(message)) return "initiator_membership_required";
  }
  return "database_claim_rejected";
}

/**
 * Convert the atomic claim transaction's failure into a small, stable
 * Temporal wire contract. The original error remains in activity diagnostics,
 * but SQL text, parameters, and arbitrary invariant messages never enter
 * workflow history. Operational failures retry; other persistence rejections
 * retain accepted work behind a durable explicit-recheck fence. Repeating the
 * same rejected transaction without changed conditions is not recovery.
 *
 * Durable data a newer release wrote (a tool name, union member, literal or
 * key this worker's contracts do not know) is not an invariant breach: during
 * a rolling deploy an older turn worker can pick up work a newer control
 * worker or API accepted. That attempt retries like an operational failure,
 * so a worker that understands the data claims it; the workflow bounds how
 * long it waits for one (PRE_CLAIM_CONTRACT_SKEW_RETRY_WINDOW_MS).
 *
 * `errorClass` names the underlying error's class (an identifier, never its
 * message), so a failure that is not retried still says what went wrong.
 * `refusedUpdate` names the pending update the claim was admitting, only when
 * the claim itself recorded it.
 */
export function preClaimAdmissionFailure(error: unknown): ApplicationFailure {
  const persistenceFailure = isSessionEventPersistenceError(error) ? error : null;
  const retryableCode = retryableDatabaseFailureCode(error);
  const rejectedClaim =
    persistenceFailure?.details.stage === "session_attempts.claim" &&
    persistenceFailure.details.retryOutcome === "not_retryable" &&
    !retryableCode;
  const contractSkew = !persistenceFailure && !retryableCode && isContractSkewError(error);
  const errorClass = preClaimErrorClass(error);
  // A database failure says nothing about one update, so it never names one.
  const refusedUpdate =
    persistenceFailure || retryableCode || isDatabasePersistenceFailure(error)
      ? null
      : refusedSystemUpdate(error);
  const detail: PreClaimFailureDetail = contractSkew
    ? {
        disposition: "retryable",
        code: "contract_skew",
        ...(errorClass ? { errorClass } : {}),
        ...(refusedUpdate ? { refusedUpdate } : {}),
      }
    : {
        disposition: rejectedClaim
          ? "blocked"
          : persistenceFailure || retryableCode
            ? "retryable"
            : "permanent",
        code: retryableCode ?? persistenceFailure?.details.code ?? "claim_invariant",
        ...(persistenceFailure && rejectedClaim
          ? {
              sqlState: persistenceFailure.details.sqlState,
              reason: preClaimBlockReason(persistenceFailure),
              retryPolicy: "explicit_recheck" as const,
              ...(persistenceFailure.details.turnIds
                ? { turnIds: persistenceFailure.details.turnIds }
                : {}),
            }
          : {}),
        ...(!persistenceFailure && !retryableCode && errorClass ? { errorClass } : {}),
        ...(refusedUpdate ? { refusedUpdate } : {}),
      };
  return ApplicationFailure.create({
    message: PRE_CLAIM_FAILURE_MESSAGE,
    type: PRE_CLAIM_FAILURE_TYPE,
    nonRetryable: true,
    details: [detail],
  });
}

/** A class name is code, not data; anything else is left out. */
const SAFE_ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * The class of the innermost error in a `cause` chain (bounded, cycle-safe):
 * wrappers such as transaction errors are named after what they carry.
 */
export function preClaimErrorClass(error: unknown): string | undefined {
  let current: unknown = error;
  let found: string | undefined;
  const seen = new Set<unknown>();
  try {
    for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
      if (seen.has(current)) break;
      seen.add(current);
      const record = current as { name?: unknown; constructor?: { name?: unknown } };
      // A subclass that does not set `name` inherits "Error"; its constructor
      // carries the real class.
      const names = [record.name, record.constructor?.name].filter(
        (name): name is string => typeof name === "string" && SAFE_ERROR_CLASS.test(name),
      );
      const name = names.find((candidate) => candidate !== "Error") ?? names[0];
      if (name) found = name;
      current = (current as { cause?: unknown }).cause;
    }
  } catch {
    // Best effort: an unreadable property never replaces the classification.
  }
  return found;
}

/** Zod issues that only a value from a newer contract produces. */
function isUnrecognizedContractValueIssue(issue: unknown): boolean {
  if (!issue || typeof issue !== "object") return false;
  const record = issue as { code?: unknown; discriminator?: unknown };
  return (
    record.code === "invalid_value" ||
    record.code === "unrecognized_keys" ||
    (record.code === "invalid_union" && typeof record.discriminator === "string")
  );
}

/**
 * A contract parse failure whose every issue is a value this release does not
 * know: an enum option or literal, a discriminated-union member, or a key of a
 * strict object. A wrong type, a missing field or a broken refinement is a
 * real invariant breach and is not matched.
 */
export function isContractSkewError(error: unknown): boolean {
  const graph = structuredRecoveryCauseGraph(error);
  if (!graph) return false;
  for (const node of graph.keys()) {
    const record = node as { name?: unknown; issues?: unknown };
    if (
      record.name === "ZodError" &&
      Array.isArray(record.issues) &&
      record.issues.length > 0 &&
      record.issues.every(isUnrecognizedContractValueIssue)
    ) {
      return true;
    }
  }
  return false;
}
