import type { Settings } from "@opengeni/config";
import type { Database } from "@opengeni/db";
import { AZURE_KEY_VAULT_SCOPE, signAwsRequest } from "@opengeni/runtime";
import {
  CLOUD_SECRET_STORE_KINDS,
  CLOUD_SECRET_STORE_LABELS,
  createCloudSecretStoreProvider,
  restrictToOperations,
  VaultProviderError,
  type CloudSecretStoreKind,
  type CloudSecretStoreRequest,
} from "@opengeni/vaults";
import {
  AwsRoleNotUsableError,
  awsRoleFailureMessage,
  awsWorkspaceCredentials,
  azureIdentitySettings,
  azureWorkspaceAccessToken,
  cloudIdentityFailureIsTransient,
  cloudIdentityFailureMessage,
  enabledWorkspaceAwsRole,
  enabledWorkspaceCloudIdentity,
  gcpIdentitySettings,
  gcpWorkspaceAccessToken,
  workspaceCloudIdentityTrust,
} from "./cloud-identities";
import type {
  ExternalVaultProviderFactories,
  ExternalVaultProviderFactory,
} from "./vaults/external-provider-connections";

/* ----------------------------------------------------------------------------
   Cloud secret stores as external vault providers. A connection names
   regions, key vaults or projects; every request authenticates with the
   cloud identity of the connection's home workspace, issued the same way
   agent commands get it. Nothing secret is stored with the connection.
   Linked vaults follow the ordinary availability controls, so an admin can
   give a key vault to some workspaces and not others.
   -------------------------------------------------------------------------- */

type Cached = { expiresAt: number; value: Promise<unknown> };
// Cloud credentials per workspace and identity settings. A changed, disabled
// or removed identity never reuses an entry: the settings are read first.
const cache = new Map<string, Cached>();
const MAX_CACHE_ENTRIES = 500;
const REUSE_MARGIN_MS = 5 * 60_000;

async function cached<T>(key: string, issue: () => Promise<T & { expiresAt: Date }>): Promise<T> {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.expiresAt - now > REUSE_MARGIN_MS) return (await hit.value) as T;
  const value = issue();
  const entry: Cached = { expiresAt: now + 2 * REUSE_MARGIN_MS, value };
  cache.set(key, entry);
  if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
  try {
    const issued = await value;
    entry.expiresAt = issued.expiresAt.getTime();
    return issued;
  } catch (error) {
    if (cache.get(key) === entry) cache.delete(key);
    throw error;
  }
}

/** A refused identity needs an admin; an unreachable cloud is tried again. */
function notUsable(message: string, error?: unknown): VaultProviderError {
  return new VaultProviderError(
    error !== undefined && cloudIdentityFailureIsTransient(error)
      ? "provider_unavailable"
      : "provider_auth_invalid",
    message,
  );
}

/** Sends one cloud secret store request as the workspace's cloud identity. */
export function workspaceCloudSecretStoreSender(
  db: Database,
  settings: Settings,
  scope: { accountId: string; workspaceId: string },
  kind: CloudSecretStoreKind,
  transport: { fetch?: typeof globalThis.fetch } = {},
): (request: CloudSecretStoreRequest) => Promise<Response> {
  const fetch = transport.fetch ?? globalThis.fetch;
  const label = CLOUD_SECRET_STORE_LABELS[kind];
  const trust = workspaceCloudIdentityTrust(settings, scope);
  const send = (request: CloudSecretStoreRequest, headers: Record<string, string>) =>
    fetch(request.url, {
      method: request.method,
      headers,
      ...(request.body !== undefined ? { body: request.body } : {}),
      redirect: "manual",
      ...(request.signal ? { signal: request.signal } : {}),
    });
  return async (request) => {
    if (kind === "awssecretsmanager") {
      const role = await enabledWorkspaceAwsRole(db, scope);
      if (!role) {
        throw notUsable(
          `${label} uses the workspace's AWS role, and the workspace has no enabled AWS role. An admin sets one in the workspace's cloud identities.`,
        );
      }
      const keys = await cached(
        `aws\u0000${scope.workspaceId}\u0000${JSON.stringify([role.roleArn, role.externalId, role.region, role.federation])}`,
        async () => {
          try {
            const credentials = await awsWorkspaceCredentials(db, settings, scope, role, {
              roleSessionName: `ogvault-${scope.workspaceId.slice(0, 8)}`,
              durationSeconds: 900,
            });
            return {
              ...credentials,
              expiresAt: credentials.expiration ?? new Date(Date.now() + 900_000),
            };
          } catch (error) {
            throw notUsable(
              error instanceof AwsRoleNotUsableError
                ? `Opengeni could not assume the workspace's AWS role ${role.roleArn}: ${error.message}.`
                : awsRoleFailureMessage(role, role.region ?? undefined, error, {
                    ...(trust.issuer ? { issuer: trust.issuer } : {}),
                    subject: trust.subject,
                  }),
              error,
            );
          }
        },
      );
      const headers = await signAwsRequest({
        credentials: keys,
        region: request.aws!.region,
        service: request.aws!.service,
        url: request.url,
        headers: request.headers,
        body: request.body ?? "",
      });
      return send(request, headers);
    }
    const cloud = kind === "azurekeyvault" ? "azure" : "gcp";
    const row = await enabledWorkspaceCloudIdentity(db, scope, cloud);
    if (!row) {
      throw notUsable(
        `${label} uses the workspace's ${cloud === "azure" ? "Azure" : "GCP"} identity, and the workspace has none enabled. An admin sets one in the workspace's cloud identities.`,
      );
    }
    const token = await cached(
      `${cloud}\u0000${scope.workspaceId}\u0000${JSON.stringify(row.settings)}`,
      async () => {
        try {
          return cloud === "azure"
            ? await azureWorkspaceAccessToken(
                db,
                settings,
                scope,
                azureIdentitySettings(row),
                AZURE_KEY_VAULT_SCOPE,
                transport,
              )
            : await gcpWorkspaceAccessToken(
                db,
                settings,
                scope,
                gcpIdentitySettings(row),
                transport,
              );
        } catch (error) {
          throw notUsable(
            cloudIdentityFailureMessage(cloud, error, {
              ...trust,
              ...(cloud === "azure"
                ? { azure: azureIdentitySettings(row) }
                : { gcp: gcpIdentitySettings(row) }),
            }),
            error,
          );
        }
      },
    );
    return send(request, { ...request.headers, authorization: `Bearer ${token.accessToken}` });
  };
}

/**
 * Vault provider factories for AWS Secrets Manager, Azure Key Vault and
 * Google Secret Manager. Register them next to the native adapters in the
 * API and the worker.
 */
export function cloudSecretStoreFactories(
  db: Database,
  settings: Settings,
  transport: { fetch?: typeof globalThis.fetch } = {},
): ExternalVaultProviderFactories {
  const factory =
    (kind: CloudSecretStoreKind): ExternalVaultProviderFactory =>
    async (input) => {
      const credentials = input.credentials;
      if (credentials.provider !== kind) {
        throw new VaultProviderError(
          "provider_unavailable",
          "The configured adapter does not match this connection.",
        );
      }
      if (!input.scope) {
        throw new VaultProviderError(
          "provider_unavailable",
          `${CLOUD_SECRET_STORE_LABELS[kind]} needs the connection's workspace.`,
        );
      }
      // The workspace's identity is never one person's: a personal connection
      // would keep reading through it after they leave the workspace.
      if (input.scope.personal) {
        throw new VaultProviderError(
          "provider_permission_denied",
          `${CLOUD_SECRET_STORE_LABELS[kind]} connects for a workspace or the organization, not as a personal connection.`,
        );
      }
      const vaults =
        "regions" in credentials
          ? credentials.regions
          : "vaults" in credentials
            ? credentials.vaults
            : "projects" in credentials
              ? credentials.projects
              : [];
      const provider = createCloudSecretStoreProvider({
        kind,
        vaults,
        send: workspaceCloudSecretStoreSender(db, settings, input.scope, kind, transport),
      });
      return {
        provider: restrictToOperations(provider, input.operations, "@file:"),
        credentials,
      };
    };
  return Object.fromEntries(CLOUD_SECRET_STORE_KINDS.map((kind) => [kind, factory(kind)]));
}
