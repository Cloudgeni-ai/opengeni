import type { IntegrationDefinition } from "@opengeni/capabilities";
import type { Settings } from "@opengeni/config";
import type {
  Document,
  DocumentAuthorityKind,
  EntitlementsPort,
  GitHubAppApiPort,
  ScheduledTask,
  ScheduledTaskTriggerType,
  SessionAuthorizationPort,
  TurnInitiator,
  VerificationSecrets,
} from "@opengeni/contracts";
import type { Database, SessionWorkflowWakeDeliveryResult } from "@opengeni/db";
import type { VaultConnectionCredentialsPort } from "@opengeni/vaults";
import type { OnePasswordVaultProviderFactory } from "./domain/vaults/provider-registry";
import type { ExternalVaultProviderFactories } from "./domain/vaults/external-provider-connections";
import type { DocumentServices } from "@opengeni/documents";
import type { EventBus } from "@opengeni/events";
import type { Observability } from "@opengeni/observability";
import type { UserPresenceRecorder } from "./user-presence";
import type { createObjectStorage } from "@opengeni/storage";
import type { ManagedAuth } from "./managed-auth-type";
import type { ManagedAuthSessionAdapter } from "./managed-auth-session-sets";
import type { ApiSandboxClient, ResumeBoxByIdInput, ResumedSandboxSession } from "./sandbox-types";
import type { TranscriptionSegmenter, TranscriptionService } from "./transcription";
import type { SpeechToTextDeployment } from "./transcription-service/deployment";
import type { ModelCallService, DecisionCallService } from "./model-call";
import type { EditableArtifactApplicationPort } from "./editable-artifact-live";
import type { MessageNamedRepositoryResolver } from "./domain/message-named-repositories";
import type { ResolvedCatalogSettings } from "./model-catalog";
import type {
  EditableArtifactAgentApplication,
  EditableArtifactDurableExportService,
  EditableArtifactOfficeImportPort,
} from "./editable-artifacts";

export type SessionWorkflowClient = {
  signalUserMessage: (input: {
    sessionId: string;
    eventId: string;
    workflowId: string;
  }) => Promise<void>;
  wakeSessionWorkflow: (input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    workflowId: string;
    wakeRevision: number;
    interruptionRequested?: boolean;
    /** Called after transport acceptance, before the fallible durable ACK. */
    onSignalAccepted?: () => void;
  }) => Promise<SessionWorkflowWakeDeliveryResult | void>;
  /** Trigger one bounded drain of already-committed workflow-wake revisions. */
  requestSessionWorkflowWakeDispatch: () => Promise<void>;
  // Dedicated, revision-carrying nudge for a durable Codex capacity waiter.
  // Optional for embedded/back-compat clients: callers may fall back to the
  // generic queueChanged wake because Postgres wakeRevision is authoritative.
  signalCodexCapacity?: (input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    workflowId: string;
    wakeRevision: number;
    workflowWakeRevision: number;
  }) => Promise<void>;
  signalApprovalDecision: (input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    eventId: string;
    workflowId: string;
    workflowWakeRevision: number;
  }) => Promise<void>;
  syncScheduledTask: (input: {
    task: Pick<ScheduledTask, "id" | "workspaceId" | "temporalScheduleId">;
    /**
     * Compensate under the same per-schedule writer lock. Return the error to
     * throw only after this transaction commits; lock/commit failures bypass
     * that receipt. A failing compensation must roll back its own savepoint.
     * Return null when the failure was settled durably and the saved write
     * stands (for example, reconciliation queued while Temporal is unreachable).
     */
    onFailure?: (tx: Database, error: unknown) => Promise<Error | null>;
  }) => Promise<void>;
  /**
   * Remove a deleted task's schedule. `workspaceId` and `scheduledTaskId`
   * (from the cleanup claim) let the Postgres orchestrator also drop the
   * task's orchestration row; without them only the Temporal Schedule goes.
   */
  deleteScheduledTaskSchedule: (input: {
    temporalScheduleId: string;
    workspaceId?: string;
    scheduledTaskId?: string | null;
  }) => Promise<void>;
  triggerScheduledTask: (input: {
    task: ScheduledTask;
    agentRunUsageIdempotencyKey: string;
    triggerWorkflowId: string;
    initiator: TurnInitiator;
    /** Server-frozen caller ceiling for this run, independent of task ownership. */
    credentialRestriction?: "developer_setup";
    /** Set when the caller's credential is limited to selected workspaces; restricts this run only. */
    limitedCredential?: true;
    triggerType?: Extract<
      ScheduledTaskTriggerType,
      "manual" | "initial" | "provider_event" | "retry" | "repair"
    >;
  }) => Promise<void>;
  startRigVerification: (input: {
    workspaceId: string;
    changeId?: string;
    versionId?: string;
    workflowId?: string;
  }) => Promise<void>;
  /**
   * Durably deletes objects a request staged in storage once `deleteAfter`
   * passes, whether or not the request ever finishes. Repeating the same keys
   * is a no-op. Optional for embedded clients; callers without it must clean
   * up within the request.
   */
  scheduleTransientObjectDeletion?: (input: {
    workspaceId: string;
    objectKeys: string[];
    deleteAfter: Date;
  }) => Promise<void>;
  /**
   * Durably reads one file's text in the worker (domain/knowledge-file-reads.ts).
   * Repeating one read is a no-op. Optional for embedded clients; without it the
   * caller reads the file itself.
   */
  startKnowledgeFileRead?: (input: {
    workspaceId: string;
    fileId: string;
    readId: string;
    parserVersion: string;
  }) => Promise<void>;
  startAccountDeletion?: (requestId: string) => Promise<void>;
  /**
   * Durably runs the step after an Archive's undo window (stopping the chat's
   * remaining work so it can be stored) at `runAt`. Repeating one Archive is a
   * no-op. Optional for embedded clients; without it an archived chat is
   * stored once it goes idle on its own.
   */
  scheduleSessionArchive?: (input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    subjectId: string;
    archivedAt: string;
    runAt: Date;
  }) => Promise<void>;
  /**
   * Durably restores the stored content of a chat (and the sub-chats
   * archived with it) whose restore was just requested. Repeating one
   * request is a no-op. Optional for embedded clients; without it the
   * maintenance pass restores them a few minutes later.
   */
  scheduleSessionArchiveRestore?: (input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    /** Who restored it: the chats it brings back are resumed as them. */
    subjectId: string;
    requestedAt: string;
  }) => Promise<void>;
  /**
   * Start a recording's transcript or deletion workflow. Starting one that is
   * already running does nothing. Optional for embedded clients; the worker's
   * recovery sweep starts any it misses.
   */
  startRecordingWorkflow?: (input: {
    kind: "transcript" | "deletion";
    accountId: string;
    workspaceId: string;
    recordingId: string;
    versionId: string | null;
    ownerSubjectId: string;
  }) => Promise<void>;
  /**
   * Tell a meeting's speakers apart while it is still being recorded. Starting
   * it while it runs does nothing. Optional: without it the speakers are told
   * apart only after the meeting ends, which takes longer.
   */
  startRecordingSpeakerScan?: (input: {
    accountId: string;
    workspaceId: string;
    recordingId: string;
    ownerSubjectId: string;
  }) => Promise<void>;
  /**
   * Start the built-in summary of an imported meeting's transcript version,
   * as a recorded meeting's transcript starts it when it is ready. One
   * workflow per version: starting it again does nothing. Optional: without
   * it an imported meeting gets no automatic notes.
   */
  startImportedRecordingSummary?: (input: {
    accountId: string;
    workspaceId: string;
    recordingId: string;
    versionId: string;
    ownerSubjectId: string;
  }) => Promise<void>;
  /**
   * Record an agent's browser recording whose frame bundle is uploaded and
   * make its video. Starting it again for the same recording while it runs,
   * or after it finished, does nothing.
   */
  startBrowserRecordingVideo?: (input: {
    accountId: string;
    workspaceId: string;
    recordingId: string;
    ownerSubjectId: string;
    visibility: "private" | "workspace";
    startedAt: string;
    durationMilliseconds: number;
    bundle: { byteLength: number; sha256: string };
    /** Saved with a credential limited to selected workspaces. */
    limitedCredential?: boolean;
  }) => Promise<void>;
  check?: () => Promise<void>;
  /**
   * Set only by clients that run the Postgres orchestrator: its readiness
   * (the API's `/readyz` reports it as `orchestrator`). `temporalCheck` is
   * then Temporal's part alone, absent when this process does not use
   * Temporal (`/readyz` then has no `temporal` entry).
   */
  orchestratorCheck?: () => Promise<void>;
  temporalCheck?: () => Promise<void>;
};

export type DocumentIndexClient = {
  indexDocument: (input: {
    accountId: string;
    workspaceId: string;
    documentId: string;
    authorityKind: DocumentAuthorityKind;
    authorityWorkspaceId: string | null;
    authoritySubjectId: string | null;
  }) => Promise<Document | void>;
};

export type ManagedEmailMessage = {
  kind:
    | "email_verification"
    | "password_reset"
    | "organization_user_setup"
    | "sign_in_method_changed"
    | "account_deletion_completed"
    | "billing_credit_notification"
    | "site_abuse_notice";
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  idempotencyKey?: string;
};

export type ManagedEmailDeliveryResult =
  | { status: "sent"; providerMessageId: string | null }
  | { status: "failed"; errorClass: string }
  | { status: "outcome_unknown"; errorClass: string };

/** Provider-neutral, injectable boundary for every managed-auth email. */
export type ManagedEmailTransport = {
  /** Effective provider sender; frozen into any idempotent payload digest. */
  readonly sender: string;
  /**
   * Stable non-secret provider/account/policy namespace plus the provider's
   * guaranteed key-retention window. Both are durably fenced before I/O.
   */
  readonly idempotency: {
    readonly scope: string;
    readonly retentionSeconds: number;
    /**
     * True for a provider that delivers but keeps no idempotency key at all
     * (plain SMTP). `retentionSeconds` is then 0: an `outcome_unknown` send is
     * never repeated by the server, while a `failed` one, which the provider
     * definitely did not accept, stays retryable. A transport that sends
     * nothing (no provider, delivery disabled) also declares 0 but leaves
     * this unset, so ledgers can tell "cannot deduplicate" from "cannot send".
     */
    readonly unkeyed?: boolean;
  };
  send(message: ManagedEmailMessage): Promise<ManagedEmailDeliveryResult>;
};

export type AppDependencies = {
  settings: Settings;
  /**
   * Original deployment settings when `settings` is already overlaid with a
   * deployment/workspace catalog snapshot. Model-bearing request adapters set
   * this marker so core admission never feeds a synthetic reviewed provider
   * back through deployment validation.
   */
  catalogSourceSettings?: Settings;
  db: Database;
  /**
   * Starts moving running chats for a Console agent publish with
   * `moveRunningChats` (the operation row is `pending`). Unset leaves the
   * operation pending.
   */
  orgAgentPublishMoveStarter?: (input: {
    accountId: string;
    agentId: string;
    operationId: string;
  }) => Promise<void>;
  /** Read-only host funding admission; unset uses the standalone billing ledger. */
  entitlements?: EntitlementsPort | null;
  /**
   * Host-composed editable artifact engine. Standalone startup binds the same
   * native kernel/DB/object-store implementation; embedded hosts may inject an
   * equivalent deployment-scoped composition.
   */
  editableArtifacts?: EditableArtifactApplicationPort;
  /** Durable immutable version/materialization API paired with editableArtifacts. */
  editableArtifactExports?: EditableArtifactDurableExportService;
  /** Canonical agent-facing artifact use cases shared by MCP and Codemode. */
  editableArtifactAgent?: EditableArtifactAgentApplication;
  /** Trusted Office-file to canonical sequence-zero import boundary. */
  editableArtifactOfficeImports?: EditableArtifactOfficeImportPort;
  bus: EventBus;
  workflowClient: SessionWorkflowClient;
  /**
   * Injectable structural seam for replayable post-commit fanout and wake work.
   * The historical name is retained for host compatibility; every interactive
   * session command now uses this boundary, not only prompt submission.
   */
  schedulePromptPostCommit?: (task: () => Promise<void>) => void;
  /** Optional provider override for deterministic API/object-storage tests. */
  objectStorage?: ObjectStorageDependency;
  documentIndexer?: DocumentIndexClient;
  documentServices?: DocumentServices;
  observability?: Observability;
  /**
   * Throttled server-side presence for canonical managed browser sessions
   * (`createUserPresenceRecorder`). Analytics only; never an authorization input.
   */
  userPresence?: UserPresenceRecorder | null;
  readinessChecks?: Partial<Record<"db" | "nats" | "temporal", () => Promise<void> | void>>;
  /**
   * A handle on the process's own small database pool for readiness probes.
   * Probes on the shared pool queue behind requests, so a saturated pool (a
   * burst of slow requests) failed every replica's probe at once and took the
   * whole API out of the load balancer although the database was fine.
   * Unset → probes use `db`, as before.
   */
  readinessDb?: Database;
  /**
   * Takes the place of `readinessDb` with a connection that is replaced when
   * it stops answering (`createReadinessPool`). The host closes it.
   */
  readinessPool?: import("@opengeni/db").ReadinessPool;
  /**
   * Acknowledges the GitHub App's webhooks fast under load and records the
   * rest in the background (createGitHubWebhookIntake). Without it every
   * delivery is recorded while GitHub waits.
   */
  githubWebhookIntake?: import("./domain/event-triggers").GitHubWebhookIntake;
  /** The browser-state signing secret, or a ring whose first entry signs. */
  githubStateSecret?: VerificationSecrets;
  /**
   * Optional host-provided GitHub App API seam. Embedded hosts can authorize
   * users, inspect installations, and list repositories with their own GitHub
   * App credentials; standalone deployments fall back to @opengeni/github.
   */
  githubAppApi?: GitHubAppApiPort;
  /**
   * Finds the repositories a person's message names that they can attach
   * (see messageNamedRepositoryResources). Unset attaches none this way.
   */
  messageRepositories?: MessageNamedRepositoryResolver | null;
  /** Optional provider seam for the separately registered Opengeni Lens App. */
  /**
   * Optional host-owned connection credential seam. API-side consumers use
   * the MCP leg for Codemode/Code Mode; worker consumers bind the same port
   * for model MCP, Git, and run credentials. `vaultProvider` is the host's
   * password manager, linked as vaults with `source: "host"` (OP-6).
   */
  connectionCredentials?: VaultConnectionCredentialsPort | null;
  /**
   * Builds 1Password providers for linked vaults. apps/api and apps/worker
   * bind it to a dynamic `import("@opengeni/vaults-onepassword")`; unset means
   * 1Password vaults report `provider_unavailable`.
   */
  onePasswordVaultProvider?: OnePasswordVaultProviderFactory | null;
  /** Lazy native/remote vault adapters; null disables the first-wave integrations. */
  externalVaultProviders?: ExternalVaultProviderFactories | null;
  /**
   * Optional embedding-host session ACL. Unset preserves standalone workspace
   * authorization; once bound, every session-addressed surface fails closed on
   * an unavailable or invalid host decision.
   */
  sessionAuthorization?: SessionAuthorizationPort | null;
  managedAuth?: ManagedAuth | null;
  /** Provider-neutral browser login-slot adapter; required by dual/broker managed auth. */
  managedAuthSessionAdapter?: ManagedAuthSessionAdapter | null;
  /** Injectable managed-email transport; standalone API defaults to Resend or local capture. */
  managedEmailTransport?: ManagedEmailTransport;
  /** Injectable Codex HTTP transport for deterministic API/provider tests. */
  codexFetch?: typeof fetch;
  /** Injectable transport for customer OpenAI/Azure connection checks. */
  directModelFetch?: typeof fetch;
  /** Injectable GitHub transport for deterministic personal-OAuth tests. */
  githubPersonalFetch?: typeof fetch;
  /** Injectable credential-free GitHub transport for public repository verification tests. */
  githubAnonymousFetch?: typeof fetch;
  /** Injectable xAI OAuth/subscription transport for deterministic API/provider tests. */
  xaiFetch?: typeof fetch;
  antigravityFetch?: import("@opengeni/db").AntigravityFetch;
  /** Injectable Claude usage transport on the shared core, for deterministic API tests. */
  claudeFetch?: typeof fetch;
  /** Injectable Cursor usage transport, for deterministic API tests. */
  cursorUsageFetch?: typeof fetch;
  /** Injectable Slack Web API transport for deterministic bot-connection tests. */
  slackFetch?: typeof fetch;
  /** Injectable Google OAuth/Drive transport for deterministic connector tests. */
  googleDriveFetch?: typeof fetch;
  /** Injectable transport for reading event sources (MCP servers and Gmail), for tests. */
  eventSourceFetch?: typeof fetch;
  /** Injectable Fiken API transport for deterministic connector tests. */
  fikenFetch?: typeof fetch;
  /** Injectable Integration Definition OAuth/API transport for deterministic tests. */
  apiIntegrationOAuthFetch?: typeof fetch;
  /** Injectable specification/introspection transport, still network-policy checked. */
  apiIntegrationSourceFetch?: typeof fetch;
  /**
   * Reviewed Integration Definitions by id, for tests whose source documents
   * differ from the pinned ones. Defaults to the deployment's definitions.
   */
  apiIntegrationDefinitionLookup?: (definitionId: string) => IntegrationDefinition | undefined;
  /**
   * Injectable MCP auto-connect transport (issuer discovery and key sets,
   * Client ID Metadata Documents, and redeeming ID-JAGs at an app), still
   * network-policy checked. For tests.
   */
  mcpAutoConnectFetch?: typeof fetch;
  /** Injectable bounded MCP initialization/tools-list probe for Connect tests. */
  mcpCapabilityProbe?: import("./domain/capabilities/mcp-probe").McpCapabilityProbe;
  atlassianFetch?: typeof fetch;
  /** Injectable Microsoft sign-in transport for Teams self-serve setup tests. */
  teamsAdminSignInFetch?: typeof fetch;
  /** Injectable calendar transport for naming meetings after calendar events, for tests. */
  meetingCalendarFetch?: typeof fetch;
  /** Injectable MCP OAuth setup deadline for deterministic stalled-provider tests. */
  oauthStartDeadlineMs?: number;
  /** Injectable MCP OAuth callback deadline for deterministic stalled-provider tests. */
  oauthCallbackDeadlineMs?: number;
  /**
   * The deployment's speech-to-text providers, shared by voice input and
   * recordings; built from settings when omitted.
   */
  speechToText?: SpeechToTextDeployment;
  /** Optional host-owned voice-input transcription service. */
  transcription?: TranscriptionService | null;
  /** Optional host-owned long-form audio normalization/segmentation service. */
  transcriptionSegmenter?: TranscriptionSegmenter | null;
  /** Stateless single model calls (chat completions); built from settings when omitted. */
  modelCalls?: ModelCallService | null;
  decisions?: DecisionCallService | null;
  /** Judges spoken stops with their own model; built from settings when omitted. */
  spokenStopDecisions?: DecisionCallService | null;
  // The API process's OWN agent-loop-free sandbox client (constructed from
  // settings via @opengeni/runtime/sandbox). Undefined when sandboxBackend=none.
  // This is the foundation of the API-direct control plane: the API resumes
  // boxes by id in-process, no Temporal/worker for non-turn ops. Optional on
  // construction (createApp builds it from settings when absent) so existing
  // tests that pass a minimal deps bag keep working.
  sandboxClient?: ApiSandboxClient;
  /**
   * Resume a box by id from a serialized resume_state envelope (the lease's
   * `resume_state` + `resume_backend_id` from P1.1) and return a live session
   * for a single in-process op. resume → use → drop; the lease owns lifecycle,
   * the returned handle does NOT own the box. Throws SandboxResumeError on a
   * backend mismatch or a resume failure.
   */
  resumeBoxById?: (input: ResumeBoxByIdInput) => Promise<ResumedSandboxSession>;
};

export type ObjectStorageDependency = ReturnType<typeof createObjectStorage>;

export type ApiRouteDeps = AppDependencies & {
  resolveCatalogSettings: () => Promise<ResolvedCatalogSettings>;
  managedEmailTransport: ManagedEmailTransport;
  objectStorage: ObjectStorageDependency;
  githubStateSecret: VerificationSecrets;
  documentIndexer: DocumentIndexClient;
  getDocumentServices: () => DocumentServices;
  // Resolved by createApp from settings: routes always get a concrete
  // resumeBoxById (it throws SandboxResumeError when sandboxBackend=none).
  resumeBoxById: (input: ResumeBoxByIdInput) => Promise<ResumedSandboxSession>;
};

/**
 * The exact dependency slice used by `acceptSessionUserMessage`.
 *
 * Keeping this narrower than `ApiRouteDeps` lets control-plane callers reuse
 * the canonical admission path without constructing unrelated HTTP, document,
 * or sandbox services. The public API still passes its `ApiRouteDeps` superset.
 */
export type AcceptSessionUserMessageDependencies = Pick<
  AppDependencies,
  | "settings"
  | "catalogSourceSettings"
  | "db"
  | "bus"
  | "sessionAuthorization"
  | "schedulePromptPostCommit"
  | "observability"
  | "messageRepositories"
> & {
  workflowClient: Pick<SessionWorkflowClient, "wakeSessionWorkflow">;
  objectStorage: ObjectStorageDependency;
};
