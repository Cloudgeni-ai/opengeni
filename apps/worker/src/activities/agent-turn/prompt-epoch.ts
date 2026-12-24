import {
  CURRENT_HISTORY_PROJECTION_REVISION,
  historyProjectionRevisionAtLeast,
  skillContentVersionMap,
  skillContentVersionsText,
  type SkillContentVersion,
} from "@opengeni/contracts";
import {
  extendSessionPromptEpochTools,
  readSessionPromptEpoch,
  settleSessionPromptEpoch,
  type Database,
  type SessionPromptEpoch,
} from "@opengeni/db";
import { DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS } from "@opengeni/codex";
import {
  extendPromptEpochTools,
  type PromptEpochPrefix,
  type PromptEpochResolver,
  type PromptEpochTool,
  type SkillCatalogDescriptor,
} from "@opengeni/runtime";
import { sharedJson } from "@opengeni/tool-gateway";

/**
 * One attempt's access to its session's prompt epoch (docs/prompt-epochs.md).
 *
 * Each model run (`runtime.runStream`) gets its own resolver: its first
 * request settles the epoch of the session's current live history and model
 * (storing what it renders when none exists), and every later request of the
 * run reuses that answer. A request that sends a tool fresh (new since the
 * epoch, or with parameters of a new shape) adds it to the stored epoch, so
 * a later release or a later added tool cannot reword or move it.
 * Compaction inside an activity ends the run and starts a new one, whose
 * resolver then finds the new live history.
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

/**
 * The prefix a stored epoch sends: the process's one frozen object for it.
 * Most chats of a release have the same system text and tools, and every
 * running turn holds its prefix until it ends.
 */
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
  return sharedJson({
    instructions: epoch.instructions,
    ...(epoch.anthropicSystemSplit !== undefined
      ? { anthropicSystemSplit: epoch.anthropicSystemSplit }
      : {}),
    tools: tools as PromptEpochTool[],
  });
}

/**
 * What a run keeps of its epoch: not the row, whose texts would be one more
 * copy of the prefix for as long as the run lasts.
 */
type SettledPromptEpoch = Pick<SessionPromptEpoch, "generation" | "tools"> & {
  prefix: PromptEpochPrefix | null;
};

function settledPromptEpoch(stored: SessionPromptEpoch): SettledPromptEpoch {
  return {
    generation: stored.generation,
    tools: stored.tools,
    prefix: promptEpochPrefixFromStored(stored),
  };
}

/**
 * The tool output limit replayed history keeps: the model's own.
 *
 * Epochs on history projection revision 1 cut every replayed output again at
 * the default limit, also for a model with a larger one. They keep doing so
 * until their next epoch, because the shorter copy is what they already sent.
 * The epoch is read only for a limit where the two differ.
 */
export async function replayedToolOutputTruncationTokens(
  modelLimit: number,
  promptEpoch: Pick<PromptEpochBinding, "stored"> | undefined,
): Promise<number> {
  if (modelLimit <= DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS || !promptEpoch) return modelLimit;
  const epoch = await promptEpoch.stored();
  return epoch && !historyProjectionRevisionAtLeast(epoch.historyProjectionRevision, 2)
    ? DEFAULT_MODEL_TOOL_OUTPUT_TRUNCATION_TOKENS
    : modelLimit;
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
  /** Reads the stored epoch where the attempt already has it. */
  read?: () => Promise<SessionPromptEpoch | null>;
  /** Test seams. */
  settle?: typeof settleSessionPromptEpoch;
  extend?: typeof extendSessionPromptEpochTools;
}): PromptEpochBinding {
  const settle = input.settle ?? settleSessionPromptEpoch;
  const extend = input.extend ?? extendSessionPromptEpochTools;
  const scope = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    modelKey: input.modelKey,
  };
  const read = input.read ?? (() => readSessionPromptEpoch(input.db, scope));
  const fence = {
    turnId: input.turnId,
    expectedExecutionGeneration: input.executionGeneration,
    expectedAttemptId: input.attemptId,
  };
  return {
    resolver: () => {
      // undefined: not settled yet; null: this run sends requests as rendered.
      let epoch: SettledPromptEpoch | null | undefined;
      // False once the store declined a write (a fenced-out attempt).
      let extensible = true;
      let previous: Promise<unknown> = Promise.resolve();
      const resolve = async (fresh: PromptEpochPrefix): Promise<PromptEpochPrefix | null> => {
        if (epoch === undefined) {
          const stored = await settle(input.db, {
            ...scope,
            ...fence,
            fresh: {
              instructions: fresh.instructions,
              ...(fresh.anthropicSystemSplit !== undefined
                ? { anthropicSystemSplit: fresh.anthropicSystemSplit }
                : {}),
              tools: promptEpochToolsText(fresh.tools),
              sessionInstructions: input.sessionInstructions,
              skillVersions: skillContentVersionsText(skillContentVersionMap(input.skills)),
              // A new epoch projects history the current way; an existing one
              // keeps the revision it recorded.
              historyProjectionRevision: CURRENT_HISTORY_PROJECTION_REVISION,
            },
          }).catch((error: unknown) => {
            input.onError?.(error);
            return null;
          });
          epoch = stored && settledPromptEpoch(stored);
        }
        const prefix = epoch?.prefix;
        if (!epoch || !prefix) return null;
        const tools = extendPromptEpochTools(prefix.tools, fresh.tools);
        if (!tools || !extensible) return prefix;
        // The grown list sends this request's bytes exactly as `prefix` does,
        // so a failed write changes nothing sent; the next request retries it.
        try {
          const extended = await extend(input.db, {
            ...scope,
            ...fence,
            generation: epoch.generation,
            expectedTools: epoch.tools,
            tools: promptEpochToolsText(tools),
          });
          if (extended) epoch = settledPromptEpoch(extended);
          else extensible = false;
        } catch (error) {
          input.onError?.(error);
        }
        return { ...prefix, tools };
      };
      // Requests of a run resolve in order, each against what the one before stored.
      return (fresh) => {
        const next = previous.then(() => resolve(fresh));
        previous = next.catch(() => undefined);
        return next;
      };
    },
    stored: async () => {
      try {
        return await read();
      } catch (error) {
        input.onError?.(error);
        return null;
      }
    },
  };
}
