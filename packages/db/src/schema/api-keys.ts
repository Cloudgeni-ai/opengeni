import { sql } from "drizzle-orm";
import {
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { managedAccounts } from "./accounts";
import { workspaces } from "./workspaces";

export type OrganizationServiceAccountRole = "admin" | "member";

/** An organization identity with no person behind it; it holds organization API keys. */
export const organizationServiceAccounts = pgTable(
  "organization_service_accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    role: text("role").$type<OrganizationServiceAccountRole>().notNull().default("admin"),
    createdBySubjectId: text("created_by_subject_id"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    accountIdentity: uniqueIndex("organization_service_accounts_id_account_idx").on(
      table.id,
      table.accountId,
    ),
    account: index("organization_service_accounts_account_idx")
      .on(table.accountId, table.createdAt)
      .where(sql`${table.deletedAt} is null`),
    roleValid: check(
      "organization_service_accounts_role_check",
      sql`${table.role} in ('admin', 'member')`,
    ),
    nameValid: check(
      "organization_service_accounts_name_check",
      sql`length(btrim(${table.name})) between 1 and 200`,
    ),
    descriptionValid: check(
      "organization_service_accounts_description_check",
      sql`${table.description} is null or length(${table.description}) between 1 and 500`,
    ),
    creatorValid: check(
      "organization_service_accounts_creator_check",
      sql`${table.createdBySubjectId} is null or length(btrim(${table.createdBySubjectId})) between 1 and 1024`,
    ),
  }),
);

export type ApiKeyCredentialKind = "workspace" | "organization" | "legacy_account" | "personal";

export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, {
      onDelete: "cascade",
    }),
    name: text("name").notNull(),
    description: text("description"),
    credentialKind: text("credential_kind").$type<ApiKeyCredentialKind>().notNull(),
    workspaceScope: text("workspace_scope").$type<"all" | "selected">().notNull().default("all"),
    permissionMode: text("permission_mode")
      .$type<"legacy" | "explicit">()
      .notNull()
      .default("legacy"),
    prefix: text("prefix").notNull(),
    keyHash: text("key_hash").notNull(),
    permissions: jsonb("permissions").$type<string[]>().notNull().default([]),
    /** Organization keys: the service account that holds the key. */
    serviceAccountId: uuid("service_account_id"),
    /** Personal keys: the person the key acts as, with their live access. */
    ownerSubjectId: text("owner_subject_id"),
    /** Personal keys: the most the key may do; `permissions` stays empty. */
    ownerPermissions: jsonb("owner_permissions").$type<string[]>(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    prefix: index("api_keys_prefix_idx").on(table.prefix),
    hash: uniqueIndex("api_keys_key_hash_idx").on(table.keyHash),
    account: index("api_keys_account_idx").on(table.accountId),
    workspace: index("api_keys_workspace_idx").on(table.workspaceId),
    accountIdentity: uniqueIndex("api_keys_id_account_idx").on(table.id, table.accountId),
    serviceAccountIndex: index("api_keys_service_account_idx")
      .on(table.serviceAccountId)
      .where(sql`${table.serviceAccountId} is not null`),
    serviceAccount: foreignKey({
      name: "api_keys_service_account_fk",
      columns: [table.serviceAccountId, table.accountId],
      foreignColumns: [organizationServiceAccounts.id, organizationServiceAccounts.accountId],
    }).onDelete("restrict"),
    serviceAccountKind: check(
      "api_keys_service_account_kind_check",
      sql`${table.serviceAccountId} is null or ${table.credentialKind} = 'organization'`,
    ),
    accessPolicyValid: check(
      "api_keys_access_policy_check",
      sql`${table.workspaceScope} in ('all', 'selected')
        and ${table.permissionMode} in ('legacy', 'explicit')
        and (${table.workspaceScope} = 'all' or (${table.credentialKind} in ('organization', 'personal') and ${table.permissionMode} = 'explicit'))
        and (${table.permissionMode} = 'legacy' or ${table.credentialKind} in ('organization', 'personal'))`,
    ),
    personalOwner: check(
      "api_keys_personal_owner_check",
      sql`(${table.credentialKind} = 'personal') = (${table.ownerSubjectId} is not null)
        and (${table.credentialKind} = 'personal') = (${table.ownerPermissions} is not null)
        and (${table.credentialKind} <> 'personal' or (
          ${table.ownerSubjectId} ~ '^user:[^[:space:][:cntrl:]]+$'
          and length(${table.ownerSubjectId}) <= 1024
          and jsonb_typeof(${table.ownerPermissions}) = 'array'
          and ${table.permissions} = '[]'::jsonb
          and ${table.permissionMode} = 'explicit'
          and ${table.serviceAccountId} is null
        ))`,
    ),
    personalOwnerIndex: index("api_keys_personal_owner_idx")
      .on(table.accountId, table.ownerSubjectId, table.createdAt.desc())
      .where(sql`${table.credentialKind} = 'personal'`),
    descriptionValid: check(
      "api_keys_description_check",
      sql`${table.description} is null or length(${table.description}) between 1 and 500`,
    ),
    credentialKindValid: check(
      "api_keys_credential_kind_check",
      sql`(
        ${table.workspaceId} is not null
        and ${table.credentialKind} = 'workspace'
      ) or (
        ${table.workspaceId} is null
        and ${table.credentialKind} = 'organization'
      ) or (
        ${table.workspaceId} is null
        and ${table.credentialKind} = 'legacy_account'
        and ${table.revokedAt} is not null
      ) or (
        ${table.workspaceId} is null
        and ${table.credentialKind} = 'personal'
      )`,
    ),
  }),
);

export const organizationApiKeyWorkspaces = pgTable(
  "organization_api_key_workspaces",
  {
    apiKeyId: uuid("api_key_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    accountId: uuid("account_id").notNull(),
  },
  (table) => ({
    keyWorkspace: primaryKey({ columns: [table.apiKeyId, table.workspaceId] }),
    workspace: index("organization_api_key_workspaces_workspace_idx").on(
      table.workspaceId,
      table.accountId,
    ),
    keyAccount: foreignKey({
      name: "organization_api_key_workspaces_key_account_fk",
      columns: [table.apiKeyId, table.accountId],
      foreignColumns: [apiKeys.id, apiKeys.accountId],
    }).onDelete("cascade"),
    workspaceAccount: foreignKey({
      name: "organization_api_key_workspaces_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
  }),
);
