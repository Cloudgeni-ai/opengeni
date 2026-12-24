import type { Settings } from "@opengeni/config";
import type {
  CapabilityCatalogItem,
  ChangeConnectorAddressRequest,
  ChangeConnectorAddressResponse,
  ConnectorAddressSignIn,
  McpServerConnectionRef,
} from "@opengeni/contracts";
import {
  canonicalMcpEndpointUrl,
  microsoftDynamicsAddressProblem,
  microsoftDynamicsProductForMcpUrl,
} from "@opengeni/contracts/microsoft-dynamics";
import {
  ConnectorAddressConflictError,
  type Database,
  decryptEnvironmentValue,
  encryptEnvironmentValue,
  listOrganizationConnectorsReachingWorkspace,
  type McpAddressConnection,
  moveWorkspaceMcpAddress,
  readWorkspaceMcpAddress,
  type WorkspaceMcpAddressState,
} from "@opengeni/db";
import { withOrganizationIntegrationAcquisition } from "@opengeni/db/organization-integration-policy";
import { HTTPException } from "hono/http-exception";
import { assertMcpCredentialContentFlowAllowed } from "../mcp-credential-content-flow";
import { dedicatedMcpIntegrationKey } from "../organization-integration-catalog";
import { requireCatalogItem } from "./catalog";
import { isWorkspaceCustomMcpServer } from "./custom-items";
import {
  assertRequiredMcpCredentialHeaders,
  canonicalDomain,
  normalizedMcpCredentialHeaders,
  requireCapabilityHeaderEncryption,
} from "./mcp-credentials";
import {
  authDeferredMcpConnectivity,
  type McpCapabilityProbe,
  validateMcpCapabilityConnection,
} from "./mcp-probe";

/** How a server says to sign in, asked without any credential. */
export type InspectMcpSignIn = (
  url: string,
  settings: Settings,
) => Promise<{ kind: "oauth2" | "none" | "unknown"; message?: string }>;

type AddressChoice = Pick<ChangeConnectorAddressRequest, "keepSavedSignIn" | "headers">;

type ConnectionChange = Parameters<typeof moveWorkspaceMcpAddress>[2]["connections"][number];

/**
 * Moves a custom MCP server added in this workspace to another address in
 * place. Its id, tool names, tool choices, installer and connections stay, so
 * chats keep working from their next turn. The new address is checked before
 * anything is saved, and everything is saved together.
 *
 * A saved credential goes to the new address only when that is safe or
 * chosen: a key when scheme, host and port stay or the admin keeps it, a
 * shared OAuth sign-in only when the admin keeps it. Otherwise a shared
 * account signs in again on the same connection, and its stored credential
 * stays bound to the old address. An admin never moves anyone's own sign-in:
 * each person signs in once more.
 */
export async function changeWorkspaceConnectorAddress(input: {
  db: Database;
  accountId: string;
  workspaceId: string;
  settings: Settings;
  capabilityId: string;
  subjectId: string;
  payload: ChangeConnectorAddressRequest;
  inspectSignIn: InspectMcpSignIn;
  probeMcpServer?: McpCapabilityProbe | undefined;
}): Promise<ChangeConnectorAddressResponse> {
  const { db, settings, payload } = input;
  const scope = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    capabilityId: input.capabilityId,
  };
  const item = await requireCatalogItem(db, input.workspaceId, settings, input.capabilityId);
  const servedByOrganization = (
    await listOrganizationConnectorsReachingWorkspace(db, input.workspaceId)
  ).some((connector) => connector.capabilityId === input.capabilityId);
  if (servedByOrganization)
    throw new HTTPException(409, {
      message: "Your organization serves this server here; an organization admin moves it",
    });
  if (!isWorkspaceCustomMcpServer(item, input.workspaceId))
    throw new HTTPException(409, {
      message: "Only a custom MCP server added in this workspace can change its address",
    });
  const current = await readWorkspaceMcpAddress(db, scope);
  if (!current)
    throw new HTTPException(409, { message: "This connector has no server address to change" });
  if (current.endpointUrl !== payload.currentEndpointUrl) throw changedConflict();
  const endpointUrl = connectorAddressChange(current.endpointUrl, payload.endpointUrl);
  const moved: CapabilityCatalogItem = { ...item, endpointUrl, mcpUrl: endpointUrl };

  const signIn = await signInAtNewAddress(input, current, moved, endpointUrl);
  try {
    await withOrganizationIntegrationAcquisition(
      db,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      ["custom:mcp"],
      async (tx) =>
        await moveWorkspaceMcpAddress(tx, scope, {
          expected: current,
          endpointUrl,
          installation: signIn.installation,
          connections: signIn.connections,
        }),
    );
  } catch (error) {
    if (error instanceof ConnectorAddressConflictError) throw changedConflict();
    throw error;
  }
  return { capabilityId: input.capabilityId, endpointUrl, signIn: signIn.outcome };
}

/** The new address, once it is one a custom connector may move to; 422 otherwise. */
export function connectorAddressChange(currentUrl: string, requestedUrl: string): string {
  const refuse = (message: string): never => {
    throw new HTTPException(422, { message });
  };
  const problem = microsoftDynamicsAddressProblem(requestedUrl);
  if (problem) refuse(problem);
  if (!/^https?:$/u.test(new URL(requestedUrl).protocol))
    refuse("A connector's address starts with https://");
  if (requestedUrl === currentUrl) refuse("The connector is already at this address");
  for (const url of [currentUrl, requestedUrl])
    if (
      dedicatedMcpIntegrationKey(url) ||
      microsoftDynamicsProductForMcpUrl(canonicalMcpEndpointUrl(url))
    )
      refuse(
        url === currentUrl
          ? "This service has its own sign-in, so its address can't be changed"
          : "This address belongs to a service with its own connector; add that one instead",
      );
  return requestedUrl;
}

/** Same scheme, host and port: a key sent to one is known to the other. */
export function sameConnectorOrigin(left: string, right: string): boolean {
  return new URL(left).origin === new URL(right).origin;
}

/**
 * The key a key-based connector uses at its new address: the new one, or the
 * saved one when its host stays or the admin keeps it. Refused (422) before
 * anything is sent when the admin has to choose.
 */
export function connectorKeyAtNewAddress(
  choice: AddressChoice,
  saved: { headers: () => Record<string, string>; sameOrigin: boolean },
): { headers: Record<string, string>; outcome: "kept" | "replaced" } {
  if (choice.headers) {
    const headers = normalizedMcpCredentialHeaders(choice.headers);
    if (!headers) throw new HTTPException(422, { message: "Enter the new key" });
    return { headers, outcome: "replaced" };
  }
  if (choice.keepSavedSignIn ?? saved.sameOrigin)
    return { headers: saved.headers(), outcome: "kept" };
  throw new HTTPException(422, {
    message:
      "The saved key was not sent to the new address. Send keepSavedSignIn: true to use it there, or a new key in headers.",
  });
}

/** The new address answers with its own OAuth sign-in; 422 otherwise. Sends no credential. */
export async function requireOAuthAtNewAddress(
  inspect: InspectMcpSignIn,
  endpointUrl: string,
  settings: Settings,
): Promise<void> {
  const found = await inspect(endpointUrl, settings);
  if (found.kind === "oauth2") return;
  throw new HTTPException(422, {
    message:
      found.kind === "none"
        ? "The server at the new address has no sign-in, but this connector signs in with OAuth. Nothing was changed."
        : `${found.message ?? "Could not determine how to sign in at the new address."} Nothing was changed.`,
  });
}

export function assertNoKeyChoice(choice: AddressChoice): void {
  if (choice.headers)
    throw new HTTPException(422, { message: "This connector doesn't sign in with a key" });
}

export function assertPersonalSignInsStay(choice: AddressChoice): void {
  assertNoKeyChoice(choice);
  if (choice.keepSavedSignIn)
    throw new HTTPException(422, {
      message:
        "Each person signs in to this connector with their own account, so only they can sign in at the new address",
    });
}

type SignInAtNewAddress = {
  installation: Parameters<typeof moveWorkspaceMcpAddress>[2]["installation"];
  connections: ConnectionChange[];
  outcome: ConnectorAddressSignIn;
};

async function signInAtNewAddress(
  input: Parameters<typeof changeWorkspaceConnectorAddress>[0],
  current: WorkspaceMcpAddressState,
  item: CapabilityCatalogItem,
  endpointUrl: string,
): Promise<SignInAtNewAddress> {
  const { settings, payload } = input;
  const installation = current.installation;
  // Never turned on: only its entry has an address, and turning it on checks it.
  if (!installation) return { installation: null, connections: [], outcome: "none" };
  const probe = async (headers: Record<string, string> | null) => {
    await assertMcpCredentialContentFlowAllowed(input.db, {
      target: { accountId: input.accountId, workspaceId: input.workspaceId },
      url: endpointUrl,
      headers,
    });
    return await validateMcpCapabilityConnection(
      item,
      input.probeMcpServer,
      headers ?? undefined,
      settings,
      undefined,
      "was not changed",
    );
  };
  const ref = installation.connectionRef;
  if (!ref) {
    const stored = installation.headersEncrypted;
    if (!stored) {
      assertNoKeyChoice(payload);
      return {
        installation: { config: installation.config, connectivity: await probe(null) },
        connections: [],
        outcome: "none",
      };
    }
    const key = requireCapabilityHeaderEncryption(settings);
    const chosen = connectorKeyAtNewAddress(payload, {
      headers: () => decryptedHeaders(key, stored),
      sameOrigin: sameConnectorOrigin(current.endpointUrl, endpointUrl),
    });
    assertRequiredMcpCredentialHeaders(item, chosen.headers, null);
    return {
      installation: {
        config: {
          ...installation.config,
          headersEncrypted: Object.fromEntries(
            Object.entries(chosen.headers).map(([name, value]) => [
              name,
              encryptEnvironmentValue(key, value),
            ]),
          ),
        },
        connectivity: await probe(chosen.headers),
      },
      connections: [],
      outcome: chosen.outcome,
    };
  }

  if (ref.authoritySource === "host" || !["oauth2", "api_key", undefined].includes(ref.kind))
    throw new HTTPException(409, {
      message:
        "This connector's sign-in is managed elsewhere, so its address can't be changed here",
    });
  const kinds = new Set(current.connections.map((connection) => connection.kind));
  const kind = ref.kind ?? (kinds.size === 1 ? [...kinds][0] : undefined);
  const providerDomain = sameHost(current.endpointUrl, endpointUrl)
    ? ref.providerDomain
    : providerDomainFor(kind, endpointUrl);
  const config = {
    ...installation.config,
    connectionRef: {
      ...(installation.config.connectionRef as McpServerConnectionRef),
      providerDomain,
      ...(ref.resource ? { resource: endpointUrl } : {}),
    },
  };

  if (ref.subjectScope === "subject") {
    assertPersonalSignInsStay(payload);
    if (kind === "oauth2")
      await requireOAuthAtNewAddress(input.inspectSignIn, endpointUrl, settings);
    return {
      installation: { config, connectivity: authDeferredMcpConnectivity() },
      connections: [],
      outcome: "sign_in_again",
    };
  }
  if (current.connectionUsedElsewhere)
    throw new HTTPException(409, {
      message:
        "Another connector in this workspace uses the same connection. Give one of them its own connection first.",
    });
  // The connection was removed: whoever connects it next does so at the new address.
  if (current.connections.length === 0) {
    if (kind === "oauth2")
      await requireOAuthAtNewAddress(input.inspectSignIn, endpointUrl, settings);
    return {
      installation: { config, connectivity: authDeferredMcpConnectivity() },
      connections: [],
      outcome: "sign_in_again",
    };
  }
  const key = requireCapabilityHeaderEncryption(settings);
  const move = { input, current, endpointUrl, providerDomain, key };
  if (kind === "oauth2" && current.connections.every((row) => row.kind === "oauth2")) {
    assertNoKeyChoice(payload);
    await requireOAuthAtNewAddress(input.inspectSignIn, endpointUrl, settings);
    return {
      installation: { config, connectivity: authDeferredMcpConnectivity() },
      connections: current.connections.map((connection) => movedOAuthConnection(move, connection)),
      outcome: payload.keepSavedSignIn ? "kept" : "sign_in_again",
    };
  }
  if (kind !== "api_key" || !current.connections.every((row) => row.kind === "api_key"))
    throw new HTTPException(409, {
      message: "This connector's sign-in can't be moved; reconnect it first",
    });
  if (payload.headers && current.connections.length > 1)
    throw new HTTPException(422, {
      message: "This connector uses several shared keys, so one new key can't replace them",
    });
  let connectivity = authDeferredMcpConnectivity();
  let outcome: ConnectorAddressSignIn = "kept";
  const connections: ConnectionChange[] = [];
  for (const connection of current.connections) {
    const credential = storedCredential(key, connection);
    const chosen = connectorKeyAtNewAddress(payload, {
      headers: () => keyHeaders(credential),
      sameOrigin: sameConnectorOrigin(boundAddress(connection, current.endpointUrl), endpointUrl),
    });
    outcome = chosen.outcome;
    const { credentialSource, credentialReferences, ...metadata } = connection.metadata;
    const replaced = chosen.outcome === "replaced";
    // A key kept in a vault has only its references here: nothing to check with.
    const references = !replaced && credentialSource !== undefined;
    if (!references) connectivity = await probe(chosen.headers);
    connections.push({
      connectionId: connection.id,
      expectedVersion: connection.version,
      providerDomain,
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify(replaced ? { headers: chosen.headers } : credential),
      ),
      oauthClient: connection.oauthClient,
      metadata: {
        ...metadata,
        ...(references ? { credentialSource, credentialReferences } : {}),
        mcpUrl: endpointUrl,
        ...(metadata.resource === undefined ? {} : { resource: endpointUrl }),
      },
      ...(replaced ? { status: "active" as const } : {}),
      updatedBySubjectId: input.subjectId,
    });
  }
  return { installation: { config, connectivity }, connections, outcome };
}

function movedOAuthConnection(
  move: {
    input: Parameters<typeof changeWorkspaceConnectorAddress>[0];
    current: WorkspaceMcpAddressState;
    endpointUrl: string;
    providerDomain: string;
    key: Uint8Array;
  },
  connection: McpAddressConnection,
): ConnectionChange {
  const { endpointUrl, key } = move;
  const credential = storedCredential(key, connection);
  const kept = move.input.payload.keepSavedSignIn === true;
  return {
    connectionId: connection.id,
    expectedVersion: connection.version,
    providerDomain: move.providerDomain,
    credentialEncrypted: encryptEnvironmentValue(
      key,
      JSON.stringify({
        ...credential,
        // What the broker checks before it sends the token anywhere. A sign-in
        // the admin did not keep stays bound to where it was made.
        mcp_url: kept
          ? endpointUrl
          : (credential.mcp_url ?? boundAddress(connection, move.current.endpointUrl)),
        ...(kept && credential.resource !== undefined ? { resource: endpointUrl } : {}),
      }),
    ),
    oauthClient: connection.oauthClient,
    accountIdentityKey: null,
    // Signing in again on this connection starts from an account not known
    // yet: the old server's account facts would refuse the new server's.
    metadata: kept
      ? {
          ...connection.metadata,
          mcpUrl: endpointUrl,
          ...(connection.metadata.resource === undefined ? {} : { resource: endpointUrl }),
        }
      : {
          mcpUrl: endpointUrl,
          resource: endpointUrl,
          oauthDiscovery: connection.metadata.oauthDiscovery ?? {},
        },
    ...(kept ? {} : { status: "needs_reauth" as const }),
    updatedBySubjectId: move.input.subjectId,
  };
}

function changedConflict(): HTTPException {
  return new HTTPException(409, {
    message: "This connector changed since it was loaded; reload before changing its address",
  });
}

function sameHost(left: string, right: string): boolean {
  return new URL(left).hostname === new URL(right).hostname;
}

/** As a new sign-in there records it: OAuth without `www.`, a key by exact host. */
function providerDomainFor(kind: string | undefined, url: string): string {
  const host = new URL(url).hostname;
  return kind === "api_key" ? host : canonicalDomain(host);
}

/** Where a connection's credential was meant to go, whatever the connector says now. */
function boundAddress(connection: McpAddressConnection, endpointUrl: string): string {
  const bound = connection.metadata.mcpUrl;
  if (typeof bound === "string" && URL.canParse(bound)) return bound;
  // Not bound to one address: the broker sends it to its provider's host only.
  const provider = connection.providerDomain.toLowerCase();
  const host = new URL(endpointUrl).hostname;
  return host === provider || host.endsWith(`.${provider}`) ? endpointUrl : `https://${provider}/`;
}

export function decryptedHeaders(
  key: Uint8Array,
  stored: Record<string, string>,
): Record<string, string> {
  try {
    return Object.fromEntries(
      Object.entries(stored).map(([name, value]) => [name, decryptEnvironmentValue(key, value)]),
    );
  } catch {
    throw unreadableCredential();
  }
}

function storedCredential(
  key: Uint8Array,
  connection: McpAddressConnection,
): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(decryptEnvironmentValue(key, connection.credentialEncrypted));
    if (value && typeof value === "object" && !Array.isArray(value))
      return value as Record<string, unknown>;
  } catch {
    // Reported below: the reason could name the stored value.
  }
  throw unreadableCredential();
}

function unreadableCredential(): HTTPException {
  return new HTTPException(422, {
    message: "The saved sign-in could not be read; connect it again before changing the address",
  });
}

/** The request headers a stored key is sent as, in either stored shape. */
function keyHeaders(credential: Record<string, unknown>): Record<string, string> {
  if (!Array.isArray(credential.placements)) return stringRecord(credential.headers);
  const placements = credential.placements as Record<string, unknown>[];
  if (placements.some((placement) => placement.carrier !== "header")) throw unreadableCredential();
  return stringRecord(
    Object.fromEntries(
      placements.map(({ name, value, prefix }) => [name, `${prefix ?? ""}${value}`]),
    ),
  );
}

function stringRecord(value: unknown): Record<string, string> {
  const entries = Object.entries(value && typeof value === "object" ? value : {});
  if (entries.length === 0 || entries.some(([, entry]) => typeof entry !== "string"))
    throw unreadableCredential();
  return Object.fromEntries(entries) as Record<string, string>;
}
