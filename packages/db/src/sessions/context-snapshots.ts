import {
  type ConfigurationEffort,
  readReasoningConfiguration,
  reasoningConfigurationItem,
} from "@opengeni/codex";
import {
  AGENT_INSTRUCTIONS_CONTEXT_PREFIX,
  KNOWLEDGE_HINTS_CONTEXT_PREFIX,
  PERSONAL_INSTRUCTIONS_CONTEXT_PREFIX,
  PERSONAL_INSTRUCTIONS_NONE,
  REPOSITORY_SKILLS_CONTEXT_PREFIX,
  SESSION_INSTRUCTIONS_CONTEXT_PREFIX,
  SKILL_CATALOG_CONTEXT_PREFIX,
  SKILL_CATALOG_UPDATE_CONTEXT_PREFIX,
  SKILL_UPDATES_CONTEXT_PREFIX,
  type SkillContentVersion,
  WORKSPACE_FILESYSTEM_CONTEXT_PREFIX,
  WORKSPACE_GOVERNANCE_CONTEXT_PREFIX,
  WORKSPACE_GOVERNANCE_NONE,
  agentInstructionsContextItem,
  agentInstructionsContextText,
  applySkillCatalogUpdate,
  knowledgeHintsContextItem,
  parseSkillContentVersions,
  personalInstructionsContextBody,
  personalInstructionsContextItem,
  readAgentInstructionsContext,
  readKnowledgeHintsContext,
  readPersonalInstructionsContext,
  readRepositorySkillsContext,
  readSessionInstructionsContext,
  readSkillCatalogContext,
  readSkillCatalogUpdateContext,
  readSkillUpdatesContext,
  readWorkspaceFilesystemContext,
  readWorkspaceGovernanceContext,
  repositorySkillsContextItem,
  sameAgentInstructionsContext,
  sameSkillCatalog,
  sessionInstructionsContextItem,
  sessionInstructionsContextText,
  sessionInstructionsUnchangedContextText,
  skillCatalogContextItem,
  skillCatalogUpdate,
  skillCatalogUpdateContextItem,
  skillContentUpdate,
  skillContentVersionsText,
  skillUpdatesContextItem,
  workspaceFilesystemContextItem,
  workspaceGovernanceContextItem,
} from "@opengeni/contracts";
import { type SQL, and, asc, desc, eq, gt, lt, lte, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, withRlsContext, withoutSessionRlsActor } from "../database";
import { fromPostgresLosslessJson, withLosslessContentWriteVersion } from "../lossless-json";
import {
  orgAgentConfigSharesInstructions,
  readOrgAgentVersion,
} from "../organization-agent-runtime";
import { lockTurnAttemptWriteFenceTx } from "../session-attempt-fence";
import { liveSessionHistoryItem } from "../session-history-live";
import {
  readSessionPromptEpoch,
  readSessionPromptEpochSkillVersions,
  recordSessionPromptEpochSkillVersionsTx,
} from "../session-prompt-epochs";
import { timeOrderedUuid } from "../time-ordered-uuid";

type SessionContextChannel = {
  /** Error-message subject, for example "Skill catalog". */
  label: string;
  /** Turn metadata key freezing the snapshot for every attempt of the turn. */
  metadataKey: string;
  /** Literal content prefix that identifies this channel in stored history. */
  contentPrefix: string;
  read: (item: Record<string, unknown>) => string | null;
  item: (text: string) => Record<string, unknown>;
  /** Texts the model reads the same way; defaults to exact equality. */
  same?: (left: string, right: string) => boolean;
  /**
   * A channel whose changes can arrive as smaller update items: the model
   * reads the newest full item with every later update applied. A change
   * writes an update when `diff` gives one, otherwise a full item.
   */
  update?: {
    contentPrefix: string;
    read: (item: Record<string, unknown>) => string | null;
    item: (update: string) => Record<string, unknown>;
    /** The update from `previous` to `next`, or null when only a full item can say it. */
    diff: (previous: string, next: string) => string | null;
    apply: (text: string, update: string) => string | null;
  };
};

const SKILL_CATALOG_CHANNEL: SessionContextChannel = {
  label: "Skill catalog",
  metadataKey: "opengeniSkillCatalogHistoryId",
  contentPrefix: SKILL_CATALOG_CONTEXT_PREFIX,
  read: readSkillCatalogContext,
  item: skillCatalogContextItem,
  same: sameSkillCatalog,
  // A Skill save appends only the changed entries, not another full index.
  update: {
    contentPrefix: SKILL_CATALOG_UPDATE_CONTEXT_PREFIX,
    read: readSkillCatalogUpdateContext,
    item: skillCatalogUpdateContextItem,
    diff: skillCatalogUpdate,
    apply: applySkillCatalogUpdate,
  },
};

const REPOSITORY_SKILLS_CHANNEL: SessionContextChannel = {
  label: "Repository skills",
  metadataKey: "opengeniRepositorySkillsHistoryId",
  contentPrefix: REPOSITORY_SKILLS_CONTEXT_PREFIX,
  read: readRepositorySkillsContext,
  item: repositorySkillsContextItem,
};

const WORKSPACE_GOVERNANCE_CHANNEL: SessionContextChannel = {
  label: "Workspace governance",
  metadataKey: "opengeniWorkspaceGovernanceHistoryId",
  contentPrefix: WORKSPACE_GOVERNANCE_CONTEXT_PREFIX,
  read: readWorkspaceGovernanceContext,
  item: workspaceGovernanceContextItem,
};

const KNOWLEDGE_HINTS_CHANNEL: SessionContextChannel = {
  label: "Knowledge hints",
  metadataKey: "opengeniKnowledgeHintsHistoryId",
  contentPrefix: KNOWLEDGE_HINTS_CONTEXT_PREFIX,
  item: knowledgeHintsContextItem,
  read: readKnowledgeHintsContext,
};

const WORKSPACE_FILESYSTEM_CHANNEL: SessionContextChannel = {
  label: "Workspace filesystem",
  metadataKey: "opengeniWorkspaceFilesystemHistoryId",
  contentPrefix: WORKSPACE_FILESYSTEM_CONTEXT_PREFIX,
  read: readWorkspaceFilesystemContext,
  item: workspaceFilesystemContextItem,
};

const PERSONAL_INSTRUCTIONS_CHANNEL: SessionContextChannel = {
  label: "Personal instructions",
  metadataKey: "opengeniPersonalInstructionsHistoryId",
  contentPrefix: PERSONAL_INSTRUCTIONS_CONTEXT_PREFIX,
  read: readPersonalInstructionsContext,
  item: personalInstructionsContextItem,
};

const AGENT_INSTRUCTIONS_CHANNEL: SessionContextChannel = {
  label: "Agent instructions",
  metadataKey: "opengeniAgentInstructionsHistoryId",
  contentPrefix: AGENT_INSTRUCTIONS_CONTEXT_PREFIX,
  read: readAgentInstructionsContext,
  item: agentInstructionsContextItem,
  same: sameAgentInstructionsContext,
};

/**
 * The session's own instructions (`sessions.instructions`), changed since its
 * prompt epoch's system prompt was rendered (docs/prompt-epochs.md). Each
 * item's text is a pure function of the epoch's and the current
 * instructions, so equal text means nothing new.
 */
const SESSION_INSTRUCTIONS_CHANNEL: SessionContextChannel = {
  label: "Session instructions",
  metadataKey: "opengeniSessionInstructionsHistoryId",
  contentPrefix: SESSION_INSTRUCTIONS_CONTEXT_PREFIX,
  read: readSessionInstructionsContext,
  item: sessionInstructionsContextItem,
};

/**
 * Skills whose content version changed since the model was last told
 * (docs/prompt-epochs.md). Each item names only the new updates.
 */
const SKILL_UPDATES_CHANNEL: SessionContextChannel = {
  label: "Skill updates",
  metadataKey: "opengeniSkillUpdatesHistoryId",
  contentPrefix: SKILL_UPDATES_CONTEXT_PREFIX,
  read: readSkillUpdatesContext,
  item: skillUpdatesContextItem,
};

/** Persist the current catalog once per logical turn; retries reuse its exact snapshot. */
export async function ensureSessionSkillCatalog(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    expectedExecutionGeneration: number;
    expectedAttemptId: string;
    catalog: string;
    /**
     * The catalog lists no Skill: write nothing unless an earlier index must
     * be replaced, and return "" when the session never saw one.
     */
    omitWhenEmpty?: boolean;
  },
): Promise<string> {
  const { catalog, omitWhenEmpty, ...scope } = input;
  return (
    (await ensureSessionContextSnapshot(
      db,
      { ...scope, text: catalog, ...(omitWhenEmpty ? { omitWhenAbsent: true } : {}) },
      SKILL_CATALOG_CHANNEL,
    )) ?? ""
  );
}

/**
 * Persist the repository Skill index the run discovered in the live
 * workspace, once per logical turn, as a history item before the turn's first
 * history item (with that turn's id). Retries reuse the turn's snapshot even
 * when the workspace changed meanwhile. Nothing is written while the newest
 * item already shows the same index. Null means this run did not index the
 * workspace (a deferred run): nothing is written, and the turn keeps what the
 * model already reads, so a later attempt of the turn cannot add an item
 * between its requests. Returns the model-visible index, or null when there
 * is none.
 *
 * Discovery runs inside the model run, after this turn's history was loaded,
 * so the run shows the returned item at the same place itself (see the
 * runtime's `publishRepositorySkills`).
 */
export async function ensureSessionRepositorySkills(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    expectedExecutionGeneration: number;
    expectedAttemptId: string;
    index: string | null;
  },
): Promise<string | null> {
  const { index, ...scope } = input;
  return await ensureSessionContextSnapshot(
    db,
    { ...scope, text: index },
    REPOSITORY_SKILLS_CHANNEL,
  );
}

/**
 * Persist the rendered workspace governance once per logical turn, as a
 * history item before the turn that first sees a new value. Retries reuse the
 * turn snapshot. Null means no governance applies: nothing is written unless
 * earlier governance must be explicitly withdrawn. Returns the model-visible
 * governance, or null when none is visible.
 */
export async function ensureSessionWorkspaceGovernance(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    expectedExecutionGeneration: number;
    expectedAttemptId: string;
    governance: string | null;
  },
): Promise<string | null> {
  const { governance, ...scope } = input;
  const visible = await ensureSessionContextSnapshot(
    db,
    {
      ...scope,
      text: governance ?? WORKSPACE_GOVERNANCE_NONE,
      omitWhenAbsent: governance === null,
    },
    WORKSPACE_GOVERNANCE_CHANNEL,
  );
  return visible === null || visible === WORKSPACE_GOVERNANCE_NONE ? null : visible;
}

/**
 * Persist the personal instructions of the person this turn works for, once
 * per logical turn, as a history item before the turn that first sees a new
 * value (an edit, or another person starting a turn in a shared chat).
 * Retries reuse the turn snapshot. With none, nothing is written unless an
 * earlier block must be replaced. Returns the model-visible text, or null.
 */
export async function ensureSessionPersonalInstructions(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    expectedExecutionGeneration: number;
    expectedAttemptId: string;
    content: string | null;
  },
): Promise<string | null> {
  const { content, ...scope } = input;
  const body = personalInstructionsContextBody(content);
  const visible = await ensureSessionContextSnapshot(
    db,
    { ...scope, text: body, omitWhenAbsent: body === PERSONAL_INSTRUCTIONS_NONE },
    PERSONAL_INSTRUCTIONS_CHANNEL,
  );
  return visible === null || visible === PERSONAL_INSTRUCTIONS_NONE ? null : visible;
}

/**
 * Persist the active workspace's filesystem layout once per logical turn, as
 * a history item before the turn that first sees a new layout (for example
 * after the session moved to another machine). Retries reuse the turn
 * snapshot. Null means the turn has no sandbox: nothing is written and the
 * model keeps the layout it last read. Returns the model-visible layout.
 */
export async function ensureSessionWorkspaceFilesystem(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    expectedExecutionGeneration: number;
    expectedAttemptId: string;
    layout: string | null;
  },
): Promise<string | null> {
  const { layout, ...scope } = input;
  return await ensureSessionContextSnapshot(
    db,
    { ...scope, text: layout },
    WORKSPACE_FILESYSTEM_CHANNEL,
  );
}

/**
 * The skill catalog, workspace governance, personal instructions and
 * workspace filesystem layout of one turn, frozen under a single attempt
 * fence. Each result is what `ensureSessionSkillCatalog`,
 * `ensureSessionWorkspaceGovernance`, `ensureSessionPersonalInstructions` and
 * `ensureSessionWorkspaceFilesystem` return when called in that order, with
 * the same history items and turn metadata, in one transaction instead of
 * four. Personal instructions come after governance, which wins on conflict.
 */
export async function ensureSessionTurnContextSnapshots(
  db: Database,
  input: SessionContextScope & {
    catalog: string;
    knowledgeHints?: string | null;
    /** As `ensureSessionSkillCatalog`'s `omitWhenEmpty`. */
    omitEmptyCatalog?: boolean;
    governance: string | null;
    /** As `ensureSessionPersonalInstructions`'s `content`; omitted means none. */
    personalInstructions?: string | null;
    layout: string | null;
    /**
     * What this turn knows that the session's prompt epoch froze
     * (docs/prompt-epochs.md), on the turn's model (`promptEpochModelKey`):
     *
     * - `sessionInstructions`, the session's current instructions. When the
     *   epoch of the current live history on that model carries other ones,
     *   the change arrives as one developer item before this turn.
     * - `skills`, the content version of every Skill of the turn's Skill
     *   set. A Skill the model was told about with another version is named
     *   in one developer item before this turn.
     *
     * Without an epoch nothing is written: the epoch the next request starts
     * renders and records the current state itself. Omitted: not tracked.
     */
    promptEpoch?: {
      modelKey: string;
      sessionInstructions: string | null;
      skills?: readonly SkillContentVersion[];
    };
  },
): Promise<{
  skillCatalog: string;
  governance: string | null;
  personalInstructions: string | null;
  layout: string | null;
}> {
  const {
    catalog,
    omitEmptyCatalog,
    knowledgeHints,
    governance,
    personalInstructions,
    layout,
    promptEpoch,
    ...scope
  } = input;
  const personalBody = personalInstructionsContextBody(personalInstructions ?? null);
  const promptEpochEntries = promptEpoch
    ? await promptEpochSnapshotEntries(db, scope, promptEpoch)
    : [];
  const [skillCatalog, visibleGovernance, visiblePersonal, visibleLayout] =
    await ensureSessionContextSnapshots(db, scope, [
      {
        channel: SKILL_CATALOG_CHANNEL,
        input: { text: catalog, ...(omitEmptyCatalog ? { omitWhenAbsent: true } : {}) },
      },
      {
        channel: WORKSPACE_GOVERNANCE_CHANNEL,
        input: {
          text: governance ?? WORKSPACE_GOVERNANCE_NONE,
          omitWhenAbsent: governance === null,
        },
      },
      {
        channel: PERSONAL_INSTRUCTIONS_CHANNEL,
        input: {
          text: personalBody,
          omitWhenAbsent: personalBody === PERSONAL_INSTRUCTIONS_NONE,
        },
      },
      { channel: WORKSPACE_FILESYSTEM_CHANNEL, input: { text: layout } },
      ...(knowledgeHints === undefined
        ? []
        : [
            {
              channel: KNOWLEDGE_HINTS_CHANNEL,
              input: {
                text: knowledgeHints ?? "No current workspace hints.",
                omitWhenAbsent: knowledgeHints === null,
              },
            },
          ]),
      ...promptEpochEntries,
    ]);
  return {
    skillCatalog: skillCatalog ?? "",
    governance:
      visibleGovernance === null ||
      visibleGovernance === undefined ||
      visibleGovernance === WORKSPACE_GOVERNANCE_NONE
        ? null
        : visibleGovernance,
    personalInstructions:
      visiblePersonal === null ||
      visiblePersonal === undefined ||
      visiblePersonal === PERSONAL_INSTRUCTIONS_NONE
        ? null
        : visiblePersonal,
    layout: visibleLayout ?? null,
  };
}

/**
 * The entries of a turn snapshot that compare with the session's prompt
 * epoch on the turn's model: the session's instructions against the ones its
 * system prompt carries, and the Skills' content versions against the ones
 * the live history last told the model about (shared by every model of the
 * live history, since the notices are history items). Without an epoch the
 * baselines are the current state, so nothing is written: the epoch the next
 * request starts renders and records it itself. The turn is still frozen
 * without an item, so a retry that finds the epoch its first attempt started
 * never inserts an item before input an earlier request already sent.
 */
async function promptEpochSnapshotEntries(
  db: Database,
  scope: SessionContextScope,
  input: {
    modelKey: string;
    sessionInstructions: string | null;
    skills?: readonly SkillContentVersion[];
  },
): Promise<Array<{ channel: SessionContextChannel; input: SessionContextSnapshotInput }>> {
  const epoch = await readSessionPromptEpoch(db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    sessionId: scope.sessionId,
    modelKey: input.modelKey,
  });
  const entries: Array<{ channel: SessionContextChannel; input: SessionContextSnapshotInput }> = [
    {
      channel: SESSION_INSTRUCTIONS_CHANNEL,
      input: {
        text: sessionInstructionsContextText(
          epoch ? epoch.sessionInstructions : input.sessionInstructions,
          input.sessionInstructions,
        ),
        baselineText: sessionInstructionsUnchangedContextText(),
      },
    },
  ];
  if (input.skills) {
    // Any epoch of the live history knows its Skill versions; a model switch
    // has none of its own until its first request.
    const baseline = epoch
      ? { generation: epoch.generation, skillVersions: epoch.skillVersions }
      : await readSessionPromptEpochSkillVersions(db, scope);
    if (!baseline) {
      entries.push({ channel: SKILL_UPDATES_CHANNEL, input: { text: null, incremental: true } });
      return entries;
    }
    const known = parseSkillContentVersions(baseline.skillVersions);
    const update = skillContentUpdate(known, input.skills);
    const advanced = skillContentVersionsText(update.known);
    entries.push({
      channel: SKILL_UPDATES_CHANNEL,
      input: {
        text: update.text,
        incremental: true,
        ...(advanced !== skillContentVersionsText(known)
          ? {
              onDecided: (tx: Database) =>
                recordSessionPromptEpochSkillVersionsTx(tx, {
                  workspaceId: scope.workspaceId,
                  sessionId: scope.sessionId,
                  generation: baseline.generation,
                  skillVersions: advanced,
                }),
            }
          : {}),
      },
    });
  }
  return entries;
}

/**
 * The agent revision baked into a chat's system prompt
 * (`sessions.agent_prompt_revision`) and its instructions. Null for every chat
 * not bound to an agent revision, which never gets the agent layer. A deleted
 * agent (its revisions go with it) or a missing revision reads as
 * `instructions: null`, so the chat continues as a plain chat.
 */
export type SessionAgentPrompt = {
  agentId: string | null;
  revision: number;
  instructions: string | null;
  /**
   * Organization agent chats only: the version the chat runs this turn
   * (`agent_version`, frozen per turn). `revision` is then the version whose
   * Instructions are in the system prompt (`agent_prompt_version`).
   */
  orgVersion?: number;
  /**
   * Organization agent worker chats only (a chat started by another chat):
   * after a move they get the new version's Instructions only when that
   * version shares them with workers.
   */
  workerChat?: true;
};

/** Turn metadata key freezing the prompt revision for every attempt of a turn. */
const AGENT_PROMPT_REVISION_METADATA_KEY = "opengeniAgentPromptRevision";

/** Turn metadata key freezing the organization agent version for every attempt of a turn. */
export const ORG_AGENT_VERSION_METADATA_KEY = "opengeniOrgAgentVersion";

/**
 * Freeze a positive integer in the turn's metadata on its first attempt;
 * later attempts read the frozen value back. Fenced to the live attempt.
 */
async function freezeTurnMetadataInteger(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
  turn: { turnId: string; expectedExecutionGeneration: number; expectedAttemptId: string },
  key: string,
  value: number,
): Promise<number> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      scopedDb.transaction(async (tx) => {
        const fence = await lockTurnAttemptWriteFenceTx(tx, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: turn.turnId,
          executionGeneration: turn.expectedExecutionGeneration,
          attemptId: turn.expectedAttemptId,
        });
        if (!fence.allowed) throw new Error("Agent prompt attempt is fenced");
        const frozen = fence.turn.metadata[key];
        if (frozen !== undefined) {
          if (typeof frozen !== "number" || !Number.isSafeInteger(frozen) || frozen < 1)
            throw new Error(`Invalid ${key} receipt`);
          return frozen;
        }
        await tx
          .update(schema.sessionTurns)
          .set({ metadata: { ...fence.turn.metadata, [key]: value }, updatedAt: new Date() })
          .where(
            and(
              eq(schema.sessionTurns.workspaceId, input.workspaceId),
              eq(schema.sessionTurns.id, turn.turnId),
            ),
          );
        return value;
      }),
  );
}

/**
 * The organization agent version a chat runs, read once per turn: the first
 * attempt records it in the turn's metadata (`opengeniOrgAgentVersion`) and
 * retries reuse it, so a publish move between attempts never changes a turn's
 * tools or logins. Null for every chat that runs no organization agent.
 */
export async function readSessionOrgAgentVersion(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turn?: { turnId: string; expectedExecutionGeneration: number; expectedAttemptId: string };
  },
): Promise<{ agentId: string; version: number } | null> {
  const [row] = await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    (scopedDb) =>
      rawRows<{ agent_id: string | null; agent_version: number | null }>(
        scopedDb,
        sql`select s.agent_id::text as agent_id, s.agent_version
          from sessions s
          where s.workspace_id = ${input.workspaceId}::uuid and s.id = ${input.sessionId}::uuid`,
      ),
  );
  if (!row?.agent_id || row.agent_version === null || row.agent_version === undefined) return null;
  const version = input.turn
    ? await freezeTurnMetadataInteger(
        db,
        input,
        input.turn,
        ORG_AGENT_VERSION_METADATA_KEY,
        Number(row.agent_version),
      )
    : Number(row.agent_version);
  return { agentId: row.agent_id, version };
}

/**
 * An Only me agent serves only its owner's Only me chats. A chat shared
 * later, or one whose agent became Only me, continues as a plain chat.
 * `a` is the agent; the session is read by id.
 */
function boundAgentServesChatSql(input: { workspaceId: string; sessionId: string }): SQL {
  return sql`(a.visibility = 'workspace' or exists (
    select 1 from sessions chat
    where chat.workspace_id = ${input.workspaceId}::uuid
      and chat.id = ${input.sessionId}::uuid
      and chat.visibility = 'user_private'
      and chat.owner_subject_id = a.owner_subject_id))`;
}

/**
 * The bound agent's rows, read as the system: the session's binding to its
 * agent, with {@link boundAgentServesChatSql} for prompt reads, is the
 * authorization, whoever the turn acts for.
 */
export async function readBoundAgentRows<T extends Record<string, unknown>>(
  db: Database,
  input: { accountId: string; workspaceId: string },
  query: SQL,
): Promise<T | undefined> {
  return await withoutSessionRlsActor(() =>
    withRlsContext(
      db,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (scopedDb) => (await rawRows<T>(scopedDb, query))[0],
    ),
  );
}

/**
 * Pass `turn` from a turn attempt: the first attempt records the revision in
 * the turn's metadata and later attempts reuse it, so every attempt of a turn
 * builds the same system prompt even after an earlier attempt's compaction
 * folded a newer revision into the session.
 */
export async function readSessionAgentPrompt(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turn?: { turnId: string; expectedExecutionGeneration: number; expectedAttemptId: string };
  },
): Promise<SessionAgentPrompt | null> {
  const scope = { accountId: input.accountId, workspaceId: input.workspaceId };
  const session = await withRlsContext(db, scope, async (scopedDb) => {
    const [row] = await rawRows<{
      agent_id: string | null;
      revision: number | null;
      agent_version: number | null;
      agent_prompt_version: number | null;
      worker_chat: boolean | null;
    }>(
      scopedDb,
      sql`select s.agent_id::text as agent_id, s.agent_prompt_revision as revision,
          s.agent_version, s.agent_prompt_version,
          (s.parent_session_id is not null) as worker_chat
        from sessions s
        where s.workspace_id = ${input.workspaceId}::uuid and s.id = ${input.sessionId}::uuid`,
    );
    return row;
  });
  if (
    session &&
    session.agent_id &&
    session.agent_version !== null &&
    session.agent_version !== undefined
  ) {
    return await readSessionOrgAgentPrompt(db, input, {
      agentId: session.agent_id,
      version: Number(session.agent_version),
      promptVersion:
        session.agent_prompt_version === null || session.agent_prompt_version === undefined
          ? null
          : Number(session.agent_prompt_version),
      workerChat: session.worker_chat === true,
    });
  }
  if (!session || session.revision === null || session.revision === undefined) return null;
  let revision = Number(session.revision);
  const turn = input.turn;
  if (turn) {
    revision = await withRlsContext(db, scope, async (scopedDb) =>
      scopedDb.transaction(async (tx) => {
        const fence = await lockTurnAttemptWriteFenceTx(tx, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: turn.turnId,
          executionGeneration: turn.expectedExecutionGeneration,
          attemptId: turn.expectedAttemptId,
        });
        if (!fence.allowed) throw new Error("Agent prompt attempt is fenced");
        const frozen = fence.turn.metadata[AGENT_PROMPT_REVISION_METADATA_KEY];
        if (frozen !== undefined) {
          if (typeof frozen !== "number" || !Number.isSafeInteger(frozen) || frozen < 1)
            throw new Error("Invalid agent prompt revision receipt");
          return frozen;
        }
        await tx
          .update(schema.sessionTurns)
          .set({
            metadata: { ...fence.turn.metadata, [AGENT_PROMPT_REVISION_METADATA_KEY]: revision },
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.sessionTurns.workspaceId, input.workspaceId),
              eq(schema.sessionTurns.id, turn.turnId),
            ),
          );
        return revision;
      }),
    );
  }
  const agentId = session.agent_id ?? null;
  const row = agentId
    ? await readBoundAgentRows<{ instructions: string }>(
        db,
        scope,
        sql`select r.instructions
          from agent_revisions r
          join agents a on a.workspace_id = r.workspace_id and a.id = r.agent_id
          where r.workspace_id = ${input.workspaceId}::uuid
            and r.agent_id = ${agentId}::uuid
            and r.revision = ${revision}::integer
            and ${boundAgentServesChatSql(input)}`,
      )
    : undefined;
  return { agentId, revision, instructions: row?.instructions ?? null };
}

/**
 * An organization agent chat's prompt layer: the Instructions of
 * `agent_prompt_version` (null = no agent layer, a worker chat whose agent
 * does not share them), with both versions frozen for every attempt of the
 * turn. Versions are immutable, so an archived agent keeps its Instructions.
 */
async function readSessionOrgAgentPrompt(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turn?: { turnId: string; expectedExecutionGeneration: number; expectedAttemptId: string };
  },
  session: {
    agentId: string;
    version: number;
    promptVersion: number | null;
    workerChat: boolean;
  },
): Promise<SessionAgentPrompt | null> {
  if (session.promptVersion === null) return null;
  let revision = session.promptVersion;
  let orgVersion = session.version;
  if (input.turn) {
    revision = await freezeTurnMetadataInteger(
      db,
      input,
      input.turn,
      AGENT_PROMPT_REVISION_METADATA_KEY,
      revision,
    );
    orgVersion = await freezeTurnMetadataInteger(
      db,
      input,
      input.turn,
      ORG_AGENT_VERSION_METADATA_KEY,
      orgVersion,
    );
  }
  const row = await readOrgAgentVersion(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    agentId: session.agentId,
    version: revision,
  });
  return {
    agentId: session.agentId,
    revision,
    instructions: row?.instructions ?? null,
    orgVersion,
    ...(session.workerChat ? { workerChat: true } : {}),
  };
}

/**
 * Deliver an edit of the chat's agent made since its system prompt was built:
 * once per logical turn, as a developer history item before the turn that
 * first sees the new revision. Retries reuse the turn's snapshot. Nothing is
 * written while the newest item (or, without one, the system prompt) already
 * shows the current instructions; a revision that changed only other fields
 * shows nothing new. A deleted agent withdraws an earlier edit item and the
 * chat continues as a plain chat; an agent whose current revision cannot be
 * read changes nothing. Returns the model-visible item text, or null when the
 * system prompt alone applies.
 */
export async function ensureSessionAgentInstructions(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    expectedExecutionGeneration: number;
    expectedAttemptId: string;
    prompt: SessionAgentPrompt;
  },
): Promise<string | null> {
  const { prompt, ...scope } = input;
  if (prompt.orgVersion !== undefined && prompt.agentId) {
    // An organization agent chat moved to a newer version: its Instructions
    // arrive as a history item until compaction folds them into the prompt.
    const current = await readOrgAgentVersion(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      agentId: prompt.agentId,
      version: prompt.orgVersion,
    }).catch(() => null);
    // A worker chat keeps the Instructions it has when the version it moved
    // to does not share them with workers; nothing new is written.
    const shared =
      current !== null &&
      (prompt.workerChat !== true || orgAgentConfigSharesInstructions(current.config));
    return await ensureSessionContextSnapshot(
      db,
      {
        ...scope,
        text:
          shared && current
            ? agentInstructionsContextText({
                kind: "revision",
                revision: current.version,
                instructions: current.instructions,
              })
            : null,
        baselineText: agentInstructionsContextText(
          prompt.instructions === null
            ? { kind: "deleted" }
            : { kind: "revision", revision: prompt.revision, instructions: prompt.instructions },
        ),
      },
      AGENT_INSTRUCTIONS_CHANNEL,
    );
  }
  const current = prompt.agentId
    ? await readBoundAgentRows<{ revision: number; instructions: string | null }>(
        db,
        input,
        sql`select a.current_revision as revision, r.instructions
          from agents a
          left join agent_revisions r
            on r.workspace_id = a.workspace_id
            and r.agent_id = a.id
            and r.revision = a.current_revision
          where a.workspace_id = ${input.workspaceId}::uuid
            and a.id = ${prompt.agentId}::uuid
            and ${boundAgentServesChatSql(input)}`,
      )
    : undefined;
  return await ensureSessionContextSnapshot(
    db,
    {
      ...scope,
      text: !current
        ? agentInstructionsContextText({ kind: "deleted" })
        : current.instructions === null || current.instructions === undefined
          ? null
          : agentInstructionsContextText({
              kind: "revision",
              revision: Number(current.revision),
              instructions: current.instructions,
            }),
      baselineText: agentInstructionsContextText(
        prompt.instructions === null
          ? { kind: "deleted" }
          : {
              kind: "revision",
              revision: prompt.revision,
              instructions: prompt.instructions,
            },
      ),
    },
    AGENT_INSTRUCTIONS_CHANNEL,
  );
}

type SessionContextScope = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  expectedExecutionGeneration: number;
  expectedAttemptId: string;
};

type SessionContextSnapshotInput = {
  /**
   * The current text, or null when it cannot be read: the turn then keeps
   * whatever the model already reads and nothing is written.
   */
  text: string | null;
  /** Write nothing when the session has no earlier item of this channel. */
  omitWhenAbsent?: boolean;
  /**
   * What the model already reads when the session has no earlier item of
   * this channel (its system prompt). Text the model reads the same way
   * writes nothing, and the turn is frozen without an item.
   */
  baselineText?: string;
  /**
   * Each item says only what is new (`text`, null: nothing): it is written
   * whenever there is text, never compared with earlier items.
   */
  incremental?: boolean;
  /** Runs in the snapshot's transaction once this turn's item is decided (not on a retry's reuse). */
  onDecided?: (tx: Database) => Promise<void>;
};

async function ensureSessionContextSnapshot(
  db: Database,
  input: SessionContextScope & SessionContextSnapshotInput,
  channel: SessionContextChannel,
): Promise<string | null> {
  const { text, omitWhenAbsent, baselineText, ...scope } = input;
  const [visible] = await ensureSessionContextSnapshots(db, scope, [
    {
      channel,
      input: {
        text,
        ...(omitWhenAbsent !== undefined ? { omitWhenAbsent } : {}),
        ...(baselineText !== undefined ? { baselineText } : {}),
      },
    },
  ]);
  return visible ?? null;
}

function sessionContextChannelItemSql(contentPrefix: string): SQL {
  return sql`${schema.sessionHistoryItems.item}->>'type' = 'message'
    and ${schema.sessionHistoryItems.item}->>'role' = 'developer'
    and starts_with(${schema.sessionHistoryItems.item}->>'content', ${contentPrefix})`;
}

/**
 * The newest item of a channel and the text the model reads from it: the
 * newest active one, or the turn's frozen one (`frozenId`, active or not).
 * For a channel with update items, the text is the newest full item at or
 * before it with every later update up to it applied, and the item is the
 * newest of either kind.
 */
async function readSessionContextChannel(
  tx: Database,
  scope: SQL | undefined,
  channel: SessionContextChannel,
  frozenId: string | undefined,
): Promise<{ previous: { id: string } | undefined; previousText: string | null }> {
  const columns = {
    id: schema.sessionHistoryItems.id,
    position: schema.sessionHistoryItems.position,
    item: schema.sessionHistoryItems.item,
    itemCodecVersion: schema.sessionHistoryItems.itemCodecVersion,
  };
  const decode = (row: { item: unknown; itemCodecVersion: unknown }) =>
    fromPostgresLosslessJson(
      row.item as Record<string, unknown>,
      row.itemCodecVersion as never,
    ) as Record<string, unknown>;
  const update = channel.update;
  if (!update) {
    const [previous] = await tx
      .select(columns)
      .from(schema.sessionHistoryItems)
      .where(
        and(
          scope,
          frozenId !== undefined
            ? eq(schema.sessionHistoryItems.id, frozenId)
            : and(liveSessionHistoryItem(), sessionContextChannelItemSql(channel.contentPrefix)),
        ),
      )
      .orderBy(desc(schema.sessionHistoryItems.position))
      .limit(1);
    return { previous, previousText: previous ? channel.read(decode(previous)) : null };
  }
  // The newest item of either kind (or the frozen one) bounds the fold.
  const [last] = await tx
    .select(columns)
    .from(schema.sessionHistoryItems)
    .where(
      and(
        scope,
        frozenId !== undefined
          ? eq(schema.sessionHistoryItems.id, frozenId)
          : and(
              liveSessionHistoryItem(),
              or(
                sessionContextChannelItemSql(channel.contentPrefix),
                sessionContextChannelItemSql(update.contentPrefix),
              ),
            ),
      ),
    )
    .orderBy(desc(schema.sessionHistoryItems.position))
    .limit(1);
  if (!last) return { previous: undefined, previousText: null };
  const lastItem = decode(last);
  const lastFull = channel.read(lastItem);
  if (lastFull !== null) return { previous: last, previousText: lastFull };
  if (update.read(lastItem) === null) return { previous: last, previousText: null };
  // A frozen item may be inactive since a compaction; the items between it
  // and its full item were live together, so read them whatever their flag.
  const live = frozenId === undefined ? liveSessionHistoryItem() : undefined;
  const [full] = await tx
    .select(columns)
    .from(schema.sessionHistoryItems)
    .where(
      and(
        scope,
        live,
        lt(schema.sessionHistoryItems.position, last.position),
        sessionContextChannelItemSql(channel.contentPrefix),
      ),
    )
    .orderBy(desc(schema.sessionHistoryItems.position))
    .limit(1);
  let text = full ? channel.read(decode(full)) : null;
  if (!full || text === null) return { previous: undefined, previousText: null };
  const updates = await tx
    .select(columns)
    .from(schema.sessionHistoryItems)
    .where(
      and(
        scope,
        live,
        gt(schema.sessionHistoryItems.position, full.position),
        lte(schema.sessionHistoryItems.position, last.position),
        sessionContextChannelItemSql(update.contentPrefix),
      ),
    )
    .orderBy(asc(schema.sessionHistoryItems.position));
  for (const row of updates) {
    const body = update.read(decode(row));
    if (body !== null) text = update.apply(text, body) ?? text;
  }
  return { previous: last, previousText: text };
}

/**
 * Freeze several context channels for the turn under one attempt fence, in
 * order. Each channel behaves exactly as its own transaction would, in the
 * same order: each new item goes before the turn's earliest item, so a later
 * channel's item lands before an earlier one's (skill catalog, governance,
 * layout are stored as layout, governance, catalog, then the user message).
 * The turn metadata is written once.
 */
async function ensureSessionContextSnapshots(
  db: Database,
  input: SessionContextScope,
  entries: ReadonlyArray<{ channel: SessionContextChannel; input: SessionContextSnapshotInput }>,
): Promise<Array<string | null>> {
  const first = entries[0];
  if (!first) return [];
  return withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      scopedDb.transaction(async (tx) => {
        const fence = await lockTurnAttemptWriteFenceTx(tx, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          executionGeneration: input.expectedExecutionGeneration,
          attemptId: input.expectedAttemptId,
        });
        if (!fence.allowed) {
          const labels = entries.map((entry) => entry.channel.label).join(", ");
          throw new Error(`${labels} attempt is fenced`);
        }
        const scope = and(
          eq(schema.sessionHistoryItems.workspaceId, input.workspaceId),
          eq(schema.sessionHistoryItems.sessionId, input.sessionId),
        );
        let metadata = fence.turn.metadata;
        let metadataChanged = false;
        const freeze = (key: string, value: string | false) => {
          metadata = { ...metadata, [key]: value };
          metadataChanged = true;
        };
        const results: Array<string | null> = [];
        for (const { channel, input: entry } of entries) {
          const lower = channel.label.toLowerCase();
          const same = channel.same ?? ((left: string, right: string) => left === right);
          const frozen = metadata[channel.metadataKey];
          if (frozen !== undefined && frozen !== false && typeof frozen !== "string")
            throw new Error(`Invalid ${lower} receipt`);
          // A turn frozen without any item of this channel keeps seeing none.
          if (frozen === false) {
            results.push(null);
            continue;
          }
          const { previous, previousText } = await readSessionContextChannel(
            tx,
            scope,
            channel,
            typeof frozen === "string" ? frozen : undefined,
          );
          if (frozen !== undefined) {
            if (previousText === null) throw new Error(`Missing durable ${lower} snapshot`);
            results.push(previousText);
            continue;
          }
          const text = entry.text;
          let historyId = previous?.id;
          if (entry.incremental && text === null) {
            freeze(channel.metadataKey, false);
            await entry.onDecided?.(tx);
            results.push(null);
            continue;
          }
          if (
            !entry.incremental &&
            !previous &&
            (text === null ||
              entry.omitWhenAbsent ||
              (entry.baselineText !== undefined && same(entry.baselineText, text)))
          ) {
            freeze(channel.metadataKey, false);
            results.push(null);
            continue;
          }
          const changed =
            text !== null &&
            (entry.incremental || previousText === null || !same(previousText, text))
              ? text
              : null;
          // Against an index the model holds, a smaller update says the same.
          const update =
            changed !== null && previousText !== null && channel.update
              ? channel.update.diff(previousText, changed)
              : null;
          const updated =
            update !== null && previousText !== null
              ? channel.update!.apply(previousText, update)
              : null;
          const written = updated !== null ? updated : changed;
          if (written !== null) {
            const [boundary] = await tx
              .select({ position: schema.sessionHistoryItems.position })
              .from(schema.sessionHistoryItems)
              .where(
                and(
                  scope,
                  liveSessionHistoryItem(),
                  eq(schema.sessionHistoryItems.turnId, input.turnId),
                ),
              )
              .orderBy(asc(schema.sessionHistoryItems.position))
              .limit(1);
            let position: number;
            if (boundary) {
              const [prior] = await tx
                .select({ position: schema.sessionHistoryItems.position })
                .from(schema.sessionHistoryItems)
                .where(and(scope, lt(schema.sessionHistoryItems.position, boundary.position)))
                .orderBy(desc(schema.sessionHistoryItems.position))
                .limit(1);
              position = prior
                ? (prior.position + boundary.position) / 2
                : boundary.position - 0.25;
              if (!(position < boundary.position) || (prior && !(position > prior.position)))
                throw new Error(`${channel.label} position exhausted`);
            } else {
              if (fence.turn.source !== "compaction")
                throw new Error(`${channel.label} requires durable accepted input`);
              const [tail] = await tx
                .select({ position: schema.sessionHistoryItems.position })
                .from(schema.sessionHistoryItems)
                .where(scope)
                .orderBy(desc(schema.sessionHistoryItems.position))
                .limit(1);
              position = tail ? Math.floor(tail.position) + 1 : 0;
            }
            historyId = timeOrderedUuid();
            await tx.insert(schema.sessionHistoryItems).values(
              withLosslessContentWriteVersion(
                {
                  id: historyId,
                  accountId: input.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  turnId: input.turnId,
                  position,
                  item:
                    updated !== null && update !== null
                      ? channel.update!.item(update)
                      : channel.item(written),
                },
                "item",
                "itemCodecVersion",
              ),
            );
          }
          if (!historyId) throw new Error(`Missing ${lower} history identity`);
          freeze(channel.metadataKey, historyId);
          await entry.onDecided?.(tx);
          results.push(written ?? previousText);
        }
        if (metadataChanged)
          await tx
            .update(schema.sessionTurns)
            .set({ metadata, updatedAt: new Date() })
            .where(
              and(
                eq(schema.sessionTurns.workspaceId, input.workspaceId),
                eq(schema.sessionTurns.id, input.turnId),
              ),
            );
        return results;
      }),
  );
}

/** Install an effort update before accepted input, or at the maintenance tail, under the attempt fence. */
export async function ensureSessionReasoningConfiguration(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    expectedExecutionGeneration: number;
    expectedAttemptId: string;
    effort: ConfigurationEffort;
  },
): Promise<ConfigurationEffort> {
  return withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      scopedDb.transaction(async (tx) => {
        const fence = await lockTurnAttemptWriteFenceTx(tx, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: input.turnId,
          executionGeneration: input.expectedExecutionGeneration,
          attemptId: input.expectedAttemptId,
        });
        if (!fence.allowed) throw new Error("Reasoning configuration attempt is fenced");
        if (fence.turn.reasoningEffort !== input.effort)
          throw new Error("Reasoning configuration differs from accepted turn");
        // Read only small control records and positions, never the full conversation.
        const scope = and(
          eq(schema.sessionHistoryItems.workspaceId, input.workspaceId),
          eq(schema.sessionHistoryItems.sessionId, input.sessionId),
          liveSessionHistoryItem(),
        );
        const controls = await tx
          .select({
            item: schema.sessionHistoryItems.item,
            itemCodecVersion: schema.sessionHistoryItems.itemCodecVersion,
          })
          .from(schema.sessionHistoryItems)
          .where(
            and(
              scope,
              sql`${schema.sessionHistoryItems.item}->>'type' = 'unknown'`,
              sql`${schema.sessionHistoryItems.item}->'opengeniReasoningConfiguration' IS NOT NULL`,
            ),
          )
          .orderBy(desc(schema.sessionHistoryItems.position))
          .limit(1);
        const state = controls[0]
          ? readReasoningConfiguration(
              fromPostgresLosslessJson(controls[0].item, controls[0].itemCodecVersion),
            )
          : null;
        if (state?.turnId === input.turnId || state?.effort === input.effort)
          return state.baselineEffort;
        const [boundary] = await tx
          .select({ position: schema.sessionHistoryItems.position })
          .from(schema.sessionHistoryItems)
          .where(and(scope, eq(schema.sessionHistoryItems.turnId, input.turnId)))
          .orderBy(asc(schema.sessionHistoryItems.position))
          .limit(1);
        let position: number;
        if (!boundary) {
          if (fence.turn.source !== "compaction")
            throw new Error("Reasoning update requires durable accepted input");
          // Maintenance turns deliberately have no user message. Append before
          // the compaction trigger; include inactive rows when reserving a slot.
          const [tail] = await tx
            .select({ position: schema.sessionHistoryItems.position })
            .from(schema.sessionHistoryItems)
            .where(
              and(
                eq(schema.sessionHistoryItems.workspaceId, input.workspaceId),
                eq(schema.sessionHistoryItems.sessionId, input.sessionId),
              ),
            )
            .orderBy(desc(schema.sessionHistoryItems.position))
            .limit(1);
          position = tail ? Math.floor(tail.position) + 1 : 0;
        } else {
          const [previous] = await tx
            .select({ position: schema.sessionHistoryItems.position })
            .from(schema.sessionHistoryItems)
            .where(and(scope, lt(schema.sessionHistoryItems.position, boundary.position)))
            .orderBy(desc(schema.sessionHistoryItems.position))
            .limit(1);
          position = previous
            ? (previous.position + boundary.position) / 2
            : boundary.position - 0.25;
          if (!(position < boundary.position) || (previous && !(position > previous.position)))
            throw new Error("Reasoning configuration position exhausted");
        }
        const baselineEffort = state?.baselineEffort ?? input.effort;
        await tx.insert(schema.sessionHistoryItems).values(
          withLosslessContentWriteVersion(
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: input.turnId,
              position,
              item: reasoningConfigurationItem({
                version: 1,
                baselineEffort,
                effort: input.effort,
                turnId: input.turnId,
              }),
            },
            "item",
            "itemCodecVersion",
          ),
        );
        return baselineEffort;
      }),
  );
}
