import type { Settings } from "@opengeni/config";
import type {
  AccessGrant,
  Session,
  SessionMcpCredentialUpdateInput,
  SessionMcpServerInput,
  SessionMcpServerMetadata,
  ToolRef,
} from "@opengeni/contracts";
import {
  type CreateSessionMcpServerInput,
  type UpdateSessionMcpServerCredentialsInput,
  encryptEnvironmentValue,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { requirePermission } from "../../access";
import { requireEnvironmentEncryption } from "../encryption-key";
import { assertNativeMcpConnectionRef } from "../native-mcp-connection-admission";
import { mergeToolRefEager, mergeToolRefs } from "../resources";

const reservedSessionMcpServerIds = new Set(["opengeni", "files", "docs", "codex_apps"]);

const maxSessionMcpCredentialHeaders = 16;

const maxSessionMcpCredentialHeaderValueLength = 4096;

// RFC 9110 field-name token characters.
const sessionMcpCredentialHeaderName = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

type ValidatedSessionMcpServers = {
  runtimeServers: Settings["mcpServers"];
  dbServers: CreateSessionMcpServerInput[];
  metadata: SessionMcpServerMetadata[];
};

export function normalizedSessionMcpCredentialHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  if (!headers) {
    return {};
  }
  const entries = Object.entries(headers)
    .map(([name, value]) => [name.trim(), value] as const)
    .filter(([name]) => name.length > 0);
  if (entries.length > maxSessionMcpCredentialHeaders) {
    throw new HTTPException(422, {
      message: `a session MCP server supports at most ${maxSessionMcpCredentialHeaders} credential headers`,
    });
  }
  const seen = new Set<string>();
  for (const [name, value] of entries) {
    if (!sessionMcpCredentialHeaderName.test(name)) {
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
    if (value.length === 0 || value.length > maxSessionMcpCredentialHeaderValueLength) {
      throw new HTTPException(422, {
        message: `credential header ${name} must be 1-${maxSessionMcpCredentialHeaderValueLength} characters`,
      });
    }
    // RFC 9110 §5.5: field values are HTAB / printable characters.
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000A-\u001F\u007F]/.test(value)) {
      throw new HTTPException(422, {
        message: `credential header ${name} contains forbidden control characters`,
      });
    }
  }
  return Object.fromEntries(entries);
}

function mcpServerConfigFromInput(server: SessionMcpServerInput): Settings["mcpServers"][number] {
  return {
    id: server.id,
    ...(server.name ? { name: server.name } : {}),
    url: server.url,
    ...(server.allowedTools ? { allowedTools: server.allowedTools } : {}),
    ...(server.timeoutMs ? { timeoutMs: server.timeoutMs } : {}),
    cacheToolsList: server.cacheToolsList ?? false,
    ...(server.requireApproval !== undefined ? { requireApproval: server.requireApproval } : {}),
    ...(server.connectionRef ? { connectionRef: server.connectionRef } : {}),
    origin: "customer",
  };
}

function mcpServerConfigFromStoredInput(
  server: CreateSessionMcpServerInput,
): Settings["mcpServers"][number] {
  return {
    id: server.id,
    ...(server.name ? { name: server.name } : {}),
    url: server.url,
    ...(server.allowedTools ? { allowedTools: server.allowedTools } : {}),
    ...(server.timeoutMs ? { timeoutMs: server.timeoutMs } : {}),
    cacheToolsList: server.cacheToolsList ?? false,
    ...(server.requireApproval != null ? { requireApproval: server.requireApproval } : {}),
    ...(server.connectionRef ? { connectionRef: server.connectionRef } : {}),
    origin: "customer",
  };
}

function mcpServerConfigFromMetadata(
  server: SessionMcpServerMetadata,
): Settings["mcpServers"][number] {
  return {
    id: server.id,
    ...(server.name ? { name: server.name } : {}),
    url: server.url,
    cacheToolsList: false,
    requireApproval: server.requireApproval,
    ...(server.connectionRef ? { connectionRef: server.connectionRef } : {}),
    origin: "customer",
  };
}

export function settingsWithSessionMcpServerConfigs(
  settings: Settings,
  servers: Settings["mcpServers"],
): Settings {
  if (servers.length === 0) {
    return settings;
  }
  const sessionIds = new Set(servers.map((server) => server.id));
  return {
    ...settings,
    mcpServers: [...settings.mcpServers.filter((server) => !sessionIds.has(server.id)), ...servers],
  };
}

export function settingsWithSessionMcpServerMetadata(
  settings: Settings,
  servers: SessionMcpServerMetadata[],
): Settings {
  return settingsWithSessionMcpServerConfigs(settings, servers.map(mcpServerConfigFromMetadata));
}

/**
 * Settings that include the servers a chat will attach, so its tool selection
 * may name them, as a session create's does. Validate the servers separately.
 */
export function settingsWithSessionMcpServerInputs(
  settings: Settings,
  servers: Array<Omit<SessionMcpServerInput, "headers">>,
): Settings {
  return settingsWithSessionMcpServerConfigs(settings, servers.map(mcpServerConfigFromInput));
}

/** Session-create MCP server validation, shared by automations that start chats. */
export function validateSessionMcpServersForCreate(
  settings: Settings,
  grant: AccessGrant,
  servers: SessionMcpServerInput[],
  /** An organization agent's own servers: attached without `mcp_servers:attach`. */
  preauthorizedServerIds?: ReadonlySet<string>,
): ValidatedSessionMcpServers {
  if (servers.length === 0) {
    return { runtimeServers: [], dbServers: [], metadata: [] };
  }
  if (!preauthorizedServerIds || servers.some((server) => !preauthorizedServerIds.has(server.id))) {
    requirePermission(grant, "mcp_servers:attach");
  }
  const encryptionKey = servers.some((server) => Object.keys(server.headers ?? {}).length > 0)
    ? requireEnvironmentEncryption(settings)
    : null;
  const existingIds = new Set(settings.mcpServers.map((server) => server.id));
  const seenIds = new Set<string>();
  const runtimeServers: Settings["mcpServers"] = [];
  const dbServers: CreateSessionMcpServerInput[] = [];
  const metadata: SessionMcpServerMetadata[] = [];
  for (const server of servers) {
    assertNativeMcpConnectionRef(server.connectionRef);
    if (seenIds.has(server.id)) {
      throw new HTTPException(422, {
        message: `duplicate session MCP server id: ${server.id}`,
      });
    }
    seenIds.add(server.id);
    if (reservedSessionMcpServerIds.has(server.id) || existingIds.has(server.id)) {
      throw new HTTPException(422, {
        message: `MCP server id already exists: ${server.id}`,
      });
    }
    const headers = normalizedSessionMcpCredentialHeaders(server.headers);
    const headersEncrypted = Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [
        name,
        encryptEnvironmentValue(encryptionKey!, value),
      ]),
    );
    runtimeServers.push(mcpServerConfigFromInput(server));
    dbServers.push({
      id: server.id,
      name: server.name ?? null,
      url: server.url,
      allowedTools: server.allowedTools ?? null,
      timeoutMs: server.timeoutMs ?? null,
      cacheToolsList: server.cacheToolsList ?? false,
      requireApproval: server.requireApproval ?? null,
      connectionRef: server.connectionRef ?? null,
      headersEncrypted,
    });
    metadata.push({
      id: server.id,
      name: server.name ?? null,
      url: server.url,
      headerNames: Object.keys(headersEncrypted).sort(),
      credentialVersion: 1,
      requireApproval: server.requireApproval ?? false,
      connectionRef: server.connectionRef ?? null,
    });
  }
  return { runtimeServers, dbServers, metadata };
}

export function validateInheritedSessionMcpServersForCreate(
  servers: CreateSessionMcpServerInput[],
): ValidatedSessionMcpServers {
  if (servers.length === 0) {
    return { runtimeServers: [], dbServers: [], metadata: [] };
  }
  const seenIds = new Set<string>();
  for (const server of servers) {
    if (seenIds.has(server.id)) {
      throw new HTTPException(422, {
        message: `duplicate inherited session MCP server id: ${server.id}`,
      });
    }
    seenIds.add(server.id);
    if (reservedSessionMcpServerIds.has(server.id)) {
      throw new HTTPException(422, {
        message: `reserved inherited session MCP server id: ${server.id}`,
      });
    }
  }
  // A newly enabled deployment/workspace capability may now reuse an id that
  // belonged to this parent attachment first. Preserve the parent's existing
  // session-overlay precedence instead of making child creation depend on a
  // later workspace setting; settingsWithSessionMcpServerConfigs performs that
  // same overlay for ordinary parent turns.
  return {
    runtimeServers: servers.map(mcpServerConfigFromStoredInput),
    dbServers: servers.map((server) => ({
      ...server,
      headersEncrypted: { ...(server.headersEncrypted ?? {}) },
    })),
    metadata: servers.map((server) => ({
      id: server.id,
      name: server.name ?? null,
      url: server.url,
      headerNames: Object.keys(server.headersEncrypted ?? {}).sort(),
      credentialVersion: 1,
      requireApproval: server.requireApproval ?? false,
      connectionRef: server.connectionRef ?? null,
    })),
  };
}

export function validateSessionMcpCredentialUpdates(input: {
  settings: Settings;
  grant: AccessGrant;
  session: Session;
  updates: SessionMcpCredentialUpdateInput[];
}): UpdateSessionMcpServerCredentialsInput[] {
  if (input.updates.length === 0) {
    return [];
  }
  requirePermission(input.grant, "mcp_servers:attach");
  const encryptionKey = requireEnvironmentEncryption(input.settings);
  const knownIds = new Set(input.session.mcpServers.map((server) => server.id));
  const seenIds = new Set<string>();
  const encryptedUpdates = input.updates.map((update) => {
    if (seenIds.has(update.id)) {
      throw new HTTPException(422, {
        message: `duplicate session MCP credential update id: ${update.id}`,
      });
    }
    seenIds.add(update.id);
    if (!knownIds.has(update.id)) {
      throw new HTTPException(422, {
        message: `unknown session MCP server id: ${update.id}`,
      });
    }
    const headers = normalizedSessionMcpCredentialHeaders(update.headers);
    return {
      id: update.id,
      headersEncrypted: Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [
          name,
          encryptEnvironmentValue(encryptionKey, value),
        ]),
      ),
    };
  });
  return encryptedUpdates;
}

/**
 * A server attached in the same root create request is selected by that
 * attachment. Neither `tools` (an allow-list over the workspace/deployment
 * registry) nor the workspace-default expansion can name it, so without this
 * the attached endpoint was stored but never contacted and the model saw no
 * tools. This grants nothing beyond the attach itself: the caller already
 * passed `mcp_servers:attach` for exactly this endpoint, and the server's own
 * approval policy still governs every call. An explicit ref for the same id
 * wins unchanged so a caller can still mark it `eager` or `optional`; the
 * added ref is strict, exactly like listing `{ kind: "mcp", id }` explicitly.
 * Child creates never reach here: an inherited snapshot keeps the parent's
 * selection and a child may only narrow it.
 */
export function withSameRequestSessionMcpServerTools(
  tools: ToolRef[],
  attachedServers: ReadonlyArray<{ id: string; eager?: ToolRef["eager"] }>,
): ToolRef[] {
  const attachedEager = new Map(
    attachedServers.flatMap((server) => {
      const eager = mergeToolRefEager(server.eager, undefined);
      return eager === undefined ? [] : [[server.id, eager] as const];
    }),
  );
  // An attachment's eager marker joins an explicit ref's own marker; every
  // other explicit marker (optional, allowedTools) is kept exactly.
  const selected = attachedEager.size
    ? tools.map((tool) => {
        const eager = attachedEager.get(tool.id);
        if (eager === undefined) return tool;
        return { ...tool, eager: mergeToolRefEager(tool.eager, eager)! };
      })
    : tools;
  const selectedIds = new Set(selected.map((tool) => tool.id));
  const missing = attachedServers
    .filter((server) => !selectedIds.has(server.id))
    .map((server) => {
      const eager = attachedEager.get(server.id);
      return { kind: "mcp" as const, id: server.id, ...(eager !== undefined ? { eager } : {}) };
    });
  return missing.length === 0 ? selected : mergeToolRefs(selected, missing);
}
