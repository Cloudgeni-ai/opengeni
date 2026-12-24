import type { Settings } from "@opengeni/config";
import { ConnectorAttachmentTransferError } from "../connector-attachments";
import type {
  PrefixedMcpConnectorAttachmentAuthority,
  PrepareToolsOptions,
} from "../tools/prepare-tools-options";
import { publishAuthNeeded } from "./auth-needed";
import { mcpToolConnectionKey, resolveConnectionForRequest } from "./connection-broker";

export function buildConnectorAttachmentAuthority(
  config: Settings["mcpServers"][number],
  options: PrepareToolsOptions,
  resolvedMcpToolConnectionIds: Map<string, string>,
  destinationUrl: string,
  frozenLocalConnectionId?: string,
): PrefixedMcpConnectorAttachmentAuthority | undefined {
  const connectionRef = config.connectionRef;
  if (!connectionRef?.provider) return undefined;
  const materializeConnectorAttachments = options.materializeConnectorAttachments;
  if (!materializeConnectorAttachments) return undefined;
  return {
    expectedProvider: connectionRef.provider,
    connectionIdForOperation: (operationId) =>
      frozenLocalConnectionId ??
      resolvedMcpToolConnectionIds.get(mcpToolConnectionKey(config.id, operationId)),
    releaseOperation: (operationId) => {
      if (!frozenLocalConnectionId) {
        resolvedMcpToolConnectionIds.delete(mcpToolConnectionKey(config.id, operationId));
      }
    },
    authorizeAndMaterialize: async (input) => {
      const revalidated = await resolveConnectionForRequest(
        options,
        config.id,
        connectionRef,
        destinationUrl,
        input.toolName,
        false,
      );
      if (revalidated.status === "auth_needed") {
        await publishAuthNeeded(options, {
          serverId: config.id,
          toolName: input.toolName,
          providerDomain: revalidated.providerDomain,
          ...(revalidated.provider
            ? { provider: revalidated.provider }
            : connectionRef.provider
              ? { provider: connectionRef.provider }
              : {}),
          reason: revalidated.reason,
          ...(revalidated.connectionId
            ? { connectionId: revalidated.connectionId }
            : connectionRef.connectionId
              ? { connectionId: connectionRef.connectionId }
              : {}),
          ...(revalidated.authoritySource === "host" || connectionRef.authoritySource === "host"
            ? { authoritySource: "host" as const }
            : {}),
          ...(revalidated.scopes
            ? { scopes: revalidated.scopes }
            : connectionRef.scopes
              ? { scopes: connectionRef.scopes }
              : {}),
          ...(revalidated.resource
            ? { resource: revalidated.resource }
            : connectionRef.resource
              ? { resource: connectionRef.resource }
              : {}),
          ...(revalidated.selectedResources
            ? { selectedResources: revalidated.selectedResources }
            : connectionRef.selectedResources
              ? { selectedResources: connectionRef.selectedResources }
              : {}),
          ...(revalidated.authorizationUrl
            ? { authorizationUrl: revalidated.authorizationUrl }
            : {}),
          ...(options.subjectId ? { subjectId: options.subjectId } : {}),
        });
        throw new ConnectorAttachmentTransferError();
      }
      if (
        revalidated.connectionId !== input.connectionId ||
        (revalidated.expiresAt instanceof Date && revalidated.expiresAt.getTime() <= Date.now())
      ) {
        throw new ConnectorAttachmentTransferError();
      }
      return await materializeConnectorAttachments({
        ...input,
        ...(revalidated.authorizeProviderRequest
          ? { authorizeProviderRequest: revalidated.authorizeProviderRequest }
          : {}),
      });
    },
  };
}
