import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { managedAccounts } from "./accounts";
import { bytea } from "./columns";
import { connections } from "./connections";
import { workspaces } from "./workspaces";

/**
 * Monotonic authority head for one personal GitHub connection's selected
 * repository set. The head is separate from the selected rows so replacing
 * the set with an empty array still advances durable authority.
 */
export const personalGitHubRepositorySelectionHeads = pgTable(
  "personal_github_repository_selection_heads",
  {
    connectionId: uuid("connection_id")
      .primaryKey()
      .references(() => connections.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    originWorkspaceId: uuid("origin_workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerSubjectId: text("owner_subject_id").notNull(),
    providerPrincipalId: text("provider_principal_id").notNull(),
    credentialBindingId: uuid("credential_binding_id").notNull(),
    connectionAuthorityGeneration: bigint("connection_authority_generation", {
      mode: "number",
    }).notNull(),
    generation: bigint("generation", { mode: "number" }).notNull().default(1),
    /** "All my repositories": null, or the access every repository the person can reach gets. */
    allRepositoriesAccess: text("all_repositories_access"),
    allRepositoriesGeneration: bigint("all_repositories_generation", { mode: "number" }),
    updatedBySubjectId: text("updated_by_subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tenantConnection: uniqueIndex("personal_github_repository_selection_heads_tenant_uq").on(
      table.accountId,
      table.originWorkspaceId,
      table.ownerSubjectId,
      table.connectionId,
    ),
    owner: index("personal_github_repository_selection_heads_owner_idx").on(
      table.accountId,
      table.ownerSubjectId,
      table.connectionId,
    ),
    generationValid: check(
      "personal_github_repository_selection_heads_generation_chk",
      sql`${table.connectionAuthorityGeneration} > 0 and ${table.generation} > 0`,
    ),
    allAccessValid: check(
      "personal_github_repository_selection_heads_all_access_chk",
      sql`${table.allRepositoriesAccess} is null or ${table.allRepositoriesAccess} in ('read', 'write')`,
    ),
  }),
);

/** Only explicitly selected repositories are persisted; discovery stays live. */
export const personalGitHubRepositorySelections = pgTable(
  "personal_github_repository_selections",
  {
    connectionId: uuid("connection_id").notNull(),
    repositoryId: bigint("repository_id", { mode: "bigint" }).notNull(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    originWorkspaceId: uuid("origin_workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerSubjectId: text("owner_subject_id").notNull(),
    canonicalFullName: text("canonical_full_name").notNull(),
    canonicalHttpsUri: text("canonical_https_uri").notNull(),
    defaultBranch: text("default_branch").notNull(),
    visibility: text("visibility").notNull(),
    private: boolean("private").notNull(),
    archived: boolean("archived").notNull(),
    disabled: boolean("disabled").notNull(),
    permissions: jsonb("permissions").$type<Record<string, boolean>>().notNull(),
    selectedAccess: text("selected_access").notNull(),
    selectionGeneration: bigint("selection_generation", {
      mode: "number",
    }).notNull(),
    selectedBySubjectId: text("selected_by_subject_id").notNull(),
    selectedAt: timestamp("selected_at", { withTimezone: true }).notNull().defaultNow(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    identity: primaryKey({ columns: [table.connectionId, table.repositoryId] }),
    head: foreignKey({
      name: "personal_github_repository_selections_head_fk",
      columns: [table.accountId, table.originWorkspaceId, table.ownerSubjectId, table.connectionId],
      foreignColumns: [
        personalGitHubRepositorySelectionHeads.accountId,
        personalGitHubRepositorySelectionHeads.originWorkspaceId,
        personalGitHubRepositorySelectionHeads.ownerSubjectId,
        personalGitHubRepositorySelectionHeads.connectionId,
      ],
    }).onDelete("cascade"),
    tenant: index("personal_github_repository_selections_tenant_idx").on(
      table.accountId,
      table.originWorkspaceId,
      table.connectionId,
    ),
    shapeValid: check(
      "personal_github_repository_selections_shape_chk",
      sql`${table.repositoryId} > 0
        and ${table.selectionGeneration} > 0
        and ${table.selectedAccess} in ('read', 'write')
        and ${table.visibility} in ('public', 'private', 'internal')
        and ${table.private} = (${table.visibility} = 'private')
        and jsonb_typeof(${table.permissions}) = 'object'
        and ${table.permissions} ?& array['pull','push','admin','maintain','triage']
        and ${table.permissions} - array['pull','push','admin','maintain','triage']::text[] = '{}'::jsonb
        and jsonb_typeof(${table.permissions}->'pull') = 'boolean'
        and jsonb_typeof(${table.permissions}->'push') = 'boolean'
        and jsonb_typeof(${table.permissions}->'admin') = 'boolean'
        and jsonb_typeof(${table.permissions}->'maintain') = 'boolean'
        and jsonb_typeof(${table.permissions}->'triage') = 'boolean'
        and (${table.permissions}->'pull' = 'true'::jsonb
          or ${table.permissions}->'push' = 'true'::jsonb
          or ${table.permissions}->'admin' = 'true'::jsonb
          or ${table.permissions}->'maintain' = 'true'::jsonb
          or ${table.permissions}->'triage' = 'true'::jsonb)
        and (${table.selectedAccess} <> 'write' or (
          not ${table.archived} and not ${table.disabled}
          and (${table.permissions}->'push' = 'true'::jsonb
            or ${table.permissions}->'admin' = 'true'::jsonb
            or ${table.permissions}->'maintain' = 'true'::jsonb)
        ))
        and octet_length(${table.ownerSubjectId}) between 1 and 512
        and ${table.canonicalFullName} ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,38}/[A-Za-z0-9_.-]{1,100}$'
        and octet_length(${table.canonicalFullName}) between 3 and 140
        and octet_length(${table.defaultBranch}) between 1 and 255`,
    ),
  }),
);

/** Bounded idempotency receipt for an owner-issued full selection replacement. */
export const personalGitHubRepositorySelectionOperations = pgTable(
  "personal_github_repository_selection_operations",
  {
    connectionId: uuid("connection_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    accountId: uuid("account_id").notNull(),
    originWorkspaceId: uuid("origin_workspace_id").notNull(),
    ownerSubjectId: text("owner_subject_id").notNull(),
    requestDigest: bytea("request_digest").notNull(),
    resultingGeneration: bigint("resulting_generation", {
      mode: "number",
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    identity: primaryKey({
      columns: [table.connectionId, table.idempotencyKey],
    }),
    head: foreignKey({
      name: "personal_github_repository_selection_operations_head_fk",
      columns: [table.accountId, table.originWorkspaceId, table.ownerSubjectId, table.connectionId],
      foreignColumns: [
        personalGitHubRepositorySelectionHeads.accountId,
        personalGitHubRepositorySelectionHeads.originWorkspaceId,
        personalGitHubRepositorySelectionHeads.ownerSubjectId,
        personalGitHubRepositorySelectionHeads.connectionId,
      ],
    }).onDelete("cascade"),
    shapeValid: check(
      "personal_github_repository_selection_operations_shape_chk",
      sql`${table.resultingGeneration} > 0
        and octet_length(${table.idempotencyKey}) between 1 and 200
        and octet_length(${table.ownerSubjectId}) between 1 and 512
        and octet_length(${table.requestDigest}) = 32`,
    ),
  }),
);

export const githubInstallations = pgTable(
  "github_installations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    installationId: integer("installation_id").notNull(),
    githubAccountId: bigint("github_account_id", { mode: "number" }),
    accountLogin: text("account_login"),
    accountType: text("account_type"),
    repositoryScope: text("repository_scope").notNull().default("all"),
    linkedBySubjectId: text("linked_by_subject_id"),
    githubActorId: bigint("github_actor_id", { mode: "number" }),
    githubActorLogin: text("github_actor_login"),
    authorityKind: text("authority_kind"),
    authorityCheckedAt: timestamp("authority_checked_at", {
      withTimezone: true,
    }),
    authorityExpiresAt: timestamp("authority_expires_at", {
      withTimezone: true,
    }),
    authorityNonce: text("authority_nonce"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceInstallation: uniqueIndex("github_installations_workspace_installation_idx").on(
      table.workspaceId,
      table.installationId,
    ),
    installation: index("github_installations_installation_idx").on(table.installationId),
    workspace: index("github_installations_workspace_idx").on(table.workspaceId),
    repositoryScopeCheck: check(
      "github_installations_repository_scope_check",
      sql`${table.repositoryScope} in ('all', 'selected')`,
    ),
    authorityKindCheck: check(
      "github_installations_authority_kind_check",
      sql`
        (
          ${table.githubAccountId} is null
          and ${table.githubActorId} is null
          and ${table.githubActorLogin} is null
          and ${table.authorityKind} is null
          and ${table.authorityCheckedAt} is null
          and ${table.authorityExpiresAt} is null
          and ${table.authorityNonce} is null
        )
        or (
          ${table.githubAccountId} is not null
          and ${table.githubAccountId} > 0
          and ${table.githubActorId} is not null
          and ${table.githubActorId} > 0
          and ${table.githubActorLogin} is not null
          and length(${table.githubActorLogin}) > 0
          and ${table.accountLogin} is not null
          and length(${table.accountLogin}) > 0
          and ${table.accountType} is not null
          and ${table.linkedBySubjectId} is not null
          and length(${table.linkedBySubjectId}) > 0
          and ${table.authorityKind} is not null
          and ${table.authorityCheckedAt} is not null
          and ${table.authorityExpiresAt} is not null
          and ${table.authorityCheckedAt} < ${table.authorityExpiresAt}
          and ${table.authorityExpiresAt} <= ${table.authorityCheckedAt} + interval '10 minutes'
          and ${table.authorityNonce} is not null
          and length(${table.authorityNonce}) > 0
          and ${table.repositoryScope} = 'selected'
          and (
            (
              ${table.authorityKind} = 'personal_owner'
              and ${table.accountType} = 'User'
              and ${table.githubActorId} = ${table.githubAccountId}
            )
            or (
              ${table.authorityKind} = 'organization_owner'
              and ${table.accountType} = 'Organization'
            )
          )
        )
      `,
    ),
    authorityNonce: uniqueIndex("github_installations_authority_nonce_uq")
      .on(table.authorityNonce)
      .where(sql`${table.authorityNonce} is not null`),
  }),
);

export const githubInstallationRepositories = pgTable(
  "github_installation_repositories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    installationId: integer("installation_id").notNull(),
    repositoryId: bigint("repository_id", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    installationRepository: uniqueIndex("github_install_repo_workspace_installation_repo_idx").on(
      table.workspaceId,
      table.installationId,
      table.repositoryId,
    ),
    workspaceInstallation: index("github_install_repo_workspace_installation_idx").on(
      table.workspaceId,
      table.installationId,
    ),
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
      name: "github_installation_repositories_workspace_account_fk",
    }).onDelete("cascade"),
    installationBinding: foreignKey({
      columns: [table.workspaceId, table.installationId],
      foreignColumns: [githubInstallations.workspaceId, githubInstallations.installationId],
      name: "github_installation_repositories_installation_fk",
    }).onDelete("cascade"),
  }),
);

/**
 * Repositories GitHub recently reported removed from a bound installation.
 * GitHub's list can lag its webhook: a list read within the hold window never
 * adds such a repository back (migration 1293).
 */
export const githubInstallationRepositoryRemovals = pgTable(
  "github_installation_repository_removals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    installationId: integer("installation_id").notNull(),
    repositoryId: bigint("repository_id", { mode: "number" }).notNull(),
    removedAt: timestamp("removed_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    repository: uniqueIndex("github_installation_repository_removals_repo_uq").on(
      table.workspaceId,
      table.installationId,
      table.repositoryId,
    ),
    account: index("github_installation_repository_removals_account_idx").on(table.accountId),
    workspaceAccount: foreignKey({
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
      name: "github_installation_repository_removals_workspace_account_fk",
    }).onDelete("cascade"),
    installationBinding: foreignKey({
      columns: [table.workspaceId, table.installationId],
      foreignColumns: [githubInstallations.workspaceId, githubInstallations.installationId],
      name: "github_installation_repository_removals_installation_fk",
    }).onDelete("cascade"),
    ids: check(
      "github_installation_repository_removals_ids_check",
      sql`${table.installationId} > 0 AND ${table.repositoryId} > 0`,
    ),
  }),
);
