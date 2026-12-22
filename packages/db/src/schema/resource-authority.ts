import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { managedAccounts } from "./accounts";
import { organizationMemberships } from "./organizations";
import { sessions } from "./sessions";
import { workspaces } from "./workspaces";

export const organizationUserResourceAuthorities = pgTable(
  "organization_user_resource_authorities",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    organizationMembershipId: uuid("organization_membership_id").notNull(),
    resourceKind: text("resource_kind").notNull(),
    resourceId: uuid("resource_id").notNull(),
    // Provenance only. The migration owns a composite same-organization FK
    // whose delete action clears only this column, never account_id.
    originWorkspaceId: uuid("origin_workspace_id"),
    generation: bigint("generation", { mode: "number" }).notNull().default(1),
    status: text("status").notNull().default("active"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    accountIdentity: uniqueIndex("organization_user_resource_authorities_id_account_idx").on(
      table.id,
      table.accountId,
    ),
    accountMembershipIdentity: uniqueIndex(
      "organization_user_resource_authorities_id_account_membership_idx",
    ).on(table.id, table.accountId, table.organizationMembershipId),
    resourceIdentity: uniqueIndex(
      "organization_user_resource_authorities_resource_identity_idx",
    ).on(table.accountId, table.organizationMembershipId, table.resourceKind, table.resourceId),
    membership: foreignKey({
      name: "organization_user_resource_authorities_membership_fk",
      columns: [table.organizationMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
    resourceKindValid: check(
      "organization_user_resource_authorities_kind_check",
      sql`${table.resourceKind} = lower(btrim(${table.resourceKind}))
        and length(${table.resourceKind}) between 1 and 64
        and ${table.resourceKind} ~ '^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$'`,
    ),
    generationValid: check(
      "organization_user_resource_authorities_generation_check",
      sql`${table.generation} > 0`,
    ),
    statusValid: check(
      "organization_user_resource_authorities_status_check",
      sql`${table.status} in ('active', 'retained', 'revoked')`,
    ),
    revocationValid: check(
      "organization_user_resource_authorities_revocation_check",
      sql`(${table.status} = 'revoked' and ${table.revokedAt} is not null)
        or (${table.status} <> 'revoked' and ${table.revokedAt} is null)`,
    ),
  }),
);

export const organizationUserResourceGrants = pgTable(
  "organization_user_resource_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    authorityId: uuid("authority_id").notNull(),
    ownerOrganizationMembershipId: uuid("owner_organization_membership_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id"),
    action: text("action").notNull(),
    mode: text("mode").notNull(),
    context: text("context").notNull(),
    authorityEpoch: integer("authority_epoch"),
    generation: bigint("generation", { mode: "number" }).notNull().default(1),
    status: text("status").notNull().default("active"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    accountIdentity: uniqueIndex("organization_user_resource_grants_id_account_idx").on(
      table.id,
      table.accountId,
    ),
    authorityWorkspace: index("organization_user_resource_grants_authority_workspace_idx").on(
      table.authorityId,
      table.workspaceId,
      table.status,
    ),
    activeIdentity: uniqueIndex("organization_user_resource_grants_active_identity_uq")
      .on(
        table.accountId,
        table.authorityId,
        table.workspaceId,
        table.action,
        table.mode,
        table.context,
        sql`coalesce(${table.sessionId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
        sql`coalesce(${table.authorityEpoch}, 0)`,
      )
      .where(sql`${table.status} = 'active'`),
    authority: foreignKey({
      name: "organization_user_resource_grants_authority_fk",
      columns: [table.authorityId, table.accountId],
      foreignColumns: [
        organizationUserResourceAuthorities.id,
        organizationUserResourceAuthorities.accountId,
      ],
    }).onDelete("restrict"),
    ownerMembership: foreignKey({
      name: "organization_user_resource_grants_owner_membership_fk",
      columns: [table.ownerOrganizationMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
    authorityOwner: foreignKey({
      name: "organization_user_resource_grants_authority_owner_fk",
      columns: [table.authorityId, table.accountId, table.ownerOrganizationMembershipId],
      foreignColumns: [
        organizationUserResourceAuthorities.id,
        organizationUserResourceAuthorities.accountId,
        organizationUserResourceAuthorities.organizationMembershipId,
      ],
    }).onDelete("restrict"),
    workspaceAccount: foreignKey({
      name: "organization_user_resource_grants_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    sessionWorkspace: foreignKey({
      name: "organization_user_resource_grants_session_workspace_fk",
      columns: [table.workspaceId, table.sessionId],
      foreignColumns: [sessions.workspaceId, sessions.id],
    }).onDelete("restrict"),
    actionValid: check(
      "organization_user_resource_grants_action_check",
      sql`${table.action} = lower(btrim(${table.action}))
        and length(${table.action}) between 1 and 64
        and ${table.action} ~ '^[a-z0-9](?:[a-z0-9._:-]*[a-z0-9])?$'`,
    ),
    modeValid: check(
      "organization_user_resource_grants_mode_check",
      sql`${table.mode} in ('once', 'session', 'always')`,
    ),
    contextValid: check(
      "organization_user_resource_grants_context_check",
      sql`${table.context} in ('user_private', 'workspace_shared')`,
    ),
    sessionFenceValid: check(
      "organization_user_resource_grants_session_fence_check",
      sql`(
          ${table.mode} = 'always'
          and ${table.sessionId} is null
          and ${table.authorityEpoch} is null
        ) or (
          ${table.mode} in ('once', 'session')
          and
          ${table.sessionId} is not null
          and ${table.authorityEpoch} is not null
          and ${table.authorityEpoch} > 0
        )`,
    ),
    generationValid: check(
      "organization_user_resource_grants_generation_check",
      sql`${table.generation} > 0`,
    ),
    statusValid: check(
      "organization_user_resource_grants_status_check",
      sql`${table.status} in ('active', 'consumed', 'revoked', 'expired')`,
    ),
    revocationValid: check(
      "organization_user_resource_grants_revocation_check",
      sql`(${table.status} = 'revoked' and ${table.revokedAt} is not null)
        or (${table.status} <> 'revoked' and ${table.revokedAt} is null)`,
    ),
  }),
);
