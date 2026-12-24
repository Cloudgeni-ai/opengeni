import {
  type ConnectionKind,
  type McpServerConnectionRef,
  type SessionMcpApprovalPolicy,
  SessionMcpApprovalPolicy as SessionMcpApprovalPolicySchema,
} from "@opengeni/contracts";

export function stringArrayConfig(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const values = value.filter(
    (item): item is string => typeof item === "string" && item.trim().length > 0,
  );
  return values.length > 0 ? [...new Set(values.map((item) => item.trim()))] : undefined;
}

export function sessionMcpApprovalPolicyConfig(
  value: unknown,
): SessionMcpApprovalPolicy | undefined {
  const parsed = SessionMcpApprovalPolicySchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Resolve explicit configuration before the provider recommendation. */
export function resolveMcpApprovalRecommendation(
  rawConfigValue: unknown,
  rawMetadataValue: unknown,
): SessionMcpApprovalPolicy | undefined {
  return sessionMcpApprovalPolicyConfig(rawConfigValue ?? rawMetadataValue);
}

/** @deprecated Compatibility alias. Recommendations never impose an approval floor. */
export function requireApprovalWithFloor(
  rawConfigValue: unknown,
  rawMetadataValue: unknown,
  _isGlobalRow: boolean,
): SessionMcpApprovalPolicy | undefined {
  return resolveMcpApprovalRecommendation(rawConfigValue, rawMetadataValue);
}

export function positiveIntegerConfig(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value) && Number(value) > 0) {
    return Number(value);
  }
  return undefined;
}

export function booleanConfig(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export function encryptedHeadersConfig(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0,
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function mcpConnectivityOk(metadata: Record<string, unknown>): boolean {
  const value = metadata.mcpConnectivity;
  return (
    !!value &&
    typeof value === "object" &&
    "status" in value &&
    (value.status === "ok" || value.status === "auth_deferred")
  );
}

export function connectionRefConfig(value: unknown): McpServerConnectionRef | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.providerDomain !== "string" || record.providerDomain.length === 0) {
    return undefined;
  }
  const ref: McpServerConnectionRef = { providerDomain: record.providerDomain };
  if (record.authoritySource === "host") {
    ref.authoritySource = "host";
  }
  if (typeof record.connectionId === "string" && record.connectionId.length > 0) {
    ref.connectionId = record.connectionId;
  }
  if (typeof record.provider === "string" && record.provider.length > 0) {
    ref.provider = record.provider;
  }
  if (
    typeof record.kind === "string" &&
    ["oauth2", "api_key", "app_install", "delegated"].includes(record.kind)
  ) {
    ref.kind = record.kind as ConnectionKind;
  }
  if (Array.isArray(record.scopes)) {
    const scopes = record.scopes.filter(
      (scope): scope is string => typeof scope === "string" && scope.length > 0,
    );
    if (scopes.length > 0) {
      ref.scopes = scopes;
    }
  }
  if (typeof record.resource === "string" && record.resource.length > 0) {
    ref.resource = record.resource;
  }
  if (Array.isArray(record.selectedResources)) {
    const selectedResources = record.selectedResources.flatMap((candidate) => {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
        return [];
      }
      const resource = candidate as Record<string, unknown>;
      return resource.kind === "repository" &&
        typeof resource.id === "string" &&
        resource.id.length > 0
        ? [{ kind: "repository" as const, id: resource.id }]
        : [];
    });
    if (selectedResources.length > 0) {
      ref.selectedResources = selectedResources;
    }
  }
  if (record.subjectScope === "workspace" || record.subjectScope === "subject") {
    ref.subjectScope = record.subjectScope;
  }
  if (
    record.accountSelection === "all_eligible" &&
    record.connectionId === undefined &&
    record.authoritySource !== "host" &&
    record.selectedResources === undefined
  ) {
    ref.accountSelection = "all_eligible";
  }
  return ref;
}

/**
 * Where a custom MCP connector was reached before an admin changed its address
 * in place, oldest first; its catalog row's metadata (or an organization
 * connector's definition) records it, and only the server writes it. The first
 * one is the connector's fixed identity for tool choices that have no
 * connection to belong to.
 */
export const PREVIOUS_ENDPOINT_URLS_KEY = "previousEndpointUrls";

const MAX_PREVIOUS_ENDPOINT_URLS = 20;

export function previousEndpointUrls(record: object | null | undefined): string[] {
  const value = (record as Record<string, unknown> | null | undefined)?.[
    PREVIOUS_ENDPOINT_URLS_KEY
  ];
  return Array.isArray(value)
    ? value.filter((url): url is string => typeof url === "string" && url.length > 0)
    : [];
}

/** Caller-supplied metadata without the server's own record of previous addresses. */
export function withoutPreviousEndpointUrls(
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  const { [PREVIOUS_ENDPOINT_URLS_KEY]: _reserved, ...rest } = metadata;
  return rest;
}

/** The addresses to record when a connector leaves `endpointUrl`; the first is always kept. */
export function endpointUrlsAfterLeaving(previous: readonly string[], endpointUrl: string) {
  if (previous.includes(endpointUrl)) return [...previous];
  const next = [...previous, endpointUrl];
  return next.length <= MAX_PREVIOUS_ENDPOINT_URLS
    ? next
    : [next[0]!, ...next.slice(1 - MAX_PREVIOUS_ENDPOINT_URLS)];
}

export function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36).padStart(7, "0").slice(0, 7);
}
