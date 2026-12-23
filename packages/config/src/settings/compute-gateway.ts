import type { Settings } from "./schema";
import { resolveRelayTokenSecret } from "./signing-secrets";

/** Whether this deployment serves the compute agent gateway: the control service API
 * it reads link keys from and the gateway's own URL are both configured. */
export function computeGatewayConfigured(settings: Settings): boolean {
  return Boolean(settings.computeApiUrl && settings.computeApiKey && settings.computeLinkUrl);
}

/** Everything a deployment must configure before a compute sandbox can work,
 * as human-readable problems; empty when it is ready. Checked at boot when
 * compute is the deployment backend, and whenever a compute client is built,
 * so a session that selects compute fails clearly instead of half-creating. */
export function computeSettingsIssues(settings: Settings): string[] {
  const issues: string[] = [];
  if (!settings.computeApiUrl) issues.push("OPENGENI_COMPUTE_API_URL is required");
  if (!settings.computeApiKey) issues.push("OPENGENI_COMPUTE_API_KEY is required");
  if (
    settings.computeApiUrl &&
    !["local", "test"].includes(settings.environment) &&
    !settings.computeApiUrl.startsWith("https://")
  ) {
    issues.push("OPENGENI_COMPUTE_API_URL must use https outside local/test");
  }
  const linkUrl = settings.computeLinkUrl;
  if (!linkUrl) {
    issues.push("OPENGENI_COMPUTE_LINK_URL is required");
  } else if (
    !linkUrl.startsWith("wss://") &&
    !(["local", "test"].includes(settings.environment) && linkUrl.startsWith("ws://"))
  ) {
    issues.push("OPENGENI_COMPUTE_LINK_URL must be a wss:// URL (ws:// only in local/test)");
  }
  if (!settings.selfhostedRelayUrl || !resolveRelayTokenSecret(settings)) {
    issues.push(
      "OPENGENI_SELFHOSTED_RELAY_URL and the relay token secret are required (terminal, desktop and ports)",
    );
  }
  if (
    settings.computeMemoryRequestMib !== undefined &&
    settings.computeMemoryRequestMib > settings.computeMemoryMib
  ) {
    issues.push("OPENGENI_COMPUTE_MEMORY_REQUEST_MIB must not exceed OPENGENI_COMPUTE_MEMORY_MIB");
  }
  if (
    settings.computeCpuRequestMillis !== undefined &&
    settings.computeCpuRequestMillis > settings.computeVcpus * 1000
  ) {
    issues.push(
      "OPENGENI_COMPUTE_CPU_REQUEST_MILLIS must not exceed OPENGENI_COMPUTE_VCPUS * 1000",
    );
  }
  return issues;
}
