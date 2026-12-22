import type { Agent, Model } from "@openai/agents";
import type { Settings } from "@opengeni/config";
import type { ResourceRef, ToolRef } from "@opengeni/contracts";
import { buildOpenGeniAgent } from "../agent/build-agent";
import type { BuildAgentOptions } from "../agent/build-options";
import type { RuntimeMetricsHooks } from "../metrics";
import { configureOpenAI, configureRuntimeMetricsHooks, resolveTurnModel } from "../model-provider";
import {
  type SerializedHumanInputInterruption,
  type SerializedInteractionInterventionInterruption,
  serializeApprovals,
  serializeHumanInputRequests,
  serializeInteractionInterventionRequests,
} from "../run-events";
import { prepareAgentTools } from "../tools/prepare-agent-tools";
import type { PrepareToolsOptions, PreparedAgentTools } from "../tools/prepare-tools-options";
import { runAgentStream } from "./run-agent-stream";
import {
  type AgentSegmentInput,
  type PrepareInputOptions,
  type PreparedAgentInput,
  prepareRunInput,
} from "./run-input";
import type { RunAgentStreamOptions } from "./run-options";
import {
  type GenerateSessionTitleOptions,
  type GeneratedSessionTitle,
  generateSessionTitle,
} from "./session-title";

export type OpenGeniRuntime = {
  configure: (settings: Settings) => void;
  // Multi-provider per-turn model routing. Returns the resolved provider, its
  // (cached) client, the provider-bound Model instance, and the configured-model
  // shape; null when the turn's model is not in the registry, so the caller
  // falls back to the legacy global-client path (settings.openaiModel).
  resolveTurnModel: (settings: Settings, modelId: string) => ReturnType<typeof resolveTurnModel>;
  buildAgent: (
    settings: Settings,
    resources: ResourceRef[],
    options?: BuildAgentOptions,
  ) => Agent<any, any>;
  prepareTools: (
    settings: Settings,
    tools: ToolRef[],
    options?: PrepareToolsOptions,
  ) => Promise<PreparedAgentTools>;
  prepareInput: (
    agent: Agent<any, any>,
    input: AgentSegmentInput,
    options?: PrepareInputOptions,
  ) => Promise<PreparedAgentInput>;
  runStream: (
    agent: Agent<any, any>,
    input: PreparedAgentInput,
    settings: Settings,
    options?: RunAgentStreamOptions,
  ) => Promise<Awaited<ReturnType<typeof runAgentStream>>>;
  /**
   * Optional rolling-compatible auxiliary title generator. Production runtimes
   * implement this as one bounded, tool-less model request so the main agent
   * response can stream concurrently. Older/custom runtimes may omit it and
   * keep the model-visible set_session_title fallback.
   */
  generateSessionTitle?: (
    settings: Settings,
    prompt: string,
    options?: GenerateSessionTitleOptions,
  ) => Promise<GeneratedSessionTitle>;
  serializeApprovals: (interruptions: unknown[]) => unknown[];
  serializeHumanInputRequests?: (interruptions: unknown[]) => SerializedHumanInputInterruption[];
  serializeInteractionInterventionRequests?: (
    interruptions: unknown[],
  ) => SerializedInteractionInterventionInterruption[];
};

export type ProductionRuntimeOverrides = {
  model?: Model;
  sandboxClient?: unknown;
  metrics?: RuntimeMetricsHooks;
};

export function createProductionAgentRuntime(
  overrides: ProductionRuntimeOverrides = {},
): OpenGeniRuntime {
  return {
    configure: (settings) => {
      configureRuntimeMetricsHooks(overrides.metrics);
      configureOpenAI(settings);
    },
    // A test/override model shadows the registry routing entirely (the scripted
    // model used in worker tests is not in any provider's allow-list), so when
    // one is supplied resolveTurnModel reports "no resolution" and the caller
    // keeps the legacy global-client path with the override model.
    resolveTurnModel: (settings, modelId) =>
      overrides.model ? null : resolveTurnModel(settings, modelId),
    buildAgent: (settings, resources, options) =>
      buildOpenGeniAgent(settings, resources, {
        ...options,
        ...(overrides.model ? { model: overrides.model } : {}),
      }),
    prepareTools: prepareAgentTools,
    prepareInput: prepareRunInput,
    runStream: async (agent, input, settings, options) =>
      await runAgentStream(agent, input, settings, {
        ...options,
        sandboxClient: overrides.sandboxClient,
      }),
    generateSessionTitle: async (settings, prompt, options) =>
      await generateSessionTitle(settings, prompt, {
        ...options,
        ...(overrides.model ? { model: overrides.model } : {}),
      }),
    serializeApprovals,
    serializeHumanInputRequests,
    serializeInteractionInterventionRequests,
  };
}
