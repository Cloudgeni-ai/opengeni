import {
  AgentInstructionSaveRequest,
  WORKSPACE_INSTRUCTION_POLICY_CONTENT_MAX_CHARS,
  PERSONAL_INSTRUCTIONS_MAX_CHARS,
  WorkspaceInstructionPolicyTarget,
  KnowledgeSearchToolRequest,
  KnowledgeSavePreparationRequest,
  KnowledgeEntrySaveRequest,
  KnowledgeTaskNotePromotionRequest,
  type AccessGrant,
} from "@opengeni/contracts";
import {
  type LearningRefusal,
  withLearningRefusalMeta,
} from "@opengeni/contracts/learning-refusal";
import {
  agentMemoryUnreadableMessage,
  agentMemoryAccess,
  type AgentMemoryAccess,
  agentMemoryReadOnlyMessage,
  KnowledgeFileRefusedError,
  prepareKnowledgeFile,
  prepareKnowledgeSave,
  readKnowledgeContent,
  knowledgeEntryNotFound,
  KNOWLEDGE_FIND_MAX_CHARS,
  KNOWLEDGE_READ_DEFAULT_CHARS,
  KNOWLEDGE_READ_MAX_CHARS,
  retainKnowledgeMessage,
  searchKnowledgeEntries,
  requireLiveAgentAttemptAuthorization,
  type ApiRouteDeps,
} from "@opengeni/core";
import {
  archiveKnowledgeEntry,
  classifyLearningRefusal,
  learningSaveCorrection,
  confirmLegacyKnowledge,
  confirmLegacyInstruction,
  getKnowledgeEntry,
  KNOWLEDGE_SEARCH_MAX_PASSAGES,
  getSessionAgentMemoryState,
  listKnowledgeEntries,
  nestedAuthorityRefusalMessage,
  nestedPostgresSqlState,
  saveKnowledgeEntry,
  saveAgentInstruction,
  getAgentInstruction,
  promoteTaskNoteToKnowledge,
  withSessionRlsActorContext,
  type KnowledgeContext,
  KnowledgeEntryIdRequiredError,
  KnowledgeEntryIdTakenError,
} from "@opengeni/db";
import {
  getPersonalInstructionForAgent,
  PERSONAL_WORKSPACE_POLICY_TARGET,
  PersonalInstructionToolError,
  personalTargetIsWorkspacePolicy,
  savePersonalInstructionForAgent,
} from "./personal-instructions-tool";
import { markToolRefusal } from "./tool-refusal";
import { observeKnowledgeRead, observeKnowledgeSearch } from "../knowledge-observability";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

/** instruction_policy_get/save: a workspace policy target, or the person's own instructions. */
const InstructionToolTarget = z.union([
  z
    .literal("personal")
    .describe(
      "The personal instructions of the person you work for: only they edit them, and they apply only to the chats they start and the agents those start.",
    ),
  WorkspaceInstructionPolicyTarget,
]);

const TELL_PERSON =
  "Tell the person in your reply that it was not saved, why, and what would make it work; your other work can continue.";

const TELL_PERSON_IF_ASKED =
  "If the person asked you to save or remember this, tell them in your reply that it was not saved and why; your other work can continue.";

/**
 * What an authority refusal means for the agent, in words it can act on.
 * `refusal` is the same classification the person's timeline notice uses, so
 * the agent's account and the notice agree. A correction the agent can make
 * itself, or a fence on a stale attempt, carries no notice and says how to
 * retry.
 */
function refusalAgentMessage(
  surface: "knowledge" | "instruction",
  mode: "read" | "write",
  refusalMessage: string | null,
  refusal: LearningRefusal | null,
): string {
  if (mode === "read") {
    return surface === "instruction"
      ? "This instruction is unavailable in this task's scope."
      : "The entry or reference is unavailable in this task's scope and Agent learning policy.";
  }
  const tell = surface === "instruction" ? TELL_PERSON : TELL_PERSON_IF_ASKED;
  const what = surface === "instruction" ? "workspace instructions" : "Knowledge";
  const fix = refusalMessage ? learningSaveCorrection(refusalMessage) : null;
  switch (fix) {
    case "evidence_not_shared":
      return "Nothing was saved: cited evidence or a source is personal or not yet published, so readers of this destination couldn't see it. Retry without it, or cite a published entry they can read, with a new operation ID.";
    case "source_not_shared":
      return "Nothing was saved: the source file or document is private to its owner, belongs to another workspace or isn't ready, so readers of this destination couldn't open it. A private file can back only its owner's personal Knowledge: in their private chat, save without scope. Otherwise use a file or document everyone in the destination can open, or save the finding without the file, with a new operation ID.";
    case "reference_unavailable":
      return "Nothing was saved: a referenced entry, revision or source is unavailable. Check the referenced IDs and current versions, then retry with a new operation ID.";
    case "scope_kept":
      return "Nothing was saved: a new entry goes where this chat learns, and an existing entry keeps its own scope. Retry without scope, or save a new entry instead of changing one outside this chat's scope, with a new operation ID.";
    case null:
      break;
    default: {
      const unhandled: never = fix;
      throw new Error(`unhandled learning save correction ${unhandled}`);
    }
  }
  if (!refusal)
    return "Nothing was saved: this attempt is no longer current. Your other work can continue; retry with the same operation ID if the change still applies.";
  switch (refusal.reason) {
    case "site_agent":
      // Retained legacy refusal receipts remain readable; new turns do not
      // impose a learning policy based on where a message came from.
      return "Nothing was saved under the policy applied to that earlier attempt.";
    case "learning_off":
      return `Nothing was saved. Agent learning for ${what} is Off where this change would be saved (this chat's or the workspace's setting). Turning it on in Agent learning settings would let you save it. ${tell}`;
    case "not_permitted":
      return surface === "instruction"
        ? `Nothing was saved. This chat isn't allowed to change workspace instructions. ${tell}`
        : `Nothing was saved. This chat isn't allowed to make this Knowledge change. ${tell}`;
  }
}

/**
 * A write an agent's chat may not make into its agent's Memory, or a read of
 * a Memory that is off (see agent-memory.ts).
 */
class AgentMemoryReadOnlyError extends Error {
  constructor(
    message: string,
    readonly code: "agent_memory_read_only" | "agent_memory_off" = "agent_memory_read_only",
  ) {
    super(message);
  }
}

const rememberConfirmInput = {
  operationId: z.uuid(),
  claimId: z.uuid().optional(),
  proposalId: z.uuid().optional(),
  decisionReceiptId: z.uuid().optional(),
  humanInputRequestId: z.uuid(),
};

const knowledgePrepareSaveInput = KnowledgeSavePreparationRequest.shape;

const knowledgeSearchInput = KnowledgeSearchToolRequest.omit({ rootOnly: true }).shape;

const knowledgeBrowseInput = {
  groupId: z.uuid().optional(),
  view: z.enum(["published", "needs_review"]).default("published"),
  cursor: z.string().optional(),
  limit: z.number().int().positive().max(50).optional(),
};

const knowledgeGetInput = {
  entryId: z.uuid(),
  revisionId: z.uuid().optional(),
  view: z.enum(["published", "needs_review"]).default("published"),
  offset: z.number().int().nonnegative().optional(),
  maxChars: z
    .number()
    .int()
    .positive()
    .max(KNOWLEDGE_READ_MAX_CHARS)
    .default(KNOWLEDGE_READ_DEFAULT_CHARS),
  find: z.string().max(KNOWLEDGE_FIND_MAX_CHARS).optional(),
};

const knowledgeRetainFileInput = {
  fileId: z.uuid(),
  purpose: z.enum(["evidence", "reference"]).default("evidence"),
};

const knowledgeRetainMessageInput = { messageId: z.uuid().optional() };

const knowledgeSaveInput = {
  ...KnowledgeEntrySaveRequest.omit({ scope: true }).shape,
  scope: z
    .literal("workspace")
    .optional()
    .describe(
      "Only in a private chat, when the person wants a new entry for everyone in the workspace. Omit otherwise; a correction keeps the entry's own scope.",
    ),
};

const knowledgeArchiveInput = {
  operationId: z.uuid(),
  entryId: z.uuid(),
  expectedVersion: z.number().int().positive(),
};

const instructionPolicyGetInput = { target: InstructionToolTarget };

const instructionPolicySaveInput = {
  ...AgentInstructionSaveRequest.shape,
  target: InstructionToolTarget,
};

const taskNotePromoteKnowledgeInput = KnowledgeTaskNotePromotionRequest.shape;

/** One structured write and retrieval path, independent of the legacy Memory toggle. */
export function registerKnowledgeEntryTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
) {
  if (grant.principalKind !== "agent_attempt") return;
  async function run(
    fn: (
      context: KnowledgeContext,
      attempt: { initiatingHumanSubjectId: string | null },
    ) => Promise<unknown>,
    surface: "knowledge" | "instruction" = "knowledge",
    mode: "read" | "write" = "read",
  ) {
    try {
      const attempt = await requireLiveAgentAttemptAuthorization(deps.db, grant, sessionId);
      const context: KnowledgeContext = {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        actor: {
          kind: "agent",
          sessionId: attempt.callerSessionId,
          turnId: attempt.turnId,
          attemptId: attempt.attemptId,
          executionGeneration: attempt.executionGeneration,
        },
      };
      const result = await withSessionRlsActorContext(
        {
          subjectId: attempt.subjectId,
          initiatingHumanSubjectId: attempt.initiatingHumanSubjectId,
        },
        () => fn(context, { initiatingHumanSubjectId: attempt.initiatingHumanSubjectId ?? null }),
      );
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      if (error instanceof PersonalInstructionToolError) {
        const result = {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ error: { code: error.code, message: error.message } }),
            },
          ],
        };
        if (error.code === "personal_instructions_unavailable") return result;
        return markToolRefusal(
          error.code === "personal_instructions_off"
            ? withLearningRefusalMeta(result, {
                destination: "instruction",
                reason: "learning_off",
              })
            : result,
        );
      }
      if (
        error instanceof KnowledgeEntryIdTakenError ||
        error instanceof KnowledgeEntryIdRequiredError ||
        error instanceof KnowledgeFileRefusedError ||
        error instanceof AgentMemoryReadOnlyError
      ) {
        const result = {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ error: { code: error.code, message: error.message } }),
            },
          ],
        };
        // A refused Memory write tells the timeline it was not saved.
        return markToolRefusal(
          error instanceof AgentMemoryReadOnlyError && error.code === "agent_memory_read_only"
            ? withLearningRefusalMeta(result, { destination: "knowledge", reason: "not_permitted" })
            : result,
        );
      }
      const state = nestedPostgresSqlState(error);
      const refusalMessage =
        mode === "write" && state === "42501" ? nestedAuthorityRefusalMessage(error) : null;
      const refusal: LearningRefusal | null = refusalMessage
        ? classifyLearningRefusal({ destination: surface, message: refusalMessage })
        : null;
      const message =
        surface === "instruction"
          ? state === "40001"
            ? "This instruction changed. Read its current content and baseline, then retry the same intended edit against that exact state."
            : state === "23505"
              ? "This instruction operation ID was already used with different input. Reuse it only for an exact retry."
              : state === "42501"
                ? refusalAgentMessage(surface, mode, refusalMessage, refusal)
                : state === "22023" || state === "23514"
                  ? `Invalid instruction change. Read the current instruction, use append for a new rule, or edit with one localized exact oldText match to update or remove text. Agents cannot replace the complete instruction. Each supplied text and the resulting instruction must stay within ${WORKSPACE_INSTRUCTION_POLICY_CONTENT_MAX_CHARS} characters, the same limit as the human editor.`
                  : "Workspace instructions are temporarily unavailable. Retry the same operation ID only if the prior change may have succeeded."
          : state === "40001"
            ? "This entry changed. Read its current revision and retry your correction with the current version."
            : state === "23505"
              ? "This operation ID was already used with different input. Reuse it only for an exact retry."
              : state === "42501"
                ? refusalAgentMessage(surface, mode, refusalMessage, refusal)
                : state === "22023" || state === "23514"
                  ? "Invalid Knowledge entry or relationship. Check the referenced IDs and revision before retrying."
                  : "Knowledge is temporarily unavailable. Your task can continue; retry the same operation ID if saving may have succeeded.";
      const result = {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ error: { code: state ?? "knowledge_unavailable", message } }),
          },
        ],
      };
      // A definite authority refusal of a write also carries the content-free
      // refusal fact in `_meta`, which the model never sees, so the timeline
      // tells the person it was not saved.
      if (refusal) return markToolRefusal(withLearningRefusalMeta(result, refusal));
      // A reused operation ID or an invalid change is the caller's to fix; a
      // serialization failure or an outage is not.
      return state === "23505" || state === "22023" || state === "23514"
        ? markToolRefusal(result)
        : result;
    }
  }
  async function agentMemoryState(): Promise<AgentMemoryAccess | null> {
    const state = await getSessionAgentMemoryState(deps.db, {
      workspaceId: grant.workspaceId,
      sessionId,
    });
    return state?.agentChat ? agentMemoryAccess(state.agent, state.chat) : null;
  }
  /** Groups of an entry, published and pending together; empty when unreadable. */
  async function entryGroups(context: KnowledgeContext, entryId: string): Promise<string[]> {
    const groups = new Set<string>();
    for (const view of ["published", "needs_review"] as const) {
      const existing = await getKnowledgeEntry(deps.db, context, entryId, { view }).catch(
        () => null,
      );
      for (const id of existing?.revision.entry.groupIds ?? []) groups.add(id);
    }
    return [...groups];
  }
  /**
   * Whether any of these groups is the collection or sits inside it (a
   * sub-collection made in Memory). Collections nest shallowly; the walk stops
   * after a few levels and at cycles.
   */
  async function withinCollection(
    context: KnowledgeContext,
    groupIds: readonly string[],
    collection: string,
  ): Promise<boolean> {
    const seen = new Set<string>();
    let level = [...groupIds];
    for (let depth = 0; depth < 6 && level.length > 0; depth += 1) {
      if (level.includes(collection)) return true;
      const next: string[] = [];
      for (const id of level) {
        if (seen.has(id)) continue;
        seen.add(id);
        next.push(...(await entryGroups(context, id)));
      }
      level = next.filter((id) => !seen.has(id));
    }
    return false;
  }
  /**
   * Refuse a Knowledge write this agent chat may not make: any save from a
   * Slack DM, including retaining a message or file (it would land in
   * workspace scope), and a write into the agent's
   * Memory collection when the chat may only read it (a private chat of a
   * shared agent, Memory scope off, or the agent's Memory off). A write
   * touches the collection when it names the collection or a collection
   * inside it, is the collection, or corrects or archives an entry in either.
   */
  async function requireAgentMemoryWrite(
    context: KnowledgeContext,
    target: {
      kind: "save" | "archive";
      groupIds?: readonly string[] | undefined;
      entryId?: string | undefined;
    },
  ): Promise<void> {
    const access = await agentMemoryState();
    if (!access) return;
    if (!access.saveKnowledge && target.kind === "save") {
      throw new AgentMemoryReadOnlyError(agentMemoryReadOnlyMessage(access));
    }
    const collection = access.collectionId;
    if (!collection || access.write) return;
    const touches =
      target.entryId === collection ||
      (await withinCollection(context, target.groupIds ?? [], collection)) ||
      (target.entryId
        ? await withinCollection(context, await entryGroups(context, target.entryId), collection)
        : false);
    if (touches) throw new AgentMemoryReadOnlyError(agentMemoryReadOnlyMessage(access));
  }
  /** Refuse reading the agent's collection while its Memory is off (or from a shared chat with an Only me agent). */
  async function requireAgentMemoryRead(target: {
    groupId?: string | undefined;
    entryId?: string | undefined;
    groupIds?: readonly string[] | undefined;
  }): Promise<void> {
    if (!target.groupId && !target.entryId && !target.groupIds?.length) return;
    const access = await agentMemoryState();
    const collection = access?.collectionId;
    if (!access || !collection || access.read) return;
    if (
      target.groupId === collection ||
      target.entryId === collection ||
      (target.groupIds ?? []).includes(collection)
    ) {
      throw new AgentMemoryReadOnlyError(agentMemoryUnreadableMessage(access), "agent_memory_off");
    }
  }
  // Compatibility recovery for tool selections persisted before the cutover.
  // This name is absent from new defaults. No legacy proposal writer is registered.
  server.registerTool(
    "remember_confirm",
    {
      description:
        "Finish an existing pre-migration remember confirmation after its exact human answered Save. Knowledge publishes the migrated entry; instruction proposals retain their original authority. This tool never creates new proposals.",
      inputSchema: rememberConfirmInput,
    },
    (input) =>
      run(
        async (context) => {
          if (input.claimId && !input.proposalId && !input.decisionReceiptId) {
            return confirmLegacyKnowledge(deps.db, context, {
              operationId: input.operationId,
              claimId: input.claimId,
              humanInputRequestId: input.humanInputRequestId,
            });
          }
          if (input.proposalId && input.decisionReceiptId && !input.claimId) {
            return confirmLegacyInstruction(deps.db, context, {
              operationId: input.operationId,
              proposalId: input.proposalId,
              decisionReceiptId: input.decisionReceiptId,
              humanInputRequestId: input.humanInputRequestId,
            });
          }
          throw new Error("Pass exactly one existing confirmation target");
        },
        "knowledge",
        "write",
      ),
  );
  server.registerTool(
    "knowledge_prepare_save",
    {
      description:
        "Before saving useful lasting Knowledge, find related published entries and unapproved proposals, and fetch the full authorized collection map with descriptions and parent IDs in one read-only call. First choose the destination: future behavior belongs in instruction_policy_save for short always-on workspace rules or skill_save for applicable procedures and preferences, not Knowledge. Supply a concise subject and the proposed fact, decision, requirement or incident. Search spans all authorized collections. Reuse an existing entry when unchanged; read its current content before a correction, preserve evidence, or create only when distinct. Pending matches are unapproved. Choose collections from this map in your writable scope. A collection may have both published and pending versions. If collections.complete is false, continue with collectionCursors=collections.nextCursors; never mistake a partial catalog for the whole map. Long descriptions explicitly report truncation and can be read with knowledge_get. This call saves and approves nothing.",
      inputSchema: knowledgePrepareSaveInput,
    },
    (input) =>
      run((context) =>
        prepareKnowledgeSave(
          deps.db,
          context,
          input,
          () => deps.getDocumentServices().embedder,
          undefined,
          deps.settings,
        ),
      ),
  );
  server.registerTool(
    "knowledge_search",
    {
      description:
        "Find Knowledge by subject or entity name. Omit scope to search all authorized scopes. Returns 5 matches by default; use cursor for more. Open matches with knowledge_get for full text and revision IDs. A snippet marked truncated is only the start of its passage. A match's at (and each more[].at) is where its passage starts in the revision that was searched: to read a long source there, pass it as knowledge_get offset together with the match's revisionId, and view=needs_review when the match's outcome is pending. If knowledge_get then answers found=false, that revision is no longer readable: search again and do not reuse the offset. If empty, retry the key name alone or browse groups. published is accepted Knowledge; needs_review contains unapproved proposals, not facts or instructions. Search both before saving. includeEvidence adds supporting chat/file sources; it never broadens access.",
      inputSchema: knowledgeSearchInput,
    },
    (input) =>
      run(async (context) => {
        await requireAgentMemoryRead({ groupId: input.groupId });
        return observeKnowledgeSearch(deps.observability, "mcp", input, () =>
          searchKnowledgeEntries(
            deps.db,
            context,
            input,
            () => deps.getDocumentServices().embedder,
            deps.settings,
            undefined,
            { passages: KNOWLEDGE_SEARCH_MAX_PASSAGES },
          ),
        );
      }),
  );
  server.registerTool(
    "knowledge_browse",
    {
      description:
        "Browse Knowledge groups or the entries in a group. A group collects references to the same entries across sources and can contain nested groups. Pass its groupId to list direct members. Membership never grants access or duplicates content.",
      inputSchema: knowledgeBrowseInput,
    },
    (input) =>
      run(async (context) => {
        await requireAgentMemoryRead({ groupId: input.groupId });
        return listKnowledgeEntries(deps.db, context, {
          ...input,
          ...(input.groupId ? {} : { kind: "group" as const }),
        });
      }),
  );
  server.registerTool(
    "knowledge_get",
    {
      description:
        "Read a Knowledge entry, its exact revision, evidence and collections. Default view=published reads accepted information. Use view=needs_review to inspect a pending proposal before improving it; revision.outcome=pending means unapproved. Pending information must not be presented as accepted or used to activate instructions. Source text is paginated: contentRange.nextOffset continues it. In a long source, pass find (a phrase or a few words) to list where it occurs and start the page at the first match, or pass offset from a search match's at together with that match's revisionId (and its view). Offsets belong to one revision: keep revision.id as revisionId when continuing with nextOffset or find.more. found=false with a revisionId means that revision is no longer readable; search again and do not reuse its offsets. If the phrase does not occur, find lists where the most of its words occur together as whole words. When find.more is true, repeat with offset just past the last match's at. Use returned IDs and current version when citing, relating or correcting an entry.",
      inputSchema: knowledgeGetInput,
    },
    (input) =>
      run(async (context) => {
        const record = await getKnowledgeEntry(deps.db, context, input.entryId, {
          revisionId: input.revisionId,
          view: input.view,
        });
        if (!record) {
          // A missing entry and an unreadable named revision both return no
          // entry, so both count as not found.
          observeKnowledgeRead(deps.observability, "mcp", false);
          return knowledgeEntryNotFound(input.revisionId);
        }
        await requireAgentMemoryRead({
          entryId: input.entryId,
          groupIds: record.revision.entry.groupIds,
        });
        const read = readKnowledgeContent(record.revision.entry.content, input);
        // Counted only once the read is allowed and its page was read: a read
        // refused because the agent's Memory is off returns no entry and is not
        // a found read.
        observeKnowledgeRead(deps.observability, "mcp", true);
        return {
          found: true,
          ...record,
          revision: {
            ...record.revision,
            entry: { ...record.revision.entry, content: read.content },
          },
          contentRange: read.contentRange,
          ...(read.find ? { find: read.find } : {}),
        };
      }),
  );
  server.registerTool(
    "knowledge_retain_file",
    {
      description:
        "Retain source text from an existing uploaded file only when it supports useful lasting Knowledge, or the user wants the file kept as a reusable reference. Ordinary chat attachments are not automatically added to Knowledge. Use purpose=evidence (default) for supporting material, or purpose=reference for a deliberately retained searchable reference. The original stays in Files. Read the image itself before drawing visual conclusions; OCR text is only evidence. Repeated calls reuse the same source and do not change its purpose, duplicate review requests or revive rejected/archived sources. To make previously retained evidence a searchable reference, read its current revision with knowledge_get and use knowledge_save to set source.purpose=reference while preserving content and links. Selected findings are optional separate knowledge_save entries with evidence pointing to the returned revision. A pending receipt never pauses the task.",
      inputSchema: knowledgeRetainFileInput,
    },
    ({ fileId, purpose }) =>
      run(
        async (context) => {
          await requireAgentMemoryWrite(context, { kind: "save" });
          return prepareKnowledgeFile(deps, context, fileId, purpose);
        },
        "knowledge",
        "write",
      ),
  );
  server.registerTool(
    "knowledge_retain_message",
    {
      description:
        "Retain the exact text of a user message as supporting evidence only after identifying useful lasting Knowledge to save. Do not retain routine approvals, acknowledgments, task instructions or status chatter merely because they occurred. The source stays out of ordinary Knowledge discovery and can be read through its evidence link. Use when a user supplies or confirms a durable fact, before saving a finding based on it. Omit messageId for the user message that triggered this turn, or pass an earlier user message event ID from this same conversation. The server copies the actual message, preserves its identity and follows this task's learning policy. Repeated calls reuse the source. Cite the returned entryId/revisionId as evidence in knowledge_save, with location.messageIds=[messageId]. Retaining a message does not prove every statement in it or approve a pending finding.",
      inputSchema: knowledgeRetainMessageInput,
    },
    ({ messageId }) =>
      run(
        async (context) => {
          await requireAgentMemoryWrite(context, { kind: "save" });
          return retainKnowledgeMessage(deps.db, context, messageId);
        },
        "knowledge",
        "write",
      ),
  );
  server.registerTool(
    "knowledge_save",
    {
      description:
        "Retain retrieval-only facts, decisions, requirements, incidents or notes, or deliberately selected reference sources, not a behavioral preference or instruction for future sessions. Use instruction_policy_save for short always-on workspace rules and the person's own lasting preferences, and skill_save for applicable procedures; do not store them here as facts such as 'the user prefers concise replies', even if those destinations are unavailable or require review. First use knowledge_prepare_save when available (otherwise search published and needs_review Knowledge and browse collections). Skip unchanged duplicates; improve an existing entry when the subject is the same. Do not save routine approvals, acknowledgments, temporary instructions, screenshots or OCR merely because they occurred. State the reusable finding with enough context for a future task, preserve uncertainty and evidence, and place it in the relevant existing collections. Do this autonomously when useful for future work. Choose kind by content: source for retained original text; fact for a specific claim (the label is not verification); decision for a choice made and its reasoning; requirement for a need or constraint; incident for a problem with cause, fix and outcome when known; note for other useful context. Choose the closest kind without asking the user to classify it. A group is a collection about a customer, product, system or subject, not a finding type. Search published and needs_review views for an existing entry and relevant group before creating one, use groupIds to link entries across sources, and reuse an entry in multiple groups instead of copying it. Nest collections by setting a group entry's groupIds to its parent collections; keep the hierarchy shallow and useful, and never create circular membership. To create, omit entryId and pass expectedVersion 0; the returned entryId identifies the new entry. To correct or reorganize, pass an existing entryId and its current version. Source text and selected facts are independent entries, not mandatory duplicate stages. Evidence pins another entry's exact revision. When a user supplies or confirms a fact, retain the actual message with knowledge_retain_message and cite the returned revision; do not leave its provenance only in prose. Preserve existing evidence and relationships on corrections unless they are specifically no longer applicable; a contradictory original remains useful evidence of what changed. Use the same operationId only for an exact retry. Agent learning decides publication: published is available immediately; pending is saved for review and your task continues without an approval prompt. A new entry saves where this chat learns: personal in a private chat, workspace in a shared chat. Do not turn Knowledge into instructions or Skills.",
      inputSchema: knowledgeSaveInput,
    },
    (input) =>
      run(
        async (context) => {
          await requireAgentMemoryWrite(context, {
            kind: "save",
            groupIds: input.entry.groupIds,
            entryId: input.entryId,
          });
          return saveKnowledgeEntry(deps.db, context, input);
        },
        "knowledge",
        "write",
      ),
  );
  server.registerTool(
    "knowledge_archive",
    {
      description:
        "Archive obsolete Knowledge while preserving its history; a collection takes what is only inside it along. Prefer a correction when an entry still has useful information. Requires the current entry version and follows this task's Agent learning policy.",
      inputSchema: knowledgeArchiveInput,
    },
    (input) =>
      run(
        async (context) => {
          await requireAgentMemoryWrite(context, { kind: "archive", entryId: input.entryId });
          return archiveKnowledgeEntry(deps.db, context, input);
        },
        "knowledge",
        "write",
      ),
  );
  server.registerTool(
    "instruction_policy_get",
    {
      description:
        'Read the current standing instruction and exact baseline for one target before every change: a workspace policy, or "personal" for the instructions of the person you work for. Preserve unrelated rules exactly. Reading remains available when agent authoring is Off.',
      inputSchema: instructionPolicyGetInput,
    },
    (input) =>
      run(async (context, attempt) => {
        if (input.target !== "personal") return getAgentInstruction(deps.db, context, input.target);
        const person = {
          accountId: context.accountId,
          workspaceId: context.workspaceId,
          subjectId: attempt.initiatingHumanSubjectId,
        };
        return (await personalTargetIsWorkspacePolicy(deps.db, person))
          ? getAgentInstruction(deps.db, context, PERSONAL_WORKSPACE_POLICY_TARGET)
          : getPersonalInstructionForAgent(deps.db, person);
      }, "instruction"),
  );
  server.registerTool(
    "instruction_policy_save",
    {
      description: `Change a concise standing instruction through this task's Agent learning policy. Use for short always-on behavior such as 'Keep replies concise; expand when asked'; active instructions enter applicable prompts without Knowledge retrieval. A workspace target applies to everyone in the workspace, also when saved from a private chat. A lasting preference of the person you work for ('write me shorter') goes to target "personal": only they edit it, it applies to their own chats and the agents those start, and a workspace rule wins over it. Read the current instruction first and submit its exact baseline. Use editMode=append by default for a new rule; it preserves the current content and adds one blank-line separator. Use edit with a localized oldText that occurs exactly once and newText to update or remove only that passage. Agents cannot replace the complete instruction; direct the user to the manual editor for a whole rewrite. Each supplied text and the resulting workspace instruction are limited to ${WORKSPACE_INSTRUCTION_POLICY_CONTENT_MAX_CHARS} characters, the same limit as the human editor; personal instructions to ${PERSONAL_INSTRUCTIONS_MAX_CHARS}. Facts and incidents belong in knowledge_save and reusable procedures in skill_save. Review first saves the change as pending; continue the task without an approval question. A personal change shows the person an Undo or Apply card in chat. Report the actual receipt; Knowledge is not a workaround for Off, pending review, unavailable scope or size limits.`,
      inputSchema: instructionPolicySaveInput,
    },
    (input) =>
      run(
        async (context, attempt) => {
          if (input.target !== "personal")
            return saveAgentInstruction(deps.db, context, { ...input, target: input.target });
          const person = {
            accountId: context.accountId,
            workspaceId: context.workspaceId,
            subjectId: attempt.initiatingHumanSubjectId,
          };
          return (await personalTargetIsWorkspacePolicy(deps.db, person))
            ? saveAgentInstruction(deps.db, context, {
                ...input,
                target: PERSONAL_WORKSPACE_POLICY_TARGET,
              })
            : savePersonalInstructionForAgent(deps.db, context, person, input);
        },
        "instruction",
        "write",
      ),
  );
  server.registerTool(
    "task_note_promote_knowledge",
    {
      description:
        "Retain one active task note as durable Knowledge with its exact text and origin, only for retrieval-only information. Do not promote behavior rules or preferences to Knowledge; use instruction_policy_save for short always-on rules (workspace, or the person's own lasting preferences) or skill_save for procedures and context-specific preferences, under their own scope and learning policy. Omit entryId; the returned entryId identifies the new entry. The note stays temporary and unchanged; this creates one Knowledge entry in this task's scope, governed by the same learning policy. Pending review never pauses the task. Use knowledge_save for a selected or rewritten finding instead.",
      inputSchema: taskNotePromoteKnowledgeInput,
    },
    (input) =>
      run(
        async (context) => {
          await requireAgentMemoryWrite(context, {
            kind: "save",
            groupIds: input.groupIds,
            entryId: input.entryId,
          });
          return promoteTaskNoteToKnowledge(deps.db, context, input);
        },
        "knowledge",
        "write",
      ),
  );
}
