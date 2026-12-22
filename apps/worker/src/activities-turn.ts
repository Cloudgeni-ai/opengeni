import { createProductionAgentRuntime, summarizeForCompaction } from "@opengeni/runtime";
import { createSharedActivityServices } from "./activity-services";
import { createRunAgentTurnActivity } from "./activities/agent-turn";
import { createVideoGenerationActivities } from "./activities/video-generation-reconciliation";
import { createSessionTitleActivities } from "./activities/independent-session-title";
import type { ActivityDependencies, TurnActivityServices } from "./activities/types";
import { runtimeMetricsHooksForObservability } from "./observability-metrics/runtime-hooks";

function createTurnActivityServices(
  dependencies: ActivityDependencies,
): () => Promise<TurnActivityServices> {
  const shared = createSharedActivityServices(dependencies);
  let servicesPromise: Promise<TurnActivityServices> | null = null;
  return async () => {
    servicesPromise ??= (async () => {
      if (!dependencies.requestWorkerDrain) {
        throw new Error("Turn activities require a host requestWorkerDrain lifecycle edge");
      }
      const services = await shared();
      return {
        ...services,
        runtime:
          dependencies.runtime ??
          createProductionAgentRuntime({
            metrics: runtimeMetricsHooksForObservability(services.observability),
          }),
        requestWorkerDrain: dependencies.requestWorkerDrain,
        workerDraining: dependencies.workerDraining,
        turnFinalizationTimeoutMs: dependencies.turnFinalizationTimeoutMs,
        turnClaimStallMs: dependencies.turnClaimStallMs,
        summarizeContextForCompaction:
          dependencies.summarizeContextForCompaction ?? summarizeForCompaction,
      };
    })();
    return await servicesPromise;
  };
}

export function createTurnActivities(dependencies: ActivityDependencies = {}) {
  return createTurnActivitiesFromServices(createTurnActivityServices(dependencies));
}

export function createTurnActivitiesFromServices(services: () => Promise<TurnActivityServices>) {
  return {
    runAgentTurn: createRunAgentTurnActivity(services),
    ...createVideoGenerationActivities(services),
    ...createSessionTitleActivities(services),
  };
}
