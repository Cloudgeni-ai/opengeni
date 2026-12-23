import { markEventLoopStep } from "@opengeni/observability";
import type { Runner } from "../agent-loop/run";
import {
  type ToolCallSandboxTiming,
  resetApplyPatchSandboxTiming,
  takeToolCallSandboxTiming,
} from "../sandbox/routing/tool-call-sandbox-timing";

export type AgentToolCallTimingEvent =
  | { kind: "start"; callId: string; toolName: string }
  | { kind: "end"; callId: string; toolName: string; sandbox?: ToolCallSandboxTiming }
  /** The run resolves a called tool the request did not list (this can wait
   * for the remote tool catalog), before the response's tools run. */
  | { kind: "resolve_start" }
  | { kind: "resolve_end" };

export function notifyToolCallTiming(
  observe: (event: AgentToolCallTimingEvent) => void,
  event: AgentToolCallTimingEvent,
): void {
  try {
    observe(event);
  } catch {
    // Timing diagnostics never affect a tool call.
  }
}

/** Tools a recorded step may name: any other name can be a connector's own. */
const STEP_TOOLS = new Set(["exec_command", "write_stdin", "apply_patch", "view_image"]);

/** Report each tool call's start and end on `runner`, the end with the call's
 * routed sandbox time. Listener failures never reach the run. */
export function observeAgentToolCallTiming(
  runner: Runner,
  observe: (event: AgentToolCallTimingEvent) => void,
): void {
  const callOf = (tool: unknown, details: unknown) => {
    const callId = (details as { toolCall?: { callId?: unknown } } | undefined)?.toolCall?.callId;
    const toolName = (tool as { name?: unknown } | undefined)?.name;
    return typeof callId === "string" && callId.length > 0
      ? { callId, toolName: typeof toolName === "string" ? toolName : "" }
      : null;
  };
  const isHostedApplyPatch = (tool: unknown) =>
    (tool as { type?: unknown } | undefined)?.type === "apply_patch";
  runner.on("agent_tool_start", (context, _agent, tool, details) => {
    try {
      // A hosted apply_patch call's sandbox scope is its run's current one.
      if (isHostedApplyPatch(tool)) resetApplyPatchSandboxTiming(context);
      const call = callOf(tool, details);
      const name = call?.toolName ?? "";
      markEventLoopStep(STEP_TOOLS.has(name) ? `tool ${name}` : "tool call");
      if (call) observe({ kind: "start", ...call });
    } catch {
      // Timing diagnostics never affect a tool call.
    }
  });
  runner.on("agent_tool_end", (context, _agent, tool, _output, details) => {
    try {
      markEventLoopStep("tool result");
      const call = callOf(tool, details);
      if (!call) return;
      // Scopes are kept per run: call ids are only unique within a response.
      const sandbox = takeToolCallSandboxTiming(context, call.callId, {
        applyPatch: isHostedApplyPatch(tool),
      });
      observe({ kind: "end", ...call, ...(sandbox ? { sandbox } : {}) });
    } catch {
      // Timing diagnostics never affect a tool call.
    }
  });
}
