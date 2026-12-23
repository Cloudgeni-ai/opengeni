import type {
  Agent,
  AgentInputItem,
  CallModelInputFilter,
  ModelProvider,
  ModelResponse,
  StreamEvent,
} from "@openai/agents";
import type { StreamedRunResult } from "../../src/agent-loop/result";
import { Runner as AgentLoop, type RunOptions } from "../../src/agent-loop/run";

/** Agents under test usually bring their model object, so nothing asks for one by name. */
const noModels: ModelProvider = {
  getModel: (name) => {
    throw new Error(`The test gave no provider for model ${name}`);
  },
};

/** What a scripted model streams for one whole response. */
export async function* streamed(output: ModelResponse["output"]): AsyncGenerator<StreamEvent> {
  yield {
    type: "response_done",
    response: {
      id: "scripted",
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      output,
    },
  } as StreamEvent;
}

/**
 * Runs agents with the loop that turns use. It has the shape of the SDK's own
 * `Runner`: a run is read to its end here unless the test asks for the stream.
 */
export class Runner extends AgentLoop {
  readonly #callModelInputFilter: CallModelInputFilter<any> | undefined;

  constructor(
    config: Partial<ConstructorParameters<typeof AgentLoop>[0]> &
      Pick<RunOptions, "callModelInputFilter"> = {},
  ) {
    super({ modelProvider: noModels, ...config });
    this.#callModelInputFilter = config.callModelInputFilter;
  }

  override async run(
    agent: Agent<any, any>,
    input: string | AgentInputItem[],
    { stream = false, ...options }: Partial<RunOptions> & { stream?: boolean } = {},
  ): Promise<StreamedRunResult> {
    const result = await super.run(agent, input, {
      maxTurns: 10,
      callModelInputFilter: this.#callModelInputFilter,
      ...options,
    });
    if (!stream) {
      for await (const _event of result) void _event;
      await result.completed;
    }
    return result;
  }
}
