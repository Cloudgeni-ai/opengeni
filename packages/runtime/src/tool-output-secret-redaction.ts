/**
 * Saved secret values in tool results (docs/secrets.md, "Secret values in
 * tool output"). Every function tool's result, error and every hosted
 * `apply_patch` editor result is passed through the attempt's redaction
 * before anything else sees it: the result the model receives, the stored
 * tool-output event and history item, and an oversized result's spilled
 * text are all the same redacted bytes. The redaction itself replaces exact
 * values (and their encoded forms) the session resolved; it never looks at
 * tool names or arguments, and never rewrites text already produced.
 */
import type { Tool } from "@openai/agents";
import type { AttemptToolDefinition } from "@opengeni/codemode";
import { registerAgentToolDecorator } from "./agent-tool-view";

export type ToolOutputSecretRedactionCall = { toolName: string; input: unknown };

export interface ToolOutputSecretRedaction {
  /**
   * Notes a call as it starts, with the same call object later passed to
   * `redact` or `redactError`: a reference it carries may be resolved in
   * another process while other calls run.
   */
  noteCallStart?(call: ToolOutputSecretRedactionCall): void;
  /** The value with saved secret values replaced (the same value when none). */
  redact<T>(value: T, call: ToolOutputSecretRedactionCall): Promise<T>;
  /** Redacts a thrown error's message in place. */
  redactError(error: unknown, call: ToolOutputSecretRedactionCall): Promise<void>;
  /** Notes a call whose result is an explicit plaintext read, left as is. */
  notePlaintextCall?(callId: string): void;
}

/**
 * Opengeni's own `secret_get` is the one explicit plaintext read: it needs a
 * literal `secrets:read` grant, and its value is the result the agent asked
 * for. A connector's tool of the same name is redacted like any other.
 */
export function isPlaintextSecretReadTool(name: string): boolean {
  return name === "secret_get" || name === "opengeni__secret_get";
}

function isPlaintextSecretReadIdentity(identity: { serverId: string; toolName: string }): boolean {
  return identity.serverId === "opengeni" && identity.toolName === "secret_get";
}

const redactingTools = new WeakMap<ToolOutputSecretRedaction, WeakMap<object, Tool<any>>>();

type EditorLike = Record<"createFile" | "updateFile" | "deleteFile", (...args: any[]) => unknown>;

function redactingEditor(editor: EditorLike, redaction: ToolOutputSecretRedaction): EditorLike {
  const wrap =
    (method: keyof EditorLike) =>
    async (...args: unknown[]) => {
      const call = { toolName: "apply_patch", input: args[0] };
      redaction.noteCallStart?.(call);
      try {
        return await redaction.redact(await editor[method](...args), call);
      } catch (error) {
        await redaction.redactError(error, call);
        throw error;
      }
    };
  return {
    ...editor,
    createFile: wrap("createFile"),
    updateFile: wrap("updateFile"),
    deleteFile: wrap("deleteFile"),
  };
}

/** The same tool with its results redacted. Stable per tool. */
export function secretRedactingTool<T extends Tool<any>>(
  tool: T,
  redaction: ToolOutputSecretRedaction,
): T {
  let cache = redactingTools.get(redaction);
  if (!cache) {
    cache = new WeakMap();
    redactingTools.set(redaction, cache);
  }
  const existing = cache.get(tool);
  if (existing) return existing as T;
  let next: T = tool;
  if (tool.type === "function" && isPlaintextSecretReadTool(tool.name)) {
    const invoke = tool.invoke.bind(tool);
    next = {
      ...tool,
      invoke: async (...args: Parameters<typeof invoke>) => {
        const callId = (args[2] as { toolCall?: { callId?: unknown } } | undefined)?.toolCall
          ?.callId;
        if (typeof callId === "string") redaction.notePlaintextCall?.(callId);
        return await invoke(...args);
      },
    } as T;
  } else if (tool.type === "function") {
    const invoke = tool.invoke.bind(tool);
    next = {
      ...tool,
      invoke: async (...args: Parameters<typeof invoke>) => {
        const call = { toolName: tool.name, input: args[1] };
        redaction.noteCallStart?.(call);
        try {
          return await redaction.redact(await invoke(...args), call);
        } catch (error) {
          await redaction.redactError(error, call);
          throw error;
        }
      },
    } as T;
  } else if (tool.type === "apply_patch") {
    const record = tool as unknown as { editor?: unknown };
    if (record.editor && typeof record.editor === "object") {
      next = {
        ...tool,
        editor: redactingEditor(record.editor as EditorLike, redaction),
      } as T;
    }
  }
  cache.set(tool, next);
  cache.set(next, next);
  return next;
}

type RedactingAgent = {
  getAllTools: (runContext: any) => Promise<Tool<any>[]>;
  clone?: (config: any) => RedactingAgent;
};

const agentRedactions = new WeakMap<object, ToolOutputSecretRedaction>();

/**
 * Redact every tool result of the agent. Installed innermost (before the
 * repeated-call guard, the oversized-result store and finished-command
 * delivery), so everything after it, including the stored copy of an
 * oversized result, sees only redacted text. Clones get it too.
 */
export function installToolOutputSecretRedaction(
  agent: RedactingAgent,
  redaction: ToolOutputSecretRedaction,
): void {
  if (agentRedactions.has(agent)) return;
  agentRedactions.set(agent, redaction);
  registerAgentToolDecorator(agent, (tool) => secretRedactingTool(tool, redaction));
  const getAllTools = agent.getAllTools.bind(agent);
  agent.getAllTools = async (runContext: unknown) =>
    (await getAllTools(runContext)).map((tool) => secretRedactingTool(tool, redaction));
  const clone = agent.clone?.bind(agent);
  if (clone) {
    agent.clone = (config: unknown) => {
      const cloned = clone(config);
      installToolOutputSecretRedaction(cloned, redaction);
      return cloned;
    };
  }
}

/** The tool as the agent runs it with redaction, for callers outside `getAllTools`. */
export function agentSecretRedactingTool<T extends Tool<any>>(agent: object, tool: T): T {
  const redaction = agentRedactions.get(agent);
  return redaction ? secretRedactingTool(tool, redaction) : tool;
}

/**
 * An attempt tool's `execute` (connectors, first-party tools, Codemode calls)
 * with its result and errors redacted, before the oversized-result store or
 * a Codemode settlement sees them.
 */
export function secretRedactingExecute<A, C, R>(
  execute: (args: A, context: C) => R | Promise<R>,
  redaction: ToolOutputSecretRedaction | null | undefined,
  identity: { serverId: string; toolName: string },
): (args: A, context: C) => Promise<R> {
  if (!redaction || isPlaintextSecretReadIdentity(identity)) {
    return async (args, context) => await execute(args, context);
  }
  const toolName = identity.toolName;
  return async (args, context) => {
    const call = { toolName, input: args };
    redaction.noteCallStart?.(call);
    try {
      return await redaction.redact(await execute(args, context), call);
    } catch (error) {
      await redaction.redactError(error, call);
      throw error;
    }
  };
}

/** Attempt tool definitions with redacted results. */
export function redactingAttemptToolDefinitions(
  definitions: readonly AttemptToolDefinition[],
  redaction: ToolOutputSecretRedaction | null | undefined,
): AttemptToolDefinition[] {
  if (!redaction) return [...definitions];
  return definitions.map((definition) => ({
    ...definition,
    execute: secretRedactingExecute(definition.execute, redaction, definition.identity),
  }));
}
