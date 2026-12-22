import {
  DATABASE_AUTHENTICATION_FAILURE_SQLSTATE,
  DatabaseTransactionError,
  databaseFailureCode,
  isRetryableDatabaseTransportFailure,
  isRetryablePersistenceSqlState,
  isSessionEventPersistenceError,
} from "@opengeni/db";
import {
  isRoutingMutationOutcomeUnknownError,
  isRoutingMutationOutputRejectedError,
} from "@opengeni/runtime";
import { ApplicationFailure } from "@temporalio/activity";
import { DrizzleQueryError } from "drizzle-orm";
import {
  POST_CLAIM_DATABASE_RECOVERY_FAILURE_MESSAGE,
  POST_CLAIM_DATABASE_RECOVERY_FAILURE_TYPE,
  type PostClaimDatabaseRecoveryDetail,
} from "../../types";
import { validProviderOverloadRecoveryDelay } from "../provider-recovery-policy";
import { heldSessionUsageReceiptsForTurn } from "../session-usage-custody";
import { structuredRecoveryCauseGraph } from "./causes";
import { providerRecoveryLimit } from "./provider-recovery";

export function retryableDatabaseFailureCode(
  error: unknown,
  requireDatabaseProvenance = false,
): PostClaimDatabaseRecoveryDetail["code"] | null {
  try {
    const graph = structuredRecoveryCauseGraph(error);
    if (!graph) return null;
    const transports = new Set<object>();
    const boundaries = new Set<object>();
    const ownDatabaseNodes = new Set<object>();
    const codes = new Set<PostClaimDatabaseRecoveryDetail["code"]>();
    const ownChildren = (node: object): object[] =>
      node instanceof DatabaseTransactionError
        ? // Callback failures retained beside a failed rollback supply vetoes,
          // never driver provenance for a provider's connection-looking error.
          [...graph.get(node)!].filter((child) => child === node.cause)
        : [...graph.get(node)!];
    // Ask the canonical transport predicate about ONLY this node's facts. Its
    // recursive search must not pair a DB sibling with an unrelated provider.
    for (const node of graph.keys()) {
      if (isRoutingMutationOutcomeUnknownError(node) || isRoutingMutationOutputRejectedError(node))
        return null;
      const record = node as Record<string, unknown>;
      if (
        requireDatabaseProvenance
          ? isRunningTurnDatabaseTransportFailure(record)
          : isRetryableDatabaseTransportFailure({ code: record.code, errno: record.errno })
      )
        transports.add(node);
      const sqlState = isSessionEventPersistenceError(node)
        ? node.details.sqlState
        : record.name === "PostgresError" && typeof record.code === "string"
          ? record.code
          : null;
      if (
        requireDatabaseProvenance
          ? isRunningTurnDatabaseConnectionSqlState(sqlState)
          : isDatabaseConnectionSqlState(sqlState)
      )
        transports.add(node);
      if (
        node instanceof DrizzleQueryError ||
        node instanceof DatabaseTransactionError ||
        isSessionEventPersistenceError(node)
      ) {
        // Only actual errors raised at our ORM/typed persistence boundary own
        // their driver subtree. A PostgresError name, SDK wrapper or provider
        // socket by itself is never own-client provenance for a running turn.
        const queue: object[] = [node];
        for (const source of queue) {
          if (ownDatabaseNodes.has(source)) continue;
          ownDatabaseNodes.add(source);
          queue.push(...ownChildren(source));
        }
      }
    }
    const hasOwnTransport = (boundary: object): boolean => {
      const seen = new Set<object>();
      const queue = [boundary];
      for (const node of queue) {
        if (seen.has(node)) continue;
        seen.add(node);
        if (transports.has(node)) return true;
        queue.push(...ownChildren(node));
      }
      return false;
    };
    // Inspect ALL trusted DB evidence before returning a permit. A permanent,
    // authorization (28000, 42501) or uncertain SQLSTATE vetoes every sibling
    // regardless of traversal order; a deeper transport/reset cannot override
    // it either. A login refused with 28P01 is a connection outage instead
    // (isConnectionAuthenticationSqlState).
    for (const node of graph.keys()) {
      const record = node as Record<string, unknown>;
      if (node instanceof DrizzleQueryError || node instanceof DatabaseTransactionError) {
        boundaries.add(node);
        if (hasOwnTransport(node)) codes.add("db_failure");
      }
      const typed = isSessionEventPersistenceError(node);
      if (!typed && record.name !== "PostgresError") continue;
      boundaries.add(node);
      const sqlState = typed
        ? node.details.sqlState
        : typeof record.code === "string"
          ? record.code
          : null;
      const connectionOutage = requireDatabaseProvenance
        ? isRunningTurnDatabaseConnectionSqlState(sqlState)
        : isDatabaseConnectionSqlState(sqlState);
      // PostgreSQL aborts a deadlock or serialization victim's whole
      // transaction: unlike a lost connection, that write certainly did not
      // commit, so it is at least as safe for exact-attempt recovery.
      const rolledBack = isRetryablePersistenceSqlState(sqlState);
      const code = typed
        ? retryablePersistenceFailureCode(sqlState)
        : connectionOutage || rolledBack
          ? databaseFailureCode(sqlState)
          : null;
      if (
        !code ||
        (requireDatabaseProvenance &&
          !connectionOutage &&
          !rolledBack &&
          !(sqlState === null && hasOwnTransport(node)))
      )
        return null;
      if (!requireDatabaseProvenance || ownDatabaseNodes.has(node)) codes.add(code);
    }
    // Preserve the legacy pre-execution transport-only allowance, but never
    // borrow it across an explicit DB boundary with no eligible own evidence.
    if (!requireDatabaseProvenance && boundaries.size === 0 && transports.size > 0)
      codes.add("db_failure");
    // Stable classification for multiple positive DB siblings too.
    for (const code of ["db_failure", "db_deadlock", "db_serialization_failure"] as const)
      if (codes.has(code)) return code;
    return null;
  } catch {
    // Unreadable structured facts are no more authority than unreadable edges.
    return null;
  }
}

const RUNNING_TURN_DATABASE_TRANSPORT_CODES = new Set([
  // postgres.js reports these for a physically lost connection, including
  // transaction cleanup after its socket has already closed. Own-client
  // provenance and the unknown-outcome veto remain mandatory above.
  "CONNECTION_CLOSED",
  "CONNECTION_DESTROYED",
  "CONNECTION_ENDED",
  "ECONNREFUSED",
  "ECONNRESET",
  "CONNECT_TIMEOUT",
]);

function isRunningTurnDatabaseTransportFailure(record: Record<string, unknown>): boolean {
  return [record.code, record.errno].some(
    (code) => typeof code === "string" && RUNNING_TURN_DATABASE_TRANSPORT_CODES.has(code),
  );
}

function isRunningTurnDatabaseConnectionSqlState(sqlState: string | null): boolean {
  return (
    sqlState !== null &&
    (/^08[0-9A-Z]{3}$/.test(sqlState) ||
      ["53300", "57P01", "57P02", "57P03"].includes(sqlState) ||
      isConnectionAuthenticationSqlState(sqlState))
  );
}

function isDatabaseConnectionSqlState(sqlState: string | null): boolean {
  return (
    sqlState !== null &&
    (sqlState.startsWith("08") ||
      ["53300", "57P01", "57P02", "57P03"].includes(sqlState) ||
      isConnectionAuthenticationSqlState(sqlState))
  );
}

/**
 * 28P01 (invalid_password) is a connection-establishment outage, not a
 * rejection of the work: PostgreSQL raises it only while authenticating a NEW
 * connection, before any statement ran on it, so nothing the failed operation
 * asked for was applied. It happens while an app-role password rotates (the
 * pool already tried every candidate it had), and clears once the new
 * password reaches the worker, so the attempt retries with backoff instead of
 * parking accepted work behind an explicit recheck or failing the turn.
 * 28000 (invalid_authorization_specification: unknown role, no pg_hba entry)
 * stays a rejection: it is configuration, not a transient state.
 */
function isConnectionAuthenticationSqlState(sqlState: string | null): boolean {
  return sqlState === DATABASE_AUTHENTICATION_FAILURE_SQLSTATE;
}

function retryablePersistenceFailureCode(
  sqlState: string | null,
): PostClaimDatabaseRecoveryDetail["code"] | null {
  if (
    !(
      sqlState === null ||
      sqlState.startsWith("08") ||
      isConnectionAuthenticationSqlState(sqlState) ||
      isRetryablePersistenceSqlState(sqlState) ||
      sqlState.startsWith("53") ||
      sqlState === "55P03" ||
      sqlState === "57014" ||
      sqlState === "57P01" ||
      sqlState === "57P02" ||
      sqlState === "57P03" ||
      sqlState.startsWith("58")
    )
  ) {
    return null;
  }
  return databaseFailureCode(sqlState);
}

/**
 * True when an error is a structured database failure that the exact-attempt
 * database recovery path owns. Callers that translate other failures into
 * user-visible states must rethrow these unchanged.
 */
export function isPostClaimDatabaseRecoveryCandidate(error: unknown): boolean {
  return retryableDatabaseFailureCode(error, true) !== null;
}

/**
 * Carry one exact claimed attempt into the workflow's DB-only
 * recovery lane. Permanent database/state failures remain terminal. The
 * running-turn lane additionally requires a closed own-client outage class;
 * existing pre-execution recovery classifications are unchanged.
 */
export function postClaimDatabaseRecoveryFailure(input: {
  error: unknown;
  turnId: string;
  triggerEventId: string;
  executionGeneration: number;
  /** Require an actual own-client boundary and the closed running-turn allowlist. */
  requireDatabaseProvenance?: boolean;
  sandboxSetupOutcomeUnknown?: true;
  sandboxSetupRecoveryExhausted?: true;
  providerRecovery?: {
    failureCode: string;
    providerRecoveryCount: number;
    continueDelayMs?: number;
  };
}): ApplicationFailure | null {
  const code = retryableDatabaseFailureCode(input.error, input.requireDatabaseProvenance);
  if (!code || input.executionGeneration < 1) return null;
  if (
    (input.sandboxSetupOutcomeUnknown && input.sandboxSetupRecoveryExhausted) ||
    ((input.sandboxSetupOutcomeUnknown || input.sandboxSetupRecoveryExhausted) &&
      input.providerRecovery)
  ) {
    return null;
  }
  if (
    input.providerRecovery &&
    (!Number.isSafeInteger(input.providerRecovery.providerRecoveryCount) ||
      input.providerRecovery.providerRecoveryCount <= 0 ||
      input.providerRecovery.providerRecoveryCount >
        (providerRecoveryLimit(input.providerRecovery.failureCode) ?? Infinity) ||
      !/^[a-z][a-z0-9_]{0,63}$/.test(input.providerRecovery.failureCode) ||
      !validProviderOverloadRecoveryDelay(
        input.providerRecovery.failureCode,
        input.providerRecovery.continueDelayMs,
      ))
  ) {
    return null;
  }
  const detail: PostClaimDatabaseRecoveryDetail = {
    turnId: input.turnId,
    triggerEventId: input.triggerEventId,
    executionGeneration: input.executionGeneration,
    code,
    ...(input.sandboxSetupOutcomeUnknown ? { sandboxSetupOutcomeUnknown: true } : {}),
    ...(input.sandboxSetupRecoveryExhausted ? { sandboxSetupRecoveryExhausted: true } : {}),
    ...(input.providerRecovery
      ? {
          providerFailureCode: input.providerRecovery.failureCode,
          providerRecoveryCount: input.providerRecovery.providerRecoveryCount,
          ...(input.providerRecovery.continueDelayMs !== undefined
            ? { providerRecoveryContinueDelayMs: input.providerRecovery.continueDelayMs }
            : {}),
        }
      : {}),
  };
  // Known usage whose receipt write failed travels with the exact attempt.
  const sessionUsageReceipts = heldSessionUsageReceiptsForTurn(input.turnId);
  if (sessionUsageReceipts.length > 0) detail.sessionUsageReceipts = sessionUsageReceipts;
  return ApplicationFailure.create({
    message: POST_CLAIM_DATABASE_RECOVERY_FAILURE_MESSAGE,
    type: POST_CLAIM_DATABASE_RECOVERY_FAILURE_TYPE,
    nonRetryable: true,
    details: [detail],
  });
}
