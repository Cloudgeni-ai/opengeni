import { sql } from "drizzle-orm";
import { rawRows, withRlsContext, type Database, readInRlsContext } from "./database";
import { lockTurnAttemptWriteFenceTx } from "./session-attempt-fence";

/**
 * Prompt epochs (migration 1938, docs/prompt-epochs.md): the exact system
 * instructions and tool list each live history and model of a session sends.
 *
 * An epoch is keyed by the session's live-history generation (the lowest
 * active history position, which compaction and clearing move above every
 * earlier position) and the model. The first request of a generation and
 * model stores what it renders; every later request of that epoch reads it
 * back and sends it instead of a fresh render. Starting an epoch removes the
 * epochs of earlier generations, which no request can use again.
 */
export type SessionPromptEpoch = {
  generation: number;
  modelKey: string;
  /** The exact system instructions; null: the epoch sends none. */
  instructions: string | null;
  /** Claude instruction split in UTF-16 code units; zero means one block. */
  anthropicSystemSplit?: number;
  /** JSON text of the epoch's tools (key order is part of the bytes). */
  tools: string;
  /** The session's own instructions the system prompt carries (trimmed; "" none). */
  sessionInstructions: string;
  historyProjectionRevision: number;
  /**
   * JSON object of Skill id to the content version the live history last
   * told the model about. The notices are history items every model of the
   * live history reads, so all epochs of a generation hold the same versions.
   */
  skillVersions: string;
};

type SessionPromptEpochRow = {
  generation: string | number;
  model_key: string;
  instructions: string | null;
  anthropic_system_split: number | null;
  tools: string;
  session_instructions: string;
  history_projection_revision: number;
  skill_versions: string;
};

function mapEpoch(row: SessionPromptEpochRow): SessionPromptEpoch {
  return {
    generation: Number(row.generation),
    modelKey: row.model_key,
    instructions: row.instructions,
    ...(row.anthropic_system_split !== null
      ? { anthropicSystemSplit: row.anthropic_system_split }
      : {}),
    tools: row.tools,
    sessionInstructions: row.session_instructions,
    historyProjectionRevision: Number(row.history_projection_revision),
    skillVersions: row.skill_versions,
  };
}

/** The live history's generation: its lowest active position, -1 with none. */
function generationSql(workspaceId: string, sessionId: string) {
  return sql`(select coalesce(min(h.position), -1) from session_history_items h
    where h.workspace_id = ${workspaceId}::uuid and h.session_id = ${sessionId}::uuid and h.active)`;
}

function epochQuery(input: { workspaceId: string; sessionId: string; modelKey: string }) {
  return sql`select e.generation, e.model_key, e.instructions, e.anthropic_system_split, e.tools,
      e.session_instructions, e.history_projection_revision, e.skill_versions
    from session_prompt_epochs e
    where e.workspace_id = ${input.workspaceId}::uuid
      and e.session_id = ${input.sessionId}::uuid
      and e.model_key = ${input.modelKey}
      and e.generation = ${generationSql(input.workspaceId, input.sessionId)}`;
}

/**
 * The epoch of the session's current live history on this model, or null
 * when none has started (a new session, or the first request after a
 * compaction, a clear or a model switch has not been made yet). Read-only.
 */
export async function readSessionPromptEpoch(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; modelKey: string },
): Promise<SessionPromptEpoch | null> {
  const [row] = await readInRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    (scopedDb) => rawRows<SessionPromptEpochRow>(scopedDb, epochQuery(input)),
  );
  return row ? mapEpoch(row) : null;
}

/**
 * The newest epoch of the session on this model: the current live history's,
 * or, until the first request of a new live history (after a compaction or
 * a clear) starts its own, the previous one's, so that request can render
 * the same tool list. Null when the session has none on this model (a new
 * session or a model switch). Read-only.
 */
export async function readLatestSessionPromptEpoch(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; modelKey: string },
): Promise<SessionPromptEpoch | null> {
  const [row] = await readInRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    (scopedDb) =>
      rawRows<SessionPromptEpochRow>(
        scopedDb,
        sql`select e.generation, e.model_key, e.instructions, e.anthropic_system_split, e.tools,
            e.session_instructions, e.history_projection_revision, e.skill_versions
          from session_prompt_epochs e
          where e.workspace_id = ${input.workspaceId}::uuid
            and e.session_id = ${input.sessionId}::uuid
            and e.model_key = ${input.modelKey}
          order by e.generation desc
          limit 1`,
      ),
  );
  return row ? mapEpoch(row) : null;
}

/**
 * What {@link readSessionPromptEpoch} (`current`) and
 * {@link readLatestSessionPromptEpoch} (`latest`) return, read at once. They
 * are nearly always the same row, which holds the whole system prompt and tool
 * list, so a turn that needs both fetches it once. Read-only.
 */
export async function readSessionPromptEpochs(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; modelKey: string },
): Promise<{ current: SessionPromptEpoch | null; latest: SessionPromptEpoch | null }> {
  const rows = await readInRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    (scopedDb) =>
      rawRows<SessionPromptEpochRow & { is_current: boolean }>(
        scopedDb,
        sql`with live as materialized (
            select ${generationSql(input.workspaceId, input.sessionId)} as generation
          ), newest as materialized (
            select max(n.generation) as generation from session_prompt_epochs n
            where n.workspace_id = ${input.workspaceId}::uuid
              and n.session_id = ${input.sessionId}::uuid
              and n.model_key = ${input.modelKey}
          )
          select e.generation, e.model_key, e.instructions, e.anthropic_system_split, e.tools,
            e.session_instructions, e.history_projection_revision, e.skill_versions,
            e.generation = (select generation from live) as is_current
          from session_prompt_epochs e
          where e.workspace_id = ${input.workspaceId}::uuid
            and e.session_id = ${input.sessionId}::uuid
            and e.model_key = ${input.modelKey}
            and e.generation in ((select generation from live), (select generation from newest))
          order by e.generation desc`,
      ),
  );
  const epochs = rows.map((row) => ({ current: row.is_current, epoch: mapEpoch(row) }));
  return {
    current: epochs.find((entry) => entry.current)?.epoch ?? null,
    latest: epochs[0]?.epoch ?? null,
  };
}

/**
 * The epoch a request of this attempt sends: the stored epoch of the current
 * live history and model, or, when none exists, `fresh` stored as a new epoch
 * under the attempt's write fence. A fenced-out attempt writes nothing and
 * gets the stored epoch, or null when there is none (its request then goes as
 * rendered; its result cannot be committed anyway).
 *
 * Nearly every request finds its epoch stored. The fence decides nothing then,
 * a fenced-out attempt gets the same row, so only a write takes it.
 *
 * A new epoch of a live history that already has one on another model (a
 * model switch) takes over that history's Skill versions rather than
 * `fresh.skillVersions`: the history, not the model, holds the Skill reads
 * and update notices, so an update it was not told about stays announceable.
 */
export async function settleSessionPromptEpoch(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    expectedExecutionGeneration: number;
    expectedAttemptId: string;
    modelKey: string;
    fresh: {
      instructions: string | null;
      anthropicSystemSplit?: number;
      tools: string;
      sessionInstructions: string;
      historyProjectionRevision: number;
      skillVersions: string;
    };
  },
): Promise<SessionPromptEpoch | null> {
  const stored = await readSessionPromptEpoch(db, input);
  if (
    stored &&
    (stored.anthropicSystemSplit !== undefined || input.fresh.anthropicSystemSplit === undefined)
  )
    return stored;
  return await withRlsContext(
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
        const [existing] = await rawRows<SessionPromptEpochRow>(tx, epochQuery(input));
        if (existing) {
          const end = input.fresh.anthropicSystemSplit;
          if (!fence.allowed || existing.anthropic_system_split !== null || end === undefined)
            return mapEpoch(existing);
          // Old workers never stored a boundary. Pin the first upgraded request's
          // layout, not a guess at the old one: only reuse the current shared
          // block if it matches the frozen prefix exactly and leaves a real tail.
          const split =
            end > 0 &&
            input.fresh.instructions &&
            existing.instructions?.startsWith(input.fresh.instructions.slice(0, end)) &&
            existing.instructions.slice(end).trim()
              ? end
              : 0;
          const [adopted] = await rawRows<{ anthropic_system_split: number }>(
            tx,
            sql`update session_prompt_epochs set anthropic_system_split = coalesce(anthropic_system_split, ${split})
            where workspace_id = ${input.workspaceId}::uuid and session_id = ${input.sessionId}::uuid
              and model_key = ${input.modelKey} and generation = ${existing.generation}::numeric
            returning anthropic_system_split`,
          );
          return mapEpoch({ ...existing, ...adopted });
        }
        if (!fence.allowed) return null;
        const generation = generationSql(input.workspaceId, input.sessionId);
        // Earlier live histories never send a request again.
        await tx.execute(sql`delete from session_prompt_epochs
          where workspace_id = ${input.workspaceId}::uuid
            and session_id = ${input.sessionId}::uuid
            and generation <> ${generation}`);
        const [created] = await rawRows<SessionPromptEpochRow>(
          tx,
          sql`insert into session_prompt_epochs (
              account_id, workspace_id, session_id, generation, model_key, instructions, anthropic_system_split,
              tools, session_instructions, history_projection_revision, skill_versions,
              created_turn_id, created_attempt_id)
            values (${input.accountId}::uuid, ${input.workspaceId}::uuid, ${input.sessionId}::uuid,
              ${generation}, ${input.modelKey}, ${input.fresh.instructions}, ${input.fresh.anthropicSystemSplit ?? null},
              ${input.fresh.tools}, ${input.fresh.sessionInstructions},
              ${input.fresh.historyProjectionRevision}::integer,
              coalesce((select s.skill_versions from session_prompt_epochs s
                where s.workspace_id = ${input.workspaceId}::uuid
                  and s.session_id = ${input.sessionId}::uuid
                  and s.generation = ${generation}
                order by s.created_at desc, s.model_key
                limit 1), ${input.fresh.skillVersions}),
              ${input.turnId}::uuid, ${input.expectedAttemptId}::uuid)
            on conflict (workspace_id, session_id, generation, model_key) do nothing
            returning generation, model_key, instructions, anthropic_system_split, tools, session_instructions,
              history_projection_revision, skill_versions`,
        );
        if (created) return mapEpoch(created);
        const [raced] = await rawRows<SessionPromptEpochRow>(tx, epochQuery(input));
        return raced ? mapEpoch(raced) : null;
      }),
  );
}

/**
 * Grow the tool list of the epoch a request of this attempt sent from
 * (docs/prompt-epochs.md): `tools` replaces `expectedTools` when the epoch of
 * the current live history and model still holds exactly those, under the
 * attempt's write fence. Returns the updated epoch, or null when the attempt
 * is fenced out, the live history moved on, or the tools are no longer the
 * expected ones. The caller sends the same bytes either way; only later
 * requests read the grown list.
 */
export async function extendSessionPromptEpochTools(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    expectedExecutionGeneration: number;
    expectedAttemptId: string;
    modelKey: string;
    generation: number;
    expectedTools: string;
    tools: string;
  },
): Promise<SessionPromptEpoch | null> {
  return await withRlsContext(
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
        if (!fence.allowed) return null;
        const [updated] = await rawRows<SessionPromptEpochRow>(
          tx,
          sql`update session_prompt_epochs e set tools = ${input.tools}
            where e.workspace_id = ${input.workspaceId}::uuid
              and e.session_id = ${input.sessionId}::uuid
              and e.model_key = ${input.modelKey}
              and e.generation = ${String(input.generation)}::numeric
              and e.generation = ${generationSql(input.workspaceId, input.sessionId)}
              and e.tools = ${input.expectedTools}
            returning e.generation, e.model_key, e.instructions, e.anthropic_system_split, e.tools,
              e.session_instructions, e.history_projection_revision, e.skill_versions`,
        );
        return updated ? mapEpoch(updated) : null;
      }),
  );
}

/**
 * The Skill versions the session's current live history last told the model
 * about, read from any of its epochs (they hold the same versions), or null
 * before the live history has an epoch. Read-only.
 */
export async function readSessionPromptEpochSkillVersions(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string },
): Promise<{ generation: number; skillVersions: string } | null> {
  const [row] = await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    (scopedDb) =>
      rawRows<{ generation: string | number; skill_versions: string }>(
        scopedDb,
        sql`select e.generation, e.skill_versions
          from session_prompt_epochs e
          where e.workspace_id = ${input.workspaceId}::uuid
            and e.session_id = ${input.sessionId}::uuid
            and e.generation = ${generationSql(input.workspaceId, input.sessionId)}
          order by e.created_at desc, e.model_key
          limit 1`,
      ),
  );
  return row ? { generation: Number(row.generation), skillVersions: row.skill_versions } : null;
}

/**
 * Advance the Skill versions a live history told the model about, on every
 * epoch of that generation, inside the caller's fenced turn-snapshot
 * transaction (docs/prompt-epochs.md). Only this bookkeeping column changes;
 * the epochs' prompt bytes never do.
 */
export async function recordSessionPromptEpochSkillVersionsTx(
  tx: Database,
  input: {
    workspaceId: string;
    sessionId: string;
    generation: number;
    skillVersions: string;
  },
): Promise<void> {
  await tx.execute(sql`update session_prompt_epochs
    set skill_versions = ${input.skillVersions}
    where workspace_id = ${input.workspaceId}::uuid
      and session_id = ${input.sessionId}::uuid
      and generation = ${String(input.generation)}::numeric`);
}
