import {
  CURRENT_HISTORY_PROJECTION_REVISION,
  skillContentVersionMap,
  skillContentVersionsText,
  type SkillContentVersion,
} from "@opengeni/contracts";
import {
  readSessionPromptEpoch,
  settleSessionPromptEpoch,
  type Database,
  type SessionPromptEpoch,
} from "@opengeni/db";
import type {
  PromptEpochPrefix,
  PromptEpochResolver,
  PromptEpochTool,
  SkillCatalogDescriptor,
} from "@opengeni/runtime";

/**
 * One attempt's access to its session's prompt epoch (docs/prompt-epochs.md).
 *
 * Each model run (`runtime.runStream`) gets its own resolver: its first
 * request settles the epoch of the session's current live history and model
 * (storing what it renders when none exists), and every later request of the
 * run reuses that answer. Compaction inside an activity ends the run and
 * starts a new one, whose resolver then finds the new live history.
 *
 * A database failure never fails inference: the request goes as rendered,
 * which is what every request did before epochs.
 */
export type PromptEpochBinding = {
  resolver: () => PromptEpochResolver;
  /** The epoch of the current live history and model, read without writing. */
  stored: () => Promise<SessionPromptEpoch | null>;
};

/**
 * The content version of every Skill of the turn's index that has one: what
 * a new epoch records as known, and what later turns compare with it.
 */
export function promptEpochSkillVersions(
  skillCatalog: readonly SkillCatalogDescriptor[],
): SkillContentVersion[] {
  return skillCatalog.flatMap((entry) =>
    entry.version ? [{ id: entry.id, name: entry.name, version: entry.version }] : [],
  );
}

export function promptEpochToolsText(tools: readonly PromptEpochTool[]): string {
  return JSON.stringify(tools);
}

export function promptEpochPrefixFromStored(epoch: SessionPromptEpoch): PromptEpochPrefix | null {
  let tools: unknown;
  try {
    tools = JSON.parse(epoch.tools);
  } catch {
    return null;
  }
  if (
    !Array.isArray(tools) ||
    !tools.every(
      (tool) =>
        tool !== null &&
        typeof tool === "object" &&
        typeof (tool as PromptEpochTool).type === "string" &&
        typeof (tool as PromptEpochTool).name === "string",
    )
  )
    return null;
  return { instructions: epoch.instructions, tools: tools as PromptEpochTool[] };
}

export function createPromptEpochBinding(input: {
  db: Database;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  executionGeneration: number;
  attemptId: string;
  /** `promptEpochModelKey` of the turn's execution policy. */
  modelKey: string;
  /** The session's own instructions the fresh render carries (trimmed). */
  sessionInstructions: string;
  /** The content versions of the turn's Skills (`promptEpochSkillVersions`). */
  skills: readonly SkillContentVersion[];
  onError?: (error: unknown) => void;
  /** Test seams. */
  settle?: typeof settleSessionPromptEpoch;
  read?: typeof readSessionPromptEpoch;
}): PromptEpochBinding {
  const settle = input.settle ?? settleSessionPromptEpoch;
  const read = input.read ?? readSessionPromptEpoch;
  const scope = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    modelKey: input.modelKey,
  };
  return {
    resolver: () => {
      let settled: Promise<PromptEpochPrefix | null> | undefined;
      return (fresh) => {
        settled ??= settle(input.db, {
          ...scope,
          turnId: input.turnId,
          expectedExecutionGeneration: input.executionGeneration,
          expectedAttemptId: input.attemptId,
          fresh: {
            instructions: fresh.instructions,
            tools: promptEpochToolsText(fresh.tools),
            sessionInstructions: input.sessionInstructions,
            skillVersions: skillContentVersionsText(skillContentVersionMap(input.skills)),
            // A new epoch projects history the current way; an existing one
            // keeps the revision it recorded.
            historyProjectionRevision: CURRENT_HISTORY_PROJECTION_REVISION,
          },
        }).then(
          (epoch) => (epoch ? promptEpochPrefixFromStored(epoch) : null),
          (error: unknown) => {
            input.onError?.(error);
            return null;
          },
        );
        return settled;
      };
    },
    stored: async () => {
      try {
        return await read(input.db, scope);
      } catch (error) {
        input.onError?.(error);
        return null;
      }
    },
  };
}
