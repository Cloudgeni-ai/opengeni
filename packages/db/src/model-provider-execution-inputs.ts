import { and, eq, inArray, isNull } from "drizzle-orm";
import { readInRlsContext, type Database } from "./database";
import {
  listConnectionsMetadataInScope,
  type ConnectionMetadataWithVerification,
} from "./connection-metadata";
import {
  listWorkspaceProviderCustomModelsByKindInScope,
  type WorkspaceCustomModelProviderKind,
  type WorkspaceProviderCustomModel,
} from "./model-catalog";
import {
  mapOrganizationModelProviderCustomModel,
  type OrganizationModelProviderAuthMethod,
  type OrganizationModelProviderCustomModel,
  type OrganizationModelCatalogProviderKind,
} from "./organization-model-providers";
import {
  listOrganizationCompatibleEndpointsInScope,
  type OrganizationCompatibleEndpointForWorkspace,
} from "./organization-compatible-model-endpoints";
import { isWorkspaceEuOnlyInScope } from "./organization-inference-residency";
import { listOrganizationDeploymentModelListPricesInScope } from "./organization-deployment-model-list-prices";
import type { ConnectedModelListPrice } from "./organization-model-providers";
import { organizationAnthropicApiKeyPool } from "./organization-anthropic-api-keys";
import * as schema from "./schema";

/** Attempt-local read results, never a cross-turn credential or authority cache. */
export type ModelProviderExecutionInputs = {
  /** The scope these inputs were read for. */
  accountId: string;
  workspaceId: string;
  claudeSubscriptionEnabled: boolean;
  loadOrganizationCredentials: boolean;
  /** Whether exhausted organization Anthropic API keys were offered again. */
  recheckExhaustedAnthropicKeys?: boolean;
  workspaceModels: Record<WorkspaceCustomModelProviderKind, WorkspaceProviderCustomModel[]>;
  organizationModels: Record<
    OrganizationModelCatalogProviderKind,
    OrganizationModelProviderCustomModel[]
  >;
  workspaceConnections: ConnectionMetadataWithVerification[];
  encryptedCredentials: Partial<Record<OrganizationModelCatalogProviderKind, string>>;
  /** Azure OpenAI's non-secret resource endpoint, beside its encrypted key. */
  organizationEndpoints: Partial<Record<"azure_openai", string>>;
  /** Azure OpenAI's sign-in method, when it is Microsoft Entra ID instead of a key. */
  organizationAuthMethods: Partial<Record<"azure_openai", OrganizationModelProviderAuthMethod>>;
  /**
   * The organization's OpenAI-compatible endpoints this workspace can use,
   * with their models; each carries its encrypted key when credentials load.
   */
  organizationCompatibleEndpoints: OrganizationCompatibleEndpointForWorkspace[];
  /**
   * The organization's Anthropic API keys when its connection holds several
   * (encrypted, its own key first, without keys refused for lack of
   * credits); null for a single key, or when credentials don't load.
   */
  organizationAnthropicApiKeys: { id: string; credentialEncrypted: string }[] | null;
  /** Whether the workspace is EU-only (`isWorkspaceEuOnly`), read in the same transaction. */
  euOnly: boolean;
  /**
   * The organization's list prices for models the deployment configures but
   * leaves unpriced, by product model id. Usage estimates only. Absent from
   * inputs built elsewhere; the overlay then reads them itself.
   */
  deploymentModelListPrices?: Record<string, NonNullable<ConnectedModelListPrice>>;
};

/**
 * Read the full execution catalog in one scoped transaction. Selected workspace
 * credentials still use the normal live broker and model-access check afterwards.
 * Keep organization model queries unchanged: their row order feeds the catalog.
 *
 * The reads are independent, so they are issued together and the connection
 * pipelines them, one round trip instead of one per read. Every read settles
 * before a failure is raised, and the first failure in read order is thrown.
 */
/**
 * Raise a failure among reads that were in flight together on one
 * transaction. Once one statement fails, the transaction's other statements
 * fail with "current transaction is aborted" (25P02), and one of those may
 * belong to a read listed earlier; the first other failure, in read order, is
 * the cause.
 */
function throwFirstCause(reads: readonly PromiseSettledResult<unknown>[]): void {
  const failures = reads.filter(
    (read): read is PromiseRejectedResult => read.status === "rejected",
  );
  if (failures.length === 0) return;
  throw (failures.find((read) => !transactionAborted(read.reason)) ?? failures[0]!).reason;
}

/** A read that {@link throwFirstCause} found fulfilled. */
function settledValue<T>(read: PromiseSettledResult<T>): T {
  return (read as PromiseFulfilledResult<T>).value;
}

function transactionAborted(error: unknown): boolean {
  let current = error;
  for (let depth = 0; current && typeof current === "object" && depth < 5; depth += 1) {
    if ((current as { code?: unknown }).code === "25P02") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export async function loadModelProviderExecutionInputs(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    claudeSubscriptionEnabled: boolean;
    loadOrganizationCredentials: boolean;
    recheckExhaustedAnthropicKeys?: boolean;
  },
): Promise<ModelProviderExecutionInputs> {
  return await readInRlsContext(db, input, async (scopedDb) => {
    const kinds: WorkspaceCustomModelProviderKind[] = [
      "vercel_gateway",
      "openrouter",
      "opper",
      "anthropic",
      ...(input.claudeSubscriptionEnabled ? ["claude_subscription" as const] : []),
    ];
    // Organization-only kinds: a workspace's own OpenAI or Azure key is a
    // direct connection, not a custom-model provider.
    const organizationKinds = [...kinds, "openai" as const, "azure_openai" as const];
    const [
      euOnlyRead,
      workspaceModelsRead,
      workspaceConnectionsRead,
      organizationModelsRead,
      credentialRowsRead,
      compatibleEndpointsRead,
      deploymentModelListPricesRead,
    ] = await Promise.allSettled([
      isWorkspaceEuOnlyInScope(scopedDb, input),
      listWorkspaceProviderCustomModelsByKindInScope(scopedDb, {
        ...input,
        providerKinds: kinds,
      }),
      listConnectionsMetadataInScope(scopedDb, input.workspaceId, null),
      Promise.allSettled(
        organizationKinds.map(
          async (providerKind) =>
            await scopedDb
              .select()
              .from(schema.organizationModelProviderCustomModels)
              .where(
                and(
                  eq(schema.organizationModelProviderCustomModels.accountId, input.accountId),
                  eq(schema.organizationModelProviderCustomModels.providerKind, providerKind),
                  isNull(schema.organizationModelProviderCustomModels.retiredAt),
                ),
              ),
        ),
      ).then((reads) => {
        throwFirstCause(reads);
        return reads.map(settledValue);
      }),
      (async () =>
        input.loadOrganizationCredentials
          ? await scopedDb
              .select({
                providerKind: schema.organizationModelProviderConnections.providerKind,
                credentialEncrypted:
                  schema.organizationModelProviderConnections.credentialEncrypted,
                endpoint: schema.organizationModelProviderConnections.endpoint,
                authMethod: schema.organizationModelProviderConnections.authMethod,
                version: schema.organizationModelProviderConnections.version,
                apiKeyMembers: schema.organizationModelProviderConnections.apiKeyMembers,
                apiKeyCreditRefusals:
                  schema.organizationModelProviderConnections.apiKeyCreditRefusals,
              })
              .from(schema.organizationModelProviderConnections)
              .where(
                and(
                  eq(schema.organizationModelProviderConnections.accountId, input.accountId),
                  eq(schema.organizationModelProviderConnections.status, "active"),
                  inArray(schema.organizationModelProviderConnections.providerKind, [
                    "vercel_gateway",
                    "openrouter",
                    "opper",
                    "anthropic",
                    "openai",
                    "azure_openai",
                  ]),
                ),
              )
          : [])(),
      listOrganizationCompatibleEndpointsInScope(scopedDb, {
        accountId: input.accountId,
        includeCredentials: input.loadOrganizationCredentials,
      }),
      listOrganizationDeploymentModelListPricesInScope(scopedDb, input),
    ]);
    throwFirstCause([
      euOnlyRead,
      workspaceModelsRead,
      workspaceConnectionsRead,
      organizationModelsRead,
      credentialRowsRead,
      compatibleEndpointsRead,
      deploymentModelListPricesRead,
    ]);
    const euOnly = settledValue(euOnlyRead);
    const workspaceModels = settledValue(workspaceModelsRead);
    const workspaceConnections = settledValue(workspaceConnectionsRead);
    const organizationModels: ModelProviderExecutionInputs["organizationModels"] = {
      vercel_gateway: [],
      openrouter: [],
      opper: [],
      anthropic: [],
      claude_subscription: [],
      openai: [],
      azure_openai: [],
    };
    organizationKinds.forEach((providerKind, index) => {
      organizationModels[providerKind] = settledValue(organizationModelsRead)[index]!.map(
        mapOrganizationModelProviderCustomModel,
      );
    });
    const encryptedCredentials: ModelProviderExecutionInputs["encryptedCredentials"] = {};
    const organizationEndpoints: ModelProviderExecutionInputs["organizationEndpoints"] = {};
    const organizationAuthMethods: ModelProviderExecutionInputs["organizationAuthMethods"] = {};
    let organizationAnthropicApiKeys: ModelProviderExecutionInputs["organizationAnthropicApiKeys"] =
      null;
    for (const row of settledValue(credentialRowsRead)) {
      if (row.providerKind !== "elevenlabs" && row.providerKind !== "openai_compatible") {
        encryptedCredentials[row.providerKind] = row.credentialEncrypted;
      }
      if (row.providerKind === "azure_openai" && row.endpoint) {
        organizationEndpoints.azure_openai = row.endpoint;
      }
      if (row.providerKind === "azure_openai" && row.authMethod !== "api_key") {
        organizationAuthMethods.azure_openai = row.authMethod;
      }
      if (row.providerKind === "anthropic") {
        organizationAnthropicApiKeys = organizationAnthropicApiKeyPool(
          row,
          input.recheckExhaustedAnthropicKeys,
        );
      }
    }
    const organizationCompatibleEndpoints = settledValue(compatibleEndpointsRead);
    return {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      claudeSubscriptionEnabled: input.claudeSubscriptionEnabled,
      loadOrganizationCredentials: input.loadOrganizationCredentials,
      ...(input.recheckExhaustedAnthropicKeys ? { recheckExhaustedAnthropicKeys: true } : {}),
      workspaceModels,
      workspaceConnections,
      organizationModels,
      encryptedCredentials,
      organizationEndpoints,
      organizationAuthMethods,
      organizationCompatibleEndpoints,
      organizationAnthropicApiKeys,
      euOnly,
      deploymentModelListPrices: settledValue(deploymentModelListPricesRead),
    };
  });
}
