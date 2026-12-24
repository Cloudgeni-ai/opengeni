import type { McpServerConnectionRef } from "@opengeni/config";
import type { ConnectionMetadata } from "@opengeni/contracts";
import {
  isNangoProviderDomain,
  nangoDestinationAllowed,
  nangoIntegrationKeyFromProviderDomain,
  nangoToolsMcpUrl,
  nativeNangoIntegrationByKey,
} from "@opengeni/contracts/nango";
import { OFFICIAL_SLACK_MCP_URL, normalizeSlackScopes } from "@opengeni/contracts/slack-rest-mcp";
import { connectionScopeKey } from "../connection-scopes";
import {
  canonicalHttpUrl,
  canonicalResource,
  destinationHostMatchesProvider,
  isBusinessCentralApiDestination,
  isDataverseWebApiDestination,
  isFinanceOperationsDataDestination,
  isNangoDriveReadDestination,
  isOfficialDriveRestDestination,
  isOfficialGmailRestDestination,
  isOfficialGoogleCalendarRestDestination,
  isOfficialSlackRestDestination,
} from "./destinations";
import { OFFICIAL_GMAIL_MCP_RESOURCE } from "./types";
import { type ConnectionCredentialForBroker } from "./oauth-refresh";
import { nonEmptyText } from "@opengeni/contracts/values";

export function connectionBindingMatches(
  cred: Pick<ConnectionCredentialForBroker, "providerDomain" | "kind" | "credential" | "metadata">,
  ref: McpServerConnectionRef,
  destinationUrl: string,
): boolean {
  if (cred.providerDomain.toLowerCase() !== ref.providerDomain.toLowerCase()) return false;
  if (ref.kind && cred.kind !== ref.kind) return false;
  if (isNangoProviderDomain(cred.providerDomain))
    return nangoConnectionBindingMatches(cred, ref, destinationUrl);

  const credential = cred.credential as Record<string, unknown>;
  const metadata = cred.metadata as Record<string, unknown>;
  const boundMcpUrl = nonEmptyText(credential.mcp_url) ?? nonEmptyText(metadata.mcpUrl);
  const destination = canonicalHttpUrl(destinationUrl);
  if (!destination) return false;
  if (boundMcpUrl) {
    const binding = canonicalHttpUrl(boundMcpUrl);
    if (
      !binding ||
      (destination !== binding &&
        !(
          binding === "https://drivemcp.googleapis.com/mcp/v1" &&
          isOfficialDriveRestDestination(destination, ref)
        ) &&
        !(
          binding === canonicalHttpUrl(OFFICIAL_GMAIL_MCP_RESOURCE) &&
          isOfficialGmailRestDestination(destination, ref)
        ) &&
        !(
          binding === "https://calendarmcp.googleapis.com/mcp/v1" &&
          isOfficialGoogleCalendarRestDestination(destination, ref)
        ) &&
        !(
          binding === canonicalHttpUrl(OFFICIAL_SLACK_MCP_URL) &&
          isOfficialSlackRestDestination(destination, ref)
        ) &&
        !isDataverseWebApiDestination(destination, binding, ref) &&
        !isBusinessCentralApiDestination(destination, binding, ref) &&
        !isFinanceOperationsDataDestination(destination, binding, ref))
    ) {
      return false;
    }
  } else if (!destinationHostMatchesProvider(destination, cred.providerDomain)) {
    // Legacy/manual API-key rows may predate mcpUrl metadata. They are still
    // host-bound to their canonical provider domain, never usable as an
    // arbitrary bearer/header source for an unrelated MCP destination.
    return false;
  }
  if (cred.kind !== "oauth2") return true;
  const boundResource = nonEmptyText(credential.resource) ?? nonEmptyText(metadata.resource);
  if (ref.resource) {
    if (!boundResource) return false;
    if (canonicalResource(ref.resource) !== canonicalResource(boundResource)) return false;
  }
  return true;
}

/** Credential-free preflight only. Physical requests still resolve credentials
 * and enforce their binding, current status and accepted-use authority. */
export function connectionMetadataMatchesBinding(
  connection: ConnectionMetadata,
  ref: McpServerConnectionRef,
  destinationUrl: string,
): boolean {
  return (
    connectionBindingMatches({ ...connection, credential: {} }, ref, destinationUrl) &&
    missingRequestedScopes(ref.scopes, connection.grantedScopes, connection.providerDomain)
      .length === 0
  );
}

export function missingRequestedScopes(
  requested: string[] | undefined,
  granted: string[],
  providerDomain: string,
): string[] {
  if (!requested?.length) {
    return [];
  }
  const actual =
    providerDomain.toLowerCase() === "slack.com" ? normalizeSlackScopes(granted) : granted;
  const grantedSet = new Set(actual.map((scope) => connectionScopeKey(providerDomain, scope)));
  return requested.filter((scope) => !grantedSet.has(connectionScopeKey(providerDomain, scope)));
}

/**
 * A Nango connection binds to its integration's exact provider destinations
 * (Google bridges) or to its own synthetic tool-bridge identity (config-only
 * integrations). A native and a Nango connection never satisfy each other's
 * reference because their provider domains differ.
 */
function nangoConnectionBindingMatches(
  cred: Pick<ConnectionCredentialForBroker, "providerDomain" | "kind" | "metadata">,
  ref: McpServerConnectionRef,
  destinationUrl: string,
): boolean {
  const key = nangoIntegrationKeyFromProviderDomain(cred.providerDomain);
  if (!key || cred.kind !== "oauth2" || ref.subjectScope !== "subject") return false;
  const destination = canonicalHttpUrl(destinationUrl);
  if (!destination) return false;
  const native = nativeNangoIntegrationByKey(key);
  if (native) {
    if (destination === canonicalHttpUrl(native.mcpUrl)) return true;
    if (!nangoDestinationAllowed(native.destinations, destination)) return false;
    // The same exact routes the native grant may reach, nothing broader.
    const nativeRef = { ...ref, providerDomain: native.nativeProviderDomain };
    if (native.integrationKey === "gmail")
      return isOfficialGmailRestDestination(destination, nativeRef);
    if (native.integrationKey === "google-calendar")
      return isOfficialGoogleCalendarRestDestination(destination, nativeRef);
    return (
      isOfficialDriveRestDestination(destination, nativeRef) ||
      isNangoDriveReadDestination(destination)
    );
  }
  return destination === canonicalHttpUrl(nangoToolsMcpUrl(key));
}
