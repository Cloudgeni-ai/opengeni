import {
  CLAUDE_CONNECTION_KINDS,
  ORGANIZATION_AZURE_OPENAI_PROVIDER_ID,
  ORGANIZATION_OPENAI_PROVIDER_ID,
  type Settings,
  claudeProviderId,
  resolveTurnExecutionPolicyV1,
} from "@opengeni/config";
import {
  type AccessGrant,
  type BillingOrigin,
  type ClaudeProviderAccountAuthoritySnapshotV1,
  type ConnectionAccountIntent,
  type CreateSessionResponse,
  type FirstPartyMcpToolName,
  type GoalSpec,
  type McpConnectionAccountBinding,
  type McpPersonalConnectionDelegation,
  type Permission,
  type PersonalResourceAttachmentIntent,
  type ResolvedAgentConfig,
  type ResourceRef,
  type Session,
  type SessionAgentAccess,
  type SessionEvent,
  type SessionMcpApprovalPolicy,
  type SessionMcpServerMetadata,
  type SessionMemoryScope,
  type SessionRetryRequest,
  type SessionRetryResponse,
  type SessionScopeSubjectId,
  type SessionSkill,
  SessionSpawnDenial,
  SessionTargetMachineOfflineError,
  type SessionToolPolicy,
  type SessionTurnSurface,
  type ToolRef,
  type TurnExecutionPolicyV1,
  type TurnInitiator,
  type TurnInitiatorContext,
  type VaultPolicy,
  type XaiProviderAccountAuthoritySnapshotV1,
  bundledSkillSelectionForAgentConfig,
  metadataWithTurnExecutionPolicyV1,
  normalizeMessageTimeZone,
  readTurnExecutionPolicyV1,
} from "@opengeni/contracts";
import {
  CLAUDE_SUBSCRIPTION_PROVIDER_ID,
  isClaudeSubscriptionProviderId,
} from "@opengeni/contracts/claude-subscription-model-ids";
import type { CodeSearchDeploymentPolicy } from "@opengeni/contracts/code-search";
import {
  AgentCommandAuthorityError,
  type CreateSessionMcpServerInput,
  type Database,
  NewSessionDraftConflictError,
  type NewSessionDraftSnapshot,
  PersonalResourceAttachmentAcceptanceError,
  type SessionCommandActor,
  SessionRetryConflictError,
  SessionSpawnDeniedDbError,
  createSession,
  createSessionWithIdempotencyKeyResult,
  discardUninitializedSessionShell,
  getSessionEvent,
  getSessionRetryReceiptInTransaction,
  getSessionTurn,
  getSessionTurnInitiatingHumanSubjectId,
  initializeSessionStartAtomically,
  listSessionTurns,
  readTurnBillingOrigin,
  requireSession,
  retryFailedSessionInTransaction,
  runIdempotentPersistenceTransaction,
  setActiveSandbox,
  withWorkspaceSubjectSessionActivityRls,
} from "@opengeni/db";
import { type EventBus, publishDurableSessionEvents } from "@opengeni/events";
import { HTTPException } from "hono/http-exception";
import { requirePermission } from "../../access";
import { requireLimit } from "../../billing/limits";
import { assertReasoningEffortOffered, fitSavedReasoningEffort } from "../../default-session-model";
import type { ApiRouteDeps, SessionWorkflowClient } from "../../dependencies";
import { withDeveloperSetupCredentialRestriction } from "../../developer-setup-credential-ceiling";
import {
  type WorkspaceCustomModelReference,
  lockActiveCustomModelForAdmission,
} from "../../model-catalog";
import {
  type ProductUsageMetricsSink,
  recordSessionCreated,
  recordUserMessageAccepted,
} from "../../product-usage-metrics";
import {
  type FleetContext,
  preflightCreateTimeSandboxTarget,
  swapActiveSandbox,
} from "../../sandbox/fleet";
import { requireSessionAuthorization } from "../../session-authorization";
import { requireSessionUsageLimitAllows } from "../../session-usage-limits";
import { type SessionStartObservability, measureSessionStartPhase } from "../session-start-timing";
import {
  freezeAgentChildAutomaticTitleInCreatorContext,
  initialAutomaticTitleForSessionStart,
} from "./automatic-title";
import type { ConnectionAccountGap } from "./connector-picks";
import { initiatingHumanForAllowance } from "./initiator";
import {
  assertWorkspaceModelPolicyAllows,
  canonicalConfiguredModel,
  modelUnavailableHttpException,
  resolveWorkspaceModelBoundarySettings,
} from "./model-policy";
import type { CreateSessionOutcome } from "./outcomes";
import { repositoryRemovedHttpError } from "./request-values";
import { SessionSpawnDeniedError } from "./spawn-denial";

export async function createAndStartSessionWithOutcome(input: {
  initialAgentLearning?: import("@opengeni/contracts").AgentLearningOverrides | undefined;
  requestedSessionId?: string;
  db: Database;
  bus: EventBus;
  workflowClient: Pick<SessionWorkflowClient, "wakeSessionWorkflow">;
  /** Internal database-only composition seam. The exact session shell and this
   * linkage commit together before its first event/turn can be initialized. */
  beforeCreateCommit?: (tx: Database, sessionId: string) => Promise<void>;
  /** `beforeCreateCommit` rechecks external continuation authority under the
   * organization membership lock; the create takes it up front, before any
   * workspace or session lock, in the same mode the recheck uses (a shared
   * hold is never upgraded). */
  organizationMembershipFence?: "shared" | "exclusive";
  /** Backend-only accepted-work composition. Recheck live caller authority
   * here before capturing; session-shell authorization may have happened in
   * an earlier transaction. Called only for a newly inserted initial turn. */
  captureInitialTurnAuthority?: (tx: Database, sessionId: string, turnId: string) => Promise<void>;
  /** Internal replay identity; the verified caller must also capture authority.
   * Supplying selection metadata alone never grants runtime use. */

  /** The custom workspace model was frozen by an earlier accepted boundary or
   * inherited from an existing session, so retirement must not invalidate it. */
  retainWorkspaceGatewayModel?: boolean;
  /** Provider-neutral successor to retainWorkspaceGatewayModel. */
  retainWorkspaceCustomModel?: boolean;
  /** The selected workspace Gateway product is backed by a mutable custom row,
   * rather than deployment-curated Gateway membership. */
  workspaceGatewayCustomModel?: boolean;
  /** Provider-neutral successor to workspaceGatewayCustomModel. */
  workspaceCustomModel?: boolean;
  accountId: string;
  workspaceId: string;
  visibility?: "user_private" | "workspace_shared";
  /** Internal proof for the built-in meeting summary; see `@opengeni/db` createSession. */
  meetingSummary?: { recordingId: string; ownerSubjectId: string };
  initialMessage: string;
  /** Content-free product surface the create request entered through. */
  surface?: SessionTurnSurface | null;
  /** Funding origin frozen on the initial turn (`BillingOrigin`). */
  billingOrigin?: BillingOrigin | null;
  /**
   * Live product usage counters: a newly created session (never a replay)
   * counts once, and its initial user message once unless deferred.
   */
  metrics?: ProductUsageMetricsSink | null;
  /** Optional content-free child spans; never a lifecycle dependency. */
  startupObservability?: SessionStartObservability | null;
  /**
   * Runs the post-commit live fanout and immediate workflow wake. Defaults to
   * starting them without waiting; the create returns once acceptance commits.
   */
  schedulePostCommit?: (task: () => Promise<void>) => void;
  /** Create the session shell without an initial user event/agent turn. */
  deferInitialTurn?: boolean;
  modelContext?: string | null;
  /** The IANA zone of the person sending the initial message; unresolvable names are ignored. */
  timeZone?: string | null;
  /**
   * Tools the opening context is for, already narrowed to the session's own
   * selection; frozen in the initial turn's metadata (see newSessionOpeningTools).
   */
  openingTools?: readonly string[];
  resources: ResourceRef[];
  skills?: SessionSkill[];
  bundledSkillIds?: import("@opengeni/contracts").BundledSkillId[] | undefined;
  tools: ToolRef[];
  // Public admission always supplies provenance; optional keeps internal
  // callers that predate durable tool-policy provenance source-compatible
  // during the rolling deploy.
  toolPolicy: SessionToolPolicy;
  clientEventId?: string;
  model: string;
  reasoningEffort: Settings["openaiReasoningEffort"];
  /** Session default Fast/standard; mirrored into metadata when set. */
  latencyMode?: "standard" | "priority" | "fast" | "ultrafast";
  /** No person answers during the task; frozen in the session metadata. */
  unattended?: boolean;
  /** The agent (agents.id) the chat starts with, at its current revision. */
  boundAgentId?: string;
  /** Whose agents count for `boundAgentId`, when not the creator (`subjectId`). */
  boundAgentSubjectId?: string;
  /** The organization agent version the chat runs (`sessions.agent_version`). */
  boundOrgAgent?: {
    agentId: string;
    version: number;
    promptVersion: number;
    overrides: Record<string, { agent: unknown; chat: unknown }> | null;
  };
  turnExecutionPolicy: TurnExecutionPolicyV1;
  sandboxBackend: Settings["sandboxBackend"];
  metadata: Record<string, unknown>;
  createdBy?: TurnInitiator;
  createdByContext?: TurnInitiatorContext;
  createdByActor?: Extract<SessionCommandActor, { type: "agent_attempt" }> | null;
  // The rig + frozen active rig version resolved at create (M3). Both null ⇒ a
  // rig-less session (byte-for-byte today's behavior). Frozen here so a later
  // rig promote never moves an existing session's version.
  rigId?: string | null;
  rigVersionId?: string | null;
  // The workspace channel the session is filed under (rail organization only;
  // resolved workspace-scoped by the caller). Null/omitted ⇒ unfiled (inbox).
  channelId?: string | null;
  goal?: GoalSpec | null;
  /** Trusted sensitive-safe automatic title for an agent-created child. The
   * atomic initializer commits the row mutation and `session.title_set`. */
  initialAutomaticTitle?: string | null;
  // Per-session agent persona/system instructions (org-visible metadata, not a
  // secret). Persisted on the session row and composed system-level AFTER the
  // workspace agentInstructions at turn time; never emitted as a timeline event.
  // Null/omitted ⇒ the session carries none.
  instructions?: string | null;
  // Immutable normalized prompt-policy role. This never derives from a
  // workspace membership role; null retains the bounded metadata.role fallback.
  policyRole?: string | null;
  // Validated against the creating grant before this is called.
  firstPartyMcpPermissions?: Permission[] | null;
  // Model-visible first-party tool names. Authorization remains controlled by
  // firstPartyMcpPermissions and the target resource checks.
  firstPartyMcpTools: FirstPartyMcpToolName[];
  // Frozen agent configuration (migration 0559), already resolved and written
  // through to tools/firstPartyMcpTools by the caller. Omitted/null = legacy.
  agentConfig?: ResolvedAgentConfig | null;
  // Vault narrowing for this session (0739), already intersected with the
  // agent configuration's policy. Omitted = no narrowing.
  vaultPolicy?: VaultPolicy;
  // Agent-access scope, opaque end-user label, and typed Memory selector
  // (migration 0427), already resolved against the parent by the caller.
  // Omitted keeps the workspace defaults for internal lifecycle callers.
  agentAccess?: SessionAgentAccess;
  scopeSubjectId?: SessionScopeSubjectId | null;
  memoryScope?: SessionMemoryScope;
  // Encrypted DB rows plus matching safe metadata for create-time per-session
  // MCP servers. Metadata is the only shape emitted in events/responses.
  mcpServers?: CreateSessionMcpServerInput[];
  mcpApprovalPolicies?: Record<string, SessionMcpApprovalPolicy>;
  sessionMcpServers?: SessionMcpServerMetadata[];
  personalConnectionDelegations?: McpPersonalConnectionDelegation[];
  mcpAccountBindings?: McpConnectionAccountBinding[] | null;
  /** The creator's account intent, carried by work that continues the first turn. */
  connectionAccountIntent?: ConnectionAccountIntent | null;
  /** Picked accounts the first message runs without because they stopped working. */
  initialConnectionAccountGaps?: ConnectionAccountGap[];
  initialPersonalResourceAttachmentIntent?: PersonalResourceAttachmentIntent | null;
  xaiProviderAccountAuthoritySnapshot?: XaiProviderAccountAuthoritySnapshotV1;
  claudeProviderAccountAuthoritySnapshot?: ClaudeProviderAccountAuthoritySnapshotV1;
  // The manager session spawning this worker (a worker-signed sessionId claim
  // on the creating grant); null for direct API creates and scheduled runs.
  // When set, the worker's terminal-for-now transitions wake this parent.
  parentSessionId?: string | null;
  // Deployment code_search policy for freezing a new root session's decision.
  // Omitted falls back to the policy the process installed at boot.
  codeSearchDeploymentPolicy?: CodeSearchDeploymentPolicy;
  // Workspace-scoped CREATE idempotency key. When present, a double-fire with
  // the same key (sequential retry OR concurrent race) collapses to a single
  // session. Every caller repairs or re-delivers the winner's one atomic start;
  // the durable initializer prevents duplicate events or turns.
  createIdempotencyKey?: string | null;
  // Exact explicit installed-Skill selection. The database stores this only as
  // keyed-create identity; runtime behavior comes from the frozen Skill content.
  selectedInstalledSkillIds?: string[];
  // The shared-sandbox group this session's box joins (addendum 05 §D). Null/
  // omitted ⇒ a singleton group (the new row's own id, today's 1:1 behavior); a
  // shared/{groupId} spawn passes the resolved group so both run in ONE box.
  sandboxGroupId?: string | null;
  // The OS axis of the session's box (sessions.sandbox_os). Omitted ⇒ the
  // "linux" default; set only for a machine-targeted top-level create, where the
  // targeted machine's enrollment OS is threaded in so the row + resume path +
  // OS-labeling surfaces honestly reflect the machine.
  sandboxOs?: Session["sandboxOs"];
  /** "large": the session's box is the larger size. Omitted: standard. */
  sandboxSize?: Session["sandboxSize"];
  // Create-time machine targeting (A-2a, RACE-FREE): the enrolled machine (a
  // sandbox id) to run this session on. When set, target liveness is preflighted
  // before insertion, then the active-sandbox pointer is authority-checked and
  // seeded (epoch-fenced) in the SAME transaction as the session row. The FIRST
  // turn therefore routes to the chosen machine, while an invalid/unowned/offline
  // target fails the create (422) without leaving a queued session shell.
  // `workingDir` (optional) is the path/cwd base the chosen machine runs under,
  // seeded alongside the pointer through the epoch-fenced CAS.
  seedTargetSandbox?: {
    sandboxId: string;
    settings: Settings;
    workingDir?: string | null;
    resourceSubjectId?: string | null;
  } | null;
  // Exact actor-private pre-session draft represented by this create. The
  // initializer consumes it only after the first durable runnable unit commits.
  consumeNewSessionDraft?: {
    subjectId: string;
    expectedRevision: number;
    expectedSnapshot: NewSessionDraftSnapshot;
    acceptedSelection: {
      channelId: string | null;
      targetSandboxId: string | null;
      workingDir: string | null;
    };
  } | null;
  rememberNewSessionSelection?: {
    subjectId: string;
    acceptedSelection: {
      channelId: string | null;
      targetSandboxId: string | null;
      workingDir: string | null;
    };
  } | null;
  // A child may lower its inherited nested-agent depth limit freely; increases
  // are authorized by the caller's workspace:admin grant and checked again by
  // the database admission transaction.
  maxNestedAgentDepthOverride?: number | null;
  allowNestedAgentDepthIncrease?: boolean;
  subjectId?: string | null;
}): Promise<CreateSessionOutcome> {
  const frozenBundledSkillIds = bundledSkillSelectionForAgentConfig(
    input.bundledSkillIds,
    input.agentConfig,
  );
  if (frozenBundledSkillIds !== input.bundledSkillIds) {
    input = { ...input, bundledSkillIds: frozenBundledSkillIds };
  }
  const sessionMetadata = metadataWithTurnExecutionPolicyV1(
    {
      ...input.metadata,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      ...(input.latencyMode !== undefined ? { latencyMode: input.latencyMode } : {}),
    },
    input.turnExecutionPolicy,
  );
  const frozenCreatedByContext = freezeAgentChildAutomaticTitleInCreatorContext(
    input.createdByContext,
    input.initialAutomaticTitle,
  );
  const requiresActiveWorkspaceCustomModel =
    (input.workspaceCustomModel === true || input.workspaceGatewayCustomModel === true) &&
    input.retainWorkspaceCustomModel !== true &&
    input.retainWorkspaceGatewayModel !== true;
  const seedTargetForNewSession = input.seedTargetSandbox ?? null;
  const preflightTarget = seedTargetForNewSession
    ? await preflightCreateTimeSandboxTarget(
        {
          db: input.db,
          settings: seedTargetForNewSession.settings,
          bus: input.bus,
        },
        {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          ...(seedTargetForNewSession.resourceSubjectId
            ? { subjectId: seedTargetForNewSession.resourceSubjectId }
            : {}),
        },
        seedTargetForNewSession.sandboxId,
        seedTargetForNewSession.workingDir ?? null,
      )
    : null;
  // A known machine that is merely offline is refused in words a person can
  // act on, naming the machine (typed, so clients can word it themselves).
  const targetMachineOffline =
    preflightTarget && !preflightTarget.ok && preflightTarget.offlineMachineName
      ? new SessionTargetMachineOfflineError(
          seedTargetForNewSession!.sandboxId,
          preflightTarget.offlineMachineName,
        )
      : null;
  const targetPreflightFailureMessage =
    preflightTarget && !preflightTarget.ok
      ? (targetMachineOffline?.message ??
        `cannot target sandbox ${seedTargetForNewSession!.sandboxId}: ${preflightTarget.reason}`)
      : null;
  let targetSeededBeforeCreateCommit = false;
  const beforeCreateCommit =
    requiresActiveWorkspaceCustomModel ||
    input.beforeCreateCommit ||
    preflightTarget ||
    targetPreflightFailureMessage
      ? async (tx: Database, sessionId: string, context?: { created: boolean }): Promise<void> => {
          // A committed keyed replay already crossed this fence when its shell
          // was first accepted. Revalidate only the transaction inserting a new
          // session, while still running caller linkage on every replay.
          if (targetPreflightFailureMessage && context?.created !== false) {
            throw new HTTPException(422, {
              message: targetPreflightFailureMessage,
              ...(targetMachineOffline ? { cause: targetMachineOffline } : {}),
            });
          }
          if (requiresActiveWorkspaceCustomModel && context?.created !== false) {
            const reference: WorkspaceCustomModelReference =
              input.turnExecutionPolicy.providerId === ORGANIZATION_AZURE_OPENAI_PROVIDER_ID ||
              input.turnExecutionPolicy.providerId === ORGANIZATION_OPENAI_PROVIDER_ID
                ? {
                    scope: "organization",
                    providerKind:
                      input.turnExecutionPolicy.providerId === ORGANIZATION_OPENAI_PROVIDER_ID
                        ? "openai"
                        : "azure_openai",
                    upstreamModelId: input.turnExecutionPolicy.upstreamModelId,
                  }
                : {
                    // The canonical Claude subscription provider admits like
                    // the organization list (its admission reads every
                    // connection serving the workspace).
                    scope:
                      input.turnExecutionPolicy.providerId.startsWith("organization-") ||
                      input.turnExecutionPolicy.providerId === CLAUDE_SUBSCRIPTION_PROVIDER_ID
                        ? ("organization" as const)
                        : ("workspace" as const),
                    providerKind:
                      (isClaudeSubscriptionProviderId(input.turnExecutionPolicy.providerId)
                        ? ("claude_subscription" as const)
                        : CLAUDE_CONNECTION_KINDS.find(
                            (kind) =>
                              claudeProviderId(kind) === input.turnExecutionPolicy.providerId ||
                              claudeProviderId(kind, "workspace") ===
                                input.turnExecutionPolicy.providerId,
                          )) ??
                      (input.turnExecutionPolicy.providerId.includes("openrouter")
                        ? ("openrouter" as const)
                        : input.turnExecutionPolicy.providerId.endsWith("-opper")
                          ? ("opper" as const)
                          : ("vercel_gateway" as const)),
                    upstreamModelId: input.turnExecutionPolicy.upstreamModelId,
                  };
            const active = await lockActiveCustomModelForAdmission(tx, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              reference,
              claudeAuthority: { sessionId },
            });
            if (!active) {
              throw modelUnavailableHttpException(input.model);
            }
          }
          if (preflightTarget?.ok && context?.created !== false) {
            const seeded = await setActiveSandbox(tx, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId,
              targetSandboxId: preflightTarget.targetSandboxId,
              expectedEpoch: 0,
              ...(seedTargetForNewSession?.resourceSubjectId
                ? { subjectId: seedTargetForNewSession.resourceSubjectId }
                : {}),
              workingDir: preflightTarget.workingDir,
            });
            if (!seeded.swapped) {
              throw new HTTPException(422, {
                message: `cannot target sandbox ${seedTargetForNewSession!.sandboxId}: target authority changed during session creation`,
              });
            }
            targetSeededBeforeCreateCommit = true;
          }
          await input.beforeCreateCommit?.(tx, sessionId);
        }
      : undefined;
  // Keyed creation is intentionally handled only by the database admission
  // transaction below. Its workspace/key lock replays either the successful
  // session or the committed denial atomically; an application-side lookup
  // cannot serialize those two source tables against an older writer.
  if (input.createIdempotencyKey) {
    const keyedResult = await measureSessionStartPhase(
      input.startupObservability,
      "shell_insert",
      () =>
        createSessionWithIdempotencyKeyResult(input.db, {
          ...(input.requestedSessionId ? { requestedSessionId: input.requestedSessionId } : {}),
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          visibility: input.visibility ?? "workspace_shared",
          ...(input.meetingSummary ? { meetingSummary: input.meetingSummary } : {}),
          initialMessage: input.initialMessage,
          initialModelContext: input.modelContext ?? null,
          resources: input.resources,
          skills: input.skills ?? [],
          bundledSkillIds: input.bundledSkillIds,
          tools: input.tools,
          toolPolicy: input.toolPolicy,
          metadata: sessionMetadata,
          initialAgentLearning: input.initialAgentLearning,

          ...(input.createdBy ? { createdBy: input.createdBy } : {}),
          ...(frozenCreatedByContext ? { createdByContext: frozenCreatedByContext } : {}),
          createdByActor: input.createdByActor ?? null,
          model: input.model,
          reasoningEffort: input.reasoningEffort,
          latencyMode: input.latencyMode ?? "standard",
          sandboxBackend: input.sandboxBackend,
          rigId: input.rigId ?? null,
          rigVersionId: input.rigVersionId ?? null,
          channelId: input.channelId ?? null,
          firstPartyMcpPermissions: input.firstPartyMcpPermissions ?? null,
          firstPartyMcpTools: input.firstPartyMcpTools,
          ...(input.agentConfig !== undefined ? { agentConfig: input.agentConfig } : {}),
          instructions: input.instructions ?? null,
          ...(input.boundAgentId
            ? {
                agent: {
                  id: input.boundAgentId,
                  ...(input.boundAgentSubjectId ? { subjectId: input.boundAgentSubjectId } : {}),
                },
              }
            : {}),
          ...(input.boundOrgAgent ? { orgAgent: input.boundOrgAgent } : {}),
          ...(input.unattended ? { unattended: true } : {}),
          ...(input.vaultPolicy ? { vaultPolicy: input.vaultPolicy } : {}),
          policyRole: input.policyRole ?? null,
          ...(input.agentAccess ? { agentAccess: input.agentAccess } : {}),
          ...(input.scopeSubjectId !== undefined ? { scopeSubjectId: input.scopeSubjectId } : {}),
          ...(input.memoryScope ? { memoryScope: input.memoryScope } : {}),
          parentSessionId: input.parentSessionId ?? null,
          createIdempotencyKey: input.createIdempotencyKey!,
          selectedInstalledSkillIds: input.selectedInstalledSkillIds ?? [],
          sandboxGroupId: input.sandboxGroupId ?? null,
          ...(input.sandboxOs ? { sandboxOs: input.sandboxOs } : {}),
          ...(input.sandboxSize ? { sandboxSize: input.sandboxSize } : {}),
          mcpServers: input.mcpServers ?? [],
          mcpApprovalPolicies: input.mcpApprovalPolicies ?? {},
          personalConnectionDelegations: input.personalConnectionDelegations ?? [],
          mcpAccountBindings: input.mcpAccountBindings ?? null,
          connectionAccountIntent: input.connectionAccountIntent ?? null,
          initialPersonalResourceAttachmentIntent:
            input.initialPersonalResourceAttachmentIntent ?? null,
          ...(input.xaiProviderAccountAuthoritySnapshot
            ? {
                initialXaiProviderAccountAuthoritySnapshot:
                  input.xaiProviderAccountAuthoritySnapshot,
              }
            : {}),
          ...(input.claudeProviderAccountAuthoritySnapshot
            ? {
                initialClaudeProviderAccountAuthoritySnapshot:
                  input.claudeProviderAccountAuthoritySnapshot,
              }
            : {}),
          maxNestedAgentDepthOverride: input.maxNestedAgentDepthOverride ?? null,
          allowNestedAgentDepthIncrease: input.allowNestedAgentDepthIncrease ?? false,
          subjectId: input.subjectId ?? null,
          ...(beforeCreateCommit ? { beforeCreateCommit } : {}),
          ...(input.organizationMembershipFence
            ? { organizationMembershipFence: input.organizationMembershipFence }
            : {}),
        }),
    ).catch((error: unknown) => {
      throw repositoryRemovedHttpError(error);
    });
    if (keyedResult.denied) {
      throw new SessionSpawnDeniedError(SessionSpawnDenial.parse(keyedResult.denial));
    }
    const { session: keyed, created } = keyedResult;
    if (!created) {
      const persistedPolicy = readTurnExecutionPolicyV1(keyed.metadata);
      const finished = await finishCreatedSessionShell(
        keyed.temporalWorkflowId
          ? {
              ...input,
              seedTargetSandbox: null,
              ...(persistedPolicy.kind === "valid"
                ? { turnExecutionPolicy: persistedPolicy.policy }
                : {}),
            }
          : {
              ...input,
              ...(persistedPolicy.kind === "valid"
                ? { turnExecutionPolicy: persistedPolicy.policy }
                : {}),
            },
        keyed,
        "keyed",
      );
      return {
        session: finished.session,
        outcome: finished.changed ? "repaired" : "replayed",
        replay: !finished.changed,
        changed: finished.changed,
      };
    }
    // A keyed shell whose start fails for an unknown reason stays durable: a
    // retry with the same key repairs it with the parameters it was first
    // accepted with. A start the server refused is discarded instead.
    const finished = await finishCreatedSessionShell(
      targetSeededBeforeCreateCommit ? { ...input, seedTargetSandbox: null } : input,
      keyed,
      "keyed",
    );
    recordCreatedSessionUsage(input);
    return {
      session: finished.session,
      outcome: "created",
      replay: false,
      changed: true,
    };
  }
  let session: Session;
  try {
    session = await measureSessionStartPhase(input.startupObservability, "shell_insert", () =>
      createSession(input.db, {
        ...(input.requestedSessionId ? { requestedSessionId: input.requestedSessionId } : {}),
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        visibility: input.visibility ?? "workspace_shared",
        ...(input.meetingSummary ? { meetingSummary: input.meetingSummary } : {}),
        initialMessage: input.initialMessage,
        initialModelContext: input.modelContext ?? null,
        resources: input.resources,
        skills: input.skills ?? [],
        bundledSkillIds: input.bundledSkillIds,
        tools: input.tools,
        toolPolicy: input.toolPolicy,
        metadata: sessionMetadata,
        initialAgentLearning: input.initialAgentLearning,
        ...(input.createdBy ? { createdBy: input.createdBy } : {}),

        ...(frozenCreatedByContext ? { createdByContext: frozenCreatedByContext } : {}),
        createdByActor: input.createdByActor ?? null,
        model: input.model,
        reasoningEffort: input.reasoningEffort,
        latencyMode: input.latencyMode ?? "standard",
        sandboxBackend: input.sandboxBackend,
        rigId: input.rigId ?? null,
        rigVersionId: input.rigVersionId ?? null,
        channelId: input.channelId ?? null,
        firstPartyMcpPermissions: input.firstPartyMcpPermissions ?? null,
        firstPartyMcpTools: input.firstPartyMcpTools,
        ...(input.agentConfig !== undefined ? { agentConfig: input.agentConfig } : {}),
        instructions: input.instructions ?? null,
        ...(input.boundAgentId
          ? {
              agent: {
                id: input.boundAgentId,
                ...(input.boundAgentSubjectId ? { subjectId: input.boundAgentSubjectId } : {}),
              },
            }
          : {}),
        ...(input.boundOrgAgent ? { orgAgent: input.boundOrgAgent } : {}),
        ...(input.unattended ? { unattended: true } : {}),
        ...(input.vaultPolicy ? { vaultPolicy: input.vaultPolicy } : {}),
        policyRole: input.policyRole ?? null,
        ...(input.agentAccess ? { agentAccess: input.agentAccess } : {}),
        ...(input.scopeSubjectId !== undefined ? { scopeSubjectId: input.scopeSubjectId } : {}),
        ...(input.memoryScope ? { memoryScope: input.memoryScope } : {}),
        parentSessionId: input.parentSessionId ?? null,
        ...(input.codeSearchDeploymentPolicy
          ? { codeSearchDeploymentPolicy: input.codeSearchDeploymentPolicy }
          : {}),
        sandboxGroupId: input.sandboxGroupId ?? null,
        ...(input.sandboxOs ? { sandboxOs: input.sandboxOs } : {}),
        ...(input.sandboxSize ? { sandboxSize: input.sandboxSize } : {}),
        mcpServers: input.mcpServers ?? [],
        mcpApprovalPolicies: input.mcpApprovalPolicies ?? {},
        personalConnectionDelegations: input.personalConnectionDelegations ?? [],
        mcpAccountBindings: input.mcpAccountBindings ?? null,
        connectionAccountIntent: input.connectionAccountIntent ?? null,
        initialPersonalResourceAttachmentIntent:
          input.initialPersonalResourceAttachmentIntent ?? null,
        ...(input.xaiProviderAccountAuthoritySnapshot
          ? {
              initialXaiProviderAccountAuthoritySnapshot: input.xaiProviderAccountAuthoritySnapshot,
            }
          : {}),
        ...(input.claudeProviderAccountAuthoritySnapshot
          ? {
              initialClaudeProviderAccountAuthoritySnapshot:
                input.claudeProviderAccountAuthoritySnapshot,
            }
          : {}),
        maxNestedAgentDepthOverride: input.maxNestedAgentDepthOverride ?? null,
        allowNestedAgentDepthIncrease: input.allowNestedAgentDepthIncrease ?? false,
        subjectId: input.subjectId ?? null,
        ...(beforeCreateCommit ? { beforeCreateCommit } : {}),
        ...(input.organizationMembershipFence
          ? { organizationMembershipFence: input.organizationMembershipFence }
          : {}),
      }),
    );
  } catch (error) {
    if (error instanceof SessionSpawnDeniedDbError) {
      throw new SessionSpawnDeniedError(SessionSpawnDenial.parse(error.denial));
    }
    throw repositoryRemovedHttpError(error);
  }
  const finished = await finishCreatedSessionShell(
    targetSeededBeforeCreateCommit ? { ...input, seedTargetSandbox: null } : input,
    session,
    "unkeyed",
  );
  recordCreatedSessionUsage(input);
  return {
    session: finished.session,
    outcome: "created",
    replay: false,
    changed: true,
  };
}

/**
 * Start a committed shell, discarding it when the start fails before the first
 * event or turn commits and the caller could not resume it: always for an
 * unkeyed shell, and for a keyed shell when the server refused the start (the
 * request is answered with a 4xx). A refused start would only be refused again,
 * so a keyed retry recreates the session and gets the same answer, and a
 * corrected request may reuse its requested session id. A keyed shell whose
 * start failed for any other reason stays for its retry to repair. A shell that
 * did initialize (including an outcome-unknown commit) is kept.
 */
async function finishCreatedSessionShell(
  input: Parameters<typeof finishStartSession>[0],
  session: Session,
  key: "keyed" | "unkeyed",
): Promise<Awaited<ReturnType<typeof finishStartSession>>> {
  try {
    return await finishStartSession(input, session);
  } catch (error) {
    if (key === "keyed" && !sessionStartRefused(error)) throw error;
    try {
      await discardUninitializedSessionShell(input.db, {
        accountId: session.accountId,
        workspaceId: session.workspaceId,
        sessionId: session.id,
        discardKeyed: key === "keyed",
      });
    } catch {
      // The original start failure is the actionable error; a shell that
      // cannot be discarded now is no worse than before this cleanup ran.
    }
    throw error;
  }
}

/**
 * A start failure that is a definite decision rather than an outage: an HTTP
 * 4xx, or a typed refusal `createSessionForRequest` answers with one. Its
 * initializer transaction rolled back, so nothing of the start committed.
 */
function sessionStartRefused(error: unknown): boolean {
  return (
    (error instanceof HTTPException && error.status >= 400 && error.status < 500) ||
    error instanceof PersonalResourceAttachmentAcceptanceError ||
    error instanceof AgentCommandAuthorityError ||
    error instanceof NewSessionDraftConflictError
  );
}

function recordCreatedSessionUsage(input: {
  metrics?: ProductUsageMetricsSink | null;
  surface?: SessionTurnSurface | null;
  createdBy?: TurnInitiator;
  parentSessionId?: string | null;
  deferInitialTurn?: boolean;
}): void {
  recordSessionCreated(input.metrics, {
    surface: input.surface,
    createdByKind: input.createdBy?.kind ?? "service",
    parentSessionId: input.parentSessionId,
  });
  if (!input.deferInitialTurn) {
    recordUserMessageAccepted(input.metrics, { surface: input.surface });
  }
}

/** Backward-compatible entity-returning create path used by existing callers. */
export async function createAndStartSession(
  input: Parameters<typeof createAndStartSessionWithOutcome>[0],
): Promise<CreateSessionResponse> {
  return (await createAndStartSessionWithOutcome(input)).session;
}

/**
 * Complete or repair the post-insert half of {@link createAndStartSession}.
 * All durable initial state is installed by one idempotent transaction; every
 * caller may then advance and deliver the coalesced wake revision without
 * duplicating the goal, events, or first turn.
 */
async function finishStartSession(
  input: {
    db: Database;
    bus: EventBus;
    workflowClient: Pick<SessionWorkflowClient, "wakeSessionWorkflow">;
    startupObservability?: SessionStartObservability | null;
    schedulePostCommit?: (task: () => Promise<void>) => void;
    initialMessage: string;
    captureInitialTurnAuthority?: (
      tx: Database,
      sessionId: string,
      turnId: string,
    ) => Promise<void>;
    deferInitialTurn?: boolean;
    surface?: SessionTurnSurface | null;
    billingOrigin?: BillingOrigin | null;
    modelContext?: string | null;
    timeZone?: string | null;
    openingTools?: readonly string[];
    initialConnectionAccountGaps?: ConnectionAccountGap[];
    resources: ResourceRef[];
    tools: ToolRef[];
    toolPolicy: SessionToolPolicy;
    clientEventId?: string;
    model: string;
    reasoningEffort: Settings["openaiReasoningEffort"];
    turnExecutionPolicy: TurnExecutionPolicyV1;
    sandboxBackend: Settings["sandboxBackend"];
    goal?: GoalSpec | null;
    initialAutomaticTitle?: string | null;
    sessionMcpServers?: SessionMcpServerMetadata[];
    seedTargetSandbox?: {
      sandboxId: string;
      settings: Settings;
      workingDir?: string | null;
      resourceSubjectId?: string | null;
    } | null;
    consumeNewSessionDraft?: {
      subjectId: string;
      expectedRevision: number;
      expectedSnapshot: NewSessionDraftSnapshot;
      acceptedSelection: {
        channelId: string | null;
        targetSandboxId: string | null;
        workingDir: string | null;
      };
    } | null;
    rememberNewSessionSelection?: {
      subjectId: string;
      acceptedSelection: {
        channelId: string | null;
        targetSandboxId: string | null;
        workingDir: string | null;
      };
    } | null;
  },
  session: Session,
): Promise<{ session: CreateSessionResponse; changed: boolean }> {
  // Create-time machine targeting (A-2a): seed the active-sandbox pointer BEFORE
  // the atomic initial turn transaction, so the FIRST turn routes to the chosen
  // machine. Home backend and active route are independent: a backend:none
  // session has no managed home but may still attach a valid Connected Machine.
  // swapActiveSandbox does
  // the same ownership+liveness validation as the live swap; an invalid/unowned/
  // offline target FAILS the create (422) — never a silent fall-back to the box.
  if (input.seedTargetSandbox) {
    const ctx: FleetContext = {
      accountId: session.accountId,
      workspaceId: session.workspaceId,
      sessionId: session.id,
      sessionBackend: session.sandboxBackend,
      sessionGroupId: session.sandboxGroupId,
      ...(input.seedTargetSandbox.resourceSubjectId
        ? { subjectId: input.seedTargetSandbox.resourceSubjectId }
        : {}),
    };
    const seeded = await swapActiveSandbox(
      {
        db: input.db,
        settings: input.seedTargetSandbox.settings,
        bus: input.bus,
      },
      ctx,
      input.seedTargetSandbox.sandboxId,
      // The working dir is committed in the SAME epoch-fenced CAS that seeds the
      // pointer, so the first turn routes to the machine AND lands in working_dir.
      input.seedTargetSandbox.workingDir ?? null,
    );
    if (!seeded.swapped) {
      throw new HTTPException(422, {
        message: `cannot target sandbox ${input.seedTargetSandbox.sandboxId}: ${seeded.reason ?? "target is not attachable"}`,
      });
    }
  }
  const initialTimeZone = normalizeMessageTimeZone(input.timeZone);
  const started = await measureSessionStartPhase(input.startupObservability, "initialize", () =>
    initializeSessionStartAtomically(input.db, {
      accountId: session.accountId,
      workspaceId: session.workspaceId,
      sessionId: session.id,
      ...(input.captureInitialTurnAuthority
        ? {
            captureInitialTurnAuthority: (tx: Database, turnId: string) =>
              input.captureInitialTurnAuthority!(tx, session.id, turnId),
          }
        : {}),
      ...(input.clientEventId ? { clientEventId: input.clientEventId } : {}),
      reasoningEffortFallback: input.reasoningEffort,
      turnExecutionPolicy: input.turnExecutionPolicy,
      ...(initialTimeZone ? { initialTimeZone } : {}),
      ...(input.openingTools?.length ? { initialOpeningTools: [...input.openingTools] } : {}),
      ...(input.initialConnectionAccountGaps?.length
        ? { initialConnectionAccountGaps: input.initialConnectionAccountGaps }
        : {}),
      surface: input.surface ?? null,
      billingOrigin: input.billingOrigin ?? null,
      createdEventPayload: {
        toolPolicy: input.toolPolicy,
        ...(input.sessionMcpServers?.length ? { mcpServers: input.sessionMcpServers } : {}),
      },
      goal: input.goal
        ? {
            text: input.goal.text,
            ...(input.goal.successCriteria !== undefined
              ? { successCriteria: input.goal.successCriteria }
              : {}),
            ...(input.goal.rootConstraints !== undefined
              ? { rootConstraints: input.goal.rootConstraints }
              : {}),
            ...(input.goal.reportRequirements !== undefined
              ? { reportRequirements: input.goal.reportRequirements }
              : {}),
            ...(input.goal.maxAutoContinuations !== undefined
              ? { maxAutoContinuations: input.goal.maxAutoContinuations }
              : {}),
            ...(input.goal.mutationPolicy !== undefined
              ? { mutationPolicy: input.goal.mutationPolicy }
              : {}),
          }
        : null,
      initialAutomaticTitle: initialAutomaticTitleForSessionStart(
        session,
        input.initialAutomaticTitle,
      ),
      consumeNewSessionDraft: input.consumeNewSessionDraft ?? null,
      rememberNewSessionSelection: input.rememberNewSessionSelection ?? null,
      deferInitialTurn: input.deferInitialTurn === true,
    }),
  );
  // Initialization committed the initial turn, events and wake outbox together:
  // that commit is the acceptance. Live fanout and the immediate workflow wake
  // only shorten propagation; durable replay and the wake outbox recover them.
  // Start both before the response read, so start latency is unchanged, but
  // never wait on them: a stalled Temporal or NATS delays the run, not the caller.
  scheduleSessionStartPostCommit(input, session, {
    events: started.events,
    temporalWorkflowId: started.temporalWorkflowId,
    wakeRevision: started.workflowWakeRevision,
  });
  const persisted = await measureSessionStartPhase(
    input.startupObservability,
    "session_reload",
    () => requireSession(input.db, session.workspaceId, session.id),
  );
  const initialTurnId =
    started.turn?.id ??
    (await listSessionTurns(input.db, session.workspaceId, session.id, 1))[0]?.id ??
    null;
  return {
    session: { ...persisted, initialTurnId },
    changed: started.changed,
  };
}

/**
 * Deliver a committed session start's live events and immediate workflow wake
 * after the request returns. Both are replayable: SSE replays the event log and
 * the wake outbox keeps the revision until the worker claims the turn, so a
 * failure here is logged, never returned to a caller whose work was accepted.
 */
export function scheduleSessionStartPostCommit(
  input: {
    bus: EventBus;
    workflowClient: Pick<SessionWorkflowClient, "wakeSessionWorkflow">;
    startupObservability?: SessionStartObservability | null;
    schedulePostCommit?: (task: () => Promise<void>) => void;
  },
  session: Pick<Session, "accountId" | "workspaceId" | "id">,
  started: {
    events: SessionEvent[];
    temporalWorkflowId: string;
    wakeRevision: number | null;
  },
): void {
  const { wakeRevision } = started;
  if (started.events.length === 0 && wakeRevision === null) return;
  const task = async () => {
    await Promise.all([
      (async () => {
        if (started.events.length === 0) return;
        try {
          await measureSessionStartPhase(input.startupObservability, "event_fanout", () =>
            publishDurableSessionEvents(input.bus, session.workspaceId, session.id, started.events),
          );
        } catch {
          console.warn("[sessions] start event fanout failed; durable rows remain replayable", {
            errorClass: "PromptEventFanoutOperationError",
            errorCode: "session_start_event_fanout_failed",
            origin: "core",
          });
        }
      })(),
      (async () => {
        if (wakeRevision === null) return;
        try {
          await measureSessionStartPhase(input.startupObservability, "workflow_wake", () =>
            input.workflowClient.wakeSessionWorkflow({
              accountId: session.accountId,
              workspaceId: session.workspaceId,
              sessionId: session.id,
              workflowId: started.temporalWorkflowId,
              wakeRevision,
            }),
          );
        } catch {
          console.warn("[sessions] start workflow wake failed; durable outbox will retry", {
            errorClass: "WorkflowWakeOperationError",
            errorCode: "session_workflow_wake_failed",
            origin: "core",
          });
        }
      })(),
    ]);
  };
  const schedulePostCommit =
    input.schedulePostCommit ??
    ((pending: () => Promise<void>) => {
      void pending();
    });
  try {
    schedulePostCommit(task);
  } catch {
    console.warn("[sessions] start post-commit scheduling failed; durable recovery remains", {
      errorClass: "PromptPostCommitScheduleError",
      errorCode: "session_start_post_commit_schedule_failed",
      origin: "core",
    });
  }
}

export function workflowIdForSession(sessionId: string): string {
  return `session-${sessionId}`;
}

/** Explicit recovery, never a new prompt or a Pause/Resume command. */
export async function retryFailedSession(
  deps: ApiRouteDeps,
  grant: AccessGrant,
  workspaceId: string,
  sessionId: string,
  request: SessionRetryRequest,
): Promise<SessionRetryResponse> {
  requirePermission(grant, "sessions:control");
  await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: "session.control",
    surface: "core",
  });
  const replay = await withWorkspaceSubjectSessionActivityRls(
    deps.db,
    workspaceId,
    grant.subjectId,
    async (db) =>
      await getSessionRetryReceiptInTransaction(db, {
        workspaceId,
        sessionId,
        subjectId: grant.subjectId,
        request,
      }),
  );
  if (replay) return replay;
  const session = await requireSession(deps.db, workspaceId, sessionId);
  // A retry is a new model request: a reached task usage limit refuses it.
  await requireSessionUsageLimitAllows(
    deps.db,
    { accountId: grant.accountId, workspaceId, sessionId, runtime: true },
    { sink: deps.observability, boundary: "send" },
  );
  const failure = await getSessionEvent(deps.db, workspaceId, request.failureEventId);
  if (!failure || failure.sessionId !== sessionId)
    throw new SessionRetryConflictError("RETRY_STALE_FAILURE", "The failure event is unavailable");
  const turn = failure?.turnId ? await getSessionTurn(deps.db, workspaceId, failure.turnId) : null;
  const retainedModel = turn?.model ?? session.model;
  const settings = await resolveWorkspaceModelBoundarySettings(
    deps,
    grant,
    workspaceId,
    [request.model ?? retainedModel],
    retainedModel,
  );
  const model = canonicalConfiguredModel(settings, request.model ?? retainedModel)!;
  await assertWorkspaceModelPolicyAllows(deps.db, settings, workspaceId, model);
  assertReasoningEffortOffered(settings, model, request.reasoningEffort);
  const executionPolicy = withDeveloperSetupCredentialRestriction(
    resolveTurnExecutionPolicyV1(settings, {
      modelId: model,
      requestedModelId: request.model ?? null,
      modelSource: request.model === undefined ? "session" : "explicit",
      reasoningEffort:
        request.reasoningEffort ??
        fitSavedReasoningEffort(settings, model, turn?.reasoningEffort ?? session.reasoningEffort),
      reasoningSource: request.reasoningEffort === undefined ? "session" : "explicit",
      latencyMode: request.latencyMode ?? turn?.latencyMode ?? session.latencyMode,
      latencyModeSource: request.latencyMode === undefined ? "session" : "explicit",
    }),
    { grant, trustedMetadata: [session.metadata, turn?.metadata] },
  );
  await requireLimit(
    { ...deps, settings },
    {
      accountId: grant.accountId,
      workspaceId,
      initiatingHumanSubjectId: turn
        ? initiatingHumanForAllowance({
            initiator: turn.initiator,
            initiatingHumanSubjectId: await getSessionTurnInitiatingHumanSubjectId(
              deps.db,
              workspaceId,
              turn.id,
            ),
          })
        : null,
      action: "agent_run:create",
      quantity: 1,
      model,
      // A retry runs the failed turn again, billed as that turn was.
      ...(turn
        ? {
            acceptedTurn: { sessionId: session.id, turnId: turn.id },
            billingOrigin:
              (await readTurnBillingOrigin(deps.db, {
                accountId: grant.accountId,
                workspaceId,
                turnId: turn.id,
              })) ?? "app",
          }
        : {}),
    },
  );
  const result = await runIdempotentPersistenceTransaction(
    {
      stage: "session.retry",
      eventTypes: ["turn.recovery.requested", "session.status.changed"],
      maxAttempts: 3,
    },
    async () =>
      await withWorkspaceSubjectSessionActivityRls(
        deps.db,
        workspaceId,
        grant.subjectId,
        async (db) =>
          await retryFailedSessionInTransaction(db, {
            accountId: grant.accountId,
            workspaceId,
            sessionId,
            subjectId: grant.subjectId,
            request,
            executionPolicy,
          }),
      ),
  );
  // Fanout and workflow dispatch are reconstructible after the durable commit.
  // Never report an admitted retry as failed because one notification is down.
  void Promise.all([
    deps.workflowClient.requestSessionWorkflowWakeDispatch(),
    (async () => {
      const events = await Promise.all(
        result.eventIds.map((id) => getSessionEvent(deps.db, workspaceId, id)),
      );
      await publishDurableSessionEvents(
        deps.bus,
        workspaceId,
        sessionId,
        events.filter((event): event is SessionEvent => event !== null),
      );
    })(),
  ]).catch(() => {
    console.warn("[sessions] retry notification failed; durable recovery remains", {
      errorCode: "session_retry_notification_failed",
    });
  });
  return { outcome: result.outcome, turnId: result.turnId, failureEventId: result.failureEventId };
}
