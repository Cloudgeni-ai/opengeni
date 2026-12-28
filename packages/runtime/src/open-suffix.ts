import { RunContext, type Agent, type FunctionTool, type protocol } from "@openai/agents";
import { INTERACTION_REQUEST_HUMAN_MODEL_TOOL_NAME } from "@opengeni/contracts";
import { HUMAN_INPUT_TOOL_NAME } from "./run-events";
import { runWithMcpInputAnswer, type McpInputAnswer } from "./mcp-input-requests";
import { MCP_ERROR_RESULT_MARKER, mcpResultFromCustomData } from "./mcp-result-custom-data";
import { agentModelToolResultStoringTool } from "./model-tool-result-store";
import { agentSecretRedactingTool } from "./tool-output-secret-redaction";
import { agentToolResultFollowingTool } from "./tool-result-follow-up";
import { currentNameOfStoredToolCall } from "./tools/tool-name-resolution";
import { normalizeProtocolJsonValue } from "./protocol-json";
import {
  extractOpenSuffixMembers,
  type HistoryItem,
  type OpenSuffixMember,
} from "./history-sanitizer";

export type OpenSuffixInterruptionKind = "human_input" | "approval" | "interaction_intervention";

export class OpenSuffixUnresumableError extends Error {
  readonly code = "open_suffix_unresumable";

  constructor(message: string) {
    super(message);
    this.name = "OpenSuffixUnresumableError";
  }
}

/** Bounded control checkpoint; never a generatedItems heap dump. */
export const OPEN_SUFFIX_MAX_JSON_BYTES = 3 * 1024 * 1024;

export function protocolItemsFromGeneratedItems(generatedItems: unknown): HistoryItem[] {
  if (!Array.isArray(generatedItems)) {
    return [];
  }
  const items: HistoryItem[] = [];
  for (const wrapper of generatedItems) {
    if (!wrapper || typeof wrapper !== "object") {
      continue;
    }
    const rawItem = (wrapper as { rawItem?: unknown }).rawItem;
    if (rawItem && typeof rawItem === "object" && !Array.isArray(rawItem)) {
      items.push(rawItem as HistoryItem);
    }
  }
  return items;
}

/** The open calls of a live run, which holds its own items in `_generatedItems`. */
export function extractOpenSuffixFromRunState(state: unknown): OpenSuffixMember[] {
  if (!state || typeof state !== "object") {
    return [];
  }
  const record = state as { generatedItems?: unknown; _generatedItems?: unknown };
  // A programmatic approval can pause with every SDK call already paired: an
  // empty suffix is complete evidence.
  return extractOpenSuffixMembers(
    protocolItemsFromGeneratedItems(record.generatedItems ?? record._generatedItems),
  );
}

export function interruptionKindForCallItem(
  callItem: Record<string, unknown>,
): OpenSuffixInterruptionKind {
  const name = typeof callItem.name === "string" ? callItem.name : "";
  if (name === HUMAN_INPUT_TOOL_NAME) {
    return "human_input";
  }
  if (name === INTERACTION_REQUEST_HUMAN_MODEL_TOOL_NAME) {
    return "interaction_intervention";
  }
  return "approval";
}

export function assertOpenSuffixResumable(
  members: readonly OpenSuffixMember[],
  interruptionCallIds: readonly string[],
): void {
  const byCallId = new Map(members.map((member) => [member.callId, member]));
  const interruptionIds = new Set(interruptionCallIds);
  for (const member of members) {
    if (!interruptionIds.has(member.callId)) {
      throw new OpenSuffixUnresumableError(
        `open suffix has unpaired ${member.callType}:${member.callId} that is not a requires_action interruption`,
      );
    }
  }
  for (const callId of interruptionCallIds) {
    const member = byCallId.get(callId);
    if (!member) {
      throw new OpenSuffixUnresumableError(
        `requires_action interruption ${callId} has no open-suffix call item`,
      );
    }
    if (member.callType === "computer_call") {
      throw new OpenSuffixUnresumableError(
        `requires_action cannot pause a computer_call interruption without a typed suffix member`,
      );
    }
  }
  let suffixBytes = 0;
  for (const callId of interruptionCallIds) {
    const member = byCallId.get(callId);
    if (!member) {
      continue;
    }
    suffixBytes += Buffer.byteLength(
      JSON.stringify({
        callItem: member.callItem,
        reasoningItems: member.reasoningItems,
      }),
      "utf8",
    );
  }
  if (suffixBytes > OPEN_SUFFIX_MAX_JSON_BYTES) {
    throw new OpenSuffixUnresumableError(
      `open suffix is ${suffixBytes} UTF-8 bytes; the bound is ${OPEN_SUFFIX_MAX_JSON_BYTES}`,
    );
  }
}

export function functionCallResultItem(input: {
  callId: string;
  name: string;
  output: unknown;
}): Record<string, unknown> {
  const text =
    typeof input.output === "string" ? input.output : functionCallOutputText(input.output);
  return {
    type: "function_call_result",
    name: input.name,
    callId: input.callId,
    output: { type: "text", text },
  };
}

function functionCallOutputText(output: unknown): string {
  try {
    const serialized = JSON.stringify(output ?? null);
    if (serialized !== undefined) return serialized;
  } catch {
    // Converted below: a tool result must never fail the resumed turn.
  }
  return JSON.stringify(normalizeProtocolJsonValue(output ?? null, '$["output"]')) ?? "null";
}

/** What a call run outside the SDK's own turn produced. */
export type PreparedAgentToolResult = {
  /** What the model reads. */
  output: unknown;
  /**
   * What the session's tool-call event records: the same output, with a
   * failed call marked `isError` as the event of any other call is.
   */
  eventOutput: unknown;
};

/**
 * What the model reads when the tool of a paused call is gone by the time the
 * person answers. A call that waited for approval never started; one its
 * server paused with a question had, so only its end is certain.
 */
function missingResumedToolMessage(input: {
  toolName: string;
  answersServerQuestion?: boolean;
}): string {
  const gone = `${input.toolName} is no longer available: its connector or account changed, or could not be used, while the call waited for the person's answer.`;
  return input.answersServerQuestion
    ? `This call could not continue. ${gone} Check what it did before trying again.`
    : `This call was not run, so nothing was sent or changed. ${gone} To still do it, find the tool again and make a new call; the approval does not carry over.`;
}

export type PreparedAgentToolCall = {
  argumentsJson: string;
  callId: string;
  /**
   * The person's answer to, or decline of, the MCP server question that
   * paused this call. The output carries a new question instead
   * (`mcpInputRequestOf`) when the server asks again.
   */
  mcpInputAnswer?: McpInputAnswer;
};

/** Find the tool, then run it: `prepareAgentToolInvocation` and its call in one step. */
export async function invokePreparedAgentTool(
  input: { agent: Agent<any, any>; toolName: string } & PreparedAgentToolCall,
): Promise<PreparedAgentToolResult> {
  const { agent, toolName, ...call } = input;
  return await (
    await prepareAgentToolInvocation({
      agent,
      toolName,
      answersServerQuestion: call.mcpInputAnswer !== undefined,
    })
  )(call);
}

/**
 * Find the agent's tool, listing its MCP servers' tools, and return the
 * function that runs it. Nothing takes effect until that function is called,
 * so a caller can record the call's start in between.
 */
export async function prepareAgentToolInvocation(input: {
  agent: Agent<any, any>;
  toolName: string;
  /** The call's server already ran up to a question that the person has answered or declined. */
  answersServerQuestion?: boolean;
}): Promise<(call: PreparedAgentToolCall) => Promise<PreparedAgentToolResult>> {
  const hosted = input.agent.tools.find(
    (tool) => tool.type === "function" && tool.name === input.toolName,
  );
  const mcpTools =
    typeof input.agent.getMcpTools === "function"
      ? await input.agent.getMcpTools(new RunContext())
      : [];
  const mcpTool = (name: string) =>
    mcpTools.find((tool) => tool.type === "function" && tool.name === name);
  let listed = hosted ?? mcpTool(input.toolName);
  if (!listed) {
    // The tool may have been renamed while the call awaited its approval.
    const currentName = await currentNameOfStoredToolCall(input.agent, input.toolName);
    if (currentName !== undefined) listed = mcpTool(currentName);
  }
  let failed = false;
  const found =
    listed?.type === "function"
      ? toolReportingFailure(listed, () => {
          failed = true;
        })
      : listed;
  // Passed through the agent's result follow-up (a same-turn repository
  // attach), saved secret values redacted, then stored and shown as a view
  // like any call of this agent when oversized: the order getAllTools wraps.
  const tool = found
    ? agentModelToolResultStoringTool(
        input.agent,
        agentSecretRedactingTool(input.agent, agentToolResultFollowingTool(input.agent, found)),
      )
    : found;
  if (!tool || tool.type !== "function") {
    throw new OpenSuffixUnresumableError(missingResumedToolMessage(input));
  }
  return async (call) => {
    const invoke = async () =>
      await tool.invoke(new RunContext(), call.argumentsJson, {
        toolCall: {
          type: "function_call",
          callId: call.callId,
          name: input.toolName,
          arguments: call.argumentsJson,
        },
      });
    const output: unknown = call.mcpInputAnswer
      ? await runWithMcpInputAnswer({ callId: call.callId, answer: call.mcpInputAnswer }, invoke)
      : await invoke();
    return { output, eventOutput: failed ? failedToolCallEventOutput(output) : output };
  };
}

/**
 * The tool, telling `onFailed` when its result is an error. An MCP tool gives
 * the model only its content; its `isError` stays in the custom data the SDK
 * collects after each call it runs itself, so it is collected here too.
 */
function toolReportingFailure(
  tool: FunctionTool<any, any, any>,
  onFailed: () => void,
): FunctionTool<any, any, any> {
  return {
    ...tool,
    invoke: async (runContext, argumentsJson, details) => {
      const output: unknown = await tool.invoke(runContext, argumentsJson, details);
      if (isErrorResult(output)) {
        onFailed();
      } else if (tool.customDataExtractor && details?.toolCall) {
        try {
          const customData = await tool.customDataExtractor({
            runContext,
            tool,
            toolCall: details.toolCall,
            input: argumentsJson,
            output,
            rawItem: functionCallResultItem({
              callId: details.toolCall.callId,
              name: tool.name,
              output,
            }) as protocol.FunctionCallResultItem,
          });
          if (isErrorResult(mcpResultFromCustomData(customData))) onFailed();
        } catch {
          // Only the event's error mark depends on it; the call has its result.
        }
      }
      return output;
    },
  };
}

function isErrorResult(value: unknown): boolean {
  return (
    value !== null && typeof value === "object" && (value as { isError?: unknown }).isError === true
  );
}

/** A failed call's output as its event records it; the model's copy stays as it is. */
export function failedToolCallEventOutput(output: unknown): unknown {
  if (isErrorResult(output)) return output;
  if (output === null || output === undefined) return { isError: true, content: [] };
  const content = (Array.isArray(output) ? output : [output]).map((part: unknown) =>
    typeof part === "string"
      ? { type: "text", text: part }
      : part !== null && typeof part === "object"
        ? part
        : { type: "text", text: JSON.stringify(part) ?? "" },
  );
  // The model reads that the call failed as a first line; the event says it
  // with `isError`, and shows the tool's own words first.
  const [first, ...rest] = content as Array<{ text?: unknown }>;
  return {
    isError: true,
    content: first?.text === MCP_ERROR_RESULT_MARKER ? rest : content,
  };
}
