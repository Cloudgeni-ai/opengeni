import { type Agent, type MCPToolErrorFunction, ModelBehaviorError } from "@openai/agents";
import { isSecretReferenceError } from "@opengeni/contracts";
import {
  ToolGatewayInputValidationError,
  ToolGatewaySchemaCompilationError,
} from "@opengeni/tool-gateway";
import type { InputWaitYield } from "../input-wait-yield";
import {
  type InteractionToolErrorResult,
  interactionToolErrorOutput,
} from "../interaction-tools/tool-errors";
import { isMcpAccountParameterChoiceError } from "../mcp-account-parameters";
import { isIntegrationInvocationOutcomeUnknownError } from "../mcp/tool-outcomes";
import { exactErrorMessage } from "../mcp/transport-errors";
import {
  isRoutingMutationOutcomeUnknownError,
  isRoutingMutationOutputRejectedError,
  renderRoutingMutationOutcomeUnknownToolResult,
} from "../sandbox";
import { SynchronousCommandOutcomeUnknownError } from "../sandbox/errors";
import { isUncertainConnectorActionError } from "./connector-action-hooks";
import {
  createToolFailureLoopGuard,
  installToolFailureLoopGuard,
  settleToolStep,
  toolFailureLoopGuardFor,
  toolFailureStopMessage,
} from "../tool-failure-loop-guard";

export function mcpToolErrorOutput(error: unknown): {
  isError: true;
  content: [{ type: "text"; text: string }];
  structuredContent?: InteractionToolErrorResult["structuredContent"];
} {
  if (isRoutingMutationOutputRejectedError(error)) throw error;
  // Nothing was sent: the text names the account's values to choose from.
  if (isMcpAccountParameterChoiceError(error)) {
    return { isError: true, content: [{ type: "text", text: error.message }] };
  }
  const interactionFailure = interactionToolErrorOutput(error);
  if (interactionFailure) return interactionFailure;
  // Nothing ran; the output names each failure and, for a missing secret,
  // carries the ready request_human_input call (never a value).
  if (isSecretReferenceError(error)) {
    return { isError: true, content: [{ type: "text", text: error.toModelOutput() }] };
  }
  if (error instanceof ToolGatewaySchemaCompilationError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "The tool was not called because its input or output schema is invalid. Changing the arguments will not fix this. Use another tool or report the unavailable tool.",
        },
      ],
    };
  }
  const text =
    invalidToolArgumentsText(error) ??
    (error instanceof SynchronousCommandOutcomeUnknownError ? error.message : null) ??
    (isRoutingMutationOutcomeUnknownError(error)
      ? renderRoutingMutationOutcomeUnknownToolResult(error)
      : null) ??
    (isIntegrationInvocationOutcomeUnknownError(error) || isUncertainConnectorActionError(error)
      ? `The tool outcome is uncertain. Do not retry automatically; check the provider before a new attempt. Error: ${exactErrorMessage(error)}`
      : null) ??
    `An error occurred while running the tool. Please try again. Error: ${exactErrorMessage(error)}`;
  return { isError: true, content: [{ type: "text", text }] };
}

function invalidToolArgumentsText(error: unknown): string | null {
  try {
    if (!(error instanceof ToolGatewayInputValidationError)) return null;
    // The gateway rejects before authorization or execution, so nothing ran.
    const summary = error.summary;
    return summary
      ? `The tool was not called because its arguments do not match the tool's input schema: ${summary}. Correct the named properties and call the tool again.`
      : "The tool was not called because its arguments do not match the tool's input schema. Correct the arguments to match the schema and call the tool again.";
  } catch {
    return null;
  }
}

// Applied to EVERY MCP server via the agent's `mcpConfig.errorFunction`
// (server-level errorFunctions would win, but PrefixedMcpServer sets none). The
// SDK types the return as `string`; the runtime actually stores the raw return
// as the tool output, so we return the MCP-shaped error object and cast — this
// is the only way to attach an `isError` flag to a failed MCP tool call's output.
export const mcpToolErrorFunction: MCPToolErrorFunction = ({ error }) =>
  mcpToolErrorOutput(error) as unknown as string;

/**
 * errorFunction for built-in tools whose execution failures must stay fatal.
 * With `errorFunction: null` the SDK also rethrows its own InvalidToolInputError
 * (arguments that do not match the schema), which ends the whole turn over a
 * correctable model mistake. This returns that one error to the model as a tool
 * result and rethrows every other error unchanged. The SDK's own parser stays the
 * authority (including strict-mode null stripping). Tool data is redacted in this
 * process (OPENAI_AGENTS_DONT_LOG_TOOL_DATA), so the error carries no field
 * detail; the model already has the schema.
 */
export function invalidToolInputOnlyErrorFunction(toolName: string) {
  return (_context: unknown, error: unknown): string => {
    if (!(error instanceof ModelBehaviorError) || error.name !== "InvalidToolInputError") {
      throw error;
    }
    return `The ${toolName} tool was not called because its arguments do not match its input schema. Correct the arguments and call the tool again.`;
  };
}

/**
 * End the turn through the attempt's input-wait gate when its tool calls keep
 * failing (see tool-failure-loop-guard.ts). Without a gate nothing can end
 * the turn at a tool boundary, so nothing is installed.
 */
export function installTurnToolFailureLoopGuard(
  agent: Agent<any, any>,
  inputWaitYield: InputWaitYield | undefined,
): void {
  if (!inputWaitYield || toolFailureLoopGuardFor(agent)) return;
  const guard = createToolFailureLoopGuard((stop) => {
    inputWaitYield.stopTurn(stop, toolFailureStopMessage(stop));
  });
  installToolFailureLoopGuard(agent, guard);
  // A response is counted once all its calls settled (see settleToolStep).
  inputWaitYield.onToolsSettled(() => settleToolStep(guard));
}
