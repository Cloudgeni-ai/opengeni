import {
  boolean,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * A custom API's OAuth 2.0 authorization-code app, per workspace and API
 * provider domain (migration 2076). FORCE RLS in the workspace's context.
 * The client secret is stored encrypted and never returned; see
 * `custom-api-oauth-apps.ts`.
 */
export const customApiOauthApps = pgTable(
  "custom_api_oauth_apps",
  {
    // References managed_accounts and (workspace_id, account_id) workspaces
    // (cascade) in the migration.
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    providerDomain: text("provider_domain").notNull(),
    authorizationUrl: text("authorization_url").notNull(),
    tokenUrl: text("token_url").notNull(),
    clientId: text("client_id").notNull(),
    clientSecretEncrypted: text("client_secret_encrypted"),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method").notNull(),
    scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
    sendResourceParameter: boolean("send_resource_parameter").notNull().default(false),
    resource: text("resource"),
    version: integer("version").notNull().default(1),
    /** The app's identity across edits; new only when it is set up again after a removal. */
    generation: uuid("generation").notNull().defaultRandom(),
    createdBySubjectId: text("created_by_subject_id").notNull(),
    updatedBySubjectId: text("updated_by_subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** Set when an administrator removed the app; the row stays as a tombstone. */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => ({
    pk: primaryKey({
      name: "custom_api_oauth_apps_pkey",
      columns: [table.workspaceId, table.providerDomain],
    }),
  }),
);
