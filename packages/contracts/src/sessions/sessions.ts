import { z } from "zod";
import * as primitives from "../primitives";
import { TurnInitiator, TurnInitiatorContext } from "../access/principals";
import { AgentEffectiveTools } from "../agent-config/effective-tools";
import { ResolvedAgentConfig } from "../agent-config/config";
import { SessionAvatar } from "../bots";
import { BundledSkillSelection } from "../bundled-skills";
import { defineSchema } from "../define-schema";
import { SessionAutomationWaitSummary } from "../event-triggers";
import { SessionRemovedRepository } from "../files/repositories";
import { ResourceRef } from "../files/resources";
import { SessionSkills, defineSkillContractSchema } from "../installed-skills/session-skills";
import { LatencyMode } from "../models/latency";
import { SessionOrgAgent } from "../organization-agents";
import { Permission } from "../permissions";
import { ReasoningEffort } from "../reasoning-effort";
import { SandboxBackend, SandboxOs, SandboxSize } from "../sandbox/backends";
import { SessionImportedArchive } from "./imported-archive";
import { SessionWaitingOn } from "../session-links";
import { NestedAgentDepthValue, SessionStatus } from "../session-topology-primitives";
import { SessionUsageLimit } from "../session-usage-limits";
import { FirstPartyMcpToolName } from "../tools/first-party-tools";
import { SessionEffectiveToolPolicy, SessionToolPolicy, ToolRef } from "../tools/tool-refs";
import { WorkspaceInstructionPolicyRoleKeyInput } from "../workspace-instruction-policies";
import { CodexCompactionMode } from "../workspaces/preferences";
import { SessionAgentAccess, SessionMemoryScope, SessionScopeSubjectId } from "./authorization";
import { SessionBackgroundCommandActivity } from "./background-commands";
import { EffectiveSessionControl } from "./control";
import { SessionMcpApprovalPolicies, SessionMcpServerMetadata } from "./mcp-servers";
import { NestedAgentDepthPolicySource } from "./spawn-depth";
import { SessionTenancyPublicProjection } from "./tenancy";
import { SessionRetention } from "./updates";

export const SessionAdmissionBlock = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      reason: z.enum([
        "database_claim_rejected",
        "initiator_membership_required",
        "personal_resource_grant_required",
      ]),
      sqlState: primitives.string.regex(/^[0-9A-Z]{5}$/).nullable(),
      retryPolicy: z.literal("explicit_recheck"),
      blockedAt: primitives.dateTime,
    })
    .strict(),
);

export type SessionAdmissionBlock = z.infer<typeof SessionAdmissionBlock>;

export const Session = /* @__PURE__ */ defineSkillContractSchema(() =>
  z.object({
    bundledSkillIds: BundledSkillSelection.optional(),
    id: primitives.uuid,
    workspaceId: primitives.uuid,
    accountId: primitives.uuid,
    status: SessionStatus,
    /** Accepted work is retained; Resume or a new Send/Steer rechecks admission. */
    admissionBlock: SessionAdmissionBlock.nullable().optional(),
    /** Detail-only dispatch evidence. A wake delivery attempt is not turn execution. */
    dispatchWait: z
      .object({
        state: z.enum(["pending", "acknowledged", "unavailable"]),
        attempts: primitives.nonnegativeInteger,
        nextAttemptAt: primitives.nullableString,
        lastError: primitives.nullableString,
      })
      .nullable()
      .optional(),
    /** Detail-only failure evidence through lastSequence; independent of timeline paging. */
    failureDiagnostics: z
      .object({
        eventId: primitives.uuid,
        sequence: primitives.nonnegativeInteger,
        turnId: primitives.nullableUuid,
        occurredAt: primitives.string,
        payload: z.unknown(),
      })
      .nullable()
      .optional(),
    /** Additive list projection. Detail reads may omit it. */
    backgroundCommandActivity: SessionBackgroundCommandActivity.optional(),
    /** Current non-deleted schedules targeting this session, including paused schedules. */
    hasSchedules: primitives.optionalBoolean,
    /**
     * An active schedule targeting this session can still start a run: not
     * paused, and not a one-time schedule whose time has passed.
     */
    hasUpcomingSchedules: primitives.optionalBoolean,
    /**
     * An active automation targeting this session will run when one of its
     * events arrives: it has an active event trigger and, if it runs once,
     * has not run yet.
     */
    waitingForEvents: z.boolean().optional(),
    /**
     * What the automations the reader can see are waiting for before they
     * continue this session: the next scheduled run and the first event.
     * Null when none of them can start a run; omitted by older servers and
     * for readers without schedule access.
     */
    automationWait: SessionAutomationWaitSummary.nullable().optional(),
    initialMessage: primitives.string,
    title: primitives.nullableString,
    titleSource: z.enum(["user", "agent"]).nullable(),
    /** One-line description shown with the title; display metadata, never sent to the model. */
    description: primitives.nullableString.default(null),
    /** Avatar shown with the title; display metadata, never sent to the model. */
    avatar: SessionAvatar.nullable().default(null),
    /**
     * The agent this chat was started with (see `./agents`); null for an
     * ordinary chat. Fixed at create. Omitted by older servers.
     */
    agentId: primitives.uuid.nullable().optional(),
    /**
     * The organization (Console) agent version this chat runs and what the
     * chat changed from it; null or omitted for every other chat.
     */
    orgAgent: SessionOrgAgent.nullable().optional(),
    // Per-session agent persona/system instructions supplied at create. Org-visible
    // metadata (exposed like title/goal), never a secret and never a timeline event.
    // null when the session carried none.
    instructions: primitives.nullableString,
    // Immutable prompt-policy role binding. This is separate from human
    // workspace membership roles and from memory selectors. Null keeps the
    // compatibility fallback to a normalized metadata.role value.
    policyRole: WorkspaceInstructionPolicyRoleKeyInput.nullable().default(null),
    /** Agent-to-agent reach declared at create; see {@link SessionAgentAccess}. */
    agentAccess: SessionAgentAccess.default("workspace"),
    /** Canonical native/asUser scope identity; null for unscoped service work. */
    scopeSubjectId: SessionScopeSubjectId.nullable().default(null),
    /** Typed Memory selector frozen at create; see {@link SessionMemoryScope}. */
    memoryScope: SessionMemoryScope.default("workspace"),
    resources: z.array(ResourceRef),
    /**
     * Repositories removed from the session and not attached again by a
     * person since; see {@link SessionRemovedRepository}. Omitted by legacy
     * readers.
     */
    removedRepositories: z.array(SessionRemovedRepository).optional(),
    skills: SessionSkills.default([]),
    tools: z.array(ToolRef),
    // Origin and optimistic-concurrency fence for the durable session policy.
    toolPolicy: SessionToolPolicy,
    toolPolicyVersion: primitives.positiveInteger,
    // Secret-safe current resolution, computed at an API/read or execution
    // boundary from IDs only. Optional because internal DB readers need not load
    // the workspace runtime registry.
    effectiveToolPolicy: SessionEffectiveToolPolicy.optional(),
    metadata: z.record(primitives.string, z.unknown()),
    /** Additive public tenancy projection; omitted by legacy/internal readers. */
    tenancy: SessionTenancyPublicProjection.optional(),
    /** Frozen creator fact used only for creation attribution/idempotent repair. */
    createdBy: TurnInitiator,
    createdByContext: TurnInitiatorContext,
    // Read projection: latest turn.started policy, or creation policy before any turn starts.
    // Accepted/queued turns and actor composer drafts retain their own explicit policy.
    model: primitives.string,
    reasoningEffort: ReasoningEffort,
    latencyMode: LatencyMode,
    sandboxBackend: SandboxBackend,
    // The OS the session's box runs. Defaults to 'linux' (today's only OS).
    sandboxOs: SandboxOs,
    // Present only when the session asked for a larger sandbox (`large`);
    // omitted means the standard size. Its box may still be standard when the
    // large size was unavailable at creation.
    sandboxSize: SandboxSize.optional(),
    // The shared-sandbox group the session's box belongs to. Equals the session's
    // own id for a singleton group (today's 1:1 default); equals the parent's
    // group when spawned shared (both sessions run in ONE box).
    sandboxGroupId: primitives.uuid,
    // The first-class swappable-sandbox POINTER (bring-your-own-compute M2). NULL
    // resolves to the session's own group sandbox (the backward-compat default);
    // a swap sets it to the target sandbox row. active_epoch is the second epoch
    // ABOVE the lease epoch, bumped on every swap so the routing proxy can fence a
    // stale in-flight op and retry against the new active sandbox.
    activeSandboxId: primitives.nullableUuid,
    activeEpoch: primitives.nonnegativeInteger,
    // The explicit connected-machine project root selected for this session.
    // Null means the enrolled agent's launch workspace root.
    workingDir: primitives.nullableString.default(null),
    // The rig this session rides (M3 runtime binding). Both are resolved and
    // FROZEN at session create: rigId names the rig, rigVersionId pins the exact
    // active version the session's box/env/setup/doctrine are built from for the
    // session's whole life (a later promote does NOT move an existing session).
    // Both null ⇒ a rig-less session (byte-for-byte today's behavior).
    rigId: primitives.nullableUuid.default(null),
    rigVersionId: primitives.nullableUuid.default(null),
    // Workspace channel this session is filed under (rail organization only;
    // a session tree is grouped by its ROOT session's channel). Null = unfiled.
    channelId: primitives.nullableUuid.default(null),
    // Non-default first-party MCP token permissions (manager-style sessions);
    // null means the fixed worker default set.
    firstPartyMcpPermissions: z.array(Permission).nullable(),
    // Exact model-visible Opengeni selection. The default omits connector-wide
    // tools; [] intentionally selects none.
    firstPartyMcpTools: z.array(FirstPartyMcpToolName),
    // Frozen agent configuration (migration 0559). null = a legacy session
    // with byte-identical historical behavior.
    agent: ResolvedAgentConfig.nullable().default(null),
    // Capability-level projection of what a configured session can use.
    // Omitted by internal readers; null for legacy sessions.
    effectiveTools: AgentEffectiveTools.nullable().optional(),
    // Per-session third-party MCP servers, metadata only. Credential values are
    // write-only and never appear here.
    mcpServers: z.array(SessionMcpServerMetadata).default([]),
    mcpApprovalPolicies: SessionMcpApprovalPolicies.optional(),
    // The manager session that spawned this one via session_create (set only
    // when the creating grant carried a worker-signed sessionId claim); null for
    // direct API creates and scheduled-task runs. When set, this session's
    // terminal-for-now transitions wake the parent.
    parentSessionId: primitives.nullableUuid,
    // Server-authored nested-agent lineage/policy. Root sessions are depth 0;
    // snapshots are immutable and govern only future descendant creation.
    rootSessionId: primitives.uuid,
    /**
     * The task root's usage limit and recorded API-equivalent model usage.
     * Returned by detail reads and create responses of servers that support
     * usage limits; omission means an older server or a list read, never "no
     * limit". A create that requested a limit must see it echoed here.
     */
    usageLimit: SessionUsageLimit.optional(),
    nestedAgentDepth: NestedAgentDepthValue,
    maxNestedAgentDepthOverride: NestedAgentDepthValue.nullable(),
    effectiveMaxNestedAgentDepth: NestedAgentDepthValue,
    nestedAgentDepthPolicySource: NestedAgentDepthPolicySource,
    nestedAgentDepthPolicySessionId: primitives.nullableUuid,
    // Workspace-scoped CREATE idempotency key the session was created under (the
    // dedup target collapsing double-submit/retry races to one session); null
    // when the create carried no key.
    createIdempotencyKey: primitives.nullableString,
    temporalWorkflowId: primitives.nullableString,
    activeTurnId: primitives.nullableUuid,
    // Provider-reported input tokens of the latest authoritative terminal
    // response. Null after a context transition or whenever that latest response
    // supplied no usable count, so an older response can never drive compaction.
    lastInputTokens: z.number().int().nonnegative().nullable(),
    queueVersion: primitives.nonnegativeInteger,
    queueHeadPosition: z.number().int(),
    queueTailPosition: z.number().int(),
    effectiveControl: EffectiveSessionControl,
    /** Current out-of-turn wait, independent of goals. Omitted by older servers.
     * An elapsed deadline means the recheck is due, not proof it has started. */
    inputWait: z
      .object({
        deadlineAt: primitives.string.datetime({ offset: true }),
        reason: primitives.string,
      })
      .nullable()
      .optional(),
    /** Who the chat waits on: the agent said so, or an open question or
     * approval. Omitted by older servers. See ./session-links.ts. */
    waitingOn: SessionWaitingOn.nullable().optional(),
    lastSequence: primitives.nonnegativeInteger,
    // Multi-account Codex (P1). codexPinnedCredentialId: the account this session is
    // manually PINNED to (null ⇒ follow the workspace active pointer).
    // codexLastCredentialId: the account the most recent turn actually ran on (the
    // "Running on:" indicator's source). Both are credential-row ids, null until set.
    codexPinnedCredentialId: primitives.nullableUuid,
    codexLastCredentialId: primitives.nullableUuid,
    /** Detail-read projection of the accepted current turn; never a future-account prediction. */
    codexCurrentSelection: z
      .object({
        credentialId: primitives.nullableString,
        waiting: primitives.boolean,
      })
      .nullable()
      .optional(),
    // Set at session create. remote_v2 ⇒ Codex remote compaction while the chat
    // stays on Codex; switching to another provider's model rebuilds the context
    // as a portable summary and turns the chat portable. portable ⇒ plaintext
    // compaction and free mid-session provider switching.
    codexCompactionMode: CodexCompactionMode,
    /**
     * The `code_search` decision frozen at create. A turn gets the tool only when
     * this is true, the deployment still offers it, the workspace is not Off, and
     * the turn has POSIX compute.
     */
    codeSearchEnabled: primitives.boolean.default(false),
    /** Personal (authenticated subject) workspace pin state, never workspace-global. */
    pinned: primitives.boolean.default(false),
    /** Stable pin ordering key; null when this subject has not pinned the session. */
    pinnedAt: primitives.nullableString.default(null),
    /** Optimistic pin-state revision; zero represents an absent pin relation. */
    pinVersion: primitives.nonnegativeInteger.default(0),
    /** Personal explicit acknowledgment state; opening the session never clears it. */
    unread: primitives.boolean.default(false),
    /**
     * True when this failed session's failure was consumed by its parent agent,
     * which owns the follow-up, so the rail does not ask a person to review it.
     * Absent when false and on older servers; treat absence as unhandled.
     */
    failureHandled: primitives.optionalBoolean,
    /**
     * True when this `requires_action` session waits only on questions it put
     * to the agent that started it, which still has them, so it does not wait
     * on a person. Absent when false and on older servers.
     */
    questionWithAgent: primitives.optionalBoolean,
    /** Personal power-user label for work the member intends to continue. */
    activelyWorking: primitives.boolean.default(false),
    /** Optimistic revision for unread/actively-working state. */
    attentionVersion: primitives.nonnegativeInteger.default(0),
    /** Personal archive state. Archived roots and their descendants leave the ordinary list. */
    archived: primitives.boolean.default(false),
    archivedAt: primitives.nullableString.default(null),
    /** Workspace-persisted read-only import, independent of a member's rail archive. */
    importedArchive: z.lazy(() => SessionImportedArchive).optional(),
    /**
     * Idle-session archive state and the keep-live exemption. Workspace-wide and
     * independent of a member's personal rail archive (`archived`). Absent on
     * older servers; treat absence as a live session without an exemption.
     */
    retention: z.lazy(() => SessionRetention).optional(),
    /**
     * Whether the session's next turns run unattended: no person will see or
     * answer a question until the task ends. Absent on older servers; treat
     * absence as attended. See `SessionUnattendedSetting` for where it comes from.
     */
    unattended: primitives.optionalBoolean,
    /** Optimistic archive-state revision; zero represents an absent personal relation. */
    archiveVersion: primitives.nonnegativeInteger.default(0),
    /**
     * Server-authoritative hierarchy summary populated on session-list reads.
     * Detail reads may omit it. The rail uses this instead of guessing a tree
     * from whichever global recency page happened to be loaded.
     */
    treeStats: z
      .object({
        directChildren: primitives.nonnegativeInteger,
        totalDescendants: primitives.nonnegativeInteger,
        runningDescendants: primitives.nonnegativeInteger,
        queuedDescendants: primitives.nonnegativeInteger,
        waitingDescendants: z.number().int().nonnegative().optional(),
        /** Descendants waiting on a person (not those whose questions are with their agent). */
        attentionDescendants: primitives.nonnegativeInteger,
        pausedDescendants: primitives.nonnegativeInteger,
        /**
         * Paused descendants whose work is parked for Resume: a turn still
         * open, queued or running. Absent from older servers.
         */
        pausedWorkDescendants: z.number().int().nonnegative().optional(),
        /** Historical failed lifecycle states, including already-reviewed failures. */
        failedDescendants: primitives.nonnegativeInteger,
        unreadDescendants: z.number().int().nonnegative().optional(),
        /**
         * Failed descendants that still need a person: this viewer has not
         * acknowledged the latest durable event and no parent agent consumed the
         * failure (see `failureHandled`).
         */
        unreadFailedDescendants: z.number().int().nonnegative().optional(),
        activelyWorkingDescendants: z.number().int().nonnegative().optional(),
        /**
         * Earliest moment one of the counted `attentionDescendants` entered
         * `requires_action` (the oldest still-open `requires_action` turn among
         * those descendants). Null when none is waiting; omitted by older servers.
         */
        attentionSince: z.string().nullable().optional(),
        /** Counts are lower bounds rather than exact totals when true. */
        truncated: primitives.boolean.default(false),
      })
      .optional(),
    /**
     * When this session's own open turn entered `requires_action`. Populated by
     * list and lineage reads for sessions whose status is `requires_action`;
     * null otherwise and omitted by older servers or detail reads.
     */
    requiresActionSince: z.string().nullable().optional(),
    /**
     * Only on rows of a list read with `scheduledRuns: "group"`: this row is
     * the first, in the list's order, of `count` runs of its automation
     * (chats the scheduler started for `metadata.scheduledTaskId`) that match
     * the same filters and the caller's access, itself included. The others are not listed; read them
     * with the `scheduledTaskId` filter. `truncated` makes `count` a lower
     * bound (counting stops at 100). Omitted by older servers and on rows of
     * no automation.
     */
    scheduledRuns: z
      .object({
        count: z.number().int().positive(),
        truncated: z.literal(true).optional(),
      })
      .optional(),
    /**
     * When the agent started waiting on a connection card (connect, reconnect
     * or more access) in this chat that is still open; null when none is.
     * While the session is idle it needs the person, as an approval does.
     * Omitted by older servers.
     */
    awaitingConnectionSince: z.string().nullable().optional(),
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);

export type Session = z.infer<typeof Session>;

/**
 * Additive receipt returned only by session creation. `activeTurnId` remains an
 * execution pointer and is correctly null while the first turn is queued;
 * embedders use this immutable identity to correlate their preallocated run.
 */
export const CreateSessionResponse = /* @__PURE__ */ defineSkillContractSchema(() =>
  Session.extend({
    initialTurnId: primitives.nullableUuid,
  }),
);

export type CreateSessionResponse = z.infer<typeof CreateSessionResponse>;
