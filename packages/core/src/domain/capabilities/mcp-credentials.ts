import {
  type EnvironmentsEncryptionKey,
  type Settings,
  environmentsEncryptionKeyring,
} from "@opengeni/config";
import type {
  AccessGrant,
  CapabilityCatalogItem,
  ConnectionMetadata,
  EnableCapabilityRequest,
  McpServerConnectionRef,
} from "@opengeni/contracts";
import {
  type Database,
  decryptEnvironmentValue,
  getConnectionMetadata,
  getStoredCapabilityHeaderCiphertext,
  listConnectionsMetadata,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { catalogProviderDomain } from "../nango-integrations";
import { assertNativeMcpConnectionRef } from "../native-mcp-connection-admission";
import { listOwnConnectionMetadata } from "../own-connection-metadata";

const maxMcpCredentialHeaders = 16;

const maxMcpCredentialHeaderValueLength = 4096;

// RFC 9110 field-name token characters.
const mcpCredentialHeaderName = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/**
 * Resolves the plaintext credential headers an MCP enable should use: the
 * validated headers from the request when provided, otherwise headers stored
 * encrypted by a previous enable (so re-enabling never requires re-pasting
 * credentials). Returns null when neither exists.
 */
export async function resolveMcpCredentialHeaders(
  input: {
    db: Database;
    workspaceId: string;
    settings: Settings;
    payload: EnableCapabilityRequest;
  },
  item: CapabilityCatalogItem,
): Promise<Record<string, string> | null> {
  const provided = normalizedMcpCredentialHeaders(input.payload.headers);
  if (provided) {
    // Validate the key is configured before probing so a misconfigured
    // deployment fails fast instead of after a successful remote probe.
    requireCapabilityHeaderEncryption(input.settings);
    return provided;
  }
  const storedCiphertext = await getStoredCapabilityHeaderCiphertext(
    input.db,
    input.workspaceId,
    item.id,
  );
  if (!storedCiphertext) {
    return null;
  }
  const key = requireCapabilityHeaderEncryption(input.settings);
  try {
    return Object.fromEntries(
      Object.entries(storedCiphertext).map(([name, value]) => [
        name,
        decryptEnvironmentValue(key, value),
      ]),
    );
  } catch {
    throw new HTTPException(422, {
      message: `stored credential headers for "${item.name}" could not be decrypted; supply them again in the enable request "headers" field`,
    });
  }
}

export function normalizedMcpCredentialHeaders(
  headers: Record<string, string>,
): Record<string, string> | null {
  const entries = Object.entries(headers)
    .map(([name, value]) => [name.trim(), value] as const)
    .filter(([name]) => name.length > 0);
  if (entries.length === 0) {
    return null;
  }
  if (entries.length > maxMcpCredentialHeaders) {
    throw new HTTPException(422, {
      message: `an MCP capability supports at most ${maxMcpCredentialHeaders} credential headers`,
    });
  }
  const seen = new Set<string>();
  for (const [name, value] of entries) {
    if (!mcpCredentialHeaderName.test(name)) {
      throw new HTTPException(422, {
        message: `invalid credential header name: ${name}`,
      });
    }
    const lower = name.toLowerCase();
    if (seen.has(lower)) {
      throw new HTTPException(422, {
        message: `duplicate credential header name: ${name}`,
      });
    }
    seen.add(lower);
    if (value.length === 0 || value.length > maxMcpCredentialHeaderValueLength) {
      throw new HTTPException(422, {
        message: `credential header ${name} must be 1-${maxMcpCredentialHeaderValueLength} characters`,
      });
    }
    // RFC 9110 §5.5: field values are HTAB / printable characters — reject
    // all other control characters (they would also fail at the HTTP client).
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000A-\u001F\u007F]/.test(value)) {
      throw new HTTPException(422, {
        message: `credential header ${name} contains forbidden control characters`,
      });
    }
  }
  return Object.fromEntries(entries);
}

export async function validateMcpCapabilityConnectionRef(
  input: { db: Database; grant: AccessGrant; workspaceId: string; settings: Settings },
  item: CapabilityCatalogItem,
  ref: McpServerConnectionRef,
): Promise<McpServerConnectionRef> {
  const subjectScope = ref.subjectScope ?? "workspace";
  const normalized: McpServerConnectionRef = {
    providerDomain: ref.providerDomain.trim(),
    subjectScope,
    ...(ref.connectionId ? { connectionId: ref.connectionId } : {}),
    ...(ref.accountSelection ? { accountSelection: ref.accountSelection } : {}),
    ...(ref.authoritySource === "host" ? { authoritySource: "host" as const } : {}),
    ...(ref.provider ? { provider: ref.provider.trim() } : {}),
    ...(ref.kind ? { kind: ref.kind } : {}),
    ...(ref.scopes ? { scopes: uniqueStrings(ref.scopes) } : {}),
    ...(ref.resource ? { resource: ref.resource } : {}),
    ...(ref.selectedResources
      ? {
          selectedResources: ref.selectedResources.map((resource) => ({
            ...resource,
          })),
        }
      : {}),
  };
  if (!normalized.providerDomain) {
    throw new HTTPException(422, {
      message: "connectionRef.providerDomain is required",
    });
  }
  if (!item.endpointUrl || !item.runtime.mcpServerId) {
    throw new HTTPException(422, {
      message:
        "MCP capabilities need a remote streamable HTTP endpoint before they can use a connectionRef",
    });
  }
  if (normalized.authoritySource === "host") {
    assertNativeMcpConnectionRef(normalized);
    return normalized;
  }

  let connection: ConnectionMetadata | null = normalized.connectionId
    ? await getConnectionMetadata(
        input.db,
        input.workspaceId,
        normalized.connectionId,
        input.grant.subjectId,
      )
    : null;
  if (
    !connection &&
    !normalized.connectionId &&
    (subjectScope === "subject" || normalized.accountSelection === "all_eligible")
  ) {
    const visible = await listConnectionsMetadata(
      input.db,
      input.workspaceId,
      input.grant.subjectId,
    );
    connection =
      visible.find(
        (candidate) =>
          candidate.subjectId === (subjectScope === "subject" ? input.grant.subjectId : null) &&
          candidate.providerDomain === normalized.providerDomain &&
          (!normalized.kind || candidate.kind === normalized.kind) &&
          candidate.status === "active",
      ) ?? null;
  }
  if (!connection && subjectScope === "subject") {
    // A personal account follows its owner: it may have been connected from
    // another of their workspaces and is still the same, usable connection.
    const own = await listOwnConnectionMetadata(input.db, {
      accountId: input.grant.accountId,
      workspaceId: input.workspaceId,
      subjectId: input.grant.subjectId,
      reach: "anywhere",
      includeInactive: true,
    });
    connection =
      own.find((candidate) =>
        normalized.connectionId
          ? candidate.id === normalized.connectionId
          : candidate.providerDomain === normalized.providerDomain &&
            (!normalized.kind || candidate.kind === normalized.kind) &&
            candidate.status === "active",
      ) ?? null;
  }
  if (!connection) {
    // "Each person signs in": every person's own account is resolved when
    // they use it, so turning the server on needs no account of the caller's
    // own. Only for the server's own provider, and only a plain OAuth ref.
    if (isPerPersonOAuthRefForItem(item, normalized))
      // Stored as each person's sign-in records it, so their rows match.
      return {
        ...normalized,
        kind: "oauth2",
        providerDomain: catalogProviderDomain(canonicalDomain(normalized.providerDomain)),
      };
    throw new HTTPException(422, {
      message: "connectionRef does not reference a visible active connection",
    });
  }
  if (
    (subjectScope === "subject" && connection.subjectId !== input.grant.subjectId) ||
    (subjectScope === "workspace" && connection.subjectId !== null)
  ) {
    throw new HTTPException(422, {
      message: `connectionRef does not reference a ${subjectScope}-owned connection`,
    });
  }
  if (connection.status !== "active") {
    throw new HTTPException(422, {
      message: `connectionRef.connectionId is not active (${connection.status})`,
    });
  }
  if (connection.providerDomain !== normalized.providerDomain) {
    throw new HTTPException(422, {
      message: "connectionRef.providerDomain does not match the referenced connection",
    });
  }
  if (normalized.kind && connection.kind !== normalized.kind) {
    throw new HTTPException(422, {
      message: "connectionRef.kind does not match the referenced connection",
    });
  }
  if (subjectScope === "subject") {
    // A Nango connection of a native Google connector enables the same
    // catalog identity; the runtime picks the backend (docs/nango.md).
    const genericSubjectRef = {
      ...normalized,
      providerDomain: catalogProviderDomain(normalized.providerDomain),
      kind: connection.kind,
    };
    delete genericSubjectRef.connectionId;
    return genericSubjectRef;
  }
  return normalized;
}

export function canonicalDomain(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^www\./u, "");
}

function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

/**
 * The "each person signs in" reference for this server, stored as each
 * person's own sign-in records it, or null when the server has no sign-in of
 * its own to offer (an API-key or credential-free catalog connector).
 */
export function perPersonOAuthRefForItem(
  item: CapabilityCatalogItem,
): McpServerConnectionRef | null {
  if (item.authKind === "api_key" || item.authKind === "none") return null;
  const domain = item.providerDomain ?? hostOf(item.mcpUrl ?? item.endpointUrl);
  if (!domain) return null;
  const ref: McpServerConnectionRef = {
    providerDomain: canonicalDomain(domain),
    kind: "oauth2",
    subjectScope: "subject",
  };
  return isPerPersonOAuthRefForItem(item, ref) ? ref : null;
}

/**
 * A per-person OAuth reference for this exact server: no account id, no
 * account selection or resources, and the provider is the server itself
 * (its catalog provider domain or its endpoint host). Each person's own
 * account for that provider is resolved when they use it.
 */
function isPerPersonOAuthRefForItem(
  item: CapabilityCatalogItem,
  ref: McpServerConnectionRef,
): boolean {
  if (
    ref.subjectScope !== "subject" ||
    ref.kind !== "oauth2" ||
    ref.connectionId ||
    ref.accountSelection ||
    ref.authoritySource === "host" ||
    ref.selectedResources
  )
    return false;
  const domain = canonicalDomain(ref.providerDomain);
  return [item.providerDomain, hostOf(item.mcpUrl ?? item.endpointUrl)].some(
    (candidate) => typeof candidate === "string" && canonicalDomain(candidate) === domain,
  );
}

export function assertRequiredMcpCredentialHeaders(
  item: CapabilityCatalogItem,
  headers: Record<string, string> | null,
  connectionRef: McpServerConnectionRef | null,
): void {
  if (connectionRef) {
    return;
  }
  const required = requiredCapabilityHeaders(item.metadata);
  const names = new Set(Object.keys(headers ?? {}).map((name) => name.toLowerCase()));
  const missing = required.filter((name) => !names.has(name.toLowerCase()));
  if (missing.length > 0) {
    throw new HTTPException(422, {
      message: `MCP capability "${item.name}" requires credential header(s) ${missing.join(", ")}; pass them in the enable request "headers" field`,
    });
  }
  if (item.authModel && names.size === 0) {
    throw new HTTPException(422, {
      message: `MCP capability "${item.name}" requires credentials; pass them in the enable request "headers" field`,
    });
  }
}

export function requiredCapabilityHeaders(metadata: Record<string, unknown>): string[] {
  const value = metadata.requiredHeaders;
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((name): name is string => typeof name === "string" && name.trim().length > 0)
    .map((name) => name.trim());
}

export function requireCapabilityHeaderEncryption(settings: Settings): EnvironmentsEncryptionKey {
  const key = environmentsEncryptionKeyring(settings);
  if (!key) {
    throw new HTTPException(503, {
      message: "MCP credential headers require OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY",
    });
  }
  return key;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}
