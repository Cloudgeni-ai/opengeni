import { sql } from "drizzle-orm";
import { getBillingBalance } from "../credit-balances";
import { type Database, rawRows } from "../database";

/**
 * Whether the organization holds a positive Opengeni credit balance, whatever
 * its source: a purchase, an operator grant, a test credit, or the one-time
 * verified-signup trial grant. It turns false again once usage brings the
 * balance to zero or below. Read-only; it never gates credit admission.
 */
export async function organizationHoldsCredits(db: Database, accountId: string): Promise<boolean> {
  return (await getBillingBalance(db, accountId)).balanceMicros > 0;
}

export type CreditBalanceByAccount = {
  accountId: string;
  balanceMicros: number;
};

export async function listCreditBalancesByAccount(db: Database): Promise<CreditBalanceByAccount[]> {
  const rows = await rawRows<{
    account_id: string;
    balance_micros: number | string;
  }>(
    db,
    sql`
    select account_id, balance_micros
    from opengeni_private.credit_balance_by_account()
  `,
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    balanceMicros: Number(row.balance_micros),
  }));
}
