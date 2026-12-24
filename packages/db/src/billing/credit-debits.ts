import {
  BYOK_PLATFORM_FEE_TYPE,
  type BillingBalance,
  type BillingOrigin,
  storedBillingOrigin,
} from "@opengeni/contracts";
import { type SQL, and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import {
  type CreditUsage,
  byokFeeFunding,
  getBillingBalance,
  planPostUseCreditAllocations,
  readBillingBalance,
  receiptCreatedAt,
} from "../credit-balances";
import {
  type CreditDebitAttribution,
  ambientBillingOrigin,
  creditDebitAttributionMetadata,
  currentCreditDebitAttribution,
  turnBillingFacts,
} from "../credit-debit-attribution";
import { type Database, withAccountRls, withRlsContext } from "../database";
import { chainedReceipt, feeDebtRepaid, paidCreditMark } from "../paid-credit";
import { beginPlanCreditSettlement } from "../subscription-plans";

const USAGE_ORIGIN_TURN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The funding origin a usage debit is charged under, frozen on its ledger row
 * (`usage_origin`): the caller's explicit origin; else the origin carried in
 * its attribution metadata; else the turn it names; else the origin a
 * trusted outer scope fixed; else app (today's behaviour, and legacy null).
 * API debits never count against the monthly plan allowance.
 */
/**
 * The origin a frozen billing record is charged under, resolved like the
 * debit itself (see resolveUsageOrigin), so admission and charge agree.
 */
export async function attributionBillingOrigin(
  scopedDb: Database,
  input: {
    accountId: string;
    workspaceId: string;
    attribution?: CreditDebitAttribution | null | undefined;
  },
): Promise<BillingOrigin> {
  const attribution = input.attribution;
  if (!attribution || attribution.kind === "unknown") return ambientBillingOrigin() ?? "app";
  return await resolveUsageOrigin(scopedDb, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    metadata: creditDebitAttributionMetadata(attribution),
  });
}

/** {@link attributionBillingOrigin} for a caller outside an account scope. */
export async function billingOriginForAttribution(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    attribution?: CreditDebitAttribution | null | undefined;
  },
): Promise<BillingOrigin> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => await attributionBillingOrigin(scopedDb, input),
  );
}

async function resolveUsageOrigin(
  scopedDb: Database,
  input: {
    accountId: string;
    workspaceId?: string | null;
    usageOrigin?: BillingOrigin | undefined;
    metadata?: Record<string, unknown> | undefined;
  },
): Promise<BillingOrigin> {
  if (input.usageOrigin) return input.usageOrigin;
  const metadataOrigin = input.metadata?.billingOrigin;
  if (metadataOrigin === "app" || metadataOrigin === "api") return metadataOrigin;
  const attribution = currentCreditDebitAttribution();
  const turnId =
    typeof input.metadata?.turnId === "string"
      ? input.metadata.turnId
      : attribution.kind === "turn" && !attribution.billingOrigin
        ? attribution.turnId
        : null;
  if (turnId && input.workspaceId && USAGE_ORIGIN_TURN_ID.test(turnId)) {
    const turn = await turnBillingFacts(scopedDb, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      turnId,
    });
    if (turn) return storedBillingOrigin(turn.billingOrigin);
  }
  return ambientBillingOrigin() ?? "app";
}

/**
 * Settle an already-consumed, Opengeni-funded resource for its full cost.
 * Admission happens before use; an in-flight operation can take the account
 * below zero. Future grants and purchased top-ups net against that balance.
 * Model responses settle here too: parallel or long calls are charged their
 * full price even when it exceeds what was left when they were admitted.
 * Never use this helper to admit a new operation or for externally paid use.
 */
export async function applyCreditDebitAfterUse(
  db: Database,
  input: {
    accountId: string;
    workspaceId?: string | null;
    type: string;
    amountMicros: number;
    sourceType: string;
    sourceId: string;
    idempotencyKey: string;
    metadata?: Record<string, unknown>;
    occurredAt?: Date;
    /**
     * What the charge paid for. Monthly plan credit pays first, then grants
     * covering the excess (oldest first), then other general credit.
     * Omitted: general credit only.
     */
    usage?: CreditUsage;
    /**
     * The promotion policy revision the operation was admitted under, so its
     * grants are allocated with the model coverage it was admitted with.
     * Omitted: the current policy.
     */
    creditPolicyRevision?: number | undefined;
    /** Funding origin; omitted resolves from the attribution (see resolveUsageOrigin). */
    usageOrigin?: BillingOrigin;
  },
): Promise<{
  balance: BillingBalance;
  debitedMicros: number;
  /**
   * The part of `debitedMicros` paid by promotional or plan credit grants;
   * the rest came from general credit. Zero on an idempotent replay.
   */
  grantDebitedMicros: number;
}> {
  if (!Number.isSafeInteger(input.amountMicros) || input.amountMicros <= 0) {
    throw new Error("post-use credit debit requires a positive, safe integer micro amount");
  }
  if (input.type === BYOK_PLATFORM_FEE_TYPE) {
    throw new Error("a bring-your-own-key fee settles with applyByokPlatformFeeDebit");
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId ?? null },
    async (scopedDb) => {
      // Serialize ALL post-use charges with plan expiry, including resources
      // that cannot allocate promotional grants.
      await scopedDb.execute(sql`select pg_advisory_xact_lock(hashtext(${input.accountId}))`);
      const settledAt = await beginPlanCreditSettlement(scopedDb, input.accountId);
      const usageOrigin = await resolveUsageOrigin(scopedDb, input);
      let allocations: { grantEntryId: string; amountMicros: number }[] = [];
      // App use: plan credit (the Free plan's scoped credit too) pays for
      // tools as well as models.
      if (usageOrigin === "app") {
        allocations = planPostUseCreditAllocations(
          await getBillingBalance(
            scopedDb,
            input.accountId,
            input.creditPolicyRevision,
            settledAt,
            true,
          ),
          input.amountMicros,
          input.usage,
        );
      }
      const insertedId = await insertPostUseDebit(scopedDb, input, usageOrigin, settledAt);
      if (insertedId && allocations.length) {
        await scopedDb.insert(schema.creditDebitAllocations).values(
          allocations.map((allocation) => ({
            ...allocation,
            accountId: input.accountId,
            debitEntryId: insertedId,
          })),
        );
      }
      return {
        balance: await getBillingBalance(scopedDb, input.accountId),
        debitedMicros: insertedId ? input.amountMicros : 0,
        grantDebitedMicros: insertedId
          ? allocations.reduce((sum, allocation) => sum + allocation.amountMicros, 0)
          : 0,
      };
    },
  );
}

/**
 * The same charge (organization, workspace, type and source) is already
 * recorded under this key with another amount. Nothing was written.
 */
export class CreditDebitAmountConflictError extends Error {
  override readonly name = "CreditDebitAmountConflictError";
  constructor(
    readonly debitType: string,
    readonly sourceId: string,
    readonly chargedMicros: number,
    readonly requestedMicros: number,
  ) {
    super("post-use credit debit idempotency key conflicts with a different charge");
  }
}

/**
 * Insert an already-consumed charge once. A replay of the same idempotency
 * key must be the same charge. Returns the new row's id, or null on replay.
 * A model response settled by an earlier release, which capped the debit at
 * the eligible balance (possibly a zero-cost receipt), recorded its full price
 * as `requestedAmountMicros`; replaying that same price is the same charge and
 * is never charged again.
 */
async function insertPostUseDebit(
  scopedDb: Database,
  input: {
    accountId: string;
    workspaceId?: string | null;
    type: string;
    amountMicros: number;
    sourceType: string;
    sourceId: string;
    idempotencyKey: string;
    metadata?: Record<string, unknown>;
    occurredAt?: Date;
  },
  usageOrigin: BillingOrigin,
  settledAt: string,
  createdAt: SQL = sql`${settledAt}::timestamptz`,
): Promise<string | null> {
  const inserted = await scopedDb
    .insert(schema.creditLedgerEntries)
    .values({
      accountId: input.accountId,
      workspaceId: input.workspaceId ?? null,
      type: input.type,
      amountMicros: -input.amountMicros,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      usageOrigin,
      idempotencyKey: input.idempotencyKey,
      metadata: input.metadata ?? {},
      occurredAt: input.occurredAt ?? new Date(),
      createdAt,
    })
    .onConflictDoNothing({ target: schema.creditLedgerEntries.idempotencyKey })
    .returning({ id: schema.creditLedgerEntries.id });
  if (inserted.length) return inserted[0]!.id;
  const [prior] = await scopedDb
    .select({
      accountId: schema.creditLedgerEntries.accountId,
      workspaceId: schema.creditLedgerEntries.workspaceId,
      type: schema.creditLedgerEntries.type,
      amountMicros: schema.creditLedgerEntries.amountMicros,
      sourceType: schema.creditLedgerEntries.sourceType,
      sourceId: schema.creditLedgerEntries.sourceId,
      requestedAmountMicros: sql<
        string | null
      >`${schema.creditLedgerEntries.metadata}->>'requestedAmountMicros'`,
    })
    .from(schema.creditLedgerEntries)
    .where(eq(schema.creditLedgerEntries.idempotencyKey, input.idempotencyKey));
  if (
    !prior ||
    prior.accountId !== input.accountId ||
    prior.workspaceId !== (input.workspaceId ?? null) ||
    prior.type !== input.type ||
    prior.sourceType !== input.sourceType ||
    prior.sourceId !== input.sourceId
  ) {
    throw new Error("post-use credit debit idempotency key conflicts with a different charge");
  }
  if (
    prior.amountMicros !== -input.amountMicros &&
    prior.requestedAmountMicros !== String(input.amountMicros)
  ) {
    throw new CreditDebitAmountConflictError(
      input.type,
      input.sourceId,
      -prior.amountMicros,
      input.amountMicros,
    );
  }
  return null;
}

/**
 * Settle one bring-your-own-key platform fee (`byok_platform_fee`), payable
 * only from paid credit: an active paid plan's credit first (app use), then
 * paid credits; the rest is fee debt the next top-up repays. Its row records
 * the split (`planPaidMicros`, `creditPaidMicros`, `unfundedMicros`) and a
 * paid-credit mark (paid-credit.ts). One balance read under the account lock.
 */
export async function applyByokPlatformFeeDebit(
  db: Database,
  input: {
    accountId: string;
    workspaceId?: string | null;
    amountMicros: number;
    sourceType: string;
    sourceId: string;
    idempotencyKey: string;
    metadata?: Record<string, unknown>;
    occurredAt?: Date;
    /** Funding origin; omitted resolves from the attribution (see resolveUsageOrigin). */
    usageOrigin?: BillingOrigin;
  },
): Promise<{
  debitedMicros: number;
  planPaidMicros: number;
  creditPaidMicros: number;
  unfundedMicros: number;
}> {
  if (!Number.isSafeInteger(input.amountMicros) || input.amountMicros <= 0) {
    throw new Error("post-use credit debit requires a positive, safe integer micro amount");
  }
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId ?? null },
    async (scopedDb) => {
      await scopedDb.execute(sql`select pg_advisory_xact_lock(hashtext(${input.accountId}))`);
      const settledAt = await beginPlanCreditSettlement(scopedDb, input.accountId);
      const usageOrigin = await resolveUsageOrigin(scopedDb, input);
      const { balance, paid } = await readBillingBalance(
        scopedDb,
        input.accountId,
        undefined,
        settledAt,
        true,
      );
      const funding = byokFeeFunding(balance, paid, input.amountMicros, usageOrigin);
      const insertedId = await insertPostUseDebit(
        scopedDb,
        {
          ...input,
          type: BYOK_PLATFORM_FEE_TYPE,
          metadata: {
            ...input.metadata,
            ...chainedReceipt(
              paid,
              { type: BYOK_PLATFORM_FEE_TYPE, amountMicros: input.amountMicros },
              { ...funding, ...paidCreditMark(paid), ...feeDebtRepaid(paid) },
            ),
          },
        },
        usageOrigin,
        settledAt,
        receiptCreatedAt(settledAt, paid),
      );
      return insertedId
        ? { debitedMicros: input.amountMicros, ...funding }
        : { debitedMicros: 0, planPaidMicros: 0, creditPaidMicros: 0, unfundedMicros: 0 };
    },
  );
}

export async function hasCreditLedgerEntry(
  db: Database,
  accountId: string,
  idempotencyKey: string,
): Promise<boolean> {
  return await withAccountRls(db, accountId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ id: schema.creditLedgerEntries.id })
      .from(schema.creditLedgerEntries)
      .where(
        and(
          eq(schema.creditLedgerEntries.accountId, accountId),
          eq(schema.creditLedgerEntries.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);
    return Boolean(row);
  });
}

export async function getCreditLedgerEntry(
  db: Database,
  accountId: string,
  idempotencyKey: string,
): Promise<{
  amountMicros: number;
  sourceType: string | null;
  metadata: Record<string, unknown>;
} | null> {
  return await withAccountRls(db, accountId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({
        amountMicros: schema.creditLedgerEntries.amountMicros,
        sourceType: schema.creditLedgerEntries.sourceType,
        metadata: schema.creditLedgerEntries.metadata,
      })
      .from(schema.creditLedgerEntries)
      .where(
        and(
          eq(schema.creditLedgerEntries.accountId, accountId),
          eq(schema.creditLedgerEntries.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);
    return row ?? null;
  });
}
