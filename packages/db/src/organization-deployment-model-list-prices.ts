import { and, eq, sql } from "drizzle-orm";

import { type Database, withRlsContext } from "./database";
import {
  connectedModelListPriceColumns,
  OrganizationModelProviderConflictError,
  sameListPricing,
  withOrganizationProviderAdministrator,
  type ConnectedModelListPrice,
} from "./organization-model-providers";
import * as schema from "./schema";

// What an organization's usage of a model the deployment itself configures
// costs, when the deployment leaves it unpriced (migration 2054). The same
// price shape as the organization's own connected models: a base catalogue
// model (with an Azure deployment type) or the administrator's own rate. It
// prices usage estimates only and never becomes debit authority; which
// models it may price, and that a deployment price always wins, is decided
// by the configuration's list-price resolver.

/** One deployment model's stored price, and the version a change must name. */
export type OrganizationDeploymentModelListPrice = {
  modelId: string;
  price: ConnectedModelListPrice;
  /** 0 when the organization never priced the model. */
  version: number;
  updatedAt: Date | null;
};

type Row = typeof schema.organizationDeploymentModelListPrices.$inferSelect;

function rowPrice(row: Row): ConnectedModelListPrice {
  if (row.listPricing) return { basis: "custom", pricing: row.listPricing };
  if (row.priceBasisModelId)
    return {
      basis: "model",
      modelId: row.priceBasisModelId,
      ...(row.priceBasisAzureDeployment ? { azureDeployment: row.priceBasisAzureDeployment } : {}),
    };
  return null;
}

function mapRow(row: Row): OrganizationDeploymentModelListPrice {
  return {
    modelId: row.modelId,
    price: rowPrice(row),
    version: row.version,
    updatedAt: row.updatedAt,
  };
}

async function listInScope(
  scopedDb: Database,
  organizationId: string,
): Promise<OrganizationDeploymentModelListPrice[]> {
  const table = schema.organizationDeploymentModelListPrices;
  const rows = await scopedDb
    .select()
    .from(table)
    .where(eq(table.accountId, organizationId))
    .orderBy(table.modelId);
  return rows.map(mapRow);
}

/**
 * The organization's priced deployment models, by model id, for execution:
 * read in the workspace's own scope, like the organization's models.
 * Cleared prices are left out.
 */
export async function listOrganizationDeploymentModelListPricesInScope(
  scopedDb: Database,
  input: { accountId: string },
): Promise<Record<string, NonNullable<ConnectedModelListPrice>>> {
  const prices: Record<string, NonNullable<ConnectedModelListPrice>> = {};
  for (const row of await listInScope(scopedDb, input.accountId))
    if (row.price) prices[row.modelId] = row.price;
  return prices;
}

/** {@link listOrganizationDeploymentModelListPricesInScope} in its own transaction. */
export async function listOrganizationDeploymentModelListPricesForWorkspace(
  db: Database,
  input: { accountId: string; workspaceId: string },
): Promise<Record<string, NonNullable<ConnectedModelListPrice>>> {
  return await withRlsContext(db, input, async (scopedDb) =>
    listOrganizationDeploymentModelListPricesInScope(scopedDb, input),
  );
}

/** Every stored price, cleared ones included, for an organization owner or admin. */
export async function listOrganizationDeploymentModelListPrices(
  db: Database,
  input: { organizationId: string; actorSubjectId: string },
): Promise<OrganizationDeploymentModelListPrice[]> {
  return await withOrganizationProviderAdministrator(db, input, async (scopedDb) =>
    listInScope(scopedDb, input.organizationId),
  );
}

/**
 * Set or clear (null) one deployment model's price, as an organization owner
 * or admin. `expectedVersion` is the version last read (0 when the model had
 * no row); repeating the same change with the version it was made from
 * returns the saved row instead of a conflict.
 */
export async function setOrganizationDeploymentModelListPrice(
  db: Database,
  input: {
    organizationId: string;
    actorSubjectId: string;
    modelId: string;
    expectedVersion: number;
    price: ConnectedModelListPrice;
  },
): Promise<OrganizationDeploymentModelListPrice> {
  const table = schema.organizationDeploymentModelListPrices;
  return await withOrganizationProviderAdministrator(db, input, async (scopedDb) => {
    await scopedDb.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`organization-deployment-model-list-price:${input.organizationId}:${input.modelId}`}, 0))`,
    );
    const columns = connectedModelListPriceColumns(input.price);
    const [current] = await scopedDb
      .select()
      .from(table)
      .where(and(eq(table.accountId, input.organizationId), eq(table.modelId, input.modelId)))
      .limit(1);
    if (!current) {
      if (input.expectedVersion !== 0) throw new OrganizationModelProviderConflictError();
      // Clearing a price never set changes nothing.
      if (input.price === null)
        return { modelId: input.modelId, price: null, version: 0, updatedAt: null };
      const [row] = await scopedDb
        .insert(table)
        .values({
          accountId: input.organizationId,
          modelId: input.modelId,
          ...columns,
          version: 1,
          updatedBySubjectId: input.actorSubjectId,
        })
        .returning();
      return mapRow(row!);
    }
    const unchanged =
      current.priceBasisModelId === columns.priceBasisModelId &&
      (current.priceBasisModelId ? current.priceBasisAzureDeployment : null) ===
        columns.priceBasisAzureDeployment &&
      sameListPricing(current.listPricing, columns.listPricing);
    if (current.version === input.expectedVersion + 1 && unchanged) return mapRow(current);
    if (current.version !== input.expectedVersion)
      throw new OrganizationModelProviderConflictError();
    const [row] = await scopedDb
      .update(table)
      .set({
        ...columns,
        version: current.version + 1,
        updatedBySubjectId: input.actorSubjectId,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(table.accountId, input.organizationId),
          eq(table.modelId, input.modelId),
          eq(table.version, current.version),
        ),
      )
      .returning();
    if (!row) throw new OrganizationModelProviderConflictError();
    return mapRow(row);
  });
}
