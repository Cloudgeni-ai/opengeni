export * from "./billing-credit-notifications";
export { readSessionAttachmentFiles } from "./domain/session-file-access";
export {
  assertCompatibleModelBaseUrlAllowed,
  assertCompatibleModelCredentialAllowed,
  compatibleModelCredentialRefusal,
  COMPATIBLE_MODEL_PRIVATE_URL_REFUSAL,
  compatibleModelBaseUrlRefusal,
  discoverCompatibleModelReasoning,
  organizationAzureEntraSetupToken,
  verifyDirectModelAccess,
  verifyOrganizationDirectModel,
  type DirectModelAccessCredential,
} from "./domain/direct-model-provider";
export * from "./domain/skills";
export * from "./domain/decision-cards";
export * from "./domain/mcp-account-bindings";
export * from "./domain/mcp-streamable-http-client";
export * from "./domain/mcp-account-routes";
export * from "./domain/session-connection-accounts";
export * from "./domain/codemode-answer-file";
export * from "./domain/session-event-file";
export * from "./domain/session-history-file";
export * from "./domain/session-tool-call-file";
export * from "./domain/stored-command-output";
export * from "./domain/stored-tool-calls";
export * from "./domain/session-secret-redaction";
export * from "./domain/session-secret-redaction-matchers";
export * from "./domain/organization-integration-catalog";
export * from "./domain/knowledge";
export * from "./domain/knowledge-search";
export * from "./domain/meeting-summary";
export * from "./domain/voice-input-billing";
export * from "./domain/web-search-billing";
export * from "./domain/realtime-voice-billing";
// @opengeni/core — the framework-agnostic Opengeni core.
//
// WHAT THIS PACKAGE IS: the Opengeni domain, access, and billing layers carved
// out of `apps/api` into an importable library, so a host (e.g. cloudgeni) can
// call the Opengeni core DIRECTLY, off-HTTP — e.g. `createSessionForRequest(
// deps, grant, workspaceId, input)` — without standing up the Hono router.
// `apps/api` (@opengeni/api-router) and `apps/worker` (@opengeni/worker-bundle)
// remain the STANDALONE RUNNERS that consume this library; nothing about the
// standalone served API or the worker boot changed.
//
// BEHAVIOR-PRESERVING MOVE PASS (Chunk 3): this extraction is a pure file-move +
// import-rewrite with ZERO behavior change. The domain keeps throwing Hono
// `HTTPException` exactly as before — so `hono` is a real runtime dependency of
// @opengeni/core for now. The typed-errors carve-out (transport-neutral error
// hierarchy + HTTP adapter in the router) is DEFERRED to a later pass; there is
// no `errors.ts` here yet.
//
// DEPENDENCY DISCIPLINE: the moved closure references the engine-internal
// sandbox client (`@opengeni/runtime/sandbox`, via the fleet/routing service it
// needs for `swapActiveSandbox`) and the type slots
// `@opengeni/storage`/`documents`/`observability` (in `dependencies.ts`). The
// storage/documents/observability references are TYPE-ONLY (erased at build),
// so they are devDependencies. `@opengeni/runtime` and `@opengeni/codex` are
// real runtime deps (fleet routing + the codex model-id prefix constant). The
// Better Auth `Auth` type (`managed-auth-type.ts`) is a type-only devDependency.

// The central dependency type surface (AppDependencies, ApiRouteDeps,
// SessionWorkflowClient, DocumentIndexClient, ObjectStorageDependency).
export * from "./dependencies";
export * from "./domain/vaults/provider-registry";
export * from "./domain/vaults/external-provider-connections";
export * from "./domain/vaults/remote-provider-runtime";
export * from "./domain/vaults/provider-sync";
export * from "./workflow-wake-contract";
export * from "./orchestrator-workflows";
export * from "./user-presence";
export * from "./product-usage-metrics";

// Boundary type slots referenced by dependencies.ts. The IMPLEMENTATIONS that
// construct these (the real sandbox client / Better Auth instance) stay in
// apps/api because they pull engine-internal / driver packages; only the
// structural TYPES live here.
export * from "./sandbox-types";
export * from "./managed-auth-type";
export { siteMayAccessSession, withConsoleSiteSessionAccess } from "./site-session-access";
export {
  getManagedAuthRequestActorAbortSignal,
  getManagedAuthRequestActorAdmissionStamp,
  getManagedAuthRequestActorEpoch,
  getManagedAuthRequestActorLeaseStamp,
  getManagedSession,
  getNativeAppManagedSession,
  NATIVE_APP_CREDENTIAL_PREFIX,
  recordManagedAuthLoggedFailure,
  withManagedAuthSessionLookup,
  configureManagedUserAdmission,
  configureManagedUserDomainAdmission,
  assertManagedUserAdmission,
  ManagedAuthActorLeaseOutcomeUnknownError,
  markManagedAuthRequestActorTransitionApplied,
  releaseManagedAuthRequestActorLease,
  validateManagedAuthRequestActorLease,
  type ManagedAuthActorAdmissionStamp,
  type ManagedAuthActorMutationLeaseStamp,
} from "./managed-session";
export * from "./transcription";
export * from "./recording-transcription";
export * from "./recording-transcription-request";
export * from "./xai-operation-availability";
export * from "./recording-transcription-azure";
export * from "./recording-transcription-aws";
export * from "./provider-request";
export * from "./model-catalog";
export * from "./model-provider-credentials";
export * from "./side-feature-availability";
export * from "./side-feature-routes";
export * from "./goal-admission";
export * from "./codex-model-availability";
export * from "./default-session-model";

// Sandbox fleet/routing service — the closure of `domain/sessions.ts`
// (`swapActiveSandbox` + `FleetContext`). apps/api re-imports these for its MCP
// fleet tools, the machines REST route, and the rest of the sandbox layer.
export * from "./sandbox/compute-plane";
export * from "./sandbox/output-release";
export * from "./sandbox/fleet";
export { runOnToolResult } from "./sandbox/run-on-output";
export * from "./sandbox/agent-background-commands";
export * from "./sandbox/routing";
export { waitingConnectionInstance } from "./sandbox/waiting-connection";
export * from "./sandbox/runtime-settings";

// Access layer (transport-neutral grant resolution + permission checks).
export * from "./access";
export * from "./application/external-workspace-members";
export * from "./application/external-identity-lifecycle";
export * from "./application/external-continuation";
export * from "./application/session-mcp-credential-rotation";
export * from "./application/external-link-work-admission";
export * from "./application/connect-authority";
export * from "./application/connect-operation";
export * from "./application/prepared-mcp-connection";
export * from "./session-authorization";

// Billing / usage-limit admission (checkLimit / requireLimit / recordWorkspaceUsage).
export * from "./billing/limits";
export * from "./domain/browser-retained-downloads";
export * from "./billing/agent-run-admission";
export * from "./billing/model-usage-settlement";
export * from "./billing/internal-embedding-usage";
export * from "./billing/byok-platform-fee";
export * from "./billing/model-call-admission";
export * from "./model-call";

// Domain layer — the off-HTTP V2 surface (createSessionForRequest,

// scheduled-task/workspace-member logic, …).
export * from "./domain/capabilities";
export * from "./domain/mcp-credential-content-flow";
export * from "./domain/organization-connectors";
export * from "./domain/mcp-auto-connect";
export * from "./domain/cloud-identities";
export * from "./domain/cloud-secret-stores";
export * from "./domain/organization-identity-issuer";
export * from "./domain/native-mcp-connection-admission";
export * from "./domain/skill-imports";
export * from "./domain/skill-search";
export * from "./domain/github-skill-source";
export * from "./domain/public-skill-sources";
export * from "./domain/encryption-key";
export * from "./domain/vaults";
export * from "./domain/credential-profiles";
export * from "./rigs";
export * from "./domain/event-triggers";

export { listOwnConnectionMetadata, turnOnOwnLoginHere } from "./domain/own-connection-metadata";
export * from "./domain/personal-connection-delegations";
export * from "./domain/personal-github-repository-access";
export * from "./domain/personal-github-reader";
export * from "./domain/connections-needing-reconnect";
export * from "./domain/nango-integrations";
export * from "./domain/nango-connection-sharing";
export * from "./domain/built-in-integration-duplicates";
export {
  listApiIntegrationsWithPersonalExtension,
  type PersonalWorkspaceExtensionApiIntegration,
} from "./domain/personal-workspace-connectors";
export * from "./domain/resources";
export * from "./domain/github-repository-bindings";
export * from "./domain/github-action-policies";
export * from "./domain/session-details";
export * from "./domain/session-tool-policy";
export * from "./domain/agent-config-resolution";
export * from "./domain/scheduled-tasks";
export * from "./domain/scheduled-task-access";
export * from "./domain/scheduled-task-account-audit";
export * from "./domain/scheduled-task-audience";
export * from "./domain/scheduled-task-clock";
export {
  scheduledTaskWorkspaceRunSubjectId,
  workspaceRunTargetExceedsCeiling,
} from "./domain/scheduled-task-run-as";
export * from "./domain/automation-templates";
export * from "./domain/agent-model";
export * from "./domain/agents";
export * from "./domain/agent-setups";
export * from "./agent-templates";
export * from "./app-templates";
export * from "./domain/ready-made-setup-readiness";
export * from "./domain/org-agent-config";
export * from "./domain/org-agents";
export * from "./domain/org-agent-runs-on";
export * from "./domain/org-agent-moves";
export * from "./domain/agent-memory";
export * from "./domain/bot-templates";
export * from "./domain/site-audience";
export * from "./domain/project-audience";
export * from "./domain/file-audience";
export * from "./domain/sessions";
export { resolveRealtimeDelegationAdmission } from "./domain/realtime-delegation-admission";
export * from "./domain/message-named-repositories";
export * from "./domain/session-links";
export { UNATTENDED_REQUEST_GOAL } from "./domain/unattended-request-goal";
export * from "./domain/session-resource-removal";
export * from "./domain/session-repository-attach";
export * from "./domain/insights";
export * from "./domain/insights-usage";
export * from "./domain/governed-learning-slack-publication";
export * from "./domain/slack-publication-secret-safety";
export * from "./domain/slack-bot";
export * from "./domain/conversation-integrations";
export * from "./domain/fiken";
export * from "./domain/workspace-members";
export * from "./domain/member-execution-defaults";
export * from "./domain/video-generation";
export * from "./domain/video-generation-capabilities";
export * from "./domain/organization-membership-lifecycle";
export * from "./application/new-session-drafts";
export * from "./application/sidebar-layout";
export * from "./application/composer-submit";
export * from "./application/session-commands";
export * from "./application/site-session-cancellation";
export * from "./application/archived-session-imports";
export * from "./application/fork-stored-history";
export * from "./application/session-tenancy";
export * from "./application/organization-privacy";
export * from "./application/session-share-links";
export * from "./application/sandbox-recovery";
export * from "./application/user-resource-grants";
export * from "./application/admission-release";
export * from "./application/api-integration-servers";

// Durable editable-artifact live broker, ticket, ports, and projection types.
export * from "./editable-artifact-live";

// Transport-neutral editable-artifact domain service, ports, and contracts.
export * from "./editable-artifacts";
export {
  currentSiteSessionOrigin,
  siteOriginsMatch,
  siteSessionOriginFromMetadata,
  withSiteOriginMetadata,
  withSiteSessionOrigin,
  type SiteSessionOrigin,
} from "./site-session-origin";

export {
  currentHostSessionUsageLimit,
  withHostSessionUsageLimit,
  type HostSessionUsageLimit,
} from "./host-session-usage-limit";
export { resolveTurnSurface } from "./turn-surface";
export {
  billingOriginForGrant,
  configureBillingLegacyAccounts,
  fundedBillingOrigin,
  requestBillingOrigin,
  resolveTurnBillingOrigin,
  stampRequestBillingOrigin,
} from "./billing-origin";
export {
  actsWithAccessGivenByPerson,
  resolveTurnAppActionGrant,
  turnAppActionGrant,
} from "./app-action-turn-grant";

export {
  agentPrivateFileOwnerSubjectId,
  agentPrivateFileScope,
  fileOwnerContextForAccess,
  fileOwnerContextForAgent,
  inProcessFileOwnerContext,
} from "./domain/file-owner";

export {
  KnowledgeFileRefusedError,
  KnowledgeFileRetryableError,
} from "./domain/knowledge-file-errors";
export {
  deleteKnowledgeFileText,
  KNOWLEDGE_FILE_PARSER_VERSION,
  KNOWLEDGE_FILE_READ_ATTEMPTS,
  KNOWLEDGE_FILE_READ_MS,
  type KnowledgeFileReadInput,
  runKnowledgeFileRead,
} from "./domain/knowledge-file-reads";
export { prepareKnowledgeFile } from "./domain/knowledge-files";
export { prepareKnowledgeSave } from "./domain/knowledge-preparation";
export {
  KNOWLEDGE_FIND_MAX_CHARS,
  knowledgeEntryNotFound,
  KNOWLEDGE_READ_DEFAULT_CHARS,
  KNOWLEDGE_READ_MAX_CHARS,
  findKnowledgePassages,
  readKnowledgeContent,
  type KnowledgeContentRead,
  type KnowledgeContentReadInput,
  type KnowledgeFindResult,
  type KnowledgePassageMatch,
} from "./domain/knowledge-passages";

export { retainKnowledgeMessage } from "./domain/knowledge-messages";

export * from "./domain/connector-tool-permissions";
export * from "./domain/org-tool-servers";
export * from "./domain/connector-tool-choice-accounts";
export * from "./session-usage-limits";
export * from "./session-usage-limit-metrics";
