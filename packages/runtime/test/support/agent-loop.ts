import {
  Agent,
  tool,
  type AgentInputItem,
  type AgentOutputItem,
  type CallModelInputFilter,
  type Model,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type RunStreamEvent,
  type StreamEvent,
  type Tool,
} from "@openai/agents";
import { ScriptedModel } from "@opengeni/testing/scripted-model";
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

/** A tool the model can call without arguments. A failure ends the run instead of becoming a result. */
export function testTool(
  name: string,
  execute: (signal: AbortSignal) => unknown,
  more: Record<string, unknown> = {},
) {
  return tool({
    name,
    description: name,
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: false,
    errorFunction: null,
    execute: async (_input, _context, details) => execute(details!.signal!),
    ...more,
  });
}

/** An agent whose model makes these calls, and then answers "done". */
export function agentThatCalls(calls: AgentOutputItem[], tools: Tool<any>[]) {
  const model = new ScriptedModel([{ output: calls }, { outputText: "done" }]);
  return { model, agent: new Agent({ name: "loop", model, tools }) };
}

/** A model whose calls stream what the test writes for each of them; the last one repeats. */
export function modelThatStreams(
  ...calls: ((request: ModelRequest) => AsyncIterable<StreamEvent>)[]
): Model & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    requests,
    getResponse: () => Promise.reject(new Error("The loop always streams")),
    getStreamedResponse: (request) => {
      requests.push(request);
      return calls[Math.min(requests.length, calls.length) - 1]!(request);
    },
  };
}

/** Reads a run to its end: what it streamed, and the error that ended it. */
export async function readRun(result: StreamedRunResult) {
  const events: RunStreamEvent[] = [];
  let error: unknown;
  try {
    for await (const event of result) events.push(event);
    await result.completed;
  } catch (failure) {
    error = failure;
  }
  const names = events.flatMap((event) =>
    event.type === "run_item_stream_event" ? [event.name] : [],
  );
  return { events, names, error };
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
