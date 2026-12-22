import { and, desc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withRlsContext, withWorkspaceRls } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import type { SubscriptionCoreCodexWake } from "../subscription-core-codex-compat";
import { recordSubscriptionCoreRateLimitResetInTransaction } from "../subscription-core-repository";
import { codexMetadataDate } from "./codex-credentials";

export const CODEX_RESET_REDEMPTION_OUTCOMES = [
  "reset",
  "nothingToReset",
  "noCredit",
  "alreadyRedeemed",
] as const;

export type CodexResetRedemptionOutcome = (typeof CODEX_RESET_REDEMPTION_OUTCOMES)[number];

export type CodexResetRedemptionStatus = "processing" | "provider_started" | "completed";

export type CodexResetRedemptionAttempt = {
  id: string;
  accountId: string;
  workspaceId: string;
  credentialId: string;
  subjectId: string;
  browserSessionHash: string;
  creditId: string;
  upstreamIdempotencyKey: string;
  status: CodexResetRedemptionStatus;
  outcome: CodexResetRedemptionOutcome | null;
  claimHolderId: string | null;
  claimExpiresAt: Date | null;
  confirmationExpiresAt: Date;
  providerStartedAt: Date | null;
  completedAt: Date | null;
  lastFailureKind: string | null;
  retryCount: number;
  createdAt: Date;
  updatedAt: Date;
};

function mapCodexResetRedemptionAttempt(
  row: typeof schema.codexResetRedemptionAttempts.$inferSelect,
): CodexResetRedemptionAttempt {
  return {
    id: row.id,
    accountId: row.accountId,
    workspaceId: row.workspaceId,
    credentialId: row.credentialId,
    subjectId: row.subjectId,
    browserSessionHash: row.browserSessionHash,
    creditId: row.creditId,
    upstreamIdempotencyKey: row.upstreamIdempotencyKey,
    status: row.status as CodexResetRedemptionStatus,
    outcome: row.outcome as CodexResetRedemptionOutcome | null,
    claimHolderId: row.claimHolderId,
    claimExpiresAt: codexMetadataDate(row.claimExpiresAt),
    confirmationExpiresAt: codexMetadataDate(row.confirmationExpiresAt)!,
    providerStartedAt: codexMetadataDate(row.providerStartedAt),
    completedAt: codexMetadataDate(row.completedAt),
    lastFailureKind: row.lastFailureKind,
    retryCount: row.retryCount,
    createdAt: codexMetadataDate(row.createdAt)!,
    updatedAt: codexMetadataDate(row.updatedAt)!,
  };
}

/** Metadata-only attempt read used to resume a browser-session-bound ambiguity. */
export async function getCodexResetRedemptionAttempt(
  db: Database,
  workspaceId: string,
  attemptId: string,
): Promise<CodexResetRedemptionAttempt | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.codexResetRedemptionAttempts)
      .where(
        and(
          eq(schema.codexResetRedemptionAttempts.workspaceId, workspaceId),
          eq(schema.codexResetRedemptionAttempts.id, attemptId),
        ),
      )
      .limit(1);
    return row ? mapCodexResetRedemptionAttempt(row) : null;
  });
}

export type CodexResetRedemptionRecovery = {
  attemptId: string;
  credentialId: string;
  creditId: string;
  status: "provider_started" | "completed";
  outcome: CodexResetRedemptionOutcome | null;
  providerStartedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

/**
 * Who may redeem a credential's reset credits, read (and share-locked
 * against disconnect or credential replacement) inside the ledger
 * transaction. `null` is an unknown credential in this workspace. The legacy
 * rule is the human who connected it; the shared core supplies its own
 * section 6.3 authority (M3 PR 2c).
 */
export type CodexResetRedemptionCredentialAuthority = (
  tx: Database,
  input: { accountId: string; workspaceId: string; credentialId: string; subjectId: string },
) => Promise<{ status: string; owned: boolean } | null>;

/**
 * The cross-workspace fence of one provider credit (M3 PR 3b): `clear` when
 * no other workspace holds the credit, `refiled` when the caller's own
 * logical attempt was moved here from another workspace for recovery,
 * `held_elsewhere` when another workspace holds it, `refused` without
 * redemption authority. The legacy ledger passes none (per-workspace).
 */
export type CodexResetCreditFence = (
  tx: Database,
  input: {
    accountId: string;
    workspaceId: string;
    credentialId: string;
    subjectId: string;
    creditId: string;
    attemptId: string;
  },
) => Promise<"clear" | "refiled" | "held_elsewhere" | "refused">;

export type AdoptCodexResetRedemptionResult =
  | { kind: "current" | "adopted"; attempt: CodexResetRedemptionAttempt }
  | { kind: "in_progress" }
  | { kind: "not_found" }
  | { kind: "forbidden" }
  | { kind: "conflict" };

/** Adopt a released durable ambiguity/completion into the owner's current browser session. */
export async function adoptCodexResetRedemptionAttempt(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    attemptId: string;
    credentialId: string;
    creditId: string;
    subjectId: string;
    browserSessionHash: string;
  },
  authority: CodexResetRedemptionCredentialAuthority,
): Promise<AdoptCodexResetRedemptionResult> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const credential = await authority(tx as unknown as Database, input);
        if (!credential) return { kind: "not_found" } as const;
        if (!credential.owned) {
          return { kind: "forbidden" } as const;
        }
        const [attempt] = await tx
          .select()
          .from(schema.codexResetRedemptionAttempts)
          .where(
            and(
              eq(schema.codexResetRedemptionAttempts.workspaceId, input.workspaceId),
              eq(schema.codexResetRedemptionAttempts.id, input.attemptId),
            ),
          )
          .for("update")
          .limit(1);
        if (!attempt) return { kind: "not_found" } as const;
        if (
          attempt.accountId !== input.accountId ||
          attempt.credentialId !== input.credentialId ||
          attempt.creditId !== input.creditId ||
          attempt.subjectId !== input.subjectId
        ) {
          return { kind: "conflict" } as const;
        }
        if (attempt.browserSessionHash === input.browserSessionHash) {
          return {
            kind: "current",
            attempt: mapCodexResetRedemptionAttempt(attempt),
          } as const;
        }
        if (attempt.status !== "provider_started" && attempt.status !== "completed") {
          return { kind: "conflict" } as const;
        }
        const claim = await tx.execute<{ claim_live: boolean }>(sql`
          select claim_expires_at > now() as claim_live
          from codex_reset_redemption_attempts
          where workspace_id = ${input.workspaceId} and id = ${input.attemptId}
        `);
        if (claim[0]?.claim_live) return { kind: "in_progress" } as const;
        const [adopted] = await tx
          .update(schema.codexResetRedemptionAttempts)
          .set({
            browserSessionHash: input.browserSessionHash,
            claimHolderId: null,
            claimExpiresAt: null,
            updatedAt: sql`now()`,
          })
          .where(eq(schema.codexResetRedemptionAttempts.id, input.attemptId))
          .returning();
        if (!adopted) throw new Error("Codex redemption adoption returned no row");
        return {
          kind: "adopted",
          attempt: mapCodexResetRedemptionAttempt(adopted),
        } as const;
      }),
  );
}

export type ClaimCodexResetRedemptionResult =
  | { kind: "claimed"; attempt: CodexResetRedemptionAttempt }
  | { kind: "in_progress"; attempt: CodexResetRedemptionAttempt }
  | { kind: "completed"; attempt: CodexResetRedemptionAttempt }
  | { kind: "not_found" }
  | { kind: "forbidden" }
  | { kind: "conflict" };

/**
 * Claim or reclaim one logical redemption across API replicas/crashes.
 *
 * A transaction advisory lock closes the initial INSERT race. A live claim
 * yields `in_progress`; an expired/released claim is reclaimed without changing
 * the status or upstream key. Existing attempt identity is immutable.
 */
export async function claimCodexResetRedemption(
  db: Database,
  input: {
    id: string;
    accountId: string;
    workspaceId: string;
    credentialId: string;
    subjectId: string;
    browserSessionHash: string;
    creditId: string;
    confirmationExpiresAt: Date;
    claimHolderId: string;
    claimTtlMs?: number;
  },
  authority: CodexResetRedemptionCredentialAuthority,
  creditFence: CodexResetCreditFence | null = null,
): Promise<ClaimCodexResetRedemptionResult> {
  const claimTtlMs = input.claimTtlMs ?? 60_000;
  if (!Number.isFinite(claimTtlMs) || claimTtlMs <= 0) {
    throw new Error("Codex redemption claim TTL must be positive");
  }
  if (
    !Number.isFinite(input.confirmationExpiresAt.getTime()) ||
    input.confirmationExpiresAt.getTime() <= Date.now()
  ) {
    return { kind: "forbidden" };
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`codex-reset-attempt:${input.id}`}, 0))`,
        );
        // A second browser tab has a different attempt UUID. Serialize on the
        // irreversible provider credit too, then let the unique index provide
        // the durable fail-closed backstop.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`codex-reset-credit:${input.workspaceId}:${input.credentialId}:${input.creditId}`}, 0))`,
        );
        const credential = await authority(tx as unknown as Database, input);
        if (!credential) return { kind: "not_found" } as const;
        // The core ledger also fences the credit across workspaces: another
        // workspace's open or consumed attempt for the same credit wins, and
        // the caller's own attempt filed elsewhere is moved here to recover.
        if (creditFence) {
          const fence = await creditFence(tx as unknown as Database, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            credentialId: input.credentialId,
            subjectId: input.subjectId,
            creditId: input.creditId,
            attemptId: input.id,
          });
          if (fence === "refused") return { kind: "forbidden" } as const;
          if (fence === "held_elsewhere") return { kind: "conflict" } as const;
        }
        const [existing] = await tx
          .select()
          .from(schema.codexResetRedemptionAttempts)
          .where(
            and(
              eq(schema.codexResetRedemptionAttempts.workspaceId, input.workspaceId),
              eq(schema.codexResetRedemptionAttempts.id, input.id),
            ),
          )
          .for("update")
          .limit(1);
        const now = new Date();
        if (existing) {
          if (
            existing.accountId !== input.accountId ||
            existing.credentialId !== input.credentialId ||
            existing.subjectId !== input.subjectId ||
            existing.browserSessionHash !== input.browserSessionHash ||
            existing.creditId !== input.creditId
          ) {
            return { kind: "conflict" } as const;
          }
          if (!credential.owned) {
            return { kind: "forbidden" } as const;
          }
          const mapped = mapCodexResetRedemptionAttempt(existing);
          // Completion is durable truth. A token-health transition after the
          // provider outcome committed must not turn an HTTP-response-loss
          // replay into a false 403 or trigger a second consume. Current human
          // ownership remains mandatory, but active health is needed only when
          // work may still have to reach the provider.
          if (mapped.status === "completed") return { kind: "completed", attempt: mapped };
          if (credential.status !== "active") {
            return { kind: "forbidden" } as const;
          }
          const claimState = await tx.execute(sql<{ claim_live: boolean }>`
            select claim_expires_at > now() as claim_live
            from codex_reset_redemption_attempts
            where workspace_id = ${input.workspaceId} and id = ${input.id}
          `);
          if (claimState[0]?.claim_live) {
            return { kind: "in_progress", attempt: mapped };
          }
          const [reclaimed] = await tx
            .update(schema.codexResetRedemptionAttempts)
            .set({
              claimHolderId: input.claimHolderId,
              claimExpiresAt: sql`now() + (${claimTtlMs} * interval '1 millisecond')`,
              confirmationExpiresAt: input.confirmationExpiresAt,
              lastFailureKind: null,
              retryCount: sql`${schema.codexResetRedemptionAttempts.retryCount} + 1`,
              updatedAt: now,
            })
            .where(eq(schema.codexResetRedemptionAttempts.id, input.id))
            .returning();
          if (!reclaimed) throw new Error("Codex redemption reclaim returned no row");
          return {
            kind: "claimed",
            attempt: mapCodexResetRedemptionAttempt(reclaimed),
          };
        }

        // Authorize before looking up credit-attempt state so a non-owner cannot
        // distinguish an unused provider credit from one with an existing attempt.
        if (credential.status !== "active" || !credential.owned) {
          return { kind: "forbidden" } as const;
        }

        const [creditAttempt] = await tx.execute<{
          id: string;
          status: CodexResetRedemptionStatus;
          claim_live: boolean | null;
        }>(sql`
          select id, status, claim_expires_at > now() as claim_live
          from codex_reset_redemption_attempts
          where workspace_id = ${input.workspaceId}
            and credential_id = ${input.credentialId}
            and credit_id = ${input.creditId}
            and (status <> 'completed' or outcome in ('reset', 'alreadyRedeemed'))
          limit 1
          for update
        `);
        if (creditAttempt) {
          // A different browser UUID may replace only definite pre-provider
          // work whose claim is released/expired. The per-credit advisory lock
          // serializes replacement with a late original claimant, and the
          // DB-time predicate prevents an application-clock race. Once
          // provider_started (or successfully completed), preserve the one
          // upstream idempotency key and fail closed.
          if (creditAttempt.status !== "processing" || creditAttempt.claim_live) {
            return { kind: "conflict" } as const;
          }
          const removed = await tx
            .delete(schema.codexResetRedemptionAttempts)
            .where(
              and(
                eq(schema.codexResetRedemptionAttempts.workspaceId, input.workspaceId),
                eq(schema.codexResetRedemptionAttempts.id, creditAttempt.id),
                eq(schema.codexResetRedemptionAttempts.status, "processing"),
                sql`(${schema.codexResetRedemptionAttempts.claimExpiresAt} is null or ${schema.codexResetRedemptionAttempts.claimExpiresAt} <= now())`,
              ),
            )
            .returning({ id: schema.codexResetRedemptionAttempts.id });
          if (removed.length !== 1) return { kind: "conflict" } as const;
        }

        const [created] = await tx
          .insert(schema.codexResetRedemptionAttempts)
          .values({
            id: input.id,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            credentialId: input.credentialId,
            subjectId: input.subjectId,
            browserSessionHash: input.browserSessionHash,
            creditId: input.creditId,
            status: "processing",
            claimHolderId: input.claimHolderId,
            claimExpiresAt: sql`now() + (${claimTtlMs} * interval '1 millisecond')`,
            confirmationExpiresAt: input.confirmationExpiresAt,
          })
          .returning();
        if (!created) throw new Error("Codex redemption claim returned no row");
        return {
          kind: "claimed",
          attempt: mapCodexResetRedemptionAttempt(created),
        };
      }),
  );
}

export type CodexResetRedemptionSendNotReadyReason =
  | "not_found"
  | "identity_mismatch"
  | "claim_expired"
  | "confirmation_expired"
  | "credential_unavailable"
  | "already_completed";

export type FenceCodexResetRedemptionSendResult =
  | { kind: "ready"; attempt: CodexResetRedemptionAttempt }
  | {
      kind: "not_ready";
      reason: CodexResetRedemptionSendNotReadyReason;
    };

/**
 * Final DB-time irreversible-send fence, called only after preflight and token
 * resolution and immediately before every provider POST (including ambiguity
 * retries). The credential SHARE lock serializes against disconnect and
 * ownership-changing reconnect. The claim is extended beyond the bounded
 * consume operation in the same transaction that persists provider_started.
 */
export async function fenceCodexResetRedemptionSend(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    attemptId: string;
    claimHolderId: string;
    credentialId: string;
    subjectId: string;
    browserSessionHash: string;
    sendLeaseMs?: number;
  },
  authority: CodexResetRedemptionCredentialAuthority,
): Promise<FenceCodexResetRedemptionSendResult> {
  const sendLeaseMs = input.sendLeaseMs ?? 30_000;
  if (!Number.isFinite(sendLeaseMs) || sendLeaseMs <= 10_000) {
    throw new Error("Codex redemption send lease must exceed the bounded provider call");
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const credential = await authority(tx as unknown as Database, input);
        const [attempt] = await tx
          .select()
          .from(schema.codexResetRedemptionAttempts)
          .where(
            and(
              eq(schema.codexResetRedemptionAttempts.accountId, input.accountId),
              eq(schema.codexResetRedemptionAttempts.workspaceId, input.workspaceId),
              eq(schema.codexResetRedemptionAttempts.id, input.attemptId),
            ),
          )
          .for("update")
          .limit(1);
        if (!attempt) return { kind: "not_ready", reason: "not_found" } as const;
        if (
          attempt.credentialId !== input.credentialId ||
          attempt.subjectId !== input.subjectId ||
          attempt.browserSessionHash !== input.browserSessionHash ||
          attempt.claimHolderId !== input.claimHolderId
        ) {
          return { kind: "not_ready", reason: "identity_mismatch" } as const;
        }
        if (attempt.status === "completed") {
          return { kind: "not_ready", reason: "already_completed" } as const;
        }
        const [liveness] = await tx.execute<{
          claim_live: boolean;
          confirmation_live: boolean;
        }>(sql`
          select claim_expires_at > now() as claim_live,
                 confirmation_expires_at > now() as confirmation_live
          from codex_reset_redemption_attempts
          where workspace_id = ${input.workspaceId} and id = ${input.attemptId}
        `);
        let reason: CodexResetRedemptionSendNotReadyReason;
        if (!liveness?.claim_live) reason = "claim_expired";
        else if (!liveness.confirmation_live) reason = "confirmation_expired";
        else if (!credential || credential.status !== "active" || !credential.owned) {
          reason = "credential_unavailable";
        } else {
          const [ready] = await tx
            .update(schema.codexResetRedemptionAttempts)
            .set({
              status: "provider_started",
              providerStartedAt: sql`coalesce(${schema.codexResetRedemptionAttempts.providerStartedAt}, now())`,
              claimExpiresAt: sql`now() + (${sendLeaseMs} * interval '1 millisecond')`,
              lastFailureKind: null,
              updatedAt: sql`now()`,
            })
            .where(eq(schema.codexResetRedemptionAttempts.id, input.attemptId))
            .returning();
          if (!ready) throw new Error("Codex redemption send fence returned no row");
          return {
            kind: "ready",
            attempt: mapCodexResetRedemptionAttempt(ready),
          } as const;
        }

        // Before provider_started it is safe to remove the false logical
        // attempt. Once provider work may have begun, preserve the upstream key
        // and merely release this request's stale claim for owner recovery.
        if (attempt.status === "processing") {
          await tx
            .delete(schema.codexResetRedemptionAttempts)
            .where(eq(schema.codexResetRedemptionAttempts.id, input.attemptId));
        } else {
          await tx
            .update(schema.codexResetRedemptionAttempts)
            .set({
              claimHolderId: null,
              claimExpiresAt: null,
              lastFailureKind: `send_fence_${reason}`,
              updatedAt: sql`now()`,
            })
            .where(eq(schema.codexResetRedemptionAttempts.id, input.attemptId));
        }
        return { kind: "not_ready", reason } as const;
      }),
  );
}

/** Delete only definite pre-provider work still owned by this request. */
export async function abandonCodexResetRedemptionBeforeProvider(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    attemptId: string;
    claimHolderId: string;
  },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const deleted = await scopedDb
        .delete(schema.codexResetRedemptionAttempts)
        .where(
          and(
            eq(schema.codexResetRedemptionAttempts.workspaceId, input.workspaceId),
            eq(schema.codexResetRedemptionAttempts.id, input.attemptId),
            eq(schema.codexResetRedemptionAttempts.status, "processing"),
            eq(schema.codexResetRedemptionAttempts.claimHolderId, input.claimHolderId),
          ),
        )
        .returning({ id: schema.codexResetRedemptionAttempts.id });
      return deleted.length === 1;
    },
  );
}

/** Release a failed claim while preserving processing/provider_started truth. */
export async function releaseCodexResetRedemptionClaim(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    attemptId: string;
    claimHolderId: string;
    failureKind: string;
  },
): Promise<boolean> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .update(schema.codexResetRedemptionAttempts)
        .set({
          claimHolderId: null,
          claimExpiresAt: null,
          lastFailureKind: input.failureKind.slice(0, 100),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.codexResetRedemptionAttempts.workspaceId, input.workspaceId),
            eq(schema.codexResetRedemptionAttempts.id, input.attemptId),
            eq(schema.codexResetRedemptionAttempts.claimHolderId, input.claimHolderId),
            sql`${schema.codexResetRedemptionAttempts.status} <> 'completed'`,
          ),
        )
        .returning({ id: schema.codexResetRedemptionAttempts.id });
      return rows.length === 1;
    },
  );
}

/**
 * Section 6.3 reset-credit authority on the shared core (M3 PR 2c): the
 * database decides, inside the ledger transaction, whether the RLS subject is
 * an organization administrator or an administrator of the workspace that
 * manages this shared Codex connection, and share-locks the connection
 * against disconnect or credential replacement. Nothing without an enabled
 * Codex cutover.
 */
export const subscriptionCoreCodexResetAuthority: CodexResetRedemptionCredentialAuthority = async (
  tx,
  input,
) => {
  const [row] = await rawRows<{ status: string; authorized: boolean }>(
    tx,
    sql`select status, authorized from opengeni_private.subscription_codex_reset_authority(
      ${input.accountId}::uuid, ${input.workspaceId}::uuid, ${input.credentialId}::uuid,
      ${input.subjectId}
    )`,
  );
  return row ? { status: row.status, owned: row.authorized === true } : null;
};

/** The core ledger's cross-workspace credit fence (`subscription_codex_reset_credit_fence`). */
export const subscriptionCoreCodexResetCreditFence: CodexResetCreditFence = async (tx, input) => {
  const [row] = await rawRows<{ outcome: string }>(
    tx,
    sql`select outcome from opengeni_private.subscription_codex_reset_credit_fence(
      ${input.accountId}::uuid, ${input.workspaceId}::uuid, ${input.credentialId}::uuid,
      ${input.subjectId}, ${input.creditId}, ${input.attemptId}::uuid
    )`,
  );
  const outcome = row?.outcome;
  return outcome === "clear" || outcome === "refiled" || outcome === "held_elsewhere"
    ? outcome
    : "refused";
};

/**
 * Run the cross-workspace credit fence on its own (redemption prepare): a
 * person recovering their own attempt from another workspace gets it moved
 * here, so the ordinary adopt and claim continue on the same upstream key.
 */
export async function fenceSubscriptionCoreCodexResetCredit(
  db: Database,
  input: Parameters<CodexResetCreditFence>[1],
): Promise<Awaited<ReturnType<CodexResetCreditFence>>> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(
        async (tx) => await subscriptionCoreCodexResetCreditFence(tx as unknown as Database, input),
      ),
  );
}

/**
 * Persist the exact provider outcome of a core redemption with its audit
 * record. A credit that restores capacity (`reset` or `alreadyRedeemed`)
 * invalidates the connection's stored usage windows and exhaustion deadline
 * (`recordSubscriptionCoreRateLimitResetInTransaction`: they were read before
 * the reset), so a woken waiter places on the connection again instead of
 * re-waiting on a stale window's reset; only a quota observed with the
 * connection's current refresh generation is rewritten. It returns a core
 * wake for the caller to deliver after commit. The legacy credential columns
 * and outbox are never touched.
 */
export async function completeSubscriptionCoreCodexResetRedemption(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    attemptId: string;
    claimHolderId: string;
    outcome: CodexResetRedemptionOutcome;
  },
): Promise<{
  attempt: CodexResetRedemptionAttempt | null;
  wake: SubscriptionCoreCodexWake | null;
}> {
  if (!CODEX_RESET_REDEMPTION_OUTCOMES.includes(input.outcome)) {
    throw new Error("Unknown Codex redemption outcome");
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`codex-reset-attempt:${input.attemptId}`}, 0))`,
        );
        const [current] = await tx
          .select()
          .from(schema.codexResetRedemptionAttempts)
          .where(
            and(
              eq(schema.codexResetRedemptionAttempts.accountId, input.accountId),
              eq(schema.codexResetRedemptionAttempts.workspaceId, input.workspaceId),
              eq(schema.codexResetRedemptionAttempts.id, input.attemptId),
            ),
          )
          .for("update")
          .limit(1);
        if (!current) return { attempt: null, wake: null };
        if (current.status === "completed") {
          return { attempt: mapCodexResetRedemptionAttempt(current), wake: null };
        }
        if (
          current.status !== "provider_started" ||
          current.claimHolderId !== input.claimHolderId
        ) {
          return { attempt: null, wake: null };
        }
        const completedAt = new Date();
        const [completed] = await tx
          .update(schema.codexResetRedemptionAttempts)
          .set({
            status: "completed",
            outcome: input.outcome,
            completedAt,
            claimHolderId: null,
            claimExpiresAt: null,
            lastFailureKind: null,
            updatedAt: completedAt,
          })
          .where(
            and(
              eq(schema.codexResetRedemptionAttempts.accountId, input.accountId),
              eq(schema.codexResetRedemptionAttempts.workspaceId, input.workspaceId),
              eq(schema.codexResetRedemptionAttempts.id, input.attemptId),
            ),
          )
          .returning();
        if (!completed) throw new Error("Codex redemption completion returned no row");
        const restoresCapacity = input.outcome === "reset" || input.outcome === "alreadyRedeemed";
        if (restoresCapacity) {
          await recordSubscriptionCoreRateLimitResetInTransaction(tx as unknown as Database, {
            accountId: input.accountId,
            provider: "codex",
            connectionId: current.credentialId,
            resetAt: completedAt,
          });
        }
        await tx.insert(schema.auditEvents).values(
          withLosslessContentWriteVersion(
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              subjectId: current.subjectId,
              action: "codex.reset_credit.redemption.completed",
              targetType: "codex_reset_redemption_attempt",
              targetId: input.attemptId,
              metadata: { outcome: input.outcome },
            },
            "metadata",
            "metadataCodecVersion",
          ),
        );
        return {
          attempt: mapCodexResetRedemptionAttempt(completed),
          // A successful or already-applied reset can make waiters eligible
          // even when no exhaustion was stored.
          wake: restoresCapacity
            ? { accountId: input.accountId, reason: "codex_reset_credit_redeemed" }
            : null,
        };
      }),
  );
}

/**
 * The owner's durable ambiguous/completed core redemptions in this
 * workspace, limited to connections the same person may still redeem on
 * (the section 6.3 authority, read in the same transaction).
 */
export async function listSubscriptionCoreCodexResetRedemptionRecoveries(
  db: Database,
  input: { accountId: string; workspaceId: string; subjectId: string },
): Promise<CodexResetRedemptionRecovery[]> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .select()
        .from(schema.codexResetRedemptionAttempts)
        .where(
          and(
            eq(schema.codexResetRedemptionAttempts.workspaceId, input.workspaceId),
            eq(schema.codexResetRedemptionAttempts.subjectId, input.subjectId),
            inArray(schema.codexResetRedemptionAttempts.status, ["provider_started", "completed"]),
          ),
        )
        .orderBy(desc(schema.codexResetRedemptionAttempts.createdAt));
      const allowed = new Map<string, boolean>();
      for (const credentialId of new Set(rows.map((row) => row.credentialId))) {
        const authority = await subscriptionCoreCodexResetAuthority(scopedDb, {
          ...input,
          credentialId,
        });
        allowed.set(credentialId, authority?.owned === true);
      }
      return rows
        .filter((row) => allowed.get(row.credentialId) === true)
        .map((row) => ({
          attemptId: row.id,
          credentialId: row.credentialId,
          creditId: row.creditId,
          status: row.status as "provider_started" | "completed",
          outcome: row.outcome as CodexResetRedemptionOutcome | null,
          providerStartedAt: codexMetadataDate(row.providerStartedAt),
          completedAt: codexMetadataDate(row.completedAt),
          createdAt: codexMetadataDate(row.createdAt)!,
          updatedAt: codexMetadataDate(row.updatedAt)!,
        }));
    },
  );
}

/** Per-connection redemption authority for the caller, read outside the ledger. */
export async function readSubscriptionCoreCodexResetAuthority(
  db: Database,
  input: { accountId: string; workspaceId: string; credentialId: string; subjectId: string },
): Promise<{ status: string; owned: boolean } | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (tx) => await subscriptionCoreCodexResetAuthority(tx, input),
  );
}
