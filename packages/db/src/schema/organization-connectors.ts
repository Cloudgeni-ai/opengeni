import type { ApiIntegrationAuthPreview, OrganizationAccessPolicy } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import type { StoredApiIntegrationRevision } from "../capability-integrations";
import { managedAccounts } from "./accounts";

export const organizationIntegrationPolicies = pgTable(
  "organization_integration_policies",
  {
    accountId: uuid("account_id")
      .primaryKey()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    mode: text("mode").$type<"unrestricted" | "restricted">().notNull(),
    allowedIntegrationKeys: jsonb("allowed_integration_keys").$type<string[]>().notNull(),
    personalIntegrationSetup: text("personal_integration_setup")
      .$type<"members" | "admins">()
      .notNull()
      .default("members"),
    revision: bigint("revision", { mode: "number" }).notNull(),
  },
  (table) => ({
    modeCheck: check(
      "organization_integration_policies_mode_check",
      sql`${table.mode} in ('unrestricted', 'restricted')`,
    ),
    personalIntegrationSetupCheck: check(
      "organization_integration_policies_personal_setup_check",
      sql`${table.personalIntegrationSetup} in ('members', 'admins')`,
    ),
    keysCheck: check(
      "organization_integration_policies_allowed_integration_keys_check",
      sql`jsonb_typeof(${table.allowedIntegrationKeys}) = 'array'`,
    ),
    revisionCheck: check(
      "organization_integration_policies_revision_check",
      sql`${table.revision} between 1 and 9007199254740991`,
    ),
  }),
);

export const organizationIntegrationPolicyOperations = pgTable(
  "organization_integration_policy_operations",
  {
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    operationId: uuid("operation_id").notNull(),
    actorSubjectId: text("actor_subject_id").notNull(),
    request: jsonb("request").notNull(),
    result: jsonb("result").notNull(),
  },
  (table) => ({ identity: primaryKey({ columns: [table.accountId, table.operationId] }) }),
);

/**
 * An organization's connector, added once by an organization owner or admin
 * and served to the workspaces its reach selects: every shared workspace
 * (`allowedWorkspaceIds` null) or the listed ones, plus members' Personal
 * workspaces when `allowPersonalWorkspaces` is on. A workspace's own setup of
 * the same capability, on or off, wins (resolved by readers).
 *
 * `kind` "mcp": a remote MCP server. `config` has the shape of a workspace
 * installation's config; `customDefinition` holds a custom server's name and
 * endpoint and is null for a catalog connector.
 * `kind` "api": an API integration. `customDefinition` is the reviewed,
 * compiled definition every reached workspace runs; `config` holds how turns
 * sign in and the tools that are on.
 */
export type OrganizationMcpServerDefinition = {
  name: string;
  description?: string | null;
  endpointUrl: string;
  /** Where it was before an admin changed its address, oldest first. */
  previousEndpointUrls?: string[];
};

/** What an organization admin reviewed when adding an API integration. */
export type OrganizationApiIntegrationDefinition = {
  kind: "api";
  name: string;
  description: string | null;
  definitionId: string;
  definitionProvenance: "curated" | "workspace";
  protocol: "openapi" | "graphql";
  pluginKey: string;
  /** The base server id a workspace installation of it would use. */
  serverId: string;
  provider: string | null;
  providerDomain: string;
  baseUrl: string;
  sourceUrl: string | null;
  /** The source it was compiled from, as a preview echoes it (never an inline document's text). */
  source: Record<string, unknown>;
  requiredScopes: string[];
  /** How the API authenticates, as the preview showed it: what each person or the key provides. */
  auth: ApiIntegrationAuthPreview;
  authScheme: Record<string, unknown>;
  revision: StoredApiIntegrationRevision;
};

export const organizationConnectors = pgTable(
  "organization_connectors",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    capabilityId: text("capability_id").notNull(),
    kind: text("kind").$type<"mcp" | "api">().notNull().default("mcp"),
    customDefinition: jsonb("custom_definition").$type<
      OrganizationMcpServerDefinition | OrganizationApiIntegrationDefinition
    >(),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    status: text("status").$type<"active" | "disabled">().notNull().default("active"),
    allowedWorkspaceIds: uuid("allowed_workspace_ids").array(),
    allowPersonalWorkspaces: boolean("allow_personal_workspaces").notNull().default(false),
    generation: integer("generation").notNull().default(1),
    createdBySubjectId: text("created_by_subject_id").notNull(),
    updatedBySubjectId: text("updated_by_subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    capability: unique("organization_connectors_capability_key").on(
      table.accountId,
      table.capabilityId,
    ),
    statusCheck: check(
      "organization_connectors_status_chk",
      sql`${table.status} in ('active', 'disabled')`,
    ),
    kindCheck: check(
      "organization_connectors_kind_chk",
      sql`${table.kind} in ('mcp', 'api') and (${table.kind} = 'mcp' or ${table.customDefinition} is not null)`,
    ),
  }),
);

// --- MCP auto-connect (1263) -------------------------------------------------
// Inbound: issuers an organization trusts to vouch for its members (ID-JAG).
export const organizationMcpTrustedIssuers = pgTable(
  "organization_mcp_trusted_issuers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    provider: text("provider").$type<"claude" | "okta" | "other">().notNull(),
    issuer: text("issuer").notNull(),
    jwksUri: text("jwks_uri"),
    allowedClientIds: jsonb("allowed_client_ids").$type<string[]>(),
    organizationAccess: jsonb("organization_access").$type<OrganizationAccessPolicy>().notNull(),
    status: text("status").$type<"active" | "disabled">().notNull().default("active"),
    createdBySubjectId: text("created_by_subject_id").notNull(),
    updatedBySubjectId: text("updated_by_subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    issuerKey: unique("organization_mcp_trusted_issuers_issuer_key").on(
      table.accountId,
      table.issuer,
    ),
    issuerLookup: index("organization_mcp_trusted_issuers_issuer_idx").on(table.issuer),
  }),
);

export const organizationMcpTrustedIssuerSubjects = pgTable(
  "organization_mcp_trusted_issuer_subjects",
  {
    trustedIssuerId: uuid("trusted_issuer_id")
      .notNull()
      .references(() => organizationMcpTrustedIssuers.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    assertionSubject: text("assertion_subject").notNull(),
    subjectId: text("subject_id").notNull(),
    email: text("email"),
    firstConnectedAt: timestamp("first_connected_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastConnectedAt: timestamp("last_connected_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.trustedIssuerId, table.assertionSubject] }),
    account: index("organization_mcp_trusted_issuer_subjects_account_idx").on(
      table.accountId,
      table.trustedIssuerId,
    ),
  }),
);

export const organizationMcpTrustedIssuerEvents = pgTable(
  "organization_mcp_trusted_issuer_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    trustedIssuerId: uuid("trusted_issuer_id")
      .notNull()
      .references(() => organizationMcpTrustedIssuers.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    outcome: text("outcome").$type<"connected" | "refused">().notNull(),
    reason: text("reason"),
    subjectId: text("subject_id"),
    email: text("email"),
    clientId: text("client_id"),
    clientName: text("client_name"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    recent: index("organization_mcp_trusted_issuer_events_recent_idx").on(
      table.trustedIssuerId,
      table.createdAt,
    ),
  }),
);

export const organizationMcpAssertionReplays = pgTable(
  "organization_mcp_assertion_replays",
  {
    trustedIssuerId: uuid("trusted_issuer_id")
      .notNull()
      .references(() => organizationMcpTrustedIssuers.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    jtiHash: text("jti_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.trustedIssuerId, table.jtiHash] }),
    expires: index("organization_mcp_assertion_replays_expires_idx").on(
      table.accountId,
      table.expiresAt,
    ),
  }),
);

// Outbound: the organization's own ID-JAG signing key (Opengeni as the issuer).
export const organizationIdentityIssuers = pgTable("organization_identity_issuers", {
  accountId: uuid("account_id")
    .primaryKey()
    .references(() => managedAccounts.id, { onDelete: "cascade" }),
  keyId: text("key_id").notNull(),
  algorithm: text("algorithm").$type<"RS256" | "ES256">().notNull(),
  publicJwk: jsonb("public_jwk").$type<Record<string, unknown>>().notNull(),
  privateKeyEncrypted: text("private_key_encrypted").notNull(),
  createdBySubjectId: text("created_by_subject_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  // Rotation: the next key is published before it signs; the previous one
  // stays published while tokens it signed are still valid.
  nextKeyId: text("next_key_id"),
  nextPublicJwk: jsonb("next_public_jwk").$type<Record<string, unknown>>(),
  nextPrivateKeyEncrypted: text("next_private_key_encrypted"),
  previousKeyId: text("previous_key_id"),
  previousPublicJwk: jsonb("previous_public_jwk").$type<Record<string, unknown>>(),
  rotatedAt: timestamp("rotated_at", { withTimezone: true }),
  // When the next key became visible to clouds; it signs a day after.
  nextPublishedAt: timestamp("next_published_at", { withTimezone: true }),
});
