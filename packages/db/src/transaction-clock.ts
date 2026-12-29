import { sql } from "drizzle-orm";
import { type Database, rawRows } from "./database";

/**
 * The database clock of the current transaction. Wait deadlines are compared
 * against this rather than a worker clock because the wake-outbox dispatcher
 * also claims rows on PostgreSQL now().
 */
export async function transactionNow(tx: Database): Promise<Date> {
  const rows = await rawRows<{ now: string | Date }>(tx, sql`select now() as now`);
  const value = rows[0]?.now;
  if (value === undefined) throw new Error("Failed to read the transaction clock");
  return value instanceof Date ? value : new Date(value);
}
