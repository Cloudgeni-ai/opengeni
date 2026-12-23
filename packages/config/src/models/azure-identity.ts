import { EVERY_AZURE_OPENAI_RESOURCE } from "../settings/env-values";
import type { Settings } from "../settings/schema";

/** The deployment's own Microsoft Entra identity, from the standard Azure SDK variables. */
export function deploymentAzureEntraCredential(
  settings: Pick<
    Settings,
    | "azureTenantId"
    | "azureClientId"
    | "azureFederatedTokenFile"
    | "azureClientSecret"
    | "azureAuthorityHost"
  >,
): {
  tenantId: string;
  clientId: string;
  federatedTokenFile?: string;
  clientSecret?: string;
  authorityHost?: string;
} | null {
  if (
    !settings.azureTenantId ||
    !settings.azureClientId ||
    !(settings.azureFederatedTokenFile || settings.azureClientSecret)
  )
    return null;
  return {
    tenantId: settings.azureTenantId,
    clientId: settings.azureClientId,
    ...(settings.azureFederatedTokenFile
      ? { federatedTokenFile: settings.azureFederatedTokenFile }
      : { clientSecret: settings.azureClientSecret! }),
    ...(settings.azureAuthorityHost ? { authorityHost: settings.azureAuthorityHost } : {}),
  };
}

/** The identity organization Azure OpenAI connections sign in as when they use the deployment's. */
export type DeploymentAzureOpenAIIdentity =
  | NonNullable<ReturnType<typeof deploymentAzureEntraCredential>>
  | { source: "managed_identity"; clientId?: string };

type DeploymentAzureOpenAIIdentitySettings = Pick<
  Settings,
  | "azureOpenaiDeploymentIdentityEnabled"
  | "azureOpenaiDeploymentIdentityAuth"
  | "azureTenantId"
  | "azureClientId"
  | "azureFederatedTokenFile"
  | "azureClientSecret"
  | "azureAuthorityHost"
>;

/**
 * The identity organizations connected with `entra_deployment_identity`
 * sign in as, or null while the operator doesn't offer one (turned off, or
 * the chosen identity isn't configured). It is the host's managed identity
 * when the operator chose `managed_identity`, otherwise the deployment's
 * Microsoft Entra app; never one in place of the other.
 */
export function deploymentAzureOpenAIIdentityCredential(
  settings: DeploymentAzureOpenAIIdentitySettings,
): DeploymentAzureOpenAIIdentity | null {
  if (settings.azureOpenaiDeploymentIdentityEnabled !== true) return null;
  if (settings.azureOpenaiDeploymentIdentityAuth === "managed_identity")
    return {
      source: "managed_identity",
      ...(settings.azureClientId ? { clientId: settings.azureClientId } : {}),
    };
  return deploymentAzureEntraCredential(settings);
}

/**
 * Whether model calls sign in as the host's Azure managed identity. Then any
 * process on the host that reaches the instance metadata endpoint can get the
 * same tokens, so sandboxes must be kept from it.
 */
export function usesHostManagedAzureIdentity(
  settings: Pick<
    Settings,
    | "openaiProvider"
    | "azureOpenaiAuthMode"
    | "azureOpenaiDeploymentIdentityEnabled"
    | "azureOpenaiDeploymentIdentityAuth"
  >,
): boolean {
  return (
    (settings.openaiProvider === "azure" && settings.azureOpenaiAuthMode === "managed_identity") ||
    (settings.azureOpenaiDeploymentIdentityEnabled &&
      settings.azureOpenaiDeploymentIdentityAuth === "managed_identity")
  );
}

/**
 * Whether the deployment's own identity may serve this organization Azure
 * OpenAI endpoint: true when the operator allowed every resource (`*`, or
 * unset where startup accepts that) or listed this endpoint's resource. An
 * endpoint that names no Azure OpenAI resource is refused while names are
 * listed.
 */
export function deploymentAzureOpenAIIdentityAllowsEndpoint(
  settings: Pick<Settings, "azureOpenaiDeploymentIdentityAllowedResources">,
  endpoint: string | null | undefined,
): boolean {
  const allowed = settings.azureOpenaiDeploymentIdentityAllowedResources;
  if (!allowed || allowed.includes(EVERY_AZURE_OPENAI_RESOURCE)) return true;
  let host: string;
  try {
    host = new URL(endpoint ?? "").hostname.toLowerCase();
  } catch {
    return false;
  }
  const resource = /^([a-z0-9][a-z0-9-]*)\.openai\.azure\.com$/u.exec(host)?.[1];
  return resource !== undefined && allowed.includes(resource);
}

/**
 * Whether organizations may connect Azure OpenAI as this deployment's own
 * identity: the operator turned it on and the identity is configured.
 */
export function azureOpenAIDeploymentIdentityAvailable(
  settings: DeploymentAzureOpenAIIdentitySettings,
): boolean {
  return deploymentAzureOpenAIIdentityCredential(settings) !== null;
}
