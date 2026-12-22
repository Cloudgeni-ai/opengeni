import { UNATTENDED_APPROVAL_REFUSAL_TEXT } from "@opengeni/contracts";
import {
  ToolGatewayInputValidationError,
  ToolGatewaySchemaCompilationError,
} from "@opengeni/tool-gateway";
import { isMcpAccountParameterChoiceError } from "../mcp-account-parameters";
import { exactErrorMessage } from "../mcp/transport-errors";
import {
  type ApprovalCapableAgent,
  NO_APPROVED_TOOL_CALLS,
  opengeniApprovalHook,
  opengeniApprovalHooks,
} from "./approval-hooks";
import { mcpToolErrorOutput } from "./tool-errors";

const TOOL_PREFLIGHT_FAILURE_MESSAGE_MAX_CHARS = 2_000;

/** Model-facing result for a call whose approval preflight failed. Nothing ran. */
export function toolPreflightFailureOutput(error: unknown): {
  isError: true;
  content: [{ type: "text"; text: string }];
} {
  if (isMcpAccountParameterChoiceError(error)) {
    return { isError: true, content: [{ type: "text", text: error.message }] };
  }
  // Rejected arguments and unusable schemas read exactly as when the call
  // itself rejects them: nothing ran, and the model can correct the call.
  if (
    error instanceof ToolGatewayInputValidationError ||
    error instanceof ToolGatewaySchemaCompilationError
  ) {
    const { isError, content } = mcpToolErrorOutput(error);
    return { isError, content };
  }
  const message = exactErrorMessage(error);
  const bounded =
    message.length > TOOL_PREFLIGHT_FAILURE_MESSAGE_MAX_CHARS
      ? `${message.slice(0, TOOL_PREFLIGHT_FAILURE_MESSAGE_MAX_CHARS)}…`
      : message;
  return {
    isError: true,
    content: [
      {
        type: "text",
        text:
          "The tool was not run: it failed while being prepared, before anything was executed, so no change was made. " +
          `Error: ${bounded}`,
      },
    ],
  };
}

/** Model-facing result for a call refused because nobody can approve it. */
export function unattendedApprovalRefusalOutput(): {
  isError: true;
  content: [{ type: "text"; text: string }];
} {
  return { isError: true, content: [{ type: "text", text: UNATTENDED_APPROVAL_REFUSAL_TEXT }] };
}

/**
 * In an unattended session nobody answers an approval, so a call that would
 * wait for one is refused at once instead: the SDK is told no approval is
 * needed and the matching `invoke` returns the refusal without running any
 * inner wrapper, so nothing executes and nothing is approved. Policy is read
 * exactly as configured; only the wait is replaced. An already approved call
 * (`approvedToolCallIds`: the resume's trigger and approved siblings) keeps
 * its normal path.
 *
 * Installed before preflight containment, which wraps it like any other
 * Opengeni approval hook (so a throwing policy check stays contained), and
 * reinstalled on each clone for the same reason as the approval policy.
 */
export function installUnattendedApprovalRefusal(
  agent: ApprovalCapableAgent,
  approvedToolCallIds: ReadonlySet<string> = NO_APPROVED_TOOL_CALLS,
): void {
  const refused = new Set<string>();
  const listMcpTools = agent.getMcpTools.bind(agent);
  agent.getMcpTools = async (resolutionContext: unknown) =>
    (await listMcpTools(resolutionContext)).map((tool) => {
      if (tool.type !== "function" || !opengeniApprovalHooks.has(tool.needsApproval)) return tool;
      const needsApproval = tool.needsApproval.bind(tool);
      const invoke = tool.invoke.bind(tool);
      return {
        ...tool,
        needsApproval: opengeniApprovalHook(
          async (
            runContext: Parameters<typeof needsApproval>[0],
            parsedInput: Parameters<typeof needsApproval>[1],
            callId: Parameters<typeof needsApproval>[2],
          ) => {
            const required = await needsApproval(runContext, parsedInput, callId);
            if (!callId || approvedToolCallIds.has(callId)) return required;
            if (!required) {
              refused.delete(callId);
              return false;
            }
            refused.add(callId);
            return false;
          },
        ),
        invoke: async (runContext, input, details) => {
          const callId = details?.toolCall?.callId;
          if (typeof callId === "string" && refused.delete(callId)) {
            return unattendedApprovalRefusalOutput() as unknown as string;
          }
          return await invoke(runContext, input, details);
        },
      };
    });
  const clone = agent.clone?.bind(agent);
  if (clone) {
    agent.clone = (config: unknown) => {
      const cloned = clone(config);
      installUnattendedApprovalRefusal(cloned, approvedToolCallIds);
      return cloned;
    };
  }
}

/**
 * Contain every error thrown while the model SDK asks a tool whether it needs
 * approval. The SDK treats a throwing `needsApproval` as a fatal
 * `ToolCallError` that ends the whole turn, and the per-tool MCP errorFunction
 * only covers the invocation itself. Approval preflight runs policy lookups,
 * connector bindings, review-context parsing and provider preview reads, any
 * of which can fail because of model arguments or a transient dependency.
 *
 * Instead, the failure is remembered for that exact call id and the SDK is told
 * no approval is needed; the matching `invoke` then returns the failure as an
 * ordinary tool error without calling any inner wrapper, so the action never
 * executes and the model can correct itself. A call without an id cannot be
 * correlated and keeps the original behavior. A remembered failure is only
 * cleared by its own invoke or by a later successful preflight of the same
 * call: evicting it early would let a still-pending call fall through to
 * execution. Entries live only as long as this agent instance (one turn).
 *
 * This must be installed last so it wraps every other approval wrapper, and is
 * reinstalled on each clone for the same reason as the approval policy.
 */
export function installToolPreflightContainment(agent: ApprovalCapableAgent): void {
  const failures = new Map<string, unknown>();
  const listMcpTools = agent.getMcpTools.bind(agent);
  agent.getMcpTools = async (resolutionContext: unknown) =>
    (await listMcpTools(resolutionContext)).map((tool) => {
      if (tool.type !== "function" || !opengeniApprovalHooks.has(tool.needsApproval)) return tool;
      const needsApproval = tool.needsApproval.bind(tool);
      const invoke = tool.invoke.bind(tool);
      return {
        ...tool,
        needsApproval: async (
          runContext: Parameters<typeof needsApproval>[0],
          parsedInput: Parameters<typeof needsApproval>[1],
          callId: Parameters<typeof needsApproval>[2],
        ) => {
          try {
            const required = await needsApproval(runContext, parsedInput, callId);
            if (callId) failures.delete(callId);
            return required;
          } catch (error) {
            if (!callId) throw error;
            failures.set(callId, error);
            return false;
          }
        },
        invoke: async (runContext, input, details) => {
          const callId = details?.toolCall?.callId;
          if (typeof callId === "string" && failures.has(callId)) {
            const error = failures.get(callId);
            failures.delete(callId);
            return toolPreflightFailureOutput(error) as unknown as string;
          }
          return await invoke(runContext, input, details);
        },
      };
    });
  const clone = agent.clone?.bind(agent);
  if (clone) {
    agent.clone = (config: unknown) => {
      const cloned = clone(config);
      installToolPreflightContainment(cloned);
      return cloned;
    };
  }
}
