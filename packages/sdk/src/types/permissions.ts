// --- Access, workspaces, API keys -------------------------------------------

export const KNOWN_PERMISSIONS = [
  "account:read",
  "account:admin",
  "members:manage",
  "workspace:create",
  "billing:read",
  "billing:manage",
  "workspace:read",
  "workspace:admin",
  "sessions:create",
  "sessions:read",
  "sessions:control",
  // sandbox workspace (mirror of @opengeni/contracts Permission). stream:view is
  // strictly broader than sessions:read (un-redacted pixels); stream:control is
  // the never-granted-v1 raw-input plane; stream:acknowledge is the secret-leak
  // consent gate.
  "stream:view",
  "stream:control",
  "stream:acknowledge",
  "files:upload",
  "files:read",
  "files:write",
  "terminal:attach",
  "documents:manage",
  "documents:search",
  "scheduled_tasks:manage",
  "scheduled_tasks:run",
  "github:manage",
  "github:use",
  "api_keys:manage",
  "usage_allowances:manage",
  "connections:read",
  "connections:write",
  "connections:personal",
  "capabilities:manage",
  "environments:manage",
  "environments:use",
  "variable-sets:list",
  "variable-sets:read",
  "variable-sets:write",
  "variable-sets:manage",
  "variable-sets:attach",
  "variable-sets:use",
  "secrets:list",
  "secrets:read",
  "secrets:write",
  "secrets:personal",
  "secrets:use",
  "mcp_servers:attach",
  "codemode:call",
  "goals:manage",
  "enrollments:read",
  "enrollments:manage",
  "rigs:use",
  "rigs:manage",
  "artifacts:read",
  "artifacts:publish",
  "agents:read",
  "agents:manage",
  "tool_credentials:write",
] as const;

export type KnownPermission = (typeof KNOWN_PERMISSIONS)[number];

/**
 * Permissions the SDK knows about today, kept open so a newer Opengeni server
 * can introduce permissions without breaking older SDK consumers.
 */
export type Permission = KnownPermission | (string & {});
