import type {
  ChangeConnectorAddressRequest,
  ChangeOrganizationConnectorAddressResponse,
  ConnectorAddressSignIn,
} from "@opengeni/contracts";
import {
  endpointUrlsAfterLeaving,
  getOrganizationConnector,
  organizationConnectorCatalogItem,
  organizationConnectorLogin,
  previousEndpointUrls,
  updateOrganizationConnector,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import {
  assertNoKeyChoice,
  assertPersonalSignInsStay,
  connectorAddressChange,
  connectorKeyAtNewAddress,
  decryptedHeaders,
  type InspectMcpSignIn,
  requireOAuthAtNewAddress,
  sameConnectorOrigin,
} from "./capabilities/change-address";
import { requireCapabilityHeaderEncryption } from "./capabilities/mcp-credentials";
import { opengeniClientMetadataDocumentUrl, storedAutoConnect } from "./mcp-auto-connect";
import {
  type OrganizationConnectorAdministration,
  organizationConnectorChanged,
  organizationConnectorView,
  prepareOrganizationConnectorAccess,
} from "./organization-connectors";

/**
 * Moves an organization's custom MCP server to another address in place, by
 * the rules of a workspace's own one (`changeWorkspaceConnectorAddress`): the
 * same connector and tool names everywhere it reaches, checked before
 * anything is saved, and the organization key goes to a new host only when
 * the admin keeps it. Each person signs in once more.
 */
export async function changeOrganizationConnectorAddress(
  input: OrganizationConnectorAdministration & {
    connectorId: string;
    payload: ChangeConnectorAddressRequest;
    inspectSignIn: InspectMcpSignIn;
  },
): Promise<ChangeOrganizationConnectorAddressResponse> {
  const { payload, settings } = input;
  const scope = { accountId: input.accountId, connectorId: input.connectorId };
  const current = await getOrganizationConnector(input.db, scope, input.authorize);
  if (!current) throw new HTTPException(404, { message: "Organization connector not found" });
  const definition = current.customDefinition;
  if (current.kind !== "mcp" || !definition || "kind" in definition)
    throw new HTTPException(409, {
      message: "Only a custom MCP server your organization added can change its address",
    });
  if (definition.endpointUrl !== payload.currentEndpointUrl) throw organizationConnectorChanged();
  const endpointUrl = connectorAddressChange(definition.endpointUrl, payload.endpointUrl);
  const customDefinition = {
    ...definition,
    endpointUrl,
    previousEndpointUrls: endpointUrlsAfterLeaving(
      previousEndpointUrls(definition),
      definition.endpointUrl,
    ),
  };
  const item = organizationConnectorCatalogItem({ ...current, customDefinition }, null);
  const login = organizationConnectorLogin(current.config);

  let headers: Record<string, string> = {};
  let signIn: ConnectorAddressSignIn = "none";
  if (login === "organization_key") {
    const stored = current.config.headersEncrypted as Record<string, string>;
    const chosen = connectorKeyAtNewAddress(payload, {
      headers: () => decryptedHeaders(requireCapabilityHeaderEncryption(settings), stored),
      sameOrigin: sameConnectorOrigin(definition.endpointUrl, endpointUrl),
    });
    headers = chosen.headers;
    signIn = chosen.outcome;
  } else if (login === "none") {
    assertNoKeyChoice(payload);
  } else {
    assertPersonalSignInsStay(payload);
    await requireOAuthAtNewAddress(input.inspectSignIn, endpointUrl, settings);
    signIn = "sign_in_again";
  }
  const clientId = storedAutoConnect(current.config)?.clientId ?? null;
  const access = await prepareOrganizationConnectorAccess(
    input,
    item,
    login,
    headers,
    // The app at the new address may know Opengeni by another client; a
    // client ID the admin entered is kept, Opengeni's own is chosen again.
    clientId === opengeniClientMetadataDocumentUrl(settings) ? null : clientId,
  );
  const {
    connectionRef: _connectionRef,
    headersEncrypted: _headersEncrypted,
    autoConnect: _autoConnect,
    ...config
  } = current.config;
  const updated = await updateOrganizationConnector(
    input.db,
    scope,
    {
      expectedGeneration: current.generation,
      customDefinition,
      config: { ...config, ...access.config },
      metadata: { ...current.metadata, ...access.metadata },
    },
    input.authorize,
  );
  if (!updated) throw organizationConnectorChanged();
  return { connector: organizationConnectorView(updated, new Map(), settings), signIn };
}
