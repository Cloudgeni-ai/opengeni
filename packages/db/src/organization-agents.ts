/**
 * Console agents (organization agents, docs/agents.md "Console agents"):
 * management reads and writes for agents, their versions and publishes,
 * organization tool servers, and end users' stored tool logins.
 *
 * Organization agent rows (`agents.scope = 'organization'`) are hidden by a
 * restrictive policy unless the transaction sets `opengeni.org_agents_v1`
 * (migration 1505). Every function here that touches them runs in
 * {@link withOrgAgentsScope}; nothing else in the codebase sets it, so Slack
 * placement, Teams routing and the app's agent lists never see them. That is
 * a visibility rule, not authorization: callers check `agents:read`,
 * `agents:manage`, `tool_credentials:write` or organization administration
 * before calling. Every write records a Console audit row.
 *
 * Secrets (a tool server's shared key and OAuth client secret, end users'
 * logins) are encrypted with the environment-variable key and never returned
 * by the read functions here; only the explicit `read*Secrets` /
 * `decode*` helpers the runtime uses decrypt them.
 */
export {
  listOrgAgents,
  getOrgAgent,
  listOrgAgentVersions,
  getOrgAgentVersion,
  createOrgAgent,
  updateOrgAgent,
  saveOrgAgentDraft,
} from "./organization-agents/definitions";
export * from "./organization-agents/end-user-credentials";
export {
  type OrgAgentErrorStatus,
  OrgAgentError,
  OrgAgentEncryptionUnavailableError,
  type OrgAgentActor,
} from "./organization-agents/errors";
export * from "./organization-agents/publishing";
export {
  enableOrgAgentsVisibility,
  restoreOrgAgentsVisibility,
  withOrgAgentsScope,
  orgAgentConfigHash,
} from "./organization-agents/scope";
export * from "./organization-agents/sessions";
export {
  listOrgToolServers,
  getOrgToolServer,
  createOrgToolServer,
  updateOrgToolServer,
  deleteOrgToolServer,
  type OrgToolServerWithSecrets,
  decodeOrgToolServerSecrets,
  readOrgToolServersWithSecrets,
  getOrgToolServerWithSecrets,
  type EndUserToolCredentialMaterial,
} from "./organization-agents/tool-servers";
export * from "./organization-agents/workspaces";
