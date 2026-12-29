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
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { managedAccounts } from "./accounts";
import { workspaces } from "./workspaces";

export const deploymentModelCatalog = pgTable(
  "deployment_model_catalog",
  {
    singleton: boolean("singleton").primaryKey().notNull().default(true),
    document: jsonb("document").$type<unknown>().notNull(),
    version: bigint("version", { mode: "number" }).notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    singletonCheck: check("deployment_model_catalog_singleton_chk", sql`${table.singleton}`),
    documentCheck: check(
      "deployment_model_catalog_document_chk",
      sql`jsonb_typeof(${table.document}) = 'object'`,
    ),
    versionCheck: check("deployment_model_catalog_version_chk", sql`${table.version} > 0`),
  }),
);

export const workspaceGatewayCustomModels = pgTable(
  "workspace_gateway_custom_models",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    providerKind: text("provider_kind")
      .$type<"vercel_gateway" | "openrouter" | "anthropic" | "claude_subscription" | "opper">()
      .notNull(),
    upstreamModelId: text("upstream_model_id").notNull(),
    label: text("label"),
    /** The model's own live definition (`ModelDefinitionSchema`), validated before it is stored. */
    definition: jsonb("definition").$type<Record<string, unknown>>(),
    version: integer("version").notNull().default(1),
    createOperationId: uuid("create_operation_id").notNull(),
    createRequestHash: text("create_request_hash").notNull(),
    deleteOperationId: uuid("delete_operation_id"),
    deleteRequestHash: text("delete_request_hash"),
    createdBySubjectId: text("created_by_subject_id").notNull(),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    workspaceAccountFk: foreignKey({
      name: "workspace_gateway_custom_models_workspace_account_fk",
      columns: [table.workspaceId, table.accountId],
      foreignColumns: [workspaces.id, workspaces.accountId],
    }).onDelete("cascade"),
    workspaceUpstream: uniqueIndex("workspace_gateway_custom_models_workspace_upstream_uq")
      .on(table.workspaceId, table.providerKind, table.upstreamModelId)
      .where(sql`${table.retiredAt} is null`),
    createOperation: uniqueIndex("workspace_gateway_custom_models_create_operation_uq").on(
      table.workspaceId,
      table.providerKind,
      table.createOperationId,
    ),
    deleteOperation: uniqueIndex("workspace_gateway_custom_models_delete_operation_uq")
      .on(table.workspaceId, table.providerKind, table.deleteOperationId)
      .where(sql`${table.deleteOperationId} is not null`),
    providerKindCheck: check(
      "workspace_gateway_custom_models_provider_kind_chk",
      sql`${table.providerKind} in ('vercel_gateway', 'openrouter', 'anthropic', 'claude_subscription', 'opper')`,
    ),
    upstreamCheck: check(
      "workspace_gateway_custom_models_upstream_chk",
      sql`octet_length(${table.upstreamModelId}) between 1 and 238 and ${table.upstreamModelId} ~ '^[!-~]+$' and ${table.upstreamModelId} !~ '[|]'`,
    ),
    labelCheck: check(
      "workspace_gateway_custom_models_label_chk",
      sql`${table.label} is null or (octet_length(${table.label}) between 1 and 128 and ${table.label} !~ '[\r\n|]')`,
    ),
    actorCheck: check(
      "workspace_gateway_custom_models_actor_chk",
      sql`octet_length(${table.createdBySubjectId}) between 1 and 1024`,
    ),
    versionCheck: check("workspace_gateway_custom_models_version_chk", sql`${table.version} > 0`),
    definitionCheck: check(
      "workspace_gateway_custom_models_definition_chk",
      sql`${table.definition} is null or jsonb_typeof(${table.definition}) = 'object'`,
    ),
    createHashCheck: check(
      "workspace_gateway_custom_models_create_hash_chk",
      sql`${table.createRequestHash} ~ '^[a-f0-9]{64}$'`,
    ),
    deleteReceiptCheck: check(
      "workspace_gateway_custom_models_delete_receipt_chk",
      sql`(${table.deleteOperationId} is null and ${table.deleteRequestHash} is null) or (${table.deleteOperationId} is not null and ${table.deleteRequestHash} ~ '^[a-f0-9]{64}$' and ${table.retiredAt} is not null)`,
    ),
  }),
);

export const organizationModelProviderConnections = pgTable(
  "organization_model_provider_connections",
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
    providerKind: text("provider_kind")
      .$type<
        | "vercel_gateway"
        | "openrouter"
        | "anthropic"
        | "claude_subscription"
        | "opper"
        | "elevenlabs"
        | "openai"
        | "azure_openai"
        | "openai_compatible"
      >()
      .notNull(),
    status: text("status").$type<"active" | "revoked">().notNull().default("active"),
    credentialEncrypted: text("credential_encrypted").notNull(),
    /**
     * Non-secret base URL: Azure OpenAI's `https://<resource>.openai.azure.com/openai/v1`,
     * or an OpenAI-compatible endpoint's base URL; null for every other kind.
     */
    endpoint: text("endpoint"),
    /** OpenAI-compatible endpoints only: the API format they follow. */
    compatibleApi: text("compatible_api").$type<"chat" | "responses">(),
    /** OpenAI-compatible endpoints only: an optional display name. */
    label: text("label"),
    /** OpenAI-compatible endpoints only: how requests carry the key; null means a bearer. */
    compatibleAuthHeader: text("compatible_auth_header").$type<
      "authorization_bearer" | "api_key_header"
    >(),
    /** OpenAI-compatible endpoints only: the `api-version` query parameter; null for none. */
    compatibleApiVersion: text("compatible_api_version"),
    /**
     * Anthropic API connections only: the organization's further API keys.
     * The connection's own key is the first member.
     */
    apiKeyMembers: jsonb("api_key_members").$type<StoredAnthropicApiKeyMember[]>(),
    /**
     * Anthropic API connections only: member id to the time Anthropic refused
     * that key for lack of credits (the connection's own key is
     * `primary-v<version>`).
     */
    apiKeyCreditRefusals: jsonb("api_key_credit_refusals").$type<Record<string, string>>(),
    /** How the connection signs in; Microsoft Entra ID methods are Azure OpenAI only. */
    authMethod: text("auth_method")
      .$type<OrganizationModelProviderAuthMethod>()
      .notNull()
      .default("api_key"),
    version: integer("version").notNull().default(1),
    operationId: uuid("operation_id").notNull(),
    requestHash: text("request_hash").notNull(),
    updatedBySubjectId: text("updated_by_subject_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    // One connection per kind, except OpenAI-compatible endpoints (several each).
    accountProvider: uniqueIndex("organization_model_provider_connections_account_provider_uq")
      .on(table.accountId, table.providerKind)
      .where(sql`${table.providerKind} <> 'openai_compatible'`),
    idAccount: unique("organization_model_provider_connections_id_account_key").on(
      table.id,
      table.accountId,
    ),
    operation: uniqueIndex("organization_model_provider_connections_operation_uq").on(
      table.accountId,
      table.providerKind,
      table.operationId,
    ),
    providerKindCheck: check(
      "organization_model_provider_connections_provider_kind_chk",
      sql`${table.providerKind} in ('vercel_gateway', 'openrouter', 'anthropic', 'claude_subscription', 'opper', 'elevenlabs', 'openai', 'azure_openai', 'openai_compatible')`,
    ),
    statusCheck: check(
      "organization_model_provider_connections_status_chk",
      sql`${table.status} in ('active', 'revoked')`,
    ),
    versionCheck: check(
      "organization_model_provider_connections_version_chk",
      sql`${table.version} > 0`,
    ),
    requestHashCheck: check(
      "organization_model_provider_connections_request_hash_chk",
      sql`${table.requestHash} ~ '^[a-f0-9]{64}$'`,
    ),
    actorCheck: check(
      "organization_model_provider_connections_actor_chk",
      sql`octet_length(${table.updatedBySubjectId}) between 1 and 1024`,
    ),
    endpointCheck: check(
      "organization_model_provider_connections_endpoint_chk",
      sql`(${table.providerKind} in ('azure_openai', 'openai_compatible')) = (${table.endpoint} is not null) and (${table.endpoint} is null or (${table.providerKind} = 'azure_openai' and ${table.endpoint} ~ '^https://[a-z0-9-]+\\.openai\\.azure\\.com/openai/v1$') or (${table.providerKind} = 'openai_compatible' and octet_length(${table.endpoint}) between 8 and 2048 and ${table.endpoint} ~ '^https?://[!-~]+$'))`,
    ),
    compatibleApiCheck: check(
      "organization_model_provider_connections_compatible_api_chk",
      sql`(${table.providerKind} = 'openai_compatible') = (${table.compatibleApi} is not null) and (${table.compatibleApi} is null or ${table.compatibleApi} in ('chat', 'responses'))`,
    ),
    labelCheck: check(
      "organization_model_provider_connections_label_chk",
      sql`${table.label} is null or (${table.providerKind} = 'openai_compatible' and octet_length(${table.label}) between 1 and 128 and ${table.label} !~ '[\r\n|]')`,
    ),
    authMethodCheck: check(
      "organization_model_provider_connections_auth_method_chk",
      sql`${table.authMethod} in ('api_key', 'entra_client_secret', 'entra_deployment_identity') and (${table.authMethod} = 'api_key' or ${table.providerKind} = 'azure_openai')`,
    ),
    apiKeyMembersCheck: check(
      "organization_model_provider_connections_api_key_members_chk",
      sql`${table.apiKeyMembers} is null or (${table.providerKind} = 'anthropic' and jsonb_typeof(${table.apiKeyMembers}) = 'array' and jsonb_array_length(${table.apiKeyMembers}) <= 63)`,
    ),
    apiKeyRefusalsCheck: check(
      "organization_model_provider_connections_api_key_refusals_chk",
      sql`${table.apiKeyCreditRefusals} is null or (${table.providerKind} = 'anthropic' and jsonb_typeof(${table.apiKeyCreditRefusals}) = 'object')`,
    ),
  }),
);

/** One further API key of an organization's Anthropic API connection. */
export type StoredAnthropicApiKeyMember = {
  id: string;
  label: string;
  credentialEncrypted: string;
  credentialDigest: string;
  anthropicOrganizationId: string | null;
  createdAt: string;
  createdBySubjectId: string;
};

export const organizationModelProviderConnectionOperations = pgTable(
  "organization_model_provider_connection_operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    providerKind: text("provider_kind")
      .$type<
        | "vercel_gateway"
        | "openrouter"
        | "anthropic"
        | "claude_subscription"
        | "opper"
        | "elevenlabs"
        | "openai"
        | "azure_openai"
      >()
      .notNull(),
    operationId: uuid("operation_id").notNull(),
    requestHash: text("request_hash").notNull(),
    resultStatus: text("result_status").$type<"active" | "revoked">().notNull(),
    resultVersion: integer("result_version").notNull(),
    resultEndpoint: text("result_endpoint"),
    resultAuthMethod: text("result_auth_method")
      .$type<OrganizationModelProviderAuthMethod>()
      .notNull()
      .default("api_key"),
    resultCreatedAt: timestamp("result_created_at", {
      withTimezone: true,
    }).notNull(),
    resultUpdatedAt: timestamp("result_updated_at", {
      withTimezone: true,
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    operation: uniqueIndex("organization_model_provider_connection_operations_operation_uq").on(
      table.accountId,
      table.providerKind,
      table.operationId,
    ),
    providerKindCheck: check(
      "organization_model_provider_connection_operations_provider_kind_chk",
      sql`${table.providerKind} in ('vercel_gateway', 'openrouter', 'anthropic', 'claude_subscription', 'opper', 'elevenlabs', 'openai', 'azure_openai')`,
    ),
    resultStatusCheck: check(
      "organization_model_provider_connection_operations_result_status_chk",
      sql`${table.resultStatus} in ('active', 'revoked')`,
    ),
    resultVersionCheck: check(
      "organization_model_provider_connection_operations_result_version_chk",
      sql`${table.resultVersion} > 0`,
    ),
    requestHashCheck: check(
      "organization_model_provider_connection_operations_request_hash_chk",
      sql`${table.requestHash} ~ '^[a-f0-9]{64}$'`,
    ),
    endpointCheck: check(
      "organization_model_provider_connection_operations_endpoint_chk",
      sql`(${table.providerKind} = 'azure_openai') = (${table.resultEndpoint} is not null) and (${table.resultEndpoint} is null or ${table.resultEndpoint} ~ '^https://[a-z0-9-]+\\.openai\\.azure\\.com/openai/v1$')`,
    ),
    authMethodCheck: check(
      "organization_model_provider_connection_operations_auth_chk",
      sql`${table.resultAuthMethod} in ('api_key', 'entra_client_secret', 'entra_deployment_identity') and (${table.resultAuthMethod} = 'api_key' or ${table.providerKind} = 'azure_openai')`,
    ),
  }),
);

/** How an organization model provider connection signs in. */
export type OrganizationModelProviderAuthMethod =
  | "api_key"
  | "entra_client_secret"
  | "entra_deployment_identity";

export const organizationModelProviderCustomModels = pgTable(
  "organization_model_provider_custom_models",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => managedAccounts.id, { onDelete: "cascade" }),
    providerKind: text("provider_kind")
      .$type<
        | "vercel_gateway"
        | "openrouter"
        | "anthropic"
        | "claude_subscription"
        | "opper"
        | "openai"
        | "azure_openai"
        | "openai_compatible"
      >()
      .notNull(),
    /** OpenAI-compatible endpoints only: the endpoint connection serving this model. */
    connectionId: uuid("connection_id"),
    upstreamModelId: text("upstream_model_id").notNull(),
    label: text("label"),
    /** OpenAI-compatible endpoint models only: accepted reasoning levels, lowest first. */
    reasoningEfforts: text("reasoning_efforts")
      .array()
      .$type<("none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max")[]>(),
    /** OpenAI-compatible endpoint models only: the declared default level. */
    defaultReasoningEffort: text("default_reasoning_effort").$type<
      "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
    >(),
    /**
     * OpenAI, Azure OpenAI and OpenAI-compatible models only: the catalogue
     * model whose list rate prices this model's usage estimates (an Azure
     * deployment's base model). Null when unknown or `list_pricing` is set.
     */
    priceBasisModelId: text("price_basis_model_id"),
    /** The administrator's own list rate for the model, in USD micros per 1M tokens. */
    listPricing: jsonb("list_pricing").$type<ConnectedModelListPricing>(),
    /**
     * Azure OpenAI deployments priced from `priceBasisModelId` only: how the
     * deployment is deployed, which sets its rate. Null means Global Standard.
     */
    priceBasisAzureDeployment: text(
      "price_basis_azure_deployment",
    ).$type<ConnectedModelAzureDeployment>(),
    /**
     * `chat` for a model agents and chat completions use; `embedding`
     * (OpenAI and Azure OpenAI only) for a model that only serves embeddings.
     */
    kind: text("kind").$type<"chat" | "embedding">().notNull().default("chat"),
    /** The model's own live definition (`ModelDefinitionSchema`), validated before it is stored. */
    definition: jsonb("definition").$type<Record<string, unknown>>(),
    version: integer("version").notNull().default(1),
    createOperationId: uuid("create_operation_id").notNull(),
    createRequestHash: text("create_request_hash").notNull(),
    deleteOperationId: uuid("delete_operation_id"),
    deleteRequestHash: text("delete_request_hash"),
    createdBySubjectId: text("created_by_subject_id").notNull(),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    accountUpstream: uniqueIndex("organization_model_provider_custom_models_active_uq")
      .on(
        table.accountId,
        table.providerKind,
        sql`coalesce(${table.connectionId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
        table.upstreamModelId,
      )
      .where(sql`${table.retiredAt} is null`),
    connection: index("organization_model_provider_custom_models_connection_idx")
      .on(table.connectionId)
      .where(sql`${table.connectionId} is not null`),
    connectionReference: foreignKey({
      name: "organization_model_provider_custom_models_connection_fk",
      columns: [table.connectionId, table.accountId],
      foreignColumns: [
        organizationModelProviderConnections.id,
        organizationModelProviderConnections.accountId,
      ],
    }).onDelete("cascade"),
    connectionCheck: check(
      "organization_model_provider_custom_models_connection_chk",
      sql`(${table.providerKind} = 'openai_compatible') = (${table.connectionId} is not null)`,
    ),
    reasoningCheck: check(
      "organization_model_provider_custom_models_reasoning_chk",
      sql`(${table.reasoningEfforts} is null) = (${table.defaultReasoningEffort} is null) and (${table.reasoningEfforts} is null or (${table.providerKind} = 'openai_compatible' and cardinality(${table.reasoningEfforts}) between 1 and 7 and ${table.reasoningEfforts} <@ array['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']::text[] and ${table.defaultReasoningEffort} = any (${table.reasoningEfforts})))`,
    ),
    createOperation: uniqueIndex(
      "organization_model_provider_custom_models_create_operation_uq",
    ).on(table.accountId, table.providerKind, table.createOperationId),
    deleteOperation: uniqueIndex("organization_model_provider_custom_models_delete_operation_uq")
      .on(table.accountId, table.providerKind, table.deleteOperationId)
      .where(sql`${table.deleteOperationId} is not null`),
    providerKindCheck: check(
      "organization_model_provider_custom_models_provider_kind_chk",
      sql`${table.providerKind} in ('vercel_gateway', 'openrouter', 'anthropic', 'claude_subscription', 'opper', 'openai', 'azure_openai', 'openai_compatible')`,
    ),
    upstreamCheck: check(
      "organization_model_provider_custom_models_upstream_chk",
      sql`octet_length(${table.upstreamModelId}) between 1 and 238 and ${table.upstreamModelId} ~ '^[!-~]+$' and ${table.upstreamModelId} !~ '[|]'`,
    ),
    labelCheck: check(
      "organization_model_provider_custom_models_label_chk",
      sql`${table.label} is null or (octet_length(${table.label}) between 1 and 128 and ${table.label} !~ '[\r\n|]')`,
    ),
    versionCheck: check(
      "organization_model_provider_custom_models_version_chk",
      sql`${table.version} > 0`,
    ),
    actorCheck: check(
      "organization_model_provider_custom_models_actor_chk",
      sql`octet_length(${table.createdBySubjectId}) between 1 and 1024`,
    ),
    createHashCheck: check(
      "organization_model_provider_custom_models_create_hash_chk",
      sql`${table.createRequestHash} ~ '^[a-f0-9]{64}$'`,
    ),
    deleteReceiptCheck: check(
      "organization_model_provider_custom_models_delete_receipt_chk",
      sql`(${table.deleteOperationId} is null and ${table.deleteRequestHash} is null) or (${table.deleteOperationId} is not null and ${table.deleteRequestHash} ~ '^[a-f0-9]{64}$' and ${table.retiredAt} is not null)`,
    ),
    definitionCheck: check(
      "organization_model_provider_custom_models_definition_chk",
      sql`${table.definition} is null or jsonb_typeof(${table.definition}) = 'object'`,
    ),
    listPriceCheck: check(
      "organization_model_provider_custom_models_list_price_chk",
      sql`(${table.priceBasisModelId} is null or ${table.listPricing} is null) and ((${table.priceBasisModelId} is null and ${table.listPricing} is null) or ${table.providerKind} in ('openai', 'azure_openai', 'openai_compatible')) and (${table.priceBasisModelId} is null or (octet_length(${table.priceBasisModelId}) between 1 and 256 and ${table.priceBasisModelId} ~ '^[!-~]+$')) and (${table.listPricing} is null or jsonb_typeof(${table.listPricing}) = 'object')`,
    ),
    azureDeploymentCheck: check(
      "organization_model_provider_custom_models_azure_deployment_chk",
      sql`${table.priceBasisAzureDeployment} is null or (${table.providerKind} = 'azure_openai' and ${table.priceBasisAzureDeployment} in ('global', 'data_zone_us', 'data_zone_eu', 'regional'))`,
    ),
    kindCheck: check(
      "organization_model_provider_custom_models_kind_chk",
      sql`${table.kind} in ('chat', 'embedding') and (${table.kind} = 'chat' or ${table.providerKind} in ('openai', 'azure_openai'))`,
    ),
  }),
);

/** An administrator's own list rate for a connected model, in USD micros per 1M tokens. */
export type ConnectedModelListPricing = {
  inputMicrosPerMillionTokens: number;
  cachedInputMicrosPerMillionTokens?: number | undefined;
  cacheWriteMicrosPerMillionTokens?: number | undefined;
  outputMicrosPerMillionTokens: number;
};

/** How an Azure OpenAI deployment priced like a catalogue model is deployed. */
export type ConnectedModelAzureDeployment = "global" | "data_zone_us" | "data_zone_eu" | "regional";
