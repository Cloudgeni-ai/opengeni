import { integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";

import type { ConnectedModelAzureDeployment, ConnectedModelListPricing } from "./schema";

/**
 * An organization's list price for a model the deployment configures but
 * leaves unpriced (migration 2078). FORCE RLS with the organization model
 * provider visibility. See `organization-deployment-model-list-prices.ts`.
 */
export const organizationDeploymentModelListPrices = pgTable(
  "organization_deployment_model_list_prices",
  {
    // References managed_accounts (cascade) in the migration.
    accountId: uuid("account_id").notNull(),
    /** The deployment's product model id, such as an Azure deployment name. */
    modelId: text("model_id").notNull(),
    /** The catalogue model whose list rate prices it; null with `listPricing` or no price. */
    priceBasisModelId: text("price_basis_model_id"),
    /** With `priceBasisModelId` on an Azure OpenAI route: how it is deployed. */
    priceBasisAzureDeployment: text(
      "price_basis_azure_deployment",
    ).$type<ConnectedModelAzureDeployment>(),
    /** The administrator's own list rate, in USD micros per 1M tokens. */
    listPricing: jsonb("list_pricing").$type<ConnectedModelListPricing>(),
    version: integer("version").notNull().default(1),
    updatedBySubjectId: text("updated_by_subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({
      name: "organization_deployment_model_list_prices_pkey",
      columns: [table.accountId, table.modelId],
    }),
  }),
);
