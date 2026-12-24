/** One-shot physical request admission and nonsecret outcome custody, for any provider.
 * A reservation is not a dispatch receipt. Neither expiry nor `unknown` means
 * that a remote request failed, and neither permits replay of that request.
 */
import { sql, type SQL } from "drizzle-orm";

import {
  askThenWrite,
  rawRows,
  withRlsContext,
  withSessionRlsActorContext,
  type Database,
} from "../database";

import {
  askSubscriptionCoreAcceptedTurn,
  withSubscriptionCoreAcceptedTurn,
} from "../subscription-core-placement-world";
import { sent } from "../sent-together";
import { subscriptionBindingCacheClockUpdate } from "../subscription-core-repository";

import type {
  SubscriptionCoreOperationLeaseRef,
  SubscriptionCoreOperationScope,
} from "./operations";

import {
  memoByProvider,
  subscriptionCoreProviderId,
  type SubscriptionCoreProvider,
} from "./provider";

import {
  subscriptionCoreTurnActor,
  subscriptionCoreTurns,
  type SubscriptionCoreLeaseRef,
  type SubscriptionCoreTurnIdentity,
} from "./turns";

export type SubscriptionCoreRequestOutcome = "response_received" | "refused" | "unknown";

type Request = { requestId: string; transportAttempt: number };

type TurnRequest = Request & { attemptId: string; executionGeneration: number };

/** A turn's model request, which may settle the answers before it in the same commit. */
type TurnModelRequest = TurnRequest & {
  /**
   * This attempt's earlier requests whose responses are in durable history:
   * they settle as `response_received` with this reservation, or not at all
   * when it is refused.
   */
  answeredOperationIds?: readonly string[];
};

/**
 * A designated request scope: a provider feature's explicit workspace target
 * (for example an Apps designation), with no turn or borrowed human.
 */
type DesignatedScope = {
  kind: "designated";
  accountId: string;
  workspaceId: string;
};

function tenant(scope: SubscriptionCoreOperationScope | DesignatedScope) {
  return scope.kind === "turn" ? scope.identity : scope;
}

/** The request-custody runtime bound to one provider (memoized per binding). */
export const subscriptionCoreRequests = memoByProvider((provider: SubscriptionCoreProvider) => {
  const providerId = subscriptionCoreProviderId(provider);
  async function inScope<T>(
    db: Database,
    scope: SubscriptionCoreOperationScope,
    operation: (tx: Database) => Promise<T>,
  ): Promise<T> {
    if (scope.kind === "turn") {
      const result = await withSubscriptionCoreAcceptedTurn(
        db,
        scope.identity,
        async (tx) => {
          // Grants personal access when the turn has it; the operation's own
          // statements find the source or refuse, whatever it answers.
          const authorizing = sent(
            subscriptionCoreTurns(provider).authorizeSubscriptionCoreFrozenPersonal(
              tx,
              scope.identity,
            ),
          );
          const operating = sent(operation(tx));
          try {
            await authorizing;
          } catch (error) {
            // The operation may be between two statements: let it end before the
            // rollback, or its next one would follow the rollback.
            await operating.catch(() => undefined);
            throw error;
          }
          return operating;
        },
        // Every statement here finds its rows by the turn's or connection's id.
        { planFamily: "agent-step" },
      );
      if (result.status !== "completed") throw provider.errors.accessLost();
      return result.value;
    }
    const actor =
      scope.kind === "session"
        ? {
            subjectId: "service:subscription-core",
            initiatingHumanSubjectId: scope.sessionOwnerSubjectId,
          }
        : {
            subjectId: scope.subjectId,
            initiatingHumanSubjectId: scope.subjectId,
          };
    return withSessionRlsActorContext(actor, () => withRlsContext(db, scope, operation));
  }

  type RequestSource = { status: string; disconnected_at: Date | null };

  function lockSource(connectionId: string): SQL {
    // Shared, as the admission guard takes it: a request orders itself against
    // disconnect and credential refresh (they hold the key exclusively), not
    // against the connection's other requests and leases.
    return sql`select pg_advisory_xact_lock_shared(hashtextextended(
    ${`subscription-refresh:${connectionId}`}, 0))`;
  }

  function readSource(accountId: string, connectionId: string): SQL {
    return sql`select status, disconnected_at
      from subscription_connections
      where account_id = ${accountId}::uuid and id = ${connectionId}::uuid and provider = ${providerId}`;
  }

  /**
   * `quarantined` names a health quarantine (`error` or `needs_relogin`, from
   * any turn's refusal) for this caller: a chat turn re-places on it, an
   * operation without a re-placement path keeps `accessLost`.
   */
  function assertSourceActive(
    source: RequestSource | undefined,
    quarantined: () => Error = provider.errors.accessLost,
  ): void {
    if (!source || source.disconnected_at !== null) throw provider.errors.sourceDisconnected();
    if (source.status === "error" || source.status === "needs_relogin") throw quarantined();
    if (source.status !== "active") throw provider.errors.accessLost();
  }

  async function lockRequestSource(
    tx: Database,
    accountId: string,
    connectionId: string,
  ): Promise<void> {
    const locking = sent(rawRows(tx, lockSource(connectionId)));
    const reading = sent(rawRows<RequestSource>(tx, readSource(accountId, connectionId)));
    await locking;
    assertSourceActive((await reading)[0]);
  }

  function requestReservation(
    scope: SubscriptionCoreOperationScope | DesignatedScope,
    connectionId: string,
    input: Request & {
      attemptId: string;
      holderId: string;
      generation: number;
      operationKind: string;
      operationId?: string;
    },
  ): { operationId: string; insert: SQL } {
    if (
      !input.requestId ||
      input.requestId.length > 512 ||
      !Number.isSafeInteger(input.transportAttempt) ||
      input.transportAttempt < 1
    ) {
      throw new Error("Invalid physical request identity");
    }
    const { accountId, workspaceId } = tenant(scope);
    const operationId = input.operationId ?? crypto.randomUUID();
    const sessionId =
      scope.kind === "turn"
        ? scope.identity.sessionId
        : scope.kind === "session"
          ? scope.sessionId
          : null;
    const turnId = scope.kind === "turn" ? scope.identity.turnId : null;
    // No ON CONFLICT: an old reservation never issues a second dispatch permit.
    // Request records live in the native operation seam, not a parallel ledger.
    const insert = sql`insert into subscription_operation_leases (
      account_id, workspace_id, operation_id, attempt_id, operation_kind,
      session_id, turn_id, provider, connection_id, holder_id, generation, leased_until,
      request_id, transport_attempt, request_reserved_at, request_outcome
    ) values (${accountId}::uuid, ${workspaceId}::uuid, ${operationId}::uuid,
      ${input.attemptId}::uuid, ${input.operationKind}, ${sessionId}::uuid, ${turnId}::uuid,
      ${providerId}, ${connectionId}::uuid, ${input.holderId}, ${input.generation},
      clock_timestamp() + interval '5 minutes', ${input.requestId}, ${input.transportAttempt},
      clock_timestamp(), 'reserved')`;
    return { operationId, insert };
  }

  async function insertRequestReservation(
    tx: Database,
    ...reserving: Parameters<typeof requestReservation>
  ): Promise<{ operationId: string }> {
    const { operationId, insert } = requestReservation(...reserving);
    await tx.execute(insert);
    return { operationId };
  }

  async function reserveSubscriptionCoreRequest(
    db: Database,
    identity: SubscriptionCoreTurnIdentity,
    ref: SubscriptionCoreLeaseRef,
    request: TurnModelRequest,
  ): Promise<{ operationId: string }> {
    return reserveTurnRequest(db, identity, ref, request, "model");
  }

  /** Read-only credential probes retain exact turn authority, not model custody. */
  async function reserveSubscriptionCoreTurnCredentialRequest(
    db: Database,
    identity: SubscriptionCoreTurnIdentity,
    ref: SubscriptionCoreLeaseRef,
    request: TurnRequest,
  ): Promise<{ operationId: string }> {
    return reserveTurnRequest(db, identity, ref, request, "credential_request");
  }

  async function reserveTurnRequest(
    db: Database,
    identity: SubscriptionCoreTurnIdentity,
    ref: SubscriptionCoreLeaseRef,
    { answeredOperationIds = [], ...request }: TurnModelRequest,
    operationKind: "model" | "credential_request",
  ): Promise<{ operationId: string }> {
    const turn = askSubscriptionCoreAcceptedTurn(identity);
    const personal = subscriptionCoreTurns(provider).subscriptionCoreFrozenPersonalAccess(identity);
    // The cache clock is written under the binding row lock, taken before the
    // connection's lock: the order a pin and placement use, so a pin of this
    // account never deadlocks with a request on it.
    const advancesClock = operationKind === "model" && Boolean(identity.sessionOwnerSubjectId);
    const operationId = crypto.randomUUID();
    await withSessionRlsActorContext(subscriptionCoreTurnActor(identity), () =>
      askThenWrite(
        db,
        identity,
        {
          // Asked in this order, which is also the order of the locks, and
          // judged in it: every one of them runs, whatever the others answer.
          ask: {
            ...turn.ask,
            // Grants personal access when the turn has it; the questions below
            // find the source or refuse, whatever it answers.
            personal: personal && sql`select ${personal} as authorized where ${turn.granted}`,
            // Serialize admission with attempt replacement. A newer worker may neither
            // borrow this admission nor turn an old lease's expiry into replay proof.
            attempt: sql`select id from session_turns
      where ${turn.granted}
        and account_id = ${identity.accountId}::uuid and workspace_id = ${identity.workspaceId}::uuid
        and session_id = ${identity.sessionId}::uuid and id = ${identity.turnId}::uuid
        and active_attempt_id = ${request.attemptId}::uuid and execution_generation = ${request.executionGeneration}
        and status = 'running' for share`,
            // The fence blocks replay of an ambiguous request: a resumed generation
            // (approval or capacity) or an attempt without a closed record never
            // treats an earlier unresolved request as settled. An earlier-generation
            // attempt that closed as failed (rerun only through an explicit Retry) or
            // as recoverable (worker shutdown, worker loss, lost lease) can no longer
            // write, so its response is never consumed and does not block the new
            // generation on the SAME provider. Across providers the unresolved
            // outcome still fences recovery/reclaim, even if its source is no longer
            // registered (D-38). The request rows keep their outcome.
            fence: sql`select exists (
      select 1 from subscription_operation_leases request
      where request.account_id = ${identity.accountId}::uuid
        and request.workspace_id = ${identity.workspaceId}::uuid
        and request.session_id = ${identity.sessionId}::uuid
        and request.turn_id = ${identity.turnId}::uuid
        and request.operation_kind = 'model' and request.request_id is not null
        and (request.request_outcome = 'unknown'
          or (request.request_outcome = 'reserved' and request.attempt_id <> ${request.attemptId}::uuid))
        and not exists (
          select 1 from session_turn_attempts attempt
          where attempt.account_id = request.account_id
            and attempt.workspace_id = request.workspace_id
            and attempt.session_id = request.session_id and attempt.turn_id = request.turn_id
            and attempt.id = request.attempt_id
            and attempt.execution_generation < ${request.executionGeneration}
            and request.provider = ${providerId} and attempt.state = 'closed'
            and attempt.outcome in ('failed', 'interrupted_recoverable', 'lease_lost_recoverable'))
    ) as unresolved where ${turn.granted}`,
            binding: advancesClock
              ? sql`select 1 from subscription_session_bindings
      where ${turn.granted}
        and workspace_id = ${identity.workspaceId}::uuid and session_id = ${identity.sessionId}::uuid
        and provider = ${providerId}
      for update`
              : undefined,
            sourceLock: sql`${lockSource(ref.connectionId)} where ${turn.granted}`,
            source: sql`${readSource(identity.accountId, ref.connectionId)} and ${turn.granted}`,
            // KEY SHARE holds the lease until the reservation commits. Placement
            // releases a lease without the connection lock, so an unlocked check
            // could pass and the insert's lease guard then fail with a raw error
            // instead of lease_lost. Renewal (a non-key update) is not blocked.
            lease: sql`select exists (
      select 1 from subscription_leases lease join session_turns turn
        on turn.account_id = lease.account_id and turn.workspace_id = lease.workspace_id
        and turn.session_id = lease.session_id and turn.id = lease.turn_id
      join sessions session on session.account_id = turn.account_id
        and session.workspace_id = turn.workspace_id and session.id = turn.session_id
      where lease.account_id = ${identity.accountId}::uuid
        and lease.workspace_id = ${identity.workspaceId}::uuid
        and lease.session_id = ${identity.sessionId}::uuid and lease.turn_id = ${identity.turnId}::uuid
        and lease.provider = ${providerId} and lease.connection_id = ${ref.connectionId}::uuid
        and lease.holder_id = ${ref.holderId} and lease.generation = ${ref.generation}
        and lease.leased_until > clock_timestamp() and turn.status = 'running'
        and session.status = 'running' and session.active_turn_id = turn.id
        and turn.active_attempt_id = ${request.attemptId}::uuid
        and turn.execution_generation = ${request.executionGeneration}
      for key share of lease
    ) as current where ${turn.granted}`,
          },
          write: (answers) => {
            if (!turn.judge(answers)) throw provider.errors.accessLost();
            answers.personal();
            if (!answers.attempt().length) throw provider.errors.leaseLost();
            const [earlier] = answers.fence<{ unresolved: boolean }>();
            if (operationKind === "model" && earlier?.unresolved)
              throw provider.errors.requestOutcomeUnknown();
            answers.binding();
            answers.sourceLock();
            assertSourceActive(
              answers.source<RequestSource>()[0],
              provider.errors.sourceUnavailable,
            );
            if (!answers.lease<{ current: boolean }>()[0]?.current)
              throw provider.errors.leaseLost();
            const { insert } = requestReservation({ kind: "turn", identity }, ref.connectionId, {
              ...request,
              operationId,
              holderId: ref.holderId,
              generation: request.executionGeneration,
              operationKind,
            });
            return [
              ...answeredOperationIds.map((answered) =>
                requestSettlement(identity, ref, {
                  operationId: answered,
                  attemptId: request.attemptId,
                  executionGeneration: request.executionGeneration,
                  outcome: "response_received",
                }),
              ),
              insert,
              // A model request on the bound account is the latest use of its prompt
              // cache (SUB-STICK-04), recorded in the same transaction as the
              // reservation: placement after a lost or crashed attempt still sees it.
              // Application time, as placement judges warmth by it.
              ...(advancesClock
                ? [
                    subscriptionBindingCacheClockUpdate({
                      workspaceId: identity.workspaceId,
                      sessionId: identity.sessionId,
                      provider: providerId,
                      connectionId: ref.connectionId,
                      at: new Date(),
                    }),
                  ]
                : []),
            ];
          },
        },
        // Every statement here finds its rows by the turn's or connection's id.
        { planFamily: "agent-step" },
      ),
    );
    return { operationId };
  }

  async function reserveSubscriptionCoreOperationRequest(
    db: Database,
    scope: SubscriptionCoreOperationScope,
    ref: SubscriptionCoreOperationLeaseRef | null,
    connectionId: string,
    request: Request,
  ): Promise<{ operationId: string }> {
    return inScope(db, scope, async (tx) => {
      const { accountId, workspaceId } = tenant(scope);
      await lockRequestSource(tx, accountId, connectionId);
      const [authorized] = await rawRows<{ status: string }>(
        tx,
        sql`select status
      from opengeni_private.read_subscription_core_connection_credential(${providerId},
        ${accountId}::uuid, ${workspaceId}::uuid, ${connectionId}::uuid,
        ${ref?.operationId ?? null}::uuid, ${ref?.attemptId ?? null}::uuid,
        ${ref?.holderId ?? null}, ${ref?.generation ?? null}::bigint)`,
      );
      if (authorized?.status !== "active") throw provider.errors.accessLost();
      if (scope.kind === "turn" && !ref) throw provider.errors.accessLost();
      const operationId = crypto.randomUUID();
      if (ref?.operationKind === "session_title") {
        const admitted = await rawRows(
          tx,
          sql`
          update session_title_operations set request_operation_id = ${operationId}::uuid,
            state = 'dispatching', updated_at = clock_timestamp()
          where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid
            and id = ${ref.operationId}::uuid and source_attempt_id = ${ref.attemptId}::uuid
            and holder_id = ${ref.holderId} and generation = ${ref.generation}
            and leased_until > clock_timestamp()
            and ((state = 'pending' and request_operation_id is null)
              or (state = 'dispatching' and exists (
                select 1 from subscription_operation_leases previous
                where previous.account_id = ${accountId}::uuid and previous.workspace_id = ${workspaceId}::uuid
                  and previous.operation_id = session_title_operations.request_operation_id
                  and previous.request_outcome = 'refused')))
          returning id`,
        );
        if (admitted.length !== 1) {
          const [current] = await rawRows(
            tx,
            sql`select id from session_title_operations
            where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid
              and id = ${ref.operationId}::uuid and holder_id = ${ref.holderId}
              and generation = ${ref.generation} and leased_until > clock_timestamp()`,
          );
          if (!current) throw provider.errors.leaseLost();
          throw provider.errors.requestOutcomeUnknown();
        }
      }
      return insertRequestReservation(tx, scope, connectionId, {
        ...request,
        operationId,
        attemptId: ref?.attemptId ?? crypto.randomUUID(),
        holderId: ref?.holderId ?? `request:${crypto.randomUUID()}`,
        generation: ref?.generation ?? 1,
        operationKind:
          ref?.operationKind ?? (scope.kind === "session" ? "realtime" : "credential_request"),
      });
    });
  }

  type TurnSettlement = {
    operationId: string;
    attemptId: string;
    executionGeneration: number;
    outcome: SubscriptionCoreRequestOutcome;
  };

  function requestSettlement(
    identity: SubscriptionCoreTurnIdentity,
    ref: SubscriptionCoreLeaseRef,
    request: TurnSettlement,
  ): SQL {
    return sql`update subscription_operation_leases set request_outcome = ${request.outcome}
      where account_id = ${identity.accountId}::uuid and workspace_id = ${identity.workspaceId}::uuid
        and session_id = ${identity.sessionId}::uuid and turn_id = ${identity.turnId}::uuid
        and operation_id = ${request.operationId}::uuid and attempt_id = ${request.attemptId}::uuid
        and connection_id = ${ref.connectionId}::uuid and holder_id = ${ref.holderId}
        and generation = ${request.executionGeneration} and request_id is not null
        and request_outcome in ('reserved', 'unknown')`;
  }

  async function settleSubscriptionCoreRequest(
    db: Database,
    identity: SubscriptionCoreTurnIdentity,
    ref: SubscriptionCoreLeaseRef,
    request: TurnSettlement,
  ): Promise<void> {
    await inScope(db, { kind: "turn", identity }, async (tx) => {
      await tx.execute(requestSettlement(identity, ref, request));
    });
  }

  async function settleSubscriptionCoreOperationRequest(
    db: Database,
    scope: SubscriptionCoreOperationScope,
    request: {
      operationId: string;
      outcome: SubscriptionCoreRequestOutcome;
    },
  ): Promise<void> {
    await inScope(db, scope, async (tx) => {
      const { accountId, workspaceId } = tenant(scope);
      const sessionId =
        scope.kind === "turn"
          ? scope.identity.sessionId
          : scope.kind === "session"
            ? scope.sessionId
            : null;
      const turnId = scope.kind === "turn" ? scope.identity.turnId : null;
      await tx.execute(sql`update subscription_operation_leases set request_outcome = ${request.outcome}
      where account_id = ${accountId}::uuid and workspace_id = ${workspaceId}::uuid
        and session_id is not distinct from ${sessionId}::uuid
        and turn_id is not distinct from ${turnId}::uuid
        and operation_id = ${request.operationId}::uuid and request_id is not null
        and request_outcome in ('reserved', 'unknown')`);
    });
  }

  async function isSubscriptionCoreSourceDisconnected(
    db: Database,
    identity: SubscriptionCoreTurnIdentity,
    connectionId: string,
  ): Promise<boolean> {
    return inScope(db, { kind: "turn", identity }, async (tx) => {
      const [source] = await rawRows<{ disconnected: boolean }>(
        tx,
        sql`select disconnected_at is not null as disconnected
      from subscription_connections where account_id = ${identity.accountId}::uuid
        and id = ${connectionId}::uuid and provider = ${providerId}`,
      );
      return !source || source.disconnected;
    });
  }

  /**
   * Reserve one physical request of a provider feature that runs under an
   * explicit workspace designation (no turn). Requires the workspace RLS
   * context on `tx`; the caller takes its own feature lock first. Takes the
   * source lock (refresh key, then the live source check) before
   * inserting, and the native operation-reference and disconnect guards
   * recheck designation, scope, cutover and the active connection without
   * minting personal authority.
   */
  async function reserveSubscriptionCoreDesignatedRequest(
    tx: Database,
    target: { accountId: string; workspaceId: string; connectionId: string },
    request: Request & { operationKind: string },
  ): Promise<{ operationId: string }> {
    await lockRequestSource(tx, target.accountId, target.connectionId);
    return insertRequestReservation(
      tx,
      { kind: "designated", accountId: target.accountId, workspaceId: target.workspaceId },
      target.connectionId,
      {
        requestId: request.requestId,
        transportAttempt: request.transportAttempt,
        operationKind: request.operationKind,
        attemptId: crypto.randomUUID(),
        holderId: `${request.operationKind}-request:${crypto.randomUUID()}`,
        generation: 1,
      },
    );
  }

  return {
    reserveSubscriptionCoreDesignatedRequest,
    reserveSubscriptionCoreRequest,
    reserveSubscriptionCoreTurnCredentialRequest,
    reserveSubscriptionCoreOperationRequest,
    settleSubscriptionCoreRequest,
    settleSubscriptionCoreOperationRequest,
    isSubscriptionCoreSourceDisconnected,
  };
});
