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
import { containsSecretRedactionMarker } from "@opengeni/vaults";
import { registerAgentToolDecorator } from "./agent-tool-view";

export type ToolOutputSecretRedactionCall = {
  toolName: string;
  input: unknown;
  sourceCallId?: string;
};

export interface ToolOutputSecretRedaction {
  /**
   * Notes a call as it starts, with the same call object later passed to
   * `redact` or `redactError`: a reference it carries may be resolved in
   * another process while other calls run.
   */
  noteCallStart?(call: ToolOutputSecretRedactionCall): void;
  /**
   * Notes that a call noted at its start returned without `redact` (a
   * Codemode program's own call): a reference it carried may have been
   * resolved elsewhere, and what the program prints reaches later results.
   */
  noteCallEnd?(call: ToolOutputSecretRedactionCall): void;
  /** The value with saved secret values replaced (the same value when none). */
  redact<T>(value: T, call: ToolOutputSecretRedactionCall): Promise<T>;
  /**
   * What to throw instead of `error`: an Error redacted in place, or a
   * redacted copy of a thrown string or object (undefined: throw `error`).
   */
  redactError(error: unknown, call: ToolOutputSecretRedactionCall): Promise<unknown>;
  /** Notes a call whose result is an explicit plaintext read, left as is. */
  notePlaintextCall?(callId: string): void;
  /** Whether the call's input holds a marker this chat's output showed (written back as text). */
  inputCarriesMarker?(call: ToolOutputSecretRedactionCall): boolean;
}

/**
 * Added to the result of a call that wrote a marker (into a file, a command
 * or a page): the marker is plain text, and the value needs its reference.
 * Only on such calls, so other results keep their bytes.
 */
export const SECRET_MARKER_WRITTEN_NOTE = `Note: this call's input contains a [redacted secret: …] marker. A marker is plain text, not the value; to use a saved value, write its reference (${["{", "{secret:Item/field}}"].join("")}) instead.`;

function withMarkerNote(
  result: unknown,
  redaction: ToolOutputSecretRedaction,
  call: ToolOutputSecretRedactionCall,
): unknown {
  try {
    if (!redaction.inputCarriesMarker?.(call)) return result;
  } catch {
    // The note is a hint; a tool never fails over it.
    return result;
  }
  if (typeof result === "string") return `${result}\n\n${SECRET_MARKER_WRITTEN_NOTE}`;
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const record = result as { output?: unknown };
    if (record.output === undefined || typeof record.output === "string") {
      const output = record.output ? `${record.output}\n\n` : "";
      return { ...record, output: `${output}${SECRET_MARKER_WRITTEN_NOTE}` };
    }
  }
  return result;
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

async function redactedThrow(
  redaction: ToolOutputSecretRedaction,
  error: unknown,
  call: ToolOutputSecretRedactionCall,
): Promise<unknown> {
  const thrown = await redaction.redactError(error, call);
  return thrown === undefined ? error : thrown;
}

const redactingTools = new WeakMap<ToolOutputSecretRedaction, WeakMap<object, Tool<any>>>();

type EditorLike = Record<"createFile" | "updateFile" | "deleteFile", (...args: any[]) => unknown>;

const MASKED_PATCH_CONFLICT =
  "Patch not applied: redacted text. Retry with only unmasked lines, or use a variable or secret reference for new content.";

function marked(value: unknown): boolean {
  return typeof value === "string" && containsSecretRedactionMarker(value);
}

function maskedOperation(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const op = value as Record<string, unknown>;
  return marked(op.path) || marked(op.moveTo) || marked(op.diff);
}

// Match the SDK's patch payload forms, not unrelated arguments (notably `then`).
// Check the entire original call before resolving references or dispatching any section.
function maskedPatch(input: unknown): boolean {
  if (typeof input !== "string") return false;
  if (!input.includes("[redacted secret") && !input.includes("\\u")) return false;
  if (input.trimStart().startsWith("*** Begin Patch")) return marked(input);
  let value: unknown;
  try {
    value = JSON.parse(input);
  } catch {
    return false; // The SDK reports malformed input.
  }
  if (Array.isArray(value)) return value.some(maskedOperation);
  if (!value || typeof value !== "object") return marked(value);
  const args = value as Record<string, unknown>;
  if (typeof args.patch === "string") return marked(args.patch);
  if (
    Array.isArray(args.command) &&
    args.command[0] === "apply_patch" &&
    typeof args.command[1] === "string"
  )
    return marked(args.command[1]);
  if (Array.isArray(args.operations)) return args.operations.some(maskedOperation);
  return maskedOperation(args.operation === undefined ? args : args.operation);
}

function redactingEditor(editor: EditorLike, redaction: ToolOutputSecretRedaction): EditorLike {
  const wrap =
    (method: keyof EditorLike) =>
    async (...args: unknown[]) => {
      if (maskedOperation(args[0])) return { status: "failed", output: MASKED_PATCH_CONFLICT };
      const call = { toolName: "apply_patch", input: args[0] };
      redaction.noteCallStart?.(call);
      try {
        return withMarkerNote(
          await redaction.redact(await editor[method](...args), call),
          redaction,
          call,
        );
      } catch (error) {
        throw await redactedThrow(redaction, error, call);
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
        if (tool.name === "apply_patch" && maskedPatch(args[1])) return MASKED_PATCH_CONFLICT;
        const call = { toolName: tool.name, input: args[1] };
        redaction.noteCallStart?.(call);
        try {
          return withMarkerNote(
            await redaction.redact(await invoke(...args), call),
            redaction,
            call,
          );
        } catch (error) {
          throw await redactedThrow(redaction, error, call);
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
 * An attempt tool's `execute` (connectors, first-party tools) with its result
 * and errors redacted for the model, before the oversized-result store sees
 * them. A Codemode program's own calls get the real result: a program may
 * copy a value it is allowed to use from one tool to another, and what it
 * prints reaches the model only through its command's output, which is
 * redacted there.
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
    // This is the gateway's SDK correlation, never an argument or a provider field.
    const sourceCallId = (context as { sourceCallId?: unknown } | null)?.sourceCallId;
    const call = {
      toolName,
      input: args,
      ...(typeof sourceCallId === "string" ? { sourceCallId } : {}),
    };
    redaction.noteCallStart?.(call);
    if (isCodemodeCaller(context)) {
      try {
        return await execute(args, context);
      } finally {
        redaction.noteCallEnd?.(call);
      }
    }
    try {
      // Consume the trusted gateway callback here. Never forward it to a
      // provider or let an executor choose a different value to validate.
      const validate = (context as ValidationContext<R> | null)?.[validateBeforeProjection];
      let providerContext = context;
      if (validate) {
        providerContext = { ...context };
        delete (providerContext as ValidationContext<R>)[validateBeforeProjection];
      }
      const original = await execute(args, providerContext);
      return await redaction.redact(validate ? validate(original) : original, call);
    } catch (error) {
      throw await redactedThrow(redaction, error, call);
    }
  };
}

function isCodemodeCaller(context: unknown): boolean {
  const caller = (context as { caller?: { kind?: unknown } } | null | undefined)?.caller;
  return caller?.kind === "codemode";
}

const validateBeforeProjection = Symbol.for("opengeni.validate-before-model-projection.v1");
type ValidationContext<R> = { [validateBeforeProjection]?: (original: R) => R };

/** Attempt tool definitions with results redacted for the model. */
export function redactingAttemptToolDefinitions(
  definitions: readonly AttemptToolDefinition[],
  redaction: ToolOutputSecretRedaction | null | undefined,
): AttemptToolDefinition[] {
  if (!redaction) return [...definitions];
  return definitions.map((definition) => ({
    ...definition,
    [validateBeforeProjection]: !isPlaintextSecretReadIdentity(definition.identity),
    execute: secretRedactingExecute(definition.execute, redaction, definition.identity),
  }));
}
