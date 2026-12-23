import {
  UserError,
  type Agent,
  type AgentInputItem,
  type AgentOutputType,
  type CallModelInputFilter,
  type ModelInputData,
  type RunContext,
} from "@openai/agents-core";
import { addErrorToCurrentSpan } from "@openai/agents-core/internal";
import { deduplicateAgentInputItemsPreferringLatest } from "./items";

/**
 * Lets the optional filter change what a model call sends.
 *
 * The caller owns the history, so the items are a borrowed view that must not be
 * changed: only the array around them is copied.
 */
export async function applyCallModelInputFilter<TContext>(
  agent: Agent<TContext, AgentOutputType>,
  callModelInputFilter: CallModelInputFilter<any> | undefined,
  context: RunContext<TContext>,
  inputItems: AgentInputItem[],
  instructions: string | undefined,
): Promise<ModelInputData> {
  const withInstructions = (input: AgentInputItem[], text: string | undefined): ModelInputData => ({
    input,
    ...(text === undefined ? {} : { instructions: text }),
  });
  const modelData = withInstructions([...inputItems], instructions);
  if (!callModelInputFilter) {
    return withInstructions(
      deduplicateAgentInputItemsPreferringLatest(modelData.input),
      instructions,
    );
  }

  try {
    const result = await callModelInputFilter({ modelData, agent, context: context.context });
    if (!result || !Array.isArray(result.input)) {
      throw new UserError(
        "callModelInputFilter must return a ModelInputData object with an input array.",
      );
    }
    return withInstructions(
      deduplicateAgentInputItemsPreferringLatest(result.input),
      result.instructions ?? instructions,
    );
  } catch (error) {
    addErrorToCurrentSpan({
      message: "Error in callModelInputFilter",
      data: { error: String(error) },
    });
    throw error;
  }
}
