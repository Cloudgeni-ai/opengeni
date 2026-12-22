import { eq } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withAccountRls } from "../database";

export async function upsertBillingCustomer(
  db: Database,
  input: {
    accountId: string;
    provider?: string;
    providerCustomerId: string;
    email?: string | null;
  },
): Promise<void> {
  await withAccountRls(db, input.accountId, async (scopedDb) => {
    await scopedDb
      .insert(schema.billingCustomers)
      .values({
        accountId: input.accountId,
        provider: input.provider ?? "stripe",
        providerCustomerId: input.providerCustomerId,
        email: input.email ?? null,
      })
      .onConflictDoUpdate({
        target: [schema.billingCustomers.accountId, schema.billingCustomers.provider],
        set: {
          providerCustomerId: input.providerCustomerId,
          email: input.email ?? null,
          updatedAt: new Date(),
        },
      });
  });
}

export async function recordStripeWebhookEvent(
  db: Database,
  input: {
    id: string;
    type: string;
    livemode: boolean;
    payload: unknown;
  },
): Promise<boolean> {
  const [row] = await db
    .insert(schema.stripeWebhookEvents)
    .values({
      id: input.id,
      type: input.type,
      livemode: String(input.livemode),
      payload: input.payload,
    })
    .onConflictDoNothing({ target: schema.stripeWebhookEvents.id })
    .returning({ id: schema.stripeWebhookEvents.id });
  return Boolean(row);
}

export async function isStripeWebhookProcessed(db: Database, id: string): Promise<boolean> {
  const [row] = await db
    .select({ processedAt: schema.stripeWebhookEvents.processedAt })
    .from(schema.stripeWebhookEvents)
    .where(eq(schema.stripeWebhookEvents.id, id))
    .limit(1);
  return Boolean(row?.processedAt);
}

export async function markStripeWebhookProcessed(db: Database, id: string): Promise<void> {
  await db
    .update(schema.stripeWebhookEvents)
    .set({ processedAt: new Date() })
    .where(eq(schema.stripeWebhookEvents.id, id));
}
