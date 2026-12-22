import type { DeploymentContract } from "./contract";

export function mcpOauthDeploymentEnabled(env: Record<string, string | undefined>): boolean {
  const normalized = env.OPENGENI_MCP_OAUTH_ENABLED?.trim().toLowerCase();
  return normalized !== undefined && ["true", "1", "yes", "y", "on"].includes(normalized);
}

export function assertMcpOauthDeploymentContract(
  contract: DeploymentContract,
  env: Record<string, string | undefined>,
): void {
  if (!mcpOauthDeploymentEnabled(env)) return;
  if (contract.product.accessMode === "configured") {
    throw new Error(
      "OPENGENI_MCP_OAUTH_ENABLED=true requires managed or local product access mode",
    );
  }
}
