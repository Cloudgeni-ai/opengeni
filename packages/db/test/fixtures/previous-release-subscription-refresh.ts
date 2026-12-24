import { sql } from "drizzle-orm";
import { rawRows, type Database } from "../../src/database";
import {
  withSubscriptionCoreAcceptedTurn,
  type SubscriptionCoreAcceptedTurnIdentity,
} from "../../src/subscription-core-placement-world";
import { assertSubscriptionTurnLeaseCurrent } from "../../src/subscription-core-repository";

type PreviousRefresh = SubscriptionCoreAcceptedTurnIdentity & {
  connectionId: string;
  holderId: string;
  generation: number;
};

/**
 * A chat turn's Codex refresh as releases before migration 2162 run it: the
 * begin routine, the provider call (`operation`) and the write in one
 * transaction, under the refresh lock. The product claims a lease instead, but
 * the routines must keep working for a previous release during a rollout and
 * after a rollback. Remove this together with those routines.
 */
export async function previousReleaseCodexRefresh<T>(
  db: Database,
  request: PreviousRefresh,
  operation: (
    tx: Database,
    credential: { refreshGeneration: number; credentialEncrypted: string; expiresAt: Date | null },
  ) => Promise<T>,
): Promise<
  | { status: "not_visible" }
  | { status: "lease_lost" }
  | { status: "refused" }
  | { status: "completed"; value: T }
> {
  const access = await withSubscriptionCoreAcceptedTurn(db, request, async (tx) => {
    const turnLeaseIsCurrent = () =>
      assertSubscriptionTurnLeaseCurrent(tx, {
        accountId: request.accountId,
        workspaceId: request.workspaceId,
        sessionId: request.sessionId,
        turnId: request.turnId,
        provider: "codex",
        connectionId: request.connectionId,
        holderId: request.holderId,
        generation: request.generation,
      });
    if (!(await turnLeaseIsCurrent())) return { status: "lease_lost" } as const;
    await tx.execute(sql`set local lock_timeout = '30s'`);
    await tx.execute(
      sql`select pg_advisory_xact_lock(
        hashtextextended(${`subscription-refresh:${request.connectionId}`}, 0)
      )`,
    );
    if (!(await turnLeaseIsCurrent())) return { status: "lease_lost" } as const;
    const [credential] = await rawRows<{
      refresh_generation: number | string;
      credential_encrypted: string;
      expires_at: Date | string | null;
    }>(
      tx,
      sql`select refresh_generation, credential_encrypted, expires_at
        from opengeni_private.begin_subscription_core_refresh('codex',
          ${request.accountId}::uuid, ${request.workspaceId}::uuid,
          ${request.sessionId}::uuid, ${request.turnId}::uuid,
          ${request.sessionOwnerSubjectId}, ${request.initiatingHumanSubjectId},
          ${request.connectionId}::uuid, ${request.holderId}, ${request.generation}::bigint
        )`,
    );
    if (!credential) return { status: "refused" } as const;
    return {
      status: "completed",
      value: await operation(tx, {
        refreshGeneration: Number(credential.refresh_generation),
        credentialEncrypted: credential.credential_encrypted,
        expiresAt: credential.expires_at === null ? null : new Date(credential.expires_at),
      }),
    } as const;
  });
  return access.status === "completed" ? access.value : access;
}

/** Its write, which consumes the authorization the begin routine minted in the same transaction. */
export async function persistPreviousReleaseCodexRefresh(
  tx: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    connectionId: string;
    expectedRefreshGeneration: number;
    credentialEncrypted: string;
    expiresAt: Date | null;
    lastRefreshAt: Date;
  },
): Promise<boolean> {
  const [row] = await rawRows<{ persisted: boolean }>(
    tx,
    sql`select opengeni_private.persist_subscription_core_refresh('codex',
      ${input.accountId}::uuid, ${input.workspaceId}::uuid,
      ${input.sessionId}::uuid, ${input.turnId}::uuid,
      ${input.connectionId}::uuid, ${input.expectedRefreshGeneration}::bigint,
      ${input.credentialEncrypted}, ${input.expiresAt?.toISOString() ?? null}::timestamptz,
      ${input.lastRefreshAt.toISOString()}::timestamptz
    ) as persisted`,
  );
  return row?.persisted === true;
}
