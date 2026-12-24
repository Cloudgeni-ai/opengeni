import { markEventLoopStep } from "@opengeni/observability";
import type { Agent, CallModelInputFilter } from "@openai/agents";
import {
  agentInputFileMediaTypes,
  agentRepositorySkillsContext,
  agentSupportsImageInput,
  effectiveSkillSelectionsForAgent,
  persistentAgentInstructionInspectionFor,
} from "../agent/agent-state";
import { GENESIS_TITLE_DIRECTIVE } from "../agent/turn-directives";
import { lazyToolRuntimeForAgent } from "../lazy-tool-transport";
import {
  buildModelContextSnapshotFromRequest,
  buildProviderRequestCapture,
  createProviderRequestItemMemo,
} from "../model-context-inspector";
import { incrementalModelInputProjectionFilter } from "../model-input";
import {
  type ModelPreparationPhase,
  recordModelPreparationMeasurement,
} from "../model-preparation-diagnostics";
import {
  type ModelRequestCapture,
  ModelRequestCaptureModel,
  nextModelContextCaptureIndex,
} from "../model-request-capture";
import { repositorySkillsContextInputFilter } from "../repository-skills-context";
import type { PreparedAgentInput } from "./run-input";
import type { RunAgentStreamOptions } from "./run-options";

export function repositorySkillsInputFilterForRun(
  agent: Agent<any, any>,
  prepared: PreparedAgentInput,
): CallModelInputFilter | undefined {
  const state = agentRepositorySkillsContext.get(agent);
  return state
    ? repositorySkillsContextInputFilter(
        state,
        prepared.input,
        prepared.persistedHistoryCount,
        prepared.historyWithRepositorySkills,
      )
    : undefined;
}

export function modelModalityProjectionFilterForAgent(
  agent: object,
  initialInputAlreadyProjected: boolean,
): CallModelInputFilter | undefined {
  return incrementalModelInputProjectionFilter(
    {
      supportsImageInput: agentSupportsImageInput.get(agent) !== false,
      ...(agentInputFileMediaTypes.has(agent)
        ? { inputFileMediaTypes: agentInputFileMediaTypes.get(agent)! }
        : {}),
    },
    initialInputAlreadyProjected,
  );
}

export function measuredModelInputFilter(
  phase: ModelPreparationPhase,
  filter: CallModelInputFilter | undefined,
): CallModelInputFilter | undefined {
  if (!filter) return undefined;
  return async (args) => {
    markEventLoopStep(phase);
    const startedAt = performance.now();
    let outcome: "completed" | "failed" = "completed";
    try {
      return await filter(args);
    } catch (error) {
      outcome = "failed";
      throw error;
    } finally {
      recordModelPreparationMeasurement({
        phase,
        outcome,
        durationSeconds: (performance.now() - startedAt) / 1_000,
        count: args.modelData.input.length,
      });
    }
  };
}

export const agentModelContextCaptures = new WeakMap<object, ModelRequestCapture>();

export function bindModelVisibleContextCapture(
  agent: Agent<any, any>,
  onCapture: RunAgentStreamOptions["onModelVisibleContext"],
): ModelRequestCapture | undefined {
  if (!onCapture) {
    agentModelContextCaptures.delete(agent);
    return undefined;
  }
  const capture: ModelRequestCapture = async (request) => {
    const requestIndex = nextModelContextCaptureIndex(agent);
    await onCapture(
      buildModelContextSnapshotFromRequest({
        request,
        agent,
        persistentLayers: persistentAgentInstructionInspectionFor(agent).layers,
        genesisTitleDirective: GENESIS_TITLE_DIRECTIVE,
        requestIndex,
        skillSelections: effectiveSkillSelectionsForAgent(agent),
      }),
    );
  };
  capture.nextProviderRequestIndex = () => nextModelContextCaptureIndex(agent);
  const itemMemo = createProviderRequestItemMemo();
  capture.onProviderRequest = async (provider, body, unavailableReason, index) => {
    const { snapshot, contextParts } = buildProviderRequestCapture({
      provider,
      body,
      ...(unavailableReason ? { unavailableReason } : {}),
      requestIndex: index ?? nextModelContextCaptureIndex(agent),
      itemMemo,
      persistentLayers: persistentAgentInstructionInspectionFor(agent).layers,
      genesisTitleDirective: GENESIS_TITLE_DIRECTIVE,
    });
    await onCapture(snapshot, { contextParts });
  };
  agentModelContextCaptures.set(agent, capture);
  return capture;
}

export function installNonLazyModelRequestCapture(agent: Agent<any, any>): void {
  if (lazyToolRuntimeForAgent(agent)) return;
  const model = agent.model as { getResponse?: unknown; getStreamedResponse?: unknown } | undefined;
  if (model instanceof ModelRequestCaptureModel) return;
  if (
    !model ||
    typeof model !== "object" ||
    typeof model.getResponse !== "function" ||
    typeof model.getStreamedResponse !== "function"
  ) {
    return;
  }
  agent.model = new ModelRequestCaptureModel(model as import("@openai/agents").Model);
}
