import { ToolGuardrailFunctionOutputFactory, defineToolInputGuardrail } from "@openai/agents";
import {
  INTERACTION_REQUEST_HUMAN_MODEL_TOOL_NAME,
  RequestHumanInteractionToolInput,
  UNATTENDED_PERSON_REFUSAL_TEXT,
} from "@opengeni/contracts";
import { type ApprovalCapableAgent, NO_APPROVED_TOOL_CALLS } from "./approval-hooks";
import { runWithModelToolInvocation } from "./tool-invocation";

/** Why interaction_request_human arguments cannot be recorded as an
 * intervention, in words the model can act on, or null when they can. */
export function interactionRequestArgumentsProblem(serialized: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    return "Invalid interaction_request_human arguments: they are not valid JSON. Nothing was requested; call it again with a JSON object matching its schema.";
  }
  const parsed = RequestHumanInteractionToolInput.safeParse(value);
  if (parsed.success) return null;
  const issues = parsed.error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`);
  return `Invalid interaction_request_human arguments: ${issues.join("; ")}. Nothing was requested; call it again with corrected arguments.`;
}

/**
 * Turn the canonical interaction-request tool into a typed SDK interruption.
 * Its MCP/Codemode catalog entry and execution stay unchanged; this projection
 * only makes Runner freeze before the first execution so the worker can persist
 * the exact Browser/Computer intervention beside the saved RunState.
 */
export function installInteractionInterventionPolicy(
  agent: ApprovalCapableAgent,
  approvedToolCallIds: ReadonlySet<string> = NO_APPROVED_TOOL_CALLS,
  unattendedNow = false,
): void {
  const approvalRequiredCallIds = new Set<string>();
  const listMcpTools = agent.getMcpTools.bind(agent);
  agent.getMcpTools = async (resolutionContext: unknown) => {
    const tools = await listMcpTools(resolutionContext);
    return tools.map((tool) => {
      if (tool.type !== "function" || tool.name !== INTERACTION_REQUEST_HUMAN_MODEL_TOOL_NAME) {
        return tool;
      }
      const originalNeedsApproval = tool.needsApproval.bind(tool);
      const originalInvoke = tool.invoke.bind(tool);
      return {
        ...tool,
        // Runs before the approval pause, so invalid arguments come back to
        // the model as a correctable tool result. Without it the call would
        // pause first, the intervention could never be recorded, and the
        // turn would fail.
        inputGuardrails: [
          ...(tool.inputGuardrails ?? []),
          defineToolInputGuardrail({
            name: "validate_interaction_request_human",
            run: async ({ toolCall }) => {
              // Switched to work without a person after the chat started:
              // nobody would act, so the hand-off is refused, not awaited.
              if (unattendedNow) {
                return ToolGuardrailFunctionOutputFactory.rejectContent(
                  UNATTENDED_PERSON_REFUSAL_TEXT,
                );
              }
              const problem = interactionRequestArgumentsProblem(toolCall.arguments);
              return problem
                ? ToolGuardrailFunctionOutputFactory.rejectContent(problem)
                : ToolGuardrailFunctionOutputFactory.allow();
            },
          }),
        ],
        needsApproval: async (
          _runContext: Parameters<typeof originalNeedsApproval>[0],
          _parsedInput: Parameters<typeof originalNeedsApproval>[1],
          callId: Parameters<typeof originalNeedsApproval>[2],
        ) => {
          if (!callId) {
            throw new Error("Interaction intervention is missing its durable approval identity");
          }
          approvalRequiredCallIds.add(callId);
          return true;
        },
        invoke: async (runContext, input, details) => {
          const callId = details?.toolCall?.callId;
          if (!callId) {
            throw new Error("Interaction intervention is missing its durable approval identity");
          }
          const approvalConfirmed =
            approvalRequiredCallIds.delete(callId) || approvedToolCallIds.has(callId);
          return await runWithModelToolInvocation(
            {
              modelName: tool.name,
              operationId: callId,
              approvalConfirmed,
            },
            async () => await originalInvoke(runContext, input, details),
          );
        },
      };
    });
  };
  const originalClone = agent.clone?.bind(agent);
  if (originalClone) {
    agent.clone = (config: unknown) => {
      const cloned = originalClone(config);
      installInteractionInterventionPolicy(cloned, approvedToolCallIds, unattendedNow);
      return cloned;
    };
  }
}
