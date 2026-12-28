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
import type { ConnectionOAuthClient } from "../connection-oauth-client";
import { managedAccounts } from "./accounts";
import { bytea } from "./columns";
import type { ConnectedModelAzureDeployment, ConnectedModelListPricing } from "./models";
import {
  organizationUserResourceAuthorities,
  organizationUserResourceGrants,
} from "./resource-authority";
import { workspaces } from "./workspaces";

// Generic external-service credential spine. credential_encrypted is the ONLY
// secret-bearing column; normal API reads use metadata-only helpers below the DB
// layer. Runtime token material is decrypted only by the broker accessor.
export const connections = pgTable(
  "connections",
  {
    allowedModelIds: text("allowed_model_ids").array(),
    allowedWorkspaceIds: uuid("allowed_workspace_ids").array(),
    allowPersonalWorkspaces: boolean("allow_personal_workspaces").notNull().default(true),
    accessPolicyVersion: integer("access_policy_version").notNull().default(1),
    accessPolicyUpdatedBy: text("access_policy_updated_by"),
    accessPolicyUpdatedAt: timestamp("access_policy_updated_at", { withTimezone: true }),
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    subjectId: text("subject_id"),
    providerDomain: text("provider_domain").notNull(),
    kind: text("kind").notNull(),
    status: text("status").notNull().default("active"),
    credentialEncrypted: text("credential_encrypted").notNull(),
    createOperationId: text("create_operation_id"),
    createRequestDigest: text("create_request_digest"),
    grantedScopes: jsonb("granted_scopes").$type<string[]>().notNull().default([]),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    lastRefreshAt: timestamp("last_refresh_at", { withTimezone: true }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    lastError: text("last_error"),
    version: integer("version").notNull().default(1),
    // Server-owned proof that the dedicated install route verified the exact
    // credential at this connection version. Generic/legacy writers cannot set
    // these columns, and migration 0131 clears them when protected fields change
    // without a fresh verification in the same statement.
    verifiedInstallAt: timestamp("verified_install_at", { withTimezone: true }),
    verifiedInstallVersion: integer("verified_install_version"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    // Opaque key of the integration and verified provider account behind this
    // connection (see connectionAccountIdentityKey); null when unverified. At
    // most one live row per organization, owner and key (migration 1481).
    accountIdentityKey: text("account_identity_key"),
    // The person's own name for the connection, shown when the provider gives
    // no account identity. Display only: never part of `version` or the
    // authority generation, and never used to select credentials.
    label: text("label"),
    // A workspace's own OpenAI, Azure OpenAI or OpenAI-compatible model key
    // only: what its model's usage costs, for usage estimates and spend limits
    // (see organizationModelProviderCustomModels). The catalogue model whose
    // list rate it shares, or the administrator's own rate; both null when
    // unknown. Never part of `version`, so the model's id is unaffected.
    priceBasisModelId: text("price_basis_model_id"),
    listPricing: jsonb("list_pricing").$type<ConnectedModelListPricing>(),
    // A workspace Azure OpenAI model key priced from `priceBasisModelId` only:
    // how the deployment is deployed, which sets its rate (migration 1949).
    // Null means Global Standard.
    priceBasisAzureDeployment: text(
      "price_basis_azure_deployment",
    ).$type<ConnectedModelAzureDeployment>(),
    // OAuth connections only: the client their refresh authenticates with
    // (connection-oauth-client.ts). Written only by the server's own connect
    // flows and the backfill; null on rows saved before it existed.
    oauthClient: jsonb("oauth_client").$type<ConnectionOAuthClient>(),
    // The claim to exchange this connection's refresh token
    // (connection-refresh-lease.ts, migration 2147), and how many attempts
    // failed since the last stored answer.
    refreshLeaseOwner: uuid("refresh_lease_owner"),
    refreshLeaseGeneration: bigint("refresh_lease_generation", { mode: "number" })
      .notNull()
      .default(0),
    refreshLeaseExpiresAt: timestamp("refresh_lease_expires_at", { withTimezone: true }),
    refreshLeaseFailures: integer("refresh_lease_failures").notNull().default(0),
    // When the connector's server first refused the saved credential, while
    // that waits to be confirmed (connections/credential-refusal.ts, migration
    // 2291). Counts only together with the refusal's diagnostic in `lastError`.
    credentialRefusedAt: timestamp("credential_refused_at", { withTimezone: true }),
    createdBySubjectId: text("created_by_subject_id"),
    updatedBySubjectId: text("updated_by_subject_id"),
    // Explicit execution authority. Workspace rows have no member authority;
    // user rows bind one immutable organization membership and common resource
    // authority. `legacy_user` preserves pre-tenancy personal rows without
    // inventing an owner membership; it is ineligible for delegated use until
    // the migration cutover binds it. Public metadata projects only the opaque
    // authority id to the exact subject owner; membership, scope, origin, and
    // generation remain internal.
    authorityScope: text("authority_scope").notNull().default("workspace"),
    authorityId: uuid("authority_id"),
    ownerOrganizationMembershipId: uuid("owner_organization_membership_id"),
    originWorkspaceId: uuid("origin_workspace_id"),
    // Separate from credential version: refresh may rotate token material
    // without invalidating already accepted work, while reconnect/disconnect
    // and identity/status transitions advance this generation.
    authorityGeneration: bigint("authority_generation", { mode: "number" }).notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceProviderStatus: index("connections_workspace_provider_status_idx").on(
      table.workspaceId,
      table.providerDomain,
      table.status,
    ),
    createOperation: uniqueIndex("connections_create_operation_uq")
      .on(table.workspaceId, table.createdBySubjectId, table.createOperationId)
      .where(sql`${table.createOperationId} is not null`),
    createOperationPair: check(
      "connections_create_operation_pair_check",
      sql`(${table.createOperationId} is null and ${table.createRequestDigest} is null)
        or (${table.createOperationId} is not null and ${table.createRequestDigest} is not null
          and ${table.createdBySubjectId} is not null)`,
    ),
    workspaceSubjectProvider: index("connections_workspace_subject_provider_idx").on(
      table.workspaceId,
      table.subjectId,
      table.providerDomain,
    ),
    workspaceKind: index("connections_workspace_kind_idx").on(table.workspaceId, table.kind),
    workspaceExpires: index("connections_workspace_expires_idx").on(
      table.workspaceId,
      table.expiresAt,
    ),
    liveAccountIdentity: uniqueIndex("connections_live_account_identity_uq")
      .on(
        table.accountId,
        sql`coalesce(${table.subjectId}, ${table.workspaceId}::text)`,
        table.accountIdentityKey,
      )
      .where(sql`${table.accountIdentityKey} is not null and ${table.status} <> 'revoked'`),
    accountIdentityKeyValid: check(
      "connections_account_identity_key_check",
      sql`${table.accountIdentityKey} is null or ${table.accountIdentityKey} ~ '^[0-9a-f]{64}$'`,
    ),
    authorityIdentity: uniqueIndex("connections_authority_identity_uq")
      .on(table.accountId, table.authorityId)
      .where(sql`${table.authorityId} is not null`),
    ownerAuthority: index("connections_owner_authority_idx")
      .on(
        table.accountId,
        table.ownerOrganizationMembershipId,
        table.status,
        table.updatedAt,
        table.id,
      )
      .where(sql`${table.authorityScope} = 'user'`),
    authorityScopeValid: check(
      "connections_authority_scope_check",
      sql`${table.authorityScope} in ('workspace', 'user', 'legacy_user')`,
    ),
    authorityShapeValid: check(
      "connections_authority_shape_check",
      sql`(
          ${table.authorityScope} = 'workspace'
          and ${table.subjectId} is null
          and ${table.authorityId} is null
          and ${table.ownerOrganizationMembershipId} is null
          and ${table.originWorkspaceId} = ${table.workspaceId}
        ) or (
          ${table.authorityScope} = 'user'
          and ${table.subjectId} is not null
          and ${table.authorityId} is not null
          and ${table.ownerOrganizationMembershipId} is not null
          and ${table.originWorkspaceId} is not null
        ) or (
          ${table.authorityScope} = 'legacy_user'
          and ${table.subjectId} is not null
          and ${table.authorityId} is null
          and ${table.ownerOrganizationMembershipId} is null
          and ${table.originWorkspaceId} is not null
        )`,
    ),
    authorityGenerationValid: check(
      "connections_authority_generation_check",
      sql`${table.authorityGeneration} > 0`,
    ),
    listPriceValid: check(
      "connections_list_price_chk",
      sql`(${table.priceBasisModelId} is null or ${table.listPricing} is null) and ((${table.priceBasisModelId} is null and ${table.listPricing} is null) or (${table.subjectId} is null and ${table.kind} = 'api_key' and ${table.metadata} ? 'directModelProvider')) and (${table.priceBasisModelId} is null or (octet_length(${table.priceBasisModelId}) between 1 and 256 and ${table.priceBasisModelId} ~ '^[!-~]+$')) and (${table.listPricing} is null or jsonb_typeof(${table.listPricing}) = 'object')`,
    ),
    azureDeploymentValid: check(
      "connections_azure_deployment_chk",
      sql`${table.priceBasisAzureDeployment} is null or (${table.subjectId} is null and ${table.kind} = 'api_key' and ${table.metadata} ? 'directModelProvider' and ${table.priceBasisAzureDeployment} in ('global', 'data_zone_us', 'data_zone_eu', 'regional'))`,
    ),
    authority: foreignKey({
      name: "connections_authority_fk",
      columns: [table.authorityId, table.accountId, table.ownerOrganizationMembershipId],
      foreignColumns: [
        organizationUserResourceAuthorities.id,
        organizationUserResourceAuthorities.accountId,
        organizationUserResourceAuthorities.organizationMembershipId,
      ],
    }).onDelete("restrict"),
    // Migrations own the same-organization origin FK (ON DELETE CASCADE since
    // 0857, as origin_workspace_id always equals workspace_id).
  }),
);

export const connectionUseOnceConsumptionReceipts = pgTable(
  "connection_use_once_consumption_receipts",
  {
    grantId: uuid("grant_id").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    authorityId: uuid("authority_id").notNull(),
    authorityGeneration: bigint("authority_generation", {
      mode: "number",
    }).notNull(),
    grantGeneration: bigint("grant_generation", { mode: "number" }).notNull(),
    acceptedWorkKind: text("accepted_work_kind").notNull(),
    acceptedWorkId: uuid("accepted_work_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    authority: foreignKey({
      name: "connection_once_receipts_authority_fk",
      columns: [table.authorityId, table.accountId],
      foreignColumns: [
        organizationUserResourceAuthorities.id,
        organizationUserResourceAuthorities.accountId,
      ],
    }).onDelete("cascade"),
    grant: foreignKey({
      name: "connection_once_receipts_grant_fk",
      columns: [table.grantId, table.accountId],
      foreignColumns: [organizationUserResourceGrants.id, organizationUserResourceGrants.accountId],
    }).onDelete("cascade"),
    generationValid: check(
      "connection_once_receipts_generation_check",
      sql`${table.authorityGeneration} > 0 and ${table.grantGeneration} > 0`,
    ),
    acceptedWorkKindValid: check(
      "connection_once_receipts_work_kind_check",
      sql`${table.acceptedWorkKind} in ('turn', 'scheduled_task')`,
    ),
  }),
);

export const connectionDisconnectOperations = pgTable(
  "connection_disconnect_operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    subjectId: text("subject_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    expectedVersion: integer("expected_version").notNull(),
    resultVersion: integer("result_version").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceSubjectKey: uniqueIndex("connection_disconnect_operations_subject_key_uq").on(
      table.workspaceId,
      table.subjectId,
      table.idempotencyKey,
    ),
    connectionGeneration: uniqueIndex(
      "connection_disconnect_operations_connection_generation_uq",
    ).on(table.workspaceId, table.connectionId, table.expectedVersion),
    identityValid: check(
      "connection_disconnect_operations_identity_check",
      sql`length(${table.subjectId}) between 1 and 512
        and length(${table.idempotencyKey}) between 1 and 200
        and ${table.idempotencyKey} = btrim(${table.idempotencyKey})
        and ${table.expectedVersion} > 0
        and ${table.resultVersion} = ${table.expectedVersion} + 1`,
    ),
  }),
);

// OAuth client registrations minted through MCP DCR, keyed by authorization
// server issuer. This is deployment-wide client identity, not a workspace
// credential; per-user/provider tokens still live only in connections.
export const integrationOauthClients = pgTable(
  "integration_oauth_clients",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    issuer: text("issuer").notNull(),
    authorizationServer: text("authorization_server").notNull(),
    clientId: text("client_id").notNull(),
    clientSecretEncrypted: text("client_secret_encrypted"),
    tokenEndpointAuthMethod: text("token_endpoint_auth_method").notNull().default("none"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    issuer: uniqueIndex("integration_oauth_clients_issuer_idx").on(table.issuer),
    authorizationServer: index("integration_oauth_clients_as_idx").on(table.authorizationServer),
  }),
);

export const integrationOauthStateNonces = pgTable(
  "integration_oauth_state_nonces",
  {
    nonce: text("nonce").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    subjectId: text("subject_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspace: index("integration_oauth_state_nonces_workspace_idx").on(table.workspaceId),
    expires: index("integration_oauth_state_nonces_expires_idx").on(table.expiresAt),
  }),
);

export const integrationOauthPendingStates = pgTable(
  "integration_oauth_pending_states",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id"),
    stateEncrypted: text("state_encrypted").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "integration_oauth_pending_states_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    expiry: index("integration_oauth_pending_states_expiry_idx").on(
      table.workspaceId,
      table.expiresAt,
    ),
  }),
);

export const connectAttempts = pgTable(
  "connect_attempts",
  {
    id: uuid("id").primaryKey(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id").notNull(),
    subjectId: text("subject_id").notNull(),
    idempotencyKeyHash: text("idempotency_key_hash").notNull(),
    requestDigest: text("request_digest").notNull(),
    returnUrl: text("return_url").notNull(),
    externalContinuation: jsonb("external_continuation"),
    projection: jsonb("projection").notNull(),
    operationId: text("operation_id"),
    operationDigest: text("operation_digest"),
    receipts: jsonb("receipts").notNull().default({}),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccount: foreignKey({
      name: "connect_attempts_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    idempotency: uniqueIndex("connect_attempts_actor_idempotency_idx").on(
      table.workspaceId,
      table.subjectId,
      table.idempotencyKeyHash,
    ),
    pending: index("connect_attempts_actor_pending_idx")
      .on(table.workspaceId, table.subjectId, table.createdAt.desc(), table.id.desc())
      .where(sql`${table.projection}->>'state' not in ('complete','cancelled','expired')`),
    expiry: index("connect_attempts_expiry_idx").on(table.expiresAt, table.id),
  }),
);

// One metadata-only authorization fact per caller-preallocated physical
// provider request. No credential, header, body, provider response, or content
// is retained in this table.
export const connectionUseAuditFacts = pgTable(
  "connection_use_audit_facts",
  {
    physicalRequestId: uuid("physical_request_id").primaryKey(),
    usePhase: text("use_phase").notNull(),
    requestDigest: bytea("request_digest").notNull(),
    accountId: uuid("account_id").notNull(),
    workspaceId: uuid("workspace_id").notNull(),
    sessionId: uuid("session_id").notNull(),
    turnId: uuid("turn_id").notNull(),
    attemptId: uuid("attempt_id").notNull(),
    executionGeneration: integer("execution_generation").notNull(),
    serverId: text("server_id").notNull(),
    connectionId: uuid("connection_id"),
    connectionGeneration: bigint("connection_generation", { mode: "number" }),
    authorityScope: text("authority_scope"),
    ownerSubjectId: text("owner_subject_id"),
    authorityId: uuid("authority_id"),
    grantId: uuid("grant_id"),
    initiatorKind: text("initiator_kind"),
    initiatorSubjectId: text("initiator_subject_id"),
    initiatingHumanSubjectId: text("initiating_human_subject_id"),
    authorityEpoch: integer("authority_epoch"),
    authorityVisibility: text("authority_visibility"),
    authorityOwnerOrganizationMembershipId: uuid("authority_owner_organization_membership_id"),
    outcome: text("outcome").notNull(),
    denialReason: text("denial_reason"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    attempt: index("connection_use_audit_attempt_idx").on(
      table.workspaceId,
      table.attemptId,
      table.occurredAt,
    ),
    shapeValid: check(
      "connection_use_audit_shape_check",
      sql`octet_length(${table.serverId}) between 1 and 256
        and octet_length(${table.requestDigest}) = 32
        and ${table.executionGeneration} > 0
        and ${table.usePhase} in ('credential_resolution', 'provider_request')
        and ${table.outcome} in ('authorized', 'denied')`,
    ),
  }),
);

export const socialConnections = pgTable(
  "social_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    version: integer("version").notNull().default(1),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    subjectId: text("subject_id"),
    provider: text("provider").notNull(),
    accountHandle: text("account_handle").notNull(),
    accountName: text("account_name"),
    externalAccountId: text("external_account_id"),
    status: text("status").notNull().default("connected"),
    scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
    credentialRef: text("credential_ref"),
    // AES-256-GCM envelope (environment-crypto v1 format) holding the OAuth
    // token bundle. Never exposed through contracts or MCP tools; only the
    // host-side social API client decrypts it.
    credentialEncrypted: text("credential_encrypted"),
    tokenMetadata: jsonb("token_metadata").$type<Record<string, unknown>>().notNull().default({}),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceProviderHandle: uniqueIndex("social_connections_workspace_provider_handle_idx")
      .on(table.workspaceId, table.provider, table.accountHandle)
      .where(sql`${table.subjectId} is null`),
    subjectProviderHandle: uniqueIndex("social_connections_subject_provider_handle_idx")
      .on(table.workspaceId, table.subjectId, table.provider)
      .where(sql`${table.subjectId} is not null`),
    providerStatus: index("social_connections_workspace_provider_status_idx").on(
      table.workspaceId,
      table.provider,
      table.status,
    ),
    subjectProviderStatus: index("social_connections_subject_provider_status_idx").on(
      table.workspaceId,
      table.subjectId,
      table.provider,
      table.status,
    ),
  }),
);

export const socialPosts = pgTable(
  "social_posts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => socialConnections.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    externalPostId: text("external_post_id"),
    url: text("url"),
    authorHandle: text("author_handle"),
    text: text("text").notNull(),
    publishedAt: timestamp("published_at", { withTimezone: true }).notNull(),
    metrics: jsonb("metrics").$type<Record<string, number>>().notNull().default({}),
    raw: jsonb("raw").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    connectionExternalPost: uniqueIndex("social_posts_workspace_connection_external_post_idx").on(
      table.workspaceId,
      table.connectionId,
      table.externalPostId,
    ),
    connectionPublished: index("social_posts_workspace_connection_published_idx").on(
      table.workspaceId,
      table.connectionId,
      table.publishedAt,
    ),
    providerPublished: index("social_posts_workspace_provider_published_idx").on(
      table.workspaceId,
      table.provider,
      table.publishedAt,
    ),
  }),
);
