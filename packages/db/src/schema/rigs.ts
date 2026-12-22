import type { RigProviderImages } from "@opengeni/contracts";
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
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { losslessCodecVersion, losslessJsonb } from "../lossless-columns";
import { managedAccounts } from "./accounts";
import { organizationUserResourceAuthorities } from "./resource-authority";
import { workspaces } from "./workspaces";

// Rigs (migration 0047): workspace-scoped, versioned sandbox machine definitions.
// A rig is the named truth; each sandbox is a disposable fork of a rig version.
export const rigs = pgTable(
  "rigs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    // Attribution string: 'user:<subject>' | 'session:<id>' | 'system'.
    createdBy: text("created_by"),
    authorityScope: text("authority_scope").notNull().default("workspace"),
    authorityId: uuid("authority_id"),
    ownerOrganizationMembershipId: uuid("owner_organization_membership_id"),
    originWorkspaceId: uuid("origin_workspace_id"),
    generation: bigint("generation", { mode: "number" }).notNull().default(1),
    status: text("status").notNull().default("active"),
    // Where an organization rig works besides the workspace it was made in
    // (migration 1190), as for organization machines. Unused otherwise.
    allowedWorkspaceIds: uuid("allowed_workspace_ids").array(),
    allowPersonalWorkspaces: boolean("allow_personal_workspaces").notNull().default(true),
    allowManagedWorkspaces: boolean("allow_managed_workspaces").notNull().default(false),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceName: uniqueIndex("rigs_workspace_name_active_idx")
      .on(table.workspaceId, table.name)
      .where(sql`${table.authorityScope} = 'workspace' and ${table.status} = 'active'`),
    organizationName: uniqueIndex("rigs_organization_name_active_idx")
      .on(table.accountId, table.name)
      .where(sql`${table.authorityScope} = 'organization' and ${table.status} = 'active'`),
    userName: uniqueIndex("rigs_user_name_active_idx")
      .on(table.accountId, table.ownerOrganizationMembershipId, table.name)
      .where(sql`${table.authorityScope} = 'user' and ${table.status} = 'active'`),
    workspaceCreated: index("rigs_workspace_created_idx").on(table.workspaceId, table.createdAt),
    authorityShape: check(
      "rigs_authority_shape_check",
      sql`(
          ${table.authorityScope} in ('organization', 'workspace')
          and ${table.authorityId} is null
          and ${table.ownerOrganizationMembershipId} is null
        ) or (
          ${table.authorityScope} = 'user'
          and ${table.authorityId} is not null
          and ${table.ownerOrganizationMembershipId} is not null
        )`,
    ),
    authorityScopeValid: check(
      "rigs_authority_scope_check",
      sql`${table.authorityScope} in ('organization', 'workspace', 'user')`,
    ),
    generationPositive: check("rigs_generation_check", sql`${table.generation} > 0`),
    statusValid: check("rigs_status_check", sql`${table.status} in ('active', 'revoked')`),
    revocationShape: check(
      "rigs_revocation_check",
      sql`(${table.status} = 'active' and ${table.revokedAt} is null)
        or (${table.status} = 'revoked' and ${table.revokedAt} is not null)`,
    ),
    authority: foreignKey({
      name: "rigs_authority_fk",
      columns: [table.authorityId, table.accountId, table.ownerOrganizationMembershipId],
      foreignColumns: [
        organizationUserResourceAuthorities.id,
        organizationUserResourceAuthorities.accountId,
        organizationUserResourceAuthorities.organizationMembershipId,
      ],
    }).onDelete("restrict"),
    // Migration 0230 owns the origin-workspace FK's column-subset SET NULL.
  }),
);

// Append-only, definition-content-immutable rig versions. Exactly one active
// per rig (partial unique index). Definition columns never UPDATE; only the
// `active` flag and provider-image build metadata are operationally mutable.
export const rigVersions = pgTable(
  "rig_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    rigId: uuid("rig_id")
      .notNull()
      .references(() => rigs.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    // Legacy audit field only. Migration 0356 rejects new non-null values;
    // runtime always uses the deployment platform sandbox image.
    image: text("image"),
    setupScript: text("setup_script"),
    // Self-declared health checks: [{ name, command }].
    checks: jsonb("checks").$type<Array<{ name: string; command: string }>>().notNull().default([]),
    // Registered credential-hook names (resolved to hook implementations in M3).
    credentialHooks: jsonb("credential_hooks").$type<string[]>().notNull().default([]),
    changelog: text("changelog"),
    // Build-once provider-native image state, keyed by sandbox backend. This is
    // operational metadata bound to the exact immutable version definition;
    // it never contains credentials, variable values, repositories, archives,
    // session state, or process state.
    providerImages: jsonb("provider_images").$type<RigProviderImages>().notNull().default({}),
    createdBy: text("created_by"),
    active: boolean("active").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    rigVersion: uniqueIndex("rig_versions_rig_version_idx").on(table.rigId, table.version),
    // At most one active version per rig — the single-active invariant, in the DB.
    rigActive: uniqueIndex("rig_versions_rig_active_idx")
      .on(table.rigId)
      .where(sql`${table.active}`),
    workspaceRig: index("rig_versions_workspace_rig_idx").on(
      table.workspaceId,
      table.rigId,
      table.version,
    ),
  }),
);

// Proposed/verified rig changes (M4 substrate). M2 creates the table + CRUD only;
// verification/auto-merge/promotion land in M4.
export const rigChanges = pgTable(
  "rig_changes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    rigId: uuid("rig_id")
      .notNull()
      .references(() => rigs.id, { onDelete: "cascade" }),
    baseVersionId: uuid("base_version_id").references(() => rigVersions.id, {
      onDelete: "set null",
    }),
    // 'setup_append' | 'definition_edit' (CHECK in migration 0047).
    kind: text("kind").notNull(),
    payload: losslessJsonb("payload").$type<Record<string, unknown>>().notNull(),
    payloadCodecVersion: losslessCodecVersion("payload_codec_version"),
    // 'proposed' | 'verifying' | 'merged' | 'rejected' | 'failed' (CHECK in 0047).
    status: text("status").notNull().default("proposed"),
    proposedBy: text("proposed_by"),
    verification: losslessJsonb("verification").$type<Record<string, unknown>>(),
    verificationCodecVersion: losslessCodecVersion("verification_codec_version"),
    resultVersionId: uuid("result_version_id").references(() => rigVersions.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceRig: index("rig_changes_workspace_rig_idx").on(
      table.workspaceId,
      table.rigId,
      table.createdAt,
    ),
    workspaceStatus: index("rig_changes_workspace_status_idx").on(table.workspaceId, table.status),
  }),
);
