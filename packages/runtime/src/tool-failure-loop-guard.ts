/**
 * Ends a turn whose tool calls keep failing.
 *
 * A model can get stuck calling a tool that fails every time, for example
 * when a provider rewrites its tool calls into arguments for another schema:
 * one production turn made 371 failing calls to one tool. The model never
 * recovers on its own, and every call resends the whole conversation. This
 * guard counts model responses whose calls failed since the last successful
 * call and, at a limit, ends the turn at the next tool boundary with a plain
 * notice the harness writes (see `toolFailureStopMessage`); the model gets no
 * further request in that turn, so it cannot answer over the notice. A count
 * grows at most once per model response, and a response is counted only once
 * all its calls settled: one response with many parallel failing calls
 * (guessed paths, link checks) counts once, a response with any successful
 * call resets, whatever order its calls finish in, and the model always sees
 * a counted response's results first.
 *
 * Any successful tool call resets every count, so retries that succeed and
 * ordinary exploration never reach a limit. Only a structural failure counts:
 * an error result the runtime or an MCP server marked as one, the SDK's
 * thrown-tool error, rejected arguments (including an input guardrail's
 * rejection of arguments that do not match the schema), the repeat guard's
 * notice, a `tool_invoke` that ran nothing, or a call to a tool that does not
 * exist. A
 * shell command that exits non-zero, a read of a failed command and an approval
 * refusal are results, not failures. A polling tool's failure (a timeout or
 * "still running" from `command_read`, `session_wait` and the like) never
 * counts; its success still resets.
 *
 * The calls of a response that was cut off (see `cut-off-tool-call.ts`) are
 * answered here instead of run. Such a response counts as a failure and also
 * has a lower limit of its own, within the last model responses with tool
 * calls, which successes in between do not reset: each one took as long as the
 * provider allows, did nothing and is not charged.
 *
 * Each agent instance is one turn's attempt; its clones share the counts. A
 * response settles when the attempt's input-wait gate finishes its tools
 * (`settleToolStep`), and at the latest when the SDK lists the agent's tools
 * for the next model step (`getAllTools`). A new attempt of the same turn
 * first replays the turn's durable tool results (`seedToolFailureLoopGuard`)
 * by the same rule, so a retried or resumed attempt keeps them.
 */
import type { Tool } from "@openai/agents";
import { hasDynamicFunctionToolApprovalPolicy } from "@openai/agents-core/utils/internal";
import { registerAgentToolDecorator } from "./agent-tool-view";
import { CUT_OFF_NOTICE, isCutOffToolCall } from "./cut-off-tool-call";
import { MCP_ERROR_RESULT_MARKER } from "./mcp-result-custom-data";
import { REPEATED_CALL_NOTICE } from "./repeated-tool-call-guard";
import { unavailableToolResult } from "./prompt-epoch";
import { splitNameAndArgumentText } from "./tool-call-markup";

/**
 * Model responses in a row with a failed call of one tool, and no successful
 * tool call since, that end the turn. Above REPEATED_CALL_LIMIT, so an
 * identical repeated call first gets the repeat guard's notice and a chance to
 * change course.
 */
export const SAME_TOOL_FAILURE_LIMIT = 10;

/** Model responses in a row with only failed tool calls, across all tools, that end the turn. */
export const CONSECUTIVE_TOOL_FAILURE_LIMIT = 20;

/** Cut-off responses among the last CUT_OFF_WINDOW with tool calls that end the turn. */
export const CUT_OFF_LIMIT = 3;
const CUT_OFF_WINDOW = 10;

/**
 * Stopped turns in a row that pause an active goal. A single stop (a short
 * outage of one tool, say) leaves the goal running on its paced continuations;
 * a goal whose every turn keeps stopping waits for a person instead.
 */
export const TOOL_FAILURE_STOP_GOAL_PAUSE_TURNS = 3;

/** Why a turn was stopped: the limit reached and the tool whose failure reached it. */
export type ToolFailureStop = {
  rule: "same_tool" | "consecutive" | "cut_off";
  toolName: string;
  failures: number;
};

export type ToolFailureLoopGuard = {
  consecutive: number;
  byTool: Map<string, number>;
  /** Tools with a failed call in the current, unsettled response, in order. */
  stepFailed: Set<string>;
  /** Whether the current response had a successful call. */
  stepSucceeded: boolean;
  /** The tool whose call was cut off in the current response, if any. */
  stepCutOff: string | null;
  /** Whether each of the last CUT_OFF_WINDOW responses was cut off, oldest first. */
  recentCutOffs: boolean[];
  stopped: ToolFailureStop | null;
  /** Set once results were counted, so durable history is replayed at most once. */
  seeded: boolean;
  onStop: (stop: ToolFailureStop) => void;
};

export function createToolFailureLoopGuard(
  onStop: (stop: ToolFailureStop) => void,
): ToolFailureLoopGuard {
  return {
    consecutive: 0,
    byTool: new Map(),
    stepFailed: new Set(),
    stepSucceeded: false,
    stepCutOff: null,
    recentCutOffs: [],
    stopped: null,
    seeded: false,
    onStop,
  };
}

/**
 * Count the current response once all its calls settled: any successful call
 * resets every count; otherwise each count with a failed call grows by one,
 * and the turn stops at a limit. Settling again before new results changes
 * nothing.
 */
export function settleToolStep(guard: ToolFailureLoopGuard): void {
  const failed = guard.stepFailed;
  const succeeded = guard.stepSucceeded;
  const cutOff = guard.stepCutOff;
  guard.stepFailed = new Set();
  guard.stepSucceeded = false;
  guard.stepCutOff = null;
  if (!succeeded && failed.size === 0) return;
  guard.recentCutOffs = [...guard.recentCutOffs, cutOff !== null].slice(-CUT_OFF_WINDOW);
  const stop = cutOffStop(guard, cutOff) ?? countFailures(guard, failed, succeeded);
  if (!stop || guard.stopped) return;
  guard.stopped = stop;
  guard.onStop(stop);
}

function cutOffStop(guard: ToolFailureLoopGuard, toolName: string | null): ToolFailureStop | null {
  const failures = guard.recentCutOffs.filter(Boolean).length;
  return toolName !== null && failures >= CUT_OFF_LIMIT
    ? { rule: "cut_off", toolName, failures }
    : null;
}

function countFailures(
  guard: ToolFailureLoopGuard,
  failed: ReadonlySet<string>,
  succeeded: boolean,
): ToolFailureStop | null {
  if (succeeded) {
    guard.consecutive = 0;
    guard.byTool.clear();
    return null;
  }
  guard.consecutive += 1;
  let most: { toolName: string; failures: number } | null = null;
  let last = "";
  for (const toolName of failed) {
    const failures = (guard.byTool.get(toolName) ?? 0) + 1;
    guard.byTool.set(toolName, failures);
    if (!most || failures > most.failures) most = { toolName, failures };
    last = toolName;
  }
  return most && most.failures >= SAME_TOOL_FAILURE_LIMIT
    ? { rule: "same_tool", ...most }
    : guard.consecutive >= CONSECUTIVE_TOOL_FAILURE_LIMIT
      ? { rule: "consecutive", toolName: last, failures: guard.consecutive }
      : null;
}

/** Settle the previous response and start counting the model's next one. */
export function beginToolStep(guard: ToolFailureLoopGuard): void {
  settleToolStep(guard);
}

/** Tools that wait on or read other work: their failures are timeouts or "not yet", never a loop. */
const POLLING_TOOLS = new Set([
  "command_read",
  "command_wait",
  "session_wait",
  "wait_for_input",
  "write_stdin",
]);

function toolLeafName(toolName: string): string {
  const separator = toolName.lastIndexOf("__");
  return separator >= 0 ? toolName.slice(separator + 2) : toolName;
}

const SDK_TOOL_ERROR_PREFIX = "An error occurred while running the tool.";
const TOOL_INVOKE_NAME = "tool_invoke";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The text of a string or a text block, as a live result or a durable history output. */
function textOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (
    isRecord(value) &&
    (value.type === "text" || value.type === "input_text" || value.type === "output_text") &&
    typeof value.text === "string"
  ) {
    return value.text;
  }
  return null;
}

function parsedObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Whether a tool's result is a failure (see the module comment). Takes the
 * live result or its durable history output, where an object result is
 * stored as its JSON text.
 */
export function isFailedToolResult(toolName: string, output: unknown): boolean {
  if (isRecord(output) && output.isError === true) return true;
  // An MCP error result as the model sees it: its first block marks it.
  const first = Array.isArray(output) ? output[0] : output;
  if (textOf(first) === MCP_ERROR_RESULT_MARKER) return true;
  const text = textOf(output);
  if (text === null) return false;
  if (text.startsWith(SDK_TOOL_ERROR_PREFIX)) return true;
  if (text === REPEATED_CALL_NOTICE) return true;
  if (isCutOffNotice(output)) return true;
  if (text.startsWith(`The ${toolName} tool was not called because its arguments do not match`)) {
    return true;
  }
  // An input guardrail's rejection of arguments that do not match the schema
  // (`request_human_input` and the like): the SDK returns it to the model as
  // the call's result without running the tool.
  const leaf = toolLeafName(toolName);
  if (text.startsWith(`Nothing was asked: the ${leaf} arguments do not match its schema`)) {
    return true;
  }
  if (text.startsWith(`Invalid ${leaf} arguments.`)) return true;
  // A call to a tool that does not exist: the SDK's error, and the result it
  // stores when it returns that error to the model (`return_error_to_model`),
  // which is what a retried or resumed attempt replays from history.
  if (text.startsWith(`Tool ${toolName} not found in agent `)) return true;
  if (text === `Tool '${toolName}' not found.`) return true;
  if (text === unavailableToolResult(toolName)) return true;
  if (text.startsWith('{"isError":true')) return parsedObject(text)?.isError === true;
  if (toolName === TOOL_INVOKE_NAME && text.startsWith('{"ok":false')) {
    return parsedObject(text)?.ok === false;
  }
  return false;
}

/** A tool name, as opposed to model text in a name field (markup, argument JSON). */
const COUNTED_TOOL_NAME = /^[A-Za-z0-9_.:-]{1,128}$/u;

/** What a failed call to a name that is not a tool name counts as; never a tool name itself. */
export const UNKNOWN_TOOL_NAME = "(unknown tool)";

/**
 * Whether a result reads as the cut-off notice. A later wrapper may add to it.
 * Any tool can return this text, so it only marks a failure; what counts as a
 * cut-off is told by the call's own arguments.
 */
export function isCutOffNotice(output: unknown): boolean {
  return textOf(output)?.startsWith(CUT_OFF_NOTICE) ?? false;
}

/**
 * Whether a failed result says the called name is no tool at all: the SDK's
 * tool-not-found error (live or as history stores it), or a `tool_invoke`
 * whose named tool is unavailable. Such a name is the model's, not the
 * catalog's, so it is counted as an unknown tool.
 */
function namesNoTool(toolName: string, output: unknown): boolean {
  const text = textOf(output);
  if (text === null) return false;
  if (text.startsWith(`Tool ${toolName} not found in agent `)) return true;
  if (text === `Tool '${toolName}' not found.`) return true;
  if (text === unavailableToolResult(toolName)) return true;
  if (toolName !== TOOL_INVOKE_NAME || !text.startsWith('{"ok":false')) return false;
  const error = parsedObject(text)?.error;
  return isRecord(error) && error.code === "tool_unavailable";
}

/**
 * The tool a failed call is counted for: `tool_invoke` counts the tool it
 * named, without any arguments the model wrote into the name. A name that is
 * not a tool name counts as `tool_invoke`, so raw model text never reaches the
 * stop notice or diagnostics.
 */
function countedToolName(toolName: string, input: unknown): string {
  if (toolName !== TOOL_INVOKE_NAME) return toolName;
  let args: unknown = input;
  if (typeof input === "string") {
    try {
      args = JSON.parse(input);
    } catch {
      return toolName;
    }
  }
  if (!isRecord(args) || typeof args.name !== "string") return toolName;
  const named = (splitNameAndArgumentText(args.name)?.base ?? args.name).trim();
  return COUNTED_TOOL_NAME.test(named) ? named : toolName;
}

/**
 * Record one tool result of the current response; `settleToolStep` counts
 * it. A polling tool's failure changes nothing.
 */
export function recordToolResult(
  guard: ToolFailureLoopGuard,
  toolName: string,
  failed: boolean,
): void {
  guard.seeded = true;
  if (failed && POLLING_TOOLS.has(toolLeafName(toolName))) return;
  // A name that is not a tool name (model text, markup) is counted as one
  // unknown tool, so it never reaches the notice or diagnostics.
  const counted = COUNTED_TOOL_NAME.test(toolName) ? toolName : UNKNOWN_TOOL_NAME;
  if (failed) {
    guard.stepFailed.delete(counted);
    guard.stepFailed.add(counted);
  } else {
    guard.stepSucceeded = true;
  }
}

const guardedTools = new WeakMap<ToolFailureLoopGuard, WeakMap<object, Tool<any>>>();

/** Record a cut-off call of the current response: a failure, whichever tool it named. */
function recordCutOffToolCall(guard: ToolFailureLoopGuard, toolName: string): void {
  const counted = COUNTED_TOOL_NAME.test(toolName) ? toolName : UNKNOWN_TOOL_NAME;
  guard.seeded = true;
  guard.stepFailed.delete(counted);
  guard.stepFailed.add(counted);
  guard.stepCutOff = counted;
}

type RunnableGuardrail = { run: (args: any) => Promise<unknown> };

function rejectedContent(output: unknown): string | null {
  if (!isRecord(output) || !isRecord(output.behavior)) return null;
  const { type, message } = output.behavior;
  return type === "rejectContent" && typeof message === "string" ? message : null;
}

/**
 * The same function tool, with its result recorded by the guard. An input
 * guardrail's rejection is recorded too: the SDK returns it as the call's
 * result without invoking the tool. A cut-off call is answered with its
 * notice: the tool never runs and nobody is asked to approve it. Stable per
 * tool.
 */
export function failureGuardedTool<T extends Tool<any>>(tool: T, guard: ToolFailureLoopGuard): T {
  if (tool.type !== "function") return tool;
  let cache = guardedTools.get(guard);
  if (!cache) {
    cache = new WeakMap();
    guardedTools.set(guard, cache);
  }
  const existing = cache.get(tool);
  if (existing) return existing as T;
  const invoke = tool.invoke.bind(tool);
  const inputGuardrails = (tool as { inputGuardrails?: RunnableGuardrail[] }).inputGuardrails;
  // The SDK tells a fixed approval policy by its function, so only a policy
  // that is computed per call is wrapped.
  const needsApproval = hasDynamicFunctionToolApprovalPolicy(tool)
    ? tool.needsApproval.bind(tool)
    : null;
  const next = {
    ...tool,
    ...(needsApproval
      ? {
          needsApproval: async (...args: Parameters<typeof needsApproval>) =>
            isCutOffToolCall(args[1]) ? false : await needsApproval(...args),
        }
      : {}),
    ...(inputGuardrails?.length
      ? {
          inputGuardrails: inputGuardrails.map((guardrail) => ({
            ...guardrail,
            run: async (args: any) => {
              if (isCutOffToolCall(args?.toolCall?.arguments)) {
                recordCutOffToolCall(guard, tool.name);
                return { behavior: { type: "rejectContent", message: CUT_OFF_NOTICE } };
              }
              const output = await guardrail.run(args);
              const message = rejectedContent(output);
              if (message !== null && isFailedToolResult(tool.name, message)) {
                recordToolResult(
                  guard,
                  countedToolName(tool.name, args?.toolCall?.arguments),
                  true,
                );
              }
              return output;
            },
          })),
        }
      : {}),
    invoke: async (...args: Parameters<typeof invoke>) => {
      if (isCutOffToolCall(args[1])) {
        recordCutOffToolCall(guard, tool.name);
        return CUT_OFF_NOTICE;
      }
      const output = await invoke(...args);
      const failed = isFailedToolResult(tool.name, output);
      recordToolResult(
        guard,
        failed && namesNoTool(tool.name, output)
          ? UNKNOWN_TOOL_NAME
          : countedToolName(tool.name, args[1]),
        failed,
      );
      return output;
    },
  } as T;
  cache.set(tool, next);
  cache.set(next, next);
  return next;
}

type GuardedAgent = {
  getAllTools: (runContext: any) => Promise<Tool<any>[]>;
  clone?: (config: any) => GuardedAgent;
};

const agentGuards = new WeakMap<object, ToolFailureLoopGuard>();

/** The guard installed on an agent, if any (for calls to tools that don't exist). */
export function toolFailureLoopGuardFor(agent: object): ToolFailureLoopGuard | undefined {
  return agentGuards.get(agent);
}

/**
 * Count the agent's failed function-tool calls. Installed right after the
 * repeat guard, so it sees that guard's notice as the call's result.
 */
export function installToolFailureLoopGuard(
  agent: GuardedAgent,
  guard: ToolFailureLoopGuard,
): void {
  if (agentGuards.has(agent)) return;
  agentGuards.set(agent, guard);
  registerAgentToolDecorator(agent, (tool) => failureGuardedTool(tool, guard));
  const getAllTools = agent.getAllTools.bind(agent);
  // The SDK lists tools once per model step, before its model request, so a
  // listing settles the previous response at the latest.
  agent.getAllTools = async (runContext: unknown) => {
    beginToolStep(guard);
    return (await getAllTools(runContext)).map((tool) => failureGuardedTool(tool, guard));
  };
  const clone = agent.clone?.bind(agent);
  if (clone) {
    agent.clone = (config: unknown) => {
      const cloned = clone(config);
      installToolFailureLoopGuard(cloned, guard);
      return cloned;
    };
  }
}

/**
 * Count the turn's tool results from durable history before this attempt's
 * first result, so a retried or resumed attempt keeps the counts. `items` are
 * the turn's newest `function_call` and `function_call_result` history items,
 * oldest first; a call after a result starts a new response. Replays at most
 * once per attempt; a limit reached here stops the turn before the model's
 * next request.
 */
export function seedToolFailureLoopGuard(
  agent: object,
  items: readonly (Record<string, unknown> | ToolFailureHistoryEntry)[],
): void {
  const guard = agentGuards.get(agent);
  if (!guard || guard.seeded) return;
  guard.seeded = true;
  const invokedNames = new Map<string, string | null>();
  const cutOffCalls = new Set<string>();
  let afterResult = true;
  for (const raw of items) {
    const entry = isToolFailureHistoryEntry(raw) ? raw : toolFailureHistoryEntry(raw);
    if (!entry) continue;
    if (entry.kind === "call") {
      if (afterResult) beginToolStep(guard);
      afterResult = false;
      if (entry.callId) invokedNames.set(entry.callId, entry.invokedName);
      if (entry.callId && entry.cutOff) cutOffCalls.add(entry.callId);
      continue;
    }
    afterResult = true;
    if (entry.callId && cutOffCalls.has(entry.callId)) {
      recordCutOffToolCall(guard, entry.toolName);
      continue;
    }
    const invoked =
      entry.toolName === TOOL_INVOKE_NAME && entry.callId ? invokedNames.get(entry.callId) : null;
    recordToolResult(guard, invoked ?? entry.toolName, entry.failed);
  }
  settleToolStep(guard);
}

/**
 * One tool row of a turn's durable history, reduced to what the guard counts:
 * a call's id (with the tool a `tool_invoke` named, and whether its response
 * was cut off), or a result's tool and whether it failed. Replaying entries
 * keeps no tool output or arguments.
 */
export type ToolFailureHistoryEntry =
  | { kind: "call"; callId: string | null; invokedName: string | null; cutOff?: true }
  | { kind: "result"; callId: string | null; toolName: string; failed: boolean };

function isToolFailureHistoryEntry(
  value: Record<string, unknown> | ToolFailureHistoryEntry,
): value is ToolFailureHistoryEntry {
  return value.kind === "call" || value.kind === "result";
}

/** The entry a `function_call` or `function_call_result` history item replays as. */
export function toolFailureHistoryEntry(
  item: Record<string, unknown>,
): ToolFailureHistoryEntry | null {
  const callId = typeof item.callId === "string" ? item.callId : null;
  if (item.type === "function_call") {
    const invokedName =
      item.name === TOOL_INVOKE_NAME ? countedToolName(TOOL_INVOKE_NAME, item.arguments) : null;
    return {
      kind: "call",
      callId,
      invokedName,
      ...(isCutOffToolCall(item.arguments) ? { cutOff: true as const } : {}),
    };
  }
  if (item.type !== "function_call_result" || typeof item.name !== "string") return null;
  const failed = isFailedToolResult(item.name, item.output);
  return {
    kind: "result",
    callId,
    toolName: failed && namesNoTool(item.name, item.output) ? UNKNOWN_TOOL_NAME : item.name,
    failed,
  };
}

/** A durable history row: its position in the session and its item. */
export type ToolFailureHistoryRow = { position: number; item: Record<string, unknown> };

/**
 * Read the turn's tool rows backwards, a page at a time, until they cover
 * everything the guard could still count: back to the last successful call
 * (which reset every count), or the last CONSECUTIVE_TOOL_FAILURE_LIMIT
 * complete model responses, however many parallel calls each had. `readPage`
 * returns up to `limit` of the turn's `function_call` and
 * `function_call_result` rows before `beforePosition` (the newest when
 * undefined), oldest first. Returns the entries to replay, oldest first. A
 * success does not reset cut-off calls, so reading goes on past it until
 * CUT_OFF_WINDOW responses are covered; other failures there no longer count.
 */
export async function readToolFailureHistory(
  readPage: (
    beforePosition: number | undefined,
    limit: number,
  ) => Promise<readonly ToolFailureHistoryRow[]>,
  options: { pageSize?: number; maxRows?: number } = {},
): Promise<ToolFailureHistoryEntry[]> {
  const pageSize = options.pageSize ?? 2 * CONSECUTIVE_TOOL_FAILURE_LIMIT;
  const maxRows = options.maxRows ?? 50 * CONSECUTIVE_TOOL_FAILURE_LIMIT;
  // Newest first while reading.
  const entries: ToolFailureHistoryEntry[] = [];
  let responses = 0;
  // The response being read: where its entries start, whether it has a
  // failure that counts, and its failed `tool_invoke` calls, which count
  // unless the tool they named polls. Its calls come last (oldest), so it is
  // classified once the next older response's results begin, or at the end.
  let start = 0;
  let counts = false;
  const invokeFailures = new Set<string>();
  /** Classify the response just read; false, with it left out, when it is one more than the guard counts. */
  const finishResponse = (): boolean => {
    if (counts) responses += 1;
    counts = false;
    invokeFailures.clear();
    if (responses > CONSECUTIVE_TOOL_FAILURE_LIMIT) {
      entries.length = start;
      return false;
    }
    start = entries.length;
    return true;
  };
  let previous: ToolFailureHistoryEntry["kind"] | null = null;
  let before: number | undefined;
  let read = 0;
  let pastSuccess = false;
  // Responses read whole, whatever their results.
  let wholeResponses = 0;
  for (;;) {
    if (read >= maxRows) {
      // Older than a success only cut-offs count, and a part-read response adds none.
      if (pastSuccess) return entries.reverse();
      // At the cap: the oldest response read is whole only if its calls were
      // reached and the next older row is not another of its calls.
      const [next] = before === undefined ? [] : await readPage(before, 1);
      const older = next ? toolFailureHistoryEntry(next.item) : null;
      if (previous === "call" && older?.kind !== "call") finishResponse();
      else entries.length = start;
      return entries.reverse();
    }
    const limit = Math.min(pageSize, maxRows - read);
    const page = await readPage(before, limit);
    read += page.length;
    for (let index = page.length - 1; index >= 0; index -= 1) {
      const entry = toolFailureHistoryEntry(page[index]!.item);
      if (!entry) continue;
      if (entry.kind === "result" && previous === "call") wholeResponses += 1;
      if (pastSuccess) {
        if (wholeResponses >= CUT_OFF_WINDOW) return entries.reverse();
        entries.push(entry.kind === "result" ? { ...entry, failed: false } : entry);
        previous = entry.kind;
        continue;
      }
      if (entry.kind === "result" && previous === "call" && !finishResponse()) {
        return entries.reverse();
      }
      if (entry.kind === "result" && entry.failed) {
        if (entry.toolName === TOOL_INVOKE_NAME && entry.callId) invokeFailures.add(entry.callId);
        else if (!POLLING_TOOLS.has(toolLeafName(entry.toolName))) counts = true;
      }
      if (entry.kind === "call" && entry.cutOff) counts = true;
      if (entry.kind === "call" && entry.callId && invokeFailures.has(entry.callId)) {
        if (!POLLING_TOOLS.has(toolLeafName(entry.invokedName ?? TOOL_INVOKE_NAME))) counts = true;
      }
      previous = entry.kind;
      entries.push(entry);
      // A successful call reset every count but the cut-offs'.
      if (entry.kind === "result" && !entry.failed) pastSuccess = true;
    }
    // Fewer rows than asked for: the turn's history is all read.
    if (page.length < limit) {
      if (!pastSuccess) finishResponse();
      return entries.reverse();
    }
    before = page[0]!.position;
  }
}

/** A tool name in plain words: `opengeni__sandbox_file_publish` is "sandbox file publish". */
export function plainToolName(toolName: string): string {
  if (!COUNTED_TOOL_NAME.test(toolName)) return "unknown";
  const words = toolLeafName(toolName).replace(/[_-]+/gu, " ").trim();
  return words || toolName;
}

/**
 * The notice a stopped turn ends with, shown to the person as the turn's final
 * reply. `suggestAnotherModel` adds the hint for a model the workspace brings
 * itself (its own key or provider), where the provider is the likely cause.
 */
export function toolFailureStopMessage(
  stop: ToolFailureStop,
  options: { suggestAnotherModel?: boolean } = {},
): string {
  const tool = COUNTED_TOOL_NAME.test(stop.toolName)
    ? `the ${plainToolName(stop.toolName)} tool`
    : "an unknown tool";
  const what =
    stop.rule === "cut_off"
      ? `Opengeni stopped this turn because ${stop.failures} of the model's replies were cut off, so none of their tool calls ran. Ask for the work in smaller parts.`
      : stop.rule === "same_tool"
        ? `Opengeni stopped this turn because the model kept calling ${tool} and it failed ${stop.failures} times in a row.`
        : `Opengeni stopped this turn because the model's tool calls failed ${stop.failures} times in a row. The last one called ${tool}.`;
  return options.suggestAnotherModel && stop.rule !== "cut_off"
    ? `${what} Try another model for this chat.`
    : what;
}
