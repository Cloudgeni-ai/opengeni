import {
  createAgentSpan,
  createTaskSpan,
  createTurnSpan,
  resetCurrentSpan,
  setCurrentSpan,
  type Agent,
  type Span,
  type Trace,
  type Usage,
} from "@openai/agents-core";
import type { AgentSpanData, TaskSpanData, TurnSpanData } from "@openai/agents-core/internal";

type SpanUsage = {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
};

/** A span over model calls, with the usage of those calls. */
export type RunnerSpan<TSpanData extends TaskSpanData | TurnSpanData> = {
  span: Span<TSpanData>;
  usage: SpanUsage;
};

function startRunnerSpan<TSpanData extends TaskSpanData | TurnSpanData>(
  span: Span<TSpanData>,
): RunnerSpan<TSpanData> {
  span.start();
  setCurrentSpan(span);
  return {
    span,
    usage: {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
    },
  };
}

/** The span over a whole run. */
export function startTaskSpan(name: string, parent: Span<any> | Trace): RunnerSpan<TaskSpanData> {
  return startRunnerSpan(createTaskSpan({ data: { name } }, parent));
}

/** The span over one model call and the tool calls it asks for. */
export function startTurnSpan(
  turn: number,
  agentName: string,
  parent: Span<any> | undefined,
): RunnerSpan<TurnSpanData> {
  return startRunnerSpan(createTurnSpan({ data: { turn, agent_name: agentName } }, parent));
}

export function startAgentSpan(agent: Agent<any, any>, parent: Span<any>): Span<AgentSpanData> {
  const span = createAgentSpan(
    { data: { name: agent.name, handoffs: [], tools: [], output_type: agent.outputSchemaName } },
    parent,
  );
  span.start();
  setCurrentSpan(span);
  return span;
}

function sumInputTokensDetail(usage: Usage, key: string): number {
  return usage.inputTokensDetails.reduce((total, details) => total + (details[key] ?? 0), 0);
}

export function recordRunnerSpanUsage(
  spans: readonly (RunnerSpan<TaskSpanData | TurnSpanData> | undefined)[],
  usage: Usage,
): void {
  for (const target of spans.flatMap((span) => (span ? [span.usage] : []))) {
    target.requests += usage.requests;
    target.inputTokens += usage.inputTokens;
    target.outputTokens += usage.outputTokens;
    target.totalTokens += usage.totalTokens;
    target.cachedInputTokens +=
      sumInputTokensDetail(usage, "cached_tokens") +
      sumInputTokensDetail(usage, "cached_input_tokens");
    target.cacheWriteInputTokens += sumInputTokensDetail(usage, "cache_write_tokens");
  }
}

export function finishRunnerSpan(
  runnerSpan: RunnerSpan<TaskSpanData | TurnSpanData> | undefined,
): void {
  if (!runnerSpan) {
    return;
  }
  const { span, usage } = runnerSpan;
  if (Object.values(usage).some((value) => value !== 0)) {
    const turnUsage = {
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      cached_input_tokens: usage.cachedInputTokens,
      cache_write_input_tokens: usage.cacheWriteInputTokens,
    };
    const { spanData } = span;
    if (spanData.type === "task") {
      spanData.usage = { ...turnUsage, requests: usage.requests, total_tokens: usage.totalTokens };
    } else {
      spanData.usage = turnUsage;
    }
  }
  span.end();
  resetCurrentSpan();
}

export function setRunSpanError(span: Span<any> | undefined, error: unknown): void {
  span?.setError({ message: "Error in agent run", data: { error: String(error) } });
}
