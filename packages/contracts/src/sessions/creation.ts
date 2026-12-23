import { z } from "zod";
import * as primitives from "../primitives";
import { PersonalResourceAttachmentIntent, SessionVisibility } from "../access/user-resources";
import { AgentConfigRequest } from "../agent-config/config";
import { AgentLearningOverrides } from "../agent-learning";
import { SessionAvatar, SessionDescription } from "../bots";
import { BundledSkillSelection } from "../bundled-skills";
import { McpConnectionAccountSelections } from "../connections/mcp-accounts";
import { defineSchema } from "../define-schema";
import { ResourceRef } from "../files/resources";
import { GoalSpec } from "../goals/goals";
import { SessionSkills, defineSkillContractSchema } from "../installed-skills/session-skills";
import { LatencyMode } from "../models/latency";
import { OPENING_TOOLS_MAX } from "../opening-tools";
import { Permission } from "../permissions";
import { ReasoningEffort } from "../reasoning-effort";
import { SandboxBackend, SandboxSize } from "../sandbox/backends";
import { NestedAgentDepthValue } from "../session-topology-primitives";
import { SessionUsageLimitMicros } from "../session-usage-limits";
import { FirstPartyMcpToolName } from "../tools/first-party-tools";
import { SessionExcludedMcpServerIds, ToolRef } from "../tools/tool-refs";
import { VaultPolicy } from "../vaults";
import { WorkspaceInstructionPolicyRoleKeyInput } from "../workspace-instruction-policies";
import { rejectingRemovedFields } from "../workspaces/environment-variables";
import { SessionAgentAccess, SessionMemoryScope } from "./authorization";
import { SessionOperationKey } from "./control";
import { SESSION_INSTRUCTIONS_MAX_CHARACTERS } from "./control-responses";
import {
  SESSION_MCP_SERVERS_MAX,
  SessionMcpApprovalPolicies,
  SessionMcpServerInput,
} from "./mcp-servers";
import { MessageTimeZone } from "./model-context";

export const HostMcpCreateSelections = /* @__PURE__ */ defineSchema(() =>
  z
    .array(
      z
        .object({
          serverId: z.string().min(1).max(256),
          delegationId: primitives.uuid.transform((value) => value.toLowerCase()),
          generation: primitives.positiveInteger.safe(),
        })
        .strict(),
    )
    .max(128)
    .superRefine((values, ctx) => {
      if (new Set(values.map((value) => value.serverId)).size !== values.length)
        ctx.addIssue({ code: "custom", message: "Duplicate host server selection" });
    }),
);

export type HostMcpCreateSelection = z.input<typeof HostMcpCreateSelections>[number];

export const CreateSessionRequest = /* @__PURE__ */ defineSkillContractSchema(() =>
  rejectingRemovedFields(
    ["turnInstructions", "selectedHostMcpDelegations"],
    z
      .object({
        /** Omission inherits/defaults; [] disables bundles. Children may only narrow. */
        bundledSkillIds: BundledSkillSelection.optional(),
        /**
         * Optional UUID preallocated by an embedding host. This lets the host durably
         * link its own projection before Opengeni admits the initial turn. Replays
         * must pair it with the same idempotency key; Opengeni never derives host
         * identity or authorization from the UUID.
         */
        requestedSessionId: primitives.optionalUuid,
        /**
         * Optional usage limit for a new root task, in USD micros of API-equivalent
         * model usage; null or omission means no limit and zero stops before the
         * first model request. Only a person or trusted host may set it: agent
         * callers and child sessions are rejected. Servers without usage limits
         * strip unknown fields, so confirm `usageLimit.limitMicros` in the
         * response before relying on it.
         */
        usageLimitMicros: SessionUsageLimitMicros.nullable().optional(),
        /** Explicit external-owner grants for the direct initial turn only. */

        /** Top-level omission is workspace-visible. Agent-child omission inherits
         * the exact parent visibility; cross-visibility child creation is rejected.
         * Top-level private creation is an activated managed-cookie owning-human
         * capability, while a private child uses an exact live-parent-attempt
         * database capability. Both commit atomically. */
        visibility: SessionVisibility.default("workspace"),
        /** Agent-to-agent reach. Top-level omission is the platform default
         * `workspace`. An agent-created child inherits its parent's value on
         * omission and may only narrow it (workspace > user > session); a wider
         * explicit child value is rejected. Never widens human or API-key access. */
        agentAccess: SessionAgentAccess.default("workspace"),
        /** Identity comes from verified native/asUser authority, never request fields. */
        scopeSubjectId: z.never().optional(),
        endUser: z.never().optional(),
        /** Typed Memory selector. `user` requires canonical user authority. Children
         * inherit omission and may only narrow (workspace > user > off). */
        memoryScope: SessionMemoryScope.default("workspace"),
        initialMessage: z.string().min(1).optional(),
        /** Exempt the new session from the idle-session archive (for persistent agents). */
        keepLive: primitives.optionalBoolean,
        /**
         * No person will see or answer questions until this session's task ends
         * (an API automation or other headless run). The agent is told so, and
         * resolves open choices itself instead of asking; tools that wait for a
         * person are not offered. Frozen at create for every later turn;
         * omitted or false keeps the ordinary interactive behavior. Not
         * inherited by child sessions; a fork reads as attended.
         */
        unattended: primitives.optionalBoolean,
        /**
         * Start the chat with an agent the caller can use: it follows the
         * agent's current Instructions (and later edits). The agent's First
         * message is not sent; the app puts it in the composer instead.
         */
        agentId: primitives.optionalUuid,
        /** The new chat's name, description and avatar, as if a person set them
         * (a bot started from a template, for example). Display metadata only;
         * never sent to the model. */
        profile: z
          .object({
            title: z.string().trim().min(1).max(200).optional(),
            description: SessionDescription.optional(),
            avatar: SessionAvatar.optional(),
          })
          .strict()
          .optional(),
        // Creates the durable session shell without fabricating a user message or
        // starting an underlying agent turn. Realtime can then become the first
        // interaction and use the ordinary Send/Steer path when it delegates.
        // `standard` is the explicit spelling of the default (omitted) mode. A
        // client that sends a task usage limit also sends `standard`, so an
        // older server that predates usage limits (and accepts only
        // `realtime`) rejects the whole create before creating or starting
        // anything, instead of silently starting uncapped work.
        startMode: z.enum(["realtime", "standard"]).optional(),
        // Model-visible application context attached to the initial user message.
        // Standard timeline rendering omits it, while full event/audit reads retain
        // it. This is ordinary user-role content, not secret or privileged input.
        modelContext: primitives.string.trim().min(1).max(32768).optional(),
        // Tools the opening context is for, such as the tool that reaches the
        // open document or record it names: first-party names, or the names an
        // application's MCP server publishes for its tools. The first turn
        // loads them before its first model request, as a search by name
        // would, so it can use them without searching; the session's tool
        // block is unchanged. Decided once at creation. Names outside the
        // session's tool selection are ignored; this grants no tool or
        // permission.
        modelContextTools: z.array(z.string().min(1).max(200)).max(OPENING_TOOLS_MAX).optional(),
        // The IANA time zone of the person sending the initial message, so the
        // model sees its local time. Ignored without an initial message.
        timeZone: MessageTimeZone.optional(),
        // Per-session agent persona/system instructions (org-visible metadata, NOT a
        // secret). Rides the SAME system-level instructions channel the per-workspace
        // agentInstructions rides, composed AFTER the workspace persona so it refines
        // it for this one session — how a host delivers per-agent-type prompts without
        // leaking them into the user-visible timeline (it is NEVER emitted as an
        // event, unlike goal/initialMessage). Trimmed, non-empty, and bounded by the
        // shared durable session-instruction contract. Absent ⇒ byte-identical to
        // today.
        instructions: primitives.string
          .trim()
          .min(1)
          .max(SESSION_INSTRUCTIONS_MAX_CHARACTERS)
          .optional(),
        // Immutable prompt-policy role binding for matching one activated role
        // policy. This never derives from or grants a human workspace membership
        // role. Existing callers may continue to use normalized metadata.role as a
        // compatibility fallback by omitting this field.
        policyRole: WorkspaceInstructionPolicyRoleKeyInput.optional(),
        // For an agent-created child, omission inherits the trusted immediate
        // parent's repositories only; files require explicit selection. An explicit
        // array, including [], is
        // authoritative. Top-level omission remains []. Presence is resolved from
        // the raw request because this Zod default erases absent-vs-empty.
        resources: z.array(ResourceRef).default([]),
        // Inline skills are fixed onto the session. Child omission inherits the
        // trusted parent's selection; an explicit array, including [], wins.
        skills: SessionSkills.default([]),
        // Immutable workspace Skill identities to copy onto this session at

        // Skills: installation alone never exposes them to model context. Child
        // omission still inherits the parent's already-materialized session Skills.
        installedSkillIds: z
          .array(z.string().min(1).max(512))
          .max(32)
          .refine((ids) => new Set(ids).size === ids.length, {
            message: "installed Skill identities must be unique",
          })
          .optional(),
        // The same child omission rule applies to selected MCP tool refs. Top-level
        // omission still applies workspace-default capability MCP tools; explicit []
        // suppresses those defaults (the first-party Opengeni server remains added).
        // Servers attached in this request's `mcpServers` are selected either way.
        tools: z.array(ToolRef).default([]),
        excludedMcpServerIds: SessionExcludedMcpServerIds.optional(),
        metadata: z.record(primitives.string, z.unknown()).default({}),
        model: z.string().min(1).optional(),
        reasoningEffort: ReasoningEffort.optional(),
        latencyMode: LatencyMode.optional(),
        sandboxBackend: SandboxBackend.optional(),
        // A larger managed sandbox (more memory, processors and disk) for heavy
        // work, charged at a rate that scales with it. Omitted: a child sharing
        // its creator's box takes that box's size, any other session the
        // standard size. A child asking for a size its creator's box does not
        // have gets its own box unless it names `sandbox` explicitly, in which
        // case it joins and keeps that box's size. Never refuses a create: where
        // the size is unavailable the session gets the standard size.
        sandboxSize: SandboxSize.optional(),
        // The enrolled machine (a sandbox id) to run this session on; seeds the
        // active-sandbox pointer at creation so the FIRST turn routes to the chosen
        // machine (race-free: the pointer is committed before the worker turn
        // workflow can read it). An invalid/unowned/offline target fails the create.
        targetSandboxId: primitives.optionalUuid,
        // The working directory the targeted machine runs the session under. It may
        // be absolute or relative to the machine's persisted Hello root; the server
        // stores the resolved absolute value. Tilde is rejected because the control
        // plane has no authenticated home-directory fact. Only valid WITH
        // targetSandboxId; omitted selects the reported root.
        workingDir: z.string().min(1).optional(),
        // The rig to bind this session to (M3). Its ACTIVE version is resolved and
        // FROZEN onto the session at create. Omitted ⇒ inherit the workspace default;
        // null ⇒ explicitly create a rig-less session; UUID ⇒ bind that exact rig.
        // An id that does not name a rig in the workspace is a 422.
        rigId: z.string().uuid().nullable().optional(),
        // The workspace channel to file this session under (rail organization only).
        // Omitted/null ⇒ unfiled (inbox), except that a Site conversation is filed
        // in its Site's project. An id that does not name a channel in the
        // workspace is a 422.
        channelId: z.string().uuid().nullable().optional(),
        // The session goal. Omitted on a top-level `unattended: true` create
        // with an initial message, Opengeni sets one that stands for that
        // message, so the run keeps going until the agent completes or pauses
        // it; null creates the session without a goal.
        goal: GoalSpec.nullable().optional(),
        clientEventId: SessionOperationKey.optional(),
        // Workspace-scoped CREATE idempotency key: collapses concurrent/retried
        // create calls carrying the same key to a single session (partial unique
        // index on (workspace_id, create_idempotency_key)). Distinct from
        // clientEventId, whose uniqueness is per-session and so cannot dedup the
        // creation of a brand-new session. Absent means no create-dedup (each call
        // is an independent create).
        idempotencyKey: z.string().min(1).max(200).optional(),
        // The caller's new-chat draft revision this create was composed from. The
        // create carries its own content and is never refused over the draft.
        // Once an ordinary create is accepted, the draft is cleared only while it
        // is still at this revision or holds exactly what was sent; a newer draft
        // saved on another device stays. A realtime create keeps the editable
        // draft and updates only successful-create selection history. A failed
        // create leaves the draft intact.
        expectedNewSessionDraftRevision: z.number().int().nonnegative().optional(),
        agentLearning: AgentLearningOverrides.optional(),
        // A child may lower its inherited limit freely; an increase requires
        // workspace:admin and is checked again at the DB transaction boundary.
        maxNestedAgentDepth: NestedAgentDepthValue.optional(),
        // Permissions the session's first-party MCP token should carry. A top-level
        // omission uses the deployment's worker default; a child omission inherits
        // the creating session's effective grant. An explicit set is capped at
        // creation: every requested permission must be held by the creating grant.
        // A goal-bearing session whose explicit/effective set omits goals:manage is
        // rejected; creation never silently expands a child beyond that set.
        firstPartyMcpPermissions: z.array(Permission).optional(),
        // Exact model-visible selection from the broad first-party Opengeni MCP
        // catalog. Omission selects the safe non-connector default; [] intentionally
        // exposes none.
        // This does not grant authority: every registered tool is permission-gated.
        firstPartyMcpTools: z.array(FirstPartyMcpToolName).optional(),
        // One agent configuration: capabilities, identity, instructions alias and
        // renderer. Omission keeps today's behavior (or inherits a configured
        // parent). Children may only narrow.
        agent: AgentConfigRequest.optional(),
        // Which vaults this session's agent may resolve secret references from.
        // Intersected with `agent.vaultPolicy`; a child is further narrowed by
        // its ancestors' policies whenever it resolves. The task vault is always
        // included. Omission adds no narrowing.
        vaultPolicy: VaultPolicy.optional(),
        // Third-party MCP servers attached only to this session. For an agent-created
        // child, omission snapshots its trusted immediate parent's server definitions,
        // policies, connection refs, and encrypted credentials. Explicit arrays,
        // including [], are authoritative; non-empty explicit arrays require attach
        // permission. Credential headers are write-only: create responses and events
        // expose only SessionMcpServerMetadata. On a top-level create, every server
        // attached here is also selected as a strict tool ref whether `tools` is
        // omitted or explicit; list `{ kind: "mcp", id, eager: true }` in `tools`
        // only to change its startup/degradation markers.
        mcpServers: z.array(SessionMcpServerInput).max(SESSION_MCP_SERVERS_MAX).default([]),
        // Override approval policy without copying inherited capability definitions.
        // Unknown/disabled servers are rejected; curated approval floors still apply.
        mcpApprovalPolicies: SessionMcpApprovalPolicies.optional(),
        /** Optional account choices among the authenticated sender’s own connections. */
        connectionAuthorities: z.never().optional(),
        connectionAccounts: McpConnectionAccountSelections.default([]),
        /** Atomic owner issuance for the selected personal rig closure. */
        personalResourceAttachment: PersonalResourceAttachmentIntent.optional(),
        // Shared-sandbox placement (addendum 05 §D.1). Three-way union; OMITTED ⇒
        // today's behavior (a context-dependent default resolved server-side: from
        // inside a session → "shared" with the creator's box, top-level → "new"),
        // except a named targetSandboxId is always an own-box create ("new") because
        // a machine target is a different compute home. Explicit "shared"/{groupId}
        // plus a machine target is a 422.
        //   - "shared":  join the CREATOR's box. Requires a parent session (inferred
        //                from the worker-signed sessionId claim, never caller-supplied);
        //                top-level "shared" is a 422.
        //   - "new":     mint a fresh singleton box (group ≡ the new session's id).
        //   - {groupId}: join a SPECIFIC sibling group in THIS workspace (manager
        //                fan-out). Validated workspace-scoped (cross-workspace → 404).
        // A shared spawn inherits the box's (backend, os) — it is literally the same
        // box; the child cannot pick its own backend. Cross-workspace sharing is
        // forbidden by construction (the parent/group reads are RLS-workspace-scoped).
        sandbox: z
          .union([
            z.literal("shared"),
            z.literal("new"),
            z.object({
              groupId: primitives.uuid,
            }),
          ])
          .optional(),
      })
      .superRefine((value, context) => {
        if (value.startMode !== "realtime" && value.initialMessage === undefined) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["initialMessage"],
            message: "initialMessage is required unless startMode is realtime",
          });
        }
        // Blank text is no message: a first turn started from it could only fail.
        if (value.initialMessage !== undefined && value.initialMessage.trim().length === 0) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["initialMessage"],
            message: "initialMessage must contain text",
          });
        }
        if (value.startMode === "realtime" && value.initialMessage !== undefined) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["initialMessage"],
            message: "initialMessage must be omitted when startMode is realtime",
          });
        }
        if (value.startMode === "realtime" && value.modelContext !== undefined) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["modelContext"],
            message:
              "modelContext requires an initialMessage; attach it to a realtime entry instead",
          });
        }
        // A realtime create keeps its connectionAccounts: the server checks
        // them exactly as for a typed create, and the creator's first voice
        // call carries them. A personal-resource attachment still needs a
        // typed first turn, which accepts it with the person's fresh consent.
        if (value.startMode === "realtime" && value.personalResourceAttachment !== undefined) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["personalResourceAttachment"],
            message:
              "personalResourceAttachment requires an accepted initial turn and is not supported by realtime session staging",
          });
        }
        if (value.personalResourceAttachment?.expectedAuthorityEpoch !== undefined) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["personalResourceAttachment", "expectedAuthorityEpoch"],
            message: "new-session attachment authority epoch is derived by the server",
          });
        }
        // Canonical user authority and child inheritance are resolved by the core
        // create resolver, which rejects user Memory without that authority.
      }),
  ),
);

export type CreateSessionRequest = z.infer<typeof CreateSessionRequest>;

export const SessionTenancyCreateCapabilities = /* @__PURE__ */ defineSchema(() =>
  z.object({
    activated: primitives.boolean,
    canCreatePrivate: primitives.boolean,
    reason: z.enum(["available", "not_activated", "managed_session_required", "unavailable"]),
    /**
     * Who sees a new chat or schedule unless the person picks otherwise: the
     * organization's default, and always "workspace" when Only me isn't
     * available here.
     */
    defaultVisibility: z.enum(["private", "workspace"]).default("workspace"),
  }),
);

export type SessionTenancyCreateCapabilities = z.infer<typeof SessionTenancyCreateCapabilities>;
