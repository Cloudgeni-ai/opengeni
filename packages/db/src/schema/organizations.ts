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
import { workspaces } from "./workspaces";

export const workspaceMemberships = pgTable(
  "workspace_memberships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    subjectId: text("subject_id").notNull(),
    subjectLabel: text("subject_label"),
    role: text("role").notNull().default("member"),
    permissions: jsonb("permissions").$type<string[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    subjectWorkspace: uniqueIndex("workspace_memberships_subject_workspace_idx").on(
      table.subjectId,
      table.workspaceId,
    ),
    subject: index("workspace_memberships_subject_idx").on(table.subjectId),
    account: index("workspace_memberships_account_idx").on(table.accountId),
  }),
);

// Organization membership is distinct from workspace access. `account_id` is
// the physical organization identifier; `personal_workspace_id` is lifecycle
// metadata only and never the ownership anchor for user resources.
export const externalIdentities = pgTable(
  "external_identities",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    source: text("source").notNull(),
    externalId: text("external_id").notNull(),
    subjectId: text("subject_id").notNull(),
    organizationMembershipId: uuid("organization_membership_id").notNull(),
    personalWorkspaceId: uuid("personal_workspace_id").notNull(),
    status: text("status").notNull().default("active"),
    authorizationRevision: bigint("authorization_revision", { mode: "number" })
      .notNull()
      .default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    mapping: uniqueIndex("external_identities_account_id_source_external_id_key").on(
      table.accountId,
      table.source,
      table.externalId,
    ),
    subject: uniqueIndex("external_identities_account_id_subject_id_key").on(
      table.accountId,
      table.subjectId,
    ),
    membership: foreignKey({
      columns: [table.organizationMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }),
    personalWorkspace: foreignKey({
      columns: [table.personalWorkspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }),
  }),
);

export const organizationMemberships = pgTable(
  "organization_memberships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    subjectId: text("subject_id").notNull(),
    role: text("role").notNull().default("member"),
    status: text("status").notNull().default("provisioning"),
    personalWorkspaceId: uuid("personal_workspace_id"),
    authorizationRevision: bigint("authorization_revision", { mode: "number" })
      .notNull()
      .default(1),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    personalRetentionUntil: timestamp("personal_retention_until", {
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    accountIdentity: uniqueIndex("organization_memberships_id_account_idx").on(
      table.id,
      table.accountId,
    ),
    accountSubject: uniqueIndex("organization_memberships_account_subject_idx").on(
      table.accountId,
      table.subjectId,
    ),
    personalWorkspace: uniqueIndex("organization_memberships_personal_workspace_idx")
      .on(table.accountId, table.personalWorkspaceId)
      .where(sql`${table.personalWorkspaceId} is not null`),
    retentionDue: index("organization_memberships_retention_due_idx")
      .on(table.accountId, table.personalRetentionUntil, table.id)
      .where(sql`${table.status} = 'revoked' and ${table.personalRetentionUntil} is not null`),
    personalWorkspaceAccount: foreignKey({
      name: "organization_memberships_personal_workspace_account_fk",
      columns: [table.personalWorkspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("restrict"),
    statusValid: check(
      "organization_memberships_status_check",
      sql`${table.status} in ('provisioning', 'active', 'suspended', 'revoked')`,
    ),
    roleValid: check(
      "organization_memberships_role_check",
      sql`${table.role} in ('owner', 'admin', 'member')`,
    ),
    activePersonalWorkspace: check(
      "organization_memberships_active_personal_workspace_check",
      sql`${table.status} <> 'active' or ${table.personalWorkspaceId} is not null`,
    ),
    subjectValid: check(
      "organization_memberships_subject_check",
      sql`length(btrim(${table.subjectId})) between 1 and 1024`,
    ),
    revisionValid: check(
      "organization_memberships_revision_check",
      sql`${table.authorizationRevision} > 0`,
    ),
    revocationValid: check(
      "organization_memberships_revocation_check",
      sql`(${table.status} = 'revoked' and ${table.revokedAt} is not null)
        or (${table.status} <> 'revoked' and ${table.revokedAt} is null)`,
    ),
  }),
);

export const organizationProfileEvents = pgTable(
  "organization_profile_events",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    actorMembershipId: uuid("actor_membership_id").notNull(),
    previousName: text("previous_name").notNull(),
    requestedName: text("requested_name").notNull(),
    expectedUpdatedAt: timestamp("expected_updated_at", {
      withTimezone: true,
    }).notNull(),
    resultUpdatedAt: timestamp("result_updated_at", {
      withTimezone: true,
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    actorMembership: foreignKey({
      name: "organization_profile_events_actor_fk",
      columns: [table.actorMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
  }),
);

// Forward-only organization-scoped activation receipt for the product session-
// tenancy surface. Runtime may observe this marker, but only the drained
// migration-owner activation seam may insert it.
export const sessionTenancyActivations = pgTable(
  "session_tenancy_activations",
  {
    accountId: uuid("account_id")
      .primaryKey()
      .references(() => managedAccounts.id, { onDelete: "restrict" }),
    activationVersion: integer("activation_version").notNull(),
    inventoryDigest: text("inventory_digest").notNull(),
    parityDigest: text("parity_digest").notNull(),
    activatedBy: text("activated_by").notNull(),
    backfillReceiptIds: uuid("backfill_receipt_ids")
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    activatedAt: timestamp("activated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    versionValid: check(
      "session_tenancy_activations_version_check",
      sql`${table.activationVersion} = 1`,
    ),
    digestsValid: check(
      "session_tenancy_activations_digests_check",
      sql`${table.inventoryDigest} ~ '^[0-9a-f]{64}$'
        and ${table.parityDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    actorValid: check(
      "session_tenancy_activations_actor_check",
      sql`octet_length(${table.activatedBy}) between 1 and 256`,
    ),
    backfillReceiptsValid: check(
      "session_tenancy_activation_backfill_receipts_check",
      sql`cardinality(${table.backfillReceiptIds}) in (0, 5, 6)`,
    ),
  }),
);

export const organizationPrivateSessionSettings = pgTable(
  "organization_private_session_settings",
  {
    accountId: uuid("account_id")
      .primaryKey()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(false),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    updatedByMembershipId: uuid("updated_by_membership_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    updater: foreignKey({
      name: "organization_private_session_settings_updater_fk",
      columns: [table.updatedByMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
    versionValid: check(
      "organization_private_session_settings_version_check",
      sql`${table.version} > 0`,
    ),
  }),
);

export const organizationPrivateSessionSettingEvents = pgTable(
  "organization_private_session_setting_events",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    actorMembershipId: uuid("actor_membership_id"),
    actorSubjectId: text("actor_subject_id"),
    requestedEnabled: boolean("requested_enabled").notNull(),
    expectedVersion: bigint("expected_version", { mode: "number" }).notNull(),
    resultEnabled: boolean("result_enabled").notNull(),
    resultVersion: bigint("result_version", { mode: "number" }).notNull(),
    resultUpdatedAt: timestamp("result_updated_at", {
      withTimezone: true,
    }).notNull(),
    changed: boolean("changed").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    actor: foreignKey({
      name: "organization_private_session_setting_events_actor_fk",
      columns: [table.actorMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
    versionsValid: check(
      "organization_private_session_setting_events_versions_check",
      sql`${table.expectedVersion} >= 0 and ${table.resultVersion} > 0`,
    ),
    actorValid: check(
      "organization_private_session_setting_events_actor_check",
      sql`${table.actorMembershipId} is not null or (${table.actorSubjectId} is not null and ${table.actorSubjectId} like 'api_key:%')`,
    ),
  }),
);

export const organizationMembershipInvitations = pgTable(
  "organization_membership_invitations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    targetSubjectId: text("target_subject_id"),
    targetEmail: text("target_email").notNull(),
    targetName: text("target_name"),
    initialWorkspaceIds: uuid("initial_workspace_ids")
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    role: text("role").notNull().default("member"),
    status: text("status").notNull().default("pending"),
    revision: bigint("revision", { mode: "number" }).notNull().default(1),
    createdByMembershipId: uuid("created_by_membership_id").notNull(),
    acceptedMembershipId: uuid("accepted_membership_id"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    accountIdentity: uniqueIndex("organization_membership_invitations_id_account_idx").on(
      table.id,
      table.accountId,
    ),
    pendingTarget: uniqueIndex("organization_membership_invitations_pending_target_uq")
      .on(table.accountId, table.targetSubjectId)
      .where(sql`${table.status} = 'pending' AND ${table.targetSubjectId} IS NOT NULL`),
    pendingEmail: uniqueIndex("organization_membership_invitations_pending_email_uq")
      .on(table.accountId, table.targetEmail)
      .where(sql`${table.status} = 'pending'`),
    accountCreated: index("organization_membership_invitations_account_created_idx").on(
      table.accountId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    subjectCreated: index("organization_membership_invitations_subject_created_idx").on(
      table.targetSubjectId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    creator: foreignKey({
      name: "organization_membership_invitations_creator_fk",
      columns: [table.createdByMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
    acceptedMembership: foreignKey({
      name: "organization_membership_invitations_accepted_membership_fk",
      columns: [table.acceptedMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
    roleValid: check(
      "organization_membership_invitations_role_check",
      sql`${table.role} in ('owner', 'admin', 'member')`,
    ),
    statusValid: check(
      "organization_membership_invitations_status_check",
      sql`${table.status} in ('pending', 'accepted', 'revoked', 'expired')`,
    ),
    revisionValid: check(
      "organization_membership_invitations_revision_check",
      sql`${table.revision} > 0`,
    ),
    acceptanceValid: check(
      "organization_membership_invitations_acceptance_check",
      sql`(${table.status} = 'accepted' and ${table.acceptedMembershipId} is not null)
        or (${table.status} <> 'accepted' and ${table.acceptedMembershipId} is null)`,
    ),
  }),
);

export const organizationInvitationBindingEvents = pgTable(
  "organization_invitation_binding_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    invitationId: uuid("invitation_id").notNull(),
    targetSubjectId: text("target_subject_id").notNull(),
    resultingRevision: bigint("resulting_revision", {
      mode: "number",
    }).notNull(),
    boundAt: timestamp("bound_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    invitation: foreignKey({
      name: "organization_invitation_binding_events_invitation_fk",
      columns: [table.invitationId, table.accountId],
      foreignColumns: [
        organizationMembershipInvitations.id,
        organizationMembershipInvitations.accountId,
      ],
    }).onDelete("restrict"),
    invitationIdentity: uniqueIndex("organization_invitation_binding_events_invitation_uq").on(
      table.accountId,
      table.invitationId,
    ),
    subjectValid: check(
      "organization_invitation_binding_events_subject_check",
      sql`${table.targetSubjectId} = btrim(${table.targetSubjectId})
        and ${table.targetSubjectId} like 'user:%'
        and octet_length(convert_to(${table.targetSubjectId}, 'UTF8')) between 6 and 1024`,
    ),
    revisionValid: check(
      "organization_invitation_binding_events_revision_check",
      sql`${table.resultingRevision} > 1`,
    ),
  }),
);

export const organizationMembershipOperationReceipts = pgTable(
  "organization_membership_operation_receipts",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    operationId: uuid("operation_id").notNull(),
    action: text("action").notNull(),
    inputHash: text("input_hash").notNull(),
    result: jsonb("result").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    identity: primaryKey({ columns: [table.accountId, table.operationId] }),
    actionValid: check(
      "organization_membership_operation_receipts_action_check",
      sql`${table.action} in ('invite', 'accept', 'revoke_invitation', 'change_role', 'suspend', 'reactivate', 'offboard', 'retention', 'create_workspace')`,
    ),
    inputHashValid: check(
      "organization_membership_operation_receipts_input_hash_check",
      sql`${table.inputHash} ~ '^[0-9a-f]{64}$'`,
    ),
  }),
);

export const organizationMembershipLifecycleEvents = pgTable(
  "organization_membership_lifecycle_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    operationId: uuid("operation_id").notNull(),
    actorMembershipId: uuid("actor_membership_id"),
    actorServiceSubject: text("actor_service_subject"),
    targetMembershipId: uuid("target_membership_id"),
    kind: text("kind").notNull(),
    priorAuthorizationRevision: bigint("prior_authorization_revision", {
      mode: "number",
    }),
    resultingAuthorizationRevision: bigint("resulting_authorization_revision", {
      mode: "number",
    }),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    operation: uniqueIndex("organization_membership_lifecycle_events_operation_uq").on(
      table.accountId,
      table.operationId,
    ),
    actor: foreignKey({
      name: "organization_membership_lifecycle_events_actor_fk",
      columns: [table.actorMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
    target: foreignKey({
      name: "organization_membership_lifecycle_events_target_fk",
      columns: [table.targetMembershipId, table.accountId],
      foreignColumns: [organizationMemberships.id, organizationMemberships.accountId],
    }).onDelete("restrict"),
    kindValid: check(
      "organization_membership_lifecycle_events_kind_check",
      sql`${table.kind} in ('invite', 'accept', 'revoke_invitation', 'change_role', 'suspend', 'reactivate', 'offboard', 'retention')`,
    ),
    actorKindValid: check(
      "organization_membership_lifecycle_events_actor_kind_check",
      sql`(${table.actorMembershipId} is not null and ${table.actorServiceSubject} is null) or (${table.actorMembershipId} is null and ${table.actorServiceSubject} is not null and ${table.actorServiceSubject} ~ '^api_key:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')`,
    ),
  }),
);
