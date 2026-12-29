import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { managedAccounts } from "./accounts";
import { organizationUserResourceAuthorities } from "./resource-authority";
import { workspaces } from "./workspaces";

// Vaults (migration 0739). Every table is FORCE row-security with no runtime
// role privileges: the application reads and writes only through the
// SECURITY DEFINER routines in 0739 (see `./vaults.ts`). These definitions
// exist for typing and Drizzle introspection; the migration owns the exact
// constraints, partial indexes, composite foreign keys and policies.
export const vaults = pgTable(
  "vaults",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerKind: text("owner_kind").notNull(),
    authorityId: uuid("authority_id"),
    ownerOrganizationMembershipId: uuid("owner_organization_membership_id"),
    originWorkspaceId: uuid("origin_workspace_id"),
    rootSessionId: uuid("root_session_id"),
    name: text("name").notNull(),
    nameKey: text("name_key").generatedAlwaysAs(sql`vault_name_key(name)`),
    description: text("description"),
    source: text("source").notNull().default("opengeni"),
    mode: text("mode").notNull().default("read_write"),
    providerConnectionId: uuid("provider_connection_id"),
    providerVaultRef: text("provider_vault_ref"),
    providerContentVersion: text("provider_content_version"),
    syncStatus: text("sync_status").notNull().default("ok"),
    syncErrorCode: text("sync_error_code"),
    syncErrorMessage: text("sync_error_message"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    rateLimitedUntil: timestamp("rate_limited_until", { withTimezone: true }),
    allowedWorkspaceIds: uuid("allowed_workspace_ids").array(),
    allowPersonalWorkspaces: boolean("allow_personal_workspaces").notNull().default(true),
    isDefault: boolean("is_default").notNull().default(false),
    takesNewSecrets: boolean("takes_new_secrets").notNull().default(false),
    generation: bigint("generation", { mode: "number" }).notNull().default(1),
    createdBySubjectId: text("created_by_subject_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    idAccount: uniqueIndex("vaults_id_account_idx").on(table.id, table.accountId),
    accountOwner: index("vaults_account_owner_idx").on(table.accountId, table.ownerKind),
    workspace: index("vaults_workspace_idx").on(table.workspaceId),
    ownerKindValid: check(
      "vaults_owner_kind_check",
      sql`${table.ownerKind} in ('user', 'workspace', 'organization', 'task')`,
    ),
    authority: foreignKey({
      name: "vaults_authority_fk",
      columns: [table.authorityId, table.accountId, table.ownerOrganizationMembershipId],
      foreignColumns: [
        organizationUserResourceAuthorities.id,
        organizationUserResourceAuthorities.accountId,
        organizationUserResourceAuthorities.organizationMembershipId,
      ],
    }).onDelete("restrict"),
    // The origin-workspace (column-subset SET NULL), root-session and
    // provider-connection foreign keys are owned by migration 0739.
  }),
);

export const vaultItems = pgTable(
  "vault_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    vaultId: uuid("vault_id").notNull(),
    type: text("type").notNull(),
    name: text("name").notNull(),
    nameKey: text("name_key").generatedAlwaysAs(sql`vault_name_key(name)`),
    websites: text("websites")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    primaryFieldId: uuid("primary_field_id"),
    providerItemRef: text("provider_item_ref"),
    providerVersion: text("provider_version"),
    usernameHintEncrypted: text("username_hint_encrypted"),
    passkeySignCount: bigint("passkey_sign_count", { mode: "number" }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    generation: bigint("generation", { mode: "number" }).notNull().default(1),
    secureAnswerSessionId: uuid("secure_answer_session_id"),
    secureAnswerGeneration: bigint("secure_answer_generation", { mode: "number" }),
    createdBySubjectId: text("created_by_subject_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    vault: foreignKey({
      name: "vault_items_vault_fk",
      columns: [table.vaultId, table.accountId],
      foreignColumns: [vaults.id, vaults.accountId],
    }).onDelete("cascade"),
    activeName: uniqueIndex("vault_items_name_idx")
      .on(table.vaultId, table.nameKey)
      .where(sql`${table.archivedAt} is null`),
    vaultUpdated: index("vault_items_vault_updated_idx").on(table.vaultId, table.updatedAt),
    nameKey: index("vault_items_name_key_idx").on(table.nameKey),
  }),
);

export const vaultItemFields = pgTable(
  "vault_item_fields",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id").notNull(),
    itemId: uuid("item_id")
      .notNull()
      .references(() => vaultItems.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    nameKey: text("name_key").generatedAlwaysAs(sql`vault_name_key(name)`),
    kind: text("kind").notNull(),
    position: integer("position").notNull().default(0),
    // NULL for provider-backed fields.
    currentVersion: integer("current_version"),
    providerFieldRef: text("provider_field_ref"),
    fileName: text("file_name"),
    fileSize: integer("file_size"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    itemName: uniqueIndex("vault_item_fields_name_idx").on(table.itemId, table.nameKey),
  }),
);

export const vaultFieldVersions = pgTable(
  "vault_field_versions",
  {
    fieldId: uuid("field_id")
      .notNull()
      .references(() => vaultItemFields.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    accountId: uuid("account_id").notNull(),
    // v1/v2 envelope from environment-crypto.ts for every field kind. Never
    // returned by an API except through the audited reveal route.
    valueEncrypted: text("value_encrypted").notNull(),
    createdByKind: text("created_by_kind").notNull(),
    createdBySubjectId: text("created_by_subject_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.fieldId, table.version] }),
  }),
);

export const vaultItemNameAliases = pgTable(
  "vault_item_name_aliases",
  {
    vaultId: uuid("vault_id")
      .notNull()
      .references(() => vaults.id, { onDelete: "cascade" }),
    nameKey: text("name_key").notNull(),
    itemId: uuid("item_id")
      .notNull()
      .references(() => vaultItems.id, { onDelete: "cascade" }),
    accountId: uuid("account_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.vaultId, table.nameKey] }),
    item: index("vault_item_name_aliases_item_idx").on(table.itemId),
  }),
);

export const vaultNameAliases = pgTable(
  "vault_name_aliases",
  {
    accountId: uuid("account_id").notNull(),
    scopeKey: text("scope_key").notNull(),
    nameKey: text("name_key").notNull(),
    vaultId: uuid("vault_id")
      .notNull()
      .references(() => vaults.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.accountId, table.scopeKey, table.nameKey] }),
    vault: index("vault_name_aliases_vault_idx").on(table.vaultId),
  }),
);

export const vaultPasskeyLeases = pgTable(
  "vault_passkey_leases",
  {
    itemId: uuid("item_id")
      .primaryKey()
      .references(() => vaultItems.id, { onDelete: "cascade" }),
    accountId: uuid("account_id").notNull(),
    holder: text("holder").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => ({
    holder: index("vault_passkey_leases_holder_idx").on(table.holder),
  }),
);

// Migration 2060: the chat that created an item through a secret question or
// secret_save, while nothing else has moved, edited or used it. Only the vault
// routines read or write it; any outside write or use deletes the row.
export const vaultItemChatOrigins = pgTable(
  "vault_item_chat_origins",
  {
    itemId: uuid("item_id")
      .primaryKey()
      .references(() => vaultItems.id, { onDelete: "cascade" }),
    accountId: uuid("account_id").notNull(),
    vaultId: uuid("vault_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    createdVia: text("created_via").notNull(),
    itemGeneration: bigint("item_generation", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    // Migration 2061.
    account: index("vault_item_chat_origins_account_idx").on(table.accountId),
  }),
);
